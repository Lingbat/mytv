/**
 * Self-contained module Worker for the browser HPP runtime.
 *
 * Protocol:
 *   page -> worker: { type: "runHpp", id, code, method, params, settings?, storage? }
 *   worker -> page: { type: "hpp-http-request", id, httpId, request }
 *                    { type: "hpp-http-cancel", id, httpId }
 *                    { type: "hpp-storage-request", id, storageId, request }
 *                    { type: "hpp-storage-cancel", id, storageId }
 *                    { type: "hpp-result", id, ok, result | error }
 *   page -> worker: { type: "hpp-http-result", id, httpId, ok, response | error }
 *                    { type: "hpp-storage-result", id, storageId, ok, result | error }
 *
 * Unified HTTP contract between the guest, this Worker, and the page client:
 *   - `hg.http.fetch` only accepts HTTPS unless the plugin meta declares
 *     `allowInsecureHttp: true`; a host policy / backend still re-validates
 *     that exception, and production browser runs always go through the fixed
 *     `/api/hpp/:installationId/http` backend proxy.
 *   - Methods: GET, HEAD, POST. Request headers: only `accept`/`content-type`.
 *     Request body: POST only, UTF-8 string, at most 256 KiB.
 *   - responseType: `json`, `text`, `arrayBuffer` (bytes are carried as
 *     string/ArrayBuffer/base64 through the proxy, never guessed).
 *   - Only upstream status 200 is accepted.
 *   - The message sent to the page never contains Cookie, Authorization or any
 *     other page credential; the page client only ever calls its fixed
 *     same-origin proxy endpoint.
 *   - `settings` is an optional, page-owned map of primitive local overrides.
 *     The Worker only forwards it to `runHpp`, which validates it against the
 *     plugin's own `meta.settings` declarations (dropping undeclared keys and
 *     rejecting credential-bearing or malformed input). It never widens the
 *     HTTP/network policy.
 *   - `storage: true` is an optional capability flag from the page client.
 *     When absent (older client messages), `hg.storage` is not exposed and the
 *     run stays compatible. When present, `hg.storage` calls are bridged one
 *     operation at a time to the page-owned in-memory store; the page client
 *     validates limits/credentials and owns transaction commit/rollback. No
 *     persistent browser storage or network channel is involved.
 *
 * No other execution command or host API is exposed. Each browser client run
 * owns a fresh Worker; timeouts/disposal terminate it and late messages are
 * ignored by id binding on both sides.
 */
import {
  HppRuntimeError,
  runHpp,
  serializeHppError,
  type HppHttpHandler,
  type HppHttpRequest,
  type HppHttpResponse,
  type HppMethod,
  type HppRunOptions,
  type HppStorageHandler,
  type HppStorageRequest,
} from "./runtime-core";

type RunRequest = {
  type: "runHpp";
  id: number;
  code: string;
  method: HppMethod;
  params: unknown;
  settings?: unknown;
  storage?: unknown;
};

type HttpResultMessage = {
  type: "hpp-http-result";
  id: number;
  httpId: number;
  ok: boolean;
  response?: HppHttpResponse;
  error?: { code?: unknown; message?: unknown };
};

type StorageResultMessage = {
  type: "hpp-storage-result";
  id: number;
  storageId: number;
  ok: boolean;
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
};

type WorkerScope = {
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  postMessage(message: unknown): void;
};

const scope = globalThis as unknown as WorkerScope;
const active = new Set<number>();
const pendingHttp = new Map<string, {
  resolve: (response: HppHttpResponse) => void;
  reject: (error: Error) => void;
  abort: () => void;
}>();
const pendingStorage = new Map<string, {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  abort: () => void;
}>();
let queue: Promise<void> = Promise.resolve();

/**
 * Build the page-bound HTTP request message from the runtime-sanitized request.
 * Only the unified protocol fields cross the Worker boundary (plus the host
 * timeout/size budgets the client enforces); credentials are never included.
 */
function cloneRequestForWire(request: HppHttpRequest): HppHttpRequest {
  return {
    url: request.url,
    method: request.method,
    headers: { ...request.headers },
    body: request.body,
    responseType: request.responseType,
    timeoutMs: request.timeoutMs,
    maxResponseBytes: request.maxResponseBytes,
  };
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

function makeHttpBridge(runId: number): HppHttpHandler {
  let sequence = 0;
  return (request, context) =>
    new Promise<HppHttpResponse>((resolve, reject) => {
      const httpId = ++sequence;
      const key = `${runId}:${httpId}`;
      const signal = context.signal;
      const onAbort = (): void => {
        if (!pendingHttp.delete(key)) return;
        try {
          scope.postMessage({ type: "hpp-http-cancel", id: runId, httpId });
        } catch {
          // The Worker is being torn down; the main-side timeout owns termination.
        }
        reject(abortError());
      };
      pendingHttp.set(key, {
        resolve: (response) => {
          signal.removeEventListener("abort", onAbort);
          resolve(response);
        },
        reject: (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
        abort: onAbort,
      });
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        scope.postMessage({
          type: "hpp-http-request",
          id: runId,
          httpId,
          request: cloneRequestForWire(request),
        });
      } catch {
        if (pendingHttp.delete(key)) {
          signal.removeEventListener("abort", onAbort);
          reject(new HppRuntimeError("hpp_http_bridge_error", "HTTP request could not be sent to the page"));
        }
      }
    });
}

function clearRunHttp(runId: number): void {
  const prefix = `${runId}:`;
  for (const [key, pending] of Array.from(pendingHttp.entries())) {
    if (!key.startsWith(prefix)) continue;
    pendingHttp.delete(key);
    pending.abort();
  }
}

function handleHttpResult(message: HttpResultMessage): void {
  if (!Number.isSafeInteger(message.id) || !Number.isSafeInteger(message.httpId)) return;
  if (typeof message.ok !== "boolean") return;
  const key = `${message.id}:${message.httpId}`;
  const pending = pendingHttp.get(key);
  if (!pending) return;
  pendingHttp.delete(key);
  if (message.ok) {
    const response = message.response;
    if (typeof response !== "object" || response === null || typeof response.status !== "number") {
      pending.reject(new HppRuntimeError("hpp_http_invalid_response", "HTTP bridge returned an invalid response"));
      return;
    }
    pending.resolve(response);
    return;
  }
  const code = typeof message.error?.code === "string" && /^[a-z0-9_]{1,64}$/.test(message.error.code)
    ? message.error.code
    : "hpp_http_failed";
  const rawMessage = typeof message.error?.message === "string" ? message.error.message : "HTTP request failed";
  pending.reject(new HppRuntimeError(code, rawMessage.slice(0, 300)));
}

function cloneStorageRequestForWire(request: HppStorageRequest): Record<string, unknown> {
  if (request.op === "get" || request.op === "delete") {
    return { op: request.op, key: request.key };
  }
  if (request.op === "set") {
    const wire: Record<string, unknown> = { op: "set", key: request.key, value: request.value };
    if (request.ttlSec !== undefined) wire.ttlSec = request.ttlSec;
    return wire;
  }
  if (request.op === "keys") return { op: "keys", prefix: request.prefix };
  return { op: "clear" };
}

function makeStorageBridge(runId: number): HppStorageHandler {
  let sequence = 0;
  return (request, context) =>
    new Promise<unknown>((resolve, reject) => {
      const storageId = ++sequence;
      const key = `${runId}:${storageId}`;
      const signal = context.signal;
      const onAbort = (): void => {
        if (!pendingStorage.delete(key)) return;
        try {
          scope.postMessage({ type: "hpp-storage-cancel", id: runId, storageId });
        } catch {
          // The Worker is being torn down; the main-side timeout owns termination.
        }
        reject(abortError());
      };
      pendingStorage.set(key, {
        resolve: (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
        abort: onAbort,
      });
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        scope.postMessage({
          type: "hpp-storage-request",
          id: runId,
          storageId,
          request: cloneStorageRequestForWire(request),
        });
      } catch {
        if (pendingStorage.delete(key)) {
          signal.removeEventListener("abort", onAbort);
          reject(new HppRuntimeError("hpp_storage_bridge_error", "storage request could not be sent to the page"));
        }
      }
    });
}

function clearRunStorage(runId: number): void {
  const prefix = `${runId}:`;
  for (const [key, pending] of Array.from(pendingStorage.entries())) {
    if (!key.startsWith(prefix)) continue;
    pendingStorage.delete(key);
    pending.abort();
  }
}

function handleStorageResult(message: StorageResultMessage): void {
  if (!Number.isSafeInteger(message.id) || !Number.isSafeInteger(message.storageId)) return;
  if (typeof message.ok !== "boolean") return;
  const key = `${message.id}:${message.storageId}`;
  const pending = pendingStorage.get(key);
  if (!pending) return;
  pendingStorage.delete(key);
  if (message.ok) {
    pending.resolve(message.result);
    return;
  }
  const code = typeof message.error?.code === "string" && /^[a-z0-9_]{1,64}$/.test(message.error.code)
    ? message.error.code
    : "hpp_storage_failed";
  const rawMessage = typeof message.error?.message === "string" ? message.error.message : "storage request failed";
  pending.reject(new HppRuntimeError(code, rawMessage.slice(0, 300)));
}

async function handleRun(message: RunRequest): Promise<void> {
  const { id } = message;
  try {
    const options: HppRunOptions = {};
    if (message.settings !== undefined) {
      options.settings = message.settings as Record<string, string | number | boolean>;
    }
    if (message.storage === true) options.storage = makeStorageBridge(id);
    const result = await runHpp(message.code, message.method, message.params, makeHttpBridge(id), options);
    scope.postMessage({ type: "hpp-result", id, ok: true, result });
  } catch (error) {
    scope.postMessage({ type: "hpp-result", id, ok: false, error: serializeHppError(error) });
  } finally {
    clearRunHttp(id);
    clearRunStorage(id);
    active.delete(id);
  }
}

scope.addEventListener("message", (event: MessageEvent<unknown>) => {
  const data = event.data;
  if (typeof data !== "object" || data === null) return;
  const message = data as { type?: unknown; id?: unknown };
  if (message.type === "hpp-http-result") {
    handleHttpResult(data as HttpResultMessage);
    return;
  }
  if (message.type === "hpp-storage-result") {
    handleStorageResult(data as StorageResultMessage);
    return;
  }
  if (message.type !== "runHpp") return;
  if (typeof message.id !== "number" || !Number.isSafeInteger(message.id) || message.id < 1) return;
  const runMessage = data as RunRequest;
  if (active.has(runMessage.id)) {
    scope.postMessage({
      type: "hpp-result",
      id: runMessage.id,
      ok: false,
      error: { code: "hpp_duplicate_request", message: "duplicate HPP request id" },
    });
    return;
  }
  active.add(runMessage.id);
  queue = queue
    .then(() => handleRun(runMessage))
    .catch(() => {
      scope.postMessage({
        type: "hpp-result",
        id: runMessage.id,
        ok: false,
        error: { code: "hpp_worker_error", message: "HPP worker failed" },
      });
      active.delete(runMessage.id);
      clearRunHttp(runMessage.id);
      clearRunStorage(runMessage.id);
    });
});
