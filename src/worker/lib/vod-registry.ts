import { providers } from "./vod-builtins";
import type { Env } from "../env";
import { HttpError } from "./http";
import { validateSourceUrl } from "./safe-fetch";
import { auditStatement } from "./audit";

export const SOURCE_RATINGS = ["general", "mixed", "adult", "unknown"] as const;
export type SourceRating = (typeof SOURCE_RATINGS)[number];
export type VodRating = SourceRating;
export const VOD_PLAYBACK_MODES = ["legacy-proxy", "strict-direct"] as const;
export type VodPlaybackMode = (typeof VOD_PLAYBACK_MODES)[number];

export interface DynamicSource {
  id: string;
  name: string;
  url: string;
  /** First exact media host, retained for older readers. */
  mediaHost: string;
  /** All exact media hosts for this source; mediaHost is always first. */
  mediaHosts: string[];
  rating: SourceRating;
  enabled: boolean;
  playbackMode: VodPlaybackMode;
  /** True only for adult/mixed sources opted into the PIN section. */
  privateEnabled: boolean;
}

export interface DynamicSourceInput {
  name: string;
  url: string;
  /** Legacy single-host input; mediaHosts takes precedence when supplied. */
  mediaHost?: string;
  mediaHosts?: readonly string[] | string;
  rating: SourceRating;
  playbackMode?: VodPlaybackMode;
  enabled?: boolean;
  /** Optional stable link to the subscription entry this source was imported from. */
  link?: {
    subscriptionId: string;
    entryKey: string;
    entryIndex: number;
  };
}

export interface DynamicSourceAudit {
  actorId: string | null;
  action: string;
  targetType: string | null;
  detail: (source: DynamicSource) => unknown;
}

export interface VodSourcePatch {
  rating?: SourceRating;
  enabled?: boolean;
  privateEnabled?: boolean;
}

export const MAX_DYNAMIC_SOURCES = 20;
export const MAX_MEDIA_HOSTS_PER_SOURCE = 4;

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

function isPlaybackMode(value: unknown): value is VodPlaybackMode {
  return typeof value === "string" && (VOD_PLAYBACK_MODES as readonly string[]).includes(value);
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

function missingPlaybackModeTable(error: unknown): boolean {
  return /no such table:[\s\S]*\bvod_source_playback_modes\b/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

function missingMediaHostsTable(error: unknown): boolean {
  return /no such table:[\s\S]*\bvod_source_media_hosts\b/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

function missingVodSourceLinksTable(error: unknown): boolean {
  return /no such table:[\s\S]*\bvod_source_links\b/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

async function vodSourceLinksAvailable(env: Env): Promise<boolean> {
  try {
    await env.DB.prepare("SELECT 1 AS present FROM vod_source_links LIMIT 1").all();
    return true;
  } catch (error) {
    // Migration 0022 owns this table. Linked imports fail closed instead of
    // silently creating a source that a refresh job cannot find.
    if (missingVodSourceLinksTable(error)) return false;
    throw error;
  }
}

async function playbackModeState(
  env: Env,
): Promise<{ available: boolean; modes: Map<string, VodPlaybackMode> }> {
  try {
    const result = await env.DB.prepare(
      "SELECT source_id, playback_mode FROM vod_source_playback_modes",
    ).all<{ source_id: string; playback_mode: string }>();
    const modes = new Map<string, VodPlaybackMode>();
    for (const row of result.results ?? []) {
      if (typeof row.source_id !== "string") continue;
      modes.set(
        row.source_id,
        row.playback_mode === "strict-direct" ? "strict-direct" : "legacy-proxy",
      );
    }
    return { available: true, modes };
  } catch (error) {
    // Migration 0020 owns this table. Databases that only loaded older
    // migrations keep the implicit legacy-proxy default.
    if (missingPlaybackModeTable(error)) return { available: false, modes: new Map() };
    throw error;
  }
}

async function mediaHostsState(
  env: Env,
): Promise<{ available: boolean; bySource: Map<string, string[]> }> {
  try {
    const result = await env.DB.prepare(
      `SELECT source_id, host
       FROM vod_source_media_hosts
       ORDER BY source_id ASC, created_at ASC, host ASC`,
    ).all<{ source_id: string; host: string }>();
    const bySource = new Map<string, string[]>();
    for (const row of result.results ?? []) {
      if (typeof row.source_id !== "string" || typeof row.host !== "string") continue;
      const hosts = bySource.get(row.source_id) ?? [];
      const host = row.host.trim().toLowerCase();
      if (host && hosts.length < MAX_MEDIA_HOSTS_PER_SOURCE && !hosts.includes(host)) {
        hosts.push(host);
        bySource.set(row.source_id, hosts);
      }
    }
    return { available: true, bySource };
  } catch (error) {
    // Migration 0021 owns this table. Older databases fall back to the
    // primary media_host column for a single-host source.
    if (missingMediaHostsTable(error)) return { available: false, bySource: new Map() };
    throw error;
  }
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
export function normalizeMediaHost(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw invalid("请填写媒体主机白名单", "invalid_vod_media_host");
  }
  const rawHost = value.trim().toLowerCase();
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
    return host;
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
  return host;
}

/** Validate 1–4 exact public media hostnames, dedupe in input order. */
export function normalizeMediaHosts(value: unknown): string[] {
  const values = typeof value === "string" ? [value] : value;
  if (!Array.isArray(values) || values.length < 1 || values.length > MAX_MEDIA_HOSTS_PER_SOURCE) {
    throw invalid(
      `媒体主机需填写 1–${MAX_MEDIA_HOSTS_PER_SOURCE} 个精确域名或公网 IPv4`,
      "invalid_vod_media_host",
    );
  }
  const hosts: string[] = [];
  for (const item of values) {
    const host = normalizeMediaHost(item);
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

/** Validate one canonical catalogue candidate with a legacy or multi-host whitelist. */
export function normalizeCandidate(input: unknown): {
  url: string;
  mediaHost: string;
  mediaHosts: string[];
} {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "invalid_body", "请求内容格式错误");
  }
  const candidate = input as { url?: unknown; mediaHost?: unknown; mediaHosts?: unknown };
  const url = normalizeCatalogUrl(candidate.url);
  const mediaHosts = normalizeMediaHosts(
    candidate.mediaHosts !== undefined ? candidate.mediaHosts : candidate.mediaHost,
  );
  return { url, mediaHost: mediaHosts[0], mediaHosts };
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

/** Return the built-in source ID whose canonical catalogue endpoint matches rawUrl. */
export function builtinSourceKeyForCatalogUrl(rawUrl: string): string | null {
  try {
    const key = catalogUrlKey(rawUrl);
    for (const [id, source] of Object.entries(providers)) {
      if (catalogUrlKey(source.base) === key) return id;
    }
    return null;
  } catch {
    return null;
  }
}

type DynamicRow = {
  id: string;
  name: string;
  url: string;
  media_host: string;
  rating: string;
  enabled: number;
};

function orderedMediaHosts(primary: unknown, stored: readonly unknown[] = []): string[] {
  const hosts: string[] = [];
  const add = (value: unknown) => {
    if (typeof value !== "string") return;
    const host = value.trim().toLowerCase();
    if (!host || hosts.includes(host)) return;
    hosts.push(host);
  };
  add(primary);
  for (const host of stored) {
    if (hosts.length >= MAX_MEDIA_HOSTS_PER_SOURCE) break;
    add(host);
  }
  return hosts;
}

function toDynamic(
  row: DynamicRow,
  privateEnabled = false,
  playbackMode: VodPlaybackMode = "legacy-proxy",
  storedHosts: readonly unknown[] = [],
): DynamicSource {
  const rating = isRating(row.rating) ? row.rating : "unknown";
  const mediaHosts = orderedMediaHosts(row.media_host, storedHosts);
  if (mediaHosts.length === 0) mediaHosts.push(row.media_host);
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    mediaHost: mediaHosts[0],
    mediaHosts,
    rating,
    enabled: Number(row.enabled) === 1 && rating === "general",
    playbackMode,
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
    const [privateIds, playback, hosts] = await Promise.all([
      privateSourceIds(env),
      playbackModeState(env),
      mediaHostsState(env),
    ]);
    return result.results.map(row => toDynamic(
      row,
      privateIds.has(row.id),
      playback.modes.get(row.id) ?? "legacy-proxy",
      hosts.bySource.get(row.id) ?? [],
    ));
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
    const [privateIds, playback, hosts] = await Promise.all([
      privateSourceIds(env),
      playbackModeState(env),
      mediaHostsState(env),
    ]);
    return toDynamic(
      row,
      privateIds.has(id),
      playback.modes.get(id) ?? "legacy-proxy",
      hosts.bySource.get(id) ?? [],
    );
  } catch (error) {
    if (missingTable(error)) return null;
    throw error;
  }
}

function normalizeSourceLink(
  link: NonNullable<DynamicSourceInput["link"]>,
): NonNullable<DynamicSourceInput["link"]> {
  if (!link || typeof link !== "object" || Array.isArray(link)) {
    throw invalid("来源关联信息格式错误", "invalid_vod_source_link");
  }
  const subscriptionId = typeof link.subscriptionId === "string" ? link.subscriptionId.trim() : "";
  if (!subscriptionId || subscriptionId.length > 100 || /[\u0000-\u001f\u007f]/.test(subscriptionId)) {
    throw invalid("订阅编号无效", "invalid_vod_source_link");
  }
  const entryKey = typeof link.entryKey === "string" ? link.entryKey.trim() : "";
  if (!entryKey || entryKey.length > 4096 || /[\u0000-\u001f\u007f]/.test(entryKey)) {
    throw invalid("订阅条目地址无效", "invalid_vod_source_link");
  }
  if (
    typeof link.entryIndex !== "number" ||
    !Number.isSafeInteger(link.entryIndex) ||
    link.entryIndex < -1
  ) {
    throw invalid("订阅条目序号无效", "invalid_vod_source_link");
  }
  return { subscriptionId, entryKey, entryIndex: link.entryIndex };
}

export async function createDynamic(
  env: Env,
  input: DynamicSourceInput,
  audit?: DynamicSourceAudit,
): Promise<DynamicSource> {
  const playbackMode = input.playbackMode ?? "legacy-proxy";
  if (!isPlaybackMode(playbackMode)) {
    throw invalid("播放模式必须为 legacy-proxy 或 strict-direct", "invalid_playback_mode");
  }
  const mediaHosts = normalizeMediaHosts(
    input.mediaHosts !== undefined ? input.mediaHosts : input.mediaHost,
  );
  const mediaHost = mediaHosts[0];
  if (playbackMode === "strict-direct" && input.rating !== "general") {
    throw invalid("浏览器直连来源仅支持 general 分级", "vod_source_not_general");
  }
  const enabled = input.enabled ?? false;
  if (typeof enabled !== "boolean") {
    throw invalid("enabled 必须为布尔值", "invalid_enabled");
  }
  if (enabled && input.rating !== "general") {
    throw invalid("非普通分级来源不能直接启用", "vod_source_not_general");
  }
  const link = input.link === undefined || input.link === null
    ? null
    : normalizeSourceLink(input.link);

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
  if (existing.some(source => {
    try { return catalogUrlKey(source.url) === key; } catch { return false; }
  })) {
    throw new HttpError(409, "vod_source_duplicate", "该点播源地址已存在（包含内置源）");
  }
  // A built-in endpoint may be explicitly upgraded to a strict-direct dynamic
  // source. Legacy proxy sources keep rejecting it: proxying would silently
  // answer for the built-in instead of the imported snapshot entry.
  if (BUILTIN_KEYS.has(key) && playbackMode !== "strict-direct") {
    throw new HttpError(
      409,
      "vod_source_duplicate",
      "该点播源与内置源地址相同；如需覆盖内置源，请使用浏览器直连（strict-direct）模式升级启用",
    );
  }

  if (playbackMode === "strict-direct") {
    const playback = await playbackModeState(env);
    if (!playback.available) {
      throw new HttpError(
        503,
        "vod_registry_unavailable",
        "播放模式数据表尚未迁移，请先完成数据库升级",
      );
    }
  }

  // Migration 0021 is required for multi-host sources and for strict-direct
  // storage when the table is available. A single-host source on an older DB
  // keeps the original primary-column fallback.
  let hostTable: { available: boolean; bySource: Map<string, string[]> } = {
    available: false,
    bySource: new Map(),
  };
  if (playbackMode === "strict-direct" || mediaHosts.length > 1) {
    hostTable = await mediaHostsState(env);
    if (mediaHosts.length > 1 && !hostTable.available) {
      throw new HttpError(
        503,
        "vod_registry_unavailable",
        "媒体主机数据表尚未迁移，请先完成数据库升级",
      );
    }
  }

  if (link && !(await vodSourceLinksAvailable(env))) {
    throw new HttpError(
      503,
      "vod_registry_unavailable",
      "来源关联数据表尚未迁移，请先完成数据库升级",
    );
  }

  const used = new Set(existing.map(source => source.id));
  const ids: string[] = [];
  for (const first of ["x", "y", "z"]) {
    for (let code = 97; code <= 122; code++) ids.push(first + String.fromCharCode(code));
  }
  const now = Date.now();
  for (const id of ids) {
    if (used.has(id)) continue;
    const cleanupSource = () => env.DB.prepare(
      "DELETE FROM vod_sources WHERE id = ? AND created_at = ?",
    ).bind(id, now).run().catch(() => {});
    try {
      const source: DynamicSource = {
        id,
        name: input.name,
        url: input.url,
        mediaHost,
        mediaHosts,
        rating: input.rating,
        enabled,
        playbackMode,
        privateEnabled: false,
      };
      const insert = env.DB.prepare(
        `INSERT INTO vod_sources
           (id, name, url, media_host, rating, enabled, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
         WHERE (SELECT COUNT(*) FROM vod_sources) < ?`,
      ).bind(
        id,
        input.name,
        input.url,
        mediaHost,
        input.rating,
        enabled ? 1 : 0,
        now,
        now,
        MAX_DYNAMIC_SOURCES,
      );
      const statements: D1PreparedStatement[] = [insert];
      let modeIndex = -1;
      if (playbackMode === "strict-direct") {
        modeIndex = statements.length;
        statements.push(env.DB.prepare(
          `INSERT INTO vod_source_playback_modes
             (source_id, playback_mode, created_at, updated_at)
           SELECT ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM vod_sources
              WHERE id = ? AND created_at = ? AND updated_at = ?
                AND rating = ? AND enabled = ?
           )`,
        ).bind(
          id, playbackMode, now, now,
          id, now, now, input.rating, enabled ? 1 : 0,
        ));
      }
      const hostIndexes: number[] = [];
      if (hostTable.available) {
        for (const host of mediaHosts) {
          hostIndexes.push(statements.length);
          statements.push(env.DB.prepare(
            `INSERT INTO vod_source_media_hosts
               (source_id, host, created_at, updated_at)
             SELECT ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM vod_sources
                WHERE id = ? AND created_at = ? AND updated_at = ? AND media_host = ?
             )`,
          ).bind(id, host, now, now, id, now, now, mediaHost));
        }
      }
      let linkIndex = -1;
      if (link) {
        linkIndex = statements.length;
        statements.push(env.DB.prepare(
          `INSERT INTO vod_source_links
             (source_id, subscription_id, entry_key, entry_index, last_status, created_at, updated_at)
           SELECT ?, ?, ?, ?, 'pending', ?, ?
           WHERE EXISTS (
             SELECT 1 FROM vod_sources
              WHERE id = ? AND created_at = ? AND updated_at = ?
           )`,
        ).bind(
          id, link.subscriptionId, link.entryKey, link.entryIndex, now, now,
          id, now, now,
        ));
      }
      let auditIndex = -1;
      if (audit) {
        auditIndex = statements.length;
        const guardParts = [
          "EXISTS (SELECT 1 FROM vod_sources WHERE id = ? AND created_at = ? AND updated_at = ? AND media_host = ?)",
        ];
        const guardParams: unknown[] = [id, now, now, mediaHost];
        if (playbackMode === "strict-direct") {
          guardParts.push(
            "EXISTS (SELECT 1 FROM vod_source_playback_modes WHERE source_id = ? AND playback_mode = ? AND created_at = ? AND updated_at = ?)",
          );
          guardParams.push(id, playbackMode, now, now);
        }
        if (hostIndexes.length > 0) {
          guardParts.push(
            "(SELECT COUNT(*) FROM vod_source_media_hosts WHERE source_id = ? AND created_at = ? AND updated_at = ?) = ?",
          );
          guardParams.push(id, now, now, mediaHosts.length);
        }
        if (link) {
          guardParts.push(
            "EXISTS (SELECT 1 FROM vod_source_links WHERE source_id = ? AND subscription_id = ? AND entry_key = ? AND created_at = ? AND updated_at = ?)",
          );
          guardParams.push(id, link.subscriptionId, link.entryKey, now, now);
        }
        statements.push(auditStatement(
          env,
          audit.actorId,
          audit.action,
          audit.targetType,
          id,
          audit.detail(source),
          { sql: guardParts.join(" AND "), params: guardParams },
        ));
      }

      const results = statements.length === 1
        ? [await insert.run()]
        : await env.DB.batch(statements);
      const result = results[0];
      if (Number(result?.meta?.changes ?? 0) === 0) {
        throw new HttpError(409, "vod_source_limit", `最多添加 ${MAX_DYNAMIC_SOURCES} 个自定义点播源`);
      }
      if (modeIndex >= 0 && Number(results[modeIndex]?.meta?.changes ?? 0) !== 1) {
        // Defensive cleanup for a trigger that silently suppresses the mode
        // insert; normal SQL failures roll the whole batch back.
        await cleanupSource();
        throw new HttpError(
          503,
          "vod_registry_unavailable",
          "播放模式数据表写入失败，请先完成数据库升级",
        );
      }
      for (const hostIndex of hostIndexes) {
        if (Number(results[hostIndex]?.meta?.changes ?? 0) !== 1) {
          await cleanupSource();
          throw new HttpError(
            503,
            "vod_registry_unavailable",
            "媒体主机数据表写入失败，请先完成数据库升级",
          );
        }
      }
      if (linkIndex >= 0 && Number(results[linkIndex]?.meta?.changes ?? 0) !== 1) {
        await cleanupSource();
        throw new HttpError(
          503,
          "vod_registry_unavailable",
          "来源关联数据表写入失败，请先完成数据库升级",
        );
      }
      if (auditIndex >= 0 && Number(results[auditIndex]?.meta?.changes ?? 0) !== 1) {
        await cleanupSource();
        throw new HttpError(500, "vod_source_audit_failed", "点播源审计写入失败，请重试");
      }
      return source;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (missingMediaHostsTable(error)) {
        throw new HttpError(
          503,
          "vod_registry_unavailable",
          "媒体主机数据表尚未迁移，请先完成数据库升级",
        );
      }
      if (missingVodSourceLinksTable(error)) {
        throw new HttpError(
          503,
          "vod_registry_unavailable",
          "来源关联数据表尚未迁移，请先完成数据库升级",
        );
      }
      if (missingPlaybackModeTable(error)) {
        throw new HttpError(
          503,
          "vod_registry_unavailable",
          "播放模式数据表尚未迁移，请先完成数据库升级",
        );
      }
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

export async function replaceDynamicMediaHosts(
  env: Env,
  id: string,
  hosts: readonly string[],
  audit?: { actorId: string | null; action: string; detail?: (s: DynamicSource) => unknown },
): Promise<DynamicSource> {
  const mediaHosts = normalizeMediaHosts(hosts);
  const current = await getDynamic(env, id);
  if (!current) throw new HttpError(404, "vod_source_not_found", "点播源不存在");
  const hostTable = await mediaHostsState(env);
  if (!hostTable.available) {
    throw new HttpError(
      503,
      "vod_registry_unavailable",
      "媒体主机数据表尚未迁移，请先完成数据库升级",
    );
  }
  const sameHosts = current.mediaHosts.length === mediaHosts.length &&
    current.mediaHosts.every((host, index) => host === mediaHosts[index]);
  if (sameHosts) return current;

  const now = Date.now();
  const mediaHost = mediaHosts[0];
  const next: DynamicSource = { ...current, mediaHost, mediaHosts };
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      "UPDATE vod_sources SET media_host = ?, updated_at = ? WHERE id = ?",
    ).bind(mediaHost, now, id),
    env.DB.prepare(
      "DELETE FROM vod_source_media_hosts WHERE source_id = ?",
    ).bind(id),
  ];
  const hostIndexes: number[] = [];
  for (const host of mediaHosts) {
    hostIndexes.push(statements.length);
    statements.push(env.DB.prepare(
      `INSERT INTO vod_source_media_hosts
         (source_id, host, created_at, updated_at)
       SELECT ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM vod_sources
          WHERE id = ? AND updated_at = ? AND media_host = ?
       )`,
    ).bind(id, host, now, now, id, now, mediaHost));
  }
  let auditIndex = -1;
  if (audit) {
    auditIndex = statements.length;
    const guardParts = [
      "EXISTS (SELECT 1 FROM vod_sources WHERE id = ? AND media_host = ? AND updated_at = ?)",
      "(SELECT COUNT(*) FROM vod_source_media_hosts WHERE source_id = ? AND created_at = ? AND updated_at = ?) = ?",
    ];
    const guardParams: unknown[] = [id, mediaHost, now, id, now, now, mediaHosts.length];
    statements.push(auditStatement(
      env,
      audit.actorId,
      audit.action,
      "vod_source",
      id,
      audit.detail ? audit.detail(next) : undefined,
      { sql: guardParts.join(" AND "), params: guardParams },
    ));
  }

  let results: D1Result<unknown>[];
  try {
    results = statements.length === 1
      ? [await statements[0].run()]
      : await env.DB.batch(statements);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (missingMediaHostsTable(error)) {
      throw new HttpError(
        503,
        "vod_registry_unavailable",
        "媒体主机数据表尚未迁移，请先完成数据库升级",
      );
    }
    if (missingTable(error)) {
      throw new HttpError(503, "vod_registry_unavailable", "点播源数据表尚未迁移，请先完成数据库升级");
    }
    throw error;
  }
  if (Number(results[0]?.meta?.changes ?? 0) !== 1) {
    throw new HttpError(404, "vod_source_not_found", "点播源不存在");
  }
  for (const hostIndex of hostIndexes) {
    if (Number(results[hostIndex]?.meta?.changes ?? 0) !== 1) {
      throw new HttpError(
        503,
        "vod_registry_unavailable",
        "媒体主机数据表写入失败，请先完成数据库升级",
      );
    }
  }
  if (auditIndex >= 0 && Number(results[auditIndex]?.meta?.changes ?? 0) !== 1) {
    throw new HttpError(500, "vod_source_audit_failed", "点播源审计写入失败，请重试");
  }
  const updated = await getDynamic(env, id);
  if (!updated) throw new HttpError(404, "vod_source_not_found", "点播源不存在");
  return updated;
}

export function assertStrictDirectPatchAllowed(
  playbackMode: VodPlaybackMode,
  patch: Pick<VodSourcePatch, "rating" | "privateEnabled">,
): void {
  if (playbackMode !== "strict-direct") return;
  if (patch.rating !== undefined && patch.rating !== "general") {
    throw invalid("浏览器直连来源仅支持 general 分级", "vod_source_not_general");
  }
  if (patch.privateEnabled === true) {
    throw invalid("浏览器直连来源不能开启隐私专区", "vod_source_not_private");
  }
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
  assertStrictDirectPatchAllowed(current.playbackMode, {
    rating: patch.rating,
    privateEnabled: patch.privateEnabled,
  });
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
    mediaHosts: current.mediaHosts,
    rating,
    enabled,
    playbackMode: current.playbackMode,
    privateEnabled,
  };
}
