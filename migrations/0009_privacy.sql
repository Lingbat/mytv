-- MyTV 0.8.2：站点级隐私 PIN、会话级授权与账号级 PIN 限速。
--
-- privacy_settings 通过 id = 1 强制全站唯一；pin_hash 只保存
-- pbkdf2_sha256$<iterations>$<salt>$<hash>，绝不保存明文 PIN。
-- pin_version 在每次 setup 时递增，使并发中的旧 PIN 验证无法重新写入授权。
--
-- privacy_grants 以登录会话的 token_hash 为主键，因此一个会话任一时刻最多
-- 只有一条授权；lock 删除该行，重新解锁用新随机 grant_id 原子替换旧行。
-- expires_at 永远不超过对应登录会话的 expires_at。
--
-- privacy_attempts 以 user_id 为主键，同一账号的所有登录会话共享 PIN 失败
-- 次数与锁定时间，不能通过切换会话绕过限速。
--
-- private_vod_sources 标记受限点播源，供点播侧沿用同一迁移。
--
-- 全部语句均可重复执行，不修改 0001-0008，也不清除已有配置或授权。

CREATE TABLE IF NOT EXISTS privacy_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  pin_hash TEXT NOT NULL CHECK (length(pin_hash) BETWEEN 1 AND 1024),
  idle_minutes INTEGER NOT NULL DEFAULT 15
    CHECK (idle_minutes IN (5, 15, 30, 60)),
  pin_version INTEGER NOT NULL DEFAULT 1 CHECK (pin_version >= 1),
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS privacy_grants (
  session_hash TEXT PRIMARY KEY
    REFERENCES sessions(token_hash) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL UNIQUE CHECK (length(grant_id) BETWEEN 16 AND 128),
  pin_version INTEGER NOT NULL CHECK (pin_version >= 1),
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK (expires_at >= last_seen_at)
);

CREATE INDEX IF NOT EXISTS idx_privacy_grants_expiry
  ON privacy_grants(expires_at);
CREATE INDEX IF NOT EXISTS idx_privacy_grants_user
  ON privacy_grants(user_id, expires_at);

CREATE TABLE IF NOT EXISTS privacy_attempts (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  window_started_at INTEGER NOT NULL,
  locked_until INTEGER
);

CREATE TABLE IF NOT EXISTS private_vod_sources (
  source_id TEXT PRIMARY KEY
    REFERENCES vod_sources(id) ON DELETE CASCADE
);

-- 防御纵深：一般分级或重新启用的来源不允许保留隐私专区标记。
-- API 使用原子 batch 先撤销再切换；此触发器保证任何其他写入路径也维持不变量。
CREATE TRIGGER IF NOT EXISTS trg_private_vod_sources_clear
AFTER UPDATE OF rating, enabled ON vod_sources
WHEN NEW.rating NOT IN ('adult', 'mixed') OR NEW.enabled <> 0
BEGIN
  DELETE FROM private_vod_sources WHERE source_id = NEW.id;
END;
