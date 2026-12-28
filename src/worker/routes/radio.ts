import type { Env } from "../env";
import { HttpError, json, readJson } from "../lib/http";
import { getRadioCatalog } from "../lib/radio-store";
import { ensureBuiltinMusicRadio, ensureBuiltinRadio } from "../lib/radio-builtin";
import { getRadioBrowserFacets, searchRadioBrowser } from "../lib/radio-browser";
import { fetchRadioArtwork } from "../lib/radio-art";
import { checkRadioStreamHealth } from "../lib/radio-health";
import { requireAuth, requireCsrf } from "../lib/session";

const RADIO_ART_PREFIX = "/api/radio/art/";

function queryParam(params: URLSearchParams, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = params.get(name);
    if (value !== null) return value;
  }
  return undefined;
}

/**
 * Public (authenticated) radio endpoints.
 *   GET /api/radio/catalog
 *   GET /api/radio/search
 *   GET /api/radio/facets
 *   GET /api/radio/art/:stationId
 *   POST /api/radio/health (authenticated + CSRF; lightweight reachability probe)
 *
 * Only public station metadata and stream summaries leave the Worker.
 * Upstream stream URLs, request headers and raw artwork/favicon addresses stay
 * server-side; search/facets are no-store and artwork is privately cacheable.
 */
export async function radioRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const isCatalog = pathname === "/api/radio/catalog";
  const isSearch = pathname === "/api/radio/search";
  const isFacets = pathname === "/api/radio/facets";
  const isArt = pathname.startsWith(RADIO_ART_PREFIX);
  const isHealth = pathname === "/api/radio/health";
  if (!isCatalog && !isSearch && !isFacets && !isArt && !isHealth) return null;

  const method = request.method.toUpperCase();
  if (isHealth) {
    if (method !== "POST") {
      throw new HttpError(405, "method_not_allowed", "请求方法不支持");
    }
    const auth = await requireAuth(request, env);
    await requireCsrf(request, auth);
    const body = await readJson<{ stationId?: unknown; streamId?: unknown }>(request, 2048);
    if (
      !body ||
      typeof body.stationId !== "string" ||
      !body.stationId ||
      body.stationId.length > 128 ||
      typeof body.streamId !== "string" ||
      !body.streamId ||
      body.streamId.length > 128
    ) {
      throw new HttpError(400, "invalid_radio_health_request", "电台健康检查参数无效");
    }
    return json({ health: await checkRadioStreamHealth(env, body.stationId, body.streamId) });
  }
  if (method !== "GET") {
    throw new HttpError(405, "method_not_allowed", "请求方法不支持");
  }

  await requireAuth(request, env);

  if (isCatalog) {
    await ensureBuiltinRadio(env);
    await ensureBuiltinMusicRadio(env);
    return json(await getRadioCatalog(env));
  }

  if (isSearch) {
    const params = new URL(request.url).searchParams;
    const result = await searchRadioBrowser(env, {
      q: queryParam(params, "q"),
      countryCode: queryParam(params, "countryCode", "country"),
      language: queryParam(params, "language"),
      genre: queryParam(params, "genre", "tag"),
      page: queryParam(params, "page"),
      limit: queryParam(params, "limit"),
    });
    return json(result);
  }

  if (isFacets) {
    return json(await getRadioBrowserFacets(env));
  }

  const encodedId = pathname.slice(RADIO_ART_PREFIX.length);
  if (!encodedId || encodedId.includes("/")) {
    throw new HttpError(404, "radio_art_not_found", "电台台标不存在");
  }
  let stationId: string;
  try {
    stationId = decodeURIComponent(encodedId);
  } catch {
    throw new HttpError(404, "radio_art_not_found", "电台台标不存在");
  }
  const artwork = await fetchRadioArtwork(env, stationId);
  artwork.headers.append("vary", "Cookie");
  return artwork;
}
