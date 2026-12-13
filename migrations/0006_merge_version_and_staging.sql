-- OwnBrain D1 migration: atomic memories_version counter (for Q10 Merge conflict detection)
-- and merge_staging table (for 1-statement atomic whole-group Merge publishing on D1).

CREATE TABLE IF NOT EXISTS storage_meta (
  key TEXT PRIMARY KEY,
  int_value INTEGER NOT NULL
);

INSERT OR IGNORE INTO storage_meta (key, int_value) VALUES ('memories_version', 0);

CREATE TRIGGER IF NOT EXISTS memories_ver_ai AFTER INSERT ON memories BEGIN
  UPDATE storage_meta SET int_value = int_value + 1 WHERE key = 'memories_version';
END;

CREATE TRIGGER IF NOT EXISTS memories_ver_au AFTER UPDATE ON memories BEGIN
  UPDATE storage_meta SET int_value = int_value + 1 WHERE key = 'memories_version';
END;

CREATE TRIGGER IF NOT EXISTS memories_ver_ad AFTER DELETE ON memories BEGIN
  UPDATE storage_meta SET int_value = int_value + 1 WHERE key = 'memories_version';
END;

CREATE TABLE IF NOT EXISTS merge_staging (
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
);

CREATE INDEX IF NOT EXISTS idx_merge_staging_epoch
  ON merge_staging(created_epoch);
