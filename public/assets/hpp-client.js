/* ==========================================================================
 * MyTV · HPP browser client
 *
 * Creates a fresh same-origin module Worker for each controlled HPP run, with
 * a bounded global concurrency queue. The Worker runs plugin code in QuickJS
 * and asks this page-side client to perform `hg.http.fetch`.
 *
 * Credential / host isolation:
 *   - `createHppClient` never accepts a raw `http`/`fetch` callback, nor a
 *     generic page request wrapper as an arbitrary-target fetcher.
 *   - `apiRequest` is ONLY ever invoked for the fixed same-origin endpoint
 *     `POST /api/hpp/:installationId/http` with the JSON payload
 *     `{ url, method, headers, body, responseType }`.
 *   - Before forwarding, the client re-validates every plugin request:
 *     HTTPS is required unless the host policy explicitly opted into
 *     `allowInsecureHttp` (which comes from the backend policy and still
 *     requires the plugin meta's `allowInsecureHttp: true` inside the Worker);
 *     URL userinfo and non-default ports are rejected; the URL hostname must
 *     exactly equal the normalized `allowedApiHost` (an empty host denies all).
 *   - Methods are GET/HEAD/POST, request headers only `accept`/`content-type`,
 *     request bodies only on POST and at most 256 KiB UTF-8, responseType is
 *     `json`/`text`/`arrayBuffer`. The Worker and backend enforce the same
 *     unified protocol. Only upstream status 200 is accepted.
 *   - `arrayBuffer` responses must come back from the proxy as strict base64
 *     in `bodyBase64`, which the client decodes to bytes before posting the
 *     sanitized result to the Worker. If `bodyBase64` is absent or invalid,
 *     the request fails explicitly instead of silently producing a string.
 *   - Nothing sensitive ever crosses into Worker messages: Cookie,
 *     Authorization, Proxy-Authorization, X-Api-Key and other headers are
 *     rejected in requests and stripped from responses. The page's own
 *     cookie/CSRF handling stays inside `apiRequest` and only reaches the fixed
 *     same-origin proxy endpoint.
 * ========================================================================== */

export const HPP_CLIENT_DEFAULT_TIMEOUT_MS = 10_000;
export const HPP_CLIENT_MAX_TIMEOUT_MS = 60_000;
export const HPP_CLIENT_DEFAULT_MAX_CONCURRENT = 2;
export const HPP_CLIENT_MAX_CONCURRENT_LIMIT = 16;
export const HPP_CLIENT_DEFAULT_MAX_QUEUE = 8;
export const HPP_CLIENT_MAX_QUEUE_LIMIT = 64;
export const HPP_CLIENT_ALLOWED_METHODS = Object.freeze(['GET', 'HEAD', 'POST']);
export const HPP_CLIENT_ALLOWED_REQUEST_HEADERS = Object.freeze(['accept', 'content-type']);
export const HPP_CLIENT_ALLOWED_RESPONSE_HEADERS = Object.freeze([
  'cache-control',
  'content-language',
  'content-length',
  'content-type',
  'date',
  'etag',
  'expires',
  'last-modified',
  'location',
  'retry-after',
]);

const METHOD_SET = new Set(HPP_CLIENT_ALLOWED_METHODS);
const REQUEST_HEADER_SET = new Set(HPP_CLIENT_ALLOWED_REQUEST_HEADERS);
const RESPONSE_HEADER_SET = new Set(HPP_CLIENT_ALLOWED_RESPONSE_HEADERS);
const ALLOWED_RUN_METHODS = new Set(['probe', 'search.search', 'media.getDetail', 'media.resolvePlayback']);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ERROR_CODE_RE = /^[a-z0-9_]{1,64}$/;
const MAX_URL_LENGTH = 8192;
const MAX_HEADERS = 16;
const MAX_HEADER_NAME_LENGTH = 64;
const MAX_HEADER_VALUE_LENGTH = 1024;
const MAX_REQUEST_BODY_BYTES = 256 * 1024;
const HARD_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_BASE64_LENGTH = Math.ceil(HARD_MAX_RESPONSE_BYTES / 3) * 4;
const encoder = new TextEncoder();

export class HppClientError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'HppClientError';
    this.code = code;
  }
}

function errorInfo(error) {
  if (error instanceof HppClientError) {
    return { code: sanitizeErrorCode(error.code, 'hpp_http_failed'), message: String(error.message || 'HPP client error').slice(0, 300) };
  }
  if (error && error.name === 'AbortError') {
    return { code: 'hpp_http_timeout', message: 'HTTP request was aborted' };
  }
  if (error && typeof error.code === 'string' && ERROR_CODE_RE.test(error.code)) {
    const message = typeof error.message === 'string' && error.message ? error.message : 'HTTP request failed';
    return { code: sanitizeErrorCode(error.code, 'hpp_http_failed'), message: message.slice(0, 300) };
  }
  return { code: 'hpp_http_failed', message: 'HTTP request failed' };
}

function sanitizeErrorCode(code, fallback) {
  return typeof code === 'string' && ERROR_CODE_RE.test(code) ? code : fallback;
}

function byteLength(value) {
  return encoder.encode(value).byteLength;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeStatusText(value) {
  return typeof value === 'string' ? value.replace(/[\r\n\0]/g, '').slice(0, 128) : '';
}

function filterResponseHeaders(headers) {
  const out = {};
  if (!headers) return out;
  let entries;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    entries = Array.from(headers.entries());
  } else if (isPlainObject(headers)) {
    entries = Object.entries(headers);
  } else {
    return out;
  }
  for (const [rawName, rawValue] of entries) {
    if (typeof rawName !== 'string' || typeof rawValue !== 'string') continue;
    const lower = rawName.toLowerCase();
    if (!RESPONSE_HEADER_SET.has(lower)) continue;
    if (/[\r\n\0]/.test(rawValue)) continue;
    out[lower] = rawValue.slice(0, 4096);
  }
  return out;
}

/**
 * Normalize the host/backend-owned API host into the same shape as
 * `new URL(...).hostname` (lowercase punycode, no trailing dot). An empty
 * string is valid and means "no plugin URL is allowed".
 */
function normalizeAllowedApiHost(value) {
  if (typeof value !== 'string') throw new TypeError('createHppClient: allowedApiHost must be a string');
  const trimmed = value.trim();
  if (trimmed === '') return '';
  if (trimmed.length > 253) throw new TypeError('createHppClient: allowedApiHost is too long');
  if (/[\s/?#@*\\]/.test(trimmed) || trimmed.includes('://')) {
    throw new TypeError('createHppClient: allowedApiHost must be a bare hostname');
  }
  let parsed;
  try {
    parsed = new URL('https://' + trimmed + '/');
  } catch {
    throw new TypeError('createHppClient: allowedApiHost is not a valid hostname');
  }
  if (parsed.username || parsed.password || parsed.port || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new TypeError('createHppClient: allowedApiHost must be a bare hostname');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname || hostname.includes(':') || hostname.includes('[') || hostname.includes(']')) {
    throw new TypeError('createHppClient: allowedApiHost must be a DNS hostname');
  }
  return hostname;
}

function validatePluginId(pluginId) {
  if (typeof pluginId !== 'string' || !PLUGIN_ID_RE.test(pluginId)) {
    throw new TypeError('createHppClient: pluginId must be an installation id');
  }
  return pluginId;
}

function sanitizeHttpRequest(raw, policy) {
  if (!isPlainObject(raw)) throw new HppClientError('hpp_http_invalid_request', 'invalid HTTP request');
  const urlText = raw.url;
  if (typeof urlText !== 'string' || urlText.length === 0 || urlText.length > MAX_URL_LENGTH || urlText !== urlText.trim()) {
    throw new HppClientError('hpp_http_invalid_url', 'invalid HTTP URL');
  }
  let url;
  try {
    url = new URL(urlText);
  } catch {
    throw new HppClientError('hpp_http_invalid_url', 'invalid HTTP URL');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && policy.allowInsecureHttp === true)) {
    throw new HppClientError('hpp_http_insecure_url', policy.allowInsecureHttp ? 'only HTTP(S) URLs are allowed' : 'HTTPS is required');
  }
  if (url.username || url.password) throw new HppClientError('hpp_http_invalid_url', 'URL credentials are not allowed');
  url.hash = '';
  if (url.href.length > MAX_URL_LENGTH) throw new HppClientError('hpp_http_invalid_url', 'HTTP URL is too long');
  if (url.port !== '') throw new HppClientError('hpp_http_host_not_allowed', 'HTTP host must use the default port');
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (policy.allowedApiHost === '' || hostname !== policy.allowedApiHost) {
    throw new HppClientError('hpp_http_host_not_allowed', 'HTTP host is not allowed');
  }

  const method = typeof raw.method === 'string' ? raw.method.toUpperCase() : '';
  if (!METHOD_SET.has(method)) throw new HppClientError('hpp_http_method_not_allowed', 'HTTP method is not allowed');

  const headers = {};
  if (raw.headers !== undefined && raw.headers !== null) {
    if (!isPlainObject(raw.headers)) throw new HppClientError('hpp_http_invalid_header', 'invalid HTTP headers');
    const entries = Object.entries(raw.headers);
    if (entries.length > MAX_HEADERS) throw new HppClientError('hpp_http_too_many_headers', 'too many HTTP headers');
    for (const [rawName, rawValue] of entries) {
      if (typeof rawName !== 'string' || rawName.length === 0 || rawName.length > MAX_HEADER_NAME_LENGTH || !HEADER_NAME_RE.test(rawName)) {
        throw new HppClientError('hpp_http_invalid_header', 'invalid HTTP header name');
      }
      const lower = rawName.toLowerCase();
      if (!REQUEST_HEADER_SET.has(lower)) {
        throw new HppClientError('hpp_http_header_not_allowed', 'HTTP header is not allowed');
      }
      if (typeof rawValue !== 'string' || rawValue.length > MAX_HEADER_VALUE_LENGTH || /[\r\n\0]/.test(rawValue)) {
        throw new HppClientError('hpp_http_invalid_header', 'invalid HTTP header value');
      }
      if (Object.prototype.hasOwnProperty.call(headers, lower)) {
        throw new HppClientError('hpp_http_duplicate_header', 'duplicate HTTP header');
      }
      headers[lower] = rawValue;
    }
  }

  let body = null;
  if (raw.body !== undefined && raw.body !== null) {
    if (method !== 'POST') {
      throw new HppClientError('hpp_http_body_not_allowed', 'only POST requests may have a body');
    }
    if (typeof raw.body !== 'string') throw new HppClientError('hpp_http_invalid_request', 'HTTP body must be a string');
    if (byteLength(raw.body) > MAX_REQUEST_BODY_BYTES) {
      throw new HppClientError('hpp_http_request_too_large', 'HTTP request body is too large');
    }
    body = raw.body;
  }

  const responseType = raw.responseType === undefined ? 'text' : raw.responseType;
  if (responseType !== 'json' && responseType !== 'text' && responseType !== 'arrayBuffer') {
    throw new HppClientError('hpp_http_invalid_request', 'invalid responseType');
  }
  const timeoutMs = Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
    ? Math.min(Math.floor(raw.timeoutMs), HPP_CLIENT_MAX_TIMEOUT_MS)
    : HPP_CLIENT_DEFAULT_TIMEOUT_MS;
  const requestedMax = Number.isFinite(raw.maxResponseBytes) && raw.maxResponseBytes > 0
    ? Math.floor(raw.maxResponseBytes)
    : HARD_MAX_RESPONSE_BYTES;
  const maxResponseBytes = Math.min(requestedMax, HARD_MAX_RESPONSE_BYTES);

  return {
    request: {
      url: url.href,
      method,
      headers,
      body,
      responseType,
      timeoutMs,
      maxResponseBytes,
    },
    maxResponseBytes,
  };
}

function bodyBytes(body, maxBytes) {
  if (body === undefined || body === null) return new Uint8Array();
  let bytes;
  if (typeof body === 'string') {
    bytes = encoder.encode(body);
  } else if (body instanceof ArrayBuffer) {
    bytes = new Uint8Array(body);
  } else if (ArrayBuffer.isView(body)) {
    bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  } else {
    throw new HppClientError('hpp_http_invalid_response', 'HPP proxy returned an unsupported body');
  }
  if (bytes.byteLength > maxBytes) {
    throw new HppClientError('hpp_http_response_too_large', 'HTTP response exceeds the byte limit');
  }
  return bytes;
}

function decodeBase64Bytes(text, maxBytes) {
  if (typeof text !== 'string') throw new HppClientError('hpp_http_invalid_response', 'bodyBase64 must be a string');
  if (text.length === 0) return new Uint8Array();
  if (text.length > MAX_BASE64_LENGTH || !BASE64_RE.test(text)) {
    throw new HppClientError('hpp_http_invalid_response', 'bodyBase64 is not valid base64');
  }
  let binary;
  try {
    if (typeof atob === 'function') {
      binary = atob(text);
    } else if (typeof Buffer !== 'undefined') {
      binary = Buffer.from(text, 'base64').toString('binary');
    } else {
      throw new Error('base64 decoder unavailable');
    }
  } catch {
    throw new HppClientError('hpp_http_invalid_response', 'bodyBase64 is not valid base64');
  }
  if (binary.length > maxBytes) {
    throw new HppClientError('hpp_http_response_too_large', 'HTTP response exceeds the byte limit');
  }
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

async function readProxyEnvelope(input) {
  if (typeof Response !== 'undefined' && input instanceof Response) {
    let text;
    try {
      text = await input.text();
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      throw new HppClientError('hpp_http_invalid_response', 'HPP proxy response could not be read');
    }
    if (input.status !== 200) {
      throw new HppClientError('hpp_http_failed', 'HPP proxy returned an unexpected status');
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new HppClientError('hpp_http_invalid_response', 'HPP proxy response is not valid JSON');
    }
  }
  return input;
}

/**
 * Normalize the fixed backend proxy envelope into the response object posted
 * to the Worker. Accepted envelope shapes:
 *   { status: 200, headers, data }        for json/text
 *   { status: 200, headers, bodyBase64 }  for arrayBuffer
 * The target status must be exactly 200. arrayBuffer requires strict base64
 * in bodyBase64 and is never coerced from text or `data`.
 */
async function normalizeProxyResponse(input, request, maxResponseBytes) {
  const envelope = await readProxyEnvelope(input);
  if (!isPlainObject(envelope)) {
    throw new HppClientError('hpp_http_invalid_response', 'HPP proxy response must be an object');
  }
  if (envelope.ok === false) {
    const rawCode = envelope.error && typeof envelope.error.code === 'string' ? envelope.error.code : '';
    const rawMessage = envelope.error && typeof envelope.error.message === 'string' ? envelope.error.message : 'HPP proxy request failed';
    throw new HppClientError(sanitizeErrorCode(rawCode, 'hpp_http_failed'), rawMessage.slice(0, 300));
  }
  if (envelope.status !== 200) {
    throw new HppClientError('hpp_http_status_not_allowed', 'HTTP response status must be 200');
  }
  const statusText = safeStatusText(envelope.statusText);
  const headers = filterResponseHeaders(envelope.headers);
  let body;
  if (request.responseType === 'arrayBuffer') {
    if (!Object.prototype.hasOwnProperty.call(envelope, 'bodyBase64')
      || typeof envelope.bodyBase64 !== 'string') {
      throw new HppClientError('hpp_http_unsupported_response_type', 'HPP proxy did not return bodyBase64 for arrayBuffer');
    }
    body = decodeBase64Bytes(envelope.bodyBase64, maxResponseBytes);
  } else if (request.responseType === 'json') {
    const data = envelope.data === undefined ? null : envelope.data;
    let serialized;
    try {
      serialized = JSON.stringify(data);
    } catch {
      throw new HppClientError('hpp_http_invalid_response', 'HPP proxy JSON data is not serializable');
    }
    if (typeof serialized !== 'string') {
      throw new HppClientError('hpp_http_invalid_response', 'HPP proxy JSON data is not serializable');
    }
    body = bodyBytes(serialized, maxResponseBytes);
  } else if (request.responseType === 'text') {
    if (typeof envelope.data !== 'string') {
      throw new HppClientError('hpp_http_invalid_response', 'HPP proxy text data must be a string');
    }
    body = bodyBytes(envelope.data, maxResponseBytes);
  } else {
    throw new HppClientError('hpp_http_invalid_request', 'invalid responseType');
  }
  return { status: 200, statusText, headers, body };
}

function resolveWorkerUrl(workerUrl) {
  const location = globalThis.location;
  const base = location && typeof location.href === 'string' ? location.href : 'https://mytv.invalid/';
  let defaultUrl = '/assets/hpp-worker.js';
  if (typeof import.meta !== 'undefined' && import.meta.url) {
    try {
      defaultUrl = new URL('./hpp-worker.js', import.meta.url).href;
    } catch {
      defaultUrl = '/assets/hpp-worker.js';
    }
  }
  let url;
  try {
    url = new URL(workerUrl ?? defaultUrl, base);
  } catch {
    throw new HppClientError('hpp_worker_invalid_url', 'invalid HPP worker URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new HppClientError('hpp_worker_invalid_url', 'HPP worker must use HTTP(S)');
  }
  if (location && typeof location.origin === 'string' && url.origin !== location.origin) {
    throw new HppClientError('hpp_worker_cross_origin', 'HPP worker must be same-origin');
  }
  if (url.username || url.password) throw new HppClientError('hpp_worker_invalid_url', 'worker URL credentials are not allowed');
  return url;
}

function normalizeTimeout(options) {
  const timeoutMs = options && options.timeoutMs !== undefined
    ? options.timeoutMs
    : HPP_CLIENT_DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 10 || timeoutMs > HPP_CLIENT_MAX_TIMEOUT_MS) {
    throw new HppClientError('hpp_invalid_options', 'timeoutMs is out of range');
  }
  return Math.floor(timeoutMs);
}

function normalizePositiveInt(value, fallback, limit, name) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > limit) {
    throw new TypeError(`createHppClient: ${name} must be an integer from 1 to ${limit}`);
  }
  return value;
}

function normalizeNonNegativeInt(value, fallback, limit, name) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0 || value > limit) {
    throw new TypeError(`createHppClient: ${name} must be an integer from 0 to ${limit}`);
  }
  return value;
}

/**
 * Create a same-origin HPP browser client backed by the fixed HPP HTTP proxy.
 *
 * @param {{
 *   workerUrl?: string | URL,
 *   pluginId: string,
 *   apiRequest: (path: string, options: { method: 'POST', body: { url: string, method: string, headers: Record<string, string>, body: string | null, responseType: 'json' | 'text' | 'arrayBuffer' } }) => Promise<unknown>,
 *   allowedApiHost: string,
 *   allowInsecureHttp?: boolean,
 *   maxConcurrent?: number,
 *   maxQueue?: number,
 * }} options
 *
 * `apiRequest` MUST be the page's authenticated same-origin request helper; it
 * is only ever called as `apiRequest('/api/hpp/<pluginId>/http', { method:
 * 'POST', body: { url, method, headers, body, responseType } })`. It is never
 * called with a plugin-supplied URL. `allowedApiHost` is the backend-verified
 * hostname for this installation; pass `''` to deny every plugin HTTP call.
 * `allowInsecureHttp` must only be `true` when the backend policy permits it
 * for this installation.
 */
export function createHppClient(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createHppClient: options must be an object');
  }
  if (Object.prototype.hasOwnProperty.call(options, 'http')) {
    throw new TypeError('createHppClient: raw http callbacks are not supported; pass apiRequest for the fixed HPP proxy endpoint');
  }
  if (Object.prototype.hasOwnProperty.call(options, 'fetch') || Object.prototype.hasOwnProperty.call(options, 'transport') || Object.prototype.hasOwnProperty.call(options, 'trustedTransport')) {
    throw new TypeError('createHppClient: custom fetch/transport callbacks are not supported; pass apiRequest for the fixed HPP proxy endpoint');
  }
  const { workerUrl, pluginId, apiRequest, allowedApiHost } = options;
  if (typeof apiRequest !== 'function') {
    throw new TypeError('createHppClient: apiRequest must be a function');
  }
  if (typeof allowedApiHost !== 'string') {
    throw new TypeError('createHppClient: allowedApiHost must be a string');
  }
  const allowInsecureHttp = options.allowInsecureHttp === undefined ? false : options.allowInsecureHttp;
  if (typeof allowInsecureHttp !== 'boolean') {
    throw new TypeError('createHppClient: allowInsecureHttp must be a boolean');
  }
  const maxConcurrent = normalizePositiveInt(options.maxConcurrent, HPP_CLIENT_DEFAULT_MAX_CONCURRENT, HPP_CLIENT_MAX_CONCURRENT_LIMIT, 'maxConcurrent');
  const maxQueue = normalizeNonNegativeInt(options.maxQueue, HPP_CLIENT_DEFAULT_MAX_QUEUE, HPP_CLIENT_MAX_QUEUE_LIMIT, 'maxQueue');
  const normalizedHost = normalizeAllowedApiHost(allowedApiHost);
  const installationId = validatePluginId(pluginId);
  const proxyEndpoint = `/api/hpp/${encodeURIComponent(installationId)}/http`;
  const policy = Object.freeze({ allowedApiHost: normalizedHost, allowInsecureHttp });

  if (typeof globalThis.Worker !== 'function') {
    throw new HppClientError('hpp_worker_unavailable', 'module Worker is unavailable');
  }
  const resolvedWorkerUrl = resolveWorkerUrl(workerUrl);

  const active = new Map();
  const queue = [];
  let activeCount = 0;
  let nextId = 0;
  let disposed = false;
  let pumping = false;

  const pump = () => {
    if (pumping || disposed) return;
    pumping = true;
    try {
      while (activeCount < maxConcurrent && queue.length > 0) {
        const next = queue.shift();
        if (!next || next.finished) continue;
        startRun(next);
      }
    } finally {
      pumping = false;
    }
  };

  const settle = (entry, ok, value) => {
    if (entry.finished) return;
    entry.finished = true;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.abortSignal && entry.onAbort) {
      try { entry.abortSignal.removeEventListener('abort', entry.onAbort); } catch { /* best effort */ }
    }
    for (const pending of Array.from(entry.pending.values())) {
      try { pending.cancel(); } catch { /* best effort */ }
    }
    entry.pending.clear();
    if (entry.worker) {
      const worker = entry.worker;
      entry.worker = null;
      try { worker.onmessage = null; } catch { /* best effort */ }
      try { worker.onerror = null; } catch { /* best effort */ }
      try { worker.onmessageerror = null; } catch { /* best effort */ }
      try { worker.terminate(); } catch { /* best effort */ }
    }
    if (entry.started) {
      activeCount -= 1;
      active.delete(entry.id);
    } else {
      const index = queue.indexOf(entry);
      if (index >= 0) queue.splice(index, 1);
    }
    if (ok) entry.resolve(value);
    else entry.reject(value);
    pump();
  };

  const startRun = (entry) => {
    if (disposed) {
      settle(entry, false, new HppClientError('hpp_client_disposed', 'HPP client has been disposed'));
      return;
    }
    entry.started = true;
    activeCount += 1;
    active.set(entry.id, entry);

    let worker;
    try {
      worker = new globalThis.Worker(resolvedWorkerUrl.href, { type: 'module', name: `hpp-${entry.id}` });
    } catch {
      settle(entry, false, new HppClientError('hpp_worker_unavailable', 'failed to create HPP worker'));
      return;
    }
    entry.worker = worker;
    entry.timer = setTimeout(() => settle(entry, false, new HppClientError('hpp_timeout', 'HPP request timed out')), entry.timeoutMs);

    const postBridgeError = (httpId, code, message) => {
      if (entry.finished) return;
      try {
        worker.postMessage({
          type: 'hpp-http-result',
          id: entry.id,
          httpId,
          ok: false,
          error: { code: sanitizeErrorCode(code, 'hpp_http_failed'), message: String(message || 'HTTP request failed').slice(0, 300) },
        });
      } catch {
        settle(entry, false, new HppClientError('hpp_worker_error', 'failed to return HTTP result to HPP worker'));
      }
    };

    worker.onmessage = (event) => {
      if (entry.finished) return;
      const message = event && event.data;
      if (!message || typeof message !== 'object' || message.id !== entry.id) return;
      if (message.type === 'hpp-http-request') {
        const httpId = message.httpId;
        if (!Number.isSafeInteger(httpId) || httpId < 1 || entry.pending.has(httpId)) {
          postBridgeError(httpId, 'hpp_http_invalid_request', 'invalid HTTP bridge request');
          return;
        }
        let sanitized;
        try {
          sanitized = sanitizeHttpRequest(message.request, policy);
        } catch (error) {
          const info = errorInfo(error);
          postBridgeError(httpId, info.code, info.message);
          return;
        }
        const request = sanitized.request;
        // Only these five fields ever reach the fixed backend proxy endpoint.
        const proxyPayload = {
          url: request.url,
          method: request.method,
          headers: request.headers,
          body: request.body,
          responseType: request.responseType,
        };
        const controller = new AbortController();
        let settled = false;
        let timer = null;
        const pending = {
          cancel: () => {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            entry.pending.delete(httpId);
            try { controller.abort(); } catch { /* best effort */ }
          },
        };
        entry.pending.set(httpId, pending);
        timer = setTimeout(() => {
          if (settled) return;
          pending.cancel();
          postBridgeError(httpId, 'hpp_http_timeout', 'HTTP request timed out');
        }, request.timeoutMs);
        Promise.resolve()
          .then(() => apiRequest(proxyEndpoint, { method: 'POST', body: proxyPayload, signal: controller.signal }))
          .then((rawResponse) => normalizeProxyResponse(rawResponse, request, sanitized.maxResponseBytes))
          .then((response) => {
            if (settled || entry.finished || controller.signal.aborted) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            entry.pending.delete(httpId);
            try {
              worker.postMessage({ type: 'hpp-http-result', id: entry.id, httpId, ok: true, response });
            } catch {
              settle(entry, false, new HppClientError('hpp_worker_error', 'failed to return HTTP result to HPP worker'));
            }
          })
          .catch((error) => {
            if (settled || entry.finished || controller.signal.aborted) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            entry.pending.delete(httpId);
            const info = errorInfo(error);
            postBridgeError(httpId, info.code, info.message);
          });
        return;
      }
      if (message.type === 'hpp-http-cancel') {
        const pending = entry.pending.get(message.httpId);
        if (pending) pending.cancel();
        return;
      }
      if (message.type === 'hpp-result') {
        if (message.ok === true) {
          settle(entry, true, message.result);
        } else {
          const code = sanitizeErrorCode(message.error && message.error.code, 'hpp_worker_error');
          const text = message.error && typeof message.error.message === 'string' ? message.error.message : 'HPP worker failed';
          settle(entry, false, new HppClientError(code, text.slice(0, 400)));
        }
      }
    };
    worker.onerror = () => settle(entry, false, new HppClientError('hpp_worker_error', 'HPP worker crashed'));
    worker.onmessageerror = () => settle(entry, false, new HppClientError('hpp_worker_error', 'HPP worker message could not be decoded'));

    try {
      worker.postMessage({ type: 'runHpp', id: entry.id, code: entry.code, method: entry.method, params: entry.params });
    } catch {
      settle(entry, false, new HppClientError('hpp_worker_error', 'failed to send HPP request to worker'));
    }
  };

  const runHpp = (code, method, params = {}, options = {}) => {
    const timeoutMs = normalizeTimeout(options);
    if (typeof method !== 'string' || !ALLOWED_RUN_METHODS.has(method)) {
      return Promise.reject(new HppClientError('hpp_invalid_method', 'unsupported HPP method'));
    }
    if (disposed) {
      return Promise.reject(new HppClientError('hpp_client_disposed', 'HPP client has been disposed'));
    }
    if (options && options.signal && options.signal.aborted) {
      return Promise.reject(new HppClientError('hpp_aborted', 'HPP request was aborted'));
    }
    if (active.size >= maxConcurrent && queue.length >= maxQueue) {
      return Promise.reject(new HppClientError('hpp_busy', 'HPP queue is full'));
    }

    const entry = {
      id: ++nextId,
      code,
      method,
      params,
      timeoutMs,
      started: false,
      finished: false,
      worker: null,
      timer: null,
      pending: new Map(),
      abortSignal: null,
      onAbort: null,
      resolve: null,
      reject: null,
    };
    const promise = new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });
    if (options && options.signal) {
      entry.abortSignal = options.signal;
      entry.onAbort = () => settle(entry, false, new HppClientError('hpp_aborted', 'HPP request was aborted'));
      options.signal.addEventListener('abort', entry.onAbort, { once: true });
    }
    if (activeCount < maxConcurrent) startRun(entry);
    else queue.push(entry);
    return promise;
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const queued = queue.splice(0, queue.length);
    for (const entry of queued) {
      settle(entry, false, new HppClientError('hpp_client_disposed', 'HPP client has been disposed'));
    }
    for (const entry of Array.from(active.values())) {
      settle(entry, false, new HppClientError('hpp_aborted', 'HPP client terminated'));
    }
  };

  return {
    runHpp,
    probe: (code, options) => runHpp(code, 'probe', {}, options),
    search: (code, params, options) => runHpp(code, 'search.search', params, options),
    getDetail: (code, params, options) => runHpp(code, 'media.getDetail', params, options),
    resolvePlayback: (code, params, options) => runHpp(code, 'media.resolvePlayback', params, options),
    terminate: dispose,
    dispose,
  };
}
