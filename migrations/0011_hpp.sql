-- MyTV 0.9.0 HPP 插件中心存储。
--
-- id 为每次安装生成的随机 UUID；plugin_id 为 HGhub meta.id（NOCASE 去重）。
-- code 保存静态模块校验通过且明确声明 mature: false 的原始插件文本，严格限制为
-- 256 KiB（按 UTF-8 字节数，SQLite 中以 BLOB 长度作为最终防线）。
-- api_host / media_host 只保存规范化后的精确 HTTPS 主机名，不含协议、端口、
-- 路径、通配符或凭据；空字符串表示未授权任何 API/媒体主机。
-- enabled 默认 0；应用层使用带计数条件的 UPDATE 保证同时最多 10 个启用插件。
--
-- hpp_rate_limits 为每个用户+已安装插件保存固定 60 秒窗口的原子计数；窗口边界
-- 由应用层以单条 UPSERT ... RETURNING 原子推进，不依赖 guest 内计数。
--
-- 可重复执行；不修改 0001-0010。
CREATE TABLE IF NOT EXISTS hpp_plugins (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  plugin_id TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(plugin_id) BETWEEN 1 AND 64),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  version TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 64),
  api_host TEXT NOT NULL DEFAULT '' CHECK (length(api_host) <= 253),
  media_host TEXT NOT NULL DEFAULT '' CHECK (length(media_host) <= 253),
  code TEXT NOT NULL CHECK (length(code) > 0 AND length(CAST(code AS BLOB)) <= 262144),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_hpp_plugins_enabled
  ON hpp_plugins(enabled, created_at, id);

CREATE INDEX IF NOT EXISTS idx_hpp_plugins_created
  ON hpp_plugins(created_at, id);

CREATE TABLE IF NOT EXISTS hpp_rate_limits (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plugin_id TEXT NOT NULL REFERENCES hpp_plugins(id) ON DELETE CASCADE,
  window_started_at INTEGER NOT NULL CHECK (window_started_at >= 0),
  requests INTEGER NOT NULL CHECK (requests >= 0),
  PRIMARY KEY (user_id, plugin_id)
);

CREATE INDEX IF NOT EXISTS idx_hpp_rate_limits_window
  ON hpp_rate_limits(window_started_at);
