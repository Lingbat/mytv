import type { Env } from "../env";
import type { ParsedPlaylist } from "../types";
import { writeAudit } from "./audit";
import { sha256Hex } from "./crypto";
import { HttpError } from "./http";
import { analyzeLivePlaylist } from "./live-source-analysis";
import { parsePlaylist } from "./playlist";
import {
  createRadioSourceFromContent,
  saveRadioSourceContentVersion,
} from "./radio-admin-store";
import { parseRadioPlaylist, type ParsedRadioPlaylist } from "./radio-playlist";
import { validateSourceUrl } from "./safe-fetch";
import {
  createSourceWithVersion,
  saveSourceVersion,
} from "./source-store";
import { sanitizeUpstreamHeaders } from "./upstream";

export const SOURCE_CONFIG_FORMAT = "mytv-source-config" as const;
export const SOURCE_CONFIG_VERSION = 1 as const;
export const MAX_SOURCE_CONFIG_ITEMS = 50;
/** About 4.5 MiB of decoded package content. */
export const MAX_SOURCE_CONFIG_CONTENT_BYTES = Math.floor(4.5 * 1024 * 1024);
/**
 * JSON escaping can roughly double playlist text (newlines, quotes, CJK
 * escapes); this cap leaves room while the decoded 4.5 MiB cap stays strict.
 */
export const MAX_SOURCE_CONFIG_BODY_BYTES = 12 * 1024 * 1024;

const MAX_SOURCE_NAME_LENGTH = 80;
const MAX_PRIORITY = 10_000;
const MAX_WARNING_LENGTH = 240;
const URL_TEXT_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const SENSITIVE_HEADER_PATTERN =
  /\b(?:authorization|proxy-authorization|cookie|set-cookie|x-csrf-token)\s*[:=]\s*[^\s,;]+/gi;

export type SourceConfigType = "live" | "radio";
export type SourceConfigInputKind = "url" | "text" | "upload";
export type SourceConfigFormat = "m3u" | "txt";

export interface SourceConfigCounts {
  channelCount?: number;
  urlCount?: number;
  stationCount?: number;
  streamCount?: number;
}

export interface SourceConfigPreviewCounts extends SourceConfigCounts {
  baselineSourceCount?: number;
  uniqueUrlCount?: number;
  matchedChannelCount?: number;
  newChannelCount?: number;
  newUniqueUrlCount?: number;
  existingDuplicateUrlCount?: number;
  internalDuplicateUrlCount?: number;
  resourceDuplicateRate?: number;
}

export interface SourceConfigItem {
  type: SourceConfigType;
  name: string;
  inputKind: SourceConfigInputKind;
  remoteUrl: string | null;
  priority: number;
  enabled: boolean;
  format: SourceConfigFormat;
  versionSha256: string;
  content: string;
  contentSha256: string;
  counts: SourceConfigCounts;
}

export interface SourceConfigPackage {
  format: typeof SOURCE_CONFIG_FORMAT;
  version: typeof SOURCE_CONFIG_VERSION;
  exportedAt: string;
  items: SourceConfigItem[];
}

export type SourceConfigAction = "create" | "update" | "unchanged" | "conflict";

export interface SourceConfigPreviewExisting {
  id: string;
  name: string;
  versionSha256: string;
  enabled: boolean;
  priority: number;
  builtin: boolean;
}

export interface SourceConfigPreviewItem {
  index: number;
  type: SourceConfigType;
  name: string;
  inputKind: SourceConfigInputKind;
  format: SourceConfigFormat;
  counts: SourceConfigPreviewCounts;
  remoteUrlIncluded: boolean;
  action: SourceConfigAction;
  existing: SourceConfigPreviewExisting | null;
  reason: string;
  warnings: string[];
}

export interface SourceConfigSummary {
  total: number;
  create: number;
  update: number;
  unchanged: number;
  conflict: number;
}

export interface SourceConfigPreviewResult {
  summary: SourceConfigSummary;
  items: SourceConfigPreviewItem[];
}

export interface SourceConfigImportOptions {
  actorId: string;
}

interface LiveExportRow {
  id: string;
  name: string;
  input_kind: string;
  remote_url: string | null;
  enabled: number;
  priority: number;
  format: string;
  version_sha256: string;
  channel_count: number;
  url_count: number;
  content: string;
}

interface RadioExportRow {
  id: string;
  name: string;
  input_kind: string;
  remote_url: string | null;
  enabled: number;
  priority: number;
  version_id: string;
  format: string;
  version_sha256: string;
  station_count: number;
  stream_count: number;
}

interface RadioStationExportRow {
  station_id: string;
  source_item_id: string;
  channel_index: number;
  title: string;
  country_code: string;
  country_name: string;
  region: string;
  city: string;
  languages_json: string;
  genres_json: string;
  frequency: string;
  homepage: string;
  artwork: string;
  description: string;
}

interface RadioStreamExportRow {
  station_id: string;
  line_index: number;
  url: string;
  headers_json: string;
  codec: string;
  bitrate_kbps: number | null;
}

interface ExistingSourceInternal {
  id: string;
  type: SourceConfigType;
  name: string;
  versionId: string;
  versionSha256: string;
  enabled: boolean;
  priority: number;
  builtin: boolean;
}

interface ExistingLiveRow {
  id: string;
  name: string;
  input_kind: string;
  enabled: number;
  priority: number;
  version_id: string;
  version_sha256: string;
}

interface ExistingRadioRow {
  id: string;
  name: string;
  input_kind: string;
  enabled: number;
  priority: number;
  version_id: string;
  version_sha256: string;
}

interface ValidatedItemBase {
  index: number;
  name: string;
  inputKind: SourceConfigInputKind;
  remoteUrl: string | null;
  priority: number;
  enabled: boolean;
  format: SourceConfigFormat;
  versionSha256: string;
  content: string;
  contentSha256: string;
  counts: SourceConfigCounts;
  warnings: string[];
}

type ValidatedSourceConfigItem =
  | (ValidatedItemBase & {
      type: "live";
      parsed: ParsedPlaylist;
    })
  | (ValidatedItemBase & {
      type: "radio";
      parsed: ParsedRadioPlaylist;
    });

interface ValidatedSourceConfigPackage {
  format: typeof SOURCE_CONFIG_FORMAT;
  version: typeof SOURCE_CONFIG_VERSION;
  exportedAt: string | number;
  items: ValidatedSourceConfigItem[];
}

interface PreviewPlan {
  preview: SourceConfigPreviewResult;
  targetIds: Array<string | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function normalizeSha256(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(normalized) ? normalized : null;
}

function normalizeInputKind(value: unknown): SourceConfigInputKind | null {
  return value === "url" || value === "text" || value === "upload" ? value : null;
}

function normalizeFormat(value: unknown): SourceConfigFormat | null {
  return value === "m3u" || value === "txt" ? value : null;
}

function scrubConfigText(raw: unknown, fallback: string, maxLength: number): string {
  const text = typeof raw === "string" ? raw : "";
  const cleaned = text
    .replace(URL_TEXT_PATTERN, "[地址已隐藏]")
    .replace(SENSITIVE_HEADER_PATTERN, "[请求头已隐藏]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
  return cleaned || fallback;
}

/** Redact URL-shaped names before returning them outside the authorized export. */
export function safeSourceConfigDisplayName(value: unknown): string {
  return scrubConfigText(value, "[未命名来源]", MAX_SOURCE_NAME_LENGTH);
}

function safeWarning(value: unknown): string {
  return scrubConfigText(value, "配置包内容存在解析提示", MAX_WARNING_LENGTH);
}

/** Ensure route errors never echo upstream URLs, header values or raw content. */
export function safeSourceConfigError(
  error: unknown,
  fallback = "配置同步失败，请稍后重试",
  fallbackCode = "source_config_failed",
): HttpError {
  if (error instanceof HttpError) {
    return new HttpError(
      error.status,
      error.code,
      scrubConfigText(error.message, fallback, 400),
    );
  }
  return new HttpError(500, fallbackCode, fallback);
}

function parsePositiveCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  return value;
}

function validateCountsShape(value: unknown, index: number): void {
  if (!isRecord(value)) {
    throw new HttpError(400, "invalid_source_config_counts", `第 ${index + 1} 项 counts 格式无效`);
  }
  for (const field of ["channelCount", "urlCount", "stationCount", "streamCount"] as const) {
    if (field in value && parsePositiveCount(value[field]) === null) {
      throw new HttpError(400, "invalid_source_config_counts", `第 ${index + 1} 项 counts 无效`);
    }
  }
}

function validateName(value: unknown, index: number): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_source_name", `第 ${index + 1} 项来源名称无效`);
  }
  const name = value.trim();
  if (
    name.length < 1 ||
    name.length > MAX_SOURCE_NAME_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(name)
  ) {
    throw new HttpError(400, "invalid_source_name", `第 ${index + 1} 项来源名称无效`);
  }
  return name;
}

function parsePlaylistForConfig(
  type: SourceConfigType,
  content: string,
  nameHint: string,
  index: number,
): ParsedPlaylist | ParsedRadioPlaylist {
  try {
    return type === "live"
      ? parsePlaylist(content, nameHint)
      : parseRadioPlaylist(content, { nameHint });
  } catch (error) {
    if (error instanceof HttpError) {
      throw new HttpError(
        error.status,
        error.code,
        `第 ${index + 1} 项内容校验失败：${scrubConfigText(error.message, "内容无效", 240)}`,
      );
    }
    throw new HttpError(422, "invalid_playlist", `第 ${index + 1} 项内容校验失败`);
  }
}

/**
 * Validate the portable package on the server. Counts in the package are
 * checked for shape but never trusted; content is parsed again and the
 * returned counts/hashes are authoritative.
 */
export async function validateSourceConfigPackage(
  input: unknown,
): Promise<ValidatedSourceConfigPackage> {
  if (!isRecord(input)) {
    throw new HttpError(400, "invalid_source_config_package", "配置包格式无效");
  }
  if (input.format !== SOURCE_CONFIG_FORMAT) {
    throw new HttpError(400, "invalid_source_config_format", "配置包格式标识无效");
  }
  if (input.version !== SOURCE_CONFIG_VERSION) {
    throw new HttpError(400, "invalid_source_config_version", "配置包版本不受支持");
  }
  const exportedAt = input.exportedAt;
  const validExportedAt =
    (typeof exportedAt === "string" && exportedAt.trim().length > 0 && exportedAt.length <= 64) ||
    (typeof exportedAt === "number" && Number.isFinite(exportedAt) && exportedAt >= 0);
  if (!validExportedAt) {
    throw new HttpError(400, "invalid_source_config_package", "配置包导出时间无效");
  }
  if (!Array.isArray(input.items)) {
    throw new HttpError(400, "invalid_source_config_package", "配置包 items 必须为数组");
  }
  if (input.items.length > MAX_SOURCE_CONFIG_ITEMS) {
    throw new HttpError(
      400,
      "too_many_source_config_items",
      `配置包最多包含 ${MAX_SOURCE_CONFIG_ITEMS} 个来源`,
    );
  }

  // Check total decoded text size before hashing or parsing any playlist.
  let totalContentBytes = 0;
  for (let index = 0; index < input.items.length; index += 1) {
    const raw = input.items[index];
    if (!isRecord(raw) || typeof raw.content !== "string" || raw.content.length === 0) {
      throw new HttpError(400, "invalid_source_config_item", `第 ${index + 1} 项内容不能为空`);
    }
    totalContentBytes += utf8Bytes(raw.content);
    if (totalContentBytes > MAX_SOURCE_CONFIG_CONTENT_BYTES) {
      throw new HttpError(413, "source_config_too_large", "配置包内容总量超过大小限制");
    }
  }

  const items: ValidatedSourceConfigItem[] = [];
  for (let index = 0; index < input.items.length; index += 1) {
    const raw = input.items[index];
    if (!isRecord(raw)) {
      throw new HttpError(400, "invalid_source_config_item", `第 ${index + 1} 项格式无效`);
    }
    const type = raw.type;
    if (type !== "live" && type !== "radio") {
      throw new HttpError(400, "invalid_source_type", `第 ${index + 1} 项类型无效`);
    }
    const name = validateName(raw.name, index);
    const inputKind = normalizeInputKind(raw.inputKind);
    if (!inputKind) {
      throw new HttpError(400, "invalid_input_kind", `第 ${index + 1} 项 inputKind 无效`);
    }
    if (
      typeof raw.priority !== "number" ||
      !Number.isInteger(raw.priority) ||
      raw.priority < 0 ||
      raw.priority > MAX_PRIORITY
    ) {
      throw new HttpError(400, "invalid_priority", `第 ${index + 1} 项优先级无效`);
    }
    if (typeof raw.enabled !== "boolean") {
      throw new HttpError(400, "invalid_field", `第 ${index + 1} 项 enabled 无效`);
    }
    const format = normalizeFormat(raw.format);
    if (!format) {
      throw new HttpError(400, "invalid_source_format", `第 ${index + 1} 项格式无效`);
    }

    let remoteUrl: string | null;
    if (inputKind === "url") {
      if (typeof raw.remoteUrl !== "string" || !raw.remoteUrl.trim()) {
        throw new HttpError(400, "invalid_source_url", `第 ${index + 1} 项缺少远程地址`);
      }
      remoteUrl = raw.remoteUrl.trim();
      try {
        validateSourceUrl(remoteUrl);
      } catch {
        throw new HttpError(400, "invalid_source_url", `第 ${index + 1} 项远程地址不合法`);
      }
    } else {
      if (raw.remoteUrl !== null) {
        throw new HttpError(400, "invalid_source_url", `第 ${index + 1} 项不应包含远程地址`);
      }
      remoteUrl = null;
    }

    const versionSha256 = normalizeSha256(raw.versionSha256);
    if (!versionSha256) {
      throw new HttpError(400, "invalid_source_config_hash", `第 ${index + 1} 项版本摘要无效`);
    }
    const declaredContentSha = normalizeSha256(raw.contentSha256);
    if (!declaredContentSha) {
      throw new HttpError(400, "invalid_source_config_hash", `第 ${index + 1} 项内容摘要无效`);
    }
    if (typeof raw.content !== "string" || raw.content.length === 0) {
      throw new HttpError(400, "invalid_source_config_item", `第 ${index + 1} 项内容不能为空`);
    }
    const content = raw.content;
    const computedContentSha = await sha256Hex(content);
    if (computedContentSha !== declaredContentSha) {
      throw new HttpError(400, "content_sha256_mismatch", `第 ${index + 1} 项内容摘要不匹配`);
    }
    validateCountsShape(raw.counts, index);

    const parsed = parsePlaylistForConfig(type, content, name, index);
    const warnings: string[] = [];
    if (parsed.warnings.length > 0) {
      warnings.push(safeWarning(`解析时包含 ${parsed.warnings.length} 条提示`));
    }
    if (type === "live") {
      const liveParsed = parsed as ParsedPlaylist;
      items.push({
        index,
        type,
        name,
        inputKind,
        remoteUrl,
        priority: raw.priority,
        enabled: raw.enabled,
        format: liveParsed.format,
        versionSha256,
        content,
        contentSha256: computedContentSha,
        counts: {
          channelCount: liveParsed.channels.length,
          urlCount: liveParsed.urlCount,
        },
        warnings,
        parsed: liveParsed,
      });
    } else {
      const radioParsed = parsed as ParsedRadioPlaylist;
      if (radioParsed.duplicateCount > 0) {
        warnings.push(safeWarning(`已忽略 ${radioParsed.duplicateCount} 条重复线路`));
      }
      items.push({
        index,
        type,
        name,
        inputKind,
        remoteUrl,
        priority: raw.priority,
        enabled: raw.enabled,
        format: radioParsed.format,
        versionSha256,
        content,
        contentSha256: computedContentSha,
        counts: {
          stationCount: radioParsed.stations.length,
          streamCount: radioParsed.streamCount,
        },
        warnings,
        parsed: radioParsed,
      });
    }
  }

  return {
    format: SOURCE_CONFIG_FORMAT,
    version: SOURCE_CONFIG_VERSION,
    exportedAt,
    items,
  };
}

function parseStringArrayJson(value: unknown): string[] {
  if (typeof value !== "string" || !value.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of parsed) {
    if (typeof entry !== "string") continue;
    const item = entry
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function m3uAttr(value: unknown): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/"/g, "'")
    .trim();
}

function m3uTitle(value: unknown): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseHeadersJson(value: unknown): Record<string, string> {
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    return sanitizeUpstreamHeaders(JSON.parse(value));
  } catch {
    return {};
  }
}

function reconstructRadioM3u(
  stations: RadioStationExportRow[],
  streams: RadioStreamExportRow[],
): string {
  const streamsByStation = new Map<string, RadioStreamExportRow[]>();
  for (const stream of streams) {
    const list = streamsByStation.get(stream.station_id) ?? [];
    list.push(stream);
    streamsByStation.set(stream.station_id, list);
  }
  for (const list of streamsByStation.values()) {
    list.sort((left, right) => Number(left.line_index) - Number(right.line_index));
  }

  const lines: string[] = ["#EXTM3U"];
  for (const station of [...stations].sort(
    (left, right) => Number(left.channel_index) - Number(right.channel_index),
  )) {
    const title = m3uTitle(station.title) || m3uTitle(station.source_item_id) || "未命名电台";
    const genres = parseStringArrayJson(station.genres_json);
    const languages = parseStringArrayJson(station.languages_json);
    const groupTitle = genres[0] ?? "";
    const stationAttrs = [`tvg-id="${m3uAttr(station.source_item_id)}"`, `tvg-name="${m3uAttr(title)}"`];
    if (station.artwork) stationAttrs.push(`tvg-logo="${m3uAttr(station.artwork)}"`);
    if (groupTitle) stationAttrs.push(`group-title="${m3uAttr(groupTitle)}"`);
    if (station.country_code) stationAttrs.push(`tvg-country="${m3uAttr(station.country_code)}"`);
    if (station.country_name) stationAttrs.push(`tvg-country-name="${m3uAttr(station.country_name)}"`);
    if (station.region) stationAttrs.push(`tvg-region="${m3uAttr(station.region)}"`);
    if (station.city) stationAttrs.push(`tvg-city="${m3uAttr(station.city)}"`);
    if (station.frequency) stationAttrs.push(`tvg-frequency="${m3uAttr(station.frequency)}"`);
    if (station.homepage) stationAttrs.push(`tvg-homepage="${m3uAttr(station.homepage)}"`);
    if (station.description) stationAttrs.push(`tvg-description="${m3uAttr(station.description)}"`);
    if (languages.length > 0) stationAttrs.push(`tvg-language="${m3uAttr(languages.join(','))}"`);
    if (genres.length > 0) stationAttrs.push(`tvg-genre="${m3uAttr(genres.join(','))}"`);

    const stationStreams = streamsByStation.get(station.station_id) ?? [];
    if (stationStreams.length === 0) {
      lines.push(`#EXTINF:-1 ${stationAttrs.join(" ")},${title}`);
      continue;
    }
    for (const stream of stationStreams) {
      const extinfAttrs = [...stationAttrs];
      if (stream.codec) extinfAttrs.push(`tvg-codec="${m3uAttr(stream.codec)}"`);
      if (stream.bitrate_kbps !== null && Number(stream.bitrate_kbps) > 0) {
        extinfAttrs.push(`tvg-bitrate="${Number(stream.bitrate_kbps)}"`);
      }
      lines.push(`#EXTINF:-1 ${extinfAttrs.join(" ")},${title}`);
      const headers = parseHeadersJson(stream.headers_json);
      // Emit every allowlisted upstream request header so a radio source
      // round-trips across A/B without losing anti-hotlink configuration.
      const vlcHeaders: Array<[string, string]> = [
        ["user-agent", "http-user-agent"],
        ["referer", "http-referrer"],
        ["origin", "http-origin"],
        ["accept", "http-accept"],
        ["accept-language", "http-accept-language"],
      ];
      for (const [name, option] of vlcHeaders) {
        const value = headers[name];
        if (!value) continue;
        const safeValue = String(value).replace(/[\r\n]+/g, " ").trim();
        if (safeValue) lines.push(`#EXTVLCOPT:${option}=${safeValue}`);
      }
      if (stream.url) lines.push(stream.url);
    }
  }
  return lines.join("\n");
}

async function reconstructRadioVersionContent(
  env: Env,
  versionId: string,
): Promise<string> {
  const stationResult = await env.DB.prepare(
    `SELECT station_id, source_item_id, channel_index, title, country_code,
            country_name, region, city, languages_json, genres_json,
            frequency, homepage, artwork, description
     FROM radio_stations
     WHERE version_id = ?
     ORDER BY channel_index ASC, station_id ASC`,
  )
    .bind(versionId)
    .all<RadioStationExportRow>();
  const streamResult = await env.DB.prepare(
    `SELECT station_id, line_index, url, headers_json, codec, bitrate_kbps
     FROM radio_streams
     WHERE version_id = ?
     ORDER BY station_id ASC, line_index ASC`,
  )
    .bind(versionId)
    .all<RadioStreamExportRow>();
  return reconstructRadioM3u(stationResult.results ?? [], streamResult.results ?? []);
}

async function exportLiveItems(env: Env): Promise<SourceConfigItem[]> {
  const result = await env.DB.prepare(
    `SELECT s.id, s.name, s.input_kind, s.remote_url, s.enabled, s.priority,
            v.format, v.sha256 AS version_sha256,
            v.channel_count, v.url_count, c.content
     FROM sources s
     JOIN source_versions v ON v.id = s.active_version_id AND v.source_id = s.id
     JOIN source_contents c ON c.version_id = v.id
     WHERE s.type = 'live'
       AND s.input_kind <> 'builtin'
       AND s.id <> 'src_default'
       AND s.id NOT LIKE 'builtin:%'
     ORDER BY s.priority ASC, s.created_at ASC, s.id ASC`,
  ).all<LiveExportRow>();
  const items: SourceConfigItem[] = [];
  for (const row of result.results ?? []) {
    const inputKind = normalizeInputKind(row.input_kind);
    const format = normalizeFormat(row.format);
    if (!inputKind || !format || typeof row.content !== "string") continue;
    items.push({
      type: "live",
      name: row.name,
      inputKind,
      remoteUrl: inputKind === "url" ? row.remote_url : null,
      priority: Number(row.priority) || 0,
      enabled: Number(row.enabled) === 1,
      format,
      versionSha256: String(row.version_sha256).toLowerCase(),
      content: row.content,
      contentSha256: await sha256Hex(row.content),
      counts: {
        channelCount: Number(row.channel_count) || 0,
        urlCount: Number(row.url_count) || 0,
      },
    });
  }
  return items;
}

async function exportRadioItems(env: Env): Promise<SourceConfigItem[]> {
  const result = await env.DB.prepare(
    `SELECT s.id, s.name, s.input_kind, s.remote_url, s.enabled, s.priority,
            v.id AS version_id, v.format, v.sha256 AS version_sha256,
            v.station_count, v.stream_count
     FROM radio_sources s
     JOIN radio_versions v ON v.id = s.active_version_id AND v.source_id = s.id
     WHERE s.input_kind <> 'builtin'
       AND s.id NOT LIKE 'builtin:%'
     ORDER BY s.priority ASC, s.created_at ASC, s.id ASC`,
  ).all<RadioExportRow>();
  const items: SourceConfigItem[] = [];
  for (const row of result.results ?? []) {
    const inputKind = normalizeInputKind(row.input_kind);
    if (!inputKind) continue;
    const content = await reconstructRadioVersionContent(env, row.version_id);
    items.push({
      type: "radio",
      name: row.name,
      inputKind,
      remoteUrl: inputKind === "url" ? row.remote_url : null,
      priority: Number(row.priority) || 0,
      enabled: Number(row.enabled) === 1,
      format: "m3u",
      versionSha256: String(row.version_sha256).toLowerCase(),
      content,
      contentSha256: await sha256Hex(content),
      counts: {
        stationCount: Number(row.station_count) || 0,
        streamCount: Number(row.stream_count) || 0,
      },
    });
  }
  return items;
}

/** Build the portable, cross-environment export package. */
export async function exportSourceConfig(
  env: Env,
  type?: SourceConfigType,
): Promise<SourceConfigPackage> {
  try {
    const [liveItems, radioItems] = await Promise.all([
      type === "radio" ? Promise.resolve([]) : exportLiveItems(env),
      type === "live" ? Promise.resolve([]) : exportRadioItems(env),
    ]);
    return {
      format: SOURCE_CONFIG_FORMAT,
      version: SOURCE_CONFIG_VERSION,
      exportedAt: new Date().toISOString(),
      items: [...liveItems, ...radioItems],
    };
  } catch (error) {
    throw safeSourceConfigError(error, "配置导出失败，请稍后重试", "source_config_export_failed");
  }
}

async function loadActiveExistingSources(env: Env): Promise<ExistingSourceInternal[]> {
  const [liveResult, radioResult] = await Promise.all([
    env.DB.prepare(
      `SELECT s.id, s.name, s.input_kind, s.enabled, s.priority,
              v.id AS version_id, v.sha256 AS version_sha256
       FROM sources s
       JOIN source_versions v ON v.id = s.active_version_id AND v.source_id = s.id
       WHERE s.type = 'live'`,
    ).all<ExistingLiveRow>(),
    env.DB.prepare(
      `SELECT s.id, s.name, s.input_kind, s.enabled, s.priority,
              v.id AS version_id, v.sha256 AS version_sha256
       FROM radio_sources s
       JOIN radio_versions v ON v.id = s.active_version_id AND v.source_id = s.id`,
    ).all<ExistingRadioRow>(),
  ]);
  return [
    ...(liveResult.results ?? []).map((row) => ({
      id: row.id,
      type: "live" as const,
      name: row.name,
      versionId: row.version_id,
      versionSha256: String(row.version_sha256).toLowerCase(),
      enabled: Number(row.enabled) === 1,
      priority: Number(row.priority) || 0,
      builtin:
        row.input_kind === "builtin" || row.id === "src_default" || row.id.startsWith("builtin:"),
    })),
    ...(radioResult.results ?? []).map((row) => ({
      id: row.id,
      type: "radio" as const,
      name: row.name,
      versionId: row.version_id,
      versionSha256: String(row.version_sha256).toLowerCase(),
      enabled: Number(row.enabled) === 1,
      priority: Number(row.priority) || 0,
      builtin: row.input_kind === "builtin" || row.id.startsWith("builtin:"),
    })),
  ];
}

function existingPreview(existing: ExistingSourceInternal): SourceConfigPreviewExisting {
  return {
    id: existing.id,
    name: safeSourceConfigDisplayName(existing.name),
    versionSha256: existing.versionSha256,
    enabled: existing.enabled,
    priority: existing.priority,
    builtin: existing.builtin,
  };
}

async function existingContentSha256(
  env: Env,
  existing: ExistingSourceInternal,
): Promise<string | null> {
  if (existing.type === "live") {
    const row = await env.DB.prepare(
      "SELECT content FROM source_contents WHERE version_id = ? LIMIT 1",
    )
      .bind(existing.versionId)
      .first<{ content: string }>();
    return row && typeof row.content === "string" ? sha256Hex(row.content) : null;
  }
  const content = await reconstructRadioVersionContent(env, existing.versionId);
  return sha256Hex(content);
}

async function buildPreviewPlan(
  env: Env,
  pkg: ValidatedSourceConfigPackage,
): Promise<PreviewPlan> {
  const existingSources = await loadActiveExistingSources(env);
  const nameOccurrences = new Map<string, number>();
  for (const item of pkg.items) {
    nameOccurrences.set(item.name, (nameOccurrences.get(item.name) ?? 0) + 1);
  }

  const items: SourceConfigPreviewItem[] = [];
  const targetIds: Array<string | null> = [];
  const summary: SourceConfigSummary = {
    total: pkg.items.length,
    create: 0,
    update: 0,
    unchanged: 0,
    conflict: 0,
  };

  for (const item of pkg.items) {
    const nameMatches = existingSources.filter((source) => source.name.trim() === item.name);
    const sameType = nameMatches.filter((source) => source.type === item.type);
    const differentType = nameMatches.filter((source) => source.type !== item.type);
    const firstExisting = sameType[0] ?? differentType[0] ?? null;
    const warnings = [...item.warnings];
    let action: SourceConfigAction;
    let reason: string;
    let targetId: string | null = null;

    if ((nameOccurrences.get(item.name) ?? 0) > 1) {
      action = "conflict";
      reason = "duplicate_package_name";
    } else if (differentType.length > 0) {
      action = "conflict";
      reason = "existing_type_mismatch";
    } else if (sameType.some((source) => source.builtin)) {
      action = "conflict";
      reason = "existing_builtin_source";
    } else if (sameType.length > 1) {
      action = "conflict";
      reason = "existing_name_ambiguous";
    } else if (sameType.length === 1) {
      const existing = sameType[0];
      targetId = existing.id;
      if (existing.versionSha256 === item.versionSha256) {
        action = "unchanged";
        reason = "version_sha256_match";
      } else {
        const currentContentSha = await existingContentSha256(env, existing);
        if (currentContentSha === item.contentSha256) {
          action = "unchanged";
          reason = "content_sha256_match";
        } else {
          action = "update";
          reason = "content_changed";
        }
      }
    } else {
      action = "create";
      reason = "new_source";
    }

    const counts: SourceConfigPreviewCounts = { ...item.counts };
    if (item.type === "live") {
      const incremental = await analyzeLivePlaylist(env, item.parsed, {
        excludeSourceId: sameType.length === 1 ? sameType[0].id : undefined,
      });
      counts.baselineSourceCount = incremental.baselineSourceCount;
      counts.uniqueUrlCount = incremental.uniqueUrlCount;
      counts.matchedChannelCount = incremental.matchedChannelCount;
      counts.newChannelCount = incremental.newChannelCount;
      counts.newUniqueUrlCount = incremental.newUniqueUrlCount;
      counts.existingDuplicateUrlCount = incremental.existingDuplicateUrlCount;
      counts.internalDuplicateUrlCount = incremental.internalDuplicateUrlCount;
      counts.resourceDuplicateRate = incremental.resourceDuplicateRate;
      if (incremental.highDuplication) {
        warnings.push("目标目录重复率较高");
      }
    }

    summary[action] += 1;
    items.push({
      index: item.index,
      type: item.type,
      name: safeSourceConfigDisplayName(item.name),
      inputKind: item.inputKind,
      format: item.format,
      counts,
      remoteUrlIncluded: Boolean(item.remoteUrl),
      action,
      existing: firstExisting ? existingPreview(firstExisting) : null,
      reason,
      warnings,
    });
    targetIds.push(targetId);
  }

  return { preview: { summary, items }, targetIds };
}

/** Preview what importing a package would do without writing any rows. */
export async function previewSourceConfigImport(
  env: Env,
  packageInput: unknown,
): Promise<SourceConfigPreviewResult> {
  try {
    const validated = await validateSourceConfigPackage(packageInput);
    const plan = await buildPreviewPlan(env, validated);
    return plan.preview;
  } catch (error) {
    throw safeSourceConfigError(error, "配置预览失败，请稍后重试", "source_config_preview_failed");
  }
}

function auditTypeSummary(
  items: SourceConfigPreviewItem[],
  type: SourceConfigType,
): SourceConfigSummary {
  const summary: SourceConfigSummary = {
    total: 0,
    create: 0,
    update: 0,
    unchanged: 0,
    conflict: 0,
  };
  for (const item of items) {
    if (item.type !== type) continue;
    summary.total += 1;
    summary[item.action] += 1;
  }
  return summary;
}

/**
 * Revalidate and apply a package. Creates never become default; updates only
 * add a new content version and leave the target source's metadata/default
 * state and user data untouched.
 */
export async function importSourceConfig(
  env: Env,
  packageInput: unknown,
  options: SourceConfigImportOptions,
): Promise<SourceConfigPreviewResult> {
  try {
    const validated = await validateSourceConfigPackage(packageInput);
    const plan = await buildPreviewPlan(env, validated);

    for (const item of validated.items) {
      const outcome = plan.preview.items[item.index];
      if (!outcome || (outcome.action !== "create" && outcome.action !== "update")) continue;
      const targetId = plan.targetIds[item.index];

      if (outcome.action === "create") {
        if (item.type === "live") {
          await createSourceWithVersion(env, {
            name: item.name,
            inputKind: item.inputKind,
            remoteUrl: item.remoteUrl,
            content: item.content,
            parsed: item.parsed,
            enabled: item.enabled,
            priority: item.priority,
            isDefault: false,
            createdBy: options.actorId,
          });
        } else {
          await createRadioSourceFromContent(env, {
            name: item.name,
            inputKind: item.inputKind,
            remoteUrl: item.remoteUrl,
            content: item.content,
            enabled: item.enabled,
            priority: item.priority,
            createdBy: options.actorId,
          });
        }
        continue;
      }

      if (!targetId) {
        throw new HttpError(409, "source_config_target_missing", "目标来源已变化，请重新预览");
      }
      if (item.type === "live") {
        await saveSourceVersion(env, {
          sourceId: targetId,
          content: item.content,
          parsed: item.parsed,
          createdBy: options.actorId,
        });
      } else {
        await saveRadioSourceContentVersion(env, targetId, {
          content: item.content,
          createdBy: options.actorId,
        });
      }
    }

    const auditDetail = {
      summary: { ...plan.preview.summary },
      types: {
        live: auditTypeSummary(plan.preview.items, "live"),
        radio: auditTypeSummary(plan.preview.items, "radio"),
      },
    };
    await writeAudit(
      env,
      options.actorId,
      "source_config.import",
      "source_config",
      null,
      auditDetail,
    );
    return plan.preview;
  } catch (error) {
    throw safeSourceConfigError(error, "配置导入失败，请稍后重试", "source_config_import_failed");
  }
}
