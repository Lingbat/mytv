#!/usr/bin/env node
/**
 * MyTV 0.15.1 独立音乐解析服务（Node 原生 http，零新增依赖）。
 *
 * 只监听回环地址，供 Worker/内部 Bridge 通过 Bearer Token 调用。
 * 第三方 LX / MusicFree 脚本只从 LX_STATE_DIR/scripts/ 加载，不入库。
 */

import http from "node:http";
import path from "node:path";
import { promises as fs } from "node:fs";
import { lookup as dnsLookupDefault } from "node:dns/promises";
import { createHash, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import {
  LX_LIMITS,
  assertPublicHostname,
  createLxHost,
  isHostAllowed,
  isPrivateHostname,
  parseLxScriptMeta,
} from "./lx-host.mjs";
import {
  MUSICFREE_LIMITS,
  createMusicFreeHost,
  parseMusicFreeScriptMeta,
} from "./musicfree-host.mjs";
import {
  AUDIO_PROBE_SAMPLE_BYTES,
  HLS_MANIFEST_MAX_BYTES,
  HLS_MIME,
  inferAudioFileSize,
  isHlsText,
  normalizeAudioMime,
  parseHlsMasterPlaylist,
  parseHlsMediaPlaylist,
  parseProgressiveAudio,
} from "./audio-probe.mjs";
import {
  createEgressByteMeter,
  createEgressObserver,
  markEgressBytesUnknown,
  markEgressReadIncomplete,
  noteEgressReadFailure,
  readEgressByteMeter,
  recordEgressBytes,
} from "./egress-observer.mjs";

export const RESOLVER_SERVICE_NAME = "mytv-lx-resolver";
export const RESOLVER_VERSION = "0.15.1";
export const DEFAULT_PORT = 17895;
export const URL_CACHE_TTL_MS = 10 * 60 * 1000;
export const NEGATIVE_CACHE_TTL_MS = 30 * 1000;
export const DEFAULT_BODY_LIMIT_BYTES = 256 * 1024;
export const DEFAULT_VERIFY_TIMEOUT_MS = 8_000;
export const DEFAULT_VERIFY_BYTES = 4_096;
export const DEFAULT_MAX_REDIRECTS = 3;
export const DEFAULT_MAX_CACHE_ENTRIES = 1_000;
export const MAX_SCRIPT_BYTES = Math.max(LX_LIMITS.scriptBytes, MUSICFREE_LIMITS.scriptBytes);

const SUPPORTED_PROTOCOLS = new Set(["lx", "musicfree"]);
const SUPPORTED_SEARCH_TYPES = new Set(["music", "album", "artist", "sheet"]);
const ENTITY_TYPES = new Set(["album", "artist", "sheet"]);
const MUSICFREE_ENTITY_ACTIONS = Object.freeze({
  album: Object.freeze(["getAlbumInfo"]),
  artist: Object.freeze(["getArtistWorks"]),
  sheet: Object.freeze(["getMusicSheetInfo", "getPlaylistInfo"]),
});
const MAX_RESULT_ITEMS = 50;
const MAX_DISCOVERY_SOURCES = 8;
const MAX_TOP_LIST_CHARTS = 80;
const MAX_TOP_LIST_DETAIL_ITEMS = 100;
const MAX_RECOMMEND_SHEET_ITEMS = 30;
const MAX_RECOMMEND_TAG_GROUPS = 100;
const MAX_RECOMMEND_TAGS_PER_GROUP = 200;
const MAX_HOT_SEARCH_WORDS = 50;
const MAX_HOT_SEARCH_WORD_CHARS = 80;
const MIGU_TRACK_ID_FIELDS = Object.freeze(["id", "contentId", "songId"]);
const MIGU_PLAYBACK_FIELDS = Object.freeze(["copyrightId", "primaryKey"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PLATFORM_REFERERS = {
  kw: "https://www.kuwo.cn/",
  kg: "https://www.kugou.com/",
  tx: "https://y.qq.com/",
  wy: "https://music.163.com/",
  mg: "https://music.migu.cn/",
};
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const SENSITIVE_LOG_KEY = /(url|uri|href|token|authorization|secret|password|cookie|query|body|headers|config)/i;

export class ResolverError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.name = "ResolverError";
    this.code = code;
    this.status = status;
  }
}

class MiguMetadataError extends ResolverError {
  constructor() {
    super("resolve_failed", "咪咕歌曲缺少可核实的版权元数据", 502);
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function redactUrl(rawUrl) {
  try {
    const target = new URL(String(rawUrl));
    return `${target.protocol}//${target.host}${target.pathname}`;
  } catch {
    return "(invalid-url)";
  }
}

export function sanitizeText(raw, maxChars = 400) {
  let text = String(raw ?? "");
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => redactUrl(match));
  text = text.replace(/([?&](?:token|key|secret|sign|signature|auth|expires?)=)[^&\s]+/gi, "$1[redacted]");
  text = text.replace(/[\r\n\t]+/g, " ").trim();
  if (text.length > maxChars) text = text.slice(0, maxChars) + "…";
  return text;
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((item) => stableStringify(item)).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + stableStringify(value[key])).join(",") + "}";
}

function serializeLogValue(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeText(value, 500);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 2) return "[omitted]";
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => serializeLogValue(item, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_LOG_KEY.test(key)) {
        out[key] = "[redacted]";
        continue;
      }
      out[key] = serializeLogValue(item, depth + 1);
    }
    return out;
  }
  return sanitizeText(String(value), 200);
}

function emitLog(logger, now, level, event, fields = {}) {
  if (!logger) return;
  const target = typeof logger[level] === "function" ? logger[level] : logger.log;
  if (typeof target !== "function") return;
  const record = {
    ts: new Date(now()).toISOString(),
    level,
    service: RESOLVER_SERVICE_NAME,
    event,
    ...serializeLogValue(fields),
  };
  try { target.call(logger, JSON.stringify(record)); } catch { /* logging must never break requests */ }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireNonEmptyString(value, field, maxLength = 512) {
  if (typeof value !== "string" || !value.trim()) {
    throw new ResolverError("invalid_request", `${field} 必须是非空字符串`, 400);
  }
  const text = value.trim();
  if (text.length > maxLength) {
    throw new ResolverError("invalid_request", `${field} 过长`, 400);
  }
  return text;
}

function optionalString(value, field, maxLength = 512) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new ResolverError("invalid_request", `${field} 必须是字符串`, 400);
  }
  const text = value.trim();
  if (!text) return undefined;
  if (text.length > maxLength) {
    throw new ResolverError("invalid_request", `${field} 过长`, 400);
  }
  return text;
}

function validateProtocol(value) {
  const protocol = String(value || "").trim().toLowerCase();
  if (!SUPPORTED_PROTOCOLS.has(protocol)) {
    throw new ResolverError("invalid_request", "protocol 必须是 lx 或 musicfree", 400);
  }
  return protocol;
}

function parseSearchType(value) {
  const raw = (value === undefined || value === null ? "music" : String(value)).trim().toLowerCase();
  if (!raw) return "music";
  const type = raw === "playlist" ? "sheet" : raw;
  if (!SUPPORTED_SEARCH_TYPES.has(type)) {
    throw new ResolverError("invalid_request", "type 必须是 music/album/artist/sheet/playlist", 400);
  }
  return type;
}

function parseEntityType(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  const type = raw === "playlist" ? "sheet" : raw;
  if (!ENTITY_TYPES.has(type)) {
    throw new ResolverError("invalid_request", "entityType 必须是 album/artist/sheet/playlist", 400);
  }
  return type;
}

function musicFreeSupportsSearchType(host, type) {
  const declared = Array.isArray(host?.supportedSearchType) ? host.supportedSearchType : [];
  if (declared.length === 0) return true;
  if (declared.includes(type)) return true;
  return type === "sheet" && declared.includes("playlist");
}

function parsePlatformValue(raw) {
  let parts;
  if (Array.isArray(raw)) {
    parts = raw.map((item) => String(item || "").trim().toLowerCase());
  } else if (typeof raw === "string") {
    parts = raw.split(",").map((item) => item.trim().toLowerCase());
  } else {
    throw new ResolverError("registry_invalid", "脚本 platform 必须是字符串或字符串数组");
  }
  parts = parts.filter(Boolean);
  if (parts.length === 0) {
    throw new ResolverError("registry_invalid", "脚本 platform 不能为空");
  }
  if (parts.includes("*")) return { platform: "*", platforms: ["*"] };
  for (const part of parts) {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(part)) {
      throw new ResolverError("registry_invalid", "脚本 platform 含非法字符");
    }
  }
  const unique = Array.from(new Set(parts));
  return { platform: unique.join(","), platforms: unique };
}

function validateAllowHosts(raw) {
  if (!Array.isArray(raw)) {
    throw new ResolverError("registry_invalid", "allowHosts 必须是数组");
  }
  const result = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new ResolverError("registry_invalid", "allowHosts 每项必须是字符串");
    }
    const rule = item.trim().toLowerCase();
    if (!rule) continue;
    const wildcard = rule.startsWith("*.");
    const base = wildcard ? rule.slice(2) : rule;
    if (
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(base) ||
      base.includes("..") ||
      base.includes("/") ||
      base.includes(":") ||
      isPrivateHostname(base)
    ) {
      throw new ResolverError("registry_invalid", "allowHosts 包含非法或私网域名规则");
    }
    if (!result.includes(rule)) result.push(rule);
  }
  return result;
}

function scriptMatchesPlatform(script, platform) {
  if (!platform) return true;
  return script.platforms.includes("*") || script.platforms.includes(String(platform).toLowerCase());
}

function buildQualityCandidates(requestedRaw, protocol, supportedRaw) {
  const requested = String(requestedRaw || "auto").trim().toLowerCase() || "auto";
  let order;
  if (protocol === "lx") {
    const ladder = ["master", "atmos_plus", "atmos", "hires", "flac24bit", "flac", "320k", "192k", "128k"];
    if (requested === "auto") {
      order = ["320k", "192k", "128k", "flac", "flac24bit", "hires", "atmos", "atmos_plus", "master"];
    } else {
      const index = ladder.indexOf(requested);
      if (index >= 0) {
        order = [requested, ...ladder.slice(index + 1)];
        if (index === ladder.length - 1) order = [requested];
      } else {
        order = [requested, "320k", "192k", "128k", "flac"];
      }
    }
  } else {
    const aliases = {
      auto: ["high", "standard", "320k", "128k", "low"],
      "320k": ["320k", "high", "standard", "128k", "low"],
      "128k": ["128k", "standard", "low", "high"],
      flac: ["flac", "super", "high", "320k", "standard", "128k", "low"],
      high: ["high", "super", "320k", "standard", "128k", "low"],
      standard: ["standard", "high", "128k", "low"],
      low: ["low", "standard", "high"],
    };
    order = aliases[requested] || [requested, "high", "standard", "320k", "128k", "low"];
    order = Array.from(new Set(order));
  }
  if (protocol === "lx" && Array.isArray(supportedRaw) && supportedRaw.length > 0) {
    const supported = new Set(supportedRaw.map((q) => String(q).toLowerCase()));
    const filtered = order.filter((q) => supported.has(q));
    if (filtered.length > 0) return filtered;
    return Array.from(supported).slice(0, 6);
  }
  return order;
}

function isSafeRelativeScriptPath(file) {
  if (typeof file !== "string" || !file.trim()) return false;
  if (file.length > 255 || file.includes("\0") || file.includes("\\")) return false;
  if (path.isAbsolute(file) || /^[a-zA-Z]:/.test(file)) return false;
  const segments = file.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return false;
  return /\.js$/i.test(file);
}

async function assertRegularNonSymlink(targetPath, kind, displayName) {
  let stat;
  try {
    stat = await fs.lstat(targetPath);
  } catch {
    throw new ResolverError("registry_invalid", `${displayName} 不存在`, 500);
  }
  if (stat.isSymbolicLink()) {
    throw new ResolverError("registry_invalid", `${displayName} 不允许是符号链接`, 500);
  }
  if (kind === "file" && !stat.isFile()) {
    throw new ResolverError("registry_invalid", `${displayName} 必须是普通文件`, 500);
  }
  if (kind === "dir" && !stat.isDirectory()) {
    throw new ResolverError("registry_invalid", `${displayName} 必须是目录`, 500);
  }
  return stat;
}

async function resolveSafeScriptFile(scriptsDir, scriptsRealDir, relativeFile) {
  if (!isSafeRelativeScriptPath(relativeFile)) {
    throw new ResolverError("registry_invalid", "脚本文件名非法或包含路径穿越", 500);
  }
  const segments = relativeFile.split("/");
  let cursor = scriptsDir;
  let stat = null;
  for (let index = 0; index < segments.length; index += 1) {
    cursor = path.join(cursor, segments[index]);
    stat = await assertRegularNonSymlink(cursor, index === segments.length - 1 ? "file" : "dir", "脚本文件");
  }
  const resolved = path.resolve(cursor);
  const rel = path.relative(path.resolve(scriptsDir), resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ResolverError("registry_invalid", "脚本路径越过 scripts 目录", 500);
  }
  const real = await fs.realpath(resolved);
  const realRel = path.relative(scriptsRealDir, real);
  if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
    throw new ResolverError("registry_invalid", "脚本真实路径越过 scripts 目录", 500);
  }
  if (!stat?.isFile()) {
    throw new ResolverError("registry_invalid", "脚本不是普通文件", 500);
  }
  return resolved;
}

export async function loadResolverRegistry(stateDir, options = {}) {
  const root = path.resolve(String(stateDir || ""));
  if (!stateDir || !root) {
    throw new ResolverError("registry_invalid", "LX_STATE_DIR 未配置", 500);
  }
  await assertRegularNonSymlink(root, "dir", "LX_STATE_DIR");
  const stateReal = await fs.realpath(root);
  const registryPath = path.join(root, "registry.json");
  await assertRegularNonSymlink(registryPath, "file", "registry.json");
  const scriptsDir = path.join(root, "scripts");
  await assertRegularNonSymlink(scriptsDir, "dir", "scripts 目录");
  const scriptsRealDir = await fs.realpath(scriptsDir);
  const registryStat = await fs.stat(registryPath);
  if (registryStat.size > 1024 * 1024) {
    throw new ResolverError("registry_invalid", "registry.json 过大", 500);
  }
  let rawRegistry;
  try {
    rawRegistry = JSON.parse(await fs.readFile(registryPath, "utf8"));
  } catch {
    throw new ResolverError("registry_invalid", "registry.json 不是合法 JSON", 500);
  }
  const entries = Array.isArray(rawRegistry) ? rawRegistry : rawRegistry?.scripts;
  if (!Array.isArray(entries)) {
    throw new ResolverError("registry_invalid", "registry.json 缺少 scripts 数组", 500);
  }
  const idSet = new Set();
  const scripts = [];
  const maxBytes = Number(options.maxScriptBytes) || MAX_SCRIPT_BYTES;

  for (const entry of entries) {
    if (!isPlainObject(entry)) {
      throw new ResolverError("registry_invalid", "registry 脚本项必须是对象", 500);
    }
    const id = requireNonEmptyString(entry.id, "id", 64);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
      throw new ResolverError("registry_invalid", `脚本 id 非法：${sanitizeText(id, 64)}`, 500);
    }
    if (idSet.has(id)) {
      throw new ResolverError("registry_invalid", `脚本 id 重复：${id}`, 500);
    }
    idSet.add(id);

    const protocol = validateProtocol(entry.protocol);
    const { platform, platforms } = parsePlatformValue(entry.platform);
    const allowHosts = validateAllowHosts(entry.allowHosts);
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
      throw new ResolverError("registry_invalid", `脚本 ${id} 的 enabled 必须是布尔值`, 500);
    }
    const enabled = entry.enabled === undefined ? true : entry.enabled;
    if (entry.priority !== undefined && typeof entry.priority !== "number") {
      throw new ResolverError("registry_invalid", `脚本 ${id} 的 priority 必须是数字`, 500);
    }
    const priorityRaw = entry.priority === undefined ? 100 : entry.priority;
    if (!Number.isFinite(priorityRaw) || priorityRaw < -1_000_000 || priorityRaw > 1_000_000) {
      throw new ResolverError("registry_invalid", `脚本 ${id} 的 priority 非法`, 500);
    }
    const priority = priorityRaw;
    const declaredSha = String(entry.sha256 || "").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(declaredSha)) {
      throw new ResolverError("registry_invalid", `脚本 ${id} 缺少合法 sha256`, 500);
    }
    const fileRaw = entry.file ?? entry.filename ?? `${id}.js`;
    if (typeof fileRaw !== "string") {
      throw new ResolverError("registry_invalid", `脚本 ${id} 的 file 非法`, 500);
    }
    const file = fileRaw.trim();
    const filePath = await resolveSafeScriptFile(scriptsDir, scriptsRealDir, file);
    let bytes;
    try {
      bytes = await fs.readFile(filePath);
    } catch {
      throw new ResolverError("registry_invalid", `脚本 ${id} 读取失败`, 500);
    }
    if (bytes.byteLength > maxBytes) {
      throw new ResolverError("registry_invalid", `脚本 ${id} 超过大小上限`, 500);
    }
    const actualSha = sha256(bytes);
    if (actualSha !== declaredSha) {
      throw new ResolverError("registry_invalid", `脚本 ${id} sha256 不匹配`, 500);
    }
    const source = bytes.toString("utf8");
    const parsedMeta = protocol === "lx"
      ? parseLxScriptMeta(source, file)
      : parseMusicFreeScriptMeta(source, file);
    const name = typeof entry.name === "string" && entry.name.trim()
      ? entry.name.trim().slice(0, 200)
      : (parsedMeta.name || id);
    const version = typeof entry.version === "string" && entry.version.trim()
      ? entry.version.trim().slice(0, 100)
      : (parsedMeta.version || "");
    const config = isPlainObject(entry.config) ? entry.config : {};
    scripts.push({
      id,
      name,
      protocol,
      platform,
      platforms,
      file,
      filePath,
      version,
      enabled,
      priority,
      allowHosts,
      sha256: actualSha,
      config,
      source,
      meta: {
        name,
        version,
        author: parsedMeta.author || "",
        homepage: parsedMeta.homepage || "",
        filename: file,
        bytes: bytes.byteLength,
        sha256: actualSha,
        platform: parsedMeta.platform || "",
      },
    });
  }

  return { stateDir: root, stateReal, registryPath, scriptsDir, scriptsRealDir, scripts };
}

function defaultStreamHeaders(platform) {
  const headers = { "User-Agent": DEFAULT_USER_AGENT };
  const referer = PLATFORM_REFERERS[String(platform || "").toLowerCase()];
  if (referer) headers.Referer = referer;
  return headers;
}

function mergeHeaders(base, extra) {
  const entries = new Map();
  for (const [key, value] of Object.entries(base || {})) {
    if (value !== undefined && value !== null) entries.set(key.toLowerCase(), [key, String(value)]);
  }
  for (const [key, value] of Object.entries(extra || {})) {
    if (value === undefined || value === null) continue;
    entries.set(key.toLowerCase(), [String(key), String(value)]);
  }
  const result = {};
  for (const [key, value] of entries.values()) result[key] = value;
  return result;
}

function withRangeHeader(headers) {
  const result = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (key.toLowerCase() === "range") continue;
    result[key] = value;
  }
  result.Range = "bytes=0-4095";
  return result;
}

function detectKind(url, contentType = "") {
  if (/mpegurl/i.test(String(contentType))) return "hls";
  try {
    if (/\.m3u8$/i.test(new URL(String(url)).pathname)) return "hls";
  } catch {
    /* ignore */
  }
  return "progressive";
}

function validateStreamUrl(rawUrl, allowHosts) {
  const url = String(rawUrl || "");
  if (!url || url.length > MUSICFREE_LIMITS.maxMediaUrlChars) {
    throw new ResolverError("resolve_failed", "音源返回了无效的播放地址", 502);
  }
  let target;
  try {
    target = new URL(url);
  } catch {
    throw new ResolverError("resolve_failed", "音源返回了无效的播放地址", 502);
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    throw new ResolverError("resolve_failed", "播放地址仅允许 http/https", 502);
  }
  if (target.username || target.password) {
    throw new ResolverError("resolve_failed", "播放地址不能包含用户凭据", 502);
  }
  if (!isHostAllowed(target.hostname, allowHosts)) {
    throw new ResolverError("resolve_failed", `播放域名不在白名单：${target.hostname}`, 502);
  }
  return target;
}

async function probeStream(options) {
  const {
    url,
    headers,
    allowHosts,
    fetchImpl,
    timeoutMs,
    maxBytes,
    maxRedirects,
    dnsLookup,
    egressObserver,
  } = options;
  const observation = { requests: 0, blocked: 0 };
  const byteMeter = createEgressByteMeter();
  let emitted = false;
  const flush = () => {
    if (emitted) return;
    emitted = true;
    egressObserver?.emit?.({
      kind: "media",
      requests: observation.requests,
      bytes: readEgressByteMeter(byteMeter),
      blocked: observation.blocked,
    });
  };
  try {
    let current;
    try {
      current = validateStreamUrl(url, allowHosts);
    } catch (error) {
      observation.blocked += 1;
      throw error;
    }
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      try {
        validateStreamUrl(current.href, allowHosts);
      } catch (error) {
        observation.blocked += 1;
        throw error;
      }
      try {
        await assertPublicHostname(current.hostname, dnsLookup);
      } catch {
        observation.blocked += 1;
        throw new ResolverError("resolve_failed", "直链域名解析到非公网地址", 502);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
      let response;
      let bytes = new Uint8Array(0);
      let contentType = "";
      try {
        observation.requests += 1;
        response = await fetchImpl(current.href, {
          method: "GET",
          headers: withRangeHeader(headers),
          redirect: "manual",
          signal: controller.signal,
        });

        if (REDIRECT_STATUSES.has(response.status)) {
          const location = response.headers?.get?.("location");
          markEgressReadIncomplete(byteMeter);
          try { await response.body?.cancel?.(); } catch { /* ignore */ }
          if (!location) {
            throw new ResolverError("resolve_failed", "直链重定向缺少 Location", 502);
          }
          if (hop === maxRedirects) {
            observation.blocked += 1;
            throw new ResolverError("resolve_failed", "直链重定向次数过多", 502);
          }
          try {
            current = new URL(location, current);
          } catch {
            throw new ResolverError("resolve_failed", "直链重定向地址无效", 502);
          }
          continue;
        }

        const sample = await readLimitedBytes(response, maxBytes, byteMeter);
        bytes = sample.bytes;
        contentType = response.headers?.get?.("content-type") || "";
      } catch (error) {
        markEgressReadIncomplete(byteMeter);
        if (error instanceof ResolverError) throw error;
        if (error?.name === "AbortError") {
          throw new ResolverError("timeout", "直链校验超时", 504);
        }
        throw new ResolverError("upstream_unreachable", "直链校验失败", 502);
      } finally {
        clearTimeout(timer);
      }

      const activeContent = /(?:html|javascript|ecmascript|svg|xml)/i.test(contentType);
      let kind = "";
      let mime = "";
      let codec = "";
      if (!activeContent && (response.status === 200 || response.status === 206)) {
        const normalizedMime = normalizeAudioMime(contentType);
        if (normalizedMime === HLS_MIME || looksLikeHlsBytes(bytes)) {
          kind = "hls";
          mime = HLS_MIME;
        } else {
          const parsed = parseProgressiveAudio({ bytes, contentType });
          if (parsed.probeSource !== "headers" || normalizedMime.startsWith("audio/") || normalizedMime.startsWith("video/")) {
            kind = "progressive";
            mime = normalizeAudioMime(parsed.mime);
            codec = String(parsed.codec || "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 128);
          }
        }
      }
      return {
        ok: (response.status === 200 || response.status === 206) && !activeContent,
        status: response.status,
        contentType,
        bytes: bytes.byteLength,
        kind,
        mime,
        codec,
        url: current.href,
      };
    }
    throw new ResolverError("resolve_failed", "直链重定向次数过多", 502);
  } finally {
    flush();
  }
}

function buildAudioProbeHeaders(headers, range) {
  const result = mergeHeaders(headers || {}, {
    ...(range ? { Range: range } : {}),
    "Accept-Encoding": "identity",
  });
  if (!range) {
    for (const key of Object.keys(result)) {
      if (key.toLowerCase() === "range") delete result[key];
    }
  }
  return result;
}

async function readLimitedBytes(response, maxBytes, meter = null) {
  const limit = Math.max(1, Math.trunc(Number(maxBytes) || 1));
  let reader;
  try {
    reader = response.body?.getReader?.();
  } catch (error) {
    markEgressBytesUnknown(meter);
    throw error;
  }
  if (!reader) {
    if (typeof response.arrayBuffer === "function") {
      let buffer;
      try {
        buffer = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        markEgressBytesUnknown(meter);
        throw error;
      }
      recordEgressBytes(meter, buffer.byteLength);
      const truncated = buffer.byteLength > limit;
      if (truncated) markEgressReadIncomplete(meter);
      return {
        bytes: truncated ? buffer.slice(0, limit) : buffer,
        truncated,
      };
    }
    if (response.body) markEgressReadIncomplete(meter);
    return { bytes: new Uint8Array(0), truncated: false };
  }
  const chunks = [];
  let total = 0;
  let truncated = false;
  let completed = false;
  try {
    while (total < limit) {
      let next;
      try {
        next = await reader.read();
      } catch (error) {
        noteEgressReadFailure(meter);
        throw error;
      }
      const { done, value } = next;
      if (done) {
        completed = true;
        break;
      }
      if (!value || !value.byteLength) continue;
      let chunk;
      try {
        chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      } catch (error) {
        markEgressBytesUnknown(meter);
        throw error;
      }
      recordEgressBytes(meter, chunk.byteLength);
      const remaining = limit - total;
      if (chunk.byteLength > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        total = limit;
        truncated = true;
        break;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
    if (!truncated && total >= limit) truncated = true;
  } finally {
    if (!completed) markEgressReadIncomplete(meter);
    try { await reader.cancel(); } catch { /* ignore */ }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated };
}

async function fetchAudioProbeResource(options) {
  const {
    url,
    headers,
    allowHosts,
    fetchImpl,
    timeoutMs,
    maxBytes,
    maxRedirects,
    dnsLookup,
    range = "",
    rejectOversize = false,
    egressObserver,
  } = options;
  const observation = { requests: 0, blocked: 0 };
  const byteMeter = createEgressByteMeter();
  let emitted = false;
  const flush = () => {
    if (emitted) return;
    emitted = true;
    egressObserver?.emit?.({
      kind: "media",
      requests: observation.requests,
      bytes: readEgressByteMeter(byteMeter),
      blocked: observation.blocked,
    });
  };
  try {
    let current;
    try {
      current = validateStreamUrl(url, allowHosts);
    } catch (error) {
      observation.blocked += 1;
      throw error;
    }
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      try {
        validateStreamUrl(current.href, allowHosts);
      } catch (error) {
        observation.blocked += 1;
        throw error;
      }
      try {
        await assertPublicHostname(current.hostname, dnsLookup);
      } catch {
        observation.blocked += 1;
        throw new ResolverError("resolve_failed", "音频探测域名解析到非公网地址", 502);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
      try {
        observation.requests += 1;
        const response = await fetchImpl(current.href, {
          method: "GET",
          headers: buildAudioProbeHeaders(headers, range),
          redirect: "manual",
          signal: controller.signal,
        });

        if (REDIRECT_STATUSES.has(response.status)) {
          const location = response.headers?.get?.("location");
          markEgressReadIncomplete(byteMeter);
          try { await response.body?.cancel?.(); } catch { /* ignore */ }
          if (!location) {
            throw new ResolverError("resolve_failed", "音频探测重定向缺少 Location", 502);
          }
          if (hop === maxRedirects) {
            observation.blocked += 1;
            throw new ResolverError("resolve_failed", "音频探测重定向次数过多", 502);
          }
          try {
            current = new URL(location, current);
          } catch {
            throw new ResolverError("resolve_failed", "音频探测重定向地址无效", 502);
          }
          continue;
        }

        const contentEncoding = String(response.headers?.get?.("content-encoding") || "").trim().toLowerCase();
        if (contentEncoding && contentEncoding !== "identity") {
          markEgressReadIncomplete(byteMeter);
          try { await response.body?.cancel?.(); } catch { /* ignore */ }
          throw new ResolverError("resolve_failed", "音频探测响应使用了不支持的压缩编码", 502);
        }

        const contentType = response.headers?.get?.("content-type") || "";
        const contentRange = response.headers?.get?.("content-range") || "";
        const contentLength = response.headers?.get?.("content-length") || "";
        if (rejectOversize && /^\d+$/.test(String(contentLength).trim()) && Number(contentLength) > maxBytes) {
          markEgressReadIncomplete(byteMeter);
          try { await response.body?.cancel?.(); } catch { /* ignore */ }
          throw new ResolverError("resolve_failed", "HLS 清单超过大小上限", 502);
        }
        if (response.status !== 200 && response.status !== 206) {
          markEgressReadIncomplete(byteMeter);
          try { await response.body?.cancel?.(); } catch { /* ignore */ }
          return {
            status: response.status,
            contentType,
            contentRange,
            contentLength,
            bytes: new Uint8Array(0),
            truncated: false,
            url: current.href,
          };
        }
        const { bytes, truncated } = await readLimitedBytes(response, maxBytes, byteMeter);
        return {
          status: response.status,
          contentType,
          contentRange,
          contentLength,
          bytes,
          truncated,
          url: current.href,
        };
      } catch (error) {
        markEgressReadIncomplete(byteMeter);
        if (error instanceof ResolverError) throw error;
        if (error?.name === "AbortError") {
          throw new ResolverError("timeout", "音频探测超时", 504);
        }
        throw new ResolverError("upstream_unreachable", "音频探测失败", 502);
      } finally {
        clearTimeout(timer);
      }
    }
    throw new ResolverError("resolve_failed", "音频探测重定向次数过多", 502);
  } finally {
    flush();
  }
}

function decodeManifestText(bytes) {
  return new TextDecoder("utf-8").decode(bytes);
}

function looksLikeHlsBytes(bytes) {
  if (!bytes || !bytes.length) return false;
  const prefix = new TextDecoder("utf-8").decode(bytes.subarray(0, Math.min(bytes.length, 512)));
  return isHlsText(prefix);
}

async function fetchHlsManifest(options) {
  const manifest = await fetchAudioProbeResource({
    ...options,
    range: "",
    maxBytes: HLS_MANIFEST_MAX_BYTES,
    rejectOversize: true,
  });
  if (manifest.status !== 200 && manifest.status !== 206) {
    throw new ResolverError("resolve_failed", `音频探测失败（HTTP ${manifest.status}）`, 502);
  }
  if (manifest.truncated) {
    throw new ResolverError("resolve_failed", "HLS 清单超过大小上限", 502);
  }
  return manifest;
}

async function probeHlsAudio(options, initialManifest = null) {
  let manifest = initialManifest || await fetchHlsManifest(options);
  if (manifest.status !== 200 && manifest.status !== 206) {
    throw new ResolverError("resolve_failed", `音频探测失败（HTTP ${manifest.status}）`, 502);
  }
  if (manifest.truncated) {
    throw new ResolverError("resolve_failed", "HLS 清单超过大小上限", 502);
  }
  let selectedVariant = null;
  let sawMaster = false;
  for (let depth = 0; depth < 3; depth += 1) {
    const text = decodeManifestText(manifest.bytes);
    if (!isHlsText(text)) {
      throw new ResolverError("resolve_failed", "HLS 清单格式无效", 502);
    }
    const master = parseHlsMasterPlaylist(text, manifest.url);
    if (master.isMaster) {
      if (!master.best) {
        throw new ResolverError("resolve_failed", "HLS 主清单没有可用变体", 502);
      }
      sawMaster = true;
      selectedVariant = {
        ...master.best,
        codec: master.best.codec || selectedVariant?.codec || "",
        bitrateKbps: master.best.bitrateKbps ?? selectedVariant?.bitrateKbps ?? null,
      };
      manifest = await fetchHlsManifest({ ...options, url: master.best.uri });
      continue;
    }
    const media = parseHlsMediaPlaylist(text);
    return {
      kind: "hls",
      mime: HLS_MIME,
      codec: selectedVariant?.codec || "",
      bitrateKbps: selectedVariant?.bitrateKbps ?? null,
      sampleRateHz: null,
      bitDepth: null,
      channels: null,
      fileSizeBytes: null,
      durationMs: media.durationMs,
      probeSource: sawMaster ? "hls-master" : "hls-media",
    };
  }
  throw new ResolverError("resolve_failed", "HLS 主清单嵌套过深", 502);
}

async function probeAudioSource(options) {
  if (options.kind === "hls") {
    return probeHlsAudio(options);
  }
  const sample = await fetchAudioProbeResource({
    ...options,
    range: `bytes=0-${AUDIO_PROBE_SAMPLE_BYTES - 1}`,
    maxBytes: AUDIO_PROBE_SAMPLE_BYTES,
  });
  const normalizedContentType = normalizeAudioMime(sample.contentType);
  const hlsByContentType = normalizedContentType === HLS_MIME;
  const hlsByBytes = looksLikeHlsBytes(sample.bytes);
  if (hlsByContentType || hlsByBytes) {
    if ((sample.status === 200 || sample.status === 206) && sample.bytes.length > 0 && !sample.truncated) {
      return probeHlsAudio(options, sample);
    }
    const manifest = await fetchHlsManifest(options);
    return probeHlsAudio(options, manifest);
  }
  if (sample.status !== 200 && sample.status !== 206) {
    throw new ResolverError("resolve_failed", `音频探测失败（HTTP ${sample.status}）`, 502);
  }
  return parseProgressiveAudio({
    bytes: sample.bytes,
    contentType: sample.contentType,
    fileSizeBytes: inferAudioFileSize(sample),
    durationFallbackMs: options.durationFallbackMs,
  });
}

function positiveSafeInteger(value) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function nonNegativeSafeInteger(value) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : null;
}

function normalizeArtist(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") return String(item.name || item.title || "");
        return "";
      })
      .filter(Boolean)
      .join(" / ");
  }
  if (value && typeof value === "object") return String(value.name || value.title || "");
  return typeof value === "string" ? value : "";
}

function normalizeArtwork(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    return String(value.url || value.src || value.picUrl || value.pic || value.cover || value.avatar || value.icon || "");
  }
  return "";
}

function parseDurationMs(raw) {
  if (!raw || typeof raw !== "object") return 0;
  const directMs = Number(raw.durationMs ?? raw.duration_ms ?? raw.dt);
  if (Number.isFinite(directMs) && directMs > 0) return Math.round(directMs);
  if (Number.isFinite(Number(raw.duration)) && Number(raw.duration) > 0) {
    const duration = Number(raw.duration);
    return Math.round(duration >= 10_000 ? duration : duration * 1000);
  }
  const interval = raw.interval ?? raw.durationText ?? raw.length ?? (typeof raw.duration === "string" ? raw.duration : undefined);
  if (typeof interval === "string" && interval.trim()) {
    const parts = interval.trim().split(":").map((part) => Number(part));
    if (parts.every((part) => Number.isFinite(part))) {
      if (parts.length === 2) return Math.round((parts[0] * 60 + parts[1]) * 1000);
      if (parts.length === 3) return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000);
    }
  }
  return 0;
}

function normalizeQualities(raw, fallback = []) {
  const source = Array.isArray(raw)
    ? raw
    : (typeof raw === "string" ? [raw] : (Array.isArray(fallback) ? fallback : []));
  const out = [];
  const seen = new Set();
  for (const item of source) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (!value || !/^[A-Za-z0-9._-]{1,24}$/.test(value)) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= 12) break;
  }
  return out;
}

function pickFirstString(raw, keys) {
  for (const key of keys) {
    const value = raw?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

function normalizeSearchItem(raw, context) {
  if (!isPlainObject(raw)) return null;
  const platformIdRaw = pickFirstString(raw, [
    "platformId", "id", "songmid", "songMid", "songId", "mid", "hash", "rid", "musicId", "trackId",
  ]);
  const title = pickFirstString(raw, ["title", "name", "songName", "songname", "musicName"]);
  if (!title) return null;
  const platformId = platformIdRaw || sha256(stableStringify(raw)).slice(0, 24);
  const artist = normalizeArtist(raw.artist ?? raw.singer ?? raw.ar ?? raw.artists);
  const albumValue = raw.album ?? raw.albumName ?? raw.album_name ?? raw.al;
  const album = typeof albumValue === "string"
    ? albumValue
    : (albumValue && typeof albumValue === "object" ? String(albumValue.name || albumValue.title || "") : "");
  const artwork = normalizeArtwork(
    raw.artwork ?? raw.cover ?? raw.pic ?? raw.img ?? raw.picture ?? raw.al?.picUrl ?? raw.albumPic ?? raw.meta?.picture
  );
  const qualities = normalizeQualities(
    raw.qualities ?? raw.qualitys ?? raw.quality,
    context.qualities,
  );
  const meta = isPlainObject(raw.meta) ? { ...raw, ...raw.meta } : { ...raw };
  return {
    protocol: context.protocol,
    platform: context.platform,
    scriptId: context.scriptId,
    platformId: String(platformId).slice(0, 256),
    title,
    artist,
    album,
    artwork,
    durationMs: parseDurationMs(raw),
    qualities,
    meta,
  };
}

function readTrackCount(raw) {
  const keys = ["trackCount", "track_count", "musicCount", "songCount", "songsCount", "worksCount", "totalCount", "total", "count", "size"];
  const containers = [raw, isPlainObject(raw?.meta) ? raw.meta : null];
  for (const container of containers) {
    if (!isPlainObject(container)) continue;
    for (const key of keys) {
      const value = container[key];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.trunc(value);
      if (typeof value === "string" && /^\d{1,9}$/.test(value.trim())) return Number(value.trim());
    }
  }
  return undefined;
}

function normalizeEntityItem(raw, context) {
  if (!isPlainObject(raw)) return null;
  const platformIdRaw = pickFirstString(raw, [
    "platformId", "id", "albumId", "artistId", "sheetId", "playlistId", "mid", "hash", "rid", "songmid", "songMid", "songId", "musicId",
  ]);
  const title = pickFirstString(raw, [
    "title", "name", "albumName", "artistName", "sheetName", "playlistName", "nickname",
  ]);
  if (!title) return null;
  const platformId = platformIdRaw || sha256(stableStringify(raw)).slice(0, 24);
  const artist = normalizeArtist(
    raw.artist ?? raw.singer ?? raw.ar ?? raw.artists ?? raw.author ?? raw.creator ?? raw.artistName,
  );
  const artwork = normalizeArtwork(
    raw.artwork ?? raw.cover ?? raw.pic ?? raw.img ?? raw.picture ?? raw.picUrl ?? raw.coverUrl ?? raw.imgUrl
      ?? raw.avatar ?? raw.icon ?? raw.meta?.picture,
  );
  const description = pickFirstString(raw, ["description", "desc", "introduction", "intro", "summary", "remark"]).slice(0, 2000);
  const trackCount = readTrackCount(raw);
  const meta = isPlainObject(raw.meta) ? { ...raw, ...raw.meta } : { ...raw };
  const item = {
    protocol: context.protocol,
    platform: context.platform,
    entityType: context.entityType,
    scriptId: context.scriptId,
    platformId: String(platformId).slice(0, 256),
    title,
    artist,
    artwork,
    description,
    meta,
  };
  if (trackCount !== undefined) item.trackCount = trackCount;
  return item;
}

function coerceResponseValue(raw) {
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { value = {}; }
  }
  return value;
}

function pickListFromContainer(container) {
  if (Array.isArray(container)) return container;
  if (!isPlainObject(container)) return null;
  for (const key of ["data", "musicList", "list", "songs", "tracks", "items"]) {
    if (Array.isArray(container[key])) return container[key];
  }
  return null;
}

function extractListItems(value) {
  if (Array.isArray(value)) return value;
  if (!isPlainObject(value)) return [];
  const direct = pickListFromContainer(value);
  if (direct) return direct;
  for (const key of ["data", "result", "detail", "albumInfo", "artistInfo", "sheetInfo"]) {
    const wrapper = value[key];
    if (!isPlainObject(wrapper)) continue;
    const nested = pickListFromContainer(wrapper);
    if (nested) return nested;
    if (isPlainObject(wrapper.data)) {
      const deep = pickListFromContainer(wrapper.data);
      if (deep) return deep;
    }
  }
  return [];
}

function miguTrackIdentity(raw) {
  return Object.fromEntries(MIGU_TRACK_ID_FIELDS.flatMap((field) => {
    if (typeof raw[field] === "number" && !Number.isSafeInteger(raw[field])) return [];
    const id = pickFirstString(raw, [field]);
    return id && id.length <= 256 ? [[field, id]] : [];
  }));
}

function miguPlaybackFields(raw) {
  const fields = {};
  const containers = [raw, raw?._src?.migu, raw?.meta, raw?.meta?._src?.migu];
  for (const key of MIGU_PLAYBACK_FIELDS) {
    for (const container of containers) {
      const field = container?.[key];
      if (typeof field === "number" && !Number.isSafeInteger(field)) return null;
      const value = pickFirstString(container, [key]);
      if (!value) continue;
      if (fields[key] !== undefined && String(fields[key]).trim() !== value) return null;
      fields[key] ??= field;
    }
  }
  return fields;
}

function matchMiguPlaybackFields(raw, identity, existingFields) {
  const fields = { ...existingFields };
  for (const item of extractListItems(coerceResponseValue(raw)).slice(0, MAX_RESULT_ITEMS)) {
    if (!isPlainObject(item)) continue;
    const candidate = miguTrackIdentity(item);
    const shared = Object.keys(identity).filter((key) => candidate[key]);
    if (!shared.some((key) => identity[key] === candidate[key])) continue;
    if (!shared.every((key) => identity[key] === candidate[key])) return null;
    if (isPlainObject(item.meta)) {
      const nested = miguTrackIdentity(item.meta);
      if (Object.keys(nested).some((key) => (
        (candidate[key] && candidate[key] !== nested[key]) || (identity[key] && identity[key] !== nested[key])
      ))) return null;
    }
    const found = miguPlaybackFields(item);
    if (!found) return null;
    for (const key of MIGU_PLAYBACK_FIELDS) {
      if (found[key] === undefined) continue;
      if (fields[key] !== undefined && String(fields[key]).trim() !== String(found[key]).trim()) return null;
      fields[key] ??= found[key];
    }
  }
  return fields.copyrightId === undefined ? undefined : fields;
}

function resolveHasMore(value, page, rawCount, limit = MAX_RESULT_ITEMS) {
  const readFlag = (source) => {
    if (!isPlainObject(source)) return undefined;
    if (typeof source.hasMore === "boolean") return source.hasMore;
    if (typeof source.isEnd === "boolean") return !source.isEnd;
    if (typeof source.more === "boolean") return source.more;
    if (source.total !== undefined && source.total !== null && Number.isFinite(Number(source.total))) {
      return page * rawCount < Number(source.total);
    }
    return undefined;
  };
  let hasMore = readFlag(value);
  if (hasMore === undefined && isPlainObject(value)) hasMore = readFlag(value.data);
  if (hasMore === undefined) hasMore = rawCount >= 20;
  if (rawCount > limit) hasMore = true;
  return hasMore;
}

function normalizeItemList(rawItems, context, normalizeItem) {
  const items = [];
  for (const item of rawItems) {
    const normalized = normalizeItem(item, context);
    if (normalized) items.push(normalized);
    if (items.length >= MAX_RESULT_ITEMS) break;
  }
  return items;
}

function normalizeSearchResponse(raw, context, page) {
  const value = coerceResponseValue(raw);
  const rawItems = extractListItems(value);
  const hasMore = resolveHasMore(value, page, rawItems.length, MAX_RESULT_ITEMS);
  return { items: normalizeItemList(rawItems, context, normalizeSearchItem), hasMore };
}

function normalizeEntitySearchResponse(raw, context, page) {
  const value = coerceResponseValue(raw);
  const rawItems = extractListItems(value);
  const hasMore = resolveHasMore(value, page, rawItems.length, MAX_RESULT_ITEMS);
  return { items: normalizeItemList(rawItems, context, normalizeEntityItem), hasMore };
}

function normalizeEntityDetailResponse(raw, context, page) {
  const value = coerceResponseValue(raw);
  const rawItems = extractListItems(value);
  const hasMore = resolveHasMore(value, page, rawItems.length, MAX_RESULT_ITEMS);
  return { items: normalizeItemList(rawItems, context, normalizeSearchItem), hasMore };
}

function parseDiscoveryProtocol(value) {
  const protocol = String(value ?? "").trim().toLowerCase();
  if (!protocol) return "musicfree";
  if (!SUPPORTED_PROTOCOLS.has(protocol)) {
    throw new ResolverError("invalid_request", "protocol 必须是 lx 或 musicfree", 400);
  }
  return protocol;
}

function cloneJsonPlainObject(value, field, maxChars = 64 * 1024) {
  if (!isPlainObject(value)) {
    throw new ResolverError("invalid_request", `${field} 必须是对象`, 400);
  }
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new ResolverError("invalid_request", `${field} 必须可序列化为 JSON`, 400);
  }
  if (typeof text !== "string" || text.length > maxChars) {
    throw new ResolverError("invalid_request", `${field} 过大`, 400);
  }
  const parsed = JSON.parse(text);
  if (!isPlainObject(parsed)) {
    throw new ResolverError("invalid_request", `${field} 必须是对象`, 400);
  }
  return parsed;
}

function readTagField(value, field, maxLength = 256) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" && typeof value !== "number") {
    throw new ResolverError("invalid_request", `${field} 必须是字符串`, 400);
  }
  const text = String(value).trim();
  if (text.length > maxLength) {
    throw new ResolverError("invalid_request", `${field} 过长`, 400);
  }
  return text;
}

function parseRecommendTagInput(body) {
  if (!isPlainObject(body.tag)) {
    throw new ResolverError("invalid_request", "tag 必须是对象", 400);
  }
  const id = readTagField(body.tag.id, "tag.id");
  const title = readTagField(body.tag.title, "tag.title");
  if (!id && !title) {
    throw new ResolverError("invalid_request", "tag 至少需要 id 或 title", 400);
  }
  return { id, title };
}

function pickNestedArray(container, keys) {
  if (!isPlainObject(container)) return [];
  for (const key of keys) {
    if (Array.isArray(container[key])) return container[key];
  }
  return [];
}

function extractTopListGroups(value) {
  if (Array.isArray(value)) return value;
  if (!isPlainObject(value)) return [];
  return pickNestedArray(value, ["data", "groups", "list", "result", "topLists"]);
}

function normalizeChartMeta(raw, context) {
  if (!isPlainObject(raw)) return null;
  const title = pickFirstString(raw, ["title", "name", "chartName", "topName", "bangName", "label"]);
  const platformIdRaw = pickFirstString(raw, [
    "platformId", "id", "chartId", "topId", "bangId", "toplistId", "mid", "rid", "hash", "key",
  ]);
  if (!title && !platformIdRaw) return null;
  const platformId = platformIdRaw || sha256(stableStringify(raw)).slice(0, 24);
  const description = pickFirstString(raw, [
    "description", "desc", "introduction", "intro", "summary", "remark", "updateFrequency", "updateInfo",
  ]).slice(0, 2000);
  const artwork = normalizeArtwork(
    raw.artwork ?? raw.cover ?? raw.pic ?? raw.img ?? raw.picture ?? raw.coverUrl ?? raw.imgUrl ?? raw.picUrl
      ?? raw.coverImg ?? raw.coverImage ?? raw.meta?.picture,
  );
  const trackCount = readTrackCount(raw);
  const meta = isPlainObject(raw.meta) ? { ...raw, ...raw.meta } : { ...raw };
  return {
    protocol: context.protocol,
    platform: context.platform,
    scriptId: context.scriptId,
    platformId: String(platformId).slice(0, 256),
    groupTitle: context.groupTitle,
    title: title || String(platformId).slice(0, 256),
    description,
    artwork,
    trackCount: trackCount === undefined ? 0 : trackCount,
    meta,
  };
}

function normalizeTopLists(raw, context) {
  const value = coerceResponseValue(raw);
  const groupsRaw = extractTopListGroups(value);
  const groups = [];
  let chartCount = 0;
  for (const groupRaw of groupsRaw) {
    if (chartCount >= MAX_TOP_LIST_CHARTS) break;
    if (!isPlainObject(groupRaw)) continue;
    const title = pickFirstString(groupRaw, ["title", "name", "groupTitle", "label"]);
    const chartsRaw = pickNestedArray(groupRaw, ["data", "charts", "list", "items"]);
    const charts = [];
    for (const chartRaw of chartsRaw) {
      if (chartCount >= MAX_TOP_LIST_CHARTS) break;
      const chart = normalizeChartMeta(chartRaw, { ...context, groupTitle: title });
      if (!chart) continue;
      charts.push(chart);
      chartCount += 1;
    }
    if (charts.length > 0) groups.push({ title, charts });
  }
  return groups;
}

function normalizeRecommendTagItem(raw, pinnedFallback = false) {
  let id = "";
  let title = "";
  if (typeof raw === "string") {
    title = raw.replace(/\s+/g, " ").trim();
    id = title;
  } else if (isPlainObject(raw)) {
    title = pickFirstString(raw, ["title", "name", "label", "tagName", "text"]);
    id = pickFirstString(raw, ["id", "tagId", "key", "value", "code"]);
    if (!title) title = id;
    if (!id) id = title;
  }
  if (!id || !title) return null;
  return {
    id: id.slice(0, 128),
    title: title.slice(0, 128),
    pinned: Boolean(pinnedFallback || (isPlainObject(raw) && raw.pinned === true)),
  };
}

function normalizeRecommendTagGroups(raw) {
  let value = coerceResponseValue(raw);
  if (isPlainObject(value) && isPlainObject(value.data) && (Array.isArray(value.data.data) || Array.isArray(value.data.pinned))) {
    value = value.data;
  }
  const pinnedRaw = Array.isArray(value?.pinned) ? value.pinned : [];
  const pinnedTags = [];
  const pinnedKeys = new Set();
  for (const item of pinnedRaw) {
    const tag = normalizeRecommendTagItem(item, true);
    if (!tag) continue;
    const key = tag.id || tag.title;
    if (pinnedKeys.has(key)) continue;
    pinnedKeys.add(key);
    pinnedTags.push(tag);
    if (pinnedTags.length >= MAX_RECOMMEND_TAGS_PER_GROUP) break;
  }
  const groupsRaw = Array.isArray(value) ? value : (Array.isArray(value?.data) ? value.data : []);
  const groups = [];
  if (pinnedTags.length > 0) groups.push({ title: "推荐", tags: pinnedTags });
  const flatTags = [];
  for (const groupRaw of groupsRaw) {
    if (!isPlainObject(groupRaw)) continue;
    const hasNestedList = ["data", "tags", "list", "items"].some((key) => Array.isArray(groupRaw[key]));
    if (!hasNestedList) {
      const solo = normalizeRecommendTagItem(groupRaw, false);
      if (solo) flatTags.push(solo);
      continue;
    }
    if (groups.length >= MAX_RECOMMEND_TAG_GROUPS) break;
    const title = pickFirstString(groupRaw, ["title", "name", "groupTitle", "label"]);
    const nested = pickNestedArray(groupRaw, ["data", "tags", "list", "items"]);
    const tags = [];
    const seen = new Set();
    for (const tagRaw of nested) {
      const tag = normalizeRecommendTagItem(tagRaw, false);
      if (!tag) continue;
      const key = tag.id || tag.title;
      if (seen.has(key)) continue;
      seen.add(key);
      if (pinnedKeys.has(key)) tag.pinned = true;
      tags.push(tag);
      if (tags.length >= MAX_RECOMMEND_TAGS_PER_GROUP) break;
    }
    if (tags.length > 0) groups.push({ title, tags });
  }
  if (flatTags.length > 0 && groups.length < MAX_RECOMMEND_TAG_GROUPS) {
    const deduped = [];
    const seen = new Set();
    for (const tag of flatTags) {
      const key = tag.id || tag.title;
      if (seen.has(key)) continue;
      seen.add(key);
      if (pinnedKeys.has(key)) tag.pinned = true;
      deduped.push(tag);
      if (deduped.length >= MAX_RECOMMEND_TAGS_PER_GROUP) break;
    }
    if (deduped.length > 0) groups.push({ title: "", tags: deduped });
  }
  return groups.slice(0, MAX_RECOMMEND_TAG_GROUPS);
}

function readHasMoreFlag(source, page, rawCount) {
  if (!isPlainObject(source)) return undefined;
  if (typeof source.isEnd === "boolean") return !source.isEnd;
  if (typeof source.hasMore === "boolean") return source.hasMore;
  if (typeof source.more === "boolean") return source.more;
  if (source.total !== undefined && source.total !== null && Number.isFinite(Number(source.total))) {
    return page * rawCount < Number(source.total);
  }
  return undefined;
}

function resolveRecommendSheetsHasMore(value, page, rawCount, limit) {
  if (rawCount > limit) return true;
  let flag = readHasMoreFlag(value, page, rawCount);
  if (flag === undefined && isPlainObject(value)) flag = readHasMoreFlag(value.data, page, rawCount);
  if (flag !== undefined) return flag;
  return rawCount >= limit;
}

function normalizeRecommendSheets(raw, context, page) {
  const value = coerceResponseValue(raw);
  const rawItems = extractListItems(value);
  const hasMore = resolveRecommendSheetsHasMore(value, page, rawItems.length, MAX_RECOMMEND_SHEET_ITEMS);
  const items = [];
  for (const item of rawItems) {
    if (items.length >= MAX_RECOMMEND_SHEET_ITEMS) break;
    const normalized = normalizeEntityItem(item, context);
    if (normalized) items.push(normalized);
  }
  return { items, hasMore };
}

function resolveTopListDetailHasMore(value, rawCount, limit) {
  let flag = readHasMoreFlag(value, 1, rawCount);
  if (flag === undefined && isPlainObject(value)) flag = readHasMoreFlag(value.data, 1, rawCount);
  if (flag !== undefined) return flag;
  return rawCount > limit;
}

function extractHotSearchList(value) {
  if (Array.isArray(value)) return value;
  if (!isPlainObject(value)) return [];
  const direct = pickNestedArray(value, ["data", "words", "hotSearch", "hotList", "list", "items", "result"]);
  if (direct.length > 0) return direct;
  if (isPlainObject(value.data)) {
    for (const key of ["words", "hotSearch", "hotList", "list", "items", "result", "data"]) {
      if (Array.isArray(value.data[key])) return value.data[key];
    }
  }
  return [];
}

function extractHotSearchWord(raw) {
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  if (!isPlainObject(raw)) return "";
  return pickFirstString(raw, [
    "word", "keyword", "title", "name", "text", "query", "hotWord", "searchWord", "wordName", "key",
  ]);
}

function normalizeHotSearchWords(raw) {
  const value = coerceResponseValue(raw);
  const items = extractHotSearchList(value);
  const words = [];
  const seen = new Set();
  for (const item of items) {
    const rawWord = extractHotSearchWord(item);
    if (!rawWord) continue;
    const compact = rawWord.replace(/\s+/g, " ").trim();
    if (!compact) continue;
    const word = Array.from(compact).slice(0, MAX_HOT_SEARCH_WORD_CHARS).join("");
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    words.push(word);
    if (words.length >= MAX_HOT_SEARCH_WORDS) break;
  }
  return words;
}

const KRC_XOR_KEY = Buffer.from([
  0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47,
  0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69,
]);
const MAX_DECODED_LYRIC_BYTES = 1024 * 1024;
const MAX_LYRIC_TEXT_CHARS = 256 * 1024;
const LYRIC_FIELD_KEYS = Object.freeze([
  "lyric", "lrc", "rawLrc", "rawLyric", "lyricText", "krc", "qrc", "wordLyric", "content", "text",
]);
const LYRIC_TRANSLATION_KEYS = Object.freeze([
  "tlyric", "translation", "transLyric", "tlyricText", "trans", "subtitle",
]);
const LYRIC_CONTAINER_KEYS = Object.freeze(["data", "result", "lyrics", "lyricData", "payload"]);
const LYRIC_MARKER_KEY = "__mytvBinaryBase64";

function asBytes(value) {
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value) && value.length > 0 && value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)) {
    return Buffer.from(value);
  }
  if (isPlainObject(value)) {
    if (typeof value[LYRIC_MARKER_KEY] === "string") {
      return decodeBase64Bytes(value[LYRIC_MARKER_KEY]);
    }
    const keys = Object.keys(value);
    if (!keys.length) return null;
    let maxIndex = -1;
    for (const key of keys) {
      if (!/^(?:0|[1-9]\d*)$/.test(key)) return null;
      const index = Number(key);
      if (!Number.isSafeInteger(index) || index > MAX_DECODED_LYRIC_BYTES) return null;
      if (index > maxIndex) maxIndex = index;
      const byte = value[key];
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) return null;
    }
    if (maxIndex < 0 || keys.length !== maxIndex + 1) return null;
    const bytes = Buffer.alloc(keys.length);
    for (const key of keys) bytes[Number(key)] = value[key];
    return bytes;
  }
  return null;
}

function decodeHexBytes(raw) {
  const compact = String(raw || "").replace(/\s+/g, "");
  if (compact.length < 16 || compact.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(compact)) return null;
  try {
    const bytes = Buffer.from(compact, "hex");
    return bytes.length ? bytes : null;
  } catch {
    return null;
  }
}

function decodeUtf8Fatal(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function decodeLegacyText(bytes) {
  const buf = Buffer.from(bytes);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(buf.subarray(3));
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(buf.subarray(2));
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(buf.subarray(2));
  }
  if (buf.length >= 4 && buf.length % 2 === 0) {
    const sample = Math.min(buf.length, 512);
    let evenZeros = 0;
    let oddZeros = 0;
    for (let i = 0; i < sample; i += 2) {
      if (buf[i] === 0) evenZeros += 1;
      if (buf[i + 1] === 0) oddZeros += 1;
    }
    const pairs = sample / 2;
    if (oddZeros > pairs * 0.35 && evenZeros < pairs * 0.05) return new TextDecoder("utf-16le").decode(buf);
    if (evenZeros > pairs * 0.35 && oddZeros < pairs * 0.05) return new TextDecoder("utf-16be").decode(buf);
  }

  const utf8 = decodeUtf8Fatal(buf);
  if (utf8 !== null) return utf8;
  try {
    return new TextDecoder("gb18030", { fatal: true }).decode(buf);
  } catch {
    return buf.toString("latin1");
  }
}

function decodeBase64Bytes(raw) {
  const compact = String(raw || "").replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!compact || compact.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
  const padded = compact.padEnd(Math.ceil(compact.length / 4) * 4, "=");
  try {
    const bytes = Buffer.from(padded, "base64");
    return bytes.length ? bytes : null;
  } catch {
    return null;
  }
}

function hasLyricStructure(text) {
  return typeof text === "string" && (
    /\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/.test(text)
    || /\[\d{1,9},\d{1,9}\]/.test(text)
    || /\[(?:ti|ar|al|by|offset):/i.test(text)
    || /LyricContent\s*=/i.test(text)
  );
}

function lyricReadabilityScore(text) {
  if (typeof text !== "string" || !text.trim()) return -Infinity;
  const sample = text.slice(0, 4096);
  if (sample.includes("\ufffd")) return -100;
  let score = 0;
  if (/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/.test(sample)) score += 24;
  if (/\[\d{1,9},\d{1,9}\]/.test(sample)) score += 24;
  if (/\[(?:ti|ar|al|by|offset):/i.test(sample)) score += 6;
  if (sample.includes("#EXTM3U")) score -= 20;
  let cjk = 0;
  let controls = 0;
  let mojibake = 0;
  for (const ch of sample) {
    const code = ch.codePointAt(0);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
    else if (code < 0x20 && ch !== "\n" && ch !== "\r" && ch !== "\t") controls += 1;
    else if (code >= 0x80 && code <= 0xff) mojibake += 1;
  }
  if (cjk) score += Math.min(18, Math.log2(cjk + 1) * 3);
  if (controls > Math.max(2, sample.length / 80)) score -= 40;
  if (mojibake > 8 && !cjk && !/\[\d{1,3}:\d{1,2}/.test(sample)) score -= 12;
  return score;
}

function safeInflate(bytes, kind) {
  if (!bytes || bytes.length < 2 || bytes.length > MAX_DECODED_LYRIC_BYTES * 2) return null;
  try {
    const options = { maxOutputLength: MAX_DECODED_LYRIC_BYTES };
    const output = kind === "gzip"
      ? gunzipSync(bytes, options)
      : kind === "zlib"
        ? inflateSync(bytes, options)
        : inflateRawSync(bytes, options);
    return output && output.length && output.length <= MAX_DECODED_LYRIC_BYTES ? Buffer.from(output) : null;
  } catch {
    return null;
  }
}

function validatedInflatedBytes(bytes, kind) {
  const output = safeInflate(bytes, kind);
  if (!output) return null;
  const text = decodeLegacyText(output);
  if (!text || text.includes("\ufffd")) return null;
  for (const ch of text.slice(0, 4096)) {
    const code = ch.codePointAt(0);
    if (code < 0x20 && ch !== "\n" && ch !== "\r" && ch !== "\t") return null;
  }
  return output;
}

function inflateLyricBytes(bytes) {
  if (!bytes || bytes.length < 2) return null;
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const gzip = validatedInflatedBytes(bytes, "gzip");
    if (gzip) return gzip;
  }
  if ((bytes[0] & 0x0f) === 8 && (((bytes[0] << 8) | bytes[1]) % 31) === 0) {
    const zlib = validatedInflatedBytes(bytes, "zlib");
    if (zlib) return zlib;
  }
  return validatedInflatedBytes(bytes, "raw");
}

function decodeCompressedLyricBytes(bytes) {
  const buf = Buffer.from(bytes);
  const header = buf.indexOf(Buffer.from("krc1"));
  if (header >= 0) {
    // Match the common MusicFree/LX plugin sequence: XOR from header+4 with
    // the key offset derived from the krc1 position, then inflate header+6.
    const pluginXor = Buffer.from(buf);
    for (let i = header + 4; i < pluginXor.length; i += 1) {
      pluginXor[i] ^= KRC_XOR_KEY[(i - header) % KRC_XOR_KEY.length];
    }
    const simpleXor = Buffer.from(buf.subarray(header + 4));
    for (let i = 0; i < simpleXor.length; i += 1) simpleXor[i] ^= KRC_XOR_KEY[i % KRC_XOR_KEY.length];
    for (const candidate of [
      pluginXor.subarray(header + 6), pluginXor.subarray(header + 4),
      simpleXor.subarray(2), simpleXor,
      buf.subarray(header + 6), buf.subarray(header + 4),
    ]) {
      const inflated = inflateLyricBytes(candidate);
      if (inflated) return inflated;
    }
    // Some relays return a KRC with a readable header already inflated.
    for (const candidate of [pluginXor.subarray(header + 6), simpleXor.subarray(2)]) {
      const text = decodeUtf8Fatal(candidate);
      if (text && text.includes("[")) return Buffer.from(candidate);
    }
  }

  const direct = inflateLyricBytes(buf);
  if (direct) return direct;

  // QRC relays occasionally prepend a short magic/version prefix before zlib.
  const maxScan = Math.min(32, buf.length - 2);
  for (let offset = 1; offset <= maxScan; offset += 1) {
    if ((buf[offset] & 0x0f) === 8 && (((buf[offset] << 8) | buf[offset + 1]) % 31) === 0) {
      const inflated = validatedInflatedBytes(buf.subarray(offset), "zlib");
      if (inflated) return inflated;
    }
  }
  return null;
}

function decodeHtmlEntities(text) {
  return String(text || "")
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, entity) => {
      const code = entity[0].toLowerCase() === "x" ? parseInt(entity.slice(1), 16) : parseInt(entity, 10);
      return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function extractQrcXmlLyric(text) {
  const source = String(text || "");
  if (!/<(?:QrcInfos|Lyric_1)\b/i.test(source)) return source;
  const doubleQuoted = /LyricContent\s*=\s*"([\s\S]*?)"/i.exec(source);
  const singleQuoted = /LyricContent\s*=\s*'([\s\S]*?)'/i.exec(source);
  const embedded = doubleQuoted?.[1] || singleQuoted?.[1];
  return embedded !== undefined ? decodeHtmlEntities(embedded) : source;
}

function stripInlineLyricTiming(text) {
  return String(text || "")
    .replace(/<\s*-?\d+(?:\s*,\s*-?\d+){1,3}\s*>/g, "")
    .replace(/\(\s*-?\d+(?:\s*,\s*-?\d+){1,3}\s*\)/g, "")
    .trim();
}

function formatLrcTimestamp(milliseconds) {
  const total = Math.max(0, Math.trunc(Number(milliseconds) || 0));
  const minutes = Math.floor(total / 60000);
  const seconds = Math.floor((total % 60000) / 1000);
  const millis = total % 1000;
  return `[${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}]`;
}

function normalizeKrcOrQrcText(text) {
  if (typeof text !== "string" || !text) return "";
  let source = extractQrcXmlLyric(text);
  source = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!source.includes("\n") && source.includes("\\n")) source = source.replace(/\\n/g, "\n");
  const output = [];
  let converted = 0;
  let inlineChanged = false;
  for (const rawLine of source.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const timed = /^\[(\d{1,10}),(\d{1,10})\](.*)$/.exec(line);
    if (timed) {
      const startMs = Number(timed[1]);
      if (!Number.isFinite(startMs)) continue;
      const lyric = stripInlineLyricTiming(timed[3]);
      if (!lyric) continue;
      output.push(formatLrcTimestamp(startMs) + lyric);
      converted += 1;
      continue;
    }
    if (/^\[[A-Za-z_][\w-]*:[^\]]*\]$/.test(line)) continue;
    const cleaned = stripInlineLyricTiming(line);
    if (cleaned !== line) inlineChanged = true;
    if (cleaned) output.push(cleaned);
  }
  return converted > 0 || inlineChanged ? output.join("\n") : source;
}

function decodeReadableLyricText(text) {
  const normalized = normalizeKrcOrQrcText(text);
  if (!normalized) return "";
  if (normalized.length > MAX_LYRIC_TEXT_CHARS) {
    throw new ResolverError("resolve_failed", "歌词内容过大", 502);
  }
  return normalized;
}

function looksLikeBinaryLyricString(text) {
  if (typeof text !== "string" || !text || /[\u0100-\uffff]/.test(text)) return false;
  if (/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/.test(text) || /\[\d{1,9},\d{1,9}\]/.test(text)) return false;
  let high = 0;
  let control = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x80) high += 1;
    else if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) control += 1;
  }
  return control > 0 || high >= 3;
}

function decodeLyricBytes(bytes, depth) {
  if (!bytes || !bytes.length || depth > 5) return null;
  if (bytes.length > MAX_DECODED_LYRIC_BYTES) {
    throw new ResolverError("resolve_failed", "歌词内容过大", 502);
  }
  const inflated = decodeCompressedLyricBytes(bytes);
  if (inflated) {
    const text = decodeLegacyText(inflated);
    if (hasLyricStructure(text) || lyricReadabilityScore(text) >= 6) return decodeReadableLyricText(text);
  }
  const text = decodeLegacyText(bytes);
  if (!text) return null;
  if (text.trim().startsWith("{") || text.trim().startsWith("\"")) {
    try {
      const parsed = JSON.parse(text);
      const nested = decodeLyricValue(parsed, depth + 1);
      if (nested !== null) return nested;
    } catch { /* not JSON */ }
  }
  if (hasLyricStructure(text) || lyricReadabilityScore(text) >= 12) return decodeReadableLyricText(text);
  return null;
}

function decodeLyricString(text, depth) {
  if (typeof text !== "string" || depth > 5) return null;
  let source = text.replace(/^\uFEFF/, "");
  if (!source.trim()) return "";
  if (source.includes("\ufffd") && !hasLyricStructure(source)) return null;
  const trimmed = source.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("\"")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string" || isPlainObject(parsed)) {
        const nested = decodeLyricValue(parsed, depth + 1);
        if (nested !== null) return nested;
      }
    } catch { /* plain lyric text */ }
  }
  const dataUri = /^data:[^,]*;base64,([\s\S]+)$/i.exec(trimmed);
  if (dataUri) {
    const bytes = decodeBase64Bytes(dataUri[1]);
    if (bytes) return decodeLyricBytes(bytes, depth + 1);
  }
  if (looksLikeBinaryLyricString(source)) {
    const bytes = Buffer.from(source, "latin1");
    return decodeLyricBytes(bytes, depth + 1);
  }
  const compact = trimmed.replace(/\s+/g, "");
  if (compact.length >= 16 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(compact) && compact.length % 4 !== 1) {
    const bytes = decodeBase64Bytes(compact);
    if (bytes) {
      const decoded = decodeLyricBytes(bytes, depth + 1);
      if (decoded !== null && (lyricReadabilityScore(decoded) >= 6 || hasLyricStructure(decoded))) return decoded;
    }
  }
  const hex = decodeHexBytes(compact);
  if (hex) {
    const decoded = decodeLyricBytes(hex, depth + 1);
    if (decoded !== null && (lyricReadabilityScore(decoded) >= 6 || hasLyricStructure(decoded))) return decoded;
  }
  return decodeReadableLyricText(source);
}

function decodeLyricValue(value, depth = 0) {
  if (value === undefined || value === null || depth > 5) return null;
  if (typeof value === "string") return decodeLyricString(value, depth);
  const bytes = asBytes(value);
  if (bytes) return decodeLyricBytes(bytes, depth + 1);
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value.slice(0, 1000)) {
      const decoded = decodeLyricValue(item, depth + 1);
      if (decoded) parts.push(decoded);
    }
    return parts.length ? decodeReadableLyricText(parts.join("\n")) : null;
  }
  if (!isPlainObject(value)) return null;
  for (const key of LYRIC_FIELD_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const decoded = decodeLyricValue(value[key], depth + 1);
    if (decoded !== null && decoded !== "") return decoded;
  }
  for (const key of LYRIC_CONTAINER_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const decoded = decodeLyricValue(value[key], depth + 1);
    if (decoded !== null && decoded !== "") return decoded;
  }
  return null;
}

function pickLyricField(raw, keys, depth) {
  let present = false;
  let first = undefined;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    present = true;
    const decoded = decodeLyricValue(raw[key], depth + 1);
    if (decoded === null) continue;
    if (first === undefined) first = decoded;
    if (decoded !== "") return decoded;
  }
  return present ? (first ?? "") : undefined;
}

function normalizeLyric(raw) {
  if (typeof raw === "string" || asBytes(raw)) {
    const lyric = decodeLyricValue(raw);
    if (lyric === null) return null;
    return { ok: true, lyric };
  }
  if (!isPlainObject(raw)) return null;
  const lyric = pickLyricField(raw, LYRIC_FIELD_KEYS, 0);
  const tlyric = pickLyricField(raw, LYRIC_TRANSLATION_KEYS, 0);
  if (lyric !== undefined || tlyric !== undefined) {
    return {
      ok: true,
      ...(lyric !== undefined ? { lyric } : {}),
      ...(tlyric !== undefined ? { tlyric } : {}),
    };
  }
  for (const key of LYRIC_CONTAINER_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const nested = raw[key];
    if (typeof nested === "string" || asBytes(nested)) {
      const value = decodeLyricValue(nested);
      return value === null ? null : { ok: true, lyric: value };
    }
    if (isPlainObject(nested)) {
      const result = normalizeLyric(nested);
      if (result) return result;
    }
  }
  return null;
}

function mapHostError(error) {
  if (error instanceof ResolverError) return error;
  const rawCode = String(error?.code || "");
  const message = sanitizeText(error?.message || "解析失败", 400);
  if (rawCode === "timeout" || rawCode === "init_timeout" || rawCode === "request_timeout") {
    return new ResolverError("timeout", message, 504);
  }
  if (rawCode === "request_failed" || rawCode === "fetch_unavailable" || rawCode === "upstream_unreachable") {
    return new ResolverError("upstream_unreachable", message, 502);
  }
  if (rawCode === "no_source" || rawCode === "invalid_params") {
    return new ResolverError("no_source", message, 404);
  }
  return new ResolverError("resolve_failed", message, 502);
}

function errorHttpStatus(error) {
  if (error?.status && Number.isInteger(error.status)) return error.status;
  if (error?.code === "invalid_request") return 400;
  if (error?.code === "no_source") return 404;
  if (error?.code === "timeout") return 504;
  if (error?.code === "upstream_unreachable") return 502;
  return 500;
}

async function readJsonBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new ResolverError("invalid_request", "请求体超过大小上限", 413);
    }
    chunks.push(chunk);
  }
  if (total === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) {
      throw new ResolverError("invalid_request", "请求体必须是 JSON 对象", 400);
    }
    return parsed;
  } catch (error) {
    if (error instanceof ResolverError) throw error;
    throw new ResolverError("invalid_request", "请求体不是合法 JSON", 400);
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function isAuthorized(header, expectedToken) {
  if (typeof header !== "string") return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  const provided = match[1].trim();
  if (!provided) return false;
  const expectedDigest = createHash("sha256").update(expectedToken).digest();
  const providedDigest = createHash("sha256").update(provided).digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  const concurrency = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: concurrency }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function createResolverService(options = {}) {
  if (!options.stateDir) {
    throw new ResolverError("registry_invalid", "creation 需要 LX_STATE_DIR", 500);
  }
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const dnsLookup = typeof options.dnsLookup === "function" ? options.dnsLookup : null;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new ResolverError("fetch_unavailable", "服务缺少 fetch 实现", 500);
  }
  const logger = options.logger === undefined ? console : options.logger;
  const egressObserver = options.egressObserver || createEgressObserver({
    env: options.env,
    layer: "resolver",
    logger,
    ...(typeof options.egressWrite === "function" ? { write: options.egressWrite } : {}),
  });
  const successTtlMs = Number.isFinite(Number(options.urlCacheTtlMs))
    ? Math.max(0, Number(options.urlCacheTtlMs))
    : URL_CACHE_TTL_MS;
  const negativeTtlMs = Number.isFinite(Number(options.negativeCacheTtlMs))
    ? Math.max(0, Number(options.negativeCacheTtlMs))
    : NEGATIVE_CACHE_TTL_MS;
  const verifyTimeoutMs = Number.isFinite(Number(options.verifyTimeoutMs))
    ? Math.max(100, Number(options.verifyTimeoutMs))
    : DEFAULT_VERIFY_TIMEOUT_MS;
  const verifyBytes = Number.isFinite(Number(options.verifyBytes))
    ? Math.max(1, Math.min(65_536, Number(options.verifyBytes)))
    : DEFAULT_VERIFY_BYTES;
  const maxRedirects = Number.isFinite(Number(options.maxRedirects))
    ? Math.max(0, Math.min(10, Math.trunc(Number(options.maxRedirects))))
    : DEFAULT_MAX_REDIRECTS;
  const maxCacheEntries = Number.isFinite(Number(options.maxCacheEntries))
    ? Math.max(10, Math.trunc(Number(options.maxCacheEntries)))
    : DEFAULT_MAX_CACHE_ENTRIES;
  const hostLimits = {
    ...(options.hostLimits && typeof options.hostLimits === "object" ? options.hostLimits : {}),
  };

  let catalog = await loadResolverRegistry(options.stateDir, options);
  const startedAt = now();
  const stats = new Map();
  const cache = new Map();
  const inflight = new Map();
  const capabilityCache = new Map();
  const miguMetadataCache = new Map();

  const log = (level, event, fields) => emitLog(logger, now, level, event, fields);

  const ensureStats = (scriptId) => {
    let entry = stats.get(scriptId);
    if (!entry) {
      entry = {
        success: 0,
        failure: 0,
        consecutiveFailures: 0,
        totalMs: 0,
        lastMs: 0,
        lastStatus: 0,
        lastError: "",
        lastAt: null,
        byQuality: {},
      };
      stats.set(scriptId, entry);
    }
    return entry;
  };

  const ensureQualityStats = (entry, key) => {
    let q = entry.byQuality[key];
    if (!q) {
      q = {
        success: 0,
        failure: 0,
        consecutiveFailures: 0,
        totalMs: 0,
        lastMs: 0,
        lastStatus: 0,
        lastAt: null,
      };
      entry.byQuality[key] = q;
    }
    return q;
  };

  const recordHealth = (scriptId, outcome) => {
    const entry = ensureStats(scriptId);
    const key = `${outcome.platform || "*"}:${outcome.quality || "auto"}`;
    const qualityEntry = ensureQualityStats(entry, key);
    const ms = Math.max(0, Math.round(Number(outcome.ms) || 0));
    const status = Number.isFinite(Number(outcome.status)) ? Number(outcome.status) : 0;
    if (outcome.ok) {
      entry.success += 1;
      entry.consecutiveFailures = 0;
      entry.totalMs += ms;
      entry.lastMs = ms;
      entry.lastStatus = status;
      entry.lastError = "";
      entry.lastAt = now();
      qualityEntry.success += 1;
      qualityEntry.consecutiveFailures = 0;
      qualityEntry.totalMs += ms;
      qualityEntry.lastMs = ms;
      qualityEntry.lastStatus = status;
      qualityEntry.lastAt = entry.lastAt;
    } else {
      entry.failure += 1;
      entry.consecutiveFailures += 1;
      entry.totalMs += ms;
      entry.lastMs = ms;
      entry.lastStatus = status;
      entry.lastError = sanitizeText(outcome.error || "resolve_failed", 240);
      entry.lastAt = now();
      qualityEntry.failure += 1;
      qualityEntry.consecutiveFailures += 1;
      qualityEntry.totalMs += ms;
      qualityEntry.lastMs = ms;
      qualityEntry.lastStatus = status;
      qualityEntry.lastAt = entry.lastAt;
    }
  };

  const healthSnapshot = (scriptId) => {
    const entry = stats.get(scriptId);
    if (!entry) {
      return { success: 0, failure: 0, consecutiveFailures: 0, totalMs: 0, lastMs: 0, lastStatus: 0, lastError: "", lastAt: null };
    }
    const total = entry.success + entry.failure;
    return {
      success: entry.success,
      failure: entry.failure,
      consecutiveFailures: entry.consecutiveFailures,
      totalMs: entry.totalMs,
      avgMs: total > 0 ? Math.round(entry.totalMs / total) : 0,
      lastMs: entry.lastMs,
      lastStatus: entry.lastStatus,
      lastError: entry.lastError,
      lastAt: entry.lastAt,
    };
  };

  const scriptHealthRank = (script, platform, requestedQuality) => {
    const entry = stats.get(script.id);
    const qualityKey = `${platform || "*"}:${requestedQuality || "auto"}`;
    const q = entry?.byQuality?.[qualityKey];
    const consecutive = Math.max(entry?.consecutiveFailures || 0, q?.consecutiveFailures || 0);
    const success = entry?.success || 0;
    const failure = entry?.failure || 0;
    const total = success + failure;
    const successRate = total > 0 ? success / total : 1;
    const avgMs = total > 0 ? entry.totalMs / total : 0;
    return { consecutive, priority: script.priority, successRate, avgMs, id: script.id };
  };

  const compareCandidates = (platform, requestedQuality) => (a, b) => {
    const rankA = scriptHealthRank(a, platform, requestedQuality);
    const rankB = scriptHealthRank(b, platform, requestedQuality);
    if (rankA.consecutive !== rankB.consecutive) return rankA.consecutive - rankB.consecutive;
    if (rankA.priority !== rankB.priority) return rankB.priority - rankA.priority;
    if (rankA.successRate !== rankB.successRate) return rankB.successRate - rankA.successRate;
    if (rankA.avgMs !== rankB.avgMs) return rankA.avgMs - rankB.avgMs;
    return rankA.id.localeCompare(rankB.id);
  };

  const selectCandidates = (protocol, platform, scriptId, requestedQuality) => {
    const candidates = catalog.scripts.filter((script) => (
      script.enabled &&
      script.protocol === protocol &&
      scriptMatchesPlatform(script, platform)
    ));
    if (candidates.length === 0) {
      throw new ResolverError("no_source", "没有可用的匹配脚本", 404);
    }
    candidates.sort(compareCandidates(platform, requestedQuality));
    if (scriptId) {
      const preferred = candidates.find((script) => script.id === scriptId);
      // A stored script id is a preference, not a hard lock: a disabled or
      // failing script must not prevent health-ranked backups from resolving.
      if (preferred) return [preferred, ...candidates.filter((script) => script.id !== scriptId)];
    }
    return candidates;
  };

  const describeMusicFreeCapabilities = (host) => ({
    actions: Array.isArray(host.actions) ? host.actions.slice() : [],
    supportedSearchType: Array.isArray(host.supportedSearchType) ? host.supportedSearchType.slice() : [],
    supportedQualities: Array.isArray(host.supportedQualities) ? host.supportedQualities.slice() : [],
    ...(host.defaultSearchType ? { defaultSearchType: host.defaultSearchType } : {}),
  });

  const rememberMusicFreeCapabilities = (script, host) => {
    const capabilities = describeMusicFreeCapabilities(host);
    script.meta = { ...script.meta, ...capabilities };
    if (!capabilityCache.has(script.id)) capabilityCache.set(script.id, Promise.resolve(capabilities));
    return capabilities;
  };

  const createHost = async (script) => {
    const limits = {
      ...(script.protocol === "lx" ? LX_LIMITS : MUSICFREE_LIMITS),
      ...hostLimits,
    };
    const hostOptions = {
      script: script.source,
      filename: script.file,
      allowHosts: script.allowHosts,
      fetchImpl,
      limits,
      config: script.config,
      meta: { ...script.meta },
      ...(dnsLookup ? { dnsLookup } : {}),
      egressObserver,
    };
    if (script.protocol === "lx") return createLxHost(hostOptions);
    const host = await createMusicFreeHost(hostOptions);
    rememberMusicFreeCapabilities(script, host);
    return host;
  };

  // /scripts 对 MusicFree 插件按实际导出计算能力：首次查询时加载一次并缓存，
  // 加载失败不阻断 /scripts（返回空能力），也不在此处执行 LX 脚本初始化。
  const introspectMusicFreeCapabilities = (script) => {
    if (script.protocol !== "musicfree") return Promise.resolve({ actions: [] });
    const cached = capabilityCache.get(script.id);
    if (cached) return cached;
    const task = (async () => {
      let host = null;
      try {
        host = await createHost(script);
        return rememberMusicFreeCapabilities(script, host);
      } catch (error) {
        log("warn", "capability_inspect_failed", {
          scriptId: script.id,
          protocol: script.protocol,
          code: String(error?.code || "inspect_failed"),
          message: sanitizeText(error?.message || "能力探测失败", 200),
        });
        return { actions: [], supportedSearchType: [], supportedQualities: [] };
      } finally {
        try { host?.dispose?.(); } catch { /* ignore */ }
      }
    })();
    capabilityCache.set(script.id, task);
    return task;
  };

  const pruneCache = (entries) => {
    if (entries.size <= maxCacheEntries) return;
    for (const key of entries.keys()) {
      entries.delete(key);
      if (entries.size <= maxCacheEntries) break;
    }
  };

  const lookupMiguPlaybackFields = async (script, host, musicInfo, existingFields) => {
    const identity = miguTrackIdentity(musicInfo);
    const title = pickFirstString(musicInfo, ["title", "name", "songName", "songname", "musicName"]).slice(0, 200);
    if (!Object.keys(identity).length || !title || !host.has("search") || !musicFreeSupportsSearchType(host, "music")) {
      return null;
    }
    const artist = normalizeArtist(musicInfo.artist ?? musicInfo.singer ?? musicInfo.artists).trim();
    const queries = new Set([title, `${title} ${artist}`.trim().slice(0, 200)]);
    const key = stableStringify({ script: script.sha256, identity, existingFields, queries: [...queries] });
    const cached = miguMetadataCache.get(key);
    if (cached && cached.expiresAt > now()) return cached.task;
    miguMetadataCache.delete(key);
    const entry = { expiresAt: Infinity, task: null };
    entry.task = (async () => {
      for (const query of queries) {
        const raw = await host.call("search", [query, 1, "music"]);
        const match = matchMiguPlaybackFields(raw, identity, existingFields);
        if (match !== undefined) return match;
      }
      return null;
    })();
    miguMetadataCache.set(key, entry);
    pruneCache(miguMetadataCache);
    try {
      const fields = await entry.task;
      entry.expiresAt = now() + (fields ? successTtlMs : negativeTtlMs);
      return fields;
    } catch (error) {
      if (miguMetadataCache.get(key) === entry) miguMetadataCache.delete(key);
      throw error;
    }
  };

  const prepareMiguPlayback = async (script, host, musicInfo) => {
    if (pickFirstString(musicInfo, ["copyrightId"])) return musicInfo;
    const existingFields = miguPlaybackFields(musicInfo);
    if (!existingFields) throw new MiguMetadataError();
    const fields = existingFields.copyrightId !== undefined
      ? existingFields
      : await lookupMiguPlaybackFields(script, host, musicInfo, existingFields);
    if (!fields) throw new MiguMetadataError();
    return { ...musicInfo, ...fields };
  };

  const cacheKeyFor = (protocol, platform, scriptId, requestedQuality, verify, musicInfo) => sha256(stableStringify({
    protocol,
    platform,
    scriptId: scriptId || "",
    quality: requestedQuality,
    verify,
    musicInfo,
  }));

  const resolveDo = async ({ protocol, platform, scriptId, requestedQuality, musicInfo, verify }) => {
    const candidates = selectCandidates(protocol, platform, scriptId, requestedQuality);
    const startedAtResolve = now();
    let lastError = null;

    for (const candidate of candidates) {
      const scriptStarted = now();
      let host = null;
      try {
        host = await createHost(candidate);
        let qualities;
        let playbackInfo = musicInfo;
        if (protocol === "lx") {
          const sourceInfo = host.sources?.[platform];
          if (!sourceInfo || !Array.isArray(sourceInfo.actions) || !sourceInfo.actions.includes("musicUrl")) {
            lastError = new ResolverError("no_source", `脚本未声明平台 ${platform} 的取链能力`, 404);
            continue;
          }
          qualities = buildQualityCandidates(requestedQuality, "lx", sourceInfo.qualitys || []);
        } else {
          if (!host.has("getMediaSource")) {
            lastError = new ResolverError("no_source", "MusicFree 插件未实现 getMediaSource", 404);
            continue;
          }
          qualities = buildQualityCandidates(requestedQuality, "musicfree", null);
          if (platform === "mg" && candidate.id === "mf-migu") {
            playbackInfo = await prepareMiguPlayback(candidate, host, musicInfo);
          }
        }

        for (const quality of qualities) {
          const attemptStarted = now();
          try {
            let source;
            if (protocol === "lx") {
              const rawUrl = await host.call("musicUrl", {
                source: platform,
                info: { type: quality, musicInfo },
              });
              source = typeof rawUrl === "string"
                ? { url: rawUrl, headers: {}, kind: detectKind(rawUrl) }
                : rawUrl;
            } else {
              source = await host.call("getMediaSource", [playbackInfo, quality]);
            }
            if (!source || typeof source.url !== "string" || !source.url) {
              throw new ResolverError("resolve_failed", "音源未返回有效播放地址", 502);
            }
            let urlObject;
            try {
              urlObject = validateStreamUrl(source.url, candidate.allowHosts);
            } catch (error) {
              egressObserver?.emit?.({
                kind: "media",
                requests: 0,
                bytes: 0,
                blocked: 1,
              });
              throw error;
            }
            const headers = mergeHeaders(defaultStreamHeaders(platform), source.headers || {});
            let kind = source.kind === "hls" ? "hls" : detectKind(urlObject.href);
            let mime = "";
            let codec = "";
            let playUrl = urlObject.href;
            const lastRequestStatus = host.requestLog?.length
              ? Number(host.requestLog[host.requestLog.length - 1].status) || 0
              : 0;
            let status = lastRequestStatus;
            if (verify) {
              const probe = await probeStream({
                url: urlObject.href,
                headers,
                allowHosts: candidate.allowHosts,
                fetchImpl,
                timeoutMs: verifyTimeoutMs,
                maxBytes: verifyBytes,
                maxRedirects,
                dnsLookup,
                egressObserver,
              });
              status = probe.status;
              if (!probe.ok) {
                recordHealth(candidate.id, {
                  platform,
                  quality,
                  ok: false,
                  ms: now() - attemptStarted,
                  status,
                  error: `verify_http_${status}`,
                });
                lastError = new ResolverError("resolve_failed", `直链校验失败（HTTP ${status}）`, 502);
                continue;
              }
              playUrl = probe.url || playUrl;
              if (probe.kind === "hls") kind = "hls";
              else if (kind !== "hls" && probe.kind === "progressive") kind = "progressive";
              if (probe.mime && probe.mime !== "application/octet-stream") mime = probe.mime;
              if (probe.codec) codec = probe.codec;
            }
            recordHealth(candidate.id, {
              platform,
              quality,
              ok: true,
              ms: now() - attemptStarted,
              status,
            });
            const result = {
              ok: true,
              protocol,
              platform,
              scriptId: candidate.id,
              quality,
              url: playUrl,
              kind,
              ...(mime ? { mime } : {}),
              ...(codec ? { codec } : {}),
              headers,
              ms: Math.max(0, now() - startedAtResolve),
            };
            log("info", "resolve_success", {
              protocol,
              platform,
              scriptId: candidate.id,
              quality,
              kind,
              status,
              ms: result.ms,
            });
            return result;
          } catch (error) {
            const mapped = mapHostError(error);
            const numericStatus = Number(error?.status)
              || Number(host?.requestLog?.[host.requestLog.length - 1]?.status)
              || 0;
            recordHealth(candidate.id, {
              platform,
              quality,
              ok: false,
              ms: now() - attemptStarted,
              status: numericStatus,
              error: mapped.code,
            });
            lastError = mapped;
            log("warn", "resolve_attempt_failed", {
              protocol,
              platform,
              scriptId: candidate.id,
              quality,
              code: mapped.code,
              status: numericStatus,
              ms: Math.max(0, now() - attemptStarted),
            });
            if (mapped.code === "timeout") break;
          }
        }
      } catch (error) {
        const mapped = mapHostError(error);
        recordHealth(candidate.id, {
          platform,
          quality: requestedQuality,
          ok: false,
          ms: now() - scriptStarted,
          status: Number(error?.status) || 0,
          error: mapped.code,
        });
        lastError = mapped;
        log("warn", "resolve_script_failed", {
          protocol,
          platform,
          scriptId: candidate.id,
          code: mapped.code,
          ms: Math.max(0, now() - scriptStarted),
        });
      } finally {
        try { host?.dispose?.(); } catch { /* ignore */ }
      }
    }

    throw lastError || new ResolverError("resolve_failed", "所有音源解析失败", 502);
  };

  const resolve = async (body = {}) => {
    const protocol = validateProtocol(body.protocol);
    const platform = requireNonEmptyString(body.platform, "platform", 64).toLowerCase();
    const scriptId = optionalString(body.scriptId, "scriptId", 128);
    const requestedQuality = (optionalString(body.quality, "quality", 64) || "auto").toLowerCase();
    const musicInfo = body.musicInfo;
    if (!isPlainObject(musicInfo)) {
      throw new ResolverError("invalid_request", "musicInfo 必须是对象", 400);
    }
    let verify = true;
    if (body.verify !== undefined) {
      if (typeof body.verify !== "boolean") {
        throw new ResolverError("invalid_request", "verify 必须是布尔值", 400);
      }
      verify = body.verify;
    }
    const key = cacheKeyFor(protocol, platform, scriptId, requestedQuality, verify, musicInfo);
    const cached = cache.get(key);
    if (cached) {
      if (cached.expiresAt > now()) {
        if (cached.ok) {
          log("info", "resolve_cache_hit", { protocol, platform, scriptId: cached.value.scriptId, quality: cached.value.quality });
          return { ...cached.value, ms: 0, cached: true };
        }
        throw new ResolverError(cached.error.code, cached.error.message, cached.error.status);
      }
      cache.delete(key);
    }
    if (inflight.has(key)) return inflight.get(key);
    const task = (async () => {
      try {
        const result = await resolveDo({ protocol, platform, scriptId, requestedQuality, musicInfo, verify });
        const { ms, ...cacheValue } = result;
        void ms;
        cache.set(key, { ok: true, expiresAt: now() + successTtlMs, value: cacheValue });
        pruneCache(cache);
        return result;
      } catch (error) {
        const mapped = mapHostError(error);
        // The metadata miss already has a TTL shared across quality/verify options.
        // A second TTL here could outlast it and hide newly available metadata.
        if (!(mapped instanceof MiguMetadataError)) {
          cache.set(key, {
            ok: false,
            expiresAt: now() + negativeTtlMs,
            error: { code: mapped.code, message: sanitizeText(mapped.message), status: mapped.status },
          });
          pruneCache(cache);
        }
        throw mapped;
      }
    })();
    inflight.set(key, task);
    try {
      return await task;
    } finally {
      inflight.delete(key);
    }
  };

  const sanitizeAudioInfoFailure = (error) => {
    const mapped = mapHostError(error);
    const message = sanitizeText(mapped.message, 300);
    if (/https?:\/\/|白名单|播放域名|播放地址|域名解析|直链/i.test(message)) {
      return new ResolverError(mapped.code || "resolve_failed", "音源或探测目标不可用", mapped.status || 502);
    }
    return mapped;
  };

  const audioInfo = async (body = {}) => {
    const musicInfo = body.musicInfo;
    if (!isPlainObject(musicInfo)) {
      throw new ResolverError("invalid_request", "musicInfo 必须是对象", 400);
    }
    const protocol = validateProtocol(body.protocol);
    const platform = requireNonEmptyString(body.platform, "platform", 64).toLowerCase();
    const scriptId = optionalString(body.scriptId, "scriptId", 128);
    const requestedQuality = (optionalString(body.quality, "quality", 64) || "auto").toLowerCase();
    let resolved;
    try {
      resolved = await resolve({
        protocol,
        platform,
        scriptId,
        quality: requestedQuality,
        musicInfo,
        verify: false,
      });
    } catch (error) {
      const mapped = mapHostError(error);
      if (mapped.code === "resolve_failed" || mapped.code === "upstream_unreachable") {
        throw new ResolverError(
          mapped.code,
          mapped.code === "upstream_unreachable" ? "音源上游不可达" : "音源解析失败",
          mapped.status || 502,
        );
      }
      throw mapped;
    }
    const script = catalog.scripts.find((item) => item.id === resolved.scriptId);
    if (!script) {
      throw new ResolverError("resolve_failed", "解析脚本不可用", 502);
    }
    const durationFallbackMs = parseDurationMs(musicInfo) || null;
    let probed;
    try {
      probed = await probeAudioSource({
        url: resolved.url,
        headers: resolved.headers,
        kind: resolved.kind,
        allowHosts: script.allowHosts,
        fetchImpl,
        timeoutMs: verifyTimeoutMs,
        maxRedirects,
        dnsLookup,
        durationFallbackMs,
        egressObserver,
      });
    } catch (error) {
      throw sanitizeAudioInfoFailure(error);
    }
    const result = {
      ok: true,
      protocol: resolved.protocol,
      platform: resolved.platform,
      quality: resolved.quality,
      kind: probed.kind === "hls" ? "hls" : "progressive",
      mime: String(probed.mime || "application/octet-stream").slice(0, 100),
      codec: String(probed.codec || "").slice(0, 128),
      bitrateKbps: positiveSafeInteger(probed.bitrateKbps),
      sampleRateHz: positiveSafeInteger(probed.sampleRateHz),
      bitDepth: positiveSafeInteger(probed.bitDepth),
      channels: positiveSafeInteger(probed.channels),
      fileSizeBytes: nonNegativeSafeInteger(probed.fileSizeBytes),
      durationMs: positiveSafeInteger(probed.durationMs),
      probeSource: String(probed.probeSource || "headers").slice(0, 64),
    };
    log("info", "audio_info_success", {
      protocol: result.protocol,
      platform: result.platform,
      quality: result.quality,
      kind: result.kind,
      mime: result.mime,
    });
    return result;
  };

  const search = async (body = {}) => {
    const protocol = validateProtocol(body.protocol);
    const platform = optionalString(body.platform, "platform", 64)?.toLowerCase();
    const scriptId = optionalString(body.scriptId, "scriptId", 128);
    const keyword = requireNonEmptyString(body.keyword, "keyword", 200);
    const pageRaw = body.page === undefined ? 1 : Number(body.page);
    if (!Number.isInteger(pageRaw) || pageRaw < 1 || pageRaw > 10_000) {
      throw new ResolverError("invalid_request", "page 必须是正整数", 400);
    }
    const type = parseSearchType(body.type);
    const entityType = ENTITY_TYPES.has(type) ? type : "";
    const candidates = selectCandidates(protocol, platform, scriptId, "auto");
    let lastError = null;
    let emptySuccess = null;

    const searchLxSource = async (host, candidate, source, page, qualities) => {
      const raw = await host.call("search", { source, info: { keyword, page, type } });
      const context = {
        protocol,
        platform: source,
        scriptId: candidate.id,
        qualities,
      };
      return entityType
        ? normalizeEntitySearchResponse(raw, { ...context, entityType }, page)
        : normalizeSearchResponse(raw, context, page);
    };

    const searchMusicFree = async (host, candidate, page) => {
      const raw = await host.call("search", [keyword, page, type]);
      const context = {
        protocol,
        platform: platform || candidate.platforms[0],
        scriptId: candidate.id,
      };
      return entityType
        ? normalizeEntitySearchResponse(raw, { ...context, entityType }, page)
        : normalizeSearchResponse(raw, context, page);
    };

    // MusicFree plugins are per-platform. An aggregate query (no platform)
    // merges the selected enabled plugins instead of returning only the first
    // non-empty plugin, while keeping the response bounded.
    if (protocol === "musicfree" && !platform && !scriptId) {
      const merged = [];
      const seen = new Set();
      let hasMore = false;
      let anyOk = false;
      let lastCandidateError = null;
      for (const candidate of candidates.slice(0, 8)) {
        let host = null;
        try {
          host = await createHost(candidate);
          if (!host.has("search")) {
            lastCandidateError = new ResolverError("no_source", "MusicFree 插件未实现 search", 404);
            continue;
          }
          if (!musicFreeSupportsSearchType(host, type)) {
            lastCandidateError = new ResolverError("no_source", `MusicFree 插件未声明 ${type} 搜索能力`, 404);
            continue;
          }
          const normalized = await searchMusicFree(host, candidate, pageRaw);
          anyOk = true;
          hasMore = hasMore || normalized.hasMore;
          for (const item of normalized.items) {
            const key = entityType
              ? `${item.platform}\u0000${item.entityType}\u0000${item.platformId}`
              : `${item.platform}\u0000${item.platformId}`;
            if (seen.has(key)) continue;
            seen.add(key);
            merged.push(item);
            if (merged.length >= MAX_RESULT_ITEMS) break;
          }
        } catch (error) {
          lastCandidateError = mapHostError(error);
          log("warn", "search_script_failed", {
            protocol,
            platform: "",
            scriptId: candidate.id,
            code: lastCandidateError.code,
          });
        } finally {
          try { host?.dispose?.(); } catch { /* ignore */ }
        }
        if (merged.length >= MAX_RESULT_ITEMS) break;
      }
      if (anyOk) {
        const result = { items: merged, hasMore: hasMore || merged.length >= MAX_RESULT_ITEMS };
        log("info", "search_success", {
          protocol,
          platform: "",
          scriptId: "aggregate",
          items: result.items.length,
          hasMore: result.hasMore,
        });
        return { ok: true, ...result };
      }
      lastError = lastCandidateError;
    }

    for (const candidate of candidates) {
      let host = null;
      try {
        host = await createHost(candidate);
        let normalized;
        if (protocol === "lx") {
          if (platform) {
            const sourceInfo = host.sources?.[platform];
            if (!sourceInfo || !Array.isArray(sourceInfo.actions) || !sourceInfo.actions.includes("search")) {
              lastError = new ResolverError("no_source", "LX 脚本未声明该平台的 search 能力", 404);
              continue;
            }
            normalized = await searchLxSource(host, candidate, platform, pageRaw, sourceInfo.qualitys);
          } else {
            const searchable = (host.sourceList || [])
              .filter(([, source]) => source.actions?.includes("search"))
              .slice(0, 8);
            if (searchable.length === 0) {
              lastError = new ResolverError("no_source", "LX 脚本没有可搜索的平台", 404);
              continue;
            }
            const merged = [];
            let hasMore = false;
            let anyOk = false;
            let lastSourceError = null;
            for (const [source, sourceInfo] of searchable) {
              try {
                const result = await searchLxSource(host, candidate, source, pageRaw, sourceInfo?.qualitys);
                anyOk = true;
                for (const item of result.items) {
                  if (merged.length >= MAX_RESULT_ITEMS) break;
                  merged.push(item);
                }
                hasMore = hasMore || result.hasMore;
                if (merged.length >= MAX_RESULT_ITEMS) break;
              } catch (error) {
                lastSourceError = error;
              }
            }
            if (!anyOk) throw lastSourceError || new Error("search_failed");
            normalized = { items: merged, hasMore };
          }
        } else {
          if (!host.has("search")) {
            lastError = new ResolverError("no_source", "MusicFree 插件未实现 search", 404);
            continue;
          }
          if (!musicFreeSupportsSearchType(host, type)) {
            lastError = new ResolverError("no_source", `MusicFree 插件未声明 ${type} 搜索能力`, 404);
            continue;
          }
          normalized = await searchMusicFree(host, candidate, pageRaw);
        }
        if (normalized.items.length > 0) {
          log("info", "search_success", {
            protocol,
            platform: platform || "",
            scriptId: candidate.id,
            items: normalized.items.length,
            hasMore: normalized.hasMore,
          });
          return { ok: true, items: normalized.items, hasMore: normalized.hasMore };
        }
        emptySuccess = { ok: true, items: [], hasMore: normalized.hasMore };
      } catch (error) {
        lastError = mapHostError(error);
        log("warn", "search_script_failed", {
          protocol,
          platform: platform || "",
          scriptId: candidate.id,
          code: lastError.code,
        });
      } finally {
        try { host?.dispose?.(); } catch { /* ignore */ }
      }
    }
    if (emptySuccess) return emptySuccess;
    throw lastError || new ResolverError("resolve_failed", "搜索失败", 502);
  };

  const entity = async (body = {}) => {
    const protocol = validateProtocol(body.protocol);
    const scriptId = optionalString(body.scriptId, "scriptId", 128);
    let platform = optionalString(body.platform, "platform", 64)?.toLowerCase();
    if (!platform && scriptId) {
      const script = catalog.scripts.find((item) => item.id === scriptId);
      if (script && script.platforms.length === 1 && !script.platforms.includes("*")) platform = script.platforms[0];
    }
    platform = requireNonEmptyString(platform, "platform", 64).toLowerCase();
    const entityType = parseEntityType(body.entityType);
    const entityId = requireNonEmptyString(body.entityId, "entityId", 256);
    const pageRaw = body.page === undefined ? 1 : Number(body.page);
    if (!Number.isInteger(pageRaw) || pageRaw < 1 || pageRaw > 10_000) {
      throw new ResolverError("invalid_request", "page 必须是正整数", 400);
    }
    let entityInfo;
    if (body.musicInfo !== undefined && body.musicInfo !== null) {
      if (!isPlainObject(body.musicInfo)) {
        throw new ResolverError("invalid_request", "musicInfo 必须是对象", 400);
      }
      entityInfo = { ...body.musicInfo };
    } else {
      entityInfo = { id: entityId };
    }

    if (protocol === "lx") {
      log("info", "entity_not_supported", { protocol, platform, entityType });
      return { ok: false, code: "not_supported" };
    }

    const candidates = selectCandidates(protocol, platform, scriptId, "auto");
    const actionNames = MUSICFREE_ENTITY_ACTIONS[entityType] || [];
    let lastError = null;
    let capabilitySeen = false;
    let emptySuccess = null;

    for (const candidate of candidates) {
      let host = null;
      try {
        host = await createHost(candidate);
        const action = actionNames.find((name) => host.has(name));
        if (!action) continue;
        capabilitySeen = true;
        const raw = action === "getArtistWorks"
          ? await host.call(action, [entityInfo, pageRaw, "music"])
          : await host.call(action, [entityInfo, pageRaw]);
        const normalized = normalizeEntityDetailResponse(raw, {
          protocol,
          platform: platform || candidate.platforms[0],
          scriptId: candidate.id,
        }, pageRaw);
        if (normalized.items.length > 0) {
          const result = {
            ok: true,
            protocol,
            platform,
            entityType,
            entityId,
            items: normalized.items,
            hasMore: normalized.hasMore,
          };
          log("info", "entity_success", {
            protocol,
            platform,
            entityType,
            scriptId: candidate.id,
            action,
            items: result.items.length,
            hasMore: result.hasMore,
          });
          return result;
        }
        emptySuccess = {
          ok: true,
          protocol,
          platform,
          entityType,
          entityId,
          items: [],
          hasMore: normalized.hasMore,
        };
      } catch (error) {
        lastError = mapHostError(error);
        log("warn", "entity_script_failed", {
          protocol,
          platform,
          entityType,
          scriptId: candidate.id,
          code: lastError.code,
        });
      } finally {
        try { host?.dispose?.(); } catch { /* ignore */ }
      }
    }

    if (emptySuccess) return emptySuccess;
    if (lastError) throw lastError;
    if (!capabilitySeen) log("info", "entity_not_supported", { protocol, platform, entityType });
    return { ok: false, code: "not_supported" };
  };

  const lyric = async (body = {}) => {
    const protocol = validateProtocol(body.protocol);
    const scriptId = optionalString(body.scriptId, "scriptId", 128);
    let platform = optionalString(body.platform, "platform", 64)?.toLowerCase();
    if (!platform && scriptId) {
      const script = catalog.scripts.find((item) => item.id === scriptId);
      if (script && script.platforms.length === 1 && !script.platforms.includes("*")) platform = script.platforms[0];
    }
    platform = requireNonEmptyString(platform, "platform", 64).toLowerCase();
    const musicInfo = body.musicInfo;
    if (!isPlainObject(musicInfo)) {
      throw new ResolverError("invalid_request", "musicInfo 必须是对象", 400);
    }
    const candidates = selectCandidates(protocol, platform, scriptId, "auto");
    let lastError = null;
    let capabilitySeen = false;

    for (const candidate of candidates) {
      let host = null;
      try {
        host = await createHost(candidate);
        let raw;
        if (protocol === "lx") {
          const sourceInfo = host.sources?.[platform];
          if (!sourceInfo || !Array.isArray(sourceInfo.actions) || !sourceInfo.actions.includes("lyric")) {
            continue;
          }
          capabilitySeen = true;
          raw = await host.call("lyric", {
            source: platform,
            info: { type: "128k", musicInfo },
          });
        } else {
          if (!host.has("getLyric")) continue;
          capabilitySeen = true;
          raw = await host.call("getLyric", [musicInfo]);
        }
        const normalized = normalizeLyric(raw);
        if (normalized) return normalized;
      } catch (error) {
        lastError = mapHostError(error);
        log("warn", "lyric_script_failed", {
          protocol,
          platform,
          scriptId: candidate.id,
          code: lastError.code,
        });
      } finally {
        try { host?.dispose?.(); } catch { /* ignore */ }
      }
    }
    if (lastError && !capabilitySeen) throw lastError;
    if (lastError && capabilitySeen) {
      // 有脚本声明能力但执行失败时保留可诊断错误，而不是伪装成不支持。
      throw lastError;
    }
    return { ok: false, code: "not_supported" };
  };

  const discoveryNotSupported = (event, fields) => {
    log("info", event, fields);
    return { ok: false, code: "not_supported" };
  };

  const aggregateDiscoveryPlatforms = async ({
    platform,
    scriptId,
    action,
    field,
    normalize,
    failureEvent,
    successEvent,
  }) => {
    const candidates = selectCandidates("musicfree", platform, scriptId, "auto");
    const limited = platform ? candidates.slice(0, 8) : candidates.slice(0, MAX_DISCOVERY_SOURCES);
    const platforms = [];
    const failuresByPlatform = new Map();
    const succeeded = new Set();
    for (const candidate of limited) {
      const declaredPlatform = candidate.platforms[0] && candidate.platforms[0] !== "*" ? candidate.platforms[0] : "";
      const fallbackPlatform = platform || declaredPlatform || candidate.id;
      if (!fallbackPlatform) continue;
      if (succeeded.has(fallbackPlatform)) continue;
      let host = null;
      let resolvedPlatform = fallbackPlatform;
      try {
        host = await createHost(candidate);
        // Always expose the registry platform code (tx/kw/wy/kg/mg/qishui),
        // not the display name exported by the plugin (for example qq/kugou).
        // Downstream detail requests select candidates by this registry code.
        resolvedPlatform = platform || declaredPlatform || fallbackPlatform;
        if (succeeded.has(resolvedPlatform)) continue;
        if (!host.has(action)) {
          if (!failuresByPlatform.has(resolvedPlatform)) failuresByPlatform.set(resolvedPlatform, "not_supported");
          continue;
        }
        const raw = await host.call(action, []);
        const value = normalize(raw, {
          protocol: "musicfree",
          platform: resolvedPlatform,
          scriptId: candidate.id,
        });
        succeeded.add(resolvedPlatform);
        failuresByPlatform.delete(resolvedPlatform);
        platforms.push({ platform: resolvedPlatform, [field]: value });
      } catch (error) {
        const mapped = mapHostError(error);
        if (!succeeded.has(resolvedPlatform) && !failuresByPlatform.has(resolvedPlatform)) {
          failuresByPlatform.set(resolvedPlatform, mapped.code);
        }
        log("warn", failureEvent, {
          platform: resolvedPlatform,
          scriptId: candidate.id,
          code: mapped.code,
        });
      } finally {
        try { host?.dispose?.(); } catch { /* ignore */ }
      }
    }
    const failures = Array.from(failuresByPlatform.entries()).map(([failedPlatform, code]) => ({
      platform: failedPlatform,
      code,
    }));
    log("info", successEvent, {
      platform: platform || "",
      platforms: platforms.length,
      failures: failures.length,
    });
    return { ok: true, platforms, failures };
  };

  const topLists = async (body = {}) => {
    const protocol = parseDiscoveryProtocol(body.protocol);
    const platform = optionalString(body.platform, "platform", 64)?.toLowerCase();
    const scriptId = optionalString(body.scriptId, "scriptId", 128);
    if (protocol === "lx") return discoveryNotSupported("top_lists_not_supported", { protocol, platform: platform || "" });
    return aggregateDiscoveryPlatforms({
      platform,
      scriptId,
      action: "getTopLists",
      field: "groups",
      normalize: normalizeTopLists,
      failureEvent: "top_lists_script_failed",
      successEvent: "top_lists_success",
    });
  };

  const topListDetail = async (body = {}) => {
    const protocol = parseDiscoveryProtocol(body.protocol);
    if (protocol === "lx") return discoveryNotSupported("top_list_detail_not_supported", { protocol });
    const scriptId = optionalString(body.scriptId, "scriptId", 128);
    let platform = optionalString(body.platform, "platform", 64)?.toLowerCase();
    if (!platform && scriptId) {
      const script = catalog.scripts.find((item) => item.id === scriptId);
      if (script && script.platforms.length === 1 && !script.platforms.includes("*")) platform = script.platforms[0];
    }
    platform = requireNonEmptyString(platform, "platform", 64).toLowerCase();
    const musicInfo = cloneJsonPlainObject(body.musicInfo, "musicInfo", 64 * 1024);
    const candidates = selectCandidates("musicfree", platform, scriptId, "auto");
    let lastError = null;
    let capabilitySeen = false;
    let emptySuccess = null;
    for (const candidate of candidates) {
      let host = null;
      try {
        host = await createHost(candidate);
        if (!host.has("getTopListDetail")) continue;
        capabilitySeen = true;
        const raw = await host.call("getTopListDetail", [musicInfo]);
        const value = coerceResponseValue(raw);
        const rawItems = extractListItems(value);
        const truncated = rawItems.length > MAX_TOP_LIST_DETAIL_ITEMS;
        const context = {
          protocol: "musicfree",
          platform: platform || candidate.platforms[0],
          scriptId: candidate.id,
        };
        const items = [];
        for (const item of rawItems) {
          if (items.length >= MAX_TOP_LIST_DETAIL_ITEMS) break;
          const normalized = normalizeSearchItem(item, context);
          if (normalized) items.push(normalized);
        }
        const hasMore = resolveTopListDetailHasMore(value, rawItems.length, MAX_TOP_LIST_DETAIL_ITEMS);
        if (items.length > 0) {
          log("info", "top_list_detail_success", {
            platform,
            scriptId: candidate.id,
            items: items.length,
            hasMore,
            truncated,
          });
          return { ok: true, items, hasMore, truncated };
        }
        emptySuccess = { ok: true, items: [], hasMore, truncated };
      } catch (error) {
        lastError = mapHostError(error);
        log("warn", "top_list_detail_script_failed", {
          platform,
          scriptId: candidate.id,
          code: lastError.code,
        });
      } finally {
        try { host?.dispose?.(); } catch { /* ignore */ }
      }
    }
    if (emptySuccess) return emptySuccess;
    if (lastError) throw lastError;
    if (!capabilitySeen) log("info", "top_list_detail_not_supported", { protocol, platform });
    return { ok: false, code: "not_supported" };
  };

  const recommendTags = async (body = {}) => {
    const protocol = parseDiscoveryProtocol(body.protocol);
    const platform = optionalString(body.platform, "platform", 64)?.toLowerCase();
    const scriptId = optionalString(body.scriptId, "scriptId", 128);
    if (protocol === "lx") return discoveryNotSupported("recommend_tags_not_supported", { protocol, platform: platform || "" });
    return aggregateDiscoveryPlatforms({
      platform,
      scriptId,
      action: "getRecommendSheetTags",
      field: "groups",
      normalize: normalizeRecommendTagGroups,
      failureEvent: "recommend_tags_script_failed",
      successEvent: "recommend_tags_success",
    });
  };

  const recommendSheets = async (body = {}) => {
    const protocol = parseDiscoveryProtocol(body.protocol);
    if (protocol === "lx") return discoveryNotSupported("recommend_sheets_not_supported", { protocol });
    const scriptId = optionalString(body.scriptId, "scriptId", 128);
    let platform = optionalString(body.platform, "platform", 64)?.toLowerCase();
    if (!platform && scriptId) {
      const script = catalog.scripts.find((item) => item.id === scriptId);
      if (script && script.platforms.length === 1 && !script.platforms.includes("*")) platform = script.platforms[0];
    }
    platform = requireNonEmptyString(platform, "platform", 64).toLowerCase();
    const pageRaw = body.page === undefined ? 1 : Number(body.page);
    if (!Number.isInteger(pageRaw) || pageRaw < 1 || pageRaw > 10_000) {
      throw new ResolverError("invalid_request", "page 必须是正整数", 400);
    }
    const tag = parseRecommendTagInput(body);
    const candidates = selectCandidates("musicfree", platform, scriptId, "auto");
    let lastError = null;
    let capabilitySeen = false;
    let emptySuccess = null;
    for (const candidate of candidates) {
      let host = null;
      try {
        host = await createHost(candidate);
        if (!host.has("getRecommendSheetsByTag")) continue;
        capabilitySeen = true;
        const raw = await host.call("getRecommendSheetsByTag", [tag, pageRaw]);
        const normalized = normalizeRecommendSheets(raw, {
          protocol: "musicfree",
          platform: platform || candidate.platforms[0],
          scriptId: candidate.id,
          entityType: "sheet",
        }, pageRaw);
        if (normalized.items.length > 0) {
          log("info", "recommend_sheets_success", {
            platform,
            scriptId: candidate.id,
            tagId: tag.id,
            page: pageRaw,
            items: normalized.items.length,
            hasMore: normalized.hasMore,
          });
          return { ok: true, items: normalized.items, hasMore: normalized.hasMore };
        }
        emptySuccess = { ok: true, items: [], hasMore: normalized.hasMore };
      } catch (error) {
        lastError = mapHostError(error);
        log("warn", "recommend_sheets_script_failed", {
          platform,
          scriptId: candidate.id,
          page: pageRaw,
          code: lastError.code,
        });
      } finally {
        try { host?.dispose?.(); } catch { /* ignore */ }
      }
    }
    if (emptySuccess) return emptySuccess;
    if (lastError) throw lastError;
    if (!capabilitySeen) log("info", "recommend_sheets_not_supported", { protocol, platform });
    return { ok: false, code: "not_supported" };
  };

  const hotSearch = async (body = {}) => {
    const protocol = parseDiscoveryProtocol(body.protocol);
    const platform = optionalString(body.platform, "platform", 64)?.toLowerCase();
    const scriptId = optionalString(body.scriptId, "scriptId", 128);
    if (protocol === "lx") return discoveryNotSupported("hot_search_not_supported", { protocol, platform: platform || "" });
    return aggregateDiscoveryPlatforms({
      platform,
      scriptId,
      action: "getHotSearch",
      field: "words",
      normalize: normalizeHotSearchWords,
      failureEvent: "hot_search_script_failed",
      successEvent: "hot_search_success",
    });
  };

  const listScripts = async () => {
    const ordered = catalog.scripts
      .slice()
      .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
    return mapWithConcurrency(ordered, 2, async (script) => {
      const entry = {
        id: script.id,
        name: script.name,
        protocol: script.protocol,
        platform: script.platform,
        version: script.version,
        enabled: script.enabled,
        priority: script.priority,
        allowHosts: script.allowHosts.slice(),
        sha256: script.sha256,
        health: healthSnapshot(script.id),
      };
      if (script.protocol !== "musicfree") return entry;
      const capabilities = await introspectMusicFreeCapabilities(script);
      return {
        ...entry,
        actions: capabilities.actions.slice(),
        supportedSearchType: capabilities.supportedSearchType.slice(),
        supportedQualities: capabilities.supportedQualities.slice(),
        ...(capabilities.defaultSearchType ? { defaultSearchType: capabilities.defaultSearchType } : {}),
      };
    });
  };

  const health = () => ({
    ok: true,
    service: RESOLVER_SERVICE_NAME,
    version: RESOLVER_VERSION,
    uptimeMs: Math.max(0, now() - startedAt),
    scripts: catalog.scripts.filter((script) => script.enabled).length,
  });

  const reload = async () => {
    const next = await loadResolverRegistry(options.stateDir, options);
    catalog = next;
    cache.clear();
    inflight.clear();
    stats.clear();
    capabilityCache.clear();
    miguMetadataCache.clear();
    log("info", "registry_reloaded", { scripts: catalog.scripts.length, enabled: catalog.scripts.filter((s) => s.enabled).length });
    return listScripts();
  };

  const close = () => {
    cache.clear();
    inflight.clear();
    capabilityCache.clear();
    miguMetadataCache.clear();
  };

  return {
    resolve,
    audioInfo,
    search,
    entity,
    lyric,
    topLists,
    topListDetail,
    recommendTags,
    recommendSheets,
    hotSearch,
    health,
    listScripts,
    reload,
    close,
    getStats: () => Object.fromEntries(Array.from(stats.entries()).map(([id, entry]) => [id, {
      ...healthSnapshot(id),
      byQuality: { ...entry.byQuality },
    }])),
    get logger() { return logger; },
    get now() { return now; },
    get catalog() { return catalog; },
  };
}

export function createRequestHandler(service, options = {}) {
  const token = typeof options.token === "string" ? options.token.trim() : "";
  if (!token) throw new ResolverError("config_invalid", "LX_TOKEN 不能为空", 500);
  const logger = options.logger === undefined ? service.logger : options.logger;
  const maxBodyBytes = Number.isFinite(Number(options.maxBodyBytes))
    ? Math.max(1, Number(options.maxBodyBytes))
    : DEFAULT_BODY_LIMIT_BYTES;
  const postHandlers = {
    "/resolve": (body) => service.resolve(body),
    "/audio-info": (body) => service.audioInfo(body),
    "/search": (body) => service.search(body),
    "/entity": (body) => service.entity(body),
    "/lyric": (body) => service.lyric(body),
    "/top-lists": (body) => service.topLists(body),
    "/top-list-detail": (body) => service.topListDetail(body),
    "/recommend-tags": (body) => service.recommendTags(body),
    "/recommend-sheets": (body) => service.recommendSheets(body),
    "/hot-search": (body) => service.hotSearch(body),
  };

  return async function handleRequest(req, res) {
    const startedAt = Date.now();
    const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
    const route = requestUrl.pathname;
    const method = String(req.method || "GET").toUpperCase();
    const requestHeaders = req.headers || {};
    let status = 500;
    let payload;
    try {
      if (route === "/health") {
        if (method !== "GET") {
          status = 405;
          payload = { ok: false, code: "method_not_allowed", message: "仅支持 GET" };
        } else {
          payload = service.health();
          status = 200;
        }
      } else {
        if (!isAuthorized(requestHeaders.authorization, token)) {
          status = 401;
          payload = { ok: false, code: "unauthorized", message: "未授权" };
        } else if (route === "/scripts") {
          if (method !== "GET") {
            status = 405;
            payload = { ok: false, code: "method_not_allowed", message: "仅支持 GET" };
          } else {
            payload = { ok: true, scripts: await service.listScripts() };
            status = 200;
          }
        } else if (Object.prototype.hasOwnProperty.call(postHandlers, route)) {
          if (method !== "POST") {
            status = 405;
            payload = { ok: false, code: "method_not_allowed", message: "仅支持 POST" };
          } else {
            const body = await readJsonBody(req, maxBodyBytes);
            payload = await postHandlers[route](body);
            status = 200;
          }
        } else {
          status = 404;
          payload = { ok: false, code: "not_found", message: "接口不存在" };
        }
      }
    } catch (error) {
      const mapped = error instanceof ResolverError ? error : mapHostError(error);
      status = errorHttpStatus(mapped);
      payload = {
        ok: false,
        code: mapped.code || "internal_error",
        message: sanitizeText(mapped.message),
      };
      emitLog(logger, Date.now, status >= 500 ? "error" : "warn", "http_error", {
        method,
        route,
        code: payload.code,
      });
    }
    if (!res.headersSent) sendJson(res, status, payload);
    emitLog(logger, Date.now, "info", "http_request", {
      method,
      route,
      status,
      code: payload?.ok === false ? payload.code : "",
      ms: Date.now() - startedAt,
    });
  };
}

export function createResolverHttpServer(service, options = {}) {
  const handler = createRequestHandler(service, options);
  const server = http.createServer(handler);
  server.requestTimeout = 45_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}


export async function startResolverServer(options = {}) {
  const env = options.env || process.env;
  const stateDir = options.stateDir || env.LX_STATE_DIR;
  const token = options.token || env.LX_TOKEN;
  const port = Number(options.port ?? env.PORT ?? DEFAULT_PORT);
  if (!stateDir) throw new ResolverError("config_invalid", "缺少 LX_STATE_DIR", 500);
  if (!token) throw new ResolverError("config_invalid", "缺少 LX_TOKEN", 500);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new ResolverError("config_invalid", "PORT 非法", 500);
  }
  const logger = options.logger === undefined ? console : options.logger;
  const service = await createResolverService({
    ...options,
    dnsLookup: options.dnsLookup === undefined ? dnsLookupDefault : options.dnsLookup,
    stateDir,
    logger,
  });
  const server = createResolverHttpServer(service, { ...options, token, logger });
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
  emitLog(logger, Date.now, "info", "server_started", { port, scripts: service.health().scripts });
  return { service, server, port };
}

async function main() {
  let running;
  try {
    running = await startResolverServer({ env: process.env });
  } catch (error) {
    console.error(JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      service: RESOLVER_SERVICE_NAME,
      event: "startup_failed",
      code: String(error?.code || "startup_failed"),
      message: sanitizeText(error?.message || error),
    }));
    process.exitCode = 1;
    return;
  }
  const { service, server } = running;
  const shutdown = () => {
    service.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 3_000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGHUP", () => {
    void service.reload().catch((error) => {
      emitLog(console, Date.now, "warn", "reload_failed", {
        code: String(error?.code || "reload_failed"),
        message: sanitizeText(error?.message || error),
      });
    });
  });
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  void main();
}
