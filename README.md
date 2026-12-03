# OwnBrain

> **Language:** **English** | [Tiếng Việt](README.vi.md)

**OwnBrain** is a self-hosted, open-source long-term memory server for AI coding agents (**Claude Code**, **Antigravity**, **Cursor**, and any MCP client). It stores your preferences, project decisions, and facts in a local SQLite database (or Cloudflare D1) with **zero external LLM calls**, built-in **Vietnamese + English** keyword search, **Secret Guard**, **per-device scene isolation**, and a zero-build **Web Dashboard**.

---

## Why OwnBrain?

- **Local-first by default:** Runs directly on your computer over `stdio` — no web server, no open ports, no cloud account, and no monthly bills.
- **No LLM API calls on the server:** Your AI client handles reasoning; OwnBrain only stores, searches, and protects memories deterministically.
- **Built for Vietnamese & English:** Native handling of Vietnamese diacritics (including `đ`/`Đ`), bilingual queries, and mixed Vietnamese–English technical phrasing.
- **Security by default:** Blocks common secrets (API keys, private keys, JWTs, tokens) via Secret Guard, isolates memories by `scene` per device token, never stores raw tokens, and ships with a strict-CSP Web Dashboard.
- **Zero lock-in:** One-click JSON/Markdown export, WAL-safe SQLite backups, and optional sync across devices via Tailscale, Cloudflare Tunnel, or Cloudflare Workers + D1.

---

## Quick Start (Default: Single Computer, Local `stdio`, No Server)

This is the recommended starting point. Your memories stay in a single SQLite file on your machine (`~/.ownbrain/brain.db`).

### Requirements

- **Node.js 22.16.0+** (22.x) or **24.0.0+** (with built-in `node:sqlite` FTS5 — Node 22.14.0 is too old).

### 1. Clone and build

```bash
git clone https://github.com/<your-username>/ownbrain.git
cd ownbrain
npm install
npm run build
```

*(Optional)* If you want to run `ownbrain` from any folder instead of `node dist/cli/index.js`:

```bash
npm link
```

### 2. Configure your AI client (and install AI rules/skill)

Run `init-client` inside your project folder (or pass `--dir <project-folder>`). Existing config files are **never overwritten** — if one already exists, OwnBrain writes a `.ownbrain.example` snippet beside it.

```bash
# Claude Code (.mcp.json + CLAUDE.md + .claude/skills/ownbrain/SKILL.md)
node dist/cli/index.js init-client --client claude-code --install-rules

# Antigravity (.agents/mcp_config.json + GEMINI.md + .agents/skills/ownbrain/SKILL.md)
node dist/cli/index.js init-client --client antigravity --install-rules

# Cursor (.cursor/mcp.json + .cursor/rules/ownbrain.mdc + .cursor/skills/ownbrain/SKILL.md)
node dist/cli/index.js init-client --client cursor --install-rules

# Or generate for all three at once
node dist/cli/index.js init-client --client all --install-rules
```

> Add `--global` together with `--install-rules` to install the OwnBrain rule block and skill at user level (`~/.claude/`, `~/.gemini/`, `~/.cursor/`).
> Use `--db /path/to/brain.db` if you want to store your SQLite file in a custom location.

### 3. Restart your AI client and test

Restart Claude Code, Antigravity, or Cursor and ask your assistant:

- *"Check `memory_status` and remember that I prefer TypeScript strict mode."*
- *"What are my coding preferences?"* (triggers `recall`)

That's it — **no server process to keep running**, **no firewall rules**, and **no tokens needed** in local `stdio` mode.

---

## Optional: Connecting Multiple Devices (Plain-English Guide)

Only set this up if you want your laptop, desktop, work PC, or phone to share the same memory database.

> **Plain-English networking primer:**
> - **HTTP local (`127.0.0.1:3777`)** is only reachable from the same machine.
> - **Private network (Tailscale):** Like a private tunnel linking only your own devices. Nobody else on the internet can even see the server.
> - **Public HTTPS (Cloudflare Tunnel or Cloudflare Workers):** Gives your OwnBrain a normal `https://...` address reachable from any machine (such as a school/lab PC where you cannot install Tailscale). Because it is on the public internet, you must protect it carefully (see [Public-Mode Security Risks](#public-mode-security-risks)).

### Step A: Start the HTTP server & Web Dashboard locally

1. **Create your first admin token** (OwnBrain never creates a default password):
   ```bash
   node dist/cli/index.js token create --name "home-admin" --scenes "*" --permissions admin
   ```
   Copy the `ob_...` token shown once — it is hashed with SHA-256 and never shown again.

2. **Start the server:**
   ```bash
   node dist/cli/index.js start
   ```
   - MCP endpoint: `http://127.0.0.1:3777/mcp`
   - Web Dashboard: `http://127.0.0.1:3777/` (sign in with your device token to browse/edit memories, export/import, or issue 2h/4h temporary tokens for shared PCs)

3. **Create a scoped temporary token for a shared/school/work PC** (never reuse your `admin` token there):
   ```bash
   node dist/cli/index.js token create \
     --name "school-lab-pc" \
     --scenes "School,General" \
     --permissions read_write \
     --expires 4h
   ```

4. **Generate HTTP client config:**
   ```bash
   node dist/cli/index.js init-client \
     --client claude-code \
     --mode http \
     --url "https://your-ownbrain-url/mcp"
   ```
   Replace `<YOUR_OWNBRAIN_TOKEN>` with your token. **Never commit `.mcp.json` (or any client config containing a real token) to git.**

### Step B: Pick a remote hosting option

- **Option 1 — VPS + Tailscale (Recommended for privacy, zero public ports):**
  Uses `docker-compose.tailscale.yml`. See [deploy/VPS_DEPLOYMENT.md](deploy/VPS_DEPLOYMENT.md).
- **Option 2 — VPS + Cloudflare Tunnel (Public HTTPS, zero open firewall ports):**
  Uses `docker-compose.tunnel.yml` with `OWNBRAIN_PUBLIC=true` and `OWNBRAIN_PUBLIC_URL=https://<your-hostname>`. See [deploy/VPS_DEPLOYMENT.md](deploy/VPS_DEPLOYMENT.md).
- **Option 3 — Cloudflare Workers + D1 (Serverless, no VPS to maintain):**
  Uses `wrangler.toml` and `migrations/`. See [deploy/CLOUDFLARE_WORKERS.md](deploy/CLOUDFLARE_WORKERS.md).

---

## Protecting a Public Domain with Cloudflare Zero Trust (Service Token)

If you expose OwnBrain on a custom domain (via Cloudflare Tunnel or a Cloudflare Worker custom route), put **Cloudflare Zero Trust Access** in front of it so unauthorized internet traffic is blocked at Cloudflare's edge before ever reaching your server.

> **Important order:** Create the Cloudflare Access application & policy **first**, *before* attaching the public hostname to your Tunnel or Worker, so the endpoint is never unprotected even for a minute.

1. In **Cloudflare Zero Trust Dashboard**, enable **2FA** on your Cloudflare account.
2. Go to **Access → Service Auth → Service Tokens → Create Service Token** (e.g. `ownbrain-laptop`). Copy both:
   - `CF-Access-Client-Id`
   - `CF-Access-Client-Secret`
3. Go to **Access → Applications → Add an application → Self-hosted** for your hostname (e.g. `brain.example.com`):
   - Add a **Service Auth** policy allowing your Service Token (for MCP clients).
   - Add an **Allow** policy with your own email + OTP/passkey (for opening the Web Dashboard in a browser).
4. Generate an MCP config pre-filled with all **3 required HTTP headers** using `--cf-access`:
   ```bash
   node dist/cli/index.js init-client \
     --client claude-code \
     --mode http \
     --url "https://brain.example.com/mcp" \
     --cf-access
   ```
   This produces the 3 headers automatically (example for Claude Code / Cursor):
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
   *(For Antigravity, `init-client` automatically writes `"serverUrl"` with the same 3 `"headers"` into `.agents/mcp_config.json`.)*
5. Replace the three `<YOUR_...>` placeholders locally and make sure the config file is **gitignored**.

---

## Architecture

```mermaid
flowchart LR
  subgraph Clients["AI Clients & Browser"]
    CC["Claude Code"]
    AG["Antigravity"]
    CU["Cursor"]
    WEB["Desktop / Mobile Browser"]
  end

  subgraph Transport["Transport Layer"]
    STDIO["Local stdio<br/>(Default, no server)"]
    HTTP["Streamable HTTP + REST + Web UI<br/>(127.0.0.1 / Tailscale / CF Tunnel)"]
    EDGE["Cloudflare Workers<br/>(+ AUTH_RATE_LIMITER)"]
  end

  subgraph Core["OwnBrain Core (Runtime-Agnostic)"]
    AUTH["Token RBAC & Scene Isolation<br/>+ HttpOnly Session + CSRF"]
    GUARD["Secret Guard<br/>(blocks keys, tokens, PEMs)"]
    SEARCH["Bilingual Search Engine<br/>(VI / EN, diacritics & đ-folding)"]
    TOOLS["10 MCP Tools + REST API"]
  end

  subgraph Storage["StorageAdapter"]
    SQLITE["SQLite + FTS5<br/>(WAL, 0600)"]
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

## Deployment Comparison: Local vs VPS vs Cloudflare

| Option | Cost | Privacy | Setup Effort | Multi-Device & Web UI | Key Limits / Notes |
|---|---|---|---|---|---|
| **Local (`stdio`)** *(Default)* | Free | **Highest** (data never leaves your PC) | **Lowest** (2 commands) | Single computer (`stdio`); optional `ownbrain start` for localhost Web UI | Requires Node.js 22.16+ or 24+. |
| **VPS + Tailscale** | VPS cost (~\$4–6/mo) | **Very High** (private WireGuard mesh, 0 public ports) | Medium (Docker + Tailscale key) | All your personal devices on your Tailnet | Devices must run Tailscale (not suitable for locked-down school/lab PCs). |
| **VPS + Cloudflare Tunnel** | VPS + domain | Medium (Cloudflare terminates TLS; VPS provider hosts disk) | Medium (Docker + CF Tunnel + Access) | Any device with HTTPS (great with Zero Trust Service Tokens) | Sets `OWNBRAIN_PUBLIC=true`; always pair with Cloudflare Access + 2FA. |
| **Cloudflare Workers + D1** | Free tier available | Medium (Cloudflare hosts compute & D1) | Medium (`wrangler` CLI + D1 migrations) | Any device globally + built-in edge rate limiting | Workers Free: 100k req/day, 10 ms CPU/req; D1 Free: 500 MB/DB, 5M reads/day, 100k writes/day. |

---

## Search Language Support

- **Officially supported and benchmarked:** **Vietnamese** (with and without diacritics, including `đ`/`Đ`), **English**, and **mixed Vietnamese–English** queries.
- **Other Latin-script languages:** Supported on a best-effort basis via Unicode normalization and diacritic folding (not formally benchmarked).
- **Chinese, Japanese, Korean (CJK):** Stored, listed, and exported **safely without corruption**, but **keyword search is NOT supported yet** (FTS5 `unicode61` splits on whitespace/punctuation rather than CJK word boundaries).

---

## Public-Mode Security Risks

Whenever `OWNBRAIN_PUBLIC=true` (Cloudflare Tunnel, Tailscale Funnel, Cloudflare Workers), OwnBrain prints startup warnings and displays a persistent security banner in the Web Dashboard:

- **A leaked token exposes every memory inside that token's `allowed_scenes`.** Never use an `admin` token on shared, school, or work computers — issue short-lived (`2h`/`4h`), scene-scoped `read` or `read_write` tokens and revoke them immediately if compromised (revoking a token immediately kills its active Web UI sessions too).
- **Infrastructure providers can technically read unencrypted data** stored on a VPS or in Cloudflare D1. Do not store sensitive personal, medical, financial, or secret material on public deployments.
- **Secret Guard is a safety net, not a guarantee.** It blocks common patterns (API keys, private keys, JWTs, database URIs, `ob_` tokens), but cannot catch every custom secret. Never ask your AI to remember passwords or secrets.
- **Enable 2FA** on your Cloudflare, Tailscale, and VPS accounts before exposing any endpoint.
- **Never expose raw port `3777` directly to the internet** — `ownbrain start` speaks plain HTTP and is designed to bind to `127.0.0.1` or sit strictly behind Tailscale Serve / Cloudflare Tunnel TLS.

> **Cảnh báo bảo mật (Tiếng Việt):** Khi chạy ở chế độ công khai (`OWNBRAIN_PUBLIC=true`), lộ token là lộ toàn bộ ký ức trong phạm vi token đó; nhà cung cấp hạ tầng về mặt kỹ thuật đọc được dữ liệu chưa mã hóa; Secret Guard không thể chặn 100% mọi bí mật. Luôn bật 2FA, dùng Cloudflare Zero Trust khi mở domain công khai, và chỉ cấp token tạm 2h/4h giới hạn scene cho máy chung.

---

## MCP Tools & CLI Reference

### 10 MCP Tools

| Tool | Required Permission | Purpose |
|---|---|---|
| `recall` | `read` | Ranked keyword search (supports `scene`, `current_scene`, `type`, `limit`, `include_superseded`) |
| `list_memories` | `read` | Paginated browse by `scene`, `type`, `device`, `include_superseded` |
| `get_persona` | `read` | Fetch `persona` memories for active context |
| `memory_status` | `read` | Memory counts per scene, storage backend info, active scope |
| `export_memory` | `read` | Export memories as JSON or Markdown in-response |
| `remember` | `read_write` | Save a memory (Secret Guard + dedup + write-time similar-memory suggestions + `superseded_by`) |
| `update_memory` | `read_write` | Update content, scene, type, priority, or `superseded_by` |
| `forget_memory` | `read_write` | Preview by keyword or delete strictly by `id` (auto-relinks superseded chains) |
| `import_memory` | `admin` | Import OwnBrain JSON export with dedup & Secret Guard |
| `clear_memory` | `admin` | Delete all memories (preserves device tokens) |

### Essential CLI Commands

```bash
# Run MCP over stdio (default local mode)
node dist/cli/index.js stdio [--db <path>]

# Start HTTP MCP + Web Dashboard (default 127.0.0.1:3777)
node dist/cli/index.js start [--host <host>] [--port <port>] [--public-url <https-url>]

# Manage device tokens
node dist/cli/index.js token create --name <name> --scenes <s1,s2> --permissions <read|read_write|admin> [--expires <4h|7d|ISO>] [--sql]
node dist/cli/index.js token list
node dist/cli/index.js token revoke <token-id>

# Generate MCP client configs & AI rules/skill
node dist/cli/index.js init-client --client <antigravity|claude-code|cursor|all> [--mode <stdio|http>] [--url <url>] [--cf-access] [--install-rules] [--global]

# Create a WAL-safe SQLite backup (keeps newest 14 snapshots by default)
node dist/cli/index.js backup [--db <path>] [--out <dir>] [--keep 14]

# Migrate legacy TencentDB Agent Memory vectors.db (read-only source)
node dist/cli/index.js migrate-tencent <path/to/vectors.db> --dry-run [--scene-map <map.json>]
```

- Backup & restore runbook: [deploy/BACKUP_AND_RESTORE.md](deploy/BACKUP_AND_RESTORE.md)
- AI memory protocol reference: [OWNBRAIN_PROTOCOL.md](OWNBRAIN_PROTOCOL.md)

---

## Credits & License

- **Inspired by [TencentDB Agent Memory](https://github.com/Tencent/TencentDB-Agent-Memory)** (conceptual inspiration for scene-based personal AI memory; OwnBrain is written from scratch with zero copied source code).
- Licensed under the **MIT License** — see [LICENSE](LICENSE).
