'use strict';

// Preload for an extension's own pages in GiGi (its background page, offscreen
// document and popup windows). Electron already provides chrome.runtime,
// chrome.storage, chrome.tabs.sendMessage and chrome.scripting; this fills in
// what Chrome extensions commonly use and Electron doesn't have, backed by the
// main process (extensions.js):
//   alarms · action/browserAction badge · offscreen · windows · tabs.query/get/create
//   webRequest.onSendHeaders · system.display · notifications · runtime.onInstalled/onStartup

const { ipcRenderer } = require('electron');

const argOf = (name) => {
  const a = process.argv.find((x) => x.startsWith(name));
  return a ? a.slice(name.length) : '';
};
const ROLE = argOf('--gigi-ext-role=');

const call = (api, ...args) => ipcRenderer.invoke('ext:call', api, args);

function makeEvent() {
  const ls = new Set();
  return {
    addListener: (f) => { if (typeof f === 'function') ls.add(f); },
    removeListener: (f) => ls.delete(f),
    hasListener: (f) => ls.has(f),
    hasListeners: () => ls.size > 0,
    _fire: (...a) => ls.forEach((f) => { try { f(...a); } catch (e) { console.error(e); } })
  };
}

// Chrome APIs take either a trailing callback or return a promise.
function api(fn) {
  return (...args) => {
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    const p = Promise.resolve().then(() => fn(...args));
    if (cb) { p.then((r) => cb(r), (e) => { console.warn(e); cb(undefined); }); return undefined; }
    return p;
  };
}
const remote = (name) => api((...args) => call(name, ...args));

// Copy a native namespace into a plain object we can extend (native binding
// objects don't always allow their members to be replaced).
function wrap(native) {
  const out = {};
  if (!native) return out;
  for (const k of Object.keys(native)) {
    const v = native[k];
    out[k] = typeof v === 'function' ? v.bind(native) : v;
  }
  return out;
}

function promised(nativeFn) {
  // Electron's native callback-style call → promise (with runtime.lastError).
  return (...args) => {
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    const p = new Promise((resolve, reject) => {
      try {
        nativeFn(...args, (res) => {
          const err = window.chrome && window.chrome.runtime && window.chrome.runtime.lastError;
          if (err) reject(new Error(err.message || String(err))); else resolve(res);
        });
      } catch (e) { reject(e); }
    });
    if (cb) { p.then(cb, () => cb(undefined)); return undefined; }
    return p;
  };
}

function install() {
  const native = window.chrome || {};
  const chrome = {};
  for (const k of Object.keys(native)) chrome[k] = native[k];

  // ---- runtime ----
  const runtime = wrap(native.runtime);
  runtime.onInstalled = makeEvent();
  runtime.onStartup = makeEvent();
  Object.defineProperty(runtime, 'lastError', { get: () => native.runtime && native.runtime.lastError, configurable: true });
  Object.defineProperty(runtime, 'id', { get: () => native.runtime && native.runtime.id, configurable: true });
  chrome.runtime = runtime;

  // ---- alarms (kept in this page; re-created by the extension on startup) ----
  const alarms = new Map();
  const onAlarm = makeEvent();
  const fireAlarm = (name) => {
    const a = alarms.get(name);
    if (!a) return;
    onAlarm._fire({ ...a.info });
    if (a.info.periodInMinutes) {
      a.info.scheduledTime = Date.now() + a.info.periodInMinutes * 60000;
    } else alarms.delete(name);
  };
  chrome.alarms = {
    create: api((name, info) => {
      if (typeof name === 'object') { info = name; name = ''; }
      name = name || '';
      info = info || {};
      const old = alarms.get(name);
      if (old) { clearTimeout(old.t1); clearInterval(old.t2); }
      const period = Number(info.periodInMinutes) || 0;
      const delayMs = info.when ? Math.max(0, info.when - Date.now())
        : (Number(info.delayInMinutes) || period) * 60000;
      const a = { info: { name, scheduledTime: Date.now() + delayMs, ...(period ? { periodInMinutes: period } : {}) } };
      a.t1 = setTimeout(() => {
        fireAlarm(name);
        if (period && alarms.get(name) === a) a.t2 = setInterval(() => fireAlarm(name), period * 60000);
      }, delayMs);
      alarms.set(name, a);
    }),
    clear: api((name) => {
      const a = alarms.get(name || '');
      if (!a) return false;
      clearTimeout(a.t1); clearInterval(a.t2); alarms.delete(name || '');
      return true;
    }),
    clearAll: api(() => { for (const n of [...alarms.keys()]) { const a = alarms.get(n); clearTimeout(a.t1); clearInterval(a.t2); } alarms.clear(); return true; }),
    get: api((name) => { const a = alarms.get(name || ''); return a ? { ...a.info } : undefined; }),
    getAll: api(() => [...alarms.values()].map((a) => ({ ...a.info }))),
    onAlarm
  };

  // ---- action badge → shown on the profile's tile in GiGi ----
  const action = {
    setBadgeText: remote('action.setBadgeText'),
    setBadgeBackgroundColor: remote('action.setBadgeBackgroundColor'),
    setBadgeTextColor: api(() => {}),
    setTitle: remote('action.setTitle'),
    getBadgeText: remote('action.getBadgeText'),
    getTitle: remote('action.getTitle'),
    setIcon: api(() => {}),
    setPopup: api(() => {}),
    enable: api(() => {}),
    disable: api(() => {}),
    onClicked: makeEvent()
  };
  chrome.action = action;
  chrome.browserAction = action;

  // ---- tabs: the profile's page is the extension's tab ----
  const tabs = wrap(native.tabs);
  if (native.tabs && native.tabs.sendMessage) tabs.sendMessage = promised(native.tabs.sendMessage.bind(native.tabs));
  tabs.query = remote('tabs.query');
  tabs.get = remote('tabs.get');
  tabs.reload = remote('tabs.reload');
  tabs.create = remote('tabs.create');
  tabs.update = remote('tabs.update');
  tabs.onActivated = makeEvent();
  tabs.onUpdated = tabs.onUpdated || makeEvent();
  tabs.onRemoved = tabs.onRemoved || makeEvent();
  chrome.tabs = tabs;

  if (native.scripting) {
    const scripting = wrap(native.scripting);
    if (native.scripting.executeScript) {
      const exec = native.scripting.executeScript.bind(native.scripting);
      scripting.executeScript = (...args) => {
        try {
          const r = exec(...args);
          if (r && typeof r.then === 'function') return r;
        } catch (_) { /* fall through to callback form */ }
        return promised(exec)(...args);
      };
    }
    chrome.scripting = scripting;
  }

  // ---- windows ----
  chrome.windows = {
    WINDOW_ID_NONE: -1,
    WINDOW_ID_CURRENT: -2,
    getLastFocused: remote('windows.getLastFocused'),
    getCurrent: remote('windows.getCurrent'),
    getAll: remote('windows.getAll'),
    get: remote('windows.get'),
    update: remote('windows.update'),
    create: remote('windows.create'),
    remove: remote('windows.remove'),
    onRemoved: makeEvent(),
    onFocusChanged: makeEvent(),
    onCreated: makeEvent()
  };

  // ---- offscreen documents (used for playing sounds) ----
  chrome.offscreen = {
    Reason: new Proxy({}, { get: (_t, k) => String(k) }),
    hasDocument: remote('offscreen.hasDocument'),
    createDocument: remote('offscreen.createDocument'),
    closeDocument: remote('offscreen.closeDocument')
  };

  // ---- webRequest.onSendHeaders (read the request headers a site sends) ----
  const headerListeners = new Map();
  const webRequest = wrap(native.webRequest);
  webRequest.onSendHeaders = {
    addListener: (f, filter) => {
      const id = Math.random().toString(36).slice(2);
      headerListeners.set(id, f);
      call('webRequest.add', id, filter || { urls: ['<all_urls>'] });
    },
    removeListener: (f) => {
      for (const [id, g] of headerListeners) if (g === f) { headerListeners.delete(id); call('webRequest.remove', id); }
    },
    hasListener: (f) => [...headerListeners.values()].includes(f),
    hasListeners: () => headerListeners.size > 0
  };
  chrome.webRequest = webRequest;

  // GiGi only: one decision for all profiles on whether an alert may ring.
  chrome.gigi = { allowSound: remote('gigi.allowSound') };

  chrome.system = { display: { getInfo: remote('system.display.getInfo') } };

  // ---- notifications (basic) ----
  chrome.notifications = {
    create: api((id, opts) => {
      if (typeof id === 'object') { opts = id; id = ''; }
      try { new Notification((opts && opts.title) || '', { body: (opts && opts.message) || '', silent: true }); } catch (_) {}
      return id || Math.random().toString(36).slice(2);
    }),
    clear: api(() => true),
    onClicked: makeEvent(),
    onClosed: makeEvent(),
    onButtonClicked: makeEvent()
  };

  Object.defineProperty(window, 'chrome', { value: chrome, configurable: true, writable: true });

  // A MV3 service worker's importScripts() files are already loaded as <script>s.
  if (typeof window.importScripts !== 'function') window.importScripts = () => {};

  // ---- events from the main process ----
  ipcRenderer.on('ext:event', (_e, { api: name, id, args }) => {
    if (name === 'webRequest.onSendHeaders') { const f = headerListeners.get(id); if (f) f(...args); }
    else if (name === 'tabs.onActivated') tabs.onActivated._fire(...args);
    else if (name === 'windows.onRemoved') chrome.windows.onRemoved._fire(...args);
  });

  // ---- install / startup events, once the background script registered them ----
  if (ROLE === 'background') {
    window.addEventListener('load', async () => {
      let state = {};
      try { state = (await call('shim.state.get')) || {}; } catch (_) {}
      if (!state.installed) {
        runtime.onInstalled._fire({ reason: 'install' });
        call('shim.state.set', { ...state, installed: true });
      } else {
        runtime.onStartup._fire();
      }
    });
  }
}

// Extension bindings are attached as the page's context is created; install as
// soon as they are present.
if (window.chrome && window.chrome.runtime && window.chrome.runtime.id) install();
else {
  let done = false;
  const tryInstall = () => { if (!done && window.chrome && window.chrome.runtime) { done = true; install(); } };
  tryInstall();
  if (!done) { document.addEventListener('readystatechange', tryInstall, { once: true }); }
}
