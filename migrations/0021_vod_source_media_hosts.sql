-- MyTV 0.17.x：动态点播源的精确媒体主机白名单。
--
-- 仅保存来源 ID 与精确 HTTPS 媒体主机名，不保存任何 URL、路径、查询参数或凭据。
-- vod_sources.media_host 继续保存第一主机，以兼容旧读取路径。
-- 可重复执行；不修改 0001-0020。
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS vod_source_media_hosts (
  source_id TEXT NOT NULL
    REFERENCES vod_sources(id) ON DELETE CASCADE,
  host TEXT NOT NULL CHECK (length(host) BETWEEN 1 AND 253),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, host)
);

CREATE INDEX IF NOT EXISTS idx_vod_source_media_hosts_source
  ON vod_source_media_hosts(source_id, created_at, host);
