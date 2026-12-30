import type { Env } from "../env";
import { guardDirectEgress, readDirectEgressSnapshot } from "../lib/direct-egress";
import { buildDirectMatrixPayload } from "../lib/direct-matrix";
import { assertSameOrigin, handleError, json } from "../lib/http";
import {
  PILOT_REAL_LIVE_PINS,
  parsePilotRealLiveItemId,
  resolvePilotRealLiveEntry,
  type PilotRealLiveItemId,
} from "../lib/pilot-real-live";
import { requireAdmin, requireCsrf } from "../lib/session";
import { createPilotHandler } from "./playback-v2";

const CONFIG_PATH = "/api/admin/pilot-config";
const MATRIX_PATH = "/api/admin/pilot-matrix";
const PLANS_PATH = "/api/v2/playback/plans";
const RENEW_PATH = "/api/v2/playback/leases/renew";
const STOP_PATH = "/api/v2/playback/leases/stop";

// createPilotHandler only needs a loopback placeholder when real-live mode is
// enabled; the actual URL is always derived from the fixed pin locally.
const LIVE_PLACEHOLDER_ORIGIN = "http://127.0.0.1:9";
const STOP_PLACEHOLDER_ORIGIN = "https://media.example";

type V2Operation = "plan" | "renew" | "stop";

const V2_ROUTES: ReadonlyArray<readonly [string, V2Operation]> = [
  [PLANS_PATH, "plan"],
  [RENEW_PATH, "renew"],
  [STOP_PATH, "stop"],
];

interface PilotLiveConfig {
  readonly itemId: PilotRealLiveItemId;
  readonly mediaOrigin: string;
  readonly urlSha256: string;
}

function matrixEnabled(env: Env): boolean {
  return env.MYTV_PILOT_MATRIX === "1";
}

function killEnabled(env: Env): boolean {
  return env.MYTV_PILOT_KILL === "1";
}

function configuredLiveItem(env: Env): PilotRealLiveItemId | null {
  return parsePilotRealLiveItemId(env.MYTV_PILOT_LIVE);
}

function liveConfigured(env: Env): boolean {
  return configuredLiveItem(env) !== null;
}

async function resolveLiveConfig(env: Env): Promise<PilotLiveConfig | null> {
  if (killEnabled(env) || !liveConfigured(env)) return null;
  const itemId = configuredLiveItem(env);
  if (!itemId) return null;
  const resolved = await resolvePilotRealLiveEntry(itemId);
  if (!resolved.ok) return null;
  const pin = PILOT_REAL_LIVE_PINS.find((entry) => entry.itemId === itemId);
  if (!pin) return null;
  return {
    itemId,
    mediaOrigin: resolved.entry.mediaOrigin,
    urlSha256: pin.sha256,
  };
}

function hasQuery(request: Request): boolean {
  try {
    return new URL(request.url).search.length > 0;
  } catch {
    return true;
  }
}

function methodNotAllowed(allow: string): Response {
  return json(
    { error: { code: "method_not_allowed", message: `仅支持 ${allow}` } },
    405,
    { allow },
  );
}

function v2Error(
  status: number,
  code: string,
  message: string,
  headers?: HeadersInit,
): Response {
  return json({ version: 2, error: { code, message } }, status, headers);
}

function v2NotFound(): Response {
  return v2Error(404, "not_found", "接口不存在");
}

function adminNotFound(): Response {
  return json({ error: { code: "not_found", message: "接口不存在" } }, 404);
}

function queryError(request: Request, v2: boolean): Response | null {
  if (!hasQuery(request)) return null;
  return v2
    ? v2Error(400, "invalid_request", "接口不接受查询参数")
    : json({ error: { code: "invalid_query", message: "接口不接受查询参数" } }, 400);
}

function pilotHandler(itemId: PilotRealLiveItemId | null) {
  if (itemId) {
    return createPilotHandler(LIVE_PLACEHOLDER_ORIGIN, ["live"], 1, { realLive: itemId });
  }
  return createPilotHandler(STOP_PLACEHOLDER_ORIGIN);
}

async function routeDirectPilot(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  if (pathname === CONFIG_PATH) {
    if (!matrixEnabled(env) && !liveConfigured(env)) return adminNotFound();
    if (request.method.toUpperCase() !== "GET") return methodNotAllowed("GET");
    await requireAdmin(request, env);
    const invalidQuery = queryError(request, false);
    if (invalidQuery) return invalidQuery;
    const live = await resolveLiveConfig(env);
    return json({ adminMatrix: matrixEnabled(env), live });
  }

  if (pathname === MATRIX_PATH) {
    if (!matrixEnabled(env)) return adminNotFound();
    if (request.method.toUpperCase() !== "GET") return methodNotAllowed("GET");
    await requireAdmin(request, env);
    const invalidQuery = queryError(request, false);
    if (invalidQuery) return invalidQuery;
    return json({
      ...buildDirectMatrixPayload(),
      egress: readDirectEgressSnapshot(),
    });
  }

  const v2Route = V2_ROUTES.find(([path]) => path === pathname);
  if (!v2Route) return null;
  const [, operation] = v2Route;

  // Closed live configuration stops new issuance/renewal. Emergency kill is
  // enforced by guardDirectEgress so stop stays available for existing leases.
  if (operation !== "stop" && !liveConfigured(env)) return v2NotFound();
  if (request.method.toUpperCase() !== "POST") {
    return v2Error(405, "method_not_allowed", "仅支持 POST", { allow: "POST" });
  }
  assertSameOrigin(request);
  const auth = await requireAdmin(request, env);
  await requireCsrf(request, auth);
  const invalidQuery = queryError(request, true);
  if (invalidQuery) return invalidQuery;

  const handler = pilotHandler(configuredLiveItem(env));
  return guardDirectEgress(env, operation, () => handler(request, env));
}

export async function directPilotRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  try {
    return await routeDirectPilot(request, env, pathname);
  } catch (error) {
    return handleError(error);
  }
}
