import type { Env } from "../env";
import { HttpError, json, requireMethod } from "../lib/http";
import { requireAuth } from "../lib/session";
import {
  TmdbUnavailableError,
  tmdbEnabled,
  tmdbPersonDetails,
  tmdbPersonSearch,
  type TmdbDeps,
} from "../lib/tmdb";
import { resolveTmdbCredentials } from "../lib/integrations";

// Only these two query shapes are recognised. Any other query parameter is
// ignored; the client can never supply a URL, a TMDB path or extra TMDB
// parameters (language/page/include_adult are fixed in the lib).
const PEOPLE_PATH = "/api/vod/people";
const QUERY_MAX = 50;
const PERSON_ID = /^\d{1,10}$/;

function badPeople(): HttpError {
  return new HttpError(400, "bad_people", "演员查询参数无效");
}

function tmdbFailed(): HttpError {
  return new HttpError(502, "tmdb_unavailable", "TMDB 资料暂时不可用，请稍后重试");
}

/**
 * Clean a user supplied actor name: drop control/format characters (C0/C1,
 * zero-width joiners, Bidi overrides), collapse whitespace, trim. The result
 * must be 1..50 characters; otherwise the request is rejected.
 */
function peopleQuery(value: string): string {
  const cleaned = value
    .replace(/[\p{Cc}\p{Cf}]+/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length > QUERY_MAX) throw badPeople();
  return cleaned;
}

/**
 * GET /api/vod/people?q=<actor name>   -> {enabled, matched, people:[...]}
 * GET /api/vod/people?id=<tmdb person> -> {enabled, matched, person:{...}}
 *
 * Both forms require a logged-in user. Without TMDB credentials:
 *   search  -> 200 {enabled:false, people:[]}
 *   details -> 200 {enabled:false, matched:false}
 * Upstream failures map to 502 tmdb_unavailable with a fixed Chinese message;
 * no upstream URL, body, token or error text is forwarded.
 */
export async function vodPeopleRoutes(
  request: Request,
  env: Env,
  path: string,
  deps: TmdbDeps = {},
): Promise<Response | null> {
  if (path !== PEOPLE_PATH) return null;
  requireMethod(request, ["GET"]);
  await requireAuth(request, env);

  const params = new URL(request.url).searchParams;
  const rawQuery = params.get("q");
  const rawId = params.get("id");
  // Mixing both forms is ambiguous rather than "both filters"; reject it.
  if (rawQuery !== null && rawId !== null) throw badPeople();

  if (rawQuery !== null) {
    const query = peopleQuery(rawQuery);
    // 管理员后台配置优先（解密后使用），否则回退旧 TMDB_READ_ACCESS_TOKEN/TMDB_API_KEY。
    const tmdb = await resolveTmdbCredentials(env);
    if (!tmdbEnabled(tmdb)) return json({ enabled: false, people: [] });
    let people;
    try {
      people = await tmdbPersonSearch(query, tmdb, deps);
    } catch (error) {
      if (error instanceof TmdbUnavailableError) throw tmdbFailed();
      throw error;
    }
    return json({ enabled: true, matched: people.length > 0, people });
  }

  if (rawId !== null) {
    if (!PERSON_ID.test(rawId)) throw badPeople();
    const id = Number(rawId);
    if (!Number.isSafeInteger(id) || id <= 0) throw badPeople();
    const tmdb = await resolveTmdbCredentials(env);
    if (!tmdbEnabled(tmdb)) return json({ enabled: false, matched: false });
    let person;
    try {
      person = await tmdbPersonDetails(id, tmdb, deps);
    } catch (error) {
      if (error instanceof TmdbUnavailableError) throw tmdbFailed();
      throw error;
    }
    if (!person) return json({ enabled: true, matched: false });
    return json({ enabled: true, matched: true, person });
  }

  throw badPeople();
}
