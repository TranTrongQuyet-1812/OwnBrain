#!/usr/bin/env sh
# OwnBrain WAL-safe periodic backup wrapper (host or Docker/Podman).
#
# SECURITY NOTICE / LƯU Ý BẢO MẬT:
# Backup files contain plaintext memories. Store them securely (0600 permissions,
# encrypted off-site storage) and NEVER commit them to git.
#
# Usage (host):
#   OWNBRAIN_DB_PATH="$HOME/.ownbrain/brain.db" BACKUP_DIR="$HOME/.ownbrain/backups" KEEP=14 ./scripts/backup.sh
#
# Usage (cron - nightly at 02:00):
#   0 2 * * * /path/to/ownbrain/scripts/backup.sh >> /var/log/ownbrain-backup.log 2>&1

set -eu

DB_PATH="${OWNBRAIN_DB_PATH:-$HOME/.ownbrain/brain.db}"
BACKUP_DIR="${BACKUP_DIR:-$(dirname "$DB_PATH")/backups}"
KEEP="${KEEP:-14}"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"

exec node "$REPO_ROOT/dist/cli/index.js" backup \
  --db "$DB_PATH" \
  --out "$BACKUP_DIR" \
  --keep "$KEEP"
