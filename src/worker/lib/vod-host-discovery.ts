import { parseCms } from "./cms-format";
import { HttpError } from "./http";
import { safeFetchText } from "./safe-fetch";
import {
  MAX_MEDIA_HOSTS_PER_SOURCE,
  normalizeCatalogUrl,
  normalizeMediaHost,
} from "./vod-registry";

export interface VodHostDiscoveryResult {
  mediaHosts: string[];
  metadataHosts: string[];
  manifestHosts: string[];
  manifestsRead: number;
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
const CMS_TIMEOUT_MS = 4_000;
const HLS_MAX_BYTES = 64 * 1024;
const HLS_TIMEOUT_MS = 3_500;
const MAX_CMS_ROWS = 40;
const MAX_MANIFEST_METADATA_HOSTS = 2;
const MAX_MANIFEST_REQUESTS = 3;

const NO_MEDIA_MESSAGE = "CMS 未返回可自动识别的 HTTPS m3u8/mp4 播放地址";
const MANIFEST_UNRESOLVED_MESSAGE =
  "已从 CMS 获取播放地址，但读取 HLS 清单确认媒体主机失败，请稍后重试";
const CMS_READ_FAILED_MESSAGE =
  "读取该来源 CMS 元数据失败，无法自动确认媒体主机，请稍后重试";

function unresolved(message: string): HttpError {
  return new HttpError(422, "vod_media_host_unresolved", message);
}

function cmsReadFailed(): HttpError {
  return new HttpError(502, "vod_media_host_unresolved", CMS_READ_FAILED_MESSAGE);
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

async function fetchCmsRows(base: string): Promise<CmsRow[]> {
  const detail = await fetchCmsRowsOnce(cmsRequestUrl(base, "detail"));
  if (detail.rows !== null && detail.rows.length > 0) return detail.rows;

  // Some MacCMS deployments only return catalogues for videolist. Retry once,
  // even when the first request failed. If both reads fail, surface a redacted
  // 502 instead of misreporting a metadata outage as "no media candidates".
  const videolist = await fetchCmsRowsOnce(cmsRequestUrl(base, "videolist"));
  if (videolist.rows !== null) return videolist.rows;
  if (detail.rows !== null) return detail.rows;
  throw cmsReadFailed();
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

export async function discoverVodMediaHosts(options: {
  url: string;
}): Promise<VodHostDiscoveryResult> {
  const base = normalizeCatalogUrl(options?.url);
  const rows = await fetchCmsRows(base);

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
    throw unresolved(MANIFEST_UNRESOLVED_MESSAGE);
  }

  const mediaHosts = [...metadataHosts];
  for (const host of manifestHosts) {
    if (mediaHosts.length >= MAX_MEDIA_HOSTS_PER_SOURCE) break;
    if (!mediaHosts.includes(host)) mediaHosts.push(host);
  }

  return {
    mediaHosts,
    metadataHosts,
    manifestHosts,
    manifestsRead,
  };
}
