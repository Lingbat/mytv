import type { Env } from "../env";
import { HttpError } from "./http";
import type { PlaybackResource, PlaybackResourceKind } from "./token";
import { sanitizeUpstreamHeaders } from "./upstream";
import { validateSourceUrl } from "./safe-fetch";

/**
 * Radio storage and public catalog.
 *
 * Version snapshots are immutable once written. Every lookup joins through
 * radio_sources.active_version_id, so switching the pointer atomically changes
 * what the public catalog and playback resolver see. Upstream URLs and request
 * headers live only in radio_streams and are never selected by the catalog
 * query or included in its DTOs.
 */

export const RADIO_PLAYBACK_VERSION_PREFIX = "radio:";
export const RADIO_DIRECTORY_PLAYBACK_PREFIX = "radio:dir:";
const MAX_LOOKUP_ID_LENGTH = 128;
const MAX_STREAM_URL_LENGTH = 8192;

export interface RadioStreamDTO {
  id: string;
  codec: string;
  bitrateKbps: number | null;
  protocol: PlaybackResourceKind;
  hls: boolean;
}

export interface RadioCapabilitiesDTO {
  seekable: false;
  hasLyrics: false;
  hasQualityOptions: false;
  hasAlternativeStreams: boolean;
}

export interface RadioStationDTO {
  id: string;
  type: "radio";
  title: string;
  sourceId: string;
  sourceItemId: string;
  isLive: boolean;
  countryCode: string;
  countryName: string;
  region: string;
  city: string;
  languages: string[];
  genres: string[];
  frequency: string;
  homepage: string;
  artwork: string;
  description: string;
  capabilities: RadioCapabilitiesDTO;
  streams: RadioStreamDTO[];
}

export interface RadioFacetsDTO {
  countries: string[];
  languages: string[];
  genres: string[];
}

export interface RadioCatalogDTO {
  stations: RadioStationDTO[];
  facets: RadioFacetsDTO;
  generatedAt: string;
}

export interface ResolvedRadioPlayback {
  versionId: string;
  channelIndex: number;
  lineIndex: number;
  lineCount: number;
  resource: PlaybackResource;
  streamId: string;
}

interface RadioCatalogRow {
  source_id: string;
  station_id: string;
  source_item_id: string;
  channel_index: number;
  title: string;
  country_code: string | null;
  country_name: string | null;
  region: string | null;
  city: string | null;
  languages_json: string | null;
  genres_json: string | null;
  frequency: string | null;
  homepage: string | null;
  artwork: string | null;
  description: string | null;
  is_live: number;
  stream_id: string;
  codec: string | null;
  bitrate_kbps: number | null;
  protocol: string | null;
}

interface RadioPlaybackLookupRow {
  source_enabled: number;
  active_version_id: string | null;
  version_id: string;
  channel_index: number;
  stream_id: string | null;
  line_index: number | null;
  url: string | null;
  headers_json: string | null;
  protocol: string | null;
  stream_enabled: number | null;
  line_count: number;
}

interface RadioDirectoryPlaybackRow {
  station_id: string;
  stream_id: string | null;
  line_index: number | null;
  url: string | null;
  protocol: string | null;
  line_count: number;
}

interface RadioDirectoryActiveRow {
  stream_id: string;
  line_index: number;
  url: string;
}

/** Deterministic, dependency-free 128-bit fingerprint for opaque public IDs. */
function stableHash(value: string): string {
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

/** Stable public station ID derived from source + source-native item ID. */
export function stableRadioStationId(sourceId: string, sourceItemId: string): string {
  return `rst_${stableHash(JSON.stringify(["radio:station:v1", sourceId, sourceItemId]))}`;
}

function normalizeRadioStreamUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    // Fragments are never sent upstream and must not create a second stream ID.
    parsed.hash = "";
    return parsed.href;
  } catch {
    return trimmed;
  }
}

/** Stable public stream ID derived from station + canonical upstream URL. */
export function stableRadioStreamId(stationId: string, url: string): string {
  return `str_${stableHash(JSON.stringify([
    "radio:stream:v1",
    stationId,
    normalizeRadioStreamUrl(url),
  ]))}`;
}

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Convert any stored station artwork reference into the same-origin proxy path.
 * The raw upstream address never leaves the Worker.
 */
export function publicRadioArtworkPath(stationId: string, rawArtwork: unknown): string {
  const station = cleanText(stationId);
  const artwork = cleanText(rawArtwork);
  if (!station || !artwork) return "";
  try {
    const parsed = validateSourceUrl(artwork);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  } catch {
    return "";
  }
  return `/api/radio/art/${encodeURIComponent(station)}`;
}

function cleanStringList(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of parsed) {
    if (typeof value !== "string") continue;
    const item = value.trim();
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function publicProtocol(raw: unknown): PlaybackResourceKind {
  const value = cleanText(raw).toLowerCase();
  return value === "hls" || value === "progressive" ? value : "unknown";
}

function publicBitrate(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  return Math.round(raw);
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

export function publicRadioCapabilities(streamCount: number): RadioCapabilitiesDTO {
  return {
    seekable: false,
    hasLyrics: false,
    hasQualityOptions: false,
    hasAlternativeStreams: streamCount > 1,
  };
}

const RADIO_CATALOG_SQL = `SELECT
  src.id AS source_id,
  st.station_id,
  st.source_item_id,
  st.channel_index,
  st.title,
  st.country_code,
  st.country_name,
  st.region,
  st.city,
  st.languages_json,
  st.genres_json,
  st.frequency,
  st.homepage,
  st.artwork,
  st.description,
  st.is_live,
  str.stream_id,
  str.codec,
  str.bitrate_kbps,
  str.protocol
FROM radio_sources src
JOIN radio_versions ver
  ON ver.id = src.active_version_id
 AND ver.source_id = src.id
JOIN radio_stations st
  ON st.version_id = ver.id
JOIN radio_streams str
  ON str.version_id = st.version_id
 AND str.station_id = st.station_id
WHERE src.enabled = 1
  AND str.enabled = 1
ORDER BY src.priority ASC, src.created_at ASC, src.id ASC,
         st.channel_index ASC, str.line_index ASC`;

/**
 * Public radio catalog. Only enabled sources, their active snapshot, and
 * enabled streams are visible. The SQL never selects upstream URLs or headers.
 */
export async function getRadioCatalog(env: Env): Promise<RadioCatalogDTO> {
  const result = await env.DB.prepare(RADIO_CATALOG_SQL).all<RadioCatalogRow>();
  const byStation = new Map<string, RadioStationDTO>();

  for (const row of result.results ?? []) {
    const stationId = cleanText(row.station_id);
    if (!stationId) continue;
    let station = byStation.get(stationId);
    if (!station) {
      station = {
        id: stationId,
        type: "radio",
        title: cleanText(row.title),
        sourceId: cleanText(row.source_id),
        sourceItemId: cleanText(row.source_item_id),
        isLive: Number(row.is_live) === 1,
        countryCode: cleanText(row.country_code),
        countryName: cleanText(row.country_name),
        region: cleanText(row.region),
        city: cleanText(row.city),
        languages: cleanStringList(row.languages_json),
        genres: cleanStringList(row.genres_json),
        frequency: cleanText(row.frequency),
        homepage: cleanText(row.homepage),
        artwork: publicRadioArtworkPath(stationId, row.artwork),
        description: cleanText(row.description),
        capabilities: publicRadioCapabilities(0),
        streams: [],
      };
      byStation.set(stationId, station);
    }

    const streamId = cleanText(row.stream_id);
    if (!streamId || station.streams.some((stream) => stream.id === streamId)) continue;
    const protocol = publicProtocol(row.protocol);
    station.streams.push({
      id: streamId,
      codec: cleanText(row.codec).toLowerCase(),
      bitrateKbps: publicBitrate(row.bitrate_kbps),
      protocol,
      hls: protocol === "hls",
    });
  }

  const stations = [...byStation.values()].map((station) => ({
    ...station,
    capabilities: publicRadioCapabilities(station.streams.length),
  }));

  const countries = new Set<string>();
  const languages = new Set<string>();
  const genres = new Set<string>();
  for (const station of stations) {
    const country = station.countryName || station.countryCode;
    if (country) countries.add(country);
    for (const language of station.languages) languages.add(language);
    for (const genre of station.genres) genres.add(genre);
  }

  return {
    stations,
    facets: {
      countries: sortedUnique(countries),
      languages: sortedUnique(languages),
      genres: sortedUnique(genres),
    },
    generatedAt: new Date().toISOString(),
  };
}

function isLookupId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_LOOKUP_ID_LENGTH;
}

function parseStoredHeaders(raw: unknown): Record<string, string> | null {
  if (raw === null || raw === undefined || raw === "") return {};
  if (typeof raw !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return sanitizeUpstreamHeaders(parsed);
}

function parseStoredUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > MAX_STREAM_URL_LENGTH) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseDirectoryUrl(raw: unknown): string | null {
  const normalized = parseStoredUrl(raw);
  if (!normalized) return null;
  try {
    const safe = validateSourceUrl(normalized);
    safe.hash = "";
    return safe.toString();
  } catch {
    return null;
  }
}

function isMissingDirectoryTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:\s*radio_directory_/i.test(message);
}

const RADIO_DIRECTORY_PLAYBACK_SQL = `SELECT
  st.station_id AS station_id,
  str.stream_id AS stream_id,
  str.line_index AS line_index,
  str.url AS url,
  str.protocol AS protocol,
  (SELECT COUNT(*)
     FROM radio_directory_streams count_row
    WHERE count_row.station_id = st.station_id) AS line_count
FROM radio_directory_stations st
LEFT JOIN radio_directory_streams str
  ON str.station_id = st.station_id
 AND str.stream_id = ?
WHERE st.station_id = ?
LIMIT 1`;

const RADIO_DIRECTORY_ACTIVE_SQL = `SELECT
  str.stream_id AS stream_id,
  str.line_index AS line_index,
  str.url AS url
FROM radio_directory_streams str
JOIN radio_directory_stations st
  ON st.station_id = str.station_id
WHERE str.stream_id = ?
  AND str.line_index = ?
LIMIT 1`;

const RADIO_PLAYBACK_SQL = `SELECT
  src.enabled AS source_enabled,
  src.active_version_id AS active_version_id,
  ver.id AS version_id,
  st.channel_index AS channel_index,
  str.stream_id AS stream_id,
  str.line_index AS line_index,
  str.url AS url,
  str.headers_json AS headers_json,
  str.protocol AS protocol,
  str.enabled AS stream_enabled,
  (SELECT COUNT(*)
     FROM radio_streams count_row
    WHERE count_row.version_id = st.version_id
      AND count_row.station_id = st.station_id) AS line_count
FROM radio_stations st
JOIN radio_versions ver
  ON ver.id = st.version_id
JOIN radio_sources src
  ON src.id = ver.source_id
LEFT JOIN radio_streams str
  ON str.version_id = st.version_id
 AND str.station_id = st.station_id
 AND str.stream_id = ?
WHERE st.station_id = ?
ORDER BY
  CASE WHEN st.version_id = src.active_version_id THEN 0 ELSE 1 END,
  ver.created_at DESC,
  ver.id DESC
LIMIT 1`;

async function resolveRadioDirectoryPlayback(
  env: Env,
  stationId: string,
  streamId: string,
): Promise<ResolvedRadioPlayback> {
  let row: RadioDirectoryPlaybackRow | null;
  try {
    row = await env.DB.prepare(RADIO_DIRECTORY_PLAYBACK_SQL)
      .bind(streamId, stationId)
      .first<RadioDirectoryPlaybackRow>();
  } catch (error) {
    if (isMissingDirectoryTable(error)) row = null;
    else throw error;
  }

  if (!row) {
    throw new HttpError(404, "radio_station_not_found", "电台不存在或已下线");
  }
  if (!row.stream_id) {
    throw new HttpError(404, "radio_stream_not_found", "电台线路不存在，请刷新目录");
  }

  const url = parseDirectoryUrl(row.url);
  if (!url) {
    throw new HttpError(409, "radio_stream_unavailable", "电台线路配置不可用，请切换其他线路");
  }
  const lineIndex = Number(row.line_index);
  const lineCount = Number(row.line_count);
  if (!Number.isInteger(lineIndex) || !Number.isInteger(lineCount)) {
    throw new HttpError(409, "radio_stream_unavailable", "电台线路配置不可用，请切换其他线路");
  }

  return {
    versionId: RADIO_DIRECTORY_PLAYBACK_PREFIX + row.stream_id,
    channelIndex: 0,
    lineIndex,
    lineCount,
    resource: {
      url,
      headers: {},
      kind: publicProtocol(row.protocol),
    },
    streamId: row.stream_id,
  };
}

/**
 * Resolve a stable station/stream pair against the source's current active
 * snapshot. Never trusts client URLs and never returns a disabled or stale line.
 */
export async function resolveRadioPlayback(
  env: Env,
  stationId: string,
  streamId: string,
): Promise<ResolvedRadioPlayback> {
  if (!isLookupId(stationId)) {
    throw new HttpError(404, "radio_station_not_found", "电台不存在或已下线");
  }
  if (!isLookupId(streamId)) {
    throw new HttpError(404, "radio_stream_not_found", "电台线路不存在，请刷新目录");
  }

  const row = await env.DB.prepare(RADIO_PLAYBACK_SQL)
    .bind(streamId, stationId)
    .first<RadioPlaybackLookupRow>();

  if (!row) return resolveRadioDirectoryPlayback(env, stationId, streamId);
  if (Number(row.source_enabled) !== 1) {
    throw new HttpError(409, "radio_source_disabled", "电台来源已停用");
  }
  if (!row.active_version_id || row.active_version_id !== row.version_id) {
    throw new HttpError(409, "radio_version_unavailable", "电台当前版本不可用，请刷新目录");
  }
  if (!row.stream_id) {
    throw new HttpError(404, "radio_stream_not_found", "电台线路不存在或不属于该电台");
  }
  if (Number(row.stream_enabled) !== 1) {
    throw new HttpError(409, "radio_stream_disabled", "电台线路已停用，请切换其他线路");
  }

  const url = parseStoredUrl(row.url);
  const headers = parseStoredHeaders(row.headers_json);
  if (!url || !headers) {
    throw new HttpError(409, "radio_stream_unavailable", "电台线路配置不可用，请切换其他线路");
  }

  const channelIndex = Number(row.channel_index);
  const lineIndex = Number(row.line_index);
  const lineCount = Number(row.line_count);
  if (
    !Number.isInteger(channelIndex) ||
    !Number.isInteger(lineIndex) ||
    !Number.isInteger(lineCount)
  ) {
    throw new HttpError(409, "radio_stream_unavailable", "电台线路配置不可用，请切换其他线路");
  }

  return {
    versionId: RADIO_PLAYBACK_VERSION_PREFIX + row.version_id,
    channelIndex,
    lineIndex,
    lineCount,
    resource: {
      url,
      headers,
      kind: publicProtocol(row.protocol),
    },
    streamId: row.stream_id,
  };
}

/**
 * Re-check a signed radio token against the current source/version state.
 * Called by the media proxy on every request so a disabled source, superseded
 * snapshot or disabled line stops working before the token's natural expiry.
 */
export async function assertRadioPlaybackActive(
  env: Env,
  playbackVersionId: string,
  channelIndex: number,
  lineIndex: number,
): Promise<void> {
  if (playbackVersionId.startsWith(RADIO_DIRECTORY_PLAYBACK_PREFIX)) {
    const streamId = playbackVersionId.slice(RADIO_DIRECTORY_PLAYBACK_PREFIX.length);
    if (
      !isLookupId(streamId) ||
      channelIndex !== 0 ||
      !Number.isInteger(lineIndex) ||
      lineIndex < 0
    ) {
      throw new HttpError(403, "radio_unavailable", "电台播放凭据无效");
    }
    let row: RadioDirectoryActiveRow | null;
    try {
      row = await env.DB.prepare(RADIO_DIRECTORY_ACTIVE_SQL)
        .bind(streamId, lineIndex)
        .first<RadioDirectoryActiveRow>();
    } catch (error) {
      if (isMissingDirectoryTable(error)) row = null;
      else throw error;
    }
    if (!row || !parseDirectoryUrl(row.url)) {
      throw new HttpError(403, "radio_unavailable", "电台目录线路已下线");
    }
    return;
  }

  if (!playbackVersionId.startsWith(RADIO_PLAYBACK_VERSION_PREFIX)) {
    throw new HttpError(403, "radio_unavailable", "电台播放凭据无效");
  }
  const versionId = playbackVersionId.slice(RADIO_PLAYBACK_VERSION_PREFIX.length);
  if (!versionId || !Number.isInteger(channelIndex) || !Number.isInteger(lineIndex)) {
    throw new HttpError(403, "radio_unavailable", "电台播放凭据无效");
  }
  const row = await env.DB.prepare(
    `SELECT src.enabled AS source_enabled,
            src.active_version_id AS active_version_id,
            ver.id AS version_id,
            st.channel_index AS channel_index,
            str.line_index AS line_index,
            str.enabled AS stream_enabled
     FROM radio_versions ver
     JOIN radio_sources src ON src.id = ver.source_id
     JOIN radio_stations st
       ON st.version_id = ver.id AND st.channel_index = ?
     JOIN radio_streams str
       ON str.version_id = st.version_id AND str.station_id = st.station_id
      AND str.line_index = ?
     WHERE ver.id = ?
     LIMIT 1`,
  )
    .bind(channelIndex, lineIndex, versionId)
    .first<{
      source_enabled: number;
      active_version_id: string | null;
      version_id: string;
      channel_index: number;
      line_index: number;
      stream_enabled: number;
    }>();
  if (
    !row ||
    Number(row.source_enabled) !== 1 ||
    row.active_version_id !== row.version_id ||
    Number(row.stream_enabled) !== 1
  ) {
    throw new HttpError(403, "radio_unavailable", "电台来源或线路已停用");
  }
}
