import type { Env } from "../env";
import { HttpError, json, readJson, requireMethod } from "../lib/http";
import { requireAdmin, requireCsrf } from "../lib/session";
import {
  MAX_SOURCE_CONFIG_BODY_BYTES,
  exportSourceConfig,
  importSourceConfig,
  previewSourceConfigImport,
  safeSourceConfigError,
} from "../lib/source-config-sync";

const PREFIX = "/api/admin/source-config";

type RouteKind = "export" | "preview" | "import";

interface RouteMatch {
  kind: RouteKind;
  allowed: string[];
}

function matchRoute(pathname: string): RouteMatch | null {
  if (pathname === `${PREFIX}/export`) return { kind: "export", allowed: ["GET"] };
  if (pathname === `${PREFIX}/preview`) return { kind: "preview", allowed: ["POST"] };
  if (pathname === `${PREFIX}/import`) return { kind: "import", allowed: ["POST"] };
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requestBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) {
    throw new HttpError(400, "invalid_request", "请求内容格式错误");
  }
  return body;
}

function packageFromBody(body: Record<string, unknown>): unknown {
  if (!Object.prototype.hasOwnProperty.call(body, "package")) {
    throw new HttpError(400, "invalid_source_config_package", "请提供配置包");
  }
  return body.package;
}

/** Apply same-origin checks to read responses as well when a browser sends Origin. */
function assertAllowedOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  if (!origin) return;
  let expected: string;
  try {
    expected = new URL(request.url).origin;
  } catch {
    throw new HttpError(400, "bad_request", "请求地址无效");
  }
  if (origin !== expected) {
    throw new HttpError(403, "bad_origin", "请求来源不被允许");
  }
}

/**
 * Portable source configuration sync:
 *   GET  /api/admin/source-config/export
 *   POST /api/admin/source-config/preview
 *   POST /api/admin/source-config/import
 *
 * Every endpoint requires an admin session. Mutations also require the
 * session-bound CSRF token and same-origin protection. Preview/import
 * responses and audit details never contain raw URLs, headers or content.
 */
export async function sourceConfigSyncRoutes(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const route = matchRoute(pathname);
  if (!route) return null;
  requireMethod(request, route.allowed);
  assertAllowedOrigin(request);
  const method = request.method.toUpperCase();
  const auth = await requireAdmin(request, env);
  if (method !== "GET") await requireCsrf(request, auth);

  try {
    switch (route.kind) {
      case "export": {
        const type = new URL(request.url).searchParams.get("type");
        if (type !== null && type !== "live" && type !== "radio") {
          throw new HttpError(400, "invalid_source_config_type", "导出类型必须是 live 或 radio");
        }
        return json(await exportSourceConfig(env, type ?? undefined));
      }
      case "preview": {
        const body = requestBody(await readJson<unknown>(request, MAX_SOURCE_CONFIG_BODY_BYTES));
        return json(await previewSourceConfigImport(env, packageFromBody(body)));
      }
      case "import": {
        const body = requestBody(await readJson<unknown>(request, MAX_SOURCE_CONFIG_BODY_BYTES));
        if (body.confirm !== true) {
          throw new HttpError(400, "confirmation_required", "请确认导入配置包");
        }
        return json(await importSourceConfig(env, packageFromBody(body), { actorId: auth.user.id }));
      }
    }
  } catch (error) {
    const fallback =
      route.kind === "import"
        ? "配置导入失败，请稍后重试"
        : route.kind === "preview"
          ? "配置预览失败，请稍后重试"
          : "配置导出失败，请稍后重试";
    throw safeSourceConfigError(error, fallback, `source_config_${route.kind}_failed`);
  }
}
