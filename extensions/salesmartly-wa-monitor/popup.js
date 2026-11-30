const box = document.getElementById('enabled');
const state = document.getElementById('state');

function show(on) {
  box.checked = on;
  state.textContent = on ? 'เปิดอยู่ ตรวจทุก 30 วินาที ตลอด 24 ชม.' : 'ปิดอยู่ ไม่มีการตรวจและไม่แจ้งเตือน';
}

chrome.storage.local.get('enabled').then(({ enabled }) => show(enabled !== false));
box.addEventListener('change', () => {
  show(box.checked);
  chrome.storage.local.set({ enabled: box.checked });
});
