import type { Env } from "../env";
import { HttpError, json } from "../lib/http";
import { getRadioCatalog } from "../lib/radio-store";
import { ensureBuiltinRadio } from "../lib/radio-builtin";
import { getRadioBrowserFacets, searchRadioBrowser } from "../lib/radio-browser";
import { fetchRadioArtwork } from "../lib/radio-art";
import { requireAuth } from "../lib/session";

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
  if (!isCatalog && !isSearch && !isFacets && !isArt) return null;

  const method = request.method.toUpperCase();
  if (method !== "GET") {
    throw new HttpError(405, "method_not_allowed", "请求方法不支持");
  }

  await requireAuth(request, env);

  if (isCatalog) {
    await ensureBuiltinRadio(env);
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
  return fetchRadioArtwork(env, stationId);
}
