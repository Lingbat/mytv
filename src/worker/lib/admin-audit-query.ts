import { HttpError } from "./http";

export type AuditCategory = "admin" | "user" | "playback";

export interface AuditQuery {
  category: AuditCategory | null;
  q: string;
  fromMs: number | null;
  toExclusiveMs: number | null;
  offset: number;
  limit: number;
}

export interface AuditWhere {
  sql: string;
  params: unknown[];
}

const ACTION_NAMES: Record<string, string> = {
  'auth.login': '登录成功',
  'playback.live': '直播开始播放（客户端上报）',
  'playback.vod': '点播开始播放（客户端上报）',
  'playback.hpp': 'HPP 开始播放（客户端上报）',
  'playback.hghub': 'HGhub 开始播放（客户端上报）',
  'auth.setup': '初始化管理员',
  'auth.logout': '退出登录',
  'user.create': '创建用户',
  'user.disable': '禁用用户',
  'user.enable': '启用用户',
  'user.role': '调整角色',
  'user.reset_password': '重置密码',
  'source.create': '新增直播源',
  'source.update': '更新直播源',
  'source.refresh': '刷新直播源',
  'source.content': '更新源内容',
  'source.default': '切换默认源',
  'settings.update': '更新设置',
};

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_QUERY_LENGTH = 120;
const MAX_UNIX_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1000) - 1;
const PLAYBACK_ACTION_FILTER = `(
  a.action IN ('playback.live', 'playback.vod', 'playback.hpp', 'playback.hghub')
  OR a.action LIKE 'playback.live.%'
  OR a.action LIKE 'playback.vod.%'
  OR a.action LIKE 'playback.hpp.%'
  OR a.action LIKE 'playback.hghub.%'
)`;
const USER_AUTH_ACTION_FILTER = "a.action IN ('auth.login', 'auth.logout')";

function readIntegerParam(
  params: URLSearchParams,
  name: string,
  fallback: number | null,
  maximum = Number.MAX_SAFE_INTEGER,
): number | null {
  const raw = params.get(name);
  if (raw === null || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new HttpError(400, `invalid_${name}`, `${name} 必须为非负整数`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    throw new HttpError(400, `invalid_${name}`, `${name} 超出有效范围`);
  }
  return parsed;
}

export function readAuditQuery(url: URL): AuditQuery {
  const params = url.searchParams;
  const rawCategory = params.get("category")?.trim() ?? "";
  if (rawCategory && !["admin", "user", "playback"].includes(rawCategory)) {
    throw new HttpError(400, "invalid_category", "category 不受支持");
  }

  const q = (params.get("q") ?? "").trim();
  if (q.length > MAX_QUERY_LENGTH) {
    throw new HttpError(400, "invalid_q", `q 最多支持 ${MAX_QUERY_LENGTH} 个字符`);
  }

  const fromSeconds = readIntegerParam(params, "from", null, MAX_UNIX_SECONDS);
  const toSeconds = readIntegerParam(params, "to", null, MAX_UNIX_SECONDS);
  if (fromSeconds !== null && toSeconds !== null && fromSeconds > toSeconds) {
    throw new HttpError(400, "invalid_range", "from 不能晚于 to");
  }

  const offset = readIntegerParam(params, "offset", 0)!;
  const requestedLimit = readIntegerParam(params, "limit", DEFAULT_LIMIT)!;

  return {
    category: rawCategory ? (rawCategory as AuditCategory) : null,
    q,
    fromMs: fromSeconds === null ? null : fromSeconds * 1000,
    toExclusiveMs: toSeconds === null ? null : (toSeconds + 1) * 1000,
    offset,
    limit: Math.min(MAX_LIMIT, Math.max(1, requestedLimit)),
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export function buildAuditWhere(query: AuditQuery): AuditWhere {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (query.category === "playback") {
    conditions.push(PLAYBACK_ACTION_FILTER);
  } else if (query.category === "admin") {
    conditions.push(
      `(a.action = 'auth.setup' OR (NOT ${PLAYBACK_ACTION_FILTER} AND NOT ${USER_AUTH_ACTION_FILTER} AND actor.role = 'admin'))`,
    );
  } else if (query.category === "user") {
    conditions.push(
      `(${USER_AUTH_ACTION_FILTER} OR (NOT ${PLAYBACK_ACTION_FILTER} AND a.action <> 'auth.setup' AND (actor.role IS NULL OR actor.role <> 'admin')))`
    );
  }

  if (query.fromMs !== null) {
    conditions.push("a.created_at >= ?");
    params.push(query.fromMs);
  }
  if (query.toExclusiveMs !== null) {
    conditions.push("a.created_at < ?");
    params.push(query.toExclusiveMs);
  }
  if (query.q) {
    conditions.push(
      "(actor.username LIKE ? ESCAPE '\\' COLLATE NOCASE OR target.username LIKE ? ESCAPE '\\' COLLATE NOCASE OR a.action LIKE ? ESCAPE '\\' COLLATE NOCASE)",
    );
    const search = `%${escapeLike(query.q)}%`;
    params.push(search, search, search);
    const actions = Object.keys(ACTION_NAMES).filter(code => ACTION_NAMES[code].includes(query.q));
    if (actions.length) {
      const match = conditions.pop();
      conditions.push(`(${match} OR a.action IN (${actions.map(() => "?").join(",")}))`);
      params.push(...actions);
    }
  }

  return {
    sql: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "",
    params,
  };
}
