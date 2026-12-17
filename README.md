<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/logo-badge.png" />
    <img alt="OwnBrain" src="assets/logo-badge.png" width="128" height="128" />
  </picture>

  <h1>OwnBrain</h1>

  <p>
    <strong>Self-hosted, local-first long-term memory for AI coding agents.</strong><br />
    Works with <strong>Claude Code</strong>, <strong>Codex</strong>, <strong>Antigravity</strong>, <strong>Cursor</strong>, <strong>Windsurf</strong>, <strong>Qoder</strong>, <strong>VS Code Copilot</strong>, <strong>Cline</strong>, and any MCP client — stored in your own SQLite or Cloudflare D1 database.
  </p>

  <p>
    <a href="https://www.npmjs.com/package/ownbrain"><img src="https://img.shields.io/npm/v/ownbrain?style=flat-square&color=e5c683&labelColor=141917" alt="npm version" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-141917?style=flat-square&labelColor=1e2623" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22.16-141917?style=flat-square&labelColor=1e2623" alt="Node.js >= 22.16" />
    <img src="https://img.shields.io/badge/TypeScript-strict-141917?style=flat-square&labelColor=1e2623" alt="TypeScript" />
    <img src="https://img.shields.io/badge/protocol-MCP-e5c683?style=flat-square&labelColor=141917" alt="MCP" />
    <img src="https://img.shields.io/badge/storage-SQLite%20%7C%20D1-141917?style=flat-square&labelColor=1e2623" alt="SQLite | Cloudflare D1" />
  </p>

  <p>
    <strong>English</strong> &nbsp;·&nbsp; <a href="README.vi.md">Tiếng Việt</a>
  </p>

  <p>
    <a href="#why-ownbrain">Why OwnBrain</a> &nbsp;·&nbsp;
    <a href="#quick-start-default-single-computer-local-stdio-no-server">Quick Start</a> &nbsp;·&nbsp;
    <a href="#architecture">Architecture</a> &nbsp;·&nbsp;
    <a href="#deployment-comparison-local-vs-vps-vs-cloudflare">Deployment</a> &nbsp;·&nbsp;
    <a href="#public-mode-security-risks">Security</a> &nbsp;·&nbsp;
    <a href="#mcp-tools--cli-reference">Tools &amp; CLI</a>
  </p>
</div>

---

## Why OwnBrain?

| Principle | What it means for you |
|---|---|
| **Local-first by default** | Runs directly on your computer over `stdio` — no web server, no open ports, no cloud account, and zero monthly bills. |
| **Zero server LLM calls** | Your AI client handles reasoning; OwnBrain stores, ranks, and protects memories deterministically with SQLite FTS5. |
| **Native Vietnamese & English** | Handles Vietnamese diacritics (including `đ`/`Đ`), accentless queries, and mixed Vietnamese–English technical phrasing out of the box. |
| **Security by default** | **Secret Guard** blocks API keys, private keys, JWTs, and tokens; per-device RBAC (`read` / `read_write` / `admin`) + `scene` isolation; SHA-256 hashed tokens; strict-CSP Web Dashboard. |
| **Zero lock-in** | One-click JSON/Markdown export, WAL-safe SQLite backups, resumable restore across SQLite & D1, and optional multi-device sync via Tailscale, Cloudflare Tunnel, or Cloudflare Workers. |

---

## Quick Start (Default: Single Computer, Local `stdio`, No Server)

This is the recommended starting point. Your memories stay in a single SQLite file on your machine (`~/.ownbrain/brain.db`).

### Requirements

- **Node.js 22.16.0+** (22.x) or **24.0.0+** (with built-in `node:sqlite` FTS5 — Node 22.14.0 is too old).

### 1. Install

**Fastest (via npm — installs the `ownbrain` CLI globally):**

```bash
npm install -g ownbrain
```

**Or clone and build from source** (recommended if you plan to build Docker images or deploy Cloudflare Workers):

```bash
git clone https://github.com/TranTrongQuyet-1812/OwnBrain.git
cd OwnBrain
npm install
npm run build
# (Optional) Reclaim ~350 MB after building if you only run locally (leaves ~27 MB in node_modules):
# npm prune --omit=dev
```

*(Optional)* If you want to run `ownbrain` from any folder instead of `node dist/cli/index.js`:

```bash
npm link
```

### 2. Configure your AI client (and install AI rules/skill)

Run these commands **from inside your `ownbrain` folder** and pass `--dir /path/to/your-project` so the config is written to your target project (not inside the `ownbrain` repo). If you ran `npm link`, you can also run `ownbrain init-client ...` directly inside your project folder without `--dir`.

Existing config files are **never overwritten** — if one already exists, OwnBrain writes a `.ownbrain.example` snippet beside it.

```bash
# Claude Code (.mcp.json + CLAUDE.md + .claude/skills/ownbrain/SKILL.md)
node dist/cli/index.js init-client --client claude-code --install-rules --dir /path/to/your-project

# Antigravity (.agents/mcp_config.json + GEMINI.md + .agents/skills/ownbrain/SKILL.md)
node dist/cli/index.js init-client --client antigravity --install-rules --dir /path/to/your-project

# Cursor (.cursor/mcp.json + .cursor/rules/ownbrain.mdc + .cursor/skills/ownbrain/SKILL.md)
node dist/cli/index.js init-client --client cursor --install-rules --dir /path/to/your-project

# Or generate for all three at once
node dist/cli/index.js init-client --client all --install-rules --dir /path/to/your-project
```

> Use `--db /path/to/brain.db` if you want to store your SQLite file in a custom location.

#### Other MCP clients (Codex, Windsurf, Qoder, Cline, Roo Code, VS Code Copilot, Claude Desktop, Zed...)

Any client that supports standard MCP `stdio` works out of the box — add this single entry to your client's MCP config (if built from source instead of `npm install -g ownbrain`, set `"command": "node"` and `"args": ["/path/to/OwnBrain/dist/cli/index.js", "stdio"]`):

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

#### Installing globally across all projects (`--global`)

Adding `--global` alongside `--install-rules` installs **only** the OwnBrain rule block and `SKILL.md` at user level (`~/.claude/`, `~/.gemini/`, `~/.cursor/`). The MCP server config generated by `init-client` is still written at **project level** (`--dir`).

> [!IMPORTANT]
> Do not install `--global` rules unless you also register OwnBrain as a **user-level MCP server** below — otherwise the global rule will tell your AI to call OwnBrain tools in projects where OwnBrain is not connected.

To connect OwnBrain once at user level for all projects:

- **Claude Code** (writes to `~/.claude.json`):
  ```bash
  claude mcp add --scope user ownbrain -- node /path/to/ownbrain/dist/cli/index.js stdio
  ```
- **Cursor:** copy the `mcpServers.ownbrain` entry generated by `init-client` into `~/.cursor/mcp.json`.
- **Antigravity:** copy the `mcpServers.ownbrain` entry generated by `init-client` into `~/.gemini/config/mcp_config.json` (inspect active servers under **Additional Options (...) → MCP Servers**).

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
   node dist/cli/index.js init-admin
   # Or specify a custom device name / optional expiry:
   # node dist/cli/index.js token create --name "home-admin" --scenes "*" --permissions admin
   ```
   Copy the `ob_...` token shown once — it is hashed with SHA-256 and never shown again. (`init-admin` creates a permanent admin token named `"admin"` and refuses if an active admin already exists.)

2. **Start the server:**
   ```bash
   node dist/cli/index.js start
   ```
   - MCP endpoint: `http://127.0.0.1:3777/mcp`
   - Web Dashboard: `http://127.0.0.1:3777/` (sign in with your device token to browse/edit memories, export/import, or issue 2h/4h temporary tokens for shared PCs)

3. **Create a scoped temporary token for a shared/school/work PC** (never reuse your `admin` token there — works on PowerShell, CMD, macOS, and Linux):
   ```bash
   node dist/cli/index.js token create --name "school-lab-pc" --scenes "School,General" --permissions read_write --expires 4h
   ```
   Inspect active tokens with `node dist/cli/index.js token list` and revoke immediately when done with `node dist/cli/index.js token revoke <token-id>` (or manage them in the Web Dashboard's **Tokens** tab).

4. **Connect any AI client over HTTP** (secondary machines do **not** need Node.js or OwnBrain installed — just paste the generated JSON snippet into their AI client config):
   ```bash
   node dist/cli/index.js init-client --client claude-code --mode http --url "https://your-ownbrain-url/mcp" --dir /path/to/your-project
   ```
   Replace `<YOUR_OWNBRAIN_TOKEN>` with that machine's token. **Never commit `.mcp.json` (or any client config containing a real token) to git.**

### Step B: Pick a remote hosting option

- **Option 1 — VPS + Tailscale (Recommended for privacy, zero public ports):**
  Uses `docker-compose.tailscale.yml`. See [deploy/VPS_DEPLOYMENT.md](deploy/VPS_DEPLOYMENT.md).
- **Option 2 — VPS + Cloudflare Tunnel (Public HTTPS, zero open firewall ports):**
  Uses `docker-compose.tunnel.yml` with `OWNBRAIN_PUBLIC=true` and `OWNBRAIN_PUBLIC_URL=https://<your-hostname>`. See [deploy/VPS_DEPLOYMENT.md](deploy/VPS_DEPLOYMENT.md).
- **Option 3 — Single Container behind Dokploy / Reverse Proxy / Cloudflare Tunnel:**
  Deploy the `Dockerfile` directly (CLI symlinked to `/usr/local/bin/ownbrain`), mount `/data`, set `OWNBRAIN_HOST=0.0.0.0`, `OWNBRAIN_PUBLIC=true`, `OWNBRAIN_PUBLIC_URL=https://<your-hostname>`, then run `ownbrain init-admin`, `ownbrain token list`, and `ownbrain token revoke <token-id>` inside the container/Dokploy Terminal. See [deploy/VPS_DEPLOYMENT.md](deploy/VPS_DEPLOYMENT.md).
- **Option 4 — Cloudflare Workers + D1 (Serverless, no VPS to maintain):**
  Uses `wrangler.toml` and `migrations/`. See [deploy/CLOUDFLARE_WORKERS.md](deploy/CLOUDFLARE_WORKERS.md).

---

## Protecting a Public Domain with Cloudflare Zero Trust (Service Token)

If you expose OwnBrain on a custom domain (via Cloudflare Tunnel or a Cloudflare Worker custom route), put **Cloudflare Zero Trust Access** in front of it so unauthorized internet traffic is blocked at Cloudflare's edge before ever reaching your server.

> [!IMPORTANT]
> Create the Cloudflare Access application & policy **first**, *before* attaching the public hostname to your Tunnel or Worker, so the endpoint is never unprotected even for a minute.

1. In **Cloudflare Zero Trust Dashboard**, enable **2FA** on your Cloudflare account.
2. Go to **Access → Service Auth → Service Tokens → Create Service Token** (e.g. `ownbrain-laptop`). Copy both:
   - `CF-Access-Client-Id`
   - `CF-Access-Client-Secret`
3. Go to **Access → Applications → Add an application → Self-hosted** for your hostname (e.g. `brain.example.com`):
   - Add a **Service Auth** policy allowing your Service Token (for MCP clients).
   - Add an **Allow** policy with your own email + OTP/passkey (for opening the Web Dashboard in a browser).
4. Generate an MCP config pre-filled with all **3 required HTTP headers** using `--cf-access` (single-line command for PowerShell, CMD, macOS, and Linux):
   ```bash
   node dist/cli/index.js init-client --client claude-code --mode http --url "https://brain.example.com/mcp" --cf-access --dir /path/to/your-project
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

> [!WARNING]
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
| `remember` | `read_write` | Save a memory (Secret Guard + dedup + write-time similar-memory suggestions + `supersedes`) |
| `update_memory` | `read_write` | Update content, scene, type, priority, or `superseded_by` |
| `forget_memory` | `read_write` | Preview by keyword or delete strictly by `id` (auto-relinks superseded chains) |
| `import_memory` | `admin` | Merge OwnBrain JSON into an existing store (up to 20,000 items/call; dedup, Secret Guard, skips conflicting groups) |
| `clear_memory` | `admin` | Delete all memories (preserves device tokens) |

### Essential CLI Commands

Run from inside your `ownbrain` folder (or replace `node dist/cli/index.js` with `ownbrain` after `npm link`):

```bash
# Run MCP over stdio (default local mode)
node dist/cli/index.js stdio [--db <path>]

# Start HTTP MCP + Web Dashboard (default 127.0.0.1:3777)
node dist/cli/index.js start [--host <host>] [--port <port>] [--public-url <https-url>]

# Manage device tokens
node dist/cli/index.js init-admin [--name <name>] [--expires <4h|7d|ISO>] [--db <path>]
node dist/cli/index.js token create --name <name> --scenes <s1,s2> --permissions <read|read_write|admin> [--expires <4h|7d|ISO>] [--sql]
node dist/cli/index.js token list
node dist/cli/index.js token revoke <token-id>

# Generate MCP client configs & AI rules/skill into a target project
node dist/cli/index.js init-client --client <antigravity|claude-code|cursor|all> --dir <project-dir> [--mode <stdio|http>] [--url <url>] [--cf-access] [--install-rules] [--global]

# Create a WAL-safe SQLite backup (keeps newest 14 snapshots by default)
node dist/cli/index.js backup [--db <path>] [--out <dir>] [--keep 14]

# Portable JSON export (read-only SQLite or remote HTTP/D1, never overwrites existing files; store --out on a writable local filesystem)
node dist/cli/index.js export --out <new-file.json> [--db <path> | --url <url> --token <token>] [--scene <scene>]

# Resumable locked Restore into an empty target store (SQLite <-> D1; verified locally up to 20,001 items)
node dist/cli/index.js restore <file.json> [--db <path> | --url <url> --token <token>] [--source-db <path> | --source-url <url> --source-token <token>]
node dist/cli/index.js restore status [--db <path> | --url <url> --token <token>]
node dist/cli/index.js restore finalize [--standalone | --source-db <path> | --source-url <url> --source-token <token>] [--db <path> | --url <url> --token <token>]
node dist/cli/index.js restore abort --confirm [--db <path> | --url <url> --token <token>]

# Migrate legacy TencentDB Agent Memory vectors.db (read-only source)
node dist/cli/index.js migrate-tencent <path/to/vectors.db> --dry-run [--scene-map <map.json>]
```

- Backup & restore runbook: [deploy/BACKUP_AND_RESTORE.md](deploy/BACKUP_AND_RESTORE.md)
- AI memory protocol reference: [OWNBRAIN_PROTOCOL.md](OWNBRAIN_PROTOCOL.md)

---

## Credits & License

- **Inspired by [TencentDB Agent Memory](https://github.com/Tencent/TencentDB-Agent-Memory)** (conceptual inspiration for scene-based personal AI memory; OwnBrain is written from scratch with zero copied source code).
- Licensed under the **MIT License** — see [LICENSE](LICENSE).
