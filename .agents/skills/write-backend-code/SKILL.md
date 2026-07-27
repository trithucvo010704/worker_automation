---
name: write-backend-code
description: Viết Worker runtime TypeScript - Express 5 sidecar, WebSocket client và Puppeteer flow executor - tuân thủ nguyên tắc chia nhỏ file và không rò rỉ secret.
---

## Description
Kỹ năng viết mã nguồn runtime của RPA Worker chạy local. Bao gồm HTTP sidecar (`127.0.0.1:3000`), WebSocket client nhận job từ Backend, flow executor điều khiển Chrome bằng Puppeteer và callback progress/complete/fail. Yêu cầu mã nguồn tách biệt rõ ràng thành `core/`, `shared/`, action handler và flow factory để dễ merge và hạn chế conflict.

## Triggers
- Sau khi có danh sách task runtime từ `tasks_list` và đã đọc `WORKER_PROTOCOL.md`.

## Inputs
| Tên | Kiểu dữ liệu | Bắt buộc | Mô tả chi tiết |
|-----|--------------|----------|----------------|
| tasks_list | Markdown | Có | Danh sách task và DoD của Worker runtime |
| api_specs | Markdown/JSON | Có | Giao thức Worker ↔ Backend: endpoint, event WebSocket, payload job/result |

## Outputs
| Tên | Kiểu dữ liệu | Mô tả chi tiết |
|-----|--------------|----------------|
| backend_code | Filesystem | Các file trong `src/core/`, `src/shared/`, `src/index.ts` đã được sửa/thêm |

## Steps
1. **Kiểm tra cấu hình:** Đảm bảo biến môi trường/`worker-config.json` đã có `WORKER_HOST`, `WORKER_PORT`, `WORKER_LOCAL_TOKEN`, `WORKER_BACKEND_ALLOWLIST`, `CHROME_PATH`, `WS_ENABLE`. Không hardcode giá trị thật.
2. **Tách module (File Splitting):**
   - Route/sidecar endpoint đặt riêng, không dồn vào `src/index.ts`.
   - Logic nghiệp vụ đặt trong `src/core/` (flow executor, scanner, preflight, action handler).
   - Type/contract dùng chung đặt trong `src/shared/`.
3. **Thực thi giao thức Worker:** Pair bằng pairing code → nhận worker token → kết nối WebSocket có Bearer token → heartbeat 15s → nhận `worker.job.execute` → báo `RUNNING` → callback `progress`/`complete`/`fail`.
4. **Hardening bắt buộc:** Validate normalized flow (node/edge/start/end/loop), validate target URL Facebook, chặn `execute_script` với flow nhận qua mạng, giữ khóa đồng thời một job cho mỗi Chrome profile.
5. **Failure evidence:** Khi node lỗi, chụp screenshot và cào DOM đã redaction rồi trả về Backend. Không gửi cookie/session/token.
6. **Kiểm thử cục bộ:** Chạy `npm test` (`tsx --test`) và `npm run build`; kiểm tra `GET http://127.0.0.1:3000/health` trả đúng trạng thái.

## Error Handling
| Tình huống Lỗi | Nguyên nhân | Cách xử lý (Self-healing) |
|----------------|-------------|---------------------------|
| WebSocket không kết nối được Backend | Backend URL không nằm trong `WORKER_BACKEND_ALLOWLIST` hoặc worker token đã bị revoke | Đọc log, đối chiếu allowlist và trạng thái device; nếu bị revoke thì dừng và yêu cầu user pair lại, không tự bypass |
| Job chạy trùng trên cùng một Chrome profile | Thiếu per-profile concurrency lock | Kiểm tra lại lock trong flow executor, đưa job thứ hai về trạng thái queued/retryable thay vì chạy song song |
| Puppeteer không tìm thấy element | Facebook đổi UI hoặc selector đã cũ | Thu thập screenshot + DOM redacted, trả `fail` kèm evidence cho Backend self-healing; tuyệt đối không tự submit lại hành động external |
| Chrome không khởi chạy | Sai `CHROME_PATH` hoặc chưa cài Google Chrome | Báo lỗi cấu hình rõ ràng và hướng dẫn user khai báo lại; không tự cài đặt phần mềm |
