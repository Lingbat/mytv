-- MyTV 0.14.2：Radio Browser 按需目录缓存。
--
-- 这里只缓存用户按需搜索/分类得到的结果，不做全球电台全量导入。
-- radio_directory_cache 保存短期搜索（3h）与分类（24h）的 JSON 快照；
-- radio_directory_stations/streams 保存规范化后的目录台与可播放线路，供统一播放解析。
-- URL 仅服务端保存，任何公开响应和日志都不得暴露。

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS radio_directory_cache (
  key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 256),
  payload TEXT NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
);

CREATE INDEX IF NOT EXISTS idx_radio_directory_cache_expires
  ON radio_directory_cache(expires_at);

CREATE TABLE IF NOT EXISTS radio_directory_stations (
  station_id TEXT PRIMARY KEY CHECK (length(station_id) BETWEEN 1 AND 128),
  source_item_id TEXT NOT NULL CHECK (
    length(source_item_id) BETWEEN 1 AND 512
    AND instr(source_item_id, char(0)) = 0
  ),
  title TEXT NOT NULL DEFAULT '',
  country_code TEXT NOT NULL DEFAULT '',
  country_name TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  languages_json TEXT NOT NULL DEFAULT '[]',
  genres_json TEXT NOT NULL DEFAULT '[]',
  frequency TEXT NOT NULL DEFAULT '',
  homepage TEXT NOT NULL DEFAULT '',
  artwork_url TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
);

CREATE INDEX IF NOT EXISTS idx_radio_directory_stations_source_item
  ON radio_directory_stations(source_item_id);

CREATE TABLE IF NOT EXISTS radio_directory_streams (
  stream_id TEXT PRIMARY KEY CHECK (length(stream_id) BETWEEN 1 AND 128),
  station_id TEXT NOT NULL REFERENCES radio_directory_stations(station_id) ON DELETE CASCADE,
  line_index INTEGER NOT NULL CHECK (line_index >= 0),
  url TEXT NOT NULL CHECK (length(url) BETWEEN 1 AND 8192),
  codec TEXT NOT NULL DEFAULT '',
  bitrate_kbps INTEGER CHECK (bitrate_kbps IS NULL OR bitrate_kbps > 0),
  protocol TEXT NOT NULL DEFAULT 'unknown'
    CHECK (protocol IN ('hls', 'progressive', 'unknown')),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  UNIQUE (station_id, line_index)
);

CREATE INDEX IF NOT EXISTS idx_radio_directory_streams_station
  ON radio_directory_streams(station_id, line_index);
