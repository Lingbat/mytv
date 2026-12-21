import type { Env } from "../env";
import type { AuthContext } from "../types";
import { HttpError, json, readJson } from "../lib/http";
import { writeAudit } from "../lib/audit";
import { requireAdmin, requireCsrf } from "../lib/session";
import { requirePrivateGrant } from "../lib/privacy";
import {
  createDynamic,
  getDynamic,
  listDynamic,
  normalizeCandidate,
  normalizeRating,
  normalizeVodSourceName,
  patchDynamic,
  type DynamicSourceInput,
  type VodRating,
} from "../lib/vod-registry";

const PREFIX = "/api/admin/vod-sources";
const MAX_BODY_BYTES = 32 * 1024;

type RouteMatch =
  | { kind: "collection" }
  | { kind: "item"; rawId: string };

function matchRoute(pathname: string): RouteMatch | null {
  if (pathname === PREFIX || pathname === `${PREFIX}/`) return { kind: "collection" };
  if (!pathname.startsWith(`${PREFIX}/`)) return null;
  const rest = pathname.slice(PREFIX.length);
  const match = /^\/([^/]+)$/.exec(rest);
  if (!match) return null;
  return { kind: "item", rawId: match[1] };
}

function decodeSourceId(rawId: string): string {
  let id: string;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    throw new HttpError(400, "invalid_vod_source_id", "动态片源编号无效");
  }
  if (!/^[xyz][a-z]$/.test(id)) {
    throw new HttpError(400, "invalid_vod_source_id", "动态片源编号无效");
  }
  return id;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_body", "请求内容格式错误");
  }
  return value as Record<string, unknown>;
}

async function createSource(request: Request, env: Env, actorId: string) {
  const body = asRecord(await readJson<unknown>(request, MAX_BODY_BYTES));
  const normalized = normalizeCandidate({ url: body.url, mediaHost: body.mediaHost });
  const input: DynamicSourceInput = {
    name: normalizeVodSourceName(body.name),
    url: normalized.url,
    mediaHost: normalized.mediaHost,
    rating: normalizeRating(body.rating, "unknown"),
  };
  const source = await createDynamic(env, input);
  await writeAudit(env, actorId, "vod_source.create", "vod_source", source.id, {
    name: source.name,
    mediaHost: source.mediaHost,
    rating: source.rating,
    enabled: source.enabled,
  });
  return json({ source }, 201);
}

async function updateSource(request: Request, env: Env, auth: AuthContext, id: string) {
  const body = asRecord(await readJson<unknown>(request, MAX_BODY_BYTES));
  const patch: { rating?: VodRating; enabled?: boolean; privateEnabled?: boolean } = {};
  if (body.rating !== undefined) patch.rating = normalizeRating(body.rating);
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") {
      throw new HttpError(400, "invalid_enabled", "enabled 必须为布尔值");
    }
    patch.enabled = body.enabled;
  }
  if (body.privateEnabled !== undefined) {
    if (typeof body.privateEnabled !== "boolean") {
      throw new HttpError(400, "invalid_private_enabled", "privateEnabled 必须为布尔值");
    }
    patch.privateEnabled = body.privateEnabled;
  }

  const current = await getDynamic(env, id);
  if (!current) throw new HttpError(404, "vod_source_not_found", "点播源不存在");
  const touchesPrivate = patch.privateEnabled !== undefined ||
    (patch.rating !== undefined && current.privateEnabled === true);
  if (touchesPrivate) await requirePrivateGrant(env, auth);

  const source = await patchDynamic(env, id, patch);
  await writeAudit(env, auth.user.id, "vod_source.update", "vod_source", source.id, {
    fields: Object.keys(patch),
    rating: source.rating,
    enabled: source.enabled,
    privateEnabled: source.privateEnabled === true,
  });
  return json({ source });
}

export async function vodAdminRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const route = matchRoute(pathname);
  if (!route) return null;

  const method = request.method.toUpperCase();
  const allowed = route.kind === "collection" ? ["GET", "POST"] : ["PATCH"];
  if (!allowed.includes(method)) {
    throw new HttpError(405, "method_not_allowed", "请求方法不支持");
  }

  const auth = await requireAdmin(request, env);
  if (method !== "GET") await requireCsrf(request, auth);

  if (route.kind === "collection") {
    if (method === "GET") {
      const sources = (await listDynamic(env)).map(source => ({
        ...source,
        privateEnabled: source.privateEnabled === true,
      }));
      return json({ sources });
    }
    return createSource(request, env, auth.user.id);
  }
  return updateSource(request, env, auth, decodeSourceId(route.rawId));
}
