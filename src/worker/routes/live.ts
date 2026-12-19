import type { Env } from "../env";
import { HttpError, json } from "../lib/http";
import { requireAuth } from "../lib/session";
import {
  ensureDefaultSource,
  getLiveCatalog,
  getLiveSources,
} from "../lib/source-store";

/**
 * Public (authenticated) live endpoints.
 *   GET /api/live/sources
 *   GET /api/live/catalog?sourceId=
 *
 * Only channel metadata is ever returned; upstream URLs, per-line headers
 * and source snapshot text stay on the server.
 */
export async function liveRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const isSources = pathname === "/api/live/sources";
  const isCatalog = pathname === "/api/live/catalog";
  if (!isSources && !isCatalog) return null;

  const method = request.method.toUpperCase();
  if (method !== "GET") {
    throw new HttpError(405, "method_not_allowed", "请求方法不支持");
  }

  await ensureDefaultSource(env);
  await requireAuth(request, env);

  if (isSources) {
    return json(await getLiveSources(env));
  }
  let sourceId: string | null = null;
  try {
    const raw = new URL(request.url).searchParams.get("sourceId");
    sourceId = raw && raw.trim() ? raw.trim() : null;
  } catch {
    throw new HttpError(400, "bad_request", "请求地址无效");
  }
  return json(await getLiveCatalog(env, sourceId));
}
