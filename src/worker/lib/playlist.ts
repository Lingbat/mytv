import type { ChannelLine, ParsedChannel, ParsedPlaylist } from "../types";
import { HttpError } from "./http";

/** Hard limits for v1 playlist imports. */
export const MAX_PLAYLIST_BYTES = 1024 * 1024; // 1 MiB
export const MAX_PLAYLIST_CHANNELS = 10_000;
export const MAX_PLAYLIST_LINES = 20;
const MAX_WARNINGS = 50;

const PROGRESSIVE_EXTENSIONS = new Set([
  "mp4",
  "m4v",
  "webm",
  "flv",
  "ts",
  "m2ts",
  "mts",
  "mpg",
  "mpeg",
  "mov",
  "mkv",
  "avi",
  "ogv",
  "3gp",
  "3g2",
  "f4v",
  "mp3",
  "aac",
  "m4a",
  "ogg",
  "oga",
  "wav",
  "wma",
  "wmv",
  "asf",
]);

type LineKind = "hls" | "progressive" | "unknown";

function addWarning(warnings: string[], message: string): void {
  if (warnings.length < MAX_WARNINGS) {
    warnings.push(message);
  } else if (warnings.length === MAX_WARNINGS) {
    warnings.push("警告过多，其余警告已省略");
  }
}

function stripWrappingQuotes(value: string): string {
  const v = value.trim();
  if (v.length >= 2) {
    const first = v[0];
    const last = v[v.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return v.slice(1, -1).trim();
    }
  }
  return v;
}

/**
 * Validate and normalize raw playlist text. Shared by preview, import,
 * refresh and content replacement. Throws HttpError with a readable Chinese
 * message so the route layer can turn it into a 4xx JSON response.
 */
export function normalizePlaylistText(text: unknown): string {
  if (typeof text !== "string") {
    throw new HttpError(422, "invalid_playlist", "直播源内容必须是文本");
  }
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > MAX_PLAYLIST_BYTES) {
    throw new HttpError(413, "playlist_too_large", "直播源内容超过 1 MiB 限制");
  }
  const normalized = text.replace(/^(?:\uFEFF)+/, "").replace(/\r\n?/g, "\n");
  if (!normalized.trim()) {
    throw new HttpError(422, "empty_playlist", "直播源内容为空");
  }
  if (normalized.startsWith("PK\u0003\u0004") || normalized.startsWith("\u001f\u008b")) {
    throw new HttpError(422, "invalid_playlist", "直播源内容不是纯文本（检测到压缩包或二进制数据），请解压后粘贴文本");
  }
  let controlChars = 0;
  let replacementChars = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    if (code === 0) {
      throw new HttpError(422, "invalid_playlist", "直播源内容不是纯文本（检测到二进制数据）");
    }
    if (code < 32 && code !== 9 && code !== 10) controlChars += 1;
    if (code === 0xfffd) replacementChars += 1;
  }
  if (controlChars >= 4 && controlChars / normalized.length > 0.005) {
    throw new HttpError(422, "invalid_playlist", "直播源内容不是纯文本（检测到二进制或控制字符）");
  }
  if (replacementChars >= 8 && replacementChars / normalized.length > 0.01) {
    throw new HttpError(422, "invalid_playlist", "直播源内容不是有效的 UTF-8 文本");
  }
  const head = normalized.slice(0, 4096).trimStart().toLowerCase();
  if (
    /^(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<script[\s>]|<div[\s>]|<meta[\s>]|<\?xml)/.test(head) ||
    /<(?:html|body|head|!doctype\s+html)[\s>]/.test(head)
  ) {
    throw new HttpError(422, "invalid_playlist", "获取到的是 HTML 网页而不是直播源，请检查地址或内容");
  }
  return normalized;
}

/** Classify a URL into the advisory playback kind stored with each line. */
export function inferLineKind(url: string): LineKind {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "unknown";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "unknown";
  const path = parsed.pathname.toLowerCase();
  if (path.endsWith(".m3u8")) return "hls";
  const match = /\.([a-z0-9]{2,5})$/.exec(path);
  if (match && PROGRESSIVE_EXTENSIONS.has(match[1])) return "progressive";
  return "unknown";
}

/** Detect the playlist format from content first, then from the file name hint. */
export function detectPlaylistFormat(text: string, fileNameHint?: string): "m3u" | "txt" {
  const normalized = text.replace(/^(?:\uFEFF)+/, "").replace(/\r\n?/g, "\n");
  let hasExtinf = false;
  let hasExtm3u = false;
  let hasGenre = false;
  for (const raw of normalized.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#EXTINF(?::|\s|$)/i.test(line)) {
      hasExtinf = true;
      break;
    }
    if (/^#EXTM3U(?:\s|$)/i.test(line)) hasExtm3u = true;
    if (line.toLowerCase().includes("#genre#")) hasGenre = true;
  }
  if (hasExtinf || hasExtm3u) return "m3u";
  if (hasGenre) return "txt";
  const hint = (fileNameHint || "").toLowerCase().split(/[?#]/)[0].trim();
  if (hint.endsWith(".m3u") || hint.endsWith(".m3u8")) return "m3u";
  return "txt";
}

/**
 * Extract the EXTINF attribute map and the title. The comma separating
 * attributes from the title is the first comma outside quotes; this keeps
 * commas inside quoted attribute values and inside the title intact.
 */
function parseExtinf(line: string): { attrs: Record<string, string>; title: string } {
  let separator = -1;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ",") {
      separator = i;
      break;
    }
  }
  let before = line;
  let rawTitle = "";
  if (separator >= 0) {
    before = line.slice(0, separator);
    rawTitle = line.slice(separator + 1);
  } else {
    // No unquoted comma. Fall back to the last comma only if the line has one
    // (for example an EXTINF whose attributes were left unquoted).
    const lastComma = line.lastIndexOf(",");
    if (lastComma >= 0) {
      before = line.slice(0, lastComma);
      rawTitle = line.slice(lastComma + 1);
    }
  }
  const title = stripWrappingQuotes(rawTitle.trim());
  const attrs: Record<string, string> = {};
  const attrSource = before.replace(/^#EXTINF\s*:/i, "");
  const attrRe = /([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrSource)) !== null) {
    attrs[match[1].toLowerCase()] = (match[2] ?? match[3] ?? match[4] ?? "").trim();
  }
  return { attrs, title };
}

interface PendingChannel {
  sourceGroup: string;
  groupName: string;
  name: string;
  title: string;
  logo: string;
  lines: ChannelLine[];
  hasHttpLine: boolean;
  extinfLineNo: number;
  headers: Record<string, string>;
}

function buildLine(rawUrl: string, headers: Record<string, string>): ChannelLine | null {
  const url = rawUrl.trim();
  if (!url) return null;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) return null;
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  let scheme: string;
  if (parsed) {
    scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  } else {
    scheme = (/^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url)?.[1] ?? "").toLowerCase();
  }
  if (!scheme) return null;
  const isHttp = scheme === "http" || scheme === "https";
  if (isHttp && (!parsed || !parsed.hostname)) return null;
  const line: ChannelLine = { url, kind: isHttp ? inferLineKind(url) : "unknown" };
  const headerKeys = Object.keys(headers);
  if (headerKeys.length > 0) line.headers = { ...headers };
  return line;
}

class ChannelCollector {
  readonly channels: ParsedChannel[] = [];
  readonly warnings: string[] = [];
  private readonly byKey = new Map<string, ParsedChannel>();

  add(candidate: ParsedChannel): void {
    const key = `${candidate.groupName}\u0000${candidate.name}`;
    const existing = this.byKey.get(key);
    if (existing) {
      for (const line of candidate.lines) {
        if (existing.lines.length >= MAX_PLAYLIST_LINES) {
          addWarning(
            this.warnings,
            `频道「${candidate.name}」超出每频道 ${MAX_PLAYLIST_LINES} 条线路限制，多余线路已忽略`,
          );
          break;
        }
        existing.lines.push(line);
      }
      return;
    }
    if (this.channels.length >= MAX_PLAYLIST_CHANNELS) {
      throw new HttpError(
        422,
        "too_many_channels",
        `频道数超过上限 ${MAX_PLAYLIST_CHANNELS}，请拆分直播源后再试`,
      );
    }
    this.byKey.set(key, candidate);
    this.channels.push(candidate);
  }
}

function parseM3u(normalized: string): ParsedPlaylist {
  const collector = new ChannelCollector();
  let current: PendingChannel | null = null;

  const finalize = (): void => {
    if (!current) return;
    const pending = current;
    current = null;
    if (pending.lines.length === 0) {
      addWarning(collector.warnings, `第 ${pending.extinfLineNo} 行的频道没有可用线路，已忽略`);
      return;
    }
    if (!pending.hasHttpLine) {
      addWarning(
        collector.warnings,
        `第 ${pending.extinfLineNo} 行的频道缺少 http/https 线路，已忽略`,
      );
      return;
    }
    collector.add({
      sourceGroup: pending.sourceGroup,
      groupName: pending.groupName,
      name: pending.name,
      title: pending.title,
      logo: pending.logo,
      lines: pending.lines,
    });
  };

  const rows = normalized.split("\n");
  for (let i = 0; i < rows.length; i += 1) {
    const line = rows[i].trim();
    if (!line) continue;
    const lineNo = i + 1;
    if (/^#EXTINF(?::|\s|$)/i.test(line)) {
      finalize();
      const { attrs, title } = parseExtinf(line);
      const tvgName = (attrs["tvg-name"] ?? "").trim();
      const group = (attrs["group-title"] ?? "").trim() || "未知";
      const name = tvgName || title || "未命名频道";
      current = {
        sourceGroup: group,
        groupName: group,
        name,
        title: title || name,
        logo: (attrs["tvg-logo"] ?? "").trim(),
        lines: [],
        hasHttpLine: false,
        extinfLineNo: lineNo,
        headers: {},
      };
      continue;
    }
    if (line.startsWith("#")) {
      const opt = /^#EXTVLCOPT:(.*)$/i.exec(line);
      if (opt && current) {
        const body = opt[1].trim();
        const eq = body.indexOf("=");
        if (eq > 0) {
          const key = body.slice(0, eq).trim().toLowerCase();
          const value = stripWrappingQuotes(body.slice(eq + 1).trim());
          if (value) {
            if (key === "http-user-agent") current.headers["User-Agent"] = value;
            else if (key === "http-referrer") current.headers["Referer"] = value;
          }
        }
      }
      continue;
    }
    if (!current) {
      addWarning(collector.warnings, `第 ${lineNo} 行的链接缺少 #EXTINF 频道信息，已忽略`);
      continue;
    }
    const built = buildLine(line, current.headers);
    if (!built) {
      addWarning(collector.warnings, `第 ${lineNo} 行的链接格式无效，已忽略`);
      continue;
    }
    if (current.lines.length >= MAX_PLAYLIST_LINES) {
      addWarning(
        collector.warnings,
        `第 ${lineNo} 行超出每频道 ${MAX_PLAYLIST_LINES} 条线路限制，已忽略`,
      );
      continue;
    }
    current.lines.push(built);
    if (/^https?:\/\//i.test(built.url)) current.hasHttpLine = true;
  }
  finalize();

  const urlCount = collector.channels.reduce((sum, channel) => sum + channel.lines.length, 0);
  return { format: "m3u", channels: collector.channels, urlCount, warnings: collector.warnings };
}

const HEADER_TITLES = new Set([
  "频道",
  "频道名称",
  "频道名",
  "名称",
  "标题",
  "节目",
  "节目名称",
  "直播源",
  "源名称",
  "name",
  "title",
  "channel",
  "channel name",
  "tvg-name",
  "备注",
  "说明",
  "分组",
  "更新时间",
]);

const PROMO_HINTS = [
  "地址",
  "链接",
  "直播源",
  "更新时间",
  "声明",
  "版权",
  "仅供",
  "请勿",
  "失效",
  "有效期",
  "温馨",
  "提示",
  "ipv6",
  "ipv4",
  "http",
  "https",
  "url",
];

/** Common header / promo rows that are not channels; skip them quietly. */
function looksLikeHeaderOrPromo(title: string, rawLine: string, parts: string[]): boolean {
  const titleLower = title.toLowerCase();
  if (HEADER_TITLES.has(titleLower)) return true;
  // Strong promo markers are skipped even if the row happens to contain a
  // URL (for example "请勿商用,http://...").
  if (/请勿|仅供|版权|更新时间|免责声明|温馨|提示|公告|广告|订阅|关注|有效期|禁止|更多精彩/.test(title)) {
    return true;
  }
  const hasScheme = parts.some((part) => /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(part));
  if (hasScheme) return false;
  const lower = rawLine.toLowerCase();
  if (PROMO_HINTS.some((hint) => lower.includes(hint))) return true;
  if (/^[\s#【\[（(]*(?:注意|提示|说明|声明|更新|温馨|欢迎|公告|广告)/.test(title)) return true;
  return false;
}

function parseTxt(normalized: string): ParsedPlaylist {
  const collector = new ChannelCollector();
  let group = "未知";
  const rows = normalized.split("\n");
  for (let i = 0; i < rows.length; i += 1) {
    const line = rows[i].trim();
    if (!line) continue;
    const lineNo = i + 1;
    if (line.toLowerCase().includes("#genre#")) {
      const idx = line.toLowerCase().indexOf("#genre#");
      let name = line.slice(0, idx).replace(/[,\s]+$/g, "").trim();
      name = stripWrappingQuotes(name);
      group = name || "未知";
      continue;
    }
    if (line.startsWith("#")) continue;
    const comma = line.indexOf(",");
    if (comma < 0) {
      addWarning(collector.warnings, `第 ${lineNo} 行缺少逗号分隔，已忽略`);
      continue;
    }
    const title = stripWrappingQuotes(line.slice(0, comma).trim());
    const parts = line
      .slice(comma + 1)
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (looksLikeHeaderOrPromo(title, line, parts)) continue;
    if (!title) {
      addWarning(collector.warnings, `第 ${lineNo} 行缺少频道名称，已忽略`);
      continue;
    }
    if (parts.length === 0) {
      addWarning(collector.warnings, `第 ${lineNo} 行没有可用链接，已忽略`);
      continue;
    }
    const lines: ChannelLine[] = [];
    let hasHttp = false;
    let lineCapReported = false;
    for (const part of parts) {
      const built = buildLine(part, {});
      if (!built) {
        addWarning(collector.warnings, `第 ${lineNo} 行包含格式无效的链接，已忽略该链接`);
        continue;
      }
      if (lines.length >= MAX_PLAYLIST_LINES) {
        if (!lineCapReported) {
          addWarning(
            collector.warnings,
            `第 ${lineNo} 行超出每频道 ${MAX_PLAYLIST_LINES} 条线路限制，多余线路已忽略`,
          );
          lineCapReported = true;
        }
        break;
      }
      lines.push(built);
      if (/^https?:\/\//i.test(built.url)) hasHttp = true;
    }
    if (lines.length === 0) {
      addWarning(collector.warnings, `第 ${lineNo} 行没有有效的直播线路，已忽略`);
      continue;
    }
    if (!hasHttp) {
      addWarning(collector.warnings, `第 ${lineNo} 行缺少 http/https 线路，已忽略`);
      continue;
    }
    collector.add({
      sourceGroup: group,
      groupName: group,
      name: title,
      title,
      logo: "",
      lines,
    });
  }
  const urlCount = collector.channels.reduce((sum, channel) => sum + channel.lines.length, 0);
  return { format: "txt", channels: collector.channels, urlCount, warnings: collector.warnings };
}

/**
 * Parse an M3U or TXT live playlist. Never returns raw upstream URLs to the
 * browser by itself: callers must use the public DTO helpers in source-store.
 */
export function parsePlaylist(text: string, fileNameHint?: string): ParsedPlaylist {
  const normalized = normalizePlaylistText(text);
  const format = detectPlaylistFormat(normalized, fileNameHint);
  const parsed = format === "m3u" ? parseM3u(normalized) : parseTxt(normalized);
  if (parsed.channels.length === 0) {
    throw new HttpError(
      422,
      "no_channels",
      "直播源中没有找到有效频道，请确认内容是有效的 M3U 或 TXT 直播源",
    );
  }
  return parsed;
}

/** Group counts in first-appearance order. */
export function countGroups(channels: ParsedChannel[]): Array<{ name: string; count: number }> {
  const groups = new Map<string, number>();
  for (const channel of channels) {
    groups.set(channel.groupName, (groups.get(channel.groupName) ?? 0) + 1);
  }
  return [...groups.entries()].map(([name, count]) => ({ name, count }));
}
