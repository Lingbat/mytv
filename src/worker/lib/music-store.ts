import type { Env } from "../env";
import { sha256Hex } from "./crypto";
import { HttpError } from "./http";
import { validateSourceUrl } from "./safe-fetch";
import type { PlaybackResource, PlaybackResourceKind } from "./token";
import { sanitizeUpstreamHeaders } from "./upstream";

/**
 * Shared music library, playlist storage and resolver client.
 *
 * Search metadata is persisted in D1 so playback only needs an opaque track id
 * from the browser. Resolver URLs, request headers, script ids and meta_json
 * stay server-side and are never returned by public DTOs.
 */

export const MUSIC_PLAYBACK_VERSION_PREFIX = "music:";
export const MUSIC_SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
export const MUSIC_LYRIC_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MUSIC_AUDIO_INFO_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_MUSIC_PLAYLIST_ITEMS = 200;

const RESOLVER_TIMEOUT_MS = 30_000;
const MAX_RESOLVER_BODY_BYTES = 2 * 1024 * 1024;
const MAX_RESOLVER_BODY_CHARS = MAX_RESOLVER_BODY_BYTES;
const MAX_LYRIC_TEXT_BYTES = 256 * 1024;
const MUSIC_TRACK_BATCH_QUERY_SIZE = 80;
const MUSIC_RECOMMENDATION_ACCOUNT_LIMIT = 200;
const MUSIC_RECOMMENDATION_SEED_LIMIT = 60;
const MUSIC_RECOMMENDATION_CANDIDATE_LIMIT = 300;
const MAX_PLATFORM_LENGTH = 64;
const MAX_PLATFORM_ID_LENGTH = 512;
const MAX_TRACK_TEXT_LENGTH = 512;
const MAX_ARTWORK_LENGTH = 4096;
const MAX_SCRIPT_ID_LENGTH = 128;
const MAX_ALBUM_ID_LENGTH = 512;
const MAX_QUALITIES = 12;
const MAX_META_JSON_CHARS = 32 * 1024;
const MAX_PLAYLIST_TITLE_LENGTH = 120;
const MAX_PLAYLIST_DESCRIPTION_LENGTH = 2000;
const MAX_PLAYLIST_COVER_LENGTH = 2048;
const MAX_PLAYLIST_ID_LENGTH = 128;
const TRACK_ID_PATTERN = /^mu_[0-9a-f]{32}$/;
const ENTITY_ID_PATTERN = /^me_[0-9a-f]{32}$/;
const MAX_ENTITY_PLATFORM_ID_LENGTH = 256;
const MAX_ENTITY_DESCRIPTION_LENGTH = 2000;
const MAX_ENTITY_TRACK_COUNT = 1_000_000_000;
const QUALITY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_AUDIO_MIME_LENGTH = 100;
const MAX_AUDIO_CODEC_LENGTH = 128;
const MAX_AUDIO_PROBE_SOURCE_LENGTH = 64;
const MAX_AUDIO_BITRATE_KBPS = 2_000_000;
const MAX_AUDIO_SAMPLE_RATE_HZ = 1_000_000;
const MAX_AUDIO_BIT_DEPTH = 64;
const MAX_AUDIO_CHANNELS = 64;
const MAX_AUDIO_FILE_SIZE_BYTES = 1_000_000_000_000_000;
const MAX_AUDIO_DURATION_MS = 2_592_000_000;
const AUDIO_MIME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/;
const AUDIO_CODEC_PATTERN = /^[A-Za-z0-9._-]+$/;
const AUDIO_PROBE_SOURCE_PATTERN = /^[A-Za-z0-9._+-]+$/;
const LX_ONLY_PLATFORM_CODES = new Set(["qs"]);
const PLATFORM_ALIASES: Readonly<Record<MusicProtocol, Readonly<Record<string, string>>>> = {
  lx: { qishui: "qs" },
  musicfree: { qs: "qishui" },
};

export type MusicProtocol = "lx" | "musicfree";

export type MusicEntityType = "album" | "artist" | "playlist";

export interface MusicTrackDTO {
  id: string;
  protocol: MusicProtocol;
  platform: string;
  trackId: string;
  title: string;
  artist: string;
  album: string;
  artwork: string;
  durationMs: number;
  qualities: string[];
}

export interface MusicTopLikedTrackDTO extends MusicTrackDTO {
  likeCount: number;
  rank: number;
}

export interface MusicRecommendationsDTO {
  forYou: MusicTrackDTO[];
  discover: MusicTrackDTO[];
  topLiked: MusicTopLikedTrackDTO[];
  personalized: boolean;
}

export interface MusicPlaylistSummary {
  id: string;
  title: string;
  description: string;
  cover: string;
  trackCount: number;
  updatedAt: number;
}

export interface MusicPlaylistDetail extends MusicPlaylistSummary {
  tracks: MusicTrackDTO[];
}

export interface MusicPlaylistInput {
  title: string;
  description: string;
  cover: string;
  /** Complete ordered track-id list for full replacement. */
  items: string[];
}

export interface MusicSearchOptions {
  keyword: string;
  page: number;
  limit: number;
  platform?: string;
  protocol?: MusicProtocol;
  userId?: string;
}

export interface MusicSearchResult {
  items: MusicTrackDTO[];
  hasMore: boolean;
  total?: number;
}

export interface MusicEntityDTO {
  id: string;
  entityType: MusicEntityType;
  protocol: MusicProtocol;
  platform: string;
  trackId: string;
  title: string;
  artist: string;
  artwork: string;
  description: string;
  trackCount: number;
}

export interface MusicEntitySearchOptions {
  keyword: string;
  page: number;
  limit: number;
  entityType: MusicEntityType;
  platform?: string;
  protocol?: MusicProtocol;
  userId?: string;
}

export interface MusicEntitySearchResult {
  items: MusicEntityDTO[];
  hasMore: boolean;
  total?: number;
}

export interface MusicEntityDetailResult {
  entity: MusicEntityDTO;
  tracks: MusicTrackDTO[];
  hasMore: boolean;
}

export interface MusicLyricResult {
  lyric: string;
  tlyric: string;
  available: boolean;
}

export interface MusicAudioInfoDTO {
  trackId: string;
  quality: string;
  kind: "progressive" | "hls";
  mime: string;
  codec: string;
  bitrateKbps: number | null;
  sampleRateHz: number | null;
  bitDepth: number | null;
  channels: number | null;
  fileSizeBytes: number | null;
  durationMs: number | null;
  probeSource: string;
  probedAt: number;
  expiresAt: number;
  cached: boolean;
}

export interface ResolvedMusicPlayback {
  versionId: string;
  channelIndex: 0;
  lineIndex: 0;
  lineCount: 1;
  streamId: string;
  resource: PlaybackResource;
  trackId: string;
  mime?: string;
  codec?: string;
}

interface MusicTrackRow {
  id: string;
  protocol: string;
  platform: string;
  platform_id: string;
  script_id: string;
  title: string;
  artist: string;
  album: string;
  album_id: string;
  artwork: string;
  duration_ms: number;
  qualities_json: string;
  meta_json: string;
  created_at: number;
  updated_at: number;
}

interface MusicPlaylistRow {
  id: string;
  title: string;
  description: string;
  cover: string;
  updated_at: number;
  track_count?: number;
}

interface MusicEntityRow {
  id: string;
  entity_type: string;
  protocol: string;
  platform: string;
  platform_id: string;
  script_id: string;
  title: string;
  artist: string;
  artwork: string;
  description: string;
  track_count: number;
  meta_json: string;
  created_at: number;
  updated_at: number;
}

interface MusicAudioInfoRow {
  track_id: string;
  quality: string;
  kind: string;
  mime: string;
  codec: string;
  bitrate_kbps: number | null;
  sample_rate_hz: number | null;
  bit_depth: number | null;
  channels: number | null;
  file_size_bytes: number | null;
  duration_ms: number | null;
  probe_source: string;
  probed_at: number;
  expires_at: number;
}

type UpsertMusicTrackRow = MusicTrackRow;

interface ResolverEndpoint {
  binding: NonNullable<Env["LX_RESOLVER"]> | null;
  baseUrl: string;
  token: string | null;
  pathPrefix: string;
}

interface ResolverReply {
  status: number;
  body: Record<string, unknown> | null;
}

const TRACK_COLUMNS = `id, protocol, platform, platform_id, script_id, title, artist,
  album, album_id, artwork, duration_ms, qualities_json, meta_json, created_at, updated_at`;
const ENTITY_COLUMNS = `id, entity_type, protocol, platform, platform_id, script_id,
  title, artist, artwork, description, track_count, meta_json, created_at, updated_at`;

function resolverUnavailable(): HttpError {
  return new HttpError(503, "music_resolver_unavailable", "音乐解析服务暂不可用");
}

function resolverTimeout(): HttpError {
  return new HttpError(504, "music_resolver_timeout", "音乐解析服务请求超时");
}

function searchFailed(): HttpError {
  return new HttpError(502, "music_search_failed", "音乐搜索失败，请稍后重试");
}

function entityFailed(): HttpError {
  return new HttpError(502, "music_entity_failed", "音乐实体详情获取失败，请稍后重试");
}

function entityNotFound(): HttpError {
  return new HttpError(404, "music_entity_not_found", "音乐实体不存在");
}

function entityNotSupported(message = "当前平台暂不支持该音乐实体"): HttpError {
  return new HttpError(404, "music_entity_not_supported", message);
}

function resolveFailed(): HttpError {
  return new HttpError(502, "music_resolve_failed", "音乐播放地址解析失败，请切换音质或稍后重试");
}

function lyricFailed(): HttpError {
  return new HttpError(502, "music_lyric_failed", "音乐歌词获取失败，请稍后重试");
}

function lyricInvalidResponse(message = "音乐歌词响应格式无效"): HttpError {
  return new HttpError(502, "music_lyric_invalid_response", message);
}

function audioInfoFailed(): HttpError {
  return new HttpError(502, "music_audio_info_failed", "音乐音频信息获取失败，请稍后重试");
}

function invalidPlaylist(message = "歌单内容无效"): HttpError {
  return new HttpError(400, "invalid_music_playlist", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function singleLine(value: unknown, maxLength: number): string {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, maxLength);
}

function multilineText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\u0000/g, "").replace(/\r\n?/g, "\n").trim().slice(0, maxLength);
}

function normalizeProtocol(value: unknown): MusicProtocol | null {
  return value === "lx" || value === "musicfree" ? value : null;
}

function normalizeEntityType(value: unknown): MusicEntityType | null {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (raw === "album" || raw === "artist" || raw === "playlist") return raw;
  // The resolver speaks MusicFree's `sheet`; the Worker API exposes `playlist`.
  if (raw === "sheet") return "playlist";
  return null;
}

function normalizeQualities(raw: unknown): string[] {
  const source = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of source) {
    const item = singleLine(entry, 64);
    if (!item || !QUALITY_PATTERN.test(item)) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= MAX_QUALITIES) break;
  }
  return out;
}

function parseStoredQualities(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const qualities = normalizeQualities(parsed);
    return qualities.length > 0 ? qualities : ["auto"];
  } catch {
    return ["auto"];
  }
}

function parseStoredMeta(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const META_ESSENTIAL_KEYS = [
  "id", "songmid", "songMid", "strMediaMid", "hash", "rid", "mid", "songId",
  "trackId", "platformId", "name", "title", "artist", "singer", "album",
  "albumId", "album_id", "artwork", "pic", "img", "duration", "durationMs",
  "interval", "quality", "qualities", "qualitys", "source", "sourceId", "type",
];

const ENTITY_META_ESSENTIAL_KEYS = [
  "id", "platformId", "albumId", "artistId", "sheetId", "playlistId", "mid", "hash", "rid",
  "name", "title", "albumName", "artistName", "sheetName", "playlistName", "nickname",
  "artist", "singer", "creator", "author", "artwork", "cover", "pic", "img", "avatar", "icon",
  "description", "desc", "intro", "introduction", "trackCount", "songCount", "count", "total",
  "worksCount", "page", "source", "sourceId", "type", "protocol", "platform", "entityType",
];

function safeJsonObject(
  raw: unknown,
  essentialKeys: readonly string[] = META_ESSENTIAL_KEYS,
): string {
  if (!isRecord(raw)) return "{}";
  try {
    const text = JSON.stringify(raw);
    if (text && text.length <= MAX_META_JSON_CHARS) return text;
    // Oversized plugin metadata is common (e.g. large HTML/description fields).
    // Keep only the fields needed by getMediaSource/musicUrl rather than
    // silently storing an unusable empty object.
    const compact: Record<string, unknown> = {};
    for (const key of essentialKeys) {
      if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
      const value = raw[key];
      if (value === undefined) continue;
      try {
        const encoded = JSON.stringify(value);
        if (encoded && encoded.length <= 2048) compact[key] = JSON.parse(encoded);
      } catch {
        /* skip malformed optional metadata */
      }
    }
    const compactText = JSON.stringify(compact);
    return compactText.length <= MAX_META_JSON_CHARS ? compactText : "{}";
  } catch {
    return "{}";
  }
}

function durationMs(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(Math.round(raw), 7 * 24 * 60 * 60 * 1000);
}

/** Stable public music track id: mu_ + first 32 hex chars of sha256(protocol/platform/platform_id). */
export async function musicTrackId(
  protocol: MusicProtocol,
  platform: string,
  platformId: string,
): Promise<string> {
  const digest = await sha256Hex(JSON.stringify([protocol, platform, platformId]));
  return `mu_${digest.slice(0, 32)}`;
}

export function isMusicTrackId(value: unknown): value is string {
  return typeof value === "string" && TRACK_ID_PATTERN.test(value);
}

/**
 * Stable public music entity id: me_ + first 32 hex chars of
 * sha256(JSON.stringify([entityType, protocol, platform, platformId])).
 */
export async function musicEntityId(
  entityType: MusicEntityType,
  protocol: MusicProtocol,
  platform: string,
  platformId: string,
): Promise<string> {
  const digest = await sha256Hex(
    JSON.stringify([entityType, protocol, platform, platformId]),
  );
  return `me_${digest.slice(0, 32)}`;
}

export function isMusicEntityId(value: unknown): value is string {
  return typeof value === "string" && ENTITY_ID_PATTERN.test(value);
}

export function musicPlaybackVersionId(trackId: string): string {
  if (!isMusicTrackId(trackId)) {
    throw new HttpError(400, "invalid_music_track", "音乐曲目标识无效");
  }
  return MUSIC_PLAYBACK_VERSION_PREFIX + trackId;
}

export function parseMusicPlaybackVersionId(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith(MUSIC_PLAYBACK_VERSION_PREFIX)) return null;
  const trackId = value.slice(MUSIC_PLAYBACK_VERSION_PREFIX.length);
  return isMusicTrackId(trackId) ? trackId : null;
}

/**
 * Search metadata comes from MusicFree plugins by default because most LX
 * scripts only implement `musicUrl`. The `qs` platform is LX-only; Worker
 * search also falls back to the other protocol when the primary has no result.
 */
export function defaultMusicSearchProtocol(platform?: string): MusicProtocol {
  const normalized = platform?.trim().toLowerCase() || "";
  return LX_ONLY_PLATFORM_CODES.has(normalized) ? "lx" : "musicfree";
}

function resolverPlatform(protocol: MusicProtocol, platform?: string): string | undefined {
  const normalized = platform?.trim().toLowerCase() || "";
  if (!normalized) return undefined;
  return PLATFORM_ALIASES[protocol][normalized] ?? normalized;
}

function getResolverEndpoint(env: Env): ResolverEndpoint {
  const token = typeof env.LX_RESOLVER_TOKEN === "string" ? env.LX_RESOLVER_TOKEN.trim() : "";
  if (env.LX_RESOLVER) {
    return {
      binding: env.LX_RESOLVER,
      baseUrl: "https://lx-resolver.internal",
      token: token || null,
      pathPrefix: "/v1",
    };
  }
  const rawUrl = typeof env.LX_RESOLVER_URL === "string" ? env.LX_RESOLVER_URL.trim() : "";
  if (!rawUrl || !token) throw resolverUnavailable();
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw resolverUnavailable();
  }
  const loopback = parsed.hostname === "localhost"
    || parsed.hostname === "127.0.0.1"
    || parsed.hostname === "::1"
    || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw resolverUnavailable();
  }
  parsed.search = "";
  parsed.hash = "";
  return {
    binding: null,
    baseUrl: parsed.toString().replace(/\/+$/, ""),
    token,
    pathPrefix: "",
  };
}

async function readBoundedResolverText(response: Response): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared) || Number(declared) > MAX_RESOLVER_BODY_BYTES) {
      try { await response.body?.cancel(); } catch { /* ignore cancellation */ }
      throw new HttpError(502, "music_resolver_invalid_response", "音乐解析服务返回内容过大");
    }
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_RESOLVER_BODY_BYTES) {
      throw new HttpError(502, "music_resolver_invalid_response", "音乐解析服务返回内容过大");
    }
    const text = new TextDecoder("utf-8").decode(buffer);
    if (text.length > MAX_RESOLVER_BODY_CHARS) {
      throw new HttpError(502, "music_resolver_invalid_response", "音乐解析服务返回内容过大");
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_RESOLVER_BODY_BYTES) {
        try { await reader.cancel(); } catch { /* ignore cancellation */ }
        throw new HttpError(502, "music_resolver_invalid_response", "音乐解析服务返回内容过大");
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore lock cleanup */ }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder("utf-8").decode(merged);
  if (text.length > MAX_RESOLVER_BODY_CHARS) {
    throw new HttpError(502, "music_resolver_invalid_response", "音乐解析服务返回内容过大");
  }
  return text;
}

async function postResolver(
  env: Env,
  path: "/search" | "/resolve" | "/lyric" | "/entity" | "/audio-info",
  payload: Record<string, unknown>,
  userId?: string,
): Promise<ResolverReply> {
  const endpoint = getResolverEndpoint(env);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (endpoint.token) headers.authorization = `Bearer ${endpoint.token}`;
  if (endpoint.binding) {
    const user = singleLine(userId, 128);
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(user)) {
      throw resolverUnavailable();
    }
    headers["x-mytv-user"] = user;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESOLVER_TIMEOUT_MS);
  let response: Response;
  try {
    const input = `${endpoint.baseUrl}${endpoint.pathPrefix}${path}`;
    const init: RequestInit = {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    };
    response = endpoint.binding ? await endpoint.binding.fetch(input, init) : await fetch(input, init);
  } catch {
    if (controller.signal.aborted) throw resolverTimeout();
    throw resolverUnavailable();
  } finally {
    clearTimeout(timer);
  }

  let text: string;
  try {
    text = await readBoundedResolverText(response);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "music_resolver_invalid_response", "音乐解析服务返回内容过大");
  }
  let parsed: unknown = null;
  if (text.trim()) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }
  const body = isRecord(parsed) ? parsed : null;
  if (response.status === 401 || response.status === 403) throw resolverUnavailable();
  if (!body) {
    if (path === "/lyric" || path === "/entity" || path === "/audio-info") {
      if (response.status === 503) throw resolverUnavailable();
      if (response.status === 504) throw resolverTimeout();
    } else if (response.status >= 500) {
      throw resolverUnavailable();
    }
    throw new HttpError(502, "music_resolver_invalid_response", "音乐解析服务返回格式无效");
  }
  return { status: response.status, body };
}

function resolverFailure(
  reply: ResolverReply,
  context: "search" | "resolve" | "lyric" | "entity" | "entity_search" | "audio_info",
): HttpError {
  const code = typeof reply.body?.code === "string" ? reply.body.code : "";
  if (code === "timeout") return resolverTimeout();
  if (reply.status === 503 || code === "resolver_unavailable") return resolverUnavailable();
  if (context === "entity_search") {
    if (code === "not_supported" || code === "no_source") {
      return entityNotSupported("当前平台暂不支持该类型搜索");
    }
    if (reply.status === 504) return resolverTimeout();
    return searchFailed();
  }
  if (context === "entity") {
    if (code === "not_supported") return entityNotSupported();
    if (code === "no_source") return entityNotFound();
    if (reply.status === 504) return resolverTimeout();
    return entityFailed();
  }
  if (context === "search") return searchFailed();
  if (context === "lyric") {
    if (reply.status === 504) return resolverTimeout();
    return lyricFailed();
  }
  if (context === "audio_info") {
    if (reply.status === 504) return resolverTimeout();
    if (code === "no_source") {
      return new HttpError(404, "music_source_not_found", "未找到可用的音乐播放源");
    }
    return audioInfoFailed();
  }
  if (code === "no_source") {
    return new HttpError(404, "music_source_not_found", "未找到可用的音乐播放源");
  }
  return resolveFailed();
}

function isResolverSuccess(reply: ResolverReply): boolean {
  if (reply.status < 200 || reply.status >= 300) return false;
  return reply.body?.ok !== false;
}

function trackDtoFromRow(row: MusicTrackRow): MusicTrackDTO {
  return {
    id: row.id,
    protocol: normalizeProtocol(row.protocol) ?? "lx",
    platform: row.platform,
    trackId: row.platform_id,
    title: row.title,
    artist: row.artist,
    album: row.album,
    artwork: row.artwork,
    durationMs: Number.isFinite(Number(row.duration_ms)) ? Math.max(0, Math.round(Number(row.duration_ms))) : 0,
    qualities: parseStoredQualities(row.qualities_json),
  };
}

interface NormalizedTrack {
  row: UpsertMusicTrackRow;
  dto: MusicTrackDTO;
}

async function normalizeSearchItem(
  raw: unknown,
  fallbackProtocol: MusicProtocol,
): Promise<NormalizedTrack | null> {
  if (!isRecord(raw)) return null;
  const protocol = normalizeProtocol(raw.protocol) ?? fallbackProtocol;
  const platform = singleLine(raw.platform, MAX_PLATFORM_LENGTH);
  const platformId = singleLine(
    raw.platformId ?? raw.platform_id ?? raw.id,
    MAX_PLATFORM_ID_LENGTH,
  );
  if (!platform || !platformId) return null;

  const scriptId = singleLine(raw.scriptId ?? raw.script_id, MAX_SCRIPT_ID_LENGTH);
  const title = singleLine(raw.title, MAX_TRACK_TEXT_LENGTH);
  const artist = singleLine(raw.artist, MAX_TRACK_TEXT_LENGTH);
  const album = singleLine(raw.album, MAX_TRACK_TEXT_LENGTH);
  const meta = isRecord(raw.meta)
    ? raw.meta
    : isRecord(raw.musicInfo)
      ? raw.musicInfo
      : {};
  const albumId = singleLine(
    raw.albumId ?? raw.album_id ?? raw.albumsId ?? meta.albumId ?? meta.album_id,
    MAX_ALBUM_ID_LENGTH,
  );
  const artwork = singleLine(raw.artwork ?? raw.cover, MAX_ARTWORK_LENGTH);
  const duration = durationMs(raw.durationMs ?? raw.duration);
  const qualities = normalizeQualities(raw.qualities ?? raw.qualitys ?? raw.quality);
  const id = await musicTrackId(protocol, platform, platformId);
  const now = Date.now();
  const row: UpsertMusicTrackRow = {
    id,
    protocol,
    platform,
    platform_id: platformId,
    script_id: scriptId,
    title,
    artist,
    album,
    album_id: albumId,
    artwork,
    duration_ms: duration,
    qualities_json: JSON.stringify(qualities),
    meta_json: safeJsonObject(meta),
    created_at: now,
    updated_at: now,
  };
  return { row, dto: trackDtoFromRow(row) };
}

async function upsertMusicTracks(env: Env, rows: UpsertMusicTrackRow[]): Promise<void> {
  if (rows.length === 0) return;
  const statements = rows.map((row) => env.DB.prepare(
    `INSERT INTO music_tracks
       (id, protocol, platform, platform_id, script_id, title, artist, album, album_id,
        artwork, duration_ms, qualities_json, meta_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(protocol, platform, platform_id) DO UPDATE SET
       script_id = CASE WHEN excluded.script_id <> '' THEN excluded.script_id ELSE music_tracks.script_id END,
       title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE music_tracks.title END,
       artist = CASE WHEN excluded.artist <> '' THEN excluded.artist ELSE music_tracks.artist END,
       album = CASE WHEN excluded.album <> '' THEN excluded.album ELSE music_tracks.album END,
       album_id = CASE WHEN excluded.album_id <> '' THEN excluded.album_id ELSE music_tracks.album_id END,
       artwork = CASE WHEN excluded.artwork <> '' THEN excluded.artwork ELSE music_tracks.artwork END,
       duration_ms = CASE WHEN excluded.duration_ms > 0 THEN excluded.duration_ms ELSE music_tracks.duration_ms END,
       qualities_json = CASE WHEN excluded.qualities_json NOT IN ('', '[]') THEN excluded.qualities_json ELSE music_tracks.qualities_json END,
       meta_json = CASE WHEN excluded.meta_json NOT IN ('', '{}') THEN excluded.meta_json ELSE music_tracks.meta_json END,
       updated_at = excluded.updated_at`,
  ).bind(
    row.id,
    row.protocol,
    row.platform,
    row.platform_id,
    row.script_id,
    row.title,
    row.artist,
    row.album,
    row.album_id,
    row.artwork,
    row.duration_ms,
    row.qualities_json,
    row.meta_json,
    row.created_at,
    row.updated_at,
  ));
  await env.DB.batch(statements);
}

/**
 * Search through the configured resolver, upsert normalized tracks into D1,
 * and return the public DTOs. Cache API is handled by the route layer.
 */
async function normalizeSearchReply(
  env: Env,
  reply: ResolverReply,
  fallbackProtocol: MusicProtocol,
  limit: number,
): Promise<MusicSearchResult | null> {
  if (!isResolverSuccess(reply) || !Array.isArray(reply.body?.items)) return null;
  const rowsById = new Map<string, NormalizedTrack>();
  for (const raw of reply.body.items as unknown[]) {
    const normalized = await normalizeSearchItem(raw, fallbackProtocol);
    if (!normalized) continue;
    // Later duplicate entries update metadata while preserving first position.
    rowsById.set(normalized.row.id, normalized);
  }
  await upsertMusicTracks(env, [...rowsById.values()].map((entry) => entry.row));

  const allItems = [...rowsById.values()].map((entry) => entry.dto);
  const items = allItems.slice(0, limit);
  const hasMore = reply.body?.hasMore === true || allItems.length > items.length;
  const total = typeof reply.body?.total === "number"
    && Number.isFinite(reply.body.total)
    && reply.body.total >= 0
    ? Math.round(reply.body.total)
    : undefined;
  return {
    items,
    hasMore,
    ...(total === undefined ? {} : { total }),
  };
}

export async function searchMusicCatalog(
  env: Env,
  options: MusicSearchOptions,
): Promise<MusicSearchResult> {
  const explicitProtocol = options.protocol;
  const primary = explicitProtocol ?? defaultMusicSearchProtocol(options.platform);
  const protocols: MusicProtocol[] = explicitProtocol
    ? [explicitProtocol]
    : [primary, primary === "musicfree" ? "lx" : "musicfree"];
  let emptyResult: MusicSearchResult | null = null;
  let lastError: HttpError | null = null;

  for (const protocol of protocols) {
    const platform = resolverPlatform(protocol, options.platform);
    let reply: ResolverReply;
    try {
      reply = await postResolver(env, "/search", {
        protocol,
        ...(platform ? { platform } : {}),
        keyword: options.keyword,
        page: options.page,
        type: "music",
      }, options.userId);
    } catch (error) {
      const failure = error instanceof HttpError
        ? error
        : new HttpError(503, "music_resolver_unavailable", "音乐解析服务暂不可用");
      if (
        failure.code === "music_resolver_unavailable"
        || failure.code === "music_resolver_timeout"
      ) {
        throw failure;
      }
      lastError = failure;
      continue;
    }

    const normalized = await normalizeSearchReply(env, reply, protocol, options.limit);
    if (!normalized) {
      lastError = resolverFailure(reply, "search");
      continue;
    }
    if (normalized.items.length > 0 || !explicitProtocol) {
      if (normalized.items.length > 0) return normalized;
      if (!emptyResult) emptyResult = normalized;
      continue;
    }
    return normalized;
  }

  if (emptyResult) return emptyResult;
  throw lastError ?? searchFailed();
}

function entityDtoFromRow(row: MusicEntityRow): MusicEntityDTO {
  return {
    id: row.id,
    entityType: normalizeEntityType(row.entity_type) ?? "playlist",
    protocol: normalizeProtocol(row.protocol) ?? "lx",
    platform: row.platform,
    trackId: row.platform_id,
    title: row.title,
    artist: row.artist,
    artwork: row.artwork,
    description: row.description,
    trackCount: Number.isFinite(Number(row.track_count))
      ? Math.max(0, Math.round(Number(row.track_count)))
      : 0,
  };
}

interface NormalizedEntity {
  row: MusicEntityRow;
  dto: MusicEntityDTO;
}

/** Join string arrays / `{name}` objects from raw plugin payloads into one line. */
function entityText(value: unknown, maxLength: number): string {
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const entry of value) {
      const text = entityText(entry, maxLength);
      if (text) parts.push(text);
    }
    return parts.join(" / ").slice(0, maxLength);
  }
  if (isRecord(value)) {
    return entityText(value.name ?? value.title ?? value.nickname, maxLength);
  }
  return singleLine(value, maxLength);
}

function entityArtwork(value: unknown): string {
  if (isRecord(value)) {
    return singleLine(
      value.url ?? value.src ?? value.picUrl ?? value.pic ?? value.cover ?? value.avatar ?? value.icon,
      MAX_ARTWORK_LENGTH,
    );
  }
  return singleLine(value, MAX_ARTWORK_LENGTH);
}

function readEntityTrackCount(containers: readonly Record<string, unknown>[]): number {
  for (const container of containers) {
    const value = container.trackCount
      ?? container.track_count
      ?? container.songCount
      ?? container.song_count
      ?? container.count;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return Math.min(Math.round(value), MAX_ENTITY_TRACK_COUNT);
    }
    if (typeof value === "string" && /^\d{1,9}$/.test(value.trim())) {
      return Math.min(Number(value.trim()), MAX_ENTITY_TRACK_COUNT);
    }
  }
  return 0;
}

async function normalizeEntityItem(
  raw: unknown,
  fallbackProtocol: MusicProtocol,
  fallbackEntityType: MusicEntityType,
): Promise<NormalizedEntity | null> {
  if (!isRecord(raw)) return null;
  const protocol = normalizeProtocol(raw.protocol) ?? fallbackProtocol;
  const platform = singleLine(raw.platform, MAX_PLATFORM_LENGTH);
  const platformId = singleLine(
    raw.platformId ?? raw.platform_id ?? raw.id
      ?? raw.albumId ?? raw.artistId ?? raw.sheetId ?? raw.playlistId,
    MAX_ENTITY_PLATFORM_ID_LENGTH,
  );
  const title = entityText(
    raw.title ?? raw.name ?? raw.albumName ?? raw.artistName ?? raw.sheetName ?? raw.playlistName,
    MAX_TRACK_TEXT_LENGTH,
  );
  // Entity metadata without a platform id or title cannot be stored or resolved.
  if (!platform || !platformId || !title) return null;

  const entityType = normalizeEntityType(raw.entityType) ?? fallbackEntityType;
  const scriptId = singleLine(raw.scriptId ?? raw.script_id, MAX_SCRIPT_ID_LENGTH);
  const artist = entityText(
    raw.artist ?? raw.singer ?? raw.creator ?? raw.author,
    MAX_TRACK_TEXT_LENGTH,
  );
  const artwork = entityArtwork(raw.artwork ?? raw.cover ?? raw.pic ?? raw.img ?? raw.picture);
  const description = multilineText(
    raw.description ?? raw.desc ?? raw.intro ?? raw.introduction,
    MAX_ENTITY_DESCRIPTION_LENGTH,
  );
  // The resolver merges the original plugin payload into `meta`; keep it
  // server-side so the detail endpoint can hand it back as `musicInfo`.
  const meta = isRecord(raw.meta)
    ? raw.meta
    : isRecord(raw.musicInfo)
      ? raw.musicInfo
      : raw;
  const id = await musicEntityId(entityType, protocol, platform, platformId);
  const now = Date.now();
  const row: MusicEntityRow = {
    id,
    entity_type: entityType,
    protocol,
    platform,
    platform_id: platformId,
    script_id: scriptId,
    title,
    artist,
    artwork,
    description,
    track_count: readEntityTrackCount([raw, meta]),
    meta_json: safeJsonObject(meta, ENTITY_META_ESSENTIAL_KEYS),
    created_at: now,
    updated_at: now,
  };
  return { row, dto: entityDtoFromRow(row) };
}

async function upsertMusicEntities(env: Env, rows: MusicEntityRow[]): Promise<void> {
  if (rows.length === 0) return;
  const statements = rows.map((row) => env.DB.prepare(
    `INSERT INTO music_entities
       (id, entity_type, protocol, platform, platform_id, script_id, title, artist,
        artwork, description, track_count, meta_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(entity_type, protocol, platform, platform_id) DO UPDATE SET
       script_id = CASE WHEN excluded.script_id <> '' THEN excluded.script_id ELSE music_entities.script_id END,
       title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE music_entities.title END,
       artist = CASE WHEN excluded.artist <> '' THEN excluded.artist ELSE music_entities.artist END,
       artwork = CASE WHEN excluded.artwork <> '' THEN excluded.artwork ELSE music_entities.artwork END,
       description = CASE WHEN excluded.description <> '' THEN excluded.description ELSE music_entities.description END,
       track_count = CASE WHEN excluded.track_count > 0 THEN excluded.track_count ELSE music_entities.track_count END,
       meta_json = CASE WHEN excluded.meta_json NOT IN ('', '{}') THEN excluded.meta_json ELSE music_entities.meta_json END,
       updated_at = excluded.updated_at`,
  ).bind(
    row.id,
    row.entity_type,
    row.protocol,
    row.platform,
    row.platform_id,
    row.script_id,
    row.title,
    row.artist,
    row.artwork,
    row.description,
    row.track_count,
    row.meta_json,
    row.created_at,
    row.updated_at,
  ));
  await env.DB.batch(statements);
}

/**
 * Normalize a resolver entity-search reply, upsert the entities into D1 and
 * return public DTOs. Cache API is handled by the route layer.
 */
async function normalizeEntitySearchReply(
  env: Env,
  reply: ResolverReply,
  fallbackProtocol: MusicProtocol,
  fallbackEntityType: MusicEntityType,
  limit: number,
): Promise<MusicEntitySearchResult | null> {
  if (!isResolverSuccess(reply) || !Array.isArray(reply.body?.items)) return null;
  const rowsById = new Map<string, NormalizedEntity>();
  for (const raw of reply.body.items as unknown[]) {
    const normalized = await normalizeEntityItem(raw, fallbackProtocol, fallbackEntityType);
    if (!normalized) continue;
    // Later duplicate entries update metadata while preserving first position.
    rowsById.set(normalized.row.id, normalized);
  }
  await upsertMusicEntities(env, [...rowsById.values()].map((entry) => entry.row));

  const allItems = [...rowsById.values()].map((entry) => entry.dto);
  const items = allItems.slice(0, limit);
  const hasMore = reply.body?.hasMore === true || allItems.length > items.length;
  const total = typeof reply.body?.total === "number"
    && Number.isFinite(reply.body.total)
    && reply.body.total >= 0
    ? Math.round(reply.body.total)
    : undefined;
  return {
    items,
    hasMore,
    ...(total === undefined ? {} : { total }),
  };
}

/**
 * Search albums/artists/playlists through the resolver (`/search` with the
 * mapped type), upsert normalized entities and return public entity DTOs.
 * Playlists map to MusicFree's `sheet` search type at the resolver boundary.
 */
export async function searchMusicEntities(
  env: Env,
  options: MusicEntitySearchOptions,
): Promise<MusicEntitySearchResult> {
  const explicitProtocol = options.protocol;
  const primary = explicitProtocol ?? defaultMusicSearchProtocol(options.platform);
  const protocols: MusicProtocol[] = explicitProtocol
    ? [explicitProtocol]
    : [primary, primary === "musicfree" ? "lx" : "musicfree"];
  const resolverType = options.entityType === "playlist" ? "sheet" : options.entityType;
  let emptyResult: MusicEntitySearchResult | null = null;
  let lastError: HttpError | null = null;

  for (const protocol of protocols) {
    const platform = resolverPlatform(protocol, options.platform);
    let reply: ResolverReply;
    try {
      reply = await postResolver(env, "/search", {
        protocol,
        ...(platform ? { platform } : {}),
        keyword: options.keyword,
        page: options.page,
        type: resolverType,
      }, options.userId);
    } catch (error) {
      const failure = error instanceof HttpError
        ? error
        : new HttpError(503, "music_resolver_unavailable", "音乐解析服务暂不可用");
      if (
        failure.code === "music_resolver_unavailable"
        || failure.code === "music_resolver_timeout"
      ) {
        throw failure;
      }
      lastError = failure;
      continue;
    }

    const normalized = await normalizeEntitySearchReply(
      env,
      reply,
      protocol,
      options.entityType,
      options.limit,
    );
    if (!normalized) {
      lastError = resolverFailure(reply, "entity_search");
      continue;
    }
    if (normalized.items.length > 0 || !explicitProtocol) {
      if (normalized.items.length > 0) return normalized;
      if (!emptyResult) emptyResult = normalized;
      continue;
    }
    return normalized;
  }

  if (emptyResult) return emptyResult;
  throw lastError ?? searchFailed();
}

async function getMusicEntityRow(env: Env, entityId: string): Promise<MusicEntityRow | null> {
  if (!isMusicEntityId(entityId)) return null;
  return env.DB.prepare(
    `SELECT ${ENTITY_COLUMNS} FROM music_entities WHERE id = ? LIMIT 1`,
  )
    .bind(entityId)
    .first<MusicEntityRow>();
}

/**
 * Load a stored album/artist/playlist, fetch its tracks from the resolver
 * `/entity` endpoint, upsert those tracks into `music_tracks` (so they flow
 * through the existing playback pipeline) and return the public payload.
 */
export async function getMusicEntityDetail(
  env: Env,
  entityId: string,
  page: number,
  userId?: string,
): Promise<MusicEntityDetailResult> {
  const row = await getMusicEntityRow(env, entityId);
  if (!row) throw entityNotFound();
  const entityType = normalizeEntityType(row.entity_type);
  const protocol = normalizeProtocol(row.protocol);
  if (!entityType || !protocol) throw entityNotFound();
  const storedMeta = parseStoredMeta(row.meta_json);
  const musicInfo: Record<string, unknown> = Object.keys(storedMeta).length > 0
    ? storedMeta
    : { id: row.platform_id };

  const reply = await postResolver(env, "/entity", {
    protocol,
    platform: row.platform,
    entityType: entityType === "playlist" ? "sheet" : entityType,
    entityId: row.platform_id,
    ...(row.script_id ? { scriptId: row.script_id } : {}),
    page,
    musicInfo,
  }, userId);
  if (!isResolverSuccess(reply) || !reply.body) {
    throw resolverFailure(reply, "entity");
  }

  const rowsById = new Map<string, NormalizedTrack>();
  const rawItems = Array.isArray(reply.body.items) ? reply.body.items as unknown[] : [];
  for (const raw of rawItems) {
    const normalized = await normalizeSearchItem(raw, protocol);
    if (!normalized) continue;
    // Later duplicate entries update metadata while preserving first position.
    rowsById.set(normalized.row.id, normalized);
  }
  await upsertMusicTracks(env, [...rowsById.values()].map((entry) => entry.row));

  return {
    entity: entityDtoFromRow(row),
    tracks: [...rowsById.values()].map((entry) => entry.dto),
    hasMore: reply.body.hasMore === true,
  };
}

async function getMusicTrackRow(env: Env, trackId: string): Promise<MusicTrackRow | null> {
  if (!isMusicTrackId(trackId)) return null;
  return env.DB.prepare(
    `SELECT ${TRACK_COLUMNS} FROM music_tracks WHERE id = ? LIMIT 1`,
  )
    .bind(trackId)
    .first<MusicTrackRow>();
}

export async function getMusicTrack(env: Env, trackId: string): Promise<MusicTrackDTO | null> {
  const row = await getMusicTrackRow(env, trackId);
  return row ? trackDtoFromRow(row) : null;
}

/**
 * Fetch existing tracks in caller order, deduplicating ids and skipping
 * missing/invalid entries. The route validates the caller-facing 100-id cap.
 */
export async function getMusicTracksByIds(env: Env, ids: string[]): Promise<MusicTrackDTO[]> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!isMusicTrackId(id) || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
  }
  if (uniqueIds.length === 0) return [];

  const found = new Map<string, MusicTrackDTO>();
  for (let offset = 0; offset < uniqueIds.length; offset += MUSIC_TRACK_BATCH_QUERY_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + MUSIC_TRACK_BATCH_QUERY_SIZE);
    const placeholders = chunk.map(() => "?").join(",");
    const result = await env.DB.prepare(
      `SELECT ${TRACK_COLUMNS} FROM music_tracks WHERE id IN (${placeholders})`,
    )
      .bind(...chunk)
      .all<MusicTrackRow>();
    for (const row of result.results ?? []) {
      found.set(row.id, trackDtoFromRow(row));
    }
  }

  const tracks: MusicTrackDTO[] = [];
  for (const id of uniqueIds) {
    const track = found.get(id);
    if (track) tracks.push(track);
  }
  return tracks;
}

async function getMusicRecommendationSeedIds(env: Env, userId: string): Promise<string[]> {
  const result = await env.DB.prepare(
    `SELECT item_id, payload
     FROM account_items
     WHERE user_id = ? AND kind IN ('musicFav', 'musicRecent') AND payload IS NOT NULL
     ORDER BY stamp DESC, rev DESC
     LIMIT ?`,
  )
    .bind(userId, MUSIC_RECOMMENDATION_ACCOUNT_LIMIT)
    .all<{ item_id: unknown; payload: unknown }>();

  const seeds: string[] = [];
  const seen = new Set<string>();
  for (const row of result.results ?? []) {
    if (typeof row.payload !== "string") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const id = isMusicTrackId(parsed.id)
      ? parsed.id
      : isMusicTrackId(row.item_id)
        ? row.item_id
        : null;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    seeds.push(id);
    if (seeds.length >= MUSIC_RECOMMENDATION_SEED_LIMIT) break;
  }
  return seeds;
}

function compareMusicTrackIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Rule-based recommendations over the shared music library. Personal signals
 * come only from the signed-in user's non-deleted favorites and recents; the
 * public response contains only MusicTrackDTOs and never private metadata.
 */
export async function getMusicRecommendations(
  env: Env,
  userId: string,
  limit = 12,
): Promise<MusicRecommendationsDTO> {
  const take = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  const seedIds = await getMusicRecommendationSeedIds(env, userId);
  const personalized = seedIds.length > 0;
  const seedIdSet = new Set(seedIds);
  const seedTracks = seedIds.length > 0
    ? await getMusicTracksByIds(env, seedIds)
    : [];

  const artistSignals = new Set<string>();
  const platformSignals = new Set<string>();
  for (const track of seedTracks) {
    if (track.artist.trim()) artistSignals.add(track.artist);
    if (track.platform) platformSignals.add(track.platform);
  }

  const candidateResult = await env.DB.prepare(
    `SELECT ${TRACK_COLUMNS}
     FROM music_tracks
     ORDER BY updated_at DESC, id ASC
     LIMIT ?`,
  )
    .bind(MUSIC_RECOMMENDATION_CANDIDATE_LIMIT)
    .all<MusicTrackRow>();
  const candidates = (candidateResult.results ?? []).map((row) => ({
    row,
    dto: trackDtoFromRow(row),
  }));

  const forYou: MusicTrackDTO[] = take > 0
    ? candidates
      .filter(({ dto }) => !seedIdSet.has(dto.id))
      .map((candidate) => {
        const sameArtist = candidate.dto.artist.trim() !== ""
          && artistSignals.has(candidate.dto.artist);
        const samePlatform = platformSignals.has(candidate.dto.platform);
        return {
          candidate,
          score: (sameArtist ? 5 : 0) + (samePlatform ? 1 : 0),
        };
      })
      .filter(({ score }) => score > 0)
      .sort((a, b) =>
        b.score - a.score
        || b.candidate.row.updated_at - a.candidate.row.updated_at
        || compareMusicTrackIds(a.candidate.dto.id, b.candidate.dto.id))
      .slice(0, take)
      .map(({ candidate }) => candidate.dto)
    : [];

  const usedIds = new Set(seedIds);
  for (const track of forYou) usedIds.add(track.id);

  const discover: MusicTrackDTO[] = [];
  if (take > 0) {
    for (const { dto } of candidates) {
      if (usedIds.has(dto.id)) continue;
      discover.push(dto);
      if (discover.length >= take) break;
    }
  }

  const topLiked: MusicTopLikedTrackDTO[] = [];
  if (take > 0) {
    const topLikedResult = await env.DB.prepare(
      `SELECT ${TRACK_COLUMNS}, COUNT(*) AS like_count
       FROM account_items f
       INNER JOIN music_tracks t ON t.id = f.item_id
       WHERE f.kind = 'musicFav' AND f.payload IS NOT NULL
       GROUP BY t.id
       ORDER BY like_count DESC, updated_at DESC, t.id ASC
       LIMIT ?`,
    )
      .bind(take)
      .all<MusicTrackRow & { like_count: number }>();

    let rank = 0;
    for (const row of topLikedResult.results ?? []) {
      const likeCount = Number(row.like_count);
      if (!Number.isFinite(likeCount) || likeCount <= 0) continue;
      rank += 1;
      topLiked.push({
        ...trackDtoFromRow(row),
        likeCount: Math.floor(likeCount),
        rank,
      });
    }
  }

  return { forYou, discover, topLiked, personalized };
}

export async function listMusicPlaylists(env: Env): Promise<MusicPlaylistSummary[]> {
  const result = await env.DB.prepare(
    `SELECT p.id, p.title, p.description, p.cover, p.updated_at,
            COUNT(i.track_id) AS track_count
     FROM music_playlists p
     LEFT JOIN music_playlist_items i ON i.playlist_id = p.id
     GROUP BY p.id
     ORDER BY p.updated_at DESC, p.id ASC`,
  ).all<MusicPlaylistRow>();
  return (result.results ?? []).map((row) => ({
    id: row.id,
    title: row.title,
    description: row.description,
    cover: row.cover,
    trackCount: Number.isFinite(Number(row.track_count)) ? Math.max(0, Math.round(Number(row.track_count))) : 0,
    updatedAt: Number(row.updated_at),
  }));
}

export async function getMusicPlaylist(
  env: Env,
  playlistId: string,
): Promise<MusicPlaylistDetail | null> {
  if (!playlistId || playlistId.length > MAX_PLAYLIST_ID_LENGTH) return null;
  const playlist = await env.DB.prepare(
    `SELECT id, title, description, cover, updated_at
     FROM music_playlists WHERE id = ? LIMIT 1`,
  )
    .bind(playlistId)
    .first<MusicPlaylistRow>();
  if (!playlist) return null;
  const tracksResult = await env.DB.prepare(
    `SELECT t.id, t.protocol, t.platform, t.platform_id, t.script_id, t.title, t.artist,
            t.album, t.album_id, t.artwork, t.duration_ms, t.qualities_json, t.meta_json,
            t.created_at, t.updated_at
     FROM music_playlist_items i
     JOIN music_tracks t ON t.id = i.track_id
     WHERE i.playlist_id = ?
     ORDER BY i.position ASC`,
  )
    .bind(playlistId)
    .all<MusicTrackRow>();
  const tracks = (tracksResult.results ?? []).map(trackDtoFromRow);
  return {
    id: playlist.id,
    title: playlist.title,
    description: playlist.description,
    cover: playlist.cover,
    trackCount: tracks.length,
    updatedAt: Number(playlist.updated_at),
    tracks,
  };
}

function normalizeCover(raw: unknown): string {
  const cover = singleLine(raw, MAX_PLAYLIST_COVER_LENGTH);
  if (!cover) return "";
  if (cover.startsWith("/")) return cover;
  try {
    const parsed = new URL(cover);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw invalidPlaylist("歌单封面地址无效");
    }
    return parsed.toString();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw invalidPlaylist("歌单封面地址无效");
  }
}

export function parseMusicPlaylistInput(raw: unknown): MusicPlaylistInput {
  if (!isRecord(raw)) throw invalidPlaylist("请求内容格式不正确");
  const title = singleLine(raw.title, MAX_PLAYLIST_TITLE_LENGTH);
  if (!title) throw invalidPlaylist("歌单标题不能为空");
  const description = raw.description === undefined
    ? ""
    : multilineText(raw.description, MAX_PLAYLIST_DESCRIPTION_LENGTH);
  const cover = raw.cover === undefined ? "" : normalizeCover(raw.cover);
  const rawItems = raw.items !== undefined ? raw.items : raw.trackIds;
  if (rawItems !== undefined && !Array.isArray(rawItems)) {
    throw invalidPlaylist("歌单曲目列表格式无效");
  }
  const itemList = Array.isArray(rawItems) ? rawItems : [];
  if (itemList.length > MAX_MUSIC_PLAYLIST_ITEMS) {
    throw invalidPlaylist(`单个歌单最多包含 ${MAX_MUSIC_PLAYLIST_ITEMS} 首曲目`);
  }
  const items: string[] = [];
  const seen = new Set<string>();
  for (const entry of itemList) {
    let trackId = "";
    if (typeof entry === "string") trackId = entry.trim();
    else if (isRecord(entry)) {
      trackId = typeof entry.trackId === "string"
        ? entry.trackId.trim()
        : typeof entry.id === "string"
          ? entry.id.trim()
          : "";
    }
    if (!isMusicTrackId(trackId)) throw invalidPlaylist("歌单包含无效的曲目标识");
    if (seen.has(trackId)) throw invalidPlaylist("歌单不能包含重复曲目");
    seen.add(trackId);
    items.push(trackId);
  }
  return { title, description, cover, items };
}

async function assertPlaylistTracksExist(env: Env, trackIds: string[]): Promise<void> {
  for (let offset = 0; offset < trackIds.length; offset += 80) {
    const chunk = trackIds.slice(offset, offset + 80);
    if (chunk.length === 0) continue;
    const placeholders = chunk.map(() => "?").join(",");
    const result = await env.DB.prepare(
      `SELECT id FROM music_tracks WHERE id IN (${placeholders})`,
    )
      .bind(...chunk)
      .all<{ id: string }>();
    const found = new Set((result.results ?? []).map((row) => row.id));
    if (chunk.some((id) => !found.has(id))) {
      throw new HttpError(400, "invalid_music_playlist_items", "歌单包含不存在的曲目");
    }
  }
}

function playlistItemStatement(env: Env, playlistId: string, trackId: string, position: number, now: number) {
  return env.DB.prepare(
    `INSERT INTO music_playlist_items (playlist_id, track_id, position, added_at)
     VALUES (?, ?, ?, ?)`,
  ).bind(playlistId, trackId, position, now);
}

export async function createMusicPlaylist(
  env: Env,
  input: MusicPlaylistInput,
  createdBy: string | null,
): Promise<MusicPlaylistDetail> {
  await assertPlaylistTracksExist(env, input.items);
  const id = `pl_${crypto.randomUUID()}`;
  const now = Date.now();
  const statements = [
    env.DB.prepare(
      `INSERT INTO music_playlists
         (id, title, description, cover, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, input.title, input.description, input.cover, createdBy, now, now),
    ...input.items.map((trackId, position) =>
      playlistItemStatement(env, id, trackId, position, now)),
  ];
  await env.DB.batch(statements);
  const created = await getMusicPlaylist(env, id);
  if (!created) throw new HttpError(500, "music_playlist_create_failed", "歌单创建失败");
  return created;
}

export async function updateMusicPlaylist(
  env: Env,
  playlistId: string,
  input: MusicPlaylistInput,
): Promise<MusicPlaylistDetail | null> {
  if (!playlistId || playlistId.length > MAX_PLAYLIST_ID_LENGTH) return null;
  const existing = await env.DB.prepare(
    "SELECT id FROM music_playlists WHERE id = ? LIMIT 1",
  )
    .bind(playlistId)
    .first<{ id: string }>();
  if (!existing) return null;
  await assertPlaylistTracksExist(env, input.items);
  const now = Date.now();
  const statements = [
    env.DB.prepare(
      `UPDATE music_playlists
       SET title = ?, description = ?, cover = ?, updated_at = ?
       WHERE id = ?`,
    ).bind(input.title, input.description, input.cover, now, playlistId),
    env.DB.prepare("DELETE FROM music_playlist_items WHERE playlist_id = ?").bind(playlistId),
    ...input.items.map((trackId, position) =>
      playlistItemStatement(env, playlistId, trackId, position, now)),
  ];
  await env.DB.batch(statements);
  return getMusicPlaylist(env, playlistId);
}

function normalizeQuality(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "auto";
  if (typeof raw !== "string") {
    throw new HttpError(400, "invalid_music_quality", "音质参数无效");
  }
  const value = raw.trim();
  if (!QUALITY_PATTERN.test(value)) {
    throw new HttpError(400, "invalid_music_quality", "音质参数无效");
  }
  return value.toLowerCase() === "auto" ? "auto" : value;
}

function parseResolvedMusicResource(body: Record<string, unknown>): PlaybackResource {
  if (typeof body.url !== "string") throw resolveFailed();
  const rawUrl = body.url.trim();
  if (!rawUrl || rawUrl.length > 8192) throw resolveFailed();
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw resolveFailed();
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw resolveFailed();
  if (!parsed.hostname || parsed.username || parsed.password) throw resolveFailed();
  try {
    validateSourceUrl(parsed.toString());
  } catch {
    throw resolveFailed();
  }
  const kind = body.kind;
  if (kind !== "hls" && kind !== "progressive") throw resolveFailed();
  const rawHeaders = body.headers;
  if (
    rawHeaders !== undefined
    && rawHeaders !== null
    && (typeof rawHeaders !== "object" || Array.isArray(rawHeaders))
  ) {
    throw resolveFailed();
  }
  const resolvedMime = normalizeAudioMime(body.mime);
  return {
    url: parsed.toString(),
    headers: sanitizeUpstreamHeaders(rawHeaders),
    kind: kind as PlaybackResourceKind,
    ...(kind === "progressive" && /^(?:audio|video)\//.test(resolvedMime)
      ? { mime: resolvedMime }
      : {}),
  };
}

/**
 * Preserve the original plugin-shaped metadata (including numeric ids and
 * object/array fields). Only fill fields that the raw metadata did not provide,
 * so LX and MusicFree getMediaSource()/getLyric() receive the same shape that
 * search gave.
 */
function buildMusicInfo(row: MusicTrackRow): Record<string, unknown> {
  const meta = parseStoredMeta(row.meta_json);
  const duration = Number.isFinite(Number(row.duration_ms))
    ? Math.max(0, Math.round(Number(row.duration_ms)))
    : 0;
  const musicInfo: Record<string, unknown> = { ...meta };
  const fillMissing = (key: string, value: unknown, emptyString = false) => {
    if (!Object.prototype.hasOwnProperty.call(musicInfo, key)) {
      musicInfo[key] = value;
      return;
    }
    const current = musicInfo[key];
    if (current === undefined || current === null || (emptyString && current === "")) {
      musicInfo[key] = value;
    }
  };
  fillMissing("protocol", row.protocol);
  fillMissing("platform", row.platform);
  fillMissing("platformId", row.platform_id);
  if (row.script_id) fillMissing("scriptId", row.script_id);
  fillMissing("title", row.title, true);
  fillMissing("artist", row.artist, true);
  fillMissing("album", row.album, true);
  if (row.album_id) fillMissing("albumId", row.album_id, true);
  fillMissing("artwork", row.artwork, true);
  fillMissing("durationMs", duration);
  fillMissing("duration", duration);
  fillMissing("id", row.platform_id);
  return musicInfo;
}

function lyricField(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw lyricInvalidResponse();
  if (
    value.length > MAX_LYRIC_TEXT_BYTES
    || new TextEncoder().encode(value).byteLength > MAX_LYRIC_TEXT_BYTES
  ) {
    throw lyricInvalidResponse("音乐歌词响应内容过大");
  }
  return value;
}

/**
 * Resolve a stored track to a short-lived playback resource. The raw upstream
 * URL/headers remain server-side inside the encrypted playback token.
 */
export async function resolveMusicPlayback(
  env: Env,
  trackId: string,
  qualityInput: string,
  userId?: string,
): Promise<ResolvedMusicPlayback> {
  if (!isMusicTrackId(trackId)) {
    throw new HttpError(404, "music_track_not_found", "音乐曲目不存在");
  }
  const row = await getMusicTrackRow(env, trackId);
  if (!row) throw new HttpError(404, "music_track_not_found", "音乐曲目不存在");
  const quality = normalizeQuality(qualityInput);
  const musicInfo = buildMusicInfo(row);

  // LX scripts share the standard platform metadata shape, so leave the
  // script id out and let the resolver rank all enabled LX scripts by health
  // and fall back across them. MusicFree items are plugin-shaped and therefore
  // stay pinned to the script that produced the search metadata.
  const reply = await postResolver(env, "/resolve", {
    protocol: row.protocol,
    platform: row.platform,
    ...(row.protocol === "musicfree" && row.script_id ? { scriptId: row.script_id } : {}),
    ...(quality === "auto" ? {} : { quality }),
    musicInfo,
  }, userId);
  if (!isResolverSuccess(reply) || !reply.body) {
    throw resolverFailure(reply, "resolve");
  }
  const resource = parseResolvedMusicResource(reply.body);
  const resolvedQuality = typeof reply.body.quality === "string" && reply.body.quality.trim()
    ? reply.body.quality.trim()
    : quality;
  const resolvedMime = normalizeAudioMime(reply.body.mime);
  const resolvedCodec = normalizeAudioSafeToken(
    reply.body.codec,
    MAX_AUDIO_CODEC_LENGTH,
    AUDIO_CODEC_PATTERN,
  );
  return {
    versionId: musicPlaybackVersionId(row.id),
    channelIndex: 0,
    lineIndex: 0,
    lineCount: 1,
    streamId: resolvedQuality,
    resource,
    trackId: row.id,
    ...(resolvedMime !== "application/octet-stream" ? { mime: resolvedMime } : {}),
    ...(resolvedCodec ? { codec: resolvedCodec } : {}),
  };
}

/**
 * Fetch public lyric text for a stored track. Unsupported/no-source results
 * are represented as an empty, available:false payload so callers can render
 * an empty state without treating it as a resolver failure.
 */
export async function resolveMusicLyric(
  env: Env,
  trackId: string,
  userId?: string,
): Promise<MusicLyricResult> {
  if (!isMusicTrackId(trackId)) {
    throw new HttpError(404, "music_track_not_found", "音乐曲目不存在");
  }
  const row = await getMusicTrackRow(env, trackId);
  if (!row) throw new HttpError(404, "music_track_not_found", "音乐曲目不存在");
  const musicInfo = buildMusicInfo(row);
  const reply = await postResolver(env, "/lyric", {
    protocol: row.protocol,
    platform: row.platform,
    // Mirror playback resolution: MusicFree items stay pinned to the plugin
    // that produced their metadata, while LX lets the resolver rank enabled
    // scripts and skip candidates without lyric capability.
    ...(row.protocol === "musicfree" && row.script_id ? { scriptId: row.script_id } : {}),
    musicInfo,
  }, userId);
  const code = typeof reply.body?.code === "string" ? reply.body.code : "";
  if (code === "not_supported" || code === "no_source") {
    return { lyric: "", tlyric: "", available: false };
  }
  if (!isResolverSuccess(reply) || !reply.body) {
    throw resolverFailure(reply, "lyric");
  }
  const lyric = lyricField(reply.body.lyric);
  const tlyric = lyricField(reply.body.tlyric);
  return {
    lyric,
    tlyric,
    available: lyric.trim().length > 0 || tlyric.trim().length > 0,
  };
}

function normalizeAudioInfoQuality(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "auto";
  if (typeof raw !== "string") {
    throw new HttpError(400, "invalid_music_quality", "音质参数无效");
  }
  const value = raw.trim();
  if (!QUALITY_PATTERN.test(value)) {
    throw new HttpError(400, "invalid_music_quality", "音质参数无效");
  }
  return value.toLowerCase();
}

function normalizeAudioMime(raw: unknown): string {
  if (typeof raw !== "string") return "application/octet-stream";
  const value = raw.trim().toLowerCase();
  if (
    !value
    || value.length > MAX_AUDIO_MIME_LENGTH
    || !AUDIO_MIME_PATTERN.test(value)
  ) {
    return "application/octet-stream";
  }
  return value;
}

function normalizeAudioSafeToken(
  raw: unknown,
  maxLength: number,
  pattern: RegExp,
): string {
  if (typeof raw !== "string") return "";
  const value = raw.trim();
  if (!value || value.length > maxLength || !pattern.test(value)) return "";
  return value;
}

function boundedAudioInteger(raw: unknown, min: number, max: number): number | null {
  if (
    typeof raw !== "number"
    || !Number.isSafeInteger(raw)
    || raw < min
    || raw > max
  ) {
    return null;
  }
  return raw;
}

function audioInfoDtoFromRow(
  row: MusicAudioInfoRow,
  cached: boolean,
): MusicAudioInfoDTO {
  return {
    trackId: row.track_id,
    quality: row.quality,
    kind: row.kind === "hls" ? "hls" : "progressive",
    mime: row.mime,
    codec: row.codec,
    bitrateKbps: row.bitrate_kbps,
    sampleRateHz: row.sample_rate_hz,
    bitDepth: row.bit_depth,
    channels: row.channels,
    fileSizeBytes: row.kind === "hls" ? null : row.file_size_bytes,
    durationMs: row.duration_ms,
    probeSource: row.probe_source,
    probedAt: row.probed_at,
    expiresAt: row.expires_at,
    cached,
  };
}

/**
 * Read or probe sanitized audio metadata for a stored track. The D1 cache is
 * keyed by (trackId, normalized quality); resolver URLs, headers, script ids
 * and raw musicInfo never leave the server or enter the cache row.
 */
export async function resolveMusicAudioInfo(
  env: Env,
  trackId: string,
  qualityInput?: string | null,
  userId?: string,
): Promise<MusicAudioInfoDTO> {
  if (!isMusicTrackId(trackId)) {
    throw new HttpError(404, "music_track_not_found", "音乐曲目不存在");
  }
  const row = await getMusicTrackRow(env, trackId);
  if (!row) throw new HttpError(404, "music_track_not_found", "音乐曲目不存在");
  const quality = normalizeAudioInfoQuality(qualityInput);

  const cachedRow = await env.DB.prepare(
    `SELECT track_id, quality, kind, mime, codec, bitrate_kbps, sample_rate_hz,
            bit_depth, channels, file_size_bytes, duration_ms, probe_source,
            probed_at, expires_at
     FROM music_audio_info
     WHERE track_id = ? AND quality = ?
     LIMIT 1`,
  )
    .bind(trackId, quality)
    .first<MusicAudioInfoRow>();
  if (cachedRow && Number(cachedRow.expires_at) > Date.now()) {
    return audioInfoDtoFromRow(cachedRow, true);
  }

  const reply = await postResolver(env, "/audio-info", {
    protocol: row.protocol,
    platform: row.platform,
    ...(row.script_id ? { scriptId: row.script_id } : {}),
    quality,
    musicInfo: buildMusicInfo(row),
  }, userId);
  if (!isResolverSuccess(reply) || !reply.body) {
    throw resolverFailure(reply, "audio_info");
  }

  const body = reply.body;
  if (body.kind !== "progressive" && body.kind !== "hls") {
    throw audioInfoFailed();
  }
  const kind = body.kind;
  const mime = normalizeAudioMime(body.mime);
  const codec = normalizeAudioSafeToken(body.codec, MAX_AUDIO_CODEC_LENGTH, AUDIO_CODEC_PATTERN);
  const probeSource = normalizeAudioSafeToken(
    body.probeSource,
    MAX_AUDIO_PROBE_SOURCE_LENGTH,
    AUDIO_PROBE_SOURCE_PATTERN,
  );
  const bitrateKbps = boundedAudioInteger(body.bitrateKbps, 1, MAX_AUDIO_BITRATE_KBPS);
  const sampleRateHz = boundedAudioInteger(body.sampleRateHz, 1, MAX_AUDIO_SAMPLE_RATE_HZ);
  const bitDepth = boundedAudioInteger(body.bitDepth, 1, MAX_AUDIO_BIT_DEPTH);
  const channels = boundedAudioInteger(body.channels, 1, MAX_AUDIO_CHANNELS);
  const fileSizeBytes = kind === "hls"
    ? null
    : boundedAudioInteger(body.fileSizeBytes, 0, MAX_AUDIO_FILE_SIZE_BYTES);
  const durationFromResolver = boundedAudioInteger(body.durationMs, 1, MAX_AUDIO_DURATION_MS);
  const durationMs = durationFromResolver
    ?? boundedAudioInteger(row.duration_ms, 1, MAX_AUDIO_DURATION_MS);

  const probedAt = Date.now();
  const expiresAt = probedAt + MUSIC_AUDIO_INFO_CACHE_TTL_MS;
  await env.DB.prepare(
    `INSERT INTO music_audio_info
       (track_id, quality, kind, mime, codec, bitrate_kbps, sample_rate_hz, bit_depth,
        channels, file_size_bytes, duration_ms, probe_source, probed_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(track_id, quality) DO UPDATE SET
       kind = excluded.kind,
       mime = excluded.mime,
       codec = excluded.codec,
       bitrate_kbps = excluded.bitrate_kbps,
       sample_rate_hz = excluded.sample_rate_hz,
       bit_depth = excluded.bit_depth,
       channels = excluded.channels,
       file_size_bytes = excluded.file_size_bytes,
       duration_ms = excluded.duration_ms,
       probe_source = excluded.probe_source,
       probed_at = excluded.probed_at,
       expires_at = excluded.expires_at`,
  )
    .bind(
      trackId,
      quality,
      kind,
      mime,
      codec,
      bitrateKbps,
      sampleRateHz,
      bitDepth,
      channels,
      fileSizeBytes,
      durationMs,
      probeSource,
      probedAt,
      expiresAt,
    )
    .run();

  return {
    trackId,
    quality,
    kind,
    mime,
    codec,
    bitrateKbps,
    sampleRateHz,
    bitDepth,
    channels,
    fileSizeBytes,
    durationMs,
    probeSource,
    probedAt,
    expiresAt,
    cached: false,
  };
}
