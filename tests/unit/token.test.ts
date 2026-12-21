import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import type { Env } from "../../src/worker/env";
import { HttpError } from "../../src/worker/lib/http";
import { derivePrivacyGrantBinding } from "../../src/worker/lib/privacy-binding";
import {
  CHILD_TOKEN_TTL_MS,
  createPlaybackToken,
  decryptResource,
  encryptResource,
  TOP_TOKEN_TTL_MS,
  verifyPlaybackToken,
} from "../../src/worker/lib/token";

const env = {
  SIGNING_SECRET: "unit-test-signing-secret-not-for-production",
  ENCRYPTION_SECRET: "unit-test-encryption-secret-not-for-production",
} as Env;

describe("playback token protection", () => {
  it("round-trips encrypted resources and hides the upstream URL in tokens", async () => {
    const resource = {
      url: "https://upstream.example/live/secret.m3u8?token=abc",
      headers: { "user-agent": "UnitAgent/1", referer: "https://ref.example/" },
      kind: "hls" as const,
    };
    const encrypted = await encryptResource(env, resource);
    expect(encrypted).not.toContain("upstream.example");
    const decoded = await decryptResource(env, encrypted);
    expect(decoded.url).toBe(resource.url);
    expect(decoded.headers).toEqual(resource.headers);

    const now = Date.now();
    const signed = await createPlaybackToken(env, {
      userId: "user-1",
      sessionHash: "session-hash",
      leaseId: "lease-1",
      versionId: "version-1",
      channelIndex: 2,
      lineIndex: 1,
      sessionExpiresAt: now + 8 * TOP_TOKEN_TTL_MS,
      ttlMs: TOP_TOKEN_TTL_MS,
      kind: "top",
      resource,
      now,
    });
    expect(signed.token).not.toContain("upstream.example");
    expect(signed.expiresAt).toBe(now + TOP_TOKEN_TTL_MS);
    const verified = await verifyPlaybackToken(env, signed.token);
    expect(verified.payload.uid).toBe("user-1");
    expect(verified.payload.sid).toBe("session-hash");
    expect(verified.payload.rk).toBe("hls");
    expect(verified.resource.url).toBe(resource.url);
  });

  it("caps expiry at the session expiry and uses shorter child TTLs", async () => {
    const now = Date.now();
    const resource = { url: "https://upstream.example/a.m3u8", headers: {}, kind: "hls" as const };
    const capped = await createPlaybackToken(env, {
      userId: "u",
      sessionHash: "s",
      leaseId: "l",
      versionId: "v",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: now + 1234,
      ttlMs: TOP_TOKEN_TTL_MS,
      kind: "top",
      resource,
      now,
    });
    expect(capped.expiresAt).toBe(now + 1234);
    const child = await createPlaybackToken(env, {
      userId: "u",
      sessionHash: "s",
      leaseId: "l",
      versionId: "v",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: now + 8 * TOP_TOKEN_TTL_MS,
      kind: "child",
      resource,
      now,
    });
    expect(child.expiresAt).toBe(now + CHILD_TOKEN_TTL_MS);
  });

  it("rejects tampering, expiry, and missing secrets", async () => {
    const now = Date.now();
    const resource = { url: "https://upstream.example/a.m3u8", headers: {}, kind: "hls" as const };
    const issued = await createPlaybackToken(env, {
      userId: "u",
      sessionHash: "s",
      leaseId: "l",
      versionId: "v",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: now + 8 * TOP_TOKEN_TTL_MS,
      kind: "top",
      resource,
      now,
    });
    const [payload, sig] = issued.token.split(".");
    // Change the first base64url character (six significant bits), not the
    // final character whose low padding bits may be ignored by the decoder.
    // Flipping only padding bits can otherwise produce an identical signature.
    const flipped = (sig.startsWith("A") ? "B" : "A") + sig.slice(1);
    await expect(verifyPlaybackToken(env, `${payload}.${flipped}`)).rejects.toMatchObject({ status: 403 });
    await expect(verifyPlaybackToken({ ...env, SIGNING_SECRET: "different-secret" } as Env, issued.token)).rejects.toMatchObject({ status: 403 });

    const expired = await createPlaybackToken(env, {
      userId: "u",
      sessionHash: "s",
      leaseId: "l",
      versionId: "v",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: Date.now() + 8 * TOP_TOKEN_TTL_MS,
      kind: "top",
      resource,
      now: Date.now() - 2 * TOP_TOKEN_TTL_MS,
    });
    await expect(verifyPlaybackToken(env, expired.token)).rejects.toMatchObject({ code: "token_expired" });

    const missing = { ...env, SIGNING_SECRET: undefined } as Env;
    await expect(createPlaybackToken(missing, {
      userId: "u",
      sessionHash: "s",
      leaseId: "l",
      versionId: "v",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: now + 60000,
      kind: "top",
      resource,
      now,
    })).rejects.toBeInstanceOf(HttpError);
    await expect(verifyPlaybackToken(missing, issued.token)).rejects.toMatchObject({ status: 503 });
  });

  it("binds optional grantId as an opaque pg HMAC and verifies legacy pid alias", async () => {
    const now = Date.now();
    const resource = { url: "https://upstream.example/a.m3u8", headers: {}, kind: "hls" as const };
    const ordinary = await createPlaybackToken(env, {
      userId: "u",
      sessionHash: "s",
      leaseId: "l",
      versionId: "vod:xb-1",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: now + 8 * TOP_TOKEN_TTL_MS,
      kind: "top",
      resource,
      now,
    });
    expect((await verifyPlaybackToken(env, ordinary.token)).payload.pg).toBeUndefined();

    const privateTop = await createPlaybackToken(env, {
      userId: "u",
      sessionHash: "s",
      leaseId: "l",
      versionId: "vod:xa-1",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: now + 8 * TOP_TOKEN_TTL_MS,
      kind: "top",
      resource,
      grantId: "grant-current",
      now,
    });
    const binding = await derivePrivacyGrantBinding(env, "grant-current");
    expect((await verifyPlaybackToken(env, privateTop.token)).payload.pg).toBe(binding);
    expect(privateTop.token).not.toContain("grant-current");
    const topPayload = JSON.parse(Buffer.from(privateTop.token.split(".")[0], "base64url").toString("utf8"));
    expect(JSON.stringify(topPayload)).not.toContain("grant-current");
    expect(topPayload.pg).toBe(binding);

    const privateChild = await createPlaybackToken(env, {
      userId: "u",
      sessionHash: "s",
      leaseId: "l",
      versionId: "vod:xa-1",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: now + 8 * TOP_TOKEN_TTL_MS,
      kind: "child",
      resource,
      grantId: "grant-current",
      now,
    });
    expect((await verifyPlaybackToken(env, privateChild.token)).payload.pg).toBe(binding);
    expect(privateChild.token).not.toContain("grant-current");

    await expect(createPlaybackToken(env, {
      userId: "u",
      sessionHash: "s",
      leaseId: "l",
      versionId: "vod:xa-1",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: now + 8 * TOP_TOKEN_TTL_MS,
      kind: "top",
      resource,
      grantId: "grant-a",
      privacyGrantId: "grant-b",
      now,
    })).rejects.toMatchObject({ status: 400, code: "invalid_token_input" });

    const legacy = {
      v: 1,
      uid: "u",
      sid: "s",
      lid: "l",
      sv: "vod:xa-1",
      ci: 0,
      li: 0,
      k: "top",
      rk: "hls",
      exp: now + 60_000,
      pid: "legacy-grant",
      r: await encryptResource(env, resource),
    };
    const payloadPart = Buffer.from(JSON.stringify(legacy)).toString("base64url");
    const signature = createHmac("sha256", env.SIGNING_SECRET!)
      .update(payloadPart)
      .digest("base64url");
    const verified = await verifyPlaybackToken(env, `${payloadPart}.${signature}`);
    // `pid` is only a legacy field-name alias; the proxy always compares it
    // against a fresh HMAC derivation of the current grant.
    expect(verified.payload.pg).toBe("legacy-grant");
    expect(verified.payload).not.toHaveProperty("pid");
  });
});
