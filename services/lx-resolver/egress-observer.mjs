/**
 * MyTV Resolver 脱敏出站观察器。
 *
 * 只在显式配置合法 MYTV_EGRESS_WINDOW 时输出统一单行 JSON 事件；
 * 未配置或格式不合法时保持完全静默，不改变任何业务行为。
 * 事件只包含固定七个字段，不记录 URL、请求头、响应头或用户数据。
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

const MEDIA_PATH_RE = /\.(?:m3u8|mpd|ism|mp3|m4a|aac|flac|wav|ogg|oga|opus|mp4|webm|mov|ts|m4s)$/i;
const MEDIA_CONTENT_TYPE_RE = /^(?:audio\/|video\/|application\/vnd\.apple\.mpegurl\b|application\/x-mpegurl\b|application\/mpegurl\b|application\/dash\+xml\b|application\/vnd\.ms-sstr\+xml\b)/i;
const CONTROL_CONTENT_TYPE_RE = /^(?:application\/json\b|text\/json\b|application\/[^;]+\+json\b)/i;
const HLS_HEADER_BYTES = [0x23, 0x45, 0x58, 0x54, 0x4d, 0x33, 0x55];

export function readEgressWindow(env = process.env) {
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

export function createEgressByteMeter() {
  return { bytes: 0, complete: true };
}

export function recordEgressBytes(meter, count) {
  if (!meter || typeof meter !== "object") return;
  if (!Number.isSafeInteger(count) || count < 0) {
    meter.complete = false;
    return;
  }
  const next = meter.bytes + count;
  if (!Number.isSafeInteger(next)) {
    meter.complete = false;
    return;
  }
  meter.bytes = next;
}

export function markEgressBytesUnknown(meter) {
  if (meter && typeof meter === "object") meter.complete = false;
}

export function markEgressReadIncomplete(meter) {
  if (meter && typeof meter === "object") meter.complete = false;
}

export function noteEgressReadFailure(meter) {
  markEgressReadIncomplete(meter);
}

export function readEgressByteMeter(meter) {
  if (!meter || typeof meter !== "object") return null;
  return meter.complete === true ? meter.bytes : null;
}

function responseContentType(response) {
  if (!response || typeof response !== "object") return "";
  const headers = response.headers;
  if (headers && typeof headers.get === "function") {
    const value = headers.get("content-type");
    return value ? String(value).split(";")[0].trim().toLowerCase() : "";
  }
  if (headers && typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() !== "content-type") continue;
      const raw = Array.isArray(value) ? value[0] : value;
      return raw ? String(raw).split(";")[0].trim().toLowerCase() : "";
    }
  }
  if (typeof response.contentType === "string") {
    return response.contentType.split(";")[0].trim().toLowerCase();
  }
  return "";
}

export function looksLikeSafeHlsHeaderBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < HLS_HEADER_BYTES.length) return false;
  const end = Math.min(bytes.length, 512);
  let index = 0;
  if (end >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) index = 3;
  while (index < end && (bytes[index] === 0x20 || bytes[index] === 0x09 || bytes[index] === 0x0a || bytes[index] === 0x0d)) {
    index += 1;
  }
  if (index + HLS_HEADER_BYTES.length > end) return false;
  for (let i = 0; i < HLS_HEADER_BYTES.length; i += 1) {
    if (bytes[index + i] !== HLS_HEADER_BYTES[i]) return false;
  }
  const after = index + HLS_HEADER_BYTES.length;
  if (after >= end) return true;
  const next = bytes[after];
  return next === 0x0a || next === 0x0d || next === 0x20 || next === 0x09;
}

/**
 * 识别出站类型，只使用调用点显式提示、URL 路径扩展名、响应 MIME 或安全 HLS 头。
 * 不输出、不保留任何 URL 或响应头。
 */
export function classifyEgressKind({ hint = "", url = "", response = null, bodyBytes = null } = {}) {
  if (hint === "media" || hint === "control") return hint;
  let pathname = "";
  try {
    pathname = new URL(String(url)).pathname;
  } catch {
    pathname = "";
  }
  if (pathname && MEDIA_PATH_RE.test(pathname)) return "media";
  const contentType = responseContentType(response);
  if (contentType) {
    if (MEDIA_CONTENT_TYPE_RE.test(contentType)) return "media";
  }
  if (looksLikeSafeHlsHeaderBytes(bodyBytes)) return "media";
  if (contentType && CONTROL_CONTENT_TYPE_RE.test(contentType)) return "control";
  return "unknown";
}

export function createEgressEvent({
  window: rawWindow,
  layer = "resolver",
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

/**
 * 创建固定 window / layer 的观察器。输出是可注入的原始单行文本；
 * 任何写入或序列化异常都不会影响业务请求。
 */
export function createEgressObserver(options = {}) {
  const env = options.env && typeof options.env === "object" ? options.env : process.env;
  const window = readEgressWindow(env);
  const layer = options.layer === undefined
    ? "resolver"
    : (EGRESS_LAYERS.includes(options.layer) ? options.layer : "");
  const enabled = Boolean(window && layer);
  const writer = options.write;
  const logger = options.logger;

  const emitLine = (line) => {
    try {
      if (typeof writer === "function") {
        writer(line);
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
      if (typeof process !== "undefined" && process.stdout && typeof process.stdout.write === "function") {
        process.stdout.write(line + "\n");
      }
    } catch {
      /* observability must never break requests */
    }
  };

  const emit = (observation = {}) => {
    if (!enabled) return false;
    const event = createEgressEvent({
      window,
      layer,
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
    layer,
    emit,
    block(kind) {
      return emit({ kind, requests: 0, bytes: 0, blocked: 1 });
    },
  });
}
