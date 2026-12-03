---
name: ownbrain
description: Maintenance playbook for infrequent OwnBrain operations: deduplicating and cleaning memories, migrating/restoring JSON backups, issuing and revoking temporary scoped device tokens, running WAL-safe backups, and troubleshooting MCP stdio/HTTP errors.
---

# OwnBrain Maintenance Playbook

Use this skill only for infrequent maintenance tasks (daily `recall`/`remember` rules live in `OWNBRAIN_PROTOCOL.md`). Never store secrets, tokens, or passwords in memories.

## 1. Deduplicating & Cleaning Memories (Dọn trùng & dọn dẹp)
1. Inspect memories by scene using `list_memories({ scene, limit: 50, offset: 0 })`.
2. When two entries describe the same fact/decision with slightly different wording, merge the clearest version via `update_memory({ id, content, priority })`.
3. Preview duplicates safely using `forget_memory({ keyword })` (never deletes), then delete redundant entries one by one using `forget_memory({ id })`.
4. Only use `clear_memory({ confirm: true })` with an `admin` token for a full reset (device tokens are preserved).

## 2. Migration & Portable Backup (Migrate & Export/Import JSON)
- **Export:** Call `export_memory({ format: "json" })` (or `"markdown"` for human reading). Output is returned inline — save it to a protected `0600` file locally and never commit it to git.
- **Import:** With an `admin` token, pass the OwnBrain JSON payload to `import_memory`. Secret Guard blocks any entry containing secrets, and existing `(scene, content_hash)` duplicates are automatically skipped.
- **Legacy Tencent Memory (`vectors.db`):** Never pass file paths to `import_memory`; use the dedicated local CLI migration command when migrating legacy SQLite stores.

## 3. Temporary Scoped Device Tokens (Tạo & thu hồi token tạm)
- Always issue **scoped, expiring** tokens (`read` or `read_write`) for shared, school, or work machines — never use an `admin` token on shared devices:
  ```bash
  ownbrain token create --name "lab-pc" --scenes "School" --permissions read_write --expires 4h
  ```
- Inspect active tokens (never shows raw values or hashes):
  ```bash
  ownbrain token list
  ```
- Revoke immediately if a device is lost or finished (takes effect on the very next HTTP request):
  ```bash
  ownbrain token revoke <token-id>
  ```

## 4. WAL-Safe Backup & Restore (Sao lưu & khôi phục)
- **Backup (safe while server is running in WAL mode):**
  ```bash
  ownbrain backup --db ~/.ownbrain/brain.db --out ~/.ownbrain/backups --keep 14
  ```
  > Security notice: backup files contain plaintext memories. Keep `0600` permissions, encrypt before off-site upload, and never commit to git.
- **Restore:** Stop the OwnBrain server first, delete stale `brain.db-wal` and `brain.db-shm` files, copy the chosen snapshot to `brain.db`, set `chmod 600 brain.db`, and restart.

## 5. Troubleshooting (Xử lý sự cố)
- **Unsupported Node / missing FTS5:** Requires Node.js `>=22.16.0 <23.0.0` or `>=24.0.0` (`node -v`).
- **HTTP `401 Unauthorized`:** Token is missing, malformed, revoked, expired, or passed in the URL query string (always send `Authorization: Bearer <token>`).
- **HTTP `403 Origin not allowed`:** Add the browser origin to `--origins` / `OWNBRAIN_ALLOWED_ORIGINS`.
- **HTTP `429 Too many authentication attempts`:** Too many failed tokens from this IP; valid tokens still pass, wait for `Retry-After`.
- **`SECRET_DETECTED`:** Remove API keys, tokens (`ob_`, `sk-`, `ghp_`), passwords, or credentials before saving.
- **`FORBIDDEN_SCENE` / `FORBIDDEN_PERMISSION`:** Token lacks access to the target scene or operation; check `ownbrain token list`.
