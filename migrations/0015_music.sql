-- MyTV 0.15.1：全站共享音乐曲库与歌单。
--
-- 曲目按 (protocol, platform, platform_id) 去重；公开 id 由 Worker 稳定生成
-- mu_<sha256[:32]>。meta_json 仅服务端保存解析脚本所需的原始音乐信息，任何
-- 公开 API 都不得返回 meta_json、script_id 或上游播放地址。
-- 歌单与歌单条目全站共享，删除歌单或曲目时级联清理条目。

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS music_tracks (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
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
  title TEXT NOT NULL DEFAULT '',
  artist TEXT NOT NULL DEFAULT '',
  album TEXT NOT NULL DEFAULT '',
  album_id TEXT NOT NULL DEFAULT '',
  artwork TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  qualities_json TEXT NOT NULL DEFAULT '[]',
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  UNIQUE (protocol, platform, platform_id)
);

CREATE INDEX IF NOT EXISTS idx_music_tracks_platform
  ON music_tracks(platform, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_music_tracks_updated
  ON music_tracks(updated_at DESC);

CREATE TABLE IF NOT EXISTS music_playlists (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  description TEXT NOT NULL DEFAULT '',
  cover TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
);

CREATE INDEX IF NOT EXISTS idx_music_playlists_updated
  ON music_playlists(updated_at DESC, id);

CREATE TABLE IF NOT EXISTS music_playlist_items (
  playlist_id TEXT NOT NULL REFERENCES music_playlists(id) ON DELETE CASCADE,
  track_id TEXT NOT NULL REFERENCES music_tracks(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  added_at INTEGER NOT NULL CHECK (added_at >= 0),
  PRIMARY KEY (playlist_id, position),
  UNIQUE (playlist_id, track_id)
);

CREATE INDEX IF NOT EXISTS idx_music_playlist_items_track
  ON music_playlist_items(track_id);
