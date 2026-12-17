# Deploying OwnBrain to Cloudflare Workers + D1 / Hướng dẫn triển khai Cloudflare Workers

> **CẢNH BÁO BẢO MẬT (CHẾ ĐỘ CÔNG KHAI / PUBLIC MODE):**
> Triển khai OwnBrain lên Cloudflare Workers đồng nghĩa endpoint `/mcp` được mở ra internet công khai (`OWNBRAIN_PUBLIC = "true"`):
> - **Lộ token là lộ toàn bộ ký ức trong phạm vi token đó.** Không bao giờ dùng token `admin` trên máy chung, máy trường hay thiết bị không tin cậy — hãy cấp token giới hạn `scene` và có thời hạn (`--expires`).
> - **Nhà cung cấp hạ tầng (Cloudflare) về mặt kỹ thuật có thể đọc dữ liệu chưa mã hóa trong D1.**
> - **Secret Guard không thể chặn 100% mọi bí mật.** Tuyệt đối không lưu mật khẩu, API key, khóa riêng tư hay dữ liệu nhạy cảm.
> - **Bắt buộc bật 2FA (xác thực hai yếu tố)** trên tài khoản Cloudflare trước khi triển khai thật.
> - Không bao giờ commit `account_id`, `database_id` cá nhân, file SQL chứa thông tin nội bộ hay bất kỳ token nào lên git.

---

## 1. Local Development & Testing (No Cloudflare Login Required) / Chạy thử cục bộ

You can test the full Worker + local D1 + local Cloudflare Rate Limiting binding completely offline without logging into Cloudflare:

```bash
# 1. Apply the initial D1 schema locally
npx wrangler d1 migrations apply DB --local

# 2. Generate the first admin token safely offline:
#    - stdout gets ONLY the SHA-256 hash SQL (no raw token written to disk!)
#    - stderr prints the one-time raw `ob_...` token to copy now
node dist/cli/index.js token create \
  --name "local-worker-admin" \
  --scenes "*" \
  --permissions admin \
  --sql > init-admin.sql

# 3. Load the hashed token into local D1 and immediately remove the SQL file
npx wrangler d1 execute DB --local --file=init-admin.sql
rm -f init-admin.sql

# 4. Start the local Worker on localhost only
npx wrangler dev --local --ip 127.0.0.1 --port 8787
```

Verify with `curl`:
- Unauthenticated `POST http://127.0.0.1:8787/mcp` returns `401 Unauthorized` (and `429 Too Many Requests` after 10 failed attempts in 60 seconds via Cloudflare `AUTH_RATE_LIMITER`).
- Authenticated `POST http://127.0.0.1:8787/mcp` with `Authorization: Bearer <token>` succeeds with `200`.

---

## 2. Production Deployment Checklist / Triển khai thật lên Cloudflare

> Only deploy after reviewing security settings and confirming **2FA is enabled** on your Cloudflare account.

1. **Authenticate Wrangler locally:**
   ```bash
   npx wrangler login
   ```
2. **Create a D1 database:**
   ```bash
   npx wrangler d1 create ownbrain
   ```
   Copy the returned `database_id` into your local `wrangler.toml` (do **not** commit personal IDs to public forks). Keep `OWNBRAIN_PUBLIC = "true"` in `[vars]`.
3. **Apply schema migrations to remote D1:**
   ```bash
   npx wrangler d1 migrations apply DB --remote
   ```
4. **Bootstrap the first `admin` token safely (no unauthenticated HTTP endpoint):**
   ```bash
   node dist/cli/index.js token create \
     --name "primary-admin" \
     --scenes "*" \
     --permissions admin \
     --sql > init-admin.sql

   npx wrangler d1 execute DB --remote --file=init-admin.sql
   rm -f init-admin.sql
   ```
   - `init-admin.sql` contains **only the SHA-256 hash**, never the raw token.
   - Copy the one-time `ob_...` token printed to `stderr` into your password manager.
5. **Configure CORS origins (if using Web UI from a browser origin):**
   Set `OWNBRAIN_ALLOWED_ORIGINS = "https://your-worker.workers.dev"` in `[vars]`.
6. **Deploy:**
   ```bash
   npx wrangler deploy
   ```

---

## 3. Free Tier Limits Reference / Giới hạn gói Free cần lưu ý

- **Workers Free:** 100,000 requests/day, 10 ms CPU/request, 128 MB RAM, 50 subrequests/invocation.
- **D1 Free:** 500 MB/DB (5 GB/account), 5,000,000 rows read/day, 100,000 rows written/day, max 100 bound parameters/query (OwnBrain uses `json_each(?)` so 100-scene tokens use 1 bind parameter), max 50 bytes for `LIKE` (OwnBrain uses `INSTR(...)`).
- **Rate Limiting:** configured via `[[ratelimits]]` (`AUTH_RATE_LIMITER`, 10 failed auth attempts / 60s per `CF-Connecting-IP`). Valid Bearer tokens bypass failure counting; note that clients sharing the same outbound NAT/corporate proxy IP share one `CF-Connecting-IP` bucket, so pair public domains with Cloudflare Zero Trust Access at the edge.
