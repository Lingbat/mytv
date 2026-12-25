-- MyTV 0.15.5b：Resolver 音频信息缓存。
--
-- 按 (track_id, quality) 保存脱敏后的探测结果，7 天过期。表内不保存上游
-- URL、请求头、scriptId 或原始 musicInfo；删除曲目时级联清除缓存。
-- 只新增表与索引，不改动既有音乐表。

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS music_audio_info (
  track_id TEXT NOT NULL REFERENCES music_tracks(id) ON DELETE CASCADE
    CHECK (
      length(track_id) BETWEEN 1 AND 128
      AND instr(track_id, char(0)) = 0
    ),
  quality TEXT NOT NULL DEFAULT 'auto'
    CHECK (
      length(quality) BETWEEN 1 AND 64
      AND instr(quality, char(0)) = 0
    ),
  kind TEXT NOT NULL DEFAULT 'progressive'
    CHECK (kind IN ('progressive', 'hls')),
  mime TEXT NOT NULL DEFAULT 'application/octet-stream'
    CHECK (
      length(mime) <= 100
      AND instr(mime, char(0)) = 0
    ),
  codec TEXT NOT NULL DEFAULT ''
    CHECK (
      length(codec) <= 128
      AND instr(codec, char(0)) = 0
    ),
  bitrate_kbps INTEGER DEFAULT NULL
    CHECK (bitrate_kbps IS NULL OR bitrate_kbps BETWEEN 1 AND 2000000),
  sample_rate_hz INTEGER DEFAULT NULL
    CHECK (sample_rate_hz IS NULL OR sample_rate_hz BETWEEN 1 AND 1000000),
  bit_depth INTEGER DEFAULT NULL
    CHECK (bit_depth IS NULL OR bit_depth BETWEEN 1 AND 64),
  channels INTEGER DEFAULT NULL
    CHECK (channels IS NULL OR channels BETWEEN 1 AND 64),
  file_size_bytes INTEGER DEFAULT NULL
    CHECK (file_size_bytes IS NULL OR file_size_bytes BETWEEN 0 AND 1000000000000000),
  duration_ms INTEGER DEFAULT NULL
    CHECK (duration_ms IS NULL OR duration_ms BETWEEN 1 AND 2592000000),
  probe_source TEXT NOT NULL DEFAULT ''
    CHECK (
      length(probe_source) <= 64
      AND instr(probe_source, char(0)) = 0
    ),
  probed_at INTEGER NOT NULL DEFAULT 0 CHECK (probed_at >= 0),
  expires_at INTEGER NOT NULL DEFAULT 0 CHECK (expires_at >= 0),
  PRIMARY KEY (track_id, quality)
);

CREATE INDEX IF NOT EXISTS idx_music_audio_info_expires_at
  ON music_audio_info(expires_at);
