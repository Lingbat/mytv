import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Deployment template is plain ESM and intentionally has no declaration file.
import { handleRequest } from "../../deploy/lx-bridge/src/index.mjs";

const WINDOW = "w-0123456789ab";
const TOKEN = `test-token-${"a".repeat(40)}`;
const USER = "synthetic-user";
const SECRET = "CANARY_SECRET";

interface BridgeEnv {
  LX_TOKEN?: string;
  LX_VPC?: {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response;
  };
  MYTV_EGRESS_WINDOW?: string;
}

let lines: string[] = [];

function parseEvents(): any[] {
  return lines.map((line) => {
    expect(line).not.toContain("\n");
    return JSON.parse(line);
  });
}

function assertExactShape(event: any, layer = "lx_bridge") {
  expect(Object.keys(event)).toEqual([
    "schema",
    "window",
    "layer",
    "kind",
    "requests",
    "bytes",
    "blocked",
  ]);
  expect(event.schema).toBe("mytv.egress.v1");
  expect(event.window).toBe(WINDOW);
  expect(event.layer).toBe(layer);
  expect(["media", "control", "unknown"]).toContain(event.kind);
  expect(Number.isSafeInteger(event.requests) && event.requests >= 0).toBe(true);
  expect(Number.isSafeInteger(event.blocked) && event.blocked >= 0).toBe(true);
  expect(event.bytes === null || (Number.isSafeInteger(event.bytes) && event.bytes >= 0)).toBe(true);
}

function assertNoLeak(line: string) {
  expect(line).not.toMatch(/lx-resolver\.internal|localhost|CANARY|synthetic-user|test-token|Bearer|https?:\/\//i);
}

function request(
  path: string,
  init: { method?: string; body?: string; headers?: Record<string, string>; host?: string } = {},
): Request {
  const headers = new Headers(init.headers || {});
  if (init.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (!headers.has("x-mytv-user")) headers.set("x-mytv-user", USER);
  return new Request(`https://${init.host || "lx-resolver.internal"}${path}`, {
    method: init.method || "GET",
    headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}

function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return request(path, { method: "POST", body: JSON.stringify(body), headers });
}

function envWith(
  upstream: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response,
  window: string | null = WINDOW,
): BridgeEnv & { LX_VPC: { fetch: ReturnType<typeof vi.fn> } } {
  return {
    LX_TOKEN: TOKEN,
    LX_VPC: { fetch: vi.fn(upstream) },
    ...(window === null ? {} : { MYTV_EGRESS_WINDOW: window }),
  };
}

function jsonResponse(body: unknown, status = 200, contentType = "application/json; charset=utf-8"): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": contentType } });
}

beforeEach(() => {
  lines = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    expect(args).toHaveLength(1);
    expect(typeof args[0]).toBe("string");
    lines.push(String(args[0]));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LX Bridge egress telemetry", () => {
  it("is silent and unchanged when MYTV_EGRESS_WINDOW is absent or invalid", async () => {
    for (const window of [null, "", "bad", "w-123", "W-0123456789ab", ` ${WINDOW}`]) {
      lines = [];
      const env = envWith(async () => jsonResponse({ ok: true }), window);
      const response = await handleRequest(request("/v1/health"), env);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(env.LX_VPC.fetch).toHaveBeenCalledTimes(1);
      expect(lines).toEqual([]);
    }
  });

  it("counts a normal control response once with actual response bytes and no labels", async () => {
    const upstreamBody = JSON.stringify({ ok: true, note: "CANARY", text: "控制✓" });
    const env = envWith(async () => new Response(upstreamBody, {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8", "x-upstream-secret": "CANARY" },
    }));
    const response = await handleRequest(
      post("/v1/search", { keyword: "CANARY", token: "CANARY" }, {
        authorization: "Bearer CANARY",
        cookie: "CANARY=CANARY",
      }),
      env,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(upstreamBody);
    expect(env.LX_VPC.fetch).toHaveBeenCalledTimes(1);
    const parsed = parseEvents();
    expect(parsed).toHaveLength(1);
    assertExactShape(parsed[0]);
    expect(parsed[0]).toMatchObject({
      layer: "lx_bridge",
      kind: "control",
      requests: 1,
      bytes: Buffer.byteLength(upstreamBody),
      blocked: 0,
    });
    assertNoLeak(lines[0]);
  });

  it("does not treat upstream 4xx responses as pre-egress blocks", async () => {
    const safe404Body = JSON.stringify({ ok: false, code: "no_source", message: "none" });
    const safeEnv = envWith(async () => new Response(safe404Body, {
      status: 404,
      headers: { "content-type": "application/json" },
    }));
    const notFound = await handleRequest(post("/v1/search", {}), safeEnv);
    expect(notFound.status).toBe(404);
    expect(await notFound.text()).toBe(safe404Body);
    let parsed = parseEvents();
    expect(parsed).toHaveLength(1);
    assertExactShape(parsed[0]);
    expect(parsed[0]).toMatchObject({
      kind: "control",
      requests: 1,
      bytes: Buffer.byteLength(safe404Body),
      blocked: 0,
    });

    lines = [];
    const rejected401Env = envWith(async () => new Response("{\"secret\":\"CANARY\"}", {
      status: 401,
      headers: { "content-type": "application/json" },
    }));
    const rejected = await handleRequest(request("/v1/health"), rejected401Env);
    expect(rejected.status).toBe(502);
    await rejected.text();
    parsed = parseEvents();
    expect(parsed).toHaveLength(1);
    assertExactShape(parsed[0]);
    expect(parsed[0]).toMatchObject({
      kind: "control",
      requests: 1,
      bytes: null,
      blocked: 0,
    });

    lines = [];
    const safe502Body = JSON.stringify({ ok: false, code: "resolve_failed", message: "failed" });
    const failedEnv = envWith(async () => new Response(safe502Body, {
      status: 502,
      headers: { "content-type": "application/json" },
    }));
    const failed = await handleRequest(post("/v1/search", {}), failedEnv);
    expect(failed.status).toBe(502);
    expect(await failed.text()).toBe(safe502Body);
    parsed = parseEvents();
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      kind: "control",
      requests: 1,
      bytes: Buffer.byteLength(safe502Body),
      blocked: 0,
    });
  });

  it("writes bytes=null when fetch throws, redirects are cancelled, or bodies are rejected unread", async () => {
    const throwEnv = envWith(async () => { throw new Error(`${TOKEN} CANARY`); });
    const thrown = await handleRequest(request("/v1/health"), throwEnv);
    expect(thrown.status).toBe(502);
    expect(await thrown.text()).not.toContain(TOKEN);
    let parsed = parseEvents();
    expect(parsed).toHaveLength(1);
    assertExactShape(parsed[0]);
    expect(parsed[0]).toMatchObject({ kind: "control", requests: 1, bytes: null, blocked: 0 });
    assertNoLeak(lines[0]);

    lines = [];
    const timeoutEnv = envWith(async () => {
      throw Object.assign(new Error("CANARY timeout"), { name: "TimeoutError" });
    });
    const timedOut = await handleRequest(request("/v1/health"), timeoutEnv);
    expect(timedOut.status).toBe(504);
    await timedOut.text();
    parsed = parseEvents();
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ kind: "control", requests: 1, bytes: null, blocked: 0 });

    lines = [];
    const redirectEnv = envWith(async () => new Response("redirect-body-CANARY", {
      status: 302,
      headers: { location: "https://blocked.example/CANARY" },
    }));
    const redirected = await handleRequest(request("/v1/health"), redirectEnv);
    expect(redirected.status).toBe(502);
    await redirected.text();
    parsed = parseEvents();
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ kind: "control", requests: 1, bytes: null, blocked: 0 });

    lines = [];
    const htmlEnv = envWith(async () => new Response("<html>CANARY</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    }));
    const html = await handleRequest(request("/v1/health"), htmlEnv);
    expect(html.status).toBe(502);
    await html.text();
    parsed = parseEvents();
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ kind: "control", requests: 1, bytes: null, blocked: 0 });

    lines = [];
    const mediaEnv = envWith(async () => new Response("media-CANARY", {
      status: 200,
      headers: { "content-type": "video/mp4" },
    }));
    const media = await handleRequest(request("/v1/health"), mediaEnv);
    expect(media.status).toBe(502);
    await media.text();
    parsed = parseEvents();
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ kind: "media", requests: 1, bytes: null, blocked: 0 });
  });

  it("counts fully read invalid JSON bytes without double counting rejected responses", async () => {
    const invalidBody = "<html>not-json-CANARY</html>";
    const env = envWith(async () => new Response(invalidBody, {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const response = await handleRequest(request("/v1/health"), env);
    expect(response.status).toBe(502);
    await response.text();
    const parsed = parseEvents();
    expect(parsed).toHaveLength(1);
    assertExactShape(parsed[0]);
    expect(parsed[0]).toMatchObject({
      kind: "control",
      requests: 1,
      bytes: Buffer.byteLength(invalidBody),
      blocked: 0,
    });
  });

  it("records validation and route probes as blocked before upstream egress", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    const env: BridgeEnv = { LX_TOKEN: TOKEN, LX_VPC: { fetch: fetchMock }, MYTV_EGRESS_WINDOW: WINDOW };

    const unknown = await handleRequest(request("/v1/unknown"), env);
    expect(unknown.status).toBe(404);
    await unknown.text();
    expect(parseEvents()).toHaveLength(1);
    expect(parseEvents()[0]).toMatchObject({ kind: "unknown", requests: 0, bytes: 0, blocked: 1 });
    assertNoLeak(lines[0]);

    lines = [];
    const trap = await handleRequest(request("/p/trap.mp4"), env);
    expect(trap.status).toBe(404);
    await trap.text();
    expect(parseEvents()).toHaveLength(1);
    expect(parseEvents()[0]).toMatchObject({ kind: "media", requests: 0, bytes: 0, blocked: 1 });
    assertNoLeak(lines[0]);

    lines = [];
    const missingUser = await handleRequest(
      new Request("https://lx-resolver.internal/v1/health"),
      env,
    );
    expect(missingUser.status).toBe(401);
    await missingUser.text();
    expect(parseEvents()).toHaveLength(1);
    expect(parseEvents()[0]).toMatchObject({ kind: "control", requests: 0, bytes: 0, blocked: 1 });
    assertNoLeak(lines[0]);

    lines = [];
    const wrongHost = await handleRequest(request("/v1/health", { host: "other.internal" }), env);
    expect(wrongHost.status).toBe(404);
    await wrongHost.text();
    expect(parseEvents()).toHaveLength(1);
    expect(parseEvents()[0]).toMatchObject({ kind: "control", requests: 0, bytes: 0, blocked: 1 });
    assertNoLeak(lines[0]);

    lines = [];
    const wrongMethod = await handleRequest(request("/v1/health", { method: "POST", body: "{}" }), env);
    expect(wrongMethod.status).toBe(405);
    await wrongMethod.text();
    expect(parseEvents()).toHaveLength(1);
    expect(parseEvents()[0]).toMatchObject({ kind: "control", requests: 0, bytes: 0, blocked: 1 });
    assertNoLeak(lines[0]);

    lines = [];
    const missingConfig = await handleRequest(request("/v1/health"), {
      MYTV_EGRESS_WINDOW: WINDOW,
    });
    expect(missingConfig.status).toBe(503);
    await missingConfig.text();
    expect(parseEvents()).toHaveLength(1);
    expect(parseEvents()[0]).toMatchObject({ kind: "control", requests: 0, bytes: 0, blocked: 1 });
    assertNoLeak(lines[0]);

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
