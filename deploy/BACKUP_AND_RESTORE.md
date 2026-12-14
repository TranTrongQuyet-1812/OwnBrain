# OwnBrain Backup and Restore Guide / Hướng dẫn sao lưu và khôi phục

> **SECURITY NOTICE / LƯU Ý BẢO MẬT:**
> Backup files (`ownbrain-backup-*.db`) contain your memories in **plaintext** (dạng thô, chưa mã hóa) alongside hashed device tokens.
> - Keep the backup directory at `0700` and backup files at `0600` (set automatically by `ownbrain backup` on Linux/macOS).
> - Encrypt backups (e.g. with `age` or `gpg`) before copying them to cloud storage or off-site disks.
> - **Never** commit backup files to git.

---

## 1. Creating a WAL-Safe Backup / Tạo bản sao lưu an toàn khi đang chạy WAL

OwnBrain uses SQLite `VACUUM INTO` via `node:sqlite`, which produces a self-contained, consistent snapshot safely **while the server is running in WAL mode** (never use plain `cp brain.db` on a live WAL database).

### Run manually (host)

```bash
ownbrain backup --db ~/.ownbrain/brain.db --out ~/.ownbrain/backups --keep 14
```

### Run inside Docker Compose

```bash
docker compose exec -T ownbrain node dist/cli/index.js backup \
  --db /data/brain.db \
  --out /data/backups \
  --keep 14
```

> **IMPORTANT / QUAN TRỌNG:** `/data/backups` lies inside the **same volume** (`ownbrain_data`) as `/data/brain.db`. Running `docker compose down -v` or losing that disk destroys **both** the live database and local backups. Always copy snapshots off the volume immediately:

```bash
# Copy backup out of the container volume to a private host directory (0700 / 0600)
mkdir -p ./backups-host && chmod 700 ./backups-host
docker compose cp ownbrain:/data/backups/ownbrain-backup-YYYYMMDD-HHMMSS.db ./backups-host/
chmod 600 ./backups-host/ownbrain-backup-YYYYMMDD-HHMMSS.db
# Encrypt (age/gpg) before uploading off-site!
```

### Schedule nightly with cron (Linux VPS)

```cron
0 2 * * * /opt/ownbrain/scripts/backup.sh >> /var/log/ownbrain-backup.log 2>&1
```

Environment variables supported by `scripts/backup.sh`:
- `OWNBRAIN_DB_PATH` (default: `$HOME/.ownbrain/brain.db`)
- `BACKUP_DIR` (default: `<db_dir>/backups`)
- `KEEP` (default: `14`, keeps the newest `N` `ownbrain-backup-*.db` files and removes older ones)

---

## 2. Restoring from Backup / Hướng dẫn khôi phục

Always stop OwnBrain **before** replacing the database file, and remove any stale `-wal` and `-shm` files so SQLite does not replay old WAL frames onto the restored snapshot.

> **TOKEN SECURITY WARNING / CẢNH BÁO TOKEN SAU KHI KHÔI PHỤC:**
> Restoring a backup rolls the `device_tokens` table back to the exact state at backup time. **Any device token revoked AFTER that backup was taken will become active again!**
> Khôi phục làm bảng token trở về trạng thái lúc sao lưu: **mọi token đã thu hồi sau mốc backup đó sẽ sống lại.** Luôn chạy `ownbrain token list` và **thu hồi lại ngay** (`ownbrain token revoke <id>`) các token đã bỏ hoặc nghi lộ trước khi mở lại kết nối từ xa.

### Host restore

```bash
# 1. Stop the running OwnBrain server first (Ctrl+C or systemctl stop ownbrain)

# 2. Remove stale WAL/SHM sidecar files if present
rm -f ~/.ownbrain/brain.db-wal ~/.ownbrain/brain.db-shm

# 3. Copy the chosen backup snapshot into place and verify 0600 permissions
cp ~/.ownbrain/backups/ownbrain-backup-YYYYMMDD-HHMMSS.db ~/.ownbrain/brain.db
chmod 600 ~/.ownbrain/brain.db

# 4. Inspect tokens and re-revoke any token that was revoked after this backup
ownbrain token list
# ownbrain token revoke <id>

# 5. Restart OwnBrain
ownbrain start
```

### Docker Compose restore

#### A. Restoring into a fresh volume (e.g. after `docker compose down -v` or on a new VPS)

```bash
# 1. Create the container & volume without starting the server yet
docker compose create ownbrain

# 2. Create /data/backups inside the fresh volume first
docker compose run --rm --entrypoint sh ownbrain -c 'mkdir -p /data/backups && chmod 700 /data/backups'

# 3. Copy your off-site backup from the host into the container volume
docker compose cp ./backups-host/ownbrain-backup-YYYYMMDD-HHMMSS.db ownbrain:/data/backups/

# 4. Fix ownership on the copied backup file if it is owned by root (or a non-1000 UID).
#    Because docker-compose.yml sets `cap_drop: ALL`, changing ownership requires CHOWN, DAC_OVERRIDE, and FOWNER:
docker compose run --rm --user 0 --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --entrypoint sh ownbrain -c '
  chown 1000:1000 /data/backups/ownbrain-backup-YYYYMMDD-HHMMSS.db &&
  chmod 600 /data/backups/ownbrain-backup-YYYYMMDD-HHMMSS.db &&
  ls -la /data/backups/ownbrain-backup-YYYYMMDD-HHMMSS.db
'
```

> **FILE OWNERSHIP NOTE / LƯU Ý CHỦ SỞ HỮU FILE (`uid 1000`):**
> The `ownbrain` container runs as non-root `node` (**`uid 1000`**, `gid 1000`). If `docker compose cp` leaves the backup file owned by `root:root` (`0:0`) with mode `0600`, step 4 above transfers ownership of the copied backup file to `1000:1000` so `node` can read it in step B.2. Always verify `ls -la /data/backups/...` shows `node node` (`1000 1000`).

#### B. Applying the snapshot, re-revoking tokens, and starting

```bash
# 1. Stop the container (skip if not running yet)
docker compose stop ownbrain

# 2. Replace /data/brain.db inside the volume and remove stale -wal / -shm files
docker compose run --rm --entrypoint sh ownbrain -c '
  rm -f /data/brain.db-wal /data/brain.db-shm &&
  cp /data/backups/ownbrain-backup-YYYYMMDD-HHMMSS.db /data/brain.db &&
  chmod 600 /data/brain.db &&
  ls -la /data/brain.db
'

# 3. Inspect tokens and re-revoke any token revoked after this backup BEFORE starting the server
docker compose run --rm ownbrain node dist/cli/index.js token list --db /data/brain.db
# docker compose run --rm ownbrain node dist/cli/index.js token revoke <id> --db /data/brain.db

# 4. Start the container only after revoked tokens are cleaned up
docker compose up -d ownbrain
```

---

## 3. Portable JSON Export, Restore & Store Migration (SQLite ↔ Cloudflare D1) / Xuất JSON, Phục hồi và Chuyển kho

### A. Restore vs. Merge — Choose the Right Operation / Phân biệt Restore và Merge

| Operation / Thao tác | Target State / Trạng thái đích | Command or API / Lệnh hoặc API | Behavior & Limits / Hành vi & Giới hạn |
|---|---|---|---|
| **Restore (Q11)** | **Empty target store B** (`0` memories) | `ownbrain restore <file.json>` (CLI) | Pre-checks entire file before locking B; locks normal AI read/write (`503 RESTORE_IN_PROGRESS`); uploads chunks with resume on interruption; verifies integrity & optional live source A check before unlocking. Never copies `device_tokens` or `web_sessions`; never modifies or stops A. |
| **Merge (Q10)** | **Non-empty store** (incremental add) | `import_memory` (MCP), `POST /api/import`, Web Dashboard | Adds new clean records while skipping exact duplicates and skipping any conflicting connected `superseded_by` group without overwriting existing data. Capped at **20,000 items/call**. |

### B. Exact Limits & Units / Giới hạn và đơn vị chính xác

- **Restore batch size (`--batch-size`):** default **`1,000` items**, configurable **`1–2,000` items** per chunk (`src/core/restore.ts`).
- **Restore byte cap (`--max-batch-bytes`):** default **`1,500,000` UTF-8 JSON bytes**, configurable **`4,096–3,500,000` bytes** per chunk (the REST `/api/restore/chunk` endpoint accepts up to **`4 MiB`** per request; any single record exceeding `--max-batch-bytes` is rejected during pre-check before locking B).
- **Restore tested milestone:** **`20,001` items** verified locally on **SQLite** and **local Cloudflare D1 (`workerd`)** across all 4 directions (`SQLite → SQLite`, `SQLite → D1`, `D1 → SQLite`, `D1 → D1`). *(Note: live remote Cloudflare Workers free-tier limits — 10 ms CPU/request, 128 MB RAM — have not been benchmarked externally.)*
- **Separate Merge & MCP limits (not Restore limits):**
  - Single-call **Merge (`import_memory` / `POST /api/import`)** ceiling: **`20,000` items** per call (`POST /api/import` HTTP body limit: **`32 MiB`**).
  - **MCP `POST /mcp`** transport request body limit: **`2 MiB`** per request.

---

### C. Step-by-Step Portable Restore & Migration / Quy trình xuất file và chuyển kho

> **SECURITY & SAFETY / BẢO MẬT & AN TOÀN:**
> - `ownbrain export` opens SQLite strictly **read-only** (`readOnly: true`, `PRAGMA query_only = ON`) and **refuses to overwrite** the source database or any pre-existing output file. Always choose a **new** output filename and keep an encrypted backup copy (`0600`, never commit to git).
> - `ownbrain restore` never modifies, deletes, or stops source A — **you decide when to switch writers to B and retire A**.

#### 1. Export to a new file on your primary machine & keep a backup copy / Xuất sang file mới trên máy chính và giữ bản sao

```bash
# From local SQLite (opens read-only, writes verified 0600 JSON to a NEW path)
ownbrain export --db ~/.ownbrain/brain.db --out ~/ownbrain-export-20261214.json

# Or from a remote OwnBrain HTTP / Cloudflare Workers D1 server (pass token via env var)
OWNBRAIN_TOKEN="<source-admin-token>" \
  ownbrain export --url https://source.example.com --out ~/ownbrain-export-20261214.json

# Keep a protected backup copy before migrating (0600, encrypt before off-site upload)
cp ~/ownbrain-export-20261214.json ~/ownbrain-export-20261214.backup.json
chmod 600 ~/ownbrain-export-20261214.json ~/ownbrain-export-20261214.backup.json
```

#### 2. Restore into an empty target B with live source verification / Phục hồi vào kho đích trống B có đối chiếu nguồn A

```bash
# SQLite -> SQLite (local empty target B, verifying source A)
ownbrain restore ~/ownbrain-export-20261214.json \
  --db ~/.ownbrain/brain-new.db \
  --source-db ~/.ownbrain/brain.db

# SQLite -> Remote HTTP / Cloudflare D1 (empty target B, verifying local SQLite A)
OWNBRAIN_TOKEN="<target-b-admin-token>" \
  ownbrain restore ~/ownbrain-export-20261214.json \
  --url https://target-b.example.com \
  --source-db ~/.ownbrain/brain.db

# Remote D1/HTTP -> SQLite (local empty target B, verifying remote source A)
OWNBRAIN_SOURCE_TOKEN="<source-a-admin-token>" \
  ownbrain restore ~/ownbrain-export-20261214.json \
  --db ~/.ownbrain/brain-new.db \
  --source-url https://source-a.example.com

# Remote D1/HTTP -> Remote D1/HTTP (empty target B, verifying remote source A)
OWNBRAIN_TOKEN="<target-b-admin-token>" OWNBRAIN_SOURCE_TOKEN="<source-a-admin-token>" \
  ownbrain restore ~/ownbrain-export-20261214.json \
  --url https://target-b.example.com \
  --source-url https://source-a.example.com
```

*(Optional custom batch tuning: `--batch-size 1000 --max-batch-bytes 1500000`.)*

#### 3. If interrupted mid-way: inspect status and resume with the EXACT same file / Nếu bị ngắt giữa chừng: xem trạng thái và chạy tiếp đúng cùng file

Target B remains **locked** (`503 RESTORE_IN_PROGRESS`) so no AI client can read or write incomplete data.

```bash
# Check locked session progress on target B
ownbrain restore status --db ~/.ownbrain/brain-new.db

# Resume from next_batch_index using the EXACT same export file (keeps original batch bounds & scope)
ownbrain restore ~/ownbrain-export-20261214.json \
  --db ~/.ownbrain/brain-new.db \
  --source-db ~/.ownbrain/brain.db
```

#### 4. If source A changed after export (exit code `2`, target B stays LOCKED) / Nếu nguồn A thay đổi sau khi export (mã thoát `2`, kho B vẫn khóa)

If any write happened on A after export (even an in-place content edit keeping the same row count), B stays **locked** so you do not silently lose recent memories. Choose one of two explicit paths:

- **Path A — Clean final cutover matching latest A (Recommended / Khuyên dùng khi chuyển kho):**
  1. **Pause writes to source A / Tạm dừng ghi ở nguồn A** (temporarily stop AI clients or writers targeting A / tạm dừng các AI client đang ghi vào A) so the final export will not go stale again.
  2. **Abort the locked session on the exact target B / Hủy phiên dở đúng kho B** (clears partial restored memories on B while keeping B's `device_tokens` intact):
     ```bash
     ownbrain restore abort --confirm --db ~/.ownbrain/brain-new.db
     # (For remote target B, pass `--url https://target-b.example.com` with OWNBRAIN_TOKEN instead of `--db`.)
     ```
  3. **Export A to a NEW filename / Xuất nguồn A sang tên file mới** (since `ownbrain export` refuses to overwrite existing files):
     ```bash
     ownbrain export --db ~/.ownbrain/brain.db --out ~/ownbrain-export-20261214-final.json
     ```
  4. **Re-run Restore with live source verification / Chạy lại Restore có đối chiếu nguồn** until it verifies and unlocks B (exit code `0`):
     ```bash
     ownbrain restore ~/ownbrain-export-20261214-final.json \
       --db ~/.ownbrain/brain-new.db \
       --source-db ~/.ownbrain/brain.db
     ```
  5. **Only after B unlocks and passes verification**, point your AI clients to write to B. **You decide when to stop or retire source A.** *(Chỉ chuyển nơi ghi sang B sau khi đối soát đạt và B đã mở khóa; người dùng tự quyết định khi nào ngừng A.)*

- **Path B — Explicitly accept the file snapshot without matching latest A / Chủ động chấp nhận bản chụp trong file:**
  ```bash
  ownbrain restore finalize --standalone --db ~/.ownbrain/brain-new.db
  ```
  > **IMPORTANT / LƯU Ý:** `--standalone` **only confirms that target B matches the export file** — it does **not** verify source A, and any newer changes on A will not be in B. (`--standalone` **chỉ xác nhận kho B khớp file xuất**, không xác nhận khớp bản mới nhất của A.)

#### 5. Standalone restore from a backup file (when source A is unavailable) / Khôi phục độc lập từ file sao lưu (khi không còn nguồn A)

Omit `--source-db` / `--source-url` to restore strictly from the verified JSON file (confirms B matches the file only):

```bash
ownbrain restore ~/ownbrain-export-20261214.json --db ~/.ownbrain/brain-recovered.db
```
