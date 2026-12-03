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

### Alternative portable restore (JSON)
You can also restore across SQLite ↔ Cloudflare D1 using `export_memory` (`format: "json"`) and `import_memory` (admin token).
