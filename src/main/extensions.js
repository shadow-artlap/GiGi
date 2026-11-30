'use strict';

// GiGi extensions: a Chrome extension (zip or unpacked folder) is added once and
// shared through the cloud, so every GiGi install downloads it and runs it on
// the profiles it was assigned to.
//
// Each (extension, profile session) pair is one "instance":
//   - Electron loads the extension into that profile's session, which gives the
//     content scripts, chrome.storage, chrome.runtime messaging and tabs natively.
//   - Its background script runs in a hidden window (gigi-background.html), with
//     ext-shim.js filling in the APIs Electron lacks: alarms, offscreen audio,
//     action badge, windows, webRequest headers, system.display.
//   - Whatever the extension shows on its toolbar badge is relayed to the GiGi
//     renderer and drawn on that profile's tile.
//
// Cloud layout (Firebase RTDB, same database as the shared setup):
//   /<prefix>-meta/<key>       small: name, version, icon, hash, enabled, targets
//   /<prefix>-files/<hash>     the extension's files (base64), fetched once per version

const { BrowserWindow, session, dialog, net, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { StringDecoder } = require('string_decoder');

const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const SKIP_FILES = /(^|\/)(\.git|node_modules|__MACOSX)(\/|$)|(^|\/)\.DS_Store$/;

module.exports = function initExtensions(opts) {
  const { app, ipcMain, getWin, cloudRequest, cloudRoot, log } = opts;
  const prefix = (process.env.GIGI_EXT_PATH || 'ext').replace(/^\/+/, '');
  const META_URL = `${cloudRoot}/${prefix}-meta.json`;
  const filesUrl = (hash) => `${cloudRoot}/${prefix}-files/${hash}.json`;
  const metaItemUrl = (key) => `${cloudRoot}/${prefix}-meta/${key}.json`;

  const ROOT = path.join(app.getPath('userData'), 'extensions');
  const META_CACHE = path.join(ROOT, 'meta.json');
  const DATA_DIR = path.join(ROOT, 'state');
  const SHIM = path.join(__dirname, 'ext-shim.js');
  fs.mkdirSync(DATA_DIR, { recursive: true });

  let metas = {};               // key -> meta (cloud copy, cached on disk)
  let partitions = {};          // serviceId -> partition (reported by the renderer)
  let silenced = new Set();     // partitions muted / Do Not Disturb on this device
  const webviews = new Map();   // webContentsId -> { svcId, partition }
  const instances = new Map();  // `${key}|${partition}` -> instance
  const headerHooks = new Map(); // partition -> true once session.webRequest is hooked

  try { metas = JSON.parse(fs.readFileSync(META_CACHE, 'utf8')) || {}; } catch (_) { metas = {}; }

  const send = (channel, payload) => {
    const w = getWin();
    if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
  };

  function saveMetaCache() {
    try {
      fs.writeFileSync(META_CACHE + '.tmp', JSON.stringify(metas));
      fs.renameSync(META_CACHE + '.tmp', META_CACHE);
    } catch (_) {}
  }

  // ---- Reading an extension from disk --------------------------------------
  function listFiles(dir, rel = '') {
    const out = [];
    for (const name of fs.readdirSync(path.join(dir, rel))) {
      const r = rel ? rel + '/' + name : name;
      if (SKIP_FILES.test(r)) continue;
      const st = fs.statSync(path.join(dir, r));
      if (st.isDirectory()) out.push(...listFiles(dir, r));
      else out.push(r);
    }
    return out;
  }

  // The folder that holds manifest.json (zips often wrap it in a folder or two).
  function findManifestDir(dir, depth = 0) {
    if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
    if (depth > 3) return null;
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      if (!SKIP_FILES.test(name) && fs.statSync(p).isDirectory()) {
        const f = findManifestDir(p, depth + 1);
        if (f) return f;
      }
    }
    return null;
  }

  function unzip(zip, dest) {
    // Windows 10+ ships bsdtar (System32\tar.exe), which reads zip archives. Use
    // its full path: another tar on PATH (e.g. Git's) can't. PowerShell is the fallback.
    const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    const run = (cmd, args) => new Promise((resolve, reject) => {
      execFile(cmd, args, { windowsHide: true }, (err) => (err ? reject(err) : resolve()));
    });
    const ps = () => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force', zip, dest]);
    if (process.platform === 'win32' && fs.existsSync(sysTar)) return run(sysTar, ['-xf', zip, '-C', dest]).catch(ps);
    return run('tar', ['-xf', zip, '-C', dest]);
  }

  function iconDataUrl(dir, manifest) {
    const icons = manifest.icons || (manifest.action && manifest.action.default_icon) || {};
    const pick = typeof icons === 'string' ? icons : (icons['48'] || icons['128'] || icons['32'] || icons['16'] || Object.values(icons)[0]);
    if (!pick) return '';
    try {
      const buf = fs.readFileSync(path.join(dir, pick));
      if (buf.length > 64 * 1024) return '';
      const ext = path.extname(pick).toLowerCase();
      const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
      return `data:${mime};base64,${buf.toString('base64')}`;
    } catch (_) { return ''; }
  }

  // Host names the extension talks to, used to pre-select matching profiles.
  function hostsOf(dir, files) {
    const hosts = new Set();
    for (const f of files) {
      if (!/\.(js|json|html)$/i.test(f)) continue;
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const m of text.matchAll(/https?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi)) {
        const h = m[1].toLowerCase();
        if (!/googleapis|gstatic|w3\.org|schema\.org|chrome\.google/.test(h)) hosts.add(h);
      }
    }
    return [...hosts];
  }

  // ---- Local install of one version ----------------------------------------
  const installDir = (hash) => path.join(ROOT, hash);

  // Scripts a MV3 service worker pulls in with importScripts('a.js', 'b.js').
  function importedScripts(code) {
    const out = [];
    for (const m of code.matchAll(/importScripts\s*\(([^)]*)\)/g)) {
      for (const s of m[1].matchAll(/['"]([^'"]+)['"]/g)) out.push(s[1]);
    }
    return out;
  }

  // Rewrite the manifest for Electron: the background becomes a page we open
  // ourselves (Electron can't run the extension's service worker with the APIs
  // it needs), everything else is kept.
  function prepareInstall(dir) {
    const mfPath = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(mfPath, 'utf8').replace(/^﻿/, ''));
    const bg = manifest.background || {};
    let scripts = [];
    let moduleType = false;
    let bgPage = null;
    if (bg.service_worker) {
      const code = fs.readFileSync(path.join(dir, bg.service_worker), 'utf8');
      scripts = [...importedScripts(code), bg.service_worker];
      moduleType = bg.type === 'module';
    } else if (Array.isArray(bg.scripts)) {
      scripts = bg.scripts;
    } else if (bg.page) {
      bgPage = bg.page;
    }
    if (!bgPage && scripts.length) {
      const tags = scripts.map((s) => `<script src="${s.replace(/^\/+/, '')}"${moduleType ? ' type="module"' : ''}></script>`).join('\n');
      fs.writeFileSync(path.join(dir, 'gigi-background.html'), `<!doctype html><meta charset="utf-8">\n${tags}\n`);
      bgPage = 'gigi-background.html';
    }
    delete manifest.background;
    // GiGi provides webRequest itself (per profile session); Electron's own
    // extension webRequest would take the session's request events away from it.
    if (Array.isArray(manifest.permissions)) manifest.permissions = manifest.permissions.filter((p) => p !== 'webRequest' && p !== 'webRequestBlocking');
    fs.writeFileSync(path.join(dir, 'gigi-original-manifest.json'), fs.readFileSync(mfPath));
    fs.writeFileSync(mfPath, JSON.stringify(manifest, null, 2));
    fs.writeFileSync(path.join(dir, 'gigi-info.json'), JSON.stringify({ bgPage }));
  }

  async function ensureInstalled(meta) {
    const dir = installDir(meta.hash);
    if (fs.existsSync(path.join(dir, 'gigi-info.json'))) return dir;
    const res = await cloudRequest('GET', filesUrl(meta.hash));
    if (!res.ok || !res.data || !Array.isArray(res.data.files)) {
      log('ext: could not download files for ' + meta.name);
      return null;
    }
    const tmp = dir + '.part';
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const f of res.data.files) {
      const rel = String(f.p || '').replace(/\\/g, '/');
      if (!rel || rel.includes('..') || path.isAbsolute(rel)) continue;
      const out = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, Buffer.from(String(f.d || ''), 'base64'));
    }
    prepareInstall(tmp);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
    return dir;
  }

  // ---- Request headers (chrome.webRequest.onSendHeaders) -------------------
  // Electron allows one onSendHeaders listener per session, so each profile
  // session gets one hook that fans out to that session's instances.
  function patternToRegex(p) {
    if (p === '<all_urls>') return /^(https?|wss?|ftp|file):/i;
    const m = /^(\*|https?|wss?|file|ftp):\/\/([^/]*)(\/.*)?$/i.exec(p);
    if (!m) return null;
    const scheme = m[1] === '*' ? 'https?' : m[1];
    let host = m[2].replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    host = host.startsWith('\\*\\.') ? '(?:[^/]*\\.)?' + host.slice(4) : host.replace(/\*/g, '[^/]*');
    const pth = (m[3] || '/*').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${scheme}:\\/\\/${host}${pth}$`, 'i');
  }

  function hookHeaders(partition, ses) {
    if (headerHooks.has(partition)) return;
    headerHooks.set(partition, true);
    ses.webRequest.onSendHeaders((details) => {
      for (const inst of instances.values()) {
        if (inst.partition !== partition || !inst.headerListeners.length || !inst.bg || inst.bg.isDestroyed()) continue;
        const wcId = details.webContentsId;
        const tabId = webviews.has(wcId) ? wcId : -1;
        for (const l of inst.headerListeners) {
          if (!l.regexes.some((r) => r.test(details.url))) continue;
          const requestHeaders = Object.entries(details.requestHeaders || {}).map(([name, value]) => ({ name, value: String(value) }));
          inst.bg.webContents.send('ext:event', {
            api: 'webRequest.onSendHeaders', id: l.id,
            args: [{ url: details.url, method: details.method, tabId, frameId: 0, type: details.resourceType, timeStamp: Date.now(), requestHeaders }]
          });
        }
      }
    });
  }

  // ---- Instances ------------------------------------------------------------
  function svcIdsOn(partition, meta) {
    return Object.keys(partitions).filter((sid) => partitions[sid] === partition && meta.targets && meta.targets[sid]);
  }

  function makeWindow(inst, role, url, extra = {}) {
    const w = new BrowserWindow({
      show: false,
      width: extra.width || 460, height: extra.height || 360,
      ...(extra.x !== undefined ? { x: extra.x, y: extra.y } : {}),
      title: inst.meta.name,
      autoHideMenuBar: true,
      webPreferences: {
        session: inst.ses,
        preload: SHIM,
        contextIsolation: false, // the shim adds to the page's own `chrome` object
        nodeIntegration: false,
        sandbox: false,
        webSecurity: false,      // like an extension with host permissions: no CORS on its API calls
        backgroundThrottling: false,
        autoplayPolicy: 'no-user-gesture-required',
        additionalArguments: [`--gigi-ext-instance=${inst.id}`, `--gigi-ext-role=${role}`]
      }
    });
    w.setMenuBarVisibility(false);
    w.webContents.setAudioMuted(silenced.has(inst.partition));
    w.loadURL(`chrome-extension://${inst.extId}/${url.replace(/^\/+/, '')}`);
    return w;
  }

  async function startInstance(meta, partition) {
    const id = `${meta.key}|${partition}`;
    const dir = await ensureInstalled(meta);
    if (!dir) return;
    const ses = session.fromPartition(partition);
    let ext = ses.getAllExtensions().find((e) => path.resolve(e.path) === path.resolve(dir));
    if (!ext) {
      // An older version of the same extension may still be loaded here.
      for (const e of ses.getAllExtensions()) {
        if (path.dirname(path.resolve(e.path)) === path.resolve(ROOT) && e.name === meta.name) {
          try { ses.removeExtension(e.id); } catch (_) {}
        }
      }
      ext = await ses.loadExtension(dir, { allowFileAccess: true });
    }
    const info = JSON.parse(fs.readFileSync(path.join(dir, 'gigi-info.json'), 'utf8'));
    const inst = {
      id, key: meta.key, meta, partition, ses, extId: ext.id, dir,
      bg: null, offscreen: null, popups: new Map(), nextPopup: 100,
      headerListeners: [], badge: { text: '', color: '', title: '' }
    };
    instances.set(id, inst);
    hookHeaders(partition, ses);
    if (info.bgPage) inst.bg = makeWindow(inst, 'background', info.bgPage);
    log(`ext: started ${meta.name} ${meta.version} on ${partition}`);
    pushBadge(inst);
  }

  function stopInstance(inst) {
    instances.delete(inst.id);
    for (const w of [inst.bg, inst.offscreen, ...inst.popups.values()]) {
      try { if (w && !w.isDestroyed()) w.destroy(); } catch (_) {}
    }
    const stillUsed = [...instances.values()].some((i) => i.partition === inst.partition && i.extId === inst.extId);
    if (!stillUsed) { try { inst.ses.removeExtension(inst.extId); } catch (_) {} }
    send('ext:badge', { key: inst.key, partition: inst.partition, svcIds: [], text: '', title: '' });
  }

  // Start/stop instances so they match the assigned profiles of this device.
  let reconciling = Promise.resolve();
  function reconcile() {
    reconciling = reconciling.then(async () => {
      const wanted = new Map();
      for (const meta of Object.values(metas)) {
        if (!meta || !meta.enabled || !meta.hash) continue;
        for (const sid of Object.keys(meta.targets || {})) {
          const p = partitions[sid];
          if (p) wanted.set(`${meta.key}|${p}`, { meta, partition: p });
        }
      }
      const started = [];
      for (const inst of [...instances.values()]) {
        const w = wanted.get(inst.id);
        if (!w || w.meta.hash !== inst.meta.hash) stopInstance(inst);
        else inst.meta = w.meta; // targets may have changed
      }
      for (const [id, w] of wanted) {
        if (instances.has(id)) { pushBadge(instances.get(id)); continue; }
        try { await startInstance(w.meta, w.partition); started.push(w.partition); }
        catch (err) { log('ext: failed to start ' + w.meta.name + ': ' + (err && err.stack || err)); }
      }
      return started;
    }).catch((err) => { log('ext: reconcile failed ' + err); return []; });
    return reconciling;
  }

  function pushBadge(inst) {
    send('ext:badge', {
      key: inst.key, partition: inst.partition, name: inst.meta.name, icon: inst.meta.icon || '',
      svcIds: svcIdsOn(inst.partition, inst.meta),
      text: inst.badge.text, color: inst.badge.color, title: inst.badge.title
    });
  }

  // ---- Shim calls from extension pages --------------------------------------
  const instanceOf = (wc) => {
    for (const inst of instances.values()) {
      if ([inst.bg, inst.offscreen, ...inst.popups.values()].some((w) => w && !w.isDestroyed() && w.webContents === wc)) return inst;
    }
    return null;
  };

  const tabsOf = (inst) => [...webviews.entries()]
    .filter(([wcId, v]) => v.partition === inst.partition && inst.meta.targets && inst.meta.targets[v.svcId])
    .map(([wcId]) => require('electron').webContents.fromId(wcId))
    .filter((wc) => wc && !wc.isDestroyed());

  // A profile's page is treated as the extension's active tab, so its in-page
  // alerts land in that profile even while another profile is on screen.
  const tabInfo = (wc) => ({
    id: wc.id, windowId: 1, index: 0, active: true, highlighted: true, pinned: false,
    url: wc.getURL(), title: wc.getTitle(), status: wc.isLoading() ? 'loading' : 'complete', incognito: false
  });

  function urlMatches(url, patterns) {
    const list = Array.isArray(patterns) ? patterns : [patterns];
    return list.some((p) => { const r = patternToRegex(p); return r && r.test(url); });
  }

  const mainWindowInfo = () => {
    const w = getWin();
    const b = w && !w.isDestroyed() ? w.getBounds() : { x: 0, y: 0, width: 1200, height: 800 };
    return { id: 1, focused: !!(w && w.isFocused()), type: 'normal', state: 'normal', left: b.x, top: b.y, width: b.width, height: b.height, incognito: false, alwaysOnTop: false };
  };

  const handlers = {
    'action.setBadgeText': (inst, [d]) => { inst.badge.text = String((d && d.text) || ''); pushBadge(inst); },
    'action.setBadgeBackgroundColor': (inst, [d]) => {
      const c = d && d.color;
      inst.badge.color = Array.isArray(c) ? `rgb(${c[0]},${c[1]},${c[2]})` : String(c || '');
      pushBadge(inst);
    },
    'action.setTitle': (inst, [d]) => { inst.badge.title = String((d && d.title) || ''); pushBadge(inst); },
    'action.getBadgeText': (inst) => inst.badge.text,
    'action.getTitle': (inst) => inst.badge.title,

    'tabs.query': (inst, [q]) => {
      q = q || {};
      return tabsOf(inst).map(tabInfo).filter((t) => !q.url || urlMatches(t.url, q.url));
    },
    'tabs.get': (inst, [id]) => {
      const wc = tabsOf(inst).find((w) => w.id === id);
      if (!wc) throw new Error(`No tab with id: ${id}.`);
      return tabInfo(wc);
    },
    'tabs.reload': (inst, [id]) => { const wc = tabsOf(inst).find((w) => w.id === id); if (wc) wc.reload(); },
    'tabs.create': (inst, [d]) => {
      d = d || {};
      const tabs = tabsOf(inst);
      const svcIds = svcIdsOn(inst.partition, inst.meta);
      // Opening a page on purpose (e.g. a button in its alert) → show it in the profile.
      if (d.active !== false && d.url && svcIds.length) {
        send('ext:open', { svcId: svcIds[0], url: d.url });
        if (tabs[0]) return tabInfo(tabs[0]);
      }
      // Background helper tabs aren't opened: the profile itself is the tab.
      return { id: 900000 + Math.floor(Math.random() * 99999), windowId: 1, active: false, pinned: !!d.pinned, url: d.url || '' };
    },
    'tabs.update': (inst, [id, d]) => {
      const wc = tabsOf(inst).find((w) => w.id === id);
      if (wc && d && d.url) wc.loadURL(d.url);
      return wc ? tabInfo(wc) : null;
    },

    'windows.getLastFocused': () => mainWindowInfo(),
    'windows.getCurrent': () => mainWindowInfo(),
    'windows.getAll': (inst) => [mainWindowInfo(), ...[...inst.popups.keys()].map((id) => ({ id, focused: false, type: 'popup' }))],
    'windows.get': (inst, [id]) => {
      if (id === 1) return mainWindowInfo();
      const w = inst.popups.get(id);
      if (!w || w.isDestroyed()) throw new Error(`No window with id: ${id}.`);
      const b = w.getBounds();
      return { id, focused: w.isFocused(), type: 'popup', left: b.x, top: b.y, width: b.width, height: b.height };
    },
    'windows.update': (inst, [id, d]) => {
      d = d || {};
      if (id === 1) {
        if (d.drawAttention && !silenced.has(inst.partition)) {
          const w = getWin();
          if (w && !w.isFocused()) w.flashFrame(true);
        }
        return mainWindowInfo();
      }
      const w = inst.popups.get(id);
      if (w && !w.isDestroyed()) {
        if (d.height || d.width) { const b = w.getBounds(); w.setBounds({ ...b, width: d.width || b.width, height: d.height || b.height }); }
        if (d.focused) { w.show(); w.focus(); }
      }
      return { id };
    },
    'windows.create': (inst, [d]) => {
      d = d || {};
      const id = inst.nextPopup++;
      const url = Array.isArray(d.url) ? d.url[0] : d.url;
      if (!url || /^https?:/i.test(url)) return { id, type: 'popup' }; // only its own pages
      const w = makeWindow(inst, 'popup', url.replace(/^chrome-extension:\/\/[^/]+\//, ''), {
        width: d.width, height: d.height, ...(d.left !== undefined ? { x: d.left, y: d.top || 0 } : {})
      });
      w.setAlwaysOnTop(true);
      w.once('ready-to-show', () => w.show());
      w.on('closed', () => {
        inst.popups.delete(id);
        if (inst.bg && !inst.bg.isDestroyed()) inst.bg.webContents.send('ext:event', { api: 'windows.onRemoved', args: [id] });
      });
      inst.popups.set(id, w);
      return { id, type: 'popup' };
    },
    'windows.remove': (inst, [id]) => { const w = inst.popups.get(id); if (w && !w.isDestroyed()) w.close(); },

    'offscreen.hasDocument': (inst) => !!(inst.offscreen && !inst.offscreen.isDestroyed()),
    'offscreen.createDocument': (inst, [d]) => {
      if (inst.offscreen && !inst.offscreen.isDestroyed()) throw new Error('Only a single offscreen document may be created.');
      inst.offscreen = makeWindow(inst, 'offscreen', (d && d.url) || 'offscreen.html');
      return new Promise((resolve) => inst.offscreen.webContents.once('did-finish-load', () => resolve()));
    },
    'offscreen.closeDocument': (inst) => { if (inst.offscreen && !inst.offscreen.isDestroyed()) inst.offscreen.destroy(); inst.offscreen = null; },

    'system.display.getInfo': () => screen.getAllDisplays().map((d) => ({
      id: String(d.id), isPrimary: d.id === screen.getPrimaryDisplay().id,
      bounds: { left: d.bounds.x, top: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
      workArea: { left: d.workArea.x, top: d.workArea.y, width: d.workArea.width, height: d.workArea.height }
    })),

    'webRequest.add': (inst, [id, filter]) => {
      const regexes = ((filter && filter.urls) || []).map(patternToRegex).filter(Boolean);
      inst.headerListeners.push({ id, regexes });
    },
    'webRequest.remove': (inst, [id]) => { inst.headerListeners = inst.headerListeners.filter((l) => l.id !== id); },

    // Per-instance local storage for the shim (alarms, first-run flag).
    'shim.state.get': (inst) => {
      try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, stateName(inst)), 'utf8')); } catch (_) { return {}; }
    },
    'shim.state.set': (inst, [obj]) => {
      try { fs.writeFileSync(path.join(DATA_DIR, stateName(inst)), JSON.stringify(obj || {})); } catch (_) {}
    }
  };
  const stateName = (inst) => crypto.createHash('sha1').update(inst.id).digest('hex').slice(0, 16) + '.json';

  ipcMain.handle('ext:call', async (e, api, args) => {
    const inst = instanceOf(e.sender);
    if (!inst) throw new Error('Not an extension page');
    const fn = handlers[api];
    if (!fn) throw new Error(`chrome.${api} is not supported in GiGi`);
    return fn(inst, Array.isArray(args) ? args : []);
  });
  ipcMain.on('ext:who', (e) => {
    const inst = instanceOf(e.sender);
    e.returnValue = inst ? { name: inst.meta.name, version: inst.meta.version } : null;
  });

  // ---- Renderer → main ------------------------------------------------------
  ipcMain.handle('ext:sync-profiles', async (_e, map) => {
    partitions = map && typeof map === 'object' ? map : {};
    return reconcile();
  });
  ipcMain.on('ext:webview', (_e, { svcId, wcId, partition }) => {
    if (!wcId) return;
    webviews.set(wcId, { svcId, partition });
    const wc = require('electron').webContents.fromId(wcId);
    if (wc) wc.once('destroyed', () => webviews.delete(wcId));
  });
  ipcMain.on('ext:activated', (_e, svcId) => {
    for (const inst of instances.values()) {
      if (!inst.bg || inst.bg.isDestroyed() || !(inst.meta.targets || {})[svcId]) continue;
      const wcId = [...webviews.entries()].find(([, v]) => v.svcId === svcId);
      if (wcId) inst.bg.webContents.send('ext:event', { api: 'tabs.onActivated', args: [{ tabId: wcId[0], windowId: 1 }] });
    }
  });
  // Muted / Do Not Disturb partitions: silence the extension's sounds there too.
  ipcMain.on('notify:block-set', (_e, list) => {
    silenced = new Set(Array.isArray(list) ? list : []);
    for (const inst of instances.values()) {
      for (const w of [inst.bg, inst.offscreen, ...inst.popups.values()]) {
        if (w && !w.isDestroyed()) w.webContents.setAudioMuted(silenced.has(inst.partition));
      }
    }
  });

  ipcMain.handle('ext:list', () => Object.values(metas).filter(Boolean).map((m) => ({
    key: m.key, name: m.name, version: m.version, description: m.description || '', icon: m.icon || '',
    enabled: !!m.enabled, targets: m.targets || {}, hosts: m.hosts || [], addedAt: m.addedAt || 0,
    status: [...instances.values()].filter((i) => i.key === m.key).map((i) => ({
      svcIds: svcIdsOn(i.partition, i.meta), text: i.badge.text, title: i.badge.title
    }))
  })));

  // Pick a .zip or an unpacked folder, upload it for everyone.
  ipcMain.handle('ext:add', async (_e, kind) => {
    const w = getWin();
    const res = await dialog.showOpenDialog(w, kind === 'folder'
      ? { title: 'Choose the extension folder', properties: ['openDirectory'] }
      : { title: 'Choose an extension .zip', properties: ['openFile'], filters: [{ name: 'Extension', extensions: ['zip'] }] });
    if (res.canceled || !res.filePaths[0]) return { ok: false, canceled: true };
    let tmp = null;
    try {
      let src = res.filePaths[0];
      if (kind !== 'folder') {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gigi-ext-'));
        await unzip(src, tmp);
        src = tmp;
      }
      const dir = findManifestDir(src);
      if (!dir) return { ok: false, error: 'No manifest.json found. Choose a Chrome extension (.zip or its folder).' };
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8').replace(/^﻿/, ''));
      if (!manifest.name) return { ok: false, error: 'The manifest has no name.' };
      const files = listFiles(dir).sort();
      let total = 0;
      const payload = files.map((p) => {
        const buf = fs.readFileSync(path.join(dir, p));
        total += buf.length;
        return { p, d: buf.toString('base64') };
      });
      if (total > MAX_TOTAL_BYTES) return { ok: false, error: 'This extension is larger than 8 MB.' };
      const h = crypto.createHash('sha256');
      payload.forEach((f) => h.update(f.p + '\0' + f.d + '\0'));
      const hash = h.digest('hex').slice(0, 24);
      const key = 'x' + crypto.createHash('sha1').update(String(manifest.name)).digest('hex').slice(0, 12);

      const up = await cloudRequest('PUT', filesUrl(hash), { files: payload });
      if (!up.ok) return { ok: false, error: 'Could not upload — check the internet connection and try again.' };

      const prev = metas[key];
      const meta = {
        key, hash,
        name: String(manifest.name).slice(0, 80),
        version: String(manifest.version || ''),
        description: String(manifest.description || '').slice(0, 300),
        icon: iconDataUrl(dir, manifest),
        hosts: hostsOf(dir, files).slice(0, 20),
        enabled: prev ? !!prev.enabled : true,
        targets: (prev && prev.targets) || {},
        addedAt: Date.now()
      };
      const put = await cloudRequest('PUT', metaItemUrl(key), meta);
      if (!put.ok) return { ok: false, error: 'Could not save — check the internet connection and try again.' };
      metas[key] = meta;
      saveMetaCache();
      reconcile();
      return { ok: true, key, updated: !!prev };
    } catch (err) {
      log('ext: add failed ' + (err && err.stack || err));
      return { ok: false, error: 'Could not read this extension: ' + ((err && err.message) || err) };
    } finally {
      if (tmp) fs.rm(tmp, { recursive: true, force: true }, () => {});
    }
  });

  // Change what everyone gets: on/off, assigned profiles, or remove.
  ipcMain.handle('ext:update', async (_e, key, patch) => {
    const meta = metas[key];
    if (!meta) return false;
    const body = {};
    if (patch && 'enabled' in patch) body.enabled = !!patch.enabled;
    if (patch && patch.target) body[`targets/${patch.target.svcId}`] = patch.target.on ? true : null;
    const res = await cloudRequest('PATCH', metaItemUrl(key), body);
    if (!res.ok) return false;
    if ('enabled' in body) meta.enabled = body.enabled;
    if (patch.target) {
      meta.targets = { ...(meta.targets || {}) };
      if (patch.target.on) meta.targets[patch.target.svcId] = true; else delete meta.targets[patch.target.svcId];
    }
    saveMetaCache();
    reconcile();
    return true;
  });
  ipcMain.handle('ext:remove', async (_e, key) => {
    const meta = metas[key];
    if (!meta) return false;
    const res = await cloudRequest('DELETE', metaItemUrl(key));
    if (!res.ok) return false;
    const stillUsed = Object.values(metas).some((m) => m && m.key !== key && m.hash === meta.hash);
    if (!stillUsed) cloudRequest('DELETE', filesUrl(meta.hash));
    delete metas[key];
    saveMetaCache();
    reconcile();
    return true;
  });

  // ---- Cloud sync of the extension list -------------------------------------
  async function pullMeta() {
    const res = await cloudRequest('GET', META_URL);
    if (!res.ok) return;
    const next = {};
    for (const [k, m] of Object.entries(res.data || {})) {
      if (m && m.hash && m.name) next[k] = { ...m, key: k, targets: m.targets || {} };
    }
    if (JSON.stringify(next) === JSON.stringify(metas)) return;
    metas = next;
    saveMetaCache();
    await reconcile();
    send('ext:changed', null);
  }

  let pullTimer = null;
  const schedulePull = () => {
    if (pullTimer) return;
    pullTimer = setTimeout(() => { pullTimer = null; pullMeta(); }, 300);
  };

  let streamReq = null;
  function stream() {
    try {
      const req = net.request({ method: 'GET', url: META_URL });
      req.setHeader('Accept', 'text/event-stream');
      streamReq = req;
      const decoder = new StringDecoder('utf8');
      let buffer = '';
      let lastEvent = '';
      const again = () => { if (streamReq === req) { streamReq = null; setTimeout(stream, 3000); } };
      req.on('response', (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) { again(); return; }
        res.on('data', (chunk) => {
          buffer += decoder.write(Buffer.from(chunk));
          let nl;
          while ((nl = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
            if (line.startsWith('event:')) lastEvent = line.slice(6).trim();
            else if (line.startsWith('data:') && (lastEvent === 'put' || lastEvent === 'patch')) schedulePull();
          }
        });
        res.on('end', again);
        res.on('error', again);
      });
      req.on('error', again);
      req.end();
    } catch (_) { setTimeout(stream, 5000); }
  }

  function start() {
    pullMeta();
    stream();
    setInterval(pullMeta, 60000);
  }

  return { start, reconcile };
};
