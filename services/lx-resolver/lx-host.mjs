/**
 * MyTV 0.15.0 洛雪音乐音源（LX Music custom source）主机沙箱原型。
 *
 * 目标：在不信任第三方音源脚本的前提下，按洛雪官方 `window.lx` 协议
 * 在 QuickJS 中运行脚本，只向 guest 暴露白名单化的宿主桥：
 *   - lx.request(url, options, callback)  仅经 hostFetch，带域名白名单/超时/响应大小上限
 *   - lx.send / lx.on                     inited / request / updateAlert / showConfigView
 *   - lx.utils.crypto / buffer / zlib     受控的实现
 *
 * 该文件只用于 0.15.0 技术验证，不进入 Pages 构建产物。
 */

import quickJsVariant from "@jitl/quickjs-singlefile-browser-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { Buffer } from "node:buffer";
import {
  constants as cryptoConstants,
  createCipheriv,
  createHash,
  publicEncrypt,
  randomBytes,
} from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import {
  classifyEgressKind,
  createEgressByteMeter,
  createEgressObserver,
  markEgressBytesUnknown,
  markEgressReadIncomplete,
  noteEgressReadFailure,
  readEgressByteMeter,
  recordEgressBytes,
} from "./egress-observer.mjs";

export const LX_HOST_VERSION = "2.0.0";
export const LX_HOST_ENV = "desktop";

export const LX_EVENT_NAMES = Object.freeze({
  request: "request",
  inited: "inited",
  updateAlert: "updateAlert",
  showConfigView: "showConfigView",
});

export const LX_PLATFORM_CODES = Object.freeze(["kw", "kg", "tx", "wy", "mg", "qs"]);
export const LX_QUALITY_CODES = Object.freeze([
  "128k",
  "192k",
  "320k",
  "flac",
  "flac24bit",
  "hires",
  "atmos",
  "atmos_plus",
  "master",
]);

export const LX_LIMITS = Object.freeze({
  scriptBytes: 2 * 1024 * 1024,
  memoryBytes: 64 * 1024 * 1024,
  stackBytes: 1024 * 1024,
  initTimeoutMs: 5_000,
  callTimeoutMs: 30_000,
  requestTimeoutMs: 15_000,
  maxRequestsPerCall: 16,
  maxResponseBytes: 4 * 1024 * 1024,
  maxLogs: 200,
  maxLogChars: 2_000,
  maxTimerMs: 60_000,
});

export class LxHostError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "LxHostError";
    this.code = code;
  }
}

let quickJsModulePromise = null;

function loadQuickJs() {
  quickJsModulePromise ??= newQuickJSWASMModuleFromVariant(quickJsVariant);
  return quickJsModulePromise;
}

export function parseLxScriptMeta(script, filename = "") {
  const source = String(script || "");
  const header = /^\/\*!?[\s\S]*?\*\//.exec(source)?.[0] || "";
  const read = (key) => {
    const match = new RegExp("\\*\\s*@" + key + "\\s+(.+)").exec(header);
    return match ? match[1].trim() : "";
  };
  return {
    name: read("name") || filename || "未命名音源",
    description: read("description"),
    version: read("version"),
    author: read("author"),
    homepage: read("homepage"),
    filename,
    bytes: Buffer.byteLength(source, "utf8"),
    sha256: createHash("sha256").update(source).digest("hex"),
  };
}

function normalizeHostname(rawHostname) {
  return String(rawHostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

function isPrivateIpv4(hostname) {
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!ipv4) return false;
  const parts = ipv4.slice(1).map(Number);
  if (parts.some((part) => part > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function ipv4FromMappedIpv6(hostname) {
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(hostname);
  if (dotted) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(hostname);
  if (!hex) return "";
  const high = Number.parseInt(hex[1], 16);
  const low = Number.parseInt(hex[2], 16);
  return [
    (high >> 8) & 0xff,
    high & 0xff,
    (low >> 8) & 0xff,
    low & 0xff,
  ].join(".");
}

export function isPrivateHostname(rawHostname) {
  const hostname = normalizeHostname(rawHostname);
  if (!hostname) return true;
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "localhost.localdomain") return true;
  if (
    hostname === "metadata.google.internal"
    || hostname === "metadata"
    || hostname.endsWith(".internal")
    || hostname.endsWith(".local")
    || hostname.endsWith(".localdomain")
  ) return true;
  if (hostname.includes(":")) {
    const mapped = ipv4FromMappedIpv6(hostname);
    if (mapped) return isPrivateIpv4(mapped);
    if (hostname === "::" || hostname === "::1") return true;
    if (/^f[cd][0-9a-f]{2}:/i.test(hostname) || /^fe[89ab][0-9a-f]:/i.test(hostname)) return true;
    if (/^ff[0-9a-f]{2}:/i.test(hostname)) return true;
    // Only globally routable IPv6 (2000::/3) is accepted; this also rejects
    // alternate spellings of ::, ::1, and non-routable prefixes.
    return !/^[23][0-9a-f]{3}:/i.test(hostname);
  }
  return isPrivateIpv4(hostname);
}

export function isHostAllowed(hostname, allowHosts) {
  const host = normalizeHostname(hostname);
  if (isPrivateHostname(host)) return false;
  if (!Array.isArray(allowHosts) || allowHosts.length === 0) return true;
  return allowHosts.some((entry) => {
    const rule = normalizeHostname(entry);
    if (!rule) return false;
    if (rule.startsWith("*.")) return host === rule.slice(2) || host.endsWith(rule.slice(1));
    return host === rule;
  });
}

function isIpLiteralHostname(hostname) {
  return hostname.includes(":") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
}

export async function assertPublicHostname(rawHostname, dnsLookup) {
  if (typeof dnsLookup !== "function") return;
  const host = normalizeHostname(rawHostname);
  if (!host || isIpLiteralHostname(host)) return;
  let result;
  try {
    result = await dnsLookup(host, { all: true, verbatim: true });
  } catch {
    throw new LxHostError("host_not_allowed", "请求域名解析失败");
  }
  const entries = Array.isArray(result) ? result : [result];
  if (!entries.length || entries.some((entry) => isPrivateHostname(entry?.address))) {
    throw new LxHostError("host_not_allowed", "请求域名解析到非公网地址");
  }
}

async function assertPublicDns(target, dnsLookup) {
  await assertPublicHostname(target.hostname, dnsLookup);
}

export function validateHostUrl(rawUrl, allowHosts) {
  let target;
  try {
    target = new URL(String(rawUrl));
  } catch {
    throw new LxHostError("invalid_url", "无效的请求地址");
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    throw new LxHostError("unsupported_protocol", "仅允许 http/https 请求");
  }
  if (target.username || target.password) {
    throw new LxHostError("invalid_url", "请求地址不能包含用户凭据");
  }
  if (!isHostAllowed(target.hostname, allowHosts)) {
    throw new LxHostError("host_not_allowed", "请求域名不在白名单：" + target.hostname);
  }
  return target;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function fetchWithValidatedRedirects({
  fetchImpl,
  url,
  method = "GET",
  headers = {},
  body,
  allowHosts,
  dnsLookup,
  maxRedirects = 3,
  signal,
  egressTrace = null,
  egressMeter = null,
}) {
  const trace = egressTrace && typeof egressTrace === "object" ? egressTrace : null;
  const noteBlocked = (targetUrl) => {
    if (!trace) return;
    trace.blocked = (Number.isSafeInteger(trace.blocked) && trace.blocked >= 0 ? trace.blocked : 0) + 1;
    if (!trace.blockedKind && targetUrl) {
      trace.blockedKind = classifyEgressKind({ url: targetUrl });
    }
  };
  let current;
  try {
    current = validateHostUrl(url, allowHosts);
  } catch (error) {
    noteBlocked(url);
    throw error;
  }
  let currentMethod = String(method || "GET").toUpperCase();
  let currentHeaders = { ...(headers || {}) };
  let currentBody = body;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    try {
      await assertPublicDns(current, dnsLookup);
    } catch (error) {
      noteBlocked(current.href);
      throw error;
    }
    if (trace) {
      trace.requests = (Number.isSafeInteger(trace.requests) && trace.requests >= 0 ? trace.requests : 0) + 1;
    }
    const response = await fetchImpl(current.href, {
      method: currentMethod,
      headers: currentHeaders,
      body: currentBody,
      redirect: "manual",
      signal,
    });
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, url: current };
    }
    const location = response.headers.get("location") || "";
    if (!location) return { response, url: current };
    markEgressReadIncomplete(egressMeter);
    try { await response.body?.cancel?.(); } catch { /* ignore cancellation */ }
    if (hop >= maxRedirects) {
      noteBlocked(current.href);
      throw new LxHostError("too_many_redirects", "上游请求重定向次数过多");
    }
    let next;
    try {
      next = new URL(location, current);
    } catch {
      throw new LxHostError("invalid_redirect", "上游重定向地址无效");
    }
    try {
      validateHostUrl(next.href, allowHosts);
    } catch (error) {
      noteBlocked(next.href);
      throw error;
    }
    if (
      response.status === 303
      || ((response.status === 301 || response.status === 302) && currentMethod !== "GET" && currentMethod !== "HEAD")
    ) {
      currentMethod = "GET";
      currentBody = undefined;
      currentHeaders = Object.fromEntries(
        Object.entries(currentHeaders).filter(([key]) => !/^content-(?:length|type)$/i.test(key)),
      );
    }
    current = next;
  }
  throw new LxHostError("too_many_redirects", "上游请求重定向次数过多");
}

function toBuffer(data) {
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data));
  return Buffer.alloc(0);
}

function encodeForm(form) {
  if (!form || typeof form !== "object") return null;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(form)) {
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, String(item));
    } else if (value !== undefined && value !== null) {
      params.append(key, String(value));
    }
  }
  return params.toString();
}

function summarizeUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.origin + url.pathname;
  } catch {
    return "(invalid-url)";
  }
}

function normalizeRequestOptions(raw) {
  let options = {};
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") options = parsed;
    } catch {
      /* ignore malformed options */
    }
  }
  const headers = {};
  if (options.headers && typeof options.headers === "object") {
    for (const [key, value] of Object.entries(options.headers)) {
      if (value === undefined || value === null) continue;
      headers[String(key)] = String(value);
    }
  }
  let body;
  if (typeof options.form === "object" && options.form !== null) {
    body = encodeForm(options.form) || "";
    if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/x-www-form-urlencoded";
    }
  } else if (options.json === true && options.body !== undefined && typeof options.body !== "string") {
    body = JSON.stringify(options.body);
    if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }
  } else if (typeof options.body === "string") {
    body = options.body;
  } else if (options.body !== undefined && options.body !== null) {
    body = JSON.stringify(options.body);
  }
  return {
    method: String(options.method || "GET").toUpperCase(),
    headers,
    body,
    timeout: Number.isFinite(Number(options.timeout)) ? Number(options.timeout) : undefined,
  };
}

async function readResponseBytes(response, maxBytes, meter = null) {
  let reader;
  try {
    reader = response.body?.getReader?.();
  } catch (error) {
    markEgressBytesUnknown(meter);
    throw error;
  }
  if (!reader) {
    let arrayBuffer;
    try {
      arrayBuffer = await response.arrayBuffer();
    } catch (error) {
      markEgressBytesUnknown(meter);
      throw error;
    }
    recordEgressBytes(meter, arrayBuffer.byteLength);
    if (arrayBuffer.byteLength > maxBytes) {
      markEgressReadIncomplete(meter);
      throw new LxHostError("response_too_large", "上游响应超过大小上限");
    }
    return new Uint8Array(arrayBuffer);
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    let next;
    try {
      next = await reader.read();
    } catch (error) {
      noteEgressReadFailure(meter);
      throw error;
    }
    const { done, value } = next;
    if (done) break;
    let chunkBytes;
    try {
      chunkBytes = value.byteLength;
    } catch (error) {
      markEgressBytesUnknown(meter);
      throw error;
    }
    recordEgressBytes(meter, chunkBytes);
    total += chunkBytes;
    if (total > maxBytes) {
      markEgressReadIncomplete(meter);
      try { await reader.cancel(); } catch { /* ignore */ }
      throw new LxHostError("response_too_large", "上游响应超过大小上限");
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function guestErrorText(context, handle) {
  if (!handle) return "音源脚本执行错误";
  try {
    const dumped = context.dump(handle);
    if (dumped instanceof Error) return dumped.message || String(dumped);
    if (dumped && typeof dumped === "object") {
      if (typeof dumped.message === "string" && dumped.message) return dumped.message;
      if (typeof dumped.stack === "string" && dumped.stack) return dumped.stack.split("\n")[0];
    }
    if (typeof dumped === "string" && dumped) return dumped;
    return JSON.stringify(dumped) || "音源脚本执行错误";
  } catch {
    return "音源脚本执行错误";
  }
}

export async function createLxHost(options = {}) {
  const script = String(options.script || "");
  const filename = String(options.filename || "");
  const limits = { ...LX_LIMITS, ...(options.limits || {}) };
  if (Buffer.byteLength(script, "utf8") > limits.scriptBytes) {
    throw new LxHostError("script_too_large", "音源脚本体超过大小上限");
  }
  const meta = options.meta || parseLxScriptMeta(script, filename);
  const allowHosts = Array.isArray(options.allowHosts) ? options.allowHosts : null;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const dnsLookup = typeof options.dnsLookup === "function" ? options.dnsLookup : null;
  const egressObserver = options.egressObserver || createEgressObserver({
    env: options.env,
    layer: "resolver",
    logger: options.logger,
    ...(typeof options.egressWrite === "function" ? { write: options.egressWrite } : {}),
  });
  if (typeof fetchImpl !== "function") {
    throw new LxHostError("fetch_unavailable", "宿主缺少 fetch 实现");
  }

  const QuickJS = await loadQuickJs();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(limits.stackBytes);

  let disposed = false;
  let finalized = false;
  let activeCalls = 0;
  let deadline = Date.now() + limits.initTimeoutMs;
  runtime.setInterruptHandler(() => disposed || Date.now() > deadline);

  const context = runtime.newContext();
  const logs = [];
  const requestLog = [];
  const timers = new Map();
  let timerSequence = 0;
  let activity = 0;
  const waiters = new Set();
  let requestCount = 0;

  let initedRaw = null;
  let updateAlert = null;
  let showConfigViewRequest = null;
  let showConfigViewHandlerSeen = false;

  const wake = () => {
    activity += 1;
    const pending = Array.from(waiters);
    waiters.clear();
    for (const fn of pending) fn();
  };

  const waitForActivity = (seen) => {
    if (activity !== seen || runtime.hasPendingJob()) return Promise.resolve();
    return new Promise((resolve) => {
      const waiter = () => {
        waiters.delete(waiter);
        resolve();
      };
      waiters.add(waiter);
    });
  };

  const drainPendingJobs = () => {
    while (runtime.hasPendingJob()) {
      if (disposed || Date.now() > deadline) {
        throw new LxHostError("timeout", "音源脚本执行超时");
      }
      const result = runtime.executePendingJobs(64);
      if (result && typeof result === "object" && "error" in result && result.error) {
        const message = guestErrorText(context, result.error);
        try { result.error.dispose?.(); } catch { /* ignore */ }
        throw new LxHostError("guest_error", message);
      }
      try { result?.dispose?.(); } catch { /* ignore */ }
    }
  };

  const checkDeadline = () => {
    if (disposed) throw new LxHostError("disposed", "音源宿主已销毁");
    if (Date.now() > deadline) throw new LxHostError("timeout", "音源脚本执行超时");
  };

  const settlePromise = async (promiseHandle) => {
    for (;;) {
      checkDeadline();
      const state = context.getPromiseState(promiseHandle);
      if (state.type === "fulfilled") {
        if (state.notAPromise) return { handle: state.value, owned: false };
        return { handle: state.value, owned: true };
      }
      if (state.type === "rejected") {
        const message = guestErrorText(context, state.error);
        try { state.error?.dispose?.(); } catch { /* ignore */ }
        throw new LxHostError("guest_error", message);
      }
      const seen = activity;
      drainPendingJobs();
      checkDeadline();
      const after = context.getPromiseState(promiseHandle);
      if (after.type === "fulfilled") {
        return { handle: after.value, owned: !after.notAPromise };
      }
      if (after.type === "rejected") {
        const message = guestErrorText(context, after.error);
        try { after.error?.dispose?.(); } catch { /* ignore */ }
        throw new LxHostError("guest_error", message);
      }
      if (activity !== seen || runtime.hasPendingJob()) continue;
      await Promise.race([
        waitForActivity(seen),
        new Promise((resolve) => setTimeout(resolve, 25)),
      ]);
    }
  };

  const hostFetch = async (rawUrl, rawOptions) => {
    const observation = { requests: 0, bytes: 0, blocked: 0, blockedKind: "" };
    const meter = createEgressByteMeter();
    let emitted = false;
    let target = null;
    let responseForKind = null;
    let bodyForKind = null;
    const flush = (fallbackUrl = "") => {
      if (emitted) return;
      emitted = true;
      let kind = "unknown";
      try {
        kind = observation.blockedKind || classifyEgressKind({
          url: target?.href || fallbackUrl,
          response: responseForKind,
          bodyBytes: bodyForKind,
        });
      } catch {
        kind = "unknown";
      }
      try {
        egressObserver?.emit?.({
          kind,
          requests: observation.requests,
          bytes: readEgressByteMeter(meter),
          blocked: observation.blocked,
        });
      } catch {
        /* observability must never mask request errors */
      }
    };
    if (requestCount >= limits.maxRequestsPerCall) {
      observation.blocked += 1;
      flush(rawUrl);
      throw new LxHostError("request_budget_exceeded", "音源单次调用请求次数超限");
    }
    requestCount += 1;
    try {
      target = validateHostUrl(rawUrl, allowHosts);
    } catch (error) {
      observation.blocked += 1;
      observation.blockedKind = classifyEgressKind({ url: rawUrl });
      flush(rawUrl);
      throw error;
    }
    const requestOptions = normalizeRequestOptions(rawOptions);
    const timeoutMs = Math.min(
      limits.requestTimeoutMs,
      Math.max(500, Number.isFinite(requestOptions.timeout) ? requestOptions.timeout : limits.requestTimeoutMs),
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    try {
      const fetched = await fetchWithValidatedRedirects({
        fetchImpl,
        url: target.href,
        method: requestOptions.method,
        headers: requestOptions.headers,
        body: requestOptions.body,
        allowHosts,
        dnsLookup,
        maxRedirects: limits.maxRedirects || 3,
        signal: controller.signal,
        egressTrace: observation,
        egressMeter: meter,
      });
      const response = fetched.response;
      target = fetched.url;
      responseForKind = response;
      const bytes = await readResponseBytes(response, limits.maxResponseBytes, meter);
      bodyForKind = bytes;
      const raw = Buffer.from(bytes).toString("utf8");
      let body = raw;
      const contentType = response.headers.get("content-type") || "";
      if (raw.trim() || /json/i.test(contentType)) {
        try { body = JSON.parse(raw); } catch { /* keep text */ }
      }
      const headers = {};
      response.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
      const result = {
        statusCode: response.status,
        status: response.status,
        statusMessage: response.statusText || "",
        headers,
        bytes: bytes.byteLength,
        raw,
        body,
      };
      requestLog.push({
        host: target.hostname,
        path: target.pathname,
        method: requestOptions.method,
        status: response.status,
        bytes: bytes.byteLength,
        ms: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      markEgressReadIncomplete(meter);
      requestLog.push({
        host: target.hostname,
        path: target.pathname,
        method: requestOptions.method,
        status: 0,
        bytes: 0,
        ms: Date.now() - startedAt,
        error: error?.name === "AbortError" ? "timeout" : String(error?.message || error),
      });
      if (error instanceof LxHostError) throw error;
      if (error?.name === "AbortError") throw new LxHostError("request_timeout", "请求超时");
      throw new LxHostError("request_failed", String(error?.message || error));
    } finally {
      clearTimeout(timer);
      flush();
    }
  };

  // ---------------------------------------------------------------------------
  // 宿主桥函数（在 guest 中只暴露这些函数与 prelude 定义的 lx 对象）
  // ---------------------------------------------------------------------------

  const bridgeHandles = [];
  const pendingDeferreds = new Set();
  const makeFunction = (name, impl) => {
    const fn = context.newFunction(name, impl);
    context.setProp(context.global, name, fn);
    bridgeHandles.push(fn);
    return fn;
  };

  const requestBridge = makeFunction("__lxRequest", (urlHandle, optionsHandle) => {
    const deferred = context.newPromise();
    pendingDeferreds.add(deferred);
    const url = context.getString(urlHandle);
    const optionsRaw = context.getString(optionsHandle);
    void Promise.resolve().then(async () => {
      let payload;
      try {
        const response = await hostFetch(url, optionsRaw);
        payload = JSON.stringify({ ok: true, response });
      } catch (error) {
        payload = JSON.stringify({ ok: false, error: String(error?.message || error) });
      }
      pendingDeferreds.delete(deferred);
      if (disposed || !deferred.alive) {
        try { deferred.dispose(); } catch { /* ignore */ }
        return;
      }
      const valueHandle = context.newString(payload);
      deferred.resolve(valueHandle);
      valueHandle.dispose();
      deferred.dispose();
      wake();
    });
    return deferred.handle;
  });

  const sendBridge = makeFunction("__lxSend", (nameHandle, dataHandle) => {
    const name = context.getString(nameHandle);
    const raw = context.getString(dataHandle);
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
    if (name === LX_EVENT_NAMES.inited) {
      initedRaw = data;
      wake();
      return context.true;
    }
    if (name === LX_EVENT_NAMES.updateAlert) {
      updateAlert = data && typeof data === "object"
        ? { log: String(data.log || "").slice(0, 1024), updateUrl: String(data.updateUrl || "").slice(0, 1024) }
        : null;
      return context.true;
    }
    if (name === LX_EVENT_NAMES.showConfigView) {
      showConfigViewRequest = data;
      return context.true;
    }
    return context.false;
  });

  const logBridge = makeFunction("__lxLog", (levelHandle, textHandle) => {
    if (logs.length < limits.maxLogs) {
      logs.push({
        level: context.getString(levelHandle).slice(0, 16),
        text: context.getString(textHandle).slice(0, limits.maxLogChars),
      });
    }
    return context.undefined;
  });

  const md5Bridge = makeFunction("__lxMd5", (textHandle) => {
    const text = context.getString(textHandle);
    return context.newString(createHash("md5").update(text, "utf8").digest("hex"));
  });

  const randomBridge = makeFunction("__lxRandomBytes", (sizeHandle) => {
    const raw = context.getNumber(sizeHandle);
    const size = Math.max(0, Math.min(1024, Math.trunc(Number.isFinite(raw) ? raw : 0)));
    return context.newString(randomBytes(size).toString("base64"));
  });

  const aesBridge = makeFunction("__lxAesEncrypt", (dataHandle, modeHandle, keyHandle, ivHandle) => {
    try {
      const data = Buffer.from(context.getString(dataHandle), "base64");
      const mode = context.getString(modeHandle);
      const key = Buffer.from(context.getString(keyHandle), "utf8");
      const ivText = context.getString(ivHandle);
      const iv = ivText ? Buffer.from(ivText, "utf8") : null;
      const cipher = createCipheriv(mode, key, iv);
      const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
      return context.newString(encrypted.toString("base64"));
    } catch (error) {
      const message = String(error?.message || error);
      return { error: context.newError({ name: "LxHostError", message }) };
    }
  });

  const rsaBridge = makeFunction("__lxRsaEncrypt", (dataHandle, keyHandle) => {
    try {
      let data = Buffer.from(context.getString(dataHandle), "base64");
      const key = context.getString(keyHandle);
      if (data.length < 128) data = Buffer.concat([Buffer.alloc(128 - data.length), data]);
      const encrypted = publicEncrypt({ key, padding: cryptoConstants.RSA_NO_PADDING }, data);
      return context.newString(encrypted.toString("base64"));
    } catch (error) {
      const message = String(error?.message || error);
      return { error: context.newError({ name: "LxHostError", message }) };
    }
  });

  const zlibBridge = makeFunction("__lxZlib", (opHandle, dataHandle) => {
    try {
      const op = context.getString(opHandle);
      const input = Buffer.from(context.getString(dataHandle), "base64");
      const output = op === "inflate" ? inflateSync(input) : deflateSync(input);
      return context.newString(output.toString("base64"));
    } catch (error) {
      const message = String(error?.message || error);
      return { error: context.newError({ name: "LxHostError", message }) };
    }
  });

  const noteConfigViewBridge = makeFunction("__lxNoteConfigView", () => {
    showConfigViewHandlerSeen = true;
    return context.undefined;
  });

  const timerBridge = makeFunction("__lxSetTimeout", (fnHandle, msHandle) => {
    const delay = Math.max(0, Math.min(limits.maxTimerMs, Math.trunc(context.getNumber(msHandle) || 0)));
    const id = ++timerSequence;
    const fnCopy = fnHandle.dup();
    const timer = setTimeout(() => {
      timers.delete(id);
      if (disposed || !fnCopy.alive) return;
      try {
        const result = context.callFunction(fnCopy, context.undefined, []);
        if (result && typeof result === "object" && "error" in result && result.error) {
          logs.push({ level: "timer_error", text: guestErrorText(context, result.error) });
          result.error.dispose?.();
        } else {
          result?.value?.dispose?.();
        }
      } catch (error) {
        logs.push({ level: "timer_error", text: String(error?.message || error) });
      } finally {
        try { fnCopy.dispose(); } catch { /* ignore */ }
        wake();
      }
    }, delay);
    timers.set(id, { timer, fn: fnCopy });
    return context.newNumber(id);
  });

  const clearTimerBridge = makeFunction("__lxClearTimeout", (idHandle) => {
    const id = Math.trunc(context.getNumber(idHandle) || 0);
    const entry = timers.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      try { entry.fn.dispose(); } catch { /* ignore */ }
      timers.delete(id);
    }
    return context.undefined;
  });

  try {
    const setGlobalString = (name, value) => {
      const handle = context.newString(value);
      context.setProp(context.global, name, handle);
      handle.dispose();
    };
    setGlobalString("__lxScriptInfoJson", JSON.stringify({
      name: meta.name,
      description: meta.description,
      version: meta.version,
      author: meta.author,
      homepage: meta.homepage,
      rawScript: script,
    }));

    const preludeResult = context.evalCode(buildPrelude(), "lx-prelude.js");
    if (preludeResult.error) {
      const message = guestErrorText(context, preludeResult.error);
      preludeResult.error.dispose();
      throw new LxHostError("prelude_failed", "LX 宿主预置脚本失败：" + message);
    }
    preludeResult.value.dispose();

    if (options.config && typeof options.config === "object") {
      const configHandle = context.newString(JSON.stringify(options.config));
      context.setProp(context.global, "__lxInitialConfigJson", configHandle);
      configHandle.dispose();
    }

    deadline = Date.now() + limits.initTimeoutMs;
    const scriptResult = context.evalCode(script, filename || "lx-source.js");
    if (scriptResult.error) {
      const message = guestErrorText(context, scriptResult.error);
      scriptResult.error.dispose();
      throw new LxHostError("script_error", "音源脚本加载失败：" + message);
    }
    scriptResult.value.dispose();

    // 等待脚本发出 inited（同步或异步，例如先请求远端配置）
    const initDeadline = deadline;
    const initPump = (async () => {
      for (;;) {
        if (disposed) throw new LxHostError("disposed", "音源宿主已销毁");
        if (initedRaw !== null) return initedRaw;
        if (Date.now() > initDeadline) throw new LxHostError("init_timeout", "音源脚本初始化超时（未发送 inited）");
        const seen = activity;
        drainPendingJobs();
        if (initedRaw !== null) return initedRaw;
        if (activity !== seen || runtime.hasPendingJob()) continue;
        await Promise.race([
          waitForActivity(seen),
          new Promise((resolve) => setTimeout(resolve, 20)),
        ]);
      }
    })();

    const rawInit = await initPump;

    const sources = normalizeInitedSources(rawInit);
    const sourceList = Object.entries(sources);

    const call = async (action, params = {}) => {
      if (disposed) throw new LxHostError("disposed", "音源宿主已销毁");
      activeCalls += 1;
      try {
      const source = String(params.source || "");
      if (!source) throw new LxHostError("invalid_params", "缺少 source");
      const info = params.info && typeof params.info === "object" ? params.info : {};
      requestCount = 0;
      deadline = Date.now() + limits.callTimeoutMs;
      const dispatchResult = context.evalCode("globalThis.__lxDispatch", "lx-dispatch.js");
      if (dispatchResult.error) {
        const message = guestErrorText(context, dispatchResult.error);
        dispatchResult.error.dispose();
        throw new LxHostError("guest_error", message);
      }
      const dispatchFn = dispatchResult.value;
      const sourceHandle = context.newString(source);
      const actionHandle = context.newString(String(action));
      const infoHandle = context.newString(JSON.stringify(info));
      let callResult;
      try {
        callResult = context.callFunction(dispatchFn, context.undefined, [sourceHandle, actionHandle, infoHandle]);
      } finally {
        sourceHandle.dispose();
        actionHandle.dispose();
        infoHandle.dispose();
        dispatchFn.dispose();
      }
      if (callResult.error) {
        const message = guestErrorText(context, callResult.error);
        callResult.error.dispose();
        drainPendingJobs();
        throw new LxHostError("guest_error", message);
      }
      const promiseHandle = callResult.value;
      let settled;
      try {
        settled = await settlePromise(promiseHandle);
      } finally {
        promiseHandle.dispose();
      }
      let dumped;
      try {
        dumped = context.dump(settled.handle);
      } finally {
        if (settled.owned) settled.handle.dispose();
      }
      if (action === "musicUrl") {
        if (typeof dumped !== "string" || dumped.length > 2048 || !/^https?:\/\//i.test(dumped)) {
          throw new LxHostError("invalid_url", "音源返回了无效的播放地址");
        }
      }
      return dumped;
      } finally {
        activeCalls -= 1;
        if (disposed && activeCalls === 0) finalizeDispose();
      }
    };

    const finalizeDispose = () => {
      if (finalized) return;
      finalized = true;
      try {
        for (let index = 0; index < 8 && runtime.hasPendingJob(); index += 1) {
          const result = runtime.executePendingJobs(64);
          result?.dispose?.();
        }
      } catch { /* ignore pending job failures during teardown */ }
      for (const handle of bridgeHandles.reverse()) {
        try { handle.dispose(); } catch { /* ignore */ }
      }
      try { context.dispose(); } catch { /* ignore */ }
      try { runtime.dispose(); } catch { /* ignore */ }
      wake();
    };

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      for (const entry of timers.values()) {
        clearTimeout(entry.timer);
        try { entry.fn.dispose(); } catch { /* ignore */ }
      }
      timers.clear();
      for (const deferred of pendingDeferreds) {
        try { deferred.dispose(); } catch { /* ignore */ }
      }
      pendingDeferreds.clear();
      wake();
      if (activeCalls === 0) finalizeDispose();
    };

    return {
      meta,
      sources,
      sourceList,
      logs,
      requestLog,
      updateAlert,
      get showConfigViewRequest() { return showConfigViewRequest; },
      get showConfigViewHandlerSeen() { return showConfigViewHandlerSeen; },
      call,
      dispose,
    };
  } catch (error) {
    for (const entry of timers.values()) {
      clearTimeout(entry.timer);
      try { entry.fn.dispose(); } catch { /* ignore */ }
    }
    for (const deferred of pendingDeferreds) {
      try { deferred.dispose(); } catch { /* ignore */ }
    }
    pendingDeferreds.clear();
    for (const handle of bridgeHandles.reverse()) {
      try { handle.dispose(); } catch { /* ignore */ }
    }
    try { context.dispose(); } catch { /* ignore */ }
    try { runtime.dispose(); } catch { /* ignore */ }
    throw error;
  }
}

function normalizeInitedSources(rawInit) {
  const rawSources = rawInit && typeof rawInit === "object" && rawInit.sources && typeof rawInit.sources === "object"
    ? rawInit.sources
    : {};
  const result = {};
  for (const [source, value] of Object.entries(rawSources)) {
    if (!LX_PLATFORM_CODES.includes(source)) continue;
    if (Array.isArray(value)) {
      result[source] = {
        id: source,
        name: source,
        type: "music",
        actions: ["musicUrl"],
        qualitys: value.filter((q) => typeof q === "string"),
        defaultQuality: value.includes("128k") ? "128k" : value[0] || "128k",
      };
      continue;
    }
    if (!value || typeof value !== "object" || value.type !== "music") continue;
    const actions = Array.isArray(value.actions)
      ? value.actions.filter((action) => typeof action === "string" && action)
      : ["musicUrl"];
    const qualitys = Array.isArray(value.qualitys)
      ? value.qualitys.filter((quality) => typeof quality === "string" && quality)
      : [];
    result[source] = {
      id: source,
      name: typeof value.name === "string" ? value.name : source,
      type: "music",
      actions,
      qualitys,
      defaultQuality: typeof value.defaultQuality === "string" ? value.defaultQuality : (qualitys[0] || "128k"),
    };
  }
  return result;
}

function buildPrelude() {
  return String.raw`
(() => {
  "use strict";
  const info = JSON.parse(globalThis.__lxScriptInfoJson || "{}");
  delete globalThis.__lxScriptInfoJson;

  const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const B64_LOOKUP = (() => {
    const table = new Int16Array(256).fill(-1);
    for (let i = 0; i < B64_ALPHABET.length; i++) table[B64_ALPHABET.charCodeAt(i)] = i;
    return table;
  })();

  function b64Encode(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
      const b0 = bytes[i] & 0xff;
      const b1 = i + 1 < bytes.length ? bytes[i + 1] & 0xff : 0;
      const b2 = i + 2 < bytes.length ? bytes[i + 2] & 0xff : 0;
      out += B64_ALPHABET[b0 >> 2];
      out += B64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
      out += i + 1 < bytes.length ? B64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : "=";
      out += i + 2 < bytes.length ? B64_ALPHABET[b2 & 63] : "=";
    }
    return out;
  }

  function b64Decode(text) {
    const clean = String(text || "").replace(/[^A-Za-z0-9+/=]/g, "");
    const out = [];
    for (let i = 0; i < clean.length; i += 4) {
      const c0 = B64_LOOKUP[clean.charCodeAt(i)] & 0xff;
      const c1 = B64_LOOKUP[clean.charCodeAt(i + 1)] & 0xff;
      const c2 = clean[i + 2] === "=" ? -1 : B64_LOOKUP[clean.charCodeAt(i + 2)];
      const c3 = clean[i + 3] === "=" ? -1 : B64_LOOKUP[clean.charCodeAt(i + 3)];
      if (c0 < 0 || c1 < 0) continue;
      out.push(((c0 << 2) | (c1 >> 4)) & 0xff);
      if (c2 >= 0) out.push((((c1 & 15) << 4) | (c2 >> 2)) & 0xff);
      if (c2 >= 0 && c3 >= 0) out.push((((c2 & 3) << 6) | c3) & 0xff);
    }
    return new Uint8Array(out);
  }

  function utf8Encode(str) {
    const s = String(str);
    const out = [];
    for (let i = 0; i < s.length; i++) {
      let code = s.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
        const next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
          i++;
        }
      }
      if (code < 0x80) out.push(code);
      else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
      else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
      else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    }
    return new Uint8Array(out);
  }

  function utf8Decode(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length;) {
      const b0 = bytes[i++];
      let code;
      if (b0 < 0x80) code = b0;
      else if ((b0 & 0xe0) === 0xc0) code = ((b0 & 31) << 6) | (bytes[i++] & 63);
      else if ((b0 & 0xf0) === 0xe0) code = ((b0 & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
      else if ((b0 & 0xf8) === 0xf0) {
        code = ((b0 & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
        code -= 0x10000;
        out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 1023));
        continue;
      } else code = 0xfffd;
      out += String.fromCharCode(code);
    }
    return out;
  }

  function hexEncode(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += (bytes[i] & 0xff).toString(16).padStart(2, "0");
    return out;
  }

  function hexDecode(text) {
    const clean = String(text || "").replace(/[^0-9a-fA-F]/g, "");
    const out = new Uint8Array(Math.floor(clean.length / 2));
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return out;
  }

  function latin1Encode(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
    return out;
  }

  function latin1Decode(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i] & 0xff);
    return out;
  }

  function toBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength);
    if (Array.isArray(value)) return new Uint8Array(value);
    return new Uint8Array(0);
  }

  class LXBuffer extends Uint8Array {
    constructor(arg) {
      if (arg instanceof ArrayBuffer) super(arg);
      else if (ArrayBuffer.isView(arg)) super(arg.buffer, arg.byteOffset || 0, arg.byteLength);
      else super(arg || 0);
    }
    toString(encoding) {
      return bufferToString(this, encoding || "utf-8");
    }
  }

  function bufferFrom(input, encoding) {
    const enc = String(encoding || "utf-8").toLowerCase();
    if (typeof input === "string") {
      if (enc === "base64") return new LXBuffer(b64Decode(input));
      if (enc === "hex") return new LXBuffer(hexDecode(input));
      if (enc === "latin1" || enc === "binary") return new LXBuffer(latin1Encode(input));
      return new LXBuffer(utf8Encode(input));
    }
    if (typeof input === "number") return new LXBuffer(new Uint8Array(Math.max(0, Math.trunc(input))));
    if (input === null || input === undefined) return new LXBuffer(0);
    return new LXBuffer(toBytes(input));
  }

  function bufferToString(buf, format) {
    const bytes = toBytes(buf);
    const fmt = String(format || "utf-8").toLowerCase();
    if (fmt === "hex") return hexEncode(bytes);
    if (fmt === "base64") return b64Encode(bytes);
    if (fmt === "latin1" || fmt === "binary") return latin1Decode(bytes);
    return utf8Decode(bytes);
  }

  globalThis.btoa = function (str) { return b64Encode(latin1Encode(String(str))); };
  globalThis.atob = function (str) { return latin1Decode(b64Decode(String(str))); };
  globalThis.escape = function (str) {
    return String(str).replace(/[^A-Za-z0-9@*_+\-./]/g, (ch) => {
      const code = ch.charCodeAt(0);
      return code < 256 ? "%" + code.toString(16).padStart(2, "0").toUpperCase() : "%u" + code.toString(16).padStart(4, "0").toUpperCase();
    });
  };
  globalThis.unescape = function (str) {
    return String(str)
      .replace(/%u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/%([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  };

  function parseUrl(input, base) {
    let raw = String(input || "").trim();
    if (base && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
      const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)\/\/([^\/?#]*)([^?#]*)/.exec(String(base));
      if (m) {
        if (raw.startsWith("//")) raw = m[1] + raw;
        else if (raw.startsWith("/")) raw = m[1] + "//" + m[2] + raw;
        else raw = m[1] + "//" + m[2] + m[3].replace(/[^\/]*$/, "") + raw;
      }
    }
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)\/\/([^\/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(raw);
    if (!m) {
      return { href: raw, protocol: "", host: "", hostname: "", origin: "", pathname: raw, search: "", hash: "", searchParams: new URLSearchParams("") };
    }
    const protocol = m[1].toLowerCase();
    const host = m[2];
    const hostname = host.replace(/:\d+$/, "").toLowerCase();
    const pathname = m[3] || "/";
    const search = m[4] || "";
    const hash = m[5] || "";
    return { href: raw, protocol, host, hostname, origin: protocol + "//" + host, pathname, search, hash };
  }
  class LXURL {
    constructor(input, base) { Object.assign(this, parseUrl(input, base)); }
    toString() { return this.href; }
  }
  globalThis.URL = LXURL;
  globalThis.URLSearchParams = class URLSearchParams {
    constructor(init) {
      this._entries = [];
      if (typeof init === "string") {
        for (const pair of init.replace(/^\?/, "").split("&")) {
          if (!pair) continue;
          const idx = pair.indexOf("=");
          const key = idx >= 0 ? pair.slice(0, idx) : pair;
          const value = idx >= 0 ? pair.slice(idx + 1) : "";
          this._entries.push([decodeURIComponent(key.replace(/\+/g, " ")), decodeURIComponent(value.replace(/\+/g, " "))]);
        }
      } else if (init && typeof init === "object") {
        for (const [key, value] of Object.entries(init)) this._entries.push([String(key), String(value)]);
      }
    }
    append(key, value) { this._entries.push([String(key), String(value)]); }
    set(key, value) {
      const next = this._entries.filter(([k]) => k !== String(key));
      next.push([String(key), String(value)]);
      this._entries = next;
    }
    get(key) { const found = this._entries.find(([k]) => k === String(key)); return found ? found[1] : null; }
    has(key) { return this._entries.some(([k]) => k === String(key)); }
    toString() { return this._entries.map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&"); }
  };

  function safeStringify(value) {
    try {
      if (typeof value === "string") return value;
      if (value instanceof Error) return value.message || String(value);
      return JSON.stringify(value);
    } catch (error) {
      return String(value);
    }
  }
  const log = (level) => (...args) => {
    try { globalThis.__lxLog(level, args.map(safeStringify).join(" ")); } catch (error) { /* ignore */ }
  };
  globalThis.console = {
    log: log("log"), info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug"),
    trace: log("trace"), table: log("table"), dir: log("dir"),
    group: log("group"), groupCollapsed: log("group"), groupEnd: () => {},
  };

  globalThis.setTimeout = function (fn, ms) {
    const callable = typeof fn === "function" ? fn : function () {};
    return globalThis.__lxSetTimeout(callable, Number(ms) || 0);
  };
  globalThis.clearTimeout = function (id) { globalThis.__lxClearTimeout(Number(id) || 0); };

  const EVENT_NAMES = Object.freeze({
    request: "request",
    inited: "inited",
    updateAlert: "updateAlert",
    showConfigView: "showConfigView",
  });
  let requestHandler = null;
  let showConfigViewHandler = null;

  const utils = {
    crypto: {
      md5(str) { return globalThis.__lxMd5(String(str)); },
      randomBytes(size) { return new LXBuffer(b64Decode(globalThis.__lxRandomBytes(Number(size) || 0))); },
      aesEncrypt(data, mode, key, iv) {
        const bytes = typeof data === "string" ? utf8Encode(data) : toBytes(data);
        const b64 = globalThis.__lxAesEncrypt(b64Encode(bytes), String(mode), String(key), iv === undefined || iv === null ? "" : String(iv));
        return new LXBuffer(b64Decode(b64));
      },
      rsaEncrypt(buffer, key) {
        const b64 = globalThis.__lxRsaEncrypt(b64Encode(toBytes(buffer)), String(key));
        return new LXBuffer(b64Decode(b64));
      },
    },
    buffer: {
      from: bufferFrom,
      bufToString: bufferToString,
    },
    zlib: {
      inflate(buf) {
        return Promise.resolve(new LXBuffer(b64Decode(globalThis.__lxZlib("inflate", b64Encode(toBytes(buf))))));
      },
      deflate(data) {
        const bytes = typeof data === "string" ? utf8Encode(data) : toBytes(data);
        return Promise.resolve(new LXBuffer(b64Decode(globalThis.__lxZlib("deflate", b64Encode(bytes)))));
      },
    },
  };

  const lx = {
    version: "2.0.0",
    env: "desktop",
    currentScriptInfo: info,
    EVENT_NAMES,
    on(eventName, handler) {
      if (eventName === EVENT_NAMES.request) {
        requestHandler = handler;
        return Promise.resolve();
      }
      if (eventName === EVENT_NAMES.showConfigView) {
        showConfigViewHandler = handler;
        try { globalThis.__lxNoteConfigView(); } catch (error) { /* ignore */ }
        return Promise.resolve();
      }
      return Promise.reject(new Error("The event is not supported: " + eventName));
    },
    send(eventName, data) {
      let json;
      try { json = JSON.stringify(data === undefined ? null : data); } catch (error) { return Promise.reject(error); }
      const ok = globalThis.__lxSend(String(eventName), json);
      if (ok === true) return Promise.resolve();
      return Promise.reject(new Error(typeof ok === "string" ? ok : "The event is not supported: " + eventName));
    },
    request(url, options, callback) {
      if (typeof options === "function") { callback = options; options = {}; }
      let cancelled = false;
      let optionsJson = "{}";
      try { optionsJson = JSON.stringify(options && typeof options === "object" ? options : {}); } catch (error) { optionsJson = "{}"; }
      globalThis.__lxRequest(String(url), optionsJson).then(
        (resultJson) => {
          if (cancelled) return;
          let result;
          try { result = JSON.parse(resultJson); } catch (error) { result = { ok: false, error: "invalid host response" }; }
          if (typeof callback !== "function") return;
          if (result && result.ok) callback.call(null, null, result.response, result.response.body);
          else callback.call(null, new Error((result && result.error) || "request failed"), null, null);
        },
        (error) => {
          if (cancelled) return;
          if (typeof callback === "function") callback.call(null, error instanceof Error ? error : new Error(String(error)), null, null);
        }
      );
      return function cancel() { cancelled = true; };
    },
    utils,
  };

  globalThis.__lxDispatch = function (source, action, infoJson) {
    if (typeof requestHandler !== "function") return Promise.reject(new Error("Request event is not defined"));
    let info;
    try { info = infoJson ? JSON.parse(infoJson) : {}; } catch (error) { return Promise.reject(error); }
    return Promise.resolve().then(() => requestHandler({ source, action, info }));
  };
  globalThis.__lxShowConfigView = function () {
    if (typeof showConfigViewHandler !== "function") return Promise.reject(new Error("showConfigView event is not defined"));
    return Promise.resolve().then(() => showConfigViewHandler());
  };

  globalThis.lx = lx;
  globalThis.window = globalThis;
  globalThis.self = globalThis;
  globalThis.global = globalThis;
})();
`;
}
