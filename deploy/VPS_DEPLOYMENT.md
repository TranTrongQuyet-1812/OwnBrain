# OwnBrain VPS & Container Deployment Guide

## Critical Security Warning / Cảnh báo bảo mật bắt buộc

- **Plain HTTP warning / Cảnh báo HTTP không mã hóa:** OwnBrain itself serves **unencrypted HTTP** (`POST /mcp`). By default `ownbrain start` listens only on `127.0.0.1`. Listening outside `127.0.0.1` is **unencrypted HTTP** and must **only** be used inside a private container network behind **Tailscale** or **Cloudflare Tunnel** (never expose port `3777` directly to the public internet).
  - *Tiếng Việt:* Nghe ngoài `127.0.0.1` là **HTTP không mã hóa**, chỉ được dùng sau **Tailscale** hoặc **Cloudflare Tunnel** (tuyệt đối không mở cổng `3777` trực tiếp ra internet).
- **CẢNH BÁO BẢO MẬT (chế độ công khai — Cloudflare Tunnel / Tailscale Funnel):**
  - Khi mở endpoint ra internet qua Cloudflare Tunnel hoặc Tailscale Funnel, cấu hình bắt buộc bật `OWNBRAIN_PUBLIC=true`.
  - Lộ token là lộ toàn bộ ký ức nằm trong phạm vi `allowed_scenes` của token đó.
  - Nhà cung cấp hạ tầng (Cloudflare / VPS) về mặt kỹ thuật có thể đọc dữ liệu đi qua hoặc lưu trên máy chủ.
  - Secret Guard chỉ là lớp chặn hỗ trợ và không thể phát hiện 100% mọi bí mật.
  - Không bao giờ dùng token `admin` trên máy chung (máy trường, máy công ty); luôn tạo token `read` hoặc `read_write` giới hạn `scene` và có thời hạn ngắn (`--expires 4h`).

---

## 1. Standalone Local Container (`docker-compose.yml`)

Binds strictly to `127.0.0.1:3777` on the host and persists SQLite data in the `ownbrain_data` named volume (`/data/brain.db`).

```bash
cp .env.example .env
docker compose up -d --build
```

Create your first device token inside the container (OwnBrain never creates tokens automatically):

```bash
docker compose exec ownbrain node dist/cli/index.js token create \
  --name "home-admin" \
  --scenes "*" \
  --permissions admin
```

Verify persistence across restarts:

```bash
docker compose restart ownbrain
docker compose exec ownbrain node dist/cli/index.js token list
```

---

## 2. Private Tailnet HTTPS (`docker-compose.tailscale.yml`) — Recommended for VPS

- Opens **zero** public ports on your VPS firewall.
- OwnBrain listens on `127.0.0.1:3777` inside the shared Tailscale container network; Tailscale Serve terminates TLS on port 443 inside your private Tailnet (`https://ownbrain.<tailnet>.ts.net/mcp`).
- Set `TS_AUTHKEY` in `.env` (generate a reusable/ephemeral auth key in the Tailscale admin console).
- If you will log into the Web UI over Tailscale HTTPS, also set `OWNBRAIN_PUBLIC_URL=https://ownbrain.<tailnet>.ts.net` in `.env` (OwnBrain never trusts `X-Forwarded-*` headers blindly, so explicit `OWNBRAIN_PUBLIC_URL` tells it your real HTTPS origin). Then run:

```bash
docker compose -f docker-compose.tailscale.yml up -d --build
```

> If you later enable **Tailscale Funnel** (public internet access), set `OWNBRAIN_PUBLIC=true` in `.env` and follow the public security warning above.

---

## 3. Cloudflare Tunnel (`docker-compose.tunnel.yml`) — Public HTTPS 443, Zero Open Firewall Ports

- Opens **zero** inbound ports on your VPS; `cloudflared` establishes an outbound tunnel to Cloudflare edge.
- Forces `OWNBRAIN_PUBLIC=true` on the `ownbrain` service.
- In Cloudflare Zero Trust Dashboard, create a Tunnel, copy its token into `CLOUDFLARE_TUNNEL_TOKEN` in `.env`, add a Public Hostname pointing to service `http://ownbrain:3777`, and set `OWNBRAIN_PUBLIC_URL=https://<your-hostname>` in `.env` so Web UI login behind TLS proxy passes same-origin checks without trusting `X-Forwarded-*`.
- Start the stack:

```bash
docker compose -f docker-compose.tunnel.yml up -d --build
```
