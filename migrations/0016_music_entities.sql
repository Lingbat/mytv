-- MyTV 0.15.4b：音乐实体（专辑/歌手/歌单）曲库索引。
--
-- 实体按 (entity_type, protocol, platform, platform_id) 去重；公开 id 由 Worker
-- 稳定生成 me_<sha256[:32]>。meta_json 仅服务端保存解析插件所需的原始实体信息
-- （详情接口回传给解析服务），任何公开 API 都不得返回 meta_json、script_id 或
-- 上游地址。只新增表与索引，不改动 0015 的既有曲目/歌单表。

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS music_entities (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  entity_type TEXT NOT NULL CHECK (entity_type IN ('album', 'artist', 'playlist')),
  protocol TEXT NOT NULL CHECK (protocol IN ('lx', 'musicfree')),
  platform TEXT NOT NULL CHECK (
    length(platform) BETWEEN 1 AND 64
    AND instr(platform, char(0)) = 0
  ),
  platform_id TEXT NOT NULL CHECK (
    length(platform_id) BETWEEN 1 AND 512
    AND instr(platform_id, char(0)) = 0
  ),
  script_id TEXT NOT NULL DEFAULT '' CHECK (length(script_id) <= 128),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 512),
  artist TEXT NOT NULL DEFAULT '',
  artwork TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  track_count INTEGER NOT NULL DEFAULT 0 CHECK (track_count >= 0),
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  UNIQUE (entity_type, protocol, platform, platform_id)
);

CREATE INDEX IF NOT EXISTS idx_music_entities_type_updated
  ON music_entities(entity_type, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_music_entities_platform
  ON music_entities(protocol, platform, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_music_entities_updated
  ON music_entities(updated_at DESC);
