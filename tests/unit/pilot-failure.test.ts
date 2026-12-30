import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error Isolated browser pilot module is intentionally outside the TS source build.
import { createPilotPlayer } from "../../scripts/direct-pilot/player.js";

const CSRF = "pilot-csrf-token";
const MEDIA_ORIGIN = "https://media.pilot.example";
const NOW = 1_893_456_000_000;
const PLAN_PATH = "/api/v2/playback/plans";
const RENEW_PATH = "/api/v2/playback/leases/renew";
const STOP_PATH = "/api/v2/playback/leases/stop";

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
  static isSupported = vi.fn(() => true);
  static Events = Object.freeze({ ERROR: "hlsError", MANIFEST_PARSED: "hlsManifestParsed" });

  attachMedia = vi.fn();
  loadSource = vi.fn();
  destroy = vi.fn();

  constructor(_config: any) {
    FakeHls.instances.push(this);
  }

  on(): this {
    return this;
  }
}

const PROGRESSIVE_ITEMS = new Set(["audio", "music-1", "music-2", "radio-1", "radio-2"]);
const ENABLED_MUSIC_CHANNELS = ["music"] as const;

function jsonResponse(body: unknown, status = 200): any {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn(async () => body),
  };
}

function itemPath(itemId: string): string {
  if (itemId === "audio") return "/tone.wav";
  return `/${itemId}.${PROGRESSIVE_ITEMS.has(itemId) ? "wav" : "m3u8"}`;
}

function makePlan(requestBody: any, mutate?: (plan: any, call: FetchCall) => void, call?: FetchCall): any {
  const now = Date.now();
  const itemId = requestBody?.media?.itemId;
  const progressive = PROGRESSIVE_ITEMS.has(itemId);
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
      url: `${MEDIA_ORIGIN}${itemPath(itemId)}`,
      mediaOrigins: [MEDIA_ORIGIN],
    },
  };
  if (mutate) mutate(plan, call as FetchCall);
  return plan;
}

function installFetch(handler: (call: FetchCall) => any): { calls: FetchCall[] } {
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
  return { calls };
}

function installPilotFetch(options: {
  plan?: (call: FetchCall) => any;
  mutatePlan?: (plan: any, call: FetchCall) => void;
  renew?: (call: FetchCall) => any;
  stop?: (call: FetchCall) => any;
} = {}): { calls: FetchCall[] } {
  return installFetch((call) => {
    if (call.url === PLAN_PATH) {
      if (options.plan) return options.plan(call);
      return jsonResponse(makePlan(call.body, (plan, c) => options.mutatePlan?.(plan, c), call));
    }
    if (call.url === RENEW_PATH) {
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
    if (call.url === STOP_PATH) {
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
  onFailure?: (...args: any[]) => any,
  Hls: any = FakeHls,
  enabledChannels?: readonly string[],
): any {
  return createPilotPlayer({
    element,
    csrf: CSRF,
    mediaOrigin: MEDIA_ORIGIN,
    Hls,
    ...(enabledChannels === undefined ? {} : { enabledChannels }),
    ...(onFailure === undefined ? {} : { onFailure }),
  });
}

async function playWavToPlaying(element: FakeMediaElement, player: any, itemId: string): Promise<void> {
  const pending = player.play(itemId);
  await flush(20);
  expect(element.play).toHaveBeenCalled();
  element.dispatch("playing");
  await expect(pending).resolves.toBeUndefined();
}

beforeEach(() => {
  FakeHls.instances = [];
  FakeHls.isSupported.mockReset();
  FakeHls.isSupported.mockImplementation(() => true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("direct-pilot asynchronous failure callback", () => {
  it("notifies once with sanitized code and phase when renewal fails after first play", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const element = new FakeMediaElement();
    const onFailure = vi.fn();
    const { calls } = installPilotFetch({
      mutatePlan: (plan) => {
        plan.lease.renewAfter = NOW + 5_000;
        plan.lease.expiresAt = NOW + 10_000;
        plan.startBefore = NOW + 8_000;
      },
      renew: () => jsonResponse({
        version: 2,
        error: {
          code: "lease_invalid",
          message: "secret https://signed.example/?token=abc",
          requestId: "secret-request",
        },
      }, 403),
    });
    const player = createPlayer(element, onFailure);
    await playWavToPlaying(element, player, "audio");
    expect(onFailure).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    await flush(20);

    expect(callsTo(calls, RENEW_PATH)).toHaveLength(1);
    const stopCalls = callsTo(calls, STOP_PATH);
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body.lease).toEqual({ id: "lease-audio-1", generation: 1 });
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");
    expect(onFailure).toHaveBeenCalledTimes(1);
    const payload = onFailure.mock.calls[0][0];
    expect(payload).toEqual({ code: "lease_invalid", phase: "renew" });
    expect(Object.keys(payload)).toEqual(["code", "phase"]);
    expect(JSON.stringify(payload)).not.toContain("secret");
    expect(payload).not.toHaveProperty("status");
    expect(payload).not.toHaveProperty("message");
    expect(payload).not.toHaveProperty("requestId");

    await vi.advanceTimersByTimeAsync(60_000);
    await player.stop();
    await flush(20);
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it("sanitizes renewal failure modes and keeps fixed code and phase fields", async () => {
    // Matches the former regex shape but is not a known failure code; it must
    // not pass arbitrary alphanumeric data from an external response through.
    const regexValidUnknownCode = "customer_email_alice";
    expect(regexValidUnknownCode).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
    const scenarios: Array<{
      name: string;
      renew: () => any;
      advanceMs: number;
      expected: { code: string; phase: string };
    }> = [
      {
        name: "invalid_control_code",
        renew: () => jsonResponse({
          version: 2,
          error: { code: "Lease Invalid https://secret.example", message: "secret" },
        }, 503),
        advanceMs: 5_000,
        expected: { code: "control_http_error", phase: "renew" },
      },
      {
        name: "regex_valid_unknown_code",
        renew: () => jsonResponse({
          version: 2,
          error: { code: regexValidUnknownCode, message: "secret" },
        }, 403),
        advanceMs: 5_000,
        expected: { code: "playback_failed", phase: "renew" },
      },
      {
        name: "network_unreachable",
        renew: () => Promise.reject(new Error("offline https://secret.example")),
        advanceMs: 5_000,
        expected: { code: "control_unreachable", phase: "renew" },
      },
      {
        name: "request_timeout",
        renew: () => new Promise(() => {}),
        advanceMs: 15_000,
        expected: { code: "timeout", phase: "renew" },
      },
    ];

    for (const scenario of scenarios) {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const element = new FakeMediaElement();
      const onFailure = vi.fn();
      const { calls } = installPilotFetch({
        mutatePlan: (plan) => {
          plan.lease.renewAfter = NOW + 5_000;
          plan.lease.expiresAt = scenario.name === "request_timeout" ? NOW + 30_000 : NOW + 10_000;
          plan.startBefore = NOW + 4_000;
        },
        renew: scenario.renew,
      });
      const player = createPlayer(element, onFailure);
      await playWavToPlaying(element, player, "audio");

      await vi.advanceTimersByTimeAsync(scenario.advanceMs);
      await flush(20);

      expect(onFailure).toHaveBeenCalledTimes(1);
      const payload = onFailure.mock.calls[0][0];
      expect(payload).toEqual(scenario.expected);
      expect(Object.keys(payload)).toEqual(["code", "phase"]);
      expect(callsTo(calls, STOP_PATH)).toHaveLength(1);
      expect(element.pause).toHaveBeenCalled();
      expect(element.src).toBe("");
      vi.useRealTimers();
    }
  });

  it("notifies once on lease expiry after first play and ignores a late renewal response", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const element = new FakeMediaElement();
    const onFailure = vi.fn();
    let resolveRenew!: (response: any) => void;
    const renewResponse = new Promise<any>((resolve) => { resolveRenew = resolve; });
    const { calls } = installPilotFetch({
      mutatePlan: (plan) => {
        plan.lease.renewAfter = NOW + 5_000;
        plan.lease.expiresAt = NOW + 8_000;
        plan.startBefore = NOW + 6_000;
      },
      renew: () => renewResponse,
    });
    const player = createPlayer(element, onFailure);
    await playWavToPlaying(element, player, "audio");

    await vi.advanceTimersByTimeAsync(5_000);
    await flush(20);
    expect(callsTo(calls, RENEW_PATH)).toHaveLength(1);
    expect(onFailure).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(3_000);
    await flush(20);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls[0][0]).toEqual({ code: "lease_expired", phase: "lease" });
    expect(callsTo(calls, STOP_PATH)).toHaveLength(1);
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");

    resolveRenew(jsonResponse({
      version: 2,
      lease: {
        id: "lease-audio-1",
        generation: 1,
        renewAfter: NOW + 20_000,
        expiresAt: NOW + 40_000,
      },
    }));
    await flush(30);
    await vi.advanceTimersByTimeAsync(30_000);
    await flush(20);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(callsTo(calls, STOP_PATH)).toHaveLength(1);
  });

  it("notifies with issuer expiry at the lease deadline without starting renewal", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const element = new FakeMediaElement();
    const onFailure = vi.fn();
    const { calls } = installPilotFetch({
      mutatePlan: (plan) => {
        plan.lease.renewAfter = NOW + 5_000;
        plan.lease.expiresAt = NOW + 5_000;
        plan.startBefore = NOW + 2_500;
        plan.target.issuerExpiresAt = NOW + 3_000;
      },
    });
    const player = createPlayer(element, onFailure);
    await playWavToPlaying(element, player, "audio");

    await vi.advanceTimersByTimeAsync(3_000);
    await flush(20);
    expect(callsTo(calls, RENEW_PATH)).toHaveLength(0);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls[0][0]).toEqual({ code: "issuer_expired", phase: "lease" });
    expect(callsTo(calls, STOP_PATH)).toHaveLength(1);
    expect(element.src).toBe("");
  });

  it("notifies when renewal attempts to extend past issuer expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const element = new FakeMediaElement();
    const onFailure = vi.fn();
    installPilotFetch({
      mutatePlan: (plan) => {
        plan.lease.renewAfter = NOW + 5_000;
        plan.lease.expiresAt = NOW + 10_000;
        plan.startBefore = NOW + 8_000;
        plan.target.issuerExpiresAt = NOW + 20_000;
      },
      renew: (call) => jsonResponse({
        version: 2,
        lease: {
          id: call.body.lease.id,
          generation: call.body.lease.generation,
          renewAfter: NOW + 15_000,
          expiresAt: NOW + 30_000,
        },
      }),
    });
    const player = createPlayer(element, onFailure);
    await playWavToPlaying(element, player, "audio");

    await vi.advanceTimersByTimeAsync(5_000);
    await flush(20);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls[0][0]).toEqual({ code: "issuer_expired", phase: "renew" });
  });

  it("rejects playback before first play without invoking onFailure", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const element = new FakeMediaElement();
    const onFailure = vi.fn();
    const { calls } = installPilotFetch({
      mutatePlan: (plan) => {
        plan.lease.renewAfter = NOW + 5_000;
        plan.lease.expiresAt = NOW + 10_000;
        plan.startBefore = NOW + 8_000;
      },
      renew: () => jsonResponse({ version: 2, error: { code: "lease_invalid", message: "invalid" } }, 403),
    });
    const player = createPlayer(element, onFailure);
    const pending = player.play("audio");
    const rejection = expect(pending).rejects.toMatchObject({ code: "lease_invalid", phase: "renew" });
    await flush(20);
    expect(element.play).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    await flush(20);
    await rejection;
    expect(onFailure).not.toHaveBeenCalled();
    expect(callsTo(calls, STOP_PATH)).toHaveLength(1);
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");
  });

  it("does not invoke onFailure when waiting for first play times out", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const element = new FakeMediaElement();
    const onFailure = vi.fn();
    const { calls } = installPilotFetch();
    const player = createPlayer(element, onFailure);
    const pending = player.play("audio");
    const rejection = expect(pending).rejects.toMatchObject({ code: "timeout", phase: "start" });
    await flush(20);

    await vi.advanceTimersByTimeAsync(15_000);
    await flush(20);
    await rejection;
    expect(onFailure).not.toHaveBeenCalled();
    expect(callsTo(calls, STOP_PATH)).toHaveLength(1);
  });

  it("does not invoke onFailure on normal stop or natural ended", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const element = new FakeMediaElement();
    const onFailure = vi.fn();
    const { calls } = installPilotFetch();
    const player = createPlayer(element, onFailure);
    await playWavToPlaying(element, player, "audio");

    await player.stop();
    expect(onFailure).not.toHaveBeenCalled();
    expect(callsTo(calls, STOP_PATH)).toHaveLength(1);
    vi.useRealTimers();

    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const naturalElement = new FakeMediaElement();
    const naturalFailure = vi.fn();
    const second = installPilotFetch();
    const naturalPlayer = createPlayer(naturalElement, naturalFailure);
    await playWavToPlaying(naturalElement, naturalPlayer, "audio");
    naturalElement.dispatch("ended");
    await flush(20);
    expect(naturalFailure).not.toHaveBeenCalled();
    expect(callsTo(second.calls, STOP_PATH)).toHaveLength(1);
    expect(naturalElement.pause).toHaveBeenCalled();
  });

  it("does not invoke onFailure on channel switch or stale old-generation late results", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const element = new FakeMediaElement();
    const onFailure = vi.fn();
    let resolveOldRenew!: (response: any) => void;
    const oldRenew = new Promise<any>((resolve) => { resolveOldRenew = resolve; });
    const { calls } = installPilotFetch({
      mutatePlan: (plan, call) => {
        if (call.body.media.itemId === "music-1") {
          plan.lease.renewAfter = NOW + 5_000;
          plan.lease.expiresAt = NOW + 10_000;
          plan.startBefore = NOW + 8_000;
        } else {
          plan.lease.renewAfter = NOW + 30_000;
          plan.lease.expiresAt = NOW + 60_000;
          plan.startBefore = NOW + 20_000;
        }
      },
      renew: (call) => {
        if (call.body.lease.id === "lease-music-1-1" && call.body.lease.generation === 1) {
          return oldRenew;
        }
        return jsonResponse({
          version: 2,
          lease: {
            id: call.body.lease.id,
            generation: call.body.lease.generation,
            renewAfter: NOW + 40_000,
            expiresAt: NOW + 80_000,
          },
        });
      },
    });
    const player = createPlayer(element, onFailure, FakeHls, ENABLED_MUSIC_CHANNELS);
    await playWavToPlaying(element, player, "music-1");

    await vi.advanceTimersByTimeAsync(5_000);
    await flush(20);
    expect(callsTo(calls, RENEW_PATH)).toHaveLength(1);
    expect(onFailure).not.toHaveBeenCalled();

    const staleError = element.listenersFor("error")[0];
    const staleEnded = element.listenersFor("ended")[0];

    const switchPending = player.play("music-2");
    await flush(20);
    element.dispatch("playing");
    await expect(switchPending).resolves.toBeUndefined();
    expect(onFailure).not.toHaveBeenCalled();

    resolveOldRenew(jsonResponse({ version: 2, error: { code: "lease_invalid", message: "late" } }, 403));
    await flush(30);
    staleError?.();
    staleEnded?.();
    await vi.advanceTimersByTimeAsync(5_000);
    await flush(20);
    expect(onFailure).not.toHaveBeenCalled();
    expect(element.src).toBe(`${MEDIA_ORIGIN}/music-2.wav`);

    await player.stop();
    const stopCalls = callsTo(calls, STOP_PATH);
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body.lease).toEqual({ id: "lease-music-1-1", generation: 2 });
  });

  it("notifies once on an asynchronous media failure after first play", async () => {
    const element = new FakeMediaElement();
    const onFailure = vi.fn();
    const { calls } = installPilotFetch();
    const player = createPlayer(element, onFailure);
    await playWavToPlaying(element, player, "audio");

    element.error = { code: 3 };
    element.dispatch("error");
    element.dispatch("error");
    await flush(20);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls[0][0]).toEqual({ code: "decode_failed", phase: "media" });
    expect(callsTo(calls, STOP_PATH)).toHaveLength(1);
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");
  });

  it("keeps cleanup and lease release intact when onFailure throws or rejects", async () => {
    const callbacks = [
      () => { throw new Error("sync callback failure"); },
      async () => { throw new Error("async callback failure"); },
    ];
    for (const callback of callbacks) {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const element = new FakeMediaElement();
      const onFailure = vi.fn(callback);
      const { calls } = installPilotFetch({
        mutatePlan: (plan) => {
          plan.lease.renewAfter = NOW + 5_000;
          plan.lease.expiresAt = NOW + 10_000;
          plan.startBefore = NOW + 8_000;
        },
        renew: () => jsonResponse({ version: 2, error: { code: "lease_invalid", message: "invalid" } }, 403),
      });
      const player = createPlayer(element, onFailure);
      await playWavToPlaying(element, player, "audio");

      await vi.advanceTimersByTimeAsync(5_000);
      await flush(30);
      expect(onFailure).toHaveBeenCalledTimes(1);
      const stopCalls = callsTo(calls, STOP_PATH);
      expect(stopCalls).toHaveLength(1);
      expect(stopCalls[0].body.lease).toEqual({ id: "lease-audio-1", generation: 1 });
      expect(element.pause).toHaveBeenCalled();
      expect(element.src).toBe("");

      vi.setSystemTime(NOW);
      const replay = player.play("audio");
      await flush(20);
      element.dispatch("playing");
      await expect(replay).resolves.toBeUndefined();
      await player.stop();
      vi.useRealTimers();
    }
  });

  it("rejects non-function onFailure options", () => {
    const element = new FakeMediaElement();
    expect(() => createPilotPlayer({
      element,
      csrf: CSRF,
      mediaOrigin: MEDIA_ORIGIN,
      Hls: FakeHls,
      onFailure: "not-a-function",
    })).toThrow(expect.objectContaining({ code: "invalid_options" }));
  });
});

describe("direct-pilot stop release reporting", () => {
  it("reports released true for a confirmed 200 stop and keeps default stop compatible", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch();
    const player = createPlayer(element);
    await playWavToPlaying(element, player, "audio");

    const result = await player.stop({ reportRelease: true });
    expect(result).toEqual({ released: true });
    const stopCalls = callsTo(calls, STOP_PATH);
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].body).toEqual({
      version: 2,
      lease: { id: "lease-audio-1", generation: 1 },
    });
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");
    expect(() => player.seek(1)).toThrow(expect.objectContaining({ code: "not_playing" }));

    await expect(player.stop()).resolves.toBeUndefined();
    await expect(player.stop({ reportRelease: true })).resolves.toEqual({ released: false });

    const secondElement = new FakeMediaElement();
    const second = installPilotFetch();
    const secondPlayer = createPlayer(secondElement);
    await playWavToPlaying(secondElement, secondPlayer, "audio");
    await expect(secondPlayer.stop()).resolves.toBeUndefined();
    expect(callsTo(second.calls, STOP_PATH)).toHaveLength(1);
    expect(secondElement.pause).toHaveBeenCalled();
    expect(secondElement.src).toBe("");
  });

  it("reports released false when stop returns 500 but still cleans up", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch({
      stop: () => jsonResponse({ version: 2, error: { code: "internal_error", message: "fail" } }, 500),
    });
    const player = createPlayer(element);
    await playWavToPlaying(element, player, "audio");

    const result = await player.stop({ reportRelease: true });
    expect(result).toEqual({ released: false });
    expect(callsTo(calls, STOP_PATH)).toHaveLength(1);
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");
    expect(() => player.seek(1)).toThrow(expect.objectContaining({ code: "not_playing" }));
  });

  it("reports released false when the stop request fails offline but still cleans up", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch({
      stop: () => Promise.reject(new Error("offline")),
    });
    const player = createPlayer(element);
    await playWavToPlaying(element, player, "audio");

    const result = await player.stop({ reportRelease: true });
    expect(result).toEqual({ released: false });
    expect(callsTo(calls, STOP_PATH)).toHaveLength(1);
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");
    expect(() => player.seek(1)).toThrow(expect.objectContaining({ code: "not_playing" }));
  });

  it("reports released false when the response is unconfirmed or there is no lease", async () => {
    const element = new FakeMediaElement();
    const { calls } = installPilotFetch({
      stop: () => jsonResponse({ version: 2, ok: false }),
    });
    const player = createPlayer(element);
    await playWavToPlaying(element, player, "audio");

    await expect(player.stop({ reportRelease: true })).resolves.toEqual({ released: false });
    expect(callsTo(calls, STOP_PATH)).toHaveLength(1);
    expect(element.pause).toHaveBeenCalled();
    expect(element.src).toBe("");

    const idleElement = new FakeMediaElement();
    const idle = installPilotFetch();
    const idlePlayer = createPlayer(idleElement);
    await expect(idlePlayer.stop({ reportRelease: true })).resolves.toEqual({ released: false });
    expect(callsTo(idle.calls, STOP_PATH)).toHaveLength(0);
  });
});
