-- OwnBrain D1 migration: replace full superseded_by index with partial non-null index
-- (so active-list pagination uses idx_memories_created_id) and add Unicode case-insensitive scene_key.

DROP INDEX IF EXISTS idx_memories_superseded_by;

CREATE INDEX IF NOT EXISTS idx_memories_superseded_nonnull
  ON memories(superseded_by)
  WHERE superseded_by IS NOT NULL;

ALTER TABLE memories ADD COLUMN scene_key TEXT NOT NULL DEFAULT '';

UPDATE memories SET scene_key = LOWER(scene) WHERE scene_key = '' OR scene_key IS NULL;

CREATE INDEX IF NOT EXISTS idx_memories_scene_key_created_id
  ON memories(scene_key, created_at DESC, id ASC);
