/**
 * MyTV 0.15.1 MusicFree 插件 QuickJS 主机。
 *
 * 在一个隔离的 QuickJS 运行时中提供最小 CommonJS + axios / Buffer / process
 * 兼容层，只通过宿主桥发起受控 HTTP 请求。第三方插件只在运行时目录加载，
 * 不入库、不进入 Pages 构建产物。
 */

import quickJsVariant from "@jitl/quickjs-singlefile-browser-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  LX_LIMITS,
  LxHostError,
  fetchWithValidatedRedirects,
  isHostAllowed,
} from "./lx-host.mjs";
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

export const MUSICFREE_HOST_VERSION = "1.0.0";
export const MUSICFREE_ACTIONS = Object.freeze([
  "search",
  "getMediaSource",
  "getLyric",
  "getCover",
  "getAlbumInfo",
  "getArtistWorks",
  "getMusicSheetInfo",
  "getPlaylistInfo",
  "getTopLists",
  "getTopListDetail",
  "getRecommendSheetTags",
  "getRecommendSheetsByTag",
  "getHotSearch",
]);

const MUSICFREE_SEARCH_TYPE_ALIASES = Object.freeze({ playlist: "sheet" });

function normalizeCapabilityToken(raw) {
  if (typeof raw !== "string") return "";
  const value = raw.trim().toLowerCase();
  if (!value || value.length > 32) return "";
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(value)) return "";
  return value;
}

function normalizeCapabilityList(raw, options = {}) {
  const source = typeof raw === "string" ? [raw] : (Array.isArray(raw) ? raw : []);
  const aliases = options.aliases && typeof options.aliases === "object" ? options.aliases : null;
  const maxItems = Number.isInteger(options.maxItems) && options.maxItems > 0 ? options.maxItems : 16;
  const out = [];
  const seen = new Set();
  for (const item of source) {
    let value = normalizeCapabilityToken(item);
    if (!value) continue;
    if (aliases && typeof aliases[value] === "string") value = aliases[value];
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= maxItems) break;
  }
  return out;
}

export const MUSICFREE_LIMITS = Object.freeze({
  ...LX_LIMITS,
  maxMediaUrlChars: 8_192,
  maxHeaders: 24,
  maxHeaderChars: 2_048,
});

export class MusicFreeHostError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MusicFreeHostError";
    this.code = code;
  }
}

let quickJsModulePromise = null;

function loadQuickJs() {
  quickJsModulePromise ??= newQuickJSWASMModuleFromVariant(quickJsVariant);
  return quickJsModulePromise;
}

export function parseMusicFreeScriptMeta(script, filename = "") {
  const source = String(script || "");
  const header = /^\/\*!?[\s\S]*?\*\//.exec(source)?.[0] || "";
  const read = (key) => {
    const match = new RegExp("\\*\\s*@" + key + "\\s+(.+)").exec(header);
    return match ? match[1].trim() : "";
  };
  return {
    name: read("name") || filename || "未命名 MusicFree 插件",
    version: read("version"),
    author: read("author"),
    homepage: read("homepage"),
    filename,
    platform: "",
    bytes: Buffer.byteLength(source, "utf8"),
    sha256: createHash("sha256").update(source).digest("hex"),
  };
}

function normalizeCharsetLabel(raw) {
  const value = String(raw || "").trim().toLowerCase().replace(/^["']|["']$/g, "");
  if (!value || !/^[a-z0-9._-]{1,32}$/.test(value)) return "";
  if (value === "utf8" || value === "utf-8") return "utf-8";
  if (value === "utf16le" || value === "utf-16le" || value === "ucs2" || value === "ucs-2") return "utf-16le";
  if (value === "utf16be" || value === "utf-16be") return "utf-16be";
  if (value === "gb2312" || value === "gbk" || value === "x-gbk" || value === "gb_2312" || value === "gb18030") return "gb18030";
  if (value === "big5" || value === "big5-hkscs") return "big5";
  try {
    return new TextDecoder(value).encoding;
  } catch {
    return "";
  }
}

function looksProbablyTextBytes(bytes) {
  const sample = bytes.subarray(0, Math.min(bytes.length, 1024));
  if (!sample.length) return true;
  let controls = 0;
  for (const byte of sample) {
    if (byte === 0) return false;
    if ((byte < 0x09) || (byte > 0x0d && byte < 0x20)) controls += 1;
  }
  return controls <= Math.max(2, sample.length * 0.02);
}

function decodeResponseText(bytes, contentType = "") {
  const buf = Buffer.from(bytes);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(buf.subarray(3));
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(buf.subarray(2));
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(buf.subarray(2));
  }
  const charset = /charset\s*=\s*["']?([^;\s"']+)/i.exec(String(contentType || ""))?.[1] || "";
  const declared = normalizeCharsetLabel(charset);
  if (declared) {
    try {
      return new TextDecoder(declared, { fatal: true }).decode(buf);
    } catch {
      return buf.toString("latin1");
    }
  }
  if (!looksProbablyTextBytes(buf)) return buf.toString("latin1");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    // Legacy Chinese lyric APIs frequently omit charset and return GBK.
  }
  if (looksProbablyTextBytes(buf)) {
    try {
      return new TextDecoder("gb18030", { fatal: true }).decode(buf);
    } catch {
      // Fall through to byte-preserving latin1 for binary payloads.
    }
  }
  return buf.toString("latin1");
}

export function validateMediaUrl(rawUrl, allowHosts) {
  const url = String(rawUrl || "");
  if (!url || url.length > MUSICFREE_LIMITS.maxMediaUrlChars) {
    throw new MusicFreeHostError("invalid_url", "插件返回了无效的播放地址");
  }
  let target;
  try {
    target = new URL(url);
  } catch {
    throw new MusicFreeHostError("invalid_url", "插件返回了无效的播放地址");
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    throw new MusicFreeHostError("unsupported_protocol", "播放地址仅允许 http/https");
  }
  if (target.username || target.password) {
    throw new MusicFreeHostError("invalid_url", "播放地址不能包含用户凭据");
  }
  if (!isHostAllowed(target.hostname, allowHosts)) {
    throw new MusicFreeHostError("host_not_allowed", "播放域名不在白名单：" + target.hostname);
  }
  return target;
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
  } else if (raw && typeof raw === "object") {
    options = raw;
  }
  const headers = {};
  if (options.headers && typeof options.headers === "object") {
    for (const [key, value] of Object.entries(options.headers)) {
      if (value === undefined || value === null) continue;
      headers[String(key)] = String(value);
    }
  }
  let body;
  if (options.bodyBase64 !== undefined && options.bodyBase64 !== null) {
    body = Buffer.from(String(options.bodyBase64), "base64");
  } else if (typeof options.body === "string") {
    body = options.body;
  } else if (options.body !== undefined && options.body !== null) {
    body = JSON.stringify(options.body);
    if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }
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
      throw new MusicFreeHostError("response_too_large", "上游响应超过大小上限");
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
      throw new MusicFreeHostError("response_too_large", "上游响应超过大小上限");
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

function guestErrorInfo(context, handle) {
  if (!handle) return { message: "MusicFree 插件执行错误", code: "" };
  try {
    const dumped = context.dump(handle);
    const code = dumped && typeof dumped === "object" && typeof dumped.code === "string" ? dumped.code : "";
    if (dumped instanceof Error) return { message: dumped.message || String(dumped), code };
    if (dumped && typeof dumped === "object") {
      if (typeof dumped.message === "string" && dumped.message) return { message: dumped.message, code };
      if (typeof dumped.stack === "string" && dumped.stack) return { message: dumped.stack.split("\n")[0], code };
    }
    if (typeof dumped === "string" && dumped) return { message: dumped, code };
    return { message: JSON.stringify(dumped) || "MusicFree 插件执行错误", code };
  } catch {
    return { message: "MusicFree 插件执行错误", code: "" };
  }
}

function guestErrorText(context, handle) {
  return guestErrorInfo(context, handle).message;
}

function normalizeHeaders(rawHeaders) {
  const result = {};
  if (!rawHeaders || typeof rawHeaders !== "object") return result;
  let count = 0;
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (count >= MUSICFREE_LIMITS.maxHeaders) break;
    if (value === undefined || value === null) continue;
    const headerName = String(key || "").trim();
    if (!headerName || /[\r\n:]/.test(headerName)) continue;
    const text = String(value);
    if (text.length > MUSICFREE_LIMITS.maxHeaderChars) continue;
    if (/[\r\n]/.test(text)) continue;
    result[headerName] = text;
    count += 1;
  }
  return result;
}

function normalizeMediaSource(raw) {
  if (typeof raw === "string") {
    return { url: raw, headers: {}, kind: /\.m3u8(?:$|[?#])/i.test(raw) ? "hls" : "progressive" };
  }
  if (!raw || typeof raw !== "object") {
    throw new MusicFreeHostError("invalid_url", "插件未返回有效的播放地址");
  }
  let rawUrl = raw.url ?? raw.src ?? raw.playUrl;
  if (!rawUrl && raw.data && typeof raw.data === "object") rawUrl = raw.data.url;
  if (typeof rawUrl !== "string" || !rawUrl) {
    throw new MusicFreeHostError("invalid_url", "插件未返回有效的播放地址");
  }
  const headers = normalizeHeaders(raw.headers);
  const lowerType = String(raw.type || raw.kind || raw.sourceType || raw.format || "").toLowerCase();
  const hlsHint = raw.isHls === true
    || /(?:^|\/)(?:hls|m3u8)$/i.test(lowerType)
    || /mpegurl|m3u8/i.test(lowerType);
  let kind = hlsHint || /\.m3u8(?:$|[?#])/i.test(rawUrl) ? "hls" : "progressive";
  return { url: rawUrl, headers, kind };
}

export async function createMusicFreeHost(options = {}) {
  let script = String(options.script || "");
  if (script.charCodeAt(0) === 0xfeff) script = script.slice(1);
  if (script.startsWith("#!")) script = script.replace(/^#![^\n]*\n?/, "");
  const filename = String(options.filename || "");
  const limits = { ...MUSICFREE_LIMITS, ...(options.limits || {}) };
  if (Buffer.byteLength(script, "utf8") > limits.scriptBytes) {
    throw new MusicFreeHostError("script_too_large", "插件脚本体超过大小上限");
  }
  const meta = { ...parseMusicFreeScriptMeta(script, filename), ...(options.meta || {}) };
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
    throw new MusicFreeHostError("fetch_unavailable", "宿主缺少 fetch 实现");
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
  const pendingDeferreds = new Set();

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
        throw new MusicFreeHostError("timeout", "插件脚本执行超时");
      }
      const result = runtime.executePendingJobs(64);
      if (result && typeof result === "object" && "error" in result && result.error) {
        const message = guestErrorText(context, result.error);
        try { result.error.dispose?.(); } catch { /* ignore */ }
        throw new MusicFreeHostError("guest_error", message);
      }
      try { result?.dispose?.(); } catch { /* ignore */ }
    }
  };

  const checkDeadline = () => {
    if (disposed) throw new MusicFreeHostError("disposed", "插件宿主已销毁");
    if (Date.now() > deadline) throw new MusicFreeHostError("timeout", "插件脚本执行超时");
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
        const info = guestErrorInfo(context, state.error);
        try { state.error?.dispose?.(); } catch { /* ignore */ }
        throw new MusicFreeHostError(info.code || "guest_error", info.message);
      }
      const seen = activity;
      drainPendingJobs();
      checkDeadline();
      const after = context.getPromiseState(promiseHandle);
      if (after.type === "fulfilled") {
        return { handle: after.value, owned: !after.notAPromise };
      }
      if (after.type === "rejected") {
        const info = guestErrorInfo(context, after.error);
        try { after.error?.dispose?.(); } catch { /* ignore */ }
        throw new MusicFreeHostError(info.code || "guest_error", info.message);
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
      throw new MusicFreeHostError("request_budget_exceeded", "插件单次调用请求次数超限");
    }
    requestCount += 1;
    try {
      try {
        target = new URL(String(rawUrl));
      } catch {
        throw new MusicFreeHostError("invalid_url", "无效的请求地址");
      }
      if (target.protocol !== "https:" && target.protocol !== "http:") {
        throw new MusicFreeHostError("unsupported_protocol", "仅允许 http/https 请求");
      }
      if (target.username || target.password) {
        throw new MusicFreeHostError("invalid_url", "请求地址不能包含用户凭据");
      }
      if (!isHostAllowed(target.hostname, allowHosts)) {
        throw new MusicFreeHostError("host_not_allowed", "请求域名不在白名单：" + target.hostname);
      }
    } catch (error) {
      observation.blocked += 1;
      observation.blockedKind = classifyEgressKind({ url: rawUrl });
      flush(rawUrl);
      throw error;
    }
    const requestOptions = normalizeRequestOptions(rawOptions);
    const timeoutMs = Math.min(
      limits.requestTimeoutMs,
      Math.max(100, Number.isFinite(requestOptions.timeout) ? requestOptions.timeout : limits.requestTimeoutMs),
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
      const contentType = response.headers.get("content-type") || "";
      const raw = decodeResponseText(bytes, contentType);
      let body = raw;
      if (raw.trim() || /json/i.test(contentType)) {
        try { body = JSON.parse(raw); } catch { /* keep text */ }
      }
      const headers = {};
      response.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
      requestLog.push({
        host: target.hostname,
        path: target.pathname,
        method: requestOptions.method,
        status: response.status,
        bytes: bytes.byteLength,
        ms: Date.now() - startedAt,
      });
      return {
        statusCode: response.status,
        status: response.status,
        statusMessage: response.statusText || "",
        headers,
        bytes: bytes.byteLength,
        raw,
        body,
        rawBase64: Buffer.from(bytes).toString("base64"),
      };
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
      if (error instanceof MusicFreeHostError) throw error;
      if (error instanceof LxHostError) throw new MusicFreeHostError(error.code, error.message);
      if (error?.name === "AbortError") throw new MusicFreeHostError("request_timeout", "请求超时");
      throw new MusicFreeHostError("request_failed", String(error?.message || error));
    } finally {
      clearTimeout(timer);
      flush();
    }
  };

  const bridgeHandles = [];
  const makeFunction = (name, impl) => {
    const fn = context.newFunction(name, impl);
    context.setProp(context.global, name, fn);
    bridgeHandles.push(fn);
    return fn;
  };

  const axiosBridge = makeFunction("__mfAxiosRequest", (configHandle) => {
    const deferred = context.newPromise();
    pendingDeferreds.add(deferred);
    let config;
    try {
      config = JSON.parse(context.getString(configHandle) || "{}");
    } catch {
      config = {};
    }
    void Promise.resolve().then(async () => {
      let payload;
      try {
        const response = await hostFetch(config.url, config);
        payload = JSON.stringify({
          ok: true,
          status: response.status,
          statusText: response.statusMessage,
          headers: response.headers,
          data: response.body,
          rawBase64: response.rawBase64,
        });
      } catch (error) {
        payload = JSON.stringify({
          ok: false,
          status: Number(error?.status) || 0,
          code: String(error?.code || "request_failed"),
          error: String(error?.message || error),
        });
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

  const logBridge = makeFunction("__mfLog", (levelHandle, textHandle) => {
    if (logs.length < limits.maxLogs) {
      logs.push({
        level: context.getString(levelHandle).slice(0, 16),
        text: context.getString(textHandle).slice(0, limits.maxLogChars),
      });
    }
    return context.undefined;
  });

  const textDecodeBridge = makeFunction("__mfTextDecode", (base64Handle, encodingHandle) => {
    let text = "";
    try {
      const base64Text = context.getString(base64Handle) || "";
      const requested = context.getString(encodingHandle) || "utf-8";
      const encoding = normalizeCharsetLabel(requested) || "utf-8";
      const bytes = Buffer.from(base64Text, "base64");
      if (bytes.length && bytes.length <= limits.maxResponseBytes) {
        try { text = new TextDecoder(encoding).decode(bytes); }
        catch { text = Buffer.from(bytes).toString("utf8"); }
      }
    } catch {
      text = "";
    }
    return context.newString(text);
  });

  const timerBridge = makeFunction("__mfSetTimeout", (fnHandle, msHandle, repeatHandle) => {
    const delay = Math.max(0, Math.min(limits.maxTimerMs, Math.trunc(context.getNumber(msHandle) || 0)));
    const repeat = context.getNumber(repeatHandle) === 1;
    const id = ++timerSequence;
    const fnCopy = fnHandle.dup();
    const run = () => {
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
        if (!repeat) {
          timers.delete(id);
          try { fnCopy.dispose(); } catch { /* ignore */ }
        }
        wake();
      }
    };
    const timer = repeat ? setInterval(run, Math.max(1, delay)) : setTimeout(run, delay);
    timers.set(id, { timer, fn: fnCopy, repeat });
    return context.newNumber(id);
  });

  const clearTimerBridge = makeFunction("__mfClearTimeout", (idHandle) => {
    const id = Math.trunc(context.getNumber(idHandle) || 0);
    const entry = timers.get(id);
    if (entry) {
      if (entry.repeat) clearInterval(entry.timer);
      else clearTimeout(entry.timer);
      try { entry.fn.dispose(); } catch { /* ignore */ }
      timers.delete(id);
    }
    return context.undefined;
  });

  const clearPendingWork = () => {
    for (const entry of timers.values()) {
      if (entry.repeat) clearInterval(entry.timer);
      else clearTimeout(entry.timer);
      try { entry.fn.dispose(); } catch { /* ignore */ }
    }
    timers.clear();
    for (const deferred of pendingDeferreds) {
      try { deferred.dispose(); } catch { /* ignore */ }
    }
    pendingDeferreds.clear();
  };

  const cleanup = () => {
    clearPendingWork();
    for (const handle of bridgeHandles.reverse()) {
      try { handle.dispose(); } catch { /* ignore */ }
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
    cleanup();
    try { context.dispose(); } catch { /* ignore */ }
    try { runtime.dispose(); } catch { /* ignore */ }
    wake();
  };

  try {
    const setGlobalString = (name, value) => {
      const handle = context.newString(value);
      context.setProp(context.global, name, handle);
      handle.dispose();
    };
    setGlobalString("__mfScriptInfoJson", JSON.stringify({
      name: meta.name,
      version: meta.version,
      author: meta.author,
      homepage: meta.homepage,
      filename,
      rawScript: script,
    }));
    setGlobalString("__mfConfigJson", JSON.stringify(options.config && typeof options.config === "object" ? options.config : {}));
    setGlobalString("__mfFilename", filename || "musicfree-plugin.js");
    setGlobalString("__mfDirname", "/plugins");

    const preludeResult = context.evalCode(buildPrelude(), "musicfree-prelude.js");
    if (preludeResult.error) {
      const message = guestErrorText(context, preludeResult.error);
      preludeResult.error.dispose();
      throw new MusicFreeHostError("prelude_failed", "MusicFree 宿主预置脚本失败：" + message);
    }
    preludeResult.value.dispose();

    deadline = Date.now() + limits.initTimeoutMs;
    const wrappedScript = `${script}\n;\n(() => {\n  const __mfResolvedModule = (typeof module !== "undefined") ? module : globalThis.__mfInitialModule;\n  globalThis.__mfModule = __mfResolvedModule;\n  globalThis.__mfExports = __mfResolvedModule && __mfResolvedModule.exports;\n})();\n`;
    const scriptResult = context.evalCode(wrappedScript, filename || "musicfree-plugin.js");
    if (scriptResult.error) {
      const info = guestErrorInfo(context, scriptResult.error);
      scriptResult.error.dispose();
      if (disposed) throw new MusicFreeHostError("disposed", "插件宿主已销毁");
      if (Date.now() > deadline || /interrupted/i.test(info.message)) {
        throw new MusicFreeHostError("timeout", "插件脚本加载超时");
      }
      throw new MusicFreeHostError(info.code || "script_error", "插件脚本加载失败：" + info.message);
    }
    scriptResult.value.dispose();

    const metaResult = context.evalCode(`(() => {
      const exported = globalThis.__mfExports;
      if (!exported || (typeof exported !== "object" && typeof exported !== "function")) {
        return JSON.stringify({ valid: false, actions: [] });
      }
      const toStringList = (value) => {
        const source = Array.isArray(value) ? value : (typeof value === "string" ? [value] : []);
        const out = [];
        for (const item of source) {
          if (typeof item !== "string") continue;
          const text = item.trim();
          if (text) out.push(text);
        }
        return out;
      };
      const actions = ${JSON.stringify(MUSICFREE_ACTIONS)}.filter((key) => typeof exported[key] === "function");
      const qualitySource = exported.supportedQualities !== undefined
        ? exported.supportedQualities
        : (exported.supportedQuality !== undefined
          ? exported.supportedQuality
          : (exported.supportedQualitys !== undefined
            ? exported.supportedQualitys
            : (exported.qualities !== undefined ? exported.qualities : exported.qualitys)));
      return JSON.stringify({
        valid: true,
        name: typeof exported.name === "string" ? exported.name : "",
        platform: typeof exported.platform === "string" ? exported.platform : "",
        version: typeof exported.version === "string" ? exported.version : "",
        author: typeof exported.author === "string" ? exported.author : "",
        supportedSearchType: toStringList(exported.supportedSearchType),
        supportedQualities: toStringList(qualitySource),
        defaultSearchType: typeof exported.defaultSearchType === "string" ? exported.defaultSearchType : "",
        actions,
      });
    })()`, "musicfree-meta.js");
    if (metaResult.error) {
      const message = guestErrorText(context, metaResult.error);
      metaResult.error.dispose();
      throw new MusicFreeHostError("script_error", "读取插件导出失败：" + message);
    }
    const descriptorRaw = context.dump(metaResult.value);
    metaResult.value.dispose();
    let descriptor;
    try { descriptor = JSON.parse(String(descriptorRaw || "{}")); } catch { descriptor = { valid: false, actions: [] }; }
    if (!descriptor.valid) {
      throw new MusicFreeHostError("script_error", "插件未导出有效的 module.exports");
    }
    if (descriptor.name) meta.name = descriptor.name;
    if (descriptor.platform) meta.platform = descriptor.platform;
    if (descriptor.version) meta.version = descriptor.version;
    if (descriptor.author) meta.author = descriptor.author;
    const actions = Array.isArray(descriptor.actions)
      ? descriptor.actions.filter((action) => MUSICFREE_ACTIONS.includes(action))
      : [];
    const supportedSearchType = normalizeCapabilityList(descriptor.supportedSearchType, {
      aliases: MUSICFREE_SEARCH_TYPE_ALIASES,
    });
    const supportedQualities = normalizeCapabilityList(descriptor.supportedQualities);
    const defaultSearchTypeToken = normalizeCapabilityToken(descriptor.defaultSearchType);
    const defaultSearchType = defaultSearchTypeToken
      ? (MUSICFREE_SEARCH_TYPE_ALIASES[defaultSearchTypeToken] || defaultSearchTypeToken)
      : "";
    meta.actions = actions.slice();
    meta.supportedSearchType = supportedSearchType.slice();
    meta.supportedQualities = supportedQualities.slice();
    if (defaultSearchType) meta.defaultSearchType = defaultSearchType;
    else delete meta.defaultSearchType;

    const call = async (action, args = []) => {
      if (disposed) throw new MusicFreeHostError("disposed", "插件宿主已销毁");
      activeCalls += 1;
      try {
      const actionName = String(action || "");
      if (!/^[A-Za-z_$][\w$]*$/.test(actionName)) {
        throw new MusicFreeHostError("invalid_action", "无效的插件动作");
      }
      if (!Array.isArray(args)) throw new MusicFreeHostError("invalid_params", "插件动作参数必须是数组");
      requestCount = 0;
      deadline = Date.now() + limits.callTimeoutMs;
      const invokeResult = context.evalCode("globalThis.__mfInvoke", "musicfree-invoke.js");
      if (invokeResult.error) {
        const message = guestErrorText(context, invokeResult.error);
        invokeResult.error.dispose();
        throw new MusicFreeHostError("guest_error", message);
      }
      const invokeFn = invokeResult.value;
      const actionHandle = context.newString(actionName);
      const argsHandle = context.newString(JSON.stringify(args));
      let callResult;
      try {
        callResult = context.callFunction(invokeFn, context.undefined, [actionHandle, argsHandle]);
      } finally {
        actionHandle.dispose();
        argsHandle.dispose();
        invokeFn.dispose();
      }
      if (callResult.error) {
        const info = guestErrorInfo(context, callResult.error);
        callResult.error.dispose();
        drainPendingJobs();
        if (Date.now() > deadline) throw new MusicFreeHostError("timeout", "插件脚本执行超时");
        throw new MusicFreeHostError(info.code || "guest_error", info.message);
      }
      const promiseHandle = callResult.value;
      let settled;
      try {
        settled = await settlePromise(promiseHandle);
      } finally {
        promiseHandle.dispose();
      }
      let prepared = null;
      if (actionName === "getLyric") {
        const helperResult = context.evalCode("globalThis.__mfPrepareLyricResult", "musicfree-lyric-transport.js");
        if (helperResult.error) {
          const message = guestErrorText(context, helperResult.error);
          helperResult.error.dispose();
          if (settled.owned) settled.handle.dispose();
          throw new MusicFreeHostError("guest_error", message);
        }
        const helper = helperResult.value;
        const preparedResult = context.callFunction(helper, context.undefined, [settled.handle]);
        helper.dispose();
        if (preparedResult.error) {
          const info = guestErrorInfo(context, preparedResult.error);
          preparedResult.error.dispose();
          if (settled.owned) settled.handle.dispose();
          throw new MusicFreeHostError(info.code || "guest_error", info.message);
        }
        prepared = preparedResult.value;
      }
      let dumped;
      try {
        dumped = context.dump(prepared || settled.handle);
      } finally {
        if (prepared) {
          try { prepared.dispose(); } catch { /* ignore */ }
        }
        if (settled.owned) settled.handle.dispose();
      }
      if (actionName === "getMediaSource") {
        const source = normalizeMediaSource(dumped);
        validateMediaUrl(source.url, allowHosts);
        return source;
      }
      return dumped;
      } finally {
        activeCalls -= 1;
        if (disposed && activeCalls === 0) finalizeDispose();
      }
    };

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      clearPendingWork();
      wake();
      if (activeCalls === 0) finalizeDispose();
    };

    return {
      meta,
      name: meta.name,
      platform: meta.platform || "",
      version: meta.version || "",
      actions,
      supportedSearchType: supportedSearchType.slice(),
      supportedQualities: supportedQualities.slice(),
      defaultSearchType,
      has(action) {
        return actions.includes(String(action || ""));
      },
      logs,
      requestLog,
      call,
      dispose,
      get disposed() { return disposed; },
    };
  } catch (error) {
    cleanup();
    try { context.dispose(); } catch { /* ignore */ }
    try { runtime.dispose(); } catch { /* ignore */ }
    throw error;
  }
}

function buildPrelude() {
  return String.raw`
(() => {
  "use strict";
  const info = JSON.parse(globalThis.__mfScriptInfoJson || "{}");
  delete globalThis.__mfScriptInfoJson;
  const initialConfig = JSON.parse(globalThis.__mfConfigJson || "{}");
  delete globalThis.__mfConfigJson;
  const filename = globalThis.__mfFilename || "musicfree-plugin.js";
  const dirname = globalThis.__mfDirname || "/plugins";
  delete globalThis.__mfFilename;
  delete globalThis.__mfDirname;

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
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
        continue;
      }
      let needed = 0;
      let minimum = 0;
      let code = 0;
      if ((b0 & 0xe0) === 0xc0) { needed = 1; minimum = 0x80; code = b0 & 31; }
      else if ((b0 & 0xf0) === 0xe0) { needed = 2; minimum = 0x800; code = b0 & 15; }
      else if ((b0 & 0xf8) === 0xf0) { needed = 3; minimum = 0x10000; code = b0 & 7; }
      else { out += "\ufffd"; continue; }
      let valid = i + needed <= bytes.length;
      for (let j = 0; j < needed && valid; j++) {
        const next = bytes[i + j];
        if ((next & 0xc0) !== 0x80) { valid = false; break; }
        code = (code << 6) | (next & 63);
      }
      if (!valid || code < minimum || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        out += "\ufffd";
        continue;
      }
      i += needed;
      if (code < 0x10000) out += String.fromCharCode(code);
      else {
        const scalar = code - 0x10000;
        out += String.fromCharCode(0xd800 + (scalar >> 10), 0xdc00 + (scalar & 1023));
      }
    }
    return out;
  }

  function utf16leEncode(str) {
    const text = String(str);
    const out = new Uint8Array(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      out[i * 2] = code & 0xff;
      out[i * 2 + 1] = code >> 8;
    }
    return out;
  }

  function utf16leDecode(bytes) {
    let out = "";
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] & 0xff) | ((bytes[i + 1] & 0xff) << 8));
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

  class MFBuffer extends Uint8Array {
    constructor(arg) {
      if (arg instanceof ArrayBuffer) super(arg);
      else if (ArrayBuffer.isView(arg)) super(arg.buffer, arg.byteOffset || 0, arg.byteLength);
      else super(arg || 0);
    }
    toString(encoding) { return bufferToString(this, encoding || "utf-8"); }
    equals(other) {
      const bytes = toBytes(other);
      if (bytes.length !== this.length) return false;
      for (let i = 0; i < bytes.length; i++) if (bytes[i] !== this[i]) return false;
      return true;
    }
  }

  function bufferFrom(input, encoding) {
    const enc = String(encoding || "utf-8").toLowerCase();
    if (typeof input === "string") {
      if (enc === "base64" || enc === "base64url") {
        let text = input;
        if (enc === "base64url") text = text.replace(/-/g, "+").replace(/_/g, "/");
        return new MFBuffer(b64Decode(text));
      }
      if (enc === "hex") return new MFBuffer(hexDecode(input));
      if (enc === "latin1" || enc === "binary") return new MFBuffer(latin1Encode(input));
      if (enc === "utf16le" || enc === "utf-16le" || enc === "ucs2" || enc === "ucs-2") return new MFBuffer(utf16leEncode(input));
      return new MFBuffer(utf8Encode(input));
    }
    if (typeof input === "number") return new MFBuffer(new Uint8Array(Math.max(0, Math.trunc(input))));
    if (input === null || input === undefined) return new MFBuffer(0);
    return new MFBuffer(toBytes(input));
  }

  function bufferConcat(list, totalLength) {
    const arrays = Array.isArray(list) ? list.map(toBytes) : [];
    const length = Number.isFinite(totalLength)
      ? Math.max(0, Math.trunc(totalLength))
      : arrays.reduce((sum, item) => sum + item.length, 0);
    const out = new MFBuffer(new Uint8Array(length));
    let offset = 0;
    for (const item of arrays) {
      if (offset >= length) break;
      const take = Math.min(item.length, length - offset);
      out.set(item.subarray(0, take), offset);
      offset += take;
    }
    return out;
  }

  function bufferAlloc(size, fill, encoding) {
    const length = Math.max(0, Math.trunc(Number(size) || 0));
    const out = new MFBuffer(new Uint8Array(length));
    if (fill === undefined) return out;
    if (typeof fill === "number") { out.fill(fill & 0xff); return out; }
    const bytes = bufferFrom(String(fill), encoding);
    for (let i = 0; i < length; i++) out[i] = bytes.length ? bytes[i % bytes.length] : 0;
    return out;
  }

  function bufferByteLength(value, encoding) {
    if (typeof value === "string") return bufferFrom(value, encoding).length;
    if (value instanceof ArrayBuffer) return value.byteLength;
    if (ArrayBuffer.isView(value)) return value.byteLength;
    return 0;
  }

  function bufferToString(buf, format) {
    const bytes = toBytes(buf);
    const fmt = String(format || "utf-8").toLowerCase();
    if (fmt === "hex") return hexEncode(bytes);
    if (fmt === "base64") return b64Encode(bytes);
    if (fmt === "base64url") return b64Encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    if (fmt === "latin1" || fmt === "binary") return latin1Decode(bytes);
    if (fmt === "utf16le" || fmt === "utf-16le" || fmt === "ucs2" || fmt === "ucs-2") return utf16leDecode(bytes);
    return utf8Decode(bytes);
  }

  function BufferShim(input, encoding) {
    return bufferFrom(input, encoding);
  }
  BufferShim.from = bufferFrom;
  BufferShim.alloc = bufferAlloc;
  BufferShim.concat = bufferConcat;
  BufferShim.byteLength = bufferByteLength;
  BufferShim.isBuffer = (value) => value instanceof Uint8Array;
  BufferShim.prototype = MFBuffer.prototype;

  globalThis.Buffer = BufferShim;
  function normalizeTextDecoderLabel(value) {
    const raw = String(value || "utf-8").trim().toLowerCase();
    if (!raw || !/^[a-z0-9._-]{1,32}$/.test(raw)) return "utf-8";
    if (raw === "utf8") return "utf-8";
    if (raw === "utf16le" || raw === "utf-16le" || raw === "ucs2" || raw === "ucs-2") return "utf-16le";
    if (raw === "utf16be" || raw === "utf-16be") return "utf-16be";
    if (raw === "gbk" || raw === "gb2312" || raw === "gb_2312" || raw === "x-gbk") return "gb18030";
    return raw;
  }
  function TextDecoderShim(label, options) {
    if (!(this instanceof TextDecoderShim)) return new TextDecoderShim(label, options);
    this.encoding = normalizeTextDecoderLabel(label);
    this.fatal = Boolean(options && options.fatal);
    this.ignoreBOM = Boolean(options && options.ignoreBOM);
  }
  TextDecoderShim.prototype.decode = function(input) {
    if (input === undefined || input === null) return "";
    const bytes = toBytes(input);
    if (!bytes.length) return "";
    if (typeof globalThis.__mfTextDecode === "function") {
      try { return String(globalThis.__mfTextDecode(b64Encode(bytes), this.encoding)); } catch { /* fall back */ }
    }
    if (this.encoding === "utf-16le") return utf16leDecode(bytes);
    return utf8Decode(bytes);
  };
  globalThis.TextDecoder = TextDecoderShim;
  function prepareLyricTransport(value, depth) {
    if (depth > 4) return null;
    if (value instanceof ArrayBuffer) {
      return { __mytvBinaryBase64: b64Encode(new Uint8Array(value)) };
    }
    if (ArrayBuffer.isView(value)) {
      return { __mytvBinaryBase64: b64Encode(toBytes(value)) };
    }
    if (Array.isArray(value)) {
      if (value.length > 0 && value.length <= 1048576 && value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)) {
        return { __mytvBinaryBase64: b64Encode(new Uint8Array(value)) };
      }
      return value.slice(0, 1024).map((item) => prepareLyricTransport(item, depth + 1));
    }
    if (value && typeof value === "object") {
      const out = {};
      const keys = Object.keys(value).slice(0, 64);
      for (const key of keys) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
        out[key] = prepareLyricTransport(value[key], depth + 1);
      }
      return out;
    }
    return value;
  }
  globalThis.__mfPrepareLyricResult = function(value) { return prepareLyricTransport(value, 0); };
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
      return { href: raw, protocol: "", host: "", hostname: "", origin: "", pathname: raw, search: "", hash: "" };
    }
    const protocol = m[1].toLowerCase();
    const host = m[2];
    const hostname = host.replace(/:\d+$/, "").toLowerCase();
    const pathname = m[3] || "/";
    const search = m[4] || "";
    const hash = m[5] || "";
    return { href: protocol + "//" + host + pathname + search + hash, protocol, host, hostname, origin: protocol + "//" + host, pathname, search, hash };
  }

  class URLSearchParamsShim {
    constructor(init) {
      this._entries = [];
      if (typeof init === "string") {
        for (const pair of init.replace(/^\?/, "").split("&")) {
          if (!pair) continue;
          const idx = pair.indexOf("=");
          const key = idx >= 0 ? pair.slice(0, idx) : pair;
          const value = idx >= 0 ? pair.slice(idx + 1) : "";
          try { this._entries.push([decodeURIComponent(key.replace(/\+/g, " ")), decodeURIComponent(value.replace(/\+/g, " "))]); }
          catch (error) { this._entries.push([key, value]); }
        }
      } else if (init && typeof init === "object") {
        if (Array.isArray(init)) {
          for (const item of init) this._entries.push([String(item[0]), String(item[1])]);
        } else {
          for (const [key, value] of Object.entries(init)) this._entries.push([String(key), String(value)]);
        }
      }
    }
    append(key, value) { this._entries.push([String(key), String(value)]); }
    set(key, value) {
      const next = this._entries.filter(([k]) => k !== String(key));
      next.push([String(key), String(value)]);
      this._entries = next;
    }
    get(key) { const found = this._entries.find(([k]) => k === String(key)); return found ? found[1] : null; }
    getAll(key) { return this._entries.filter(([k]) => k === String(key)).map(([, v]) => v); }
    has(key) { return this._entries.some(([k]) => k === String(key)); }
    delete(key) { this._entries = this._entries.filter(([k]) => k !== String(key)); }
    forEach(fn) { this._entries.forEach(([k, v]) => fn(v, k, this)); }
    entries() { return this._entries.slice(); }
    keys() { return this._entries.map(([k]) => k); }
    values() { return this._entries.map(([, v]) => v); }
    toString() { return this._entries.map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&"); }
  }

  class MFURL {
    constructor(input, base) {
      const parsed = parseUrl(input, base);
      this.protocol = parsed.protocol;
      this.host = parsed.host;
      this.hostname = parsed.hostname;
      this.origin = parsed.origin;
      this.pathname = parsed.pathname;
      this.hash = parsed.hash;
      this._search = parsed.search;
      this.searchParams = new URLSearchParamsShim(parsed.search);
    }
    get search() { return this._search; }
    set search(value) {
      const text = String(value || "");
      this._search = text && !text.startsWith("?") ? "?" + text : text;
      this.searchParams = new URLSearchParamsShim(this._search);
    }
    get href() {
      const query = this.searchParams ? this.searchParams.toString() : String(this._search || "").replace(/^\?/, "");
      const base = this.origin
        ? this.origin + this.pathname
        : this.pathname;
      return base + (query ? "?" + query : "") + (this.hash || "");
    }
    set href(value) {
      const parsed = parseUrl(value);
      this.protocol = parsed.protocol;
      this.host = parsed.host;
      this.hostname = parsed.hostname;
      this.origin = parsed.origin;
      this.pathname = parsed.pathname;
      this.hash = parsed.hash;
      this._search = parsed.search;
      this.searchParams = new URLSearchParamsShim(parsed.search);
    }
    toString() { return this.href; }
    toJSON() { return this.href; }
  }
  globalThis.URL = MFURL;
  globalThis.URLSearchParams = URLSearchParamsShim;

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
    try { globalThis.__mfLog(level, args.map(safeStringify).join(" ")); } catch (error) { /* ignore */ }
  };
  globalThis.console = {
    log: log("log"), info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug"),
    trace: log("trace"), table: log("table"), dir: log("dir"),
    group: log("group"), groupCollapsed: log("group"), groupEnd: () => {},
  };

  function scheduleTimer(fn, ms, repeat) {
    const callable = typeof fn === "function" ? fn : function () {};
    return globalThis.__mfSetTimeout(callable, Number(ms) || 0, repeat ? 1 : 0);
  }
  globalThis.setTimeout = function (fn, ms) { return scheduleTimer(fn, ms, false); };
  globalThis.clearTimeout = function (id) { globalThis.__mfClearTimeout(Number(id) || 0); };
  globalThis.setInterval = function (fn, ms) { return scheduleTimer(fn, Math.max(1, Number(ms) || 1), true); };
  globalThis.clearInterval = globalThis.clearTimeout;
  globalThis.queueMicrotask = function (fn) { Promise.resolve().then(fn); };

  const processShim = {
    env: Object.assign({ NODE_ENV: "production" }, Object.fromEntries(
      Object.entries(initialConfig).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)])
    )),
    platform: "linux",
    arch: "x64",
    version: "v20.0.0",
    versions: { node: "20.0.0" },
    argv: ["node", filename],
    cwd() { return dirname; },
    nextTick(fn, ...args) { Promise.resolve().then(() => fn(...args)); },
    hrtime: Object.assign(function (previous) {
      const ns = Date.now() * 1000000;
      return previous ? [0, Math.max(0, ns - (previous[0] * 1e9 + previous[1]))] : [Math.floor(ns / 1e9), ns % 1e9];
    }, { bigint() { return BigInt(Date.now()) * 1000000n; } }),
  };
  globalThis.process = processShim;
  globalThis.getUserVariables = function () { return JSON.parse(JSON.stringify(initialConfig)); };

  function encodeQuery(params) {
    if (params === undefined || params === null) return "";
    if (typeof params === "string") return params.replace(/^\?/, "");
    if (params instanceof URLSearchParamsShim) return params.toString();
    const parts = [];
    function add(key, value) {
      if (value === undefined || value === null) return;
      if (Array.isArray(value)) { for (const item of value) add(key, item); return; }
      if (typeof value === "object") {
        for (const [subKey, subValue] of Object.entries(value)) add(key + "[" + subKey + "]", subValue);
        return;
      }
      parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
    }
    for (const [key, value] of Object.entries(params)) add(key, value);
    return parts.join("&");
  }

  function appendQuery(url, params) {
    const query = encodeQuery(params);
    if (!query) return url;
    const hashIndex = url.indexOf("#");
    const hash = hashIndex >= 0 ? url.slice(hashIndex) : "";
    const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
    return base + (base.indexOf("?") >= 0 ? "&" : "?") + query + hash;
  }

  function joinUrl(baseURL, url) {
    const target = String(url || "");
    if (!baseURL || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return target;
    const base = String(baseURL).replace(/\/+$/, "");
    return base + "/" + target.replace(/^\/+/, "");
  }

  function normalizeHeaders(...sources) {
    const out = {};
    for (const source of sources) {
      if (!source || typeof source !== "object") continue;
      for (const [key, value] of Object.entries(source)) {
        if (value === undefined || value === null) continue;
        out[String(key)] = Array.isArray(value) ? value.join(", ") : String(value);
      }
    }
    return out;
  }

  function hasHeader(headers, name) {
    const lower = name.toLowerCase();
    return Object.keys(headers).some((key) => key.toLowerCase() === lower);
  }

  function encodeRequestBody(data, headers) {
    if (data === undefined || data === null) return {};
    if (data instanceof Uint8Array || data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      return { bodyBase64: b64Encode(toBytes(data)) };
    }
    if (typeof data === "string") return { body: data };
    if (data instanceof URLSearchParamsShim) {
      if (!hasHeader(headers, "content-type")) headers["content-type"] = "application/x-www-form-urlencoded";
      return { body: data.toString() };
    }
    if (typeof data === "object") {
      if (!hasHeader(headers, "content-type")) headers["content-type"] = "application/json";
      const contentType = Object.entries(headers).find(([key]) => key.toLowerCase() === "content-type")?.[1] || "";
      if (/application\/x-www-form-urlencoded/i.test(contentType)) {
        return { body: encodeQuery(data) };
      }
      return { body: JSON.stringify(data) };
    }
    return { body: String(data) };
  }

  function axiosError(message, config, response, code) {
    const error = new Error(message || "Request failed");
    error.isAxiosError = true;
    error.config = config;
    if (code) error.code = code;
    if (response) {
      error.response = response;
      error.status = response.status;
    }
    error.toJSON = () => ({
      message: error.message,
      name: error.name,
      code: error.code,
      status: error.status,
      config: error.config,
    });
    return error;
  }

  function flattenHeaderGroup(group, method) {
    const out = {};
    if (!group || typeof group !== "object") return out;
    const groups = ["common", "get", "post", "put", "patch", "delete", "head", "options"];
    for (const [key, value] of Object.entries(group)) {
      const lower = key.toLowerCase();
      if (value && typeof value === "object" && groups.includes(lower)) {
        if (lower === "common" || lower === method) {
          for (const [innerKey, innerValue] of Object.entries(value)) {
            if (innerValue !== undefined && innerValue !== null) out[innerKey] = String(innerValue);
          }
        }
      } else if (value !== undefined && value !== null) {
        out[key] = String(value);
      }
    }
    return out;
  }

  function mergeHeaders(base, extra, method) {
    const methodName = String(method || "get").toLowerCase();
    return normalizeHeaders(
      flattenHeaderGroup(base, methodName),
      flattenHeaderGroup(extra, methodName)
    );
  }

  function mergeConfig(defaults, config) {
    const next = Object.assign({}, defaults, config || {});
    const method = String(next.method || "get").toLowerCase();
    next.headers = mergeHeaders(defaults && defaults.headers, config && config.headers, method);
    if (defaults && defaults.params && config && config.params) {
      next.params = Object.assign({}, defaults.params, config.params);
    }
    return next;
  }

  function dispatchRequest(rawConfig) {
    const config = Object.assign({}, rawConfig || {});
    config.method = String(config.method || "get").toUpperCase();
    config.headers = normalizeHeaders(config.headers);
    let url = joinUrl(config.baseURL, config.url);
    url = appendQuery(url, config.params);
    if (!url) return Promise.reject(axiosError("Invalid URL", config, null, "ERR_INVALID_URL"));
    const encoded = encodeRequestBody(config.data, config.headers);
    const payload = JSON.stringify({
      url,
      method: config.method,
      headers: config.headers,
      body: encoded.body,
      bodyBase64: encoded.bodyBase64,
      timeout: config.timeout,
    });
    return globalThis.__mfAxiosRequest(payload).then((resultJson) => {
      let result;
      try { result = JSON.parse(resultJson || "{}"); } catch (error) { result = { ok: false, error: "invalid host response" }; }
      if (!result || !result.ok) {
        throw axiosError(result && result.error || "Network Error", config, null, result && result.code);
      }
      let data = result.data;
      if (config.responseType === "arraybuffer") data = new MFBuffer(b64Decode(result.rawBase64 || ""));
      else if (config.responseType === "text") data = typeof result.data === "string" ? result.data : JSON.stringify(result.data);
      const response = {
        data,
        status: Number(result.status) || 0,
        statusText: result.statusText || "",
        headers: result.headers || {},
        config,
        request: null,
      };
      const validate = typeof config.validateStatus === "function"
        ? config.validateStatus
        : (status) => status >= 200 && status < 300;
      if (!validate(response.status)) {
        throw axiosError("Request failed with status code " + response.status, config, response);
      }
      return response;
    });
  }

  function createAxiosInstance(defaults) {
    function axios(configOrUrl, maybeConfig) {
      if (typeof configOrUrl === "string") {
        return axios.request(Object.assign({}, maybeConfig || {}, { url: configOrUrl }));
      }
      return axios.request(configOrUrl || {});
    }
    axios.defaults = defaults || {};
    axios.request = (config) => dispatchRequest(mergeConfig(axios.defaults, config));
    axios.get = (url, config) => axios.request(Object.assign({}, config || {}, { method: "get", url }));
    axios.delete = (url, config) => axios.request(Object.assign({}, config || {}, { method: "delete", url }));
    axios.head = (url, config) => axios.request(Object.assign({}, config || {}, { method: "head", url }));
    axios.options = (url, config) => axios.request(Object.assign({}, config || {}, { method: "options", url }));
    axios.post = (url, data, config) => axios.request(Object.assign({}, config || {}, { method: "post", url, data }));
    axios.put = (url, data, config) => axios.request(Object.assign({}, config || {}, { method: "put", url, data }));
    axios.patch = (url, data, config) => axios.request(Object.assign({}, config || {}, { method: "patch", url, data }));
    axios.create = (config) => createAxiosInstance(mergeConfig(axios.defaults, config));
    axios.interceptors = {
      request: { use() { return 0; }, eject() {} },
      response: { use() { return 0; }, eject() {} },
    };
    axios.axios = axios;
    axios.default = axios;
    return axios;
  }

  const axios = createAxiosInstance({ headers: { common: {} } });

  function requireShim(name) {
    const moduleName = String(name || "");
    if (moduleName === "axios") return axios;
    if (moduleName === "buffer") return { Buffer: BufferShim };
    if (moduleName === "process") return processShim;
    const error = new Error("Unsupported module in MusicFree sandbox: " + moduleName);
    error.code = "module_not_supported";
    throw error;
  }

  globalThis.require = requireShim;
  globalThis.axios = axios;
  globalThis.process = processShim;
  globalThis.Buffer = BufferShim;
  globalThis.__filename = filename;
  globalThis.__dirname = dirname;
  globalThis.module = { exports: {} };
  globalThis.exports = globalThis.module.exports;
  globalThis.__mfInitialModule = globalThis.module;

  globalThis.__mfInvoke = function (action, argsJson) {
    const exported = globalThis.__mfExports;
    if (!exported || typeof exported[action] !== "function") {
      return Promise.reject(new Error("Action not supported: " + action));
    }
    let args;
    try { args = JSON.parse(argsJson || "[]"); } catch (error) { return Promise.reject(error); }
    return Promise.resolve().then(() => exported[action].apply(exported, args));
  };

  globalThis.window = globalThis;
  globalThis.self = globalThis;
  globalThis.global = globalThis;
})();
`;
}
