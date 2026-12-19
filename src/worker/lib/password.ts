import {
  base64UrlToBytes,
  bytesToBase64Url,
  timingSafeEqual,
} from "./crypto";

/**
 * Password hashing for the Worker.
 *
 * Format: `pbkdf2_sha256$<iterations>$<salt-b64url>$<hash-b64url>`.
 *
 * Only Web Crypto is used: no Node `crypto`/`Buffer`, so the same code runs in
 * Workers and in the Vitest (Node) environment.
 */

export const PASSWORD_HASH_PREFIX = "pbkdf2_sha256";
export const PASSWORD_HASH_ITERATIONS = 210_000;
export const PASSWORD_SALT_BYTES = 16;
export const PASSWORD_HASH_BYTES = 32;

/** Upper bound so a corrupted/tampered stored hash cannot cause an unbounded CPU burn. */
const MAX_ACCEPTED_ITERATIONS = 5_000_000;
/**
 * Verification accepts the iteration count stored in the hash (so future
 * iterations or legacy hashes keep working) but rejects zero/negative values.
 * Hashing always uses PASSWORD_HASH_ITERATIONS.
 */
const MIN_ACCEPTED_ITERATIONS = 1;
const MIN_ACCEPTED_SALT_BYTES = 8;
const MIN_ACCEPTED_HASH_BYTES = 16;
const MAX_ACCEPTED_HASH_BYTES = 64;

const encoder = new TextEncoder();

async function derivePasswordBits(
  password: string,
  salt: Uint8Array,
  iterations: number,
  hashBytes: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: new Uint8Array(salt),
      iterations,
    },
    key,
    hashBytes * 8,
  );
  return new Uint8Array(bits);
}

/**
 * Hash a password with PBKDF2-SHA256, a fresh random 16-byte salt and
 * PASSWORD_HASH_ITERATIONS iterations.  The caller is responsible for the
 * password policy (length etc.); this function only rejects non-strings.
 */
export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== "string") {
    throw new TypeError("password must be a string");
  }
  const salt = crypto.getRandomValues(new Uint8Array(PASSWORD_SALT_BYTES));
  const hash = await derivePasswordBits(
    password,
    salt,
    PASSWORD_HASH_ITERATIONS,
    PASSWORD_HASH_BYTES,
  );
  return [
    PASSWORD_HASH_PREFIX,
    String(PASSWORD_HASH_ITERATIONS),
    bytesToBase64Url(salt),
    bytesToBase64Url(hash),
  ].join("$");
}

/**
 * Verify a password against a stored hash.  Malformed or unsupported stored
 * values return false (never throw), malformed input is not echoed.  The final
 * comparison is timing-safe via the shared helper.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (typeof password !== "string" || typeof stored !== "string") return false;

  const parts = stored.split("$");
  if (parts.length !== 4) return false;
  const [prefix, iterationText, saltText, hashText] = parts;
  if (prefix !== PASSWORD_HASH_PREFIX) return false;
  if (!/^[1-9][0-9]{0,9}$/.test(iterationText)) return false;
  const iterations = Number(iterationText);
  if (
    !Number.isSafeInteger(iterations) ||
    iterations < MIN_ACCEPTED_ITERATIONS ||
    iterations > MAX_ACCEPTED_ITERATIONS
  ) {
    return false;
  }
  if (!saltText || !hashText) return false;

  let salt: Uint8Array;
  let expected: Uint8Array;
  try {
    salt = base64UrlToBytes(saltText);
    expected = base64UrlToBytes(hashText);
  } catch {
    return false;
  }
  if (salt.length < MIN_ACCEPTED_SALT_BYTES) return false;
  if (expected.length < MIN_ACCEPTED_HASH_BYTES || expected.length > MAX_ACCEPTED_HASH_BYTES) {
    return false;
  }

  try {
    const actual = await derivePasswordBits(password, salt, iterations, expected.length);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
