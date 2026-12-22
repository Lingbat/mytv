import type { Env } from "../env";
import { HttpError, json, requireMethod } from "../lib/http";
import { requireAuth } from "../lib/session";
import {
  TmdbUnavailableError,
  tmdbEnabled,
  tmdbLookup,
  tmdbText,
  type TmdbDeps,
} from "../lib/tmdb";
import { resolveTmdbCredentials } from "../lib/integrations";
import { one } from "./vod";

// Provider path accepts only a provider id (e.g. iq-123) and resolves the
// title/year/type from provider detail. The separate HPP path accepts a
// validated title/year/type from authenticated general-plugin details.
const FILM_ID = /^[a-z]{2}-\d{1,10}$/;

// Same-origin image proxy for TMDB artwork. Browsers in some networks cannot
// reach image.tmdb.org directly, and sending their cookies there would leak
// session credentials. Only whitelisted sizes and plain TMDB filenames are
// accepted, so a request can never become an arbitrary URL/SSRF fetch.
const IMAGE_PATH = "/api/vod/image";
const HPP_META_PATH = "/api/vod/meta/hpp";
const IMAGE_SIZES = new Set(["w185", "w300", "w500", "w780", "w1280"]);
// Optional single leading slash + a filename with no path separators and no
// empty/".." segments. The extension is the only dot that may start a segment.
const IMAGE_FILE = /^\/?([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:jpe?g|png|webp))$/i;
const IMAGE_TIMEOUT_MS = 8000;

function imageFailed(): HttpError {
  return new HttpError(502, "image_unavailable", "图片暂时无法加载，请稍后重试");
}

function imageFilename(value: string | null): string {
  if (!value || value.length > 200) return "";
  const match = IMAGE_FILE.exec(value);
  return match ? match[1] : "";
}

export interface ImageProxyDeps {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Fetch a TMDB image server-side and stream it back from our own origin.
 * Redirects are not followed (Workers fetch only supports follow/manual) and
 * any non-2xx or non-image response becomes a generic 502 JSON error.
 */
export async function proxyTmdbImage(
  size: string,
  file: string,
  deps: ImageProxyDeps = {},
): Promise<Response> {
  if (!IMAGE_SIZES.has(size) || imageFilename(file) !== file) throw new HttpError(400, "bad_image", "图片参数无效");
  const fetchImpl = deps.fetch ?? fetch;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), Math.max(1, deps.timeoutMs ?? IMAGE_TIMEOUT_MS));
  let upstream: Response;
  try {
    upstream = await fetchImpl(`https://image.tmdb.org/t/p/${size}/${file}`, {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "image/*" },
      signal: abort.signal,
    });
  } catch {
    clearTimeout(timer);
    throw imageFailed();
  }
  const reject = async (): Promise<never> => {
    clearTimeout(timer);
    try {
      await upstream.body?.cancel();
    } catch {
      // The upstream body may already be unusable; the response is generic.
    }
    throw imageFailed();
  };
  if (upstream.status < 200 || upstream.status >= 300) return reject();
  const contentType = (upstream.headers.get("content-type") ?? "").trim();
  if (!/^image\//i.test(contentType) || !upstream.body) return reject();

  const headers = new Headers();
  headers.set("content-type", contentType);
  headers.set("cache-control", "public, max-age=86400");
  headers.set("x-content-type-options", "nosniff");
  const length = upstream.headers.get("content-length");
  const encoding = (upstream.headers.get("content-encoding") ?? "").trim().toLowerCase();
  // fetch decodes content-encoding for us, so a compressed length would no
  // longer describe the streamed bytes. Only pass the length for identity
  // (or absent) encodings.
  if (length && /^\d+$/.test(length) && (!encoding || encoding === "identity")) {
    headers.set("content-length", length);
  }

  // Keep the timeout alive while the body streams. It is cleared as soon as
  // the reader finishes, fails, or the client cancels the response.
  const reader = upstream.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          clearTimeout(timer);
          controller.close();
        } else {
          controller.enqueue(chunk.value);
        }
      } catch {
        clearTimeout(timer);
        controller.error(new Error("image stream failed"));
      }
    },
    async cancel(reason) {
      clearTimeout(timer);
      abort.abort();
      try {
        await reader.cancel(reason);
      } catch {
        // Best effort only; the client is already gone.
      }
    },
  });
  return new Response(body, { status: 200, headers });
}

function hppMetaQuery(request: Request): { title: string; year: string; type: string } {
  const params = new URL(request.url).searchParams;
  const allowed = new Set(["title", "year", "type"]);
  const seen = new Set<string>();
  for (const [key, value] of params) {
    if (!allowed.has(key) || seen.has(key)) {
      throw new HttpError(400, "bad_hpp_meta", "影片资料参数无效");
    }
    seen.add(key);
    if (/[\u0000-\u001f\u007f]/.test(value) || value.length > 120) {
      throw new HttpError(400, "bad_hpp_meta", "影片资料参数无效");
    }
  }
  const title = tmdbText(params.get("title") ?? "", 100);
  if (!title) throw new HttpError(400, "bad_hpp_meta", "影片资料参数无效");
  const year = params.get("year") ?? "";
  if (year && !/^\d{4}$/.test(year)) throw new HttpError(400, "bad_hpp_meta", "影片资料参数无效");
  const type = tmdbText(params.get("type") ?? "", 40);
  return { title, year, type };
}

/**
 * GET /api/vod/meta?id=<provider film id>
 *
 * Requires a logged-in user. The id is validated through the same provider
 * detail path as /api/vod, so only currently enabled provider sources can be
 * looked up. Response contract:
 *   { enabled: false, matched: false }                       (TMDB not configured)
 *   { enabled: true,  matched: false }                       (no confident match)
 *   { enabled: true,  matched: true, meta: TmdbMeta }        (sanitised DTO)
 * Upstream failures are reported as 502 tmdb_unavailable without the upstream
 * message, URL or credentials.
 *
 * GET /api/vod/image?size=<whitelisted>&file=<tmdb filename> is the companion
 * same-origin artwork proxy (also requires login).
 */
export async function vodMetaRoutes(
  request: Request,
  env: Env,
  path: string,
  deps: TmdbDeps = {},
): Promise<Response | null> {
  if (path === HPP_META_PATH) {
    requireMethod(request, ["GET"]);
    await requireAuth(request, env);
    const query = hppMetaQuery(request);
    const tmdb = await resolveTmdbCredentials(env);
    if (!tmdbEnabled(tmdb)) return json({ enabled: false, matched: false });
    let meta;
    try {
      meta = await tmdbLookup({ name: query.title, year: query.year, type: query.type }, tmdb, deps);
    } catch (error) {
      if (error instanceof TmdbUnavailableError) {
        throw new HttpError(502, "tmdb_unavailable", "TMDB 资料暂时不可用，请稍后重试");
      }
      throw error;
    }
    if (!meta) return json({ enabled: true, matched: false });
    return json({ enabled: true, matched: true, meta });
  }
  if (path === IMAGE_PATH) {
    requireMethod(request, ["GET"]);
    await requireAuth(request, env);
    const params = new URL(request.url).searchParams;
    const size = params.get("size") ?? "";
    const file = imageFilename(params.get("file"));
    if (!IMAGE_SIZES.has(size) || !file) throw new HttpError(400, "bad_image", "图片参数无效");
    return proxyTmdbImage(size, file);
  }
  if (path !== "/api/vod/meta") return null;
  requireMethod(request, ["GET"]);
  await requireAuth(request, env);
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!FILM_ID.test(id)) throw new HttpError(400, "bad_vod", "影片编号无效");

  // Validate the id through the provider detail path (source allow-list,
  // disabled sources, name/year/type). This is the only lookup input.
  // Unknown/restricted dynamic sources are both rejected by `one` with the
  // same hidden 404 `bad_vod`; TMDB maps that validation failure to its own
  // 400 contract so restricted and nonexistent sources remain indistinguishable.
  let film: Awaited<ReturnType<typeof one>>;
  try {
    film = await one(id, env);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404 && error.code === "bad_vod") {
      throw new HttpError(400, "bad_vod", "影片编号无效");
    }
    throw error;
  }
  // 管理员后台配置优先（解密后使用），否则回退旧 TMDB_READ_ACCESS_TOKEN/TMDB_API_KEY。
  const tmdb = await resolveTmdbCredentials(env);
  if (!tmdbEnabled(tmdb)) return json({ enabled: false, matched: false });

  let meta;
  try {
    meta = await tmdbLookup({ name: film.name, year: film.year, type: film.type }, tmdb, deps);
  } catch (error) {
    if (error instanceof TmdbUnavailableError) {
      throw new HttpError(502, "tmdb_unavailable", "TMDB 资料暂时不可用，请稍后重试");
    }
    throw error;
  }
  if (!meta) return json({ enabled: true, matched: false });
  return json({ enabled: true, matched: true, meta });
}
