// เล่นเสียงเตือน (sounds/alert.wav) ทุกครั้งที่มีการแจ้งเตือน
const audio = new Audio('sounds/alert.wav');
audio.preload = 'auto';
audio.volume = 1;

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.target !== 'offscreen' || msg.type !== 'beep') return;
  audio.currentTime = 0;
  audio.play().catch((e) => console.warn('play failed', e));
});
