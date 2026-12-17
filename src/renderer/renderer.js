'use strict';

// GiGi renderer: groups (workspaces) in the sidebar, each with its own set of
// service tabs (<webview>) and an optional custom icon. The active group and the
// active tab per group are stored in the config, so they persist across restarts.

const servicesEl = document.getElementById('services');
const webviewsEl = document.getElementById('webviews');
const emptyEl = document.getElementById('empty');
const groupBtn = document.getElementById('groupBtn');
const groupDot = document.getElementById('groupDot');

const dialog = document.getElementById('dialog');
const form = document.getElementById('svcForm');
const nameInput = document.getElementById('svcName');
const urlInput = document.getElementById('svcUrl');
const dlgTitle = document.getElementById('dlgTitle');

const groupDialog = document.getElementById('groupDialog');
const groupForm = document.getElementById('groupForm');
const groupNameInput = document.getElementById('groupName');
const groupDlgTitle = document.getElementById('groupDlgTitle');
const groupIconPreview = document.getElementById('groupIconPreview');
const pickIconBtn = document.getElementById('pickIconBtn');
const removeIconBtn = document.getElementById('removeIconBtn');
const dndBtn = document.getElementById('dndBtn');

// config = { version, activeGroupId,
//            groups: [{ id, name, icon?, activeServiceId?, services:[{id,name,url,shared}] }] }
let config = { version: 2, activeGroupId: null, groups: [] };
const views = new Map();           // serviceId -> { webview, button, partition, url, iconUrl }

// Unread counts per service, from the site's own signals. Priority:
//   1. badge — what the site sets with navigator.setAppBadge (exact)
//   2. title — the number in its tab title, e.g. "(3) WhatsApp" (exact)
//   3. notif — notifications since you last looked (estimate, for sites with neither)
// Once a site has shown a badge/title count, we trust that source (0 = read).
const counts = new Map();          // serviceId -> { badge, badgeSeen, title, titleSeen, notif }

// Extension alerts, per extension instance (`key|partition`), as relayed from
// the extension's own toolbar badge: { key, name, icon, svcIds, text, title }.
const extState = new Map();
function extAlertsFor(svcId) {
  return [...extState.values()].filter((p) => p.text && p.svcIds.includes(svcId));
}

function countState(id) {
  let c = counts.get(id);
  if (!c) { c = { badge: 0, badgeSeen: false, title: null, titleSeen: false, notif: 0 }; counts.set(id, c); }
  return c;
}
function unreadOf(id) {
  const c = counts.get(id);
  if (!c) return 0;
  if (c.badgeSeen) return c.badge || 0;
  if (c.titleSeen) return c.title || 0;
  return c.notif;
}
function findService(id) {
  for (const g of config.groups) { const s = g.services.find((x) => x.id === id); if (s) return s; }
  return null;
}
// Is the user looking at this service right now?
function isViewing(id) {
  const g = activeGroup();
  return !!g && g.activeServiceId === id && document.hasFocus() && !document.hidden;
}
function markSeen(id) {
  if (!id) return;
  const c = counts.get(id);
  if (c && c.notif) { c.notif = 0; refreshBadges(); }
}
let editingId = null;              // service id being edited, or null
let groupEditId = null;            // group id being renamed, or null (null = create)
let groupIconDraft;               // dialog's pending icon: undefined=unchanged, null=remove, string=new

// ---- Helpers ----------------------------------------------------------------
const uid = (p = 's') => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

function avatarColor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return `hsl(${h} 42% 46%)`;
}

function normalizeUrl(raw) {
  let u = (raw || '').trim();
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u;
}

function activeGroup() {
  return config.groups.find((g) => g.id === config.activeGroupId) || config.groups[0];
}

// Private: persist:<serviceId>. Shared: persist:shared:<groupId>:<origin> (linked
// only within the group). Each group keeps separate logins for the same site.
function partitionFor(svc, group) {
  if (svc.shared) {
    let origin;
    try { origin = new URL(normalizeUrl(svc.url)).origin; } catch (_) { origin = svc.url; }
    return 'persist:shared:' + group.id + ':' + origin;
  }
  return 'persist:' + svc.id;
}

// User-agent for every webview. We must NOT advertise "Electron" or the app name
// (sites like WhatsApp Web reject or downgrade unknown clients), and we must NOT
// pin a Chrome version (a stale number makes WhatsApp Web warn or refuse). So we
// take this process's own UA — which carries the REAL Chromium version — and drop
// the GiGi/… and Electron/… product tokens. It stays correct across Electron bumps.
function cleanUserAgent() {
  const real = (navigator && navigator.userAgent) || '';
  const stripped = real
    .replace(/\s*(GiGi|Electron)\/\S+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  // Only use it if it still looks like a normal Chrome UA; otherwise fall back.
  if (/Chrome\/\d/.test(stripped) && !/Electron/i.test(stripped)) return stripped;
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
}
const WEBVIEW_UA = cleanUserAgent();

function dropView(id) {
  const entry = views.get(id);
  if (entry) { entry.webview.remove(); entry.button.remove(); views.delete(id); }
}

async function persist() {
  await window.hub.saveConfig(config);
}

// Tell main which partitions must have notifications blocked (muted tabs, or all
// tabs while Do Not Disturb is on). This silences the OS toast + sound at source.
// Silenced sessions (muted tabs, or all during Do Not Disturb). Main uses this
// to mute extension sounds there; counts and alerts stay visible. A Shared
// session counts as silenced when any tab on it is muted.
function syncNotifyBlocks() {
  const state = new Map(); // partition -> silenced?
  config.groups.forEach((g) => g.services.forEach((svc) => {
    const p = partitionFor(svc, g);
    const silenced = !!(config.dnd || svc.muted);
    state.set(p, !!state.get(p) || silenced);
  }));
  window.hub.setNotifyBlock([...state].filter(([, b]) => b).map(([p]) => p));
  config.groups.forEach((g) => g.services.forEach((svc) => applySilence(svc.id)));
}

// A muted tab (or every tab during Do Not Disturb) keeps its unread count, but:
// its page audio is muted (chat sites play their own "ding") and its pop-up
// notifications are swallowed by the page hook (still counted).
function applySilence(id) {
  const entry = views.get(id);
  if (!entry || !entry.ready) return;
  const svc = findService(id);
  const silenced = !!(config.dnd || (svc && svc.muted));
  try { entry.webview.setAudioMuted(silenced); } catch (_) {}
  try { entry.webview.send('gigi:mute', silenced); } catch (_) {}
}

function paintDnd() {
  dndBtn.classList.toggle('on', !!config.dnd);
  dndBtn.title = config.dnd
    ? 'Do Not Disturb is on — click to resume alerts'
    : 'Do Not Disturb — silence all alerts';
}

// Paint a round icon element (letter or image) for a group.
function paintGroupIcon(el, group) {
  el.innerHTML = '';
  if (group && group.icon) {
    const img = document.createElement('img');
    img.src = group.icon;
    el.appendChild(img);
    el.style.background = '#0f1115';
  } else {
    const name = (group && group.name) || '';
    el.textContent = (name.trim()[0] || '?').toUpperCase();
    el.style.background = avatarColor('grp-' + name);
  }
}

// ---- View (webview) creation ------------------------------------------------
function createView(svc, partition) {
  const webview = document.createElement('webview');
  webview.className = 'hidden';
  webview.setAttribute('src', svc.url);
  webview.setAttribute('partition', partition);
  webview.setAttribute('preload', window.hub.webviewPreload);
  webview.setAttribute('allowpopups', 'true');
  // Keep the profile running at full speed while it's not on screen: many chat
  // sites (e.g. valapp.co's inbox) fetch new messages on a timer, and Chromium
  // slows the timers of hidden pages to about once a minute.
  webview.setAttribute('webpreferences', 'backgroundThrottling=no');
  webview.setAttribute('useragent', WEBVIEW_UA);

  // Re-apply mute after every page load (each load starts unmuted).
  webview.addEventListener('dom-ready', () => {
    const entry = views.get(svc.id);
    if (entry && entry.webview === webview) {
      entry.ready = true;
      applySilence(svc.id);
      try { window.hub.ext.reportWebview(svc.id, webview.getWebContentsId(), entry.partition); } catch (_) {}
    }
  });
  webview.addEventListener('page-favicon-updated', (e) => {
    const url = e.favicons && e.favicons[0];
    if (url) setButtonIcon(svc.id, url);
  });
  webview.addEventListener('ipc-message', (e) => {
    const id = svc.id;
    const c = countState(id);
    const before = unreadOf(id);
    if (e.channel === 'title') {
      const n = e.args[0];
      c.title = (typeof n === 'number') ? n : null;
      if (c.title !== null) c.titleSeen = true;
    } else if (e.channel === 'badge') {
      c.badge = Number(e.args[0]) || 0;
      c.badgeSeen = true;
    } else if (e.channel === 'notify') {
      if (!isViewing(id)) c.notif += 1;
    } else {
      return;
    }
    // Read the live service (config may have been replaced since this view was made).
    const live = findService(id);
    const alerts = !config.dnd && !(live && live.muted);
    const grew = unreadOf(id) > before || e.channel === 'notify';
    if (alerts && grew && !isViewing(id)) window.hub.flash();
    refreshBadges();
  });

  const button = document.createElement('button');
  button.className = 'rail-btn';
  button.title = svc.name;
  button.addEventListener('click', () => activate(svc.id));
  button.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    showServiceMenu(ev.clientX, ev.clientY, svc.id);
  });
  button.addEventListener('dragstart', (e) => {
    if (!editingAllowed()) { e.preventDefault(); return; }
    dragId = svc.id; e.dataTransfer.effectAllowed = 'move'; button.classList.add('dragging');
  });
  button.addEventListener('dragend', () => { dragId = null; button.classList.remove('dragging'); });
  button.addEventListener('dragover', (e) => { if (dragId && editingAllowed()) e.preventDefault(); });
  button.addEventListener('drop', (e) => {
    e.preventDefault();
    if (dragId && editingAllowed() && dragId !== svc.id) reorderService(dragId, svc.id);
  });

  const entry = { webview, button, partition, url: svc.url, createdAt: Date.now() };
  views.set(svc.id, entry);
  webviewsEl.appendChild(webview);
  return entry;
}

// ---- Rendering --------------------------------------------------------------
function render() {
  if (!config.groups.length) {
    config.groups.push({ id: uid('g'), name: 'Default', services: [] });
  }
  if (!config.groups.some((g) => g.id === config.activeGroupId)) {
    config.activeGroupId = config.groups[0].id;
  }
  const g = activeGroup();

  // Group button (custom image or letter). Its title is set in refreshBadges.
  paintGroupIcon(groupBtn, g);

  // Resolve + remember the active service for this group (persisted on config).
  const ids = g.services.map((s) => s.id);
  if (!g.activeServiceId || !ids.includes(g.activeServiceId)) {
    g.activeServiceId = (g.services[0] && g.services[0].id) || null;
  }
  const activeId = g.activeServiceId;

  // Keep a live webview for every service in every group, so unread counts and
  // notifications keep working for groups you aren't looking at.
  config.groups.forEach((gr) => gr.services.forEach((svc) => {
    let entry = views.get(svc.id);
    const partition = partitionFor(svc, gr);
    if (entry && entry.partition !== partition) { dropView(svc.id); entry = null; }
    if (!entry) entry = createView(svc, partition);
    // The URL was changed (here or by someone else) → load the new address.
    if (entry.url !== svc.url) { entry.url = svc.url; entry.webview.setAttribute('src', svc.url); }
  }));

  // Sidebar buttons for the active group only.
  servicesEl.innerHTML = '';
  g.services.forEach((svc) => {
    const entry = views.get(svc.id);
    paintButton(svc, entry.button, activeId);
    servicesEl.appendChild(entry.button);
  });

  // Visibility + cleanup of webviews that no longer belong to any group.
  const allIds = new Set(config.groups.flatMap((gr) => gr.services.map((s) => s.id)));
  for (const id of [...views.keys()]) {
    if (!allIds.has(id)) { dropView(id); counts.delete(id); continue; }
    views.get(id).webview.classList.toggle('hidden', id !== activeId);
  }

  emptyEl.classList.toggle('hidden', g.services.length > 0);
  lockBtn.classList.toggle('hidden', !(config.pinHash && !config._unlocked));
  addBtnEl.classList.toggle('hidden', !editingAllowed());
  refreshBadges();
  paintDnd();
  syncNotifyBlocks();
  syncExtProfiles();
}

// Tell main each profile's session and site, so built-in extensions run where they match.
function profileMap() {
  const map = {};
  config.groups.forEach((g) => g.services.forEach((svc) => { map[svc.id] = { partition: partitionFor(svc, g), url: svc.url }; }));
  return map;
}
let lastProfileMap = '';
async function syncExtProfiles() {
  const map = profileMap();
  const key = JSON.stringify(map);
  if (key === lastProfileMap) return;
  lastProfileMap = key;
  reloadForExtensions(await window.hub.ext.syncProfiles(map));
}
// A profile page that was already open when an extension started there
// reloads once, so the extension's page scripts are in it.
function reloadForExtensions(startedPartitions) {
  if (!Array.isArray(startedPartitions) || !startedPartitions.length) return;
  for (const entry of views.values()) {
    if (startedPartitions.includes(entry.partition) && entry.ready && Date.now() - entry.createdAt > 3000) {
      try { entry.webview.reload(); } catch (_) {}
    }
  }
}

function paintButton(svc, button, activeId) {
  const entry = views.get(svc.id);
  const hasIcon = entry && entry.iconUrl;
  button.innerHTML = '';
  if (hasIcon) {
    const img = document.createElement('img');
    img.src = entry.iconUrl;
    img.onerror = () => { entry.iconUrl = null; paintButton(svc, button, activeGroup().activeServiceId); };
    button.appendChild(img);
  } else {
    button.textContent = (svc.name.trim()[0] || '?').toUpperCase();
    button.style.background = avatarColor(svc.name);
  }
  const badge = document.createElement('span');
  badge.className = 'badge hidden';
  button.appendChild(badge);

  if (svc.muted) {
    const mark = document.createElement('span');
    mark.className = 'mute-mark';
    mark.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 6h2.5L9 3v10L5.5 10H3z" fill="currentColor"/><path d="M11 6l4 4M15 6l-4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
    button.appendChild(mark);
  }

  // Extension alert: amber tag, bottom-right — apart from the red unread badge
  // (top-right), the mute mark (top-left) and the shared dot (bottom-left).
  const alerts = extAlertsFor(svc.id);
  if (alerts.length) {
    const tag = document.createElement('span');
    tag.className = 'ext-mark';
    const t = alerts[0].text.trim();
    tag.textContent = /^\d+$/.test(t) ? fmtCount(Number(t)) : (t.length <= 3 ? t : '!');
    button.appendChild(tag);
  }
  button.classList.toggle('ext-alert', alerts.length > 0);

  button.title = svc.name + (svc.muted ? ' — muted on this device' : '')
    + alerts.map((a) => `\n⚠ ${a.name}: ${a.title || a.text}`).join('');
  button.classList.toggle('shared', !!svc.shared);
  button.classList.toggle('muted', !!svc.muted);
  button.classList.toggle('active', svc.id === activeId);
  button.draggable = editingAllowed();
}

function setButtonIcon(id, url) {
  const entry = views.get(id);
  if (!entry) return;
  entry.iconUrl = url;
  let svc = null;
  for (const gr of config.groups) { const f = gr.services.find((s) => s.id === id); if (f) { svc = f; break; } }
  if (svc) {
    paintButton(svc, entry.button, activeGroup().activeServiceId);
    refreshBadges();
  }
}

const fmtCount = (n) => (n > 99 ? '99+' : String(n));
const groupUnread = (g) => g.services.reduce((sum, s) => sum + unreadOf(s.id), 0);

function refreshBadges() {
  const ag = activeGroup();
  if (!ag) return;
  let total = 0;
  let elsewhere = 0;
  config.groups.forEach((g) => {
    const n = groupUnread(g);
    total += n;
    if (g.id !== ag.id) elsewhere += n;
  });

  ag.services.forEach((svc) => {
    const entry = views.get(svc.id);
    const badge = entry && entry.button.querySelector('.badge');
    if (!badge) return;
    const n = unreadOf(svc.id);
    if (n > 0) { badge.textContent = fmtCount(n); badge.classList.remove('hidden'); }
    else badge.classList.add('hidden');
  });

  // Unread waiting in other groups shows on the group button; an extension
  // alert in another group shows as an amber "!" when nothing is unread there.
  const extElsewhere = config.groups.some((g) => g.id !== ag.id && g.services.some((s) => extAlertsFor(s.id).length));
  groupDot.textContent = elsewhere ? fmtCount(elsewhere) : '!';
  groupDot.classList.toggle('ext', !elsewhere && extElsewhere);
  groupDot.classList.toggle('hidden', !elsewhere && !extElsewhere);
  groupBtn.title = `Group: ${ag.name}` + (elsewhere ? ` — ${elsewhere} unread in other groups` : '')
    + (extElsewhere ? ' — an extension needs attention in another group' : '');

  window.hub.setBadge(total);
}

function activate(id) {
  activeGroup().activeServiceId = id;
  try { window.hub.ext.activated(id); } catch (_) {}
  persist();           // remember the open tab across restarts
  render();
  if (document.hasFocus()) markSeen(id);
}

function setActiveGroup(gid) {
  config.activeGroupId = gid;
  persist();           // remember the chosen group across restarts
  render();
  if (document.hasFocus()) markSeen(activeGroup().activeServiceId);
}

// Coming back to the window counts as looking at the open service.
window.addEventListener('focus', () => { const g = activeGroup(); if (g) markSeen(g.activeServiceId); });

// ---- Popup menu (service + group) -------------------------------------------
let menu = document.getElementById('menu');
if (!menu) {
  menu = document.createElement('div');
  menu.id = 'menu';
  menu.className = 'hidden';
  document.body.appendChild(menu);
}
function hideMenu() { menu.classList.add('hidden'); }
window.addEventListener('click', hideMenu);
window.addEventListener('blur', hideMenu);

function openMenu(x, y, items) {
  menu.innerHTML = '';
  items.forEach((it) => {
    if (it.sep) { const d = document.createElement('div'); d.className = 'menu-sep'; menu.appendChild(d); return; }
    if (it.head) { const h = document.createElement('div'); h.className = 'menu-head'; h.textContent = it.head; menu.appendChild(h); return; }
    const b = document.createElement('button');
    b.textContent = it.label;
    if (it.danger) b.className = 'danger';
    if (it.checked) b.classList.add('checked');
    if (it.indent) b.classList.add('indent');
    b.addEventListener('click', (e) => { e.stopPropagation(); hideMenu(); it.fn(); });
    menu.appendChild(b);
  });
  menu.style.left = Math.min(x, window.innerWidth - 270) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - 10) + 'px';
  menu.classList.remove('hidden');
}

// ---- Service context menu ---------------------------------------------------
function showServiceMenu(x, y, id) {
  const g = activeGroup();
  const idx = g.services.findIndex((s) => s.id === id);
  const svc = g.services[idx];
  if (!svc) return;
  const canEdit = editingAllowed();

  // Reload and Mute are local (always available); the rest change the shared setup.
  // Mute only affects this device — others using the same profile still get alerts.
  const items = [
    { label: 'Reload', fn: () => { const v = views.get(id); if (v) v.webview.reload(); } },
    { label: 'Clear cache & reload', fn: () => clearProfileCache(id, false) },
    { label: 'Clear all data & reload (log out)', fn: () => clearProfileCache(id, true) },
    { label: 'Extensions…', fn: () => openExtensions(id) },
    { label: svc.muted ? 'Unmute on this device' : 'Mute on this device', fn: () => {
        svc.muted = !svc.muted; persist(); render();
      } }
  ];

  if (canEdit) {
    items.push({ label: 'Edit…', fn: () => openDialog(id) });
    items.push({ label: svc.shared ? 'Switch to Private' : 'Switch to Shared', fn: () => {
      svc.shared = !svc.shared; dropView(id); persist(); render();
    } });
    items.push({ label: 'Duplicate', fn: () => {
      g.services.splice(idx + 1, 0, { id: uid(), name: svc.name, url: svc.url, shared: !!svc.shared, muted: !!svc.muted });
      persist(); render();
    } });
    if (idx > 0) items.push({ label: 'Move up', fn: () => swap(idx, idx - 1) });
    if (idx < g.services.length - 1) items.push({ label: 'Move down', fn: () => swap(idx, idx + 1) });

    const others = config.groups.filter((gr) => gr.id !== g.id);
    if (others.length) {
      items.push({ sep: true });
      items.push({ head: 'Move to group' });
      others.forEach((tg) => items.push({ indent: true, label: tg.name, fn: () => moveServiceToGroup(id, tg.id) }));
    }
    items.push({ sep: true });
    items.push({ label: 'Remove', danger: true, fn: () => removeService(id) });
  } else {
    items.push({ sep: true });
    items.push({ label: 'Unlock to edit…', fn: promptUnlock });
  }
  openMenu(x, y, items);
}

function swap(i, j) {
  const g = activeGroup();
  [g.services[i], g.services[j]] = [g.services[j], g.services[i]];
  persist();
  render();
}

// Clear a profile's cached web data when a plain reload doesn't fix a buggy site.
// full=false keeps the login and only drops stale caches/service workers; full=true
// wipes everything (logs out on this device). Then reloads the view from a clean state.
async function clearProfileCache(id, full) {
  const g = activeGroup();
  const svc = g.services.find((s) => s.id === id);
  if (!svc) return;
  const partition = partitionFor(svc, g);
  // Shared profiles of the same site in this group use ONE login jar, so a full
  // wipe logs all of them out on this device. Say so, and reload them all.
  const siblings = g.services.filter((s) => s.id !== id && partitionFor(s, g) === partition);
  if (full) {
    let msg = `Clear ALL data for "${svc.name}" on this device? You'll have to log in to this site again.`;
    if (siblings.length) msg += `\n\nThese profiles share the same login and will be logged out too:\n- ${siblings.map((s) => s.name).join('\n- ')}`;
    if (!confirm(msg)) return;
  }
  const ok = await window.hub.clearProfileData(partition, full).catch(() => false);
  const reloadIds = full ? [id, ...siblings.map((s) => s.id)] : [id];
  reloadIds.forEach((sid) => {
    const v = views.get(sid);
    if (v) { try { v.webview.reloadIgnoringCache(); } catch (_) { try { v.webview.reload(); } catch (_) {} } }
  });
  if (!ok) alert('Could not clear data for this profile.');
}

function moveServiceToGroup(id, targetGroupId) {
  const from = activeGroup();
  const idx = from.services.findIndex((s) => s.id === id);
  const target = config.groups.find((gr) => gr.id === targetGroupId);
  if (idx < 0 || !target) return;
  const [svc] = from.services.splice(idx, 1);
  target.services.push(svc);
  if (from.activeServiceId === id) from.activeServiceId = null;
  dropView(id); // rebuild under the target group's partition when that group is opened
  persist();
  render();
}

function removeService(id) {
  const g = activeGroup();
  const svc = g.services.find((s) => s.id === id);
  if (!svc) return;
  if (!confirm(`Remove "${svc.name}" from "${g.name}"? Its local session data stays on disk until cleared.`)) return;
  g.services = g.services.filter((s) => s.id !== id);
  if (g.activeServiceId === id) g.activeServiceId = null;
  persist();
  render();
}

// ---- Group menu -------------------------------------------------------------
function showGroupMenu() {
  const r = groupBtn.getBoundingClientRect();
  const items = [];
  config.groups.forEach((g) => {
    const n = groupUnread(g);
    items.push({ label: n ? `${g.name} (${fmtCount(n)})` : g.name, checked: g.id === config.activeGroupId, fn: () => setActiveGroup(g.id) });
  });
  items.push({ sep: true });
  if (editingAllowed()) {
    items.push({ label: 'New group', fn: () => openGroupDialog(null) });
    items.push({ label: 'Duplicate group (same setup, separate logins)', fn: duplicateActiveGroup });
    items.push({ label: 'Edit group (name & image)', fn: () => openGroupDialog(config.activeGroupId) });
    items.push({ label: 'Delete group', danger: true, fn: deleteActiveGroup });
  } else {
    items.push({ label: 'Unlock to edit…', fn: promptUnlock });
  }
  openMenu(r.right + 6, r.top, items);
}
groupBtn.addEventListener('click', (e) => { e.stopPropagation(); showGroupMenu(); });

dndBtn.addEventListener('click', () => {
  config.dnd = !config.dnd;
  persist();
  paintDnd();
  syncNotifyBlocks();
});

// ---- In-app update notification ---------------------------------------------
const updateToast = document.getElementById('updateToast');
const updateMsg = document.getElementById('updateMsg');
const updateAction = document.getElementById('updateAction');
const updateClose = document.getElementById('updateClose');
const updateDot = updateToast.querySelector('.toast-dot');

function showUpdateToast(msg, { action = false, spin = false } = {}) {
  updateMsg.textContent = msg;
  updateAction.classList.toggle('hidden', !action);
  updateDot.classList.toggle('spin', spin);
  updateToast.classList.remove('hidden');
}
function hideUpdateToast() { updateToast.classList.add('hidden'); }

updateClose.addEventListener('click', hideUpdateToast);
updateAction.addEventListener('click', () => window.hub.installUpdate());

window.hub.onUpdateStatus((p) => {
  if (!p) return;
  if (p.state === 'available') showUpdateToast(`Downloading GiGi ${p.version}…`, { spin: true });
  else if (p.state === 'downloading') showUpdateToast(`Downloading update… ${p.percent}%`, { spin: true });
  else if (p.state === 'ready') showUpdateToast(`GiGi ${p.version} is ready — restart to install.`, { action: true });
  else if (p.state === 'error') hideUpdateToast();
});

function duplicateActiveGroup() {
  const g = activeGroup();
  const copy = {
    id: uid('g'),
    name: g.name + ' copy',
    icon: g.icon || null,
    services: g.services.map((s) => ({ id: uid(), name: s.name, url: s.url, shared: !!s.shared }))
  };
  config.groups.push(copy);
  config.activeGroupId = copy.id;
  persist();
  render();
}

function deleteActiveGroup() {
  const g = activeGroup();
  if (!confirm(`Delete group "${g.name}" and its tab list? Saved logins for its tabs stay on disk until cleared.`)) return;
  config.groups = config.groups.filter((x) => x.id !== g.id);
  if (!config.groups.length) config.groups.push({ id: uid('g'), name: 'Default', services: [] });
  config.activeGroupId = config.groups[0].id;
  persist();
  render();
}

// ---- Group create/edit dialog (name + image) --------------------------------
function openGroupDialog(id) {
  groupEditId = id || null;
  const g = id ? config.groups.find((x) => x.id === id) : null;
  groupDlgTitle.textContent = g ? 'Edit group' : 'New group';
  groupNameInput.value = g ? g.name : '';
  groupIconDraft = g ? (g.icon || null) : null;   // start from existing
  paintGroupIcon(groupIconPreview, { name: groupNameInput.value, icon: groupIconDraft });
  groupDialog.showModal();
  groupNameInput.focus();
}

groupNameInput.addEventListener('input', () => {
  // keep the letter preview in sync while there is no image
  if (!groupIconDraft) paintGroupIcon(groupIconPreview, { name: groupNameInput.value, icon: null });
});

pickIconBtn.addEventListener('click', async () => {
  const data = await window.hub.pickGroupIcon();
  if (data) {
    groupIconDraft = data;
    paintGroupIcon(groupIconPreview, { name: groupNameInput.value, icon: data });
  }
});

removeIconBtn.addEventListener('click', () => {
  groupIconDraft = null;
  paintGroupIcon(groupIconPreview, { name: groupNameInput.value, icon: null });
});

groupForm.addEventListener('submit', (e) => {
  if (e.submitter && e.submitter.value === 'cancel') { groupDialog.close(); return; }
  e.preventDefault();
  const name = groupNameInput.value.trim();
  if (!name) return;
  const icon = groupIconDraft || null;
  if (groupEditId) {
    const g = config.groups.find((x) => x.id === groupEditId);
    if (g) { g.name = name; g.icon = icon; }
  } else {
    const ng = { id: uid('g'), name, icon, services: [] };
    config.groups.push(ng);
    config.activeGroupId = ng.id;
  }
  groupEditId = null;
  groupDialog.close();
  persist();
  render();
});

// ---- Add / edit service dialog ----------------------------------------------
function openDialog(id) {
  editingId = id || null;
  const g = activeGroup();
  const svc = id ? g.services.find((s) => s.id === id) : null;
  dlgTitle.textContent = svc ? 'Edit service' : 'Add a service';
  nameInput.value = svc ? svc.name : '';
  urlInput.value = svc ? svc.url : '';
  const mode = svc && svc.shared ? 'shared' : 'private';
  const radio = form.querySelector(`input[name="mode"][value="${mode}"]`);
  if (radio) radio.checked = true;
  dialog.showModal();
  nameInput.focus();
}

form.addEventListener('submit', (e) => {
  if (e.submitter && e.submitter.value === 'cancel') { dialog.close(); return; }
  e.preventDefault();
  const name = nameInput.value.trim();
  const url = normalizeUrl(urlInput.value);
  if (!name || !url) return;
  const shared = (form.querySelector('input[name="mode"]:checked') || {}).value === 'shared';
  const g = activeGroup();

  if (editingId) {
    const svc = g.services.find((s) => s.id === editingId);
    const before = partitionFor(svc, g);
    svc.name = name; svc.url = url; svc.shared = shared;
    if (partitionFor(svc, g) !== before) dropView(svc.id); // new login jar → rebuild (render loads the URL)
  } else {
    g.services.push({ id: uid(), name, url, shared });
  }
  editingId = null;
  dialog.close();
  persist();
  render();
});

// ---- Settings, admin PIN, drag-reorder --------------------------------------
const settingsBtn = document.getElementById('settingsBtn');
const lockBtn = document.getElementById('lockBtn');
const addBtnEl = document.getElementById('addBtn');
const settingsDialog = document.getElementById('settingsDialog');
const loginToggle = document.getElementById('loginToggle');
const checkUpdateBtn = document.getElementById('checkUpdateBtn');
const updateState = document.getElementById('updateState');
const pinState = document.getElementById('pinState');
const pinButtons = document.getElementById('pinButtons');
const pinDialog = document.getElementById('pinDialog');
const pinForm = document.getElementById('pinForm');
const pinInput = document.getElementById('pinInput');
const pinError = document.getElementById('pinError');
const pinDlgTitle = document.getElementById('pinDlgTitle');

let pinMode = 'unlock'; // 'unlock' | 'set' | 'change'

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Editing the shared setup is allowed when there is no PIN, or this device is unlocked.
function editingAllowed() { return !config.pinHash || !!config._unlocked; }

function openPin(mode, title) {
  pinMode = mode;
  pinDlgTitle.textContent = title;
  pinInput.value = '';
  pinError.textContent = '';
  pinDialog.showModal();
  pinInput.focus();
}
function promptUnlock() { openPin('unlock', 'Enter admin PIN to edit'); }

pinForm.addEventListener('submit', async (e) => {
  if (e.submitter && e.submitter.value === 'cancel') { pinDialog.close(); return; }
  e.preventDefault();
  const val = pinInput.value.trim();
  if (pinMode === 'unlock') {
    const h = val ? await sha256(val) : '';
    if (h && h === config.pinHash) { config._unlocked = true; pinDialog.close(); persist(); render(); refreshPinState(); }
    else pinError.textContent = 'Wrong PIN — try again.';
    return;
  }
  if (!val) { pinError.textContent = 'Enter a PIN.'; return; }
  config.pinHash = await sha256(val);  // set or change → shared with everyone
  config._unlocked = true;
  pinDialog.close();
  persist();
  render();
  refreshPinState();
});

function refreshPinState() {
  const hasPin = !!config.pinHash;
  const unlocked = !!config._unlocked;
  pinButtons.innerHTML = '';
  const add = (label, fn, cls) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = cls || 'ghost'; b.textContent = label;
    b.addEventListener('click', fn); pinButtons.appendChild(b);
  };
  if (!hasPin) {
    pinState.textContent = 'No PIN set — anyone can add, edit or delete the shared setup.';
    add('Set admin PIN', () => openPin('set', 'Set an admin PIN'), 'primary');
  } else if (unlocked) {
    pinState.textContent = 'PIN is set. This device is unlocked and can edit.';
    add('Change PIN', () => openPin('change', 'Set a new admin PIN'));
    add('Remove PIN', () => {
      if (!confirm('Remove the admin PIN? Everyone will be able to edit again.')) return;
      config.pinHash = null; config._unlocked = true; persist(); render(); refreshPinState();
    });
  } else {
    pinState.textContent = 'PIN is set. Editing is locked (view-only on this device).';
    add('Unlock', () => promptUnlock(), 'primary');
  }
}

async function openSettings() {
  try { loginToggle.checked = await window.hub.getLoginItem(); } catch (_) {}
  updateState.textContent = 'Updates install automatically.';
  refreshPinState();
  window.hub.ext.list().then((l) => { extSummary.textContent = l.length ? l.map((e) => e.name).join(', ') : 'None'; }).catch(() => {});
  settingsDialog.showModal();
}

settingsBtn.addEventListener('click', openSettings);
lockBtn.addEventListener('click', promptUnlock);
loginToggle.addEventListener('change', () => window.hub.setLoginItem(loginToggle.checked));
checkUpdateBtn.addEventListener('click', async () => {
  updateState.textContent = 'Checking for updates…';
  await window.hub.checkForUpdate();
  setTimeout(() => { if (updateState.textContent === 'Checking for updates…') updateState.textContent = "You're up to date."; }, 5000);
});

// ---- Extensions (built into GiGi; read-only here) ---------------------------
const extDialog = document.getElementById('extDialog');
const extList = document.getElementById('extList');
const extSummary = document.getElementById('extSummary');
let extFocusSvc = null;   // profile the screen was opened from (highlighted)

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
const svcName = (id) => { const s = findService(id); return s ? s.name : 'a removed profile'; };

function extStatusLine(e) {
  const line = el('p', 'ext-status');
  const alerting = e.status.filter((st) => st.text);
  const running = e.status.reduce((n, st) => n + st.svcIds.length, 0);
  if (alerting.length) {
    line.classList.add('alert');
    line.textContent = alerting.map((st) => `${st.svcIds.map(svcName).join(', ')}: ${st.title || st.text}`).join('  /  ');
  } else if (!e.runsOn.length) {
    line.classList.add('off');
    line.textContent = `Not running: no profile opens ${e.sites.join(', ') || 'its site'}. Add one and it starts by itself.`;
  } else if (running) {
    line.classList.add('ok');
    line.textContent = `Running on ${running} profile${running > 1 ? 's' : ''}. Nothing to report.`;
  } else line.textContent = 'Starting…';
  return line;
}

function extCard(e) {
  const card = el('article', 'ext-card');

  const icon = el('div', 'ext-icon');
  if (e.icon) { const img = el('img'); img.src = e.icon; img.alt = ''; icon.appendChild(img); }
  else { icon.textContent = (e.name.trim()[0] || '?').toUpperCase(); icon.style.background = avatarColor(e.name); }

  const body = el('div', 'ext-body');
  const title = el('div', 'ext-title');
  title.append(el('b', '', e.name), el('span', 'ext-ver', e.version ? 'v' + e.version : ''));
  body.appendChild(title);
  if (e.description) body.appendChild(el('p', 'ext-desc', e.description));
  body.appendChild(extStatusLine(e));

  // The profiles it runs on (decided by their site, not by a setting).
  if (e.runsOn.length) {
    const chips = el('div', 'ext-chips');
    e.runsOn.forEach((sid) => {
      const svc = findService(sid);
      if (!svc) return;
      const g = config.groups.find((gr) => gr.services.includes(svc));
      const chip = el('span', 'ext-chip on');
      if (sid === extFocusSvc) chip.classList.add('focus');
      const dot = el('span', 'ext-chip-dot', (svc.name.trim()[0] || '?').toUpperCase());
      dot.style.background = avatarColor(svc.name);
      chip.append(dot, el('span', 'ext-chip-name', svc.name + (g && config.groups.length > 1 ? ` (${g.name})` : '')));
      chips.appendChild(chip);
    });
    body.appendChild(chips);
  }

  const side = el('div', 'ext-side');
  side.appendChild(el('span', 'ext-builtin', 'Built in'));

  card.append(icon, body, side);
  return card;
}

let extRendering = false;
async function renderExtList() {
  if (extRendering) return;
  extRendering = true;
  try {
    const list = await window.hub.ext.list();
    extList.innerHTML = '';
    if (!list.length) {
      const empty = el('div', 'ext-empty');
      empty.append(el('b', '', 'No extensions in this version'), el('p', 'hint', 'Extensions come with GiGi updates.'));
      extList.appendChild(empty);
    }
    list.forEach((e) => extList.appendChild(extCard(e)));
    extSummary.textContent = list.length ? list.map((e) => e.name).join(', ') : 'None';
  } finally { extRendering = false; }
}

let extRenderTimer = null;
function scheduleExtRender() {
  if (extRenderTimer) return;
  extRenderTimer = setTimeout(() => { extRenderTimer = null; if (extDialog.open) renderExtList(); }, 200);
}

async function openExtensions(svcId) {
  extFocusSvc = svcId || null;
  if (settingsDialog.open) settingsDialog.close();
  await renderExtList();
  extSound.checked = await window.hub.ext.getSound();
  if (!extDialog.open) extDialog.showModal();
}

document.getElementById('openExtBtn').addEventListener('click', () => openExtensions(null));

const extSound = document.getElementById('extSound');
extSound.addEventListener('change', async () => { extSound.checked = await window.hub.ext.setSound(extSound.checked); });

// Alerts from extensions → the profile's tile.
window.hub.ext.onBadge((p) => {
  const k = p.key + '|' + p.partition;
  const prev = extState.get(k);
  if (!p.svcIds.length && !p.text) extState.delete(k); else extState.set(k, p);
  const g = activeGroup();
  if (g) g.services.forEach((svc) => { const e = views.get(svc.id); if (e) paintButton(svc, e.button, g.activeServiceId); });
  refreshBadges();
  // A new or changed alert gets one attention pulse on its tile.
  if (p.text && (!prev || prev.text !== p.text)) {
    p.svcIds.forEach((id) => {
      const e = views.get(id);
      if (!e) return;
      e.button.classList.remove('ext-raise');
      void e.button.offsetWidth;
      e.button.classList.add('ext-raise');
    });
  }
  scheduleExtRender();
});

// The extension opened one of its pages (e.g. a button in its alert) → show it in the profile.
window.hub.ext.onOpen(({ svcId, url }) => {
  const g = config.groups.find((gr) => gr.services.some((s) => s.id === svcId));
  if (!g) return;
  config.activeGroupId = g.id;
  g.activeServiceId = svcId;
  persist();
  render();
  const e = views.get(svcId);
  if (e && /^https?:/i.test(url)) { try { e.webview.loadURL(url); } catch (_) {} }
});

// Drag-reorder service tiles within the active group.
let dragId = null;
function reorderService(fromId, toId) {
  const g = activeGroup();
  const from = g.services.findIndex((s) => s.id === fromId);
  if (from < 0) return;
  const [moved] = g.services.splice(from, 1);
  const to = g.services.findIndex((s) => s.id === toId);
  g.services.splice(to < 0 ? g.services.length : to, 0, moved);
  persist();
  render();
}

addBtnEl.addEventListener('click', () => { if (editingAllowed()) openDialog(null); else promptUnlock(); });
document.getElementById('emptyAdd').addEventListener('click', () => { if (editingAllowed()) openDialog(null); else promptUnlock(); });

// ---- Boot -------------------------------------------------------------------
function normalizeConfig(cfg) {
  if (!cfg || !Array.isArray(cfg.groups)) cfg = { version: 2, activeGroupId: null, groups: [] };
  cfg._rev = Number(cfg._rev) || 0;       // which shared version this view is based on
  cfg.dnd = !!cfg.dnd;
  cfg.pinHash = cfg.pinHash || null;      // shared: whether an admin PIN is set
  cfg._unlocked = !!cfg._unlocked;        // local: did this device enter the PIN
  cfg.groups.forEach((g) => {
    g.id = g.id || uid('g');
    g.name = g.name || 'Group';
    g.icon = g.icon || null;
    g.services = (g.services || []).map((s) => ({
      id: s.id || uid(), name: s.name, url: s.url, shared: !!s.shared, muted: !!s.muted
    }));
    if (g.activeServiceId && !g.services.some((s) => s.id === g.activeServiceId)) g.activeServiceId = null;
  });
  return cfg;
}

// A shared-setup update arrived (another device edited, or main merged our own
// save). Adopt the shared structure only — this device's open tab, active group,
// mutes, Do Not Disturb and unlock stay exactly as they are here, so nothing
// jumps to a different profile.
window.hub.onConfigUpdated((incoming) => {
  if (!incoming) return;
  const next = normalizeConfig(incoming);
  const prevGroups = new Map(config.groups.map((g) => [g.id, g]));
  const muted = new Set();
  config.groups.forEach((g) => g.services.forEach((s) => { if (s.muted) muted.add(s.id); }));

  next.groups.forEach((g) => {
    const prev = prevGroups.get(g.id);
    if (prev && prev.activeServiceId && g.services.some((s) => s.id === prev.activeServiceId)) {
      g.activeServiceId = prev.activeServiceId;
    }
    g.services.forEach((s) => { s.muted = muted.has(s.id); });
  });
  if (config.groups.length) {
    next.activeGroupId = config.activeGroupId;
    next.dnd = config.dnd;
    next._unlocked = config._unlocked;
  }
  config = next;
  render();
});

(async function init() {
  // Load the local cache; the shared cloud config arrives via onConfigUpdated.
  // Don't persist here — that would push this machine's cache over everyone else.
  config = normalizeConfig(await window.hub.getConfig());
  // Load assigned extensions into their profiles before the pages open.
  try {
    lastProfileMap = JSON.stringify(profileMap());
    await Promise.race([window.hub.ext.syncProfiles(profileMap()), new Promise((r) => setTimeout(r, 4000))]);
  } catch (_) {}
  render();
})();
