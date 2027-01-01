import type { Env } from "../env";
import type { AuthContext } from "../types";
import { HttpError, json, readJson } from "../lib/http";
import { writeAudit } from "../lib/audit";
import { requireAdmin, requireCsrf } from "../lib/session";
import { requirePrivateGrant } from "../lib/privacy";
import { getSubscription } from "../lib/subscriptions";
import { discoverVodMediaHosts } from "../lib/vod-host-discovery";
import {
  assertStrictDirectPatchAllowed,
  catalogUrlKey,
  createDynamic,
  getDynamic,
  listDynamic,
  normalizeCatalogUrl,
  normalizeMediaHosts,
  normalizeRating,
  normalizeVodSourceName,
  patchDynamic,
  type VodRating,
} from "../lib/vod-registry";

const PREFIX = "/api/admin/vod-sources";
const MAX_BODY_BYTES = 32 * 1024;

type RouteMatch =
  | { kind: "collection" }
  | { kind: "import" }
  | { kind: "item"; rawId: string };

function matchRoute(pathname: string): RouteMatch | null {
  if (pathname === PREFIX || pathname === `${PREFIX}/`) return { kind: "collection" };
  if (pathname === `${PREFIX}/import` || pathname === `${PREFIX}/import/`) return { kind: "import" };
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
  assertStrictDirectPatchAllowed(current.playbackMode, patch);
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

function parseSubscriptionId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 100 ||
    /[\u0000-\u001f\u007f/]/.test(value)
  ) {
    throw new HttpError(400, "invalid_subscription_id", "订阅 ID 无效");
  }
  return value;
}

async function importSource(request: Request, env: Env, auth: AuthContext) {
  const body = asRecord(await readJson<unknown>(request, MAX_BODY_BYTES));
  const subscriptionId = parseSubscriptionId(body.subscriptionId);
  if (
    typeof body.entryIndex !== "number" ||
    !Number.isSafeInteger(body.entryIndex) ||
    body.entryIndex < 0
  ) {
    throw new HttpError(400, "invalid_entry_index", "entryIndex 必须是非负整数");
  }
  const entryIndex = body.entryIndex;
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    throw new HttpError(400, "invalid_enabled", "enabled 必须为布尔值");
  }
  if (body.mediaHosts !== undefined && !Array.isArray(body.mediaHosts)) {
    throw new HttpError(400, "invalid_vod_media_host", "mediaHosts 必须为 1–4 个媒体主机数组");
  }

  const subscription = await getSubscription(env, subscriptionId);
  if (!subscription) {
    throw new HttpError(404, "subscription_not_found", "订阅不存在或已被移除");
  }
  const entry = subscription.inspection.entries[entryIndex];
  if (!entry) {
    throw new HttpError(422, "subscription_entry_not_found", "订阅快照中不存在对应条目");
  }
  if (entry.kind !== "cms") {
    throw new HttpError(422, "subscription_entry_not_cms", "只能导入标准 CMS 条目");
  }

  // The snapshot is the only source of the CMS URL. A client-provided URL is
  // never read, so it cannot redirect the import to another catalogue.
  const catalogUrl = normalizeCatalogUrl(entry.url);
  const manualHostsProvided = body.mediaHosts !== undefined || body.mediaHost !== undefined;
  const discoveryMode = manualHostsProvided ? "manual" : "auto";
  let mediaHosts: string[];
  let discoveryFallback = false;
  if (manualHostsProvided) {
    mediaHosts = normalizeMediaHosts(
      body.mediaHosts !== undefined ? body.mediaHosts : body.mediaHost,
    );
  } else {
    const discovery = await discoverVodMediaHosts({ url: catalogUrl });
    mediaHosts = discovery.mediaHosts;
    discoveryFallback = discovery.fallback === true;
  }
  const name = normalizeVodSourceName(body.name !== undefined ? body.name : entry.name);
  const source = await createDynamic(env, {
    name,
    url: catalogUrl,
    mediaHost: mediaHosts[0],
    mediaHosts,
    rating: "general",
    playbackMode: "strict-direct",
    enabled: body.enabled === undefined ? true : body.enabled,
    link: {
      subscriptionId,
      entryKey: catalogUrlKey(catalogUrl),
      entryIndex,
    },
  }, {
    actorId: auth.user.id,
    action: "vod_source.import",
    targetType: "vod_source",
    detail: created => ({
      subscriptionId,
      entryIndex,
      sourceId: created.id,
      name: created.name,
      playbackMode: created.playbackMode,
      enabled: created.enabled,
      discovery: discoveryMode,
      hostCount: created.mediaHosts.length,
      ...(discoveryFallback ? { fallback: true } : {}),
    }),
  });
  return json({ source }, 201);
}

export async function vodAdminRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const route = matchRoute(pathname);
  if (!route) return null;

  const method = request.method.toUpperCase();
  const allowed = route.kind === "collection"
    ? ["GET"]
    : route.kind === "import" ? ["POST"] : ["PATCH"];
  if (!allowed.includes(method)) {
    throw new HttpError(405, "method_not_allowed", "请求方法不支持");
  }

  const auth = await requireAdmin(request, env);
  if (method !== "GET") await requireCsrf(request, auth);

  if (route.kind === "collection") {
    const sources = (await listDynamic(env)).map(source => ({
      ...source,
      privateEnabled: source.privateEnabled === true,
    }));
    return json({ sources });
  }
  if (route.kind === "import") return importSource(request, env, auth);
  return updateSource(request, env, auth, decodeSourceId(route.rawId));
}
