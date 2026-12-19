import { describe, expect, it } from "vitest";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  hmacSha256,
  randomToken,
  sha256Hex,
  timingSafeEqualText,
} from "../../src/worker/lib/crypto";

describe("crypto helpers", () => {
  it("round-trips base64url and known SHA-256", async () => {
    const bytes = new TextEncoder().encode("hello，世界");
    expect(base64UrlToBytes(bytesToBase64Url(bytes))).toEqual(bytes);
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(bytesToHex(new Uint8Array([0, 15, 255]))).toBe("000fff");
  });

  it("matches a standard HMAC-SHA256 vector", async () => {
    const key = "key";
    const message = "The quick brown fox jumps over the lazy dog";
    expect(bytesToHex(await hmacSha256(key, message))).toBe(
      "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
    );
  });

  it("uses fresh random tokens and timing-safe text comparison", async () => {
    expect(randomToken(16)).not.toBe(randomToken(16));
    expect(await timingSafeEqualText("same-value", "same-value")).toBe(true);
    expect(await timingSafeEqualText("same-value", "different")).toBe(false);
  });
});

