-- MyTV 0.17.x：动态点播源的播放模式。
--
-- 仅保存来源 ID 与显式播放模式，不保存 URL、凭据或任何媒体地址。
-- 缺少记录代表 legacy-proxy，因此旧数据库无需修改 vod_sources 表。
-- 可重复执行；不修改 0001-0019。
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS vod_source_playback_modes (
  source_id TEXT PRIMARY KEY
    REFERENCES vod_sources(id) ON DELETE CASCADE,
  playback_mode TEXT NOT NULL
    CHECK (playback_mode IN ('strict-direct')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
