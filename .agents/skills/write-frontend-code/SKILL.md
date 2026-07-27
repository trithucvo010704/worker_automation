---
name: write-frontend-code
description: Viết Electron Desktop shell cho Worker - main process, secure preload, renderer vanilla HTML/CSS/JS - giữ contextIsolation và IPC allowlist.
---

## Description
Kỹ năng phát triển giao diện Worker Desktop (Electron) chạy local: onboarding pairing thiết bị, mở Chrome profile, hiển thị health/reconnect và kiểm tra cập nhật. Renderer hiện tại là vanilla HTML/CSS/JS tại `src/desktop/` — không tự thêm React, Vite, Tailwind hay state library nếu repo chưa dùng.

## Triggers
- Sau khi Worker runtime đã chạy được và có danh sách task Desktop từ `tasks_list`.

## Inputs
| Tên | Kiểu dữ liệu | Bắt buộc | Mô tả chi tiết |
|-----|--------------|----------|----------------|
| tasks_list | Markdown | Có | Danh sách task và DoD của Desktop shell |
| ui_specs | Markdown | Có | Đặc tả màn hình onboarding, trạng thái kết nối và luồng tương tác |

## Outputs
| Tên | Kiểu dữ liệu | Mô tả chi tiết |
|-----|--------------|----------------|
| frontend_code | Filesystem | Các file Electron main/preload/renderer trong `src/desktop/` và `desktop/` đã được thêm/sửa |

## Steps
1. **Tách file (File Splitting):**
   - Không viết dồn toàn bộ logic vào `main.ts`.
   - Tách main process, preload và renderer thành file riêng; tách handler IPC theo nhóm chức năng.
2. **Bảo mật Electron bắt buộc:** Bật `contextIsolation` và sandbox, tắt Node integration trong renderer, chỉ load renderer local, khai báo CSP và IPC allowlist tường minh.
3. **Xây dựng UI & trạng thái:** Hiển thị rõ các trạng thái `CHƯA PAIR`, `CONNECTED`, `RECONNECTING`, `OFFLINE`, `CHECKPOINT`; kèm loading, empty, error state. Thông báo lỗi bằng tiếng Việt.
4. **Kết nối runtime local:** Renderer gọi sidecar qua IPC/HTTP local; không tự gọi thẳng Backend production và không hiển thị worker token, cookie hay pairing code trên UI.
5. **Kiểm tra đóng gói:** Chạy `npm run desktop:dev` để thử; `npm run desktop:build` cho installer/portable Windows. Auto-update chỉ bật khi release đã cấu hình nguồn update và `WORKER_UPDATE_ENABLED=true`; bản local không được giả báo đã cập nhật.

## Error Handling
| Tình huống Lỗi | Nguyên nhân | Cách xử lý (Self-healing) |
|----------------|-------------|---------------------------|
| Renderer không gọi được IPC | Kênh chưa nằm trong preload allowlist | Bổ sung đúng kênh vào allowlist của preload, không tắt `contextIsolation` để lách lỗi |
| UI báo đã kết nối trong khi Backend chưa phản hồi | Hiển thị trạng thái lạc quan trước callback | Sửa lại để chỉ đổi trạng thái khi có callback thật; giữ `RECONNECTING` cho tới khi Backend xác nhận |
| Build Electron thất bại | Thiếu icon, sai cấu hình `electron-builder`, hoặc thiếu quyền ghi thư mục output | Đọc log builder, sửa cấu hình; nếu cần code-signing certificate thì dừng và yêu cầu user cung cấp |
| Nội dung nhạy cảm lọt lên UI/log | Render thẳng payload từ runtime | Redaction trước khi hiển thị; tuyệt đối không log token, cookie hoặc DOM thô |
