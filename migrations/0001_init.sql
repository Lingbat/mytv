PRAGMA foreign_keys = ON;

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_login_at INTEGER
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT,
  ip TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_expiry ON sessions(expires_at);

CREATE TABLE login_attempts (
  key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  window_started_at INTEGER NOT NULL,
  locked_until INTEGER
);

-- `type` and `adapter` are deliberately present for the later VOD phase.
CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT 'live' CHECK (type IN ('live', 'vod')),
  name TEXT NOT NULL,
  adapter TEXT NOT NULL DEFAULT 'm3u',
  input_kind TEXT NOT NULL CHECK (input_kind IN ('builtin', 'url', 'text', 'upload')),
  remote_url TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  priority INTEGER NOT NULL DEFAULT 100,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  active_version_id TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_status TEXT NOT NULL DEFAULT 'ok',
  last_error TEXT
);
CREATE UNIQUE INDEX idx_sources_single_default
  ON sources(is_default) WHERE is_default = 1;
CREATE INDEX idx_sources_live_enabled
  ON sources(type, enabled, priority, created_at);

CREATE TABLE source_versions (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  format TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  channel_count INTEGER NOT NULL,
  url_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX idx_source_versions_source
  ON source_versions(source_id, created_at DESC);

-- Source snapshots are small text files in v1 (cap in application code).  R2 is
-- an optional future storage backend; keeping a table here lets the same
-- source/version API work without an extra product activation.
CREATE TABLE source_contents (
  version_id TEXT PRIMARY KEY REFERENCES source_versions(id) ON DELETE CASCADE,
  content TEXT NOT NULL
);

-- lines_json and source_versions/source_contents are server-only.  Public API
-- responses must only return channel metadata and opaque channel IDs.
CREATE TABLE source_channels (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES source_versions(id) ON DELETE CASCADE,
  channel_index INTEGER NOT NULL,
  source_group TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  logo TEXT NOT NULL DEFAULT '',
  line_count INTEGER NOT NULL,
  lines_json TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_source_channels_version_index
  ON source_channels(version_id, channel_index);

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_audit_created ON audit_log(created_at DESC);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO settings (key, value, updated_at) VALUES
  ('proxy_enabled', '1', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('max_concurrent', '2', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('daily_global_limit', '90000', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('daily_user_limit', '50000', CAST(strftime('%s','now') AS INTEGER) * 1000);

CREATE TABLE usage_daily (
  day TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id)
);
CREATE INDEX idx_usage_daily_day ON usage_daily(day);

-- One active lease corresponds to one playback slot.  The ID is reused by a
-- tab when it switches channels/lines, so line fallback does not consume
-- additional concurrency slots.
CREATE TABLE playback_leases (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_hash TEXT NOT NULL,
  version_id TEXT NOT NULL,
  channel_index INTEGER NOT NULL,
  line_index INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_leases_user_expiry
  ON playback_leases(user_id, expires_at);
CREATE INDEX idx_leases_expiry ON playback_leases(expires_at);

