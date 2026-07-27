# Workflow: local-app-development

## Description
Quy trình phát triển RPA Worker chạy local (`web-simulate-worker`) từ khi nhận yêu cầu thô, làm rõ yêu cầu, phân rã công việc kèm Definition of Done (DoD), viết Worker runtime (Express 5 sidecar + WebSocket + Puppeteer), viết Desktop shell (Electron), và kiểm thử tích hợp tự sửa lỗi (Fix bug/Self-healing).

## Triggers
- Khi nhận được yêu cầu phát triển hoặc sửa Worker local từ người dùng.

## Mermaid Diagram

```mermaid
flowchart TD
  Start([Nhận yêu cầu]) --> Analyze[Skill: analyze-requirement]
  Analyze --> Plan[Skill: plan-tasks-dod]
  Plan --> CodeBE[Skill: write-backend-code]
  CodeBE --> CodeFE[Skill: write-frontend-code]
  CodeFE --> Verify[Skill: verify-and-heal]
  Verify --> Check{Đạt DoD & Sạch Bug?}
  Check -->|Không / Phát hiện Bug| Heal[Tự sửa lỗi & Fix Bug]
  Heal --> Verify
  Check -->|Đạt| End([Hoàn thành bàn giao])
```

## Steps (Bảng Execution Matrix)
| # | Bước (Action) | Actor | Tool/Skill mã hóa | Kết quả đầu ra (Output) |
|---|---|---|---|---|
| 1 | Tiếp nhận và làm rõ Specs/Prompt | Agent | `[Analyze Requirement](../skills/analyze-requirement/SKILL.md)` | Đặc tả yêu cầu chi tiết thống nhất `finalized_specs` |
| 2 | Phân rã task (API, UI, Config, Bug) và viết DoD | Agent | `[Plan Tasks & DoD](../skills/plan-tasks-dod/SKILL.md)` | Danh sách task kèm DoD và chiến lược chia file `tasks_list` |
| 3 | Viết Worker runtime TypeScript (Express 5 sidecar, WebSocket, Puppeteer flow) | Agent | `[Write Backend Code](../skills/write-backend-code/SKILL.md)` | Runtime chạy thử được ở local, pair và nhận job từ Backend đúng `WORKER_PROTOCOL.md` |
| 4 | Viết Electron Desktop shell (main/preload/renderer) | Agent | `[Write Frontend Code](../skills/write-frontend-code/SKILL.md)` | Desktop hiển thị onboarding/pairing/health đúng trạng thái, code được chia nhỏ |
| 5 | Tích hợp, build thử và tự sửa lỗi (Fix bug) | Agent | `[Verify & Heal](../skills/verify-and-heal/SKILL.md)` | Báo cáo kiểm thử `test_report` thành công, không còn lỗi nghiêm trọng |

## Definition of Done
- [ ] Đặc tả yêu cầu `finalized_specs` được làm rõ hoàn toàn, xác định rõ giao thức Worker ↔ Backend áp dụng.
- [ ] Danh sách task phân rã chi tiết kèm DoD cụ thể cho từng cấu phần và chiến lược tách file.
- [ ] Runtime code được tách biệt thành `src/core/`, `src/shared/`, action handler và flow factory, không viết tập trung.
- [ ] Desktop code tách main/preload/renderer; giữ `contextIsolation`, sandbox và IPC allowlist.
- [ ] Worker token, backend URL, local token và `CHROME_PATH` đọc từ `.env`/`worker-config.json`, không hardcode và không log.
- [ ] `npm test` và `npm run build` thành công; sidecar `GET /health` trả đúng trạng thái.
- [ ] Không thực hiện hành động external thật trên Facebook khi chưa có xác nhận của user tại thời điểm hành động.
