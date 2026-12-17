<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/logo-badge.png" />
    <img alt="OwnBrain" src="assets/logo-badge.png" width="128" height="128" />
  </picture>

  <h1>OwnBrain</h1>

  <p>
    <strong>Bộ nhớ dài hạn tự lưu trữ, ưu tiên cục bộ cho các AI agent lập trình.</strong><br />
    Hỗ trợ <strong>Claude Code</strong>, <strong>Codex</strong>, <strong>Antigravity</strong>, <strong>Cursor</strong>, <strong>Windsurf</strong>, <strong>Qoder</strong>, <strong>VS Code Copilot</strong>, <strong>Cline</strong> và mọi MCP client — lưu gọn trong SQLite trên máy bạn hoặc Cloudflare D1.
  </p>

  <p>
    <a href="https://www.npmjs.com/package/ownbrain"><img src="https://img.shields.io/npm/v/ownbrain?style=flat-square&color=e5c683&labelColor=141917" alt="Phiên bản npm" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-141917?style=flat-square&labelColor=1e2623" alt="Giấy phép MIT" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22.16-141917?style=flat-square&labelColor=1e2623" alt="Node.js >= 22.16" />
    <img src="https://img.shields.io/badge/TypeScript-strict-141917?style=flat-square&labelColor=1e2623" alt="TypeScript" />
    <img src="https://img.shields.io/badge/protocol-MCP-e5c683?style=flat-square&labelColor=141917" alt="MCP" />
    <img src="https://img.shields.io/badge/storage-SQLite%20%7C%20D1-141917?style=flat-square&labelColor=1e2623" alt="SQLite | Cloudflare D1" />
  </p>

  <p>
    <a href="README.md">English</a> &nbsp;·&nbsp; <strong>Tiếng Việt</strong>
  </p>

  <p>
    <a href="#điểm-nổi-bật">Điểm nổi bật</a> &nbsp;·&nbsp;
    <a href="#bắt-đầu-nhanh-mặc-định-chạy-trên-1-máy-qua-stdio-không-cần-server">Bắt đầu nhanh</a> &nbsp;·&nbsp;
    <a href="#sơ-đồ-kiến-trúc">Kiến trúc</a> &nbsp;·&nbsp;
    <a href="#so-sánh-cách-triển-khai-local--vps--cloudflare">Triển khai</a> &nbsp;·&nbsp;
    <a href="#rủi-ro-bảo-mật-khi-chạy-public">Bảo mật</a> &nbsp;·&nbsp;
    <a href="#10-công-cụ-mcp--lệnh-cli-thường-dùng">Công cụ &amp; CLI</a>
  </p>
</div>

---

## Điểm nổi bật

| Nguyên tắc | Lợi ích thực tế |
|---|---|
| **Mặc định chạy cục bộ (`stdio`)** | Chạy thẳng trên máy cá nhân — không cần bật server, không mở cổng mạng, không tài khoản cloud, chi phí 0 đồng. |
| **Server không gọi LLM** | AI client lo suy luận; OwnBrain chỉ lưu trữ, xếp hạng từ khóa tất định bằng SQLite FTS5 và bảo vệ dữ liệu. |
| **Tối ưu tiếng Việt & tiếng Anh** | Xử lý chuẩn dấu tiếng Việt (kể cả `đ`/`Đ`), truy vấn không dấu và câu hỏi trộn Việt–Anh mà không cần cài model nặng. |
| **Bảo mật từ thiết kế** | **Secret Guard** chặn API key, private key, JWT, token; phân quyền `read` / `read_write` / `admin` và cô lập `scene` theo thiết bị; không lưu token thô; Web Dashboard dùng CSP chặt. |
| **Không bị khóa nền tảng** | Xuất JSON/Markdown một bấm, sao lưu SQLite an toàn khi đang chạy WAL, phục hồi tiếp tục được giữa SQLite & D1, tùy chọn đồng bộ qua Tailscale, Cloudflare Tunnel hoặc Cloudflare Workers. |

---

## Bắt đầu nhanh (Mặc định: Chạy trên 1 máy qua `stdio`, không cần server)

Đây là cách đơn giản và riêng tư nhất. Toàn bộ ký ức nằm trong một file SQLite trên máy bạn (`~/.ownbrain/brain.db`).

### Yêu cầu

- **Node.js 22.16.0+** (nhánh 22.x) hoặc **24.0.0+** (có sẵn `node:sqlite` FTS5 — bản Node 22.14.0 không đủ).

### 1. Cài đặt

**Nhanh nhất (qua npm — cài sẵn lệnh `ownbrain` toàn cục):**

```bash
npm install -g ownbrain
```

**Hoặc tải mã nguồn và tự build** (nên dùng nếu bạn muốn build Docker hoặc deploy Cloudflare Workers):

```bash
git clone https://github.com/TranTrongQuyet-1812/OwnBrain.git
cd OwnBrain
npm install
npm run build
# (Tùy chọn) Giải phóng ~350 MB sau khi build nếu bạn chỉ chạy cục bộ (node_modules còn ~27 MB):
# npm prune --omit=dev
```

*(Tùy chọn)* Nếu muốn gõ lệnh `ownbrain` ở bất kỳ thư mục nào thay vì `node dist/cli/index.js`:

```bash
npm link
```

### 2. Sinh cấu hình cho AI client (kèm bộ rule & skill)

Chạy các lệnh dưới đây **ngay trong thư mục `ownbrain`** và truyền `--dir /duong/dan/du-an-cua-ban` để ghi cấu hình vào đúng dự án mục tiêu (không ghi nhầm vào chính repo `ownbrain`). Nếu đã chạy `npm link`, bạn có thể chạy thẳng `ownbrain init-client ...` ngay trong thư mục dự án của mình mà không cần `--dir`.

Lệnh này **không bao giờ ghi đè file cấu hình đang có** — nếu file đã tồn tại, OwnBrain sẽ ghi file mẫu `.ownbrain.example` bên cạnh để bạn tự gộp.

```bash
# Claude Code (.mcp.json + CLAUDE.md + .claude/skills/ownbrain/SKILL.md)
node dist/cli/index.js init-client --client claude-code --install-rules --dir /duong/dan/du-an-cua-ban

# Antigravity (.agents/mcp_config.json + GEMINI.md + .agents/skills/ownbrain/SKILL.md)
node dist/cli/index.js init-client --client antigravity --install-rules --dir /duong/dan/du-an-cua-ban

# Cursor (.cursor/mcp.json + .cursor/rules/ownbrain.mdc + .cursor/skills/ownbrain/SKILL.md)
node dist/cli/index.js init-client --client cursor --install-rules --dir /duong/dan/du-an-cua-ban

# Hoặc sinh cả ba cùng lúc
node dist/cli/index.js init-client --client all --install-rules --dir /duong/dan/du-an-cua-ban
```

> Thêm `--db /duong/dan/brain.db` nếu muốn đặt file SQLite ở vị trí riêng.

#### Các AI client hỗ trợ MCP khác (Codex, Windsurf, Qoder, Cline, Roo Code, VS Code Copilot, Claude Desktop, Zed...)

Mọi công cụ hỗ trợ chuẩn MCP `stdio` đều cắm trực tiếp được — chỉ cần thêm khối cấu hình chuẩn này (nếu cài từ mã nguồn thay vì `npm install -g ownbrain`, đổi `"command"` thành `"node"` và `"args"` thành `["/duong/dan/OwnBrain/dist/cli/index.js", "stdio"]`):

```json
{
  "mcpServers": {
    "ownbrain": {
      "command": "ownbrain",
      "args": ["stdio"]
    }
  }
}
```

#### Cài toàn cục cho mọi dự án (`--global`)

Cờ `--global` đi kèm `--install-rules` **chỉ** cài khối rule và `SKILL.md` ở cấp người dùng (`~/.claude/`, `~/.gemini/`, `~/.cursor/`). Cấu hình máy chủ MCP do `init-client` sinh ra vẫn nằm ở **cấp dự án** (`--dir`).

> [!IMPORTANT]
> Chỉ dùng `--global` khi bạn cũng đăng ký OwnBrain làm **máy chủ MCP cấp người dùng** theo hướng dẫn bên dưới — nếu không, rule toàn cục sẽ bảo AI gọi các công cụ OwnBrain ở những dự án chưa nối MCP.

Cách đăng ký OwnBrain một lần ở cấp người dùng cho mọi dự án:

- **Claude Code** (lưu vào `~/.claude.json`):
  ```bash
  claude mcp add --scope user ownbrain -- node /duong/dan/toi/ownbrain/dist/cli/index.js stdio
  ```
- **Cursor:** chép mục `mcpServers.ownbrain` mà `init-client` sinh ra vào `~/.cursor/mcp.json`.
- **Antigravity:** chép mục `mcpServers.ownbrain` mà `init-client` sinh ra vào `~/.gemini/config/mcp_config.json` (kiểm tra lại trong **Additional Options (...) → MCP Servers**).

### 3. Khởi động lại AI client và dùng thử

Mở lại Claude Code, Antigravity hoặc Cursor rồi thử nhắn:

- *"Kiểm tra `memory_status` và nhớ giúp mình là mình thích dùng TypeScript strict mode."*
- *"Mình có thói quen code gì?"* (AI sẽ gọi `recall`)

Xong! Ở chế độ `stdio` cục bộ bạn **không cần bật server chạy nền**, **không cần mở cổng**, và **không cần tạo token**.

---

## Phần mở rộng: Nối nhiều máy (Viết dễ hiểu cho người không rành mạng)

Chỉ cần làm phần này nếu bạn muốn máy ở nhà, máy công ty, máy trường hoặc điện thoại dùng chung một bộ nhớ.

> **Giải thích nhanh không cần rành mạng:**
> - **HTTP cục bộ (`127.0.0.1:3777`):** Chỉ máy đang chạy mới truy cập được — dùng để mở Web Dashboard ngay trên máy mình.
> - **Mạng riêng (Tailscale):** Giống như một sợi dây riêng nối các thiết bị của riêng bạn. Người ngoài trên internet hoàn toàn không nhìn thấy server của bạn.
> - **HTTPS công khai (Cloudflare Tunnel hoặc Cloudflare Workers):** Cho bạn một địa chỉ `https://...` bình thường để truy cập từ mọi máy (kể cả máy trường / máy công ty không cài được Tailscale). Vì địa chỉ nằm trên internet công khai nên bắt buộc bảo vệ kỹ (xem mục [Rủi ro bảo mật khi chạy public](#rủi-ro-bảo-mật-khi-chạy-public)).

### Bước A: Bật HTTP server & Web Dashboard cục bộ

1. **Tạo token quản trị (`admin`) đầu tiên** (OwnBrain không bao giờ tự tạo mật khẩu mặc định):
   ```bash
   node dist/cli/index.js init-admin
   # Hoặc đặt tên / thời hạn tùy chỉnh:
   # node dist/cli/index.js token create --name "home-admin" --scenes "*" --permissions admin
   ```
   Sao chép chuỗi `ob_...` hiện ra **duy nhất một lần** — server chỉ lưu mã băm SHA-256. (`init-admin` tạo token admin vĩnh viễn tên `"admin"` và tự chặn nếu đã có admin đang hoạt động.)

2. **Chạy server:**
   ```bash
   node dist/cli/index.js start
   ```
   - Endpoint MCP: `http://127.0.0.1:3777/mcp`
   - Web Dashboard: `http://127.0.0.1:3777/` (đăng nhập bằng token để xem/sửa/xóa ký ức, xuất/nhập file, hoặc tạo nhanh token tạm 2h/4h ngay trên điện thoại).

3. **Tạo token tạm giới hạn `scene` cho máy chung / máy trường** (tuyệt đối không dùng token `admin` ở máy chung — lệnh 1 dòng chạy được trên cả PowerShell, CMD, macOS và Linux):
   ```bash
   node dist/cli/index.js token create --name "may-truong" --scenes "School,General" --permissions read_write --expires 4h
   ```
   Xem danh sách token bằng `node dist/cli/index.js token list` và thu hồi ngay khi dùng xong bằng `node dist/cli/index.js token revoke <token-id>` (hoặc quản lý trực tiếp trong tab **Token** của Web Dashboard).

4. **Nối nhiều máy / AI client qua HTTP** (máy phụ **không cần** cài Node.js hay OwnBrain — chỉ cần dán khối JSON cấu hình kèm token riêng của máy đó vào AI client):
   ```bash
   node dist/cli/index.js init-client --client claude-code --mode http --url "https://dia-chi-ownbrain-cua-ban/mcp" --dir /duong/dan/du-an-cua-ban
   ```
   Thay `<YOUR_OWNBRAIN_TOKEN>` bằng token vừa tạo. **Tuyệt đối không commit `.mcp.json` (hay file cấu hình có chứa token thật) lên git.**

### Bước B: Chọn cách đưa lên mạng nhiều máy

- **Cách 1 — VPS + Tailscale (Khuyên dùng cho riêng tư, 0 cổng public):**
  Dùng `docker-compose.tailscale.yml`. Xem chi tiết tại [deploy/VPS_DEPLOYMENT.md](deploy/VPS_DEPLOYMENT.md).
- **Cách 2 — VPS + Cloudflare Tunnel (HTTPS công khai, không mở cổng tường lửa VPS):**
  Dùng `docker-compose.tunnel.yml` (tự bật `OWNBRAIN_PUBLIC=true`, đặt thêm `OWNBRAIN_PUBLIC_URL=https://<ten-mien-cua-ban>`). Xem [deploy/VPS_DEPLOYMENT.md](deploy/VPS_DEPLOYMENT.md).
- **Cách 3 — Container đơn sau Dokploy / Reverse Proxy / Cloudflare Tunnel có sẵn:**
  Build trực tiếp từ `Dockerfile` (đã gắn sẵn lệnh `ownbrain` tại `/usr/local/bin/ownbrain`), mount volume `/data`, đặt `OWNBRAIN_HOST=0.0.0.0`, `OWNBRAIN_PUBLIC=true`, `OWNBRAIN_PUBLIC_URL=https://<ten-mien-cua-ban>`, rồi mở Terminal trong container/Dokploy gõ trực tiếp `ownbrain init-admin`, `ownbrain token list`, `ownbrain token revoke <token-id>`. Xem [deploy/VPS_DEPLOYMENT.md](deploy/VPS_DEPLOYMENT.md).
- **Cách 4 — Cloudflare Workers + D1 (Serverless, không cần thuê VPS):**
  Dùng `wrangler.toml` và thư mục `migrations/`. Xem [deploy/CLOUDFLARE_WORKERS.md](deploy/CLOUDFLARE_WORKERS.md).

---

## Bảo vệ tên miền công khai sau Cloudflare Zero Trust (Service Token)

Khi mở OwnBrain qua tên miền riêng (Cloudflare Tunnel hoặc Worker có custom domain), hãy đặt **Cloudflare Zero Trust Access** chắn phía trước để mọi request lạ bị chặn ngay từ edge của Cloudflare trước khi chạm vào server của bạn.

> [!IMPORTANT]
> Hãy tạo ứng dụng và chính sách **Cloudflare Access trước**, rồi *mới* gắn tên miền công khai vào Tunnel hoặc Worker, để endpoint không bị hở dù chỉ một phút.

1. Bật **xác thực hai yếu tố (2FA)** trên tài khoản Cloudflare.
2. Vào **Cloudflare Zero Trust Dashboard → Access → Service Auth → Service Tokens → Create Service Token** (ví dụ `ownbrain-laptop`) và lưu lại hai giá trị:
   - `CF-Access-Client-Id`
   - `CF-Access-Client-Secret`
3. Vào **Access → Applications → Add an application → Self-hosted** cho tên miền của bạn (ví dụ `brain.example.com`):
   - Tạo chính sách **Service Auth** cho phép Service Token vừa tạo (dành cho AI client MCP).
   - Tạo chính sách **Allow** theo email của bạn (OTP / passkey) để bạn mở Web Dashboard trên trình duyệt máy tính và điện thoại.
4. Dùng cờ `--cf-access` để `init-client` sinh sẵn đủ **3 header bắt buộc** (lệnh 1 dòng chạy được trên cả PowerShell, CMD, macOS và Linux):
   ```bash
   node dist/cli/index.js init-client --client claude-code --mode http --url "https://brain.example.com/mcp" --cf-access --dir /duong/dan/du-an-cua-ban
   ```
   File cấu hình sinh ra sẽ có đủ 3 header (ví dụ với Claude Code / Cursor):
   ```json
   {
     "mcpServers": {
       "ownbrain": {
         "type": "http",
         "url": "https://brain.example.com/mcp",
         "headers": {
           "Authorization": "Bearer <YOUR_OWNBRAIN_TOKEN>",
           "CF-Access-Client-Id": "<YOUR_CF_ACCESS_CLIENT_ID>",
           "CF-Access-Client-Secret": "<YOUR_CF_ACCESS_CLIENT_SECRET>"
         }
       }
     }
   }
   ```
   *(Với Antigravity, `init-client` tự dùng `"serverUrl"` cùng đúng 3 `"headers"` đó trong `.agents/mcp_config.json`.)*
5. Thay 3 chỗ `<YOUR_...>` bằng giá trị thật trên máy cá nhân và kiểm tra chắc chắn file cấu hình được `.gitignore` chặn.

---

## Sơ đồ kiến trúc

```mermaid
flowchart LR
  subgraph Clients["AI Client & Trình duyệt"]
    CC["Claude Code"]
    AG["Antigravity"]
    CU["Cursor"]
    WEB["Trình duyệt PC / Điện thoại"]
  end

  subgraph Transport["Lớp truyền tải"]
    STDIO["Local stdio<br/>(Mặc định, không server)"]
    HTTP["Streamable HTTP + REST + Web UI<br/>(127.0.0.1 / Tailscale / CF Tunnel)"]
    EDGE["Cloudflare Workers<br/>(+ AUTH_RATE_LIMITER)"]
  end

  subgraph Core["OwnBrain Core (Chạy chung Node & Workers)"]
    AUTH["Token RBAC & Cô lập Scene<br/>+ Cookie HttpOnly + CSRF"]
    GUARD["Secret Guard<br/>(Chặn key, token, PEM)"]
    SEARCH["Tìm kiếm song ngữ<br/>(Việt / Anh, dấu & chữ đ)"]
    TOOLS["10 MCP Tools + REST API"]
  end

  subgraph Storage["StorageAdapter"]
    SQLITE["SQLite + FTS5<br/>(WAL, quyền 0600)"]
    D1["Cloudflare D1<br/>(SQLite + FTS5)"]
  end

  CC & AG & CU --> STDIO
  CC & AG & CU --> HTTP
  CC & AG & CU --> EDGE
  WEB --> HTTP
  WEB --> EDGE

  STDIO --> Core
  HTTP --> Core
  EDGE --> Core

  AUTH --> TOOLS
  GUARD --> TOOLS
  SEARCH --> TOOLS

  Core --> SQLITE
  Core --> D1
```

---

## So sánh cách triển khai: Local / VPS / Cloudflare

| Cách chạy | Chi phí | Độ riêng tư | Độ khó cài đặt | Dùng nhiều máy & Web UI | Giới hạn / Lưu ý chính |
|---|---|---|---|---|---|
| **Local (`stdio`)** *(Mặc định)* | Miễn phí | **Cao nhất** (dữ liệu không rời khỏi máy) | **Thấp nhất** (2 lệnh) | 1 máy (`stdio`); bật `ownbrain start` khi cần Web UI cục bộ | Cần Node.js 22.16+ hoặc 24+. |
| **VPS + Tailscale** | Tiền thuê VPS (~\$4–6/tháng) | **Rất cao** (mạng riêng WireGuard, 0 cổng public) | Trung bình (Docker + key Tailscale) | Mọi thiết bị cá nhân có cài Tailscale | Máy không cài được Tailscale (máy trường/công ty) sẽ không vào được. |
| **VPS + Cloudflare Tunnel** | VPS + tên miền | Trung bình (Cloudflare chấm dứt TLS; VPS giữ ổ đĩa) | Trung bình (Docker + CF Tunnel + Access) | Mọi máy có HTTPS (rất hợp dùng cùng Zero Trust Service Token) | Bật `OWNBRAIN_PUBLIC=true`; nên luôn đặt sau Cloudflare Access + bật 2FA. |
| **Cloudflare Workers + D1** | Có gói miễn phí | Trung bình (Cloudflare giữ compute & D1) | Trung bình (`wrangler` CLI + migration D1) | Mọi nơi + có sẵn rate-limit ở tầng Cloudflare | Workers Free: 100k req/ngày, 10 ms CPU/req; D1 Free: 500 MB/DB, 5M lượt đọc/ngày, 100k lượt ghi/ngày. |

---

## Phạm vi ngôn ngữ tìm kiếm

- **Hỗ trợ chính thức và có bộ đo kiểm thử:** **Tiếng Việt** (có dấu, không dấu, kể cả chữ `đ`/`Đ`), **tiếng Anh**, và **câu hỏi trộn Việt–Anh**.
- **Ngôn ngữ chữ Latin khác:** Dùng được ở mức cơ bản nhờ chuẩn hóa Unicode và bỏ dấu (chưa đo kiểm thử riêng).
- **Tiếng Trung, Nhật, Hàn (CJK):** Lưu trữ, liệt kê và xuất dữ liệu **an toàn không lỗi chữ**, nhưng **chưa hỗ trợ tìm kiếm từ khóa** (bộ tách từ FTS5 `unicode61` tách theo khoảng trắng và dấu câu, chưa có bộ tách từ CJK).

---

## Rủi ro bảo mật khi chạy public

Khi chạy ở chế độ công khai (`OWNBRAIN_PUBLIC=true` — Cloudflare Tunnel, Tailscale Funnel, Cloudflare Workers), OwnBrain luôn in cảnh báo lúc khởi động và hiện dải cảnh báo cố định trên Web Dashboard:

- **Lộ token là lộ toàn bộ ký ức trong phạm vi `allowed_scenes` của token đó.** Tuyệt đối không dùng token `admin` trên máy chung, máy trường hay máy công ty — hãy cấp token `read` hoặc `read_write` giới hạn `scene` và có thời hạn ngắn (`2h`/`4h`), đồng thời thu hồi ngay khi dùng xong (thu hồi token sẽ cắt lập tức mọi phiên Web UI đang mở).
- **Nhà cung cấp hạ tầng (Cloudflare / nhà cung cấp VPS) về mặt kỹ thuật có thể đọc được dữ liệu chưa mã hóa.** Không lưu bí mật nhạy cảm, mật khẩu, tài chính hay dữ liệu tuyệt mật lên bản public.
- **Secret Guard chỉ là lớp chặn hỗ trợ, không thể bắt 100% mọi bí mật.** Không bao giờ yêu cầu AI nhớ mật khẩu, API key hay private key.
- **Bắt buộc bật 2FA** trên tài khoản Cloudflare, Tailscale và VPS trước khi mở endpoint.
- **Tuyệt đối không mở thẳng cổng `3777` ra internet:** `ownbrain start` chạy HTTP thuần không mã hóa, chỉ được lắng nghe `127.0.0.1` hoặc nằm sau lớp TLS của Tailscale Serve / Cloudflare Tunnel.

---

## 10 công cụ MCP & Lệnh CLI thường dùng

### 10 công cụ MCP

| Công cụ | Quyền tối thiểu | Chức năng |
|---|---|---|
| `recall` | `read` | Tìm kiếm từ khóa có xếp hạng (`scene`, `current_scene`, `type`, `limit`, `include_superseded`) |
| `list_memories` | `read` | Liệt kê ký ức có phân trang theo `scene`, `type`, `device`, `include_superseded` |
| `get_persona` | `read` | Lấy các ký ức loại `persona` cho ngữ cảnh hiện tại |
| `memory_status` | `read` | Thống kê số ký ức theo scene, loại lưu trữ, phạm vi quyền |
| `export_memory` | `read` | Xuất ký ức dạng JSON hoặc Markdown trực tiếp trong phản hồi |
| `remember` | `read_write` | Lưu ký ức mới (Secret Guard + chống trùng + gợi ý ký ức tương đồng + `supersedes`) |
| `update_memory` | `read_write` | Sửa nội dung, scene, loại, độ ưu tiên hoặc `superseded_by` |
| `forget_memory` | `read_write` | Tìm trước theo từ khóa hoặc xóa thật theo đúng `id` (tự nối lại chuỗi superseded) |
| `import_memory` | `admin` | Gộp (Merge) file JSON vào kho sẵn có (tối đa 20.000 mục/lần gọi; lọc trùng, Secret Guard, bỏ qua nhóm xung đột) |
| `clear_memory` | `admin` | Xóa toàn bộ ký ức (giữ nguyên danh sách token thiết bị) |

### Lệnh CLI cơ bản

Chạy trong thư mục `ownbrain` (hoặc thay `node dist/cli/index.js` bằng `ownbrain` sau khi chạy `npm link`):

```bash
# Chạy MCP qua stdio (mặc định trên máy cá nhân)
node dist/cli/index.js stdio [--db <đường-dẫn>]

# Chạy HTTP MCP + Web Dashboard (mặc định 127.0.0.1:3777)
node dist/cli/index.js start [--host <địa-chỉ>] [--port <cổng>] [--public-url <https-url>]

# Quản lý token thiết bị
node dist/cli/index.js init-admin [--name <tên>] [--expires <4h|7d|ISO>] [--db <đường-dẫn>]
node dist/cli/index.js token create --name <tên> --scenes <s1,s2> --permissions <read|read_write|admin> [--expires <4h|7d|ISO>] [--sql]
node dist/cli/index.js token list
node dist/cli/index.js token revoke <token-id>

# Sinh cấu hình AI client và cài bộ rule/skill vào thư mục dự án mục tiêu
node dist/cli/index.js init-client --client <antigravity|claude-code|cursor|all> --dir <thư-mục-dự-án> [--mode <stdio|http>] [--url <url>] [--cf-access] [--install-rules] [--global]

# Sao lưu SQLite an toàn khi đang chạy WAL (mặc định giữ 14 bản gần nhất)
node dist/cli/index.js backup [--db <đường-dẫn>] [--out <thư-mục>] [--keep 14]

# Xuất file JSON di động (mở SQLite chỉ đọc hoặc gọi HTTP/D1, không ghi đè file có sẵn; chọn --out trên ổ đĩa cục bộ ghi được)
node dist/cli/index.js export --out <file-moi.json> [--db <đường-dẫn> | --url <url> --token <token>] [--scene <scene>]

# Phục hồi (Restore) có khóa, tiếp tục sau gián đoạn và đối chiếu vào kho đích trống (SQLite <-> D1; đã kiểm cục bộ tới 20.001 mục)
node dist/cli/index.js restore <file.json> [--db <đường-dẫn> | --url <url> --token <token>] [--source-db <đường-dẫn> | --source-url <url> --source-token <token>]
node dist/cli/index.js restore status [--db <đường-dẫn> | --url <url> --token <token>]
node dist/cli/index.js restore finalize [--standalone | --source-db <đường-dẫn> | --source-url <url> --source-token <token>] [--db <đường-dẫn> | --url <url> --token <token>]
node dist/cli/index.js restore abort --confirm [--db <đường-dẫn> | --url <url> --token <token>]

# Chuyển dữ liệu cũ từ TencentDB Agent Memory vectors.db (chỉ đọc file nguồn)
node dist/cli/index.js migrate-tencent <duong-dan/vectors.db> --dry-run [--scene-map <map.json>]
```

- Hướng dẫn sao lưu & khôi phục: [deploy/BACKUP_AND_RESTORE.md](deploy/BACKUP_AND_RESTORE.md)
- Giao thức bộ nhớ cho AI: [OWNBRAIN_PROTOCOL.md](OWNBRAIN_PROTOCOL.md)

---

## Ghi nguồn & Giấy phép

- **Lấy cảm hứng từ [TencentDB Agent Memory](https://github.com/Tencent/TencentDB-Agent-Memory)** (học hỏi ý tưởng bộ nhớ cá nhân phân chia theo `scene`; toàn bộ mã nguồn OwnBrain được viết mới hoàn toàn, không sao chép mã nguồn).
- Phát hành theo **Giấy phép MIT** — xem [LICENSE](LICENSE).
