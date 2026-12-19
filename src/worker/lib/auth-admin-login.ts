import type { Env } from "../env";
import { sha256Hex } from "./crypto";

/**
 * D1-backed login throttling (fixed window).
 *
 * The key combines the normalized username and the client IP, so one noisy IP
 * cannot lock out an unrelated account and an attacker cannot spread guesses
 * for one account over many usernames.  Failures are counted in the
 * `login_attempts` table only; no plaintext passwords or hashes are stored.
 *
 * Policy: at most LOGIN_MAX_FAILURES failed attempts in a LOGIN_WINDOW_MS
 * window, after which the key is locked for LOGIN_LOCK_MS.
 */
export const LOGIN_WINDOW_MS = 10 * 60 * 1000;
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_LOCK_MS = 10 * 60 * 1000;
/** Rows older than this are safe to delete (window + lock). */
export const LOGIN_ATTEMPT_RETENTION_MS = LOGIN_WINDOW_MS + LOGIN_LOCK_MS;

type LoginAttemptRow = {
  attempts: number;
  window_started_at: number;
  locked_until: number | null;
};

/** Stable, non-reversible key for one username+IP pair. */
export async function loginAttemptKey(normalizedUsername: string, ip: string): Promise<string> {
  const digest = await sha256Hex(`login|${normalizedUsername}|${ip}`);
  return `login:${digest}`;
}

/**
 * Remove rows whose window and possible lock have both expired.  Called on
 * login; the table stays small without needing a cron trigger.
 */
export async function cleanupLoginAttempts(env: Env, now: number): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM login_attempts
      WHERE window_started_at <= ?
        AND (locked_until IS NULL OR locked_until <= ?)`,
  )
    .bind(now - LOGIN_WINDOW_MS, now)
    .run();
}

/** Returns the number of seconds to wait when the key is currently locked. */
export async function loginLockedForSeconds(
  env: Env,
  key: string,
  now: number,
): Promise<number | null> {
  const row = await env.DB.prepare(
    "SELECT attempts, window_started_at, locked_until FROM login_attempts WHERE key = ?",
  )
    .bind(key)
    .first<LoginAttemptRow>();
  if (!row || row.locked_until === null || row.locked_until === undefined) return null;
  if (row.locked_until > now) {
    return Math.max(1, Math.ceil((row.locked_until - now) / 1000));
  }
  return null;
}

/**
 * Record one failed login atomically.  When the previous window has expired
 * the counter restarts at 1; when the counter reaches LOGIN_MAX_FAILURES the
 * key is locked for LOGIN_LOCK_MS from now.  Returns the resulting state.
 *
 * `locked_until` is assigned before `attempts`/`window_started_at` so the
 * expression sees the pre-update row regardless of SQLite assignment order.
 */
export async function recordLoginFailure(
  env: Env,
  key: string,
  now: number,
): Promise<{ attempts: number; lockedUntil: number | null }> {
  const staleBefore = now - LOGIN_WINDOW_MS;
  await env.DB.prepare(
    `INSERT INTO login_attempts (key, attempts, window_started_at, locked_until)
     VALUES (?, 1, ?, NULL)
     ON CONFLICT(key) DO UPDATE SET
       locked_until = CASE
         WHEN (CASE WHEN login_attempts.window_started_at <= ? THEN 1 ELSE login_attempts.attempts + 1 END) >= ?
           THEN ?
         ELSE NULL
       END,
       attempts = CASE
         WHEN login_attempts.window_started_at <= ? THEN 1
         ELSE login_attempts.attempts + 1
       END,
       window_started_at = CASE
         WHEN login_attempts.window_started_at <= ? THEN ?
         ELSE login_attempts.window_started_at
       END`,
  )
    .bind(key, now, staleBefore, LOGIN_MAX_FAILURES, now + LOGIN_LOCK_MS, staleBefore, staleBefore, now)
    .run();

  const row = await env.DB.prepare(
    "SELECT attempts, window_started_at, locked_until FROM login_attempts WHERE key = ?",
  )
    .bind(key)
    .first<LoginAttemptRow>();
  return {
    attempts: row ? Number(row.attempts) : 1,
    lockedUntil: row?.locked_until ?? null,
  };
}

/** Clear the counter for this username+IP after a successful login. */
export async function clearLoginFailures(env: Env, key: string): Promise<void> {
  await env.DB.prepare("DELETE FROM login_attempts WHERE key = ?").bind(key).run();
}
