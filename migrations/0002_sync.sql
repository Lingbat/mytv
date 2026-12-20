-- A later edit moves an item to a new revision. A NULL payload is a deletion,
-- retained so a disconnected device cannot bring the deleted item back.
CREATE TABLE IF NOT EXISTS account_items (
  rev INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  item_id TEXT NOT NULL,
  stamp TEXT NOT NULL,
  payload TEXT,
  UNIQUE(user_id, kind, item_id)
);
CREATE INDEX IF NOT EXISTS idx_account_items_pull ON account_items(user_id, rev);
