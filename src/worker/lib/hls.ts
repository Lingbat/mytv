/**
 * Pure HLS playlist URI rewriter.
 *
 * Every upstream URI (variant/segment lines and URI="..." attributes) is resolved
 * against the final upstream base URL and replaced by whatever `makeChildUrl`
 * returns. Comments, tags, whitespace and line endings are otherwise preserved.
 */

export type HlsKindHint = "hls" | "progressive" | "unknown";

export type MakeChildUrl = (
  resolvedUrl: string,
  kindHint: HlsKindHint,
) => Promise<string> | string;

const MEDIA_EXTENSIONS =
  /\.(?:ts|m2ts|m4s|mp4|m4v|m4a|aac|mp3|ogg|oga|webm|mkv|flv|mov|fmp4)$/i;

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

/**
 * Resolve one playlist URI. Non-http(s) URIs (for example `data:` keys) are
 * left untouched; malformed URIs throw so a playlist can never leak a raw
 * absolute upstream address by accident.
 */
async function rewriteUri(uri: string, baseUrl: URL, makeChildUrl: MakeChildUrl): Promise<string> {
  const raw = uri.trim();
  if (!raw) return uri;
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
  if (typeof childUrl !== "string" || !childUrl) {
    throw new Error("invalid_hls_child_url");
  }
  return childUrl;
}

async function rewriteAttributeLine(
  line: string,
  baseUrl: URL,
  makeChildUrl: MakeChildUrl,
): Promise<string> {
  const pattern = /URI\s*=\s*"([^"]*)"/g;
  const matches: { start: number; end: number; value: string }[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(line)) !== null) {
    // Only treat it as an attribute when it follows the tag colon or a comma,
    // so unrelated attributes like `X-ASSET-URI` are not touched.
    const before = line.slice(0, match.index).replace(/\s+$/, "");
    if (before !== "" && !before.endsWith(",") && !before.endsWith(":")) continue;
    const quoteIndex = match[0].indexOf('"');
    const start = match.index + quoteIndex + 1;
    const rawValue = match[1];
    if (!rawValue.trim()) continue;
    const value = await rewriteUri(rawValue, baseUrl, makeChildUrl);
    matches.push({ start, end: start + rawValue.length, value });
  }
  let out = line;
  for (const { start, end, value } of matches.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, start) + value + out.slice(end);
  }
  return out;
}

/**
 * Rewrite an HLS (master or media) playlist so every upstream resource URI
 * points at a freshly signed same-origin child URL.
 *
 * Handles: bare URI lines (variants/segments), `#EXT-X-KEY:URI=`,
 * `#EXT-X-MAP:URI=`, `#EXT-X-MEDIA:URI=`, `#EXT-X-I-FRAME-STREAM-INF:URI=`,
 * `#EXT-X-SESSION-KEY:URI=` and any other `#EXT-X-*` tag with `URI="..."`.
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
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    if (!line) continue;
    if (line.trim() === "") continue;
    if (line.trimStart().startsWith("#")) {
      if (isHlsTagLine(line) && line.includes("URI")) {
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
  return bom + parts.join("");
}
