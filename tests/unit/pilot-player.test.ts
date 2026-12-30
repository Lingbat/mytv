import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error Isolated browser pilot module is intentionally outside the TS source build.
import { createPilotPlayer } from "../../scripts/direct-pilot/player.js";

const CSRF = "pilot-csrf-token";
const MEDIA_ORIGIN = "https://media.pilot.example";
const AUDIO_URL = `${MEDIA_ORIGIN}/tone.wav`;
const VIDEO_URL = `${MEDIA_ORIGIN}/master.m3u8`;
const NOW = 1_893_456_000_000;

type Listener = (...args: any[]) => void;
type FetchCall = { url: string; init: any; body: any };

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

  listenersFor(type: string): Listener[] {
    return Array.from(this.listeners.get(type) || []);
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
  private readonly listeners = new Map<string, Set<Listener>>();

  attachMedia = vi.fn((media: any) => { this.media = media; });
  loadSource = vi.fn((url: string) => { this.source = url; });
  destroy = vi.fn();

  constructor(config: any) {
    this.config = config;
    FakeHls.instances.push(this);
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

function jsonResponse(body: unknown, status = 200): any {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn(async () => body),
  };
}

const PROGRESSIVE_ITEMS = new Set(["audio", "music-1", "music-2", "radio-1", "radio-2"]);
const CHANNEL_ITEMS = [
  ["live-1", "live"],
  ["live-2", "live"],
  ["vod-1", "vod"],
  ["vod-2", "vod"],
  ["music-1", "music"],
  ["music-2", "music"],
  ["radio-1", "radio"],
  ["radio-2", "radio"],
] as const;
const ALL_CHANNELS = ["live", "vod", "music", "radio"];

function isProgressiveItem(itemId: string): boolean {
  return PROGRESSIVE_ITEMS.has(itemId);
}

function itemPath(itemId: string): string {
  if (itemId === "audio") return "/tone.wav";
  if (itemId === "video") return "/master.m3u8";
  return `/${itemId}.${isProgressiveItem(itemId) ? "wav" : "m3u8"}`;
}

function itemUrl(itemId: string): string {
  return `${MEDIA_ORIGIN}${itemPath(itemId)}`;
}

function makePlan(requestBody: any, mutate?: (plan: any) => void): any {
  const now = Date.now();
  const itemId = requestBody?.media?.itemId;
  const progressive = isProgressiveItem(itemId);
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
      engine: progressive ? "html-media" : "mse",
      format: progressive ? "progressive" : "hls",
      url: itemUrl(itemId),
      mediaOrigins: [MEDIA_ORIGIN],
    },
  };
  if (mutate) mutate(plan);
  return plan;
}

function installFetch(handler: (call: FetchCall) => any): { mock: ReturnType<typeof vi.fn>; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const mock = vi.fn((url: string, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    const call = { url, init, body };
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

function installPilotFetch(options: {
  mutatePlan?: (plan: any, call: FetchCall) => void;
  renew?: (call: FetchCall) => any;
  stop?: (call: FetchCall) => any;
} = {}): { mock: ReturnType<typeof vi.fn>; calls: FetchCall[] } {
  return installFetch((call) => {
    if (call.url === "/api/v2/playback/plans") {
      return jsonResponse(makePlan(call.body, (plan) => options.mutatePlan?.(plan, call)));
    }
    if (call.url === "/api/v2/playback/leases/renew") {
      if (options.renew) return options.renew(call);
      const now = Date.now();
      return jsonResponse({
        version: 2,
        lease: {
          id: call.body.lease.id,
          generation: call.body.lease.generation,
          renewAfter: now + 30_000,
          expiresAt: now + 60_000,
        },
      });
    }
    if (call.url === "/api/v2/playback/leases/stop") {
      if (options.stop) return options.stop(call);
      return jsonResponse({ version: 2, ok: true });
    }
    return jsonResponse({ version: 2, error: { code: "unexpected_path", message: "unexpected" } }, 404);
  });
}

async function flush(turns = 12): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

function callsTo(calls: FetchCall[], path: string): FetchCall[] {
  return calls.filter((call) => call.url === path);
}

function createPlayer(
  element: FakeMediaElement,
  Hls: any = FakeHls,
  enabledChannels?: readonly string[],
): any {
  return createPilotPlayer({
    element,
    csrf: CSRF,
    mediaOrigin: MEDIA_ORIGIN,
    Hls,
    ...(enabledChannels === undefined ? {} : { enabledChannels }),
  });
}

async function playAudioToPlaying(element: FakeMediaElement, player: any): Promise<void> {
  const pending = player.play("audio");
  await flush();
  expect(element.play).toHaveBeenCalledTimes(1);
  element.dispatch("playing");
  await expect(pending).resolves.toBeUndefined();
}

async function playVideoToPlaying(element: FakeMediaElement, player: any): Promise<FakeHls> {
  return playHlsToPlaying(element, player, "video");
}

async function playHlsToPlaying(element: FakeMediaElement, player: any, itemId: string): Promise<FakeHls> {
  const pending = player.play(itemId);
  await flush();
  const hls = FakeHls.instances[FakeHls.instances.length - 1];
  expect(hls).toBeTruthy();
  hls.emit(FakeHls.Events.MANIFEST_PARSED);
  await flush();
  element.dispatch("playing");
  await expect(pending).resolves.toBeUndefined();
  return hls;
}

async function playWavToPlaying(element: FakeMediaElement, player: any, itemId: string): Promise<void> {
  const pending = player.play(itemId);
  await flush();
  element.dispatch("playing");
  await expect(pending).resolves.toBeUndefined();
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

describe("direct-pilot player wiring", () => {
  it("requests the fixed audio plan with real same-origin v2 fetch, waits for playing, and releases anonymously", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch();
    const player = createPlayer(element);

    let settled = false;
    const pending = player.play("audio").then(() => { settled = true; });
    await flush();

    expect(calls).toHaveLength(1);
    const planCall = calls[0];
    expect(planCall.url).toBe("/api/v2/playback/plans");
    expect(planCall.init).toMatchObject({
      method: "POST",
      mode: "same-origin",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": CSRF,
      },
    });
    expect(planCall.body).toEqual({
      version: 2,
      mediaPolicy: "strict-direct",
      requestId: expect.stringMatching(/^pilot-audio-[A-Za-z0-9-]+$/),
      media: {
        providerId: "pilot",
        providerRevision: "r1",
        itemId: "audio",
        scope: "general",
      },
      device: {
        version: 1,
        platform: "web",
        engine: "html-media",
        formats: ["progressive"],
        codecs: [],
        capabilities: ["anonymous-cors"],
      },
    });

    expect(element.crossOrigin).toBe("anonymous");
    expect(element.src).toBe(AUDIO_URL);
    expect(element.play).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    expect(calls.some((call) => call.url.startsWith(MEDIA_ORIGIN) || call.url.startsWith("/p/") ||
      call.url === "/api/play")).toBe(false);

    element.dispatch("playing");
    await pending;
    expect(settled).toBe(true);

    const stopping = player.stop();
    await stopping;
    const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].init).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "X-CSRF-Token": CSRF },
    });
    expect(stopCalls[0].body).toEqual({
      version: 2,
      lease: { id: "lease-audio-1", generation: 1 },
    });
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");

    await player.stop();
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(1);
  });

  it("uses only the injected Hls constructor for video, keeps XHR anonymous, and enforces the exact origin", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch();
    vi.stubGlobal("Hls", class GlobalHls {
      static isSupported = vi.fn(() => { throw new Error("global Hls must not be used"); });
    });
    const player = createPlayer(element, FakeHls);

    let settled = false;
    const pending = player.play("video").then(() => { settled = true; });
    await flush();

    const planCall = callsTo(calls, "/api/v2/playback/plans")[0];
    expect(planCall.body.media).toEqual({
      providerId: "pilot",
      providerRevision: "r1",
      itemId: "video",
      scope: "general",
    });
    expect(planCall.body.device).toEqual({
      version: 1,
      platform: "web",
      engine: "mse",
      formats: ["hls"],
      codecs: [],
      capabilities: ["anonymous-cors"],
    });

    expect(FakeHls.instances).toHaveLength(1);
    const hls = FakeHls.instances[0];
    expect(hls.attachMedia).toHaveBeenCalledWith(element);
    expect(hls.loadSource).toHaveBeenCalledWith(VIDEO_URL);
    expect(element.crossOrigin).toBe("anonymous");
    expect(element.src).toBe("");
    expect(typeof hls.config.xhrSetup).toBe("function");

    const allowedXhr = { withCredentials: true };
    hls.config.xhrSetup(allowedXhr, VIDEO_URL);
    expect(allowedXhr.withCredentials).toBe(false);
    const relativeXhr = { withCredentials: true };
    hls.config.xhrSetup(relativeXhr, "/segments/1.ts");
    expect(relativeXhr.withCredentials).toBe(false);

    const blockedXhr = { withCredentials: true };
    expect(() => hls.config.xhrSetup(blockedXhr, "https://cdn.evil.example/segments/1.ts"))
      .toThrow(expect.objectContaining({ code: "origin_not_allowed" }));
    expect(blockedXhr.withCredentials).toBe(false);

    hls.emit(FakeHls.Events.MANIFEST_PARSED);
    await flush();
    expect(element.play).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    element.dispatch("playing");
    await pending;
    expect(settled).toBe(true);

    await player.stop();
    expect(hls.destroy).toHaveBeenCalledTimes(1);
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(1);
  });

  it("fails video locally when the injected Hls cannot run, without fetching or falling back", async () => {
    const element = new FakeMediaElement();
    const { mock } = installPilotFetch();
    FakeHls.supported = false;
    const player = createPlayer(element, FakeHls);

    await expect(player.play("video")).rejects.toMatchObject({ code: "format_unsupported" });
    expect(mock).not.toHaveBeenCalled();
    expect(FakeHls.instances).toHaveLength(0);
    expect(element.src).toBe("");
  });
});

describe("direct-pilot replacements and rapid switches", () => {
  it("switches an obtained lease with replaces, same id generation + 1, and does not stop first", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch();
    const player = createPlayer(element);

    await playAudioToPlaying(element, player);
    const videoPromise = player.play("video");

    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);
    await flush();

    const planCalls = callsTo(calls, "/api/v2/playback/plans");
    expect(planCalls).toHaveLength(2);
    expect(planCalls[1].body.replaces).toEqual({ id: "lease-audio-1", generation: 1 });
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);
    expect(FakeHls.instances).toHaveLength(1);

    FakeHls.instances[0].emit(FakeHls.Events.MANIFEST_PARSED);
    await flush();
    element.dispatch("playing");
    await expect(videoPromise).resolves.toBeUndefined();
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);

    await player.stop();
    const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body).toEqual({
      version: 2,
      lease: { id: "lease-audio-1", generation: 2 },
    });
  });

  it.each([
    [
      "changed id",
      (plan: any, call: FetchCall) => {
        if (call.body.replaces) plan.lease.id = "lease-other-1";
      },
      "invalid_lease",
    ],
    [
      "wrong generation",
      (plan: any, call: FetchCall) => {
        if (call.body.replaces) plan.lease.generation = call.body.replaces.generation + 2;
      },
      "late_lease",
    ],
  ])("rejects replacement with %s and releases both returned and replaced leases", async (_name, mutate, code) => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch({
      mutatePlan: (plan, call) => mutate(plan, call),
    });
    const player = createPlayer(element);
    await playAudioToPlaying(element, player);

    await expect(player.play("video")).rejects.toMatchObject({ code });
    await flush(20);

    expect(FakeHls.instances).toHaveLength(0);
    expect(element.src).toBe("");
    expect(element.pause).toHaveBeenCalled();
    const stoppedRefs = callsTo(calls, "/api/v2/playback/leases/stop")
      .map((call) => call.body.lease);
    expect(stoppedRefs).toHaveLength(2);
    expect(stoppedRefs).toEqual(expect.arrayContaining([
      { id: "lease-audio-1", generation: 1 },
      code === "invalid_lease"
        ? { id: "lease-other-1", generation: 2 }
        : { id: "lease-audio-1", generation: 3 },
    ]));
  });

  it("cleans up the old lease when a replacement issue fails without stopping before the plan request", async () => {
    const element = new FakeMediaElement();
    const { calls } = installFetch((call) => {
      if (call.url === "/api/v2/playback/plans") {
        if (call.body.replaces) {
          return jsonResponse({ version: 2, error: { code: "lease_conflict", message: "conflict" } }, 409);
        }
        return jsonResponse(makePlan(call.body));
      }
      if (call.url === "/api/v2/playback/leases/stop") return jsonResponse({ version: 2, ok: true });
      return jsonResponse({ version: 2, error: { code: "unexpected_path", message: "unexpected" } }, 404);
    });
    const player = createPlayer(element);
    await playAudioToPlaying(element, player);

    await expect(player.play("video")).rejects.toMatchObject({ code: "lease_conflict", status: 409 });
    await flush(20);

    expect(calls.map((call) => call.url)).toEqual([
      "/api/v2/playback/plans",
      "/api/v2/playback/plans",
      "/api/v2/playback/leases/stop",
    ]);
    expect(calls[1].body.replaces).toEqual({ id: "lease-audio-1", generation: 1 });
    expect(calls[2].body.lease).toEqual({ id: "lease-audio-1", generation: 1 });
    expect(FakeHls.instances).toHaveLength(0);
    expect(element.src).toBe("");
  });

  it("releases the advanced generation when media fails after a successful replacement", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch();
    const player = createPlayer(element, FakeHls);
    await playAudioToPlaying(element, player);

    const videoPending = player.play("video");
    await flush();
    expect(FakeHls.instances).toHaveLength(1);
    FakeHls.instances[0].emit(FakeHls.Events.ERROR, null, {
      fatal: true,
      type: "networkError",
      response: { code: 500 },
    });

    await expect(videoPending).rejects.toMatchObject({ code: "media_unreachable" });
    await flush(20);
    const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body.lease).toEqual({ id: "lease-audio-1", generation: 2 });
    expect(FakeHls.instances[0].destroy).toHaveBeenCalledTimes(1);
  });

  it("serializes rapid play calls so the last replacement advances the real lease generation and succeeds", async () => {
    const element = new FakeMediaElement();
    let deferResponses = false;
    let serverLease: { id: string; generation: number } | null = null;
    const outcomes: number[] = [];
    const held: Array<{ body: any; resolve: () => void }> = [];

    function processPlan(body: any): { status: number; plan: any } {
      let outcome: { status: number; plan: any };
      if (body.replaces) {
        if (!serverLease || body.replaces.id !== serverLease.id ||
            body.replaces.generation !== serverLease.generation) {
          outcome = { status: 409, plan: { version: 2, error: { code: "lease_conflict", message: "conflict" } } };
        } else {
          serverLease = { id: serverLease.id, generation: serverLease.generation + 1 };
          outcome = { status: 200, plan: makePlan(body) };
        }
      } else if (serverLease) {
        outcome = { status: 429, plan: { version: 2, error: { code: "concurrency_limit", message: "busy" } } };
      } else {
        serverLease = { id: `lease-${body.media.itemId}-1`, generation: 1 };
        outcome = { status: 200, plan: makePlan(body) };
      }
      outcomes.push(outcome.status);
      return outcome;
    }

    const { calls } = installFetch((call) => {
      if (call.url === "/api/v2/playback/plans") {
        const outcome = processPlan(call.body);
        if (!deferResponses) return jsonResponse(outcome.plan, outcome.status);
        return new Promise((resolve) => {
          held.push({ body: call.body, resolve: () => resolve(jsonResponse(outcome.plan, outcome.status)) });
        });
      }
      if (call.url === "/api/v2/playback/leases/stop") return jsonResponse({ version: 2, ok: true });
      return jsonResponse({ version: 2, error: { code: "unexpected_path", message: "unexpected" } }, 404);
    });
    const player = createPlayer(element, FakeHls);
    await playAudioToPlaying(element, player);
    expect(serverLease).toEqual({ id: "lease-audio-1", generation: 1 });

    deferResponses = true;
    const videoPromise = player.play("video");
    const videoRejection = expect(videoPromise).rejects.toMatchObject({ code: "cancelled" });
    await flush(20);
    expect(held).toHaveLength(1);
    expect(held[0].body.media.itemId).toBe("video");
    expect(held[0].body.replaces).toEqual({ id: "lease-audio-1", generation: 1 });
    expect(serverLease).toEqual({ id: "lease-audio-1", generation: 2 });

    const lastAudioPromise = player.play("audio");
    await flush(20);
    expect(held).toHaveLength(1);
    expect(held[0].body.media.itemId).toBe("video");

    held[0].resolve();
    await videoRejection;
    await flush(20);
    expect(held).toHaveLength(2);
    expect(held[1].body.media.itemId).toBe("audio");
    expect(held[1].body.replaces).toEqual({ id: "lease-audio-1", generation: 2 });
    expect(serverLease).toEqual({ id: "lease-audio-1", generation: 3 });

    held[1].resolve();
    await flush(20);
    element.dispatch("playing");
    await expect(lastAudioPromise).resolves.toBeUndefined();
    expect(outcomes).toEqual([200, 200, 200]);
    expect(FakeHls.instances).toHaveLength(0);
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);

    await player.stop();
    const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body.lease).toEqual({ id: "lease-audio-1", generation: 3 });
    expect(element.src).toBe("");
  });

  it("keeps the prior lease when a superseded replacement fails and lets the last play replace it", async () => {
    const element = new FakeMediaElement();
    let defer = false;
    const held: Array<{ body: any; resolve: (value: any) => void }> = [];
    let rapidAudioBody: any = null;
    const { calls } = installFetch((call) => {
      if (call.url === "/api/v2/playback/plans") {
        if (!defer) return jsonResponse(makePlan(call.body));
        if (call.body.media.itemId === "video") {
          return new Promise((resolve) => {
            held.push({ body: call.body, resolve: (value) => resolve(value) });
          });
        }
        rapidAudioBody = call.body;
        return jsonResponse(makePlan(call.body));
      }
      if (call.url === "/api/v2/playback/leases/stop") return jsonResponse({ version: 2, ok: true });
      return jsonResponse({ version: 2, error: { code: "unexpected_path", message: "unexpected" } }, 404);
    });
    const player = createPlayer(element, FakeHls);
    await playAudioToPlaying(element, player);

    defer = true;
    const videoPromise = player.play("video");
    const videoRejection = expect(videoPromise).rejects.toMatchObject({ code: "cancelled" });
    await flush(20);
    expect(held).toHaveLength(1);

    const lastAudioPromise = player.play("audio");
    await flush(20);
    expect(rapidAudioBody).toBeNull();

    held[0].resolve(jsonResponse({ version: 2, error: { code: "lease_conflict", message: "conflict" } }, 409));
    await videoRejection;
    await flush(20);
    expect(rapidAudioBody.replaces).toEqual({ id: "lease-audio-1", generation: 1 });

    element.dispatch("playing");
    await expect(lastAudioPromise).resolves.toBeUndefined();
    expect(element.src).toBe(AUDIO_URL);
    expect(FakeHls.instances).toHaveLength(0);
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);

    await player.stop();
    const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body.lease).toEqual({ id: "lease-audio-1", generation: 2 });
  });
});


describe("direct-pilot four-channel switches and bindings", () => {
  it("keeps live, vod, music, and radio disabled by default while original audio still works", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch();
    const player = createPlayer(element);

    for (const [itemId] of CHANNEL_ITEMS) {
      await expect(player.play(itemId)).rejects.toMatchObject({ code: "channel_disabled" });
    }
    expect(callsTo(calls, "/api/v2/playback/plans")).toHaveLength(0);
    expect(element.play).not.toHaveBeenCalled();
    expect(element.src).toBe("");

    await playAudioToPlaying(element, player);
    expect(callsTo(calls, "/api/v2/playback/plans")).toHaveLength(1);
    expect(element.src).toBe(AUDIO_URL);
    await player.stop();
  });

  it("rejects malformed enabledChannels options and accepts duplicate enabled channel names", () => {
    const element = new FakeMediaElement();
    for (const enabledChannels of ["live", [""], ["live", "audio"], ["video"], [1], null]) {
      expect(() => createPilotPlayer({ element, csrf: CSRF, mediaOrigin: MEDIA_ORIGIN, enabledChannels }))
        .toThrow(expect.objectContaining({ code: "invalid_options" }));
    }
    expect(() => createPlayer(element, FakeHls, ["live", "live"])).not.toThrow();
  });

  it.each(CHANNEL_ITEMS)(
    "plays %s when the %s channel is explicitly enabled with exact address and capabilities",
    async (itemId, channel) => {
      const element = new FakeMediaElement();
      const { calls } = installPilotFetch();
      const player = createPlayer(element, FakeHls, [channel]);
      const progressive = isProgressiveItem(itemId);

      if (progressive) {
        await playWavToPlaying(element, player, itemId);
        expect(element.crossOrigin).toBe("anonymous");
        expect(element.src).toBe(itemUrl(itemId));
        expect(element.play).toHaveBeenCalledTimes(1);
      } else {
        const hls = await playHlsToPlaying(element, player, itemId);
        expect(hls.attachMedia).toHaveBeenCalledWith(element);
        expect(hls.loadSource).toHaveBeenCalledWith(itemUrl(itemId));
        expect(element.crossOrigin).toBe("anonymous");
        expect(element.src).toBe("");
        expect(FakeHls.instances).toHaveLength(1);
      }

      const planCalls = callsTo(calls, "/api/v2/playback/plans");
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
        engine: progressive ? "html-media" : "mse",
        formats: [progressive ? "progressive" : "hls"],
        codecs: [],
        capabilities: ["anonymous-cors"],
      });
      expect(calls.every((call) => call.url === "/api/v2/playback/plans")).toBe(true);

      await player.stop();
      const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
      expect(stopCalls).toHaveLength(1);
      expect(stopCalls[0].body.lease).toEqual({ id: `lease-${itemId}-1`, generation: 1 });
      if (!progressive) expect(FakeHls.instances[0].destroy).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps channels independent and leaves current playback untouched when a disabled channel is requested", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch();
    const player = createPlayer(element, FakeHls, ["live", "music"]);

    const hls = await playHlsToPlaying(element, player, "live-1");
    const before = callsTo(calls, "/api/v2/playback/plans").length;

    for (const blocked of ["vod-1", "vod-2", "radio-1", "radio-2"]) {
      await expect(player.play(blocked)).rejects.toMatchObject({ code: "channel_disabled" });
    }
    expect(callsTo(calls, "/api/v2/playback/plans")).toHaveLength(before);
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);
    expect(hls.destroy).not.toHaveBeenCalled();
    expect(element.src).toBe("");

    await playWavToPlaying(element, player, "music-1");
    expect(element.src).toBe(itemUrl("music-1"));
    expect(hls.destroy).toHaveBeenCalledTimes(1);

    await player.stop();
    const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body.lease).toEqual({ id: "lease-live-1-1", generation: 2 });
  });

  it("fails HLS channels locally without fetching when Hls is unavailable, while WAV channels still play", async () => {
    const element = new FakeMediaElement();
    FakeHls.supported = false;
    const { calls } = installPilotFetch();
    const player = createPlayer(element, FakeHls, ALL_CHANNELS);

    await expect(player.play("live-2")).rejects.toMatchObject({ code: "format_unsupported" });
    await expect(player.play("vod-1")).rejects.toMatchObject({ code: "format_unsupported" });
    expect(calls).toHaveLength(0);
    expect(FakeHls.instances).toHaveLength(0);

    await playWavToPlaying(element, player, "radio-2");
    expect(element.src).toBe(itemUrl("radio-2"));
    expect(callsTo(calls, "/api/v2/playback/plans")).toHaveLength(1);
    await player.stop();
  });
});

describe("direct-pilot four-channel plan validation and v1 rejection", () => {
  it.each([
    ["live-1 wrong path", "live-1", (plan: any) => { plan.target.url = `${MEDIA_ORIGIN}/live-2.m3u8`; }, "plan_binding_mismatch"],
    ["vod-2 wrong extension", "vod-2", (plan: any) => { plan.target.url = `${MEDIA_ORIGIN}/vod-2.wav`; }, "plan_binding_mismatch"],
    ["music-1 wrong item path", "music-1", (plan: any) => { plan.target.url = `${MEDIA_ORIGIN}/radio-1.wav`; }, "plan_binding_mismatch"],
    ["radio-2 wrong engine and format", "radio-2", (plan: any) => {
      plan.target.engine = "mse";
      plan.target.format = "hls";
    }, "plan_binding_mismatch"],
    ["live-1 wrong format", "live-1", (plan: any) => { plan.target.format = "progressive"; }, "plan_binding_mismatch"],
    ["music-2 wrong origin", "music-2", (plan: any) => {
      plan.target.url = "https://other.pilot.example/music-2.wav";
      plan.target.mediaOrigins = ["https://other.pilot.example"];
    }, "origin_not_allowed"],
    ["vod-1 extra origin", "vod-1", (plan: any) => {
      plan.target.mediaOrigins = [MEDIA_ORIGIN, "https://cdn.pilot.example"];
    }, "origin_not_allowed"],
    ["radio-1 missing target", "radio-1", (plan: any) => { delete plan.target; }, "invalid_target"],
  ])("rejects %s and releases its lease without media", async (_name, itemId, mutate, code) => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch({ mutatePlan: (plan) => mutate(plan) });
    const player = createPlayer(element, FakeHls, ALL_CHANNELS);

    await expect(player.play(itemId)).rejects.toMatchObject({ code });
    await flush(20);

    expect(element.play).not.toHaveBeenCalled();
    expect(element.src).toBe("");
    expect(FakeHls.instances).toHaveLength(0);
    const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body.lease).toEqual({ id: `lease-${itemId}-1`, generation: 1 });
    expect(calls.every((call) => call.url === "/api/v2/playback/plans" ||
      call.url === "/api/v2/playback/leases/stop")).toBe(true);
  });

  it("rejects non-JSON channel responses without loading media or falling back", async () => {
    const element = new FakeMediaElement();
    const { calls } = installFetch((call) => {
      if (call.url === "/api/v2/playback/plans") {
        return { ok: true, status: 200, json: vi.fn(async () => { throw new Error("invalid json"); }) };
      }
      return jsonResponse({ version: 2, ok: true });
    });
    const player = createPlayer(element, FakeHls, ALL_CHANNELS);

    await expect(player.play("music-1")).rejects.toMatchObject({ code: "control_bad_response" });
    expect(element.play).not.toHaveBeenCalled();
    expect(element.src).toBe("");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("/api/v2/playback/plans");
    expect(calls.every((call) => call.url === "/api/v2/playback/plans")).toBe(true);
  });

  it("rejects v1 plans and v1 control errors without any v1 fallback or media load", async () => {
    {
      const element = new FakeMediaElement();
      const { calls } = installFetch((call) => {
        if (call.url === "/api/v2/playback/plans") {
          return jsonResponse({
            version: 1,
            mediaPolicy: "strict-direct",
            planId: "legacy-plan-1",
            requestId: call.body.requestId,
            providerRevision: "r1",
            issuedAt: Date.now() - 1000,
            kind: "web-direct",
            startBefore: Date.now() + 60_000,
            lease: {
              id: "legacy-lease-1",
              generation: 1,
              renewAfter: Date.now() + 30_000,
              expiresAt: Date.now() + 60_000,
            },
            target: {
              engine: "html-media",
              format: "progressive",
              url: `${MEDIA_ORIGIN}/music-1.wav`,
              mediaOrigins: [MEDIA_ORIGIN],
            },
          });
        }
        return jsonResponse({ version: 2, ok: true });
      });
      const player = createPlayer(element, FakeHls, ALL_CHANNELS);

      await expect(player.play("music-1")).rejects.toMatchObject({ code: "unknown_version" });
      await flush(20);
      expect(element.play).not.toHaveBeenCalled();
      expect(element.src).toBe("");
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe("/api/v2/playback/plans");
      expect(calls[0].body.version).toBe(2);
      expect(calls.some((call) => call.url === "/api/play" || call.url.startsWith("/p/"))).toBe(false);
    }

    {
      const element = new FakeMediaElement();
      const { calls } = installFetch((call) => {
        if (call.url === "/api/v2/playback/plans") {
          return jsonResponse({ version: 1, error: { code: "legacy_conflict", message: "v1" } }, 409);
        }
        return jsonResponse({ version: 2, ok: true });
      });
      const player = createPlayer(element, FakeHls, ALL_CHANNELS);

      await expect(player.play("live-1")).rejects.toMatchObject({ code: "control_http_error", status: 409 });
      await flush(20);
      expect(element.play).not.toHaveBeenCalled();
      expect(element.src).toBe("");
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe("/api/v2/playback/plans");
      expect(calls.some((call) => call.url === "/api/play" || call.url.startsWith("/p/"))).toBe(false);
    }
  });
});

describe("direct-pilot rapid channel switching", () => {
  it("serializes rapid channel plays before the first lease exists and skips superseded requests", async () => {
    const element = new FakeMediaElement();
    let firstBody: any = null;
    let resolveFirst: ((value: any) => void) | undefined;
    const { calls } = installFetch((call) => {
      if (call.url === "/api/v2/playback/plans") {
        if (!firstBody) {
          firstBody = call.body;
          return new Promise((resolve) => { resolveFirst = resolve; });
        }
        return jsonResponse(makePlan(call.body));
      }
      if (call.url === "/api/v2/playback/leases/stop") return jsonResponse({ version: 2, ok: true });
      return jsonResponse({ version: 2, error: { code: "unexpected_path", message: "unexpected" } }, 404);
    });
    const player = createPlayer(element, FakeHls, ALL_CHANNELS);

    const firstPromise = player.play("music-1");
    const firstRejection = expect(firstPromise).rejects.toMatchObject({ code: "cancelled" });
    await flush(20);
    expect(firstBody.media.itemId).toBe("music-1");
    expect(firstBody.replaces).toBeUndefined();

    const secondPromise = player.play("vod-1");
    const secondRejection = expect(secondPromise).rejects.toMatchObject({ code: "cancelled" });
    const lastPromise = player.play("radio-1");
    await flush(20);
    expect(callsTo(calls, "/api/v2/playback/plans")).toHaveLength(1);

    resolveFirst?.(jsonResponse(makePlan(firstBody)));
    await secondRejection;
    await flush(20);
    const planCalls = callsTo(calls, "/api/v2/playback/plans");
    expect(planCalls).toHaveLength(2);
    expect(planCalls[1].body.media.itemId).toBe("radio-1");
    expect(planCalls[1].body.replaces).toEqual({ id: "lease-music-1-1", generation: 1 });
    expect(calls.some((call) => call.body?.media?.itemId === "vod-1")).toBe(false);

    element.dispatch("playing");
    await expect(lastPromise).resolves.toBeUndefined();
    await firstRejection;
    expect(element.src).toBe(itemUrl("radio-1"));
    expect(FakeHls.instances).toHaveLength(0);
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);

    await player.stop();
    const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body.lease).toEqual({ id: "lease-music-1-1", generation: 2 });
  });

  it("releases a late channel lease when stopped before the plan returns", async () => {
    const element = new FakeMediaElement();
    let planBody: any = null;
    let resolvePlan: ((value: any) => void) | undefined;
    const { calls } = installFetch((call) => {
      if (call.url === "/api/v2/playback/plans") {
        planBody = call.body;
        return new Promise((resolve) => { resolvePlan = resolve; });
      }
      return jsonResponse({ version: 2, ok: true });
    });
    const player = createPlayer(element, FakeHls, ALL_CHANNELS);

    const pending = player.play("live-2");
    const rejection = expect(pending).rejects.toMatchObject({ code: "cancelled" });
    await flush(20);
    expect(planBody.media.itemId).toBe("live-2");

    await player.stop();
    await rejection;
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);

    resolvePlan?.(jsonResponse(makePlan(planBody)));
    await flush(20);
    const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body.lease).toEqual({ id: "lease-live-2-1", generation: 1 });
    expect(element.play).not.toHaveBeenCalled();
    expect(element.src).toBe("");
  });
});
describe("direct-pilot natural ended cleanup", () => {
  it.each(["audio", "video"] as const)(
    "stops renewing, releases the lease, and cleans media when %s ends naturally",
    async (itemId) => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const element = new FakeMediaElement();
      const { calls } = installPilotFetch();
      const player = createPlayer(element, FakeHls);

      let hls: FakeHls | null = null;
      if (itemId === "audio") await playAudioToPlaying(element, player);
      else hls = await playVideoToPlaying(element, player);

      element.dispatch("ended");
      await flush(20);

      const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
      expect(stopCalls).toHaveLength(1);
      expect(stopCalls[0].body).toEqual({
        version: 2,
        lease: { id: `lease-${itemId}-1`, generation: 1 },
      });
      expect(element.pause).toHaveBeenCalled();
      expect(element.src).toBe("");
      if (hls) expect(hls.destroy).toHaveBeenCalledTimes(1);
      expect(() => player.seek(0)).toThrow(expect.objectContaining({ code: "not_playing" }));

      await vi.advanceTimersByTimeAsync(31_000);
      await flush(20);
      expect(callsTo(calls, "/api/v2/playback/leases/renew")).toHaveLength(0);
      expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(1);

      await player.stop();
      expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(1);
    },
  );

  it("ignores delayed or stale ended events while switching to a new playback", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch();
    const player = createPlayer(element, FakeHls);

    await playAudioToPlaying(element, player);
    const staleEndedListeners = element.listenersFor("ended");
    expect(staleEndedListeners).toHaveLength(1);

    let switched = false;
    const videoPromise = player.play("video").then(() => { switched = true; });
    await flush();

    const hls = FakeHls.instances[0];
    expect(hls).toBeTruthy();
    element.dispatch("ended");
    await flush(20);
    expect(switched).toBe(false);
    expect(hls.destroy).not.toHaveBeenCalled();
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);

    hls.emit(FakeHls.Events.MANIFEST_PARSED);
    await flush();
    element.dispatch("playing");
    await videoPromise;
    expect(switched).toBe(true);

    for (const listener of staleEndedListeners) listener();
    await flush(20);
    expect(hls.destroy).not.toHaveBeenCalled();
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);
    expect(() => player.seek(1)).not.toThrow();

    await player.stop();
    const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body.lease).toEqual({ id: "lease-audio-1", generation: 2 });
  });
});

describe("direct-pilot validation", () => {
  it("rejects non-exact injected media origins and malformed options", () => {
    const element = new FakeMediaElement();
    for (const mediaOrigin of [
      "http://media.pilot.example",
      `${MEDIA_ORIGIN}/`,
      `${MEDIA_ORIGIN}/tone.wav`,
      "https://user:pass@media.pilot.example",
      "not-an-origin",
    ]) {
      expect(() => createPilotPlayer({ element, csrf: CSRF, mediaOrigin }))
        .toThrow(expect.objectContaining({ code: "invalid_options" }));
    }
    expect(() => createPilotPlayer({ element, csrf: "", mediaOrigin: MEDIA_ORIGIN }))
      .toThrow(expect.objectContaining({ code: "invalid_options" }));
    expect(() => createPilotPlayer({ element: {}, csrf: CSRF, mediaOrigin: MEDIA_ORIGIN }))
      .toThrow(expect.objectContaining({ code: "invalid_options" }));
  });

  it("rejects invalid item ids without issuing control or media requests", async () => {
    const element = new FakeMediaElement();
    const { mock } = installPilotFetch();
    const player = createPlayer(element);
    await expect(player.play("radio")).rejects.toMatchObject({ code: "invalid_item" });
    expect(mock).not.toHaveBeenCalled();
  });

  it.each([
    ["requestId", (plan: any) => { plan.requestId = "other-request"; }, "plan_binding_mismatch"],
    ["providerRevision", (plan: any) => { plan.providerRevision = "r2"; }, "plan_binding_mismatch"],
    ["engine", (plan: any) => { plan.target.engine = "mse"; }, "plan_binding_mismatch"],
    ["format", (plan: any) => { plan.target.format = "hls"; }, "plan_binding_mismatch"],
    ["wrong path", (plan: any) => { plan.target.url = `${MEDIA_ORIGIN}/other.wav`; }, "plan_binding_mismatch"],
    ["wrong origin", (plan: any) => {
      plan.target.url = "https://other.pilot.example/tone.wav";
      plan.target.mediaOrigins = ["https://other.pilot.example"];
    }, "origin_not_allowed"],
    ["extra origin", (plan: any) => {
      plan.target.mediaOrigins = [MEDIA_ORIGIN, "https://segments.pilot.example"];
    }, "origin_not_allowed"],
  ])("rejects mismatched %s and releases the returned lease without loading media", async (_name, mutate, code) => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch({ mutatePlan: mutate });
    const player = createPlayer(element);

    await expect(player.play("audio")).rejects.toMatchObject({ code });
    await flush();

    expect(element.src).toBe("");
    expect(element.play).not.toHaveBeenCalled();
    const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body.lease).toEqual({ id: "lease-audio-1", generation: 1 });
    expect(calls.every((call) => call.url === "/api/v2/playback/plans" ||
      call.url === "/api/v2/playback/leases/stop")).toBe(true);
  });

  it("rejects expired plans, unsupported plans, HTTP errors, and bad JSON without media fallback", async () => {
    {
      const element = new FakeMediaElement();
      const { calls } = installPilotFetch({
        mutatePlan: (plan) => {
          plan.issuedAt = Date.now() - 5000;
          plan.startBefore = Date.now() - 1000;
        },
      });
      const player = createPlayer(element);
      await expect(player.play("audio")).rejects.toMatchObject({ code: "plan_expired" });
      await flush();
      expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(1);
      expect(element.play).not.toHaveBeenCalled();
    }

    {
      const element = new FakeMediaElement();
      const { calls } = installFetch((call) => {
        if (call.url === "/api/v2/playback/plans") {
          return jsonResponse({
            version: 2,
            mediaPolicy: "strict-direct",
            planId: "plan-unsupported-1",
            requestId: call.body.requestId,
            providerRevision: "r1",
            issuedAt: Date.now() - 1000,
            kind: "unsupported",
            reason: "codec_unsupported",
            actions: ["choose_another_stream"],
          });
        }
        return jsonResponse({ version: 2, ok: true });
      });
      const player = createPlayer(element);
      await expect(player.play("audio")).rejects.toMatchObject({
        code: "codec_unsupported",
        actions: ["choose_another_stream"],
      });
      expect(element.play).not.toHaveBeenCalled();
      expect(calls.every((call) => call.url === "/api/v2/playback/plans" || call.url.startsWith("/api/v2/"))).toBe(true);
      expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);
    }

    {
      const element = new FakeMediaElement();
      installFetch((call) => {
        if (call.url === "/api/v2/playback/plans") {
          return jsonResponse({ version: 2, error: { code: "csrf_invalid", message: "bad" } }, 403);
        }
        return jsonResponse({ version: 2, ok: true });
      });
      const player = createPlayer(element);
      await expect(player.play("audio")).rejects.toMatchObject({ code: "csrf_invalid", status: 403 });
      expect(element.play).not.toHaveBeenCalled();
    }

    {
      const element = new FakeMediaElement();
      installFetch(() => ({
        ok: true,
        status: 200,
        json: vi.fn(async () => { throw new Error("invalid json"); }),
      }));
      const player = createPlayer(element);
      await expect(player.play("audio")).rejects.toMatchObject({ code: "control_bad_response" });
      expect(element.play).not.toHaveBeenCalled();
    }
  });
});

describe("direct-pilot cancellation, timeout, renewal, expiry, and release", () => {
  it("cancels pending playback, aborts the control request, and reclaims a late lease", async () => {
    const element = new FakeMediaElement();
    let resolvePlan: ((value: any) => void) | undefined;
    const deferredPlan = new Promise((resolve) => { resolvePlan = resolve; });
    const { calls } = installFetch((call) => {
      if (call.url === "/api/v2/playback/plans") return deferredPlan;
      return jsonResponse({ version: 2, ok: true });
    });
    const player = createPlayer(element);

    const pending = player.play("audio");
    const rejection = expect(pending).rejects.toMatchObject({ code: "cancelled" });
    await flush();
    expect(callsTo(calls, "/api/v2/playback/plans")).toHaveLength(1);
    const planRequest = calls[0].body;
    const planSignal = calls[0].init.signal;

    await player.stop();
    await rejection;
    expect(planSignal.aborted).toBe(false);
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);
    expect(element.play).not.toHaveBeenCalled();

    resolvePlan?.(jsonResponse(makePlan(planRequest)));
    await flush(20);
    const stopCalls = callsTo(calls, "/api/v2/playback/leases/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body).toEqual({
      version: 2,
      lease: { id: "lease-audio-1", generation: 1 },
    });
    expect(element.play).not.toHaveBeenCalled();
  });

  it("times out a hanging plan request without touching the media element", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const element = new FakeMediaElement();
    const { calls } = installFetch((call) => {
      if (call.url === "/api/v2/playback/plans") return new Promise(() => {});
      return jsonResponse({ version: 2, ok: true });
    });
    const player = createPlayer(element);

    const pending = player.play("audio");
    const rejection = expect(pending).rejects.toMatchObject({ code: "timeout", phase: "plan" });
    await flush();
    await vi.advanceTimersByTimeAsync(11_000);
    await rejection;
    expect(element.play).not.toHaveBeenCalled();
    expect(element.src).toBe("");
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);
  });

  it("times out waiting for playing, cleans up the media element, and releases the lease", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const element = new FakeMediaElement();
    element.play.mockImplementation(async () => { element.paused = false; });
    const { calls } = installPilotFetch();
    const player = createPlayer(element);

    const pending = player.play("audio");
    const rejection = expect(pending).rejects.toMatchObject({ code: "timeout", phase: "start" });
    await flush();
    expect(element.play).toHaveBeenCalledTimes(1);
    expect(element.src).toBe(AUDIO_URL);

    await vi.advanceTimersByTimeAsync(16_000);
    await rejection;
    await flush();
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(1);
  });

  it("renews at renewAfter without reloading media and stop releases the updated lease", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch({
      mutatePlan: (plan) => {
        plan.lease.renewAfter = NOW + 10_000;
        plan.lease.expiresAt = NOW + 20_000;
        plan.startBefore = NOW + 15_000;
      },
      renew: (call) => {
        return jsonResponse({
          version: 2,
          lease: {
            id: call.body.lease.id,
            generation: call.body.lease.generation,
            renewAfter: NOW + 25_000,
            expiresAt: NOW + 40_000,
          },
        });
      },
    });
    const player = createPlayer(element);
    await playAudioToPlaying(element, player);
    const loadsAfterStart = element.load.mock.calls.length;

    await vi.advanceTimersByTimeAsync(10_000);
    await flush(20);
    const renewCalls = callsTo(calls, "/api/v2/playback/leases/renew");
    expect(renewCalls).toHaveLength(1);
    expect(renewCalls[0].init.headers).toMatchObject({ "X-CSRF-Token": CSRF });
    expect(renewCalls[0].body).toEqual({
      version: 2,
      lease: { id: "lease-audio-1", generation: 1 },
    });
    expect(element.load.mock.calls.length).toBe(loadsAfterStart);
    expect(element.src).toBe(AUDIO_URL);
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(0);

    await player.stop();
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(1);
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");
    expect(() => player.seek(1)).toThrow(expect.objectContaining({ code: "not_playing" }));
  });

  it("expires playback and releases the lease when the lease or issuer deadline is reached", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch({
      mutatePlan: (plan) => {
        plan.lease.renewAfter = NOW + 5_000;
        plan.lease.expiresAt = NOW + 5_000;
        plan.startBefore = NOW + 2_500;
        plan.target.issuerExpiresAt = NOW + 3_000;
      },
    });
    const player = createPlayer(element);
    await playAudioToPlaying(element, player);

    expect(() => player.seek(2.5)).not.toThrow();
    expect(element.currentTime).toBe(2.5);

    await vi.advanceTimersByTimeAsync(3_000);
    await flush(20);
    expect(callsTo(calls, "/api/v2/playback/leases/renew")).toHaveLength(0);
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(1);
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");
    expect(() => player.seek(1)).toThrow(expect.objectContaining({ code: "not_playing" }));
  });

  it("expires playback at lease.expiresAt when no issuer deadline is earlier", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch({
      mutatePlan: (plan) => {
        plan.lease.renewAfter = NOW + 5_000;
        plan.lease.expiresAt = NOW + 5_000;
        plan.startBefore = NOW + 2_500;
      },
    });
    const player = createPlayer(element);
    await playAudioToPlaying(element, player);

    await vi.advanceTimersByTimeAsync(5_000);
    await flush(20);
    expect(callsTo(calls, "/api/v2/playback/leases/renew")).toHaveLength(0);
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(1);
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");
  });

  it("fails closed and releases when renewal fails or exceeds issuer expiry", async () => {
    for (const renewal of [
      { kind: "http" as const },
      { kind: "issuer" as const },
    ]) {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const element = new FakeMediaElement();
      const { calls } = installPilotFetch({
        mutatePlan: (plan) => {
          plan.lease.renewAfter = NOW + 5_000;
          plan.lease.expiresAt = NOW + 10_000;
          plan.startBefore = NOW + 8_000;
          if (renewal.kind === "issuer") plan.target.issuerExpiresAt = NOW + 20_000;
        },
        renew: (call) => {
          if (renewal.kind === "http") {
            return jsonResponse({ version: 2, error: { code: "lease_invalid", message: "invalid" } }, 403);
          }
          return jsonResponse({
            version: 2,
            lease: {
              id: call.body.lease.id,
              generation: call.body.lease.generation,
              renewAfter: NOW + 15_000,
              expiresAt: NOW + 30_000,
            },
          });
        },
      });
      const player = createPlayer(element);
      await playAudioToPlaying(element, player);

      await vi.advanceTimersByTimeAsync(5_000);
      await flush(20);
      expect(callsTo(calls, "/api/v2/playback/leases/renew")).toHaveLength(1);
      expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(1);
      expect(element.pause).toHaveBeenCalled();
      expect(element.src).toBe("");
      vi.useRealTimers();
    }
  });

  it("fails media playback without any proxy fallback and releases the lease", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch();
    const player = createPlayer(element);

    const pending = player.play("audio");
    await flush();
    element.error = { code: 2 };
    element.dispatch("error");

    await expect(pending).rejects.toMatchObject({ code: "media_unreachable" });
    await flush();
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(1);
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");
    expect(calls.every((call) => !call.url.startsWith("/p/") &&
      call.url !== "/api/play" && !call.url.startsWith(MEDIA_ORIGIN))).toBe(true);
  });

  it("fails HLS on a fatal origin error, destroys Hls.js, and releases without fallback", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch();
    const player = createPlayer(element, FakeHls);

    const pending = player.play("video");
    await flush();
    const hls = FakeHls.instances[0];
    hls.emit(FakeHls.Events.ERROR, null, {
      fatal: true,
      type: "networkError",
      response: { code: 403 },
    });

    await expect(pending).rejects.toMatchObject({ code: "origin_auth_failed" });
    await flush();
    expect(hls.destroy).toHaveBeenCalledTimes(1);
    expect(callsTo(calls, "/api/v2/playback/leases/stop")).toHaveLength(1);
    expect(calls.every((call) => !call.url.startsWith("/p/") &&
      call.url !== "/api/play" && !call.url.startsWith(MEDIA_ORIGIN))).toBe(true);
  });

  it("seeks only active finite non-negative positions", async () => {
    const element = new FakeMediaElement();
    installPilotFetch();
    const player = createPlayer(element);

    expect(() => player.seek(-1)).toThrow(expect.objectContaining({ code: "invalid_seek" }));
    expect(() => player.seek(Number.NaN)).toThrow(expect.objectContaining({ code: "invalid_seek" }));
    expect(() => player.seek(1)).toThrow(expect.objectContaining({ code: "not_playing" }));

    await playAudioToPlaying(element, player);
    expect(() => player.seek(12.5)).not.toThrow();
    expect(element.currentTime).toBe(12.5);
  });
});
