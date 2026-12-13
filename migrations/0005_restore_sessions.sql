-- OwnBrain D1 migration: add restore_sessions table for resumable, locked v1 Restore (Q11).
-- Enforces at most one active in_progress restore session at a time via a partial unique index.

CREATE TABLE IF NOT EXISTS restore_sessions (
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
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_restore_sessions_active
  ON restore_sessions(status)
  WHERE status = 'in_progress';
