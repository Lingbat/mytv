import { afterEach, describe, expect, it, vi } from "vitest";

import {
  PlaybackV2Error,
  decidePlaybackV2,
  validatePlaybackPlanV2,
  type CreatePlanV2,
  type DeviceCapabilitiesV1,
  type PlaybackDecisionContext,
  type ProviderDescriptor,
  type ResolvedDirectCandidate,
  type ResolvedOfficialCandidate,
  type ResolvedPlaybackCandidate,
} from "../../src/worker/lib/playback-v2";
// @ts-expect-error Lab module stays outside public and is not part of the TS source build.
import { checkPlanForDevice, createSyntheticPlayerAdapter, snapshotCapabilities, validatePlaybackPlan } from "../../scripts/media-lab/playback-v2-lab.js";

const ISSUED_AT = 1_893_456_000_000;
const NOW = ISSUED_AT + 1_000;
const START_BEFORE = NOW + 60_000;
const RENEW_AFTER = NOW + 30_000;
const LEASE_EXPIRES_AT = NOW + 120_000;
const ISSUER_EXPIRES_AT = NOW + 180_000;
const MEDIA_URL = "https://media.example/live/index.m3u8";
const MEDIA_ORIGIN = "https://media.example";
const SEGMENT_ORIGIN = "https://segments.example";
const OFFICIAL_URL = "https://official.example/watch/event-33";

const PROVIDER: ProviderDescriptor = {
  providerId: "demo-live",
  runtime: "synthetic",
  revision: "rev-7",
  operations: ["inspect", "browse", "search", "detail", "resolve"],
  delivery: ["web-direct", "native-direct", "official-player"],
  mediaPolicies: ["strict-direct"],
};

function scriptSnapshot(capabilities: string[] = ["anonymous-cors"]): any {
  return snapshotCapabilities({
    canPlayType: () => "",
    scriptHls: { isSupported: () => true },
    MediaSource: function FakeMediaSource() {},
    codecs: ["avc1.42e01e", "mp4a.40.2"],
    capabilities,
  });
}

function htmlMediaSnapshot(capabilities: string[] = ["anonymous-cors"]): any {
  return snapshotCapabilities({
    nativeHls: true,
    scriptHls: false,
    MediaSource: null,
    codecs: ["avc1.42e01e", "mp4a.40.2"],
    capabilities,
  });
}

function nativePlayerSnapshot(capabilities: string[] = ["user-gesture-launch"]): any {
  return snapshotCapabilities({
    platform: "native",
    nativePlayer: {
      formats: ["hls"],
      codecs: ["avc1.42e01e", "mp4a.40.2"],
    },
    capabilities,
  });
}

function makeRequest(
  device: DeviceCapabilitiesV1,
  overrides: Partial<CreatePlanV2> = {},
): CreatePlanV2 {
  return {
    version: 2,
    mediaPolicy: "strict-direct",
    requestId: "req-example-1",
    media: {
      providerId: "demo-live",
      providerRevision: "rev-7",
      itemId: "event-33",
      scope: "general",
    },
    device,
    ...overrides,
  };
}

function webCandidate(
  overrides: Partial<ResolvedDirectCandidate> = {},
): ResolvedDirectCandidate {
  return {
    kind: "web-direct",
    engine: "mse",
    url: MEDIA_URL,
    format: "hls",
    mime: "application/vnd.apple.mpegurl",
    codecs: ["avc1.42e01e", "mp4a.40.2"],
    mediaOrigins: [MEDIA_ORIGIN, SEGMENT_ORIGIN],
    issuerExpiresAt: ISSUER_EXPIRES_AT,
    cors: "anonymous",
    resourceControl: "allowlist",
    privateRevocation: "supported",
    ...overrides,
  };
}

function nativeCandidate(
  overrides: Partial<ResolvedDirectCandidate> = {},
): ResolvedDirectCandidate {
  return {
    kind: "native-direct",
    engine: "native-player",
    url: MEDIA_URL,
    format: "hls",
    mime: "application/vnd.apple.mpegurl",
    codecs: ["avc1.42e01e", "mp4a.40.2"],
    mediaOrigins: [MEDIA_ORIGIN, SEGMENT_ORIGIN],
    issuerExpiresAt: ISSUER_EXPIRES_AT,
    resourceControl: "verified-policy",
    privateRevocation: "supported",
    ...overrides,
  };
}

function officialCandidate(
  overrides: Partial<ResolvedOfficialCandidate> = {},
): ResolvedOfficialCandidate {
  return {
    kind: "official-player",
    url: OFFICIAL_URL,
    mediaOrigins: ["https://official.example"],
    issuerExpiresAt: ISSUER_EXPIRES_AT,
    privateRevocation: "supported",
    ...overrides,
  };
}

function makeContext(
  candidates: readonly ResolvedPlaybackCandidate[],
  overrides: Partial<PlaybackDecisionContext> = {},
): PlaybackDecisionContext {
  return {
    now: NOW,
    issuedAt: ISSUED_AT,
    planId: "plan-example-1",
    startBefore: START_BEFORE,
    provider: PROVIDER,
    candidates,
    lease: {
      id: "lease-example-1",
      generation: 1,
      expiresAt: LEASE_EXPIRES_AT,
      renewAfter: RENEW_AFTER,
    },
    ...overrides,
  };
}

function playbackErrorCode(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    if (error instanceof PlaybackV2Error) return error.code;
    return `unexpected:${String(error)}`;
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PlaybackPlan v2 decision-to-terminal integration", () => {
  it("runs a terminal request through the web decision into script-HLS decode without network fallback", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const snapshot = scriptSnapshot();
    const plan = decidePlaybackV2(
      makeRequest(snapshot.device),
      makeContext([webCandidate()]),
    );

    if (plan.kind !== "web-direct") {
      throw new Error(`expected web-direct, got ${plan.kind}`);
    }
    expect(plan).toMatchObject({
      version: 2,
      mediaPolicy: "strict-direct",
      kind: "web-direct",
      lease: { id: "lease-example-1", generation: 1 },
      target: {
        engine: "mse",
        format: "hls",
        url: MEDIA_URL,
        mediaOrigins: [MEDIA_ORIGIN, SEGMENT_ORIGIN],
      },
    });
    expect(Object.prototype.hasOwnProperty.call(plan.target, "resourceControl")).toBe(false);

    expect(() => validatePlaybackPlanV2(plan, { now: NOW })).not.toThrow();
    const decoded = validatePlaybackPlan(plan, { now: NOW });
    expect(decoded).toMatchObject({
      ok: true,
      plan: { kind: "web-direct", target: { engine: "mse", format: "hls" } },
    });
    expect(checkPlanForDevice(decoded.plan, snapshot)).toEqual({
      ok: true,
      playable: true,
      path: "script-hls",
    });

    const mseLoader = vi.fn(async () => ({ stop: vi.fn() }));
    const htmlLoader = vi.fn(async () => ({ stop: vi.fn() }));
    const adapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: snapshot,
      engines: { "html-media": htmlLoader, mse: mseLoader },
      now: () => NOW,
    });
    const loaded = await adapter.load(plan, { now: NOW });

    expect(loaded).toMatchObject({
      accepted: true,
      playable: true,
      path: "script-hls",
      state: {
        phase: "ready",
        kind: "web-direct",
        engine: "mse",
        format: "hls",
        path: "script-hls",
      },
    });
    expect(mseLoader).toHaveBeenCalledExactlyOnceWith({
      engine: "mse",
      format: "hls",
      url: MEDIA_URL,
      mediaOrigins: [MEDIA_ORIGIN, SEGMENT_ORIGIN],
      generation: 1,
    });
    expect(htmlLoader).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps browser-native HLS on html-media and does not invoke the script engine", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const snapshot = htmlMediaSnapshot();
    const plan = decidePlaybackV2(
      makeRequest(snapshot.device),
      makeContext([webCandidate({ engine: "html-media" })]),
    );

    if (plan.kind !== "web-direct") {
      throw new Error(`expected web-direct, got ${plan.kind}`);
    }
    const decoded = validatePlaybackPlan(plan, { now: NOW });
    expect(decoded).toMatchObject({ ok: true, plan: { target: { engine: "html-media" } } });
    expect(checkPlanForDevice(decoded.plan, snapshot)).toEqual({
      ok: true,
      playable: true,
      path: "native-hls",
    });

    const htmlLoader = vi.fn(async () => ({ stop: vi.fn() }));
    const mseLoader = vi.fn(async () => ({ stop: vi.fn() }));
    const adapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: snapshot,
      engines: { "html-media": htmlLoader, mse: mseLoader },
      now: () => NOW,
    });
    await expect(adapter.load(plan, { now: NOW })).resolves.toMatchObject({
      accepted: true,
      playable: true,
      path: "native-hls",
    });
    expect(htmlLoader).toHaveBeenCalledTimes(1);
    expect(mseLoader).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("runs a native terminal request through native-player decision and decode only", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const snapshot = nativePlayerSnapshot();
    const plan = decidePlaybackV2(
      makeRequest(snapshot.device),
      makeContext([nativeCandidate({ resourceControl: "verified-policy" })]),
    );

    if (plan.kind !== "native-direct") {
      throw new Error(`expected native-direct, got ${plan.kind}`);
    }
    expect(plan.target.engine).toBe("native-player");
    expect(() => validatePlaybackPlanV2(plan, { now: NOW })).not.toThrow();
    const decoded = validatePlaybackPlan(plan, { now: NOW });
    expect(decoded).toMatchObject({ ok: true, plan: { kind: "native-direct" } });
    expect(checkPlanForDevice(decoded.plan, snapshot)).toEqual({
      ok: true,
      playable: true,
      path: "native-hls",
    });

    const nativeLoader = vi.fn(async () => ({ stop: vi.fn() }));
    const mseLoader = vi.fn(async () => ({ stop: vi.fn() }));
    const adapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: snapshot,
      engines: { "native-player": nativeLoader, mse: mseLoader },
      now: () => NOW,
    });
    await expect(adapter.load(plan, { now: NOW })).resolves.toMatchObject({
      accepted: true,
      playable: true,
      path: "native-hls",
    });
    expect(nativeLoader).toHaveBeenCalledTimes(1);
    expect(mseLoader).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("produces an official-player plan that requires a user gesture and never loads media", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const snapshot = scriptSnapshot(["anonymous-cors", "user-gesture-launch"]);
    const plan = decidePlaybackV2(
      makeRequest(snapshot.device, { preferredKind: "official-player" }),
      makeContext([officialCandidate()]),
    );

    if (plan.kind !== "official-player") {
      throw new Error(`expected official-player, got ${plan.kind}`);
    }
    expect(plan.launch).toEqual({ url: OFFICIAL_URL, requiresUserGesture: true });
    expect(plan).not.toHaveProperty("lease");
    expect(plan).not.toHaveProperty("target");
    expect(() => validatePlaybackPlanV2(plan, { now: NOW })).not.toThrow();
    const decoded = validatePlaybackPlan(plan, { now: NOW });
    expect(decoded).toMatchObject({ ok: true, plan: { kind: "official-player" } });
    const benignOfficial = clone(plan);
    benignOfficial.launch.url = "https://official.example/watch/event-33?lang=zh";
    expect(() => validatePlaybackPlanV2(benignOfficial, { now: NOW })).not.toThrow();
    expect(validatePlaybackPlan(benignOfficial, { now: NOW })).toMatchObject({ ok: true });
    expect(checkPlanForDevice(decoded.plan, snapshot)).toEqual({
      ok: true,
      playable: false,
      path: null,
      requiresUserGesture: true,
    });

    const mseLoader = vi.fn(async () => ({ stop: vi.fn() }));
    const adapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: snapshot,
      engines: { mse: mseLoader },
      now: () => NOW,
    });
    await expect(adapter.load(plan, { now: NOW })).resolves.toMatchObject({
      accepted: true,
      playable: false,
      requiresUserGesture: true,
      state: { phase: "official-player", kind: "official-player" },
    });
    expect(mseLoader).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("enforces same lease id and generation + 1 for replacements", async () => {
    const snapshot = scriptSnapshot();
    const nextLease = {
      id: "lease-example-1",
      generation: 2,
      expiresAt: LEASE_EXPIRES_AT,
      renewAfter: RENEW_AFTER,
    };
    const accepted = decidePlaybackV2(
      makeRequest(snapshot.device, {
        replaces: { id: "lease-example-1", generation: 1 },
      }),
      makeContext([webCandidate()], { lease: nextLease }),
    );
    expect(accepted).toMatchObject({
      kind: "web-direct",
      lease: { id: "lease-example-1", generation: 2 },
    });

    expect(playbackErrorCode(() => decidePlaybackV2(
      makeRequest(snapshot.device, {
        replaces: { id: "lease-example-1", generation: 1 },
      }),
      makeContext([webCandidate()], {
        lease: { ...nextLease, generation: 1 },
      }),
    ))).toBe("late_lease");

    expect(playbackErrorCode(() => decidePlaybackV2(
      makeRequest(snapshot.device, {
        replaces: { id: "lease-example-1", generation: 1 },
      }),
      makeContext([webCandidate()], {
        lease: { ...nextLease, id: "lease-other" },
      }),
    ))).toBe("invalid_lease");
  });

  it.each([
    {
      name: "rejects a web candidate without resourceControl",
      request: (device: DeviceCapabilitiesV1) => makeRequest(device),
      candidate: (() => {
        const candidate: Record<string, unknown> = { ...webCandidate() };
        delete candidate.resourceControl;
        return candidate as unknown as ResolvedDirectCandidate;
      })(),
      reason: "strict_direct_unavailable",
      actions: ["choose_another_stream"],
    },
    {
      name: "reports codec unsupported with a local native alternative",
      request: (device: DeviceCapabilitiesV1) => makeRequest(device),
      candidate: webCandidate({ codecs: ["hev1.1.6.L93.B0"] }),
      reason: "codec_unsupported",
      actions: ["choose_another_stream", "use_native_client"],
    },
    {
      name: "rejects private media without immediate revocation",
      request: (device: DeviceCapabilitiesV1) => makeRequest(device, {
        media: {
          providerId: "demo-live",
          providerRevision: "rev-7",
          itemId: "event-33",
          scope: "private",
        },
      }),
      candidate: webCandidate({ privateRevocation: "unavailable" }),
      reason: "private_revocation_unavailable",
      actions: ["choose_another_stream"],
    },
    {
      name: "returns native-client-required when Web has only a native candidate",
      request: (device: DeviceCapabilitiesV1) => makeRequest(device),
      candidate: nativeCandidate(),
      reason: "native_client_required",
      actions: ["use_native_client"],
    },
  ])("$name without a target, lease, engine load, or proxy fallback", async ({
    request: makeCaseRequest,
    candidate,
    reason,
    actions,
  }) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const snapshot = scriptSnapshot();
    const plan = decidePlaybackV2(
      makeCaseRequest(snapshot.device),
      makeContext([candidate]),
    );

    expect(plan).toMatchObject({ kind: "unsupported", reason, actions });
    expect(plan).not.toHaveProperty("target");
    expect(plan).not.toHaveProperty("lease");
    expect(JSON.stringify(plan)).not.toContain("media.example");
    expect(() => validatePlaybackPlanV2(plan, { now: NOW })).not.toThrow();
    expect(validatePlaybackPlan(plan, { now: NOW })).toMatchObject({
      ok: true,
      plan: { kind: "unsupported", reason, actions },
    });

    const loader = vi.fn(async () => ({ stop: vi.fn() }));
    const adapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: snapshot,
      engines: { "html-media": loader, mse: loader, "native-player": loader },
      now: () => NOW,
    });
    await expect(adapter.load(plan, { now: NOW })).resolves.toMatchObject({
      accepted: true,
      playable: false,
      state: { phase: "unsupported", kind: "unsupported", reason },
    });
    expect(loader).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects tampered, expired, and legacy-proxy plans before any engine load", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const snapshot = scriptSnapshot();
    const valid = decidePlaybackV2(
      makeRequest(snapshot.device),
      makeContext([webCandidate()]),
    );
    if (valid.kind !== "web-direct") throw new Error(`expected web-direct, got ${valid.kind}`);

    const headerTamper = clone(valid) as any;
    headerTamper.target.headers = { Referer: "https://private.example/" };
    const httpTamper = clone(valid);
    httpTamper.target.url = "http://media.example/live/index.m3u8";
    const originTamper = clone(valid);
    originTamper.target.url = "https://unapproved.example/live/index.m3u8";
    const proxyKind = { ...clone(valid), kind: "legacy-proxy" };
    const proxyPolicy = { ...clone(valid), mediaPolicy: "legacy-proxy" };

    const cases = [
      { plan: headerTamper, now: NOW, reason: "invalid_target" },
      { plan: httpTamper, now: NOW, reason: "https_required" },
      { plan: originTamper, now: NOW, reason: "origin_not_allowed" },
      { plan: proxyKind, now: NOW, reason: "unknown_kind" },
      { plan: proxyPolicy, now: NOW, reason: "unsupported_media_policy" },
      { plan: valid, now: START_BEFORE, reason: "plan_expired" },
    ];

    for (const item of cases) {
      const checked = validatePlaybackPlan(item.plan, { now: item.now });
      expect(checked).toMatchObject({ ok: false, reason: item.reason });
      expect(() => validatePlaybackPlanV2(item.plan, { now: item.now })).toThrow();

      const loader = vi.fn(async () => ({ stop: vi.fn() }));
      const adapter = createSyntheticPlayerAdapter({
        capabilitySnapshot: snapshot,
        engines: { mse: loader },
        now: () => NOW,
      });
      await expect(adapter.load(item.plan, { now: item.now })).resolves.toMatchObject({
        accepted: false,
        playable: false,
        reason: item.reason,
        state: { phase: "rejected" },
      });
      expect(loader).not.toHaveBeenCalled();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects a tampered format that the terminal capability snapshot does not declare", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const snapshot = scriptSnapshot();
    expect(snapshot.device.formats).toEqual(["hls"]);
    expect(snapshot.device.formats).not.toContain("progressive");

    const valid = decidePlaybackV2(
      makeRequest(snapshot.device),
      makeContext([webCandidate()]),
    );
    if (valid.kind !== "web-direct") throw new Error(`expected web-direct, got ${valid.kind}`);
    expect(valid.target.format).toBe("hls");

    const unsupportedFormat = clone(valid);
    unsupportedFormat.target.format = "progressive";
    expect(() => validatePlaybackPlanV2(unsupportedFormat, { now: NOW })).not.toThrow();
    expect(checkPlanForDevice(unsupportedFormat, snapshot)).toEqual({
      ok: false,
      reason: "format_unsupported",
    });

    const loader = vi.fn(async () => ({ stop: vi.fn() }));
    const adapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: snapshot,
      engines: { mse: loader },
      now: () => NOW,
    });
    await expect(adapter.load(unsupportedFormat, { now: NOW })).resolves.toMatchObject({
      accepted: false,
      playable: false,
      reason: "format_unsupported",
      state: { phase: "rejected" },
    });
    expect(loader).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["sensitive query parameter", "https://official.example/watch/event-33?token=secret-token"],
    ["encoded nested address", "https://official.example/watch/event-33?next=https%3A%2F%2Fprivate.example%2Fwatch"],
    ["protocol-relative nested address", "https://official.example/watch/event-33?continue=%2F%2Fprivate.example%2Fwatch"],
    ["nested address in path", "https://official.example/watch/https%3A%2F%2Fprivate.example%2Fwatch"],
    ["fragment", "https://official.example/watch/event-33#episode-2"],
    ["empty fragment", "https://official.example/watch/event-33#"],
  ])("rejects an official link with %s on decision and terminal sides", async (_name, unsafeUrl) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const snapshot = scriptSnapshot(["anonymous-cors", "user-gesture-launch"]);
    const rejectedDecision = decidePlaybackV2(
      makeRequest(snapshot.device, { preferredKind: "official-player" }),
      makeContext([officialCandidate({ url: unsafeUrl })]),
    );
    expect(rejectedDecision).toMatchObject({
      kind: "unsupported",
      reason: "origin_not_allowed",
      actions: ["choose_another_stream"],
    });
    expect(rejectedDecision).not.toHaveProperty("launch");
    expect(rejectedDecision).not.toHaveProperty("target");
    expect(rejectedDecision).not.toHaveProperty("lease");

    const official = decidePlaybackV2(
      makeRequest(snapshot.device, { preferredKind: "official-player" }),
      makeContext([officialCandidate()]),
    );
    if (official.kind !== "official-player") {
      throw new Error(`expected official-player, got ${official.kind}`);
    }
    const unsafePlan = clone(official);
    unsafePlan.launch.url = unsafeUrl;
    expect(playbackErrorCode(() => validatePlaybackPlanV2(unsafePlan, { now: NOW })))
      .toBe("origin_not_allowed");
    expect(validatePlaybackPlan(unsafePlan, { now: NOW })).toMatchObject({
      ok: false,
      reason: "origin_not_allowed",
    });

    const loader = vi.fn(async () => ({ stop: vi.fn() }));
    const adapter = createSyntheticPlayerAdapter({
      capabilitySnapshot: snapshot,
      engines: { mse: loader },
      now: () => NOW,
    });
    await expect(adapter.load(unsafePlan, { now: NOW })).resolves.toMatchObject({
      accepted: false,
      playable: false,
      reason: "origin_not_allowed",
      state: { phase: "rejected" },
    });
    expect(loader).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
