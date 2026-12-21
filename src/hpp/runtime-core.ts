/**
 * Browser-side HPP runtime core.
 *
 * Plugin source is evaluated only inside QuickJS. The host-side JavaScript in
 * this file never evaluates plugin code and exposes only a small, audited
 * `hg.http.fetch` bridge to the guest.
 *
 * Unified `hg.http` contract (kept in sync with `public/assets/hpp-client.js`
 * and the backend `/api/hpp/:installationId/http` proxy):
 *   - HTTPS only. An `http:` URL is accepted only when the plugin meta declares
 *     `allowInsecureHttp: true`, AND the host policy + backend separately allow
 *     it; production browser runs still forward that URL through the fixed
 *     same-origin backend proxy, never a page `fetch`.
 *   - Methods: GET, HEAD, POST.
 *   - Request headers: only `accept` and `content-type`.
 *   - Request body: only on POST, UTF-8 string, at most 256 KiB.
 *   - Response types: `json`, `text`, `arrayBuffer`.
 *   - Upstream response status: only 200 is accepted; all other statuses fail.
 *   - HTTP responses are converted into temporary guest handles that are
 *     disposed as soon as the guest promise settles, and one run carries a
 *     cumulative response node/byte budget (`maxRunHttpResponseNodes` /
 *     `maxRunHttpResponseBytes`) in addition to the per-response limits.
 */
import quickJsVariant from "@jitl/quickjs-singlefile-browser-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
  type VmFunctionImplementation,
} from "quickjs-emscripten-core";

export const HPP_HTTP_ALLOWED_METHODS = Object.freeze(["GET", "HEAD", "POST"] as const);
export type HppHttpMethod = (typeof HPP_HTTP_ALLOWED_METHODS)[number];

/**
 * Request headers that may cross the guest -> Worker -> backend proxy boundary.
 * Everything else (including Cookie, Authorization, Proxy-Authorization,
 * X-Api-Key and browser-controlled headers) is rejected.
 */
export const HPP_HTTP_ALLOWED_REQUEST_HEADERS = Object.freeze([
  "accept",
  "content-type",
] as const);

/** Response headers safe to expose to a plugin. Sensitive headers are dropped, never forwarded. */
export const HPP_HTTP_ALLOWED_RESPONSE_HEADERS = Object.freeze([
  "cache-control",
  "content-language",
  "content-length",
  "content-type",
  "date",
  "etag",
  "expires",
  "last-modified",
  "location",
  "retry-after",
] as const);

export const HPP_LIMITS = Object.freeze({
  maxPluginCodeBytes: 2 * 1024 * 1024,
  maxParamsBytes: 64 * 1024,
  maxOutputBytes: 1024 * 1024,
  maxHttpResponseBytes: 2 * 1024 * 1024,
  maxHttpRequestBytes: 256 * 1024,
  maxHttpRequests: 12,
  maxHttpHeaders: 16,
  maxHttpHeaderNameLength: 64,
  maxHttpHeaderValueLength: 1024,
  maxHttpUrlLength: 8192,
  maxHttpTimeoutMs: 5_000,
  maxRunTimeMs: 8_000,
  memoryLimitBytes: 32 * 1024 * 1024,
  maxStackSizeBytes: 512 * 1024,
  maxOutputDepth: 24,
  maxOutputNodes: 100_000,
  maxOutputKeys: 10_000,
  maxMetaBytes: 64 * 1024,
  maxMetaDepth: 16,
  maxMetaNodes: 2_048,
  maxMetaKeys: 256,
  maxHttpOptionsBytes: 64 * 1024,
  maxHttpOptionsDepth: 8,
  maxHttpOptionsNodes: 512,
  maxHttpOptionsKeys: 128,
  maxHttpResponseNodes: 100_000,
  maxRunHttpResponseNodes: 200_000,
  maxRunHttpResponseBytes: 8 * 1024 * 1024,
});

export type HppRuntimeLimits = { -readonly [K in keyof typeof HPP_LIMITS]: number };
export type HppRunOptions = { limits?: Partial<HppRuntimeLimits> };

export type HppMethod = "probe" | "search.search" | "media.getDetail" | "media.resolvePlayback";

export type HppHttpRequest = {
  url: string;
  method: HppHttpMethod;
  headers: Record<string, string>;
  body: string | null;
  responseType: "json" | "text" | "arrayBuffer";
  timeoutMs: number;
  maxResponseBytes: number;
};

/**
 * Host-side HTTP response. The unified HPP protocol accepts only `status: 200`;
 * any other status is rejected before the response crosses into QuickJS.
 */
export type HppHttpResponse = {
  /** Must be exactly 200. All other statuses are rejected by the runtime. */
  status: number;
  statusText?: string;
  headers?: Record<string, string> | Headers;
  body?: string | ArrayBuffer | ArrayBufferView | null;
};

export type HppHttpHandler = (
  request: HppHttpRequest,
  context: { signal: AbortSignal },
) => HppHttpResponse | Response | Promise<HppHttpResponse | Response>;

export type HppMeta = {
  id: string;
  name: string;
  version: string;
  protocol: 1;
  description?: string;
  author?: string;
  homepage?: string;
  updateUrl?: string;
  kind?: "source" | "resolver";
  matches?: string[];
  defaultHeaders?: Record<string, string>;
  timeouts?: { read?: number; playback?: number; login?: number; transform?: number };
  features?: string[];
  requires?: Array<{ type: "feature" | "api"; name: string }>;
  allowInsecureHttp?: boolean;
  linkDomains?: string[];
  mature?: boolean;
  settings?: Array<Record<string, unknown>>;
};

export type HppCapabilities = {
  search: { search: boolean };
  media: { getDetail: boolean; resolvePlayback: boolean };
};

export type HppProbeResult = {
  meta: HppMeta;
  capabilities: HppCapabilities;
};

export class HppRuntimeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "HppRuntimeError";
    this.code = code;
  }

  toJSON(): { code: string; message: string } {
    return { code: this.code, message: this.message };
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");
const HTTP_METHOD_SET = new Set<string>(HPP_HTTP_ALLOWED_METHODS);
const REQUEST_HEADER_SET = new Set<string>(HPP_HTTP_ALLOWED_REQUEST_HEADERS);
const RESPONSE_HEADER_SET = new Set<string>(HPP_HTTP_ALLOWED_RESPONSE_HEADERS);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HPP_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const HPP_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const MEDIA_TYPES = new Set(["movie", "series", "anime", "variety", "documentary", "short", "live", "other"]);
const MEDIA_STATUSES = new Set(["ongoing", "finished", "upcoming"]);
const PLAYLIST_KINDS = new Set(["main", "dub", "extra", "other"]);
const STREAM_KINDS = new Set(["media", "page", "external"]);
const STREAM_FORMATS = new Set(["hls", "dash", "progressive"]);
const STREAM_CODECS = new Set(["h264", "hevc", "av1"]);
const SUBTITLE_FORMATS = new Set(["vtt", "srt", "ass"]);
const EXTERNAL_SCHEMES = new Set(["http:", "https:", "magnet:", "ed2k:", "rtsp:", "rtmp:"]);
const TRANSPORT_FORBIDDEN_OUTPUT_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "range",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function runtimeError(code: string, message: string): HppRuntimeError {
  return new HppRuntimeError(code, message);
}

function utf8Length(value: string): number {
  return textEncoder.encode(value).byteLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function displayText(value: unknown, maxChars: number, field: string, allowEmpty = true): string {
  if (typeof value !== "string") throw runtimeError("hpp_invalid_result", `${field} must be a string`);
  if (!allowEmpty && value.length === 0) throw runtimeError("hpp_invalid_result", `${field} must not be empty`);
  const chars = Array.from(value);
  return chars.length > maxChars ? chars.slice(0, maxChars).join("") : value;
}

function metaText(value: unknown, maxChars: number, field: string, allowEmpty = true): string {
  try {
    return displayText(value, maxChars, field, allowEmpty);
  } catch {
    throw runtimeError("hpp_invalid_meta", `${field} must be a bounded string`);
  }
}

function idValue(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || utf8Length(value) > 256) {
    throw runtimeError("hpp_invalid_result", `${field} must be a non-empty string of at most 256 UTF-8 bytes`);
  }
  return value;
}

function metaId(value: unknown, field: string): string {
  if (typeof value !== "string" || !HPP_ID_RE.test(value)) {
    throw runtimeError("hpp_invalid_meta", `${field} is invalid`);
  }
  return value;
}

function finiteNumber(value: unknown, field: string, min = -Infinity, max = Infinity): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw runtimeError("hpp_invalid_result", `${field} must be a finite number`);
  }
  return value;
}

function nonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw runtimeError("hpp_invalid_result", `${field} must be a non-negative safe integer`);
  }
  return value;
}

function positiveInt(value: unknown, field: string): number {
  const number = nonNegativeInt(value, field);
  if (number < 1) throw runtimeError("hpp_invalid_result", `${field} must be at least 1`);
  return number;
}

function requiredRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) throw runtimeError("hpp_invalid_result", `${field} must be a plain object`);
  return value;
}

function optionalString(value: unknown, field: string, maxBytes = 8192): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || utf8Length(value) > maxBytes) {
    throw runtimeError("hpp_invalid_result", `${field} must be a bounded string`);
  }
  return value;
}

function cursorValue(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || utf8Length(value) > 8192) {
    throw runtimeError("hpp_invalid_result", `${field} must be a bounded opaque cursor`);
  }
  return value;
}

function copyJsonValue(value: unknown, field: string, depth = 0, budget = { nodes: 0 }): unknown {
  budget.nodes += 1;
  if (budget.nodes > 10_000 || depth > 24) {
    throw runtimeError("hpp_invalid_result", `${field} is too large or deeply nested`);
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    if (typeof value === "string" && utf8Length(value) > 64 * 1024) {
      throw runtimeError("hpp_invalid_result", `${field} contains an oversized string`);
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw runtimeError("hpp_invalid_result", `${field} contains a non-finite number`);
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 10_000) throw runtimeError("hpp_invalid_result", `${field} array is too large`);
    return value.map((entry, index) => copyJsonValue(entry, `${field}[${index}]`, depth + 1, budget));
  }
  if (!isRecord(value)) throw runtimeError("hpp_invalid_result", `${field} contains a non-JSON value`);
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, entry] of Object.entries(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw runtimeError("hpp_invalid_result", `${field} contains a forbidden key`);
    }
    if (entry === undefined) continue;
    out[key] = copyJsonValue(entry, `${field}.${key}`, depth + 1, budget);
  }
  return out;
}

function validateHttpUrl(value: unknown, allowInsecure: boolean, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 8192 || value !== value.trim()) {
    throw runtimeError("hpp_invalid_result", `${field} must be a bounded absolute URL`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw runtimeError("hpp_invalid_result", `${field} must be an absolute URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && allowInsecure)) {
    throw runtimeError("hpp_invalid_result", `${field} must use HTTPS${allowInsecure ? " or HTTP" : ""}`);
  }
  if (url.username || url.password) throw runtimeError("hpp_invalid_result", `${field} must not embed credentials`);
  if (utf8Length(url.href) > 8192) throw runtimeError("hpp_invalid_result", `${field} is too long`);
  return url.href;
}

function validateExternalUrl(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 8192 || value !== value.trim()) {
    throw runtimeError("hpp_invalid_result", `${field} must be a bounded URL`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw runtimeError("hpp_invalid_result", `${field} must be an absolute URL`);
  }
  if (!EXTERNAL_SCHEMES.has(url.protocol)) throw runtimeError("hpp_invalid_result", `${field} has an unsupported scheme`);
  if ((url.protocol === "http:" || url.protocol === "https:") && (url.username || url.password)) {
    throw runtimeError("hpp_invalid_result", `${field} must not embed credentials`);
  }
  if (utf8Length(url.href) > 8192) throw runtimeError("hpp_invalid_result", `${field} is too long`);
  return url.href;
}

function validateHeaderRecord(
  value: unknown,
  field: string,
  options: { maxHeaders: number; maxName: number; maxValue: number; allowAnyName: boolean; forbidTransport?: boolean },
): Record<string, string> {
  if (!isRecord(value)) throw runtimeError("hpp_invalid_result", `${field} must be an object`);
  const entries = Object.entries(value);
  if (entries.length > options.maxHeaders) throw runtimeError("hpp_invalid_result", `${field} has too many headers`);
  const out: Record<string, string> = Object.create(null);
  for (const [name, raw] of entries) {
    if (name.length === 0 || name.length > options.maxName || !HEADER_NAME_RE.test(name)) {
      throw runtimeError("hpp_invalid_result", `${field} contains an invalid header name`);
    }
    if (typeof raw !== "string" || raw.length > options.maxValue || /[\r\n\0]/.test(raw)) {
      throw runtimeError("hpp_invalid_result", `${field} contains an invalid header value`);
    }
    const lower = name.toLowerCase();
    if (!options.allowAnyName && !REQUEST_HEADER_SET.has(lower)) {
      throw runtimeError("hpp_invalid_result", `${field} contains a forbidden header`);
    }
    if (options.forbidTransport && (TRANSPORT_FORBIDDEN_OUTPUT_HEADERS.has(lower) || lower.startsWith("proxy-"))) {
      throw runtimeError("hpp_invalid_result", `${field} contains a transport-controlled header`);
    }
    if (Object.prototype.hasOwnProperty.call(out, lower)) {
      throw runtimeError("hpp_invalid_result", `${field} contains duplicate header names`);
    }
    out[lower] = raw;
  }
  return out;
}

function validateResourceTransform(value: unknown, field: string): Record<string, unknown> {
  const raw = requiredRecord(value, field);
  if (raw.type === "aes-cbc") {
    if (typeof raw.key !== "string" || raw.key.length === 0 || raw.key.length > 1024 || !BASE64_RE.test(raw.key)) {
      throw runtimeError("hpp_invalid_result", `${field}.key must be Base64`);
    }
    if (typeof raw.iv !== "string" || raw.iv.length === 0 || raw.iv.length > 1024 || !BASE64_RE.test(raw.iv)) {
      throw runtimeError("hpp_invalid_result", `${field}.iv must be Base64`);
    }
    if (raw.padding !== undefined && raw.padding !== "pkcs7" && raw.padding !== "none") {
      throw runtimeError("hpp_invalid_result", `${field}.padding is invalid`);
    }
    return { type: "aes-cbc", key: raw.key, iv: raw.iv, ...(raw.padding ? { padding: raw.padding } : {}) };
  }
  if (raw.type === "plugin") {
    if (typeof raw.name !== "string" || raw.name.length === 0 || raw.name.length > 128) {
      throw runtimeError("hpp_invalid_result", `${field}.name is invalid`);
    }
    return {
      type: "plugin",
      name: raw.name,
      ...(raw.state !== undefined ? { state: copyJsonValue(raw.state, `${field}.state`) } : {}),
    };
  }
  throw runtimeError("hpp_invalid_result", `${field}.type is invalid`);
}

function validateImageRef(value: unknown, allowInsecure: boolean, field: string): unknown {
  if (typeof value === "string") return validateHttpUrl(value, allowInsecure, field);
  const raw = requiredRecord(value, field);
  const out: Record<string, unknown> = { url: validateHttpUrl(raw.url, allowInsecure, `${field}.url`) };
  if (raw.headers !== undefined) {
    out.headers = validateHeaderRecord(raw.headers, `${field}.headers`, {
      maxHeaders: 32,
      maxName: 128,
      maxValue: 2048,
      allowAnyName: true,
      forbidTransport: true,
    });
  }
  if (raw.transform !== undefined) out.transform = validateResourceTransform(raw.transform, `${field}.transform`);
  return out;
}

function validateAuthor(value: unknown, allowInsecure: boolean, field: string): Record<string, unknown> {
  const raw = requiredRecord(value, field);
  const out: Record<string, unknown> = {
    id: idValue(raw.id, `${field}.id`),
    name: displayText(raw.name, 200, `${field}.name`, false),
  };
  if (raw.avatar !== undefined) out.avatar = validateImageRef(raw.avatar, allowInsecure, `${field}.avatar`);
  if (raw.description !== undefined) out.description = displayText(raw.description, 5000, `${field}.description`);
  if (raw.followers !== undefined) out.followers = finiteNumber(raw.followers, `${field}.followers`, 0);
  return out;
}

function validateStats(value: unknown, field: string): Record<string, number> {
  const raw = requiredRecord(value, field);
  const out: Record<string, number> = {};
  for (const key of ["plays", "hot", "likes", "favorites", "comments"]) {
    if (raw[key] !== undefined) out[key] = finiteNumber(raw[key], `${field}.${key}`, 0);
  }
  return out;
}

function validateMediaItem(value: unknown, allowInsecure: boolean, field: string): Record<string, unknown> {
  const raw = requiredRecord(value, field);
  const title = displayText(raw.title, 200, `${field}.title`, false);
  const out: Record<string, unknown> = {
    id: idValue(raw.id, `${field}.id`),
    title,
  };
  if (raw.type !== undefined) {
    out.type = typeof raw.type === "string" && MEDIA_TYPES.has(raw.type) ? raw.type : "other";
  }
  if (raw.cover !== undefined) out.cover = validateImageRef(raw.cover, allowInsecure, `${field}.cover`);
  if (raw.backdrop !== undefined) out.backdrop = validateImageRef(raw.backdrop, allowInsecure, `${field}.backdrop`);
  if (raw.description !== undefined) out.description = displayText(raw.description, 5000, `${field}.description`);
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags)) throw runtimeError("hpp_invalid_result", `${field}.tags must be an array`);
    out.tags = raw.tags.slice(0, 20).map((tag, index) => displayText(tag, 30, `${field}.tags[${index}]`));
  }
  if (raw.score !== undefined) out.score = finiteNumber(raw.score, `${field}.score`, 0, 10);
  if (raw.year !== undefined) out.year = nonNegativeInt(raw.year, `${field}.year`);
  if (raw.status !== undefined) {
    if (typeof raw.status !== "string" || !MEDIA_STATUSES.has(raw.status)) {
      throw runtimeError("hpp_invalid_result", `${field}.status is invalid`);
    }
    out.status = raw.status;
  }
  if (raw.episodeCount !== undefined) out.episodeCount = nonNegativeInt(raw.episodeCount, `${field}.episodeCount`);
  if (raw.totalEpisodes !== undefined) out.totalEpisodes = nonNegativeInt(raw.totalEpisodes, `${field}.totalEpisodes`);
  if (raw.durationSec !== undefined) out.durationSec = finiteNumber(raw.durationSec, `${field}.durationSec`, 0);
  if (raw.stats !== undefined) out.stats = validateStats(raw.stats, `${field}.stats`);
  if (raw.author !== undefined) out.author = validateAuthor(raw.author, allowInsecure, `${field}.author`);
  if (raw.publishedAt !== undefined) out.publishedAt = nonNegativeInt(raw.publishedAt, `${field}.publishedAt`);
  if (raw.updatedAt !== undefined) out.updatedAt = nonNegativeInt(raw.updatedAt, `${field}.updatedAt`);
  if (raw.badge !== undefined) out.badge = displayText(raw.badge, 8, `${field}.badge`);
  if (raw.entryEpisodeId !== undefined) out.entryEpisodeId = idValue(raw.entryEpisodeId, `${field}.entryEpisodeId`);
  return out;
}

function validateSearchPage(value: unknown, allowInsecure: boolean): Record<string, unknown> {
  const raw = requiredRecord(value, "result");
  if (!Array.isArray(raw.items)) throw runtimeError("hpp_invalid_result", "result.items must be an array");
  const items = raw.items.slice(0, 100).map((item, index) => validateMediaItem(item, allowInsecure, `result.items[${index}]`));
  const out: Record<string, unknown> = { items };
  const next = cursorValue(raw.next, "result.next");
  if (next !== undefined) out.next = next;
  if (raw.total !== undefined) out.total = nonNegativeInt(raw.total, "result.total");
  return out;
}

function validateEpisode(value: unknown, allowInsecure: boolean, field: string): Record<string, unknown> {
  const raw = requiredRecord(value, field);
  const out: Record<string, unknown> = {
    id: idValue(raw.id, `${field}.id`),
    index: positiveInt(raw.index, `${field}.index`),
  };
  if (raw.season !== undefined) out.season = nonNegativeInt(raw.season, `${field}.season`);
  if (raw.episodeNumber !== undefined) out.episodeNumber = finiteNumber(raw.episodeNumber, `${field}.episodeNumber`, 0);
  if (raw.label !== undefined) out.label = displayText(raw.label, 200, `${field}.label`);
  if (raw.title !== undefined) out.title = displayText(raw.title, 200, `${field}.title`);
  if (raw.durationSec !== undefined) out.durationSec = finiteNumber(raw.durationSec, `${field}.durationSec`, 0);
  if (raw.airDate !== undefined) out.airDate = nonNegativeInt(raw.airDate, `${field}.airDate`);
  if (raw.thumbnail !== undefined) out.thumbnail = validateImageRef(raw.thumbnail, allowInsecure, `${field}.thumbnail`);
  if (raw.locked !== undefined) {
    if (typeof raw.locked !== "boolean") throw runtimeError("hpp_invalid_result", `${field}.locked must be boolean`);
    out.locked = raw.locked;
  }
  if (raw.lockReason !== undefined) out.lockReason = displayText(raw.lockReason, 5000, `${field}.lockReason`);
  return out;
}

function validateTransforms(value: unknown, field: string): Record<string, unknown> {
  const raw = requiredRecord(value, field);
  const out: Record<string, unknown> = {};
  for (const key of ["playlist", "segment", "key"]) {
    if (raw[key] !== undefined) out[key] = validateResourceTransform(raw[key], `${field}.${key}`);
  }
  return out;
}

function validateStream(value: unknown, allowInsecure: boolean, field: string): Record<string, unknown> {
  const raw = requiredRecord(value, field);
  const kind = raw.kind === undefined ? "media" : raw.kind;
  if (typeof kind !== "string" || !STREAM_KINDS.has(kind)) {
    throw runtimeError("hpp_invalid_result", `${field}.kind is invalid`);
  }
  if (kind === "external") {
    const out: Record<string, unknown> = { kind, url: validateExternalUrl(raw.url, `${field}.url`) };
    if (raw.label !== undefined) out.label = displayText(raw.label, 200, `${field}.label`);
    if (raw.external !== undefined) {
      const external = requiredRecord(raw.external, `${field}.external`);
      out.external = {};
      if (external.app !== undefined) (out.external as Record<string, unknown>).app = displayText(external.app, 200, `${field}.external.app`);
      if (external.mime !== undefined) (out.external as Record<string, unknown>).mime = displayText(external.mime, 200, `${field}.external.mime`);
    }
    return out;
  }
  const out: Record<string, unknown> = { kind, url: validateHttpUrl(raw.url, allowInsecure, `${field}.url`) };
  if (kind === "media" && raw.format === undefined) {
    throw runtimeError("hpp_invalid_result", `${field}.format is required for media streams`);
  }
  if (raw.format !== undefined) {
    if (typeof raw.format !== "string" || !STREAM_FORMATS.has(raw.format)) {
      throw runtimeError("hpp_invalid_result", `${field}.format is invalid`);
    }
    out.format = raw.format;
  }
  if (raw.codec !== undefined) {
    if (typeof raw.codec !== "string" || !STREAM_CODECS.has(raw.codec)) {
      throw runtimeError("hpp_invalid_result", `${field}.codec is invalid`);
    }
    out.codec = raw.codec;
  }
  if (raw.label !== undefined) out.label = displayText(raw.label, 200, `${field}.label`);
  if (raw.height !== undefined) out.height = nonNegativeInt(raw.height, `${field}.height`);
  if (raw.bitrate !== undefined) out.bitrate = nonNegativeInt(raw.bitrate, `${field}.bitrate`);
  if (raw.serverId !== undefined) out.serverId = idValue(raw.serverId, `${field}.serverId`);
  if (raw.live !== undefined) {
    if (typeof raw.live !== "boolean") throw runtimeError("hpp_invalid_result", `${field}.live must be boolean`);
    out.live = raw.live;
  }
  if (raw.headers !== undefined) {
    out.headers = validateHeaderRecord(raw.headers, `${field}.headers`, {
      maxHeaders: 32,
      maxName: 128,
      maxValue: 2048,
      allowAnyName: true,
      forbidTransport: true,
    });
  }
  if (raw.resolverId !== undefined) out.resolverId = idValue(raw.resolverId, `${field}.resolverId`);
  if (raw.transforms !== undefined) out.transforms = validateTransforms(raw.transforms, `${field}.transforms`);
  if (raw.external !== undefined) {
    const external = requiredRecord(raw.external, `${field}.external`);
    if (external.app !== undefined) out.external = { ...(isRecord(out.external) ? out.external : {}), app: displayText(external.app, 200, `${field}.external.app`) };
    if (external.mime !== undefined) out.external = { ...(isRecord(out.external) ? out.external : {}), mime: displayText(external.mime, 200, `${field}.external.mime`) };
  }
  return out;
}

function validatePlaylist(value: unknown, allowInsecure: boolean, field: string): Record<string, unknown> {
  const raw = requiredRecord(value, field);
  if (!Array.isArray(raw.episodes)) throw runtimeError("hpp_invalid_result", `${field}.episodes must be an array`);
  const episodes = raw.episodes.slice(0, 5000).map((episode, index) =>
    validateEpisode(episode, allowInsecure, `${field}.episodes[${index}]`),
  );
  const seenIndexes = new Set<number>();
  for (const episode of episodes) {
    const index = episode.index as number;
    if (seenIndexes.has(index)) throw runtimeError("hpp_invalid_result", `${field}.episodes has duplicate index ${index}`);
    seenIndexes.add(index);
  }
  const out: Record<string, unknown> = {
    id: idValue(raw.id, `${field}.id`),
    episodes,
  };
  if (raw.label !== undefined) out.label = displayText(raw.label, 200, `${field}.label`);
  if (raw.kind !== undefined) {
    if (typeof raw.kind !== "string" || !PLAYLIST_KINDS.has(raw.kind)) {
      throw runtimeError("hpp_invalid_result", `${field}.kind is invalid`);
    }
    out.kind = raw.kind;
  }
  const next = cursorValue(raw.next, `${field}.next`);
  if (next !== undefined) out.next = next;
  return out;
}

function validateMediaDetail(value: unknown, allowInsecure: boolean): Record<string, unknown> {
  const raw = requiredRecord(value, "result");
  const out = validateMediaItem(raw, allowInsecure, "result");
  if (!Array.isArray(raw.playlists) || raw.playlists.length === 0) {
    throw runtimeError("hpp_invalid_result", "result.playlists must be a non-empty array");
  }
  out.playlists = raw.playlists.slice(0, 20).map((playlist, index) =>
    validatePlaylist(playlist, allowInsecure, `result.playlists[${index}]`),
  );
  if (raw.seasons !== undefined) {
    if (!Array.isArray(raw.seasons)) throw runtimeError("hpp_invalid_result", "result.seasons must be an array");
    out.seasons = raw.seasons.slice(0, 100).map((season, index) => {
      const entry = requiredRecord(season, `result.seasons[${index}]`);
      return {
        number: nonNegativeInt(entry.number, `result.seasons[${index}].number`),
        label: displayText(entry.label, 200, `result.seasons[${index}].label`),
      };
    });
  }
  if (raw.people !== undefined) {
    if (!Array.isArray(raw.people)) throw runtimeError("hpp_invalid_result", "result.people must be an array");
    out.people = raw.people.slice(0, 100).map((person, index) => {
      const entry = requiredRecord(person, `result.people[${index}]`);
      const item: Record<string, unknown> = { name: displayText(entry.name, 200, `result.people[${index}].name`, false) };
      if (entry.role !== undefined) item.role = displayText(entry.role, 200, `result.people[${index}].role`);
      if (entry.avatar !== undefined) item.avatar = validateImageRef(entry.avatar, allowInsecure, `result.people[${index}].avatar`);
      return item;
    });
  }
  if (raw.trailers !== undefined) {
    if (!Array.isArray(raw.trailers)) throw runtimeError("hpp_invalid_result", "result.trailers must be an array");
    out.trailers = raw.trailers.slice(0, 16).map((stream, index) =>
      validateStream(stream, allowInsecure, `result.trailers[${index}]`),
    );
  }
  if (raw.interaction !== undefined) {
    const interaction = requiredRecord(raw.interaction, "result.interaction");
    const item: Record<string, unknown> = {};
    for (const key of ["liked", "favorited"]) {
      if (interaction[key] !== undefined) {
        if (typeof interaction[key] !== "boolean") throw runtimeError("hpp_invalid_result", `result.interaction.${key} must be boolean`);
        item[key] = interaction[key];
      }
    }
    if (interaction.likedEpisodeIds !== undefined) {
      if (!Array.isArray(interaction.likedEpisodeIds)) {
        throw runtimeError("hpp_invalid_result", "result.interaction.likedEpisodeIds must be an array");
      }
      item.likedEpisodeIds = interaction.likedEpisodeIds.slice(0, 5000).map((id, index) =>
        idValue(id, `result.interaction.likedEpisodeIds[${index}]`),
      );
    }
    out.interaction = item;
  }
  if (raw.related !== undefined) {
    if (!Array.isArray(raw.related)) throw runtimeError("hpp_invalid_result", "result.related must be an array");
    out.related = raw.related.slice(0, 100).map((item, index) =>
      validateMediaItem(item, allowInsecure, `result.related[${index}]`),
    );
  }
  return out;
}

function validatePlaybackInfo(value: unknown, allowInsecure: boolean): Record<string, unknown> {
  const raw = requiredRecord(value, "result");
  if (!Array.isArray(raw.streams) || raw.streams.length === 0) {
    throw runtimeError("hpp_invalid_result", "result.streams must be a non-empty array");
  }
  const out: Record<string, unknown> = {
    streams: raw.streams.slice(0, 16).map((stream, index) =>
      validateStream(stream, allowInsecure, `result.streams[${index}]`),
    ),
  };
  if (raw.servers !== undefined) {
    if (!Array.isArray(raw.servers)) throw runtimeError("hpp_invalid_result", "result.servers must be an array");
    const seen = new Set<string>();
    out.servers = raw.servers.slice(0, 20).map((server, index) => {
      const entry = requiredRecord(server, `result.servers[${index}]`);
      const id = idValue(entry.id, `result.servers[${index}].id`);
      if (seen.has(id)) throw runtimeError("hpp_invalid_result", "result.servers has duplicate ids");
      seen.add(id);
      const item: Record<string, unknown> = { id };
      if (entry.label !== undefined) item.label = displayText(entry.label, 200, `result.servers[${index}].label`);
      return item;
    });
  }
  if (raw.subtitles !== undefined) {
    if (!Array.isArray(raw.subtitles)) throw runtimeError("hpp_invalid_result", "result.subtitles must be an array");
    out.subtitles = raw.subtitles.slice(0, 32).map((subtitle, index) => {
      const field = `result.subtitles[${index}]`;
      const entry = requiredRecord(subtitle, field);
      if (typeof entry.format !== "string" || !SUBTITLE_FORMATS.has(entry.format)) {
        throw runtimeError("hpp_invalid_result", `${field}.format is invalid`);
      }
      const item: Record<string, unknown> = {
        url: validateHttpUrl(entry.url, allowInsecure, `${field}.url`),
        format: entry.format,
      };
      if (entry.language !== undefined) item.language = displayText(entry.language, 64, `${field}.language`);
      if (entry.label !== undefined) item.label = displayText(entry.label, 200, `${field}.label`);
      if (entry.default !== undefined) {
        if (typeof entry.default !== "boolean") throw runtimeError("hpp_invalid_result", `${field}.default must be boolean`);
        item.default = entry.default;
      }
      if (entry.headers !== undefined) {
        item.headers = validateHeaderRecord(entry.headers, `${field}.headers`, {
          maxHeaders: 32,
          maxName: 128,
          maxValue: 2048,
          allowAnyName: true,
          forbidTransport: true,
        });
      }
      return item;
    });
  }
  for (const key of ["expiresAt", "durationSec", "resumeSec"]) {
    if (raw[key] !== undefined) out[key] = finiteNumber(raw[key], `result.${key}`, 0);
  }
  if (raw.skip !== undefined) {
    const skip = requiredRecord(raw.skip, "result.skip");
    out.skip = {};
    for (const key of ["introEndSec", "outroStartSec"]) {
      if (skip[key] !== undefined) (out.skip as Record<string, unknown>)[key] = finiteNumber(skip[key], `result.skip.${key}`, 0);
    }
  }
  return out;
}

function validateSetting(value: unknown, field: string): Record<string, unknown> {
  const raw = requiredRecord(value, field);
  if (typeof raw.key !== "string" || raw.key.length === 0 || raw.key.length > 64) {
    throw runtimeError("hpp_invalid_meta", `${field}.key is invalid`);
  }
  if (typeof raw.type !== "string" || !["text", "password", "switch", "number", "select"].includes(raw.type)) {
    throw runtimeError("hpp_invalid_meta", `${field}.type is invalid`);
  }
  if (typeof raw.label !== "string" || Array.from(raw.label).length > 200) {
    throw runtimeError("hpp_invalid_meta", `${field}.label is invalid`);
  }
  const out: Record<string, unknown> = { key: raw.key, type: raw.type, label: metaText(raw.label, 200, `${field}.label`) };
  if (raw.description !== undefined) out.description = metaText(raw.description, 5000, `${field}.description`);
  if (raw.placeholder !== undefined) out.placeholder = metaText(raw.placeholder, 200, `${field}.placeholder`);
  if (raw.default !== undefined) {
    if (!["string", "number", "boolean"].includes(typeof raw.default)) {
      throw runtimeError("hpp_invalid_meta", `${field}.default is invalid`);
    }
    if (typeof raw.default === "number" && !Number.isFinite(raw.default)) throw runtimeError("hpp_invalid_meta", `${field}.default is invalid`);
    out.default = raw.default;
  }
  for (const key of ["min", "max"]) {
    if (raw[key] !== undefined) out[key] = metaNumber(raw[key], `${field}.${key}`);
  }
  if (raw.options !== undefined) {
    if (!Array.isArray(raw.options) || raw.options.length > 100) throw runtimeError("hpp_invalid_meta", `${field}.options is invalid`);
    out.options = raw.options.map((option, index) => {
      const entry = requiredRecord(option, `${field}.options[${index}]`);
      if (typeof entry.value !== "string" || entry.value.length > 200) {
        throw runtimeError("hpp_invalid_meta", `${field}.options[${index}].value is invalid`);
      }
      return {
        value: entry.value,
        label: metaText(entry.label, 200, `${field}.options[${index}].label`),
      };
    });
  }
  return out;
}

function metaNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw runtimeError("hpp_invalid_meta", `${field} must be finite`);
  return value;
}

function validateMeta(value: unknown): HppMeta {
  if (!isRecord(value)) throw runtimeError("hpp_invalid_meta", "meta must be a plain object");
  const meta: HppMeta = {
    id: metaId(value.id, "meta.id"),
    name: metaText(value.name, 60, "meta.name", false),
    version: "",
    protocol: 1,
  };
  if (typeof value.version !== "string") throw runtimeError("hpp_invalid_meta", "meta.version must be a string");
  const versionMatch = HPP_VERSION_RE.exec(value.version);
  if (!versionMatch || versionMatch.slice(1).some(part => !Number.isSafeInteger(Number(part)))) {
    throw runtimeError("hpp_invalid_meta", "meta.version must be major.minor.patch");
  }
  meta.version = value.version;
  if (value.protocol !== 1) throw runtimeError("hpp_invalid_meta", "meta.protocol must be 1");
  if (value.description !== undefined) meta.description = metaText(value.description, 500, "meta.description");
  if (value.author !== undefined) meta.author = metaText(value.author, 200, "meta.author");
  for (const key of ["homepage", "updateUrl"] as const) {
    if (value[key] !== undefined) {
      const raw = value[key];
      if (typeof raw !== "string" || raw.length === 0 || raw.length > 8192) {
        throw runtimeError("hpp_invalid_meta", `meta.${key} must be a bounded URL`);
      }
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        throw runtimeError("hpp_invalid_meta", `meta.${key} must be an absolute URL`);
      }
      if (key === "updateUrl" && url.protocol !== "https:" && !(url.protocol === "http:" && value.allowInsecureHttp === true)) {
        throw runtimeError("hpp_invalid_meta", "meta.updateUrl must use HTTPS");
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw runtimeError("hpp_invalid_meta", `meta.${key} must use HTTP(S)`);
      }
      if (url.username || url.password) throw runtimeError("hpp_invalid_meta", `meta.${key} must not embed credentials`);
      meta[key] = url.href;
    }
  }
  if (value.kind !== undefined) {
    if (value.kind !== "source" && value.kind !== "resolver") throw runtimeError("hpp_invalid_meta", "meta.kind is invalid");
    meta.kind = value.kind;
  }
  if (value.allowInsecureHttp !== undefined) {
    if (typeof value.allowInsecureHttp !== "boolean") throw runtimeError("hpp_invalid_meta", "meta.allowInsecureHttp must be boolean");
    meta.allowInsecureHttp = value.allowInsecureHttp;
  }
  if (value.mature !== undefined) {
    if (typeof value.mature !== "boolean") throw runtimeError("hpp_invalid_meta", "meta.mature must be boolean");
    meta.mature = value.mature;
  }
  if (value.defaultHeaders !== undefined) {
    if (!isRecord(value.defaultHeaders)) throw runtimeError("hpp_invalid_meta", "meta.defaultHeaders must be an object");
    const headers: Record<string, string> = Object.create(null);
    const entries = Object.entries(value.defaultHeaders);
    if (entries.length > 32) throw runtimeError("hpp_invalid_meta", "meta.defaultHeaders has too many headers");
    for (const [name, raw] of entries) {
      if (name.length === 0 || name.length > 128 || !HEADER_NAME_RE.test(name)) {
        throw runtimeError("hpp_invalid_meta", "meta.defaultHeaders contains an invalid header name");
      }
      if (typeof raw !== "string" || raw.length > 2048 || /[\r\n\0]/.test(raw)) {
        throw runtimeError("hpp_invalid_meta", "meta.defaultHeaders contains an invalid header value");
      }
      headers[name] = raw;
    }
    meta.defaultHeaders = headers;
  }
  if (value.timeouts !== undefined) {
    const raw = requiredRecord(value.timeouts, "meta.timeouts");
    const timeouts: NonNullable<HppMeta["timeouts"]> = {};
    for (const key of ["read", "login", "transform", "playback"] as const) {
      if (raw[key] !== undefined) {
        const seconds = raw[key];
        if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0 || seconds > 3600) {
          throw runtimeError("hpp_invalid_meta", `meta.timeouts.${key} is invalid`);
        }
        timeouts[key] = seconds;
      }
    }
    meta.timeouts = timeouts;
  }
  if (value.features !== undefined) {
    if (!Array.isArray(value.features) || value.features.length > 50) throw runtimeError("hpp_invalid_meta", "meta.features is invalid");
    meta.features = value.features.map((entry, index) => metaText(entry, 64, `meta.features[${index}]`, false));
  }
  if (value.requires !== undefined) {
    if (!Array.isArray(value.requires) || value.requires.length > 50) throw runtimeError("hpp_invalid_meta", "meta.requires is invalid");
    meta.requires = value.requires.map((entry, index) => {
      const item = requiredRecord(entry, `meta.requires[${index}]`);
      if (item.type !== "feature" && item.type !== "api") throw runtimeError("hpp_invalid_meta", `meta.requires[${index}].type is invalid`);
      return { type: item.type, name: metaText(item.name, 128, `meta.requires[${index}].name`, false) };
    });
  }
  if (value.matches !== undefined) {
    if (!Array.isArray(value.matches) || value.matches.length > 100) throw runtimeError("hpp_invalid_meta", "meta.matches is invalid");
    meta.matches = value.matches.map((entry, index) => metaText(entry, 500, `meta.matches[${index}]`, false));
  }
  if (meta.kind === "resolver" && (!meta.matches || meta.matches.length === 0)) {
    throw runtimeError("hpp_invalid_meta", "resolver meta requires matches");
  }
  if (value.linkDomains !== undefined) {
    if (!Array.isArray(value.linkDomains) || value.linkDomains.length > 100) throw runtimeError("hpp_invalid_meta", "meta.linkDomains is invalid");
    meta.linkDomains = value.linkDomains.map((entry, index) => metaText(entry, 253, `meta.linkDomains[${index}]`, false));
  }
  if (value.settings !== undefined) {
    if (!Array.isArray(value.settings) || value.settings.length > 100) throw runtimeError("hpp_invalid_meta", "meta.settings is invalid");
    meta.settings = value.settings.map((entry, index) => validateSetting(entry, `meta.settings[${index}]`));
  }
  return meta;
}

function normalizeLimits(overrides: Partial<HppRuntimeLimits> | undefined): HppRuntimeLimits {
  if (overrides !== undefined && !isRecord(overrides)) throw runtimeError("hpp_invalid_options", "limits must be an object");
  const limits: HppRuntimeLimits = { ...HPP_LIMITS };
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (!(key in limits)) throw runtimeError("hpp_invalid_options", `unknown limit: ${key}`);
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
        throw runtimeError("hpp_invalid_options", `limit ${key} must be a positive integer`);
      }
      limits[key as keyof HppRuntimeLimits] = value;
    }
  }
  if (limits.memoryLimitBytes < 1024 * 1024) throw runtimeError("hpp_invalid_options", "memoryLimitBytes must be at least 1 MiB");
  if (limits.maxStackSizeBytes < 64 * 1024) throw runtimeError("hpp_invalid_options", "maxStackSizeBytes must be at least 64 KiB");
  if (limits.maxRunTimeMs < 10 || limits.maxRunTimeMs > 60_000) throw runtimeError("hpp_invalid_options", "maxRunTimeMs is out of range");
  if (limits.maxHttpTimeoutMs < 5 || limits.maxHttpTimeoutMs > 30_000) throw runtimeError("hpp_invalid_options", "maxHttpTimeoutMs is out of range");
  if (limits.maxHttpRequests < 1 || limits.maxHttpRequests > 100) throw runtimeError("hpp_invalid_options", "maxHttpRequests is out of range");
  if (limits.maxOutputBytes < 256) throw runtimeError("hpp_invalid_options", "maxOutputBytes is too small");
  if (limits.maxHttpResponseBytes < 256) throw runtimeError("hpp_invalid_options", "maxHttpResponseBytes is too small");
  if (limits.maxHttpResponseNodes < 1) throw runtimeError("hpp_invalid_options", "maxHttpResponseNodes is too small");
  if (limits.maxRunHttpResponseNodes < 1) throw runtimeError("hpp_invalid_options", "maxRunHttpResponseNodes is too small");
  if (limits.maxRunHttpResponseBytes < 256) throw runtimeError("hpp_invalid_options", "maxRunHttpResponseBytes is too small");
  return limits;
}

function validateMethod(method: unknown): HppMethod {
  if (method !== "probe" && method !== "search.search" && method !== "media.getDetail" && method !== "media.resolvePlayback") {
    throw runtimeError("hpp_invalid_method", "unsupported HPP method");
  }
  return method;
}

function normalizeParams(method: HppMethod, input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) input = {};
  if (!isRecord(input)) throw runtimeError("hpp_invalid_params", "params must be a plain object");
  const params = copyJsonValue(input, "params") as Record<string, unknown>;
  if (method === "probe") return {};
  if (method === "search.search") {
    if (typeof params.query !== "string" || Array.from(params.query).length > 500) {
      throw runtimeError("hpp_invalid_params", "search.query must be a string of at most 500 characters");
    }
    const out: Record<string, unknown> = { query: params.query };
    if (params.cursor !== undefined && params.cursor !== null) {
      if (typeof params.cursor !== "string" || utf8Length(params.cursor) > 8192) {
        throw runtimeError("hpp_invalid_params", "search.cursor is invalid");
      }
      out.cursor = params.cursor;
    }
    if (params.limit !== undefined) {
      if (typeof params.limit !== "number" || !Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > 100) {
        throw runtimeError("hpp_invalid_params", "search.limit must be an integer from 1 to 100");
      }
      out.limit = params.limit;
    }
    return out;
  }
  if (method === "media.getDetail") {
    return { id: idParam(params.id, "id") };
  }
  const out: Record<string, unknown> = {
    mediaId: idParam(params.mediaId, "mediaId"),
    episodeId: idParam(params.episodeId, "episodeId"),
  };
  if (params.playlistId !== undefined) out.playlistId = idParam(params.playlistId, "playlistId");
  if (params.serverId !== undefined) out.serverId = idParam(params.serverId, "serverId");
  return out;
}

function idParam(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || utf8Length(value) > 256) {
    throw runtimeError("hpp_invalid_params", `${field} must be a non-empty string of at most 256 UTF-8 bytes`);
  }
  return value;
}

function normalizeFetchHeaders(value: unknown, limits: HppRuntimeLimits): Record<string, string> {
  if (value === undefined || value === null) return Object.create(null) as Record<string, string>;
  if (!isRecord(value)) throw runtimeError("hpp_http_invalid_header", "http headers must be an object");
  const entries = Object.entries(value);
  if (entries.length > limits.maxHttpHeaders) throw runtimeError("hpp_http_too_many_headers", "too many HTTP headers");
  const out: Record<string, string> = Object.create(null);
  for (const [name, raw] of entries) {
    if (name.length === 0 || name.length > limits.maxHttpHeaderNameLength || !HEADER_NAME_RE.test(name)) {
      throw runtimeError("hpp_http_invalid_header", "invalid HTTP header name");
    }
    const lower = name.toLowerCase();
    if (!REQUEST_HEADER_SET.has(lower)) {
      throw runtimeError("hpp_http_header_not_allowed", `HTTP header is not allowed: ${lower}`);
    }
    if (typeof raw !== "string" || raw.length > limits.maxHttpHeaderValueLength || /[\r\n\0]/.test(raw)) {
      throw runtimeError("hpp_http_invalid_header", `invalid HTTP header value: ${lower}`);
    }
    if (Object.prototype.hasOwnProperty.call(out, lower)) {
      throw runtimeError("hpp_http_duplicate_header", `duplicate HTTP header: ${lower}`);
    }
    out[lower] = raw;
  }
  return out;
}

function normalizeFetchRequest(
  raw: unknown,
  allowInsecureHttp: boolean,
  limits: HppRuntimeLimits,
  remainingRunMs: number,
): HppHttpRequest {
  if (!isRecord(raw)) throw runtimeError("hpp_http_invalid_request", "http.fetch options must be a plain object");
  const allowedKeys = new Set(["url", "method", "headers", "body", "responseType", "timeoutMs", "signal"]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) throw runtimeError("hpp_http_option_not_allowed", `http.fetch option is not allowed: ${key}`);
  }
  if (raw.signal !== undefined && raw.signal !== null && !isRecord(raw.signal)) {
    throw runtimeError("hpp_http_invalid_request", "http.fetch signal must be an object or null");
  }
  if (typeof raw.url !== "string" || raw.url.length === 0 || raw.url.length > limits.maxHttpUrlLength || raw.url !== raw.url.trim()) {
    throw runtimeError("hpp_http_invalid_url", "http.fetch url must be a bounded absolute URL");
  }
  let url: URL;
  try {
    url = new URL(raw.url);
  } catch {
    throw runtimeError("hpp_http_invalid_url", "http.fetch url must be absolute");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && allowInsecureHttp)) {
    throw runtimeError("hpp_http_insecure_url", allowInsecureHttp ? "only HTTP(S) URLs are allowed" : "HTTPS is required");
  }
  if (url.username || url.password) throw runtimeError("hpp_http_invalid_url", "URL credentials are not allowed");
  url.hash = "";
  if (utf8Length(url.href) > limits.maxHttpUrlLength) throw runtimeError("hpp_http_invalid_url", "http.fetch URL is too long");

  const rawMethod = raw.method === undefined ? "GET" : raw.method;
  if (typeof rawMethod !== "string") throw runtimeError("hpp_http_method_not_allowed", "HTTP method must be a string");
  const method = rawMethod.toUpperCase();
  if (!HTTP_METHOD_SET.has(method)) throw runtimeError("hpp_http_method_not_allowed", `HTTP method is not allowed: ${method}`);

  let body: string | null = null;
  if (raw.body !== undefined && raw.body !== null) {
    if (method !== "POST") throw runtimeError("hpp_http_body_not_allowed", "only POST requests may have a body");
    if (typeof raw.body !== "string") throw runtimeError("hpp_http_invalid_request", "HTTP body must be a string");
    if (utf8Length(raw.body) > limits.maxHttpRequestBytes) throw runtimeError("hpp_http_request_too_large", "HTTP request body is too large");
    body = raw.body;
  }

  const responseType = raw.responseType === undefined ? "text" : raw.responseType;
  if (responseType !== "json" && responseType !== "text" && responseType !== "arrayBuffer") {
    throw runtimeError("hpp_http_invalid_request", "responseType must be json, text, or arrayBuffer");
  }
  const requestedTimeout = raw.timeoutMs === undefined
    ? limits.maxHttpTimeoutMs
    : raw.timeoutMs;
  if (typeof requestedTimeout !== "number" || !Number.isFinite(requestedTimeout) || requestedTimeout < 1) {
    throw runtimeError("hpp_http_invalid_request", "timeoutMs must be positive");
  }
  const timeoutMs = Math.min(Math.floor(requestedTimeout), limits.maxHttpTimeoutMs, Math.max(1, remainingRunMs));
  return {
    url: url.href,
    method: method as HppHttpMethod,
    headers: normalizeFetchHeaders(raw.headers, limits),
    body,
    responseType,
    timeoutMs,
    maxResponseBytes: limits.maxHttpResponseBytes,
  };
}

function sanitizeResponseHeaders(headers: unknown): Record<string, string> {
  if (headers === undefined || headers === null) return Object.create(null) as Record<string, string>;
  const source = headers instanceof Headers
    ? Array.from(headers.entries())
    : isRecord(headers)
      ? Object.entries(headers)
      : [];
  const out: Record<string, string> = Object.create(null);
  for (const [name, value] of source) {
    if (typeof name !== "string" || typeof value !== "string") continue;
    const lower = name.toLowerCase();
    if (!RESPONSE_HEADER_SET.has(lower)) continue;
    if (/[\r\n\0]/.test(value)) continue;
    out[lower] = value.slice(0, 4096);
  }
  return out;
}

async function readBoundedResponseBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    throw runtimeError("hpp_http_response_too_large", "HTTP response exceeds the byte limit");
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw runtimeError("hpp_http_response_too_large", "HTTP response exceeds the byte limit");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function bytesFromBody(body: unknown, maxBytes: number): Uint8Array {
  if (body === undefined || body === null) return new Uint8Array();
  let bytes: Uint8Array;
  if (typeof body === "string") {
    bytes = textEncoder.encode(body);
  } else if (body instanceof ArrayBuffer) {
    bytes = new Uint8Array(body);
  } else if (ArrayBuffer.isView(body)) {
    bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  } else {
    throw runtimeError("hpp_http_invalid_response", "HTTP response body must be a string, ArrayBuffer, or array view");
  }
  if (bytes.byteLength > maxBytes) {
    throw runtimeError("hpp_http_response_too_large", "HTTP response exceeds the byte limit");
  }
  return bytes;
}

type NormalizedHttpResponse = {
  /** Guest-visible payload (only these fields are converted into handles). */
  response: {
    ok: boolean;
    status: number;
    statusText: string;
    headers: Record<string, string>;
    data: unknown;
  };
  /** Raw decoded byte length, used only for the host-side cumulative budget. */
  byteLength: number;
};

async function normalizeHttpResponse(
  raw: unknown,
  responseType: HppHttpRequest["responseType"],
  limits: HppRuntimeLimits,
): Promise<NormalizedHttpResponse> {
  let status: unknown;
  let statusText: unknown;
  let headers: unknown;
  let bytes: Uint8Array;
  if (typeof Response !== "undefined" && raw instanceof Response) {
    status = raw.status;
    statusText = raw.statusText;
    headers = raw.headers;
    if (raw.status !== 200) {
      try { await raw.body?.cancel(); } catch { /* best effort */ }
      throw runtimeError("hpp_http_status_not_allowed", "HTTP response status must be 200");
    }
    bytes = await readBoundedResponseBytes(raw, limits.maxHttpResponseBytes);
  } else {
    if (!isRecord(raw)) throw runtimeError("hpp_http_invalid_response", "HTTP callback must return a Response or response object");
    status = raw.status;
    statusText = raw.statusText;
    headers = raw.headers;
    bytes = bytesFromBody(raw.body, limits.maxHttpResponseBytes);
  }
  if (typeof status !== "number" || !Number.isInteger(status)) {
    throw runtimeError("hpp_http_invalid_response", "HTTP status must be an integer");
  }
  if (status !== 200) {
    throw runtimeError("hpp_http_status_not_allowed", "HTTP response status must be 200");
  }
  if (statusText !== undefined && typeof statusText !== "string") {
    throw runtimeError("hpp_http_invalid_response", "HTTP statusText must be a string");
  }
  const safeStatusText = typeof statusText === "string" ? statusText.replace(/[\r\n\0]/g, "").slice(0, 128) : "";
  let data: unknown;
  if (responseType === "arrayBuffer") {
    data = bytes.slice().buffer;
  } else {
    const text = textDecoder.decode(bytes);
    if (responseType === "json") {
      if (text.length === 0) {
        data = null;
      } else {
        try {
          data = JSON.parse(text);
        } catch {
          throw runtimeError("hpp_http_invalid_json", "HTTP response is not valid JSON");
        }
      }
    } else {
      data = text;
    }
  }
  return {
    response: {
      ok: true,
      status: 200,
      statusText: safeStatusText,
      headers: sanitizeResponseHeaders(headers),
      data,
    },
    byteLength: bytes.byteLength,
  };
}

function describeHostError(error: unknown): HppRuntimeError {
  if (error instanceof HppRuntimeError) return error;
  if (error instanceof Error && error.name === "AbortError") return runtimeError("hpp_http_timeout", "HTTP request timed out");
  return runtimeError("hpp_http_failed", "HTTP request failed");
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

function toAbortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

/* -------------------------------------------------------------------------- */
/* Guest-side guard. Evaluated before plugin code so it captures pristine     */
/* intrinsics and never invokes plugin getters or toJSON methods.              */
/* -------------------------------------------------------------------------- */

const GUARD_SOURCE = String.raw`(function () {
  "use strict";
  var stringifyPrimitive = JSON.stringify;
  var objectProto = Object.prototype;
  var arrayProto = Array.prototype;
  var getProto = Object.getPrototypeOf;
  var ownNames = Object.getOwnPropertyNames;
  var ownSymbols = Object.getOwnPropertySymbols;
  var getDesc = Object.getOwnPropertyDescriptor;
  var isArray = Array.isArray;
  var isFiniteNumber = Number.isFinite;
  var isSafeInteger = Number.isSafeInteger;
  var WeakSetCtor = WeakSet;
  var ErrorCtor = Error;
  var slice = String.prototype.slice;
  function fail(code, message) {
    throw new ErrorCtor("HPP_GUARD:" + code + ":" + message);
  }
  function utf8Bytes(text) {
    var count = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if (c < 0x80) count += 1;
      else if (c < 0x800) count += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
        var d = text.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) { count += 4; i += 1; }
        else count += 3;
      } else count += 3;
    }
    return count;
  }
  return function (root, maxDepth, maxNodes, maxStringChars, maxBytes, maxKeys) {
    var nodes = 0;
    var bytes = 0;
    var seen = new WeakSetCtor();
    function addBytes(n, code, message) {
      bytes += n;
      if (bytes > maxBytes) fail(code, message);
    }
    function quote(text) {
      if (text.length > maxStringChars) fail("STRING_LIMIT", "string is too long");
      var encoded = stringifyPrimitive(text);
      if (typeof encoded !== "string") fail("STRING_LIMIT", "string cannot be encoded");
      addBytes(utf8Bytes(encoded), "BYTE_LIMIT", "value exceeds byte limit");
      return encoded;
    }
    function walk(value, depth) {
      nodes += 1;
      if (nodes > maxNodes) fail("NODE_LIMIT", "value has too many nodes");
      if (value === null) { addBytes(4, "BYTE_LIMIT", "value exceeds byte limit"); return "null"; }
      var type = typeof value;
      if (type === "string") return quote(value);
      if (type === "number") {
        if (!isFiniteNumber(value)) fail("INVALID_VALUE", "number must be finite");
        var numberText = stringifyPrimitive(value);
        if (typeof numberText !== "string") fail("INVALID_VALUE", "number cannot be encoded");
        addBytes(numberText.length, "BYTE_LIMIT", "value exceeds byte limit");
        return numberText;
      }
      if (type === "boolean") {
        var boolText = value ? "true" : "false";
        addBytes(boolText.length, "BYTE_LIMIT", "value exceeds byte limit");
        return boolText;
      }
      if (type !== "object") fail("UNSUPPORTED_TYPE", "value contains " + type);
      if (depth > maxDepth) fail("DEPTH_LIMIT", "value is too deeply nested");
      if (seen.has(value)) fail("CYCLE", "value contains a cycle");
      seen.add(value);
      var proto = getProto(value);
      if (isArray(value)) {
        if (proto !== arrayProto && proto !== null) fail("NON_PLAIN_OBJECT", "array subclass is not allowed");
        if (ownSymbols(value).length !== 0) fail("SYMBOL_KEY", "symbol keys are not allowed");
        var arrayNames = ownNames(value);
        var length = value.length;
        if (!isSafeInteger(length) || length < 0 || length > maxKeys) fail("KEY_LIMIT", "array is too long");
        if (arrayNames.length !== length + 1) fail("SPARSE_ARRAY", "sparse or augmented arrays are not allowed");
        var arrayText = "[";
        addBytes(1, "BYTE_LIMIT", "value exceeds byte limit");
        for (var i = 0; i < length; i++) {
          var itemDesc = getDesc(value, "" + i);
          if (!itemDesc || itemDesc.get || itemDesc.set || !("value" in itemDesc) || !itemDesc.enumerable) {
            fail("SPARSE_ARRAY", "sparse or accessor array entry is not allowed");
          }
          if (i > 0) { arrayText += ","; addBytes(1, "BYTE_LIMIT", "value exceeds byte limit"); }
          arrayText += walk(itemDesc.value, depth + 1);
        }
        arrayText += "]";
        addBytes(1, "BYTE_LIMIT", "value exceeds byte limit");
        seen.delete(value);
        return arrayText;
      }
      if (proto !== objectProto && proto !== null) fail("NON_PLAIN_OBJECT", "only plain objects are allowed");
      if (ownSymbols(value).length !== 0) fail("SYMBOL_KEY", "symbol keys are not allowed");
      var names = ownNames(value);
      if (names.length > maxKeys) fail("KEY_LIMIT", "object has too many keys");
      var objectText = "{";
      addBytes(1, "BYTE_LIMIT", "value exceeds byte limit");
      for (var j = 0; j < names.length; j++) {
        var key = names[j];
        var desc = getDesc(value, key);
        if (!desc || desc.get || desc.set || !("value" in desc) || !desc.enumerable) {
          fail("ACCESSOR_PROPERTY", "accessor or non-enumerable property is not allowed");
        }
        if (j > 0) { objectText += ","; addBytes(1, "BYTE_LIMIT", "value exceeds byte limit"); }
        objectText += quote(key);
        objectText += ":";
        addBytes(1, "BYTE_LIMIT", "value exceeds byte limit");
        objectText += walk(desc.value, depth + 1);
      }
      objectText += "}";
      addBytes(1, "BYTE_LIMIT", "value exceeds byte limit");
      seen.delete(value);
      return objectText;
    }
    return walk(root, 0);
  };
})()`;

const INSPECT_PLUGIN_SOURCE = String.raw`(function () {
  "use strict";
  var getProto = Object.getPrototypeOf;
  var getDesc = Object.getOwnPropertyDescriptor;
  var objectProto = Object.prototype;
  var isArray = Array.isArray;
  var ErrorCtor = Error;
  function fail(message) { throw new ErrorCtor("HPP_GUARD:INVALID_PLUGIN:" + message); }
  function plain(value, field) {
    if (typeof value !== "object" || value === null || isArray(value)) fail(field + " must be a plain object");
    var proto = getProto(value);
    if (proto !== objectProto && proto !== null) fail(field + " must be a plain object");
  }
  function group(plugin, name) {
    var desc = getDesc(plugin, name);
    if (!desc || desc.value === undefined) return null;
    if (desc.get || desc.set) fail(name + " must not be an accessor");
    plain(desc.value, name);
    return desc.value;
  }
  function method(object, name, field) {
    if (!object) return false;
    var desc = getDesc(object, name);
    if (!desc || desc.value === undefined) return false;
    if (desc.get || desc.set) fail(field + " must not be an accessor");
    if (typeof desc.value !== "function") fail(field + " must be a function");
    return true;
  }
  return function (plugin) {
    plain(plugin, "plugin");
    var searchObject = group(plugin, "search");
    var mediaObject = group(plugin, "media");
    return {
      search: { search: method(searchObject, "search", "search.search") },
      media: {
        getDetail: method(mediaObject, "getDetail", "media.getDetail"),
        resolvePlayback: method(mediaObject, "resolvePlayback", "media.resolvePlayback")
      }
    };
  };
})()`;

let quickJsModulePromise: Promise<QuickJSWASMModule> | undefined;

function getQuickJsModule(): Promise<QuickJSWASMModule> {
  quickJsModulePromise ??= newQuickJSWASMModuleFromVariant(quickJsVariant);
  return quickJsModulePromise;
}

type InspectedPromise =
  | { type: "pending" }
  | { type: "value"; handle: QuickJSHandle }
  | { type: "error"; handle: QuickJSHandle };

type TrackedDisposable = { dispose(): void; alive?: boolean };

class HppExecution {
  private readonly context: QuickJSContext;
  private readonly runtime: QuickJSRuntime;
  private readonly limits: HppRuntimeLimits;
  private readonly httpHandler: HppHttpHandler | undefined;
  private readonly deadline: number;
  private readonly handles = new Set<QuickJSHandle>();
  private readonly disposables = new Set<TrackedDisposable>();
  private readonly deferreds = new Set<QuickJSDeferredPromise>();
  private readonly controllers = new Set<AbortController>();
  private readonly requestTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly waiters = new Set<() => void>();
  private readonly timeoutPromise: Promise<never>;
  private rejectTimeout!: (error: HppRuntimeError) => void;
  private overallTimer: ReturnType<typeof setTimeout> | undefined;
  private activity = 0;
  private httpCount = 0;
  private httpResponseNodes = 0;
  private httpResponseBytes = 0;
  private timedOut = false;
  private fatalError: HppRuntimeError | undefined;
  private closing = false;
  private disposed = false;
  private guardHandle: QuickJSHandle | undefined;
  private inspectHandle: QuickJSHandle | undefined;

  constructor(module: QuickJSWASMModule, limits: HppRuntimeLimits, http: HppHttpHandler | undefined) {
    this.limits = limits;
    this.httpHandler = http;
    this.deadline = Date.now() + limits.maxRunTimeMs;
    this.runtime = module.newRuntime();
    this.runtime.setMemoryLimit(limits.memoryLimitBytes);
    this.runtime.setMaxStackSize(limits.maxStackSizeBytes);
    this.runtime.setInterruptHandler(() => this.interruptIfNeeded());
    this.context = this.runtime.newContext();
    this.timeoutPromise = new Promise<never>((_, reject) => {
      this.rejectTimeout = reject;
    });
    // Prevent an unhandled rejection if the timeout lands just as a run unwinds.
    void this.timeoutPromise.catch(() => undefined);
    this.overallTimer = setTimeout(() => this.abortRunForTimeout(), limits.maxRunTimeMs);
  }

  private track<T extends QuickJSHandle>(handle: T): T {
    this.handles.add(handle);
    return handle;
  }

  private trackDisposable<T extends TrackedDisposable>(value: T): T {
    this.disposables.add(value);
    return value;
  }

  private trackDeferred(deferred: QuickJSDeferredPromise): QuickJSDeferredPromise {
    this.deferreds.add(deferred);
    return deferred;
  }

  private interruptIfNeeded(): boolean {
    if (this.closing || this.disposed || this.timedOut || this.fatalError) return true;
    if (Date.now() >= this.deadline) {
      this.timedOut = true;
      return true;
    }
    return false;
  }

  private throwIfTimedOut(): void {
    if (this.fatalError) throw this.fatalError;
    if (this.timedOut || Date.now() >= this.deadline) {
      this.timedOut = true;
      throw runtimeError("hpp_timeout", "HPP execution timed out");
    }
  }

  /**
   * Mark the whole run as failed and abort any in-flight host requests. Budget
   * violations are intentionally not catchable by the plugin: once set, the
   * interrupt handler and settle loops surface `fatalError` even if guest code
   * catches the rejected `hg.http.fetch` promise.
   */
  private failRunWith(error: HppRuntimeError): void {
    this.fatalError ??= error;
    for (const controller of this.controllers) {
      try {
        controller.abort();
      } catch {
        // best effort
      }
    }
    this.wake();
  }

  private abortRunForTimeout(): void {
    if (this.closing || this.disposed || this.timedOut || this.fatalError) return;
    this.timedOut = true;
    try {
      this.runtime.setInterruptHandler(() => true);
    } catch {
      // The runtime may already be unwinding.
    }
    for (const controller of this.controllers) {
      try {
        controller.abort();
      } catch {
        // best effort
      }
    }
    this.wake();
    this.rejectTimeout(runtimeError("hpp_timeout", "HPP execution timed out"));
  }

  private wake(): void {
    this.activity += 1;
    const waiters = Array.from(this.waiters);
    this.waiters.clear();
    for (const wake of waiters) wake();
  }

  private waitForActivity(seen: number): Promise<void> {
    if (this.activity !== seen || this.runtime.hasPendingJob()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const wake = (): void => {
        if (settled) return;
        settled = true;
        this.waiters.delete(wake);
        resolve();
      };
      this.waiters.add(wake);
      this.timeoutPromise.then(
        () => undefined,
        (error: unknown) => {
          if (settled) return;
          settled = true;
          this.waiters.delete(wake);
          reject(error);
        },
      );
    });
  }

  private inspectPromise(handle: QuickJSHandle): InspectedPromise {
    const state = this.context.getPromiseState(handle);
    if (state.type === "pending") return { type: "pending" };
    if (state.type === "fulfilled") {
      if (state.notAPromise) return { type: "value", handle };
      return { type: "value", handle: this.track(state.value) };
    }
    return { type: "error", handle: this.track(state.error!) };
  }

  private drainPendingJobs(): void {
    while (this.runtime.hasPendingJob()) {
      this.throwIfTimedOut();
      const result = this.runtime.executePendingJobs(64);
      if ("error" in result) {
        const errorHandle = this.track(result.error!);
        throw this.guestError(errorHandle);
      }
      result.dispose();
    }
  }

  private async settle(handle: QuickJSHandle): Promise<QuickJSHandle> {
    while (true) {
      this.throwIfTimedOut();
      const current = this.inspectPromise(handle);
      if (current.type === "value") return current.handle;
      if (current.type === "error") throw this.guestError(current.handle);

      const seen = this.activity;
      this.drainPendingJobs();
      this.throwIfTimedOut();

      const afterJobs = this.inspectPromise(handle);
      if (afterJobs.type === "value") return afterJobs.handle;
      if (afterJobs.type === "error") throw this.guestError(afterJobs.handle);

      if (this.activity !== seen || this.runtime.hasPendingJob()) continue;
      await this.waitForActivity(this.activity);
    }
  }

  private readGuestString(handle: QuickJSHandle, maxLength = 1000): string {
    try {
      if (this.context.typeof(handle) !== "string") return "";
      return this.context.getString(handle).slice(0, maxLength);
    } catch {
      return "";
    }
  }

  private readGuestError(handle: QuickJSHandle): { name: string; message: string } {
    let name = "Error";
    let message = "";
    try {
      const type = this.context.typeof(handle);
      if (type === "string") {
        message = this.context.getString(handle).slice(0, 1000);
        return { name, message };
      }
      if (type !== "object") return { name, message: String(this.context.dump(handle)).slice(0, 1000) };
      let nameHandle: QuickJSHandle | undefined;
      let messageHandle: QuickJSHandle | undefined;
      try {
        nameHandle = this.context.getProp(handle, "name");
        messageHandle = this.context.getProp(handle, "message");
        name = this.readGuestString(nameHandle, 120) || name;
        message = this.readGuestString(messageHandle, 1000);
      } finally {
        for (const temp of [nameHandle, messageHandle]) {
          if (!temp || !temp.alive) continue;
          try { temp.dispose(); } catch { /* best effort */ }
        }
      }
    } catch {
      // A hostile thrown Proxy can fail while being inspected; use the generic fallback.
    }
    return { name, message };
  }

  private guestError(handle: QuickJSHandle): HppRuntimeError {
    if (this.fatalError) return this.fatalError;
    if (this.timedOut || this.closing) return runtimeError("hpp_timeout", "HPP execution timed out");
    if (Date.now() >= this.deadline) {
      this.timedOut = true;
      return runtimeError("hpp_timeout", "HPP execution timed out");
    }
    const { name, message } = this.readGuestError(handle);
    if (this.timedOut) return runtimeError("hpp_timeout", "HPP execution timed out");
    if (message === "interrupted" || (name === "InternalError" && /interrupted/i.test(message))) {
      this.timedOut = true;
      return runtimeError("hpp_timeout", "HPP execution timed out");
    }
    if (/out of memory/i.test(message) || /out of memory/i.test(name)) {
      return runtimeError("hpp_memory_limit", "HPP execution exceeded the memory limit");
    }
    if (/stack overflow|maximum call stack|too much recursion/i.test(message)) {
      return runtimeError("hpp_stack_limit", "HPP execution exceeded the stack limit");
    }
    if (/could not load module|import\(\).*not supported|dynamic import/i.test(message)) {
      return runtimeError("hpp_invalid_module", "HPP modules cannot import external files");
    }
    const httpMatch = /^HPP_HTTP:([a-z0-9_]+):([\s\S]*)$/.exec(message);
    if (httpMatch) return runtimeError(httpMatch[1], httpMatch[2].slice(0, 500));
    const guardMatch = /^HPP_GUARD:([A-Z_]+):([\s\S]*)$/.exec(message);
    if (guardMatch) return runtimeError("hpp_invalid_value", `${guardMatch[1]}: ${guardMatch[2]}`.slice(0, 500));
    return runtimeError("hpp_execution_error", `Plugin threw ${name}: ${message || "(no message)"}`.slice(0, 600));
  }

  private evalGuest(code: string, filename: string, type: "global" | "module"): QuickJSHandle {
    const result = this.context.evalCode(code, filename, { type });
    if ("error" in result) {
      const errorHandle = this.track(result.error!);
      throw this.guestError(errorHandle);
    }
    return this.track(result.value);
  }

  private snapshotGuestValue(
    handle: QuickJSHandle,
    spec: { maxDepth: number; maxNodes: number; maxStringChars: number; maxBytes: number; maxKeys: number; invalidCode: string; limitCode: string },
  ): unknown {
    if (!this.guardHandle) throw runtimeError("hpp_internal_error", "missing guard handle");
    // Short-lived helper handles are disposed as soon as the snapshot is read;
    // only the long-lived plugin/guard handles stay tracked until run end.
    const temps: QuickJSHandle[] = [];
    const tempNumber = (value: number): QuickJSHandle => {
      const created = this.context.newNumber(value);
      temps.push(created);
      return created;
    };
    try {
      const result = this.context.callFunction(
        this.guardHandle,
        this.context.undefined,
        handle,
        tempNumber(spec.maxDepth),
        tempNumber(spec.maxNodes),
        tempNumber(spec.maxStringChars),
        tempNumber(spec.maxBytes),
        tempNumber(spec.maxKeys),
      );
      if ("error" in result) {
        const errorHandle = result.error!;
        try {
          const { message } = this.readGuestError(errorHandle);
          const match = /^HPP_GUARD:([A-Z_]+):([\s\S]*)$/.exec(message);
          if (match) {
            const isLimit = ["STRING_LIMIT", "BYTE_LIMIT", "NODE_LIMIT", "DEPTH_LIMIT", "KEY_LIMIT"].includes(match[1]);
            throw runtimeError(isLimit ? spec.limitCode : spec.invalidCode, `${match[1]}: ${match[2]}`.slice(0, 500));
          }
          throw runtimeError(spec.invalidCode, message || "value could not be serialized safely");
        } finally {
          if (errorHandle.alive) {
            try { errorHandle.dispose(); } catch { /* best effort */ }
          }
        }
      }
      const textHandle = result.value;
      let text: string;
      try {
        text = this.context.getString(textHandle);
      } finally {
        if (textHandle.alive) {
          try { textHandle.dispose(); } catch { /* best effort */ }
        }
      }
      if (utf8Length(text) > spec.maxBytes) throw runtimeError(spec.limitCode, "serialized value exceeds the byte limit");
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw runtimeError(spec.invalidCode, "serialized value is not valid JSON");
      }
    } finally {
      for (let index = temps.length - 1; index >= 0; index--) {
        const temp = temps[index];
        if (!temp.alive) continue;
        try { temp.dispose(); } catch { /* best effort */ }
      }
    }
  }

  /**
   * Convert a host JSON-ish value into QuickJS handles.
   *
   * When `scope` is supplied (HTTP responses), every newly created handle is
   * recorded there instead of the run-long `handles` set, so the caller can
   * dispose the whole conversion immediately after the guest promise settles.
   * `scope` also enables the cumulative per-run node budget: a response that
   * would exceed it fails the run with `hpp_response_budget_exceeded`.
   */
  private toGuestValue(
    value: unknown,
    budget: { nodes: number } = { nodes: 0 },
    depth = 0,
    scope?: QuickJSHandle[],
  ): QuickJSHandle {
    budget.nodes += 1;
    if (budget.nodes > this.limits.maxHttpResponseNodes || depth > this.limits.maxOutputDepth) {
      throw runtimeError("hpp_http_response_too_large", "HTTP response structure is too large");
    }
    if (scope) {
      this.httpResponseNodes += 1;
      if (this.httpResponseNodes > this.limits.maxRunHttpResponseNodes) {
        throw runtimeError("hpp_response_budget_exceeded", "Cumulative HTTP response node budget exceeded");
      }
    }
    const own = (handle: QuickJSHandle): QuickJSHandle => {
      if (scope) scope.push(handle);
      else this.track(handle);
      return handle;
    };
    if (value === null || value === undefined) return this.context.null;
    if (typeof value === "string") return own(this.context.newString(value));
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return own(this.context.newString(String(value)));
      return own(this.context.newNumber(value));
    }
    if (typeof value === "boolean") return value ? this.context.true : this.context.false;
    if (value instanceof ArrayBuffer) {
      return own(this.context.newArrayBuffer(value));
    }
    if (ArrayBuffer.isView(value)) {
      const copy = new Uint8Array(value.byteLength);
      copy.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      return own(this.context.newArrayBuffer(copy.buffer));
    }
    if (Array.isArray(value)) {
      const array = own(this.context.newArray());
      for (let index = 0; index < value.length; index++) {
        const item = this.toGuestValue(value[index], budget, depth + 1, scope);
        this.context.defineProp(array, index, { value: item, enumerable: true, configurable: true });
      }
      return array;
    }
    if (isRecord(value)) {
      const object = own(this.context.newObject());
      for (const [key, entry] of Object.entries(value)) {
        if (entry === undefined) continue;
        const item = this.toGuestValue(entry, budget, depth + 1, scope);
        this.context.defineProp(object, key, { value: item, enumerable: true, configurable: true });
      }
      return object;
    }
    throw runtimeError("hpp_http_invalid_response", "HTTP response contains a non-JSON value");
  }

  private rejectDeferred(deferred: QuickJSDeferredPromise, error: HppRuntimeError): void {
    if (this.closing || this.disposed || !this.context.alive) return;
    const message = `HPP_HTTP:${error.code}:${error.message}`;
    let errorHandle: QuickJSHandle | undefined;
    try {
      errorHandle = this.context.newError({ name: "HppHttpError", message });
      if (deferred.alive) deferred.reject(errorHandle);
    } catch {
      // The runtime may be interrupted concurrently; cleanup will dispose it.
    } finally {
      if (errorHandle && errorHandle.alive) {
        try { errorHandle.dispose(); } catch { /* best effort */ }
      }
    }
  }

  /**
   * Resolve the guest promise and dispose every temporary response handle in
   * the same turn. Guest code keeps its own reference to the resolved value, so
   * dropping the host handles does not invalidate it.
   */
  private resolveDeferred(deferred: QuickJSDeferredPromise, response: unknown): void {
    if (this.closing || this.disposed || !this.context.alive) return;
    const scope: QuickJSHandle[] = [];
    try {
      const guestValue = this.toGuestValue(response, { nodes: 0 }, 0, scope);
      if (deferred.alive) deferred.resolve(guestValue);
    } finally {
      for (let index = scope.length - 1; index >= 0; index--) {
        const handle = scope[index];
        if (!handle.alive) continue;
        try { handle.dispose(); } catch { /* best effort */ }
      }
    }
  }

  private disposeDeferred(deferred: QuickJSDeferredPromise): void {
    this.deferreds.delete(deferred);
    if (!deferred.alive) return;
    try { deferred.dispose(); } catch { /* best effort */ }
  }

  private createBridgeFunction(): VmFunctionImplementation<QuickJSHandle> {
    return (optionsHandle) => {
      this.httpCount += 1;
      const attempt = this.httpCount;
      if (attempt > this.limits.maxHttpRequests) {
        const errorHandle = this.track(this.context.newError({
          name: "HppHttpError",
          message: "HPP_HTTP:hpp_http_budget_exceeded:HTTP request count budget exceeded",
        }));
        return { error: errorHandle };
      }
      const deferred = this.trackDeferred(this.context.newPromise());
      const retainedOptions = this.track(optionsHandle.dup());

      // Never call back into QuickJS while it is invoking this host function.
      void Promise.resolve().then(async () => {
        if (this.closing || this.disposed || this.timedOut || this.fatalError) {
          this.disposeDeferred(deferred);
          this.wake();
          return;
        }
        let controller: AbortController | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const rawOptions = this.snapshotGuestValue(retainedOptions, {
            maxDepth: this.limits.maxHttpOptionsDepth,
            maxNodes: this.limits.maxHttpOptionsNodes,
            maxStringChars: this.limits.maxHttpOptionsBytes,
            maxBytes: this.limits.maxHttpOptionsBytes,
            maxKeys: this.limits.maxHttpOptionsKeys,
            invalidCode: "hpp_http_invalid_request",
            limitCode: "hpp_http_options_too_large",
          });
          const allowInsecure = this.allowInsecureHttp;
          const remaining = this.deadline - Date.now();
          const request = normalizeFetchRequest(rawOptions, allowInsecure, this.limits, remaining);
          if (!this.httpHandler) throw runtimeError("hpp_http_unavailable", "HTTP bridge is unavailable");
          controller = new AbortController();
          this.controllers.add(controller);
          const activeController = controller;
          const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              activeController.abort();
              reject(runtimeError("hpp_http_timeout", "HTTP request timed out"));
            }, request.timeoutMs);
            this.requestTimers.add(timer);
          });
          const fetchPromise = Promise.resolve().then(() => this.httpHandler!(request, { signal: activeController.signal }));
          const rawResponse = await Promise.race([fetchPromise, timeoutPromise]);
          const normalized = await normalizeHttpResponse(rawResponse, request.responseType, this.limits);
          this.httpResponseBytes += normalized.byteLength;
          if (this.httpResponseBytes > this.limits.maxRunHttpResponseBytes) {
            throw runtimeError("hpp_response_budget_exceeded", "Cumulative HTTP response byte budget exceeded");
          }
          this.resolveDeferred(deferred, normalized.response);
        } catch (error) {
          const failure = describeHostError(error);
          if (failure.code === "hpp_response_budget_exceeded") this.failRunWith(failure);
          if (!this.closing && !this.timedOut) this.rejectDeferred(deferred, failure);
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
            this.requestTimers.delete(timer);
          }
          if (controller) this.controllers.delete(controller);
          this.disposeDeferred(deferred);
          this.wake();
        }
      });

      return deferred.handle;
    };
  }

  private allowInsecureHttp = false;

  private buildHg(): QuickJSHandle {
    const hg = this.track(this.context.newObject());
    const http = this.track(this.context.newObject());
    const fetch = this.track(this.context.newFunction("fetch", this.createBridgeFunction()));
    this.context.defineProp(http, "fetch", { value: fetch, enumerable: true, configurable: false });
    this.context.defineProp(hg, "http", { value: http, enumerable: true, configurable: false });
    return hg;
  }

  private buildCallContext(): QuickJSHandle {
    const callContext = this.track(this.context.newObject());
    const signal = this.track(this.context.newObject());
    this.context.defineProp(signal, "aborted", { value: this.context.false, enumerable: true, configurable: false });
    this.context.defineProp(callContext, "signal", { value: signal, enumerable: true, configurable: false });
    return callContext;
  }

  private inspectPlugin(plugin: QuickJSHandle): HppCapabilities {
    if (!this.inspectHandle) throw runtimeError("hpp_internal_error", "missing plugin inspector");
    const result = this.context.callFunction(this.inspectHandle, this.context.undefined, plugin);
    if ("error" in result) {
      const errorHandle = this.track(result.error!);
      throw this.guestError(errorHandle);
    }
    const capabilitiesHandle = this.track(result.value);
    const parsed = this.snapshotGuestValue(capabilitiesHandle, {
      maxDepth: 4,
      maxNodes: 32,
      maxStringChars: 64,
      maxBytes: 4096,
      maxKeys: 16,
      invalidCode: "hpp_invalid_plugin",
      limitCode: "hpp_invalid_plugin",
    });
    if (!isRecord(parsed) || !isRecord(parsed.search) || !isRecord(parsed.media)) {
      throw runtimeError("hpp_invalid_plugin", "plugin capability shape is invalid");
    }
    const searchSearch = parsed.search.search;
    const getDetail = parsed.media.getDetail;
    const resolvePlayback = parsed.media.resolvePlayback;
    if (typeof searchSearch !== "boolean" || typeof getDetail !== "boolean" || typeof resolvePlayback !== "boolean") {
      throw runtimeError("hpp_invalid_plugin", "plugin capability flags are invalid");
    }
    return {
      search: { search: searchSearch },
      media: { getDetail, resolvePlayback },
    };
  }

  async execute(code: string, method: HppMethod, params: Record<string, unknown>): Promise<unknown> {
    try {
      this.guardHandle = this.evalGuest(GUARD_SOURCE, "hpp-guard.js", "global");
      this.inspectHandle = this.evalGuest(INSPECT_PLUGIN_SOURCE, "hpp-plugin-inspect.js", "global");

      const moduleNs = this.evalGuest(code, "hpp-plugin.js", "module");
      const moduleState = this.inspectPromise(moduleNs);
      if (moduleState.type !== "value" || moduleState.handle !== moduleNs) {
        throw runtimeError("hpp_invalid_module", "top-level await is not allowed in HPP modules");
      }

      const namesResult = this.context.getOwnPropertyNames(moduleNs);
      if ("error" in namesResult) {
        const errorHandle = this.track(namesResult.error!);
        throw this.guestError(errorHandle);
      }
      const names = this.trackDisposable(namesResult.value);
      const exportNames = names.map(handle => this.context.getString(handle));
      const uniqueNames = new Set(exportNames);
      if (exportNames.length !== 2 || !uniqueNames.has("meta") || !uniqueNames.has("default")) {
        throw runtimeError("hpp_invalid_module", "HPP module must export exactly meta and default");
      }

      const metaHandle = this.track(this.context.getProp(moduleNs, "meta"));
      const factoryHandle = this.track(this.context.getProp(moduleNs, "default"));
      if (this.context.typeof(factoryHandle) !== "function") {
        throw runtimeError("hpp_invalid_module", "default export must be the plugin factory function");
      }
      const metaRaw = this.snapshotGuestValue(metaHandle, {
        maxDepth: this.limits.maxMetaDepth,
        maxNodes: this.limits.maxMetaNodes,
        maxStringChars: this.limits.maxMetaBytes,
        maxBytes: this.limits.maxMetaBytes,
        maxKeys: this.limits.maxMetaKeys,
        invalidCode: "hpp_invalid_meta",
        limitCode: "hpp_invalid_meta",
      });
      const meta = validateMeta(metaRaw);
      this.allowInsecureHttp = meta.allowInsecureHttp === true;

      const hg = this.buildHg();
      const factoryResult = this.context.callFunction(factoryHandle, this.context.undefined, hg);
      if ("error" in factoryResult) {
        const errorHandle = this.track(factoryResult.error!);
        throw this.guestError(errorHandle);
      }
      const factoryValueHandle = this.track(factoryResult.value);
      const pluginHandle = await this.settle(factoryValueHandle);
      const capabilities = this.inspectPlugin(pluginHandle);

      if (method === "probe") {
        return { meta, capabilities } satisfies HppProbeResult;
      }

      let groupName: "search" | "media";
      let methodName: string;
      let supported: boolean;
      if (method === "search.search") {
        groupName = "search";
        methodName = "search";
        supported = capabilities.search.search;
      } else if (method === "media.getDetail") {
        groupName = "media";
        methodName = "getDetail";
        supported = capabilities.media.getDetail;
      } else {
        groupName = "media";
        methodName = "resolvePlayback";
        supported = capabilities.media.resolvePlayback;
      }
      if (!supported) throw runtimeError("hpp_unsupported_method", `plugin does not implement ${method}`);

      const groupHandle = this.track(this.context.getProp(pluginHandle, groupName));
      const methodHandle = this.track(this.context.getProp(groupHandle, methodName));
      if (this.context.typeof(methodHandle) !== "function") {
        throw runtimeError("hpp_invalid_plugin", `${method} is not a function`);
      }
      const guestParams = this.toGuestValue(params);
      const callContext = this.buildCallContext();
      const methodResult = this.context.callFunction(methodHandle, groupHandle, guestParams, callContext);
      if ("error" in methodResult) {
        const errorHandle = this.track(methodResult.error!);
        throw this.guestError(errorHandle);
      }
      const methodValueHandle = this.track(methodResult.value);
      const settledHandle = await this.settle(methodValueHandle);
      const rawResult = this.snapshotGuestValue(settledHandle, {
        maxDepth: this.limits.maxOutputDepth,
        maxNodes: this.limits.maxOutputNodes,
        maxStringChars: this.limits.maxOutputBytes,
        maxBytes: this.limits.maxOutputBytes,
        maxKeys: this.limits.maxOutputKeys,
        invalidCode: "hpp_invalid_result",
        limitCode: "hpp_output_limit",
      });

      if (this.fatalError) throw this.fatalError;
      if (method === "search.search") return validateSearchPage(rawResult, this.allowInsecureHttp);
      if (method === "media.getDetail") return validateMediaDetail(rawResult, this.allowInsecureHttp);
      return validatePlaybackInfo(rawResult, this.allowInsecureHttp);
    } catch (error) {
      if (this.fatalError) throw this.fatalError;
      if (error instanceof HppRuntimeError) throw error;
      if (this.timedOut) throw runtimeError("hpp_timeout", "HPP execution timed out");
      throw runtimeError("hpp_internal_error", error instanceof Error ? error.message : "HPP runtime failure");
    } finally {
      this.dispose();
    }
  }

  private dispose(): void {
    if (this.disposed || this.closing) {
      this.disposed = true;
      return;
    }
    this.closing = true;
    if (this.overallTimer !== undefined) clearTimeout(this.overallTimer);
    for (const timer of this.requestTimers) clearTimeout(timer);
    this.requestTimers.clear();
    for (const controller of this.controllers) {
      try {
        controller.abort();
      } catch {
        // best effort
      }
    }
    this.controllers.clear();
    this.wake();
    try {
      this.runtime.removeInterruptHandler();
    } catch {
      // Ignore cleanup failures on an interrupted runtime.
    }
    for (const deferred of Array.from(this.deferreds).reverse()) {
      if (!deferred.alive) continue;
      try {
        deferred.dispose();
      } catch {
        // best effort
      }
    }
    for (const handle of Array.from(this.handles).reverse()) {
      if (!handle.alive) continue;
      try {
        handle.dispose();
      } catch {
        // best effort
      }
    }
    for (const disposable of Array.from(this.disposables).reverse()) {
      if (disposable.alive === false) continue;
      try {
        disposable.dispose();
      } catch {
        // best effort
      }
    }
    try {
      if (this.context.alive) this.context.dispose();
    } catch {
      // best effort
    }
    try {
      if (this.runtime.alive) this.runtime.dispose();
    } catch {
      // best effort
    }
    this.disposed = true;
  }
}

/**
 * Controlled browser-side HPP entrypoint.
 *
 * `http` is a host callback (never guest code). The plugin receives only
 * `hg.http.fetch`, whose requests and responses are filtered before crossing
 * the bridge. `options` is optional and exists for tests/embedding limits.
 */
export async function runHpp(
  code: string,
  method: HppMethod,
  params: unknown = {},
  http?: HppHttpHandler,
  options: HppRunOptions = {},
): Promise<unknown> {
  const limits = normalizeLimits(options?.limits);
  if (typeof code !== "string" || code.length === 0) throw runtimeError("hpp_invalid_code", "plugin code must be a string");
  if (utf8Length(code) > limits.maxPluginCodeBytes) {
    throw runtimeError("hpp_plugin_too_large", "plugin code exceeds the byte limit");
  }
  const checkedMethod = validateMethod(method);
  const normalizedParams = normalizeParams(checkedMethod, params);
  if (utf8Length(JSON.stringify(normalizedParams)) > limits.maxParamsBytes) {
    throw runtimeError("hpp_invalid_params", "params exceed the byte limit");
  }
  if (http !== undefined && typeof http !== "function") {
    throw runtimeError("hpp_invalid_options", "http must be a function when provided");
  }
  const module = await getQuickJsModule();
  const execution = new HppExecution(module, limits, http);
  return execution.execute(code, checkedMethod, normalizedParams);
}

export async function probeHpp(code: string, http?: HppHttpHandler, options: HppRunOptions = {}): Promise<HppProbeResult> {
  return (await runHpp(code, "probe", {}, http, options)) as HppProbeResult;
}

export function serializeHppError(error: unknown): { code: string; message: string } {
  if (error instanceof HppRuntimeError) return { code: error.code, message: error.message.slice(0, 500) };
  return { code: "hpp_worker_error", message: "HPP runtime failed" };
}
