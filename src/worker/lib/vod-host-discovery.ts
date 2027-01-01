import { parseCms } from "./cms-format";
import { HttpError } from "./http";
import { safeFetchText } from "./safe-fetch";
import {
  MAX_MEDIA_HOSTS_PER_SOURCE,
  catalogUrlKey,
  normalizeCatalogUrl,
  normalizeMediaHost,
} from "./vod-registry";

export interface VodHostDiscoveryResult {
  mediaHosts: string[];
  metadataHosts: string[];
  manifestHosts: string[];
  manifestsRead: number;
  fallback?: boolean;
}

type CmsRow = Record<string, unknown>;

interface ResolvedHostUrl {
  url: URL;
  host: string;
}

interface ManifestRead {
  lines: string[];
  baseUrl: string;
}

// Real MacCMS detail lists can exceed 256 KiB; align with the 3 MiB catalogue
// response boundary used by routes/vod.ts. HLS manifests keep their 64 KiB cap.
const CMS_MAX_BYTES = 3 * 1024 * 1024;
const CMS_TIMEOUT_MS = 12_000;
const HLS_MAX_BYTES = 64 * 1024;
const HLS_TIMEOUT_MS = 3_500;
const MAX_CMS_ROWS = 40;
const MAX_MANIFEST_METADATA_HOSTS = 2;
const MAX_MANIFEST_REQUESTS = 3;

const NO_MEDIA_MESSAGE = "CMS 未返回可自动识别的 HTTPS m3u8/mp4 播放地址";
const MANIFEST_UNRESOLVED_MESSAGE =
  "已从 CMS 获取播放地址，但读取 HLS 清单确认媒体主机失败，请稍后重试";

const CMS_FAILURE_MESSAGES = {
  source_dns_unavailable: "域名安全预检暂不可用",
  source_fetch_timeout: "请求超时",
  source_fetch_failed: "源站请求失败",
  playlist_too_large: "响应超过大小上限",
  too_many_redirects: "源站重定向已拒绝",
  unsafe_source_url: "地址未通过安全校验",
  invalid_source_url: "地址未通过安全校验",
  response_parse_failed: "响应解析失败",
} as const;

type CmsFailureCode = keyof typeof CMS_FAILURE_MESSAGES;

// Only add mappings backed by verified live evidence. 百度 C09 is shared by
// 老刘备 and 小马 and is the only verified mapping today.
const KNOWN_VOD_MEDIA_HOSTS = new Map<string, readonly string[]>([
  [
    catalogUrlKey("https://api.apibdzy.com/api.php/provide/vod/"),
    [
      "b3.bdzybf22.com",
      "tsb3.bdzybf22.com",
      "b2.bdzybf22.com",
      "vod6.bdzybf11.com",
    ],
  ],
]);

function unresolved(message: string): HttpError {
  return new HttpError(422, "vod_media_host_unresolved", message);
}

function cmsFailureCode(error: unknown): CmsFailureCode {
  if (error instanceof HttpError) {
    switch (error.code) {
      case "source_dns_unavailable":
        return "source_dns_unavailable";
      case "source_fetch_timeout":
        return "source_fetch_timeout";
      case "source_fetch_failed":
        return "source_fetch_failed";
      case "playlist_too_large":
        return "playlist_too_large";
      case "too_many_redirects":
        return "too_many_redirects";
      case "unsafe_source_url":
        return "unsafe_source_url";
      case "invalid_source_url":
        return "invalid_source_url";
    }
  }
  return "response_parse_failed";
}

function cmsReadFailed(errors: readonly unknown[]): HttpError {
  const mappedCodes = errors.map(cmsFailureCode);
  const codes = [...new Set(mappedCodes.length > 0 ? mappedCodes : ["response_parse_failed" as const])];
  const reasons = [...new Set(codes.map((code) => CMS_FAILURE_MESSAGES[code]))];
  console.error("vod_host_discovery_cms_failed", JSON.stringify({ reasons: codes }));
  return new HttpError(
    502,
    "vod_media_host_unresolved",
    `读取该来源 CMS 元数据失败（${reasons.join("、")}），请稍后重试`,
  );
}

function knownMediaHostsForCatalog(base: string): string[] {
  let configured: readonly string[] | undefined;
  try {
    configured = KNOWN_VOD_MEDIA_HOSTS.get(catalogUrlKey(base));
  } catch {
    return [];
  }
  if (!configured) return [];
  const hosts: string[] = [];
  for (const candidate of configured) {
    if (hosts.length >= MAX_MEDIA_HOSTS_PER_SOURCE) break;
    try {
      const host = normalizeMediaHost(candidate);
      if (!hosts.includes(host)) hosts.push(host);
    } catch {
      /* ignore invalid static entries instead of trusting malformed config */
    }
  }
  return hosts;
}

function decodePlayUrl(value: string): string {
  return value.replace(/&amp;/gi, "&").trim();
}

function playUrlCandidates(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  const output: string[] = [];
  for (const group of decodePlayUrl(raw).split("$$$")) {
    for (const episode of group.split("#")) {
      const scheme = episode.search(/https?:\/\//i);
      const dollar = episode.indexOf("$");
      const candidate = decodePlayUrl(
        scheme >= 0 ? episode.slice(scheme) : dollar >= 0 ? episode.slice(dollar + 1) : episode,
      );
      if (candidate) output.push(candidate);
    }
  }
  return output;
}

/**
 * Resolve one absolute or relative media URI and require an exact public HTTPS
 * host with default port and no credentials or trailing dot.
 */
function resolveStrictHttpsUrl(raw: string, base?: string): ResolvedHostUrl | null {
  const value = raw.trim();
  if (!value || /[\u0000-\u001f\u007f\\]/.test(value)) return null;
  const authority = value.match(/^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/?#]*)/i);
  // Catch empty user-info such as https://@host, which WHATWG URL normalizes away.
  if (authority && authority[1].includes("@")) return null;

  let url: URL;
  try {
    url = base === undefined ? new URL(value) : new URL(value, base);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (url.hostname.endsWith(".")) return null;

  let host: string;
  try {
    host = normalizeMediaHost(url.hostname);
  } catch {
    return null;
  }
  return { url, host };
}

function cmsRequestUrl(base: string, ac: "detail" | "videolist"): string {
  const url = new URL(base);
  url.search = "";
  url.searchParams.set("ac", ac);
  url.searchParams.set("pg", "1");
  return url.href;
}

async function fetchCmsRowsOnce(
  url: string,
): Promise<{ rows: CmsRow[] | null; error: unknown }> {
  try {
    const result = await safeFetchText(url, {
      httpsOnly: true,
      maxRedirects: 0,
      maxBytes: CMS_MAX_BYTES,
      timeoutMs: CMS_TIMEOUT_MS,
    });
    if (typeof result.text !== "string") {
      return { rows: null, error: new Error("CMS response text unavailable") };
    }
    const text = result.text.replace(/^\uFEFF/, "").trimStart();
    if (!text || /^(?:<!doctype\s+html|<html\b)/i.test(text)) {
      return { rows: null, error: new Error("CMS response is empty or HTML") };
    }
    return { rows: parseCms(text).list, error: null };
  } catch (error) {
    return { rows: null, error };
  }
}

interface CmsLookup {
  rows: CmsRow[] | null;
  errors: unknown[];
}

async function fetchCmsRows(base: string): Promise<CmsLookup> {
  const detail = await fetchCmsRowsOnce(cmsRequestUrl(base, "detail"));
  if (detail.rows !== null && detail.rows.length > 0) return { rows: detail.rows, errors: [] };

  // Some MacCMS deployments only return catalogues for videolist. Retry once,
  // even when the first request failed. If both reads fail, surface a redacted
  // diagnostic instead of misreporting a metadata outage as "no media
  // candidates".
  const videolist = await fetchCmsRowsOnce(cmsRequestUrl(base, "videolist"));
  if (videolist.rows !== null) return { rows: videolist.rows, errors: [] };
  if (detail.rows !== null) return { rows: detail.rows, errors: [] };
  return { rows: null, errors: [detail.error, videolist.error] };
}

function parseManifestLines(text: unknown): string[] | null {
  if (typeof text !== "string") return null;
  const normalized = text.replace(/^\uFEFF/, "");
  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(normalized)) return null;
  const lines = normalized.split(/\r?\n/).map((line) => line.trim());
  const first = lines.find(Boolean);
  if (!first || !/^#EXTM3U(?:\s|$)/i.test(first)) return null;
  return lines;
}

function isMasterPlaylist(lines: string[]): boolean {
  return lines.some((line) => /^#EXT-X-STREAM-INF(?::|$)/i.test(line));
}

function firstVariantUri(lines: string[]): string | null {
  const index = lines.findIndex((line) => /^#EXT-X-STREAM-INF(?::|$)/i.test(line));
  if (index < 0) return null;
  for (let i = index + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    if (line.startsWith("#")) {
      if (/^#EXT-X-STREAM-INF(?::|$)/i.test(line)) return null;
      continue;
    }
    return line;
  }
  return null;
}

function orderMediaHosts(
  metadataHosts: string[],
  manifestHosts: string[],
  fallbackHosts: string[] = [],
): string[] {
  const ordered: string[] = [];
  const add = (host: string): void => {
    if (ordered.length >= MAX_MEDIA_HOSTS_PER_SOURCE || ordered.includes(host)) return;
    ordered.push(host);
  };
  if (metadataHosts[0]) add(metadataHosts[0]);
  for (const host of manifestHosts) add(host);
  for (const host of fallbackHosts) add(host);
  for (const host of metadataHosts.slice(1)) add(host);
  return ordered;
}

export async function discoverVodMediaHosts(options: {
  url: string;
}): Promise<VodHostDiscoveryResult> {
  const base = normalizeCatalogUrl(options?.url);
  const knownHosts = knownMediaHostsForCatalog(base);
  const cms = await fetchCmsRows(base);
  if (cms.rows === null) {
    if (knownHosts.length > 0) {
      return {
        mediaHosts: [...knownHosts],
        metadataHosts: [],
        manifestHosts: [],
        manifestsRead: 0,
        fallback: true,
      };
    }
    throw cmsReadFailed(cms.errors);
  }
  const rows = cms.rows;

  const metadataHosts: string[] = [];
  const firstManifestByHost = new Map<string, string>();
  let hasM3u8Candidate = false;

  for (const row of rows.slice(0, MAX_CMS_ROWS)) {
    for (const candidate of playUrlCandidates(row.vod_play_url)) {
      const resolved = resolveStrictHttpsUrl(candidate);
      if (!resolved) continue;
      const isM3u8 = /\.m3u8$/i.test(resolved.url.pathname);
      const isMp4 = /\.mp4$/i.test(resolved.url.pathname);
      if (!isM3u8 && !isMp4) continue;

      const known = metadataHosts.includes(resolved.host);
      if (!known && metadataHosts.length >= MAX_MEDIA_HOSTS_PER_SOURCE) continue;
      if (!known) metadataHosts.push(resolved.host);

      if (isM3u8) {
        hasM3u8Candidate = true;
        if (!firstManifestByHost.has(resolved.host)) {
          firstManifestByHost.set(resolved.host, resolved.url.href);
        }
      }
    }
  }

  if (metadataHosts.length === 0) throw unresolved(NO_MEDIA_MESSAGE);

  if (!hasM3u8Candidate) {
    return {
      mediaHosts: [...metadataHosts],
      metadataHosts,
      manifestHosts: [],
      manifestsRead: 0,
    };
  }

  const manifestHosts: string[] = [];
  let manifestRequests = 0;
  let manifestsRead = 0;

  const addManifestHost = (host: string): void => {
    if (manifestHosts.length >= MAX_MEDIA_HOSTS_PER_SOURCE || manifestHosts.includes(host)) return;
    manifestHosts.push(host);
  };

  const collectHostsFromManifest = (lines: string[], baseUrl: string): void => {
    for (const line of lines) {
      if (!line) continue;
      if (!line.startsWith("#")) {
        const resolved = resolveStrictHttpsUrl(line, baseUrl);
        if (resolved) addManifestHost(resolved.host);
        continue;
      }
      for (const match of line.matchAll(/\bURI="([^"]*)"/gi)) {
        const uri = match[1].trim();
        if (!uri) continue;
        const resolved = resolveStrictHttpsUrl(uri, baseUrl);
        if (resolved) addManifestHost(resolved.host);
      }
    }
  };

  const readManifest = async (url: string): Promise<ManifestRead | null> => {
    if (manifestRequests >= MAX_MANIFEST_REQUESTS) return null;
    manifestRequests += 1;
    try {
      const result = await safeFetchText(url, {
        httpsOnly: true,
        maxRedirects: 0,
        maxBytes: HLS_MAX_BYTES,
        timeoutMs: HLS_TIMEOUT_MS,
      });
      const lines = parseManifestLines(result.text);
      if (!lines) return null;
      manifestsRead += 1;
      const baseUrl = result.finalUrl || url;
      collectHostsFromManifest(lines, baseUrl);
      return { lines, baseUrl };
    } catch {
      return null;
    }
  };

  const metadataTaskUrls = metadataHosts
    .map((host) => firstManifestByHost.get(host))
    .filter((url): url is string => typeof url === "string")
    .slice(0, MAX_MANIFEST_METADATA_HOSTS);

  for (const manifestUrl of metadataTaskUrls) {
    const first = await readManifest(manifestUrl);
    if (!first || !isMasterPlaylist(first.lines)) continue;
    if (manifestRequests >= MAX_MANIFEST_REQUESTS) continue;

    const variantRaw = firstVariantUri(first.lines);
    if (!variantRaw) continue;
    const variant = resolveStrictHttpsUrl(variantRaw, first.baseUrl);
    if (!variant) continue;
    await readManifest(variant.url.href);
  }

  if (manifestsRead < 1 || manifestHosts.length < 1) {
    if (knownHosts.length > 0) {
      return {
        mediaHosts: orderMediaHosts(metadataHosts, manifestHosts, knownHosts),
        metadataHosts,
        manifestHosts,
        manifestsRead,
        fallback: true,
      };
    }
    throw unresolved(MANIFEST_UNRESOLVED_MESSAGE);
  }

  return {
    mediaHosts: orderMediaHosts(metadataHosts, manifestHosts),
    metadataHosts,
    manifestHosts,
    manifestsRead,
  };
}
