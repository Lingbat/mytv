import { describe, expect, it } from "vitest";
import {
  PlaybackV2Error, decidePlaybackV2, evaluateLeaseV2, validateCreatePlanV2, validateLeaseV2, validatePlaybackPlanV2,
  type CreatePlanV2, type DeviceCapabilitiesV1, type PlaybackDecisionContext, type ProviderDescriptor,
  type ResolvedDirectCandidate, type ResolvedOfficialCandidate, type ResolvedPlaybackCandidate,
} from "../../src/worker/lib/playback-v2";

const NOW = 1_900_000_000_000;
const START = NOW + 60_000;
const END = NOW + 180_000;
const LEASE_ID = "lease-1";
const provider: ProviderDescriptor = {
  providerId: "demo", runtime: "synthetic", revision: "rev-7",
  operations: ["inspect", "browse", "resolve"],
  delivery: ["web-direct", "native-direct", "official-player"],
  mediaPolicies: ["strict-direct"],
};
const webDevice: DeviceCapabilitiesV1 = {
  version: 1, platform: "web", engine: "mse", formats: ["hls"],
  codecs: ["avc1.42e01e"], capabilities: ["anonymous-cors", "user-gesture-launch"],
};
const webRequest: CreatePlanV2 = {
  version: 2, mediaPolicy: "strict-direct", requestId: "req-1",
  media: { providerId: "demo", providerRevision: "rev-7", itemId: "event-33", scope: "general" },
  device: webDevice,
};
const webCandidate: ResolvedDirectCandidate = {
  kind: "web-direct", engine: "mse", url: "https://media.example/live/index.m3u8", format: "hls",
  codecs: ["avc1.42e01e"], mediaOrigins: ["https://media.example", "https://segments.example"],
  cors: "anonymous", resourceControl: "allowlist", privateRevocation: "supported",
};
const lease = (generation = 1, id = LEASE_ID) => ({ id, generation, renewAfter: START, expiresAt: END });

function context(overrides: Partial<PlaybackDecisionContext> = {}): PlaybackDecisionContext {
  return {
    now: NOW, issuedAt: NOW, planId: "plan-1", startBefore: START, provider,
    candidates: [webCandidate], lease: lease(), ...overrides,
  };
}
function decide(request: CreatePlanV2 = webRequest, overrides: Partial<PlaybackDecisionContext> = {}) {
  return decidePlaybackV2(request, context(overrides));
}
function errorCode(fn: () => unknown): string {
  try { fn(); return "none"; } catch (error) { return error instanceof PlaybackV2Error ? error.code : "unknown"; }
}

describe("PlaybackPlan v2 request validation", () => {
  it("accepts valid requests and rejects unknown versions and forged platforms", () => {
    expect(validateCreatePlanV2(structuredClone(webRequest))).toEqual(webRequest);
    expect(errorCode(() => validateCreatePlanV2({ ...webRequest, version: 3 }))).toBe("unsupported_version");
    expect(errorCode(() => validateCreatePlanV2({ ...webRequest, mediaPolicy: "legacy-proxy" }))).toBe("invalid_request");
    expect(errorCode(() => validateCreatePlanV2({ ...webRequest, device: { ...webDevice, engine: "native-player" } }))).toBe("invalid_device");
    expect(errorCode(() => validateCreatePlanV2({ ...webRequest, replaces: { id: LEASE_ID, generation: 0 } }))).toBe("invalid_choice");
  });

  it("rejects client-supplied URLs, headers, cookies and credentials", () => {
    expect(errorCode(() => validateCreatePlanV2({ ...webRequest, media: { ...webRequest.media, url: "https://evil.example/a" } }))).toBe("invalid_media");
    expect(errorCode(() => validateCreatePlanV2({ ...webRequest, headers: { Referer: "https://evil.example" } }))).toBe("invalid_request");
    expect(errorCode(() => validateCreatePlanV2({ ...webRequest, device: { ...webDevice, cookie: "sid=secret" } }))).toBe("invalid_device");
  });
});

describe("playback candidate decisions", () => {
  it("returns a validated web-direct plan only with explicit resource control", () => {
    const plan = decide();
    expect(plan).toMatchObject({
      kind: "web-direct", providerRevision: "rev-7", lease: { id: LEASE_ID, generation: 1 },
      target: { engine: "mse", format: "hls", mediaOrigins: ["https://media.example", "https://segments.example"] },
    });
    expect(plan).not.toHaveProperty("launch");
    expect(validatePlaybackPlanV2(structuredClone(plan), { now: NOW })).toEqual(plan);

    const missing = { ...webCandidate } as Record<string, unknown>;
    delete missing.resourceControl;
    const withoutControl = decide(webRequest, { candidates: [missing as unknown as ResolvedPlaybackCandidate] });
    expect(withoutControl).toMatchObject({ kind: "unsupported", reason: "strict_direct_unavailable" });
    expect(withoutControl).not.toHaveProperty("lease");

    const unverified = decide(webRequest, {
      candidates: [{ ...webCandidate, resourceControl: "unverified" } as unknown as ResolvedPlaybackCandidate],
    });
    expect(unverified).toMatchObject({ kind: "unsupported", reason: "strict_direct_unavailable" });
  });

  it("returns native-direct only for a native device", () => {
    const nativeDevice: DeviceCapabilitiesV1 = {
      version: 1, platform: "native", engine: "native-player", formats: ["progressive"],
      codecs: ["avc1.42e01e"], capabilities: [],
    };
    const nativeRequest: CreatePlanV2 = {
      ...webRequest, requestId: "req-native", media: { ...webRequest.media, scope: "private" }, device: nativeDevice,
    };
    const nativeCandidate: ResolvedDirectCandidate = {
      kind: "native-direct", engine: "native-player", url: "https://native.example/video.mp4",
      format: "progressive", codecs: ["avc1.42e01e"], mediaOrigins: ["https://native.example"],
      resourceControl: "verified-policy", privateRevocation: "supported",
    };
    const plan = decide(nativeRequest, { candidates: [nativeCandidate] });
    expect(plan).toMatchObject({ kind: "native-direct", lease: { id: LEASE_ID }, target: { engine: "native-player" } });
    expect(validatePlaybackPlanV2(plan, { now: NOW })).toEqual(plan);
  });

  it("requires explicit official selection, a user gesture and a safe official URL", () => {
    const official: ResolvedOfficialCandidate = {
      kind: "official-player", url: "https://official.example/watch/event-33", mediaOrigins: ["https://official.example"],
    };
    const request: CreatePlanV2 = { ...webRequest, preferredKind: "official-player" };
    const plan = decide(request, { candidates: [official] });
    expect(plan).toMatchObject({ kind: "official-player", launch: { url: official.url, requiresUserGesture: true } });
    expect(plan).not.toHaveProperty("lease");
    expect(plan).not.toHaveProperty("target");
    expect(validatePlaybackPlanV2(plan, { now: NOW })).toEqual(plan);

    expect(decide(webRequest, { candidates: [official] })).toMatchObject({
      kind: "unsupported", reason: "official_player_required", actions: ["request_official_player"],
    });
    const noGesture = decidePlaybackV2(
      { ...request, device: { ...webDevice, capabilities: ["anonymous-cors"] } }, context({ candidates: [official] }),
    );
    expect(noGesture).toMatchObject({ kind: "unsupported", reason: "official_player_required" });
    const signed = decide(request, { candidates: [{ ...official, url: "https://official.example/watch/event-33?token=secret" }] });
    expect(signed).toMatchObject({ kind: "unsupported", reason: "origin_not_allowed" });
  });
});

describe("rejections and unsupported plans", () => {
  it("returns unsupported without lease or target when strict-direct is unavailable", () => {
    const plan = decide(webRequest, { provider: { ...provider, mediaPolicies: [] } });
    expect(plan).toMatchObject({ kind: "unsupported", reason: "strict_direct_unavailable", actions: ["choose_another_stream"] });
    expect(plan).not.toHaveProperty("lease");
    expect(plan).not.toHaveProperty("target");
    expect(plan).not.toHaveProperty("startBefore");
    expect(validatePlaybackPlanV2(plan, { now: END + 1 })).toEqual(plan);
  });

  it("blocks credentials, transforms, CORS gaps and missing codecs", () => {
    expect(decide(webRequest, { candidates: [{ ...webCandidate, requiresCredentials: true }] }))
      .toMatchObject({ kind: "unsupported", reason: "provider_credentials_required" });
    const headerInjection = decide(webRequest, {
      candidates: [{ ...webCandidate, headers: { Referer: "https://evil.example" } } as unknown as ResolvedPlaybackCandidate],
    });
    expect(headerInjection).toMatchObject({ kind: "unsupported", reason: "provider_credentials_required" });
    expect(headerInjection).not.toHaveProperty("target");
    const urlCredentials = decide(webRequest, {
      candidates: [{ ...webCandidate, url: "https://user:pass@media.example/live/index.m3u8" }],
    });
    expect(urlCredentials).toMatchObject({ kind: "unsupported", reason: "provider_credentials_required" });
    expect(decide(webRequest, { candidates: [{ ...webCandidate, requiresTransform: true }] }))
      .toMatchObject({ kind: "unsupported", reason: "transform_required" });

    const noCors = decidePlaybackV2(
      { ...webRequest, device: { ...webDevice, capabilities: [] } }, context({ candidates: [webCandidate] }),
    );
    expect(noCors).toMatchObject({ kind: "unsupported", reason: "cors_unavailable" });
    expect(decide(webRequest, { candidates: [{ ...webCandidate, codecs: ["av01"] }] }))
      .toMatchObject({ kind: "unsupported", reason: "codec_unsupported" });
  });

  it("enforces exact HTTPS origins and rejects unapproved targets", () => {
    const offOrigin = decide(webRequest, { candidates: [{ ...webCandidate, url: "https://evil.example/live/index.m3u8" }] });
    expect(offOrigin).toMatchObject({ kind: "unsupported", reason: "origin_not_allowed" });
    expect(offOrigin).not.toHaveProperty("target");
    expect(decide(webRequest, { candidates: [{ ...webCandidate, mediaOrigins: ["https://media.example/"] }] }))
      .toMatchObject({ kind: "unsupported", reason: "origin_not_allowed" });
    expect(decide(webRequest, { candidates: [{ ...webCandidate, url: "http://media.example/live/index.m3u8" }] }))
      .toMatchObject({ kind: "unsupported", reason: "https_required" });

    const valid = decide();
    if (valid.kind !== "web-direct") throw new Error("expected web-direct");
    const tampered = { ...valid, target: { ...valid.target, url: "https://evil.example/x" } };
    expect(errorCode(() => validatePlaybackPlanV2(tampered, { now: NOW }))).toBe("origin_not_allowed");
  });

  it("rejects expired start windows, leases, unknown versions and unknown branches", () => {
    const valid = decide();
    expect(errorCode(() => decide(webRequest, { now: START, issuedAt: NOW }))).toBe("plan_expired");
    expect(errorCode(() => decide(webRequest, { now: END, issuedAt: NOW }))).toBe("plan_expired");
    expect(errorCode(() => validatePlaybackPlanV2(valid, { now: START }))).toBe("plan_expired");
    expect(errorCode(() => validatePlaybackPlanV2(valid, { now: END }))).toBe("plan_expired");
    expect(errorCode(() => validatePlaybackPlanV2({ ...valid, version: 3 }, { now: NOW }))).toBe("unsupported_version");
    expect(errorCode(() => validatePlaybackPlanV2({ ...valid, kind: "mirror" }, { now: NOW }))).toBe("invalid_kind");
  });
});

describe("lease timing and replacement invariants", () => {
  it("classifies renew, expired and late leases", () => {
    expect(evaluateLeaseV2(lease(2), { now: START, generation: 1 })).toBe("renew");
    expect(evaluateLeaseV2(lease(1), { now: END, generation: 1 })).toBe("expired");
    expect(evaluateLeaseV2(lease(1), { now: NOW, generation: 2 })).toBe("late");
    expect(validateLeaseV2(lease(1))).toEqual(lease(1));
  });

  it("accepts only same-id replacement leases advancing exactly one generation", () => {
    const replacing: CreatePlanV2 = { ...webRequest, replaces: { id: LEASE_ID, generation: 1 } };
    const next = decide(replacing, { lease: lease(2) });
    expect(next).toMatchObject({ kind: "web-direct", lease: { id: LEASE_ID, generation: 2 } });
    expect(validatePlaybackPlanV2(next, { now: NOW })).toEqual(next);

    expect(errorCode(() => decide(replacing, { lease: lease(1) }))).toBe("late_lease");
    expect(errorCode(() => decide(replacing, { lease: lease(3) }))).toBe("late_lease");
    expect(errorCode(() => decide(replacing, { lease: lease(2, "lease-other") }))).toBe("invalid_lease");
    expect(errorCode(() => validateCreatePlanV2({ ...webRequest, replaces: { id: LEASE_ID, generation: 0 } }))).toBe("invalid_choice");
  });

  it("is deterministic, input-immutable and performs no network or routing", () => {
    const request = structuredClone(webRequest);
    const candidate = structuredClone(webCandidate);
    const first = decide(request, { candidates: [candidate], lease: lease(1) });
    const second = decide(request, { candidates: [candidate], lease: lease(1) });
    expect(first).toEqual(second);
    expect(request).toEqual(webRequest);
    expect(candidate).toEqual(webCandidate);
  });
});
