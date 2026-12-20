/**
 * Helpers for talking to upstream media servers on behalf of a signed playback
 * token. Only a small allowlist of upstream-bound request headers is ever
 * accepted, and only a small allowlist of upstream response headers is ever
 * returned to the browser.
 */

const MAX_HEADER_VALUE_LENGTH = 4096;
const MAX_HEADERS = 16;

/** Headers an imported channel line is allowed to contribute to a fetch. */
export const UPSTREAM_HEADER_ALLOWLIST: readonly string[] = [
  "user-agent",
  "referer",
  "origin",
  "accept",
  "accept-language",
];

const ALLOWED_HEADERS = new Set(UPSTREAM_HEADER_ALLOWLIST);

/** A plain browser-like UA used when a line does not specify one. */
export const DEFAULT_UPSTREAM_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/**
 * Keep only known-safe upstream request headers and normalize their values.
 * Anything else (Host, Cookie, Authorization, Range, ...) is dropped.
 */
export function sanitizeUpstreamHeaders(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;

  let count = 0;
  for (const [rawName, rawValue] of Object.entries(input as Record<string, unknown>)) {
    if (count >= MAX_HEADERS) break;
    const name = rawName.trim().toLowerCase();
    if (!ALLOWED_HEADERS.has(name)) continue;
    if (typeof rawValue !== "string") continue;
    const value = rawValue.replace(/[\r\n]+/g, " ").trim().slice(0, MAX_HEADER_VALUE_LENGTH);
    if (!value) continue;
    out[name] = value;
    count += 1;
  }
  return out;
}

const RANGE_PATTERN = /^bytes=(?:\d+-\d*|-\d+)(?:\s*,\s*(?:\d+-\d*|-\d+))*$/i;

/** Normalize an inbound Range header; invalid or oversized values are ignored. */
export function sanitizeRangeHeader(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length > 200 || !RANGE_PATTERN.test(trimmed)) return null;
  return trimmed;
}

/**
 * Build the Headers sent to the upstream server. Only allowlisted line
 * headers plus a validated Range are used; Host/Cookie can never be set.
 */
export function buildUpstreamHeaders(
  resourceHeaders: unknown,
  range: string | null = null,
): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(sanitizeUpstreamHeaders(resourceHeaders))) {
    headers.set(name, value);
  }
  const safeRange = sanitizeRangeHeader(range);
  if (safeRange) headers.set("range", safeRange);
  if (!headers.has("user-agent")) headers.set("user-agent", DEFAULT_UPSTREAM_USER_AGENT);
  if (!headers.has("accept")) headers.set("accept", "*/*");
  return headers;
}

/** True for content types that are definitely binary media, never a playlist. */
export function isClearlyMediaType(contentType: string): boolean {
  const type = contentType.split(";")[0].trim().toLowerCase();
  return (
    type.startsWith("video/") ||
    type.startsWith("audio/") ||
    type.startsWith("image/") ||
    type.startsWith("font/") ||
    type === "application/pdf" ||
    type === "application/zip" ||
    type === "application/gzip" ||
    type === "application/x-gzip"
  );
}

/**
 * Read a tiny prefix from a clone of the response and report whether it starts
 * with the `#EXTM3U` signature. The original response body is not consumed.
 */
export async function bodyLooksLikePlaylist(response: Response): Promise<boolean> {
  if (!response.body) return false;
  let clone: Response;
  try {
    clone = response.clone();
  } catch {
    return false;
  }
  const reader = clone.body?.getReader();
  if (!reader) return false;
  const decoder = new TextDecoder("utf-8");
  let head = "";
  try {
    // Accumulate a few bytes so a chunk boundary inside "#EXTM3U" is tolerated.
    while (head.length < 32 && head.trimStart().length < 7) {
      const { done, value } = await reader.read();
      if (done || !value || value.byteLength === 0) break;
      head += decoder.decode(value.subarray(0, 64), { stream: true });
    }
  } catch {
    return false;
  } finally {
    try {
      void reader.cancel().catch(() => {});
    } catch {
      // The clone may already be closed; nothing to clean up.
    }
  }
  head += decoder.decode();
  return head.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U");
}

/** Guess a sensible content type from a media URL path when upstream omits it. */
export function guessMediaContentType(pathname: string): string {
  const path = pathname.toLowerCase();
  if (path.endsWith(".ts") || path.endsWith(".m2ts")) return "video/mp2t";
  if (path.endsWith(".m4s")) return "video/iso.segment";
  if (path.endsWith(".mp4") || path.endsWith(".m4v")) return "video/mp4";
  if (path.endsWith(".webm")) return "video/webm";
  if (path.endsWith(".mkv")) return "video/x-matroska";
  if (path.endsWith(".mov")) return "video/quicktime";
  if (path.endsWith(".flv")) return "video/x-flv";
  if (path.endsWith(".aac")) return "audio/aac";
  if (path.endsWith(".mp3")) return "audio/mpeg";
  if (path.endsWith(".m4a")) return "audio/mp4";
  if (path.endsWith(".ogg") || path.endsWith(".oga")) return "audio/ogg";
  if (path.endsWith(".m3u8") || path.endsWith(".m3u")) return "application/vnd.apple.mpegurl";
  return "application/octet-stream";
}

/** Read a response body as UTF-8 text, refusing anything over `maxBytes`. */
export async function readTextLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") || "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancellation errors.
    }
    throw new Error("response_too_large");
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("response_too_large");
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released.
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(bytes);
}
