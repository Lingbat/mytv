import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Worker as NodeWorker } from "node:worker_threads";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { HPP_HTTP_ALLOWED_REQUEST_HEADERS } from "../../src/hpp/runtime-core";

const PROJECT_ROOT = process.cwd();
const WORKER_URL = "https://mytv.invalid/assets/hpp-worker.js";
const PLUGIN_ID = "3f1c2a9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b";
const API_HOST = "api.example.test";
const PROXY_PATH = `/api/hpp/${PLUGIN_ID}/http`;

const META = `export const meta = { id: "demo", name: "Demo", version: "1.2.3", protocol: 1 };`;
const VALID_PLUGIN = `${META}\nexport default function (hg) { return { search: { search() { return { items: [] }; } } }; }`;

function asyncSearchPlugin(handler: string): string {
  return `${META}\nexport default function (hg) { return { search: { async search(params, ctx) { ${handler} } } }; }`;
}

type RunOptions = { timeoutMs?: number; signal?: AbortSignal };
type ApiCall = { path: string; options: { method: string; body: Record<string, unknown> } };
type Client = {
  runHpp(code: string, method: string, params?: unknown, options?: RunOptions): Promise<any>;
  probe(code: string, options?: RunOptions): Promise<any>;
  search(code: string, params: unknown, options?: RunOptions): Promise<any>;
  getDetail(code: string, params: unknown, options?: RunOptions): Promise<any>;
  resolvePlayback(code: string, params: unknown, options?: RunOptions): Promise<any>;
  terminate(): void;
  dispose(): void;
};
type ClientOptions = {
  workerUrl?: string;
  pluginId: string;
  apiRequest: (path: string, options: { method: "POST"; body: Record<string, unknown> }) => unknown | Promise<unknown>;
  allowedApiHost: string;
  allowInsecureHttp?: boolean;
  maxConcurrent?: number;
  maxQueue?: number;
  http?: unknown;
  fetch?: unknown;
  transport?: unknown;
  trustedTransport?: unknown;
  settings?: unknown;
};
type ClientModule = {
  createHppClient(options: ClientOptions): Client;
  HppClientError: new (code: string, message: string) => Error & { code: string };
  HPP_CLIENT_ALLOWED_REQUEST_HEADERS: readonly string[];
  HPP_CLIENT_STORAGE_LIMITS: Readonly<{ maxBytes: number; maxKeys: number }>;
};

let createHppClient: ClientModule["createHppClient"];
let HPP_CLIENT_ALLOWED_REQUEST_HEADERS: readonly string[];
let HPP_CLIENT_STORAGE_LIMITS: ClientModule["HPP_CLIENT_STORAGE_LIMITS"];

beforeAll(async () => {
  const clientUrl = pathToFileURL(path.join(PROJECT_ROOT, "public", "assets", "hpp-client.js")).href;
  const mod = (await import(/* @vite-ignore */ clientUrl)) as ClientModule;
  createHppClient = mod.createHppClient;
  HPP_CLIENT_ALLOWED_REQUEST_HEADERS = mod.HPP_CLIENT_ALLOWED_REQUEST_HEADERS;
  HPP_CLIENT_STORAGE_LIMITS = mod.HPP_CLIENT_STORAGE_LIMITS;
});

const flush = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await flush(10);
  }
}

function installGlobalWorker(ctor: unknown): void {
  (globalThis as Record<string, unknown>).Worker = ctor;
  (globalThis as Record<string, unknown>).location = {
    href: "https://mytv.invalid/app",
    origin: "https://mytv.invalid",
  };
}

afterEach(() => {
  for (const worker of FakeWorker.instances) worker.terminate();
  FakeWorker.instances = [];
  for (const worker of BuiltWorkerHarness.instances) worker.terminate();
  BuiltWorkerHarness.instances = [];
  delete (globalThis as Record<string, unknown>).Worker;
  delete (globalThis as Record<string, unknown>).location;
});

function createApiRequest(handler: (payload: any, call: ApiCall) => unknown | Promise<unknown>): {
  apiRequest: ClientOptions["apiRequest"];
  calls: ApiCall[];
} {
  const calls: ApiCall[] = [];
  const apiRequest: ClientOptions["apiRequest"] = async (requestPath, options) => {
    const call: ApiCall = { path: requestPath, options };
    calls.push(call);
    return handler(options.body, call);
  };
  return { apiRequest, calls };
}

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  posted: any[] = [];
  terminated = false;
  constructor(public url: string, public options?: unknown) {
    FakeWorker.instances.push(this);
  }
  postMessage(message: unknown): void {
    if (this.terminated) throw new Error("FakeWorker: postMessage after terminate");
    this.posted.push(message);
  }
  emit(message: unknown): void {
    if (!this.terminated) this.onmessage?.({ data: message });
  }
  terminate(): void {
    this.terminated = true;
  }
  get run(): any {
    return this.posted.find((message) => message && message.type === "runHpp");
  }
  emitHttpRequest(request: unknown, httpId = 1): void {
    this.emit({ type: "hpp-http-request", id: this.run.id, httpId, request });
  }
  get httpResults(): any[] {
    return this.posted.filter((message) => message && message.type === "hpp-http-result");
  }
  emitStorageRequest(request: unknown, storageId = 1): void {
    this.emit({ type: "hpp-storage-request", id: this.run.id, storageId, request });
  }
  get storageResults(): any[] {
    return this.posted.filter((message) => message && message.type === "hpp-storage-result");
  }
  result(result: unknown): void {
    this.emit({ type: "hpp-result", id: this.run.id, ok: true, result });
  }
  fail(code: string, message: string): void {
    this.emit({ type: "hpp-result", id: this.run.id, ok: false, error: { code, message } });
  }
}

function startFakeStorageRun(client: Client, options?: RunOptions): { promise: Promise<any>; worker: FakeWorker } {
  const promise = client.search(VALID_PLUGIN, { query: "x" }, options);
  const worker = FakeWorker.instances[FakeWorker.instances.length - 1];
  return { promise, worker };
}

function emitStorage(worker: FakeWorker, request: unknown, storageId = 1): any {
  const before = worker.storageResults.length;
  worker.emitStorageRequest(request, storageId);
  const added = worker.storageResults.slice(before);
  return added[added.length - 1];
}

async function runFakeStorageOps(client: Client, requests: unknown[]): Promise<any[]> {
  const { promise, worker } = startFakeStorageRun(client);
  const responses = requests.map((request, index) => emitStorage(worker, request, index + 1));
  worker.result({ items: [] });
  await promise;
  return responses;
}

async function readFakeStorage(client: Client, request: unknown): Promise<any> {
  const response = await runFakeStorageOps(client, [request]);
  return response[0];
}

/**
 * Runs the real built `public/assets/hpp-worker.js` inside a Node worker
 * thread with a minimal Web Worker shim (`addEventListener("message")` +
 * `postMessage`). Messages are real structured-cloned Worker messages.
 */
class BuiltWorkerHarness {
  static instances: BuiltWorkerHarness[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  terminated = false;
  readonly inner: NodeWorker;

  constructor(public url: string) {
    BuiltWorkerHarness.instances.push(this);
    const workerFile = pathToFileURL(path.join(PROJECT_ROOT, "public", "assets", "hpp-worker.js")).href;
    const shim = `
      import { parentPort, workerData } from "node:worker_threads";
      globalThis.addEventListener = (type, listener) => {
        if (type === "message") parentPort.on("message", (data) => listener({ data }));
      };
      globalThis.postMessage = (message) => parentPort.postMessage(message);
      import(workerData.workerFile).catch((error) => {
        parentPort.postMessage({ type: "hpp-worker-load-error", message: String(error && error.stack || error) });
      });
    `;
    this.inner = new NodeWorker(shim, { eval: true, workerData: { workerFile } });
    this.inner.on("message", (data) => {
      if (!this.terminated) this.onmessage?.({ data });
    });
    this.inner.on("error", (error) => {
      if (!this.terminated) this.onerror?.({ error });
    });
  }
  postMessage(message: unknown): void {
    if (this.terminated) throw new Error("BuiltWorkerHarness: postMessage after terminate");
    this.inner.postMessage(message);
  }
  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
    void this.inner.terminate();
  }
}

describe("HPP browser client credential and host isolation", () => {
  it("rejects raw http/fetch/transport callbacks and invalid options", () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest } = createApiRequest(() => ({ status: 200, data: "" }));
    const base = { workerUrl: WORKER_URL, pluginId: PLUGIN_ID, apiRequest, allowedApiHost: API_HOST };
    expect(() => createHppClient({ ...base, http: async () => ({ status: 200 }) })).toThrow(TypeError);
    expect(() => createHppClient({ ...base, fetch: async () => new Response("") })).toThrow(TypeError);
    expect(() => createHppClient({ ...base, transport: () => undefined })).toThrow(TypeError);
    expect(() => createHppClient({ ...base, trustedTransport: () => undefined })).toThrow(TypeError);
    expect(() => createHppClient({ ...base, apiRequest: undefined as unknown as ClientOptions["apiRequest"] })).toThrow(TypeError);
    expect(() => createHppClient({ ...base, pluginId: "../escape" })).toThrow(TypeError);
    expect(() => createHppClient({ ...base, pluginId: "" })).toThrow(TypeError);
    expect(() => createHppClient({ ...base, allowedApiHost: undefined as unknown as string })).toThrow(TypeError);
    expect(() => createHppClient({ ...base, allowedApiHost: "https://api.example.test" })).toThrow(TypeError);
    expect(() => createHppClient({ ...base, allowedApiHost: "api.example.test/path" })).toThrow(TypeError);
    expect(() => createHppClient({ ...base, allowedApiHost: "user@api.example.test" })).toThrow(TypeError);
    expect(() => createHppClient({ ...base, allowedApiHost: "api.example.test:8443" })).toThrow(TypeError);
    expect(() => createHppClient({ ...base, allowedApiHost: "*" })).toThrow(TypeError);
    // Empty host is valid configuration but denies every request.
    expect(() => createHppClient({ ...base, allowedApiHost: "" })).not.toThrow();
  });

  it("enforces exact normalized host, HTTPS, userinfo and default port before calling apiRequest", async () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest, calls } = createApiRequest(() => ({
      status: 200,
      headers: { "content-type": "text/plain" },
      data: "ok",
    }));
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: " API.Example.Test. ",
    });
    const pending = client.probe(VALID_PLUGIN);
    const worker = FakeWorker.instances[0];
    expect(worker.url).toBe(WORKER_URL);

    const rejected: Array<[string, Record<string, unknown>, string]> = [
      ["https://evil.example/steal", { url: "https://evil.example/steal", method: "GET", responseType: "text" }, "hpp_http_host_not_allowed"],
      ["api.example.test.evil.example", { url: "https://api.example.test.evil.example/steal", method: "GET", responseType: "text" }, "hpp_http_host_not_allowed"],
      ["subdomain", { url: "https://sub.api.example.test/steal", method: "GET", responseType: "text" }, "hpp_http_host_not_allowed"],
      ["userinfo", { url: "https://user:pass@api.example.test/steal", method: "GET", responseType: "text" }, "hpp_http_invalid_url"],
      ["non-default port", { url: "https://api.example.test:8443/steal", method: "GET", responseType: "text" }, "hpp_http_host_not_allowed"],
      ["http by default", { url: "http://api.example.test/steal", method: "GET", responseType: "text" }, "hpp_http_insecure_url"],
      ["unsupported scheme", { url: "ftp://api.example.test/steal", method: "GET", responseType: "text" }, "hpp_http_insecure_url"],
    ];
    let httpId = 0;
    for (const [, request, code] of rejected) {
      worker.emitHttpRequest(request, ++httpId);
      await flush();
      expect(worker.httpResults.find((message) => message.httpId === httpId)).toMatchObject({
        ok: false,
        error: { code },
      });
    }
    expect(calls).toHaveLength(0);

    // Uppercase/trailing-dot policy normalizes to the exact hostname.
    worker.emitHttpRequest({ url: "https://api.example.test./ok", method: "GET", responseType: "text" }, 100);
    await flush();
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe(PROXY_PATH);
    expect(worker.httpResults.find((message) => message.httpId === 100)).toMatchObject({
      ok: true,
      response: { status: 200 },
    });

    worker.result({ meta: {}, capabilities: {} });
    await pending;
    client.dispose();

    // Empty allowedApiHost denies every target.
    const denied = createApiRequest(() => ({ status: 200, data: "ok" }));
    const denyClient = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest: denied.apiRequest,
      allowedApiHost: "",
    });
    const denyPending = denyClient.probe(VALID_PLUGIN);
    const denyWorker = FakeWorker.instances[FakeWorker.instances.length - 1];
    denyWorker.emitHttpRequest({ url: "https://api.example.test/x", method: "GET", responseType: "text" }, 1);
    await flush();
    expect(denyWorker.httpResults[0]).toMatchObject({ ok: false, error: { code: "hpp_http_host_not_allowed" } });
    expect(denied.calls).toHaveLength(0);
    denyWorker.result({ meta: {}, capabilities: {} });
    await denyPending;
    denyClient.dispose();

    // Host policy may explicitly allow insecure HTTP (backend + meta still enforce separately).
    const insecure = createApiRequest(() => ({ status: 200, data: "ok" }));
    const insecureClient = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest: insecure.apiRequest,
      allowedApiHost: API_HOST,
      allowInsecureHttp: true,
    });
    const insecurePending = insecureClient.probe(VALID_PLUGIN);
    const insecureWorker = FakeWorker.instances[FakeWorker.instances.length - 1];
    insecureWorker.emitHttpRequest({ url: "http://api.example.test/x", method: "GET", responseType: "text" }, 1);
    await flush();
    expect(insecure.calls).toHaveLength(1);
    expect(insecure.calls[0].options.body).toEqual({
      url: "http://api.example.test/x",
      method: "GET",
      headers: {},
      body: null,
      responseType: "text",
    });
    insecureWorker.result({ meta: {}, capabilities: {} });
    await insecurePending;
    insecureClient.dispose();
  });

  it("forwards only the five proxy fields to the fixed endpoint and filters sensitive headers", async () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest, calls } = createApiRequest(() => ({
      status: 200,
      headers: {
        "content-type": "application/json",
        "set-cookie": "sid=secret",
        cookie: "sid=secret",
        authorization: "Bearer secret",
        "x-secret": "leak",
      },
      data: { answer: 42 },
    }));
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
    });
    const pending = client.probe(VALID_PLUGIN);
    const worker = FakeWorker.instances[0];

    worker.emitHttpRequest({
      url: "https://api.example.test/api?x=1",
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ q: "hello" }),
      responseType: "json",
    }, 1);
    await flush();

    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe(PROXY_PATH);
    expect(calls[0].options.method).toBe("POST");
    expect((calls[0].options as any).signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(calls[0].options.body).sort()).toEqual(["body", "headers", "method", "responseType", "url"]);
    expect(calls[0].options.body).toEqual({
      url: "https://api.example.test/api?x=1",
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ q: "hello" }),
      responseType: "json",
    });
    const wire = JSON.stringify(calls[0].options);
    expect(wire).not.toMatch(/cookie|authorization|csrf|x-secret/i);

    const result = worker.httpResults.find((message) => message.httpId === 1);
    expect(result).toMatchObject({ ok: true, response: { status: 200, statusText: "" } });
    expect(result.response.headers).toEqual({ "content-type": "application/json" });
    expect(new TextDecoder().decode(result.response.body)).toBe('{"answer":42}');

    const rejectedRequests: Array<[Record<string, unknown>, string]> = [
      [{ url: "https://api.example.test/x", method: "GET", headers: { Cookie: "sid=1" }, responseType: "text" }, "hpp_http_header_not_allowed"],
      [{ url: "https://api.example.test/x", method: "GET", headers: { Authorization: "Bearer x" }, responseType: "text" }, "hpp_http_header_not_allowed"],
      [{ url: "https://api.example.test/x", method: "GET", headers: { Origin: "https://mytv.invalid" }, responseType: "text" }, "hpp_http_header_not_allowed"],
      [{ url: "https://api.example.test/x", method: "DELETE", responseType: "text" }, "hpp_http_method_not_allowed"],
      [{ url: "https://api.example.test/x", method: "GET", body: "nope", responseType: "text" }, "hpp_http_body_not_allowed"],
      [{ url: "https://api.example.test/x", method: "POST", body: "x".repeat(256 * 1024 + 1), responseType: "text" }, "hpp_http_request_too_large"],
      [{ url: "https://api.example.test/x", method: "GET", responseType: "blob" }, "hpp_http_invalid_request"],
    ];
    let httpId = 1;
    for (const [request, code] of rejectedRequests) {
      worker.emitHttpRequest(request, ++httpId);
      await flush();
      expect(worker.httpResults.find((message) => message.httpId === httpId)).toMatchObject({
        ok: false,
        error: { code },
      });
    }
    expect(calls).toHaveLength(1);

    worker.result({ meta: {}, capabilities: {} });
    await pending;
    client.dispose();
  });

  it("maps json/text/arrayBuffer envelope shapes and rejects unsupported or non-200 responses explicitly", async () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest, calls } = createApiRequest((payload: any) => {
      const url = String(payload.url);
      if (url.endsWith("/json")) {
        return { status: 200, headers: { "content-type": "application/json", "x-secret": "nope" }, data: { ok: 1 } };
      }
      if (url.endsWith("/text")) return { status: 200, headers: { "content-type": "text/plain" }, data: "hello" };
      if (url.endsWith("/bin")) {
        return { status: 200, headers: { "content-type": "application/octet-stream" }, bodyBase64: Buffer.from([1, 2, 3, 4]).toString("base64") };
      }
      if (url.endsWith("/bin-data")) {
        return { status: 200, headers: { "content-type": "application/octet-stream" }, data: Buffer.from([9, 8]).toString("base64") };
      }
      if (url.endsWith("/bad-bin")) return { status: 200, data: "not-bytes" };
      if (url.endsWith("/status201")) return { status: 201, data: {} };
      if (url.endsWith("/status302")) return { status: 302, headers: { location: "https://evil.example/" }, data: "" };
      if (url.endsWith("/error-envelope")) {
        return { ok: false, error: { code: "hpp_plugin_disabled", message: "disabled" } };
      }
      if (url.endsWith("/throws")) {
        throw Object.assign(new Error("denied"), { code: "hpp_not_found" });
      }
      if (url.endsWith("/oversize")) return { status: 200, data: "123456" };
      return { status: 200, data: "default" };
    });
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
    });
    const pending = client.probe(VALID_PLUGIN);
    const worker = FakeWorker.instances[0];

    const emit = async (request: Record<string, unknown>, httpId: number) => {
      worker.emitHttpRequest(request, httpId);
      await flush();
      return worker.httpResults.find((message) => message.httpId === httpId);
    };

    const jsonResult = await emit({ url: "https://api.example.test/json", method: "GET", responseType: "json" }, 1);
    expect(jsonResult).toMatchObject({ ok: true, response: { status: 200, headers: { "content-type": "application/json" } } });
    expect(new TextDecoder().decode(jsonResult.response.body)).toBe('{"ok":1}');

    const textResult = await emit({ url: "https://api.example.test/text", method: "GET", responseType: "text" }, 2);
    expect(new TextDecoder().decode(textResult.response.body)).toBe("hello");

    const binResult = await emit({ url: "https://api.example.test/bin", method: "GET", responseType: "arrayBuffer" }, 3);
    expect(binResult.ok).toBe(true);
    expect(Array.from(binResult.response.body)).toEqual([1, 2, 3, 4]);

    const binDataResult = await emit({ url: "https://api.example.test/bin-data", method: "GET", responseType: "arrayBuffer" }, 4);
    expect(binDataResult).toMatchObject({ ok: false, error: { code: "hpp_http_unsupported_response_type" } });

    const badBin = await emit({ url: "https://api.example.test/bad-bin", method: "GET", responseType: "arrayBuffer" }, 5);
    expect(badBin).toMatchObject({ ok: false, error: { code: "hpp_http_unsupported_response_type" } });

    const status201 = await emit({ url: "https://api.example.test/status201", method: "GET", responseType: "json" }, 6);
    expect(status201).toMatchObject({ ok: false, error: { code: "hpp_http_status_not_allowed" } });

    const status302 = await emit({ url: "https://api.example.test/status302", method: "GET", responseType: "text" }, 7);
    expect(status302).toMatchObject({ ok: false, error: { code: "hpp_http_status_not_allowed" } });

    const errorEnvelope = await emit({ url: "https://api.example.test/error-envelope", method: "GET", responseType: "json" }, 8);
    expect(errorEnvelope).toMatchObject({ ok: false, error: { code: "hpp_plugin_disabled" } });

    const thrown = await emit({ url: "https://api.example.test/throws", method: "GET", responseType: "text" }, 9);
    expect(thrown).toMatchObject({ ok: false, error: { code: "hpp_not_found" } });

    const oversize = await emit({ url: "https://api.example.test/oversize", method: "GET", responseType: "text", maxResponseBytes: 4 }, 10);
    expect(oversize).toMatchObject({ ok: false, error: { code: "hpp_http_response_too_large" } });

    expect(calls.every((call) => call.path === PROXY_PATH)).toBe(true);
    worker.result({ meta: {}, capabilities: {} });
    await pending;
    client.dispose();
  });

  it("binds results to the run id, ignores wrong ids, and drops late messages after settle", async () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest, calls } = createApiRequest(() => ({ status: 200, data: "late" }));
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
    });
    let settled = false;
    const pending = client.probe(VALID_PLUGIN).then((value) => {
      settled = true;
      return value;
    });
    const worker = FakeWorker.instances[0];
    const runId = worker.run.id;

    worker.emit({ type: "hpp-result", id: runId + 1, ok: true, result: { wrong: true } });
    worker.emit({ type: "hpp-http-request", id: runId + 1, httpId: 1, request: { url: "https://api.example.test/x", method: "GET", responseType: "text" } });
    await flush();
    expect(settled).toBe(false);
    expect(calls).toHaveLength(0);

    worker.emit({ type: "hpp-result", id: runId, ok: true, result: { right: true } });
    await expect(pending).resolves.toEqual({ right: true });
    expect(settled).toBe(true);

    const savedHandler = worker.onmessage;
    expect(savedHandler).toBeNull();
    // A late message delivered straight to the old handler must not call apiRequest or throw.
    expect(() => savedHandler?.({ data: { type: "hpp-http-request", id: runId, httpId: 2, request: { url: "https://api.example.test/late", method: "GET", responseType: "text" } } })).not.toThrow();
    await flush();
    expect(calls).toHaveLength(0);
    client.dispose();
  });

  it("caps concurrency at 2, bounds the queue, aborts queued work, and dispose clears everything", async () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest } = createApiRequest(() => ({ status: 200, data: "ok" }));
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
      maxConcurrent: 2,
      maxQueue: 2,
    });

    const p1 = client.probe(VALID_PLUGIN);
    const p2 = client.probe(VALID_PLUGIN);
    expect(FakeWorker.instances).toHaveLength(2);

    // Aborting a queued run removes it without allocating a Worker.
    const queuedAbort = new AbortController();
    const p3 = client.probe(VALID_PLUGIN, { signal: queuedAbort.signal });
    queuedAbort.abort();
    await expect(p3).rejects.toMatchObject({ code: "hpp_aborted" });
    expect(FakeWorker.instances).toHaveLength(2);

    // Fill the bounded queue; the next run is rejected with hpp_busy.
    const p4 = client.probe(VALID_PLUGIN);
    const p5 = client.probe(VALID_PLUGIN);
    await expect(client.probe(VALID_PLUGIN)).rejects.toMatchObject({ code: "hpp_busy" });
    expect(FakeWorker.instances).toHaveLength(2);

    // Finishing one active run starts exactly one queued run in a fresh Worker.
    FakeWorker.instances[0].result({ ok: 1 });
    await expect(p1).resolves.toEqual({ ok: 1 });
    expect(FakeWorker.instances).toHaveLength(3);

    const p6 = client.probe(VALID_PLUGIN);
    const settled = Promise.allSettled([p2, p4, p5, p6]);
    client.dispose();
    const outcomes = await settled;
    expect(outcomes[0]).toMatchObject({ status: "rejected", reason: { code: "hpp_aborted" } });
    expect(outcomes[1]).toMatchObject({ status: "rejected", reason: { code: "hpp_aborted" } });
    expect(outcomes[2]).toMatchObject({ status: "rejected", reason: { code: "hpp_client_disposed" } });
    expect(outcomes[3]).toMatchObject({ status: "rejected", reason: { code: "hpp_client_disposed" } });
    for (const worker of FakeWorker.instances) expect(worker.terminated).toBe(true);
    expect(FakeWorker.instances).toHaveLength(3);
    await expect(client.probe(VALID_PLUGIN)).rejects.toMatchObject({ code: "hpp_client_disposed" });
  });

  it("times out runs, terminates the Worker, and drops late Worker messages", async () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest } = createApiRequest(() => ({ status: 200, data: "ok" }));
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
    });
    const pending = client.probe(VALID_PLUGIN, { timeoutMs: 25 });
    const worker = FakeWorker.instances[0];
    await expect(pending).rejects.toMatchObject({ code: "hpp_timeout" });
    expect(worker.terminated).toBe(true);
    expect(worker.onmessage).toBeNull();
    expect(() => worker.onmessage?.({ data: { type: "hpp-result", id: worker.run.id, ok: true, result: {} } })).not.toThrow();
  });

  it("forwards frozen, validated settings only when provided", async () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest } = createApiRequest(() => ({ status: 200, data: "" }));
    const plain = createHppClient({ workerUrl: WORKER_URL, pluginId: PLUGIN_ID, apiRequest, allowedApiHost: API_HOST });
    const plainRun = plain.probe(VALID_PLUGIN);
    const plainWorker = FakeWorker.instances[0];
    expect(Object.prototype.hasOwnProperty.call(plainWorker.run, "settings")).toBe(false);
    plainWorker.result({ meta: {}, capabilities: {} });
    await plainRun;
    plain.dispose();

    const input: Record<string, string | number | boolean> = {
      mirror: "https://mirror.example.test",
      pageSize: 35,
      enabled: false,
      empty: "",
    };
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
      settings: input,
    });
    input.mirror = "https://mutated.example.test";
    input.extra = "late";
    const pending = client.search(VALID_PLUGIN, { query: "x" });
    const worker = FakeWorker.instances[1];
    expect({ ...worker.run.settings }).toEqual({
      mirror: "https://mirror.example.test",
      pageSize: 35,
      enabled: false,
      empty: "",
    });
    expect(Object.isFrozen(worker.run.settings)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(worker.run.settings, "extra")).toBe(false);
    worker.result({ items: [] });
    await expect(pending).resolves.toEqual({ items: [] });
    client.dispose();
  });

  it("rejects credential-bearing or malformed settings at creation", () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest } = createApiRequest(() => ({ status: 200, data: "" }));
    const base = { workerUrl: WORKER_URL, pluginId: PLUGIN_ID, apiRequest, allowedApiHost: API_HOST };
    const tooMany = Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`key${index}`, "value"]));
    const badSettings: unknown[] = [
      null,
      [],
      "mirror",
      42,
      { token: "abc" },
      { cookie: "a=b" },
      { apiKey: "abc" },
      { api_key: "abc" },
      { access_token: "abc" },
      { authorization: "Bearer abcdef123456" },
      { password: "secret" },
      { mirror: "Bearer abcdef123456" },
      { mirror: "https://api.example.test/?token=abc" },
      { mirror: "Cookie: a=b" },
      { mirror: "line1\nline2" },
      { mirror: "a".repeat(4097) },
      { mirror: { nested: true } },
      { mirror: undefined },
      { mirror: Number.NaN },
      { "bad key": "x" },
      JSON.parse('{"__proto__":"x"}'),
      Object.defineProperty({}, "constructor", { value: "x", enumerable: true }),
      tooMany,
    ];
    for (const settings of badSettings) {
      expect(() => createHppClient({ ...base, settings })).toThrow(TypeError);
    }
    expect(() => createHppClient({ ...base, settings: {} })).not.toThrow();
    expect(() => createHppClient({
      ...base,
      settings: { mirror: "https://mirror.example.test", pageSize: 35, enabled: false },
    })).not.toThrow();
  });
});


describe("HPP client storage isolation and transactions", () => {
  it("keeps hg.storage instance-local, advertises the capability flag, and never uses the network", async () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest, calls } = createApiRequest(() => {
      throw new Error("hg.storage must never call apiRequest");
    });
    const base = { workerUrl: WORKER_URL, pluginId: PLUGIN_ID, apiRequest, allowedApiHost: API_HOST };
    const first = createHppClient(base);
    const second = createHppClient(base);

    const firstRun = startFakeStorageRun(first);
    expect(firstRun.worker.run.storage).toBe(true);
    const setResult = emitStorage(firstRun.worker, { op: "set", key: "cache:item", value: { n: 1 } }, 1);
    expect(setResult).toMatchObject({ ok: true });
    expect(setResult.result).toBeUndefined();
    firstRun.worker.result({ items: [] });
    await expect(firstRun.promise).resolves.toEqual({ items: [] });

    const secondRun = startFakeStorageRun(second);
    const isolated = emitStorage(secondRun.worker, { op: "get", key: "cache:item" }, 1);
    expect(isolated).toMatchObject({ ok: true });
    expect(isolated.result).toBeUndefined();
    secondRun.worker.result({ items: [] });
    await expect(secondRun.promise).resolves.toEqual({ items: [] });

    const firstRead = await readFakeStorage(first, { op: "get", key: "cache:item" });
    expect(firstRead).toMatchObject({ ok: true, result: { n: 1 } });
    expect(calls).toHaveLength(0);

    first.dispose();
    await expect(first.search(VALID_PLUGIN, { query: "x" })).rejects.toMatchObject({ code: "hpp_client_disposed" });
    expect(second).toBeTruthy();
    second.dispose();
  });

  it("defensively rejects credentials, malformed JSON and unknown fields from a Worker", async () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest, calls } = createApiRequest(() => {
      throw new Error("hg.storage must never call apiRequest");
    });
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
    });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const symbolKeyed: Record<PropertyKey, unknown> = {};
    symbolKeyed[Symbol("secretish")] = 1;
    const sparse: unknown[] = [];
    sparse[2] = 1;
    const accessor = {};
    Object.defineProperty(accessor, "value", { enumerable: true, get: () => "x" });
    const cases: Array<[unknown, string]> = [
      [{ op: "set", key: "token", value: "x" }, "hpp_storage_credentials_not_allowed"],
      [{ op: "set", key: "cookie", value: "x" }, "hpp_storage_credentials_not_allowed"],
      [{ op: "set", key: "cache", value: { authorization: "Bearer abcdefgh12345678" } }, "hpp_storage_credentials_not_allowed"],
      [{ op: "set", key: "cache", value: { headers: { Cookie: "sid=1" } } }, "hpp_storage_credentials_not_allowed"],
      [{ op: "set", key: "cache", value: { nested: { apiKey: "abc" } } }, "hpp_storage_credentials_not_allowed"],
      [{ op: "set", key: "cache", value: "Bearer abcdefgh12345678" }, "hpp_storage_credentials_not_allowed"],
      [{ op: "set", key: "cache", value: "eyJabcdef.abcdef.abcdef" }, "hpp_storage_credentials_not_allowed"],
      [{ op: "set", key: "cache", value: "sk-1234567890abcdef" }, "hpp_storage_credentials_not_allowed"],
      [{ op: "set", key: "cache", value: "https://user:pass@example.test/x" }, "hpp_storage_credentials_not_allowed"],
      [{ op: "set", key: "cache", value: "https://api.example.test/?access_token=secret" }, "hpp_storage_credentials_not_allowed"],
      [{ op: "set", key: "__proto__", value: "x" }, "hpp_storage_invalid_key"],
      [{ op: "set", key: "bad key\n", value: "x" }, "hpp_storage_invalid_key"],
      [{ op: "set", key: 42, value: "x" }, "hpp_storage_invalid_key"],
      [{ op: "get", key: "" }, "hpp_storage_invalid_key"],
      [{ op: "keys", prefix: 12 }, "hpp_storage_invalid_prefix"],
      [{ op: "set", key: "cache", value: undefined }, "hpp_storage_invalid_value"],
      [{ op: "set", key: "cache", value: Number.NaN }, "hpp_storage_invalid_value"],
      [{ op: "set", key: "cache", value: () => 1 }, "hpp_storage_invalid_value"],
      [{ op: "set", key: "cache", value: new Date() }, "hpp_storage_invalid_value"],
      [{ op: "set", key: "cache", value: cyclic }, "hpp_storage_invalid_value"],
      [{ op: "set", key: "cache", value: symbolKeyed }, "hpp_storage_invalid_value"],
      [{ op: "set", key: "cache", value: sparse }, "hpp_storage_invalid_value"],
      [{ op: "set", key: "cache", value: accessor }, "hpp_storage_invalid_value"],
      [{ op: "set", key: "cache", value: "x", ttlSec: -1 }, "hpp_storage_invalid_options"],
      [{ op: "set", key: "cache", value: "x", ttlSec: Number.POSITIVE_INFINITY }, "hpp_storage_invalid_options"],
      [{ op: "set", key: "cache", value: "x", extra: true }, "hpp_storage_invalid_request"],
      [{ op: "unknown" }, "hpp_storage_invalid_request"],
      [null, "hpp_storage_invalid_request"],
    ];
    const { promise, worker } = startFakeStorageRun(client);
    cases.forEach(([request], index) => {
      const response = emitStorage(worker, request, index + 1);
      expect(response, `case ${index}`).toMatchObject({
        ok: false,
        error: { code: cases[index][1] },
      });
    });
    const valid = emitStorage(worker, { op: "set", key: "cache:ok", value: { text: "正常", list: [1, true, null] } }, cases.length + 1);
    expect(valid).toMatchObject({ ok: true });
    worker.result({ items: [] });
    await expect(promise).resolves.toEqual({ items: [] });

    const read = await readFakeStorage(client, { op: "get", key: "cache:ok" });
    expect(read).toMatchObject({ ok: true, result: { text: "正常", list: [1, true, null] } });
    expect(await readFakeStorage(client, { op: "get", key: "cache" })).toMatchObject({ ok: true, result: undefined });
    expect(calls).toHaveLength(0);
    client.dispose();
  });

  it("bridges get/set/keys/delete/clear with prefix ordering and TTL across runs", async () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest } = createApiRequest(() => ({ status: 200, data: "" }));
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
    });

    const initial = await runFakeStorageOps(client, [
      { op: "set", key: "b:1", value: 1 },
      { op: "set", key: "a:1", value: 2 },
      { op: "set", key: "ttl:zero", value: "gone", ttlSec: 0 },
      { op: "set", key: "ttl:short", value: "soon", ttlSec: 0.015 },
      { op: "set", key: "x:1", value: [1, true, null] },
      { op: "keys", prefix: "" },
      { op: "keys", prefix: "a:" },
    ]);
    expect(initial[5]).toMatchObject({ ok: true });
    expect(initial[5].result).not.toContain("ttl:zero");
    expect(initial[5].result).toEqual(["a:1", "b:1", "ttl:short", "x:1"]);
    expect(initial[6]).toMatchObject({ ok: true, result: ["a:1"] });

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(await readFakeStorage(client, { op: "get", key: "ttl:zero" })).toMatchObject({ ok: true, result: undefined });
    expect(await readFakeStorage(client, { op: "get", key: "ttl:short" })).toMatchObject({ ok: true, result: undefined });
    expect(await readFakeStorage(client, { op: "get", key: "a:1" })).toMatchObject({ ok: true, result: 2 });
    expect(await readFakeStorage(client, { op: "keys", prefix: "" })).toMatchObject({ ok: true, result: ["a:1", "b:1", "x:1"] });

    const mutations = await runFakeStorageOps(client, [
      { op: "delete", key: "b:1" },
      { op: "get", key: "b:1" },
      { op: "clear" },
      { op: "keys" },
    ]);
    expect(mutations[0]).toMatchObject({ ok: true, result: undefined });
    expect(mutations[1]).toMatchObject({ ok: true, result: undefined });
    expect(mutations[2]).toMatchObject({ ok: true, result: undefined });
    expect(mutations[3]).toMatchObject({ ok: true, result: [] });
    client.dispose();
  });

  it("enforces the 64 KiB aggregate limit and the 256-key limit without leaking rejected writes", async () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest } = createApiRequest(() => ({ status: 200, data: "" }));
    const base = { workerUrl: WORKER_URL, pluginId: PLUGIN_ID, apiRequest, allowedApiHost: API_HOST };

    const bytesClient = createHppClient(base);
    const byteOps = await runFakeStorageOps(bytesClient, [
      { op: "set", key: "big", value: "x".repeat(40000) },
      { op: "set", key: "more", value: "y".repeat(30000) },
      { op: "set", key: "big", value: "z".repeat(50000) },
      { op: "set", key: "huge", value: "h".repeat(HPP_CLIENT_STORAGE_LIMITS.maxBytes + 1) },
    ]);
    expect(byteOps[0]).toMatchObject({ ok: true });
    expect(byteOps[1]).toMatchObject({ ok: false, error: { code: "hpp_storage_limit_exceeded" } });
    expect(byteOps[2]).toMatchObject({ ok: true });
    expect(byteOps[3]).toMatchObject({ ok: false, error: { code: "hpp_storage_too_large" } });
    const big = await readFakeStorage(bytesClient, { op: "get", key: "big" });
    expect(big).toMatchObject({ ok: true });
    expect(big.result).toHaveLength(50000);
    expect(await readFakeStorage(bytesClient, { op: "get", key: "more" })).toMatchObject({ ok: true, result: undefined });
    expect(await readFakeStorage(bytesClient, { op: "get", key: "huge" })).toMatchObject({ ok: true, result: undefined });
    bytesClient.dispose();

    const keysClient = createHppClient(base);
    const keyRun = startFakeStorageRun(keysClient);
    for (let index = 0; index < HPP_CLIENT_STORAGE_LIMITS.maxKeys; index += 1) {
      const response = emitStorage(keyRun.worker, { op: "set", key: `k:${index}`, value: index }, index + 1);
      expect(response, `key ${index}`).toMatchObject({ ok: true });
    }
    keyRun.worker.result({ items: [] });
    await expect(keyRun.promise).resolves.toEqual({ items: [] });

    const overflow = await readFakeStorage(keysClient, { op: "set", key: "overflow", value: 1 });
    expect(overflow).toMatchObject({ ok: false, error: { code: "hpp_storage_limit_exceeded" } });
    expect(await readFakeStorage(keysClient, { op: "get", key: "overflow" })).toMatchObject({ ok: true, result: undefined });
    expect(HPP_CLIENT_STORAGE_LIMITS).toEqual({ maxBytes: 65536, maxKeys: 256 });

    // A full store can be atomically replaced by one successful clear+set run.
    const replaced = await runFakeStorageOps(keysClient, [
      { op: "clear" },
      { op: "set", key: "fresh", value: 1 },
      { op: "keys" },
    ]);
    expect(replaced[0]).toMatchObject({ ok: true, result: undefined });
    expect(replaced[1]).toMatchObject({ ok: true, result: undefined });
    expect(replaced[2]).toMatchObject({ ok: true, result: ["fresh"] });
    expect(await readFakeStorage(keysClient, { op: "get", key: "fresh" })).toMatchObject({ ok: true, result: 1 });
    keysClient.dispose();

    // Two individually valid concurrent commits are rechecked against the
    // latest committed snapshot; the overflowing commit rejects and leaves the
    // already committed write intact.
    const mergeClient = createHppClient(base);
    const largeA = startFakeStorageRun(mergeClient);
    const largeB = startFakeStorageRun(mergeClient);
    expect(emitStorage(largeA.worker, { op: "set", key: "a", value: "a".repeat(40000) }, 1)).toMatchObject({ ok: true });
    expect(emitStorage(largeB.worker, { op: "set", key: "b", value: "b".repeat(30000) }, 1)).toMatchObject({ ok: true });
    largeB.worker.result({ items: [] });
    await expect(largeB.promise).resolves.toEqual({ items: [] });
    largeA.worker.result({ items: [] });
    await expect(largeA.promise).rejects.toMatchObject({ code: "hpp_storage_limit_exceeded" });
    const mergedA = await readFakeStorage(mergeClient, { op: "get", key: "a" });
    const mergedB = await readFakeStorage(mergeClient, { op: "get", key: "b" });
    expect(mergedA).toMatchObject({ ok: true, result: undefined });
    expect(mergedB).toMatchObject({ ok: true });
    expect(mergedB.result).toHaveLength(30000);
    mergeClient.dispose();

    // A failing clear keeps its rollback capacity reserved so concurrent writes
    // can never push the combined store past 64 KiB on rollback.
    const rollbackClient = createHppClient(base);
    await runFakeStorageOps(rollbackClient, [{ op: "set", key: "large", value: "x".repeat(40000) }]);
    const clearing = startFakeStorageRun(rollbackClient);
    expect(emitStorage(clearing.worker, { op: "clear" }, 1)).toMatchObject({ ok: true });
    const competing = startFakeStorageRun(rollbackClient);
    const blocked = emitStorage(competing.worker, { op: "set", key: "other", value: "y".repeat(30000) }, 1);
    expect(blocked).toMatchObject({ ok: false, error: { code: "hpp_storage_limit_exceeded" } });
    competing.worker.result({ items: [] });
    await expect(competing.promise).resolves.toEqual({ items: [] });
    clearing.worker.fail("hpp_execution_error", "clear failed");
    await expect(clearing.promise).rejects.toMatchObject({ code: "hpp_execution_error" });
    const restored = await readFakeStorage(rollbackClient, { op: "get", key: "large" });
    expect(restored).toMatchObject({ ok: true });
    expect(restored.result).toHaveLength(40000);
    rollbackClient.dispose();
  });

  it("rolls back failed, aborted, timed-out and stale runs while preserving concurrent writes", async () => {
    installGlobalWorker(FakeWorker);
    const { apiRequest, calls } = createApiRequest(() => {
      throw new Error("hg.storage must never call apiRequest");
    });
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
      maxConcurrent: 2,
    });

    // Timeout rolls back and disables the old handler.
    const timed = startFakeStorageRun(client, { timeoutMs: 20 });
    expect(emitStorage(timed.worker, { op: "set", key: "tmp", value: 1 }, 1)).toMatchObject({ ok: true });
    const staleHandler = timed.worker.onmessage;
    await expect(timed.promise).rejects.toMatchObject({ code: "hpp_timeout" });
    expect(timed.worker.onmessage).toBeNull();
    expect(() => staleHandler?.({
      data: { type: "hpp-storage-request", id: timed.worker.run.id, storageId: 2, request: { op: "set", key: "stale", value: 1 } },
    })).not.toThrow();
    expect(await readFakeStorage(client, { op: "get", key: "tmp" })).toMatchObject({ ok: true, result: undefined });
    expect(await readFakeStorage(client, { op: "get", key: "stale" })).toMatchObject({ ok: true, result: undefined });

    // Abort rolls back tentative writes.
    const aborted = new AbortController();
    const abortedRun = startFakeStorageRun(client, { signal: aborted.signal });
    expect(emitStorage(abortedRun.worker, { op: "set", key: "aborted", value: 1 }, 1)).toMatchObject({ ok: true });
    aborted.abort();
    await expect(abortedRun.promise).rejects.toMatchObject({ code: "hpp_aborted" });
    expect(await readFakeStorage(client, { op: "get", key: "aborted" })).toMatchObject({ ok: true, result: undefined });

    // Wrong run ids are ignored and duplicate storageIds fail without writing.
    const duplicate = startFakeStorageRun(client);
    duplicate.worker.emit({
      type: "hpp-storage-request",
      id: duplicate.worker.run.id + 1,
      storageId: 1,
      request: { op: "set", key: "wrong", value: 1 },
    });
    expect(duplicate.worker.storageResults).toHaveLength(0);
    expect(emitStorage(duplicate.worker, { op: "set", key: "dup", value: 1 }, 1)).toMatchObject({ ok: true });
    expect(emitStorage(duplicate.worker, { op: "set", key: "dup:two", value: 2 }, 1)).toMatchObject({
      ok: false,
      error: { code: "hpp_storage_invalid_request" },
    });
    duplicate.worker.fail("hpp_execution_error", "boom");
    await expect(duplicate.promise).rejects.toMatchObject({ code: "hpp_execution_error" });
    expect(await readFakeStorage(client, { op: "get", key: "wrong" })).toMatchObject({ ok: true, result: undefined });
    expect(await readFakeStorage(client, { op: "get", key: "dup" })).toMatchObject({ ok: true, result: undefined });
    expect(await readFakeStorage(client, { op: "get", key: "dup:two" })).toMatchObject({ ok: true, result: undefined });

    // Concurrent distinct keys: one failing run must not delete the committed other key.
    const runA = startFakeStorageRun(client);
    const runB = startFakeStorageRun(client);
    expect(emitStorage(runA.worker, { op: "set", key: "a", value: 1 }, 1)).toMatchObject({ ok: true });
    expect(emitStorage(runB.worker, { op: "set", key: "b", value: 2 }, 1)).toMatchObject({ ok: true });
    runB.worker.result({ items: [] });
    await expect(runB.promise).resolves.toEqual({ items: [] });
    runA.worker.fail("hpp_execution_error", "fail A");
    await expect(runA.promise).rejects.toMatchObject({ code: "hpp_execution_error" });
    expect(await readFakeStorage(client, { op: "get", key: "a" })).toMatchObject({ ok: true, result: undefined });
    expect(await readFakeStorage(client, { op: "get", key: "b" })).toMatchObject({ ok: true, result: 2 });

    // Newer write to the same key survives rollback of an older failed run.
    const runC = startFakeStorageRun(client);
    const runD = startFakeStorageRun(client);
    expect(emitStorage(runC.worker, { op: "set", key: "shared", value: "C" }, 1)).toMatchObject({ ok: true });
    expect(emitStorage(runD.worker, { op: "set", key: "shared", value: "D" }, 1)).toMatchObject({ ok: true });
    runD.worker.result({ items: [] });
    await expect(runD.promise).resolves.toEqual({ items: [] });
    runC.worker.fail("hpp_execution_error", "fail C");
    await expect(runC.promise).rejects.toMatchObject({ code: "hpp_execution_error" });
    expect(await readFakeStorage(client, { op: "get", key: "shared" })).toMatchObject({ ok: true, result: "D" });

    // Two overlapping failed creates must not resurrect each other's uncommitted value.
    const failFirst = startFakeStorageRun(client);
    const failSecond = startFakeStorageRun(client);
    expect(emitStorage(failFirst.worker, { op: "set", key: "ghost", value: 1 }, 1)).toMatchObject({ ok: true });
    expect(emitStorage(failSecond.worker, { op: "set", key: "ghost", value: 2 }, 1)).toMatchObject({ ok: true });
    failFirst.worker.fail("hpp_execution_error", "fail first");
    await expect(failFirst.promise).rejects.toMatchObject({ code: "hpp_execution_error" });
    failSecond.worker.fail("hpp_execution_error", "fail second");
    await expect(failSecond.promise).rejects.toMatchObject({ code: "hpp_execution_error" });
    expect(await readFakeStorage(client, { op: "get", key: "ghost" })).toMatchObject({ ok: true, result: undefined });

    // Clearing in a failing run restores prior values and keeps concurrent additions.
    await runFakeStorageOps(client, [{ op: "set", key: "keep", value: "old" }]);
    const clearRun = startFakeStorageRun(client);
    const concurrentRun = startFakeStorageRun(client);
    expect(emitStorage(clearRun.worker, { op: "clear" }, 1)).toMatchObject({ ok: true });
    expect(emitStorage(concurrentRun.worker, { op: "set", key: "concurrent", value: "kept" }, 1)).toMatchObject({ ok: true });
    concurrentRun.worker.result({ items: [] });
    await expect(concurrentRun.promise).resolves.toEqual({ items: [] });
    clearRun.worker.fail("hpp_execution_error", "fail clear");
    await expect(clearRun.promise).rejects.toMatchObject({ code: "hpp_execution_error" });
    expect(await readFakeStorage(client, { op: "get", key: "keep" })).toMatchObject({ ok: true, result: "old" });
    expect(await readFakeStorage(client, { op: "get", key: "concurrent" })).toMatchObject({ ok: true, result: "kept" });
    expect(calls).toHaveLength(0);
    client.dispose();
  });
});

describe("HPP built Worker end-to-end", () => {
  it("keeps the request-header allowlist in sync with the QuickJS runtime", () => {
    expect(HPP_CLIENT_ALLOWED_REQUEST_HEADERS).toEqual(["accept", "content-type"]);
    expect(HPP_HTTP_ALLOWED_REQUEST_HEADERS).toEqual(["accept", "content-type"]);
  });

  it("never exposes page fetch/apiRequest to plugin code and sends only allowlisted proxy payloads", async () => {
    installGlobalWorker(BuiltWorkerHarness);
    const calls: ApiCall[] = [];
    const apiRequest: ClientOptions["apiRequest"] = async (requestPath, options) => {
      calls.push({ path: requestPath, options });
      if (requestPath !== PROXY_PATH) throw new Error(`unexpected proxy path: ${requestPath}`);
      return { status: 200, headers: { "content-type": "application/json" }, data: { ok: 1 } };
    };
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
    });
    const source = asyncSearchPlugin(`
      const exposed = [
        typeof fetch,
        typeof apiRequest,
        typeof globalThis.fetch,
        typeof globalThis.apiRequest,
        typeof hg.apiRequest,
        Object.keys(hg).sort().join("+")
      ].join("|");
      const res = await hg.http.fetch({ url: "https://api.example.test/data", responseType: "json" });
      return { items: [{ id: "m1", title: exposed, tags: [String(res.data.ok)] }] };
    `);
    const result = await client.search(source, { query: "x" });
    expect(result).toEqual({
      items: [{ id: "m1", title: "undefined|undefined|undefined|undefined|undefined|PluginError+codec+endpoint+html+http+log+settings+storage", tags: ["1"] }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe(PROXY_PATH);
    expect(calls[0].options.method).toBe("POST");
    expect((calls[0].options as any).signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(calls[0].options.body).sort()).toEqual(["body", "headers", "method", "responseType", "url"]);
    expect(JSON.stringify(calls[0].options)).not.toMatch(/cookie|authorization|csrf|apiRequest/i);
    client.dispose();
  });

  it("runs bounded hg.codec conversions inside the real built Worker without proxy calls", async () => {
    installGlobalWorker(BuiltWorkerHarness);
    let proxyCalls = 0;
    const apiRequest: ClientOptions["apiRequest"] = async () => {
      proxyCalls += 1;
      throw new Error("codec must not invoke the HTTP bridge");
    };
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
    });
    const sample = "中文 🚀 café";
    const expectedBase64 = Buffer.from(sample, "utf8").toString("base64");
    const expectedHex = Buffer.from(sample, "utf8").toString("hex");
    const source = asyncSearchPlugin(`
      const sample = ${JSON.stringify(sample)};
      const bytes = hg.codec.utf8Encode(sample);
      const base64 = hg.codec.base64Encode(bytes);
      const hex = hg.codec.hexEncode(bytes);
      const base64Text = hg.codec.utf8Decode(hg.codec.base64Decode(base64));
      const hexText = hg.codec.utf8Decode(hg.codec.hexDecode(hex));
      let invalid = "unexpected";
      try {
        hg.codec.base64Decode("***");
      } catch (error) {
        invalid = error && error.code === "INVALID_ARGUMENT" ? "guarded" : "unexpected";
      }
      return {
        items: [{
          id: "codec",
          title: [base64Text === sample, hexText === sample, base64, hex, invalid].join("|")
        }]
      };
    `);
    const result = await client.search(source, { query: "x" });
    expect(result).toEqual({
      items: [{ id: "codec", title: `true|true|${expectedBase64}|${expectedHex}|guarded` }],
    });
    expect(proxyCalls).toBe(0);
    client.dispose();
  });

  it("runs a real built Worker for JSON and base64 arrayBuffer responses and strips sensitive headers", async () => {
    installGlobalWorker(BuiltWorkerHarness);
    const calls: ApiCall[] = [];
    const apiRequest: ClientOptions["apiRequest"] = async (requestPath, options) => {
      calls.push({ path: requestPath, options });
      if (requestPath !== PROXY_PATH) throw new Error(`unexpected proxy path: ${requestPath}`);
      const url = String(options.body.url);
      if (url === "https://api.example.test/search") {
        return {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie": "sid=secret",
            authorization: "Bearer secret",
            "x-secret": "leak",
          },
          data: { title: "Found", n: 7 },
        };
      }
      if (url === "https://api.example.test/bin") {
        return {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
          bodyBase64: Buffer.from([1, 2, 3, 4]).toString("base64"),
        };
      }
      throw new Error(`unexpected URL: ${url}`);
    };
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
    });
    const source = asyncSearchPlugin(`
      const res = await hg.http.fetch({
        url: "https://api.example.test/search",
        headers: { Accept: "application/json" },
        responseType: "json"
      });
      const bin = await hg.http.fetch({ url: "https://api.example.test/bin", responseType: "arrayBuffer" });
      const bytes = new Uint8Array(bin.data);
      const headerNames = Object.keys(res.headers).sort().join(",");
      return {
        items: [{
          id: "m" + res.data.n,
          title: res.data.title + "|" + headerNames + "|" + Array.from(bytes).join("") + "|" + bytes.byteLength
        }]
      };
    `);
    const result = await client.search(source, { query: "q" });
    expect(result).toEqual({ items: [{ id: "m7", title: "Found|content-type|1234|4" }] });
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.path).toBe(PROXY_PATH);
      expect(call.options.method).toBe("POST");
      expect(Object.keys(call.options.body).sort()).toEqual(["body", "headers", "method", "responseType", "url"]);
    }
    expect(calls[0].options.body).toEqual({
      url: "https://api.example.test/search",
      method: "GET",
      headers: { accept: "application/json" },
      body: null,
      responseType: "json",
    });
    expect(calls[1].options.body).toMatchObject({
      url: "https://api.example.test/bin",
      method: "GET",
      responseType: "arrayBuffer",
      body: null,
    });
    expect(JSON.stringify(calls)).not.toMatch(/set-cookie|sid=secret|Bearer secret|x-secret/i);
    client.dispose();
  });

  it("rejects host mismatch, forbidden headers, non-200 status and unsupported arrayBuffer through the real built Worker", async () => {
    installGlobalWorker(BuiltWorkerHarness);
    const calls: ApiCall[] = [];
    const apiRequest: ClientOptions["apiRequest"] = async (requestPath, options) => {
      calls.push({ path: requestPath, options });
      const url = String(options.body.url);
      if (url.endsWith("/status201")) return { status: 201, data: {} };
      if (url.endsWith("/no-bin")) return { status: 200, data: "text-not-bytes" };
      return { status: 200, headers: {}, data: {} };
    };
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
    });

    const hostMismatch = asyncSearchPlugin(`
      await hg.http.fetch({ url: "https://evil.example/x", responseType: "json" });
      return { items: [] };
    `);
    await expect(client.search(hostMismatch, { query: "x" })).rejects.toMatchObject({ code: "hpp_http_host_not_allowed" });
    expect(calls).toHaveLength(0);

    const forbiddenHeader = asyncSearchPlugin(`
      await hg.http.fetch({ url: "https://api.example.test/x", headers: { Cookie: "sid=1" }, responseType: "json" });
      return { items: [] };
    `);
    await expect(client.search(forbiddenHeader, { query: "x" })).rejects.toMatchObject({ code: "hpp_http_header_not_allowed" });
    expect(calls).toHaveLength(0);

    const status201 = asyncSearchPlugin(`
      await hg.http.fetch({ url: "https://api.example.test/status201", responseType: "json" });
      return { items: [] };
    `);
    await expect(client.search(status201, { query: "x" })).rejects.toMatchObject({ code: "hpp_http_status_not_allowed" });
    expect(calls).toHaveLength(1);

    const unsupportedBin = asyncSearchPlugin(`
      await hg.http.fetch({ url: "https://api.example.test/no-bin", responseType: "arrayBuffer" });
      return { items: [] };
    `);
    await expect(client.search(unsupportedBin, { query: "x" })).rejects.toMatchObject({ code: "hpp_http_unsupported_response_type" });
    expect(calls).toHaveLength(2);
    client.dispose();
  });

  it("binds real built Worker HTTP results to run id and httpId and ignores mismatched messages", async () => {
    installGlobalWorker(BuiltWorkerHarness);
    const worker = new BuiltWorkerHarness(WORKER_URL);
    const messages: any[] = [];
    worker.onmessage = (event) => {
      messages.push(event.data);
    };
    const source = asyncSearchPlugin(`
      const res = await hg.http.fetch({ url: "https://api.example.test/q", responseType: "json" });
      return { items: [{ id: "m1", title: res.data.title }] };
    `);
    worker.postMessage({ type: "runHpp", id: 7, code: source, method: "search.search", params: { query: "x" } });
    await waitUntil(() => messages.some((message) => message.type === "hpp-http-request" && message.id === 7));
    const request = messages.find((message) => message.type === "hpp-http-request" && message.id === 7);
    expect(request.httpId).toBe(1);

    // Wrong run id and wrong httpId must be ignored by the Worker.
    worker.postMessage({
      type: "hpp-http-result",
      id: 8,
      httpId: 1,
      ok: true,
      response: { status: 200, headers: {}, body: JSON.stringify({ title: "WRONG" }) },
    });
    worker.postMessage({
      type: "hpp-http-result",
      id: 7,
      httpId: 99,
      ok: true,
      response: { status: 200, headers: {}, body: JSON.stringify({ title: "WRONG" }) },
    });
    await flush(80);
    expect(messages.some((message) => message.type === "hpp-result")).toBe(false);

    worker.postMessage({
      type: "hpp-http-result",
      id: 7,
      httpId: 1,
      ok: true,
      response: { status: 200, headers: {}, body: JSON.stringify({ title: "RIGHT" }) },
    });
    await waitUntil(() => messages.some((message) => message.type === "hpp-result" && message.id === 7));
    const result = messages.find((message) => message.type === "hpp-result" && message.id === 7);
    expect(result).toMatchObject({ ok: true, result: { items: [{ id: "m1", title: "RIGHT" }] } });
    worker.terminate();
  });

  it("times out a real built Worker run, terminates it, and ignores the late proxy response", async () => {
    installGlobalWorker(BuiltWorkerHarness);
    let release: (() => void) | undefined;
    let started!: () => void;
    const inFlight = new Promise<void>(resolve => { started = resolve; });
    const apiRequest: ClientOptions["apiRequest"] = async () => {
      started();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { status: 200, headers: {}, data: { title: "late" } };
    };
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
    });
    const source = asyncSearchPlugin(`
      const res = await hg.http.fetch({ url: "https://api.example.test/slow", responseType: "json" });
      return { items: [{ id: "m1", title: res.data.title }] };
    `);
    // Keep the actual Worker and proxy bridge. Only advance the parent
    // deadline once the Worker has finished cold start and asked for HTTP.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const run = client.search(source, { query: "x" }, { timeoutMs: 150 });
      await Promise.race([inFlight, run.then(() => { throw new Error("unexpected result"); })]);
      const harness = BuiltWorkerHarness.instances[BuiltWorkerHarness.instances.length - 1];
      vi.advanceTimersByTime(149);
      expect(harness.terminated).toBe(false);
      const expired = expect(run).rejects.toMatchObject({ code: "hpp_timeout" });
      vi.advanceTimersByTime(1);
      await expired;
      expect(harness.terminated).toBe(true);
      release?.();
      await vi.advanceTimersByTimeAsync(30);
      await expect(run).rejects.toMatchObject({ code: "hpp_timeout" });
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("runs at most two real built Workers concurrently and starts queued work as runs finish", async () => {
    installGlobalWorker(BuiltWorkerHarness);
    const releases = new Map<string, () => void>();
    const started: string[] = [];
    const apiRequest: ClientOptions["apiRequest"] = async (requestPath, options) => {
      expect(requestPath).toBe(PROXY_PATH);
      const runKey = new URL(String(options.body.url)).searchParams.get("run") ?? "";
      started.push(runKey);
      await new Promise<void>((resolve) => {
        releases.set(runKey, resolve);
      });
      return { status: 200, headers: {}, data: { title: runKey } };
    };
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
      maxConcurrent: 2,
      maxQueue: 2,
    });
    const source = asyncSearchPlugin(`
      const res = await hg.http.fetch({
        url: "https://api.example.test/q?run=" + params.query,
        responseType: "json"
      });
      return { items: [{ id: "m1", title: res.data.title }] };
    `);
    const runs = [
      client.search(source, { query: "a" }),
      client.search(source, { query: "b" }),
      client.search(source, { query: "c" }),
    ];
    await waitUntil(() => started.length === 2);
    expect(BuiltWorkerHarness.instances).toHaveLength(2);
    const first = started[0];
    releases.get(first)?.();
    await runs[first === "a" ? 0 : 1];
    await waitUntil(() => started.length === 3);
    expect(BuiltWorkerHarness.instances).toHaveLength(3);
    expect(started[2]).toBe("c");
    for (const key of ["a", "b", "c"]) releases.get(key)?.();
    const results = await Promise.all(runs);
    expect(results.map((result) => result.items[0].title)).toEqual(["a", "b", "c"]);
    for (const harness of BuiltWorkerHarness.instances) expect(harness.terminated).toBe(true);
    client.dispose();
  });

  it("enforces the cumulative HTTP response node budget in the real built Worker", async () => {
    installGlobalWorker(BuiltWorkerHarness);
    const parsedArray: unknown = JSON.parse(JSON.stringify(Array.from({ length: 80_000 }, (_, index) => index)));
    let proxyCalls = 0;
    const apiRequest: ClientOptions["apiRequest"] = async (requestPath) => {
      expect(requestPath).toBe(PROXY_PATH);
      proxyCalls += 1;
      return { status: 200, headers: { "content-type": "application/json" }, data: parsedArray };
    };
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
    });
    const source = asyncSearchPlugin(`
      for (let i = 0; i < 12; i++) {
        await hg.http.fetch({ url: "https://api.example.test/a" + i, responseType: "json" });
      }
      return { items: [] };
    `);
    await expect(client.search(source, { query: "x" })).rejects.toMatchObject({ code: "hpp_response_budget_exceeded" });
    expect(proxyCalls).toBe(3);
    client.dispose();
  });

  it("injects declared settings through the real built Worker for success, failure, and timeout without real network", async () => {
    installGlobalWorker(BuiltWorkerHarness);
    const calls: ApiCall[] = [];
    let timeoutSignal: AbortSignal | undefined;
    const apiRequest: ClientOptions["apiRequest"] = async (requestPath, options) => {
      calls.push({ path: requestPath, options });
      if (requestPath !== PROXY_PATH) throw new Error(`unexpected proxy path: ${requestPath}`);
      const url = String(options.body.url);
      if (url.includes("q=fail")) return { status: 502, headers: {}, data: {} };
      if (url.includes("q=timeout")) {
        timeoutSignal = (options as unknown as { signal?: AbortSignal }).signal;
        return new Promise(() => {});
      }
      return { status: 200, headers: { "content-type": "application/json" }, data: { title: "通过设置命中" } };
    };
    const source = `export const meta = {
  id: "demo",
  name: "Demo",
  version: "1.2.3",
  protocol: 1,
  settings: [
    { key: "mirror", type: "text", label: "站点", default: "https://api.example.test" },
    { key: "pageSize", type: "number", label: "数量", default: 20, min: 1, max: 50 },
    { key: "enabled", type: "switch", label: "开关", default: true },
    { key: "label", type: "select", label: "线路", default: "a", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
  ],
};
export default function (hg) {
  return {
    search: {
      async search(params, ctx) {
        const mirror = hg.settings.get("mirror");
        const pageSize = hg.settings.get("pageSize");
        const enabled = hg.settings.get("enabled");
        const label = hg.settings.get("label");
        const timeoutMs = params.query === "timeout" ? 20 : 500;
        try {
          const res = await hg.http.fetch({
            url: mirror + "/search?q=" + encodeURIComponent(params.query) + "&size=" + pageSize + "&on=" + enabled + "&label=" + label,
            responseType: "json",
            timeoutMs,
            signal: ctx.signal,
          });
          return { items: [{ id: "m1", title: res.data.title + "|" + Object.keys(hg.settings.getAll()).sort().join(",") }] };
        } catch (error) {
          const code = String(error && error.message || error).split(":")[1] || "unknown";
          return { items: [{ id: "fallback", title: "fallback:" + code }] };
        }
      },
    },
  };
}`;
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
      settings: { mirror: "https://api.example.test", pageSize: 35, enabled: false, label: "b", undeclared: "ignored" },
    });
    try {
      const probe = await client.probe(source);
      expect(probe.meta.settings).toEqual([
        { key: "mirror", type: "text", label: "站点", default: "https://api.example.test" },
        { key: "pageSize", type: "number", label: "数量", default: 20, min: 1, max: 50 },
        { key: "enabled", type: "switch", label: "开关", default: true },
        { key: "label", type: "select", label: "线路", default: "a", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
      ]);
      expect(calls).toHaveLength(0);

      const success = await client.search(source, { query: "space" });
      expect(success).toEqual({ items: [{ id: "m1", title: "通过设置命中|enabled,label,mirror,pageSize" }] });
      expect(calls).toHaveLength(1);
      expect(calls[0].path).toBe(PROXY_PATH);
      expect(calls[0].options.method).toBe("POST");
      expect(calls[0].options.body.url).toBe("https://api.example.test/search?q=space&size=35&on=false&label=b");
      expect(Object.keys(calls[0].options.body).sort()).toEqual(["body", "headers", "method", "responseType", "url"]);
      expect(JSON.stringify(calls[0].options.body)).not.toContain("undeclared");

      const failure = await client.search(source, { query: "fail" });
      expect(failure).toEqual({ items: [{ id: "fallback", title: "fallback:hpp_http_status_not_allowed" }] });
      expect(calls).toHaveLength(2);

      const timeout = await client.search(source, { query: "timeout" });
      expect(timeout).toEqual({ items: [{ id: "fallback", title: "fallback:hpp_http_timeout" }] });
      expect(calls).toHaveLength(3);
      expect(timeoutSignal).toBeInstanceOf(AbortSignal);
      expect(timeoutSignal?.aborted).toBe(true);
    } finally {
      client.dispose();
    }

    // A crafted page->Worker message still cannot inject credential keys: the runtime rejects it.
    const worker = new BuiltWorkerHarness(WORKER_URL);
    const messages: any[] = [];
    worker.onmessage = (event) => {
      messages.push(event.data);
    };
    worker.postMessage({ type: "runHpp", id: 1, code: source, method: "search.search", params: { query: "x" }, settings: { token: "abc" } });
    await waitUntil(() => messages.some((message) => message.type === "hpp-result" && message.id === 1));
    expect(messages.find((message) => message.type === "hpp-result" && message.id === 1)).toMatchObject({
      ok: false,
      error: { code: "hpp_invalid_settings" },
    });
    worker.terminate();
  });

  it("runs the compiled Worker self-write hg.storage sample across runs, TTL, failures and clear", async () => {
    installGlobalWorker(BuiltWorkerHarness);
    const { apiRequest, calls } = createApiRequest(() => {
      throw new Error("hg.storage must never call apiRequest");
    });
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
    });
    const writer = asyncSearchPlugin(`
      const missing = await hg.storage.get("sample:missing");
      const before = await hg.storage.get("sample:count");
      const next = (typeof before === "number" ? before : 0) + 1;
      await hg.storage.set("sample:count", next, { ttlSec: 60 });
      await hg.storage.set("sample:obj", { title: "缓存", nested: [1, true, null] });
      await hg.storage.set("sample:zero", "gone", { ttlSec: 0 });
      return { items: [{ id: "w", title: [typeof missing, next, Object.keys(hg.storage).sort().join(","), Object.isFrozen(hg.storage)].join("|") }] };
    `);
    const reader = asyncSearchPlugin(`
      const count = await hg.storage.get("sample:count");
      const obj = await hg.storage.get("sample:obj");
      const zero = await hg.storage.get("sample:zero");
      const keys = await hg.storage.keys("sample:");
      return { items: [{ id: "r", title: [count, obj.title, obj.nested.join(","), typeof zero, keys.join(",")].join("|") }] };
    `);
    try {
      const first = await client.search(writer, { query: "1" });
      expect(first.items[0].title).toBe("undefined|1|clear,delete,get,keys,set|true");
      const second = await client.search(writer, { query: "2" });
      expect(second.items[0].title).toBe("undefined|2|clear,delete,get,keys,set|true");
      const read = await client.search(reader, { query: "1" });
      expect(read.items[0].title).toBe("2|缓存|1,true,|undefined|sample:count,sample:obj");

      const failing = asyncSearchPlugin(`
        await hg.storage.set("sample:rollback", { hidden: true });
        throw new Error("boom");
      `);
      await expect(client.search(failing, { query: "x" })).rejects.toMatchObject({ code: "hpp_execution_error" });
      const afterFailure = await client.search(asyncSearchPlugin(`
        const value = await hg.storage.get("sample:rollback");
        return { items: [{ id: "f", title: typeof value }] };
      `), { query: "x" });
      expect(afterFailure.items[0].title).toBe("undefined");

      const mutate = asyncSearchPlugin(`
        await hg.storage.delete("sample:count");
        const afterDelete = await hg.storage.keys("sample:");
        await hg.storage.set("sample:ttl", "soon", { ttlSec: 0.02 });
        return { items: [{ id: "m", title: afterDelete.join(",") }] };
      `);
      expect((await client.search(mutate, { query: "x" })).items[0].title).toBe("sample:obj");
      await new Promise((resolve) => setTimeout(resolve, 40));
      const afterTtl = await client.search(asyncSearchPlugin(`
        const value = await hg.storage.get("sample:ttl");
        return { items: [{ id: "t", title: typeof value }] };
      `), { query: "x" });
      expect(afterTtl.items[0].title).toBe("undefined");

      await client.search(asyncSearchPlugin(`
        await hg.storage.clear();
        return { items: [] };
      `), { query: "x" });
      const afterClear = await client.search(asyncSearchPlugin(`
        const keys = await hg.storage.keys();
        return { items: [{ id: "c", title: "count:" + keys.length }] };
      `), { query: "x" });
      expect(afterClear.items[0].title).toBe("count:0");
      expect(calls).toHaveLength(0);
    } finally {
      client.dispose();
    }
  });

  it("preserves concurrent compiled Worker storage writes and enforces runtime credential/size validation", async () => {
    installGlobalWorker(BuiltWorkerHarness);
    const { apiRequest, calls } = createApiRequest(() => {
      throw new Error("hg.storage must never call apiRequest");
    });
    const client = createHppClient({
      workerUrl: WORKER_URL,
      pluginId: PLUGIN_ID,
      apiRequest,
      allowedApiHost: API_HOST,
      maxConcurrent: 2,
    });
    const concurrent = asyncSearchPlugin(`
      const key = "sample:" + params.query;
      const before = await hg.storage.get(key);
      const value = String(params.query) + ":" + typeof before;
      await hg.storage.set(key, value);
      return { items: [{ id: params.query, title: String(await hg.storage.get(key)) }] };
    `);
    try {
      const results = await Promise.all([
        client.search(concurrent, { query: "a" }),
        client.search(concurrent, { query: "b" }),
      ]);
      expect(results[0].items[0].title).toBe("a:undefined");
      expect(results[1].items[0].title).toBe("b:undefined");
      const keys = await client.search(asyncSearchPlugin(`
        const all = await hg.storage.keys("sample:");
        return { items: [{ id: "k", title: all.join(",") }] };
      `), { query: "x" });
      expect(keys.items[0].title).toBe("sample:a,sample:b");

      const invalid = await client.search(asyncSearchPlugin(`
        try {
          await hg.storage.set("token", "x");
          return { items: [{ id: "bad", title: "accepted" }] };
        } catch (error) {
          return { items: [{ id: "err", title: String(error && error.message || error) }] };
        }
      `), { query: "x" });
      expect(invalid.items[0].title).toContain("hpp_storage_credentials_not_allowed");

      const oversized = await client.search(asyncSearchPlugin(`
        try {
          await hg.storage.set("big", "x".repeat(66000));
          return { items: [{ id: "bad", title: "accepted" }] };
        } catch (error) {
          return { items: [{ id: "err", title: String(error && error.message || error) }] };
        }
      `), { query: "x" });
      expect(oversized.items[0].title).toContain("hpp_storage_too_large");
      expect(calls).toHaveLength(0);
    } finally {
      client.dispose();
    }
  });

  it("keeps the compiled Worker compatible with legacy runHpp messages that omit storage", async () => {
    installGlobalWorker(BuiltWorkerHarness);
    const worker = new BuiltWorkerHarness(WORKER_URL);
    const messages: any[] = [];
    worker.onmessage = (event) => {
      messages.push(event.data);
    };
    const source = asyncSearchPlugin(`
      return { items: [{ id: "legacy", title: typeof hg.storage + "|" + Object.keys(hg).sort().join("+") }] };
    `);
    worker.postMessage({ type: "runHpp", id: 41, code: source, method: "search.search", params: { query: "x" } });
    await waitUntil(() => messages.some((message) => message.type === "hpp-result" && message.id === 41));
    expect(messages.find((message) => message.type === "hpp-result" && message.id === 41)).toMatchObject({
      ok: true,
      result: {
        items: [{ id: "legacy", title: "undefined|PluginError+codec+endpoint+html+http+log+settings" }],
      },
    });
    worker.terminate();
  });
});
