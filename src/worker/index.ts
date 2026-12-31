import { tuxiaobeiRoutes } from "./routes/tuxiaobei";
import { hghubDistributionRoutes } from "./routes/hghub-distribution";
import { hghubFrameRoutes } from "./routes/hghub-frame";
import { hghubCoverRoutes } from "./routes/hghub-cover";
import { hghubAdminRoutes } from "./routes/hghub-admin";
import { hghubHealthRoutes } from "./routes/hghub-health";
import { hghubRoutes } from "./routes/hghub";
import { hppRoutes } from "./routes/hpp";
import { vodAdminRoutes } from "./routes/vod-admin";
import {epgRoutes} from "./routes/epg";
import {remoteRoutes} from "./routes/remote";
import {syncRoutes} from "./routes/sync";
import {healthRoutes} from "./routes/health";
import {vodRoutes} from "./routes/vod";
import {vodMetaRoutes} from "./routes/vod-meta";
import {aiRoutes} from "./routes/ai";
import {vodPeopleRoutes} from "./routes/vod-people";
import {preferencesRoutes} from "./routes/preferences";
import { privacyRoutes } from "./routes/privacy";
import type { Env } from "./env";
import { handleError, HttpError, assertSameOrigin } from "./lib/http";
import { authRoutes } from "./routes/auth";
import { adminUsersRoutes } from "./routes/admin-users";
import { adminIntegrationsRoutes } from "./routes/admin-integrations";
import { subscriptionsRoutes } from "./routes/subscriptions";
import { sourcesRoutes } from "./routes/sources";
import { v1SourcesRoutes } from "./routes/v1-sources";
import { liveRoutes } from "./routes/live";
import { radioRoutes } from "./routes/radio";
import { musicRoutes } from "./routes/music";
import { radioAdminRoutes } from "./routes/radio-admin";
import { sourceConfigSyncRoutes } from "./routes/source-config-sync";
import { playbackRoutes } from "./routes/playback";
import { proxyRoutes } from "./routes/proxy";

declare const __MYTV_TUXIAOBEI__: boolean;

type RouteHandler = (
  request: Request,
  env: Env,
  pathname: string,
) => Promise<Response | null>;

const API_ROUTES: RouteHandler[] = [
  authRoutes,
  hghubDistributionRoutes,
  hghubAdminRoutes,
  hghubHealthRoutes,
  hghubFrameRoutes,
  hghubCoverRoutes,
  hghubRoutes,
  hppRoutes,
  privacyRoutes,
  remoteRoutes,
  epgRoutes,
  syncRoutes, healthRoutes,
  adminUsersRoutes,
  adminIntegrationsRoutes,
  subscriptionsRoutes,
  vodAdminRoutes,
  sourcesRoutes,
  v1SourcesRoutes,
  liveRoutes,
  radioAdminRoutes,
  sourceConfigSyncRoutes,
  radioRoutes,
  musicRoutes,
  vodRoutes,
  ...(typeof __MYTV_TUXIAOBEI__ !== "undefined" && __MYTV_TUXIAOBEI__ ? [tuxiaobeiRoutes] : []),
  vodMetaRoutes,
  aiRoutes,
  vodPeopleRoutes,
  preferencesRoutes,
  playbackRoutes,
];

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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const pathname = normalizedPath(url.pathname);

    try {
      if (pathname.startsWith("/api/")) {
        // Same-origin is an extra CSRF layer; handlers also enforce the
        // session-bound CSRF token for authenticated mutations.
        if (isMutating(request.method.toUpperCase())) assertSameOrigin(request);
        for (const handler of API_ROUTES) {
          const response = await handler(request, env, pathname);
          if (response) return response;
        }
        throw new HttpError(404, "not_found", "接口不存在");
      }

      if (pathname === "/p" || pathname.startsWith("/p/")) {
        const response = await proxyRoutes(request, env, pathname);
        if (response) return response;
        throw new HttpError(404, "not_found", "播放地址不存在");
      }

      // In production Workers Static Assets handles these requests unless
      // run_worker_first matches an API/proxy path. This fallback keeps local
      // previews and direct asset binding calls working the same way.
      return env.ASSETS.fetch(request);
    } catch (error) {
      return handleError(error);
    }
  },
} satisfies ExportedHandler<Env>;
