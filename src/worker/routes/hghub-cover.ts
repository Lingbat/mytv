import type { Env } from "../env";
import { HttpError, requireMethod } from "../lib/http";
import { requireAuth } from "../lib/session";
import { requirePrivateGrant } from "../lib/privacy";
import { derivePrivacyGrantBinding } from "../lib/privacy-binding";
import { assertSafeUrl } from "../lib/safe-fetch";
import { fetchPrivateImage } from "../lib/private-image";
import {
  hghubCoverCacheRequest,
  hghubCoverCacheTtlSeconds,
  isHghubCoverCacheKey,
  matchHghubCover,
  storeHghubCover,
} from "../lib/hghub-cover-cache";

const PATH = "/api/hghub/cover";
const BRIDGE_URL = "https://hghub.internal/v1/cover";
const RESPONSE_LIMIT = 16 * 1024;
const HANDLE = /^[A-Za-z0-9_-]{16,96}$/;

type Body = Record<string, unknown>;

function invalidRequest(): HttpError {
  return new HttpError(400, "invalid_hghub_cover_request", "HGhub 封面请求无效");
}

function invalidResponse(): HttpError {
  return new HttpError(502, "hghub_cover_invalid_response", "HGhub 封面服务返回的数据无效");
}

function unavailable(): HttpError {
  return new HttpError(502, "hghub_cover_unavailable", "HGhub 封面服务暂时不可用");
}

function asRecord(value: unknown): Body {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidResponse();
  return value as Body;
}

function requestParams(request: Request): { ticket: string; privateSpace: boolean } {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    throw invalidRequest();
  }
  const keys = [...url.searchParams.keys()];
  if (
    keys.length !== new Set(keys).size ||
    keys.some((key) => key !== "ticket" && key !== "space") ||
    !url.searchParams.has("ticket")
  ) {
    throw invalidRequest();
  }
  const ticket = url.searchParams.get("ticket");
  const space = url.searchParams.get("space");
  if (!ticket || !HANDLE.test(ticket) || (space !== null && space !== "private")) {
    throw invalidRequest();
  }
  return { ticket, privateSpace: space === "private" };
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const length = Number(response.headers.get("content-length") || 0);
  if (length > RESPONSE_LIMIT) {
    await response.body?.cancel().catch(() => {});
    throw invalidResponse();
  }
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > RESPONSE_LIMIT) throw invalidResponse();
  try {
    return JSON.parse(text);
  } catch {
    throw invalidResponse();
  }
}

async function coverUrl(value: unknown): Promise<URL> {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) throw invalidResponse();
  try {
    const safe = await assertSafeUrl(value, true, { freshDns: true });
    if (safe.protocol !== "https:" || safe.username || safe.password || safe.port || safe.hash) {
      throw invalidResponse();
    }
    return safe;
  } catch {
    throw invalidResponse();
  }
}

function imageResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  headers.set("pragma", "no-cache");
  headers.set("expires", "0");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function coverCache(): Cache | undefined {
  try {
    if (typeof caches === "undefined") return undefined;
    return (caches as unknown as { default?: Cache }).default;
  } catch {
    return undefined;
  }
}

export async function hghubCoverRoutes(request: Request, env: Env, path: string): Promise<Response | null> {
  if (path !== PATH) return null;
  requireMethod(request, ["GET"]);
  const auth = await requireAuth(request, env);
  const { ticket, privateSpace } = requestParams(request);
  const grant = privateSpace ? await requirePrivateGrant(env, auth) : undefined;
  if (!env.HGHUB_BRIDGE) throw unavailable();

  const headers = new Headers({
    accept: "application/json",
    "content-type": "application/json",
    "x-mytv-user": auth.user.id,
  });
  if (grant !== undefined) headers.set("x-mytv-private-binding", await derivePrivacyGrantBinding(env, grant));

  let upstream: Response;
  try {
    upstream = await env.HGHUB_BRIDGE.fetch(new URL(BRIDGE_URL), {
      method: "POST",
      redirect: "manual",
      headers,
      body: JSON.stringify({ ticket, ...(privateSpace ? { space: "private" } : {}) }),
    });
  } catch {
    throw unavailable();
  }
  if (!upstream.ok || upstream.redirected) {
    await upstream.body?.cancel().catch(() => {});
    throw unavailable();
  }

  const result = asRecord(await readBoundedJson(upstream));
  if (
    typeof result.url !== "string" ||
    Object.keys(result).some((key) => key !== "url" && key !== "cacheKey" && key !== "coverHours")
  ) throw invalidResponse();
  const url = await coverUrl(result.url);
  const ttlSeconds = hghubCoverCacheTtlSeconds(result.coverHours);
  const cacheKey = !privateSpace && ttlSeconds !== null && isHghubCoverCacheKey(result.cacheKey)
    ? result.cacheKey
    : undefined;
  const cache = cacheKey ? coverCache() : undefined;
  const keyRequest = cacheKey
    ? await hghubCoverCacheRequest(request, auth.user.id, cacheKey)
    : null;
  if (keyRequest) {
    const cached = await matchHghubCover(cache, keyRequest);
    if (cached?.status === 200 && cached.body) return imageResponse(cached);
  }

  const image = await fetchPrivateImage({ url });
  if (grant !== undefined) await requirePrivateGrant(env, auth, grant);
  if (keyRequest && ttlSeconds !== null) await storeHghubCover(cache, keyRequest, image.clone(), ttlSeconds);
  return imageResponse(image);
}
