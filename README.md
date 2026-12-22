# Native Web Agent

> **Hybrid Universal Web-Quota Coding Agent Bridge** — biến quota của **Gemini Web (Chat Mode & Task Mode)**, **ChatGPT Web (Developer Mode MCP & DOM Loop)** và **DeepSeek Web (DOM Tool-Loop lọc DeepThink)** thành coding agent chạy trực tiếp trên máy cá nhân giống **Claude Code / Codex / OpenCode / Antigravity**.

Phát triển dựa trên nền tảng mã nguồn mở MIT [Gemini Local Bridge (GLB v0.0.2)](https://github.com/drfox2025/glb) (Copyright © 2026 `drfox2025`), mở rộng đa nền tảng web + Tab-Assisted OpenAI/Anthropic Proxy + chuỗi subagent tiết kiệm quota.

**MIT Licensed · Chỉ 1 runtime npm dependency (`@modelcontextprotocol/sdk`) · Windows, macOS & Linux**

---

## Kiến trúc Hybrid (2 chế độ dùng song song)

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  CHẾ ĐỘ 1 (An toàn, bền cho task dài 5–10 tiếng):                       │
│  Gemini Web (Chat/Task) ──► Native Streamable HTTP MCP (:8787 + Tunnel) │
│  ChatGPT Web (Dev Mode) ──► Native MCP (?profile=chatgpt, OpenAI-safe)  │
│  DeepSeek Web / GPT Free ─► Extension DOM Tool-Loop (127.0.0.1:8788)    │
│                                                                         │
│  CHẾ ĐỘ 2 (Terminal Coding Agent giống Claude Code 100%):               │
│  OpenCode TUI / Claude Code ──► Local Loopback Proxy (:8788/v1)         │
│                             ──► Chrome/Firefox Extension (Tab thật)     │
│                             ──► Gemini / ChatGPT / DeepSeek Web         │
├─────────────────────────────────────────────────────────────────────────┤
│  LÕI CHUNG:                                                             │
│  • 4-Layer Time-Machine Undo (hoàn tác an toàn theo từng cuộc hội thoại)│
│  • Multi-Account / Multi-Tab Shared-Project Session Hub                 │
│  • Subagent Switchyard Fallback: copilot → opencode → agy-hydrogen-med  │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## Tính năng nổi bật

1. **Gemini Web — Hỗ trợ trọn vẹn cả Chat Mode lẫn Task Mode:**
   - Sửa 2 lỗi của GLB gốc với Gemini Task Mode: nhận diện URL `/app/<id>`, `/gem/<id>`, `/tasks/<id>`, `/task/<id>`, `/u/N/...` và hỗ trợ cả trình soạn thảo không dùng Quill (`.ql-editor` vs `textarea`/`contenteditable` của Task Mode) không bị kẹt Auto-Pilot.
   - Tự đẩy lệnh `>25–28s` xuống nền (`native_job_status`), gom nhiều thao tác vào `batch_action`, hỗ trợ Auto-Pilot & Always-Allow.
2. **ChatGPT Web — Hỗ trợ cả 2 đường (Native Developer Mode MCP & DOM Loop):**
   - **Đường 1 (`?profile=chatgpt`):** Tự động đổi tên các tool dễ bị bộ lọc an toàn OpenAI chặn (`dsh_exec` → `workspace_run_project_task`, `run_command` → `workspace_sandbox_task`, `edit` → `workspace_apply_patch`), loại bỏ tool trùng (`read_file` khi đã có `read_files`), gắn đầy đủ `annotations.readOnlyHint: true` cho mọi tool đọc, và giữ danh sách gọn `≤ 16` tool để vượt qua timeout handshake 10 giây của ChatGPT.
   - **Đường 2 (DOM Tool-Loop không cần tunnel):** Dùng được cho mọi tài khoản ChatGPT (kể cả Free) qua Chrome/Firefox Extension gọi thẳng `127.0.0.1:8788/api/dom-tool/execute`.
3. **DeepSeek Web — DOM Tool-Loop chuyên biệt, không cần Cloudflare Tunnel:**
   - **Lọc tuyệt đối vùng DeepThink (`<think>` / `.ds-think-content`):** Không bao giờ thực thi nhầm JSON/code nằm trong suy nghĩ nháp; tách riêng `reasoning_content` khi chạy qua proxy cho OpenCode.
   - **Slim 5-tool profile (`?profile=deepseek_dom`)** (`workspace_bootstrap`, `batch_action`, `read_files`, `native_job_status`, `subagent_exec`) giúp giữ ngữ cảnh gọn nhẹ.
   - Tương thích React controlled `<textarea>`, đợi nút Stop tắt + cửa sổ ổn định, tự phát hiện JSON bị cắt cụt để nhắc hoàn tất, và tự dừng chờ người dùng khi gặp `"Server busy"` / CAPTCHA.
4. **Tab-Assisted Local Proxy cho OpenCode & Claude Code (`http://127.0.0.1:8788/v1`):**
   - Cung cấp `GET /v1/models`, `POST /v1/chat/completions` (streaming SSE + tool_calls + `reasoning_content`) và `POST /v1/messages` (Anthropic Messages API cho Claude Code).
   - **An toàn & tôn trọng người dùng:** Chỉ lắng nghe `127.0.0.1` (không bao giờ mở ra tunnel công khai), **không trích xuất cookie**, **không bypass CAPTCHA** (tự tạm dừng và trả HTTP `503`/`429` yêu cầu người dùng tự xử lý trên tab nếu xuất hiện CAPTCHA/rate-limit), có khoảng nghỉ tự nhiên (`NWA_WEB_PROXY_MIN_GAP_MS=2500`) và **smart delta prompt** (chỉ gửi phần tin nhắn mới ở lượt tiếp theo).
5. **Chuỗi Subagent Worker tiết kiệm quota (`copilot → opencode → agy-hydrogen-medium`):**
   - Bổ sung backend chính thức cho **GitHub Copilot CLI (`copilot`)** vào `src/ide/ide-subagents.mjs` & `src/mesh/switchyard-router.mjs`.
   - Khi một tầng hết quota/rate-limit, tự động chuyển sang tầng tiếp theo theo `NWA_SUBAGENT_FALLBACK_CHAIN=copilot,opencode,agy-hydrogen-medium`.

---

## Hướng dẫn Cài đặt & Sử dụng (Tiếng Việt)

### Bước 1 — Cài đặt và khởi chạy

```bash
git clone https://github.com/wuannhoangg/native-web-agent.git
cd native-web-agent
npm install
npm run build:ext   # đồng bộ Chrome + Firefox MV3 manifest
npm run doctor      # kiểm tra Node, SDK, Docker, tunnel, copilot/opencode/claude/codex/agy
npm run quickstart  # chạy Bridge (:8787) + HQ Dashboard (:8788)
```

*(Tùy chọn)* Copy `env.example` thành `.env` để tùy chỉnh `DEFAULT_HARNESS=copilot`, `NWA_SUBAGENT_FALLBACK_CHAIN=copilot,opencode,agy-hydrogen-medium`, hoặc `NWA_WEB_PROXY_MIN_GAP_MS=2500`.

### Bước 2 — Cài Extension trên Chrome / Edge / Firefox

1. Mở `chrome://extensions` → bật **Developer mode** → bấm **Load unpacked** → chọn thư mục `chrome-extension/`.
2. Extension `Native Web Agent — Universal Local Bridge (GLB) v8.0.0` tự hoạt động trên:
   - `https://gemini.google.com/*`
   - `https://chatgpt.com/*` và `https://chat.openai.com/*`
   - `https://chat.deepseek.com/*`

### Bước 3A — Dùng với Gemini Web (Chat Mode & Task Mode)

1. Mở HQ Dashboard tại `http://127.0.0.1:8788` → bấm **Copy Complete URL** (cần `cloudflared`, Tailscale Funnel hoặc ngrok để có HTTPS công khai).
2. Vào `gemini.google.com` → thêm Custom MCP Connector (ví dụ tên `Local MCP`) → dán URL vừa copy.
3. Gắn thẻ `@Local MCP` khi giao việc trong **Chat Mode** (hỏi đáp/sửa nhanh) hoặc **Task Mode** (tác vụ nhiều file chạy dài).

### Bước 3B — Dùng với ChatGPT Web

- **Cách 1 (Developer Mode — tài khoản Plus/Pro/Team/Enterprise):**
  1. Bật **Settings → Apps/Connectors → Advanced → Developer Mode** trên `chatgpt.com`.
  2. Trên HQ Dashboard (`http://127.0.0.1:8788`), bấm **Copy ChatGPT MCP URL (`?profile=chatgpt`)** và dán vào mục tạo Custom MCP server (Authentication: No Auth vì secret đã nằm trong URL path).
- **Cách 2 (DOM Tool-Loop — dùng được cho mọi tài khoản, không cần Tunnel):**
  1. Mở `chatgpt.com`, bấm icon Extension → chọn **🧰 Inject Coding Tools Prompt**.
  2. Giao việc lập trình; khi ChatGPT trả về block ```` ```nwa_tool_call ````, bấm **Approve** (hoặc bật **Auto-Exec** trên thanh badge nổi) để chạy tool cục bộ có đầy đủ **1-Click Undo**.

### Bước 3C — Dùng với DeepSeek Web (Không cần Tunnel)

1. Đảm bảo `npm run quickstart` đang chạy (`http://127.0.0.1:8788`).
2. Mở `https://chat.deepseek.com/` (chế độ thường hoặc DeepThink đều được).
3. Bấm icon Extension → chọn **🧰 Inject Coding Tools Prompt** (hoặc nút trên badge nổi góc phải dưới).
4. Giao việc lập trình như bình thường. Extension tự bỏ qua nội dung trong khung **DeepThink**, chỉ chạy các khối ```` ```nwa_tool_call ```` ở câu trả lời cuối và dán kết quả trả về cho DeepSeek tiếp tục.

### Bước 3D — Dùng trong Terminal `OpenCode` (Trải nghiệm giống Claude Code)

1. Chạy lệnh tự động cấu hình OpenCode (không ghi đè API key sẵn có, tự tạo file `.bak`):
   ```bash
   npm run setup:opencode
   ```
   *(Hoặc tham khảo file mẫu tại `config/opencode.native-web-agent.jsonc`.)*
2. Mở sẵn ít nhất 1 tab đã đăng nhập trên Chrome (`gemini.google.com`, `chatgpt.com`, hoặc `chat.deepseek.com`).
3. Mở terminal và chạy:
   ```bash
   opencode
   ```
   Sau đó dùng `/models` để chọn:
   - `native-web-agent/web-auto` *(tự chọn tab web nào đang online theo thứ tự Gemini → ChatGPT → DeepSeek)*
   - `native-web-agent/gemini-web` hoặc `native-web-agent/gemini-web-task`
   - `native-web-agent/chatgpt-web`
   - `native-web-agent/deepseek-web` hoặc `native-web-agent/deepseek-web-think`

*(Tự động xoay chat mới: khi 1 đoạn chat vượt ngưỡng `NWA_AUTO_NEW_CHAT_TURNS=16` lượt hoặc `NWA_AUTO_NEW_CHAT_CHARS=55000` ký tự, Extension tự bấm `+ New chat` ngay trong tab và bơm lại bản tóm tắt ngữ cảnh để không mất trí nhớ.)*

### Bước 3E — Biến thành Web-Quota Subagent cho mọi Bộ Não (Antigravity, JARVIS, Claude Code)

- **Gọi từ CLI / bất kỳ Agent nào (`nwa-subagent.mjs`):**
  ```bash
  npm run subagent -- --model auto --prompt "Tóm tắt cấu trúc repo này"
  npm run subagent -- --model gemini-web --mode opencode --cwd C:\my-repo --prompt "Sửa lỗi và chạy test"
  npm run subagent -- --model chatgpt-web --new-chat --json --prompt "Kiểm tra logic hàm X"
  ```
- **Gọi qua MCP (`web_subagent_exec`):** Mọi bộ não kết nối MCP (`Antigravity`, `Claude Code`, `OpenCode`) đều có thể gọi trực tiếp tool `web_subagent_exec({ prompt, model: "auto" | "gemini-web" | "chatgpt-web" | "deepseek-web", mode: "direct" | "opencode", newChat: false })`.
- **Tích hợp điều khiển máy tính với JARVIS (`C:\Users\admin\jarvis`):**
  - JARVIS hỗ trợ trực tiếp các model web-quota (`web-auto`, `gemini-web`, `chatgpt-web`, `deepseek-web`) với đầy đủ **`desktop_mcp` (màn hình, chuột, bàn phím, cửa sổ, webcam)**, **`browser` MCP**, và **`skills` MCP** qua `ANTHROPIC_BASE_URL=http://127.0.0.1:8788`.
  - Bạn có thể ra lệnh giọng nói/chữ ngay trên JARVIS: **`"đổi subagent sang gemini web"`**, **`"đổi subagent sang chatgpt web"`**, **`"đổi subagent sang deepseek web"`**, hoặc **`"đổi subagent sang web"`**.

*(Muốn dùng thử với **Claude Code** độc lập? Đặt `ANTHROPIC_BASE_URL=http://127.0.0.1:8788` và `ANTHROPIC_AUTH_TOKEN=nwa-local-loopback`.)*

---

## English Quick Reference

**Native Web Agent** extends MIT-licensed **Gemini Local Bridge (GLB v0.0.2)** into a hybrid multi-provider local coding bridge:

- **Native Cloud MCP:** Gemini Web (Chat + Task Mode fixed) and ChatGPT Web Developer Mode (`?profile=chatgpt` with OpenAI-safe scoped tool aliases & `readOnlyHint`).
- **Zero-Tunnel DOM Tool-Loop:** DeepSeek Web (with strict DeepThink `<think>` exclusion and slim 5-tool schema) + ChatGPT Free fallback via Chrome/Firefox MV3 extension calling `127.0.0.1:8788/api/dom-tool/execute`.
- **Tab-Assisted Local Proxy (`127.0.0.1:8788/v1`):** Exposes `/v1/models`, `/v1/chat/completions` (SSE + `tool_calls` + `reasoning_content`), and `/v1/messages` (Anthropic) for **OpenCode** (`npm run setup:opencode`) and **Claude Code**. Strictly loopback-only, zero cookie extraction, human-paced queueing, and automatic pause on CAPTCHA/rate-limit.
- **Quota-Saving Subagent Chain:** Native `copilot` CLI backend added to `switchyard-router.mjs` & `ide-subagents.mjs` with configurable fallback (`NWA_SUBAGENT_FALLBACK_CHAIN=copilot,opencode,agy-hydrogen-medium`).

```bash
npm install
npm run build:ext
npm run setup:opencode   # optional: register http://127.0.0.1:8788/v1 in OpenCode
npm test                 # run unit & multi-provider integration tests
npm run quickstart       # launch Bridge (:8787) + HQ Dashboard (:8788)
```

---

## Security & Limits

- **Never share your Complete MCP URL** — it contains your 256-bit workspace secret.
- `/v1/*` and `/api/dom-tool/*` endpoints are strictly restricted to loopback (`127.0.0.1` / `::1`) and trusted browser extension origins.
- This project never extracts session cookies, never runs headless bot-evasion, and never bypasses CAPTCHAs or login prompts — if a provider shows a verification challenge or rate limit, execution pauses immediately for human action.

## License & Attribution

MIT License — see [LICENSE](./LICENSE). Built upon [drfox2025/glb](https://github.com/drfox2025/glb) (MIT).
