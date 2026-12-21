-- MyTV 2.5 管理员集成配置。
--
-- ai_providers：后台管理的 OpenAI Chat Completions 兼容 AI 供应商。
--   api_key_cipher 为可空的 AES-GCM 密文（"v1:" 前缀，CONFIG_SECRET 派生密钥），
--   允许 NULL 以支持无鉴权的本地/自建 API；明文密钥永不入库。
--   base_url 为管理员填写的 http/https 基址（无查询参数/片段/凭据），
--   chat_url 不落库，由 base_url 规范化推导（见 src/worker/lib/integrations.ts）。
--   created_by / updated_by 记录操作管理员；均为毫秒时间戳。
--
-- TMDB 凭据与当前 AI 供应商指针保存在现有 settings 表（UPSERT）：
--   tmdb_access_token_cipher / tmdb_api_key_cipher / ai_active_provider_id。
--   clear 时删除对应 settings 行。
--
-- 可重复执行；不修改 0001-0006。
CREATE TABLE IF NOT EXISTS ai_providers (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  base_url TEXT NOT NULL CHECK (length(base_url) BETWEEN 1 AND 500),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 120),
  api_key_cipher TEXT CHECK (api_key_cipher IS NULL OR length(api_key_cipher) BETWEEN 1 AND 32768),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_providers_created ON ai_providers(created_at, id);
CREATE INDEX IF NOT EXISTS idx_ai_providers_updated ON ai_providers(updated_at);
