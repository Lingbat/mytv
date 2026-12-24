import type { Env } from "../env";
import { HttpError } from "./http";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  hmacSha256,
  timingSafeEqual,
  timingSafeEqualText,
} from "./crypto";
import { isPrivacyGrantBinding } from "./privacy-binding";
import { assertSafeUrl, validateSourceUrl } from "./safe-fetch";

/**
 * Same-origin artwork proxy for the VOD privacy zone.
 *
 * The browser never receives an upstream artwork URL that it can fetch
 * directly, nor can it supply an arbitrary URL to this endpoint. Private
 * `/api/vod` responses embed a server-issued HMAC token binding the live
 * privacy grant, source id, film id, artwork kind and normalized upstream URL.
 * The proxy requires a logged-in session and live private grant (enforced by
 * the route), verifies the token, re-checks that the source is still private,
 * resolves DNS with fresh fail-closed DoH, requires HTTP 200, validates the raster
 * magic bytes against the declared MIME type, and enforces a bounded size.
 * Responses are always `Cache-Control: no-store`. Errors never echo URLs.
 */

export const PRIVATE_IMAGE_PATH = "/api/vod/image/private";
export const MAX_PRIVATE_IMAGE_BYTES = 4 * 1024 * 1024;
export const PRIVATE_IMAGE_TOKEN_TTL_MS = 10 * 60 * 1000;
const PRIVATE_IMAGE_TIMEOUT_MS = 8000;
const MAX_PRIVATE_IMAGE_URL_LENGTH = 2048;
const MAX_PRIVATE_IMAGE_TOKEN_LENGTH = 4096;
const SOURCE_ID_PATTERN = /^[xyz][a-z]$/;
const FILM_SEQUENCE_PATTERN = /^\d{1,10}$/;
const TOKEN_PART_PATTERN = /^[A-Za-z0-9_-]+$/;
const PRIVATE_IMAGE_TOKEN_DOMAIN = "mytv-private-image-token-v1:";

export type PrivateImageKind = "pic" | "backdrop";
export type RasterImageType =
  | "image/jpeg"
  | "image/png"
  | "image/gif"
  | "image/webp"
  | "image/avif";
const ALLOWED_IMAGE_TYPES = new Set<RasterImageType>([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
]);
const ALLOWED_KINDS = new Set<PrivateImageKind>(["pic", "backdrop"]);

export interface PrivateImageTarget {
  sourceId: string;
  filmId: string;
  kind: PrivateImageKind;
  url: URL;
  expiresAt?: number;
}

export interface PrivateImageDeps {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export async function privateImageProxyUrl(
  env: Pick<Env, "SIGNING_SECRET">,
  input: {
    sourceId: string;
    filmId: string;
    kind: PrivateImageKind;
    url: string;
    grantBinding: string;
    now?: number;
    ttlMs?: number;
  },
): Promise<string> {
  if (
    !SOURCE_ID_PATTERN.test(input.sourceId) ||
    !matchesFilmSource(input.sourceId, input.filmId) ||
    !ALLOWED_KINDS.has(input.kind)
  ) {
    return "";
  }
  const normalized = normalizePrivateImageUrl(input.url);
  if (!normalized) return "";
  if (!isPrivacyGrantBinding(input.grantBinding)) {
    throw new Error("invalid_private_image_grant_binding");
  }
  const now = input.now ?? Date.now();
  const requestedTtl = input.ttlMs ?? PRIVATE_IMAGE_TOKEN_TTL_MS;
  if (!Number.isFinite(requestedTtl) || requestedTtl <= 0) {
    throw new Error("invalid_private_image_token_ttl");
  }
  const expiresAt = now + Math.min(requestedTtl, PRIVATE_IMAGE_TOKEN_TTL_MS);
  const payloadPart = bytesToBase64Url(
    new TextEncoder().encode(JSON.stringify({
      v: 1,
      s: input.sourceId,
      f: input.filmId,
      k: input.kind,
      u: normalized.href,
      g: input.grantBinding,
      e: expiresAt,
    })),
  );
  const signature = await signTokenPayload(env, payloadPart);
  return PRIVATE_IMAGE_PATH + "?token=" + encodeURIComponent(payloadPart + "." + signature);
}

export async function verifyPrivateImageToken(
  env: Pick<Env, "SIGNING_SECRET">,
  token: string,
  expectedGrantBinding: string,
  now = Date.now(),
): Promise<PrivateImageTarget> {
  if (!isPrivacyGrantBinding(expectedGrantBinding)) throw grantStale();
  if (
    typeof token !== "string" ||
    !token ||
    token.length > MAX_PRIVATE_IMAGE_TOKEN_LENGTH
  ) {
    throw badImage();
  }
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) throw badImage();
  const payloadPart = token.slice(0, dot);
  const signaturePart = token.slice(dot + 1);
  if (!TOKEN_PART_PATTERN.test(payloadPart) || !TOKEN_PART_PATTERN.test(signaturePart)) {
    throw badImage();
  }
  let suppliedSignature: Uint8Array;
  try {
    suppliedSignature = base64UrlToBytes(signaturePart);
    // Reject non-canonical trailing base64 bits; otherwise changing the final
    // character (for example A -> B) could decode to the same 32-byte HMAC.
    if (bytesToBase64Url(suppliedSignature) !== signaturePart) throw badImage();
  } catch {
    throw badImage();
  }
  const expectedSignature = base64UrlToBytes(await signTokenPayload(env, payloadPart));
  if (!timingSafeEqual(suppliedSignature, expectedSignature)) throw badImage();

  let claims: unknown;
  try {
    const bytes = base64UrlToBytes(payloadPart);
    if (bytesToBase64Url(bytes) !== payloadPart) throw badImage();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    claims = JSON.parse(text);
  } catch {
    throw badImage();
  }
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw badImage();
  const c = claims as Record<string, unknown>;
  if (
    c.v !== 1 ||
    typeof c.s !== "string" ||
    typeof c.f !== "string" ||
    typeof c.k !== "string" ||
    typeof c.u !== "string" ||
    typeof c.g !== "string" ||
    typeof c.e !== "number" ||
    !Number.isSafeInteger(c.e) ||
    !SOURCE_ID_PATTERN.test(c.s) ||
    !matchesFilmSource(c.s, c.f) ||
    !ALLOWED_KINDS.has(c.k as PrivateImageKind) ||
    !isPrivacyGrantBinding(c.g)
  ) {
    throw badImage();
  }
  if (c.e <= now) throw badImage();
  const normalized = normalizePrivateImageUrl(c.u);
  if (!normalized || normalized.href !== c.u) throw badImage();
  if (!(await timingSafeEqualText(c.g, expectedGrantBinding))) throw grantStale();
  return {
    sourceId: c.s,
    filmId: c.f,
    kind: c.k as PrivateImageKind,
    url: normalized,
    expiresAt: c.e,
  };
}

/**
 * Validate a private-image proxy request. Only one opaque `token` parameter is
 * accepted; legacy `source`/`id`/`url` query strings are rejected outright.
 */
export async function validatePrivateImageRequest(
  env: Pick<Env, "SIGNING_SECRET">,
  params: URLSearchParams,
  expectedGrantBinding: string,
  isPrivateSource: (sourceId: string) => Promise<boolean>,
  now = Date.now(),
): Promise<PrivateImageTarget> {
  const keys = [...params.keys()];
  if (keys.length !== 1 || keys[0] !== "token" || params.getAll("token").length !== 1) {
    throw badImage();
  }
  const verified = await verifyPrivateImageToken(
    env,
    params.get("token") ?? "",
    expectedGrantBinding,
    now,
  );
  if (!(await isPrivateSource(verified.sourceId))) throw privateSourceLocked();

  let safe: URL;
  try {
    safe = await assertSafeUrl(verified.url.href, true, { freshDns: true });
  } catch (error) {
    if (error instanceof HttpError && error.status === 502) throw imageFailed();
    throw badImage();
  }
  return { ...verified, url: safe };
}

/** Fetch and buffer one validated private artwork with strict headers. */
export async function fetchPrivateImage(
  target: Pick<PrivateImageTarget, "url">,
  deps: PrivateImageDeps = {},
): Promise<Response> {
  const fetchImpl = deps.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, deps.timeoutMs ?? PRIVATE_IMAGE_TIMEOUT_MS));
  try {
    let upstream: Response;
    try {
      upstream = await fetchImpl(target.url.href, {
        method: "GET",
        redirect: "manual",
        headers: { accept: "image/avif,image/webp,image/png,image/jpeg,image/gif" },
        signal: controller.signal,
      });
    } catch {
      throw imageFailed();
    }
    if (upstream.status !== 200) {
      await cancelBody(upstream);
      throw imageFailed();
    }
    const contentType = normalizedImageType(upstream.headers.get("content-type") ?? "");
    if (!contentType || !ALLOWED_IMAGE_TYPES.has(contentType) || !upstream.body) {
      await cancelBody(upstream);
      throw imageFailed();
    }
    const declared = Number(upstream.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_PRIVATE_IMAGE_BYTES) {
      await cancelBody(upstream);
      throw imageFailed();
    }

    const reader = upstream.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > MAX_PRIVATE_IMAGE_BYTES) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancellation errors.
          }
          throw imageFailed();
        }
        chunks.push(value);
      }
    } catch (error) {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancellation errors.
      }
      if (error instanceof HttpError) throw error;
      throw imageFailed();
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // The reader may already be released.
      }
    }
    if (total === 0) throw imageFailed();
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const detected = detectRasterImageType(bytes);
    if (!detected || detected !== contentType) throw imageFailed();

    const headers = new Headers();
    headers.set("content-type", contentType);
    headers.set("cache-control", "no-store");
    headers.set("pragma", "no-cache");
    headers.set("expires", "0");
    headers.set("x-content-type-options", "nosniff");
    headers.set("content-security-policy", "default-src 'none'");
    headers.set("content-length", String(total));
    return new Response(bytes, { status: 200, headers });
  } finally {
    clearTimeout(timer);
  }
}

export function detectRasterImageType(bytes: Uint8Array): RasterImageType | null {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 6 &&
    matchesAscii(bytes, 0, "GIF87a")
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 6 &&
    matchesAscii(bytes, 0, "GIF89a")
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    matchesAscii(bytes, 0, "RIFF") &&
    matchesAscii(bytes, 8, "WEBP")
  ) {
    return "image/webp";
  }
  if (bytes.length >= 16 && matchesAscii(bytes, 4, "ftyp")) {
    const boxSize =
      ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
    if (boxSize >= 16 && boxSize <= bytes.length) {
      if (matchesAscii(bytes, 8, "avif") || matchesAscii(bytes, 8, "avis")) {
        return "image/avif";
      }
      for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
        if (matchesAscii(bytes, offset, "avif") || matchesAscii(bytes, offset, "avis")) {
          return "image/avif";
        }
      }
    }
  }
  return null;
}

function matchesFilmSource(sourceId: string, filmId: string): boolean {
  if (!filmId.startsWith(sourceId + "-")) return false;
  return FILM_SEQUENCE_PATTERN.test(filmId.slice(sourceId.length + 1));
}

function normalizedImageType(value: string): RasterImageType | "" {
  const type = value.split(";")[0].trim().toLowerCase();
  return ALLOWED_IMAGE_TYPES.has(type as RasterImageType) ? (type as RasterImageType) : "";
}

function normalizePrivateImageUrl(raw: unknown): URL | null {
  if (
    typeof raw !== "string" ||
    !raw ||
    raw.length > MAX_PRIVATE_IMAGE_URL_LENGTH ||
    /[\u0000-\u0020\u007f]/.test(raw)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port
  ) {
    return null;
  }
  parsed.hash = "";
  try {
    // Synchronous literal-IP/localhost/host normalization check; DNS is
    // re-checked fail-closed immediately before the actual image fetch.
    validateSourceUrl(parsed.href);
  } catch {
    return null;
  }
  return parsed.href.length <= MAX_PRIVATE_IMAGE_URL_LENGTH ? parsed : null;
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

async function signTokenPayload(
  env: Pick<Env, "SIGNING_SECRET">,
  payloadPart: string,
): Promise<string> {
  if (!env.SIGNING_SECRET) {
    throw new HttpError(503, "server_not_configured", "服务端未配置播放签名密钥，请联系管理员");
  }
  const mac = await hmacSha256(env.SIGNING_SECRET, PRIVATE_IMAGE_TOKEN_DOMAIN + payloadPart);
  return bytesToBase64Url(mac);
}

function badImage(): HttpError {
  return new HttpError(400, "bad_image", "图片参数无效");
}

function imageFailed(): HttpError {
  return new HttpError(502, "image_unavailable", "图片暂时无法加载，请稍后重试");
}

function privateSourceLocked(): HttpError {
  return new HttpError(403, "private_source_locked", "隐私片源已锁定或不再开放");
}

function grantStale(): HttpError {
  return new HttpError(403, "privacy_grant_stale", "隐私授权已失效，请重新输入 PIN 解锁");
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The upstream body may already be unusable; the response stays generic.
  }
}
