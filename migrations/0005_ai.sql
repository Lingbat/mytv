-- MyTV AI 助手每日配额与 token 统计。day 为 Asia/Shanghai（UTC+8）日期，
-- 例如 2026-12-21。requests 在调用模型前原子预占，失败/拒绝也计数；
-- prompt_tokens / completion_tokens 是 DeepSeek 返回的用量汇总，仅统计，
-- 不保存聊天正文或其他用户数据。
CREATE TABLE IF NOT EXISTS ai_usage (
  day TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requests INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id)
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_day ON ai_usage(day);
