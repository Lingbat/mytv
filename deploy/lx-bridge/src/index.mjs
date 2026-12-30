import { createBridgeEgressObserver } from "./egress-telemetry.mjs";

const INGRESS_HOST = "lx-resolver.internal";
const UPSTREAM_ORIGIN = "http://localhost:17895";
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 20_000;
const USER_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const ROUTES = new Map([
  ["health", { method: "GET", upstream: "/health" }],
  ["scripts", { method: "GET", upstream: "/scripts" }],
  ["resolve", { method: "POST", upstream: "/resolve" }],
  ["search", { method: "POST", upstream: "/search" }],
  ["entity", { method: "POST", upstream: "/entity" }],
  ["audio-info", { method: "POST", upstream: "/audio-info" }],
  ["lyric", { method: "POST", upstream: "/lyric" }],
  ["top-lists", { method: "POST", upstream: "/top-lists" }],
  ["top-list-detail", { method: "POST", upstream: "/top-list-detail" }],
  ["recommend-tags", { method: "POST", upstream: "/recommend-tags" }],
  ["recommend-sheets", { method: "POST", upstream: "/recommend-sheets" }],
  ["hot-search", { method: "POST", upstream: "/hot-search" }],
]);

const ALLOWED_UPSTREAM_STATUSES = new Set([200, 400, 404, 413, 502]);

class BodyTooLarge extends Error {}

function errorResponse(status, code, message) {
  return new Response(JSON.stringify({ ok: false, code, message }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function jsonResponse(status, body) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

async function readBounded(stream, limit) {
  if (!stream) throw new Error("missing body");
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        try { await reader.cancel(); } catch {}
        throw new BodyTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function decodeJsonObject(bytes) {
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function isJsonObject(bytes) {
  return decodeJsonObject(bytes) !== null;
}

function isTimeout(error) {
  return error?.name === "TimeoutError" || error?.name === "AbortError";
}

function isJsonContentType(value) {
  return /^application\/json(?:\s*;|$)/i.test(value || "");
}

function hasRequestBody(request) {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared) || Number(declared) > 0) return true;
  }
  return request.body !== null;
}

async function handleBridgeRequest(request, env, observer) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return errorResponse(400, "invalid_request", "请求无效");
  }
  if (
    url.protocol !== "https:"
    || url.hostname !== INGRESS_HOST
    || url.port
    || url.username
    || url.password
    || url.search
    || url.hash
  ) {
    return errorResponse(404, "not_found", "接口不存在");
  }

  const pathMatch = /^\/v1\/([a-z][a-z-]*)$/.exec(url.pathname);
  const route = pathMatch ? ROUTES.get(pathMatch[1]) : null;
  if (!route) return errorResponse(404, "not_found", "接口不存在");
  if (request.method !== route.method) {
    return errorResponse(405, "method_not_allowed", "请求方法不支持");
  }

  const contentEncoding = request.headers.get("content-encoding");
  if (contentEncoding && contentEncoding.toLowerCase() !== "identity") {
    return errorResponse(400, "invalid_body", "请求格式无效");
  }

  const user = request.headers.get("x-mytv-user") || "";
  if (!USER_ID.test(user)) {
    return errorResponse(401, "unauthorized", "请求未授权");
  }

  const token = typeof env?.LX_TOKEN === "string" ? env.LX_TOKEN.trim() : "";
  const vpc = env?.LX_VPC;
  if (token.length < 32 || !vpc || typeof vpc.fetch !== "function") {
    return errorResponse(503, "resolver_unavailable", "音乐解析服务暂不可用");
  }

  let body;
  if (route.method === "POST") {
    if (!isJsonContentType(request.headers.get("content-type"))) {
      return errorResponse(400, "invalid_body", "请求格式无效");
    }
    const declared = request.headers.get("content-length");
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_REQUEST_BYTES)) {
      return errorResponse(413, "body_too_large", "请求内容过大");
    }
    try {
      body = await readBounded(request.body, MAX_REQUEST_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        return errorResponse(413, "body_too_large", "请求内容过大");
      }
      return errorResponse(400, "invalid_body", "请求格式无效");
    }
    if (!isJsonObject(body)) {
      return errorResponse(400, "invalid_body", "请求格式无效");
    }
  } else if (hasRequestBody(request)) {
    return errorResponse(400, "invalid_body", "请求格式无效");
  }

  const headers = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
    "x-mytv-user": user,
    ...(route.method === "POST" ? { "content-type": "application/json" } : {}),
  };

  let upstream;
  try {
    observer?.markEgress();
    upstream = await vpc.fetch(`${UPSTREAM_ORIGIN}${route.upstream}`, {
      method: route.method,
      headers,
      ...(route.method === "POST" ? { body } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    if (isTimeout(error)) return errorResponse(504, "timeout", "音乐解析服务超时");
    return errorResponse(502, "resolver_unavailable", "音乐解析服务暂不可用");
  }
  observer?.noteResponse(upstream);

  if (upstream.status >= 300 && upstream.status < 400) {
    try { await upstream.body?.cancel(); } catch {}
    return errorResponse(502, "upstream_redirect", "音乐解析服务响应无效");
  }
  if (upstream.status === 504) {
    try { await upstream.body?.cancel(); } catch {}
    return errorResponse(504, "timeout", "音乐解析服务超时");
  }
  if (!ALLOWED_UPSTREAM_STATUSES.has(upstream.status)) {
    try { await upstream.body?.cancel(); } catch {}
    return errorResponse(502, "resolver_unavailable", "音乐解析服务暂不可用");
  }
  if (!isJsonContentType(upstream.headers.get("content-type"))) {
    try { await upstream.body?.cancel(); } catch {}
    return errorResponse(502, "upstream_invalid_response", "音乐解析服务响应无效");
  }

  const responseLength = upstream.headers.get("content-length");
  if (responseLength !== null && /^\d+$/.test(responseLength) && Number(responseLength) > MAX_RESPONSE_BYTES) {
    try { await upstream.body?.cancel(); } catch {}
    return errorResponse(502, "upstream_response_too_large", "音乐解析服务响应无效");
  }

  let responseBody;
  try {
    responseBody = await readBounded(upstream.body, MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return errorResponse(502, "upstream_response_too_large", "音乐解析服务响应无效");
    }
    if (isTimeout(error)) return errorResponse(504, "timeout", "音乐解析服务超时");
    return errorResponse(502, "upstream_invalid_response", "音乐解析服务响应无效");
  }
  observer?.setBytes(responseBody.byteLength);
  if (!isJsonObject(responseBody)) {
    return errorResponse(502, "upstream_invalid_response", "音乐解析服务响应无效");
  }
  return jsonResponse(upstream.status, responseBody);
}

export async function handleRequest(request, env) {
  const observer = createBridgeEgressObserver({
    env,
    layer: "lx_bridge",
    request,
    operations: ROUTES,
  });
  if (!observer) return handleBridgeRequest(request, env, null);
  try {
    return await handleBridgeRequest(request, env, observer);
  } finally {
    observer.finish();
  }
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
