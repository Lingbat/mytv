const INGRESS_HOST = "hghub.internal";
const UPSTREAM_BASE = "http://localhost:17896/v1/";
const MAX_REQUEST_BYTES = 4096;
const MAX_RESPONSE_BYTES = 256 * 1024;
const UPSTREAM_TIMEOUT_MS = 16_000;
const USER_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const OPERATIONS = new Set([
  "diagnose", "observe", "cover", "manage", "revoke", "section", "frame",
  "providers",
  "health",
  "search",
  "home",
  "detail",
  "library",
  "reopen",
  "categories",
  "list",
  "resolve",
]);
const UPSTREAM_FAILURE_STATUSES = new Set([400, 401, 403, 404, 409, 422, 429, 502, 504]);

// G9 observation scope: at most one HGHUB_VPC.fetch per request; control
// JSON events are business/control counters only and must not be mixed into
// worker media egress. Upstream 4xx/5xx are observed requests, never inferred
// as pre-egress blocks. DNS, TCP/TLS, headers and other Worker routes are not
// covered, and bytes are response-body bytes only.
const EGRESS_SCHEMA = "mytv.egress.v1";
const EGRESS_WINDOW_RE = /^w-[0-9a-f]{12}$/;
const EGRESS_LAYERS = Object.freeze([
  "worker",
  "lx_bridge",
  "hghub_bridge",
  "resolver",
  "hghub",
]);
const MEDIA_PATH_RE = /^\/p(?:\/|$)/;
const MEDIA_EXT_RE = /\.(?:m3u8|mpd|ism|mp3|m4a|aac|flac|wav|ogg|oga|opus|mp4|webm|mov|ts|m4s)$/i;
const MEDIA_CONTENT_TYPE_RE = /^(?:audio\/|video\/|application\/vnd\.apple\.mpegurl\b|application\/x-mpegurl\b|application\/mpegurl\b|application\/dash\+xml\b|application\/vnd\.ms-sstr\+xml\b)/i;
const CONTROL_CONTENT_TYPE_RE = /^(?:application\/json\b|text\/json\b|application\/[^;]+\+json\b|application\/xml\b|text\/xml\b|application\/[^;]+\+xml\b|text\/html\b|application\/xhtml\+xml\b|application\/x-www-form-urlencoded\b|text\/plain\b)/i;

function readEgressWindow(env) {
  let value;
  try {
    value = env && typeof env === "object" ? env.MYTV_EGRESS_WINDOW : undefined;
  } catch {
    return "";
  }
  return typeof value === "string" && EGRESS_WINDOW_RE.test(value) ? value : "";
}

function normalizeEgressKind(value) {
  return value === "media" || value === "control" || value === "unknown" ? value : "unknown";
}

function createEgressEvent({
  window: rawWindow,
  layer = "hghub_bridge",
  kind = "unknown",
  requests = 1,
  bytes = null,
  blocked = 0,
} = {}) {
  if (typeof rawWindow !== "string" || !EGRESS_WINDOW_RE.test(rawWindow)) return null;
  if (!EGRESS_LAYERS.includes(layer)) return null;
  if (!Number.isSafeInteger(requests) || requests < 0) return null;
  if (!Number.isSafeInteger(blocked) || blocked < 0) return null;
  const normalizedBytes = Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
  return {
    schema: EGRESS_SCHEMA,
    window: rawWindow,
    layer,
    kind: normalizeEgressKind(kind),
    requests,
    bytes: normalizedBytes,
    blocked,
  };
}

function createEgressObserver({ env, layer = "hghub_bridge" } = {}) {
  const window = readEgressWindow(env);
  const safeLayer = EGRESS_LAYERS.includes(layer) ? layer : "";
  const enabled = Boolean(window && safeLayer);

  const emit = (observation = {}) => {
    if (!enabled) return false;
    const event = createEgressEvent({
      window,
      layer: safeLayer,
      kind: observation.kind,
      requests: observation.requests === undefined ? 1 : observation.requests,
      bytes: Object.prototype.hasOwnProperty.call(observation, "bytes") ? observation.bytes : null,
      blocked: observation.blocked === undefined ? 0 : observation.blocked,
    });
    if (!event) return false;
    let line;
    try {
      line = JSON.stringify(event);
    } catch {
      return false;
    }
    try {
      console.log(line);
    } catch {
      // Observability must never break request handling.
    }
    return true;
  };

  return Object.freeze({ enabled, window, layer: safeLayer, emit });
}

function responseContentType(response) {
  if (!response || typeof response !== "object") return "";
  const headers = response.headers;
  if (headers && typeof headers.get === "function") {
    const value = headers.get("content-type");
    return value ? String(value).split(";")[0].trim().toLowerCase() : "";
  }
  return "";
}

function classifyBridgeRequestKind(request, operations) {
  let pathname = "";
  try {
    pathname = new URL(String(request?.url || "")).pathname;
  } catch {
    return "unknown";
  }
  const match = /^\/v1\/([a-z][a-z0-9-]*)$/.exec(pathname);
  if (match && operations && typeof operations.has === "function" && operations.has(match[1])) {
    return "control";
  }
  if (MEDIA_PATH_RE.test(pathname) || MEDIA_EXT_RE.test(pathname)) return "media";
  return "unknown";
}

function createBridgeEgressObserver({ env, layer, request, operations } = {}) {
  const window = readEgressWindow(env);
  if (!window || !EGRESS_LAYERS.includes(layer)) return null;
  const observer = createEgressObserver({ env, layer });
  if (!observer.enabled) return null;

  let kind = classifyBridgeRequestKind(request, operations);
  let egressAttempted = false;
  let responseBytes = null;
  let finished = false;

  return Object.freeze({
    enabled: true,
    window,
    layer,
    markEgress() {
      if (!egressAttempted) egressAttempted = true;
    },
    noteResponse(response) {
      const contentType = responseContentType(response);
      if (MEDIA_CONTENT_TYPE_RE.test(contentType)) {
        kind = "media";
      } else if (kind === "unknown" && CONTROL_CONTENT_TYPE_RE.test(contentType)) {
        kind = "control";
      }
    },
    setBytes(value) {
      responseBytes = Number.isSafeInteger(value) && value >= 0 ? value : null;
    },
    finish() {
      if (finished) return false;
      finished = true;
      if (!egressAttempted) {
        return observer.emit({ kind, requests: 0, bytes: 0, blocked: 1 });
      }
      return observer.emit({ kind, requests: 1, bytes: responseBytes, blocked: 0 });
    },
  });
}

class BodyTooLarge extends Error {}

function jsonResponse(status, code, message) {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function okJsonResponse(status, body) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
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

function isJsonObject(bytes) {
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

function failureStatus(status) {
	return UPSTREAM_FAILURE_STATUSES.has(status);
}

function isTimeout(error) {
	return error?.name === "TimeoutError" || error?.name === "AbortError";
}

async function handleBridgeRequest(request, env, observer) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return jsonResponse(400, "invalid_request", "请求无效");
  }
  if (url.protocol !== "https:" || url.hostname !== INGRESS_HOST || url.port || url.username || url.password || url.search || url.hash) {
    return jsonResponse(404, "not_found", "接口不存在");
  }
  const match = /^\/v1\/([a-z]+)$/.exec(url.pathname);
  if (!match || !OPERATIONS.has(match[1])) {
    return jsonResponse(404, "not_found", "接口不存在");
  }
  if (request.method !== "POST") {
    return jsonResponse(404, "not_found", "接口不存在");
  }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") || "")) {
    return jsonResponse(400, "invalid_body", "请求格式无效");
  }
  const contentEncoding = request.headers.get("content-encoding");
  if (contentEncoding && contentEncoding.toLowerCase() !== "identity") {
    return jsonResponse(400, "invalid_body", "请求格式无效");
  }

  const user = request.headers.get("x-mytv-user") || "";
  if (!USER_ID.test(user)) {
    return jsonResponse(401, "unauthorized", "请求未授权");
  }
  const token = env?.HGHUB_TOKEN;
  const binding = env?.HGHUB_VPC;
  if (typeof token !== "string" || token.length < 32 || !binding || typeof binding.fetch !== "function") {
    return jsonResponse(503, "upstream_unavailable", "来源服务暂不可用");
  }

  const management = match[1] === "manage";
  const adminOnly = management || match[1] === "diagnose" || match[1] === "observe";
  if (adminOnly && request.headers.get("x-mytv-admin") !== "1") {
    return jsonResponse(403, "admin_required", "需要管理员权限");
  }
  const limit = management ? 3 * 1024 * 1024 : MAX_REQUEST_BYTES;
  const declaredSize = request.headers.get("content-length");
  if (declaredSize !== null && (!/^\d+$/.test(declaredSize) || Number(declaredSize) > limit)) {
    return jsonResponse(413, "body_too_large", "请求内容过大");
  }

  let body;
  try {
    body = await readBounded(request.body, limit);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return jsonResponse(413, "body_too_large", "请求内容过大");
    }
    return jsonResponse(400, "invalid_body", "请求格式无效");
  }
  if (!isJsonObject(body)) {
    return jsonResponse(400, "invalid_body", "请求格式无效");
  }

  const grant = request.headers.get("x-mytv-private-binding");
  const scope = JSON.parse(new TextDecoder().decode(body)).space;
  if ((match[1] === "library" || match[1] === "reopen") && (scope !== undefined || grant !== null)) {
    return jsonResponse(400, "invalid_body", "普通收藏不支持隐私专区");
  }
  if (scope !== undefined || grant !== null) {
    if (scope !== "private" || !/^[A-Za-z0-9_-]{43}$/.test(grant || "")) {
      return jsonResponse(400, "invalid_body", "隐私授权无效");
    }
  }
  let upstream;
  try {
    observer?.markEgress();
    upstream = await binding.fetch(`${UPSTREAM_BASE}${match[1]}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-mytv-user": user,
        ...((match[1] === "resolve" || match[1] === "observe") && request.headers.get("x-mytv-observe") === "1" ? {"x-mytv-observe":"1"} : {}),
        ...(adminOnly || (match[1] === "resolve" && request.headers.get("x-mytv-admin") === "1") ? { "x-mytv-admin": "1" } : {}),
        ...(request.headers.get("x-mytv-catalog") === "2" ? { "x-mytv-catalog": "2" } : {}),
        ...(["home", "categories", "detail"].includes(match[1]) && request.headers.get("x-mytv-refresh") === "1"
          ? { "x-mytv-refresh": "1" }
          : {}),
        ...(grant ? { "x-mytv-private-binding": grant } : {}),
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    if (isTimeout(error)) {
      return jsonResponse(504, "upstream_timeout", "来源服务超时");
    }
    return jsonResponse(502, "upstream_unavailable", "来源服务暂不可用");
  }
  observer?.noteResponse(upstream);

  if (upstream.status >= 300 && upstream.status < 400) {
    try { await upstream.body?.cancel(); } catch {}
    return jsonResponse(502, "upstream_redirect", "来源服务响应无效");
  }
  if (upstream.status !== 200 && !failureStatus(upstream.status)) {
    try { await upstream.body?.cancel(); } catch {}
    return jsonResponse(502, "upstream_unavailable", "来源服务暂不可用");
  }
	if (!/^application\/json(?:\s*;|$)/i.test(upstream.headers.get("content-type") || "")) {
		try { await upstream.body?.cancel(); } catch {}
		return jsonResponse(502, "upstream_invalid_response", "来源服务响应无效");
	}

  const responseLength = upstream.headers.get("content-length");
  if (responseLength !== null && /^\d+$/.test(responseLength) && Number(responseLength) > MAX_RESPONSE_BYTES) {
    try { await upstream.body?.cancel(); } catch {}
    return jsonResponse(502, "upstream_response_too_large", "来源服务响应无效");
  }
  let responseBody;
  try {
    responseBody = await readBounded(upstream.body, MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return jsonResponse(502, "upstream_response_too_large", "来源服务响应无效");
    }
    if (isTimeout(error)) {
      return jsonResponse(504, "upstream_timeout", "来源服务超时");
    }
    return jsonResponse(502, "upstream_invalid_response", "来源服务响应无效");
  }
  observer?.setBytes(responseBody.byteLength);
  if (!isJsonObject(responseBody)) {
    return jsonResponse(502, "upstream_invalid_response", "来源服务响应无效");
  }
  return okJsonResponse(upstream.status, responseBody);
}

export async function handleRequest(request, env) {
  const observer = createBridgeEgressObserver({
    env,
    layer: "hghub_bridge",
    request,
    operations: OPERATIONS,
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
