import { providers } from "./vod-builtins";
import type { Env } from "../env";
import { HttpError } from "./http";
import { validateSourceUrl } from "./safe-fetch";

export const SOURCE_RATINGS = ["general", "mixed", "adult", "unknown"] as const;
export type SourceRating = (typeof SOURCE_RATINGS)[number];
export type VodRating = SourceRating;

export interface DynamicSource {
  id: string;
  name: string;
  url: string;
  mediaHost: string;
  rating: SourceRating;
  enabled: boolean;
  /** True only for adult/mixed sources opted into the PIN section. */
  privateEnabled: boolean;
}

export interface DynamicSourceInput {
  name: string;
  url: string;
  mediaHost: string;
  rating: SourceRating;
}

export interface VodSourcePatch {
  rating?: SourceRating;
  enabled?: boolean;
  privateEnabled?: boolean;
}

export const MAX_DYNAMIC_SOURCES = 20;

/** Built-in MacCMS endpoints. Custom sources may not duplicate these. */
const BUILTIN_VOD_ENDPOINTS = Object.values(providers).map(source => source.base);

const PUBLIC_SUFFIXES = new Set([
  "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
  "co.uk", "org.uk", "ac.uk", "gov.uk",
  "com.au", "net.au", "org.au",
  "co.jp", "ne.jp", "or.jp",
  "com.br", "com.tw", "com.hk", "com.sg",
]);
const MAC_CMS_PATH = /\/provide\/vod(?:\/at\/(?:json|xml))?\/?$/i;
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const DNS_NAME = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function invalid(message: string, code = "invalid_vod_source"): HttpError {
  return new HttpError(400, code, message);
}

function isRating(value: unknown): value is SourceRating {
  return typeof value === "string" && (SOURCE_RATINGS as readonly string[]).includes(value);
}

function missingTable(error: unknown): boolean {
  return /no such table:[\s\S]*\bvod_sources\b/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

function missingPrivateTable(error: unknown): boolean {
  return /no such table:[\s\S]*\bprivate_vod_sources\b/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

async function privateSourceState(env: Env): Promise<{ available: boolean; ids: Set<string> }> {
  try {
    const result = await env.DB.prepare(
      "SELECT source_id FROM private_vod_sources",
    ).all<{ source_id: string }>();
    return {
      available: true,
      ids: new Set(
        (result.results ?? [])
          .map(row => row.source_id)
          .filter((value): value is string => typeof value === "string" && /^[xyz][a-z]$/.test(value)),
      ),
    };
  } catch (error) {
    // Migration 0009 owns this table. Older databases behave as having no
    // private sources until the migration is applied.
    if (missingPrivateTable(error)) return { available: false, ids: new Set() };
    throw error;
  }
}

async function privateSourceIds(env: Env): Promise<Set<string>> {
  return (await privateSourceState(env)).ids;
}

export function normalizeVodSourceName(value: unknown): string {
  if (typeof value !== "string") {
    throw invalid("点播源名称不能为空", "invalid_vod_source_name");
  }
  const name = value.trim();
  if (!name || [...name].length > 80 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw invalid("点播源名称需为 1–80 个可显示字符", "invalid_vod_source_name");
  }
  return name;
}

export function normalizeRating(value: unknown, fallback?: SourceRating): SourceRating {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!isRating(value)) {
    throw invalid("分级必须为 general、mixed、adult 或 unknown", "invalid_rating");
  }
  return value;
}

/**
 * Validate and canonicalize a MacCMS JSON/XML base endpoint. Admin input cannot
 * smuggle queries, fragments, credentials, alternate ports or arbitrary paths.
 * XML is accepted only through the explicit /at/xml/ path form.
 */
export function normalizeCatalogUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw invalid("请填写 MacCMS JSON 或 XML 点播接口地址", "invalid_vod_source_url");
  }
  const raw = value.trim();
  if (raw.length > 4096 || /[\u0000-\u0020\u007f-\u009f?#\\]/.test(raw)) {
    throw invalid("请填写不含查询参数或片段的 MacCMS 基础接口", "invalid_vod_source_url");
  }
  let parsed: URL;
  try {
    parsed = validateSourceUrl(raw);
  } catch (error) {
    if (error instanceof HttpError) throw new HttpError(400, "invalid_vod_source_url", error.message);
    throw invalid("点播源接口地址无效", "invalid_vod_source_url");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw invalid("点播源接口只接受不含凭据的 HTTPS 地址", "invalid_vod_source_url");
  }
  if (parsed.port) {
    throw invalid("点播源接口只接受 HTTPS 默认端口", "invalid_vod_source_url");
  }
  if (!MAC_CMS_PATH.test(parsed.pathname)) {
    throw invalid("请填写以 MacCMS /provide/vod/ 或显式 /at/xml/、/at/json/ 结尾的基础接口", "invalid_vod_source_url");
  }
  if (parsed.hostname.endsWith(".")) parsed.hostname = parsed.hostname.replace(/\.$/, "");
  if (!parsed.pathname.endsWith("/")) parsed.pathname += "/";
  parsed.hash = "";
  return parsed.href;
}

/** Validate one exact public media hostname, allowing a trailing dot and :443. */
export function normalizeCandidate(input: unknown): { url: string; mediaHost: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "invalid_body", "请求内容格式错误");
  }
  const candidate = input as { url?: unknown; mediaHost?: unknown };
  const url = normalizeCatalogUrl(candidate.url);
  if (typeof candidate.mediaHost !== "string" || !candidate.mediaHost.trim()) {
    throw invalid("请填写媒体主机白名单", "invalid_vod_media_host");
  }
  const rawHost = candidate.mediaHost.trim().toLowerCase();
  if (rawHost.length > 260 || rawHost.endsWith(":") || /[\s/@?#\\*,[\]]/.test(rawHost)) {
    throw invalid("媒体主机只填写一个精确域名或公网 IPv4", "invalid_vod_media_host");
  }
  let parsedHost: URL;
  try {
    parsedHost = new URL(`https://${rawHost}`);
  } catch {
    throw invalid("媒体主机格式无效", "invalid_vod_media_host");
  }
  if (parsedHost.port || parsedHost.pathname !== "/" || parsedHost.search || parsedHost.hash ||
      parsedHost.username || parsedHost.password) {
    throw invalid("媒体主机只填写域名，不带路径或非默认端口", "invalid_vod_media_host");
  }
  let host = parsedHost.hostname.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host || host.endsWith(".") || host.includes(":") || host.includes("[")) {
    throw invalid("媒体主机格式无效", "invalid_vod_media_host");
  }
  if (IPV4.test(host)) {
    let checked: URL;
    try {
      checked = validateSourceUrl(`https://${host}/`);
    } catch {
      throw invalid("媒体主机不能指向本机、内网或保留地址", "invalid_vod_media_host");
    }
    if (checked.hostname !== host) throw invalid("媒体主机格式无效", "invalid_vod_media_host");
    return { url, mediaHost: host };
  }
  if (PUBLIC_SUFFIXES.has(host) || !DNS_NAME.test(host) || host.split(".").some(label => label.length > 63)) {
    throw invalid("媒体主机需填写具体的公网域名", "invalid_vod_media_host");
  }
  try {
    const checked = validateSourceUrl(`https://${host}/`);
    if (checked.hostname.toLowerCase() !== host) throw new Error("host mismatch");
  } catch {
    throw invalid("媒体主机不能指向本机、内网或保留地址", "invalid_vod_media_host");
  }
  return { url, mediaHost: host };
}

/** Playback whitelist is exact; subdomains require their own explicit approval. */
export function hostAllowedByMediaHost(hostname: string, mediaHost: string): boolean {
  return hostname.toLowerCase() === mediaHost.toLowerCase();
}

export function catalogUrlKey(raw: string): string {
  const url = new URL(raw);
  url.hash = "";
  url.search = "";
  if (url.hostname.endsWith(".")) url.hostname = url.hostname.replace(/\.$/, "");
  return (url.origin + url.pathname.replace(/\/+$/, "").replace(/\/at\/(?:json|xml)$/i, "")).toLowerCase();
}

const BUILTIN_KEYS = new Set(BUILTIN_VOD_ENDPOINTS.map(url => catalogUrlKey(url)));

type DynamicRow = {
  id: string;
  name: string;
  url: string;
  media_host: string;
  rating: string;
  enabled: number;
};

function toDynamic(row: DynamicRow, privateEnabled = false): DynamicSource {
  const rating = isRating(row.rating) ? row.rating : "unknown";
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    mediaHost: row.media_host,
    rating,
    enabled: Number(row.enabled) === 1 && rating === "general",
    privateEnabled: Boolean(privateEnabled) && (rating === "adult" || rating === "mixed"),
  };
}

/** Old databases without migration 0008 behave as an empty custom registry. */
export async function listDynamic(env: Env): Promise<DynamicSource[]> {
  try {
    const result = await env.DB.prepare(
      `SELECT id, name, url, media_host, rating, enabled
       FROM vod_sources ORDER BY created_at ASC, id ASC`,
    ).all<DynamicRow>();
    if (!result.results?.length) return [];
    const privateIds = await privateSourceIds(env);
    return result.results.map(row => toDynamic(row, privateIds.has(row.id)));
  } catch (error) {
    if (missingTable(error)) return [];
    throw error;
  }
}

export async function getDynamic(env: Env, id: string): Promise<DynamicSource | null> {
  if (!/^[xyz][a-z]$/.test(id)) return null;
  try {
    const row = await env.DB.prepare(
      `SELECT id, name, url, media_host, rating, enabled
       FROM vod_sources WHERE id = ? LIMIT 1`,
    ).bind(id).first<DynamicRow>();
    if (!row) return null;
    const privateIds = await privateSourceIds(env);
    return toDynamic(row, privateIds.has(id));
  } catch (error) {
    if (missingTable(error)) return null;
    throw error;
  }
}

export async function createDynamic(env: Env, input: DynamicSourceInput): Promise<DynamicSource> {
  const existing = await listDynamic(env);
  if (existing.length >= MAX_DYNAMIC_SOURCES) {
    throw new HttpError(409, "vod_source_limit", `最多添加 ${MAX_DYNAMIC_SOURCES} 个自定义点播源`);
  }
  let key: string;
  try {
    key = catalogUrlKey(input.url);
  } catch {
    throw invalid("点播源接口地址无效", "invalid_vod_source_url");
  }
  if (BUILTIN_KEYS.has(key) || existing.some(source => {
    try { return catalogUrlKey(source.url) === key; } catch { return false; }
  })) {
    throw new HttpError(409, "vod_source_duplicate", "该点播源地址已存在（包含内置源）");
  }

  const used = new Set(existing.map(source => source.id));
  const ids: string[] = [];
  for (const first of ["x", "y", "z"]) {
    for (let code = 97; code <= 122; code++) ids.push(first + String.fromCharCode(code));
  }
  const now = Date.now();
  for (const id of ids) {
    if (used.has(id)) continue;
    try {
      const result = await env.DB.prepare(
        `INSERT INTO vod_sources
           (id, name, url, media_host, rating, enabled, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, 0, ?, ?
         WHERE (SELECT COUNT(*) FROM vod_sources) < ?`,
      ).bind(
        id,
        input.name,
        input.url,
        input.mediaHost,
        input.rating,
        now,
        now,
        MAX_DYNAMIC_SOURCES,
      ).run();
      if ((result.meta.changes ?? 0) === 0) {
        throw new HttpError(409, "vod_source_limit", `最多添加 ${MAX_DYNAMIC_SOURCES} 个自定义点播源`);
      }
      return {
        id,
        name: input.name,
        url: input.url,
        mediaHost: input.mediaHost,
        rating: input.rating,
        enabled: false,
        privateEnabled: false,
      };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (missingTable(error)) {
        throw new HttpError(503, "vod_registry_unavailable", "点播源数据表尚未迁移，请先完成数据库升级");
      }
      if (/unique/i.test(error instanceof Error ? error.message : String(error))) {
        const current = await listDynamic(env);
        if (current.some(source => source.id === id)) continue;
        throw new HttpError(409, "vod_source_duplicate", "该点播源地址已存在（包含内置源）");
      }
      throw error;
    }
  }
  throw new HttpError(409, "vod_source_limit", `最多添加 ${MAX_DYNAMIC_SOURCES} 个自定义点播源`);
}

export async function patchDynamic(
  env: Env,
  id: string,
  patch: VodSourcePatch,
): Promise<DynamicSource> {
  const current = await getDynamic(env, id);
  if (!current) throw new HttpError(404, "vod_source_not_found", "点播源不存在");
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    throw invalid("enabled 必须为布尔值", "invalid_enabled");
  }
  if (patch.privateEnabled !== undefined && typeof patch.privateEnabled !== "boolean") {
    throw invalid("privateEnabled 必须为布尔值", "invalid_private_enabled");
  }
  const rating = patch.rating === undefined
    ? current.rating
    : normalizeRating(patch.rating);
  const ratingChanged = rating !== current.rating;
  if (patch.enabled === true && rating !== "general") {
    throw invalid("非普通分级来源不能通过普通启用开关开放", "vod_source_not_general");
  }
  const privateAllowed = rating === "adult" || rating === "mixed";
  if (patch.privateEnabled === true && !privateAllowed) {
    throw invalid("只有 adult 或 mixed 分级来源可以加入隐私专区", "vod_source_not_private");
  }
  const enabled = rating === "general"
    ? (patch.enabled === undefined ? current.enabled : patch.enabled)
    : false;
  // Any rating change clears the previous opt-in unless the same request
  // explicitly opts the new restricted rating back in.
  const privateEnabled = patch.privateEnabled !== undefined
    ? patch.privateEnabled && privateAllowed
    : ratingChanged ? false : current.privateEnabled === true;
  const privateState = await privateSourceState(env);
  if (privateEnabled && !privateState.available) {
    throw new HttpError(503, "vod_registry_unavailable", "隐私专区数据表尚未迁移，请先完成数据库升级");
  }

  const now = Date.now();
  const oldEnabled = current.enabled ? 1 : 0;
  const newEnabled = enabled ? 1 : 0;
  const update = env.DB.prepare(
    `UPDATE vod_sources
     SET rating = ?, enabled = ?, updated_at = ?
     WHERE id = ? AND rating = ? AND enabled = ?`,
  ).bind(rating, newEnabled, now, id, current.rating, oldEnabled);

  let results: D1Result<unknown>[];
  try {
    if (!privateState.available) {
      // Legacy DB without 0009: only vod_sources exists, so the conditional
      // single UPDATE is already atomic.
      results = [await update.run()];
    } else if (privateEnabled) {
      // Enabling: first move the row into the restricted state, then only mark
      // it private if the optimistic UPDATE produced exactly this row state.
      const mark = env.DB.prepare(
        `INSERT OR IGNORE INTO private_vod_sources (source_id)
         SELECT ? WHERE EXISTS (
           SELECT 1 FROM vod_sources
            WHERE id = ? AND rating = ? AND enabled = ? AND updated_at = ?
         )`,
      ).bind(id, id, rating, newEnabled, now);
      results = await env.DB.batch([update, mark]);
      if (Number(results[0]?.meta?.changes ?? 0) === 0) {
        throw new HttpError(409, "vod_source_changed", "来源状态已改变，请刷新后再操作");
      }
    } else {
      // Revoking / changing away / disabling: revoke the private marker FIRST,
      // then switch the source row. In D1 batch both statements are one atomic
      // transaction; if a caller/mock applies them sequentially a failure can
      // only fail closed (no private marker, no newly public row).
      const revoke = env.DB.prepare(
        `DELETE FROM private_vod_sources
          WHERE source_id = ?
            AND EXISTS (
              SELECT 1 FROM vod_sources
               WHERE id = ? AND rating = ? AND enabled = ?
            )`,
      ).bind(id, id, current.rating, oldEnabled);
      results = await env.DB.batch([revoke, update]);
      if (Number(results[1]?.meta?.changes ?? 0) === 0) {
        throw new HttpError(409, "vod_source_changed", "来源状态已改变，请刷新后再操作");
      }
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (missingPrivateTable(error)) {
      if (privateEnabled) {
        throw new HttpError(503, "vod_registry_unavailable", "隐私专区数据表尚未迁移，请先完成数据库升级");
      }
      // The legacy fallback above normally prevents this; keep a single
      // atomic UPDATE for a table that vanished between the probe and batch.
      const fallback = await update.run();
      if (Number(fallback.meta?.changes ?? 0) === 0) {
        throw new HttpError(409, "vod_source_changed", "来源状态已改变，请刷新后再操作");
      }
      results = [fallback];
    } else {
      throw error;
    }
  }

  return {
    id: current.id,
    name: current.name,
    url: current.url,
    mediaHost: current.mediaHost,
    rating,
    enabled,
    privateEnabled,
  };
}
