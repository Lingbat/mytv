-- MyTV 0.14：电台独立存储。
--
-- 电台与现有 sources（仅 live/vod）隔离。来源配置、版本快照、台和线路分别保存在
-- radio_* 表；radio_sources.active_version_id 是公开目录与播放解析的唯一生效指针。
-- 版本快照表通过触发器禁止原地 UPDATE，刷新应写入新版本并最后切换 active_version_id。
-- radio_sources.remote_url、radio_streams.url 与 headers_json 仅服务端保存，
-- 公开目录与播放解析响应不得把它们返回给浏览器。
--
-- radio_health 是独立的按需检查结果，默认是 untested，不能把未测或失败线路当成成功。

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS radio_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  adapter TEXT NOT NULL DEFAULT 'builtin',
  input_kind TEXT NOT NULL DEFAULT 'builtin'
    CHECK (input_kind IN ('builtin', 'url', 'text', 'upload')),
  remote_url TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  priority INTEGER NOT NULL DEFAULT 100,
  active_version_id TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  last_status TEXT NOT NULL DEFAULT 'untested'
    CHECK (last_status IN ('untested', 'ok', 'error')),
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_radio_sources_enabled
  ON radio_sources(enabled, priority, created_at, id);

CREATE TABLE IF NOT EXISTS radio_versions (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES radio_sources(id) ON DELETE CASCADE,
  format TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  station_count INTEGER NOT NULL DEFAULT 0 CHECK (station_count >= 0),
  stream_count INTEGER NOT NULL DEFAULT 0 CHECK (stream_count >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_radio_versions_source
  ON radio_versions(source_id, created_at DESC);

CREATE TABLE IF NOT EXISTS radio_stations (
  version_id TEXT NOT NULL REFERENCES radio_versions(id) ON DELETE CASCADE,
  station_id TEXT NOT NULL CHECK (length(station_id) BETWEEN 1 AND 128),
  source_item_id TEXT NOT NULL CHECK (
    length(source_item_id) BETWEEN 1 AND 512
    AND instr(source_item_id, char(0)) = 0
  ),
  channel_index INTEGER NOT NULL CHECK (channel_index >= 0),
  title TEXT NOT NULL,
  country_code TEXT NOT NULL DEFAULT '',
  country_name TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  languages_json TEXT NOT NULL DEFAULT '[]',
  genres_json TEXT NOT NULL DEFAULT '[]',
  frequency TEXT NOT NULL DEFAULT '',
  homepage TEXT NOT NULL DEFAULT '',
  artwork TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  is_live INTEGER NOT NULL DEFAULT 1 CHECK (is_live IN (0, 1)),
  PRIMARY KEY (version_id, station_id),
  UNIQUE (version_id, channel_index),
  UNIQUE (version_id, source_item_id)
);

CREATE INDEX IF NOT EXISTS idx_radio_stations_station
  ON radio_stations(station_id);

CREATE TABLE IF NOT EXISTS radio_streams (
  version_id TEXT NOT NULL,
  station_id TEXT NOT NULL,
  stream_id TEXT NOT NULL CHECK (length(stream_id) BETWEEN 1 AND 128),
  line_index INTEGER NOT NULL CHECK (line_index >= 0),
  url TEXT NOT NULL CHECK (length(url) BETWEEN 1 AND 8192),
  headers_json TEXT NOT NULL DEFAULT '{}',
  codec TEXT NOT NULL DEFAULT '',
  bitrate_kbps INTEGER CHECK (bitrate_kbps IS NULL OR bitrate_kbps > 0),
  protocol TEXT NOT NULL DEFAULT 'unknown'
    CHECK (protocol IN ('hls', 'progressive', 'unknown')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  PRIMARY KEY (version_id, stream_id),
  UNIQUE (version_id, station_id, line_index),
  FOREIGN KEY (version_id, station_id)
    REFERENCES radio_stations(version_id, station_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_radio_streams_stream
  ON radio_streams(stream_id);

-- 健康记录按稳定 stream_id 保存，可跨版本复用同一 URL 的检查结果；它不参与版本上线判断。
CREATE TABLE IF NOT EXISTS radio_health (
  stream_id TEXT PRIMARY KEY,
  station_id TEXT NOT NULL CHECK (length(station_id) BETWEEN 1 AND 128),
  status TEXT NOT NULL DEFAULT 'untested'
    CHECK (status IN ('untested', 'ok', 'failed')),
  checked_at INTEGER CHECK (checked_at IS NULL OR checked_at >= 0),
  latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
  http_status INTEGER CHECK (
    http_status IS NULL OR (http_status >= 100 AND http_status <= 599)
  ),
  error_code TEXT,
  error_message TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0
    CHECK (consecutive_failures >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  CHECK (status = 'untested' OR checked_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_radio_health_station
  ON radio_health(station_id);

-- 快照内容不可原地改写；切换生效版本只更新 radio_sources.active_version_id。
CREATE TRIGGER IF NOT EXISTS trg_radio_versions_immutable
BEFORE UPDATE ON radio_versions
BEGIN
  SELECT RAISE(ABORT, 'radio_versions snapshot is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_radio_stations_immutable
BEFORE UPDATE ON radio_stations
BEGIN
  SELECT RAISE(ABORT, 'radio_stations snapshot is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_radio_streams_immutable
BEFORE UPDATE ON radio_streams
BEGIN
  SELECT RAISE(ABORT, 'radio_streams snapshot is immutable');
END;
