import { describe, expect, it } from "vitest";
import {
  hashPassword,
  PASSWORD_HASH_ITERATIONS,
  verifyPassword,
} from "../../src/worker/lib/password";

describe("password hashing", () => {
  it("uses the Workers WebCrypto PBKDF2 limit of exactly 100,000 iterations", async () => {
    expect(PASSWORD_HASH_ITERATIONS).toBe(100_000);
    const hash = await hashPassword("Correct-Horse-Battery-Staple-42!");
    expect(hash).toMatch(/^pbkdf2_sha256\$100000\$[A-Za-z0-9_-]{20,}\$[A-Za-z0-9_-]{40,}$/);
    expect(hash.split("$")[1]).toBe("100000");
  });

  it("verifies the right password and rejects wrong or over-limit stored hashes", async () => {
    const password = "Correct-Horse-Battery-Staple-42!";
    const hash = await hashPassword(password);
    expect(await verifyPassword(password, hash)).toBe(true);
    expect(await verifyPassword("wrong password", hash)).toBe(false);

    // The old 210,000-iteration dummy hash must not be sent to Workers WebCrypto.
    const oldDummy =
      "pbkdf2_sha256$210000$NqglndRb8sljtFL5aHuB6g$AA7ohElE2808kAx-DDmoRKuHziKP3l2ANoCRXdpxQgQ";
    expect(await verifyPassword("anything", oldDummy)).toBe(false);
  });
});
