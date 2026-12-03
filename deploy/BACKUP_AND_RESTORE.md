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

### Host restore

```bash
# 1. Stop the running OwnBrain server first (Ctrl+C or systemctl stop ownbrain)

# 2. Remove stale WAL/SHM sidecar files if present
rm -f ~/.ownbrain/brain.db-wal ~/.ownbrain/brain.db-shm

# 3. Copy the chosen backup snapshot into place and verify 0600 permissions
cp ~/.ownbrain/backups/ownbrain-backup-YYYYMMDD-HHMMSS.db ~/.ownbrain/brain.db
chmod 600 ~/.ownbrain/brain.db

# 4. Restart OwnBrain and verify memory count / token list
ownbrain token list
ownbrain start
```

### Docker Compose restore

```bash
# 1. Stop the container
docker compose stop ownbrain

# 2. Replace /data/brain.db inside the volume and remove stale -wal / -shm files
docker compose run --rm --entrypoint sh ownbrain -c '
  rm -f /data/brain.db-wal /data/brain.db-shm &&
  cp /data/backups/ownbrain-backup-YYYYMMDD-HHMMSS.db /data/brain.db &&
  chmod 600 /data/brain.db
'

# 3. Start the container again
docker compose up -d ownbrain
```

### Alternative portable restore (JSON)
You can also restore across SQLite ↔ Cloudflare D1 using `export_memory` (`format: "json"`) and `import_memory` (admin token).
