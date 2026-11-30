'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');

// Absolute file:// URL to the webview preload, so the renderer can set it as the
// `preload` attribute on each <webview> without knowing filesystem paths.
const webviewPreloadUrl = pathToFileURL(
  path.join(__dirname, '..', 'renderer', 'webview-preload.js')
).toString();

contextBridge.exposeInMainWorld('hub', {
  webviewPreload: webviewPreloadUrl,
  platform: process.platform,

  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (config) => ipcRenderer.invoke('config:save', config),
  pickGroupIcon: () => ipcRenderer.invoke('group:pick-icon'),
  setNotifyBlock: (partitions) => ipcRenderer.send('notify:block-set', partitions),
  onUpdateStatus: (cb) => ipcRenderer.on('update:status', (_e, payload) => cb(payload)),
  installUpdate: () => ipcRenderer.send('update:install'),
  onConfigUpdated: (cb) => ipcRenderer.on('config:updated', (_e, config) => cb(config)),
  getLoginItem: () => ipcRenderer.invoke('settings:get-login'),
  setLoginItem: (enable) => ipcRenderer.invoke('settings:set-login', enable),
  checkForUpdate: () => ipcRenderer.invoke('update:check').catch(() => false),

  // Extensions (shared with everyone, run on chosen profiles)
  ext: {
    syncProfiles: (map) => ipcRenderer.invoke('ext:sync-profiles', map),
    reportWebview: (svcId, wcId, partition) => ipcRenderer.send('ext:webview', { svcId, wcId, partition }),
    activated: (svcId) => ipcRenderer.send('ext:activated', svcId),
    list: () => ipcRenderer.invoke('ext:list'),
    add: (kind) => ipcRenderer.invoke('ext:add', kind),
    update: (key, patch) => ipcRenderer.invoke('ext:update', key, patch),
    remove: (key) => ipcRenderer.invoke('ext:remove', key),
    onBadge: (cb) => ipcRenderer.on('ext:badge', (_e, p) => cb(p)),
    onOpen: (cb) => ipcRenderer.on('ext:open', (_e, p) => cb(p)),
    onChanged: (cb) => ipcRenderer.on('ext:changed', () => cb())
  },

  setBadge: (count) => ipcRenderer.send('badge:set', count),
  flash: () => ipcRenderer.send('window:flash')
});
