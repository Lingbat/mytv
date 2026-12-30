import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
// @ts-expect-error Lab module stays outside public and is not part of the TS source build.
import { CONTRACT_EXAMPLES, UNSUPPORTED_ACTIONS, UNSUPPORTED_REASONS, checkPlanForDevice, createSanitizedDiagnostics, createSyntheticPlayerAdapter, snapshotCapabilities, validatePlaybackPlan } from "../../scripts/media-lab/playback-v2-lab.js";

const NOW = 1_893_456_001_000;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function nativeSnapshot(capabilities: string[] = []): any {
  return snapshotCapabilities({
    canPlayType: (type: string) => type === "application/vnd.apple.mpegurl" ? "maybe" : "",
    scriptHls: false,
    MediaSource: null,
    capabilities,
  });
}

function scriptSnapshot(capabilities: string[] = []): any {
  return snapshotCapabilities({
    canPlayType: () => "",
    scriptHls: { isSupported: () => true },
    MediaSource: function FakeMediaSource() {},
    codecs: ["avc1.42e01e", "mp4a.40.2"],
    capabilities,
  });
}

function nativePlan(): any {
  const plan = clone(CONTRACT_EXAMPLES.webDirectPlan);
  plan.planId = "plan-native-example-1";
  plan.kind = "native-direct";
  plan.target.engine = "native-player";
  return plan;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

afterEach(() => vi.restoreAllMocks());

describe("unloaded lab boundary", () => {
  it("lives outside public so production copy does not publish it", () => {
    const root = process.cwd();
    expect(existsSync(resolve(root, "scripts/media-lab/playback-v2-lab.js"))).toBe(true);
    expect(existsSync(resolve(root, "public/assets/playback-v2-lab.js"))).toBe(false);
    const source = readFileSync(resolve(root, "scripts/media-lab/playback-v2-lab.js"), "utf8");
    expect(source).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon/);
    expect(source).not.toContain("/p/");
    expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB/);
  });
});

describe("capability snapshot", () => {
  it("separates native HLS, script HLS, and native-player evidence", () => {
    const native = nativeSnapshot();
    expect(native.device).toEqual({
      version: 1, platform: "web", engine: "html-media",
      formats: ["hls"], codecs: [], capabilities: [],
    });
    expect(native.hls).toEqual({ native: true, script: false, strategy: "native" });

    const script = scriptSnapshot(["anonymous-cors"]);
    expect(script.device).toEqual({
      version: 1, platform: "web", engine: "mse",
      formats: ["hls"], codecs: ["avc1.42e01e", "mp4a.40.2"],
      capabilities: ["anonymous-cors"],
    });
    expect(script.hls).toEqual({ native: false, script: true, strategy: "script" });
    expect(Object.isFrozen(script.device.formats)).toBe(true);

    const nativePlayer = snapshotCapabilities({
      platform: "native",
      nativePlayer: { formats: ["hls", "progressive"], codecs: ["avc1.42e01e"] },
      capabilities: ["user-gesture-launch"],
    });
    expect(nativePlayer.device.engine).toBe("native-player");
    expect(nativePlayer.hls.native).toBe(true);
    expect(nativePlayer.hls.script).toBe(false);
  });
});

describe("contract validation", () => {
  it("accepts the contracts.md playback response examples", () => {
    const web = validatePlaybackPlan(CONTRACT_EXAMPLES.webDirectPlan, { now: NOW });
    expect(web).toMatchObject({
      ok: true,
      plan: {
        version: 2, mediaPolicy: "strict-direct", kind: "web-direct",
        target: { engine: "mse", format: "hls", mediaOrigins: ["https://media.example", "https://segments.example"] },
      },
    });
    expect(validatePlaybackPlan(CONTRACT_EXAMPLES.officialPlayerPlan, { now: NOW }))
      .toMatchObject({ ok: true, plan: { kind: "official-player", launch: { requiresUserGesture: true } } });
    expect(validatePlaybackPlan(CONTRACT_EXAMPLES.unsupportedPlan, { now: NOW }))
      .toMatchObject({ ok: true, plan: { kind: "unsupported", reason: "codec_unsupported" } });
  });

  it("rejects unknown branches, unsafe fields, and invalid combinations", () => {
    expect(validatePlaybackPlan({ ...clone(CONTRACT_EXAMPLES.webDirectPlan), version: 3 }, { now: NOW }))
      .toMatchObject({ ok: false, reason: "unknown_version" });
    expect(validatePlaybackPlan({ ...clone(CONTRACT_EXAMPLES.webDirectPlan), kind: "mirror" }, { now: NOW }))
      .toMatchObject({ ok: false, reason: "unknown_kind" });
    expect(validatePlaybackPlan({ ...clone(CONTRACT_EXAMPLES.unsupportedPlan), reason: "maybe_later" }, { now: NOW }))
      .toMatchObject({ ok: false, reason: "unknown_reason" });
    expect(validatePlaybackPlan({ ...clone(CONTRACT_EXAMPLES.unsupportedPlan), actions: ["proxy_fallback"] }, { now: NOW }))
      .toMatchObject({ ok: false, reason: "unknown_action" });

    const withHeaders = clone(CONTRACT_EXAMPLES.webDirectPlan);
    withHeaders.target.headers = { Referer: "https://private.example" };
    expect(validatePlaybackPlan(withHeaders, { now: NOW }))
      .toMatchObject({ ok: false, reason: "invalid_target" });

    const badOrigin = clone(CONTRACT_EXAMPLES.webDirectPlan);
    badOrigin.target.mediaOrigins = ["https://segments.example"];
    expect(validatePlaybackPlan(badOrigin, { now: NOW }))
      .toMatchObject({ ok: false, reason: "origin_not_allowed" });

    const http = clone(CONTRACT_EXAMPLES.webDirectPlan);
    http.target.url = "http://media.example/live/index.m3u8";
    expect(validatePlaybackPlan(http, { now: NOW }))
      .toMatchObject({ ok: false, reason: "https_required" });
  });

  it("rejects expired start windows, leases, and issuer credentials", () => {
    const web = CONTRACT_EXAMPLES.webDirectPlan;
    expect(validatePlaybackPlan(web, { now: web.startBefore })).toMatchObject({ ok: false, reason: "plan_expired" });
    expect(validatePlaybackPlan(web, { now: web.lease.expiresAt })).toMatchObject({ ok: false, reason: "lease_expired" });

    const issuerBound = clone(web);
    issuerBound.target.issuerExpiresAt = issuerBound.startBefore;
    expect(validatePlaybackPlan(issuerBound, { now: issuerBound.startBefore }))
      .toMatchObject({ ok: false, reason: "issuer_expired" });
    expect(validatePlaybackPlan(CONTRACT_EXAMPLES.unsupportedPlan, { now: Number.MAX_SAFE_INTEGER }))
      .toMatchObject({ ok: true });
  });

  it("matches engine, codec, and native-client requirements locally", () => {
    const script = scriptSnapshot();
    const native = nativeSnapshot();
    const webPlan = validatePlaybackPlan(CONTRACT_EXAMPLES.webDirectPlan, { now: NOW }).plan;
    expect(checkPlanForDevice(webPlan, script)).toMatchObject({ ok: true, path: "script-hls" });

    const htmlPlan = clone(CONTRACT_EXAMPLES.webDirectPlan);
    htmlPlan.target.engine = "html-media";
    const parsedHtml = validatePlaybackPlan(htmlPlan, { now: NOW }).plan;
    expect(checkPlanForDevice(parsedHtml, native)).toMatchObject({ ok: true, path: "native-hls" });
    expect(checkPlanForDevice(parsedHtml, script)).toMatchObject({ ok: false, reason: "engine_mismatch" });

    const codecPlan = clone(CONTRACT_EXAMPLES.webDirectPlan);
    codecPlan.target.codecs = ["hev1.1.6.L93.B0"];
    expect(checkPlanForDevice(validatePlaybackPlan(codecPlan, { now: NOW }).plan, script))
      .toMatchObject({ ok: false, reason: "codec_unsupported" });

    const nativeParsed = validatePlaybackPlan(nativePlan(), { now: NOW }).plan;
    expect(checkPlanForDevice(nativeParsed, native)).toMatchObject({ ok: false, reason: "native_client_required" });
    expect(checkPlanForDevice(nativeParsed, snapshotCapabilities({
      platform: "native", nativePlayer: { formats: ["hls"] },
    }))).toMatchObject({ ok: true, path: "native-hls" });
  });
});

describe("synthetic adapter", () => {
  it("routes native and script HLS to separate injected engines without fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const nativeLoader = vi.fn(async () => ({ synthetic: true }));
    const scriptLoader = vi.fn(async () => ({ synthetic: true }));

    const htmlPlan = clone(CONTRACT_EXAMPLES.webDirectPlan);
    htmlPlan.target.engine = "html-media";
    const nativeAdapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: nativeSnapshot(),
      engines: { "html-media": nativeLoader, mse: scriptLoader },
      now: () => NOW,
    });
    expect(await nativeAdapter.load(htmlPlan)).toMatchObject({ accepted: true, playable: true, path: "native-hls" });
    expect(nativeAdapter.getState()).toMatchObject({ phase: "ready", engine: "html-media", path: "native-hls" });
    expect(nativeLoader).toHaveBeenCalledTimes(1);
    expect(scriptLoader).not.toHaveBeenCalled();

    const scriptAdapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: scriptSnapshot(),
      engines: { "html-media": nativeLoader, mse: scriptLoader },
      now: () => NOW,
    });
    expect(await scriptAdapter.load(CONTRACT_EXAMPLES.webDirectPlan))
      .toMatchObject({ accepted: true, playable: true, path: "script-hls" });
    expect(scriptAdapter.getState()).toMatchObject({ phase: "ready", engine: "mse", path: "script-hls" });
    expect(scriptLoader).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("shows unsupported reasons locally and restores focus without loading media", async () => {
    const focus = vi.fn();
    const loader = vi.fn(async () => ({ synthetic: true }));
    const adapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: scriptSnapshot(),
      engines: { mse: loader },
      now: () => NOW,
      trigger: { isConnected: true, focus },
    });
    const result = await adapter.load(CONTRACT_EXAMPLES.unsupportedPlan);
    expect(result).toMatchObject({ accepted: true, playable: false });
    expect(adapter.getState()).toMatchObject({
      phase: "unsupported",
      reason: "codec_unsupported",
      message: UNSUPPORTED_REASONS.codec_unsupported,
      actions: [
        { id: "choose_another_stream", label: UNSUPPORTED_ACTIONS.choose_another_stream },
        { id: "use_native_client", label: UNSUPPORTED_ACTIONS.use_native_client },
      ],
    });
    expect(loader).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("ignores late completion after replacement and releases only the abandoned lease", async () => {
    const oldDeferred = deferred<any>();
    const oldStop = vi.fn();
    const newStop = vi.fn();
    const releaseLease = vi.fn();
    const adapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: scriptSnapshot(),
      engines: {
        mse: (context: any) => context.generation === 1
          ? oldDeferred.promise
          : Promise.resolve({ stop: newStop }),
      },
      now: () => NOW,
      releaseLease,
    });

    const first = adapter.load(CONTRACT_EXAMPLES.webDirectPlan);
    const secondPlan = clone(CONTRACT_EXAMPLES.webDirectPlan);
    secondPlan.planId = "plan-example-2";
    secondPlan.lease.id = "lease-example-2";
    secondPlan.lease.generation = 2;
    await adapter.load(secondPlan);
    expect(adapter.getState()).toMatchObject({ phase: "ready", path: "script-hls" });

    oldDeferred.resolve({ stop: oldStop });
    await expect(first).resolves.toMatchObject({ accepted: false, stale: true, reason: "cancelled" });
    expect(oldStop).toHaveBeenCalledTimes(1);
    expect(newStop).not.toHaveBeenCalled();
    expect(adapter.getState()).toMatchObject({ phase: "ready", path: "script-hls" });
    expect(releaseLease).toHaveBeenCalledExactlyOnceWith(
      { id: "lease-example-1", generation: 1 }, "replaced",
    );
  });

  it("drops a late engine completion after stop", async () => {
    const pending = deferred<any>();
    const lateStop = vi.fn();
    const releaseLease = vi.fn();
    const adapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: scriptSnapshot(),
      engines: { mse: () => pending.promise },
      now: () => NOW,
      releaseLease,
    });
    const loading = adapter.load(CONTRACT_EXAMPLES.webDirectPlan);
    adapter.stop();
    expect(adapter.getState().phase).toBe("stopped");
    expect(releaseLease).toHaveBeenCalledExactlyOnceWith(
      { id: "lease-example-1", generation: 1 }, "stopped",
    );
    pending.resolve({ stop: lateStop });
    await expect(loading).resolves.toMatchObject({ accepted: false, stale: true });
    expect(lateStop).toHaveBeenCalledTimes(1);
    expect(adapter.getState().phase).toBe("stopped");
  });

  it("expires after background pause, releases the lease, and restores focus without reloading", async () => {
    let now = NOW;
    const focus = vi.fn();
    const pause = vi.fn();
    const resume = vi.fn();
    const stop = vi.fn();
    const releaseLease = vi.fn();
    const loader = vi.fn(async () => ({ pause, resume, stop }));
    const trigger = { isConnected: true, focus };
    const adapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: scriptSnapshot(),
      engines: { mse: loader },
      now: () => now,
      releaseLease,
      trigger,
    });

    await adapter.load(CONTRACT_EXAMPLES.webDirectPlan, { trigger });
    adapter.setForeground(false);
    expect(pause).toHaveBeenCalledTimes(1);
    now = CONTRACT_EXAMPLES.webDirectPlan.lease.expiresAt;
    const state = await adapter.resumeAfterForeground();
    expect(state).toMatchObject({
      phase: "expired", reason: "lease_expired", needsReacquire: true, engine: null, path: null,
    });
    expect(stop).toHaveBeenCalledWith("expired");
    expect(resume).not.toHaveBeenCalled();
    expect(loader).toHaveBeenCalledTimes(1);
    expect(releaseLease).toHaveBeenCalledExactlyOnceWith(
      { id: "lease-example-1", generation: 1 }, "expired",
    );
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("resumes a still-valid plan without a new media load and can restore focus", async () => {
    let now = NOW;
    const focus = vi.fn();
    const resume = vi.fn();
    const loader = vi.fn(async () => ({ resume }));
    const trigger = { isConnected: true, focus };
    const adapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: scriptSnapshot(),
      engines: { mse: loader },
      now: () => now,
      trigger,
    });
    await adapter.load(CONTRACT_EXAMPLES.webDirectPlan, { trigger });
    adapter.setForeground(false);
    now += 1000;
    const state = await adapter.resumeAfterForeground({ restoreFocus: true });
    expect(state).toMatchObject({ phase: "ready", foreground: true, path: "script-hls" });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });
});

describe("sanitized diagnostics", () => {
  it("is disabled by default and emits only allowlisted buckets when enabled", () => {
    const disabledSink = vi.fn();
    const disabled = createSanitizedDiagnostics({ sink: disabledSink });
    expect(disabled.record({ result: "success", branch: "web-direct" })).toBeNull();
    expect(disabledSink).not.toHaveBeenCalled();

    let now = NOW;
    const sink = vi.fn();
    const diagnostics = createSanitizedDiagnostics({
      enabled: true, sink, now: () => now, retentionMs: 1000,
    });
    const record = diagnostics.record({
      result: "success", branch: "web-direct", protocol: "hls", durationMs: 450,
      platform: "web", engine: "mse",
      url: "https://secret-host.example/watch?token=secret-token",
      title: "private title", itemId: "private-item",
      referer: "https://private.example/ref", fingerprint: "stable-device-fingerprint",
    });
    expect(record).toEqual({
      result: "success", branch: "web-direct", protocol: "hls",
      durationBucket: "100-499ms", deviceType: "web-mse",
    });
    const serialized = JSON.stringify(record);
    for (const secret of ["secret-host.example", "secret-token", "private title", "private-item", "private.example", "fingerprint"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(sink).toHaveBeenCalledExactlyOnceWith(record);
    now += 1000;
    expect(diagnostics.list()).toEqual([]);
  });

  it("sanitizes adapter events without plan addresses or identifiers", async () => {
    const sink = vi.fn();
    const adapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: scriptSnapshot(),
      engines: { mse: async () => ({}) },
      now: () => NOW,
      diagnostics: { enabled: true, sink, now: () => NOW },
    });
    await adapter.load(CONTRACT_EXAMPLES.webDirectPlan);
    adapter.stop();
    const serialized = JSON.stringify(sink.mock.calls.map((call) => call[0]));
    expect(serialized).not.toContain("media.example");
    expect(serialized).not.toContain("plan-example-1");
    expect(serialized).not.toContain("lease-example-1");
    expect(sink.mock.calls[0][0]).toMatchObject({
      branch: "web-direct", protocol: "hls", deviceType: "web-mse",
    });
  });
});
