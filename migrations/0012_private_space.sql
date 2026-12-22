-- MyTV 0.9.1.3：隐私独立空间存储。
--
-- 该迁移只新增隐私空间专用表，不改动 account_items、preferences、vod_sources
-- 或其他普通账号数据表，也不写入/迁移任何现有线上用户记录。
--
-- private_space_settings 保存账号级隐私空间开关，缺省行视为全部关闭：
--   * history_sync / progress_sync / search_sync 是显式 opt-in，默认 0；
--   * metadata_opt_in 控制是否允许向第三方 TMDB 发送当前隐私影片的标题查询，默认 0。
--
-- private_space_items 与普通 account_items 完全分离，按 user_id + kind + item_id
-- 存放隐私收藏、历史、进度与搜索。来源 ID 保存在 payload 中并与影片 ID 分开为
-- item_id 的一部分，避免同名影片或换源时误并。所有响应由服务端走 no-store，
-- 普通同步、AI、推荐和静态缓存均不会读取该表。
--
-- 可重复执行；本迁移在本分支仅作为未执行 SQL 交付，需经单独备份与审批后应用。

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS private_space_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  history_sync INTEGER NOT NULL DEFAULT 0 CHECK (history_sync IN (0, 1)),
  progress_sync INTEGER NOT NULL DEFAULT 0 CHECK (progress_sync IN (0, 1)),
  search_sync INTEGER NOT NULL DEFAULT 0 CHECK (search_sync IN (0, 1)),
  metadata_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (metadata_opt_in IN (0, 1)),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
);

CREATE TABLE IF NOT EXISTS private_space_items (
  rev INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('favorite', 'history', 'progress', 'search')),
  item_id TEXT NOT NULL CHECK (
    length(item_id) BETWEEN 1 AND 512
    AND instr(item_id, char(0)) = 0
  ),
  payload TEXT NOT NULL CHECK (length(CAST(payload AS BLOB)) BETWEEN 2 AND 8192),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  UNIQUE(user_id, kind, item_id)
);

CREATE INDEX IF NOT EXISTS idx_private_space_items_user_kind
  ON private_space_items(user_id, kind, updated_at DESC, rev DESC);

CREATE INDEX IF NOT EXISTS idx_private_space_items_user_rev
  ON private_space_items(user_id, rev);
