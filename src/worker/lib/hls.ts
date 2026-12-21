/**
 * Pure HLS playlist URI rewriter.
 *
 * Every upstream URI (variant/segment lines and URI-bearing attributes such as
 * `URI`, `SERVER-URI`, `X-ASSET-URI`, `X-ASSET-LIST`) is resolved against the
 * final upstream base URL and replaced by whatever `makeChildUrl` returns.
 * Comments, tags, whitespace and line endings are otherwise preserved.
 *
 * Fail closed: an attribute line that cannot be parsed unambiguously, a URI
 * value that cannot be rewritten to a same-origin child URL, or any residual
 * external / protocol-relative URI makes the whole playlist fail validation.
 */

export type HlsKindHint = "hls" | "progressive" | "unknown";

export type MakeChildUrl = (
  resolvedUrl: string,
  kindHint: HlsKindHint,
) => Promise<string> | string;

const MEDIA_EXTENSIONS =
  /\.(?:ts|m2ts|m4s|mp4|m4v|m4a|aac|mp3|ogg|oga|webm|mkv|flv|mov|fmp4)$/i;

/** Sentinel origin used to prove rewritten child URLs stay same-origin. */
const SAME_ORIGIN_SENTINEL = "https://mytv.invalid";
/** hls.js variable references must be resolved before we can safely proxy them. */
const HLS_VARIABLE_REFERENCE = /\{\$[A-Za-z0-9_-]+\}/;
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;
/**
 * hls.js 1.7.x matches these tokens anywhere in the playlist text (its tag
 * regexes are intentionally unanchored). Only a token beginning at column zero
 * of its own line is a legal HLS tag; any inline occurrence could be parsed as
 * a real tag while an ordinary line-based rewriter treats the line as a
 * comment or a URI. Match conservatively, including mixed case, so such a
 * parser differential always fails closed.
 */
const HLS_TAG_TOKEN = /#EXT(?:M3U(?![A-Z0-9-])|INF:|-X-[A-Z0-9-]+)/i;

/** Best-effort resource hint from a resolved upstream URL (never a security check). */
export function guessHlsKindHint(url: string): HlsKindHint {
  let pathname: string;
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    return "unknown";
  }
  if (pathname.endsWith(".m3u8") || pathname.endsWith(".m3u")) return "hls";
  if (MEDIA_EXTENSIONS.test(pathname)) return "progressive";
  return "unknown";
}

/** True when a text body starts with the HLS playlist signature. */
export function looksLikeHlsPlaylist(text: string): boolean {
  return text.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U");
}

function isHlsTagLine(line: string): boolean {
  return /^#EXT-X-[A-Z0-9-]+:/i.test(line.trimStart());
}

/** Reject every tag token that hls.js could match outside column zero. */
function assertTagsAtLegalLineStart(lines: string[]): void {
  for (const line of lines) {
    if (!line) continue;
    const pattern = new RegExp(HLS_TAG_TOKEN.source, "gi");
    for (let match = pattern.exec(line); match; match = pattern.exec(line)) {
      if (match.index !== 0) throw new Error("misplaced_hls_tag");
      if (match[0].length === 0) pattern.lastIndex += 1;
    }
  }
}

/**
 * Attributes that hls.js resolves or fetches as URLs. Besides the standard
 * `URI`/`SERVER-URI` spellings this covers `X-ASSET-URI`, `X-ASSET-LIST`,
 * `X-ASSET-URL` and any custom `*-URI` client attribute (case-insensitive).
 */
function isUriBearingAttribute(name: string): boolean {
  const upper = name.trim().toUpperCase();
  return (
    upper === "URI" ||
    upper === "URL" ||
    upper.endsWith("-URI") ||
    upper.endsWith("-URL") ||
    upper === "X-ASSET-LIST"
  );
}

interface ParsedAttribute {
  name: string;
  value: string;
  /** Raw character span of the value inside the line (between quotes if quoted). */
  valueStart: number;
  valueEnd: number;
  quoted: boolean;
}

/**
 * Parse an HLS attribute list with the same comma/quote boundaries hls.js uses
 * (`AttrList.parseAttrList`, whose non-greedy `".*?"` values end at the next
 * comma outside quotes). Anything ambiguous throws so the playlist is rejected
 * instead of risking a parser differential.
 */
function parseAttributeList(line: string, listStart: number): ParsedAttribute[] {
  const attributes: ParsedAttribute[] = [];
  const length = line.length;
  let cursor = listStart;
  while (cursor < length) {
    while (cursor < length && (line[cursor] === " " || line[cursor] === "\t")) cursor += 1;
    if (cursor >= length) break;
    let equals = -1;
    for (let index = cursor; index < length; index += 1) {
      const char = line[index];
      if (char === ",") break;
      if (char === "=") {
        equals = index;
        break;
      }
    }
    if (equals < 0) throw new Error("invalid_hls_attribute");
    const name = line.slice(cursor, equals).trim();
    if (!/^[A-Za-z0-9-]+$/.test(name)) throw new Error("invalid_hls_attribute");
    let valueCursor = equals + 1;
    while (valueCursor < length && (line[valueCursor] === " " || line[valueCursor] === "\t")) {
      valueCursor += 1;
    }
    if (valueCursor >= length) {
      attributes.push({ name, value: "", valueStart: valueCursor, valueEnd: valueCursor, quoted: false });
      break;
    }
    if (line[valueCursor] === '"') {
      const closing = line.indexOf('"', valueCursor + 1);
      if (closing < 0) throw new Error("invalid_hls_attribute");
      let next = closing + 1;
      while (next < length && (line[next] === " " || line[next] === "\t")) next += 1;
      if (next < length && line[next] !== ",") throw new Error("invalid_hls_attribute");
      attributes.push({
        name,
        value: line.slice(valueCursor + 1, closing),
        valueStart: valueCursor + 1,
        valueEnd: closing,
        quoted: true,
      });
      cursor = next < length ? next + 1 : length;
      continue;
    }
    let comma = line.indexOf(",", valueCursor);
    if (comma < 0) comma = length;
    let end = comma;
    while (end > valueCursor && (line[end - 1] === " " || line[end - 1] === "\t")) end -= 1;
    attributes.push({
      name,
      value: line.slice(valueCursor, end),
      valueStart: valueCursor,
      valueEnd: end,
      quoted: false,
    });
    cursor = comma < length ? comma + 1 : length;
  }
  return attributes;
}

/** A child URL must be a root-relative same-origin path with no backslashes. */
function validateChildUrl(childUrl: unknown): string {
  if (typeof childUrl !== "string" || !childUrl) throw new Error("invalid_hls_child_url");
  if (!childUrl.startsWith("/") || childUrl.startsWith("//") || childUrl.includes("\\")) {
    throw new Error("invalid_hls_child_url");
  }
  if (CONTROL_OR_SPACE.test(childUrl)) throw new Error("invalid_hls_child_url");
  let parsed: URL;
  try {
    parsed = new URL(childUrl, SAME_ORIGIN_SENTINEL);
  } catch {
    throw new Error("invalid_hls_child_url");
  }
  if (parsed.origin !== SAME_ORIGIN_SENTINEL) throw new Error("invalid_hls_child_url");
  return childUrl;
}

/**
 * Resolve one playlist URI. Non-http(s) URIs such as `data:` keys are left
 * untouched; malformed URIs, unresolved variable references, or child URLs
 * that are not same-origin throw so a playlist can never leak a raw absolute
 * upstream address by accident.
 */
async function rewriteUri(uri: string, baseUrl: URL, makeChildUrl: MakeChildUrl): Promise<string> {
  const raw = uri.trim();
  if (!raw) return uri;
  if (HLS_VARIABLE_REFERENCE.test(raw)) throw new Error("unsupported_hls_uri");
  let resolved: URL;
  try {
    resolved = new URL(raw, baseUrl);
  } catch {
    throw new Error("invalid_hls_uri");
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return uri;
  const resolvedUrl = resolved.toString();
  const hint = guessHlsKindHint(resolvedUrl);
  const childUrl = await makeChildUrl(resolvedUrl, hint);
  return validateChildUrl(childUrl);
}

async function rewriteAttributeLine(
  line: string,
  baseUrl: URL,
  makeChildUrl: MakeChildUrl,
): Promise<string> {
  const colon = line.indexOf(":");
  if (colon < 0) return line;
  const payload = line.slice(colon + 1);
  if (!payload.includes("=") && !payload.includes('"')) return line;
  const attributes = parseAttributeList(line, colon + 1);
  const replacements: { start: number; end: number; value: string }[] = [];
  for (const attribute of attributes) {
    if (!isUriBearingAttribute(attribute.name)) continue;
    const rawValue = attribute.value.trim();
    if (!rawValue) continue;
    const rewritten = await rewriteUri(rawValue, baseUrl, makeChildUrl);
    // Preserve inline/non-http values (for example data: keys) verbatim.
    if (rewritten === rawValue) continue;
    replacements.push({ start: attribute.valueStart, end: attribute.valueEnd, value: rewritten });
  }
  let output = line;
  for (const { start, end, value } of replacements.sort((a, b) => b.start - a.start)) {
    output = output.slice(0, start) + value + output.slice(end);
  }
  return output;
}

/**
 * Final defense-in-depth scan. Every active URI position (bare resource lines
 * and URI-bearing tag attributes) must resolve either to the same-origin
 * sentinel or to an inline `data:` URI. Anything external or protocol-relative
 * rejects the entire playlist.
 */
function assertNoExternalUris(lines: string[]): void {
  const assertSafe = (raw: string): void => {
    const value = raw.trim();
    if (!value) return;
    if (HLS_VARIABLE_REFERENCE.test(value)) throw new Error("unsafe_hls_uri");
    if (value.startsWith("//") || value.includes("\\")) throw new Error("unsafe_hls_uri");
    let parsed: URL;
    try {
      parsed = new URL(value, SAME_ORIGIN_SENTINEL);
    } catch {
      throw new Error("unsafe_hls_uri");
    }
    if (parsed.protocol === "data:") return;
    if (parsed.origin !== SAME_ORIGIN_SENTINEL) throw new Error("unsafe_hls_uri");
  };

  // hls.js tag regexes are unanchored. Cover every position on every line,
  // including comment-prefixed and leading-text variants such as
  // `#x#EXT-X-CONTENT-STEERING:` or `text #EXT-X-MEDIA:`.
  assertTagsAtLegalLineStart(lines);
  for (const line of lines) {
    if (!line) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) {
      if (!isHlsTagLine(line)) continue;
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const payload = line.slice(colon + 1);
      if (!payload.includes("=") && !payload.includes('"')) continue;
      for (const attribute of parseAttributeList(line, colon + 1)) {
        if (isUriBearingAttribute(attribute.name)) assertSafe(attribute.value);
      }
      continue;
    }
    assertSafe(trimmed);
  }
}

/**
 * Rewrite an HLS (master or media) playlist so every upstream resource URI
 * points at a freshly signed same-origin child URL.
 *
 * Handles: bare URI lines (variants/segments), `#EXT-X-KEY:URI=`,
 * `#EXT-X-MAP:URI=`, `#EXT-X-MEDIA:URI=`, `#EXT-X-I-FRAME-STREAM-INF:URI=`,
 * `#EXT-X-SESSION-KEY:URI=`, `#EXT-X-CONTENT-STEERING:SERVER-URI=`,
 * `#EXT-X-DATERANGE:X-ASSET-URI=` / `X-ASSET-LIST=` / `X-ASSET-URL=` and any
 * other `#EXT-X-*` tag with a quoted or unquoted URI-bearing attribute.
 */
export async function rewriteHlsPlaylist(
  text: string,
  baseUrl: string,
  makeChildUrl: MakeChildUrl,
): Promise<string> {
  if (typeof text !== "string") throw new Error("invalid_hls_text");
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new Error("invalid_hls_base_url");
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new Error("invalid_hls_base_url");
  }

  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? text.slice(1) : text;
  // Split with the separators captured so CRLF/LF/CR and blank lines survive.
  const parts = body.split(/(\r\n|\n|\r)/);
  const originalLines: string[] = [];
  for (let i = 0; i < parts.length; i += 2) originalLines.push(parts[i]);
  assertTagsAtLegalLineStart(originalLines);
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    if (!line) continue;
    if (line.trim() === "") continue;
    if (line.trimStart().startsWith("#")) {
      if (isHlsTagLine(line)) {
        parts[i] = await rewriteAttributeLine(line, base, makeChildUrl);
      }
      continue;
    }
    const leading = line.match(/^\s*/)?.[0] ?? "";
    const trailing = line.match(/\s*$/)?.[0] ?? "";
    const uri = line.slice(leading.length, line.length - trailing.length);
    if (!uri) continue;
    const rewritten = await rewriteUri(uri, base, makeChildUrl);
    if (rewritten !== uri) parts[i] = leading + rewritten + trailing;
  }
  const lines: string[] = [];
  for (let i = 0; i < parts.length; i += 2) lines.push(parts[i]);
  assertNoExternalUris(lines);
  return bom + parts.join("");
}
