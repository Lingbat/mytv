import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error Isolated browser pilot module is intentionally outside the TS source build.
import { createPilotPlayer } from "../../scripts/direct-pilot/player.js";

const CSRF = "pilot-real-csrf-token";
const MEDIA_ORIGIN = "https://media.real.example";
const OTHER_ORIGIN = "https://other.real.example";
const REAL_URL = `${MEDIA_ORIGIN}/live/master.m3u8`;
const REAL_SHA = sha256Hex(REAL_URL);
const FIXED_IDS = [
  "cgtn",
  "cgtn_documentary",
  "zhejiang_tv",
  "zhejiang_intl",
  "zhijiang_doc",
] as const;
const PLAN_PATH = "/api/v2/playback/plans";
const STOP_PATH = "/api/v2/playback/leases/stop";
const RENEW_PATH = "/api/v2/playback/leases/renew";

type Listener = (...args: any[]) => void;
type FetchCall = { url: string; init: any; body: any };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hexBuffer(hex: string): ArrayBuffer {
  return Uint8Array.from(Buffer.from(hex, "hex")).buffer;
}

class FakeMediaElement {
  src = "";
  crossOrigin = "";
  currentTime = 0;
  paused = true;
  error: { code?: number } | null = null;
  private readonly listeners = new Map<string, Set<Listener>>();

  load = vi.fn(() => {});
  pause = vi.fn(() => { this.paused = true; });
  play = vi.fn(async () => { this.paused = false; });
  canPlayType = vi.fn((mime: string) => (mime === "audio/wav" ? "maybe" : ""));

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  removeAttribute(name: string): void {
    if (name === "src") this.src = "";
  }

  dispatch(type: string): void {
    for (const listener of Array.from(this.listeners.get(type) || [])) listener();
  }
}

class FakeHls {
  static instances: FakeHls[] = [];
  static supported = true;
  static isSupported = vi.fn(() => FakeHls.supported);
  static Events = Object.freeze({ ERROR: "hlsError", MANIFEST_PARSED: "hlsManifestParsed" });

  config: any;
  media: any = null;
  source = "";
  loaders: any[] = [];
  private readonly listeners = new Map<string, Set<Listener>>();

  attachMedia = vi.fn((media: any) => { this.media = media; });
  loadSource = vi.fn((url: string) => { this.source = url; });
  destroy = vi.fn(() => {
    for (const loader of this.loaders) {
      try { loader.destroy(); } catch { /* isolated cleanup */ }
    }
    this.loaders = [];
  });

  constructor(config: any) {
    this.config = config;
    FakeHls.instances.push(this);
  }

  registerLoader(loader: any): any {
    this.loaders.push(loader);
    return loader;
  }

  on(event: string, listener: Listener): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  emit(event: string, ...args: any[]): void {
    for (const listener of Array.from(this.listeners.get(event) || [])) listener(...args);
  }
}

function jsonResponse(body: unknown, status = 200, overrides: Record<string, any> = {}): any {
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    type: "basic",
    url: "",
    json: vi.fn(async () => body),
    text: vi.fn(async () => JSON.stringify(body)),
    arrayBuffer: vi.fn(async () => new ArrayBuffer(0)),
    headers: { get: () => null },
    ...overrides,
  };
}

function mediaResponse(url: string, body: string | ArrayBuffer = "#EXTM3U\n", status = 200, overrides: any = {}): any {
  const isBuffer = typeof body !== "string";
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    type: "cors",
    url,
    headers: { get: () => null },
    text: vi.fn(async () => (isBuffer ? "" : body)),
    arrayBuffer: vi.fn(async () => (isBuffer ? body : new TextEncoder().encode(body).buffer)),
    ...overrides,
  };
}

function makeRealPlan(requestBody: any, mutate?: (plan: any, call: FetchCall) => void, call?: FetchCall): any {
  const now = Date.now();
  const itemId = requestBody?.media?.itemId;
  const replaces = requestBody?.replaces;
  const plan = {
    version: 2,
    mediaPolicy: "strict-direct",
    planId: `plan-${itemId}-1`,
    requestId: requestBody.requestId,
    providerRevision: "r1",
    issuedAt: now - 1000,
    kind: "web-direct",
    startBefore: now + 60_000,
    lease: {
      id: replaces?.id ?? `lease-${itemId}-1`,
      generation: replaces ? replaces.generation + 1 : 1,
      renewAfter: now + 30_000,
      expiresAt: now + 60_000,
    },
    target: {
      engine: "mse",
      format: "hls",
      url: REAL_URL,
      mediaOrigins: [MEDIA_ORIGIN],
    },
  };
  if (mutate) mutate(plan, call as FetchCall);
  return plan;
}

function makeSyntheticPlan(requestBody: any): any {
  const now = Date.now();
  const itemId = requestBody?.media?.itemId;
  const audio = itemId === "audio" || itemId === "music-1" || itemId === "music-2" ||
    itemId === "radio-1" || itemId === "radio-2";
  const path = itemId === "audio" ? "/tone.wav" : itemId === "video" ? "/master.m3u8"
    : `/${itemId}.${audio ? "wav" : "m3u8"}`;
  return {
    version: 2,
    mediaPolicy: "strict-direct",
    planId: `plan-${itemId}-1`,
    requestId: requestBody.requestId,
    providerRevision: "r1",
    issuedAt: now - 1000,
    kind: "web-direct",
    startBefore: now + 60_000,
    lease: {
      id: `lease-${itemId}-1`,
      generation: 1,
      renewAfter: now + 30_000,
      expiresAt: now + 60_000,
    },
    target: {
      engine: audio ? "html-media" : "mse",
      format: audio ? "progressive" : "hls",
      url: `${MEDIA_ORIGIN}${path}`,
      mediaOrigins: [MEDIA_ORIGIN],
    },
  };
}

function installPilotFetch(options: {
  plan?: (call: FetchCall) => any;
  mutatePlan?: (plan: any, call: FetchCall) => void;
  renew?: (call: FetchCall) => any;
  stop?: (call: FetchCall) => any;
  media?: (call: FetchCall) => any;
} = {}): { mock: ReturnType<typeof vi.fn>; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const mock = vi.fn((url: string, init: any = {}) => {
    let body: any = null;
    try {
      body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    } catch {
      body = null;
    }
    const call = { url, init, body };
    calls.push(call);
    try {
      if (url === PLAN_PATH) {
        if (options.plan) return Promise.resolve(options.plan(call));
        return Promise.resolve(jsonResponse(makeRealPlan(
          call.body,
          (plan) => options.mutatePlan?.(plan, call),
          call,
        )));
      }
      if (url === RENEW_PATH) {
        if (options.renew) return Promise.resolve(options.renew(call));
        const now = Date.now();
        return Promise.resolve(jsonResponse({
          version: 2,
          lease: {
            id: call.body.lease.id,
            generation: call.body.lease.generation,
            renewAfter: now + 30_000,
            expiresAt: now + 60_000,
          },
        }));
      }
      if (url === STOP_PATH) {
        if (options.stop) return Promise.resolve(options.stop(call));
        return Promise.resolve(jsonResponse({ version: 2, ok: true }));
      }
      if (options.media && typeof url === "string" && url.startsWith("https://")) {
        return Promise.resolve(options.media(call));
      }
      return Promise.resolve(jsonResponse({ version: 2, error: { code: "unexpected_path", message: "unexpected" } }, 404));
    } catch (error) {
      return Promise.reject(error);
    }
  });
  vi.stubGlobal("fetch", mock);
  return { mock, calls };
}

function callsTo(calls: FetchCall[], path: string): FetchCall[] {
  return calls.filter((call) => call.url === path);
}

async function flush(turns = 20): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

async function waitForCondition(check: () => void, attempts = 120): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    try {
      check();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }
  check();
}

function createRealPlayer(element: FakeMediaElement, overrides: Record<string, any> = {}): any {
  return createPilotPlayer({
    element,
    csrf: CSRF,
    mediaOrigin: MEDIA_ORIGIN,
    Hls: FakeHls,
    enabledChannels: ["live"],
    realLive: { itemId: "cgtn", urlSha256: REAL_SHA },
    ...overrides,
  });
}

async function getRealHls(element = new FakeMediaElement(), fetchOptions: any = {}) {
  const fetchState = installPilotFetch(fetchOptions);
  const player = createRealPlayer(element);
  const pending = player.play("cgtn");
  await waitForCondition(() => expect(FakeHls.instances).toHaveLength(1));
  const hls = FakeHls.instances[0];
  return { player, pending, hls, fetchState };
}

function loaderContext(url: string, extra: Record<string, any> = {}): any {
  return { url, responseType: "text", type: "level", ...extra };
}

const LOADER_CONFIG = Object.freeze({
  timeout: 1000,
  loadPolicy: {
    default: {
      maxTimeToFirstByteMs: 1000,
      maxLoadTimeMs: 1000,
      timeoutRetry: null,
      errorRetry: null,
    },
  },
  maxRetry: 0,
  retryDelay: 0,
  maxRetryDelay: 0,
});

function loaderCallbacks() {
  return {
    onSuccess: vi.fn(),
    onError: vi.fn(),
    onTimeout: vi.fn(),
    onAbort: vi.fn(),
  };
}

beforeEach(() => {
  FakeHls.supported = true;
  FakeHls.instances = [];
  FakeHls.isSupported.mockReset();
  FakeHls.isSupported.mockImplementation(() => FakeHls.supported);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("direct-pilot real live registration and selection", () => {
  it.each(FIXED_IDS)("accepts fixed item id %s and requests pilot/r1/general mse hls", async (itemId) => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch();
    const player = createRealPlayer(element, {
      realLive: { itemId, urlSha256: REAL_SHA },
    });

    const pending = player.play(itemId);
    await waitForCondition(() => expect(FakeHls.instances).toHaveLength(1));
    const planCalls = callsTo(calls, PLAN_PATH);
    expect(planCalls).toHaveLength(1);
    expect(planCalls[0].body.media).toEqual({
      providerId: "pilot",
      providerRevision: "r1",
      itemId,
      scope: "general",
    });
    expect(planCalls[0].body.device).toEqual({
      version: 1,
      platform: "web",
      engine: "mse",
      formats: ["hls"],
      codecs: [],
      capabilities: ["anonymous-cors"],
    });

    const hls = FakeHls.instances[0];
    expect(hls.loadSource).toHaveBeenCalledWith(REAL_URL);
    hls.emit(FakeHls.Events.MANIFEST_PARSED);
    await flush();
    element.dispatch("playing");
    await expect(pending).resolves.toBeUndefined();
    await player.stop();
    expect(callsTo(calls, STOP_PATH)[0].body.lease).toEqual({ id: `lease-${itemId}-1`, generation: 1 });
  });

  it.each([
    ["unregistered channel", "sansha_tv"],
    ["synthetic live id", "live-1"],
    ["audio id", "audio"],
    ["uppercase id", "CGTN"],
    ["empty id", ""],
    ["non-string id", 7],
  ])("rejects %s before any network or Hls activity", (_name, itemId) => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch();
    expect(() => createRealPlayer(element, {
      realLive: { itemId, urlSha256: REAL_SHA },
    })).toThrow(expect.objectContaining({ code: "invalid_options" }));
    expect(calls).toHaveLength(0);
    expect(FakeHls.instances).toHaveLength(0);
  });

  it.each([
    ["short digest", "a".repeat(63)],
    ["uppercase digest", "A".repeat(64)],
    ["non-hex digest", "g".repeat(64)],
    ["padded digest", ` ${REAL_SHA}`],
    ["missing digest", undefined],
  ])("rejects urlSha256 with %s", (_name, urlSha256) => {
    const element = new FakeMediaElement();
    expect(() => createRealPlayer(element, {
      realLive: { itemId: "cgtn", urlSha256 },
    })).toThrow(expect.objectContaining({ code: "invalid_options" }));
  });

  it("rejects malformed or over-specified realLive values", () => {
    const element = new FakeMediaElement();
    for (const realLive of [
      "cgtn",
      ["cgtn", REAL_SHA],
      { itemId: "cgtn", urlSha256: REAL_SHA, origin: MEDIA_ORIGIN },
      {},
    ]) {
      expect(() => createRealPlayer(element, { realLive }))
        .toThrow(expect.objectContaining({ code: "invalid_options" }));
    }
  });

  it("only plays the selected real item in real mode and requires live to be enabled", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch();
    const player = createRealPlayer(element);
    for (const other of ["zhejiang_tv", "zhijiang_doc", "live-1", "video", "audio"]) {
      await expect(player.play(other)).rejects.toMatchObject({ code: "invalid_item" });
    }
    expect(calls).toHaveLength(0);
    expect(FakeHls.instances).toHaveLength(0);

    const disabled = createRealPlayer(element, { enabledChannels: [] });
    await expect(disabled.play("cgtn")).rejects.toMatchObject({ code: "channel_disabled" });
    expect(calls).toHaveLength(0);
    expect(FakeHls.instances).toHaveLength(0);

    FakeHls.supported = false;
    const unsupported = createRealPlayer(element);
    await expect(unsupported.play("cgtn")).rejects.toMatchObject({ code: "format_unsupported" });
    expect(calls).toHaveLength(0);
    expect(FakeHls.instances).toHaveLength(0);
  });
});

describe("direct-pilot real live response binding and WebCrypto SHA-256", () => {
  it("verifies SHA-256 with WebCrypto, binds the plan response, and configures the restricted loader", async () => {
    const element = new FakeMediaElement();
    const digestMock = vi.fn(async (algorithm: string, data: Uint8Array) => {
      expect(algorithm).toBe("SHA-256");
      expect(new TextDecoder().decode(data)).toBe(REAL_URL);
      return hexBuffer(REAL_SHA);
    });
    vi.stubGlobal("crypto", { subtle: { digest: digestMock } });
    const { calls } = installPilotFetch();
    const player = createRealPlayer(element);

    const pending = player.play("cgtn");
    await waitForCondition(() => expect(FakeHls.instances).toHaveLength(1));
    expect(digestMock).toHaveBeenCalledTimes(1);

    const hls = FakeHls.instances[0];
    expect(hls.config).toMatchObject({
      enableWorker: false,
      autoStartLoad: true,
      testBandwidth: false,
      startLevel: 0,
      manifestLoadingTimeOut: 6000,
      manifestLoadingMaxRetry: 0,
      levelLoadingTimeOut: 6000,
      levelLoadingMaxRetry: 0,
      fragLoadingTimeOut: 6000,
      fragLoadingMaxRetry: 0,
      maxBufferLength: 10,
      backBufferLength: 0,
      lowLatencyMode: false,
    });
    expect(typeof hls.config.loader).toBe("function");
    expect(hls.config.pLoader).toBe(hls.config.loader);
    expect(hls.config.fLoader).toBe(hls.config.loader);
    expect(typeof hls.config.xhrSetup).toBe("function");
    expect(hls.loadSource).toHaveBeenCalledWith(REAL_URL);

    const allowedXhr = { withCredentials: true };
    hls.config.xhrSetup(allowedXhr, REAL_URL);
    expect(allowedXhr.withCredentials).toBe(false);
    expect(() => hls.config.xhrSetup({}, `${MEDIA_ORIGIN}/live/../other.m3u8?x=1`))
      .toThrow(expect.objectContaining({ code: "signed_url_forbidden" }));
    expect(() => hls.config.xhrSetup({}, `${MEDIA_ORIGIN}/live%3Ftoken.m3u8`))
      .toThrow(expect.objectContaining({ code: "signed_url_forbidden" }));
    expect(() => hls.config.xhrSetup({}, `${OTHER_ORIGIN}/live/master.m3u8`))
      .toThrow(expect.objectContaining({ code: "origin_not_allowed" }));
    expect(() => hls.config.xhrSetup({}, `https://user:pass@${new URL(MEDIA_ORIGIN).host}/live/master.m3u8`))
      .toThrow(expect.objectContaining({ code: "url_credentials_forbidden" }));

    hls.emit(FakeHls.Events.MANIFEST_PARSED);
    await flush();
    element.dispatch("playing");
    await expect(pending).resolves.toBeUndefined();
    await player.stop();
    expect(callsTo(calls, STOP_PATH)).toHaveLength(1);
  });

  it.each([
    ["query", (plan: any) => { plan.target.url = `${REAL_URL}?token=1`; }, "signed_url_forbidden"],
    ["empty query", (plan: any) => { plan.target.url = `${REAL_URL}?`; }, "signed_url_forbidden"],
    ["encoded query", (plan: any) => { plan.target.url = `${REAL_URL}%3Ftoken=1`; }, "signed_url_forbidden"],
    ["double encoded query", (plan: any) => { plan.target.url = `${REAL_URL}%253Ftoken=1`; }, "signed_url_forbidden"],
    ["lowercase encoded query", (plan: any) => { plan.target.url = `${REAL_URL}%3ftoken=1`; }, "signed_url_forbidden"],
    ["split encoded query", (plan: any) => { plan.target.url = `${REAL_URL}%25%33%46token=1`; }, "signed_url_forbidden"],
    ["cross origin", (plan: any) => {
      plan.target.url = `${OTHER_ORIGIN}/live/master.m3u8`;
      plan.target.mediaOrigins = [OTHER_ORIGIN];
    }, "origin_not_allowed"],
    ["extra media origin", (plan: any) => {
      plan.target.mediaOrigins = [MEDIA_ORIGIN, OTHER_ORIGIN];
    }, "origin_not_allowed"],
    ["credentials", (plan: any) => {
      plan.target.url = `https://user:pass@${new URL(MEDIA_ORIGIN).host}/live/master.m3u8`;
    }, "invalid_target"],
    ["empty userinfo", (plan: any) => {
      plan.target.url = `https://@${new URL(MEDIA_ORIGIN).host}/live/master.m3u8`;
    }, "url_credentials_forbidden"],
    ["changed source path", (plan: any) => {
      plan.target.url = `${MEDIA_ORIGIN}/live/other.m3u8`;
    }, "plan_binding_mismatch"],
    ["wrong provider revision", (plan: any) => { plan.providerRevision = "r2"; }, "plan_binding_mismatch"],
    ["wrong request id", (plan: any) => { plan.requestId = "pilot-cgtn-other"; }, "plan_binding_mismatch"],
    ["wrong engine", (plan: any) => { plan.target.engine = "html-media"; }, "plan_binding_mismatch"],
    ["wrong format", (plan: any) => { plan.target.format = "progressive"; }, "plan_binding_mismatch"],
    ["non-canonical host", (plan: any) => {
      plan.target.url = `https://MEDIA.REAL.EXAMPLE/live/master.m3u8`;
    }, "invalid_url"],
    ["fragment", (plan: any) => { plan.target.url = `${REAL_URL}#frag`; }, "invalid_url"],
    ["backslash", (plan: any) => { plan.target.url = `${MEDIA_ORIGIN}/live\\master.m3u8`; }, "invalid_url"],
  ])("rejects %s plan and releases its lease without media", async (_name, mutate, code) => {
    const element = new FakeMediaElement();
    const applyMutation = mutate as (plan: any, call?: FetchCall) => void;
    const { calls } = installPilotFetch({ mutatePlan: (plan, call) => applyMutation(plan, call) });
    const player = createRealPlayer(element);

    await expect(player.play("cgtn")).rejects.toMatchObject({ code });
    await waitForCondition(() => expect(callsTo(calls, STOP_PATH)).toHaveLength(1));
    expect(FakeHls.instances).toHaveLength(0);
    expect(element.play).not.toHaveBeenCalled();
    expect(element.src).toBe("");
    expect(callsTo(calls, STOP_PATH)[0].body.lease).toEqual({ id: "lease-cgtn-1", generation: 1 });
  });

  it("fails closed when WebCrypto SHA-256 is unavailable or rejects", async () => {
    for (const cryptoValue of [
      {},
      { subtle: { digest: vi.fn(async () => { throw new Error("digest failed"); }) } },
    ]) {
      FakeHls.instances = [];
      const element = new FakeMediaElement();
      const { calls } = installPilotFetch();
      vi.stubGlobal("crypto", cryptoValue);
      const player = createRealPlayer(element);

      await expect(player.play("cgtn")).rejects.toMatchObject({ code: "crypto_unavailable" });
      await waitForCondition(() => expect(callsTo(calls, STOP_PATH)).toHaveLength(1));
      expect(FakeHls.instances).toHaveLength(0);
      expect(element.play).not.toHaveBeenCalled();
    }
  });
});

describe("direct-pilot real live restricted HLS loader", () => {
  it("uses anonymous fetch options, exact Origin, no query, optional Range only, and supports text/arraybuffer", async () => {
    const element = new FakeMediaElement();
    let mediaCalls = 0;
    const { player, pending, hls, fetchState } = await getRealHls(element, {
      media: (call: FetchCall) => {
        mediaCalls += 1;
        if (call.url.includes("variant")) return mediaResponse(call.url, "#EXTM3U\n");
        return mediaResponse(call.url, new Uint8Array([1, 2, 3, 4]).buffer);
      },
    });
    const variantUrl = `${MEDIA_ORIGIN}/live/variant.m3u8`;
    const segmentUrl = `${MEDIA_ORIGIN}/live/seg.ts`;
    const loader = hls.registerLoader(new hls.config.loader());
    const callbacks = loaderCallbacks();

    loader.load(
      loaderContext(variantUrl, { rangeStart: 0, rangeEnd: 4 }),
      LOADER_CONFIG,
      callbacks,
    );
    await waitForCondition(() => expect(callbacks.onSuccess).toHaveBeenCalledTimes(1));

    const fetchCall = callsTo(fetchState.calls, variantUrl)[0];
    expect(fetchCall.init).toMatchObject({
      method: "GET",
      mode: "cors",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    expect(fetchCall.init.headers).toEqual({ Range: "bytes=0-3" });
    expect(fetchCall.init.signal).toBeTruthy();
    expect(fetchCall.init.signal.aborted).toBe(false);
    expect(callbacks.onSuccess.mock.calls[0][0]).toMatchObject({
      url: variantUrl,
      data: "#EXTM3U\n",
      code: 200,
    });
    expect(callbacks.onSuccess.mock.calls[0][1]).toMatchObject({
      loaded: 8,
      total: 8,
      chunkCount: 1,
    });

    const bufferLoader = hls.registerLoader(new hls.config.loader());
    const bufferCallbacks = loaderCallbacks();
    bufferLoader.load(
      loaderContext(segmentUrl, { responseType: "arraybuffer", type: "media-fragment" }),
      LOADER_CONFIG,
      bufferCallbacks,
    );
    await waitForCondition(() => expect(bufferCallbacks.onSuccess).toHaveBeenCalledTimes(1));
    const segmentCall = callsTo(fetchState.calls, segmentUrl)[0];
    expect(segmentCall.init.headers).toBeUndefined();
    expect(segmentCall.init.redirect).toBe("error");
    expect(segmentCall.init.credentials).toBe("omit");
    expect(segmentCall.init.referrerPolicy).toBe("no-referrer");
    const bufferResponse = bufferCallbacks.onSuccess.mock.calls[0][0];
    expect(bufferResponse.url).toBe(segmentUrl);
    expect(bufferResponse.code).toBe(200);
    expect(bufferResponse.data.byteLength).toBe(4);
    expect(mediaCalls).toBe(2);
    expect(loader.getResponseHeader("content-length")).toBeNull();
    expect(loader.getCacheAge()).toBeNull();

    await player.stop();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  });

  it.each([
    ["cross origin", `${OTHER_ORIGIN}/live/seg.ts`, "origin_not_allowed"],
    ["http downgrade", `http://${new URL(MEDIA_ORIGIN).host}/live/seg.ts`, "origin_not_allowed"],
    ["protocol relative cross origin", `//other.real.example/live/seg.ts`, "origin_not_allowed"],
    ["query", `${MEDIA_ORIGIN}/live/seg.ts?token=1`, "signed_url_forbidden"],
    ["empty query", `${MEDIA_ORIGIN}/live/seg.ts?`, "signed_url_forbidden"],
    ["encoded query", `${MEDIA_ORIGIN}/live/seg.ts%3Ftoken=1`, "signed_url_forbidden"],
    ["double encoded query", `${MEDIA_ORIGIN}/live/seg.ts%253Ftoken=1`, "signed_url_forbidden"],
    ["lowercase encoded query", `${MEDIA_ORIGIN}/live/seg.ts%3ftoken=1`, "signed_url_forbidden"],
    ["split encoded query", `${MEDIA_ORIGIN}/live/seg.ts%25%33%46token=1`, "signed_url_forbidden"],
    ["relative query", `/live/seg.ts?token=1`, "signed_url_forbidden"],
    ["credentials", `https://user:pass@${new URL(MEDIA_ORIGIN).host}/live/seg.ts`, "url_credentials_forbidden"],
    ["empty userinfo", `https://@${new URL(MEDIA_ORIGIN).host}/live/seg.ts`, "url_credentials_forbidden"],
    ["fragment", `${MEDIA_ORIGIN}/live/seg.ts#frag`, "invalid_url"],
    ["backslash", `${MEDIA_ORIGIN}/live\\seg.ts`, "invalid_url"],
    ["empty url", "", "invalid_url"],
    ["javascript scheme", "javascript:alert(1)", "origin_not_allowed"],
    ["data scheme", "data:text/plain,no", "origin_not_allowed"],
  ])("blocks %s child resource before fetch", async (_name, url, expectedText) => {
    const { player, pending, hls, fetchState } = await getRealHls();
    const loader = hls.registerLoader(new hls.config.loader());
    const callbacks = loaderCallbacks();
    const before = fetchState.mock.mock.calls.length;

    loader.load(loaderContext(url), LOADER_CONFIG, callbacks);
    expect(fetchState.mock.mock.calls.length).toBe(before);
    expect(callbacks.onSuccess).not.toHaveBeenCalled();
    expect(callbacks.onError).toHaveBeenCalledTimes(1);
    expect(callbacks.onError.mock.calls[0][0]).toEqual({ code: 0, text: expectedText });

    await player.stop();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  });

  it("rejects redirects, response URL changes, response query, and HTTP failures", async () => {
    const element = new FakeMediaElement();
    const url = `${MEDIA_ORIGIN}/live/seg.ts`;
    let nextResponse: any;
    const { player, pending, hls } = await getRealHls(element, {
      media: () => nextResponse,
    });

    const cases: Array<{ name: string; response: () => any; code: number; text: string }> = [
      {
        name: "opaque redirect",
        response: () => mediaResponse(url, "", 0, { type: "opaqueredirect", ok: false, status: 0, url: "" }),
        code: 0,
        text: "redirect_blocked",
      },
      {
        name: "3xx status",
        response: () => mediaResponse(url, "", 302, { ok: false, status: 302 }),
        code: 0,
        text: "redirect_blocked",
      },
      {
        name: "redirected response",
        response: () => mediaResponse(url, "#EXTM3U\n", 200, { redirected: true }),
        code: 0,
        text: "redirect_blocked",
      },
      {
        name: "response URL origin change",
        response: () => mediaResponse(`${OTHER_ORIGIN}/live/seg.ts`, "#EXTM3U\n"),
        code: 0,
        text: "origin_not_allowed",
      },
      {
        name: "response URL query",
        response: () => mediaResponse(`${url}?token=1`, "#EXTM3U\n"),
        code: 0,
        text: "signed_url_forbidden",
      },
      {
        name: "network failure",
        response: () => Promise.reject(new TypeError("Failed to fetch")),
        code: 0,
        text: "fetch_failed",
      },
      {
        name: "http 403",
        response: () => mediaResponse(url, "", 403, { ok: false, status: 403 }),
        code: 403,
        text: "http_403",
      },
    ];

    for (const item of cases) {
      nextResponse = item.response();
      const loader = hls.registerLoader(new hls.config.loader());
      const callbacks = loaderCallbacks();
      loader.load(loaderContext(url), LOADER_CONFIG, callbacks);
      await waitForCondition(() => expect(callbacks.onError).toHaveBeenCalledTimes(1));
      expect(callbacks.onSuccess).not.toHaveBeenCalled();
      expect(callbacks.onError.mock.calls[0][0]).toEqual({ code: item.code, text: item.text });
      loader.destroy();
    }

    await player.stop();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  });

  it("aborts and ignores late responses on loader abort/destroy and player stop", async () => {
    const element = new FakeMediaElement();
    let rejectPending: ((error: any) => void) | undefined;
    let resolvePending: ((value: any) => void) | undefined;
    let capturedSignal: any;
    const { player, pending, hls, fetchState } = await getRealHls(element, {
      media: (call: FetchCall) => new Promise((resolve, reject) => {
        capturedSignal = call.init.signal;
        resolvePending = resolve;
        rejectPending = reject;
      }),
    });
    const url = `${MEDIA_ORIGIN}/live/seg.ts`;

    const abortLoader = hls.registerLoader(new hls.config.loader());
    const abortCallbacks = loaderCallbacks();
    abortLoader.load(loaderContext(url), LOADER_CONFIG, abortCallbacks);
    expect(capturedSignal?.aborted).toBe(false);
    abortLoader.abort();
    expect(capturedSignal?.aborted).toBe(true);
    expect(abortCallbacks.onAbort).toHaveBeenCalledTimes(1);
    resolvePending?.(mediaResponse(url, "#EXTM3U\n"));
    await flush(20);
    expect(abortCallbacks.onSuccess).not.toHaveBeenCalled();
    expect(abortCallbacks.onError).not.toHaveBeenCalled();

    capturedSignal = undefined;
    const destroyLoader = hls.registerLoader(new hls.config.loader());
    const destroyCallbacks = loaderCallbacks();
    destroyLoader.load(loaderContext(url), LOADER_CONFIG, destroyCallbacks);
    expect(capturedSignal?.aborted).toBe(false);
    destroyLoader.destroy();
    expect(capturedSignal?.aborted).toBe(true);
    expect(destroyCallbacks.onAbort).not.toHaveBeenCalled();
    rejectPending?.(new TypeError("late abort"));
    await flush(20);
    expect(destroyCallbacks.onSuccess).not.toHaveBeenCalled();
    expect(destroyCallbacks.onError).not.toHaveBeenCalled();

    capturedSignal = undefined;
    const stopLoader = hls.registerLoader(new hls.config.loader());
    const stopCallbacks = loaderCallbacks();
    stopLoader.load(loaderContext(url), LOADER_CONFIG, stopCallbacks);
    expect(capturedSignal?.aborted).toBe(false);
    await player.stop();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    expect(capturedSignal?.aborted).toBe(true);
    resolvePending?.(mediaResponse(url, "#EXTM3U\n"));
    await flush(20);
    expect(stopCallbacks.onSuccess).not.toHaveBeenCalled();
    expect(stopCallbacks.onError).not.toHaveBeenCalled();
    expect(element.play).not.toHaveBeenCalled();
    expect(callsTo(fetchState.calls, STOP_PATH)).toHaveLength(1);
  });

  it("times out pending loader fetches without invoking success or error", async () => {
    const element = new FakeMediaElement();
    const url = `${MEDIA_ORIGIN}/live/seg.ts`;
    const { player, pending, hls } = await getRealHls(element, {
      media: (call: FetchCall) => new Promise((_resolve, reject) => {
        call.init.signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      }),
    });
    vi.useFakeTimers();
    const loader = hls.registerLoader(new hls.config.loader());
    const callbacks = loaderCallbacks();
    loader.load(loaderContext(url), LOADER_CONFIG, callbacks);
    vi.advanceTimersByTime(1000);
    await flush(10);
    expect(callbacks.onTimeout).toHaveBeenCalledTimes(1);
    expect(callbacks.onSuccess).not.toHaveBeenCalled();
    expect(callbacks.onError).not.toHaveBeenCalled();
    vi.useRealTimers();
    await player.stop();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  });
});

describe("direct-pilot real live generation, stop, and late results", () => {
  it("does not start media when stop arrives before the plan response, and releases the late lease", async () => {
    const element = new FakeMediaElement();
    let resolvePlan: ((response: any) => void) | undefined;
    const { calls } = installPilotFetch({
      plan: () => new Promise((resolve) => { resolvePlan = resolve; }),
    });
    const player = createRealPlayer(element);
    const pending = player.play("cgtn");
    await waitForCondition(() => expect(resolvePlan).toBeTypeOf("function"));

    await player.stop();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    resolvePlan?.(jsonResponse(makeRealPlan(calls[0].body)));
    await waitForCondition(() => expect(callsTo(calls, STOP_PATH)).toHaveLength(1));
    expect(callsTo(calls, STOP_PATH)[0].body.lease).toEqual({ id: "lease-cgtn-1", generation: 1 });
    expect(FakeHls.instances).toHaveLength(0);
    expect(element.play).not.toHaveBeenCalled();
  });

  it("ignores late SHA-256 completion after stop and does not start Hls or media", async () => {
    const element = new FakeMediaElement();
    let resolveDigest: ((value: ArrayBuffer) => void) | undefined;
    const digestMock = vi.fn(() => new Promise<ArrayBuffer>((resolve) => { resolveDigest = resolve; }));
    vi.stubGlobal("crypto", { subtle: { digest: digestMock } });
    const { calls } = installPilotFetch();
    const player = createRealPlayer(element);
    const pending = player.play("cgtn");
    await waitForCondition(() => expect(digestMock).toHaveBeenCalledTimes(1));

    await player.stop();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    await waitForCondition(() => expect(callsTo(calls, STOP_PATH)).toHaveLength(1));
    resolveDigest?.(hexBuffer(REAL_SHA));
    await flush(30);
    expect(FakeHls.instances).toHaveLength(0);
    expect(element.play).not.toHaveBeenCalled();
    expect(callsTo(calls, STOP_PATH)).toHaveLength(1);
  });

  it("serializes replacement during pending SHA-256 verification and carries the lease generation forward", async () => {
    const element = new FakeMediaElement();
    let resolveFirstDigest: ((value: ArrayBuffer) => void) | undefined;
    let digestCalls = 0;
    const digestMock = vi.fn(() => {
      digestCalls += 1;
      if (digestCalls === 1) {
        return new Promise<ArrayBuffer>((resolve) => { resolveFirstDigest = resolve; });
      }
      return Promise.resolve(hexBuffer(REAL_SHA));
    });
    vi.stubGlobal("crypto", { subtle: { digest: digestMock } });
    const { calls } = installPilotFetch();
    const player = createRealPlayer(element);

    const first = player.play("cgtn");
    await waitForCondition(() => expect(resolveFirstDigest).toBeTypeOf("function"));
    const second = player.play("cgtn");
    await expect(first).rejects.toMatchObject({ code: "cancelled" });
    await flush(20);
    expect(callsTo(calls, PLAN_PATH)).toHaveLength(1);

    resolveFirstDigest?.(hexBuffer(REAL_SHA));
    await waitForCondition(() => expect(callsTo(calls, PLAN_PATH)).toHaveLength(2));
    expect(callsTo(calls, PLAN_PATH)[1].body.replaces).toEqual({ id: "lease-cgtn-1", generation: 1 });
    await waitForCondition(() => expect(FakeHls.instances).toHaveLength(1));
    const hls = FakeHls.instances[0];
    hls.emit(FakeHls.Events.MANIFEST_PARSED);
    await flush();
    element.dispatch("playing");
    await expect(second).resolves.toBeUndefined();

    await player.stop();
    const stopCalls = callsTo(calls, STOP_PATH);
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body.lease).toEqual({ id: "lease-cgtn-1", generation: 2 });
  });
});

describe("direct-pilot synthetic regression", () => {
  it("keeps synthetic mode defaults and the old xhrSetup path when realLive is omitted", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch({
      plan: (call) => jsonResponse(makeSyntheticPlan(call.body)),
    });
    const player = createPilotPlayer({
      element,
      csrf: CSRF,
      mediaOrigin: MEDIA_ORIGIN,
      Hls: FakeHls,
      enabledChannels: ["live"],
    });

    const pending = player.play("live-1");
    await flush(20);
    expect(FakeHls.instances).toHaveLength(1);
    const hls = FakeHls.instances[0];
    expect(hls.config.loader).toBeUndefined();
    expect(hls.config.pLoader).toBeUndefined();
    expect(hls.config.fLoader).toBeUndefined();
    expect(typeof hls.config.xhrSetup).toBe("function");
    expect(hls.loadSource).toHaveBeenCalledWith(`${MEDIA_ORIGIN}/live-1.m3u8`);

    const relativeXhr = { withCredentials: true };
    hls.config.xhrSetup(relativeXhr, "/segments/1.ts");
    expect(relativeXhr.withCredentials).toBe(false);
    expect(() => hls.config.xhrSetup({}, `${OTHER_ORIGIN}/segments/1.ts`))
      .toThrow(expect.objectContaining({ code: "origin_not_allowed" }));

    hls.emit(FakeHls.Events.MANIFEST_PARSED);
    await flush();
    element.dispatch("playing");
    await expect(pending).resolves.toBeUndefined();
    await player.stop();
    expect(callsTo(calls, STOP_PATH)).toHaveLength(1);

    const audioPlayer = createPilotPlayer({
      element,
      csrf: CSRF,
      mediaOrigin: MEDIA_ORIGIN,
      Hls: FakeHls,
    });
    const audioPending = audioPlayer.play("audio");
    await flush(20);
    expect(element.src).toBe(`${MEDIA_ORIGIN}/tone.wav`);
    element.dispatch("playing");
    await expect(audioPending).resolves.toBeUndefined();
    await audioPlayer.stop();
  });
});
