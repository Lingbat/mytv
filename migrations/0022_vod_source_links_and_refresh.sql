-- MyTV 0.17.x：订阅条目与导入动态点播源的稳定关联，以及每日刷新运行记录。
--
-- 仅保存来源 ID、订阅 ID、规范化 CMS 入口 key 与刷新结果；不保存原始订阅正文、
-- 播放地址、查询参数、签名 URL、token 或凭据。可重复执行；不修改 0001-0021。
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS vod_source_links (
  source_id TEXT PRIMARY KEY
    REFERENCES vod_sources(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL
    REFERENCES subscriptions(id) ON DELETE CASCADE,
  entry_key TEXT NOT NULL,
  entry_index INTEGER NOT NULL DEFAULT -1,
  last_checked_version INTEGER,
  last_checked_at INTEGER,
  last_success_at INTEGER,
  last_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (last_status IN ('pending', 'ok', 'failed')),
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_vod_source_links_subscription_entry
  ON vod_source_links(subscription_id, entry_key);

CREATE INDEX IF NOT EXISTS idx_vod_source_links_subscription
  ON vod_source_links(subscription_id);

CREATE TABLE IF NOT EXISTS subscription_refresh_runs (
  subscription_id TEXT NOT NULL
    REFERENCES subscriptions(id) ON DELETE CASCADE,
  run_day TEXT NOT NULL CHECK (length(run_day) = 10),
  status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'partial', 'failed')),
  version INTEGER,
  sources_checked INTEGER NOT NULL DEFAULT 0,
  sources_updated INTEGER NOT NULL DEFAULT 0,
  sources_failed INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, run_day)
);
