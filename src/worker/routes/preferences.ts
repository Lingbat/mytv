import type { Env } from "../env";
import { HttpError, json, readJson, requireMethod } from "../lib/http";
import { requireAuth, requireCsrf } from "../lib/session";
import {
  loadRestrictedVodSources,
  type PublicVodSource,
  type RestrictedVodSources,
} from "../lib/ai";

/**
 * 全局播放源记忆（与账号无关，跨账号/设备共用；D1 为唯一 source of truth）。
 *
 *   GET  /api/preferences          （登录）→ { live: { [key]: number }, vod: { [key]: sourceLabel } }
 *   POST /api/preferences          （登录 + CSRF）body { kind, key, value } → { ok: true }
 *
 * kind 只能是 "live" | "vod"。
 *   live: key 非空（≤400 字符、无控制字符），value 为 0..255 的整数（JSON number）；
 *   vod:  key 同上，value 为公开点播来源的稳定 sourceId 或兼容的显示名称；
 *         服务端只在“当前公开来源白名单”内解析并持久化稳定 sourceId，
 *         显示名仅用于 GET 响应展示。受限、私密、删除或从未存在的来源统一
 *         返回同一个 403 且不落库，不能借状态码/响应差异探测来源存在性。
 * key 不做 trim/规范化：调用方用稳定的 group::title / titleKey 原样读写。
 * 非法 body → 400；超过 4 KiB → readJson 的 413；未登录 → 401；CSRF 不匹配 → 403；
 * 其它方法 → 405。POST 只有一次原子 UPSERT，任何校验失败都不会改动旧值。
 * 表只有全局偏好，不返回任何账号/用户数据。
 */

export const PREFERENCES_PATH = "/api/preferences";
export const PREFERENCES_BODY_LIMIT = 4096;
export const PREFERENCES_KEY_MAX_CHARS = 400;
export const PREFERENCES_VOD_VALUE_MAX_CHARS = 120;
export const PREFERENCES_LIVE_VALUE_MAX = 255;

export type PreferenceKind = "live" | "vod";
export type PreferenceInput =
  | { kind: "live"; key: string; value: number }
  | { kind: "vod"; key: string; value: string };
export type PreferenceSnapshot = {
  live: Record<string, number>;
  vod: Record<string, string>;
};

// C0/C1 控制字符。key 与 vod 的片源名称都不应包含它们。
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** 按 Unicode 码点计数，与 SQLite length(TEXT) 的“字符”口径一致。 */
function charCount(value: string): number {
  return Array.from(value).length;
}

export function isValidPreferenceKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    charCount(value) <= PREFERENCES_KEY_MAX_CHARS &&
    !CONTROL_CHARS.test(value)
  );
}

export function isValidPreferenceValue(kind: PreferenceKind, value: unknown): value is number | string {
  if (kind === "live") {
    return (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= PREFERENCES_LIVE_VALUE_MAX
    );
  }
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    charCount(value) <= PREFERENCES_VOD_VALUE_MAX_CHARS &&
    !CONTROL_CHARS.test(value)
  );
}

/** 纯校验：合法时返回规范化后的写入值，非法返回 null。 */
export function validatePreference(input: unknown): PreferenceInput | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { kind, key, value } = input as Record<string, unknown>;
  if (kind !== "live" && kind !== "vod") return null;
  if (!isValidPreferenceKey(key)) return null;
  if (!isValidPreferenceValue(kind, value)) return null;
  return kind === "live"
    ? { kind, key, value: value as number }
    : { kind, key, value: value as string };
}

function defineOwn<T extends object>(target: T, key: string, value: number | string): void {
  // 用 defineProperty 避免 "__proto__" 之类的合法 key 改到对象原型。
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

/**
 * Resolve a VOD preference value to a currently public source. The value may
 * be a stable sourceId (`iq`, `xe`) from new clients or a legacy display name
 * (`爱奇资源`, `普通动态`). Only entries in the public allowlist resolve:
 * restricted/private/removed/unknown sources all return null, so callers can
 * treat them identically. Names are matched against public sources only, so a
 * private source sharing a public source's name cannot hide/misroute the
 * public source.
 */
export function resolvePublicVodSource(
  policy: RestrictedVodSources,
  value: unknown,
): PublicVodSource | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const byId = policy.publicSources.find((source) => source.id === trimmed);
  if (byId) return byId;
  const byName = policy.publicSources.find((source) => source.name === trimmed);
  return byName ?? null;
}

/** 把 D1 行（live 的 value 是十进制字符串）整理成稳定的 GET 响应契约。 */
export function formatPreferences(
  rows: ReadonlyArray<{ kind: string; key: string; value: string | number }>,
  policy?: RestrictedVodSources,
): PreferenceSnapshot {
  const live: Record<string, number> = {};
  const vod: Record<string, string> = {};
  for (const row of rows) {
    if (!row || !isValidPreferenceKey(row.key)) continue;
    if (row.kind === "live") {
      let index: number;
      if (typeof row.value === "number") index = row.value;
      else if (typeof row.value === "string" && /^(0|[1-9]\d{0,2})$/.test(row.value)) index = Number(row.value);
      else continue;
      if (!Number.isInteger(index) || index < 0 || index > PREFERENCES_LIVE_VALUE_MAX) continue;
      defineOwn(live, row.key, index);
    } else if (row.kind === "vod") {
      if (!isValidPreferenceValue("vod", row.value)) continue;
      if (policy) {
        const resolved = resolvePublicVodSource(policy, row.value);
        if (!resolved) continue;
        defineOwn(vod, row.key, resolved.name);
      } else {
        defineOwn(vod, row.key, row.value as string);
      }
    }
  }
  return { live, vod };
}

export async function preferencesRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  if (pathname !== PREFERENCES_PATH) return null;
  requireMethod(request, ["GET", "POST"]);
  const auth = await requireAuth(request, env);

  if (request.method === "GET") {
    const page = await env.DB.prepare(
      "SELECT kind, target_key AS key, value FROM source_preferences ORDER BY kind, target_key",
    ).all<{ kind: string; key: string; value: string }>();
    const policy = await loadRestrictedVodSources(env.DB);
    return json(formatPreferences(page.results, policy));
  }

  await requireCsrf(request, auth);
  const body = await readJson<unknown>(request, PREFERENCES_BODY_LIMIT);
  const input = validatePreference(body);
  if (!input) throw new HttpError(400, "invalid_preference", "播放源偏好无效");

  let storedValue: string;
  if (input.kind === "vod") {
    const policy = await loadRestrictedVodSources(env.DB);
    const resolved = resolvePublicVodSource(policy, input.value);
    if (!resolved) {
      // 固定文案不包含来源 ID 或名称；受限与不存在来源返回完全一致的响应。
      throw new HttpError(403, "private_preference_forbidden", "不能将受限点播来源保存为普通偏好");
    }
    storedValue = resolved.id;
  } else {
    storedValue = String(input.value);
  }

  // 校验全部通过后才写入；单条 UPSERT 原子替换旧值。
  await env.DB.prepare(
    `INSERT INTO source_preferences (kind, target_key, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (kind, target_key) DO UPDATE SET
       value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(input.kind, input.key, storedValue, Date.now())
    .run();
  return json({ ok: true });
}
