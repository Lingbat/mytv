import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fallbackFetch = vi.hoisted(() => vi.fn());
const directPilotRoutes = vi.hoisted(() => vi.fn());

vi.mock("../../src/worker/index", () => ({
  default: { fetch: fallbackFetch },
}));

vi.mock("../../src/worker/routes/direct-pilot", () => ({
  directPilotRoutes,
}));

import type { Env } from "../../src/worker/env";
import pilotWorker from "../../src/worker/index-pilot";
import { requestMedia } from "../../src/worker/lib/ip-media";
import {
  EGRESS_KINDS,
  EGRESS_LAYERS,
  EGRESS_SCHEMA,
  EGRESS_WINDOW_RE,
  EGRESS_OBSERVATION_SCOPE,
  attachWorkerControlSelfTestTelemetry,
  classifyWorkerEgressPath,
  createEgressEvent,
  createEgressObserver,
  createProxyEgressObserver,
  isWorkerEgressBlocked,
  readEgressWindow,
} from "../../src/worker/lib/pilot-telemetry";
import { proxyRoutes } from "../../src/worker/routes/proxy";

const WINDOW = "w-0123456789ab";
const PROTECTED_URL = "https://media.example/live/segment.ts?token=CANARY_QUERY";

let lines: string[] = [];

function events(): any[] {
  return lines.map((line) => {
    expect(line).not.toContain("\n");
    return JSON.parse(line);
  });
}

function assertExactEventShape(event: any, layer: string, kind: string, window = WINDOW) {
  expect(Object.keys(event)).toEqual([
    "schema",
    "window",
    "layer",
    "kind",
    "requests",
    "bytes",
    "blocked",
  ]);
  expect(event.schema).toBe(EGRESS_SCHEMA);
  expect(event.window).toBe(window);
  expect(EGRESS_WINDOW_RE.test(event.window)).toBe(true);
  expect(event.layer).toBe(layer);
  expect(event.kind).toBe(kind);
  expect(Number.isSafeInteger(event.requests) && event.requests >= 0).toBe(true);
  expect(Number.isSafeInteger(event.blocked) && event.blocked >= 0).toBe(true);
  expect(event.bytes === null || (Number.isSafeInteger(event.bytes) && event.bytes >= 0)).toBe(true);
}

function assertNoSensitiveLine(line: string) {
  expect(line).not.toMatch(/media\.example|CANARY|Bearer|token|secret|authorization|segment\.ts/i);
}

function windowEnv(): Env {
  return {
    MYTV_EGRESS_WINDOW: WINDOW,
  } as unknown as Env;
}

beforeEach(() => {
  lines = [];
  fallbackFetch.mockReset();
  directPilotRoutes.mockReset();
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    expect(args).toHaveLength(1);
    expect(typeof args[0]).toBe("string");
    lines.push(String(args[0]));
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("pilot egress event schema and window gating", () => {
  it("accepts only the fixed window format and emits only the seven fixed fields", () => {
    expect(EGRESS_SCHEMA).toBe("mytv.egress.v1");
    expect([...EGRESS_LAYERS]).toEqual(["worker", "lx_bridge", "hghub_bridge", "resolver", "hghub"]);
    expect([...EGRESS_KINDS]).toEqual(["media", "control", "unknown"]);
    expect(readEgressWindow({ MYTV_EGRESS_WINDOW: WINDOW })).toBe(WINDOW);
    for (const invalid of [
      undefined,
      null,
      123,
      "",
      "w-1234",
      "W-0123456789ab",
      "w-0123456789a",
      "w-0123456789abc",
      "w-0123456789ag",
      ` ${WINDOW}`,
      `${WINDOW} `,
    ]) {
      expect(readEgressWindow({ MYTV_EGRESS_WINDOW: invalid })).toBe("");
    }
    const throwing = Object.defineProperty({}, "MYTV_EGRESS_WINDOW", {
      get() { throw new Error("must not escape"); },
    });
    expect(readEgressWindow(throwing)).toBe("");

    expect(createEgressEvent({ window: "bad", layer: "worker", kind: "media" })).toBeNull();
    expect(createEgressEvent({ window: WINDOW, layer: "bad", kind: "media" })).toBeNull();
    expect(createEgressEvent({ window: WINDOW, layer: "worker", kind: "media", requests: -1 })).toBeNull();
    expect(createEgressEvent({ window: WINDOW, layer: "worker", kind: "media", blocked: -1 })).toBeNull();
    const normalized = createEgressEvent({
      window: WINDOW,
      layer: "worker",
      kind: "unexpected",
      requests: 2,
      bytes: undefined,
      blocked: 1,
    });
    expect(normalized).toEqual({
      schema: EGRESS_SCHEMA,
      window: WINDOW,
      layer: "worker",
      kind: "unknown",
      requests: 2,
      bytes: null,
      blocked: 1,
    });
    const emitter = createEgressObserver({
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      layer: "worker",
      logger: { info: (line) => lines.push(line) },
    });
    expect(emitter.emit({ kind: "control", requests: 1, bytes: 12, blocked: 0 })).toBe(true);
    expect(events()).toHaveLength(1);
  });

  it("is silent and leaves responses untouched when the window is absent or invalid", async () => {
    const original = new Response("unchanged", {
      status: 206,
      headers: { "content-type": "video/mp2t", "x-keep": "yes" },
    });
    expect(attachWorkerControlSelfTestTelemetry(original, {}, "/api/v2/playback/plans")).toBe(original);
    expect(attachWorkerControlSelfTestTelemetry(original, { MYTV_EGRESS_WINDOW: "bad" }, "/api/v2/playback/plans"))
      .toBe(original);
    expect(createProxyEgressObserver({})).toBeNull();
    expect(createProxyEgressObserver({ MYTV_EGRESS_WINDOW: "bad" })).toBeNull();
    expect(await original.text()).toBe("unchanged");
    expect(lines).toEqual([]);
  });
});

describe("pilot Worker /api/v2 control self-test telemetry (never cloud egress)", () => {
  it("records /api/v2 response bytes as control self-test only and preserves the response contract", async () => {
    const body = "控制✓";
    directPilotRoutes.mockResolvedValue(
      new Response(body, {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8", "x-keep": "yes" },
      }),
    );
    const response = await pilotWorker.fetch(
      new Request(`https://mytv.test/api/v2/playback/plans?token=CANARY_QUERY`, {
        method: "POST",
        headers: {
          origin: "https://mytv.test",
          authorization: "Bearer CANARY",
          "x-secret": "CANARY",
          "content-type": "application/json",
        },
        body: JSON.stringify({ secret: "CANARY" }),
      }),
      windowEnv(),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("x-keep")).toBe("yes");
    expect(await response.text()).toBe(body);
    expect(directPilotRoutes).toHaveBeenCalledTimes(1);
    expect(fallbackFetch).not.toHaveBeenCalled();

    const parsed = events();
    expect(parsed).toHaveLength(1);
    assertExactEventShape(parsed[0], "worker", "control");
    expect(parsed[0]).toMatchObject({
      requests: 1,
      bytes: new TextEncoder().encode(body).byteLength,
      blocked: 0,
    });
    assertNoSensitiveLine(lines[0]);
  });

  it("keeps /api/v2 control bytes separate from cloud media egress totals", async () => {
    const controlBody = "self-test-body";
    directPilotRoutes.mockResolvedValueOnce(
      new Response(controlBody, {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      }),
    );
    const control = await pilotWorker.fetch(
      new Request("https://mytv.test/api/v2/playback/plans", {
        method: "POST",
        headers: { origin: "https://mytv.test", "content-type": "application/json" },
        body: "{}",
      }),
      windowEnv(),
    );
    expect(await control.text()).toBe(controlBody);

    // A legacy /p probe blocked before any outbound hop. It records media
    // blocked=1 but zero media requests/bytes.
    fallbackFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: "not_found", message: "missing" } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
    );
    const blocked = await pilotWorker.fetch(
      new Request("https://mytv.test/p/"),
      windowEnv(),
    );
    await blocked.text();

    const parsed = events();
    const controlEvents = parsed.filter((event) => event.kind === "control");
    const mediaEvents = parsed.filter((event) => event.kind === "media");
    expect(controlEvents).toHaveLength(1);
    expect(mediaEvents).toHaveLength(1);
    const cloudMediaRequests = mediaEvents.reduce((sum, event) => sum + event.requests, 0);
    const cloudMediaBytes = mediaEvents.reduce(
      (sum, event) => sum + (event.bytes ?? 0),
      0,
    );
    const controlSelfTestBytes = controlEvents.reduce(
      (sum, event) => sum + (event.bytes ?? 0),
      0,
    );
    expect(controlSelfTestBytes).toBe(new TextEncoder().encode(controlBody).byteLength);
    expect(cloudMediaRequests).toBe(0);
    expect(cloudMediaBytes).toBe(0);
    expect(mediaEvents[0]).toMatchObject({ requests: 0, bytes: 0, blocked: 1 });
    expect(EGRESS_OBSERVATION_SCOPE.workerControlSelfTestOnly).toEqual(["/api/v2"]);
    expect(EGRESS_OBSERVATION_SCOPE.workerNotCovered).toEqual(
      expect.arrayContaining(["safe-fetch", "hpp-net-doh", "radio-health"]),
    );
  });

  it("records blocked control probes as blocked only and abnormal responses without exception leakage", async () => {
    const crossSite = await pilotWorker.fetch(
      new Request("https://mytv.test/api/v2/playback/plans", {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: "{}",
      }),
      windowEnv(),
    );
    expect(crossSite.status).toBe(403);
    await crossSite.text();
    expect(directPilotRoutes).not.toHaveBeenCalled();
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      layer: "worker",
      kind: "control",
      requests: 0,
      bytes: 0,
      blocked: 1,
    });

    lines = [];
    directPilotRoutes.mockRejectedValueOnce(new Error("RAW_SECRET_EXCEPTION"));
    const abnormal = await pilotWorker.fetch(
      new Request("https://mytv.test/api/v2/playback/plans", {
        method: "POST",
        headers: { origin: "https://mytv.test", "content-type": "application/json" },
        body: "{}",
      }),
      windowEnv(),
    );
    expect(abnormal.status).toBe(500);
    const abnormalBody = await abnormal.text();
    expect(abnormalBody).not.toContain("RAW_SECRET_EXCEPTION");
    const afterAbnormal = events();
    expect(afterAbnormal).toHaveLength(1);
    assertExactEventShape(afterAbnormal[0], "worker", "control");
    expect(afterAbnormal[0]).toMatchObject({
      requests: 1,
      bytes: new TextEncoder().encode(abnormalBody).byteLength,
      blocked: 0,
    });
    expect(lines[0]).not.toContain("RAW_SECRET_EXCEPTION");
  });

  it("writes bytes=null when a control response stream is cancelled before full read", async () => {
    let released = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
        // Intentionally leave the stream open so cancellation is observable.
      },
    });
    directPilotRoutes.mockResolvedValue(new Response(stream, { status: 200 }));
    const response = await pilotWorker.fetch(
      new Request("https://mytv.test/api/v2/playback/plans", {
        method: "POST",
        headers: { origin: "https://mytv.test", "content-type": "application/json" },
        body: "{}",
      }),
      windowEnv(),
    );
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe("partial");
    expect(lines).toEqual([]);
    await reader.cancel("stop");
    released = true;
    expect(released).toBe(true);
    const parsed = events();
    expect(parsed).toHaveLength(1);
    assertExactEventShape(parsed[0], "worker", "control");
    expect(parsed[0]).toMatchObject({ requests: 1, bytes: null, blocked: 0 });
  });

  it("keeps non-target paths outside egress telemetry", async () => {
    const asset = new Response("asset", { status: 200 });
    fallbackFetch.mockResolvedValue(asset);
    const response = await pilotWorker.fetch(
      new Request("https://mytv.test/assets/app.js"),
      windowEnv(),
    );
    expect(response).toBe(asset);
    expect(await response.text()).toBe("asset");
    expect(lines).toEqual([]);
  });
});

describe("Worker /p outbound hop telemetry", () => {
  it("records a pre-egress proxy block once without calling fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    await expect(proxyRoutes(new Request("https://mytv.test/p/"), { DB: {} } as Env, "/p/", observer))
      .rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(fetchMock).not.toHaveBeenCalled();
    const parsed = events();
    expect(parsed).toHaveLength(1);
    assertExactEventShape(parsed[0], "worker", "media");
    expect(parsed[0]).toMatchObject({ requests: 0, bytes: 0, blocked: 1 });
    expect(observer.attempted).toBe(false);
    expect(observer.blocked).toBe(true);
  });

  it("treats upstream 403 as an observed request, not a pre-egress block", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("forbidden-secret", {
        status: 403,
        headers: { "content-type": "text/plain" },
      })),
    );
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    const response = await requestMedia(
      new URL(PROTECTED_URL),
      "GET",
      new Headers(),
      undefined,
      observer,
    );
    expect(response.status).toBe(403);
    await response.body?.cancel();
    const parsed = events();
    expect(parsed).toHaveLength(1);
    assertExactEventShape(parsed[0], "worker", "media");
    expect(parsed[0]).toMatchObject({ requests: 1, bytes: null, blocked: 0 });
    assertNoSensitiveLine(lines[0]);
  });

  it("records upstream 502 as a request with bytes only when fully read", async () => {
    const body = "gateway-body";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, {
        status: 502,
        headers: { "content-type": "text/plain" },
      })),
    );
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    const response = await requestMedia(
      new URL(PROTECTED_URL),
      "GET",
      new Headers(),
      undefined,
      observer,
    );
    expect(response.status).toBe(502);
    expect(await response.text()).toBe(body);
    const parsed = events();
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      layer: "worker",
      kind: "media",
      requests: 1,
      bytes: new TextEncoder().encode(body).byteLength,
      blocked: 0,
    });
  });

  it("counts HEAD outbound requests with zero observed body bytes", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe("HEAD");
      return new Response(null, {
        status: 200,
        headers: { "content-range": "bytes 0-99/100", "content-type": "video/mp2t" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    const response = await requestMedia(
      new URL(PROTECTED_URL),
      "HEAD",
      new Headers(),
      undefined,
      observer,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const parsed = events();
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      layer: "worker",
      kind: "media",
      requests: 1,
      bytes: 0,
      blocked: 0,
    });
  });

  it("counts each redirect hop separately and never duplicates bytes", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("segment.ts")) {
          return new Response("redirect-body-not-read", {
            status: 302,
            headers: { location: "https://media.example/live/final.ts" },
          });
        }
        return new Response("final-body", {
          status: 200,
          headers: { "content-type": "video/mp2t" },
        });
      }),
    );
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    const response = await requestMedia(
      new URL(PROTECTED_URL),
      "GET",
      new Headers(),
      undefined,
      observer,
    );
    expect(await response.text()).toBe("final-body");
    expect(calls).toHaveLength(2);
    const parsed = events();
    expect(parsed).toHaveLength(2);
    for (const event of parsed) {
      assertExactEventShape(event, "worker", "media");
      expect(event.requests).toBe(1);
      expect(event.blocked).toBe(0);
    }
    expect(parsed.map((event) => event.bytes)).toEqual([
      null,
      new TextEncoder().encode("final-body").byteLength,
    ]);
  });

  it("writes bytes=null when fetch fails without a response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("RAW_SECRET_NETWORK_FAILURE");
      }),
    );
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    await expect(
      requestMedia(new URL(PROTECTED_URL), "GET", new Headers(), undefined, observer),
    ).rejects.toThrow("RAW_SECRET_NETWORK_FAILURE");
    const parsed = events();
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      layer: "worker",
      kind: "media",
      requests: 1,
      bytes: null,
      blocked: 0,
    });
    expect(lines[0]).not.toContain("RAW_SECRET_NETWORK_FAILURE");
  });

  it("records explicit allowlist rejection before egress with requests=0 and blocked=1", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    await expect(
      requestMedia(new URL(PROTECTED_URL), "GET", new Headers(), () => false, observer),
    ).rejects.toThrow("untrusted media host");
    expect(fetchMock).not.toHaveBeenCalled();
    const parsed = events();
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      layer: "worker",
      kind: "media",
      requests: 0,
      bytes: 0,
      blocked: 1,
    });
  });

  it("writes bytes=null on mid-stream cancellation instead of a partial count", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("part"));
        },
      }), {
        status: 200,
        headers: { "content-type": "video/mp2t" },
      })),
    );
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    const response = await requestMedia(
      new URL(PROTECTED_URL),
      "GET",
      new Headers(),
      undefined,
      observer,
    );
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("part");
    expect(lines).toEqual([]);
    await reader.cancel("stop");
    const parsed = events();
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      layer: "worker",
      kind: "media",
      requests: 1,
      bytes: null,
      blocked: 0,
    });
  });

  it("preserves streaming backpressure and counts bytes only after full stream completion", async () => {
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const chunks = [new TextEncoder().encode("alpha"), new TextEncoder().encode("beta")];
    let pulls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(chunks[0]);
            return;
          }
          if (pulls === 2) {
            await secondGate;
            controller.enqueue(chunks[1]);
            return;
          }
          controller.close();
        },
      }), {
        status: 200,
        headers: { "content-type": "video/mp2t", "x-keep": "yes" },
      })),
    );
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    const response = await requestMedia(
      new URL(PROTECTED_URL),
      "GET",
      new Headers(),
      undefined,
      observer,
    );
    expect(response.headers.get("x-keep")).toBe("yes");
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("alpha");
    // The first chunk is delivered while the second pull is still gated, so
    // the wrapper is not buffering the whole response. Node's Response wrapper
    // may schedule at most one pull ahead of the consumer.
    expect(pulls).toBeLessThanOrEqual(2);
    expect(lines).toEqual([]);
    const secondPromise = reader.read();
    releaseSecond();
    const second = await secondPromise;
    expect(new TextDecoder().decode(second.value)).toBe("beta");
    expect((await reader.read()).done).toBe(true);
    expect(lines).toHaveLength(1);
    const parsed = events();
    assertExactEventShape(parsed[0], "worker", "media");
    expect(parsed[0]).toMatchObject({
      requests: 1,
      bytes: 9,
      blocked: 0,
    });
  });

  it("counts a response consumed through clone exactly once", async () => {
    const body = "clone-once";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, {
        status: 200,
        headers: { "content-type": "video/mp2t" },
      })),
    );
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    const response = await requestMedia(
      new URL(PROTECTED_URL),
      "GET",
      new Headers(),
      undefined,
      observer,
    );
    const clone = response.clone();
    expect(await clone.text()).toBe(body);
    expect(await response.text()).toBe(body);
    expect(lines).toHaveLength(1);
    const parsed = events();
    assertExactEventShape(parsed[0], "worker", "media");
    expect(parsed[0]).toMatchObject({
      requests: 1,
      bytes: new TextEncoder().encode(body).byteLength,
      blocked: 0,
    });
  });

  it("keeps status-based helper boundaries limited to v2 control", () => {
    expect(classifyWorkerEgressPath("/p/token")).toBe("media");
    expect(classifyWorkerEgressPath("/api/v2/playback/plans")).toBe("control");
    expect(classifyWorkerEgressPath("/assets/app.js")).toBeNull();
    expect(isWorkerEgressBlocked("media", 403)).toBe(false);
    expect(isWorkerEgressBlocked("media", 502)).toBe(false);
    expect(isWorkerEgressBlocked("control", 403)).toBe(true);
  });
});
