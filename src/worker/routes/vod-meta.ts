import type { Env } from "../env";
import { HttpError, json, requireMethod } from "../lib/http";
import { requireAuth } from "../lib/session";
import {
  TmdbUnavailableError,
  tmdbEnabled,
  tmdbLookup,
} from "../lib/tmdb";
import { one } from "./vod";

// Provider ids only (e.g. iq-123). Never accept a client supplied title,
// year, type or TMDB id: the lookup input comes from the provider detail.
const FILM_ID = /^[a-z]{2}-\d{1,10}$/;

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
 */
export async function vodMetaRoutes(request: Request, env: Env, path: string) {
  if (path !== "/api/vod/meta") return null;
  requireMethod(request, ["GET"]);
  await requireAuth(request, env);
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!FILM_ID.test(id)) throw new HttpError(400, "bad_vod", "影片编号无效");

  // Validate the id through the provider detail path (source allow-list,
  // disabled sources, name/year/type). This is the only lookup input.
  const film = await one(id, env);
  if (!tmdbEnabled(env)) return json({ enabled: false, matched: false });

  let meta;
  try {
    meta = await tmdbLookup({ name: film.name, year: film.year, type: film.type }, env);
  } catch (error) {
    if (error instanceof TmdbUnavailableError) {
      throw new HttpError(502, "tmdb_unavailable", "TMDB 资料暂时不可用，请稍后重试");
    }
    throw error;
  }
  if (!meta) return json({ enabled: true, matched: false });
  return json({ enabled: true, matched: true, meta });
}
