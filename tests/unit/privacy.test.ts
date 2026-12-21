import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import type { AuthContext, Role, SessionRecord, UserRecord } from "../../src/worker/types";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { hashPassword } from "../../src/worker/lib/password";
import { HttpError } from "../../src/worker/lib/http";
import {
  computePrivacyExpiry,
  createGrantId,
  createPrivacyGrantId,
  hashPin,
  isWeakPrivacyPin,
  isValidPrivacyGrantId,
  isValidPrivacyPin,
  remainingPrivacyMs,
  requirePrivateGrant,
  verifyPin,
} from "../../src/worker/lib/privacy";

const PASSWORD = "correct horse battery staple";
const PIN = "482917";
const SECOND_PIN = "739204";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

class SqliteD1 {
  constructor(readonly database: DatabaseSync) {}

  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => {
        args = values;
        return statement;
      },
      first: async <T>(column?: string): Promise<T | null> => {
        const row = this.database.prepare(sql).get(...(args as never[])) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        return (column ? row[column] : row) as T;
      },
      all: async <T>() => ({
        results: this.database.prepare(sql).all(...(args as never[])) as T[],
        success: true,
        meta: { changes: 0 },
      }),
      run: async () => {
        const result = this.database.prepare(sql).run(...(args as never[]));
        return {
          success: true,
          results: [],
          meta: {
            changes: Number(result.changes),
            last_row_id: Number(result.lastInsertRowid),
          },
        };
      },
    };
    return statement;
  }
}

let db: DatabaseSync;
let env: Env;
let now: number;
let passwordHash: string;
let pinHash: string;
let nowSpy: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
  pinHash = await hashPin(PIN);
});

beforeEach(async () => {
  now = Date.UTC(2026, 11, 21, 0, 0, 0);
  nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  db.exec(readFileSync("migrations/0008_vod_sources.sql", "utf8"));
  db.exec(readFileSync("migrations/0009_privacy.sql", "utf8"));
  env = { DB: new SqliteD1(db) as unknown as D1Database } as unknown as Env;

  insertUser("admin", "admin", passwordHash);
  insertUser("member", "user", passwordHash);
  insertUser("other", "user", passwordHash);
  await addSession("member", "member-token", "csrf-member");
});

afterEach(() => {
  nowSpy.mockRestore();
  db.close();
});

function insertUser(id: string, role: Role, hash: string): void {
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, 0, 0)`,
  ).run(id, `user_${id}`, hash, role);
}

async function addSession(
  userId: string,
  token: string,
  csrf: string,
  expiresAt = now + SESSION_TTL_MS,
): Promise<string> {
  const hash = await sha256Hex(token);
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(hash, userId, csrf, now - 1000, expiresAt);
  return hash;
}

function seedPrivacy(
  hash = pinHash,
  idleMinutes = 15,
  pinVersion = 1,
): void {
  db.prepare(
    `INSERT INTO privacy_settings
       (id, pin_hash, idle_minutes, pin_version, updated_by, updated_at)
     VALUES (1, ?, ?, ?, 'admin', ?)
     ON CONFLICT(id) DO UPDATE SET
       pin_hash = excluded.pin_hash,
       idle_minutes = excluded.idle_minutes,
       pin_version = excluded.pin_version,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  ).run(hash, idleMinutes, pinVersion, now);
}

async function authFor(
  userId: string,
  token: string,
  csrf: string,
  expiresAt = now + SESSION_TTL_MS,
): Promise<AuthContext> {
  const sessionHash = await sha256Hex(token);
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as unknown as UserRecord;
  const session: SessionRecord = {
    token_hash: sessionHash,
    user_id: userId,
    csrf_token: csrf,
    created_at: now - 1000,
    expires_at: expiresAt,
    user_agent: null,
    ip: null,
  };
  return { user, session, sessionHash };
}

function insertGrant(options: {
  sessionHash: string;
  userId?: string;
  grantId?: string;
  pinVersion?: number;
  createdAt?: number;
  lastSeenAt?: number;
  expiresAt?: number;
}): string {
  const grantId = options.grantId ?? createPrivacyGrantId();
  db.prepare(
    `INSERT INTO privacy_grants
       (session_hash, user_id, grant_id, pin_version, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    options.sessionHash,
    options.userId ?? "member",
    grantId,
    options.pinVersion ?? 1,
    options.createdAt ?? now,
    options.lastSeenAt ?? now,
    options.expiresAt ?? now + 5 * 60 * 1000,
  );
  return grantId;
}

async function expectHttpError(
  promise: Promise<unknown>,
  status: number,
  code?: string,
): Promise<HttpError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HttpError);
  const httpError = caught as HttpError;
  expect(httpError.status).toBe(status);
  if (code) expect(httpError.code).toBe(code);
  return httpError;
}

describe("隐私纯 helper", () => {
  it("PIN 仅接受六位 ASCII 数字，并拒绝重复、连续、回文和常见弱口令", () => {
    expect(isValidPrivacyPin(PIN)).toBe(true);
    expect(isValidPrivacyPin(482917)).toBe(false);
    for (const invalid of ["48291", "4829177", "48291a", "１２３４５６", " 482917"]) {
      expect(isValidPrivacyPin(invalid)).toBe(false);
      expect(isWeakPrivacyPin(invalid)).toBe(true);
    }

    for (const weak of [
      "000000",
      "111111",
      "121212",
      "123456",
      "654321",
      "789012",
      "123123",
      "112233",
      "482284",
      "147258",
      "520131",
    ]) {
      expect(isValidPrivacyPin(weak)).toBe(true);
      expect(isWeakPrivacyPin(weak), weak).toBe(true);
    }

    expect(isWeakPrivacyPin(PIN)).toBe(false);
    expect(isWeakPrivacyPin(SECOND_PIN)).toBe(false);
    expect(isWeakPrivacyPin("908172")).toBe(false);
  });

  it("使用 PBKDF2-SHA256 随机盐哈希 PIN，正确/错误/损坏哈希均按预期校验", async () => {
    const first = await hashPin(PIN);
    const second = await hashPin(PIN);

    expect(first).not.toBe(second);
    expect(first).toMatch(/^pbkdf2_sha256\$100000\$[A-Za-z0-9_-]{20,}\$[A-Za-z0-9_-]{40,}$/);
    expect(first).not.toBe(PIN);
    expect(await verifyPin(PIN, first)).toBe(true);
    expect(await verifyPin(SECOND_PIN, first)).toBe(false);
    expect(await verifyPin("12345", first)).toBe(false);
    expect(await verifyPin(PIN, "pbkdf2_sha256$bad$hash")).toBe(false);
    await expect(hashPin("12345")).rejects.toThrow(TypeError);
  });

  it("剩余时间与到期上限 helper 正确处理边界", () => {
    expect(remainingPrivacyMs(now + 60_000, now)).toBe(60_000);
    expect(remainingPrivacyMs(now, now)).toBe(0);
    expect(remainingPrivacyMs(now - 1, now)).toBe(0);
    expect(remainingPrivacyMs(null, now)).toBe(0);
    expect(remainingPrivacyMs(Number.NaN, now)).toBe(0);

    expect(computePrivacyExpiry(now, 5, now + 10 * 60_000)).toBe(now + 5 * 60_000);
    expect(computePrivacyExpiry(now, 30, now + 2 * 60_000)).toBe(now + 2 * 60_000);
    expect(computePrivacyExpiry(now, 15, now)).toBe(now);
  });

  it("grantId 为不可预测的 256 位随机值，且提供可测试校验 helper", () => {
    const first = createPrivacyGrantId();
    const second = createPrivacyGrantId();

    expect(first).not.toBe(second);
    expect(first).toHaveLength(43);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(isValidPrivacyGrantId(first)).toBe(true);
    expect(isValidPrivacyGrantId("short")).toBe(false);
    expect(isValidPrivacyGrantId(`${first}!`)).toBe(false);
    expect(createGrantId).toBe(createPrivacyGrantId);
  });
});

describe("requirePrivateGrant", () => {
  it("无配置、无 grant 或非法 grantId 一律 403", async () => {
    const auth = await authFor("member", "member-token", "csrf-member");
    await expectHttpError(requirePrivateGrant(env, auth), 403, "privacy_locked");

    seedPrivacy();
    await expectHttpError(requirePrivateGrant(env, auth), 403, "privacy_locked");

    insertGrant({ sessionHash: auth.sessionHash, grantId: "invalid grant id with spaces" });
    await expectHttpError(requirePrivateGrant(env, auth), 403, "privacy_locked");
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_grants").get()).toEqual({ count: 0 });
  });

  it("有效 grant touch 后返回当前 grantId，并延长到空闲到期与 session 到期的较早者", async () => {
    seedPrivacy(pinHash, 5, 1);
    const auth = await authFor("member", "member-token", "csrf-member");
    const grantId = insertGrant({
      sessionHash: auth.sessionHash,
      expiresAt: now + 5 * 60 * 1000,
    });

    now += 2 * 60 * 1000;
    await expect(requirePrivateGrant(env, auth, grantId)).resolves.toBe(grantId);
    expect(
      db.prepare(
        "SELECT grant_id, last_seen_at, expires_at FROM privacy_grants WHERE session_hash = ?",
      ).get(auth.sessionHash),
    ).toEqual({
      grant_id: grantId,
      last_seen_at: now,
      expires_at: now + 5 * 60 * 1000,
    });

    // 不传 expectedId 也会校验并 touch 最新有效 grant。
    await expect(requirePrivateGrant(env, auth)).resolves.toBe(grantId);
  });

  it("expectedId 不匹配最新活动 grant 返回 403 且不 touch", async () => {
    seedPrivacy();
    const auth = await authFor("member", "member-token", "csrf-member");
    const grantId = insertGrant({ sessionHash: auth.sessionHash });
    const before = db.prepare(
      "SELECT last_seen_at, expires_at FROM privacy_grants WHERE session_hash = ?",
    ).get(auth.sessionHash);

    now += 30_000;
    await expectHttpError(
      requirePrivateGrant(env, auth, "wrong-grant-id-000000000001"),
      403,
      "privacy_grant_stale",
    );
    expect(
      db.prepare(
        "SELECT last_seen_at, expires_at FROM privacy_grants WHERE session_hash = ?",
      ).get(auth.sessionHash),
    ).toEqual(before);
    await expect(requirePrivateGrant(env, auth, grantId)).resolves.toBe(grantId);
  });

  it("过期、用户不符、PIN 版本过旧与 session 过期的 grant 均 403 并自动撤销", async () => {
    const auth = await authFor("member", "member-token", "csrf-member");

    seedPrivacy();
    insertGrant({ sessionHash: auth.sessionHash, expiresAt: now });
    await expectHttpError(requirePrivateGrant(env, auth), 403, "privacy_locked");
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_grants").get()).toEqual({ count: 0 });

    insertGrant({ sessionHash: auth.sessionHash, userId: "other" });
    await expectHttpError(requirePrivateGrant(env, auth), 403, "privacy_locked");
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_grants").get()).toEqual({ count: 0 });

    seedPrivacy(pinHash, 15, 2);
    insertGrant({ sessionHash: auth.sessionHash, pinVersion: 1 });
    await expectHttpError(requirePrivateGrant(env, auth), 403, "privacy_locked");
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_grants").get()).toEqual({ count: 0 });

    seedPrivacy(pinHash, 15, 1);
    const shortAuth = await authFor("member", "member-token", "csrf-member", now + 2 * 60 * 1000);
    insertGrant({ sessionHash: shortAuth.sessionHash, expiresAt: now + 15 * 60 * 1000 });
    await expect(requirePrivateGrant(env, shortAuth)).resolves.toEqual(expect.any(String));
    expect(
      db.prepare("SELECT expires_at FROM privacy_grants WHERE session_hash = ?").get(
        shortAuth.sessionHash,
      ),
    ).toEqual({ expires_at: now + 2 * 60 * 1000 });

    now += 2 * 60 * 1000;
    await expectHttpError(requirePrivateGrant(env, shortAuth), 403, "privacy_locked");
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_grants").get()).toEqual({ count: 0 });
  });

  it("lock 后旧 expectedId 失效；重新签发新 grant 后仅最新 grantId 可通过", async () => {
    seedPrivacy();
    const auth = await authFor("member", "member-token", "csrf-member");
    const first = insertGrant({ sessionHash: auth.sessionHash });
    await expect(requirePrivateGrant(env, auth, first)).resolves.toBe(first);

    db.prepare("DELETE FROM privacy_grants WHERE session_hash = ?").run(auth.sessionHash);
    await expectHttpError(requirePrivateGrant(env, auth, first), 403, "privacy_locked");

    const second = createPrivacyGrantId();
    insertGrant({ sessionHash: auth.sessionHash, grantId: second });
    await expectHttpError(requirePrivateGrant(env, auth, first), 403, "privacy_grant_stale");
    await expect(requirePrivateGrant(env, auth, second)).resolves.toBe(second);
  });
});
