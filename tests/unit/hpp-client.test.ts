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
};
type ClientModule = {
  createHppClient(options: ClientOptions): Client;
  HppClientError: new (code: string, message: string) => Error & { code: string };
  HPP_CLIENT_ALLOWED_REQUEST_HEADERS: readonly string[];
};

let createHppClient: ClientModule["createHppClient"];
let HPP_CLIENT_ALLOWED_REQUEST_HEADERS: readonly string[];

beforeAll(async () => {
  const clientUrl = pathToFileURL(path.join(PROJECT_ROOT, "public", "assets", "hpp-client.js")).href;
  const mod = (await import(/* @vite-ignore */ clientUrl)) as ClientModule;
  createHppClient = mod.createHppClient;
  HPP_CLIENT_ALLOWED_REQUEST_HEADERS = mod.HPP_CLIENT_ALLOWED_REQUEST_HEADERS;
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
  result(result: unknown): void {
    this.emit({ type: "hpp-result", id: this.run.id, ok: true, result });
  }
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
      items: [{ id: "m1", title: "undefined|undefined|undefined|undefined|undefined|PluginError+codec+endpoint+html+http+log", tags: ["1"] }],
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
});
