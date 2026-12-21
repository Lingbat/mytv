import { HttpError } from "./http";
import { safeFetchSample, safeFetchText, validateSourceUrl } from "./safe-fetch";

export interface VodCheckStep {
  name: string;
  ok: boolean;
  message: string;
}

export interface VodCheckResult {
  steps: VodCheckStep[];
  suggestedHost?: string;
}

export interface VodCheckInput {
  url: string;
  mediaHost: string;
  keyword: string;
}

type CmsRow = Record<string, unknown>;

interface MediaUrl {
  href: string;
  host: string;
}

interface ManifestResult {
  segment: MediaUrl;
  finalUrl: string;
}

const STEP_NAMES = ["MacCMS 搜索", "影片详情", "播放地址", "HLS 清单", "首分片"] as const;
const CMS_TIMEOUT_MS = 4_000;
const HLS_TIMEOUT_MS = 3_500;
const CMS_MAX_BYTES = 256 * 1024;
const HLS_MAX_BYTES = 64 * 1024;
const SAMPLE_LIMIT = 4_096;
const MEDIA_ID = /^\d{1,10}$/;

class CheckFailure extends Error {}

function newSteps(): VodCheckStep[] {
  return STEP_NAMES.map((name) => ({ name, ok: false, message: "未执行" }));
}

function finish(steps: VodCheckStep[], suggestedHost?: string): VodCheckResult {
  return suggestedHost ? { steps, suggestedHost } : { steps };
}

function failAt(steps: VodCheckStep[], index: number, message: string, suggestedHost?: string): VodCheckResult {
  steps[index] = { ...steps[index], ok: false, message };
  return finish(steps, suggestedHost);
}

function describeFetchFailure(error: unknown, fallback: string): string {
  if (error instanceof CheckFailure) return error.message;
  if (error instanceof HttpError) {
    if (error.code === "source_fetch_timeout") return "请求超时，请稍后重试";
    if (error.code === "playlist_too_large") return "响应内容超过安全上限";
    if (error.code === "too_many_redirects") return "远程地址发生重定向，已拒绝跟随";
    if (error.code === "unsafe_source_url" || error.code === "invalid_source_url") {
      return "地址未通过安全校验";
    }
  }
  return fallback;
}

function parseCmsBase(raw: string): URL | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = validateSourceUrl(raw.trim());
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

function cmsUrl(base: URL, params: Record<string, string>): string {
  const url = new URL(base.href);
  const query = new URLSearchParams(base.search);
  for (const [key, value] of Object.entries(params)) query.set(key, value);
  url.search = query.toString();
  return url.href;
}

async function fetchCmsRows(url: string): Promise<CmsRow[]> {
  const result = await safeFetchText(url, {
    httpsOnly: true,
    maxRedirects: 0,
    maxBytes: CMS_MAX_BYTES,
    timeoutMs: CMS_TIMEOUT_MS,
  });
  const text = result.text.replace(/^\uFEFF/, "").trimStart();
  if (!text) throw new CheckFailure("MacCMS 返回了空内容");
  if (/^(?:<!doctype\s+html|<html\b)/i.test(text)) {
    throw new CheckFailure("上游返回了 HTML 网页，不是 MacCMS JSON");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CheckFailure("上游返回的不是合法 MacCMS JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CheckFailure("MacCMS 响应结构不正确");
  }
  const list = (parsed as { list?: unknown }).list;
  if (!Array.isArray(list)) throw new CheckFailure("MacCMS 响应缺少影片列表");
  return list.filter((row): row is CmsRow => !!row && typeof row === "object" && !Array.isArray(row));
}

function rowId(row: CmsRow): string | null {
  const raw = row.vod_id;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 9_999_999_999) {
    return String(raw);
  }
  if (typeof raw === "string" && MEDIA_ID.test(raw.trim())) return raw.trim();
  return null;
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

function strictHttpsUrl(raw: string): URL | null {
  if (!raw || /[\r\n]/.test(raw)) return null;
  // Reject explicit user-info delimiters and parser-confusing backslashes even
  // when the URL parser would normalize them away.
  if (/^https?:\/\/[^/?#]*[@\\]/i.test(raw)) return null;
  try {
    const url = validateSourceUrl(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    return url;
  } catch {
    return null;
  }
}

function canonicalHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, "");
}

function mediaCandidates(raw: unknown): MediaUrl[] {
  const output: MediaUrl[] = [];
  const seen = new Set<string>();
  for (const rawUrl of playUrlCandidates(raw)) {
    const url = strictHttpsUrl(rawUrl);
    if (!url || !/\.m3u8$/i.test(url.pathname)) continue;
    const key = url.href;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({ href: url.href, host: canonicalHost(url.hostname) });
  }
  return output;
}

function normalizeMediaHost(raw: string): string | null {
  const input = raw.trim();
  if (!input || /[\s/?#\\@]/.test(input)) return null;
  let authority = input;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 0) return null;
    const rest = authority.slice(close + 1);
    if (rest && rest !== ":443") return null;
    authority = authority.slice(0, close + 1);
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon >= 0) {
      if (authority.indexOf(":") !== colon || authority.slice(colon + 1) !== "443") return null;
      authority = authority.slice(0, colon);
    }
  }
  if (!authority) return null;
  const canonicalAuthority = canonicalHost(authority);
  if (!canonicalAuthority || canonicalAuthority.endsWith(".")) return null;
  let url: URL;
  try {
    url = new URL(`https://${authority}/`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.pathname !== "/") {
    return null;
  }
  const host = canonicalHost(url.hostname);
  if (!host || host.endsWith(".") || host !== canonicalAuthority) return null;
  const check = strictHttpsUrl(`https://${host}/`);
  return check && canonicalHost(check.hostname) === host ? host : null;
}

function matchesConfirmedMedia(url: URL, confirmedHost: string): boolean {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    canonicalHost(url.hostname) === confirmedHost
  );
}

function manifestOrFailure(text: string): string[] {
  const normalized = text.replace(/^\uFEFF/, "");
  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(normalized)) {
    throw new CheckFailure("HLS 地址返回了 HTML 网页，不是播放清单");
  }
  const lines = normalized.split(/\r?\n/).map((line) => line.trim());
  const first = lines.find(Boolean);
  if (!first || !/^#EXTM3U(?:\s|$)/i.test(first)) {
    throw new CheckFailure("响应不是有效的 HLS 清单");
  }
  return lines;
}

function nextUri(lines: string[], afterIndex: number): string | null {
  for (let i = afterIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    if (!line.startsWith("#")) return line;
    if (/^#EXT-X-STREAM-INF:/i.test(line)) return null;
  }
  return null;
}

function resolveMediaUri(raw: string, baseUrl: string, host: string): MediaUrl | null {
  let resolved: URL;
  try {
    resolved = new URL(raw, baseUrl);
  } catch {
    return null;
  }
  if (!matchesConfirmedMedia(resolved, host)) return null;
  const checked = strictHttpsUrl(resolved.href);
  if (!checked || !matchesConfirmedMedia(checked, host)) return null;
  return { href: checked.href, host };
}

async function fetchManifest(url: string, host: string): Promise<ManifestResult> {
  if (!matchesConfirmedMedia(new URL(url), host)) throw new CheckFailure("HLS 地址与已确认媒体主机不一致");
  const first = await safeFetchText(url, {
    httpsOnly: true,
    maxRedirects: 0,
    maxBytes: HLS_MAX_BYTES,
    timeoutMs: HLS_TIMEOUT_MS,
  });
  let lines = manifestOrFailure(first.text);
  let base = first.finalUrl || url;
  let baseUrl = new URL(base);
  if (!matchesConfirmedMedia(baseUrl, host)) throw new CheckFailure("HLS 清单地址与已确认媒体主机不一致");

  const variantIndex = lines.findIndex((line) => /^#EXT-X-STREAM-INF:/i.test(line));
  if (variantIndex >= 0) {
    const variantRaw = nextUri(lines, variantIndex);
    if (!variantRaw) throw new CheckFailure("HLS 主清单缺少可用的变体地址");
    const variant = resolveMediaUri(variantRaw, base, host);
    if (!variant) throw new CheckFailure("HLS 变体地址与已确认媒体主机不一致");
    const second = await safeFetchText(variant.href, {
      httpsOnly: true,
      maxRedirects: 0,
      maxBytes: HLS_MAX_BYTES,
      timeoutMs: HLS_TIMEOUT_MS,
    });
    lines = manifestOrFailure(second.text);
    base = second.finalUrl || variant.href;
    baseUrl = new URL(base);
    if (!matchesConfirmedMedia(baseUrl, host)) {
      throw new CheckFailure("HLS 变体地址与已确认媒体主机不一致");
    }
    if (lines.some((line) => /^#EXT-X-STREAM-INF:/i.test(line))) {
      throw new CheckFailure("HLS 主清单层级过多，已停止检测");
    }
  }

  const segmentRaw = lines.find((line) => line && !line.startsWith("#"));
  if (!segmentRaw) throw new CheckFailure("HLS 清单中没有可检测的分片地址");
  const segment = resolveMediaUri(segmentRaw, base, host);
  if (!segment) throw new CheckFailure("HLS 分片地址与已确认媒体主机不一致");
  return { segment, finalUrl: base };
}

function hasTsSync(bytes: Uint8Array, start: number, stride: number, required: number): boolean {
  for (let i = 0; i < required; i += 1) {
    const at = start + i * stride;
    if (at >= bytes.length || bytes[at] !== 0x47) return false;
  }
  return true;
}

function isMpegTs(bytes: Uint8Array): boolean {
  // A bounded sample smaller than two packets can still be one complete packet.
  if (bytes.length >= 188 && bytes.length < 376 && bytes[0] === 0x47) return true;
  if (bytes.length >= 192 && bytes.length < 384 && bytes[4] === 0x47) return true;
  // Standard 188-byte TS packets, plus 192-byte M2TS packets with a 4-byte prefix.
  for (const stride of [188, 192]) {
    for (const start of [0, 4]) {
      if (start + stride < bytes.length && hasTsSync(bytes, start, stride, 2)) return true;
    }
    for (let start = 0; start < Math.min(192, bytes.length); start += 1) {
      if (hasTsSync(bytes, start, stride, 3)) return true;
    }
  }
  return false;
}

function boxSize(bytes: Uint8Array, offset: number): { size: number; header: number; empty: boolean } | null {
  if (offset + 8 > bytes.length) return null;
  const size32 =
    bytes[offset] * 0x1000000 +
    bytes[offset + 1] * 0x10000 +
    bytes[offset + 2] * 0x100 +
    bytes[offset + 3];
  if (size32 === 1) {
    if (offset + 16 > bytes.length) return null;
    let size = 0;
    for (let i = 8; i < 16; i += 1) size = size * 256 + bytes[offset + i];
    if (!Number.isSafeInteger(size) || size < 16) return null;
    return { size, header: 16, empty: false };
  }
  if (size32 === 0) return { size: 0, header: 8, empty: true };
  if (size32 < 8) return null;
  return { size: size32, header: 8, empty: false };
}

function boxType(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
}

function isFmp4(bytes: Uint8Array): boolean {
  const accepted = new Set(["ftyp", "styp", "moof"]);
  let offset = 0;
  for (let count = 0; count < 32 && offset + 8 <= bytes.length; count += 1) {
    const type = boxType(bytes, offset);
    if (!/^[\x20-\x7e]{4}$/.test(type)) return false;
    const box = boxSize(bytes, offset);
    if (!box) return false;
    if (accepted.has(type)) return true;
    if (box.empty) return false;
    const next = offset + box.size;
    if (!Number.isSafeInteger(next) || next > bytes.length) return false;
    offset = next;
  }
  return false;
}

function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = new TextDecoder("utf-8")
    .decode(bytes.subarray(0, Math.min(bytes.length, 512)))
    .replace(/^\uFEFF/, "")
    .trimStart()
    .toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<head") || head.startsWith("<body");
}

function mediaFormat(bytes: Uint8Array): "ts" | "fmp4" | "html" | null {
  const sample = bytes.subarray(0, SAMPLE_LIMIT);
  if (!sample.length) return null;
  if (looksLikeHtml(sample)) return "html";
  if (isMpegTs(sample)) return "ts";
  if (isFmp4(sample)) return "fmp4";
  return null;
}

/**
 * Diagnose one administrator-entered MacCMS source without executing plugins.
 * The result exposes only fixed messages and, when needed, a hostname for
 * explicit confirmation. It never includes full URLs, signatures or raw
 * upstream errors. A container signature is evidence of format only, not proof
 * that playback succeeds.
 */
export async function checkVod(input: VodCheckInput): Promise<VodCheckResult> {
  const steps = newSteps();
  const keyword = typeof input.keyword === "string" ? input.keyword.trim() : "";
  if (!keyword) return failAt(steps, 0, "请填写用于搜索的影片关键词");
  const base = parseCmsBase(input.url);
  if (!base) return failAt(steps, 0, "点播源地址未通过安全校验");

  let id: string;
  try {
    const rows = await fetchCmsRows(cmsUrl(base, { ac: "detail", wd: keyword, pg: "1" }));
    const found = rows.map((row) => ({ row, id: rowId(row) })).find((item) => item.id !== null);
    if (!found?.id) throw new CheckFailure("搜索未返回可用影片");
    id = found.id;
    steps[0] = { ...steps[0], ok: true, message: "搜索接口返回了可用影片" };
  } catch (error) {
    return failAt(steps, 0, describeFetchFailure(error, "MacCMS 搜索失败"));
  }

  let detail: CmsRow;
  try {
    const rows = await fetchCmsRows(cmsUrl(base, { ac: "detail", ids: id }));
    const found = rows.find((row) => rowId(row) === id);
    if (!found) throw new CheckFailure("详情接口未返回对应影片");
    detail = found;
    steps[1] = { ...steps[1], ok: true, message: "已按影片 ID 获取详情" };
  } catch (error) {
    return failAt(steps, 1, describeFetchFailure(error, "影片详情获取失败"));
  }

  const candidates = mediaCandidates(detail.vod_play_url);
  const mediaHostInput = typeof input.mediaHost === "string" ? input.mediaHost.trim() : "";
  if (!mediaHostInput) {
    if (!candidates.length) return failAt(steps, 2, "详情未包含合规的 HTTPS m3u8 播放地址");
    steps[2] = { ...steps[2], ok: true, message: "已提取 HTTPS m3u8 候选地址，尚未访问媒体" };
    steps[3] = { ...steps[3], ok: false, message: "请确认建议媒体主机后继续检测 HLS" };
    return finish(steps, candidates[0].host);
  }

  const confirmedHost = normalizeMediaHost(mediaHostInput);
  if (!confirmedHost) return failAt(steps, 2, "媒体主机格式无效或不是 HTTPS 默认端口");
  const selected = candidates.find((candidate) => candidate.host === confirmedHost);
  if (!selected) return failAt(steps, 2, "未找到与已确认媒体主机精确匹配的 HTTPS m3u8 地址");
  steps[2] = { ...steps[2], ok: true, message: "播放地址与已确认媒体主机匹配" };

  let manifest: ManifestResult;
  try {
    manifest = await fetchManifest(selected.href, confirmedHost);
    steps[3] = { ...steps[3], ok: true, message: "HLS 清单可读取并包含分片" };
  } catch (error) {
    return failAt(steps, 3, describeFetchFailure(error, "HLS 清单检测失败"));
  }

  try {
    const raw = await safeFetchSample(manifest.segment.href);
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const format = mediaFormat(bytes);
    if (format === "html") throw new CheckFailure("首分片返回 HTML 网页，不是媒体数据");
    if (!format) throw new CheckFailure("首分片不是受支持的 MPEG-TS 或 fMP4 格式");
    steps[4] = {
      ...steps[4],
      ok: true,
      message: `首分片具有 ${format === "ts" ? "MPEG-TS" : "fMP4"} 容器特征（仅格式检测）`,
    };
    return finish(steps);
  } catch (error) {
    return failAt(steps, 4, describeFetchFailure(error, "首分片检测失败"));
  }
}
