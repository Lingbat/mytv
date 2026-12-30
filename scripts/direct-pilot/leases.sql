-- MyTV 0.17.1 L local direct-pilot lease schema.
-- This file is intentionally isolated from migrations/ and must only be
-- applied to a local pilot D1 database. It stores no media URL or Origin.

PRAGMA foreign_keys = ON;

-- Local pilot leases are keyed by lease id. The control plane enforces the
-- active quota atomically per account (default 1, explicitly up to 2 only for
-- the isolated local harness). Renewal keeps the row binding unchanged.
CREATE TABLE IF NOT EXISTS pilot_leases (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  provider_id TEXT NOT NULL CHECK (provider_id = 'pilot'),
  provider_revision TEXT NOT NULL CHECK (provider_revision = 'r1'),
  scope TEXT NOT NULL CHECK (scope = 'general'),
  item_id TEXT NOT NULL CHECK (
    item_id IN (
      'audio', 'video',
      'live-1', 'live-2', 'vod-1', 'vod-2',
      'music-1', 'music-2', 'radio-1', 'radio-2',
      'cgtn', 'cgtn_documentary', 'zhejiang_tv', 'zhejiang_intl', 'zhijiang_doc'
    )
  ),
  engine TEXT NOT NULL CHECK (engine IN ('html-media', 'mse')),
  format TEXT NOT NULL CHECK (format IN ('progressive', 'hls')),
  request_id TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL CHECK (length(request_fingerprint) = 64),
  plan_id TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  renew_after INTEGER NOT NULL,
  replay_until INTEGER NOT NULL,
  CHECK (
    (
      item_id IN ('audio', 'music-1', 'music-2', 'radio-1', 'radio-2')
      AND engine = 'html-media' AND format = 'progressive'
    )
    OR (
      item_id IN (
        'video', 'live-1', 'live-2', 'vod-1', 'vod-2',
        'cgtn', 'cgtn_documentary', 'zhejiang_tv', 'zhejiang_intl', 'zhijiang_doc'
      )
      AND engine = 'mse' AND format = 'hls'
    )
  ),
  CHECK (issued_at < expires_at),
  CHECK (issued_at <= renew_after AND renew_after < expires_at),
  CHECK (created_at <= updated_at),
  CHECK (issued_at <= replay_until)
);

CREATE INDEX IF NOT EXISTS idx_pilot_leases_session
  ON pilot_leases(session_hash, expires_at);

CREATE INDEX IF NOT EXISTS idx_pilot_leases_user_expiry
  ON pilot_leases(user_id, expires_at);

-- Idempotency binding history. Entries deliberately have no URL, Origin,
-- headers, credentials or serialized playback plan. The short-lived plan
-- itself lives only in process memory and is returned on replay while valid.
CREATE TABLE IF NOT EXISTS pilot_lease_requests (
  session_hash TEXT NOT NULL,
  request_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL CHECK (length(request_fingerprint) = 64),
  lease_id TEXT,
  generation INTEGER,
  plan_id TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  replay_until INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_hash, request_id),
  UNIQUE (lease_id, generation),
  CHECK (
    (lease_id IS NULL AND generation IS NULL)
    OR (lease_id IS NOT NULL AND generation IS NOT NULL AND generation >= 1)
  ),
  CHECK (issued_at <= replay_until)
);

CREATE INDEX IF NOT EXISTS idx_pilot_lease_requests_user
  ON pilot_lease_requests(user_id, replay_until);

-- Revalidate the authenticated session inside the lease write itself so a
-- logout, session expiry or account disable between the pre-check query and
-- INSERT/UPDATE cannot issue, replace or renew a lease.
CREATE TRIGGER IF NOT EXISTS pilot_leases_require_session_insert
BEFORE INSERT ON pilot_leases
BEGIN
  SELECT RAISE(ABORT, 'pilot_session_invalid')
  WHERE NOT EXISTS (
    SELECT 1
      FROM sessions s
      JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = NEW.session_hash
       AND s.user_id = NEW.user_id
       AND u.disabled = 0
       AND s.expires_at > NEW.updated_at
  );
END;

CREATE TRIGGER IF NOT EXISTS pilot_leases_require_session_update
BEFORE UPDATE ON pilot_leases
BEGIN
  SELECT RAISE(ABORT, 'pilot_session_invalid')
  WHERE NOT EXISTS (
    SELECT 1
      FROM sessions s
      JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = NEW.session_hash
       AND s.user_id = NEW.user_id
       AND u.disabled = 0
       AND s.expires_at > NEW.updated_at
  );
END;

-- Direct lease issuance records the request atomically with the lease. A
-- request conflict aborts the lease write, preserving atomic idempotency.
CREATE TRIGGER IF NOT EXISTS pilot_leases_record_insert
AFTER INSERT ON pilot_leases
BEGIN
  INSERT INTO pilot_lease_requests (
    session_hash, request_id, user_id, request_fingerprint, lease_id,
    generation, plan_id, issued_at, replay_until, created_at
  ) VALUES (
    NEW.session_hash, NEW.request_id, NEW.user_id, NEW.request_fingerprint,
    NEW.id, NEW.generation, NEW.plan_id, NEW.issued_at, NEW.replay_until,
    NEW.created_at
  );
END;

-- Same-id generation replacement and expired-row reuse both create a new
-- idempotency binding. Comparing id/session as well as request/generation is
-- required when an expired row is reused with the same requestId and
-- generation by another session. Renewal changes only timestamps and does
-- not fire this trigger.
CREATE TRIGGER IF NOT EXISTS pilot_leases_record_replace
AFTER UPDATE OF id, session_hash, request_id, generation ON pilot_leases
WHEN NEW.id <> OLD.id
  OR NEW.session_hash <> OLD.session_hash
  OR NEW.request_id <> OLD.request_id
  OR NEW.generation <> OLD.generation
BEGIN
  INSERT INTO pilot_lease_requests (
    session_hash, request_id, user_id, request_fingerprint, lease_id,
    generation, plan_id, issued_at, replay_until, created_at
  ) VALUES (
    NEW.session_hash, NEW.request_id, NEW.user_id, NEW.request_fingerprint,
    NEW.id, NEW.generation, NEW.plan_id, NEW.issued_at, NEW.replay_until,
    NEW.created_at
  );
END;
