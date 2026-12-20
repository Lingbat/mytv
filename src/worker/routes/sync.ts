import type { Env } from "../env";
import { HttpError, json, readJson, requireMethod } from "../lib/http";
import { requireAuth, requireCsrf } from "../lib/session";

type Edit = {
  kind: string;
  id: string;
  stamp: string;
  value: Record<string, unknown> | null;
};

function valid(change: Edit): boolean {
  if (!change || typeof change.kind !== "string" || !/^[A-Za-z][\w-]{0,31}$/.test(change.kind) ||
      typeof change.id !== "string" || !change.id || change.id.length > 512 || change.id.includes("\0") ||
      typeof change.stamp !== "string" || !/^[01]\d{13}:[a-f0-9]{32}$/.test(change.stamp) ||
      Number(change.stamp.slice(1, 14)) > Date.now() + 300000) return false;
  const v = change.value;
  return v === null || (typeof v === "object" && !Array.isArray(v) && v.id === change.id &&
    new TextEncoder().encode(JSON.stringify(v)).length <= 8192);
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
    const page = await env.DB.prepare(
      "SELECT rev,kind,item_id AS id,stamp,payload FROM account_items WHERE user_id=? AND rev>? ORDER BY rev LIMIT 100"
    ).bind(uid, after).all<{rev:number; kind:string; id:string; stamp:string; payload:string|null}>();
    const rows = page.results.map(({payload, ...fields}) => ({
      ...fields, value: payload === null ? null : JSON.parse(payload),
    }));
    return json({uid, rows, more: rows.length === 100, now: Date.now()});
  }

  await requireCsrf(request, auth);
  const edits = await readJson<Edit[]>(request, 60000);
  if (!Array.isArray(edits) || !edits.length || edits.length > 40 || !edits.every(valid)) {
    throw new HttpError(400, "invalid_sync", "同步数据无效或过大");
  }

  // The leading 0 means a one-time legacy import. It may never overwrite
  // an existing item, including an earlier import or a deletion.
  const upsert = env.DB.prepare(`
    INSERT INTO account_items (user_id,kind,item_id,stamp,payload) VALUES (?,?,?,?,?)
    ON CONFLICT (user_id,kind,item_id) DO UPDATE SET
      rev=excluded.rev, stamp=excluded.stamp, payload=excluded.payload
    WHERE excluded.stamp >= '1' AND excluded.stamp > account_items.stamp`);
  const results = await env.DB.batch(edits.map(({kind,id,stamp,value}) =>
    upsert.bind(uid,kind,id,stamp,value === null ? null : JSON.stringify(value))));
  return json({ uid, accepted: results.map(r => r.meta.changes > 0) });
}
