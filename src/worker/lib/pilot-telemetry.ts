/**
 * MyTV 独立试点 Worker 的脱敏出站观察辅助。
 *
 * 只有在显式配置合法 MYTV_EGRESS_WINDOW 时才输出统一单行 JSON 事件；
 * 未配置或格式不合法时保持完全静默，不包装响应流，也不改变业务行为。
 * bytes 只表示当前观察点实际读取到的响应体字节数，不代表整个网络出站。
 *
 * 观测范围（G9）：
 * - worker media：仅旧 /p 经 proxy.ts 的 requestMedia HTTP/socket 每跳与
 *   HPP fetchHppMedia 每跳；按真实出站调用点计数。
 * - worker control：仅 /api/v2 业务响应体自检，禁止计入云端媒体出站或
 *   与 media 的 requests/bytes 混算。
 * - 不覆盖 safe-fetch、hpp-net DoH、radio-health、D1、静态资源及其他路由；
 *   不把本模块称为 Worker 全部出站的全覆盖采集。
 */

import type { ProxyEgressObserver, ProxyHopObserver } from "./ip-media";

export const EGRESS_SCHEMA = "mytv.egress.v1" as const;
export const EGRESS_WINDOW_RE = /^w-[0-9a-f]{12}$/;
export const EGRESS_LAYERS = Object.freeze([
  "worker",
  "lx_bridge",
  "hghub_bridge",
  "resolver",
  "hghub",
] as const);
export const EGRESS_KINDS = Object.freeze(["media", "control", "unknown"] as const);

export type EgressLayer = (typeof EGRESS_LAYERS)[number];
export type EgressKind = (typeof EGRESS_KINDS)[number];

/** 代码内记录的观测范围，不进入事件字段，也不与业务标签混用。 */
export const EGRESS_OBSERVATION_SCOPE = Object.freeze({
  workerMedia: Object.freeze([
    "proxy.requestMedia.http",
    "proxy.fetchMedia.socket",
    "proxy.fetchHppMedia.http",
  ]),
  workerControlSelfTestOnly: Object.freeze(["/api/v2"]),
  workerNotCovered: Object.freeze([
    "safe-fetch",
    "hpp-net-doh",
    "radio-health",
    "d1",
    "assets",
    "other-worker-routes",
  ]),
  bytesMeaning: "observed-response-body-bytes-only-not-total-network-egress",
});

export interface EgressEvent {
  schema: typeof EGRESS_SCHEMA;
  window: string;
  layer: EgressLayer;
  kind: EgressKind;
  requests: number;
  bytes: number | null;
  blocked: number;
}

export interface EgressObservation {
  kind?: unknown;
  requests?: number;
  bytes?: number | null;
  blocked?: number;
}

export interface EgressObserverOptions {
  env?: unknown;
  layer?: EgressLayer;
  write?: (line: string) => void;
  logger?: {
    info?: (line: string) => void;
    log?: (line: string) => void;
  };
}

export interface EgressObserver {
  readonly enabled: boolean;
  readonly window: string;
  readonly layer: EgressLayer | "";
  emit(observation?: EgressObservation): boolean;
  block(kind?: unknown): boolean;
}

const MEDIA_PATH_RE = /^\/p(?:\/|$)/;
const CONTROL_PATH_RE = /^\/api\/v2(?:\/|$)/;
const CONTROL_BLOCKED_STATUSES = new Set([401, 403, 404, 405, 503]);

export function readEgressWindow(env: unknown): string {
  let value: unknown;
  try {
    value = env && typeof env === "object"
      ? (env as { MYTV_EGRESS_WINDOW?: unknown }).MYTV_EGRESS_WINDOW
      : undefined;
  } catch {
    return "";
  }
  return typeof value === "string" && EGRESS_WINDOW_RE.test(value) ? value : "";
}

export function normalizeEgressKind(value: unknown): EgressKind {
  return value === "media" || value === "control" || value === "unknown" ? value : "unknown";
}

export function createEgressEvent({
  window: rawWindow,
  layer = "worker",
  kind = "unknown",
  requests = 1,
  bytes = null,
  blocked = 0,
}: {
  window?: unknown;
  layer?: unknown;
  kind?: unknown;
  requests?: unknown;
  bytes?: unknown;
  blocked?: unknown;
} = {}): EgressEvent | null {
  if (typeof rawWindow !== "string" || !EGRESS_WINDOW_RE.test(rawWindow)) return null;
  if (typeof layer !== "string" || !(EGRESS_LAYERS as readonly string[]).includes(layer)) return null;
  if (!Number.isSafeInteger(requests) || (requests as number) < 0) return null;
  if (!Number.isSafeInteger(blocked) || (blocked as number) < 0) return null;
  const normalizedBytes =
    Number.isSafeInteger(bytes) && (bytes as number) >= 0 ? (bytes as number) : null;
  return {
    schema: EGRESS_SCHEMA,
    window: rawWindow,
    layer: layer as EgressLayer,
    kind: normalizeEgressKind(kind),
    requests: requests as number,
    bytes: normalizedBytes,
    blocked: blocked as number,
  };
}

/**
 * 创建固定 window / layer 的观察器。输出为单行 JSON 文本；任何日志异常
 * 都被吞掉，不能影响原业务响应。
 */
export function createEgressObserver(options: EgressObserverOptions = {}): EgressObserver {
  const window = readEgressWindow(options.env);
  const layer =
    options.layer === undefined
      ? "worker"
      : (EGRESS_LAYERS as readonly string[]).includes(options.layer)
        ? options.layer
        : "";
  const enabled = Boolean(window && layer);

  const emitLine = (line: string): void => {
    try {
      if (typeof options.write === "function") {
        options.write(line);
        return;
      }
      if (options.logger && typeof options.logger.info === "function") {
        options.logger.info(line);
        return;
      }
      if (options.logger && typeof options.logger.log === "function") {
        options.logger.log(line);
        return;
      }
      console.log(line);
    } catch {
      // Observability must never break request handling.
    }
  };

  const emit = (observation: EgressObservation = {}): boolean => {
    if (!enabled) return false;
    const event = createEgressEvent({
      window,
      layer,
      kind: observation.kind,
      requests: observation.requests === undefined ? 1 : observation.requests,
      bytes: Object.prototype.hasOwnProperty.call(observation, "bytes")
        ? observation.bytes
        : null,
      blocked: observation.blocked === undefined ? 0 : observation.blocked,
    });
    if (!event) return false;
    let line: string;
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
    layer: layer as EgressLayer | "",
    emit,
    block(kind?: unknown): boolean {
      return emit({ kind, requests: 0, bytes: 0, blocked: 1 });
    },
  });
}

export function isWorkerLegacyMediaPath(pathname: string): boolean {
  return MEDIA_PATH_RE.test(pathname);
}

export function classifyWorkerEgressPath(pathname: string): EgressKind | null {
  if (MEDIA_PATH_RE.test(pathname)) return "media";
  if (CONTROL_PATH_RE.test(pathname)) return "control";
  return null;
}

export function isWorkerEgressBlocked(kind: EgressKind, status: number): boolean {
  // Legacy /p media egress is observed at the real outbound call points; its
  // final HTTP status is never used to infer pre-egress blocking.
  if (kind !== "control") return false;
  return CONTROL_BLOCKED_STATUSES.has(status);
}

function copyResponseMetadata(target: Response, source: Response): void {
  try {
    if (source.url) {
      Object.defineProperty(target, "url", { value: source.url, configurable: true });
    }
  } catch {
    // Best effort; body/status/headers remain authoritative.
  }
  try {
    if (source.redirected) {
      Object.defineProperty(target, "redirected", { value: true, configurable: true });
    }
  } catch {
    // Best effort.
  }
  try {
    if (source.type) {
      Object.defineProperty(target, "type", { value: source.type, configurable: true });
    }
  } catch {
    // Best effort.
  }
}

/**
 * 流式包装响应体：不预读、不缓冲，只在消费者拉取时逐块计数。
 * 正常读到 EOF 才报告完整字节数；取消、超时或流错误均无法证明完整读取，
 * 因此统一报告 null，避免把部分字节或零字节误记为完整响应。
 */
function wrapObservedResponseBody(
  response: Response,
  onComplete: (bytes: number | null) => void,
): Response {
  const body = response.body;
  if (!body) {
    onComplete(0);
    return response;
  }
  if (response.bodyUsed || body.locked) {
    onComplete(null);
    return response;
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch {
    onComplete(null);
    return response;
  }

  let bytes = 0;
  let finished = false;
  let released = false;
  const finish = (value: number | null): void => {
    if (finished) return;
    finished = true;
    onComplete(value);
  };
  const release = (): void => {
    if (released) return;
    released = true;
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released after cancellation or error.
    }
  };

  try {
    // highWaterMark: 0 keeps the original pull/backpressure semantics: each
    // chunk is counted and forwarded only when the consumer reads it.
    const observed = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            finish(bytes);
            release();
            controller.close();
            return;
          }
          if (value) {
            bytes += value.byteLength;
            controller.enqueue(value);
          }
        } catch (error) {
          finish(null);
          release();
          controller.error(error);
        }
      },
      cancel(reason) {
        finish(null);
        return reader.cancel(reason).catch(() => undefined).finally(release);
      },
    }, { highWaterMark: 0 });
    const wrapped = new Response(observed, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    copyResponseMetadata(wrapped, response);
    return wrapped;
  } catch {
    release();
    finish(null);
    return response;
  }
}

/**
 * 仅为旧 /p 代理创建按跳观察器。未配置合法窗口时返回 null，普通请求完全不
 * 创建观察器、不包装响应流、不改变 fetch/D1/重定向语义。
 */
export function createProxyEgressObserver(env: unknown): ProxyEgressObserver | null {
  const base = createEgressObserver({ env, layer: "worker" });
  if (!base.enabled) return null;
  const state = { attempted: false, blocked: false };

  const emitBlocked = (): boolean => {
    if (state.blocked) return false;
    state.blocked = true;
    return base.emit({ kind: "media", requests: 0, bytes: 0, blocked: 1 });
  };

  return Object.freeze({
    enabled: true,
    window: base.window,
    layer: "worker" as const,
    get attempted() {
      return state.attempted;
    },
    get blocked() {
      return state.blocked;
    },
    beginHop(): ProxyHopObserver {
      state.attempted = true;
      let finished = false;
      const complete = (bytes: number | null): boolean => {
        if (finished) return false;
        finished = true;
        const safeBytes = Number.isSafeInteger(bytes) && (bytes as number) >= 0
          ? (bytes as number)
          : null;
        return base.emit({ kind: "media", requests: 1, bytes: safeBytes, blocked: 0 });
      };
      return Object.freeze({
        complete,
        observeResponse(response: Response): Response {
          const responseType = (response as { type?: string }).type;
          if (
            response.status === 0
            || responseType === "opaque"
            || responseType === "opaqueredirect"
          ) {
            complete(null);
            return response;
          }
          return wrapObservedResponseBody(response, (bytes) => {
            complete(bytes);
          });
        },
      });
    },
    blockBeforeEgress(): boolean {
      if (state.attempted) return false;
      return emitBlocked();
    },
    markBlocked(): boolean {
      return emitBlocked();
    },
  });
}

/**
 * 仅对试点 Worker 的 /api/v2 控制面响应附加业务自检观察。
 *
 * 这里记录的 bytes 是已返回给业务调用方的控制面响应体长度，只用于证明
 * 控制面观测链路可增长；它不是云端媒体出站字节，禁止计入或混入 media
 * 出站 requests/bytes。旧 /p 媒体入口在真实出站调用点按跳采集，绝不重复。
 */
export function attachWorkerControlSelfTestTelemetry(
  response: Response,
  env: unknown,
  pathname: string,
): Response {
  const window = readEgressWindow(env);
  if (!window) return response;
  const kind = classifyWorkerEgressPath(pathname);
  if (kind !== "control") return response;

  const observer = createEgressObserver({ env, layer: "worker" });
  if (!observer.enabled) return response;

  if (isWorkerEgressBlocked(kind, response.status)) {
    observer.block(kind);
    return response;
  }

  return wrapObservedResponseBody(response, (bytes) => {
    observer.emit({ kind: "control", requests: 1, bytes, blocked: 0 });
  });
}

/** @deprecated Use attachWorkerControlSelfTestTelemetry to keep control self-test explicit. */
export const attachWorkerEgressTelemetry = attachWorkerControlSelfTestTelemetry;
