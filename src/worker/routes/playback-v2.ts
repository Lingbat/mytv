import type { Env } from "../env";
import type { AuthContext } from "../types";
import { assertSameOrigin, HttpError, json, readJson } from "../lib/http";
import { requireAuth, requireCsrf } from "../lib/session";
import { issue, renew, stop, type PilotLeasePolicy } from "../lib/pilot-leases";
import {
  PILOT_PROVIDER,
  PILOT_PROVIDER_ID,
  PILOT_PROVIDER_REVISION,
  PILOT_SCOPE,
  getPilotEntry,
  isPilotChannelEnabled,
  parsePilotChannels,
  type PilotResolvedCatalogEntry,
} from "../lib/pilot-catalog";
import {
  isPilotRealLiveChannelSelection,
  parsePilotRealLiveItemId,
  resolvePilotRealLiveEntry,
  type PilotRealLiveFailure,
} from "../lib/pilot-real-live";
import {
  PlaybackV2Error,
  decidePlaybackV2,
  validateCreatePlanV2,
  type CreatePlanV2,
  type LeaseV2,
  type PlaybackDecisionContext,
  type PlaybackPlanV2,
  type PlaybackV2ErrorCode,
  type ResolvedDirectCandidate,
} from "../lib/playback-v2";

/**
 * 本地隔离的 v2 直连试点入口。
 *
 * 该模块是独立 handler，不挂到生产 Worker 路由。默认行为保持合成模式；显式
 * 注入真实直播条目时，服务端只从固定摘要校验后的条目中签发。客户端不能提交
 * URL、Header、Cookie、私密作用域或并发配置。所有成功与失败响应均为
 * Cache-Control: no-store；本模块不发起任何出站请求。
 */

const PLANS_PATH = "/api/v2/playback/plans";
const RENEW_PATH = "/api/v2/playback/leases/renew";
const STOP_PATH = "/api/v2/playback/leases/stop";

type PilotRoute = "plans" | "renew" | "stop";

const PILOT_ROUTES: ReadonlyArray<readonly [PilotRoute, string]> = [
  ["plans", PLANS_PATH],
  ["renew", RENEW_PATH],
  ["stop", STOP_PATH],
];

const PILOT_START_WINDOW_MS = 60_000;
const PILOT_BODY_LIMIT = 16 * 1024;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function normalizeMediaOrigin(value: string): string | null {
  if (typeof value !== "string" || !value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.pathname !== "/" || url.search || url.hash) return null;
  return url.origin;
}

function normalizeLoopbackPlaceholderOrigin(value: string): string | null {
  if (typeof value !== "string" || !value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
    return null;
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
  return url.origin;
}

function matchRoute(pathname: string): PilotRoute | null {
  for (const [route, path] of PILOT_ROUTES) {
    if (pathname === path) return route;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKnownKeys(value: Record<string, unknown>, allowed: readonly string[], code: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new HttpError(400, code, "请求包含不允许的字段");
    }
  }
}

function v2ErrorResponse(
  status: number,
  code: string,
  message: string,
  options: { requestId?: string; headers?: HeadersInit } = {},
): Response {
  const error: { code: string; message: string; requestId?: string } = { code, message };
  if (options.requestId) error.requestId = options.requestId;
  return json({ version: 2, error }, status, options.headers);
}

function statusForPlaybackError(code: PlaybackV2ErrorCode): number {
  switch (code) {
    case "unsupported_version":
    case "invalid_request":
    case "invalid_media":
    case "invalid_device":
    case "invalid_choice":
    case "invalid_lease":
    case "https_required":
    case "origin_not_allowed":
    case "provider_credentials_required":
      return 400;
    case "plan_expired":
    case "late_lease":
      return 409;
    default:
      return 500;
  }
}

function normalizeRouteError(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof PlaybackV2Error) {
    return { status: statusForPlaybackError(error.code), code: error.code, message: error.message };
  }
  if (error && typeof error === "object") {
    const record = error as { status?: unknown; code?: unknown; message?: unknown };
    if (
      typeof record.status === "number" &&
      Number.isInteger(record.status) &&
      record.status >= 400 &&
      record.status <= 599 &&
      typeof record.code === "string" &&
      record.code.length > 0 &&
      record.code.length <= 128
    ) {
      const internal = record.status >= 500 && record.code === "internal_error";
      return {
        status: record.status,
        code: record.code,
        message: internal
          ? "服务器内部错误"
          : typeof record.message === "string" && record.message
            ? record.message
            : "请求失败",
      };
    }
  }
  return { status: 500, code: "internal_error", message: "服务器内部错误" };
}

function realLiveRouteError(reason: PilotRealLiveFailure): HttpError {
  switch (reason) {
    case "unknown_item":
      return new HttpError(404, "media_not_found", "未找到试点媒体");
    case "revision_mismatch":
    case "source_changed":
      return new HttpError(409, "source_changed", "预登记来源校验失败，拒绝使用");
    case "source_unavailable":
      return new HttpError(503, "strict_direct_unavailable", "预登记来源当前不可用");
  }
}

function assertPilotRequestHandle(body: CreatePlanV2): void {
  if (body.media.providerId !== PILOT_PROVIDER_ID) {
    throw new HttpError(404, "media_not_found", "未找到试点媒体");
  }
  if (body.media.providerRevision !== PILOT_PROVIDER_REVISION) {
    throw new HttpError(409, "stale_revision", "来源修订已过期");
  }
  if (body.media.scope !== PILOT_SCOPE || body.media.streamId !== undefined) {
    throw new HttpError(404, "media_not_found", "未找到试点媒体");
  }
}

async function resolveRealLivePilotEntry(
  body: CreatePlanV2,
  enabledChannels: readonly string[],
  realLive: string,
): Promise<PilotResolvedCatalogEntry> {
  assertPilotRequestHandle(body);
  if (body.media.itemId !== realLive) {
    throw new HttpError(404, "media_not_found", "未找到试点媒体");
  }
  const resolved = await resolvePilotRealLiveEntry(realLive);
  if (!resolved.ok) throw realLiveRouteError(resolved.reason);
  if (!isPilotChannelEnabled(resolved.entry, enabledChannels)) {
    throw new HttpError(403, "provider_disabled", "该频道未启用");
  }
  return resolved.entry;
}

function resolveSyntheticPilotEntry(
  body: CreatePlanV2,
  enabledChannels: readonly string[],
  mediaOrigin: string,
): PilotResolvedCatalogEntry {
  assertPilotRequestHandle(body);
  const entry = getPilotEntry(body.media.itemId);
  if (!entry) {
    throw new HttpError(404, "media_not_found", "未找到试点媒体");
  }
  if (!isPilotChannelEnabled(entry, enabledChannels)) {
    throw new HttpError(403, "provider_disabled", "该频道未启用");
  }
  return {
    ...entry,
    source: "synthetic",
    url: `${mediaOrigin}${entry.path}`,
    mediaOrigin,
  };
}

function parseLeaseRef(raw: unknown): { id: string; generation: number } {
  if (!isRecord(raw)) {
    throw new HttpError(400, "invalid_request", "请求体必须是 JSON 对象");
  }
  if (raw.version !== 2) {
    throw new HttpError(400, "unsupported_version", "仅支持 v2 租约请求");
  }
  assertKnownKeys(raw, ["version", "lease"], "invalid_request");
  if (!isRecord(raw.lease)) {
    throw new HttpError(400, "invalid_lease", "lease 必须是对象");
  }
  assertKnownKeys(raw.lease, ["id", "generation"], "invalid_lease");
  const id = raw.lease.id;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw new HttpError(400, "invalid_lease", "lease.id 无效");
  }
  const generation = raw.lease.generation;
  if (!Number.isSafeInteger(generation) || (generation as number) < 1) {
    throw new HttpError(400, "invalid_lease", "lease.generation 无效");
  }
  return { id, generation: generation as number };
}

function buildPilotPlanFactory(
  body: CreatePlanV2,
  entry: PilotResolvedCatalogEntry,
) {
  return (lease: LeaseV2, issuedAt: number, planId: string): PlaybackPlanV2 => {
    const startBefore = Math.min(lease.expiresAt, issuedAt + PILOT_START_WINDOW_MS);
    if (startBefore <= issuedAt) {
      throw new HttpError(409, "lease_invalid", "租约已失效");
    }
    const candidate: ResolvedDirectCandidate = {
      kind: "web-direct",
      engine: entry.engine,
      url: entry.url,
      format: entry.format,
      mediaOrigins: [entry.mediaOrigin],
      cors: "anonymous",
      resourceControl: "allowlist",
    };
    const context: PlaybackDecisionContext = {
      now: issuedAt,
      issuedAt,
      planId,
      startBefore,
      provider: PILOT_PROVIDER,
      candidates: [candidate],
      lease,
    };
    return decidePlaybackV2(body, context);
  };
}

export interface PilotHandlerOptions {
  readonly realLive?: string;
}

function realLiveSelectionFromOptions(
  options: string | PilotHandlerOptions | undefined,
): string | undefined {
  if (typeof options === "string") return options;
  return options?.realLive;
}

export function createPilotHandler(
  mediaOrigin: string,
  enabledChannels: string[] = [],
  maxConcurrent: 1 | 2 = 1,
  options?: string | PilotHandlerOptions,
): (request: Request, env: Env) => Promise<Response> {
  const rawRealLive = realLiveSelectionFromOptions(options);
  const realLiveRequested = rawRealLive !== undefined;
  const realLive = realLiveRequested ? parsePilotRealLiveItemId(rawRealLive) : null;
  const origin = realLiveRequested
    ? normalizeLoopbackPlaceholderOrigin(mediaOrigin)
    : normalizeMediaOrigin(mediaOrigin);
  const channels = parsePilotChannels(enabledChannels);
  const concurrency = maxConcurrent === 2 ? 2 : 1;
  const realLiveConfigValid =
    !realLiveRequested ||
    (realLive !== null && isPilotRealLiveChannelSelection(enabledChannels) && origin !== null);
  const policy: PilotLeasePolicy | null = realLiveRequested
    ? { enabledChannels: channels, maxConcurrent: concurrency, realLive: realLive ?? rawRealLive }
    : channels.length > 0 || concurrency > 1
      ? { enabledChannels: channels, maxConcurrent: concurrency }
      : null;

  return async (request: Request, env: Env): Promise<Response> => {
    let requestId: string | undefined;
    try {
      if (!origin || !realLiveConfigValid) {
        return v2ErrorResponse(500, "pilot_config_invalid", "试点媒体 Origin 配置无效");
      }

      let pathname: string;
      try {
        pathname = new URL(request.url).pathname;
      } catch {
        throw new HttpError(400, "invalid_request", "请求地址无效");
      }

      const route = matchRoute(pathname);
      if (!route) {
        return v2ErrorResponse(404, "not_found", "接口不存在");
      }
      if (request.method.toUpperCase() !== "POST") {
        return v2ErrorResponse(405, "method_not_allowed", "仅支持 POST", {
          headers: { allow: "POST" },
        });
      }

      assertSameOrigin(request);
      const auth: AuthContext = await requireAuth(request, env);
      await requireCsrf(request, auth);
      const payload = await readJson<unknown>(request, PILOT_BODY_LIMIT);

      if (route === "plans") {
        const body = validateCreatePlanV2(payload);
        requestId = body.requestId;
        const entry = realLive
          ? await resolveRealLivePilotEntry(body, channels, realLive)
          : resolveSyntheticPilotEntry(body, channels, origin);
        const build = buildPilotPlanFactory(body, entry);
        const plan = policy
          ? await issue(env.DB, auth, body, build, policy)
          : await issue(env.DB, auth, body, build);
        return json(plan);
      }

      const leaseRef = parseLeaseRef(payload);
      if (route === "renew") {
        const lease = policy
          ? await renew(env.DB, auth, leaseRef, policy)
          : await renew(env.DB, auth, leaseRef);
        return json({ version: 2, lease });
      }

      await stop(env.DB, auth, leaseRef);
      return json({ version: 2, ok: true });
    } catch (error) {
      const normalized = normalizeRouteError(error);
      return v2ErrorResponse(normalized.status, normalized.code, normalized.message, { requestId });
    }
  };
}
