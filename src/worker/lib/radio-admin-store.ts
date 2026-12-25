import type { Env } from "../env";
import { sha256Hex } from "./crypto";
import { HttpError } from "./http";
import {
  parseRadioPlaylist,
  type ParsedRadioPlaylist,
  type RadioPlaylistStation,
  type RadioPlaylistStream,
} from "./radio-playlist";
import { stableRadioStationId, stableRadioStreamId } from "./radio-store";
import { safeFetchText, validateSourceUrl } from "./safe-fetch";
import { sanitizeUpstreamHeaders } from "./upstream";

const MAX_ADMIN_VERSIONS = 20;
const MAX_SOURCE_NAME_LENGTH = 80;
const MAX_PRIORITY = 10_000;
const MAX_SAFE_ERROR_LENGTH = 400;
const WRITE_BATCH_SIZE = 100;
const PREVIEW_SAMPLE_SIZE = 10;
const MAX_REMOTE_URL_LENGTH = 4096;

export type RadioInputKind = "builtin" | "url" | "text" | "upload";
export type RadioWritableInputKind = "url" | "text" | "upload";

export interface RadioAdminVersionDTO {
  id: string;
  format: string;
  sha256: string;
  stationCount: number;
  streamCount: number;
  createdAt: number;
}

export interface RadioAdminSourceDTO {
  id: string;
  type: "radio";
  name: string;
  adapter: string;
  inputKind: RadioInputKind;
  enabled: boolean;
  priority: number;
  versionId: string | null;
  versionCount: number;
  format: string | null;
  stationCount: number;
  streamCount: number;
  builtin: boolean;
  canRefresh: boolean;
  lastStatus: string;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  versions: RadioAdminVersionDTO[];
}

export interface RadioPreviewSampleDTO {
  title: string;
  groupName: string;
  streamCount: number;
}

export interface RadioInputPreviewDTO {
  format: "m3u" | "txt";
  stationCount: number;
  streamCount: number;
  duplicateCount: number;
  warnings: string[];
  sample: RadioPreviewSampleDTO[];
}

export interface RadioSourceInputParams {
  inputKind: RadioWritableInputKind;
  remoteUrl?: string | null;
  text?: string | null;
  name?: string | null;
  nameHint?: string | null;
}

export interface RadioImportSourceParams extends RadioSourceInputParams {
  name: string;
  enabled?: boolean;
  priority?: number;
  createdBy?: string | null;
}

export interface RadioSourceUpdatePatch {
  name?: string;
  enabled?: boolean;
  priority?: number;
}

/** Create a radio source entirely from package text (no network fetch). */
export interface RadioContentSourceParams {
  name: string;
  inputKind: RadioWritableInputKind;
  remoteUrl?: string | null;
  content: string;
  enabled?: boolean;
  priority?: number;
  createdBy?: string | null;
}

/** Add and activate a new immutable version from package text. */
export interface RadioContentVersionParams {
  content: string;
  createdBy?: string | null;
}

interface RadioStationMetadata {
  region?: string;
  languages?: string[];
  countryName?: string;
  city?: string;
  frequency?: string;
  homepage?: string;
  description?: string;
}

type RadioStationWithMetadata = RadioPlaylistStation & RadioStationMetadata;

interface RadioSourceJoinedRow {
  id: string;
  name: string;
  adapter: string;
  input_kind: RadioInputKind;
  remote_url: string | null;
  enabled: number;
  priority: number;
  active_version_id: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  last_status: string;
  last_error: string | null;
  active_format: string | null;
  active_sha256: string | null;
  active_station_count: number | null;
  active_stream_count: number | null;
  active_created_at: number | null;
  version_count: number;
}

interface RadioVersionRow {
  id: string;
  source_id: string;
  format: string;
  sha256: string;
  station_count: number;
  stream_count: number;
  created_at: number;
}

interface RadioSourceWriteRow {
  id: string;
  name: string;
  input_kind: RadioInputKind;
  remote_url: string | null;
  enabled: number;
  active_version_id: string | null;
}

interface LoadedRadioInput {
  content: string;
  remoteUrl: string | null;
  parsed: ParsedRadioPlaylist;
}

interface PreparedStation {
  station: RadioStationWithMetadata;
  stationId: string;
  channelIndex: number;
  streams: Array<{
    stream: RadioPlaylistStream;
    streamId: string;
    lineIndex: number;
  }>;
}

interface InsertedRadioVersion {
  id: string;
  format: string;
  sha256: string;
  stationCount: number;
  streamCount: number;
  createdAt: number;
}

const RADIO_SOURCE_SELECT = `SELECT
  s.id, s.name, s.adapter, s.input_kind, s.remote_url, s.enabled, s.priority,
  s.active_version_id, s.created_by, s.created_at, s.updated_at,
  s.last_status, s.last_error,
  v.format AS active_format,
  v.sha256 AS active_sha256,
  v.station_count AS active_station_count,
  v.stream_count AS active_stream_count,
  v.created_at AS active_created_at,
  (SELECT COUNT(*) FROM radio_versions count_ver
    WHERE count_ver.source_id = s.id) AS version_count
FROM radio_sources s
LEFT JOIN radio_versions v
  ON v.id = s.active_version_id AND v.source_id = s.id`;

function safeScrubMessage(raw: unknown, fallback: string): string {
  const text = typeof raw === "string" ? raw : "";
  const cleaned = text
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[地址已隐藏]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SAFE_ERROR_LENGTH);
  return cleaned || fallback;
}

/** Redact upstream URLs and control characters before storing or returning errors. */
export function safeRadioAdminError(error: unknown, fallback = "操作失败，请稍后重试"): string {
  if (error instanceof HttpError) return safeScrubMessage(error.message, fallback);
  if (error instanceof Error) return safeScrubMessage(error.message, fallback);
  return safeScrubMessage(error, fallback);
}

function toVersionDto(row: RadioVersionRow): RadioAdminVersionDTO {
  return {
    id: row.id,
    format: row.format,
    sha256: row.sha256,
    stationCount: Number(row.station_count) || 0,
    streamCount: Number(row.stream_count) || 0,
    createdAt: Number(row.created_at) || 0,
  };
}

function toAdminSourceDto(
  row: RadioSourceJoinedRow,
  versions: RadioVersionRow[],
): RadioAdminSourceDTO {
  const inputKind: RadioInputKind =
    row.input_kind === "builtin" ||
    row.input_kind === "url" ||
    row.input_kind === "text" ||
    row.input_kind === "upload"
      ? row.input_kind
      : "builtin";
  return {
    id: row.id,
    type: "radio",
    name: row.name,
    adapter: row.adapter,
    inputKind,
    enabled: Number(row.enabled) === 1,
    priority: Number(row.priority) || 0,
    versionId: row.active_version_id,
    versionCount: Number(row.version_count) || versions.length,
    format: row.active_format,
    stationCount: Number(row.active_station_count) || 0,
    streamCount: Number(row.active_stream_count) || 0,
    builtin: row.id.startsWith("builtin:") || inputKind === "builtin",
    canRefresh:
      !row.id.startsWith("builtin:") &&
      inputKind === "url" &&
      Boolean(row.remote_url && row.remote_url.trim()),
    lastStatus: row.last_status,
    lastError: row.last_error
      ? safeScrubMessage(row.last_error, "操作失败，请稍后重试")
      : null,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    versions: versions.map(toVersionDto),
  };
}

async function getRadioSourceJoinedRow(
  env: Env,
  id: string,
): Promise<RadioSourceJoinedRow | null> {
  return env.DB.prepare(`${RADIO_SOURCE_SELECT} WHERE s.id = ? LIMIT 1`)
    .bind(id)
    .first<RadioSourceJoinedRow>();
}

async function getRadioSourceWriteRow(
  env: Env,
  id: string,
): Promise<RadioSourceWriteRow | null> {
  return env.DB.prepare(
    `SELECT id, name, input_kind, remote_url, enabled, active_version_id
     FROM radio_sources WHERE id = ? LIMIT 1`,
  )
    .bind(id)
    .first<RadioSourceWriteRow>();
}

async function getVersionsForSource(env: Env, sourceId: string): Promise<RadioVersionRow[]> {
  const result = await env.DB.prepare(
    `SELECT id, source_id, format, sha256, station_count, stream_count, created_at
     FROM radio_versions
     WHERE source_id = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT ?`,
  )
    .bind(sourceId, MAX_ADMIN_VERSIONS)
    .all<RadioVersionRow>();
  return result.results ?? [];
}

/** Admin list. Upstream URLs and stream headers are never part of the DTO. */
export async function listRadioAdminSources(env: Env): Promise<RadioAdminSourceDTO[]> {
  const [sourcesResult, versionsResult] = await Promise.all([
    env.DB.prepare(
      `${RADIO_SOURCE_SELECT}
       ORDER BY s.priority ASC, s.created_at ASC, s.id ASC`,
    ).all<RadioSourceJoinedRow>(),
    env.DB.prepare(
      `SELECT id, source_id, format, sha256, station_count, stream_count, created_at
       FROM radio_versions
       ORDER BY source_id ASC, created_at DESC, rowid DESC`,
    ).all<RadioVersionRow>(),
  ]);
  const versionsBySource = new Map<string, RadioVersionRow[]>();
  for (const version of versionsResult.results ?? []) {
    const list = versionsBySource.get(version.source_id) ?? [];
    if (list.length < MAX_ADMIN_VERSIONS) list.push(version);
    versionsBySource.set(version.source_id, list);
  }
  return (sourcesResult.results ?? []).map((row) =>
    toAdminSourceDto(row, versionsBySource.get(row.id) ?? []),
  );
}

export async function getRadioAdminSource(
  env: Env,
  id: string,
): Promise<RadioAdminSourceDTO | null> {
  const row = await getRadioSourceJoinedRow(env, id);
  if (!row) return null;
  return toAdminSourceDto(row, await getVersionsForSource(env, id));
}

function parseWritableInputKind(value: unknown): RadioWritableInputKind {
  if (value === "url" || value === "text" || value === "upload") return value;
  throw new HttpError(400, "invalid_input_kind", "inputKind 必须为 url、text 或 upload");
}

function parseSourceName(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_source_name", "电台来源名称不能为空");
  }
  const name = value.trim();
  if (name.length < 1 || name.length > MAX_SOURCE_NAME_LENGTH) {
    throw new HttpError(400, "invalid_source_name", "电台来源名称长度需为 1–80 个字符");
  }
  return name;
}

function parseEnabled(value: unknown, field = "enabled"): boolean {
  if (typeof value !== "boolean") {
    throw new HttpError(400, "invalid_field", `${field} 必须为布尔值`);
  }
  return value;
}

function parsePriority(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_PRIORITY) {
    throw new HttpError(400, "invalid_priority", "优先级必须为 0–10000 的整数");
  }
  return value;
}

function parseRemoteUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, "invalid_source_url", "请填写远程电台源地址");
  }
  const remoteUrl = value.trim();
  if (remoteUrl.length > MAX_REMOTE_URL_LENGTH) {
    throw new HttpError(400, "invalid_source_url", "远程电台源地址过长");
  }
  validateSourceUrl(remoteUrl);
  return remoteUrl;
}

function cleanMetadataText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function cleanMetadataList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const item = cleanMetadataText(raw, 120);
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= 64) break;
  }
  return out;
}

function splitMetadataList(raw: string): string[] {
  return cleanMetadataList(raw.split(/[;,|]/));
}

function parseExtinfAttrs(line: string): Record<string, string> {
  let separator = -1;
  let quote: string | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ",") {
      separator = index;
      break;
    }
  }
  const before = separator >= 0 ? line.slice(0, separator) : line;
  const attrSource = before.replace(/^#EXTINF\s*:?/i, "");
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrSource)) !== null) {
    attrs[match[1].toLowerCase()] = (match[2] ?? match[3] ?? match[4] ?? "").trim();
  }
  return attrs;
}

function stationMetadataFromAttrs(attrs: Record<string, string>): RadioStationMetadata {
  const region = cleanMetadataText(attrs["tvg-region"] || attrs.region, 120);
  const languages = splitMetadataList(
    attrs["tvg-language"] || attrs.language || attrs.languages || "",
  );
  const countryName = cleanMetadataText(
    attrs["tvg-country-name"] || attrs["country-name"],
    120,
  );
  const city = cleanMetadataText(attrs["tvg-city"] || attrs.city, 120);
  const frequency = cleanMetadataText(attrs["tvg-frequency"] || attrs.frequency, 64);
  const homepage = cleanMetadataText(attrs.homepage || attrs["tvg-homepage"], 2048);
  const description = cleanMetadataText(attrs.description || attrs["tvg-description"], 2000);
  return {
    ...(region ? { region } : {}),
    ...(languages.length > 0 ? { languages } : {}),
    ...(countryName ? { countryName } : {}),
    ...(city ? { city } : {}),
    ...(frequency ? { frequency } : {}),
    ...(homepage ? { homepage } : {}),
    ...(description ? { description } : {}),
  };
}

function extractStationMetadata(content: string): Map<string, RadioStationMetadata> {
  const metadata = new Map<string, RadioStationMetadata>();
  const rows = content.replace(/\r\n?/g, "\n").split("\n");
  for (const raw of rows) {
    const line = raw.trim();
    if (!/^#EXTINF(?::|\s|$)/i.test(line)) continue;
    const attrs = parseExtinfAttrs(line);
    const stationId = cleanMetadataText(attrs["tvg-id"], 512);
    if (!stationId) continue;
    const next = stationMetadataFromAttrs(attrs);
    const existing = metadata.get(stationId);
    if (!existing) {
      metadata.set(stationId, next);
      continue;
    }
    const languages = cleanMetadataList([...(existing.languages ?? []), ...(next.languages ?? [])]);
    metadata.set(stationId, {
      ...existing,
      ...next,
      ...(languages.length > 0 ? { languages } : {}),
    });
  }
  return metadata;
}

function applyStationMetadata(content: string, parsed: ParsedRadioPlaylist): ParsedRadioPlaylist {
  const metadata = extractStationMetadata(content);
  if (metadata.size === 0) return parsed;
  parsed.stations = parsed.stations.map((station) => {
    const extra = metadata.get(station.sourceItemId);
    return extra ? { ...station, ...extra } : station;
  });
  return parsed;
}

function parseRadioContentWithMetadata(content: string, nameHint: string): ParsedRadioPlaylist {
  return applyStationMetadata(content, parseRadioPlaylist(content, { nameHint }));
}

function fileNameHintFromUrl(remoteUrl: string): string | undefined {
  try {
    const path = new URL(remoteUrl).pathname;
    const segment = path.split("/").filter(Boolean).pop();
    return segment || undefined;
  } catch {
    return undefined;
  }
}

async function loadRadioInput(params: RadioSourceInputParams): Promise<LoadedRadioInput> {
  const inputKind = parseWritableInputKind(params.inputKind);
  const nameHint =
    (typeof params.nameHint === "string" && params.nameHint.trim()) ||
    (typeof params.name === "string" && params.name.trim()) ||
    undefined;

  if (inputKind === "url") {
    const remoteUrl = parseRemoteUrl(params.remoteUrl);
    const fetched = await safeFetchText(remoteUrl, { httpsOnly: true });
    const parsed = parseRadioPlaylist(fetched.text, {
      nameHint: fileNameHintFromUrl(remoteUrl) ?? nameHint,
    });
    return { content: fetched.text, remoteUrl, parsed };
  }

  if (typeof params.text !== "string") {
    throw new HttpError(400, "invalid_field", "请提供电台源文本内容");
  }
  const parsed = parseRadioPlaylist(params.text, { nameHint });
  return { content: params.text, remoteUrl: null, parsed };
}

/** Preview parsed metadata only. Never returns upstream URLs, headers or artwork URLs. */
export async function previewRadioInput(
  env: Env,
  params: RadioSourceInputParams,
): Promise<RadioInputPreviewDTO>;
export async function previewRadioInput(
  params: RadioSourceInputParams,
): Promise<RadioInputPreviewDTO>;
export async function previewRadioInput(
  envOrParams: Env | RadioSourceInputParams,
  maybeParams?: RadioSourceInputParams,
): Promise<RadioInputPreviewDTO> {
  const env =
    maybeParams && typeof envOrParams === "object" && "DB" in envOrParams
      ? (envOrParams as Env)
      : null;
  const params = maybeParams ?? (envOrParams as RadioSourceInputParams);
  if (params.inputKind === "url" && !env) {
    throw new HttpError(500, "radio_preview_unavailable", "无法获取远程电台源");
  }
  const loaded = await loadRadioInput(params);
  return {
    format: loaded.parsed.format,
    stationCount: loaded.parsed.stations.length,
    streamCount: loaded.parsed.streamCount,
    duplicateCount: loaded.parsed.duplicateCount,
    warnings: [...loaded.parsed.warnings],
    sample: loaded.parsed.stations.slice(0, PREVIEW_SAMPLE_SIZE).map((station) => ({
      title: station.title,
      groupName: station.groupName,
      streamCount: station.streams.length,
    })),
  };
}

function prepareStations(sourceId: string, stations: RadioPlaylistStation[]): PreparedStation[] {
  const seenStationIds = new Set<string>();
  return stations.map((station, channelIndex) => {
    const sourceItemId = station.sourceItemId.trim();
    if (
      !sourceItemId ||
      sourceItemId.length > 512 ||
      sourceItemId.includes("\u0000")
    ) {
      throw new HttpError(422, "invalid_radio_station", "电台来源标识不合法");
    }
    const stationId = stableRadioStationId(sourceId, sourceItemId);
    if (seenStationIds.has(stationId)) {
      throw new HttpError(422, "invalid_radio_station", "电台来源标识存在重复");
    }
    seenStationIds.add(stationId);
    const seenStreamIds = new Set<string>();
    const streams = station.streams.map((stream, lineIndex) => {
      const url = stream.url.trim();
      if (!url || url.length > 8192) {
        throw new HttpError(422, "invalid_radio_stream", "电台线路地址不合法");
      }
      const streamId = stableRadioStreamId(stationId, url);
      if (seenStreamIds.has(streamId)) {
        throw new HttpError(422, "invalid_radio_stream", "电台线路地址存在重复");
      }
      seenStreamIds.add(streamId);
      return { stream, streamId, lineIndex };
    });
    if (streams.length === 0) {
      throw new HttpError(422, "invalid_radio_station", "电台缺少可用线路");
    }
    return {
      station: { ...station, sourceItemId },
      stationId,
      channelIndex,
      streams,
    };
  });
}

function genresForStation(station: RadioPlaylistStation): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const incoming = station.genres?.length
    ? station.genres
    : station.groupName
      ? [station.groupName]
      : [];
  for (const raw of incoming) {
    const item = raw.trim();
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function toSafeBitrate(stream: RadioPlaylistStream): number | null {
  const value = stream.bitrateKbps;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

async function cleanupRadioVersion(env: Env, versionId: string): Promise<void> {
  // Best-effort deletes are intentionally independent so a partially failed
  // batch cannot prevent cleanup of an unactivated snapshot.
  for (const sql of [
    "DELETE FROM radio_streams WHERE version_id = ?",
    "DELETE FROM radio_stations WHERE version_id = ?",
    "DELETE FROM radio_versions WHERE id = ?",
  ]) {
    try {
      await env.DB.prepare(sql).bind(versionId).run();
    } catch {
      /* keep trying the remaining rows; the old active version is untouched */
    }
  }
}

async function insertRadioSnapshot(
  env: Env,
  params: {
    sourceId: string;
    content: string;
    parsed: ParsedRadioPlaylist;
    createdBy?: string | null;
  },
): Promise<InsertedRadioVersion> {
  const parsed = applyStationMetadata(params.content, params.parsed);
  const prepared = prepareStations(params.sourceId, parsed.stations);
  const versionId = `rv_${crypto.randomUUID()}`;
  const sha256 = await sha256Hex(params.content);
  const now = Date.now();
  const createdAt = now;
  let batch: D1PreparedStatement[] = [];
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    await env.DB.batch(batch);
    batch = [];
  };

  try {
    batch.push(
      env.DB.prepare(
        `INSERT INTO radio_versions
           (id, source_id, format, sha256, station_count, stream_count, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        versionId,
        params.sourceId,
        parsed.format,
        sha256,
        prepared.length,
        parsed.streamCount,
        createdAt,
        params.createdBy ?? null,
      ),
    );

    for (const item of prepared) {
      const station = item.station;
      const metadata = station as RadioStationWithMetadata;
      const languages = cleanMetadataList(metadata.languages);
      const countryName = cleanMetadataText(metadata.countryName, 120);
      const region = cleanMetadataText(metadata.region, 120);
      const city = cleanMetadataText(metadata.city, 120);
      const frequency = cleanMetadataText(metadata.frequency, 64);
      const homepage = cleanMetadataText(metadata.homepage, 2048);
      const description = cleanMetadataText(metadata.description, 2000);
      batch.push(
        env.DB.prepare(
          `INSERT INTO radio_stations
             (version_id, station_id, source_item_id, channel_index, title,
              country_code, country_name, region, city, languages_json, genres_json,
              frequency, homepage, artwork, description, is_live)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        ).bind(
          versionId,
          item.stationId,
          station.sourceItemId,
          item.channelIndex,
          station.title,
          station.countryCode ?? "",
          countryName,
          region,
          city,
          JSON.stringify(languages),
          JSON.stringify(genresForStation(station)),
          frequency,
          homepage,
          station.artwork,
          description,
        ),
      );
      if (batch.length >= WRITE_BATCH_SIZE) await flush();

      for (const preparedStream of item.streams) {
        const stream = preparedStream.stream;
        const headers = sanitizeUpstreamHeaders(stream.headers);
        batch.push(
          env.DB.prepare(
            `INSERT INTO radio_streams
               (version_id, station_id, stream_id, line_index, url, headers_json,
                codec, bitrate_kbps, protocol, enabled)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          ).bind(
            versionId,
            item.stationId,
            preparedStream.streamId,
            preparedStream.lineIndex,
            stream.url,
            JSON.stringify(headers),
            stream.codec ?? "",
            toSafeBitrate(stream),
            stream.protocol,
          ),
        );
        if (batch.length >= WRITE_BATCH_SIZE) await flush();
      }
    }
    await flush();
    return {
      id: versionId,
      format: params.parsed.format,
      sha256,
      stationCount: prepared.length,
      streamCount: params.parsed.streamCount,
      createdAt,
    };
  } catch (error) {
    batch = [];
    await cleanupRadioVersion(env, versionId);
    throw error;
  }
}

async function activateRadioVersion(
  env: Env,
  sourceId: string,
  version: InsertedRadioVersion,
  format: string,
): Promise<void> {
  const updated = await env.DB.prepare(
    `UPDATE radio_sources
        SET active_version_id = ?, adapter = ?, last_status = 'ok',
            last_error = NULL, updated_at = ?
      WHERE id = ?`,
  )
    .bind(version.id, format, Date.now(), sourceId)
    .run();
  if (Number(updated.meta?.changes ?? 0) === 0) {
    throw new HttpError(404, "radio_source_not_found", "电台来源不存在或已被移除");
  }
}

/**
 * Import a new URL or pasted-text radio source. Fetching/parsing completes
 * before any DB write, and active_version_id is switched only after every
 * version/station/stream row has been inserted successfully.
 */
export async function importRadioSource(
  env: Env,
  params: RadioImportSourceParams,
): Promise<RadioAdminSourceDTO> {
  const name = parseSourceName(params.name);
  const inputKind = parseWritableInputKind(params.inputKind);
  const enabled = params.enabled === undefined ? true : parseEnabled(params.enabled);
  const priority = params.priority === undefined ? 100 : parsePriority(params.priority);
  const loaded = await loadRadioInput({
    inputKind,
    remoteUrl: params.remoteUrl,
    text: params.text,
    nameHint: params.nameHint ?? name,
  });

  const sourceId = `rsrc_${crypto.randomUUID()}`;
  const now = Date.now();
  let sourceInserted = false;
  let version: InsertedRadioVersion | null = null;
  try {
    await env.DB.prepare(
      `INSERT INTO radio_sources
         (id, name, adapter, input_kind, remote_url, enabled, priority,
          active_version_id, created_by, created_at, updated_at, last_status, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'untested', NULL)`,
    )
      .bind(
        sourceId,
        name,
        loaded.parsed.format,
        inputKind,
        loaded.remoteUrl,
        enabled ? 1 : 0,
        priority,
        params.createdBy ?? null,
        now,
        now,
      )
      .run();
    sourceInserted = true;

    version = await insertRadioSnapshot(env, {
      sourceId,
      content: loaded.content,
      parsed: loaded.parsed,
      createdBy: params.createdBy,
    });
    await activateRadioVersion(env, sourceId, version, loaded.parsed.format);
  } catch (error) {
    if (version) await cleanupRadioVersion(env, version.id);
    if (sourceInserted) {
      try {
        await env.DB.prepare("DELETE FROM radio_sources WHERE id = ?").bind(sourceId).run();
      } catch {
        /* keep the original import error */
      }
    }
    if (error instanceof HttpError) throw error;
    throw new HttpError(500, "radio_import_failed", "电台来源导入失败，请稍后重试");
  }

  const source = await getRadioAdminSource(env, sourceId);
  if (!source) {
    throw new HttpError(500, "radio_import_failed", "电台来源创建后无法读取，请刷新后重试");
  }
  return source;
}

/**
 * Create a radio source from an imported configuration package without making
 * any outbound request. The source, version, stations and streams are written
 * before active_version_id is switched; failures clean up the unpublished
 * snapshot and never touch an existing source.
 */
export async function createRadioSourceFromContent(
  env: Env,
  params: RadioContentSourceParams,
): Promise<RadioAdminSourceDTO> {
  const name = parseSourceName(params.name);
  const inputKind = parseWritableInputKind(params.inputKind);
  const enabled = params.enabled === undefined ? true : parseEnabled(params.enabled);
  const priority = params.priority === undefined ? 100 : parsePriority(params.priority);
  let remoteUrl: string | null = null;
  if (inputKind === "url") {
    remoteUrl = parseRemoteUrl(params.remoteUrl);
  } else if (params.remoteUrl !== undefined && params.remoteUrl !== null) {
    throw new HttpError(400, "invalid_field", "非 URL 电台源不能携带远程地址");
  }

  const parsed = parseRadioContentWithMetadata(params.content, name);
  const sourceId = `rsrc_${crypto.randomUUID()}`;
  const now = Date.now();
  let sourceInserted = false;
  let version: InsertedRadioVersion | null = null;
  try {
    await env.DB.prepare(
      `INSERT INTO radio_sources
         (id, name, adapter, input_kind, remote_url, enabled, priority,
          active_version_id, created_by, created_at, updated_at, last_status, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'untested', NULL)`,
    )
      .bind(
        sourceId,
        name,
        parsed.format,
        inputKind,
        remoteUrl,
        enabled ? 1 : 0,
        priority,
        params.createdBy ?? null,
        now,
        now,
      )
      .run();
    sourceInserted = true;

    version = await insertRadioSnapshot(env, {
      sourceId,
      content: params.content,
      parsed,
      createdBy: params.createdBy,
    });
    await activateRadioVersion(env, sourceId, version, parsed.format);
  } catch (error) {
    if (version) await cleanupRadioVersion(env, version.id);
    if (sourceInserted) {
      try {
        await env.DB.prepare("DELETE FROM radio_sources WHERE id = ?").bind(sourceId).run();
      } catch {
        /* keep the original import error */
      }
    }
    if (error instanceof HttpError) throw error;
    throw new HttpError(500, "radio_import_failed", "电台来源导入失败，请稍后重试");
  }

  const source = await getRadioAdminSource(env, sourceId);
  if (!source) {
    throw new HttpError(500, "radio_import_failed", "电台来源创建后无法读取，请刷新后重试");
  }
  return source;
}

/**
 * Insert a complete immutable radio version and activate it only after every
 * station/stream row is persisted. A failure removes the unpublished row set
 * and leaves the previously active version untouched.
 */
export async function saveRadioSourceContentVersion(
  env: Env,
  sourceId: string,
  params: RadioContentVersionParams,
): Promise<RadioAdminSourceDTO> {
  const row = await getRadioSourceWriteRow(env, sourceId);
  if (!row) throw new HttpError(404, "radio_source_not_found", "电台来源不存在");
  if (row.id.startsWith("builtin:") || row.input_kind === "builtin") {
    throw new HttpError(409, "radio_builtin_readonly", "内置电台来源不可修改内容");
  }

  const parsed = parseRadioContentWithMetadata(params.content, row.name);
  let version: InsertedRadioVersion | null = null;
  try {
    version = await insertRadioSnapshot(env, {
      sourceId: row.id,
      content: params.content,
      parsed,
      createdBy: params.createdBy,
    });
    await activateRadioVersion(env, row.id, version, parsed.format);
  } catch (error) {
    if (version) await cleanupRadioVersion(env, version.id);
    if (error instanceof HttpError) throw error;
    throw new HttpError(500, "radio_version_save_failed", "电台来源内容更新失败，旧版本仍保持生效");
  }

  const source = await getRadioAdminSource(env, row.id);
  if (!source) throw new HttpError(404, "radio_source_not_found", "电台来源不存在");
  return source;
}

async function markRadioRefreshError(env: Env, sourceId: string, safeMessage: string): Promise<void> {
  const message = safeScrubMessage(safeMessage, "刷新失败，请稍后重试");
  try {
    await env.DB.prepare(
      `UPDATE radio_sources
          SET last_status = 'error', last_error = ?, updated_at = ?
        WHERE id = ?`,
    )
      .bind(message, Date.now(), sourceId)
      .run();
  } catch {
    /* keep the original refresh error */
  }
}

/**
 * Refresh a stored HTTPS URL source. The old active snapshot stays intact on
 * any fetch, parse, write or activation failure; only status/error is updated.
 */
export async function refreshRadioSource(
  env: Env,
  sourceId: string,
  createdBy?: string | null,
): Promise<RadioAdminSourceDTO> {
  const row = await getRadioSourceWriteRow(env, sourceId);
  if (!row) throw new HttpError(404, "radio_source_not_found", "电台来源不存在");
  if (sourceId.startsWith("builtin:") || row.input_kind === "builtin") {
    throw new HttpError(409, "radio_refresh_not_supported", "内置电台来源不可刷新");
  }
  if (row.input_kind !== "url") {
    throw new HttpError(409, "radio_refresh_not_supported", "仅 URL 类型的电台来源支持刷新");
  }
  const remoteUrl = (row.remote_url ?? "").trim();
  if (!remoteUrl) {
    throw new HttpError(409, "radio_refresh_not_supported", "该电台来源没有保存远程地址，无法刷新");
  }

  let version: InsertedRadioVersion | null = null;
  try {
    const fetched = await safeFetchText(remoteUrl, { httpsOnly: true });
    const parsed = parseRadioPlaylist(fetched.text, { nameHint: row.name });
    version = await insertRadioSnapshot(env, {
      sourceId: row.id,
      content: fetched.text,
      parsed,
      createdBy: createdBy ?? null,
    });
    await activateRadioVersion(env, row.id, version, parsed.format);
  } catch (error) {
    if (version) await cleanupRadioVersion(env, version.id);
    const message = safeRadioAdminError(error, "刷新失败，请稍后重试");
    await markRadioRefreshError(env, row.id, message);
    if (error instanceof HttpError) {
      throw new HttpError(error.status, error.code, message);
    }
    throw new HttpError(502, "radio_refresh_failed", message);
  }

  const source = await getRadioAdminSource(env, row.id);
  if (!source) throw new HttpError(404, "radio_source_not_found", "电台来源不存在");
  return source;
}

/**
 * Replace a URL source by fetching and fully validating the new address before
 * switching the active snapshot. Old content/URL remains untouched on failure.
 */
export async function replaceRadioSourceUrl(
  env: Env,
  sourceId: string,
  remoteUrl: string,
  createdBy?: string | null,
): Promise<RadioAdminSourceDTO> {
  const row = await getRadioSourceWriteRow(env, sourceId);
  if (!row) throw new HttpError(404, "radio_source_not_found", "电台来源不存在");
  if (row.id.startsWith("builtin:") || row.input_kind === "builtin") {
    throw new HttpError(409, "radio_builtin_readonly", "内置电台来源不可更换远程地址");
  }
  if (row.input_kind !== "url") {
    throw new HttpError(409, "radio_url_update_not_supported", "仅 URL 类型电台来源支持更换远程地址");
  }
  const nextUrl = parseRemoteUrl(remoteUrl);
  const fetched = await safeFetchText(nextUrl, { httpsOnly: true });
  const parsed = parseRadioContentWithMetadata(fetched.text, row.name);
  let version: InsertedRadioVersion | null = null;
  try {
    version = await insertRadioSnapshot(env, {
      sourceId: row.id,
      content: fetched.text,
      parsed,
      createdBy: createdBy ?? null,
    });
    const updated = await env.DB.prepare(
      `UPDATE radio_sources
          SET active_version_id = ?, adapter = ?, input_kind = 'url', remote_url = ?,
              last_status = 'ok', last_error = NULL, updated_at = ?
        WHERE id = ?`,
    )
      .bind(version.id, parsed.format, nextUrl, Date.now(), row.id)
      .run();
    if (Number(updated.meta?.changes ?? 0) === 0) {
      throw new HttpError(404, "radio_source_not_found", "电台来源不存在或已被移除");
    }
  } catch (error) {
    if (version) await cleanupRadioVersion(env, version.id);
    if (error instanceof HttpError) throw error;
    throw new HttpError(500, "radio_url_update_failed", "更换远程地址失败，旧版本继续生效");
  }
  const source = await getRadioAdminSource(env, row.id);
  if (!source) throw new HttpError(404, "radio_source_not_found", "电台来源不存在");
  return source;
}

/** Enable or disable any radio source, including built-ins. */
export async function toggleRadioSource(
  env: Env,
  sourceId: string,
  enabledOrPatch?: boolean | { enabled: boolean },
): Promise<RadioAdminSourceDTO> {
  let enabled: boolean;
  if (enabledOrPatch === undefined) {
    const row = await getRadioSourceWriteRow(env, sourceId);
    if (!row) throw new HttpError(404, "radio_source_not_found", "电台来源不存在");
    enabled = Number(row.enabled) !== 1;
  } else if (typeof enabledOrPatch === "boolean") {
    enabled = enabledOrPatch;
  } else if (enabledOrPatch && typeof enabledOrPatch === "object") {
    enabled = parseEnabled(enabledOrPatch.enabled);
  } else {
    throw new HttpError(400, "invalid_field", "enabled 必须为布尔值");
  }
  const updated = await env.DB.prepare(
    "UPDATE radio_sources SET enabled = ?, updated_at = ? WHERE id = ?",
  )
    .bind(enabled ? 1 : 0, Date.now(), sourceId)
    .run();
  if (Number(updated.meta?.changes ?? 0) === 0) {
    throw new HttpError(404, "radio_source_not_found", "电台来源不存在");
  }
  const source = await getRadioAdminSource(env, sourceId);
  if (!source) throw new HttpError(404, "radio_source_not_found", "电台来源不存在");
  return source;
}

/** Update source display metadata and/or enable state without touching snapshots. */
export async function updateRadioSource(
  env: Env,
  sourceId: string,
  patch: RadioSourceUpdatePatch,
): Promise<RadioAdminSourceDTO> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new HttpError(400, "invalid_request", "请求内容格式错误");
  }
  const fields: string[] = [];
  const nextName = patch.name === undefined ? undefined : parseSourceName(patch.name);
  const nextEnabled = patch.enabled === undefined ? undefined : parseEnabled(patch.enabled);
  const nextPriority = patch.priority === undefined ? undefined : parsePriority(patch.priority);
  if (nextName !== undefined) fields.push("name");
  if (nextEnabled !== undefined) fields.push("enabled");
  if (nextPriority !== undefined) fields.push("priority");
  if (fields.length === 0) {
    throw new HttpError(400, "invalid_request", "缺少要更新的字段");
  }

  const row = await getRadioSourceWriteRow(env, sourceId);
  if (!row) throw new HttpError(404, "radio_source_not_found", "电台来源不存在");
  const sets: string[] = [];
  const values: unknown[] = [];
  if (nextName !== undefined) {
    sets.push("name = ?");
    values.push(nextName);
  }
  if (nextEnabled !== undefined) {
    sets.push("enabled = ?");
    values.push(nextEnabled ? 1 : 0);
  }
  if (nextPriority !== undefined) {
    sets.push("priority = ?");
    values.push(nextPriority);
  }
  sets.push("updated_at = ?");
  values.push(Date.now());
  values.push(sourceId);
  await env.DB.prepare(`UPDATE radio_sources SET ${sets.join(", ")} WHERE id = ?`)
    .bind(...values)
    .run();

  const source = await getRadioAdminSource(env, sourceId);
  if (!source) throw new HttpError(404, "radio_source_not_found", "电台来源不存在");
  return source;
}

/**
 * Permanently delete a non-builtin radio source and all of its snapshots.
 * Built-in sources are code-provided and would be recreated by the seed path,
 * so they are protected from deletion. User favorites/history are separate
 * account sync records and are intentionally not touched here.
 */
export async function deleteRadioSource(
  env: Env,
  sourceId: string,
): Promise<RadioAdminSourceDTO> {
  const existing = await getRadioAdminSource(env, sourceId);
  if (!existing) throw new HttpError(404, "radio_source_not_found", "电台来源不存在");
  if (existing.builtin) {
    throw new HttpError(409, "radio_builtin_readonly", "内置电台来源不可删除");
  }

  // Explicit ordered deletes keep cleanup correct even if a runtime does not
  // enable SQLite foreign-key cascades. D1 batch executes them atomically.
  const results = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM radio_health
        WHERE stream_id IN (
          SELECT rs.stream_id
          FROM radio_streams rs
          JOIN radio_versions rv ON rv.id = rs.version_id
          WHERE rv.source_id = ?
        )`,
    ).bind(sourceId),
    env.DB.prepare(
      `DELETE FROM radio_streams
        WHERE version_id IN (SELECT id FROM radio_versions WHERE source_id = ?)`,
    ).bind(sourceId),
    env.DB.prepare(
      `DELETE FROM radio_stations
        WHERE version_id IN (SELECT id FROM radio_versions WHERE source_id = ?)`,
    ).bind(sourceId),
    env.DB.prepare("DELETE FROM radio_versions WHERE source_id = ?").bind(sourceId),
    env.DB.prepare("DELETE FROM radio_sources WHERE id = ?").bind(sourceId),
  ]);
  const deleted = results.length ? Number(results[results.length - 1]?.meta?.changes ?? 0) : 0;
  if (deleted === 0) {
    throw new HttpError(404, "radio_source_not_found", "电台来源不存在或已被删除");
  }
  return existing;
}
