import { HttpError } from "./http";
import { assertSafeUrl } from "./safe-fetch";

/**
 * Same-origin artwork proxy for the VOD privacy zone.
 *
 * The browser must never fetch private posters directly from an upstream CDN:
 * that would expose the user's IP/cookies, bypass the PIN grant and let the
 * response land in the ordinary HTTP cache. This proxy requires a logged-in
 * session plus a live private grant (enforced by the route), verifies that the
 * film belongs to a currently private source, accepts only public HTTPS image
 * URLs, enforces an allowlisted raster content type and a bounded size, and
 * always returns `Cache-Control: no-store`. Errors never echo the upstream URL.
 */

export const PRIVATE_IMAGE_PATH = "/api/vod/image/private";
export const MAX_PRIVATE_IMAGE_BYTES = 4 * 1024 * 1024;
const PRIVATE_IMAGE_TIMEOUT_MS = 8000;
const SOURCE_ID_PATTERN = /^[xyz][a-z]$/;
const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);

export interface PrivateImageTarget {
  sourceId: string;
  filmId: string;
  url: URL;
}

export interface PrivateImageDeps {
  fetch?: typeof fetch;
  timeoutMs?: number;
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

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The upstream body may already be unusable; the response stays generic.
  }
}

/** Build the same-origin URL returned in private /api/vod artwork fields. */
export function privateImageProxyUrl(sourceId: string, filmId: string, url: string): string {
  if (!url || !SOURCE_ID_PATTERN.test(sourceId) || !filmId) return "";
  const params = new URLSearchParams({ private: "1", source: sourceId, id: filmId, url });
  return PRIVATE_IMAGE_PATH + "?" + params.toString();
}

/**
 * Validate query parameters, the current private source and URL safety before
 * any upstream request. `isPrivateSource` resolves the live source policy.
 */
export async function validatePrivateImageRequest(
  params: URLSearchParams,
  isPrivateSource: (sourceId: string) => Promise<boolean>,
): Promise<PrivateImageTarget> {
  if (params.getAll("private").length !== 1 || params.get("private") !== "1") throw badImage();
  const sourceId = params.get("source") ?? "";
  const filmId = params.get("id") ?? "";
  const urlValues = params.getAll("url");
  if (!SOURCE_ID_PATTERN.test(sourceId) || urlValues.length !== 1 || !filmId) throw badImage();
  if (!new RegExp(`^${sourceId}-\\d{1,10}$`).test(filmId)) throw badImage();
  if (!(await isPrivateSource(sourceId))) throw privateSourceLocked();

  const rawUrl = urlValues[0];
  if (!rawUrl || rawUrl.length > 2048 || /[\u0000-\u0020\u007f]/.test(rawUrl)) throw badImage();
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw badImage();
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    (parsed.port && parsed.port !== "443")
  ) {
    throw badImage();
  }
  let safe: URL;
  try {
    // Public HTTPS only: rejects localhost/private/link-local addresses and
    // hosts that DNS-resolve to them. Wrapped so no upstream URL is echoed.
    safe = await assertSafeUrl(parsed.href, true);
  } catch {
    throw badImage();
  }
  return { sourceId, filmId, url: safe };
}

/** Fetch and buffer one validated private artwork with strict headers. */
export async function fetchPrivateImage(
  target: PrivateImageTarget,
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
    if (upstream.status < 200 || upstream.status >= 300) {
      await cancelBody(upstream);
      throw imageFailed();
    }
    const contentType = (upstream.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!ALLOWED_IMAGE_TYPES.has(contentType) || !upstream.body) {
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
