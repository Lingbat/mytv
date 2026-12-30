import worker from "./index";
import type { Env } from "./env";
import { assertSameOrigin, handleError, HttpError } from "./lib/http";
import {
  attachWorkerControlSelfTestTelemetry,
  createProxyEgressObserver,
  isWorkerLegacyMediaPath,
} from "./lib/pilot-telemetry";
import { directPilotRoutes } from "./routes/direct-pilot";
import { proxyRoutes } from "./routes/proxy";

const V2_PATHS = new Set([
  "/api/v2/playback/plans",
  "/api/v2/playback/leases/renew",
  "/api/v2/playback/leases/stop",
]);

const PILOT_PATHS = new Set([
  "/api/admin/pilot-config",
  "/api/admin/pilot-matrix",
  ...V2_PATHS,
]);

const CONTRACT_403_CODES = new Set([
  "csrf_invalid",
  "private_locked",
  "provider_disabled",
  "lease_invalid",
]);

const ROLE_ERROR_CODES = new Set(["forbidden", "admin_required", "role_required"]);
const CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

function normalizedPath(pathname: string): string {
  if (pathname.length > 1) {
    const trimmed = pathname.replace(/\/+$/, "");
    return trimmed || "/";
  }
  return pathname;
}

function isMutating(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasNoStore(headers: Headers): boolean {
  return /(?:^|,)\s*no-store\b/i.test(headers.get("cache-control") || "");
}

function normalizedErrorCode(status: number, rawCode: unknown): string {
  const code =
    typeof rawCode === "string" && CODE_PATTERN.test(rawCode) ? rawCode : undefined;
  if (status === 401) return "auth_required";
  if (status === 403) {
    if (code && ROLE_ERROR_CODES.has(code)) return "provider_disabled";
    if (code && CONTRACT_403_CODES.has(code)) return code;
    return "csrf_invalid";
  }
  if (code) return code;
  switch (status) {
    case 400:
      return "invalid_request";
    case 404:
      return "not_found";
    case 405:
      return "method_not_allowed";
    case 409:
      return "request_conflict";
    case 429:
      return "rate_limited";
    case 502:
      return "provider_bad_response";
    case 503:
      return "provider_unavailable";
    case 504:
      return "provider_timeout";
    default:
      return status >= 500 ? "internal_error" : "invalid_request";
  }
}

function defaultErrorMessage(status: number, code: string): string {
  switch (code) {
    case "auth_required":
      return "请先登录";
    case "csrf_invalid":
      return "请求来源或 CSRF 校验失败";
    case "provider_disabled":
      return "该频道未启用";
    case "not_found":
      return "接口不存在";
    case "method_not_allowed":
      return "请求方法不支持";
    case "internal_error":
      return "服务器内部错误";
    default:
      return status >= 500 ? "服务器内部错误" : "请求失败";
  }
}

function normalizedErrorMessage(status: number, code: string, rawMessage: unknown): string {
  if (code === "internal_error") return "服务器内部错误";
  if (typeof rawMessage === "string" && rawMessage.trim().length > 0 && rawMessage.length <= 500) {
    return rawMessage;
  }
  return defaultErrorMessage(status, code);
}

function withNoStore(response: Response, headers: Headers): Headers {
  const next = new Headers(headers);
  next.delete("content-length");
  next.set("cache-control", "no-store");
  return next;
}

async function normalizeV2ErrorResponse(response: Response): Promise<Response> {
  if (response.status < 400) return response;

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(await response.clone().text());
  } catch {
    parsed = null;
  }

  if (
    isRecord(parsed) &&
    parsed.version === 2 &&
    isRecord(parsed.error) &&
    typeof parsed.error.code === "string" &&
    typeof parsed.error.message === "string"
  ) {
    if (hasNoStore(response.headers)) return response;
    const headers = withNoStore(response, response.headers);
    return new Response(await response.text(), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
  const code = normalizedErrorCode(response.status, error?.code);
  const message = normalizedErrorMessage(response.status, code, error?.message);
  const headers = withNoStore(response, response.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify({ version: 2, error: { code, message } }), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    if (!PILOT_PATHS.has(pathname)) {
      // Legacy /p media telemetry is injected only by this isolated pilot
      // entry. Behavior mirrors index.ts: normalize trailing slashes, call
      // proxyRoutes, and pass errors through the same handleError boundary.
      if (isWorkerLegacyMediaPath(pathname)) {
        const observer = createProxyEgressObserver(env);
        if (observer) {
          try {
            const response = await proxyRoutes(
              request,
              env,
              normalizedPath(pathname),
              observer,
            );
            if (response) return response;
            throw new HttpError(404, "not_found", "播放地址不存在");
          } catch (error) {
            if (!observer.attempted && !observer.blocked) observer.blockBeforeEgress();
            return handleError(error);
          }
        }
      }
      const response = await worker.fetch(request, env);
      return attachWorkerControlSelfTestTelemetry(response, env, pathname);
    }

    let response: Response;
    try {
      // Match the default Worker's cross-site protection before handling any
      // pilot API mutation. Unmatched requests fall through to the original
      // Worker so old paths and its existing error behavior stay unchanged.
      if (isMutating(request.method.toUpperCase())) assertSameOrigin(request);
      const pilot = await directPilotRoutes(request, env, pathname);
      response = pilot ?? (await worker.fetch(request, env));
    } catch (error) {
      response = handleError(error);
    }

    const finalized = V2_PATHS.has(pathname)
      ? await normalizeV2ErrorResponse(response)
      : response;
    return attachWorkerControlSelfTestTelemetry(finalized, env, pathname);
  },
} satisfies ExportedHandler<Env>;
