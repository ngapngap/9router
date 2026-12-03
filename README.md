<div align="center">

  <img src="./images/9router.png" alt="9Router Dashboard" width="220"/>

  # 9Router — slim

  ### Một gateway gọn cho chat, coding và vision input.

  **16 provider registries · OpenAI/Anthropic-compatible nodes · RTK · Combo/account fallback**

</div>

> [!IMPORTANT]
> README này mô tả **source branch `slim`** của fork [ngapngap/9router](https://github.com/ngapngap/9router), dựa trên [ngapngap/9router](https://github.com/ngapngap/9router). Không mặc định image `ghcr.io/ngapngap/9router:latest` hoặc bản npm đã phát hành chứa các thay đổi slim; hãy build từ đúng branch này.

## Phạm vi slim

**Giữ lại:** dashboard cấu hình gateway; `/v1/chat/completions`, `/v1/messages`, `/v1/responses`; streaming/non-streaming, tool calls và **ảnh đầu vào trong hội thoại** khi model/upstream hỗ trợ. Core translators (OpenAI, Anthropic/Claude, Responses, Gemini và các format nội bộ), RTK token saver, combos, multi-account fallback, OAuth/API keys, token refresh, quota/usage tracking và outbound proxy pools vẫn được giữ.

**Không cung cấp trong slim:** browser automation/headless runtime, MITM, các API media riêng (image/video/audio/embedding/search), SSO, tunnel, cloud sync, Headroom/PXPIPE và các trang debug/translator playground. Vision input không phải API sinh ảnh. Client như Claude Code/Codex vẫn có thể dùng endpoint tương thích; điều đó không khôi phục provider registry đã bỏ.

## Quick Start

### 1. Từ source

Cần **Node.js ≥22.13.0** (bản pin trong [`.nvmrc`](.nvmrc): 22.23.4). Chạy từ checkout branch `slim`:

```bash
cp .env.example .env   # đổi JWT_SECRET, INITIAL_PASSWORD và DATA_DIR trước khi chạy
npm install
npm run dev -- --port 20128
```

Dashboard: `http://localhost:20128/dashboard` · API: `http://localhost:20128/v1`.

Production dùng standalone wrapper để giữ kiểm tra địa chỉ IP:

```bash
npm run build
PORT=20128 HOSTNAME=0.0.0.0 node .next/standalone/custom-server.js
```

### 2. Docker từ branch slim

Build image riêng từ checkout này, không kéo `:latest` để kiểm chứng slim:

```bash
docker build -t 9router:slim .
docker run -d --name 9router -p 20128:20128 \
  --env-file .env -v "$HOME/.9router:/app/data" -e DATA_DIR=/app/data \
  9router:slim
```

[Dockerfile](Dockerfile) dùng Node 22.23.4 Alpine. Đây là hướng dẫn tự build, không phải thông báo đã publish/deploy image slim.

### 3. Kết nối provider và CLI tool

Dashboard → **Providers** → chọn provider rồi login/dán API key; hoặc tạo OpenAI/Anthropic-compatible node với base URL và prefix riêng. Dashboard → **CLI Tools** có cấu hình cho client tương thích.

```text
Endpoint : http://localhost:20128/v1
API Key  : [copy từ dashboard]
Model    : kr/claude-sonnet-4.5   # hoặc prefix/model hay tên combo đã cấu hình
```

Giới hạn, giá và khả năng model phụ thuộc upstream; không có cam kết quota/free tier cố định.

## Providers

Đúng **16 registries tích hợp** trong [registry index](open-sse/providers/registry/index.js):

| Provider | Registry ID |
|---|---|
| AutoClaw | `autoclaw` |
| Cerebras | `cerebras` |
| Fireworks AI | `fireworks` |
| GLM (China) | `glm-cn` |
| Zai GLM Coding | `glm` |
| Kilo Code | `kilocode` |
| Kimi | `kimi` |
| Kiro AI | `kiro` |
| NVIDIA NIM | `nvidia` |
| Ollama Cloud | `ollama` |
| OpenCode Go | `opencode-go` |
| OpenCode Zen | `opencode-zen` |
| OpenCode Free | `opencode` |
| OpenRouter | `openrouter` |
| WorkBuddy AI | `workbuddy-ai` |
| WorkBuddy | `workbuddy` |

Ngoài danh sách cố định này, **dynamic OpenAI-compatible** nodes hỗ trợ Chat Completions hoặc Responses; **dynamic Anthropic-compatible** nodes hỗ trợ Messages. Model mang tên OpenAI/Anthropic/Gemini qua aggregator không đồng nghĩa có registry đăng nhập trực tiếp cho các provider đó.

## Tính năng giữ lại

| Tính năng | Phạm vi |
|---|---|
| RTK Token Saver | Nén tool results trước khi gửi upstream; bỏ qua một request bằng `X-9Router-Token-Saver: off` |
| Combos + fallback | Nhiều model/account, chuyển khi lỗi hoặc hết quota |
| Quota & usage | Thống kê và reset windows theo dữ liệu provider hỗ trợ |
| Core translators | Format conversion, tool calls/thinking và SSE; không đồng nghĩa bật lại provider đã bỏ |
| OAuth/API keys | Quản lý credentials và tự refresh cho provider được giữ |
| Outbound proxy pools | HTTP/SOCKS proxy cho upstream, tách biệt reverse proxy bảo vệ dashboard |

### SQLite và optional TLS transport

State/usage lưu SQLite theo `DATA_DIR` (mặc định `~/.9router`). Bun dùng `bun:sqlite`; Node dùng optional `better-sqlite3` rồi built-in `node:sqlite` (Node ≥24 bỏ qua `better-sqlite3` để tránh native crash). Node ≥22.13 có SQLite không cần experimental flag; **không còn SQL.js/pure-JS fallback**.

`wreq-js` là **optional native TLS transport** cho OpenCode. Cài ở bước chuẩn bị dependency; deployment phải có cả package và native binding `@wreq-js` đúng OS/CPU/libc. Postbuild standalone sao chép các package đã cài; Docker build trên Alpine lấy binding musl. Loader chỉ đọc package đã triển khai hoặc thư mục runtime do operator chuẩn bị — **không chạy npm install, không download package/browser lúc xử lý request**.

### Root và CLI là hai package khác nhau

Root [package.json](package.json) (`9router-app`, private) build dashboard/gateway. Launcher [CLI package](cli/package.json) được publish riêng tên `9router`, có version/build riêng; `npm run cli:pack` build + đóng gói từ source. CLI khai báo optional `wreq-js` để máy cài CLI chọn binding phù hợp, không dựa vào binary của máy build. Xem [CLI README](cli/README.md) cho launcher/tray; bản npm đã publish không mặc định là slim.

## Credentials, IP và vận hành an toàn

Xem contract hiện tại trong [`.env.example`](.env.example):

| Biến | Lưu ý |
|---|---|
| `JWT_SECRET` | Đổi thành secret ngẫu nhiên dài để ký session cookie |
| `INITIAL_PASSWORD` | Đổi trước khi chạy; không dùng mật khẩu mặc định `123456` |
| `API_KEY_SECRET` / `MACHINE_ID_SALT` | Dùng secret riêng; không đưa credentials vào log hoặc commit |
| `DATA_DIR` | Thư mục SQLite có quyền ghi; backup trước khi migration, không dùng DB thật cho test |
| `PORT` | Ví dụ/container dùng `20128`; root dev script mặc định `20127` nếu không override |
| `REQUIRE_API_KEY` / `AUTH_COOKIE_SECURE` | Bật API-key enforcement và secure cookie phù hợp khi đưa qua HTTPS/public reverse proxy |

Giữ [custom-server.js](custom-server.js) làm production entrypoint: lấy IP từ TCP peer, loại header giả mạo và chỉ nhận forwarding IP từ reverse proxy loopback. Reverse proxy phải ghi đè header forwarding của client. Không bỏ dashboard authentication, không expose trực tiếp `.env`, SQLite hoặc token backup. Các biến cloud sync/tunnel/SSO cũ không bật lại tính năng đã bỏ.

## Tài liệu

| Tài liệu | Nội dung |
|---|---|
| [CLAUDE.md](CLAUDE.md) | Phạm vi slim, lệnh phát triển và lưu ý kiểm thử |
| [Engine guide](open-sse/AGENTS.md) | Routing/translation và quy ước sửa engine |
| [Architecture](docs/ARCHITECTURE.md) | Bối cảnh kiến trúc upstream; có phần cũ/đã bỏ, không phải contract runtime slim |
| [Changelog](CHANGELOG.md) | Lịch sử thay đổi |

## Acknowledgments & License

- [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) — nguồn cảm hứng cho port JavaScript.
- [RTK](https://github.com/rtk-ai/rtk) — ý tưởng token saver được port sang JavaScript.
- [Caveman](https://github.com/JuliusBrussee/caveman) / [Ponytail](https://github.com/DietrichGebert/ponytail) — nguồn cho các prompt hooks tùy chọn vẫn được giữ.
- MIT License — xem [LICENSE](LICENSE).

Fork ngapngap/9router dựa trên ngapngap/9router. Bạn chỉ trả cho provider dùng trực tiếp; giá/quota do provider quyết định.
