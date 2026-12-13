/**
 * Shared SQLite / Cloudflare D1 schema DDL.
 * Intentionally excludes SQLite-only PRAGMAs (such as WAL) so Cloudflare D1
 * can execute the exact same statements in P3-01.
 *
 * Uses an explicit `row_id INTEGER PRIMARY KEY` so `VACUUM` can never renumber
 * rowids referenced by the external-content FTS5 table `memories_fts`.
 */
export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS memories (
    row_id INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    content TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('fact', 'decision', 'project', 'persona')),
    scene TEXT NOT NULL,
    scene_key TEXT NOT NULL DEFAULT '',
    priority INTEGER NOT NULL CHECK (priority >= 1 AND priority <= 100),
    device TEXT,
    client TEXT,
    content_normalized TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    superseded_by TEXT DEFAULT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(scene, content_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_memories_created_id
    ON memories(created_at DESC, id ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_scene_created_id
    ON memories(scene, created_at DESC, id ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_scene_key_created_id
    ON memories(scene_key, created_at DESC, id ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_type
    ON memories(type)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_device
    ON memories(device)`,
  `DROP INDEX IF EXISTS idx_memories_superseded_by`,
  `CREATE INDEX IF NOT EXISTS idx_memories_superseded_nonnull
    ON memories(superseded_by)
    WHERE superseded_by IS NOT NULL`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    content_normalized,
    content='memories',
    content_rowid='row_id',
    tokenize='unicode61'
  )`,
  `CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, content_normalized)
    VALUES (new.row_id, new.content_normalized);
  END`,
  `CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content_normalized)
    VALUES ('delete', old.row_id, old.content_normalized);
  END`,
  `CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF content_normalized ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content_normalized)
    VALUES ('delete', old.row_id, old.content_normalized);
    INSERT INTO memories_fts(rowid, content_normalized)
    VALUES (new.row_id, new.content_normalized);
  END`,
  `CREATE TABLE IF NOT EXISTS device_tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    allowed_scenes TEXT NOT NULL,
    permissions TEXT NOT NULL CHECK (permissions IN ('read', 'read_write', 'admin')),
    expires_at TEXT,
    revoked_at TEXT,
    last_used_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_device_tokens_created_id
    ON device_tokens(created_at DESC, id ASC)`,
  `CREATE TABLE IF NOT EXISTS web_sessions (
    id TEXT PRIMARY KEY,
    session_hash TEXT NOT NULL UNIQUE,
    token_id TEXT NOT NULL REFERENCES device_tokens(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_web_sessions_token_id
    ON web_sessions(token_id)`,
  `CREATE INDEX IF NOT EXISTS idx_web_sessions_expires_at
    ON web_sessions(expires_at)`,
  `CREATE TABLE IF NOT EXISTS restore_sessions (
    id TEXT PRIMARY KEY,
    file_fingerprint TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'aborted')),
    batch_size INTEGER NOT NULL CHECK (batch_size >= 1),
    max_batch_bytes INTEGER NOT NULL CHECK (max_batch_bytes >= 1024),
    total_items INTEGER NOT NULL CHECK (total_items >= 1),
    total_batches INTEGER NOT NULL CHECK (total_batches >= 1),
    next_batch_index INTEGER NOT NULL DEFAULT 0 CHECK (next_batch_index >= 0),
    expected_active_count INTEGER NOT NULL CHECK (expected_active_count >= 0),
    expected_links_count INTEGER NOT NULL CHECK (expected_links_count >= 0),
    expected_manifest_hash TEXT NOT NULL,
    require_source_check INTEGER NOT NULL DEFAULT 0 CHECK (require_source_check IN (0, 1)),
    source_scope_scene TEXT DEFAULT NULL,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT DEFAULT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_restore_sessions_active
    ON restore_sessions(status)
    WHERE status = 'in_progress'`,

  `CREATE TABLE IF NOT EXISTS storage_meta (
    key TEXT PRIMARY KEY,
    int_value INTEGER NOT NULL
  )`,

  `INSERT OR IGNORE INTO storage_meta (key, int_value) VALUES ('memories_version', 0)`,

  `CREATE TRIGGER IF NOT EXISTS memories_ver_ai AFTER INSERT ON memories BEGIN
    UPDATE storage_meta SET int_value = int_value + 1 WHERE key = 'memories_version';
  END`,

  `CREATE TRIGGER IF NOT EXISTS memories_ver_au AFTER UPDATE ON memories BEGIN
    UPDATE storage_meta SET int_value = int_value + 1 WHERE key = 'memories_version';
  END`,

  `CREATE TRIGGER IF NOT EXISTS memories_ver_ad AFTER DELETE ON memories BEGIN
    UPDATE storage_meta SET int_value = int_value + 1 WHERE key = 'memories_version';
  END`,

  `CREATE TABLE IF NOT EXISTS merge_staging (
    merge_id TEXT NOT NULL,
    row_order INTEGER NOT NULL,
    id TEXT NOT NULL,
    content TEXT NOT NULL,
    type TEXT NOT NULL,
    scene TEXT NOT NULL,
    scene_key TEXT NOT NULL,
    priority INTEGER NOT NULL,
    device TEXT,
    client TEXT,
    content_normalized TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    superseded_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    created_epoch INTEGER NOT NULL,
    PRIMARY KEY (merge_id, row_order)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_merge_staging_epoch
    ON merge_staging(created_epoch)`,
];
