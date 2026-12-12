// Shared logic: used by background.js (importScripts) and alert.js (<script>).
// รหัสสถานะอ้างอิงจากโค้ดหน้าเว็บ SaleSmartly (ตรวจ 2026-11-29)
//   WhatsApp API  status: 0 Inactive, 1 Valid, 2 Banned, 3 Flagged, 4 Configuring, 5 Unverified
//                 phone_status: CONNECTED, DISCONNECTED, BANNED, EXPIRED, FLAGGED, NOT_VERIFIED, SYNCHRONIZATION, VERIFIED
//   WhatsApp App  status: 0 Not connected, 1 Active, 2 Expired, 3 Configuring
//                 auth_status: authorized | expired | failed | cancelled | awaiting_scan | pending_auth | ...
//                 runtime_status: running | ready | starting | reconnecting | disconnected | stopped | failed
var SSM = (() => {
  const CHECK_SEC = 30;                       // เช็คทุก 30 วินาที
  const REMIND_MS = 10 * 60 * 1000;           // เตือนซ้ำทุก 10 นาที
  const SNOOZE_MS = 6 * 60 * 60 * 1000;       // ปุ่ม "เตือนอีก 6 ชม."
  const TRANSIENT_GRACE_MS = 3 * 60 * 1000;   // สถานะ "กำลังเชื่อมต่อ" ต้องค้างเกิน 3 นาทีถึงเตือน
  const AUTH_GRACE_MS = 2 * 60 * 1000;        // ยังไม่มี token / เน็ตหลุด ต้องค้างเกิน 2 นาทีถึงเตือน
  const LOGOUT_GRACE_MS = 60 * 1000;          // "ออกจากระบบ" ต้องค้างเกิน 1 นาที (กันเตือนตอนหลุดแว้บเดียว)

  // rank = ลำดับความรุนแรง (น้อย = รุนแรงกว่า)
  const CATS = {
    banned:     { label: 'ถูกแบน',         hint: 'WhatsApp แบนเบอร์นี้แล้ว',                    rank: 1 },
    expired:    { label: 'หมดอายุ',        hint: 'การเชื่อมต่อหมดอายุ ต้องเชื่อมเบอร์ใหม่',         rank: 2 },
    loggedOut:  { label: 'ออกจากระบบ',     hint: 'เบอร์หลุดจาก SaleSmartly ต้องล็อกอินหรือสแกน QR ใหม่', rank: 3 },
    flagged:    { label: 'ถูกติดธง',        hint: 'WhatsApp ติดธงเบอร์นี้ อาจถูกจำกัดการส่ง',       rank: 4 },
    unverified: { label: 'ยังไม่ยืนยัน',     hint: 'เบอร์ยังไม่ผ่านการยืนยันกับ WhatsApp',           rank: 5 },
    connecting: { label: 'เชื่อมต่อค้าง',     hint: 'ค้างสถานะกำลังเชื่อมต่อเกิน 3 นาที',              rank: 6 },
    disabled:   { label: 'ถูกปิด',          hint: 'ถูกปิดใช้งานใน SaleSmartly',                    rank: 7 },
  };

  const str = (v) => (v === undefined || v === null ? '' : String(v));

  function classifyApi(x) {
    const st = str(x.status);
    const ps = str(x.phone_status).toUpperCase();
    let cat = null;
    if (st === '2' || ps === 'BANNED') cat = 'banned';
    else if (ps === 'EXPIRED') cat = 'expired';
    else if (st === '0' || ps === 'DISCONNECTED') cat = 'loggedOut';
    else if (st === '3' || ps === 'FLAGGED') cat = 'flagged';
    else if (st === '5' || ps === 'NOT_VERIFIED') cat = 'unverified';
    else if (st === '4' || ps === 'SYNCHRONIZATION') cat = 'connecting';
    else if (st !== '1') cat = 'loggedOut'; // สถานะที่ไม่รู้จัก ถือว่าใช้งานไม่ได้
    const disabled = str(x.enable_status) === '0';
    // ปิดใช้งานไว้เฉยๆ แต่เบอร์ปกติ → ไม่เตือน (เตือนเฉพาะเมื่อเบอร์มีปัญหาจริง)
    return {
      id: 'api:' + str(x.id),
      kind: 'api',
      name: str(x.channel_name || x.name),
      phone: str(x.phone_number),
      remark: str(x.remark),
      cat,
      disabled,
      detail: `status=${st} phone_status=${ps || '-'} enable=${str(x.enable_status)}`,
    };
  }

  function classifyApp(x) {
    let u = {};
    try { u = (JSON.parse(x.device_info || '{}') || {}).unifyport || {}; } catch (_) { u = {}; }
    const st = str(x.status);
    const auth = str(u.auth_status);
    const rt = str(u.runtime_status);
    // ใช้ status หลักเป็นตัวตัดสิน เหมือนที่หน้า SaleSmartly แสดง ("ใช้งานได้" = 1)
    // รายละเอียดใน device_info (auth/runtime) อาจค้างค่าเก่าหรือเปลี่ยนชั่วคราว
    // ระหว่างที่เบอร์ยังใช้งานได้ จึงใช้เฉพาะตอนที่ status ไม่ใช่ค่าที่รู้จัก
    let cat = null;
    if (st === '1') cat = null;
    else if (st === '2') cat = 'expired';
    else if (st === '0') cat = 'loggedOut';
    else if (st === '3') cat = 'connecting';
    else if (auth === 'expired') cat = 'expired';
    else if (['starting', 'reconnecting'].includes(rt)) cat = 'connecting';
    else cat = 'loggedOut'; // สถานะที่ไม่รู้จัก ถือว่าใช้งานไม่ได้
    const disabled = str(x.enable_status) === '0';
    // ปิดใช้งานไว้เฉยๆ แต่เบอร์ปกติ → ไม่เตือน (เตือนเฉพาะเมื่อเบอร์มีปัญหาจริง)
    const phone = str(x.phone_number);
    return {
      id: 'app:' + str(x.id),
      kind: 'app',
      name: str(x.name),
      phone: phone ? '+' + phone.replace(/^\+/, '') : '',
      remark: str(x.remark),
      cat,
      disabled,
      detail: `status=${st} auth=${auth || '-'} runtime=${rt || '-'}${u.last_error ? ' error=' + u.last_error : ''}`,
    };
  }

  // บัญชีนี้ควรอยู่ในหน้าต่างแจ้งเตือนตอนนี้หรือไม่
  function isActive(a, flag, now) {
    if (!a || !a.cat) return false;
    const f = flag || {};
    if (f.ack && f.ack === a.cat) return false;            // กด "รู้แล้ว" สำหรับปัญหานี้แล้ว
    if (f.snoozeUntil && f.snoozeUntil > now) return false; // เลื่อนเตือน 6 ชม.
    if (a.cat === 'connecting' && now - (a.badSince || now) < TRANSIENT_GRACE_MS) return false;
    // หลุดแว้บเดียวแล้วกลับมาเอง (เช่น ตอนเบอร์กำลังต่อใหม่) ไม่ต้องเตือน: ต้องค้างเกิน 1 นาที
    if (a.cat === 'loggedOut' && now - (a.badSince || now) < LOGOUT_GRACE_MS) return false;
    return true;
  }

  function activeList(accounts, flags, now) {
    return Object.values(accounts || {})
      .filter((a) => isActive(a, flags[a.id], now))
      .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'api' ? -1 : 1) || CATS[a.cat].rank - CATS[b.cat].rank || a.name.localeCompare(b.name));
  }

  function authProblem(state, now) {
    const s = state || {};
    // การไม่ได้ล็อกอิน SaleSmartly (ยังไม่เปิด = no_token / ออกจากระบบ = expired) ถือเป็น
    // เรื่องปกติ: GiGi ใช้ร่วมหลายโปรไฟล์ โปรไฟล์ที่ไม่ใช่งานของตัวเองก็ไม่ได้ล็อกอินอยู่แล้ว
    // จึงไม่เตือน (ไม่เด้ง ไม่มีเสียง ไม่ขึ้นป้าย). เตือนเฉพาะ 'error' = เชื่อมต่อไม่ได้จริง
    // (เน็ตมีปัญหา) ทั้งที่ล็อกอินอยู่ ซึ่งเป็นสิ่งที่ผู้ใช้ควรรู้.
    if (s.authStatus !== 'error') return null;
    if (now - (s.authProblemSince || now) < AUTH_GRACE_MS) return null;
    return s.authStatus;
  }

  // "+8562028668306" -> "+856 20 2866 8306"
  const CC = ['856', '855', '880', '66', '95', '84', '60', '65', '62', '63', '86', '91', '44', '1'];
  function formatPhone(p) {
    const d = str(p).replace(/[^\d]/g, '');
    if (!d) return str(p);
    const cc = CC.find((c) => d.startsWith(c)) || '';
    const rest = d.slice(cc.length);
    const head = rest.slice(0, 2);
    const tail = rest.slice(2);
    const groups = [];
    for (let i = tail.length; i > 0; i -= 4) groups.unshift(tail.slice(Math.max(0, i - 4), i));
    return [cc ? '+' + cc : '', head, ...groups].filter(Boolean).join(' ');
  }

  return { CHECK_SEC, REMIND_MS, SNOOZE_MS, TRANSIENT_GRACE_MS, AUTH_GRACE_MS, CATS, classifyApi, classifyApp, isActive, activeList, authProblem, formatPhone };
})();
if (typeof module !== 'undefined') module.exports = SSM;
