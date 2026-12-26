import type { Env } from "../env";
import { HttpError, json, readJson, requireMethod } from "../lib/http";
import {
  createMusicPlaylist,
  getMusicChartDetail,
  getMusicEntityDetail,
  getMusicHotSearch,
  getMusicPlaylist,
  getMusicRecommendSheets,
  getMusicRecommendTags,
  getMusicRecommendations,
  getMusicTrack,
  getMusicTracksByIds,
  isMusicChartDetailResult,
  isMusicChartId,
  isMusicEntityId,
  isMusicRecommendSheetsResult,
  isMusicTrackId,
  listMusicCharts,
  listMusicPlaylists,
  MUSIC_DISCOVERY_CACHE_TTL_MS,
  MUSIC_DISCOVERY_SCHEMA_VERSION,
  MUSIC_LYRIC_CACHE_TTL_MS,
  MUSIC_SEARCH_CACHE_TTL_MS,
  parseMusicPlaylistInput,
  resolveMusicAudioInfo,
  resolveMusicLyric,
  searchMusicCatalog,
  searchMusicEntities,
  updateMusicPlaylist,
  type MusicEntitySearchResult,
  type MusicEntityType,
  type MusicChartDetailResult,
  type MusicLyricResult,
  type MusicProtocol,
  type MusicRecommendSheetsResult,
  type MusicSearchResult,
} from "../lib/music-store";
import { requireAdmin, requireAuth, requireCsrf } from "../lib/session";

/**
 * Authenticated music library endpoints.
 *   GET  /api/music/search?type=music|album|artist|playlist
 *   GET  /api/music/recommendations?limit=12
 *   GET  /api/music/charts?platform=tx&refresh=0
 *   GET  /api/music/charts/:chartId?refresh=0
 *   GET  /api/music/recommend-tags?platform=tx&refresh=0
 *   GET  /api/music/recommend-sheets?platform=tx&tagId=...&tagTitle=...&page=1&refresh=0
 *   GET  /api/music/hot-search?platform=tx&refresh=0
 *   GET  /api/music/entity/:id?page=1
 *   GET  /api/music/track/:id
 *   GET  /api/music/tracks?ids=...
 *   GET  /api/music/lyric/:trackId
 *   GET  /api/music/audio-info/:trackId?quality=auto
 *   GET  /api/music/playlists
 *   GET  /api/music/playlists/:id
 *   POST /api/music/playlists       (admin + CSRF, full item replacement)
 *   PUT  /api/music/playlists/:id   (admin + CSRF, full item replacement)
 *
 * Search, lyric and playlist responses are never browser-cached; only
 * resolver-backed search (10 minutes) and lyric (7 days) payloads are cached
 * server-side with Cache API keys that contain no user/session data.
 * Lyric caching is schema-versioned so resolver/parser fixes can invalidate
 * previously cached payloads without waiting for the seven-day TTL.
 */

const SEARCH_PATH = "/api/music/search";
const RECOMMENDATIONS_PATH = "/api/music/recommendations";
const CHARTS_PATH = "/api/music/charts";
const CHARTS_PREFIX = "/api/music/charts/";
const RECOMMEND_TAGS_PATH = "/api/music/recommend-tags";
const RECOMMEND_SHEETS_PATH = "/api/music/recommend-sheets";
const HOT_SEARCH_PATH = "/api/music/hot-search";
const ENTITY_PREFIX = "/api/music/entity/";
const TRACK_PREFIX = "/api/music/track/";
const TRACKS_PATH = "/api/music/tracks";
const LYRIC_PATH = "/api/music/lyric";
const LYRIC_PREFIX = "/api/music/lyric/";
const AUDIO_INFO_PATH = "/api/music/audio-info";
const AUDIO_INFO_PREFIX = "/api/music/audio-info/";
const PLAYLISTS_PATH = "/api/music/playlists";
const PLAYLIST_PREFIX = "/api/music/playlists/";
const SEARCH_CACHE_PATH = "/__mytv_internal/music/search";
const LYRIC_CACHE_PATH_PREFIX = "/__mytv_internal/music/lyric/";
const LYRIC_CACHE_SCHEMA_VERSION = 2;
const DISCOVERY_CACHE_PATH_PREFIX = "/__mytv_internal/music/discovery/";
const MAX_SEARCH_QUERY_LENGTH = 200;
const MAX_PLATFORM_LENGTH = 64;
const MAX_DISCOVERY_TAG_LENGTH = 128;
const SEARCH_PAGE_MAX = 1000;
const ENTITY_PAGE_MAX = 10000;
const DISCOVERY_PAGE_MAX = 10000;
const SEARCH_LIMIT_MAX = 50;
const RECOMMENDATIONS_LIMIT_DEFAULT = 12;
const RECOMMENDATIONS_LIMIT_MAX = 24;
const PLAYLIST_BODY_LIMIT = 128 * 1024;
const MAX_BATCH_TRACK_IDS = 100;

type MusicSearchType = "music" | MusicEntityType;

type MusicSearchPayload = MusicSearchResult | MusicEntitySearchResult;

interface SearchQuery {
  keyword: string;
  page: number;
  limit: number;
  type: MusicSearchType;
  platform?: string;
  protocol?: MusicProtocol;
}

interface CachedSearchPayload {
  expiresAt: number;
  payload: MusicSearchPayload;
}

interface CachedLyricPayload {
  version: number;
  expiresAt: number;
  payload: MusicLyricResult;
}

function normalizedPath(pathname: string): string {
  if (pathname.length > 1) {
    const trimmed = pathname.replace(/\/+$/, "");
    return trimmed || "/";
  }
  return pathname;
}

function boundedInt(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === null || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
}

function defaultCache(): Cache | undefined {
  try {
    return (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  } catch {
    return undefined;
  }
}

function parseSearchQuery(params: URLSearchParams): SearchQuery {
  const keyword = (params.get("q") || "").trim();
  if (
    !keyword
    || keyword.length > MAX_SEARCH_QUERY_LENGTH
    || /[\u0000-\u001f\u007f]/.test(keyword)
  ) {
    throw new HttpError(400, "invalid_music_search", "音乐搜索参数无效");
  }
  const page = boundedInt(params.get("page"), 1, 1, SEARCH_PAGE_MAX);
  const limit = boundedInt(params.get("limit"), 20, 1, SEARCH_LIMIT_MAX);
  if (page === null || limit === null) {
    throw new HttpError(400, "invalid_music_search", "音乐搜索参数无效");
  }

  let platform: string | undefined;
  if (params.has("platform")) {
    const rawPlatform = (params.get("platform") || "").trim();
    if (
      !rawPlatform
      || rawPlatform.length > MAX_PLATFORM_LENGTH
      || /[\u0000-\u001f\u007f]/.test(rawPlatform)
    ) {
      throw new HttpError(400, "invalid_music_search", "音乐搜索平台参数无效");
    }
    platform = rawPlatform;
  }

  let explicitProtocol: MusicProtocol | undefined;
  if (params.has("protocol")) {
    const rawProtocol = (params.get("protocol") || "").trim().toLowerCase();
    if (rawProtocol !== "lx" && rawProtocol !== "musicfree") {
      throw new HttpError(400, "invalid_music_search", "音乐搜索协议参数无效");
    }
    explicitProtocol = rawProtocol;
  }

  let type: MusicSearchType = "music";
  if (params.has("type")) {
    const rawType = (params.get("type") || "").trim().toLowerCase();
    if (rawType !== "music" && rawType !== "album" && rawType !== "artist" && rawType !== "playlist") {
      throw new HttpError(400, "invalid_music_search", "音乐搜索类型参数无效");
    }
    type = rawType;
  }

  return {
    keyword,
    page,
    limit,
    type,
    ...(platform ? { platform } : {}),
    ...(explicitProtocol ? { protocol: explicitProtocol } : {}),
  };
}

function searchCacheKey(request: Request, query: SearchQuery): Request {
  const base = new URL(request.url);
  const url = new URL(SEARCH_CACHE_PATH, base.origin);
  url.searchParams.set("q", query.keyword);
  url.searchParams.set("page", String(query.page));
  url.searchParams.set("limit", String(query.limit));
  url.searchParams.set("type", query.type);
  url.searchParams.set("protocol", query.protocol ?? "auto");
  if (query.platform) url.searchParams.set("platform", query.platform);
  return new Request(url.toString(), { method: "GET" });
}

async function readCachedSearch(
  cache: Cache | undefined,
  key: Request,
): Promise<MusicSearchPayload | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(key);
    if (!hit) return null;
    const data = await hit.json() as Partial<CachedSearchPayload>;
    if (
      typeof data.expiresAt !== "number"
      || !Number.isFinite(data.expiresAt)
      || data.expiresAt <= Date.now()
      || !data.payload
      || !Array.isArray(data.payload.items)
    ) {
      if (typeof cache.delete === "function") await cache.delete(key).catch(() => false);
      return null;
    }
    return data.payload;
  } catch {
    return null;
  }
}

async function writeCachedSearch(
  cache: Cache | undefined,
  key: Request,
  payload: MusicSearchPayload,
): Promise<void> {
  if (!cache) return;
  try {
    const envelope: CachedSearchPayload = {
      expiresAt: Date.now() + MUSIC_SEARCH_CACHE_TTL_MS,
      payload,
    };
    const response = new Response(JSON.stringify(envelope), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": `public, max-age=${Math.floor(MUSIC_SEARCH_CACHE_TTL_MS / 1000)}`,
      },
    });
    await cache.put(key, response);
  } catch {
    // Cache API failures must never fail an otherwise successful search.
  }
}

function isMusicLyricResult(value: unknown): value is MusicLyricResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const payload = value as Record<string, unknown>;
  if (
    typeof payload.lyric !== "string"
    || typeof payload.tlyric !== "string"
    || typeof payload.available !== "boolean"
  ) {
    return false;
  }
  return !payload.lyric.includes("\uFFFD") && !payload.tlyric.includes("\uFFFD");
}

function lyricCacheKey(request: Request, trackId: string): Request {
  const url = new URL(
    `${LYRIC_CACHE_PATH_PREFIX}v${LYRIC_CACHE_SCHEMA_VERSION}/${trackId}`,
    new URL(request.url).origin,
  );
  return new Request(url.toString(), { method: "GET" });
}

async function readCachedLyric(
  cache: Cache | undefined,
  key: Request,
): Promise<MusicLyricResult | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(key);
    if (!hit) return null;
    const data = await hit.json() as Partial<CachedLyricPayload>;
    if (
      data.version !== LYRIC_CACHE_SCHEMA_VERSION
      || typeof data.expiresAt !== "number"
      || !Number.isFinite(data.expiresAt)
      || data.expiresAt <= Date.now()
      || !isMusicLyricResult(data.payload)
    ) {
      if (typeof cache.delete === "function") await cache.delete(key).catch(() => false);
      return null;
    }
    return {
      lyric: data.payload.lyric,
      tlyric: data.payload.tlyric,
      available: data.payload.available,
    };
  } catch {
    return null;
  }
}

async function writeCachedLyric(
  cache: Cache | undefined,
  key: Request,
  payload: MusicLyricResult,
): Promise<void> {
  if (!cache || !isMusicLyricResult(payload)) return;
  try {
    const envelope: CachedLyricPayload = {
      version: LYRIC_CACHE_SCHEMA_VERSION,
      expiresAt: Date.now() + MUSIC_LYRIC_CACHE_TTL_MS,
      payload,
    };
    const response = new Response(JSON.stringify(envelope), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": `public, max-age=${Math.floor(MUSIC_LYRIC_CACHE_TTL_MS / 1000)}`,
      },
    });
    await cache.put(key, response);
  } catch {
    // Cache API failures must never fail an otherwise successful lyric response.
  }
}

interface CachedDiscoveryPayload<T> {
  version: number;
  expiresAt: number;
  payload: T;
}

interface DiscoveryBaseQuery {
  platform?: string;
  refresh: boolean;
}

interface RecommendSheetsQuery {
  platform: string;
  tagId: string;
  tagTitle: string;
  page: number;
  refresh: boolean;
}

function invalidDiscoveryQuery(message = "音乐发现参数无效"): HttpError {
  return new HttpError(400, "invalid_music_discovery_query", message);
}

function hasControlCharacters(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function parseDiscoveryPlatform(params: URLSearchParams, required: boolean): string | undefined {
  if (!params.has("platform")) {
    if (required) throw invalidDiscoveryQuery("音乐平台参数无效");
    return undefined;
  }
  const raw = (params.get("platform") || "").trim();
  if (
    !raw
    || raw.length > MAX_PLATFORM_LENGTH
    || hasControlCharacters(raw)
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw)
  ) {
    throw invalidDiscoveryQuery("音乐平台参数无效");
  }
  return raw.toLowerCase();
}

function parseDiscoveryRefresh(params: URLSearchParams): boolean {
  if (!params.has("refresh")) return false;
  const raw = params.get("refresh");
  if (raw === "0") return false;
  if (raw === "1") return true;
  throw invalidDiscoveryQuery("音乐刷新参数无效");
}

function parseDiscoveryPage(params: URLSearchParams): number {
  if (!params.has("page")) return 1;
  const raw = params.get("page");
  if (raw === null || !/^\d+$/.test(raw)) throw invalidDiscoveryQuery("音乐发现分页参数无效");
  const page = Number(raw);
  if (!Number.isSafeInteger(page) || page < 1 || page > DISCOVERY_PAGE_MAX) {
    throw invalidDiscoveryQuery("音乐发现分页参数无效");
  }
  return page;
}

function parseDiscoveryBaseQuery(params: URLSearchParams): DiscoveryBaseQuery {
  const platform = parseDiscoveryPlatform(params, false);
  const refresh = parseDiscoveryRefresh(params);
  return { ...(platform ? { platform } : {}), refresh };
}

function parseRecommendSheetsQuery(params: URLSearchParams): RecommendSheetsQuery {
  const platform = parseDiscoveryPlatform(params, true)!;
  const tagId = (params.get("tagId") || "").trim();
  const tagTitle = (params.get("tagTitle") || "").trim();
  if (
    (!tagId && !tagTitle)
    || tagId.length > MAX_DISCOVERY_TAG_LENGTH
    || tagTitle.length > MAX_DISCOVERY_TAG_LENGTH
    || hasControlCharacters(tagId)
    || hasControlCharacters(tagTitle)
  ) {
    throw invalidDiscoveryQuery("推荐歌单标签参数无效");
  }
  return {
    platform,
    tagId,
    tagTitle,
    page: parseDiscoveryPage(params),
    refresh: parseDiscoveryRefresh(params),
  };
}

function chartDetailCacheKey(request: Request, chartId: string): Request {
  const url = new URL(
    `${DISCOVERY_CACHE_PATH_PREFIX}v${MUSIC_DISCOVERY_SCHEMA_VERSION}/chart/${chartId}`,
    new URL(request.url).origin,
  );
  return new Request(url.toString(), { method: "GET" });
}

function recommendSheetsCacheKey(request: Request, query: RecommendSheetsQuery): Request {
  const url = new URL(
    `${DISCOVERY_CACHE_PATH_PREFIX}v${MUSIC_DISCOVERY_SCHEMA_VERSION}/recommend-sheets`,
    new URL(request.url).origin,
  );
  url.searchParams.set("platform", query.platform);
  if (query.tagId) url.searchParams.set("tagId", query.tagId);
  if (query.tagTitle) url.searchParams.set("tagTitle", query.tagTitle);
  url.searchParams.set("page", String(query.page));
  return new Request(url.toString(), { method: "GET" });
}

async function deleteCachedDiscovery(cache: Cache | undefined, key: Request): Promise<void> {
  if (!cache || typeof cache.delete !== "function") return;
  try {
    await cache.delete(key);
  } catch {
    // Cache API failures must not fail the request.
  }
}

async function readCachedDiscovery<T>(
  cache: Cache | undefined,
  key: Request,
  validate: (value: unknown) => value is T,
): Promise<T | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(key);
    if (!hit) return null;
    const data = await hit.json() as Partial<CachedDiscoveryPayload<T>>;
    if (
      data.version !== MUSIC_DISCOVERY_SCHEMA_VERSION
      || typeof data.expiresAt !== "number"
      || !Number.isFinite(data.expiresAt)
      || data.expiresAt <= Date.now()
      || !validate(data.payload)
    ) {
      await deleteCachedDiscovery(cache, key);
      return null;
    }
    return data.payload as T;
  } catch {
    await deleteCachedDiscovery(cache, key);
    return null;
  }
}

async function writeCachedDiscovery<T>(
  cache: Cache | undefined,
  key: Request,
  payload: T,
  validate: (value: unknown) => value is T,
): Promise<void> {
  if (!cache || !validate(payload)) return;
  try {
    const envelope: CachedDiscoveryPayload<T> = {
      version: MUSIC_DISCOVERY_SCHEMA_VERSION,
      expiresAt: Date.now() + MUSIC_DISCOVERY_CACHE_TTL_MS,
      payload,
    };
    const response = new Response(JSON.stringify(envelope), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": `public, max-age=${Math.floor(MUSIC_DISCOVERY_CACHE_TTL_MS / 1000)}`,
      },
    });
    await cache.put(key, response);
  } catch {
    // Cache API failures must never fail an otherwise successful discovery response.
  }
}

function parseTrackIds(params: URLSearchParams): string[] {
  const raw = params.get("ids");
  if (raw === null) {
    throw new HttpError(400, "invalid_music_track_ids", "音乐曲目标识列表无效");
  }
  const parts = raw.split(",");
  if (parts.length === 0 || parts.length > MAX_BATCH_TRACK_IDS) {
    throw new HttpError(400, "invalid_music_track_ids", "音乐曲目标识列表无效");
  }
  const ids: string[] = [];
  for (const part of parts) {
    const id = part.trim();
    if (!isMusicTrackId(id)) {
      throw new HttpError(400, "invalid_music_track_ids", "音乐曲目标识列表无效");
    }
    ids.push(id);
  }
  return ids;
}

async function handleSearch(request: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(request, env);
  const query = parseSearchQuery(new URL(request.url).searchParams);
  const cache = defaultCache();
  const key = searchCacheKey(request, query);
  const cached = await readCachedSearch(cache, key);
  if (cached) return json(cached);
  const common = {
    keyword: query.keyword,
    page: query.page,
    limit: query.limit,
    ...(query.platform ? { platform: query.platform } : {}),
    ...(query.protocol ? { protocol: query.protocol } : {}),
    userId: auth.user.id,
  };
  const result: MusicSearchPayload = query.type === "music"
    ? await searchMusicCatalog(env, common)
    : await searchMusicEntities(env, { ...common, entityType: query.type });
  await writeCachedSearch(cache, key, result);
  return json(result);
}

async function handleRecommendations(request: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(request, env);
  const limit = boundedInt(
    new URL(request.url).searchParams.get("limit"),
    RECOMMENDATIONS_LIMIT_DEFAULT,
    1,
    RECOMMENDATIONS_LIMIT_MAX,
  );
  if (limit === null) {
    throw new HttpError(400, "invalid_music_recommendations", "音乐推荐参数无效");
  }
  return json(await getMusicRecommendations(env, auth.user.id, limit));
}

async function handleEntityDetail(request: Request, env: Env, path: string): Promise<Response> {
  const auth = await requireAuth(request, env);
  const entityId = decodePathId(
    path.slice(ENTITY_PREFIX.length),
    () => new HttpError(404, "music_entity_not_found", "音乐实体不存在"),
  );
  if (!isMusicEntityId(entityId)) {
    throw new HttpError(404, "music_entity_not_found", "音乐实体不存在");
  }
  const params = new URL(request.url).searchParams;
  const page = boundedInt(params.get("page"), 1, 1, ENTITY_PAGE_MAX);
  if (page === null) {
    throw new HttpError(400, "invalid_music_entity_page", "音乐实体分页参数无效");
  }
  const detail = await getMusicEntityDetail(env, entityId, page, auth.user.id);
  return json(detail);
}

async function handleCharts(request: Request, env: Env, path: string): Promise<Response> {
  const auth = await requireAuth(request, env);
  const params = new URL(request.url).searchParams;
  if (path === CHARTS_PATH) {
    const query = parseDiscoveryBaseQuery(params);
    const result = await listMusicCharts(env, query.platform, auth.user.id, {
      refresh: query.refresh,
    });
    return json(result);
  }

  const chartId = decodePathId(
    path.slice(CHARTS_PREFIX.length),
    () => new HttpError(404, "music_chart_not_found", "音乐榜单不存在"),
  );
  if (!isMusicChartId(chartId)) {
    throw new HttpError(404, "music_chart_not_found", "音乐榜单不存在");
  }
  const refresh = parseDiscoveryRefresh(params);
  const cache = defaultCache();
  const key = chartDetailCacheKey(request, chartId);
  const validateChartDetail = (value: unknown): value is MusicChartDetailResult => (
    isMusicChartDetailResult(value) && value.chart.id === chartId
  );
  const cached = refresh ? null : await readCachedDiscovery(cache, key, validateChartDetail);
  if (cached) return json(cached);
  const detail = await getMusicChartDetail(env, chartId, auth.user.id);
  await writeCachedDiscovery(cache, key, detail, validateChartDetail);
  return json(detail);
}

async function handleRecommendTags(request: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(request, env);
  const query = parseDiscoveryBaseQuery(new URL(request.url).searchParams);
  const result = await getMusicRecommendTags(env, query.platform, auth.user.id, {
    refresh: query.refresh,
  });
  return json(result);
}

async function handleRecommendSheets(request: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(request, env);
  const query = parseRecommendSheetsQuery(new URL(request.url).searchParams);
  const cache = defaultCache();
  const key = recommendSheetsCacheKey(request, query);
  const cached = query.refresh
    ? null
    : await readCachedDiscovery(cache, key, isMusicRecommendSheetsResult);
  if (cached) return json(cached);
  const result = await getMusicRecommendSheets(
    env,
    query.platform,
    {
      ...(query.tagId ? { id: query.tagId } : {}),
      ...(query.tagTitle ? { title: query.tagTitle } : {}),
    },
    query.page,
    auth.user.id,
  );
  await writeCachedDiscovery(cache, key, result, isMusicRecommendSheetsResult);
  return json(result);
}

async function handleHotSearch(request: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(request, env);
  const query = parseDiscoveryBaseQuery(new URL(request.url).searchParams);
  const result = await getMusicHotSearch(env, query.platform, auth.user.id, {
    refresh: query.refresh,
  });
  return json(result);
}

function decodePathId(raw: string, notFound: () => HttpError): string {
  if (!raw || raw.includes("/")) throw notFound();
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw notFound();
  }
  if (!decoded || decoded.length > 128 || decoded.includes("/") || /[\u0000-\u001f\u007f]/.test(decoded)) {
    throw notFound();
  }
  return decoded;
}

export async function musicRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const path = normalizedPath(pathname);
  const isSearch = path === SEARCH_PATH;
  const isRecommendations = path === RECOMMENDATIONS_PATH;
  const isCharts = path === CHARTS_PATH || path.startsWith(CHARTS_PREFIX);
  const isRecommendTags = path === RECOMMEND_TAGS_PATH;
  const isRecommendSheets = path === RECOMMEND_SHEETS_PATH;
  const isHotSearch = path === HOT_SEARCH_PATH;
  const isEntity = path.startsWith(ENTITY_PREFIX);
  const isTracks = path === TRACKS_PATH;
  const isLyric = path === LYRIC_PATH || path.startsWith(LYRIC_PREFIX);
  const isAudioInfo = path === AUDIO_INFO_PATH || path.startsWith(AUDIO_INFO_PREFIX);
  const isTrack = path.startsWith(TRACK_PREFIX);
  const isPlaylists = path === PLAYLISTS_PATH;
  const isPlaylist = path.startsWith(PLAYLIST_PREFIX);
  if (
    !isSearch
    && !isRecommendations
    && !isCharts
    && !isRecommendTags
    && !isRecommendSheets
    && !isHotSearch
    && !isEntity
    && !isTracks
    && !isLyric
    && !isAudioInfo
    && !isTrack
    && !isPlaylists
    && !isPlaylist
  ) {
    return null;
  }

  if (isSearch) {
    requireMethod(request, ["GET"]);
    return handleSearch(request, env);
  }

  if (isRecommendations) {
    requireMethod(request, ["GET"]);
    return handleRecommendations(request, env);
  }

  if (isCharts) {
    requireMethod(request, ["GET"]);
    return handleCharts(request, env, path);
  }

  if (isRecommendTags) {
    requireMethod(request, ["GET"]);
    return handleRecommendTags(request, env);
  }

  if (isRecommendSheets) {
    requireMethod(request, ["GET"]);
    return handleRecommendSheets(request, env);
  }

  if (isHotSearch) {
    requireMethod(request, ["GET"]);
    return handleHotSearch(request, env);
  }

  if (isEntity) {
    requireMethod(request, ["GET"]);
    return handleEntityDetail(request, env, path);
  }

  if (isTracks) {
    requireMethod(request, ["GET"]);
    await requireAuth(request, env);
    const ids = parseTrackIds(new URL(request.url).searchParams);
    const tracks = await getMusicTracksByIds(env, ids);
    return json({ tracks });
  }

  if (isLyric) {
    requireMethod(request, ["GET"]);
    const auth = await requireAuth(request, env);
    const trackId = decodePathId(
      path.slice(LYRIC_PREFIX.length),
      () => new HttpError(404, "music_track_not_found", "音乐曲目不存在"),
    );
    if (!isMusicTrackId(trackId)) {
      throw new HttpError(404, "music_track_not_found", "音乐曲目不存在");
    }
    const cache = defaultCache();
    const key = lyricCacheKey(request, trackId);
    const refresh = new URL(request.url).searchParams.get("refresh") === "1";
    const cached = refresh ? null : await readCachedLyric(cache, key);
    if (cached) return json(cached);
    const lyric = await resolveMusicLyric(env, trackId, auth.user.id);
    await writeCachedLyric(cache, key, lyric);
    return json(lyric);
  }

  if (isAudioInfo) {
    requireMethod(request, ["GET"]);
    const auth = await requireAuth(request, env);
    const trackId = decodePathId(
      path === AUDIO_INFO_PATH ? "" : path.slice(AUDIO_INFO_PREFIX.length),
      () => new HttpError(404, "music_track_not_found", "音乐曲目不存在"),
    );
    if (!isMusicTrackId(trackId)) {
      throw new HttpError(404, "music_track_not_found", "音乐曲目不存在");
    }
    const quality = new URL(request.url).searchParams.get("quality");
    const audioInfo = await resolveMusicAudioInfo(env, trackId, quality, auth.user.id);
    return json(audioInfo);
  }

  if (isTrack) {
    requireMethod(request, ["GET"]);
    await requireAuth(request, env);
    const id = decodePathId(
      path.slice(TRACK_PREFIX.length),
      () => new HttpError(404, "music_track_not_found", "音乐曲目不存在"),
    );
    const track = await getMusicTrack(env, id);
    if (!track) throw new HttpError(404, "music_track_not_found", "音乐曲目不存在");
    return json({ track });
  }

  if (isPlaylists) {
    const method = request.method.toUpperCase();
    if (method === "GET") {
      await requireAuth(request, env);
      return json({ playlists: await listMusicPlaylists(env) });
    }
    if (method === "POST") {
      const auth = await requireAdmin(request, env);
      await requireCsrf(request, auth);
      const body = await readJson<unknown>(request, PLAYLIST_BODY_LIMIT);
      const input = parseMusicPlaylistInput(body);
      const playlist = await createMusicPlaylist(env, input, auth.user.id);
      return json({ playlist }, 201);
    }
    throw new HttpError(405, "method_not_allowed", "请求方法不支持");
  }

  const playlistId = decodePathId(
    path.slice(PLAYLIST_PREFIX.length),
    () => new HttpError(404, "music_playlist_not_found", "歌单不存在"),
  );
  const method = request.method.toUpperCase();
  if (method === "GET") {
    await requireAuth(request, env);
    const playlist = await getMusicPlaylist(env, playlistId);
    if (!playlist) throw new HttpError(404, "music_playlist_not_found", "歌单不存在");
    return json({ playlist });
  }
  if (method === "PUT") {
    const auth = await requireAdmin(request, env);
    await requireCsrf(request, auth);
    const body = await readJson<unknown>(request, PLAYLIST_BODY_LIMIT);
    const input = parseMusicPlaylistInput(body);
    const playlist = await updateMusicPlaylist(env, playlistId, input);
    if (!playlist) throw new HttpError(404, "music_playlist_not_found", "歌单不存在");
    return json({ playlist });
  }
  throw new HttpError(405, "method_not_allowed", "请求方法不支持");
}
