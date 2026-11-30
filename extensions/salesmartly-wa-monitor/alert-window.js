// หน้าต่างสำรอง (popup window) — ใช้ UI เดียวกับแถบในหน้าเว็บ
(function () {
  const isExt = !!(window.chrome && chrome.storage && chrome.windows);

  function fitWindow() {
    if (!isExt) return;
    requestAnimationFrame(() => {
      const content = document.querySelector('.sheet').getBoundingClientRect().height;
      const frame = Math.max(0, window.outerHeight - window.innerHeight);
      const height = Math.min(Math.ceil(content + frame), screen.availHeight - 24);
      chrome.windows.getCurrent((w) => {
        if (w && Math.abs(w.height - height) > 2) chrome.windows.update(w.id, { height });
      });
    });
  }

  const ui = SSMAlertUI.mount(document.getElementById('mount'), {
    mode: 'window',
    onClose: () => isExt && window.close(),
    onDone: () => isExt && window.close(),
    onRender: (info) => {
      document.title = info.count ? `⚠ WhatsApp ใช้งานไม่ได้ ${info.count} เบอร์` : info.auth ? '⚠ เช็คสถานะไม่ได้' : 'WhatsApp ปกติ';
      fitWindow();
    },
  });

  if (isExt) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg.target === 'alert' && msg.type === 'raised') { ui.raised(); ui.render(); }
    });
  }
})();
