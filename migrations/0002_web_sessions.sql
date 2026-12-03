-- OwnBrain D1 web sessions migration (Q6 server-side hashed session cookies)
-- Stores ONLY SHA-256(session_id) so reading the DB never grants admin login.

CREATE TABLE IF NOT EXISTS web_sessions (
  id TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL UNIQUE,
  token_id TEXT NOT NULL REFERENCES device_tokens(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_web_sessions_token_id
  ON web_sessions(token_id);

CREATE INDEX IF NOT EXISTS idx_web_sessions_expires_at
  ON web_sessions(expires_at);
