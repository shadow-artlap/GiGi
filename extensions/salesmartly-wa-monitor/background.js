// SaleSmartly WhatsApp Monitor - background service worker
// ค่าทั้งหมดตายตัว: เช็คทุก 30 วิ ตลอด 24 ชม., เตือนซ้ำทุก 10 นาที, เลื่อนเตือนได้ 6 ชม.
importScripts('common.js');

const API = 'https://api.salesmartly.com/sys/project/';
const PAGE_URL = {
  api: 'https://app.salesmartly.com/next/connect/channels/whatsapp-api',
  app: 'https://app.salesmartly.com/next/connect/channels/whatsapp-app',
};
const ALERT_W = 460;
const FLAG = 'flag:'; // storage.local key prefix ต่อเบอร์: { ack: <cat>, snoozeUntil: <ts> }

// ---------- storage helpers ----------
async function isEnabled() {
  const { enabled } = await chrome.storage.local.get('enabled');
  return enabled !== false;
}
async function getState() {
  const { state } = await chrome.storage.local.get('state');
  return state || { accounts: {}, authStatus: 'unknown', authProblemSince: 0, lastCheck: 0, lastError: '', lastAuthAlert: 0 };
}
const saveState = (state) => chrome.storage.local.set({ state });
async function getFlags() {
  const all = await chrome.storage.local.get(null);
  const flags = {};
  for (const [k, v] of Object.entries(all)) if (k.startsWith(FLAG)) flags[k.slice(FLAG.length)] = v;
  return flags;
}

// ---------- scheduling ----------
async function setup() {
  await chrome.alarms.clear('check');
  if (!(await isEnabled())) { await applyDisabled(); return; }
  chrome.alarms.create('check', { periodInMinutes: SSM.CHECK_SEC / 60, delayInMinutes: 0.05 });
}
chrome.runtime.onInstalled.addListener(setup);
chrome.runtime.onStartup.addListener(setup);
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'check') check(); });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.enabled) setup().then(() => changes.enabled.newValue !== false && check());
  // ผู้ใช้กด "รู้แล้ว"/"เตือนอีก 6 ชม." -> อัปเดต badge และปิดหน้าต่างถ้าไม่เหลือรายการ
  if (Object.keys(changes).some((k) => k.startsWith(FLAG))) refreshUi();
});

async function applyDisabled() {
  await closeAlert();
  chrome.action.setBadgeBackgroundColor({ color: '#98a2b3' });
  chrome.action.setBadgeText({ text: 'off' });
  chrome.action.setTitle({ title: 'SaleSmartly WhatsApp Monitor: ปิดอยู่' });
}

// ---------- capture auth header from SaleSmartly's own requests ----------
chrome.webRequest.onSendHeaders.addListener(
  (d) => {
    if (d.tabId < 0) return; // ข้าม request ของ extension เอง
    const headers = {};
    for (const h of d.requestHeaders || []) {
      const n = h.name.toLowerCase();
      if (n === 'cpl') headers.CPL = h.value;
      else if (n === 'client-type') headers['client-type'] = h.value;
    }
    if (!headers.CPL) return;
    const u = new URL(d.url);
    const pid = u.searchParams.get('project_id') || u.searchParams.get('_xma_');
    const uid = u.searchParams.get('_hya_');
    if (pid && uid) saveAuth({ headers, pid, uid });
  },
  { urls: ['https://api.salesmartly.com/*'] },
  ['requestHeaders', 'extraHeaders']
);

async function saveAuth(auth) {
  const { auth: old, badCPL } = await chrome.storage.session.get(['auth', 'badCPL']);
  if (auth.headers.CPL === badCPL) return; // token ที่รู้แล้วว่าหมดอายุ ไม่เก็บซ้ำ
  if (old && old.headers.CPL === auth.headers.CPL && old.pid === auth.pid && old.uid === auth.uid) return;
  await chrome.storage.session.set({ auth: { ...auth, at: Date.now() } });
  const state = await getState();
  if (state.authStatus !== 'ok') check();
}

// ---------- API ----------
async function apiGet(path, auth, params = {}) {
  const u = new URL(API + path);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set('_xma_', auth.pid);
  u.searchParams.set('project_id', auth.pid);
  u.searchParams.set('_hya_', auth.uid);
  u.searchParams.set('_ta_', Date.now());
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(u, { headers: auth.headers, cache: 'no-store', signal: ctrl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (Number(j.code) !== 0) {
      const e = new Error(j.msg || 'code ' + j.code);
      e.code = Number(j.code);
      throw e;
    }
    return j.data;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAll(path, auth) {
  const out = [];
  const size = 50;
  for (let page = 1; page <= 20; page++) {
    const d = await apiGet(path, auth, { page_size: size, page });
    const list = (d && d.list) || [];
    out.push(...list);
    if (list.length < size) break;
  }
  return out;
}

// ---------- main check ----------
let running = false;
async function check() {
  if (running) return;
  running = true;
  try {
    if (await isEnabled()) await doCheck();
  } catch (e) {
    console.error('check failed', e);
  } finally {
    running = false;
  }
}

function setAuthStatus(state, status, now) {
  if (status === 'ok') {
    state.authProblemSince = 0;
    state.lastAuthAlert = 0;
  } else if (state.authStatus !== status || !state.authProblemSince) {
    state.authProblemSince = now;
  }
  state.authStatus = status;
}

async function doCheck() {
  const now = Date.now();
  const state = await getState();
  const { auth } = await chrome.storage.session.get('auth');
  state.lastCheck = now;

  if (!auth) {
    setAuthStatus(state, 'no_token', now);
    await ensureMonitorTab(false);
  } else {
    try {
      const apiList = await fetchAll('whatsapp/get-whatsapp-api-list', auth);
      const appList = await fetchAll('individual-whatsapp/get-whatsapp-list', auth);
      setAuthStatus(state, 'ok', now);
      state.lastError = '';
      mergeAccounts(state, [...apiList.map(SSM.classifyApi), ...appList.map(SSM.classifyApp)], now);
    } catch (e) {
      if (e.code === 1001) {
        await chrome.storage.session.set({ badCPL: auth.headers.CPL });
        await chrome.storage.session.remove('auth');
        setAuthStatus(state, 'expired', now);
        await ensureMonitorTab(true);
      } else {
        setAuthStatus(state, 'error', now);
        state.lastError = String((e && e.message) || e);
      }
    }
  }

  const flags = await getFlags();
  await cleanupFlags(state, flags);
  const active = SSM.activeList(state.accounts, flags, now);
  const authIssue = SSM.authProblem(state, now);

  const accountsDue = active.some((a) => {
    const f = flags[a.id] || {};
    return !a.lastAlert || now - a.lastAlert >= SSM.REMIND_MS || (f.snoozeUntil && a.lastAlert < f.snoozeUntil);
  });
  const authDue = !!authIssue && (!state.lastAuthAlert || now - state.lastAuthAlert >= SSM.REMIND_MS);

  // เสียง: GiGi รวมการตัดสินใจไว้ที่เดียวสำหรับทุกโปรไฟล์ (ป้ายและแถบยังขึ้นตามปกติ)
  const fresh = active.filter((a) => {
    const f = flags[a.id] || {};
    return !a.lastAlert || (f.snoozeUntil && a.lastAlert < f.snoozeUntil);
  });
  // เช็คสถานะไม่ได้ (ยังไม่ล็อกอิน ฯลฯ) มีเสียงแค่ครั้งแรก ไม่ดังซ้ำ
  const sound = fresh.length ? { kind: 'new', keys: fresh.map(soundKey) }
    : accountsDue ? { kind: 'reminder', keys: active.map(soundKey) }
    : authDue && !state.lastAuthAlert ? { kind: 'reminder', keys: [] }
    : null;

  if (accountsDue || authDue) {
    for (const a of active) state.accounts[a.id].lastAlert = now;
    if (authIssue) state.lastAuthAlert = now;
    await saveState(state);
    await raiseAlert(sound);
  } else {
    await saveState(state);
    if (!active.length && !authIssue) await closeAlert();
  }
  // ไม่ขึ้นป้าย '!' ตอนไม่ได้ล็อกอิน (no_token / expired) — ถือเป็นสถานะปกติของการใช้หลายโปรไฟล์
  updateBadge(active.length, authIssue);
}

function mergeAccounts(state, list, now) {
  const next = {};
  for (const acc of list) {
    const prev = state.accounts[acc.id];
    const sameProblem = prev && prev.cat && prev.cat === acc.cat;
    acc.badSince = acc.cat ? (prev && prev.cat ? prev.badSince : now) : null;
    acc.lastAlert = sameProblem ? prev.lastAlert || 0 : 0; // ปัญหาเปลี่ยนประเภท -> เตือนใหม่ทันที
    next[acc.id] = acc;
  }
  state.accounts = next;
}

// ลบ flag ของเบอร์ที่กลับมาปกติแล้ว / ถูกลบออกจาก SaleSmartly / หมดเวลาเลื่อนแล้วและไม่มี ack
async function cleanupFlags(state, flags) {
  const remove = [];
  for (const [id, f] of Object.entries(flags)) {
    const a = state.accounts[id];
    if (state.authStatus === 'ok' && (!a || !a.cat)) remove.push(FLAG + id);
    else if (a && f.ack && f.ack !== a.cat && !f.snoozeUntil) remove.push(FLAG + id);
    if (remove.includes(FLAG + id)) delete flags[id];
  }
  if (remove.length) await chrome.storage.local.remove(remove);
}

// เรียกเมื่อผู้ใช้กดปุ่มในหน้าต่างแจ้งเตือน
async function refreshUi() {
  if (!(await isEnabled())) return;
  const now = Date.now();
  const state = await getState();
  const active = SSM.activeList(state.accounts, await getFlags(), now);
  const authIssue = SSM.authProblem(state, now);
  updateBadge(active.length, authIssue);
  // หน้าต่าง/แถบจะโชว์ "จัดการครบแล้ว" 2 วินาทีแล้วปิดตัวเอง (onDone) — ตรงนี้กันไว้เผื่อไม่มีหน้าไหนเปิดอยู่
  if (!active.length && !authIssue) setTimeout(closeAlert, 2500);
}

// ---------- alert: แถบลอยในหน้าเว็บที่เปิดอยู่ (หลัก) / หน้าต่างแยก (สำรอง) ----------
// หลุดกับเชื่อมต่อค้างสลับกันไปมา นับเป็นปัญหาเดียวกัน
const soundKey = (a) => a.id + ':' + (a.cat === 'connecting' ? 'loggedOut' : a.cat);

async function raiseAlert(sound) {
  if (sound && (!chrome.gigi || (await chrome.gigi.allowSound(sound).catch(() => false)))) playSound();
  // ถึงรอบเตือน -> ขยายแถบกลับมาเต็ม แม้ผู้ใช้จะย่อไว้
  await chrome.storage.local.set({ alertOpen: true, alertMinimized: false, raisedAt: Date.now() });
  let shown = false;
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
    if (tab && (await ensureOverlay(tab.id))) {
      shown = true;
      if (!win.focused) chrome.windows.update(win.id, { drawAttention: true }).catch(() => {});
    }
  } catch (_) { /* ไม่มีหน้าต่าง Chrome ปกติเปิดอยู่ */ }
  if (shown) await closeAlertWindow();
  else await raiseAlertWindow(); // หน้า chrome://, New Tab, Web Store ฯลฯ ใส่แถบไม่ได้
}

async function closeAlert() {
  const { alertOpen } = await chrome.storage.local.get('alertOpen');
  if (alertOpen) await chrome.storage.local.set({ alertOpen: false });
  await closeAlertWindow();
}

// ให้แน่ใจว่าแท็บนี้มี content script (แท็บที่เปิดไว้ก่อนติดตั้ง/อัปเดต extension จะยังไม่มี)
async function ensureOverlay(tabId) {
  const ping = async () => {
    const r = await chrome.tabs.sendMessage(tabId, { target: 'content', type: 'ping' });
    return !!(r && r.ok && r.shown);
  };
  try { if (await ping()) return true; } catch (_) {}
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['common.js', 'alert-ui.js', 'content.js'] });
    return await ping();
  } catch (_) {
    return false;
  }
}

// สลับแท็บระหว่างที่แถบเปิดอยู่ -> ให้แท็บใหม่มีแถบด้วย
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const { alertOpen } = await chrome.storage.local.get('alertOpen');
  if (alertOpen && (await isEnabled())) ensureOverlay(tabId);
});

// ---------- fallback window (top-center of the screen) ----------
async function getAlertWindowId() {
  const { alertWin } = await chrome.storage.session.get('alertWin');
  if (!alertWin) return null;
  try {
    await chrome.windows.get(alertWin);
    return alertWin;
  } catch (_) {
    await chrome.storage.session.remove('alertWin');
    return null;
  }
}

async function raiseAlertWindow() {
  const existing = await getAlertWindowId();
  if (existing) {
    await chrome.windows.update(existing, { focused: true, drawAttention: true });
    chrome.runtime.sendMessage({ target: 'alert', type: 'raised' }).catch(() => {});
    return;
  }
  let left, top = 0;
  try {
    const displays = await chrome.system.display.getInfo();
    const d = displays.find((x) => x.isPrimary) || displays[0];
    left = Math.round(d.workArea.left + (d.workArea.width - ALERT_W) / 2);
    top = d.workArea.top;
  } catch (_) { /* ไม่มีข้อมูลจอ ใช้ตำแหน่งเริ่มต้นของเบราว์เซอร์ */ }
  const w = await chrome.windows.create({
    url: 'alert.html', type: 'popup', focused: true, width: ALERT_W, height: 360,
    ...(left !== undefined ? { left, top } : {}),
  });
  await chrome.storage.session.set({ alertWin: w.id });
}

async function closeAlertWindow() {
  const id = await getAlertWindowId();
  if (id) {
    try { await chrome.windows.remove(id); } catch (_) {}
    await chrome.storage.session.remove('alertWin');
  }
}

chrome.windows.onRemoved.addListener(async (id) => {
  const { alertWin } = await chrome.storage.session.get('alertWin');
  if (alertWin === id) chrome.storage.session.remove('alertWin');
});

// ---------- SaleSmartly tab (เพื่อให้ได้ token) ----------
// ไม่แตะแท็บที่ผู้ใช้เปิดเอง (กันแชทที่กำลังพิมพ์หาย) — เปิด/รีโหลดเฉพาะแท็บที่ extension สร้างเอง
async function ensureMonitorTab(reloadOwn) {
  const { lastTabAction = 0, monitorTab } = await chrome.storage.session.get(['lastTabAction', 'monitorTab']);
  if (Date.now() - lastTabAction < 5 * 60000) return;
  await chrome.storage.session.set({ lastTabAction: Date.now() });

  if (monitorTab) {
    try {
      await chrome.tabs.get(monitorTab);
      if (reloadOwn) await chrome.tabs.reload(monitorTab);
      return;
    } catch (_) { /* แท็บถูกปิดไปแล้ว */ }
  }
  const userTabs = await chrome.tabs.query({ url: 'https://app.salesmartly.com/*' });
  if (userTabs.length) return; // มีแท็บของผู้ใช้อยู่แล้ว รอ token จาก request ปกติของหน้าเว็บ
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    const tab = await chrome.tabs.create({ windowId: win.id, url: PAGE_URL.api, active: false, pinned: true });
    await chrome.storage.session.set({ monitorTab: tab.id });
  } catch (_) {
    const tab = await chrome.tabs.create({ url: PAGE_URL.api, active: false, pinned: true });
    await chrome.storage.session.set({ monitorTab: tab.id });
  }
}

async function openSaleSmartly(kind) {
  const url = PAGE_URL[kind === 'app' ? 'app' : 'api'];
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    await chrome.tabs.create({ windowId: win.id, url, active: true });
    await chrome.windows.update(win.id, { focused: true });
  } catch (_) {
    await chrome.windows.create({ url, type: 'normal', focused: true });
  }
}

// ---------- sound ----------
async function playSound() {
  try {
    const has = chrome.offscreen.hasDocument ? await chrome.offscreen.hasDocument() : false;
    if (!has) {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['AUDIO_PLAYBACK'],
        justification: 'เล่นเสียงเตือนเมื่อ WhatsApp หลุด',
      });
    }
  } catch (_) { /* มีอยู่แล้ว */ }
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'beep' }).catch(() => {});
}

// ---------- badge ----------
function updateBadge(count, authIssue) {
  if (authIssue) {
    chrome.action.setBadgeBackgroundColor({ color: '#f79009' });
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setTitle({ title: 'เช็คสถานะไม่ได้ — เปิดและล็อกอิน SaleSmartly' });
    return;
  }
  chrome.action.setBadgeBackgroundColor({ color: '#d92d20' });
  chrome.action.setBadgeText({ text: count ? String(count) : '' });
  chrome.action.setTitle({ title: count ? `WhatsApp ใช้งานไม่ได้ ${count} เบอร์` : 'WhatsApp ปกติทุกเบอร์' });
}

// ---------- messages ----------
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target) return; // ข้อความถึง offscreen / alert page
  (async () => {
    if (msg.type === 'openSaleSmartly') await openSaleSmartly(msg.kind);
    sendResponse({ ok: true });
  })();
  return true;
});
