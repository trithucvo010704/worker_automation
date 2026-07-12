# VTT Careers HRM — RPA Worker

> Sidecar tự động hóa trình duyệt chạy gần thiết bị người dùng, tách Chrome session khỏi Backend.<br>
> A browser-automation sidecar that keeps Chrome sessions and UI execution outside the Backend.

[Tiếng Việt](#tiếng-việt) · [English](#english) · [HR Dashboard](https://hrm.votrithuc.click) · [Candidate Portal](https://jobs.votrithuc.click) · [Yêu cầu demo & triển khai](https://github.com/trithucvo010704)

**Repositories:** [Backend API](https://github.com/trithucvo010704/DATN_backend) · [HR Dashboard](https://github.com/trithucvo010704/hrm_dashboard) · [Candidate Portal](https://github.com/trithucvo010704/candidate_portal) · [RPA Worker](https://github.com/trithucvo010704/worker_automation)

## Tiếng Việt

### Vì sao Worker được tách riêng?

Tự động hóa giao diện cần Chrome, session đăng nhập và tài nguyên của thiết bị thực thi. Đưa toàn bộ việc này vào Backend sẽ làm tăng rủi ro bảo mật, xung đột profile và tải vận hành. Worker tách browser execution thành một sidecar local, còn Backend giữ quyền điều phối và business rules.

| Pain point | Cách Worker xử lý |
|---|---|
| Backend không nên trực tiếp giữ Chrome session | Worker chạy tách biệt trên thiết bị có Chrome |
| Facebook cần session đăng nhập bền vững | Persistent Chrome profile được lưu local |
| Nhiều job có thể tranh cùng một profile | Mỗi profile chỉ chạy một job tại một thời điểm |
| Flow từ mạng có thể không an toàn | Validate node/edge/URL, phát hiện loop và chặn `execute_script` |
| Automation lỗi khó chẩn đoán | Chụp screenshot và DOM đã redaction để gửi bằng chứng về Backend |
| Kết nối không ổn định | Heartbeat và WebSocket reconnect tự động |

### Vị trí trong hệ thống

```mermaid
flowchart LR
    HR["HR Dashboard"] --> API["Backend API"]
    API -->|"Pairing + WebSocket job dispatch"| Worker["RPA Worker\nRepository này"]
    Worker -->|"Puppeteer + persistent profile"| Chrome["Local Chrome"]
    Chrome --> Facebook["Facebook UI"]
    Worker -->|"Progress · Complete · Fail"| API
    Worker -->|"Redacted DOM + screenshot on failure"| API
```

Worker không phải frontend public và không phải source of truth cho nghiệp vụ. Nó chỉ thực thi flow đã được Backend chuẩn hóa, rồi báo trạng thái và bằng chứng trở lại.

### Năng lực chính

- Pair thiết bị bằng pairing code do Backend cấp.
- Lưu device identity và worker token trong file local bị Git ignore.
- Kết nối WebSocket có Bearer token và heartbeat mỗi 15 giây.
- Nhận `worker.job.execute`, báo `RUNNING`, `complete` hoặc `fail`.
- Quản lý persistent Chrome profiles và khóa đồng thời theo profile.
- Kiểm tra target URL Facebook và loại target trước khi chạy.
- Kiểm tra cấu trúc normalized flow, node, edge, start/end và loop.
- Vô hiệu hóa `execute_script` đối với flow nhận qua mạng.
- Thu thập screenshot và DOM đã redaction khi node thất bại.
- Hỗ trợ REST sidecar local và WebSocket worker mode.
- Build TypeScript hoặc đóng gói executable Windows.

### Luồng pairing và thực thi

```text
HR tạo pairing code trên Dashboard
→ Worker gọi /pair-worker với backend URL và code
→ Backend trả worker token + device ID + WebSocket URL
→ Worker kết nối và gửi heartbeat
→ Backend dispatch job
→ Worker chạy flow bằng Chrome profile
→ Worker báo progress/complete/fail về Backend
```

### Ranh giới an toàn

- HTTP server mặc định bind `127.0.0.1:3000`; không expose cổng Worker ra Internet.
- `/execute-flow` và endpoint legacy nhạy cảm yêu cầu `x-worker-local-token`.
- Backend URL phải thuộc `WORKER_BACKEND_ALLOWLIST`.
- `worker-config.json`, `worker-device-id.txt`, `.env` và `worker-chrome-data/` không được commit.
- Không ghi worker token, cookie, pairing code hoặc DOM chưa redaction vào README/log public.
- Facebook login được người dùng thực hiện thủ công trong Chrome profile local.
- Legacy profile endpoints mặc định tắt và chỉ bật có chủ đích.

### Trạng thái hiện tại

**Đã triển khai**

- Local health/pairing/profile endpoints.
- REST execution với local-token protection.
- Backend pairing và WebSocket dispatch.
- Heartbeat, reconnect và job result callbacks.
- Per-profile concurrency guard.
- Flow/URL hardening và regression tests.
- Failure evidence với DOM redaction.

**Giới hạn**

- Worker cần Google Chrome được cài trên thiết bị chạy.
- Facebook session phụ thuộc người dùng đăng nhập và trạng thái account thực tế.
- Facebook có thể thay đổi UI hoặc yêu cầu checkpoint/approval.
- Worker không phải hosted demo; cần pairing với Backend và Chrome profile local.
- Screenshot/DOM giúp chẩn đoán hoặc self-healing ở tầng Backend, không bảo đảm mọi lỗi UI tự phục hồi.

### Công nghệ

- Node.js, TypeScript 5.9, Express 5.
- Puppeteer/Puppeteer Core 24.
- WebSocket, Socket.IO client, Axios và PQueue.
- Node test runner qua `tsx --test`.

### Biến môi trường

| Biến | Mục đích |
|---|---|
| `WORKER_HOST` | Host local; mặc định `127.0.0.1` |
| `WORKER_PORT` | Cổng HTTP; mặc định `3000` |
| `WORKER_LOCAL_TOKEN` | Bảo vệ endpoint local nhạy cảm |
| `WORKER_ALLOWED_ORIGINS` | Allowlist CORS cho Dashboard/local clients |
| `WORKER_BACKEND_ALLOWLIST` | Danh sách Backend URL được phép pairing |
| `CHROME_PATH` | Đường dẫn Google Chrome executable |
| `WS_ENABLE` | Bật kết nối WebSocket khi khởi động |
| `WORKER_ENABLE_LEGACY_PROFILE` | Bật endpoint profile legacy khi thật sự cần |

Không commit giá trị thật của token, credential hoặc định danh thiết bị.

### Chạy local

Yêu cầu: Node.js, npm và Google Chrome.

```powershell
npm install
$env:WORKER_LOCAL_TOKEN="<local-secret>"
$env:WORKER_BACKEND_ALLOWLIST="http://localhost:8080,https://api.votrithuc.click"
npm run dev
```

Kiểm tra health:

```powershell
Invoke-RestMethod http://127.0.0.1:3000/health
```

Thiết lập Chrome profile lần đầu bằng local API, đăng nhập Facebook thủ công, sau đó đóng Chrome để lưu session. Không chia sẻ thư mục `worker-chrome-data`.

### Kiểm thử và build

```powershell
npm test
npm run build
```

Chạy bản đã build:

```powershell
npm start
```

Đóng gói executable Windows:

```powershell
npm run build:exe
```

### Demo và mua/triển khai

- [HR Dashboard demo](https://hrm.votrithuc.click)
- [Candidate Portal demo](https://jobs.votrithuc.click)
- [Yêu cầu demo toàn hệ thống, mua quyền triển khai hoặc tích hợp Worker](https://github.com/trithucvo010704)

Worker không có live URL công khai vì nó phải chạy local cùng Chrome profile. Hiện chưa có checkout thật; việc triển khai thương mại được trao đổi trực tiếp với maintainer.

### Bản quyền

Repository khai báo giấy phép ISC trong `package.json`. Việc sử dụng credential, tài khoản và thao tác trên nền tảng bên thứ ba vẫn phải tuân thủ chính sách của nền tảng đó.

---

## English

### Why is the Worker separate?

Browser automation needs Chrome, authenticated sessions, and execution resources close to the target device. Running all of that inside the Backend would increase security risk, profile conflicts, and operational load. The Worker isolates browser execution in a local sidecar while the Backend retains orchestration and business rules.

| Pain point | Worker response |
|---|---|
| The Backend should not own browser sessions | Worker runs separately on a Chrome-enabled device |
| Facebook requires a persistent login | Local persistent Chrome profiles retain the session |
| Concurrent jobs may compete for one profile | Each profile executes one job at a time |
| Network-delivered flows may be unsafe | Validate nodes, edges, URLs, loops, and disable `execute_script` |
| UI failures are hard to diagnose | Return screenshots and redacted DOM evidence to the Backend |
| Connections may be interrupted | Heartbeats and automatic WebSocket reconnect |

### System role

```mermaid
flowchart LR
    HR["HR Dashboard"] --> API["Backend API"]
    API -->|"Pairing + WebSocket job dispatch"| Worker["RPA Worker\nThis repository"]
    Worker -->|"Puppeteer + persistent profile"| Chrome["Local Chrome"]
    Chrome --> Facebook["Facebook UI"]
    Worker -->|"Progress · Complete · Fail"| API
    Worker -->|"Redacted DOM + screenshot on failure"| API
```

The Worker is neither a public frontend nor the source of truth for recruitment rules. It executes normalized flows supplied by the Backend and reports state and evidence back.

### Core capabilities

- Pair a device with a Backend-issued code.
- Store device identity and worker token in Git-ignored local files.
- Authenticate WebSocket connections and send 15-second heartbeats.
- Receive jobs and report progress, completion, or failure.
- Manage persistent Chrome profiles with per-profile concurrency locks.
- Validate Facebook targets and normalized workflow structure.
- Reject loops, missing edges, invalid start/end nodes, and network-delivered scripts.
- Capture screenshots and redacted DOM evidence when execution fails.
- Support local REST sidecar and WebSocket worker modes.
- Compile TypeScript or package a Windows executable.

### Pairing and execution workflow

```text
HR creates a pairing code in the Dashboard
→ Worker calls /pair-worker with the Backend URL and code
→ Backend returns worker token, device ID, and WebSocket URL
→ Worker connects and sends heartbeats
→ Backend dispatches a job
→ Worker executes the flow in a Chrome profile
→ Worker reports progress/complete/fail to the Backend
```

### Security boundaries

- HTTP binds to `127.0.0.1:3000` by default; never expose the Worker port publicly.
- `/execute-flow` and sensitive legacy endpoints require `x-worker-local-token`.
- Pairing is restricted by `WORKER_BACKEND_ALLOWLIST`.
- Never commit `.env`, device identity, worker configuration, tokens, cookies, or Chrome profiles.
- Facebook login is performed manually by the user in the local Worker profile.
- Legacy profile endpoints are disabled by default.

### Current status

**Implemented:** local health/pairing/profile APIs, protected REST execution, Backend pairing, WebSocket dispatch, heartbeats, reconnect, job callbacks, profile concurrency, workflow hardening, regression tests, and redacted failure evidence.

**Limitations:** Google Chrome is required; Facebook sessions depend on the real account state; Facebook may change its UI or require checkpoints/approval; the Worker is not a hosted demo; failure evidence supports diagnosis but does not guarantee automatic recovery for every UI change.

### Technology

- Node.js, TypeScript 5.9, Express 5.
- Puppeteer/Puppeteer Core 24.
- WebSocket, Socket.IO client, Axios, and PQueue.
- Node test runner through `tsx --test`.

### Environment variables

| Variable | Purpose |
|---|---|
| `WORKER_HOST` | Local bind host; defaults to `127.0.0.1` |
| `WORKER_PORT` | HTTP port; defaults to `3000` |
| `WORKER_LOCAL_TOKEN` | Protects sensitive local endpoints |
| `WORKER_ALLOWED_ORIGINS` | CORS allowlist for Dashboard/local clients |
| `WORKER_BACKEND_ALLOWLIST` | Backend URLs allowed for pairing |
| `CHROME_PATH` | Google Chrome executable path |
| `WS_ENABLE` | Enables WebSocket connection at startup |
| `WORKER_ENABLE_LEGACY_PROFILE` | Explicitly enables legacy profile endpoints |

### Local development

```powershell
npm install
$env:WORKER_LOCAL_TOKEN="<local-secret>"
$env:WORKER_BACKEND_ALLOWLIST="http://localhost:8080,https://api.votrithuc.click"
npm run dev
```

```powershell
npm test
npm run build
npm start
```

Use `npm run build:exe` to package the Windows executable. Set up the Chrome profile once through the local API, sign in manually, and never share `worker-chrome-data`.

### Demo and commercial deployment

- [HR Dashboard demo](https://hrm.votrithuc.click)
- [Candidate Portal demo](https://jobs.votrithuc.click)
- [Request a system demo, product licensing, or Worker integration](https://github.com/trithucvo010704)

The Worker has no public live URL because it runs locally with a Chrome profile. There is no real checkout flow; commercial deployment is arranged directly with the maintainer.

### License

The repository declares the ISC license in `package.json`. Use of credentials, accounts, and third-party platform automation must still comply with the relevant platform policies.
