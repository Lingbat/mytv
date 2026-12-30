import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error Isolated browser pilot experiment is outside the TS source build.
import { prefetchNext } from "../../scripts/direct-pilot/vod-prefetch.js";

const MEDIA_ORIGIN = "https://media.example";
const CSRF = "csrf-prefetch-test";
const MANIFEST_URL = `${MEDIA_ORIGIN}/vod-2.m3u8`;
const MANIFEST_BODY = [
  "#EXTM3U",
  "#EXT-X-VERSION:6",
  "#EXT-X-STREAM-INF:BANDWIDTH=800000",
  "/variant-low.m3u8",
  '#EXT-X-KEY:METHOD=AES-128,URI="/key.bin"',
  "#EXTINF:2.0,",
  "/seg-1.ts",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

type FetchCall = { url: string; init: any; body: any };

function baseOptions(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    currentItemId: "vod-1",
    enabledChannels: ["vod"],
    csrf: CSRF,
    mediaOrigin: MEDIA_ORIGIN,
    enabled: true,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makePlan(requestBody: any, mutate?: (plan: any) => void): any {
  const now = Date.now();
  const plan = {
    version: 2,
    mediaPolicy: "strict-direct",
    planId: "plan-vod-2-prefetch",
    requestId: requestBody.requestId,
    providerRevision: "r1",
    issuedAt: now - 1_000,
    kind: "web-direct",
    startBefore: now + 60_000,
    lease: {
      id: "lease-prefetch",
      generation: 1,
      renewAfter: now + 30_000,
      expiresAt: now + 60_000,
    },
    target: {
      engine: "mse",
      format: "hls",
      url: MANIFEST_URL,
      mediaOrigins: [MEDIA_ORIGIN],
    },
  };
  mutate?.(plan);
  return plan;
}

function installFetch(handler: (call: FetchCall) => unknown): { mock: ReturnType<typeof vi.fn>; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const mock = vi.fn((input: string | URL, init: any = {}) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    const call = { url: String(input), init, body };
    calls.push(call);
    try {
      return Promise.resolve(handler(call));
    } catch (error) {
      return Promise.reject(error);
    }
  });
  vi.stubGlobal("fetch", mock);
  return { mock, calls };
}

function installStandardFetch(options: {
  mutatePlan?: (plan: any, call: FetchCall) => void;
  manifest?: (call: FetchCall) => unknown;
  stop?: (call: FetchCall) => unknown;
} = {}): { mock: ReturnType<typeof vi.fn>; calls: FetchCall[] } {
  return installFetch((call) => {
    if (call.url === "/api/v2/playback/plans") {
      return jsonResponse(makePlan(call.body, (plan) => options.mutatePlan?.(plan, call)));
    }
    if (call.url === MANIFEST_URL) {
      if (options.manifest) return options.manifest(call);
      return new Response(MANIFEST_BODY, {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    if (call.url === "/api/v2/playback/leases/stop") {
      if (options.stop) return options.stop(call);
      return jsonResponse({ version: 2, ok: true });
    }
    return jsonResponse({ version: 2, error: { code: "unexpected_path", message: "unexpected" } }, 404);
  });
}

async function flush(turns = 20): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.stubGlobal("navigator", {
    onLine: true,
    connection: { saveData: false, effectiveType: "4g" },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("pilot VOD prefetch opt-in gates", () => {
  it("defaults off, requires the explicit vod channel, and only maps vod-1 to vod-2", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const byDefault = await prefetchNext({
      currentItemId: "vod-1",
      enabledChannels: ["vod"],
      csrf: CSRF,
      mediaOrigin: MEDIA_ORIGIN,
    });
    expect(byDefault).toEqual({ ok: false, reason: "disabled", bytes: 0 });

    expect(await prefetchNext(baseOptions({ enabledChannels: ["live", "music", "radio"] })))
      .toEqual({ ok: false, reason: "channel_disabled", bytes: 0 });
    expect(await prefetchNext({ ...baseOptions(), enabledChannels: undefined }))
      .toEqual({ ok: false, reason: "channel_disabled", bytes: 0 });
    expect(await prefetchNext(baseOptions({ currentItemId: "vod-2" })))
      .toEqual({ ok: false, reason: "not_applicable", bytes: 0 });
    expect(await prefetchNext(baseOptions({ currentItemId: "live-1" })))
      .toEqual({ ok: false, reason: "not_applicable", bytes: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips save-data, weak networks, offline, and background states", async () => {
    const cases: Array<[string, () => void, string]> = [
      ["save-data", () => vi.stubGlobal("navigator", {
        onLine: true, connection: { saveData: true, effectiveType: "4g" },
      }), "save_data"],
      ["slow-2g", () => vi.stubGlobal("navigator", {
        onLine: true, connection: { saveData: false, effectiveType: "slow-2g" },
      }), "weak_network"],
      ["2g", () => vi.stubGlobal("navigator", {
        onLine: true, connection: { saveData: false, effectiveType: "2g" },
      }), "weak_network"],
      ["3g", () => vi.stubGlobal("navigator", {
        onLine: true, connection: { saveData: false, effectiveType: "3g" },
      }), "weak_network"],
      ["offline", () => vi.stubGlobal("navigator", {
        onLine: false, connection: { saveData: false, effectiveType: "4g" },
      }), "offline"],
      ["hidden", () => vi.stubGlobal("document", { visibilityState: "hidden" }), "background"],
    ];

    for (const [name, arrange, reason] of cases) {
      vi.stubGlobal("document", { visibilityState: "visible" });
      vi.stubGlobal("navigator", {
        onLine: true, connection: { saveData: false, effectiveType: "4g" },
      });
      arrange();
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      expect(await prefetchNext(baseOptions()), name).toEqual({ ok: false, reason, bytes: 0 });
      expect(fetchMock, name).not.toHaveBeenCalled();
    }
  });

  it("does not touch the network for an already aborted signal", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    controller.abort();
    expect(await prefetchNext(baseOptions({ signal: controller.signal })))
      .toEqual({ ok: false, reason: "aborted", bytes: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("pilot VOD prefetch main-manifest probe", () => {
  it("requests one independent lease, fetches only the anonymous main manifest, and releases it", async () => {
    const { calls } = installStandardFetch();
    const expectedBytes = new TextEncoder().encode(MANIFEST_BODY).byteLength;
    const result = await prefetchNext(baseOptions());

    expect(result).toEqual({ ok: true, bytes: expectedBytes });
    expect(JSON.stringify(result)).not.toContain(MEDIA_ORIGIN);
    expect(JSON.stringify(result)).not.toContain("vod-2");

    const planCalls = calls.filter((call) => call.url === "/api/v2/playback/plans");
    const manifestCalls = calls.filter((call) => call.url === MANIFEST_URL);
    const stopCalls = calls.filter((call) => call.url === "/api/v2/playback/leases/stop");
    expect(planCalls).toHaveLength(1);
    expect(manifestCalls).toHaveLength(1);
    expect(stopCalls).toHaveLength(1);
    expect(calls).toHaveLength(3);

    const planCall = planCalls[0];
    expect(planCall.init).toMatchObject({
      method: "POST",
      mode: "same-origin",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
    });
    expect(planCall.init.headers["X-CSRF-Token"]).toBe(CSRF);
    expect(planCall.init.headers.Authorization).toBeUndefined();
    expect(planCall.body).toMatchObject({
      version: 2,
      mediaPolicy: "strict-direct",
      media: {
        providerId: "pilot",
        providerRevision: "r1",
        itemId: "vod-2",
        scope: "general",
      },
      device: {
        version: 1,
        platform: "web",
        engine: "mse",
        formats: ["hls"],
        codecs: [],
        capabilities: ["anonymous-cors"],
      },
    });
    expect(planCall.body.requestId).toMatch(/^pilot-prefetch-vod-2-/);
    expect(planCall.body.replaces).toBeUndefined();
    expect(JSON.stringify(planCall.body)).not.toContain(MEDIA_ORIGIN);

    const manifestCall = manifestCalls[0];
    expect(manifestCall.init).toMatchObject({
      method: "GET",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    expect(manifestCall.init.headers).toBeUndefined();
    expect(manifestCall.init.headers?.Authorization).toBeUndefined();
    expect(manifestCall.init.headers?.Cookie).toBeUndefined();
    expect(manifestCall.init.headers?.["X-CSRF-Token"]).toBeUndefined();

    expect(stopCalls[0].body).toEqual({
      version: 2,
      lease: { id: "lease-prefetch", generation: 1 },
    });
    expect(stopCalls[0].init.credentials).toBe("same-origin");
    expect(calls.some((call) => call.url.includes("/p/"))).toBe(false);
    expect(calls.some((call) => /variant|key\.bin|seg-1/.test(call.url))).toBe(false);
  });

  it("aborts an in-flight manifest, releases only the prefetch lease, and returns bytes as zero", async () => {
    let manifestStarted!: () => void;
    const started = new Promise<void>((resolve) => { manifestStarted = resolve; });
    let aborted = false;
    const { calls } = installFetch((call) => {
      if (call.url === "/api/v2/playback/plans") {
        return jsonResponse(makePlan(call.body, (plan) => { plan.lease.id = "lease-cancel"; }));
      }
      if (call.url === MANIFEST_URL) {
        manifestStarted();
        return new Promise((_resolve, reject) => {
          call.init.signal.addEventListener("abort", () => {
            aborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          }, { once: true });
        });
      }
      if (call.url === "/api/v2/playback/leases/stop") return jsonResponse({ version: 2, ok: true });
      throw new Error("unexpected call");
    });

    const controller = new AbortController();
    const pending = prefetchNext(baseOptions({ signal: controller.signal }));
    await started;
    controller.abort();
    expect(await pending).toEqual({ ok: false, reason: "aborted", bytes: 0 });
    expect(aborted).toBe(true);

    const stops = calls.filter((call) => call.url === "/api/v2/playback/leases/stop");
    expect(stops).toHaveLength(1);
    expect(stops[0].body).toEqual({
      version: 2,
      lease: { id: "lease-cancel", generation: 1 },
    });
    expect(calls.filter((call) => call.url === MANIFEST_URL)).toHaveLength(1);
  });

  it("releases a late plan lease after cancellation without fetching media", async () => {
    let planRequest: any = null;
    let planStarted!: () => void;
    const started = new Promise<void>((resolve) => { planStarted = resolve; });
    let resolvePlan!: (response: Response) => void;
    const planDeferred = new Promise<Response>((resolve) => { resolvePlan = resolve; });
    let stopDone!: () => void;
    const stopped = new Promise<void>((resolve) => { stopDone = resolve; });
    let stopLeaseId = "";
    let manifestCalls = 0;

    installFetch((call) => {
      if (call.url === "/api/v2/playback/plans") {
        planRequest = call.body;
        planStarted();
        return planDeferred;
      }
      if (call.url === MANIFEST_URL) {
        manifestCalls += 1;
        return new Response(MANIFEST_BODY, { status: 200 });
      }
      if (call.url === "/api/v2/playback/leases/stop") {
        stopLeaseId = call.body.lease.id;
        stopDone();
        return jsonResponse({ version: 2, ok: true });
      }
      throw new Error("unexpected call");
    });

    const controller = new AbortController();
    const pending = prefetchNext(baseOptions({ signal: controller.signal }));
    await started;
    controller.abort();
    expect(await pending).toEqual({ ok: false, reason: "aborted", bytes: 0 });
    expect(manifestCalls).toBe(0);

    resolvePlan(jsonResponse(makePlan(planRequest, (plan) => { plan.lease.id = "lease-late"; })));
    await stopped;
    expect(stopLeaseId).toBe("lease-late");
    expect(manifestCalls).toBe(0);
  });

  it("returns rate_limited on 429 and sends no stop for an unrelated lease", async () => {
    const { calls } = installFetch((call) => {
      if (call.url === "/api/v2/playback/plans") {
        return jsonResponse({
          version: 2,
          error: { code: "concurrency_limit", message: "limit" },
        }, 429);
      }
      return jsonResponse({ version: 2, ok: true });
    });

    expect(await prefetchNext(baseOptions()))
      .toEqual({ ok: false, reason: "rate_limited", bytes: 0 });
    expect(calls.map((call) => call.url)).toEqual(["/api/v2/playback/plans"]);
    expect(calls.some((call) => call.url === "/api/v2/playback/leases/stop")).toBe(false);
  });

  it("rejects manifests over 64 KiB, cancels the body, and releases its own lease", async () => {
    const { calls } = installStandardFetch({
      mutatePlan: (plan) => { plan.lease.id = "lease-oversize"; },
      manifest: () => new Response(new Uint8Array(64 * 1024 + 1).fill(65), { status: 200 }),
    });

    expect(await prefetchNext(baseOptions()))
      .toEqual({ ok: false, reason: "manifest_too_large", bytes: 0 });
    const stops = calls.filter((call) => call.url === "/api/v2/playback/leases/stop");
    expect(stops).toHaveLength(1);
    expect(stops[0].body).toEqual({
      version: 2,
      lease: { id: "lease-oversize", generation: 1 },
    });
    expect(calls.filter((call) => call.url === MANIFEST_URL)).toHaveLength(1);
  });

  it("accepts exactly 64 KiB and rejects any extra declared byte", async () => {
    const exactBody = "a".repeat(64 * 1024);
    const exact = installStandardFetch({
      manifest: () => new Response(exactBody, { status: 200 }),
    });
    expect(await prefetchNext(baseOptions())).toEqual({ ok: true, bytes: 64 * 1024 });
    expect(exact.calls.filter((call) => call.url === "/api/v2/playback/leases/stop")).toHaveLength(1);

    const declared = installStandardFetch({
      manifest: () => new Response("a", {
        status: 200,
        headers: { "content-length": String(64 * 1024 + 1) },
      }),
    });
    expect(await prefetchNext(baseOptions()))
      .toEqual({ ok: false, reason: "manifest_too_large", bytes: 0 });
    expect(declared.calls.filter((call) => call.url === MANIFEST_URL)).toHaveLength(1);
  });

  it("rejects a plan that misses the exact /vod-2.m3u8 binding and still releases its lease", async () => {
    const { calls } = installStandardFetch({
      mutatePlan: (plan) => {
        plan.lease.id = "lease-wrong-path";
        plan.target.url = `${MEDIA_ORIGIN}/vod-1.m3u8`;
      },
    });

    expect(await prefetchNext(baseOptions()))
      .toEqual({ ok: false, reason: "plan_binding_mismatch", bytes: 0 });
    expect(calls.some((call) => call.url.startsWith(MEDIA_ORIGIN))).toBe(false);
    const stops = calls.filter((call) => call.url === "/api/v2/playback/leases/stop");
    expect(stops).toHaveLength(1);
    expect(stops[0].body.lease.id).toBe("lease-wrong-path");
  });

  it("never stops a lease from a mismatched requestId", async () => {
    const { calls } = installStandardFetch({
      mutatePlan: (plan) => {
        plan.requestId = "foreign-request-id";
        plan.lease.id = "lease-current-playback";
      },
    });

    expect(await prefetchNext(baseOptions()))
      .toEqual({ ok: false, reason: "plan_binding_mismatch", bytes: 0 });
    expect(calls.some((call) => call.url === MANIFEST_URL)).toBe(false);
    expect(calls.some((call) => call.url === "/api/v2/playback/leases/stop")).toBe(false);
  });

  it("keeps a single in-flight prefetch and reports busy without extra requests", async () => {
    let manifestStarted!: () => void;
    const started = new Promise<void>((resolve) => { manifestStarted = resolve; });
    let resolveManifest!: (response: Response) => void;
    const manifestDeferred = new Promise<Response>((resolve) => { resolveManifest = resolve; });
    const { calls } = installFetch((call) => {
      if (call.url === "/api/v2/playback/plans") return jsonResponse(makePlan(call.body));
      if (call.url === MANIFEST_URL) {
        manifestStarted();
        return manifestDeferred;
      }
      if (call.url === "/api/v2/playback/leases/stop") return jsonResponse({ version: 2, ok: true });
      throw new Error("unexpected call");
    });

    const first = prefetchNext(baseOptions());
    await started;
    expect(await prefetchNext(baseOptions()))
      .toEqual({ ok: false, reason: "busy", bytes: 0 });
    expect(calls.filter((call) => call.url === "/api/v2/playback/plans")).toHaveLength(1);
    expect(calls.filter((call) => call.url === MANIFEST_URL)).toHaveLength(1);
    expect(calls.filter((call) => call.url === "/api/v2/playback/leases/stop")).toHaveLength(0);

    resolveManifest(new Response("#EXTM3U\n", { status: 200 }));
    expect(await first).toEqual({ ok: true, bytes: 8 });
    expect(calls.filter((call) => call.url === "/api/v2/playback/leases/stop")).toHaveLength(1);
  });

  it("bounds a hanging manifest with timeout and releases the lease", async () => {
    vi.useFakeTimers();
    let manifestAborted = false;
    let manifestStarted!: () => void;
    const started = new Promise<void>((resolve) => { manifestStarted = resolve; });
    const { calls } = installFetch((call) => {
      if (call.url === "/api/v2/playback/plans") {
        return jsonResponse(makePlan(call.body, (plan) => { plan.lease.id = "lease-timeout"; }));
      }
      if (call.url === MANIFEST_URL) {
        manifestStarted();
        return new Promise((_resolve, reject) => {
          call.init.signal.addEventListener("abort", () => {
            manifestAborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          }, { once: true });
        });
      }
      if (call.url === "/api/v2/playback/leases/stop") return jsonResponse({ version: 2, ok: true });
      throw new Error("unexpected call");
    });

    const pending = prefetchNext(baseOptions());
    await started;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await pending).toEqual({ ok: false, reason: "timeout", bytes: 0 });
    expect(manifestAborted).toBe(true);
    const stops = calls.filter((call) => call.url === "/api/v2/playback/leases/stop");
    expect(stops).toHaveLength(1);
    expect(stops[0].body.lease.id).toBe("lease-timeout");
    await flush(4);
    expect(vi.getTimerCount()).toBe(0);
  });
});
