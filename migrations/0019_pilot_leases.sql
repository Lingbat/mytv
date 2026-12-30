-- MyTV 0.17.2 direct-pilot lease schema.
-- This migration is additive and matches scripts/direct-pilot/leases.sql. It
-- stores no media URL, Origin, Header, credential or serialized playback plan.

PRAGMA foreign_keys = ON;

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

CREATE INDEX IF NOT EXISTS idx_pilot_leases_expiry
  ON pilot_leases(expires_at);

-- Idempotency binding history deliberately contains no URL, Origin, headers,
-- credentials or serialized playback plan.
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

CREATE INDEX IF NOT EXISTS idx_pilot_lease_requests_replay
  ON pilot_lease_requests(replay_until);

-- Revalidate the authenticated session inside lease writes so logout, session
-- expiry or account disable between checks cannot issue, replace or renew.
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

-- Direct lease issuance records the request atomically with the lease.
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

-- Same-id generation replacement and expired-row reuse create a new binding.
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

-- Session revocation and account lifecycle paths remove both active leases and
-- replay bindings. The application also deletes pilot leases directly on stop;
-- these triggers cover session cleanup performed by existing logout/admin code.
CREATE TRIGGER IF NOT EXISTS pilot_leases_cleanup_session_delete
AFTER DELETE ON sessions
BEGIN
  DELETE FROM pilot_leases WHERE session_hash = OLD.token_hash;
  DELETE FROM pilot_lease_requests WHERE session_hash = OLD.token_hash;
END;

CREATE TRIGGER IF NOT EXISTS pilot_leases_cleanup_user_delete
AFTER DELETE ON users
BEGIN
  DELETE FROM pilot_leases WHERE user_id = OLD.id;
  DELETE FROM pilot_lease_requests WHERE user_id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS pilot_leases_cleanup_user_disabled
AFTER UPDATE OF disabled ON users
WHEN NEW.disabled <> 0
BEGIN
  DELETE FROM pilot_leases WHERE user_id = NEW.id;
  DELETE FROM pilot_lease_requests WHERE user_id = NEW.id;
END;

-- Opportunistically remove expired rows and rows bound to invalid sessions.
-- This keeps the additive tables bounded without a separate background job.
CREATE TRIGGER IF NOT EXISTS pilot_leases_prune_after_insert
AFTER INSERT ON pilot_leases
BEGIN
  DELETE FROM pilot_leases
   WHERE id <> NEW.id
     AND (
       expires_at <= NEW.updated_at
       OR NOT EXISTS (
         SELECT 1
           FROM sessions s
           JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = pilot_leases.session_hash
            AND s.user_id = pilot_leases.user_id
            AND u.disabled = 0
            AND s.expires_at > NEW.updated_at
       )
     );
  DELETE FROM pilot_lease_requests
   WHERE replay_until <= NEW.updated_at
      OR NOT EXISTS (
        SELECT 1
          FROM sessions s
          JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = pilot_lease_requests.session_hash
           AND s.user_id = pilot_lease_requests.user_id
           AND u.disabled = 0
           AND s.expires_at > NEW.updated_at
      );
END;

CREATE TRIGGER IF NOT EXISTS pilot_leases_prune_after_update
AFTER UPDATE ON pilot_leases
BEGIN
  DELETE FROM pilot_leases
   WHERE id <> NEW.id
     AND (
       expires_at <= NEW.updated_at
       OR NOT EXISTS (
         SELECT 1
           FROM sessions s
           JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = pilot_leases.session_hash
            AND s.user_id = pilot_leases.user_id
            AND u.disabled = 0
            AND s.expires_at > NEW.updated_at
       )
     );
  DELETE FROM pilot_lease_requests
   WHERE replay_until <= NEW.updated_at
      OR NOT EXISTS (
        SELECT 1
          FROM sessions s
          JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = pilot_lease_requests.session_hash
           AND s.user_id = pilot_lease_requests.user_id
           AND u.disabled = 0
           AND s.expires_at > NEW.updated_at
      );
END;

CREATE TRIGGER IF NOT EXISTS pilot_lease_requests_prune_after_insert
AFTER INSERT ON pilot_lease_requests
BEGIN
  DELETE FROM pilot_leases
   WHERE expires_at <= NEW.created_at;
  DELETE FROM pilot_lease_requests
   WHERE NOT (session_hash = NEW.session_hash AND request_id = NEW.request_id)
     AND (
       replay_until <= NEW.created_at
       OR NOT EXISTS (
         SELECT 1
           FROM sessions s
           JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = pilot_lease_requests.session_hash
            AND s.user_id = pilot_lease_requests.user_id
            AND u.disabled = 0
            AND s.expires_at > NEW.created_at
       )
     );
END;
