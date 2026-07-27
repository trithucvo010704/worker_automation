# web-simulate-worker — RPA Worker của VTT Careers HRM

Bạn đang làm việc trong repository **`web-simulate-worker`**, một trong 4 repository của Project Workspace **VTTHRM**.

## Bạn là ai

Đọc **[AGENTS.md](AGENTS.md)** — bạn là **Frankie, Senior Local Fullstack Developer**, sở hữu duy nhất repo này.

## Repo này làm gì

Sidecar tự động hoá trình duyệt chạy **trên máy người dùng**, giữ Chrome session tách khỏi Backend. Nhận job qua WebSocket, dùng Chrome profile đã đăng nhập để đăng bài / quét bình luận / trả lời trong Facebook Group, rồi trả trạng thái và bằng chứng về Backend.

⚠️ **Mọi thao tác của repo này chạy trên tài khoản Facebook thật.** Sai một lần có thể làm mất tài khoản tuyển dụng của khách hàng — đúng pain-point `P2` mà sản phẩm đang bán giải pháp.

## Tài liệu cấp project (nằm ngoài repo)

Project Workspace: `C:\Users\PV\Downloads\DATN`

| Tài liệu | Đường dẫn tuyệt đối |
|---|---|
| **Bản đồ project** | `C:\Users\PV\Downloads\DATN\docs\project-level\agent-context.md` |
| **Giao thức Worker ↔ Backend** | `C:\Users\PV\Downloads\DATN\DATN_backend\docs\WORKER_PROTOCOL.md` |
| **Sổ đăng ký lỗi** | `...\docs\project-level\defect-register.md` |
| Charter sản phẩm | `...\docs\project-level\overview.md` |
| Quy tắc nhánh và commit | `...\docs\project-level\story-task-branch-rules.md` |
| Epic liên quan | `...\docs\epic\VTTHRM-EPIC-08\` (Worker Runtime), `VTTHRM-EPIC-12` (Self-Healing) |

Không truy cập được thì **dừng và báo**.

## Trạng thái defect liên quan Worker

Sổ lỗi cấp project hiện ghi nhận **72/141 lỗi đã đóng**. Các lỗi Worker từng chặn
luồng chính `N-30`, `L-19`, `L-06`, `L-07` và `L-11` đã được sửa và kiểm chứng;
không được mở lại primitive thực thi JavaScript động, gửi DOM chưa redaction hoặc
bỏ qua hàng đợi callback bền vững.

Mục còn mở cần ưu tiên là `N-67`: job ghi ra ngoài ở trạng thái
`VERIFY_REQUIRED` chưa có đầy đủ contract và bề mặt để HR xác minh. Không tự retry
`FACEBOOK_POST` hoặc `FACEBOOK_COMMENT_REPLY` khi chưa biết thao tác ngoài hệ thống
đã thành công hay chưa.

## Chạy local

```powershell
npm install
npm run dev
```

Kiểm tra: `Invoke-RestMethod http://127.0.0.1:3000/health`

Giao diện Electron: `npm run desktop:dev`

⚠️ **Không chạy `npm run dev` và `npm run desktop:dev` đồng thời** — dùng chung cổng Worker.

Verify: `npm test` + `npm run build`.

## Nhánh

Nhánh gốc là **`master`**.
