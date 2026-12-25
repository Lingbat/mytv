import type { Env } from "../env";
import type { AuthContext } from "../types";
import { assertSameOrigin, HttpError, json, readJson, requireMethod } from "../lib/http";
import { requireAuth, requireCsrf } from "../lib/session";
import { disabledSources } from "../lib/provider-settings";
import type { HppPluginPublic } from "../lib/hpp-store";
import { listEnabledHppPlugins } from "../lib/hpp-store";
import { availableDynamic, providers, sources, vodRoutes } from "./vod";

import { playbackRoutes, PLAY_BODY_LIMIT } from "./playback";

/**
 * MyTV 0.9.4 跨端片源 API（v1，只读描述 + 普通来源安全别名）。
 *
 * 认证：
 *   - 所有接口都要求已登录会话（mytv_session Cookie）。
 *   - 写接口（健康上报、签发播放地址）还要求会话 CSRF Token 与同源。
 *
 * 范围与安全边界：
 *   - 只列出已启用的普通点播来源（内置 + general 动态来源）与已启用的 HPP 插件元数据。
 *   - 永不列出/执行私密来源；不接受 private 参数；禁用/私密/未知统一 404。
 *   - 普通来源内容与播放委派 /api/vod、/api/play，健康统计独立按来源 ID 计数，
 *     保持既有响应形状、状态校验、媒体主机策略与授权/租约逻辑。
 *   - HPP 只描述客户端执行能力，不在服务端执行、探测或读取插件代码。
 *   - 响应不暴露会话、CSRF、HPP code、普通来源上游地址或凭据。
 */

const PREFIX = "/api/v1/sources";

type Action =
  | "capabilities"
  | "search"
  | "home"
  | "categories"
  | "detail"
  | "episodes"
  | "health"
  | "playback"
  | "play";

type RouteMatch =
  | { kind: "list" }
  | { kind: "capabilities"; id: string }
  | { kind: "search"; id: string }
  | { kind: "home"; id: string }
  | { kind: "categories"; id: string }
  | { kind: "detail"; id: string; filmId?: string }
  | { kind: "episodes"; id: string; filmId?: string }
  | { kind: "health"; id: string }
  | { kind: "playback"; id: string }
  | { kind: "play"; id: string };

export interface SourceCapabilities {
  search: boolean;
  home: boolean;
  categories: boolean;
  detail: boolean;
  episodes: boolean;
  playback: boolean;
  health: boolean;
}

export interface VodSourceHealthSummary {
  attempts: number;
  wins: number;
  failures: number;
  successRate: number | null;
  avgFirstFrameMs: number | null;
  score: number | null;
  lastSeenAt: number | null;
}

export interface VodSourceDescriptor {
  id: string;
  name: string;
  kind: "vod";
  execution: "server";
  builtin: boolean;
  adapter: "maccms";
  capabilities: SourceCapabilities;
  health: VodSourceHealthSummary | null;
}

export interface HppSourceDescriptor {
  id: string;
  name: string;
  kind: "hpp";
  execution: "client";
  pluginId: string;
  version: string;
  apiHost: string;
  mediaHost: string;
  capabilities: SourceCapabilities;
}

export type SourceDescriptor = VodSourceDescriptor | HppSourceDescriptor;

const SERVER_VOD_CAPABILITIES: SourceCapabilities = Object.freeze({
  search: true,
  home: true,
  categories: true,
  detail: true,
  episodes: true,
  playback: true,
  health: true,
});

// HPP 协议由客户端隔离运行环境执行。这里只声明协议级客户端能力：
// 搜索、详情（含选集）与播放解析由客户端 probe/调用；首页、分类、健康
// 检测不属于基础 HPP 协议，服务端更不会代为探测或执行插件代码。
const CLIENT_HPP_CAPABILITIES: SourceCapabilities = Object.freeze({
  search: true,
  home: false,
  categories: false,
  detail: true,
  episodes: true,
  playback: true,
  health: false,
});

const METHODS: Record<RouteMatch["kind"], string[]> = {
  list: ["GET"],
  capabilities: ["GET"],
  search: ["GET"],
  home: ["GET"],
  categories: ["GET"],
  detail: ["GET"],
  episodes: ["GET"],
  health: ["GET", "POST"],
  playback: ["POST"],
  play: ["POST"],
};

// 只转发现有单来源浏览契约的已知参数；source/private 永远由本层控制。
const SEARCH_FORWARD_KEYS = [
  "compact",
  "q",
  "page",
  "sort",
  "area",
  "genre",
  "actor",
  "director",
  "year",
  "status",
  "minRating",
] as const;

const BROWSE_FORWARD_KEYS = [
  "page",
  "sort",
  "area",
  "genre",
  "actor",
  "director",
  "year",
  "status",
  "minRating",
] as const;

const CATEGORY_FORWARD_KEYS = [
  "category",
  "page",
  "sort",
  "area",
  "genre",
  "actor",
  "director",
  "year",
  "status",
  "minRating",
] as const;

const HEALTH_ROW_LIMIT = 500;
const VOD_LIST_HEALTH_LIMIT = 2000;
const MAX_PATH_ID_LENGTH = 160;
const MAX_HEALTH_BODY_BYTES = 1024;

interface HealthRow {
  idx: number;
  attempts: number;
  wins: number;
  total_ms: number;
  seen: number;
}

interface HealthStatRow extends HealthRow {
  kind: string;
  ref: string;
}

function summarizeHealthRows(rows: HealthRow[]): VodSourceHealthSummary {
  let attempts = 0;
  let wins = 0;
  let totalMs = 0;
  let lastSeenAt = 0;
  for (const row of rows) {
    attempts += Math.max(0, Math.floor(Number(row.attempts) || 0));
    wins += Math.max(0, Math.floor(Number(row.wins) || 0));
    totalMs += Math.max(0, Math.floor(Number(row.total_ms) || 0));
    lastSeenAt = Math.max(lastSeenAt, Number(row.seen) || 0);
  }
  wins = Math.min(wins, attempts);
  const successRate = attempts > 0 ? wins / attempts : null;
  const avgFirstFrameMs = wins > 0 ? Math.round(totalMs / wins) : null;
  const score = attempts === 0
    ? null
    : wins === 0
      ? 0
      : Math.round(successRate! * (100 / (1 + (avgFirstFrameMs ?? 0) / 4000)));
  return {
    attempts,
    wins,
    failures: Math.max(0, attempts - wins),
    successRate,
    avgFirstFrameMs,
    score,
    lastSeenAt: attempts > 0 ? lastSeenAt : null,
  };
}

function mergeHealthLines(rows: HealthRow[]): HealthRow[] {
  const byIndex = new Map<number, HealthRow>();
  for (const row of rows) {
    const idx = Number(row.idx);
    if (!Number.isInteger(idx) || idx < 0) continue;
    const current = byIndex.get(idx) ?? { idx, attempts: 0, wins: 0, total_ms: 0, seen: 0 };
    current.attempts += Math.max(0, Math.floor(Number(row.attempts) || 0));
    current.wins += Math.max(0, Math.floor(Number(row.wins) || 0));
    current.total_ms += Math.max(0, Math.floor(Number(row.total_ms) || 0));
    current.seen = Math.max(current.seen, Number(row.seen) || 0);
    byIndex.set(idx, current);
  }
  return [...byIndex.values()]
    .map(row => ({ ...row, wins: Math.min(row.wins, row.attempts) }))
    .sort((left, right) => left.idx - right.idx);
}

function healthRowsForSource(source: VodSourceDescriptor, rows: HealthStatRow[]): HealthStatRow[] {
  const names = new Set([source.id, source.name].filter(Boolean));
  return rows.filter(row =>
    (row.kind === "vod-v1" && row.ref === source.id)
    || (row.kind === "vod" && names.has(row.ref)),
  );
}

function sourceNotFound(): HttpError {
  return new HttpError(404, "source_not_found", "来源不存在或不可用");
}

function clientExecutionRequired(): HttpError {
  return new HttpError(
    409,
    "client_execution_required",
    "该 HPP 插件仅由客户端隔离运行环境执行，服务端不代为执行",
  );
}

function decodePathSegment(raw: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "invalid_path", "请求路径无效");
  }
  if (
    !decoded
    || decoded.length > MAX_PATH_ID_LENGTH
    || decoded.includes("/")
    || /[\u0000-\u001f\u007f]/.test(decoded)
  ) {
    throw new HttpError(400, "invalid_path", "请求路径无效");
  }
  return decoded;
}

function matchV1Path(pathname: string): RouteMatch | null {
  if (pathname === PREFIX) return { kind: "list" };
  if (!pathname.startsWith(`${PREFIX}/`)) return null;

  const segments = pathname.slice(PREFIX.length + 1).split("/");
  if (segments.some(segment => !segment)) {
    throw new HttpError(400, "invalid_path", "请求路径无效");
  }
  const id = decodePathSegment(segments[0]);

  if (segments.length === 2) {
    const action = segments[1];
    if (
      action === "capabilities"
      || action === "search"
      || action === "home"
      || action === "categories"
      || action === "detail"
      || action === "episodes"
      || action === "health"
      || action === "playback"
      || action === "play"
    ) {
      return { kind: action as Action, id } as RouteMatch;
    }
    return null;
  }

  if (segments.length === 3 && (segments[1] === "detail" || segments[1] === "episodes")) {
    return {
      kind: segments[1],
      id,
      filmId: decodePathSegment(segments[2]),
    };
  }

  return null;
}

function isMutating(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertFilmBelongsToSource(sourceId: string, filmId: string): void {
  if (
    filmId.length > 32
    || !new RegExp(`^${escapeRegExp(sourceId)}-\\d{1,10}$`).test(filmId)
  ) {
    throw new HttpError(400, "bad_vod", "影片编号无效或不属于该来源");
  }
}

function describeVodSource(
  id: string,
  name: string,
  builtin: boolean,
  health: VodSourceHealthSummary | null = null,
): VodSourceDescriptor {
  return {
    id,
    name,
    kind: "vod",
    execution: "server",
    builtin,
    adapter: "maccms",
    capabilities: { ...SERVER_VOD_CAPABILITIES },
    health,
  };
}

function describeHppSource(plugin: HppPluginPublic): HppSourceDescriptor {
  return {
    id: `hpp:${plugin.id}`,
    name: plugin.name,
    kind: "hpp",
    execution: "client",
    pluginId: plugin.pluginId,
    version: plugin.version,
    apiHost: plugin.apiHost,
    mediaHost: plugin.mediaHost,
    capabilities: { ...CLIENT_HPP_CAPABILITIES },
  };
}

/**
 * 已启用普通来源：内置来源按 vod_disabled 过滤，动态来源只保留已启用且
 * 明确为 general 的条目。可用动态来源 helper 本身已经排除非 general，
 * 这里再检查 privateEnabled 作为防御纵深。
 */
async function listEnabledVodDescriptors(env: Env): Promise<VodSourceDescriptor[]> {
  const [disabled, dynamic] = await Promise.all([
    disabledSources(env),
    availableDynamic(env),
  ]);
  const out: VodSourceDescriptor[] = [];
  for (const id of sources) {
    if (disabled.includes(id)) continue;
    out.push(describeVodSource(id, providers[id].label, true));
  }
  for (const row of dynamic) {
    if (!row.enabled || row.rating !== "general" || row.privateEnabled) continue;
    out.push(describeVodSource(row.id, row.name, false));
  }
  return out;
}

async function loadVodHealthRows(env: Env): Promise<HealthStatRow[] | null> {
  try {
    const result = await env.DB.prepare(
      `SELECT kind, ref, idx, attempts, wins, total_ms, seen
       FROM line_stats
       WHERE kind IN ('vod', 'vod-v1')
       ORDER BY seen DESC
       LIMIT ?`,
    )
      .bind(VOD_LIST_HEALTH_LIMIT)
      .all<HealthStatRow>();
    return (result.results ?? []).map(row => ({
      kind: String(row.kind || ""),
      ref: String(row.ref || ""),
      idx: Number(row.idx),
      attempts: Number(row.attempts),
      wins: Number(row.wins),
      total_ms: Number(row.total_ms),
      seen: Number(row.seen),
    }));
  } catch {
    // Optional list metadata: keep search usable and signal unavailable instead of faking 0 samples.
    return null;
  }
}

async function listEnabledSources(env: Env): Promise<SourceDescriptor[]> {
  const [vod, hppPlugins, healthRows] = await Promise.all([
    listEnabledVodDescriptors(env),
    listEnabledHppPlugins(env),
    loadVodHealthRows(env),
  ]);
  const withHealth = vod.map(source => ({
    ...source,
    health: healthRows === null
      ? null
      : summarizeHealthRows(healthRowsForSource(source, healthRows)),
  }));
  return [...withHealth, ...hppPlugins.map(describeHppSource)];
}

async function resolveEnabledSource(env: Env, id: string): Promise<SourceDescriptor | null> {
  if (id.startsWith("hpp:")) {
    const installId = id.slice(4);
    if (!installId || installId.length > 128) return null;
    const plugins = await listEnabledHppPlugins(env);
    const plugin = plugins.find(entry => entry.id === installId);
    return plugin ? describeHppSource(plugin) : null;
  }

  if (!/^[a-z]{2}$/.test(id)) return null;
  const [disabled, dynamic] = await Promise.all([
    disabledSources(env),
    availableDynamic(env),
  ]);
  if ((sources as string[]).includes(id)) {
    if (disabled.includes(id)) return null;
    return describeVodSource(id, providers[id as keyof typeof providers].label, true);
  }
  const row = dynamic.find(entry =>
    entry.id === id
    && entry.enabled
    && entry.rating === "general"
    && !entry.privateEnabled,
  );
  return row ? describeVodSource(row.id, row.name, false) : null;
}

function internalRequest(
  request: Request,
  pathname: string,
  options: { search?: URLSearchParams; method?: string; body?: string } = {},
): Request {
  const target = new URL(request.url);
  target.pathname = pathname;
  target.search = options.search ? options.search.toString() : "";
  const method = options.method ?? "GET";
  const headers = new Headers();
  const cookie = request.headers.get("cookie");
  if (cookie) headers.set("cookie", cookie);
  if (isMutating(method)) {
    const csrf = request.headers.get("x-csrf-token");
    if (csrf) headers.set("x-csrf-token", csrf);
    const origin = request.headers.get("origin");
    if (origin) headers.set("origin", origin);
    headers.set("content-type", "application/json");
  }
  return new Request(target.toString(), { method, headers, body: options.body });
}

function forwardBrowseParams(
  sourceId: string,
  incoming: URLSearchParams,
  keys: readonly string[],
): URLSearchParams {
  const out = new URLSearchParams();
  out.set("source", sourceId);
  for (const key of keys) {
    const value = incoming.get(key);
    if (value !== null) out.set(key, value);
  }
  return out;
}

async function delegateVod(
  request: Request,
  env: Env,
  search: URLSearchParams,
): Promise<Response> {
  const response = await vodRoutes(
    internalRequest(request, "/api/vod", { search, method: "GET" }),
    env,
    "/api/vod",
  );
  if (!response) throw new HttpError(500, "internal_error", "点播接口未返回结果");
  return response;
}

function readFilmId(match: { filmId?: string }, params: URLSearchParams): string {
  const candidates: string[] = [];
  if (match.filmId !== undefined) candidates.push(match.filmId);
  for (const key of ["id", "filmId"] as const) {
    const value = params.get(key);
    if (value !== null) candidates.push(value);
  }
  if (!candidates.length) {
    throw new HttpError(400, "bad_vod", "缺少影片编号");
  }
  const unique = [...new Set(candidates)];
  if (unique.length !== 1) {
    throw new HttpError(400, "bad_vod", "影片编号参数不一致");
  }
  return unique[0];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

async function handleCapabilities(source: SourceDescriptor): Promise<Response> {
  // 返回与 /api/v1/sources 条目一致的单条描述符。
  // HPP 条目的 version 表示插件版本，因此这里不再叠加外层 API version，避免覆盖。
  return json(source);
}

async function handleSearch(
  request: Request,
  env: Env,
  source: VodSourceDescriptor,
): Promise<Response> {
  const incoming = new URL(request.url).searchParams;
  if (incoming.has("category")) {
    throw new HttpError(400, "bad_category", "搜索接口不支持同时指定分类，请勿混用搜索与分类");
  }
  return delegateVod(
    request,
    env,
    forwardBrowseParams(source.id, incoming, SEARCH_FORWARD_KEYS),
  );
}

async function handleHome(
  request: Request,
  env: Env,
  source: VodSourceDescriptor,
): Promise<Response> {
  const incoming = new URL(request.url).searchParams;
  if (incoming.has("q")) {
    throw new HttpError(400, "bad_request", "首页接口不接受搜索关键词，请使用搜索接口");
  }
  if (incoming.has("category")) {
    throw new HttpError(400, "bad_category", "首页接口不接受分类参数，请使用分类接口");
  }
  return delegateVod(
    request,
    env,
    forwardBrowseParams(source.id, incoming, BROWSE_FORWARD_KEYS),
  );
}

async function handleCategories(
  request: Request,
  env: Env,
  source: VodSourceDescriptor,
): Promise<Response> {
  const incoming = new URL(request.url).searchParams;
  if (incoming.has("q")) {
    throw new HttpError(400, "bad_request", "分类接口不接受搜索关键词，请使用搜索接口");
  }
  return delegateVod(
    request,
    env,
    forwardBrowseParams(source.id, incoming, CATEGORY_FORWARD_KEYS),
  );
}

async function handleDetail(
  request: Request,
  env: Env,
  source: VodSourceDescriptor,
  match: { filmId?: string },
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const filmId = readFilmId(match, params);
  assertFilmBelongsToSource(source.id, filmId);
  return delegateVod(request, env, new URLSearchParams({ id: filmId }));
}

async function handleEpisodes(
  request: Request,
  env: Env,
  source: VodSourceDescriptor,
  match: { filmId?: string },
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const filmId = readFilmId(match, params);
  assertFilmBelongsToSource(source.id, filmId);

  const detailResponse = await delegateVod(request, env, new URLSearchParams({ id: filmId }));
  if (!detailResponse.ok) return detailResponse;
  let payload: Record<string, unknown> | null;
  try {
    payload = asRecord(await detailResponse.json());
  } catch {
    throw new HttpError(502, "vod_unavailable", "片源返回数据无效");
  }
  if (!payload || !Array.isArray(payload.episodes)) {
    throw new HttpError(502, "vod_unavailable", "片源返回数据无效");
  }
  const episodes = payload.episodes.filter((entry): entry is string => typeof entry === "string");
  const episodesCount = typeof payload.episodesCount === "number"
    ? payload.episodesCount
    : episodes.length;
  return json({
    version: 1,
    id: filmId,
    sourceId: source.id,
    name: typeof payload.name === "string" ? payload.name : source.name,
    episodes,
    episodesCount,
  });
}

async function handleHealthGet(
  env: Env,
  source: VodSourceDescriptor,
): Promise<Response> {
  let rows: HealthStatRow[];
  try {
    const result = await env.DB.prepare(
      `SELECT kind, ref, idx, attempts, wins, total_ms, seen
       FROM line_stats
       WHERE (kind = 'vod-v1' AND ref = ?)
          OR (kind = 'vod' AND ref IN (?, ?))
       ORDER BY idx ASC, seen DESC
       LIMIT ?`,
    )
      .bind(source.id, source.id, source.name, HEALTH_ROW_LIMIT)
      .all<HealthStatRow>();
    rows = (result.results ?? []).map(row => ({
      kind: String(row.kind || ""),
      ref: String(row.ref || ""),
      idx: Number(row.idx),
      attempts: Number(row.attempts),
      wins: Number(row.wins),
      total_ms: Number(row.total_ms),
      seen: Number(row.seen),
    }));
  } catch {
    // 查询失败不能伪装成“0 次报告”的健康数据。
    throw new HttpError(503, "health_unavailable", "健康统计暂不可用，请稍后重试");
  }

  const matched = healthRowsForSource(source, rows);
  const summary = summarizeHealthRows(matched);
  const lines = mergeHealthLines(matched);
  const totalMs = matched.reduce(
    (sum, row) => sum + Math.max(0, Math.floor(Number(row.total_ms) || 0)),
    0,
  );
  return json({
    version: 1,
    sourceId: source.id,
    name: source.name,
    kind: "vod",
    execution: "server",
    attempts: summary.attempts,
    wins: summary.wins,
    failures: summary.failures,
    successRate: summary.successRate,
    avgFirstFrameMs: summary.avgFirstFrameMs,
    totalMs,
    score: summary.score,
    lastSeenAt: summary.lastSeenAt,
    lines,
  });
}

async function handleHealthPost(
  request: Request,
  env: Env,
  source: VodSourceDescriptor,
): Promise<Response> {
  const parsed = await readJson<unknown>(request, MAX_HEALTH_BODY_BYTES);
  const body = asRecord(parsed);
  if (!body) {
    throw new HttpError(400, "bad_request", "线路信息无效");
  }
  if (body.kind !== undefined && body.kind !== "vod") {
    throw new HttpError(400, "bad_request", "跨端片源健康上报只接受点播来源");
  }
  if (body.key !== undefined) {
    if (typeof body.key !== "string" || (body.key !== source.id && body.key !== source.name)) {
      throw new HttpError(400, "bad_request", "健康上报来源与路径不一致");
    }
  }
  if (typeof body.ok !== "boolean" || typeof body.ms !== "number" || !Number.isFinite(body.ms)) {
    throw new HttpError(400, "bad_request", "线路信息无效");
  }

  // The legacy table keys VOD rows by display name. Use a distinct
  // namespace so same-named sources never share v1 measurements.
  await env.DB.prepare(`INSERT INTO line_stats(kind,ref,idx,attempts,wins,total_ms,seen)
    VALUES('vod-v1',?,0,1,?,?,?)
    ON CONFLICT(kind,ref,idx) DO UPDATE SET attempts=attempts+1,wins=wins+excluded.wins,
    total_ms=total_ms+excluded.total_ms,seen=excluded.seen`)
    .bind(source.id,Number(body.ok),body.ok?Math.round(Math.min(120000,Math.max(0,body.ms))):0,Date.now()).run();
  return json({ok:true});
}

async function handlePlaybackPost(
  request: Request,
  env: Env,
  source: VodSourceDescriptor,
): Promise<Response> {
  const parsed = await readJson<unknown>(request, PLAY_BODY_LIMIT);
  const body = asRecord(parsed);
  if (!body) {
    throw new HttpError(400, "invalid_request", "请求内容格式不正确");
  }
  if (body.private !== undefined) {
    if (typeof body.private !== "boolean") {
      throw new HttpError(400, "invalid_private", "private 必须为布尔值");
    }
    if (body.private) {
      throw new HttpError(400, "private_not_supported", "跨端普通来源接口不支持隐私专区");
    }
  }

  const references: string[] = [];
  if (body.channelId !== undefined) {
    if (typeof body.channelId !== "string" || !body.channelId) {
      throw new HttpError(400, "invalid_channel", "缺少有效的频道标识");
    }
    if (!body.channelId.startsWith("vod:")) {
      throw new HttpError(400, "invalid_channel", "跨端片源播放只支持点播频道标识");
    }
    references.push(body.channelId.slice(4));
  }
  for (const key of ["id", "filmId"] as const) {
    if (body[key] !== undefined) {
      if (typeof body[key] !== "string" || !body[key]) {
        throw new HttpError(400, "bad_vod", "影片编号无效");
      }
      references.push(body[key] as string);
    }
  }
  if (!references.length) {
    throw new HttpError(400, "invalid_channel", "缺少有效的影片标识或频道标识");
  }
  const unique = [...new Set(references)];
  if (unique.length !== 1) {
    throw new HttpError(400, "bad_vod", "影片编号参数不一致");
  }
  const filmId = unique[0];
  assertFilmBelongsToSource(source.id, filmId);

  // 保留现有 /api/play 契约（channelId=vod:<filmId>、lineIndex、leaseId），
  // 由既有处理器继续执行授权、并发租约、预算与令牌签名。
  const forwarded: Record<string, unknown> = { channelId: `vod:${filmId}` };
  if (body.lineIndex !== undefined) forwarded.lineIndex = body.lineIndex;
  if (body.leaseId !== undefined) forwarded.leaseId = body.leaseId;

  const response = await playbackRoutes(
    internalRequest(request, "/api/play", {
      method: "POST",
      body: JSON.stringify(forwarded),
    }),
    env,
    "/api/play",
  );
  if (!response) throw new HttpError(500, "internal_error", "播放接口未返回结果");
  return response;
}

export async function v1SourcesRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const match = matchV1Path(pathname);
  if (!match) return null;

  requireMethod(request, METHODS[match.kind]);
  if (isMutating(request.method.toUpperCase())) {
    assertSameOrigin(request);
  }

  const auth: AuthContext = await requireAuth(request, env);

  if (isMutating(request.method.toUpperCase())) {
    await requireCsrf(request, auth);
  }

  const url = new URL(request.url);
  if (url.searchParams.has("private")) {
    throw new HttpError(400, "bad_private", "跨端普通来源接口不支持隐私专区");
  }

  if (match.kind === "list") {
    return json({ version: 1, sources: await listEnabledSources(env) });
  }

  const source = await resolveEnabledSource(env, match.id);
  if (!source) throw sourceNotFound();

  if (match.kind === "capabilities") {
    return handleCapabilities(source);
  }

  if (source.kind === "hpp") {
    // 所有内容/播放/健康执行入口都拒绝在服务端执行 HPP。
    // capabilities 已在上方返回；其余入口统一 409，且不读取插件代码、不出站请求。
    throw clientExecutionRequired();
  }

  switch (match.kind) {
    case "search":
      return handleSearch(request, env, source);
    case "home":
      return handleHome(request, env, source);
    case "categories":
      return handleCategories(request, env, source);
    case "detail":
      return handleDetail(request, env, source, match);
    case "episodes":
      return handleEpisodes(request, env, source, match);
    case "health":
      return request.method.toUpperCase() === "GET"
        ? handleHealthGet(env, source)
        : handleHealthPost(request, env, source);
    case "playback":
    case "play":
      return handlePlaybackPost(request, env, source);
    default:
      return null;
  }
}
