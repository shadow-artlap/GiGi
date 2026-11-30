// UI แจ้งเตือนที่ใช้ร่วมกัน: แถบลอยในหน้าเว็บ (content script) และหน้าต่างสำรอง (alert.html)
// ใช้ var + IIFE เพราะไฟล์นี้อาจถูก inject ซ้ำในหน้าเดิม
var SSMAlertUI = (typeof SSMAlertUI !== 'undefined' && SSMAlertUI) || (function () {
  var FLAG = 'flag:';
  var KIND_TITLE = { api: 'WhatsApp API', app: 'WhatsApp ธรรมดา (สแกน QR)' };
  var IS_EXT = !!(typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local);

  function el(tag, attrs, ...children) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') n.className = v;
      else if (k === 'style') n.style.cssText = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) n.append(c);
    return n;
  }

  function ago(ts, now) {
    if (!ts) return '';
    const m = Math.floor((now - ts) / 60000);
    if (m < 1) return 'เมื่อสักครู่';
    if (m < 60) return `${m} นาทีก่อน`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} ชม. ${m % 60} นาทีก่อน`;
    return new Date(ts).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' });
  }

  var SKELETON = `
    <div class="sheet" role="alertdialog" aria-labelledby="ssm-title" aria-describedby="ssm-sub">
      <header class="band">
        <div class="count" aria-hidden="true">0</div>
        <div class="headline">
          <h1 class="title" id="ssm-title">เบอร์ WhatsApp ใช้งานไม่ได้</h1>
          <p class="sub" id="ssm-sub">ลูกค้าที่ทักมาเบอร์เหล่านี้จะไม่เข้า SaleSmartly จนกว่าจะแก้</p>
        </div>
        <div class="tools">
          <button class="min-btn" type="button" aria-label="ย่อแถบแจ้งเตือน" title="ย่อเหลือแถบเล็ก (ขยายเองเมื่อถึงเวลาเตือนรอบถัดไป)">ย่อ</button>
          <button class="close" type="button" aria-label="ปิดแถบแจ้งเตือน" title="ปิดไว้ก่อน (จะเตือนอีกใน 10 นาทีถ้ายังไม่แก้)">✕</button>
        </div>
        <div class="spectrum" aria-hidden="true"></div>
      </header>
      <button class="pill" type="button" hidden aria-label="ขยายแถบแจ้งเตือน">
        <span class="pill-count">0</span>
        <span class="pill-text">เบอร์ WhatsApp ใช้งานไม่ได้</span>
        <span class="pill-open">ขยาย</span>
        <span class="spectrum" aria-hidden="true"></span>
      </button>
      <div class="auth" hidden></div>
      <main class="groups" aria-live="polite"></main>
      <div class="done" hidden>
        <div class="tick" aria-hidden="true"></div>
        <p>จัดการครบทุกเบอร์แล้ว</p>
      </div>
    </div>`;

  function mount(container, opts) {
    opts = opts || {};
    container.innerHTML = SKELETON;
    const q = (s) => container.querySelector(s);
    const sheet = q('.sheet');
    sheet.classList.add(opts.mode || 'window');
    const leaving = new Set();
    const demoFlags = {};
    let demoMinimized = false;
    let firstRender = true;
    let doneTimer = null;
    let destroyed = false;

    async function load() {
      if (!IS_EXT) return { ...demoData(demoFlags), minimized: demoMinimized };
      const all = await chrome.storage.local.get(null);
      const flags = {};
      for (const [k, v] of Object.entries(all)) if (k.startsWith(FLAG)) flags[k.slice(FLAG.length)] = v;
      return { state: all.state || { accounts: {} }, flags, minimized: !!all.alertMinimized };
    }

    // ย่อ/ขยาย ใช้ร่วมกันทุกแท็บ
    async function setMinimized(v) {
      if (!IS_EXT) { demoMinimized = v; render(); return; }
      try { await chrome.storage.local.set({ alertMinimized: v }); } catch (_) {}
    }

    async function setFlag(id, value) {
      if (!IS_EXT) { demoFlags[id] = value; return; }
      await chrome.storage.local.set({ [FLAG + id]: value });
    }

    function openSS(kind) {
      if (IS_EXT) chrome.runtime.sendMessage({ type: 'openSaleSmartly', kind }).catch(() => {});
    }

    function act(li, a, flag) {
      if (leaving.has(a.id)) return;
      leaving.add(a.id);
      li.querySelectorAll('button').forEach((b) => (b.disabled = true));
      li.style.maxHeight = li.scrollHeight + 'px';
      requestAnimationFrame(() => li.classList.add('leaving'));
      const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
      setTimeout(async () => {
        try { await setFlag(a.id, flag); } catch (_) {}
        leaving.delete(a.id);
        render();
      }, reduce ? 0 : 260);
    }

    function rowFor(a, now) {
      const cat = SSM.CATS[a.cat];
      const why = [cat.hint];
      if (a.cat !== 'disabled' && a.disabled) why.push('และถูกปิดใช้งานใน SaleSmartly');
      const since = a.badSince ? `ตั้งแต่ ${ago(a.badSince, now)}` : '';
      const li = el('li', { class: 'row', 'data-id': a.id, style: `--c: var(--c-${a.cat}); --on: var(--on-${a.cat}); --x: var(--x-${a.cat});` },
        el('div', { class: 'phone' }, SSM.formatPhone(a.phone) || a.name),
        el('span', { class: 'chip' }, cat.label),
        el('div', { class: 'name', title: a.name }, a.name, a.remark ? el('span', { class: 'remark' }, a.remark) : null),
        el('div', { class: 'why' }, why.join(' ') + (since ? ` (${since})` : '')),
        el('div', { class: 'acts' },
          el('button', {
            class: 'btn solid', type: 'button',
            title: 'หยุดเตือนเบอร์นี้ จนกว่าสถานะจะเปลี่ยนหรือกลับมาใช้ได้แล้วหลุดอีก',
            onclick: () => act(li, a, { ack: a.cat }),
          }, 'รู้แล้ว'),
          el('button', {
            class: 'btn line', type: 'button',
            title: 'ซ่อนเบอร์นี้ 6 ชั่วโมง แล้วเตือนอีกครั้งถ้ายังไม่แก้',
            onclick: () => act(li, a, { snoozeUntil: Date.now() + SSM.SNOOZE_MS }),
          }, 'เตือนอีก 6 ชม.')
        )
      );
      return li;
    }

    function authBox(kind, state) {
      const box = q('.auth');
      if (!kind) { box.hidden = true; box.replaceChildren(); return; }
      const text = {
        expired: ['SaleSmartly ออกจากระบบแล้ว', 'ระบบเช็คสถานะ WhatsApp ไม่ได้ จนกว่าจะล็อกอิน SaleSmartly ใหม่', 'ล็อกอิน SaleSmartly'],
        no_token: ['ยังไม่ได้เปิด SaleSmartly', 'เปิด SaleSmartly ที่ล็อกอินไว้ค้างไว้ 1 แท็บ เพื่อให้ระบบเช็คสถานะได้', 'เปิด SaleSmartly'],
        error: ['เชื่อมต่อ SaleSmartly ไม่ได้', `ตรวจอินเทอร์เน็ต แล้วระบบจะลองใหม่ทุก 30 วินาที${state.lastError ? ` (${state.lastError})` : ''}`, 'เปิด SaleSmartly'],
      }[kind];
      box.replaceChildren(
        el('strong', {}, text[0]),
        el('p', {}, text[1]),
        el('button', { class: 'btn solid', type: 'button', onclick: () => openSS('api') }, text[2])
      );
      box.hidden = false;
    }

    async function render() {
      if (destroyed) return;
      let data;
      try { data = await load(); } catch (_) { return; } // extension ถูกรีโหลด
      const { state, flags } = data;
      const now = Date.now();
      const active = SSM.activeList(state.accounts, flags, now);
      const visible = active.filter((a) => !leaving.has(a.id));
      const auth = SSM.authProblem(state, now);

      const n = visible.length;
      const count = q('.count');
      if (n) {
        count.textContent = String(n);
        count.classList.remove('icon');
        q('.title').textContent = 'เบอร์ WhatsApp ใช้งานไม่ได้';
        q('.sub').textContent = 'ลูกค้าที่ทักมาเบอร์เหล่านี้จะไม่เข้า SaleSmartly จนกว่าจะแก้';
      } else if (auth) {
        count.textContent = '!';
        count.classList.add('icon');
        q('.title').textContent = 'เช็คสถานะ WhatsApp ไม่ได้';
        q('.sub').textContent = 'ถ้ามีเบอร์หลุดตอนนี้ ระบบจะยังไม่รู้';
      }
      authBox(auth, state);

      // แถบสเปกตรัม: ช่วงสีตามประเภทปัญหา กว้างตามจำนวนเบอร์ (เรียงจากรุนแรงสุด)
      const counts = {};
      visible.forEach((a) => (counts[a.cat] = (counts[a.cat] || 0) + 1));
      const segs = Object.keys(SSM.CATS)
        .filter((c) => counts[c])
        .map((c) => ({ c, n: counts[c], label: `${SSM.CATS[c].label} ${counts[c]}` }));
      if (!segs.length && auth) segs.push({ c: 'auth', n: 1, label: '' });
      container.querySelectorAll('.spectrum').forEach((bar) => {
        bar.replaceChildren(...segs.map((s) => el('span', { style: `flex: ${s.n}; background: var(--c-${s.c});`, title: s.label })));
      });

      const main = q('.groups');
      if (!leaving.size) {
        main.replaceChildren();
        for (const kind of ['api', 'app']) {
          const items = active.filter((a) => a.kind === kind);
          if (!items.length) continue;
          main.append(el('section', { class: 'group' },
            el('h2', {}, KIND_TITLE[kind], el('small', {}, `${items.length} เบอร์`)),
            el('ul', {}, items.map((a) => rowFor(a, now)))
          ));
        }
      }

      const done = !active.length && !auth;
      q('.done').hidden = !done;
      q('.band').hidden = done;
      main.hidden = done;

      const minimized = data.minimized && !done;
      sheet.classList.toggle('min', minimized);
      q('.pill').hidden = !minimized;
      q('.pill-count').textContent = n ? String(n) : '!';
      q('.pill-text').textContent = n ? 'เบอร์ WhatsApp ใช้งานไม่ได้' : 'เช็คสถานะ WhatsApp ไม่ได้';

      if (done && !doneTimer) doneTimer = setTimeout(() => opts.onDone && opts.onDone(), 2000);
      if (!done && doneTimer) { clearTimeout(doneTimer); doneTimer = null; }
      if (firstRender) { raised(); firstRender = false; }
      if (opts.onRender) opts.onRender({ count: n, auth, done });
    }

    function raised() {
      sheet.classList.remove('raised');
      void sheet.offsetWidth; // เริ่มแอนิเมชันใหม่
      sheet.classList.add('raised');
    }

    q('.close').addEventListener('click', () => opts.onClose && opts.onClose());
    q('.min-btn').addEventListener('click', () => setMinimized(true));
    q('.pill').addEventListener('click', () => setMinimized(false));

    const onStorage = (c, area) => {
      if (area === 'local' && (c.state || c.alertMinimized || Object.keys(c).some((k) => k.startsWith(FLAG)))) render();
    };
    if (IS_EXT) chrome.storage.onChanged.addListener(onStorage);
    const iv = setInterval(render, 30000);
    render();

    return {
      render,
      raised,
      destroy() {
        destroyed = true;
        clearInterval(iv);
        clearTimeout(doneTimer);
        try { if (IS_EXT) chrome.storage.onChanged.removeListener(onStorage); } catch (_) {}
      },
    };
  }

  // ข้อมูลตัวอย่าง (เปิดไฟล์นอก extension เพื่อดูดีไซน์)
  function demoData(flags) {
    const now = Date.now();
    const mk = (kind, id, name, phone, remark, cat, minsAgo, disabled) =>
      ({ id: `${kind}:${id}`, kind, name, phone, remark, cat, disabled: !!disabled, badSince: now - minsAgo * 60000, lastAlert: now });
    const accounts = {};
    [
      mk('api', 1, 'เฮลท์ตี้มีล เดลี่', '+8562022002379', 'ads 3 ufa2bet', 'banned', 95, true),
      mk('api', 2, 'PawPals Market', '+8562028667854', 'ADS 1 UFA2BET', 'loggedOut', 12),
      mk('api', 3, 'Larantha Shop', '+8562096587371', 'ads nn 2 ufa2bet', 'disabled', 40, true),
      mk('app', 4, 'Longlong', '+8562096325185', 'ການຕະຫລາດກ໋ອບ', 'expired', 4),
    ].forEach((a) => (accounts[a.id] = a));
    return { state: { accounts, authStatus: 'ok', lastCheck: now }, flags };
  }

  return { mount };
})();
