import type { RasterImageType } from "./private-image";
import { detectRasterImageType, MAX_PRIVATE_IMAGE_BYTES } from "./private-image";

export const HGHUB_COVER_CACHE_TTL_SECONDS = 72 * 60 * 60;
export const DEFAULT_HGHUB_COVER_CACHE_HOURS = 72;
export const MAX_HGHUB_COVER_CACHE_HOURS = 168;

const CACHE_PATH = "/__mytv_internal/hghub-cover/";
const CACHE_KEY_PATTERN = /^[a-fA-F0-9]{64}$/;
const IMAGE_TYPES = new Set<RasterImageType>([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
]);

export function isHghubCoverCacheKey(value: unknown): value is string {
  return typeof value === "string" && CACHE_KEY_PATTERN.test(value);
}

export function hghubCoverCacheTtlSeconds(value: unknown): number | null {
  if (value === undefined) return HGHUB_COVER_CACHE_TTL_SECONDS;
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_HGHUB_COVER_CACHE_HOURS
    ? (value as number) * 60 * 60
    : null;
}

/** Build an opaque same-site Cache API key scoped to this account and cover. */
export async function hghubCoverCacheRequest(
  request: Request,
  accountId: string,
  cacheKey: string,
): Promise<Request | null> {
  if (!isHghubCoverCacheKey(cacheKey) || !accountId) return null;
  try {
    const origin = new URL(request.url).origin;
    const material = new TextEncoder().encode(JSON.stringify([origin, accountId, cacheKey.toLowerCase()]));
    const digest = await crypto.subtle.digest("SHA-256", material);
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return new Request(new URL(`${CACHE_PATH}${hex}`, origin), { method: "GET" });
  } catch {
    return null;
  }
}

/** Cache API faults and malformed entries are treated as cache misses. */
export async function matchHghubCover(cache: Cache | undefined, keyRequest: Request): Promise<Response | undefined> {
  try {
    return await cache?.match(keyRequest);
  } catch {
    return undefined;
  }
}

/** Store only bounded raster images. Cache write failures never affect the request. */
export async function storeHghubCover(
  cache: Cache | undefined,
  keyRequest: Request,
  image: Response,
  ttlSeconds = HGHUB_COVER_CACHE_TTL_SECONDS,
): Promise<void> {
  try {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_HGHUB_COVER_CACHE_HOURS * 60 * 60) return;
    if (image.status !== 200 || !image.body) return;
    const contentType = image.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (!contentType || !IMAGE_TYPES.has(contentType as RasterImageType)) return;

    const bytes = new Uint8Array(await image.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_PRIVATE_IMAGE_BYTES) return;
    if (detectRasterImageType(bytes) !== contentType) return;

    const headers = new Headers(image.headers);
    headers.set("content-type", contentType);
    headers.set("content-length", String(bytes.length));
    headers.set("cache-control", `public, max-age=${ttlSeconds}`);
    headers.delete("set-cookie");
    await cache?.put(keyRequest, new Response(bytes, { status: 200, headers }));
  } catch {
    // Cache failures must never prevent an otherwise successful image response.
  }
}
