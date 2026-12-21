import type { Env } from "../env";
import { HttpError, json, readJson, requireMethod } from "../lib/http";
import { requireAuth, requireCsrf } from "../lib/session";
import { sha256Hex } from "../lib/crypto";
import {
  containsRestrictedVodData,
  isRestrictedVodIdentifier,
  loadRestrictedVodSources,
  type RestrictedVodSources,
} from "../lib/ai";

type Edit = {
  kind: string;
  id: string;
  stamp: string;
  value: Record<string, unknown> | null;
};

type SyncRow = {
  rev: number;
  kind: string;
  id: string;
  stamp: string;
  payload: string | null;
};

type VisibleSyncRow = {
  rev: number;
  kind: string;
  id: string;
  stamp: string;
  value: unknown;
};

type RowOutcome =
  | { kind: "visible"; row: VisibleSyncRow }
  | { kind: "hidden" }
  | { kind: "corrupt" };

const SYNC_PAGE_SIZE = 100;

function valid(change: Edit): boolean {
  if (!change || typeof change.kind !== "string" || !/^[A-Za-z][\w-]{0,31}$/.test(change.kind) ||
      typeof change.id !== "string" || !change.id || change.id.length > 512 || change.id.includes("\0") ||
      typeof change.stamp !== "string" || !/^[01]\d{13}:[a-f0-9]{32}$/.test(change.stamp) ||
      Number(change.stamp.slice(1, 14)) > Date.now() + 300000) return false;
  const v = change.value;
  return v === null || (typeof v === "object" && !Array.isArray(v) && v.id === change.id &&
    new TextEncoder().encode(JSON.stringify(v)).length <= 8192);
}

/** VOD account records are the only kinds that can reference a film source id. */
function isVodKind(kind: string): boolean {
  return typeof kind === "string" && kind.toLowerCase().startsWith("vod");
}

function classifyRow(row: SyncRow, policy: RestrictedVodSources): RowOutcome {
  if (!isVodKind(row.kind)) {
    if (row.payload === null) {
      return { kind: "visible", row: { rev: row.rev, kind: row.kind, id: row.id, stamp: row.stamp, value: null } };
    }
    try {
      return {
        kind: "visible",
        row: { rev: row.rev, kind: row.kind, id: row.id, stamp: row.stamp, value: JSON.parse(row.payload) },
      };
    } catch {
      return { kind: "corrupt" };
    }
  }
  if (isRestrictedVodIdentifier(row.id, policy)) return { kind: "hidden" };
  let value: unknown = null;
  if (row.payload !== null) {
    try {
      value = JSON.parse(row.payload);
    } catch {
      // 无法确认内容安全的旧损坏行不通过普通同步回传。
      return { kind: "corrupt" };
    }
    if (containsRestrictedVodData(value, policy)) return { kind: "hidden" };
  }
  return { kind: "visible", row: { rev: row.rev, kind: row.kind, id: row.id, stamp: row.stamp, value } };
}

/**
 * Public-source fingerprint for client cache revocation. It hashes only the
 * already-public source ids/names; restricted/unknown ids never enter it.
 */
async function policyFingerprint(policy: RestrictedVodSources): Promise<string> {
  const publicRows = policy.publicSources.map(({ id, name }) => `${id}\u0000${name}`);
  return (await sha256Hex(JSON.stringify(publicRows))).slice(0, 24);
}

export async function syncRoutes(request: Request, env: Env, pathname: string): Promise<Response | null> {
  if (pathname !== "/api/sync") return null;
  requireMethod(request, ["GET", "POST"]);
  const auth = await requireAuth(request, env);
  const uid = auth.user.id;
  const query = new URL(request.url).searchParams;
  // A different tab may have logged into another account since this tab loaded.
  // The supplied uid is a guard only. All DB access uses the session identity.
  if (query.get("uid") !== uid) throw new HttpError(409, "account_changed", "账号已切换，请刷新页面");
  if (request.method === "GET") {
    const after = Number(query.get("after"));
    if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, "bad_cursor", "同步位置无效");
    const policy = await loadRestrictedVodSources(env.DB);
    const fingerprint = await policyFingerprint(policy);
    const rows: VisibleSyncRow[] = [];
    let scannedAfter = after;
    let filteredHidden = false;
    while (rows.length < SYNC_PAGE_SIZE) {
      const page = await env.DB.prepare(
        "SELECT rev,kind,item_id AS id,stamp,payload FROM account_items WHERE user_id=? AND rev>? ORDER BY rev LIMIT 100",
      ).bind(uid, scannedAfter).all<SyncRow>();
      const batch = page.results ?? [];
      if (!batch.length) break;
      for (const raw of batch) {
        scannedAfter = Number(raw.rev);
        const outcome = classifyRow(raw, policy);
        if (outcome.kind === "hidden") {
          filteredHidden = true;
          continue;
        }
        if (outcome.kind === "corrupt") continue;
        rows.push(outcome.row);
        if (rows.length === SYNC_PAGE_SIZE) break;
      }
      if (rows.length === SYNC_PAGE_SIZE || batch.length < SYNC_PAGE_SIZE) break;
    }
    // 内部可跨多个底层页跳过旧污染行，但对外仍以 rev 为唯一游标；
    // 满 100 条时保守返回 more=true，客户端继续从 cursor 拉取。
    // reset 只是不含 ID/名称/数量的通用布尔标记：客户端据此清空旧点播缓存并重拉。
    return json({
      uid,
      rows,
      more: rows.length === SYNC_PAGE_SIZE,
      now: Date.now(),
      policy: fingerprint,
      cursor: scannedAfter,
      ...(filteredHidden ? { reset: true } : {}),
    });
  }

  await requireCsrf(request, auth);
  const edits = await readJson<Edit[]>(request, 60000);
  if (!Array.isArray(edits) || !edits.length || edits.length > 40 || !edits.every(valid)) {
    throw new HttpError(400, "invalid_sync", "同步数据无效或过大");
  }

  const policy = await loadRestrictedVodSources(env.DB);
  const deleteProtected: boolean[] = edits.map((change) => {
    if (!isVodKind(change.kind)) return false;
    const referencesUnavailable = isRestrictedVodIdentifier(change.id, policy) ||
      (change.value !== null && containsRestrictedVodData(change.value, policy));
    if (!referencesUnavailable) return false;
    // Null tombstones only delete an old restricted/unknown row. They are
    // accepted (so the client clears its dirty queue) and never write content.
    if (change.value === null) return true;
    // Restricted, private-only, deleted and never-existing source ids take the
    // exact same path: identical status/body, no row written, no existence leak.
    throw new HttpError(403, "private_sync_forbidden", "同步内容包含不可用的点播来源，已拒绝整批写入");
  });

  // The leading 0 means a one-time legacy import. It may never overwrite
  // an existing item, including an earlier import or a deletion.
  const upsert = env.DB.prepare(`
    INSERT INTO account_items (user_id,kind,item_id,stamp,payload) VALUES (?,?,?,?,?)
    ON CONFLICT (user_id,kind,item_id) DO UPDATE SET
      rev=excluded.rev, stamp=excluded.stamp, payload=excluded.payload
    WHERE excluded.stamp >= '1' AND excluded.stamp > account_items.stamp`);
  const remove = env.DB.prepare(
    "DELETE FROM account_items WHERE user_id=? AND kind=? AND item_id=?",
  );
  const results = await env.DB.batch(edits.map(({kind,id,stamp,value}, index) =>
    deleteProtected[index]
      ? remove.bind(uid, kind, id)
      : upsert.bind(uid, kind, id, stamp, value === null ? null : JSON.stringify(value))));
  return json({
    uid,
    accepted: results.map((r, index) =>
      deleteProtected[index] ? true : Number(r.meta?.changes ?? 0) > 0),
  });
}
