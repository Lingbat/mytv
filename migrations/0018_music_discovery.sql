-- MyTV 0.15.7b：音乐平台发现数据与每日公开快照。
--
-- music_charts 保存榜单公开摘要及仅服务端使用的原始榜单对象；公开 id 由
-- Worker 稳定生成 mc_<sha256[:32]>。music_discovery_cache 只保存经过归一化
-- 和脱敏的公开 DTO，供 charts/recommend-tags/hot-search 按 Asia/Shanghai
-- 次日 00:00 做每日快照与短租约单飞刷新。只新增表与索引，不改动既有表。

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS music_charts (
  id TEXT PRIMARY KEY CHECK (
    length(id) BETWEEN 1 AND 128
    AND instr(id, char(0)) = 0
  ),
  protocol TEXT NOT NULL CHECK (protocol IN ('lx', 'musicfree')),
  platform TEXT NOT NULL CHECK (
    length(platform) BETWEEN 1 AND 64
    AND instr(platform, char(0)) = 0
  ),
  platform_id TEXT NOT NULL CHECK (
    length(platform_id) BETWEEN 1 AND 256
    AND instr(platform_id, char(0)) = 0
  ),
  script_id TEXT NOT NULL DEFAULT '' CHECK (
    length(script_id) <= 128
    AND instr(script_id, char(0)) = 0
  ),
  group_title TEXT NOT NULL DEFAULT '' CHECK (
    length(group_title) <= 256
    AND instr(group_title, char(0)) = 0
  ),
  group_order INTEGER NOT NULL DEFAULT 0 CHECK (group_order BETWEEN 0 AND 1000000),
  chart_order INTEGER NOT NULL DEFAULT 0 CHECK (chart_order BETWEEN 0 AND 1000000),
  title TEXT NOT NULL CHECK (
    length(title) BETWEEN 1 AND 512
    AND instr(title, char(0)) = 0
  ),
  description TEXT NOT NULL DEFAULT '' CHECK (
    length(description) <= 2000
    AND instr(description, char(0)) = 0
  ),
  artwork TEXT NOT NULL DEFAULT '' CHECK (
    length(artwork) <= 4096
    AND instr(artwork, char(0)) = 0
  ),
  track_count INTEGER NOT NULL DEFAULT 0 CHECK (track_count BETWEEN 0 AND 1000000000),
  meta_json TEXT NOT NULL DEFAULT '{}' CHECK (
    length(meta_json) BETWEEN 2 AND 131072
    AND instr(meta_json, char(0)) = 0
  ),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  UNIQUE (protocol, platform, platform_id)
);

CREATE INDEX IF NOT EXISTS idx_music_charts_platform_order
  ON music_charts(platform, group_order, chart_order);

CREATE INDEX IF NOT EXISTS idx_music_charts_updated
  ON music_charts(updated_at DESC);

CREATE TABLE IF NOT EXISTS music_discovery_cache (
  kind TEXT NOT NULL CHECK (kind IN ('charts', 'recommend-tags', 'hot-search')),
  platform TEXT NOT NULL CHECK (
    length(platform) BETWEEN 1 AND 64
    AND instr(platform, char(0)) = 0
  ),
  cache_key TEXT NOT NULL CHECK (
    length(cache_key) BETWEEN 1 AND 256
    AND instr(cache_key, char(0)) = 0
  ),
  payload_json TEXT NOT NULL DEFAULT '' CHECK (
    length(payload_json) <= 1048576
    AND instr(payload_json, char(0)) = 0
  ),
  fetched_at INTEGER NOT NULL DEFAULT 0 CHECK (fetched_at >= 0),
  expires_at INTEGER NOT NULL DEFAULT 0 CHECK (expires_at >= 0),
  lease_until INTEGER NOT NULL DEFAULT 0 CHECK (lease_until >= 0),
  last_status TEXT NOT NULL DEFAULT 'ready' CHECK (
    length(last_status) BETWEEN 1 AND 32
    AND instr(last_status, char(0)) = 0
  ),
  last_error_code TEXT NOT NULL DEFAULT '' CHECK (
    length(last_error_code) <= 64
    AND instr(last_error_code, char(0)) = 0
  ),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (kind, platform, cache_key)
);

CREATE INDEX IF NOT EXISTS idx_music_discovery_cache_expires
  ON music_discovery_cache(expires_at);

CREATE INDEX IF NOT EXISTS idx_music_discovery_cache_lease
  ON music_discovery_cache(lease_until);
