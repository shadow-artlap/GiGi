# SaleSmartly WhatsApp Login Monitor (Chrome Extension)

แจ้งเตือนเมื่อบัญชี WhatsApp ที่เชื่อมกับ SaleSmartly หลุดการล็อกอิน / ถูกแบน / ตัดการเชื่อมต่อ
ครอบคลุม 2 แบบ:

| แบบ | หน้าเว็บ | ตอนนี้มี |
|---|---|---|
| WhatsApp API | `https://app.salesmartly.com/next/connect/channels/whatsapp-api` | 8 บัญชี (7 ปกติ, 1 Banned) |
| WhatsApp App (สแกน QR / ใส่โค้ด, Cloud) | `https://app.salesmartly.com/next/connect/channels/whatsapp-app` | 1 บัญชี (ปกติ) |

---

## 1. ข้อมูลที่ค้นพบจากระบบจริง (ตรวจเมื่อ 2026-11-29)

### 1.1 API ที่ใช้
Host: `https://api.salesmartly.com/sys/project/`
Query ที่ต้องแนบทุกครั้ง: `_xma_=<project_id>&project_id=<project_id>&_hya_=<sys_user_id>`
(บัญชีนี้: project_id = `637695`, sys_user_id = `1028857`)

| ใช้ทำอะไร | Endpoint (GET) |
|---|---|
| รายการ WhatsApp API | `whatsapp/get-whatsapp-api-list?page_size=50&page=1` |
| สรุปจำนวน WhatsApp API | `whatsapp/get-available-count` → `total, valid_count, banned_count, flag_count, pending_count, not_verify_count, not_active_count` |
| รายการ WhatsApp App | `individual-whatsapp/get-whatsapp-list?page_size=50&page=1` |
| สรุปจำนวน WhatsApp App | `individual-whatsapp/get-available-count` → `total, valid_count, invalid_count, pending_count, none_count` |

### 1.2 การยืนยันตัวตน
- ต้องมี header **`CPL`** (ค่า 32 ตัวอักษร) ร่วมกับ cookie — ถ้าไม่มีจะได้ `{"code":1001,"msg":"登录失败，请重新登录"}` (ล็อกอินล้มเหลว)
- `CPL` **ไม่ได้เก็บใน localStorage** → Extension จะดักค่า header นี้จาก request ที่เว็บ SaleSmartly ส่งเองด้วย `chrome.webRequest.onSendHeaders` (เก็บไว้ใน `chrome.storage.session` เท่านั้น ไม่ส่งออกนอกเครื่อง)
- `project_id` / `_hya_` ก็ดึงจาก URL ของ request เดียวกันได้ ไม่ต้องให้ผู้ใช้กรอก
- ถ้าได้ `code: 1001` → แปลว่า session SaleSmartly หมด → เตือน "กรุณาเปิด/ล็อกอิน SaleSmartly ใหม่"

### 1.3 field สถานะ

**WhatsApp API** (`data.list[]`)
| field | ค่าปกติ | ค่าที่เจอเมื่อผิดปกติ |
|---|---|---|
| `status` | `"1"` (Valid-Connected) | `"2"` = Banned (เจอจริง) |
| `phone_status` | `"CONNECTED"` | `"DISCONNECTED"` |
| `enable_status` | `"1"` | `"0"` (ถูกปิด) |
| `ban_time`, `flag_time` | `"0"` | > 0 |
| `code_verification_status` | `VERIFIED` | `EXPIRED` (เจอใน 2 บัญชีที่ยังใช้งานได้ → แค่แสดง ไม่เตือน) |
| อื่นๆ | `name`, `phone_number`, `remark`, `quality_rating`, `message_limit` | |

**WhatsApp App** (`data.list[]`)
| field | ค่าปกติ | ผิดปกติ |
|---|---|---|
| `status` | `"1"` | ค่าอื่น (invalid / pending) |
| `enable_status` | `"1"` | `"0"` |
| `device_info` (JSON string) → `unifyport.auth_status` | `authorized` | อื่นๆ เช่น unauthorized/logged out |
| `device_info` → `unifyport.runtime_status` | `running` | อื่นๆ |
| `device_info` → `unifyport.last_error` | `""` | มีข้อความ error |
| อื่นๆ | `name`, `phone_number`, `remark`, `status_time` | |

### 1.4 กฎการแจ้งเตือน (ฉบับแรก)
- API: เตือนถ้า `status != "1"` **หรือ** `phone_status != "CONNECTED"`
- App: เตือนถ้า `status != "1"` **หรือ** `auth_status != "authorized"` **หรือ** `runtime_status != "running"`
- บัญชีที่ `enable_status = "0"` (ปิดเอง) → ตั้งค่าได้ว่าจะข้ามหรือไม่ (ค่าเริ่มต้น: ข้าม)
- เตือนตอนเปลี่ยนจากปกติ → ผิดปกติ, เตือนซ้ำทุก X นาที, แจ้ง "กลับมาปกติแล้ว" เมื่อแก้เสร็จ
- บัญชีที่ผิดปกติอยู่แล้วตอนติดตั้ง (เช่น เฮลท์ตี้มีล เดลี่ = Banned) → แสดงใน popup แต่กด "ไม่ต้องเตือน" ได้

---

## 2. สถาปัตยกรรม

```
[แท็บ SaleSmartly ที่ล็อกอินอยู่]  ──(request ปกติของเว็บ)──►  api.salesmartly.com
          │
   chrome.webRequest.onSendHeaders  → เก็บ CPL + project_id + user_id
          ▼
[background.js]  chrome.alarms ทุก N นาที
   → fetch get-whatsapp-api-list + get-whatsapp-list (credentials + CPL)
   → เทียบกับสถานะรอบก่อน (chrome.storage.local)
   → ผิดปกติ: Notification + เสียง (offscreen) + Badge แดง + (ตัวเลือก) Telegram
   → code 1001: เตือนให้ล็อกอิน SaleSmartly ใหม่
```

ต้องเปิดแท็บ SaleSmartly ค้างไว้ (หรือเปิดอย่างน้อย 1 ครั้งหลังเปิดเบราว์เซอร์) เพื่อให้ได้ CPL — ถ้าไม่มี CPL extension จะเปิดแท็บ SaleSmartly แบบเบื้องหลังให้อัตโนมัติ (pinned tab)

## 3. โครงสร้างไฟล์ (Manifest V3)

```
salesmartly-wa-monitor/
├── manifest.json     # permissions: alarms, notifications, storage, webRequest, offscreen, tabs
│                     # host_permissions: https://app.salesmartly.com/*, https://api.salesmartly.com/*
├── background.js
├── offscreen.html/.js
├── popup.html/.js    # รายการบัญชีทั้ง 2 แบบ + สถานะ + เวลาเช็คล่าสุด + ปุ่มเช็คตอนนี้
├── options.html/.js  # ความถี่, เตือนซ้ำ, เวลาทำงาน, บัญชีที่ข้าม, Telegram bot token/chat id
├── icons/
└── sounds/alert.mp3
```

## 4. ขั้นตอนพัฒนา
> v2 (2026-11-29): ค่าตายตัว 30 วิ/10 นาที, หน้าต่างแจ้งเตือนกลางขอบบน, ปุ่ม รู้แล้ว / เตือนอีก 6 ชม., popup เหลือแค่สวิตช์ — ดู README.md (เนื้อหาด้านล่างเป็นแผนเดิม v1)
>
> สถานะ v1: เขียนโค้ดข้อ 2–5 เสร็จแล้ว (ดู README.md) · ทดสอบ parser กับ API จริงผ่าน · ยืนยันแล้วว่าใช้แค่ header `CPL` ก็พอ (ไม่ต้องใช้ cookie) · ยังไม่ได้ทดสอบโหลดใน Chrome จริง

1. ~~เก็บข้อมูลหน้าเว็บ/API~~ ✅ เสร็จแล้ว
2. manifest + background: ดัก CPL, เรียก 2 API, normalize เป็น `{id, kind: api|app, name, phone, ok, reason}`
3. เปรียบเทียบสถานะ + notification + badge + เสียง
4. popup + options
5. Telegram (ถ้าต้องการ)
6. ทดสอบ: จำลองสถานะผิดปกติ + ทดสอบกับบัญชีที่ Banned อยู่จริง

## 5. สิ่งที่ยังต้องการจากผู้ใช้
- [ ] ช่องทางเตือน: Chrome notification + เสียงพอไหม หรือเอา Telegram / LINE / Discord ด้วย
- [ ] เช็คทุกกี่นาที (แนะนำ 2 นาที) / เตือนซ้ำทุกกี่นาที (แนะนำ 10 นาที)
- [ ] เตือน 24 ชม. หรือเฉพาะเวลางาน
- [ ] บัญชีที่ปิดอยู่ / Banned อยู่แล้ว ให้ข้ามไหม
- [ ] ใช้ Chrome หรือ Edge, กี่เครื่อง
