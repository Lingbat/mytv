import type { Env } from "../env";
import type { AuthContext } from "../types";
import { randomToken, timingSafeEqualText } from "./crypto";
import { HttpError } from "./http";
import { hashPassword, verifyPassword } from "./password";
import { derivePrivacyGrantBinding, isPrivacyGrantBinding } from "./privacy-binding";

/**
 * 站点级隐私模式的纯工具与授权校验。
 *
 * 设计边界：
 * - PIN 与账号密码共用 password.ts 的 PBKDF2-SHA256（100,000 次、随机盐）；
 * - grantId 是 256 位随机会话能力值，只存数据库并在服务端返回给播放 token
 *   绑定，HTTP 响应永不输出它；
 * - 同一登录会话以 session_hash 为主键，因此任意时刻至多一条 grant。
 */

export const DEFAULT_IDLE_MINUTES = 15;
export const ALLOWED_IDLE_MINUTES = [5, 15, 30, 60] as const;
export type PrivacyIdleMinutes = (typeof ALLOWED_IDLE_MINUTES)[number];

export const PRIVACY_PIN_LENGTH = 6;
export const PRIVACY_GRANT_ID_BYTES = 32;
export const PRIVACY_GRANT_ID_MIN_LENGTH = 16;
export const PRIVACY_GRANT_ID_MAX_LENGTH = 128;

/** 账号级连续失败策略：10 分钟内最多 5 次错误 PIN，随后锁定 10 分钟。 */
export const PIN_MAX_FAILURES = 5;
export const PIN_WINDOW_MS = 10 * 60 * 1000;
export const PIN_LOCK_MS = 10 * 60 * 1000;

export interface PrivacySnapshot {
  configured: boolean;
  unlocked: boolean;
  expiresAt: number | null;
  idleMinutes: PrivacyIdleMinutes;
}

const COMMON_WEAK_PINS = new Set([
  "012345",
  "112233",
  "112211",
  "121212",
  "123123",
  "123321",
  "123456",
  "131452",
  "147258",
  "159357",
  "159753",
  "210987",
  "212121",
  "234567",
  "258369",
  "321098",
  "321321",
  "345678",
  "432109",
  "456789",
  "520131",
  "520520",
  "543210",
  "654321",
  "741852",
  "765432",
  "852963",
  "876543",
  "987654",
]);

/** 仅接受恰好六位 ASCII 数字，拒绝全角数字、空白和数值类型。 */
export function isValidPrivacyPin(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{6}$/.test(value);
}

export function isPrivacyIdleMinutes(value: unknown): value is PrivacyIdleMinutes {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    (ALLOWED_IDLE_MINUTES as readonly number[]).includes(value)
  );
}

/**
 * 拒绝常见六位弱 PIN：重复/仅两种数字、循环连续序列、abcabc/aabbcc、
 * 回文以及常见键盘/日期/谐音组合。此函数返回 true 表示 PIN 应被拒绝。
 */
export function isWeakPrivacyPin(pin: string): boolean {
  if (!isValidPrivacyPin(pin)) return true;

  const digits = Array.from(pin, (char) => char.charCodeAt(0) - 48);
  if (new Set(digits).size < 3) return true;
  if (pin.slice(0, 3) === pin.slice(3)) return true;
  if (digits[0] === digits[1] && digits[2] === digits[3] && digits[4] === digits[5]) {
    return true;
  }
  if (pin === digits.slice().reverse().join("")) return true;

  let ascending = true;
  let descending = true;
  for (let index = 1; index < digits.length; index += 1) {
    const step = (digits[index] - digits[index - 1] + 10) % 10;
    if (step !== 1) ascending = false;
    if (step !== 9) descending = false;
  }
  if (ascending || descending) return true;

  return COMMON_WEAK_PINS.has(pin);
}

/** 使用与账号密码相同的 PBKDF2 实现，返回带随机盐的密码学哈希。 */
export async function hashPin(pin: string): Promise<string> {
  if (!isValidPrivacyPin(pin)) {
    throw new TypeError("PIN must contain exactly six ASCII digits");
  }
  return hashPassword(pin);
}

/** 校验 PIN；格式不符或哈希损坏都返回 false，不回显任何输入。 */
export async function verifyPin(pin: string, storedHash: string): Promise<boolean> {
  if (!isValidPrivacyPin(pin) || typeof storedHash !== "string" || storedHash.length === 0) {
    return false;
  }
  return verifyPassword(pin, storedHash);
}

/** 返回授权剩余毫秒数；已过期或非法时间一律返回 0。 */
export function remainingPrivacyMs(
  expiresAt: number | null | undefined,
  now = Date.now(),
): number {
  if (
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    !Number.isFinite(now)
  ) {
    return 0;
  }
  return Math.max(0, expiresAt - now);
}

/** 纯计算：空闲到期与登录会话到期取较早者，绝不超过 session 过期时间。 */
export function computePrivacyExpiry(
  nowMs: number,
  idleMinutes: PrivacyIdleMinutes,
  sessionExpiresAt: number,
): number {
  if (!Number.isFinite(nowMs) || !Number.isFinite(sessionExpiresAt)) return 0;
  return Math.min(nowMs + idleMinutes * 60 * 1000, sessionExpiresAt);
}

/** 生成不可预测的 256 位随机 grantId（base64url，43 字符）。 */
export function createPrivacyGrantId(): string {
  return randomToken(PRIVACY_GRANT_ID_BYTES);
}

/** 简短别名，便于调用方在播放 token 绑定代码中复用。 */
export const createGrantId = createPrivacyGrantId;

export function isValidPrivacyGrantId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= PRIVACY_GRANT_ID_MIN_LENGTH &&
    value.length <= PRIVACY_GRANT_ID_MAX_LENGTH &&
    /^[A-Za-z0-9_-]+$/.test(value)
  );
}

/** 规范化数据库中的空闲分钟值；约束损坏时回退默认 15 分钟。 */
export function normalizePrivacyIdleMinutes(value: unknown): PrivacyIdleMinutes {
  const numeric = Number(value);
  return isPrivacyIdleMinutes(numeric) ? numeric : DEFAULT_IDLE_MINUTES;
}

/**
 * 撤销当前会话中已过期、用户不符、grantId 非法或 PIN 版本过旧的授权。
 * 条件写入只命中无效行，不会误删并发新生成的有效授权。
 */
export async function revokeInvalidPrivacyGrant(
  env: Env,
  auth: AuthContext,
  now = Date.now(),
): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM privacy_grants
      WHERE session_hash = ?
        AND (
          user_id <> ?
          OR expires_at <= ?
          OR ? >= ?
          OR length(grant_id) < 16
          OR length(grant_id) > 128
          OR grant_id GLOB '*[^A-Za-z0-9_-]*'
          OR NOT EXISTS (
            SELECT 1
              FROM privacy_settings s
             WHERE s.id = 1
               AND s.pin_version = privacy_grants.pin_version
          )
        )`,
  )
    .bind(auth.sessionHash, auth.user.id, now, now, auth.session.expires_at)
    .run();
}

/** 立即撤销当前登录会话的授权；幂等。 */
export async function revokePrivacyGrantForSession(
  env: Env,
  auth: AuthContext,
): Promise<void> {
  const sql = "DELETE FROM privacy_grants WHERE session_hash = ?";
  if (!env.HGHUB_BRIDGE) {
    await env.DB.prepare(sql).bind(auth.sessionHash).run();
    return;
  }
  // Commit the lock first. A slow or offline runtime must not keep a grant valid.
  const old = await env.DB.prepare(sql + " RETURNING grant_id").bind(auth.sessionHash)
    .first<{ grant_id: string }>();
  if (!old || !isValidPrivacyGrantId(old.grant_id)) return;
  try {
    const binding = await derivePrivacyGrantBinding(env, old.grant_id);
    const result = await env.HGHUB_BRIDGE.fetch("https://hghub.internal/v1/revoke", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(1500),
      headers: { "content-type":"application/json", "x-mytv-user":auth.user.id, "x-mytv-private-binding":binding },
      body: JSON.stringify({space:"private"}),
    });
    await result.body?.cancel();
  } catch { /* Retired grants cannot be used again. Idle eviction reclaims the runtime. */ }
}

/**
 * 受限内容授权校验。
 *
 * 无有效 grant、已过期、用户不符或 PIN 版本不符统一返回 403。传入
 * expectedId 时与最新活动 grant 做时间安全比较，不匹配返回 403 且不续期：
 * 默认比较原始 grantId（路由/管理动作）；`{ binding: true }` 时把数据库中的
 * 当前 grantId 用服务端 secret 派生为不可逆绑定值再比较（播放代理使用），
 * 因而 token 中的 pg 永远不会泄露原始 grantId。
 * 有效授权会用当前时间 touch：last_seen_at 更新，expires_at 取“空闲到期”
 * 与登录 session 到期中的较早者，然后返回当前 grantId 供播放 token 绑定。
 */
export async function requirePrivateGrant(
  env: Env,
  auth: AuthContext,
  expectedId?: string,
  options: { binding?: boolean } = {},
): Promise<string> {
  const now = Date.now();
  const sessionExpiresAt = Number(auth.session.expires_at);

  if (!Number.isFinite(sessionExpiresAt) || sessionExpiresAt <= now) {
    await revokeInvalidPrivacyGrant(env, auth, now);
    throw new HttpError(403, "privacy_locked", "隐私内容已锁定，请输入 PIN 解锁");
  }

  const row = await env.DB.prepare(
    `SELECT g.grant_id, g.pin_version, g.expires_at, s.idle_minutes
       FROM privacy_grants g
       JOIN privacy_settings s ON s.id = 1
      WHERE g.session_hash = ?
        AND g.user_id = ?
        AND g.pin_version = s.pin_version
        AND g.expires_at > ?
        AND ? < ?
      LIMIT 1`,
  )
    .bind(auth.sessionHash, auth.user.id, now, now, sessionExpiresAt)
    .first<{
      grant_id: string;
      pin_version: number;
      expires_at: number;
      idle_minutes: number;
    }>();

  if (!row || !isValidPrivacyGrantId(row.grant_id)) {
    await revokeInvalidPrivacyGrant(env, auth, now);
    throw new HttpError(403, "privacy_locked", "隐私内容已锁定，请输入 PIN 解锁");
  }

  if (expectedId !== undefined) {
    const stale = () =>
      new HttpError(403, "privacy_grant_stale", "隐私授权已失效，请重新输入 PIN 解锁");
    if (options.binding === true) {
      if (!isPrivacyGrantBinding(expectedId)) throw stale();
      const derived = await derivePrivacyGrantBinding(env, row.grant_id);
      if (!(await timingSafeEqualText(expectedId, derived))) throw stale();
    } else {
      if (!isValidPrivacyGrantId(expectedId)) throw stale();
      if (!(await timingSafeEqualText(expectedId, row.grant_id))) throw stale();
    }
  }

  const idleMinutes = normalizePrivacyIdleMinutes(row.idle_minutes);
  const expiresAt = computePrivacyExpiry(now, idleMinutes, sessionExpiresAt);
  if (expiresAt <= now) {
    await revokeInvalidPrivacyGrant(env, auth, now);
    throw new HttpError(403, "privacy_locked", "隐私内容已锁定，请输入 PIN 解锁");
  }

  // 条件 UPDATE 同时完成 touch 与并发保护：若期间已 lock、重解锁或 setup，
  // grant_id / pin_version / expires_at 条件会让本次更新失败并返回 403。
  const touched = await env.DB.prepare(
    `UPDATE privacy_grants
        SET last_seen_at = ?, expires_at = ?
      WHERE session_hash = ?
        AND user_id = ?
        AND grant_id = ?
        AND pin_version = ?
        AND expires_at > ?
        AND ? < ?
        AND EXISTS (
          SELECT 1
            FROM privacy_settings s
           WHERE s.id = 1
             AND s.pin_version = privacy_grants.pin_version
        )`,
  )
    .bind(
      now,
      expiresAt,
      auth.sessionHash,
      auth.user.id,
      row.grant_id,
      Number(row.pin_version),
      now,
      now,
      sessionExpiresAt,
    )
    .run();

  if (Number(touched.meta?.changes ?? 0) === 0) {
    throw new HttpError(403, "privacy_grant_stale", "隐私授权已失效，请重新输入 PIN 解锁");
  }

  return row.grant_id;
}
