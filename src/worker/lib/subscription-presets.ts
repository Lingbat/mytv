import { HttpError } from "./http";
import { providerOperations } from "./media-contract";
import { MAX_FETCH_BYTES, safeFetchBytes } from "./safe-fetch";
import { decodeRemoteText } from "./text-encoding";
import {
  inspectSource,
  validateSubscriptionConfigUrl,
  type SourceInspection,
  type SourceInspectionPreset,
} from "./source-inspect";

/**
 * Fixed TVBox / 影视仓 entry points. These are intentionally a small,
 * explicit registry rather than a generic plugin host: each parser only reads
 * configuration bytes, never executes scripts/plugins or proxies media.
 */
export type SubscriptionPresetParser =
  | "image-tail-base64-jsonc"
  | "jsonc"
  | "json"
  | "jsonc-loose-newlines"
  | "html-portal";

export interface SubscriptionPresetMetadata {
  key: string;
  group: string;
  name: string;
  description: string;
}

export interface SubscriptionPreset extends SubscriptionPresetMetadata {
  url: string;
  parser: SubscriptionPresetParser;
}

export const SUBSCRIPTION_PRESETS = [
  {
    key: "fantaiying",
    group: "饭太硬",
    name: "饭太硬",
    description: "读取饭太硬固定入口，提取图片末尾的 Base64 JSONC 配置",
    url: "http://www.饭太硬.net/tv",
    parser: "image-tail-base64-jsonc",
  },
  {
    key: "laoliubei",
    group: "老刘备",
    name: "老刘备",
    description: "读取老刘备固定入口的 JSONC 配置",
    url: "https://raw.liucn.cc/box/m.json",
    parser: "jsonc",
  },
  {
    key: "xiaohezi-multi",
    group: "小盒子",
    name: "小盒子 · 多仓",
    description: "读取小盒子多仓索引（严格 JSON，跟随固定入口跳转）",
    url: "http://xhztv.top/dc",
    parser: "json",
  },
  {
    key: "xiaohezi-4k",
    group: "小盒子",
    name: "小盒子 · 4K",
    description: "读取小盒子 4K 配置（JSONC，仅此入口修复字符串内裸换行）",
    url: "http://xhztv.top/4k.json",
    parser: "jsonc-loose-newlines",
  },
  {
    key: "xiaohezi-single",
    group: "小盒子",
    name: "小盒子 · 单仓",
    description: "读取小盒子单仓配置（严格 JSON，跟随固定入口跳转）",
    url: "http://xhztv.top/xhz",
    parser: "json",
  },
  {
    key: "xiaoma",
    group: "小马",
    name: "小马",
    description: "读取小马固定入口（UTF-8 BOM 严格 JSON）",
    url: "https://szyyds.cn/tv/x.json",
    parser: "json",
  },
  {
    key: "feimao",
    group: "肥猫",
    name: "肥猫",
    description: "读取肥猫门户并列出主用/备用配置入口，不自动递归",
    url: "http://肥猫.net/",
    parser: "html-portal",
  },
] as const satisfies readonly SubscriptionPreset[];

export function listSubscriptionPresets(): SubscriptionPresetMetadata[] {
  return SUBSCRIPTION_PRESETS.map((preset) => ({
    key: preset.key,
    group: preset.group,
    name: preset.name,
    description: preset.description,
  }));
}

export function getSubscriptionPreset(key: string): SubscriptionPreset | undefined {
  return SUBSCRIPTION_PRESETS.find((preset) => preset.key === key);
}

export function subscriptionPresetMetadata(preset: SubscriptionPreset): SourceInspectionPreset {
  return {
    key: preset.key,
    group: preset.group,
    name: preset.name,
    parser: preset.parser,
  };
}

function normalizedPresetPath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/";
}

/**
 * Match one saved/remote URL to a fixed entry by host+port+path. HTTP and
 * HTTPS are treated as the same entry so the dedicated parser can be selected
 * for either protocol; callers still fetch the exact requested/saved URL and
 * never rewrite its protocol. URL parsing canonicalizes IDN hosts, and
 * xhztv's `/dc/` and `/xhz/` redirect forms match their preset paths. Queries
 * are not part of a fixed entry and do not match.
 */
export function findSubscriptionPresetByUrl(rawUrl: string): SubscriptionPreset | null {
  let target: URL;
  try {
    target = validateSubscriptionConfigUrl(rawUrl);
  } catch {
    return null;
  }
  if (target.search) return null;
  for (const preset of SUBSCRIPTION_PRESETS) {
    let expected: URL;
    try {
      expected = validateSubscriptionConfigUrl(preset.url);
    } catch {
      continue;
    }
    if (
      target.hostname !== expected.hostname
      || target.port !== expected.port
      || normalizedPresetPath(target.pathname) !== normalizedPresetPath(expected.pathname)
    ) {
      continue;
    }
    return preset;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Image tail payload extraction                                               */
/* -------------------------------------------------------------------------- */

const DEFAULT_MAX_IMAGE_GAP_BYTES = 4096;

export interface ImageTailPayloadOptions {
  /** Decoded payload cap; defaults to the same 1 MiB fetch limit. */
  maxBytes?: number;
  /** Printable bytes allowed between the image terminator and `**`. */
  maxGapBytes?: number;
}

function payloadError(code: string, message: string): HttpError {
  return new HttpError(422, code, message);
}

function hasPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) return false;
  }
  return true;
}

function readU32Le(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]
    | (bytes[offset + 1] << 8)
    | (bytes[offset + 2] << 16)
    | (bytes[offset + 3] << 24)
  ) >>> 0;
}

function findJpegEnd(bytes: Uint8Array): number | null {
  if (!hasPrefix(bytes, [0xff, 0xd8])) return null;
  for (let index = bytes.length - 2; index >= 2; index -= 1) {
    if (bytes[index] === 0xff && bytes[index + 1] === 0xd9) return index + 2;
  }
  throw payloadError("preset_payload_invalid_image", "JPEG 图片缺少 EOI 结束标记");
}

function skipGifSubBlocks(bytes: Uint8Array, start: number): number {
  let offset = start;
  for (;;) {
    if (offset >= bytes.length) {
      throw payloadError("preset_payload_invalid_image", "GIF 图片块结构不完整");
    }
    const length = bytes[offset];
    offset += 1;
    if (length === 0) return offset;
    if (offset + length > bytes.length) {
      throw payloadError("preset_payload_invalid_image", "GIF 图片块长度超出文件范围");
    }
    offset += length;
  }
}

function findGifEnd(bytes: Uint8Array): number | null {
  if (bytes.length < 6) return null;
  const signature = new TextDecoder("ascii").decode(bytes.subarray(0, 6));
  if (signature !== "GIF87a" && signature !== "GIF89a") return null;
  if (bytes.length < 13) {
    throw payloadError("preset_payload_invalid_image", "GIF 图片头不完整");
  }
  let offset = 13;
  const packed = bytes[10];
  if (packed & 0x80) {
    offset += 3 * (1 << ((packed & 0x07) + 1));
  }
  if (offset > bytes.length) {
    throw payloadError("preset_payload_invalid_image", "GIF 全局调色板超出文件范围");
  }

  for (;;) {
    if (offset >= bytes.length) {
      throw payloadError("preset_payload_invalid_image", "GIF 图片缺少 trailer 结束标记");
    }
    const introducer = bytes[offset];
    offset += 1;
    if (introducer === 0x3b) return offset;
    if (introducer === 0x21) {
      if (offset >= bytes.length) {
        throw payloadError("preset_payload_invalid_image", "GIF 扩展块不完整");
      }
      offset += 1; // extension label
      offset = skipGifSubBlocks(bytes, offset);
      continue;
    }
    if (introducer === 0x2c) {
      if (offset + 9 > bytes.length) {
        throw payloadError("preset_payload_invalid_image", "GIF 图像描述块不完整");
      }
      const imagePacked = bytes[offset + 8];
      offset += 9;
      if (imagePacked & 0x80) {
        offset += 3 * (1 << ((imagePacked & 0x07) + 1));
      }
      if (offset >= bytes.length) {
        throw payloadError("preset_payload_invalid_image", "GIF 图像数据不完整");
      }
      offset += 1; // LZW minimum code size
      offset = skipGifSubBlocks(bytes, offset);
      continue;
    }
    throw payloadError("preset_payload_invalid_image", "GIF 图片包含无法识别的数据块");
  }
}

function findBmpEnd(bytes: Uint8Array): number | null {
  if (!hasPrefix(bytes, [0x42, 0x4d])) return null;
  if (bytes.length < 14) {
    throw payloadError("preset_payload_invalid_image", "BMP 图片头不完整");
  }
  const fileSize = readU32Le(bytes, 2);
  if (fileSize < 14 || fileSize > bytes.length) {
    throw payloadError("preset_payload_invalid_image", "BMP 图片长度字段无效");
  }
  return fileSize;
}

function isPrintableGapByte(value: number): boolean {
  return (value >= 0x20 && value <= 0x7e) || value === 0x09 || value === 0x0a || value === 0x0d;
}

function findPayloadMarker(bytes: Uint8Array, start: number, maxGapBytes: number): number {
  let offset = start;
  let gap = 0;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] === 0x2a && bytes[offset + 1] === 0x2a) return offset + 2;
    if (!isPrintableGapByte(bytes[offset]) || gap >= maxGapBytes) break;
    offset += 1;
    gap += 1;
  }
  throw payloadError("preset_payload_missing_marker", "图片尾载荷缺少 ** 分隔标记");
}

function decodeBase64Payload(raw: Uint8Array, maxBytes: number): Uint8Array {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw payloadError("preset_payload_invalid_base64", "图片尾载荷 Base64 解码失败");
  }
  const compact = text.replace(/[ \t\r\n]+/g, "");
  if (
    !compact
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)
    || compact.indexOf("=") >= 0 && compact.indexOf("=") < compact.length - 2
  ) {
    throw payloadError("preset_payload_invalid_base64", "图片尾载荷 Base64 解码失败");
  }
  const withoutPadding = compact.replace(/=+$/, "");
  if (!withoutPadding || withoutPadding.length % 4 === 1) {
    throw payloadError("preset_payload_invalid_base64", "图片尾载荷 Base64 解码失败");
  }
  const padded = withoutPadding + "=".repeat((4 - (withoutPadding.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw payloadError("preset_payload_invalid_base64", "图片尾载荷 Base64 解码失败");
  }
  if (binary.length > maxBytes) {
    throw new HttpError(413, "preset_payload_too_large", "图片尾载荷超过 1 MiB 限制");
  }
  const decoded = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    decoded[index] = binary.charCodeAt(index) & 0xff;
  }
  return decoded;
}

/**
 * Return the decoded bytes after a JPEG/GIF/BMP image terminator, printable
 * gap, `**` marker and Base64 payload. GIF blocks are walked structurally so
 * a fake 0x3B inside image data is never mistaken for the trailer.
 */
export function extractImageTailPayload(
  bytes: Uint8Array,
  options: ImageTailPayloadOptions = {},
): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length < 2) {
    throw payloadError("preset_payload_invalid_image", "无法识别图片尾载荷：内容不是有效图片");
  }
  const maxBytes = options.maxBytes ?? MAX_FETCH_BYTES;
  const maxGapBytes = options.maxGapBytes ?? DEFAULT_MAX_IMAGE_GAP_BYTES;
  const end = findJpegEnd(bytes) ?? findGifEnd(bytes) ?? findBmpEnd(bytes);
  if (end === null) {
    throw payloadError("preset_payload_invalid_image", "无法识别图片尾载荷：仅支持 JPEG、GIF 或 BMP 图片");
  }
  const payloadStart = findPayloadMarker(bytes, end, maxGapBytes);
  return decodeBase64Payload(bytes.subarray(payloadStart), maxBytes);
}

/** Decode the extracted image-tail payload as strict UTF-8 configuration text. */
export function decodeImageTailConfig(
  bytes: Uint8Array,
  options: ImageTailPayloadOptions = {},
): string {
  const payload = extractImageTailPayload(bytes, options);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(payload).replace(/^\uFEFF/, "");
  } catch {
    throw payloadError("preset_payload_invalid_text", "图片尾载荷不是有效的 UTF-8 配置文本");
  }
}

export function isImagePayload(bytes: Uint8Array, contentType?: string): boolean {
  return hasPrefix(bytes, [0xff, 0xd8])
    || (bytes.length >= 6 && /^GIF8[79]a$/.test(new TextDecoder("ascii").decode(bytes.subarray(0, 6))))
    || hasPrefix(bytes, [0x42, 0x4d])
    || /^image\//i.test(contentType ?? "");
}

/* -------------------------------------------------------------------------- */
/* FatCat portal parsing                                                      */
/* -------------------------------------------------------------------------- */

const MAX_PORTAL_ENTRIES = 500;
const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function portalError(code: string, message: string): HttpError {
  return new HttpError(422, code, message);
}

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, raw: string) => {
    if (raw[0] === "#") {
      const hex = raw[1] === "x" || raw[1] === "X";
      const codePoint = Number.parseInt(raw.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match;
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) return match;
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return match;
      }
    }
    return NAMED_HTML_ENTITIES[raw.toLowerCase()] ?? match;
  });
}

function stripHtmlForText(input: string): string {
  return input
    .replace(/<(?:br|\/p|\/div|\/h[1-6])\b[^>]*>/gi, " ")
    .replace(/<[^>]*>/g, " ");
}

function stripHtmlNoise(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*$/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*$/gi, " ");
}

function findTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let index = start; index < html.length; index += 1) {
    const ch = html[index];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return index;
    }
  }
  return -1;
}

function parseButtonAttributes(tag: string): Map<string, string> {
  const body = tag.replace(/^<\s*button\b/i, "").replace(/>\s*$/, "");
  const attrs = new Map<string, string>();
  const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body))) {
    attrs.set(match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

function h3Text(innerHtml: string): string | null {
  const match = /<h3\b[^>]*>([\s\S]*?)<\/h3\s*>/i.exec(innerHtml);
  if (!match) return null;
  const text = decodeHtmlEntities(stripHtmlForText(match[1]))
    .replace(/\s+/g, " ")
    .trim();
  return text || null;
}

function subscriptionEntryCapability() {
  return {
    runtime: "subscription" as const,
    label: "子订阅",
    supported: true,
    host: "mytv" as const,
    operations: providerOperations("subscription"),
  };
}

interface FatCatPortalButton {
  title: string;
  rawCopy: string | undefined;
}

function scanFatCatPortalButtons(html: string): FatCatPortalButton[] {
  if (typeof html !== "string" || !html.trim()) return [];
  const cleaned = stripHtmlNoise(html);
  const candidates: FatCatPortalButton[] = [];
  const buttonPattern = /<button\b/gi;
  const closePattern = /<\/button\s*>/gi;
  let match: RegExpExecArray | null;

  while ((match = buttonPattern.exec(cleaned))) {
    const openStart = match.index;
    const openEnd = findTagEnd(cleaned, openStart + 7);
    if (openEnd < 0) break;
    const openTag = cleaned.slice(openStart, openEnd + 1);
    const attrs = parseButtonAttributes(openTag);
    const classes = (attrs.get("class") ?? "").split(/\s+/).filter(Boolean);
    if (!classes.some((value) => value.toLowerCase() === "card-copy")) {
      buttonPattern.lastIndex = openEnd + 1;
      continue;
    }
    closePattern.lastIndex = openEnd + 1;
    const closeMatch = closePattern.exec(cleaned);
    if (!closeMatch) {
      buttonPattern.lastIndex = openEnd + 1;
      continue;
    }
    const closeStart = closeMatch.index;
    const inner = cleaned.slice(openEnd + 1, closeStart);
    buttonPattern.lastIndex = closeStart + closeMatch[0].length;

    const title = h3Text(inner);
    if (!title || !title.startsWith("肥猫")) continue;
    candidates.push({ title, rawCopy: attrs.get("data-copy") });
  }
  return candidates;
}

/**
 * Detect the FatCat HTML portal without executing scripts or fetching child
 * entries. Used by the ordinary URL path when a portal alias (for example
 * “主用一/主用二”) returns the same HTML page as the fixed portal URL.
 */
export function isFatCatPortalHtml(html: string): boolean {
  return scanFatCatPortalButtons(html).length > 0;
}

/**
 * Parse the FatCat HTML portal with a static tag scanner. Only
 * `button.card-copy` blocks whose `h3` starts with “肥猫” are selected; the
 * discovered configuration URLs are listed but never fetched recursively.
 */
export function parseFatCatPortal(
  html: string,
  baseUrl: string,
  preset: SubscriptionPreset = getSubscriptionPreset("feimao")!,
): SourceInspection {
  if (typeof html !== "string" || !html.trim()) {
    throw portalError("preset_portal_empty", "肥猫门户内容为空，未找到配置入口");
  }
  const candidates = scanFatCatPortalButtons(html);
  if (!candidates.length) {
    throw portalError("preset_portal_empty", "肥猫门户中未找到以“肥猫”开头的配置入口");
  }
  const base = validateSubscriptionConfigUrl(baseUrl);
  const entries: SourceInspection["entries"] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    const rawCopy = candidate.rawCopy;
    if (!rawCopy || !rawCopy.trim()) {
      throw portalError("preset_portal_invalid_entry", "肥猫入口缺少 data-copy 配置地址");
    }
    const copyValue = decodeHtmlEntities(rawCopy).trim();
    if (!copyValue) {
      throw portalError("preset_portal_invalid_entry", "肥猫入口缺少 data-copy 配置地址");
    }
    let resolved: URL;
    try {
      resolved = new URL(copyValue, base);
    } catch {
      throw portalError("preset_portal_invalid_entry", "肥猫入口的 data-copy 地址无效");
    }
    const configUrl = validateSubscriptionConfigUrl(resolved.href);
    configUrl.hash = "";
    const name = candidate.title.slice(0, 80);
    const dedupeKey = `${name}\u0000${configUrl.href}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (entries.length >= MAX_PORTAL_ENTRIES) {
      throw portalError("preset_portal_too_many", "肥猫门户入口超过 500 个，请拆分后再试");
    }
    entries.push({
      kind: "subscription",
      name,
      url: configUrl.href,
      reason: "肥猫门户配置入口，需单独分析",
      capability: subscriptionEntryCapability(),
    });
  }

  return {
    format: "multi",
    name: "肥猫",
    verificationLevel: "L2",
    entries,
    warnings: ["肥猫门户仅列出主用/备用配置入口，未自动递归读取子配置"],
    preset: subscriptionPresetMetadata(preset),
  };
}

/* -------------------------------------------------------------------------- */
/* Preset inspection                                                         */
/* -------------------------------------------------------------------------- */

function assertJsonPayload(text: string, preset: SubscriptionPreset): void {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return;
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return;
  throw new HttpError(422, "invalid_preset_payload", `${preset.name} 返回的内容不是 JSON 配置`);
}

function looksLikeJsonDocument(text: string): boolean {
  let index = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const length = text.length;
  for (;;) {
    while (index < length && /\s/.test(text[index])) index += 1;
    if (text[index] === "/" && text[index + 1] === "/") {
      index += 2;
      while (index < length && text[index] !== "\n" && text[index] !== "\r") index += 1;
      continue;
    }
    if (text[index] === "/" && text[index + 1] === "*") {
      const close = text.indexOf("*/", index + 2);
      if (close < 0) return false;
      index = close + 2;
      continue;
    }
    break;
  }
  return text[index] === "{" || text[index] === "[";
}

/** Parse a fixed-entry response already obtained through safeFetchBytes(). */
export function parseSubscriptionPresetBytes(
  preset: SubscriptionPreset,
  bytes: Uint8Array,
  finalUrl: string = preset.url,
  contentType?: string,
): SourceInspection {
  let inspection: SourceInspection;
  switch (preset.parser) {
    case "image-tail-base64-jsonc": {
      const text = decodeImageTailConfig(bytes);
      if (!looksLikeJsonDocument(text)) {
        throw new HttpError(422, "invalid_preset_payload", `${preset.name} 返回的内容不是 JSONC 配置`);
      }
      inspection = inspectSource(text, finalUrl, { jsonMode: "jsonc" });
      break;
    }
    case "jsonc": {
      const decoded = decodeRemoteText(bytes, contentType);
      if (!looksLikeJsonDocument(decoded.text)) {
        throw new HttpError(422, "invalid_preset_payload", `${preset.name} 返回的内容不是 JSONC 配置`);
      }
      inspection = inspectSource(decoded.text, finalUrl, { jsonMode: "jsonc" });
      break;
    }
    case "jsonc-loose-newlines": {
      const decoded = decodeRemoteText(bytes, contentType);
      if (!looksLikeJsonDocument(decoded.text)) {
        throw new HttpError(422, "invalid_preset_payload", `${preset.name} 返回的内容不是 JSONC 配置`);
      }
      inspection = inspectSource(decoded.text, finalUrl, {
        jsonMode: "jsonc",
        repairRawStringControls: true,
      });
      break;
    }
    case "json": {
      const decoded = decodeRemoteText(bytes, contentType);
      assertJsonPayload(decoded.text, preset);
      inspection = inspectSource(decoded.text, finalUrl, { jsonMode: "strict" });
      break;
    }
    case "html-portal": {
      const decoded = decodeRemoteText(bytes, contentType);
      inspection = parseFatCatPortal(decoded.text, finalUrl, preset);
      break;
    }
    default:
      throw new HttpError(422, "invalid_preset_parser", "固定入口解析器未配置");
  }
  inspection.preset = subscriptionPresetMetadata(preset);
  return inspection;
}

export interface PresetInspectionResult {
  remoteUrl: string;
  inspection: SourceInspection;
}

async function fetchPresetBytes(preset: SubscriptionPreset, requestUrl: string) {
  return safeFetchBytes(requestUrl, {
    maxBytes: MAX_FETCH_BYTES,
    validateUrl: (url) => {
      validateSubscriptionConfigUrl(url.href);
    },
  });
}

/**
 * Fetch one fixed entry through safeFetchBytes (SSRF, redirect-hop policy and
 * 1 MiB cap) and parse it with the preset's dedicated parser. The saved
 * remote URL remains the canonical fixed URL, not a redirect target.
 */
export async function inspectSubscriptionPreset(
  presetOrKey: string | SubscriptionPreset,
): Promise<PresetInspectionResult> {
  const preset = typeof presetOrKey === "string"
    ? getSubscriptionPreset(presetOrKey)
    : presetOrKey;
  if (!preset) {
    throw new HttpError(400, "invalid_preset_key", "固定入口不存在");
  }
  const fetched = await fetchPresetBytes(preset, preset.url);
  const inspection = parseSubscriptionPresetBytes(
    preset,
    fetched.bytes,
    fetched.finalUrl ?? preset.url,
    fetched.contentType,
  );
  return { remoteUrl: preset.url, inspection };
}

/**
 * Fetch the exact URL supplied by the caller and use the selected preset
 * parser without rewriting its protocol to the preset registry URL. This is
 * used for ordinary URL inspection/refresh when http and https share the same
 * host+path, and also preserves the requested redirect path for xhztv.
 */
export async function inspectSubscriptionPresetUrl(
  preset: SubscriptionPreset,
  requestUrl: string,
): Promise<PresetInspectionResult> {
  const target = validateSubscriptionConfigUrl(requestUrl);
  const fetched = await fetchPresetBytes(preset, target.href);
  const inspection = parseSubscriptionPresetBytes(
    preset,
    fetched.bytes,
    fetched.finalUrl ?? target.href,
    fetched.contentType,
  );
  return { remoteUrl: target.href, inspection };
}
