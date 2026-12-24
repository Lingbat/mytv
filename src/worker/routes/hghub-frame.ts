import type { Env } from "../env";
import { HttpError, requireMethod } from "../lib/http";
import { requireAuth } from "../lib/session";
import { requirePrivateGrant } from "../lib/privacy";
import { derivePrivacyGrantBinding } from "../lib/privacy-binding";

const PATH = "/api/hghub/frame";
const BRIDGE_URL = "https://hghub.internal/v1/frame";
const RESPONSE_LIMIT = 256 * 1024;
const HANDLE = /^[A-Za-z0-9_-]{16,96}$/;
const PUBLIC_HOST = /^(?=.{1,253}$)(?!.*\.\.)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,63}$/;
const PRIVATE_SUFFIX = /(?:^|\.)(?:localhost|local|internal|test|invalid)$/;

type Body = Record<string, unknown>;

function invalidRequest(): HttpError {
  return new HttpError(400, "invalid_hghub_frame_request", "HGhub 播放文档请求无效");
}

function invalidResponse(): HttpError {
  return new HttpError(502, "hghub_frame_invalid_response", "HGhub 播放服务返回的数据无效");
}

function unavailable(): HttpError {
  return new HttpError(502, "hghub_frame_unavailable", "HGhub 播放服务暂时不可用");
}

function asRecord(value: unknown): Body {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidResponse();
  return value as Body;
}

function isPublicHost(value: unknown): value is string {
  return typeof value === "string" && value.length <= 253 && value === value.toLowerCase() && PUBLIC_HOST.test(value) && !PRIVATE_SUFFIX.test(value);
}

function readHosts(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) throw invalidResponse();
  const hosts = value.map((host) => {
    if (!isPublicHost(host)) throw invalidResponse();
    return host;
  });
  if (new Set(hosts).size !== hosts.length) throw invalidResponse();
  return hosts;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const length = Number(response.headers.get("content-length") || 0);
  if (length > RESPONSE_LIMIT) {
    await response.body?.cancel().catch(() => {});
    throw invalidResponse();
  }
  if (!response.body) throw invalidResponse();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > RESPONSE_LIMIT) {
        await reader.cancel();
        throw invalidResponse();
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw invalidResponse();
  }
}

function requestParams(request: Request): { ticket: string; privateSpace: boolean } {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    throw invalidRequest();
  }
  const keys = [...url.searchParams.keys()];
  if (keys.length !== new Set(keys).size || keys.some((key) => key !== "ticket" && key !== "space") || !url.searchParams.has("ticket")) throw invalidRequest();
  const ticket = url.searchParams.get("ticket");
  const space = url.searchParams.get("space");
  if (!ticket || !HANDLE.test(ticket) || (space !== null && space !== "private")) throw invalidRequest();
  return { ticket, privateSpace: space === "private" };
}

function frameCsp(hosts: string[]): string {
  const origins = hosts.map((host) => `https://${host}`);
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "img-src 'none'",
    "font-src 'none'",
    "script-src 'self'",
    "style-src 'unsafe-inline'",
    `media-src blob: ${origins.join(" ")}`,
    `connect-src ${origins.join(" ")}`,
    "worker-src 'self' blob:",
    "frame-ancestors 'self'",
  ].join("; ");
}

function frameHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="referrer" content="no-referrer">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>MyTV 播放</title>
  <style>html,body{width:100%;height:100%;margin:0;background:#000;overflow:hidden}video{display:block;width:100%;height:100%;object-fit:contain}</style>
</head>
<body>
  <video controls playsinline preload="metadata"></video>
  <script src="/assets/vendor/hls.min.js"></script>
</body>
</html>`;
}

function htmlResponse(hosts: string[]): Response {
  return new Response(frameHtml(), {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": frameCsp(hosts),
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

export async function hghubFrameRoutes(request: Request, env: Env, path: string): Promise<Response | null> {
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
  if (!Object.hasOwn(result, "hosts") || Object.keys(result).some((key) => key !== "hosts")) throw invalidResponse();
  const hosts = readHosts(result.hosts);
  if (grant !== undefined) await requirePrivateGrant(env, auth, grant);
  return htmlResponse(hosts);
}
