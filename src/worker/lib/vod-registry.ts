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
const MAC_CMS_PATH = /\/provide\/vod(?:\/at\/json)?\/?$/;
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
 * Validate and canonicalize a MacCMS JSON base endpoint. Admin input cannot
 * smuggle queries, fragments, credentials, alternate ports or XML paths.
 */
export function normalizeCatalogUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw invalid("请填写 MacCMS JSON 点播接口地址", "invalid_vod_source_url");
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
    throw invalid("请填写以 MacCMS /provide/vod/ 结尾的 JSON 基础接口", "invalid_vod_source_url");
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
  return (url.origin + url.pathname.replace(/\/+$/, "").replace(/\/at\/json$/, "")).toLowerCase();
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

function toDynamic(row: DynamicRow): DynamicSource {
  const rating = isRating(row.rating) ? row.rating : "unknown";
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    mediaHost: row.media_host,
    rating,
    enabled: Number(row.enabled) === 1 && rating === "general",
  };
}

/** Old databases without migration 0008 behave as an empty custom registry. */
export async function listDynamic(env: Env): Promise<DynamicSource[]> {
  try {
    const result = await env.DB.prepare(
      `SELECT id, name, url, media_host, rating, enabled
       FROM vod_sources ORDER BY created_at ASC, id ASC`,
    ).all<DynamicRow>();
    return result.results.map(toDynamic);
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
    return row ? toDynamic(row) : null;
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
  const rating = patch.rating ?? current.rating;
  if (patch.enabled === true && rating !== "general") {
    throw invalid("非普通分级来源在 PIN 与隐私隔离完成前不能启用", "vod_source_not_general");
  }
  const enabled = rating === "general"
    ? (patch.enabled === undefined ? current.enabled : patch.enabled)
    : false;
  const result = await env.DB.prepare(
    `UPDATE vod_sources
     SET rating = ?, enabled = ?, updated_at = ?
     WHERE id = ? AND rating = ? AND enabled = ?`,
  ).bind(rating, enabled ? 1 : 0, Date.now(), id, current.rating, Number(current.enabled)).run();
  if (!result.meta.changes) {
    throw new HttpError(409, "vod_source_changed", "来源状态已改变，请刷新后再操作");
  }
  return { ...current, rating, enabled };
}
