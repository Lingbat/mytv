-- MyTV 0.8.0：管理员注册的动态 MacCMS 点播源。
--
-- 动态源使用两位小写 ID（首位为 x/y/z），与六个内置来源的 ID 空间隔离，
-- 以便收藏、历史记录和播放凭据在后续版本中保持稳定。
-- url 保存不含查询串的 MacCMS JSON 基础接口；media_host 为单一精确公开主机名，
-- 仅允许播放来自该主机的 HTTPS 媒体内容。
-- 非 general 来源不得启用。路由层也会执行相同校验，此 CHECK 是最终防线。
--
-- 可重复执行；不修改 0001-0007。
CREATE TABLE IF NOT EXISTS vod_sources (
  id TEXT PRIMARY KEY CHECK (length(id) = 2 AND id GLOB '[xyz][a-z]'),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  url TEXT NOT NULL UNIQUE CHECK (length(url) BETWEEN 1 AND 4096),
  media_host TEXT NOT NULL CHECK (length(media_host) BETWEEN 1 AND 253),
  rating TEXT NOT NULL DEFAULT 'unknown'
    CHECK (rating IN ('general', 'mixed', 'adult', 'unknown')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (enabled = 0 OR rating = 'general')
);

CREATE INDEX IF NOT EXISTS idx_vod_sources_enabled
  ON vod_sources(enabled, rating, id);
