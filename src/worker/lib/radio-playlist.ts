import { HttpError } from "./http";
import { inferLineKind, normalizePlaylistText } from "./playlist";
import { validateSourceUrl } from "./safe-fetch";

/** Hard limits for radio playlist imports. */
export const MAX_RADIO_PLAYLIST_BYTES = 1024 * 1024; // 1 MiB
export const MAX_RADIO_STATIONS = 2000;
export const MAX_RADIO_STREAMS = 5000;

const MAX_WARNINGS = 50;
const DEFAULT_STATION_TITLE = "未命名电台";

export type RadioPlaylistFormat = "m3u" | "txt";
export type RadioStreamProtocol = "hls" | "progressive" | "unknown";

export interface RadioPlaylistStream {
  url: string;
  headers: Record<string, string>;
  protocol: RadioStreamProtocol;
  codec?: string;
  bitrateKbps?: number;
}

export interface RadioPlaylistStation {
  sourceItemId: string;
  title: string;
  groupName: string;
  artwork: string;
  countryCode?: string;
  genres?: string[];
  streams: RadioPlaylistStream[];
}

export interface ParsedRadioPlaylist {
  format: RadioPlaylistFormat;
  stations: RadioPlaylistStation[];
  streamCount: number;
  duplicateCount: number;
  warnings: string[];
}

export interface ParseRadioPlaylistOptions {
  nameHint?: string;
}

function addWarning(warnings: string[], message: string): void {
  if (warnings.length < MAX_WARNINGS) {
    warnings.push(message);
  } else if (warnings.length === MAX_WARNINGS) {
    warnings.push("警告过多，其余警告已省略");
  }
}

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

/** Stable 128-bit non-cryptographic fingerprint used only for public opaque IDs. */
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

function normalizeStreamUrl(raw: string): string {
  const validated = validateSourceUrl(raw.trim());
  // Fragments are never sent upstream and should not create a duplicate line.
  validated.hash = "";
  return validated.href;
}

function inferProtocol(url: string): RadioStreamProtocol {
  return inferLineKind(url);
}

function parseExtinf(line: string): { attrs: Record<string, string>; title: string } {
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
  const rawTitle = separator >= 0 ? line.slice(separator + 1) : "";
  const attrs: Record<string, string> = {};
  const attrSource = before.replace(/^#EXTINF\s*:?/i, "");
  const attrRe = /([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrSource)) !== null) {
    attrs[match[1].toLowerCase()] = stripWrappingQuotes(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return { attrs, title: stripWrappingQuotes(rawTitle) };
}

function parseVlcOption(line: string): [string, string] | null {
  const body = line.replace(/^#EXTVLCOPT\s*:/i, "").trim();
  const equals = body.indexOf("=");
  if (equals <= 0) return null;
  const key = body.slice(0, equals).trim().toLowerCase();
  const value = stripWrappingQuotes(body.slice(equals + 1).trim())
    .replace(/[\r\n]+/g, " ")
    .slice(0, 4096);
  if (!value) return null;
  if (key === "user-agent" || key === "http-user-agent") return ["user-agent", value];
  if (
    key === "referer" ||
    key === "referrer" ||
    key === "http-referer" ||
    key === "http-referrer"
  ) {
    return ["referer", value];
  }
  // Allowlisted upstream request headers that have no standard #EXTVLCOPT
  // name still round-trip through our own portable M3U export/import.
  if (key === "origin" || key === "http-origin") return ["origin", value];
  if (key === "accept" || key === "http-accept") return ["accept", value];
  if (key === "accept-language" || key === "http-accept-language") {
    return ["accept-language", value];
  }
  return null;
}

function parseOptionalStringList(attrs: Record<string, string>, keys: string[]): string[] | undefined {
  let raw = "";
  for (const key of keys) {
    if (attrs[key]) {
      raw = attrs[key];
      break;
    }
  }
  if (!raw) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[;,|]/)) {
    const item = part.trim();
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.length ? out : undefined;
}

function parseOptionalBitrate(attrs: Record<string, string>): number | undefined {
  for (const key of ["bitrate-kbps", "bitrate", "tvg-bitrate"]) {
    const raw = attrs[key];
    if (!raw) continue;
    const match = /(\d{1,5})/.exec(raw);
    if (!match) continue;
    const value = Number(match[1]);
    if (Number.isInteger(value) && value > 0 && value <= 10_000) return value;
  }
  return undefined;
}

function parseOptionalCodec(attrs: Record<string, string>): string | undefined {
  for (const key of ["tvg-codec", "audio-codec", "codec"]) {
    const value = attrs[key];
    if (value) return value.slice(0, 64);
  }
  return undefined;
}

function mergeGenreLists(target: string[] | undefined, incoming: string[] | undefined): string[] | undefined {
  if (!incoming?.length) return target;
  const out = [...(target ?? [])];
  const seen = new Set(out.map((item) => item.toLowerCase()));
  for (const item of incoming) {
    const key = item.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.length ? out : undefined;
}

function detectFormat(normalized: string, nameHint?: string): RadioPlaylistFormat {
  let hasTxtPair = false;
  for (const raw of normalized.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#EXTINF(?::|\s|$)/i.test(line) || /^#EXTM3U(?:\s|$)/i.test(line)) return "m3u";
    if (line.toLowerCase().includes("#genre#")) return "txt";
    if (!line.startsWith("#") && !line.startsWith("//")) {
      const split = splitFirstCommaOutsideQuotes(line);
      if (split && (looksLikeHttpUrl(split[0]) || looksLikeHttpUrl(split[1]))) {
        hasTxtPair = true;
      }
    }
  }
  if (hasTxtPair) return "txt";
  const hint = (nameHint ?? "").toLowerCase().split(/[?#]/)[0].trim();
  if (hint.endsWith(".m3u") || hint.endsWith(".m3u8")) return "m3u";
  return "txt";
}

interface MutableStation {
  sourceItemId: string;
  title: string;
  groupName: string;
  artwork: string;
  countryCode?: string;
  genres?: string[];
  streams: RadioPlaylistStream[];
}

interface PendingM3uEntry {
  lineNo: number;
  tvgId: string | null;
  title: string;
  groupName: string;
  artwork: string;
  countryCode?: string;
  genres?: string[];
  headers: Record<string, string>;
  codec?: string;
  bitrateKbps?: number;
  station: MutableStation | null;
  sawUrl: boolean;
  sawUniqueUrl: boolean;
}

function parseM3u(
  normalized: string,
  fallbackTitle: string,
  warnings: string[],
): ParsedRadioPlaylist {
  const stations: MutableStation[] = [];
  const stationsByTvgId = new Map<string, MutableStation>();
  const usedSourceItemIds = new Set<string>();
  const autoOccurrences = new Map<string, number>();
  const seenUrls = new Set<string>();
  let streamCount = 0;
  let duplicateCount = 0;
  let pending: PendingM3uEntry | null = null;
  let carriedHeaders: Record<string, string> = {};

  const allocateAutoId = (title: string): string => {
    const key = title.trim().toLowerCase() || "untitled";
    const occurrence = autoOccurrences.get(key) ?? 0;
    autoOccurrences.set(key, occurrence + 1);
    const base = `auto_${stableHash(JSON.stringify(["radio:auto:v1", key, occurrence]))}`;
    let candidate = base;
    let suffix = 2;
    while (usedSourceItemIds.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    usedSourceItemIds.add(candidate);
    return candidate;
  };

  const createStation = (entry: PendingM3uEntry): MutableStation => {
    if (entry.tvgId) {
      const existing = stationsByTvgId.get(entry.tvgId);
      if (existing) {
        if (!existing.title && entry.title) existing.title = entry.title;
        if (!existing.groupName && entry.groupName) existing.groupName = entry.groupName;
        if (!existing.artwork && entry.artwork) existing.artwork = entry.artwork;
        if (!existing.countryCode && entry.countryCode) existing.countryCode = entry.countryCode;
        existing.genres = mergeGenreLists(existing.genres, entry.genres);
        return existing;
      }
    }
    if (stations.length >= MAX_RADIO_STATIONS) {
      throw new HttpError(422, "too_many_radio_stations", "电台数量超过 2000 个限制");
    }
    let sourceItemId: string;
    if (entry.tvgId) {
      if (entry.tvgId.length > 512 || entry.tvgId.includes("\u0000")) {
        throw new HttpError(422, "invalid_radio_station", "电台 tvg-id 超出长度限制");
      }
      if (usedSourceItemIds.has(entry.tvgId)) {
        throw new HttpError(422, "invalid_radio_station", "电台 tvg-id 存在冲突");
      }
      sourceItemId = entry.tvgId;
      usedSourceItemIds.add(sourceItemId);
    } else {
      sourceItemId = allocateAutoId(entry.title);
    }
    const station: MutableStation = {
      sourceItemId,
      title: entry.title,
      groupName: entry.groupName,
      artwork: entry.artwork,
      ...(entry.countryCode ? { countryCode: entry.countryCode } : {}),
      ...(entry.genres?.length ? { genres: [...entry.genres] } : {}),
      streams: [],
    };
    stations.push(station);
    if (entry.tvgId) stationsByTvgId.set(entry.tvgId, station);
    return station;
  };

  const appendUrl = (entry: PendingM3uEntry, rawUrl: string): void => {
    const normalizedUrl = normalizeStreamUrl(rawUrl);
    entry.sawUrl = true;
    if (seenUrls.has(normalizedUrl)) {
      duplicateCount += 1;
      return;
    }
    if (streamCount >= MAX_RADIO_STREAMS) {
      throw new HttpError(422, "too_many_radio_streams", "电台线路数量超过 5000 条限制");
    }
    const station = entry.station ?? createStation(entry);
    entry.station = station;
    const stream: RadioPlaylistStream = {
      url: normalizedUrl,
      headers: { ...entry.headers },
      protocol: inferProtocol(normalizedUrl),
      ...(entry.codec ? { codec: entry.codec } : {}),
      ...(entry.bitrateKbps ? { bitrateKbps: entry.bitrateKbps } : {}),
    };
    station.streams.push(stream);
    seenUrls.add(normalizedUrl);
    streamCount += 1;
    entry.sawUniqueUrl = true;
  };

  const finishPending = (): void => {
    if (!pending) return;
    if (!pending.sawUrl) {
      addWarning(warnings, `第 ${pending.lineNo} 行的电台条目缺少线路地址，已忽略`);
    }
    pending = null;
  };

  const startPending = (lineNo: number, attrs: Record<string, string>, rawTitle: string): PendingM3uEntry => {
    const tvgId = cleanText(attrs["tvg-id"]) || null;
    const tvgName = cleanText(attrs["tvg-name"]);
    const title =
      cleanText(rawTitle) ||
      tvgName ||
      fallbackTitle ||
      tvgId ||
      DEFAULT_STATION_TITLE;
    const groupName = cleanText(attrs["group-title"]);
    const artwork = cleanText(attrs["tvg-logo"]);
    const countryCode =
      cleanText(attrs["tvg-country"]) ||
      cleanText(attrs["country-code"]) ||
      cleanText(attrs["country"]);
    const genres = parseOptionalStringList(attrs, ["tvg-genre", "genres", "genre"]);
    const entry: PendingM3uEntry = {
      lineNo,
      tvgId,
      title: title || DEFAULT_STATION_TITLE,
      groupName,
      artwork,
      ...(countryCode ? { countryCode } : {}),
      ...(genres ? { genres } : {}),
      headers: { ...carriedHeaders },
      codec: parseOptionalCodec(attrs),
      bitrateKbps: parseOptionalBitrate(attrs),
      station: null,
      sawUrl: false,
      sawUniqueUrl: false,
    };
    carriedHeaders = {};
    return entry;
  };

  const rows = normalized.split("\n");
  for (let index = 0; index < rows.length; index += 1) {
    const line = rows[index].trim();
    if (!line) continue;
    const lineNo = index + 1;

    if (/^#EXTINF(?::|\s|$)/i.test(line)) {
      finishPending();
      const { attrs, title } = parseExtinf(line);
      pending = startPending(lineNo, attrs, title);
      continue;
    }
    if (/^#EXTM3U(?:\s|$)/i.test(line)) continue;
    if (/^#EXTVLCOPT\s*:/i.test(line)) {
      const option = parseVlcOption(line);
      if (!option) continue;
      const [name, value] = option;
      if (pending) {
        pending.headers[name] = value;
      } else {
        carriedHeaders[name] = value;
      }
      continue;
    }
    if (line.startsWith("#")) continue;

    if (pending) {
      appendUrl(pending, line);
      continue;
    }

    // A bare URL in an M3U file is still a valid single-line station.
    const implicit = startPending(lineNo, {}, fallbackTitle);
    appendUrl(implicit, line);
  }
  finishPending();

  if (stations.length === 0) {
    throw new HttpError(422, "empty_playlist", "电台源中没有可用电台");
  }
  return {
    format: "m3u",
    stations: stations.map((station) => ({
      sourceItemId: station.sourceItemId,
      title: station.title,
      groupName: station.groupName,
      artwork: station.artwork,
      ...(station.countryCode ? { countryCode: station.countryCode } : {}),
      ...(station.genres?.length ? { genres: [...station.genres] } : {}),
      streams: station.streams.map((stream) => ({
        url: stream.url,
        headers: { ...stream.headers },
        protocol: stream.protocol,
        ...(stream.codec ? { codec: stream.codec } : {}),
        ...(stream.bitrateKbps ? { bitrateKbps: stream.bitrateKbps } : {}),
      })),
    })),
    streamCount,
    duplicateCount,
    warnings,
  };
}

function splitFirstCommaOutsideQuotes(value: string): [string, string] | null {
  let quote: string | null = null;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ",") {
      return [value.slice(0, index), value.slice(index + 1)];
    }
  }
  return null;
}

function hasUrlScheme(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value.trim());
}

function looksLikeHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

function parseTxt(
  normalized: string,
  fallbackTitle: string,
  warnings: string[],
): ParsedRadioPlaylist {
  const stations: RadioPlaylistStation[] = [];
  const seenUrls = new Set<string>();
  const usedSourceItemIds = new Set<string>();
  const autoOccurrences = new Map<string, number>();
  let streamCount = 0;
  let duplicateCount = 0;
  let groupName = "";

  const allocateAutoId = (title: string): string => {
    const key = title.trim().toLowerCase() || "untitled";
    const occurrence = autoOccurrences.get(key) ?? 0;
    autoOccurrences.set(key, occurrence + 1);
    const base = `auto_${stableHash(JSON.stringify(["radio:auto:v1", key, occurrence]))}`;
    let candidate = base;
    let suffix = 2;
    while (usedSourceItemIds.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    usedSourceItemIds.add(candidate);
    return candidate;
  };

  const rows = normalized.split("\n");
  for (let index = 0; index < rows.length; index += 1) {
    const line = rows[index].trim();
    if (!line) continue;
    const lineNo = index + 1;

    if (line.toLowerCase().includes("#genre#")) {
      const marker = line.search(/#genre#/i);
      groupName = stripWrappingQuotes(line.slice(0, marker).trim());
      if (!groupName) groupName = "";
      continue;
    }
    if (line.startsWith("#") || line.startsWith("//")) continue;

    let title = fallbackTitle;
    let rawUrl = line;
    const split = splitFirstCommaOutsideQuotes(line);
    if (split) {
      const left = stripWrappingQuotes(split[0]);
      const right = stripWrappingQuotes(split[1]);
      if (looksLikeHttpUrl(left)) {
        rawUrl = left;
        title = right || fallbackTitle;
      } else if (looksLikeHttpUrl(right)) {
        rawUrl = right;
        title = left || fallbackTitle;
      } else if (hasUrlScheme(left)) {
        rawUrl = left;
        title = right || fallbackTitle;
      } else if (hasUrlScheme(right)) {
        rawUrl = right;
        title = left || fallbackTitle;
      } else {
        // Treat the second field as the URL candidate so invalid/non-HTTP
        // values are rejected by the shared validator rather than silently stored.
        rawUrl = right || left;
        title = left || fallbackTitle;
      }
    } else {
      rawUrl = stripWrappingQuotes(line);
    }

    const normalizedUrl = normalizeStreamUrl(rawUrl);
    if (seenUrls.has(normalizedUrl)) {
      duplicateCount += 1;
      continue;
    }
    if (streamCount >= MAX_RADIO_STREAMS) {
      throw new HttpError(422, "too_many_radio_streams", "电台线路数量超过 5000 条限制");
    }
    if (stations.length >= MAX_RADIO_STATIONS) {
      throw new HttpError(422, "too_many_radio_stations", "电台数量超过 2000 个限制");
    }

    const stationTitle = cleanText(title) || fallbackTitle || DEFAULT_STATION_TITLE;
    stations.push({
      sourceItemId: allocateAutoId(stationTitle),
      title: stationTitle,
      groupName,
      artwork: "",
      streams: [
        {
          url: normalizedUrl,
          headers: {},
          protocol: inferProtocol(normalizedUrl),
        },
      ],
    });
    seenUrls.add(normalizedUrl);
    streamCount += 1;
  }

  if (stations.length === 0) {
    throw new HttpError(422, "empty_playlist", "电台源中没有可用电台");
  }
  return {
    format: "txt",
    stations,
    streamCount,
    duplicateCount,
    warnings,
  };
}

/**
 * Parse and strictly validate an M3U or TXT radio playlist. All candidate
 * stream URLs go through validateSourceUrl synchronously; credentials,
 * private/reserved addresses and non-HTTP(S) protocols reject the input.
 */
export function parseRadioPlaylist(
  text: string,
  options: ParseRadioPlaylistOptions = {},
): ParsedRadioPlaylist {
  const normalized = normalizePlaylistText(text);
  const nameHint = cleanText(options.nameHint);
  const fallbackTitle = nameHint || DEFAULT_STATION_TITLE;
  const format = detectFormat(normalized, nameHint || undefined);
  const warnings: string[] = [];
  return format === "m3u"
    ? parseM3u(normalized, fallbackTitle, warnings)
    : parseTxt(normalized, fallbackTitle, warnings);
}
