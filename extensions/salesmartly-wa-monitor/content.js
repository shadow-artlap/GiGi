// แถบแจ้งเตือนลอยกลางขอบบนของหน้าเว็บที่เปิดอยู่
// อยู่ใน Shadow DOM แยกจากหน้าเว็บ: CSS ของเว็บไม่กระทบแถบ และแถบไม่กระทบเว็บ
(function () {
  if (window.__ssmOverlayLoaded) return;
  window.__ssmOverlayLoaded = true;

  const TAG = 'ssm-whatsapp-alert';
  const FONT_ID = 'ssm-whatsapp-alert-font';
  let host = null;
  let ui = null;

  const alive = () => {
    try { return !!chrome.runtime.id; } catch (_) { return false; }
  };

  function ensureFont() {
    // @font-face ใน Shadow DOM ใช้ไม่ได้ ต้องใส่ที่ document (ถ้าเว็บบล็อก จะใช้ฟอนต์ไทยของระบบแทน)
    if (document.getElementById(FONT_ID)) return;
    const link = document.createElement('link');
    link.id = FONT_ID;
    link.rel = 'stylesheet';
    link.href = 'https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Thai:wght@400;500;600;700&family=Prompt:wght@500;600;700&display=swap';
    (document.head || document.documentElement).append(link);
  }

  function show() {
    if (host) return;
    ensureFont();
    host = document.createElement(TAG);
    host.style.cssText = 'all: initial; position: fixed; top: 0; left: 0; width: 0; height: 0; z-index: 2147483647;';
    const root = host.attachShadow({ mode: 'closed' });
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = chrome.runtime.getURL('alert.css');
    const mountPoint = document.createElement('div');
    mountPoint.style.visibility = 'hidden'; // รอ CSS โหลดก่อนค่อยแสดง กันหน้าตาเพี้ยนแวบหนึ่ง
    css.onload = css.onerror = () => { mountPoint.style.visibility = ''; };
    root.append(css, mountPoint);
    document.documentElement.append(host);

    ui = SSMAlertUI.mount(mountPoint, {
      mode: 'overlay',
      onClose: () => alive() && chrome.storage.local.set({ alertOpen: false }),
      onDone: () => alive() && chrome.storage.local.set({ alertOpen: false }),
    });
  }

  function hide() {
    if (!host) return;
    if (ui) ui.destroy();
    host.remove();
    host = null;
    ui = null;
  }

  async function sync() {
    if (!alive()) { hide(); return; }
    try {
      const { alertOpen, enabled } = await chrome.storage.local.get(['alertOpen', 'enabled']);
      if (alertOpen && enabled !== false) show(); else hide();
    } catch (_) {
      hide();
    }
  }

  chrome.storage.onChanged.addListener((c, area) => {
    if (area !== 'local') return;
    if (c.alertOpen || c.enabled) sync();
    if (c.raisedAt && ui) ui.raised();
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.target === 'content' && msg.type === 'ping') {
      sync().then(() => sendResponse({ ok: true, shown: !!host }));
      return true;
    }
  });

  // หน้าเว็บแบบ SPA บางเว็บล้าง <html> ทิ้ง: ใส่แถบกลับถ้าหายไป
  setInterval(() => {
    if (host && !host.isConnected) document.documentElement.append(host);
  }, 2000);

  sync();
})();
