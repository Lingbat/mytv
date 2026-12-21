-- MyTV 0.8.3：管理员保存的订阅解析快照与不可变版本历史。
--
-- 只持久化 subscriptions 与 subscription_versions 两张表；不保存插件正文、
-- 原始文本或并行实验来源表。迁移可重复执行，不修改 0001-0009。

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 100),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  input_kind TEXT NOT NULL CHECK (input_kind IN ('url', 'text')),
  remote_url TEXT CHECK (remote_url IS NULL OR length(remote_url) BETWEEN 1 AND 4096),
  format TEXT NOT NULL
    CHECK (format IN ('cms', 'multi', 'tvbox', 'hpp', 'm3u', 'txt')),
  current_version INTEGER NOT NULL CHECK (current_version >= 1),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  idempotency_key TEXT
    CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 128),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (input_kind = 'url' AND remote_url IS NOT NULL)
    OR (input_kind = 'text' AND remote_url IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS subscription_versions (
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  format TEXT NOT NULL
    CHECK (format IN ('cms', 'multi', 'tvbox', 'hpp', 'm3u', 'txt')),
  entry_count INTEGER NOT NULL CHECK (entry_count BETWEEN 0 AND 500),
  inspection_json TEXT NOT NULL CHECK (length(inspection_json) BETWEEN 2 AND 2500000),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, version)
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_updated
  ON subscriptions(updated_at DESC, id);

CREATE INDEX IF NOT EXISTS idx_subscription_versions_created
  ON subscription_versions(subscription_id, version DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_creator_idempotency
  ON subscriptions(created_by, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
