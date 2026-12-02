'use strict';

// GiGi extensions are built into the app: each folder in /extensions (an
// unpacked Chrome extension) ships with GiGi, so every install has the same
// version and nobody can change or remove it from inside the app. To add or
// update one, put its folder in /extensions and release a new GiGi version.
//
// Where it runs: every profile whose site matches the extension. An optional
// gigi.json in the extension folder says which sites, e.g.
//   { "runOn": ["salesmartly.com"] }
// Without it, the sites the extension's own code talks to are used.
//
// Each (extension, profile session) pair is one "instance":
//   - Electron loads the extension into that profile's session, which gives the
//     content scripts, chrome.storage, chrome.runtime messaging and tabs natively.
//   - Its background script runs in a hidden window (gigi-background.html), with
//     ext-shim.js filling in the APIs Electron lacks: alarms, offscreen audio,
//     action badge, windows, webRequest headers, system.display.
//   - Whatever the extension shows on its toolbar badge is relayed to the GiGi
//     renderer and drawn on that profile's tile.

const { BrowserWindow, session, screen, webContents } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const createAlertSound = require('./alert-sound');

const SKIP_FILES = /(^|\/)(\.git|node_modules|__MACOSX)(\/|$)|(^|\/)\.DS_Store$/;

module.exports = function initExtensions(opts) {
  const { app, ipcMain, getWin, log } = opts;

  // Shipped extensions (inside app.asar when packaged; fs reads it transparently).
  const BUILTIN_DIR = path.join(__dirname, '..', '..', 'extensions');
  const ROOT = path.join(app.getPath('userData'), 'extensions'); // unpacked copies Electron can load
  const DATA_DIR = path.join(ROOT, 'state');
  const SHIM = path.join(__dirname, 'ext-shim.js');
  fs.mkdirSync(DATA_DIR, { recursive: true });

  let profiles = {};            // serviceId -> { partition, url } (reported by the renderer)
  let silenced = new Set();     // partitions muted / Do Not Disturb on this device
  const webviews = new Map();   // webContentsId -> { svcId, partition }
  const instances = new Map();  // `${key}|${partition}` -> instance
  const headerHooks = new Set(); // partitions whose session.webRequest is hooked

  // Alert sound on/off for this computer (not shared), and the app-wide limiter.
  const SOUND_FILE = path.join(DATA_DIR, 'sound.json');
  let soundOn = true;
  try { soundOn = JSON.parse(fs.readFileSync(SOUND_FILE, 'utf8')).on !== false; } catch (_) {}
  const allowSound = createAlertSound();
  const isSilent = (partition) => !soundOn || silenced.has(partition);
  const applySilence = () => {
    for (const inst of instances.values()) {
      for (const w of [inst.bg, inst.offscreen, ...inst.popups.values()]) {
        if (w && !w.isDestroyed()) w.webContents.setAudioMuted(isSilent(inst.partition));
      }
    }
  };

  const send = (channel, payload) => {
    const w = getWin();
    if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
  };

  // ---- Reading the shipped extensions ---------------------------------------
  function listFiles(dir, rel = '') {
    const out = [];
    for (const name of fs.readdirSync(path.join(dir, rel))) {
      const r = rel ? rel + '/' + name : name;
      if (SKIP_FILES.test(r)) continue;
      if (fs.statSync(path.join(dir, r)).isDirectory()) out.push(...listFiles(dir, r));
      else out.push(r);
    }
    return out;
  }

  const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, ''));

  function iconDataUrl(dir, manifest) {
    const icons = manifest.icons || (manifest.action && manifest.action.default_icon) || {};
    const pick = typeof icons === 'string' ? icons : (icons['48'] || icons['128'] || icons['32'] || icons['16'] || Object.values(icons)[0]);
    if (!pick) return '';
    try {
      const buf = fs.readFileSync(path.join(dir, pick));
      const ext = path.extname(pick).toLowerCase();
      const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
      return `data:${mime};base64,${buf.toString('base64')}`;
    } catch (_) { return ''; }
  }

  // Sites the extension's own code talks to (fallback when there's no gigi.json).
  function hostsOf(dir, files) {
    const hosts = new Set();
    for (const f of files) {
      if (!/\.(js|json|html)$/i.test(f)) continue;
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const m of text.matchAll(/https?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi)) {
        const h = m[1].toLowerCase();
        if (!/googleapis|gstatic|w3\.org|schema\.org|chrome\.google|example\./.test(h)) hosts.add(h);
      }
    }
    return [...hosts];
  }

  const rootDomain = (host) => String(host || '').toLowerCase().split('.').slice(-2).join('.');

  function loadBuiltins() {
    const out = {};
    let names = [];
    try { names = fs.readdirSync(BUILTIN_DIR); } catch (_) { return out; }
    for (const folder of names) {
      const dir = path.join(BUILTIN_DIR, folder);
      try {
        if (!fs.statSync(dir).isDirectory() || !fs.existsSync(path.join(dir, 'manifest.json'))) continue;
        const manifest = readJson(path.join(dir, 'manifest.json'));
        const files = listFiles(dir).sort();
        const h = crypto.createHash('sha256');
        files.forEach((f) => { h.update(f + '\0'); h.update(fs.readFileSync(path.join(dir, f))); });
        let runOn = null;
        try { runOn = readJson(path.join(dir, 'gigi.json')).runOn; } catch (_) {}
        const sites = (Array.isArray(runOn) && runOn.length ? runOn : hostsOf(dir, files)).map(rootDomain);
        const key = 'b-' + folder.replace(/[^a-z0-9-]/gi, '').toLowerCase();
        out[key] = {
          key, src: dir, files,
          hash: h.digest('hex').slice(0, 24),
          name: String(manifest.name || folder).slice(0, 80),
          version: String(manifest.version || ''),
          description: String(manifest.description || '').slice(0, 300),
          icon: iconDataUrl(dir, manifest),
          sites: [...new Set(sites)]
        };
      } catch (err) {
        log('ext: could not read built-in ' + folder + ': ' + (err && err.message || err));
      }
    }
    return out;
  }

  const builtins = loadBuiltins();

  // Does this profile's site match the extension?
  function runsOn(meta, svcId) {
    const p = profiles[svcId];
    if (!p || !p.url) return false;
    let host = '';
    try { host = new URL(/^[a-z]+:\/\//i.test(p.url) ? p.url : 'https://' + p.url).hostname; } catch (_) { return false; }
    return meta.sites.includes(rootDomain(host));
  }

  // ---- Local unpacked copy of one version -----------------------------------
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
    const manifest = readJson(mfPath);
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
    fs.writeFileSync(mfPath, JSON.stringify(manifest, null, 2));
    fs.writeFileSync(path.join(dir, 'gigi-info.json'), JSON.stringify({ bgPage }));
  }

  function ensureInstalled(meta) {
    const dir = installDir(meta.hash);
    if (fs.existsSync(path.join(dir, 'gigi-info.json'))) return dir;
    const tmp = dir + '.part';
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const rel of meta.files) {
      const out = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, fs.readFileSync(path.join(meta.src, rel)));
    }
    prepareInstall(tmp);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
    return dir;
  }

  // Remove unpacked copies of versions this GiGi no longer ships (and anything
  // left over from older GiGi versions that downloaded extensions from the cloud).
  function cleanupOld() {
    const keep = new Set(Object.values(builtins).map((m) => m.hash).concat(['state']));
    try {
      for (const name of fs.readdirSync(ROOT)) {
        if (!keep.has(name)) fs.rmSync(path.join(ROOT, name), { recursive: true, force: true });
      }
    } catch (_) {}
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
    headerHooks.add(partition);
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
  const svcIdsOn = (partition, meta) =>
    Object.keys(profiles).filter((sid) => profiles[sid].partition === partition && runsOn(meta, sid));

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
    w.webContents.setAudioMuted(isSilent(inst.partition));
    w.webContents.on('render-process-gone', (_e, d) => log(`ext: ${inst.meta.name} ${role} page crashed (${d.reason})`));
    w.loadURL(`chrome-extension://${inst.extId}/${url.replace(/^\/+/, '')}`);
    return w;
  }

  async function startInstance(meta, partition) {
    const id = `${meta.key}|${partition}`;
    const dir = ensureInstalled(meta);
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
    const info = readJson(path.join(dir, 'gigi-info.json'));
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

  // Start/stop instances so each matching profile runs its extensions.
  let reconciling = Promise.resolve([]);
  function reconcile() {
    reconciling = reconciling.then(async () => {
      const wanted = new Map();
      for (const meta of Object.values(builtins)) {
        for (const sid of Object.keys(profiles)) {
          if (runsOn(meta, sid)) wanted.set(`${meta.key}|${profiles[sid].partition}`, { meta, partition: profiles[sid].partition });
        }
      }
      const started = [];
      for (const inst of [...instances.values()]) if (!wanted.has(inst.id)) stopInstance(inst);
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
    .filter(([, v]) => v.partition === inst.partition && runsOn(inst.meta, v.svcId))
    .map(([wcId]) => webContents.fromId(wcId))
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

    'gigi.allowSound': (inst, [d]) => {
      const req = { kind: d && d.kind, keys: ((d && d.keys) || []).map(String) };
      const ring = allowSound({ ...req, silenced: isSilent(inst.partition) });
      if (ring) log(`ext: sound from ${inst.partition} (${req.kind}) ${req.keys.join(' ')}`);
      return ring;
    },

    'webRequest.add': (inst, [id, filter]) => {
      const regexes = ((filter && filter.urls) || []).map(patternToRegex).filter(Boolean);
      inst.headerListeners.push({ id, regexes });
    },
    'webRequest.remove': (inst, [id]) => { inst.headerListeners = inst.headerListeners.filter((l) => l.id !== id); },

    // Per-instance local storage for the shim (first-run flag).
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

  // ---- Renderer → main ------------------------------------------------------
  ipcMain.handle('ext:sync-profiles', async (_e, map) => {
    profiles = {};
    for (const [sid, v] of Object.entries(map && typeof map === 'object' ? map : {})) {
      if (v && v.partition) profiles[sid] = { partition: String(v.partition), url: String(v.url || '') };
    }
    return reconcile();
  });
  ipcMain.on('ext:webview', (_e, { svcId, wcId, partition }) => {
    if (!wcId) return;
    webviews.set(wcId, { svcId, partition });
    const wc = webContents.fromId(wcId);
    if (wc) wc.once('destroyed', () => webviews.delete(wcId));
  });
  ipcMain.on('ext:activated', (_e, svcId) => {
    const entry = [...webviews.entries()].find(([, v]) => v.svcId === svcId);
    if (!entry) return;
    for (const inst of instances.values()) {
      if (!inst.bg || inst.bg.isDestroyed() || !runsOn(inst.meta, svcId) || inst.partition !== entry[1].partition) continue;
      inst.bg.webContents.send('ext:event', { api: 'tabs.onActivated', args: [{ tabId: entry[0], windowId: 1 }] });
    }
  });
  // Muted / Do Not Disturb partitions: silence the extension's sounds there too.
  ipcMain.on('notify:block-set', (_e, list) => {
    silenced = new Set(Array.isArray(list) ? list : []);
    applySilence();
  });
  ipcMain.handle('ext:get-sound', () => soundOn);
  ipcMain.handle('ext:set-sound', (_e, on) => {
    soundOn = !!on;
    try { fs.writeFileSync(SOUND_FILE, JSON.stringify({ on: soundOn })); } catch (err) { log('ext: could not save sound setting ' + err); }
    applySilence();
    return soundOn;
  });

  ipcMain.handle('ext:list', () => Object.values(builtins).map((m) => ({
    key: m.key, name: m.name, version: m.version, description: m.description, icon: m.icon, sites: m.sites,
    runsOn: Object.keys(profiles).filter((sid) => runsOn(m, sid)),
    status: [...instances.values()].filter((i) => i.key === m.key).map((i) => ({
      svcIds: svcIdsOn(i.partition, i.meta), text: i.badge.text, title: i.badge.title
    }))
  })));

  cleanupOld();
  log(`ext: built-in ${Object.values(builtins).map((m) => m.name + ' ' + m.version).join(', ') || 'none'}`);
  return { reconcile };
};
