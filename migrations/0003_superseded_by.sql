-- OwnBrain D1 migration: add superseded_by column for marking outdated memories without deleting history

ALTER TABLE memories ADD COLUMN superseded_by TEXT DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_memories_superseded_by
  ON memories(superseded_by);
