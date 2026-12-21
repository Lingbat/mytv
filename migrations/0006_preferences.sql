-- MyTV 2.4 全局播放源记忆。表不含用户字段：跨账号、跨设备共用，
-- 以 D1 为唯一 source of truth。仅 /api/preferences 写入。
--   live: target_key 为稳定频道键（group::title），value 为最近成功线路索引的十进制字符串；
--   vod:  target_key 为 titleKey（片名/年份/类型规范键），value 为最近成功的片源名称。
-- updated_at 为毫秒时间戳。可重复执行。
CREATE TABLE IF NOT EXISTS source_preferences (
  kind TEXT NOT NULL CHECK (kind IN ('live', 'vod')),
  target_key TEXT NOT NULL CHECK (length(target_key) BETWEEN 1 AND 400),
  value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 120),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, target_key)
);
CREATE INDEX IF NOT EXISTS idx_source_preferences_updated ON source_preferences(updated_at);
