import type { Env } from "../env";
import { HttpError } from "./http";
import {
  publicRadioArtworkPath,
  publicRadioCapabilities,
  stableRadioStationId,
  stableRadioStreamId,
  type RadioStationDTO,
  type RadioStreamDTO,
} from "./radio-store";
import { validateSourceUrl } from "./safe-fetch";

/**
 * On-demand Radio Browser directory.
 *
 * Search results are cached in D1 for 3 hours and normalized into the small
 * directory tables so playback can be resolved without putting upstream URLs
 * in public responses. No full global station import is performed here.
 */

export const RADIO_BROWSER_SOURCE_ID = "radio-browser";
export const RADIO_BROWSER_SEARCH_TTL_MS = 3 * 60 * 60 * 1000;
export const RADIO_BROWSER_FACETS_TTL_MS = 24 * 60 * 60 * 1000;
export const RADIO_BROWSER_MIRROR_TIMEOUT_MS = 3500;
export const RADIO_BROWSER_MAX_RESPONSE_BYTES = 1024 * 1024;

export const DEFAULT_RADIO_BROWSER_MIRRORS = [
  "https://at1.api.radio-browser.info",
  "https://de1.api.radio-browser.info",
  "https://fi1.api.radio-browser.info",
] as const;

export interface RadioBrowserSearchInput {
  q?: string | null;
  countryCode?: string | null;
  language?: string | null;
  genre?: string | null;
  page?: number | string | null;
  limit?: number | string | null;
}

export interface RadioBrowserSearchResult {
  stations: RadioStationDTO[];
  unsupportedCount: number;
  stale?: true;
}

export interface RadioBrowserCountryFacet {
  code: string;
  name: string;
}

export interface RadioBrowserFacets {
  countries: RadioBrowserCountryFacet[];
  languages: string[];
  genres: string[];
}

export interface RadioBrowserDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

type RadioBrowserProtocol = "hls" | "progressive";

interface NormalizedSearchInput {
  q: string;
  countryCode: string;
  language: string;
  genre: string;
  page: number;
  limit: number;
}

interface DirectoryStreamRecord {
  id: string;
  url: string;
  lineIndex: number;
  codec: string;
  bitrateKbps: number | null;
  protocol: RadioBrowserProtocol;
}

interface DirectoryStationRecord {
  id: string;
  sourceItemId: string;
  title: string;
  countryCode: string;
  countryName: string;
  region: string;
  city: string;
  languages: string[];
  genres: string[];
  frequency: string;
  homepage: string;
  artworkUrl: string;
  description: string;
  streams: DirectoryStreamRecord[];
}

interface NormalizedDirectoryResult {
  stations: DirectoryStationRecord[];
  unsupportedCount: number;
}

interface CachedSearchPayload {
  stations: RadioStationDTO[];
  unsupportedCount: number;
}

interface DirectoryCacheRow {
  payload: unknown;
  expires_at: number;
}

interface CacheReadResult {
  payload: unknown;
  fresh: boolean;
}

const SEARCH_CACHE_PREFIX = "search:v1:";
const FACETS_CACHE_KEY = "facets:v1";
const MAX_SEARCH_TEXT = 120;
const MAX_FILTER_TEXT = 80;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value: unknown, maxLength = 200): string {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function cleanList(raw: unknown, maxItems = 20, maxLength = 80): string[] {
  const candidates = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[,;]/)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of candidates) {
    const item = cleanText(value, maxLength);
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= maxItems) break;
  }
  return out;
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function normalizeSearchInput(input: RadioBrowserSearchInput = {}): NormalizedSearchInput {
  return {
    q: cleanText(input.q, MAX_SEARCH_TEXT),
    countryCode: cleanText(input.countryCode, MAX_FILTER_TEXT).toUpperCase(),
    language: cleanText(input.language, MAX_FILTER_TEXT),
    genre: cleanText(input.genre, MAX_FILTER_TEXT),
    page: clampInteger(input.page, 1, 1, 20),
    limit: clampInteger(input.limit, 24, 1, 24),
  };
}

/** Opaque deterministic cache key so search terms are not embedded in D1 keys. */
function cacheFingerprint(value: string): string {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    h1 = h2 ^ Math.imul(h1 ^ code, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ code, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ code, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ code, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  return [h1, h2, h3, h4]
    .map((word) => (word >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

function searchCacheKey(input: NormalizedSearchInput): string {
  const fingerprint = cacheFingerprint(JSON.stringify([
    input.q,
    input.countryCode,
    input.language,
    input.genre,
    input.page,
    input.limit,
  ]));
  return SEARCH_CACHE_PREFIX + fingerprint;
}

function normalizeMirrorBase(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    const path = parsed.pathname.replace(/\/+$/, "");
    return parsed.origin + (path && path !== "/" ? path : "");
  } catch {
    return null;
  }
}

/** Server-controlled mirror order. Invalid or non-HTTPS entries are ignored. */
function getRadioBrowserMirrors(env: Env): string[] {
  const raw = typeof env.RADIO_BROWSER_MIRRORS === "string"
    ? env.RADIO_BROWSER_MIRRORS.split(",")
    : [...DEFAULT_RADIO_BROWSER_MIRRORS];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const mirror = normalizeMirrorBase(entry);
    if (!mirror || seen.has(mirror)) continue;
    seen.add(mirror);
    out.push(mirror);
  }
  return out;
}

function abortError(): Error {
  return new Error("aborted");
}

/** A timeout must also release fetch/body mocks that ignore AbortSignal. */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function cancelResponse(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    /* ignore */
  }
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!response.body) throw new Error("empty_body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await raceWithAbort(reader.read(), signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          void reader.cancel().catch(() => {});
        } catch {
          /* ignore */
        }
        throw new Error("too_large");
      }
      chunks.push(value);
    }
  } catch (error) {
    try {
      void reader.cancel().catch(() => {});
    } catch {
      /* ignore */
    }
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function fetchRadioBrowserArray(
  endpoint: URL,
  fetchImpl: typeof fetch,
  timeoutMs = RADIO_BROWSER_MIRROR_TIMEOUT_MS,
): Promise<unknown[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    let response: Response;
    try {
      response = await raceWithAbort(
        fetchImpl(endpoint.toString(), {
          method: "GET",
          redirect: "manual",
          headers: {
            accept: "application/json",
            "user-agent": "MyTV-Radio-Directory/0.14.2",
          },
          signal: controller.signal,
        }),
        controller.signal,
      );
    } catch {
      throw new Error("fetch_failed");
    }

    if (!response.ok) {
      cancelResponse(response);
      throw new Error("http_failed");
    }

    const declared = response.headers.get("content-length");
    if (
      declared &&
      /^\d+$/.test(declared.trim()) &&
      Number(declared.trim()) > RADIO_BROWSER_MAX_RESPONSE_BYTES
    ) {
      cancelResponse(response);
      throw new Error("too_large");
    }

    const bytes = await readBoundedBytes(
      response,
      RADIO_BROWSER_MAX_RESPONSE_BYTES,
      controller.signal,
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new Error("invalid_json");
    }
    if (!Array.isArray(parsed)) throw new Error("not_array");
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFirstArray(
  mirrors: string[],
  path: string,
  params: URLSearchParams,
  fetchImpl: typeof fetch,
): Promise<unknown[] | null> {
  for (const mirror of mirrors) {
    const endpoint = new URL(`${mirror}${path}`);
    for (const [key, value] of params) endpoint.searchParams.append(key, value);
    try {
      return await fetchRadioBrowserArray(endpoint, fetchImpl);
    } catch {
      /* Try the next mirror. Never log the mirror or search URL. */
    }
  }
  return null;
}

async function readDirectoryCache(
  env: Env,
  key: string,
  now: number,
): Promise<CacheReadResult | null> {
  const row = await env.DB.prepare(
    "SELECT payload, expires_at FROM radio_directory_cache WHERE key = ? LIMIT 1",
  )
    .bind(key)
    .first<DirectoryCacheRow>();
  if (!row) return null;
  let payload: unknown = row.payload;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch {
      return null;
    }
  }
  const expiresAt = Number(row.expires_at);
  return {
    payload,
    fresh: Number.isFinite(expiresAt) && expiresAt > now,
  };
}

function parseCachedSearchPayload(payload: unknown): CachedSearchPayload | null {
  if (!isRecord(payload) || !Array.isArray(payload.stations)) return null;
  const unsupportedCount = Number(payload.unsupportedCount);
  if (!Number.isFinite(unsupportedCount) || unsupportedCount < 0) return null;
  return {
    stations: payload.stations as RadioStationDTO[],
    unsupportedCount: Math.trunc(unsupportedCount),
  };
}

function parseCachedFacetsPayload(payload: unknown): RadioBrowserFacets | null {
  if (
    !isRecord(payload) ||
    !Array.isArray(payload.countries) ||
    !Array.isArray(payload.languages) ||
    !Array.isArray(payload.genres)
  ) {
    return null;
  }
  const countries: RadioBrowserCountryFacet[] = [];
  for (const entry of payload.countries) {
    if (!isRecord(entry)) continue;
    const code = cleanText(entry.code, 8).toUpperCase();
    const name = cleanText(entry.name, 120);
    if (code && name) countries.push({ code, name });
  }
  const languages = payload.languages
    .map((value) => cleanText(value, 80))
    .filter(Boolean);
  const genres = payload.genres
    .map((value) => cleanText(value, 80))
    .filter(Boolean);
  return { countries, languages, genres };
}

function cacheWriteStatement(
  env: Env,
  key: string,
  payload: unknown,
  expiresAt: number,
  now: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO radio_directory_cache (key, payload, expires_at, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       payload = excluded.payload,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`,
  ).bind(key, JSON.stringify(payload), expiresAt, now);
}

function safePublicUrl(raw: unknown): string {
  const value = cleanText(raw, 8192);
  if (!value) return "";
  try {
    const parsed = validateSourceUrl(value);
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function isHlsUrl(url: URL): boolean {
  const path = url.pathname.toLowerCase();
  return path.includes(".m3u8") || path.endsWith(".m3u");
}

function normalizeBitrate(raw: unknown): number | null {
  const value = typeof raw === "number"
    ? raw
    : typeof raw === "string" && raw.trim()
      ? Number(raw)
      : Number.NaN;
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

function normalizeStationStreams(
  stationId: string,
  item: Record<string, unknown>,
): { streams: DirectoryStreamRecord[]; unsupportedCount: number } {
  const candidates: string[] = [];
  const seenRaw = new Set<string>();
  for (const value of [item.url_resolved, item.url]) {
    const raw = cleanText(value, 8192);
    if (!raw || seenRaw.has(raw)) continue;
    seenRaw.add(raw);
    candidates.push(raw);
  }

  let chosen: { url: string; protocol: RadioBrowserProtocol } | null = null;
  let unsupportedCount = 0;
  for (const raw of candidates) {
    try {
      const parsed = validateSourceUrl(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        unsupportedCount += 1;
        continue;
      }
      parsed.hash = "";
      if (!chosen) {
        chosen = {
          url: parsed.toString(),
          protocol: isHlsUrl(parsed) ? "hls" : "progressive",
        };
      }
    } catch {
      // mms/rtsp/private/invalid candidates are skipped and counted only.
      unsupportedCount += 1;
    }
  }

  if (!chosen) return { streams: [], unsupportedCount };
  const streamId = stableRadioStreamId(stationId, chosen.url);
  return {
    streams: [{
      id: streamId,
      url: chosen.url,
      lineIndex: 0,
      codec: cleanText(item.codec, 40).toLowerCase(),
      bitrateKbps: normalizeBitrate(item.bitrate),
      protocol: chosen.protocol,
    }],
    unsupportedCount,
  };
}

function normalizeDirectoryResults(
  raw: unknown[],
  limit: number,
): NormalizedDirectoryResult {
  const byStationId = new Map<string, DirectoryStationRecord>();
  let unsupportedCount = 0;

  for (const item of raw.slice(0, limit)) {
    if (!isRecord(item)) continue;
    const sourceItemId = cleanText(item.stationuuid, 512);
    if (!sourceItemId) continue;

    const stationId = stableRadioStationId(RADIO_BROWSER_SOURCE_ID, sourceItemId);
    const streamResult = normalizeStationStreams(stationId, item);
    unsupportedCount += streamResult.unsupportedCount;
    if (streamResult.streams.length === 0) continue;
    if (byStationId.has(stationId)) continue;

    byStationId.set(stationId, {
      id: stationId,
      sourceItemId,
      title: cleanText(item.name, 200) || "未命名电台",
      countryCode: cleanText(item.countrycode, 8).toUpperCase(),
      countryName: cleanText(item.country, 120),
      region: cleanText(item.state, 120),
      city: cleanText(item.city, 120),
      languages: cleanList(item.language, 12),
      genres: cleanList(item.tags, 20),
      frequency: cleanText(item.frequency, 40),
      homepage: safePublicUrl(item.homepage),
      artworkUrl: safePublicUrl(item.favicon),
      description: cleanText(item.description, 500),
      streams: streamResult.streams,
    });
  }

  return { stations: [...byStationId.values()], unsupportedCount };
}

function toPublicStream(stream: DirectoryStreamRecord): RadioStreamDTO {
  return {
    id: stream.id,
    codec: stream.codec,
    bitrateKbps: stream.bitrateKbps,
    protocol: stream.protocol,
    hls: stream.protocol === "hls",
  };
}

function toPublicStation(station: DirectoryStationRecord): RadioStationDTO {
  return {
    id: station.id,
    type: "radio",
    title: station.title,
    sourceId: RADIO_BROWSER_SOURCE_ID,
    sourceItemId: station.sourceItemId,
    isLive: true,
    countryCode: station.countryCode,
    countryName: station.countryName,
    region: station.region,
    city: station.city,
    languages: [...station.languages],
    genres: [...station.genres],
    frequency: station.frequency,
    homepage: station.homepage,
    artwork: publicRadioArtworkPath(station.id, station.artworkUrl),
    description: station.description,
    capabilities: publicRadioCapabilities(station.streams.length),
    streams: station.streams.map(toPublicStream),
  };
}

const UPSERT_DIRECTORY_STATION_SQL = `INSERT INTO radio_directory_stations
  (station_id, source_item_id, title, country_code, country_name, region, city,
   languages_json, genres_json, frequency, homepage, artwork_url, description, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(station_id) DO UPDATE SET
  source_item_id = excluded.source_item_id,
  title = excluded.title,
  country_code = excluded.country_code,
  country_name = excluded.country_name,
  region = excluded.region,
  city = excluded.city,
  languages_json = excluded.languages_json,
  genres_json = excluded.genres_json,
  frequency = excluded.frequency,
  homepage = excluded.homepage,
  artwork_url = excluded.artwork_url,
  description = excluded.description,
  updated_at = excluded.updated_at`;

const INSERT_DIRECTORY_STREAM_SQL = `INSERT INTO radio_directory_streams
  (stream_id, station_id, line_index, url, codec, bitrate_kbps, protocol, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

async function runStatementBatch(
  env: Env,
  statements: D1PreparedStatement[],
): Promise<void> {
  if (statements.length === 0) return;
  if (typeof env.DB.batch === "function") {
    await env.DB.batch(statements);
    return;
  }
  for (const statement of statements) await statement.run();
}

async function persistDirectorySearch(
  env: Env,
  cacheKey: string,
  payload: CachedSearchPayload,
  stations: DirectoryStationRecord[],
  expiresAt: number,
  now: number,
): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  for (const station of stations) {
    statements.push(
      env.DB.prepare(UPSERT_DIRECTORY_STATION_SQL).bind(
        station.id,
        station.sourceItemId,
        station.title,
        station.countryCode,
        station.countryName,
        station.region,
        station.city,
        JSON.stringify(station.languages),
        JSON.stringify(station.genres),
        station.frequency,
        station.homepage,
        station.artworkUrl,
        station.description,
        now,
      ),
      env.DB.prepare(
        "DELETE FROM radio_directory_streams WHERE station_id = ?",
      ).bind(station.id),
    );
    for (const stream of station.streams) {
      statements.push(
        env.DB.prepare(INSERT_DIRECTORY_STREAM_SQL).bind(
          stream.id,
          station.id,
          stream.lineIndex,
          stream.url,
          stream.codec,
          stream.bitrateKbps,
          stream.protocol,
          now,
        ),
      );
    }
  }
  statements.push(cacheWriteStatement(env, cacheKey, payload, expiresAt, now));
  await runStatementBatch(env, statements);
}

function buildSearchParams(input: NormalizedSearchInput): URLSearchParams {
  const params = new URLSearchParams();
  params.set("hidebroken", "true");
  params.set("order", "votes");
  params.set("reverse", "true");
  if (input.q) params.set("name", input.q);
  if (input.countryCode) params.set("countrycode", input.countryCode);
  if (input.language) params.set("language", input.language);
  if (input.genre) params.set("tag", input.genre);
  params.set("limit", String(input.limit));
  params.set("offset", String((input.page - 1) * input.limit));
  return params;
}

/**
 * Search Radio Browser on demand. Mirrors are attempted in order; every
 * network, HTTP, decode, shape and size failure moves to the next mirror.
 */
export async function searchRadioBrowser(
  env: Env,
  input: RadioBrowserSearchInput = {},
  deps: RadioBrowserDeps = {},
): Promise<RadioBrowserSearchResult> {
  const normalized = normalizeSearchInput(input);
  const now = Math.max(0, Math.trunc(deps.now?.() ?? Date.now()));
  const key = searchCacheKey(normalized);
  const cachedRow = await readDirectoryCache(env, key, now);
  const cached = cachedRow ? parseCachedSearchPayload(cachedRow.payload) : null;
  if (cachedRow?.fresh && cached) return cached;

  const mirrors = getRadioBrowserMirrors(env);
  const fetchImpl = deps.fetch ?? fetch;
  let raw: unknown[] | null = null;
  if (mirrors.length > 0) {
    raw = await fetchFirstArray(
      mirrors,
      "/json/stations/search",
      buildSearchParams(normalized),
      fetchImpl,
    );
  }

  if (!raw) {
    if (cached) return { ...cached, stale: true };
    throw new HttpError(
      502,
      "radio_browser_unavailable",
      "电台目录暂时不可用，请稍后重试",
    );
  }

  const result = normalizeDirectoryResults(raw, normalized.limit);
  const payload: CachedSearchPayload = {
    stations: result.stations.map(toPublicStation),
    unsupportedCount: result.unsupportedCount,
  };
  await persistDirectorySearch(
    env,
    key,
    payload,
    result.stations,
    now + RADIO_BROWSER_SEARCH_TTL_MS,
    now,
  );
  return payload;
}

function normalizeCountryFacets(raw: unknown[]): RadioBrowserCountryFacet[] {
  const byCode = new Map<string, RadioBrowserCountryFacet>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const code = cleanText(
      item.iso_3166_1 ?? item.countrycode ?? item.code,
      8,
    ).toUpperCase();
    const name = cleanText(item.name ?? item.country, 120);
    if (!code || !name || byCode.has(code)) continue;
    byCode.set(code, { code, name });
  }
  return [...byCode.values()].sort(
    (left, right) => left.name.localeCompare(right.name, "en") ||
      left.code.localeCompare(right.code, "en"),
  );
}

function normalizeNameFacets(raw: unknown[]): string[] {
  const byKey = new Map<string, string>();
  for (const item of raw) {
    const value = typeof item === "string"
      ? cleanText(item, 120)
      : isRecord(item)
        ? cleanText(item.name ?? item.language ?? item.tag, 120)
        : "";
    if (!value) continue;
    const key = value.toLowerCase();
    if (!byKey.has(key)) byKey.set(key, value);
  }
  return [...byKey.values()].sort(
    (left, right) => left.localeCompare(right, "en", { sensitivity: "base" }),
  );
}

function emptyFacets(): RadioBrowserFacets {
  return { countries: [], languages: [], genres: [] };
}

/**
 * Fetch the country/language/tag facet indexes. A failed mirror is skipped;
 * an expired cache may be returned stale and a partial failure degrades only
 * the unavailable facet.
 */
export async function getRadioBrowserFacets(
  env: Env,
  deps: RadioBrowserDeps = {},
): Promise<RadioBrowserFacets> {
  const now = Math.max(0, Math.trunc(deps.now?.() ?? Date.now()));
  const cachedRow = await readDirectoryCache(env, FACETS_CACHE_KEY, now);
  const cached = cachedRow ? parseCachedFacetsPayload(cachedRow.payload) : null;
  if (cachedRow?.fresh && cached) return cached;

  const mirrors = getRadioBrowserMirrors(env);
  const fetchImpl = deps.fetch ?? fetch;
  let countriesRaw: unknown[] | null = null;
  let languagesRaw: unknown[] | null = null;
  let genresRaw: unknown[] | null = null;
  if (mirrors.length > 0) {
    [countriesRaw, languagesRaw, genresRaw] = await Promise.all([
      fetchFirstArray(mirrors, "/json/countries", new URLSearchParams(), fetchImpl),
      fetchFirstArray(mirrors, "/json/languages", new URLSearchParams(), fetchImpl),
      fetchFirstArray(mirrors, "/json/tags", new URLSearchParams(), fetchImpl),
    ]);
  }

  if (countriesRaw === null && languagesRaw === null && genresRaw === null) {
    return cached ?? emptyFacets();
  }

  const result: RadioBrowserFacets = {
    countries: countriesRaw !== null
      ? normalizeCountryFacets(countriesRaw)
      : cached?.countries ?? [],
    languages: languagesRaw !== null
      ? normalizeNameFacets(languagesRaw)
      : cached?.languages ?? [],
    genres: genresRaw !== null
      ? normalizeNameFacets(genresRaw)
      : cached?.genres ?? [],
  };

  if (countriesRaw !== null && languagesRaw !== null && genresRaw !== null) {
    await cacheWriteStatement(
      env,
      FACETS_CACHE_KEY,
      result,
      now + RADIO_BROWSER_FACETS_TTL_MS,
      now,
    ).run();
  }
  return result;
}
