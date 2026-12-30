/**
 * MyTV LX Bridge 脱敏出站观察辅助。
 *
 * 仅在 MYTV_EGRESS_WINDOW 为固定格式窗口代号时输出统一单行 JSON；默认关闭。
 * 只记录固定七个字段，不记录 URL、请求头、响应头、正文或用户数据。
 * bytes 只表示本观察点实际读取到的响应体字节数，不代表整个网络出站。
 *
 * 观测范围（G9）：每个合法 Bridge 请求最多观察一次真实 LX_VPC.fetch 上游
 * 调用；控制面 JSON 只作控制流量/自检，不与 worker media 出站混算；
 * 上游 4xx/5xx 是已发起请求的结果，绝不反推为发包前阻断。不覆盖 DNS、
 * TCP/TLS、Header 开销，也不替代 Worker 其他出站点的采集。
 */

export const EGRESS_SCHEMA = "mytv.egress.v1";
export const EGRESS_WINDOW_RE = /^w-[0-9a-f]{12}$/;
export const EGRESS_LAYERS = Object.freeze([
  "worker",
  "lx_bridge",
  "hghub_bridge",
  "resolver",
  "hghub",
]);
export const EGRESS_KINDS = Object.freeze(["media", "control", "unknown"]);

/** 代码内记录的观测范围，不进入事件字段。 */
export const EGRESS_OBSERVATION_SCOPE = Object.freeze({
  lxBridge: "single-lx-vpc-fetch-per-request",
  controlMeaning: "control-json-counter-only-not-worker-media-egress",
  blockedMeaning: "validation-or-policy-rejection-before-binding-fetch-only",
  bytesMeaning: "fully-read-upstream-response-body-only-not-total-network-egress",
  notCovered: Object.freeze(["dns", "tcp-tls-overhead", "other-worker-routes"]),
});

const MEDIA_PATH_RE = /^\/p(?:\/|$)/;
const MEDIA_EXT_RE = /\.(?:m3u8|mpd|ism|mp3|m4a|aac|flac|wav|ogg|oga|opus|mp4|webm|mov|ts|m4s)$/i;
const MEDIA_CONTENT_TYPE_RE = /^(?:audio\/|video\/|application\/vnd\.apple\.mpegurl\b|application\/x-mpegurl\b|application\/mpegurl\b|application\/dash\+xml\b|application\/vnd\.ms-sstr\+xml\b)/i;
const CONTROL_CONTENT_TYPE_RE = /^(?:application\/json\b|text\/json\b|application\/[^;]+\+json\b|application\/xml\b|text\/xml\b|application\/[^;]+\+xml\b|text\/html\b|application\/xhtml\+xml\b|application\/x-www-form-urlencoded\b|text\/plain\b)/i;

export function readEgressWindow(env) {
  let value;
  try {
    value = env && typeof env === "object" ? env.MYTV_EGRESS_WINDOW : undefined;
  } catch {
    return "";
  }
  return typeof value === "string" && EGRESS_WINDOW_RE.test(value) ? value : "";
}

export function normalizeEgressKind(value) {
  return value === "media" || value === "control" || value === "unknown" ? value : "unknown";
}

export function createEgressEvent({
  window: rawWindow,
  layer = "lx_bridge",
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

export function createEgressObserver({ env, layer = "lx_bridge", write, logger } = {}) {
  const window = readEgressWindow(env);
  const safeLayer = EGRESS_LAYERS.includes(layer) ? layer : "";
  const enabled = Boolean(window && safeLayer);

  const emitLine = (line) => {
    try {
      if (typeof write === "function") {
        write(line);
        return;
      }
      if (logger && typeof logger.info === "function") {
        logger.info(line);
        return;
      }
      if (logger && typeof logger.log === "function") {
        logger.log(line);
        return;
      }
      console.log(line);
    } catch {
      // Observability must never break request handling.
    }
  };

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
    emitLine(line);
    return true;
  };

  return Object.freeze({
    enabled,
    window,
    layer: safeLayer,
    emit,
    block(kind) {
      return emit({ kind, requests: 0, bytes: 0, blocked: 1 });
    },
  });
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

export function classifyBridgeRequestKind(request, operations) {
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

/**
 * 包裹单个 Bridge 请求的观察器：仅在配置合法窗口时创建。
 * 发包前被拒绝计 blocked=1；已发起的上游调用计 requests=1，未测到响应体写 null。
 */
export function createBridgeEgressObserver({ env, layer, request, operations } = {}) {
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
