import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import type { AuthContext, Role, SessionRecord, UserRecord } from "../../src/worker/types";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { HttpError } from "../../src/worker/lib/http";
import { hashPassword } from "../../src/worker/lib/password";
import {
  ALLOWED_IDLE_MINUTES,
  PIN_LOCK_MS,
  PIN_MAX_FAILURES,
  PIN_WINDOW_MS,
  PRIVACY_PATH,
  privacyRoutes,
} from "../../src/worker/routes/privacy";
import { hashPin, requirePrivateGrant } from "../../src/worker/lib/privacy";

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

type CallOptions = {
  token?: string | null;
  csrf?: string | null;
  origin?: string;
};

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
  const privacyMigration = readFileSync("migrations/0009_privacy.sql", "utf8");
  db.exec(privacyMigration);
  db.exec(privacyMigration); // 每个用例都验证 migration 0009 可重复执行。
  env = { DB: new SqliteD1(db) as unknown as D1Database } as unknown as Env;

  insertUser("admin", "admin", passwordHash);
  insertUser("member", "user", passwordHash);
  insertUser("other", "user", passwordHash);
  await addSession("admin", "admin-token", "csrf-admin");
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

function seedPrivacy(hash = pinHash, idleMinutes = 15, pinVersion = 1): void {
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

function makeRequest(
  method: "GET" | "POST" | "PUT",
  body?: unknown,
  options: CallOptions = {},
): Request {
  const headers: Record<string, string> = {};
  if (options.token !== null) {
    headers.cookie = `mytv_session=${options.token ?? "admin-token"}`;
  }
  if (method !== "GET" && options.csrf !== null) {
    headers["x-csrf-token"] = options.csrf ?? "csrf-admin";
  }
  if (options.origin) headers.origin = options.origin;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://mytv.test${PRIVACY_PATH}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function call(
  method: "GET" | "POST" | "PUT",
  body?: unknown,
  options?: CallOptions,
): Promise<Response> {
  const response = await privacyRoutes(makeRequest(method, body, options), env, PRIVACY_PATH);
  if (!response) throw new Error("privacy route unexpectedly returned null");
  return response;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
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

describe("privacy 路由边界与统一响应契约", () => {
  it("未知路径返回 null，未登录拒绝，错误方法 405", async () => {
    await expect(privacyRoutes(makeRequest("GET"), env, "/api/other")).resolves.toBeNull();
    await expectHttpError(call("GET", undefined, { token: null }), 401, "unauthorized");
    await expectHttpError(call("PUT"), 405, "method_not_allowed");
  });

  it("所有 POST 动作在读取/写入之前强制校验 CSRF 与同源", async () => {
    const bodies = [
      { action: "setup", password: PASSWORD, pin: PIN, idleMinutes: 15 },
      { action: "unlock", pin: PIN },
      { action: "lock" },
      { action: "touch" },
    ];
    for (const body of bodies) {
      await expectHttpError(call("POST", body, { csrf: null }), 403, "csrf_failed");
    }
    await expectHttpError(
      call("POST", bodies[0], { origin: "https://evil.example" }),
      403,
      "bad_origin",
    );
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_settings").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_grants").get()).toEqual({ count: 0 });
  });

  it("未配置时 GET 返回 null 到期时间；lock/touch 幂等，unlock 明确 409", async () => {
    await addSession("member", "member-token", "csrf-member");
    const response = await call("GET", undefined, { token: "member-token" });
    expect(response.status).toBe(200);
    expect(await readJson(response)).toEqual({
      configured: false,
      unlocked: false,
      expiresAt: null,
      idleMinutes: 15,
    });

    for (const action of ["lock", "touch"]) {
      const result = await call("POST", { action }, {
        token: "member-token",
        csrf: "csrf-member",
      });
      expect(await readJson(result)).toEqual({
        configured: false,
        unlocked: false,
        expiresAt: null,
        idleMinutes: 15,
      });
    }
    await expectHttpError(
      call("POST", { action: "unlock", pin: PIN }, {
        token: "member-token",
        csrf: "csrf-member",
      }),
      409,
      "privacy_not_configured",
    );
  });

  it("非法动作、非对象请求与非法 JSON 返回清晰 400", async () => {
    await expectHttpError(call("POST", { action: "unknown" }), 400, "invalid_action");
    await expectHttpError(call("POST", []), 400, "invalid_request");

    const malformed = new Request(`https://mytv.test${PRIVACY_PATH}`, {
      method: "POST",
      headers: {
        cookie: "mytv_session=admin-token",
        "x-csrf-token": "csrf-admin",
        "content-type": "application/json",
      },
      body: "{bad",
    });
    await expectHttpError(privacyRoutes(malformed, env, PRIVACY_PATH), 400, "invalid_json");
  });
});

describe("setup 权限、登录密码、PIN 策略与空闲时长", () => {
  beforeEach(async () => {
    await addSession("member", "member-token", "csrf-member");
  });

  it("仅管理员可 setup，非管理员即使知道密码也 403", async () => {
    await expectHttpError(
      call("POST", { action: "setup", password: PASSWORD, pin: PIN, idleMinutes: 15 }, {
        token: "member-token",
        csrf: "csrf-member",
      }),
      403,
      "forbidden",
    );
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_settings").get()).toEqual({ count: 0 });
  });

  it("setup 必须重新校验当前管理员登录密码，失败不写入", async () => {
    await expectHttpError(
      call("POST", { action: "setup", pin: PIN, idleMinutes: 15 }),
      400,
      "invalid_request",
    );
    await expectHttpError(
      call("POST", {
        action: "setup",
        password: "incorrect-password-value",
        pin: PIN,
        idleMinutes: 15,
      }),
      403,
      "invalid_password",
    );
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_settings").get()).toEqual({ count: 0 });
  });

  it.each([
    482917,
    "48291",
    "4829177",
    "48291a",
    "１２３４５６",
    " 482917",
    null,
  ])("setup 拒绝非六位 ASCII 数字 PIN：%j", async (pin) => {
    await expectHttpError(
      call("POST", { action: "setup", password: PASSWORD, pin, idleMinutes: 15 }),
      400,
      "invalid_pin",
    );
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_settings").get()).toEqual({ count: 0 });
  });

  it.each(["000000", "123456", "654321", "121212", "123123", "112233", "147258", "482284"])(
    "setup 拒绝弱 PIN：%s",
    async (pin) => {
      await expectHttpError(
        call("POST", { action: "setup", password: PASSWORD, pin, idleMinutes: 15 }),
        400,
        "weak_pin",
      );
      expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_settings").get()).toEqual({ count: 0 });
    },
  );

  it.each([10, 0, 7, 60.5, "15", null])("setup 拒绝非法 idleMinutes：%j", async (idleMinutes) => {
    await expectHttpError(
      call("POST", { action: "setup", password: PASSWORD, pin: PIN, idleMinutes }),
      400,
      "invalid_idle_minutes",
    );
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_settings").get()).toEqual({ count: 0 });
  });

  it.each(ALLOWED_IDLE_MINUTES)("setup 支持 idleMinutes=%i，并只存 PBKDF2 哈希", async (idleMinutes) => {
    const response = await call("POST", {
      action: "setup",
      password: PASSWORD,
      pin: PIN,
      idleMinutes,
    });
    expect(response.status).toBe(200);
    const output = await readJson(response);
    expect(output).toEqual({
      configured: true,
      unlocked: false,
      expiresAt: null,
      idleMinutes,
    });
    expect(JSON.stringify(output)).not.toContain(PIN);
    expect(JSON.stringify(output)).not.toMatch(/pin_hash|grant_id|pbkdf2/);

    const row = db.prepare(
      "SELECT pin_hash, idle_minutes, pin_version, updated_by, updated_at FROM privacy_settings WHERE id = 1",
    ).get() as {
      pin_hash: string;
      idle_minutes: number;
      pin_version: number;
      updated_by: string;
      updated_at: number;
    };
    expect(row.pin_hash.startsWith("pbkdf2_sha256$100000$")).toBe(true);
    expect(row.pin_hash).not.toBe(PIN);
    expect(row).toMatchObject({
      idle_minutes: idleMinutes,
      pin_version: 1,
      updated_by: "admin",
      updated_at: now,
    });
  });

  it("setup 未传 idleMinutes 时默认 15；重设 PIN 递增版本并撤销所有 grant", async () => {
    await call("POST", { action: "setup", password: PASSWORD, pin: PIN });
    await call("POST", { action: "unlock", pin: PIN }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    await call("POST", { action: "unlock", pin: PIN });
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_grants").get()).toEqual({ count: 2 });

    const reset = await call("POST", {
      action: "setup",
      password: PASSWORD,
      pin: SECOND_PIN,
      idleMinutes: 30,
    });
    expect(await readJson(reset)).toEqual({
      configured: true,
      unlocked: false,
      expiresAt: null,
      idleMinutes: 30,
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_grants").get()).toEqual({ count: 0 });
    expect(
      db.prepare("SELECT pin_version FROM privacy_settings WHERE id = 1").get(),
    ).toEqual({ pin_version: 2 });

    await expectHttpError(
      call("POST", { action: "unlock", pin: PIN }, {
        token: "member-token",
        csrf: "csrf-member",
      }),
      401,
      "invalid_pin",
    );
    const unlocked = await call("POST", { action: "unlock", pin: SECOND_PIN }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    expect(await readJson(unlocked)).toEqual({
      configured: true,
      unlocked: true,
      expiresAt: now + 30 * 60 * 1000,
      idleMinutes: 30,
    });
  });

  it("错误登录密码重设不会改变已配置 PIN 或撤销现有 grant", async () => {
    seedPrivacy(pinHash, 15, 1);
    await call("POST", { action: "unlock", pin: PIN });
    const before = db.prepare("SELECT pin_hash, pin_version FROM privacy_settings WHERE id = 1").get();
    const grantBefore = db.prepare("SELECT grant_id FROM privacy_grants").get();

    await expectHttpError(
      call("POST", {
        action: "setup",
        password: "incorrect-password-value",
        pin: SECOND_PIN,
        idleMinutes: 60,
      }),
      403,
      "invalid_password",
    );
    expect(db.prepare("SELECT pin_hash, pin_version FROM privacy_settings WHERE id = 1").get())
      .toEqual(before);
    expect(db.prepare("SELECT grant_id FROM privacy_grants").get()).toEqual(grantBefore);
  });
});

describe("unlock 会话绑定与账号级持久化限速", () => {
  beforeEach(async () => {
    await addSession("member", "member-token", "csrf-member");
    await addSession("member", "member-second-token", "csrf-second");
    await addSession("other", "other-token", "csrf-other");
    seedPrivacy(pinHash, 15, 1);
  });

  it("任意已登录账号可解锁，响应不暴露 grantId；授权只对当前会话有效", async () => {
    const response = await call("POST", { action: "unlock", pin: PIN }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    expect(response.status).toBe(200);
    const output = await readJson(response);
    expect(output).toEqual({
      configured: true,
      unlocked: true,
      expiresAt: now + 15 * 60 * 1000,
      idleMinutes: 15,
    });
    expect(JSON.stringify(output)).not.toMatch(/grant_id|pin_hash|pbkdf2/);
    expect(JSON.stringify(output)).not.toContain(PIN);

    const authA = await authFor("member", "member-token", "csrf-member");
    const authB = await authFor("member", "member-second-token", "csrf-second");
    const grantA = await requirePrivateGrant(env, authA);
    await expectHttpError(requirePrivateGrant(env, authB), 403, "privacy_locked");

    await call("POST", { action: "unlock", pin: PIN }, {
      token: "member-second-token",
      csrf: "csrf-second",
    });
    const grantB = await requirePrivateGrant(env, authB);
    expect(grantB).not.toBe(grantA);
    await expectHttpError(requirePrivateGrant(env, authA, grantB), 403, "privacy_grant_stale");
  });

  it("连续错误 PIN 按账号锁定：跨会话共享 429/Retry-After，其他账号不受影响", async () => {
    for (let attempt = 0; attempt < PIN_MAX_FAILURES; attempt += 1) {
      await expectHttpError(
        call("POST", { action: "unlock", pin: "908172" }, {
          token: "member-token",
          csrf: "csrf-member",
        }),
        401,
        "invalid_pin",
      );
    }

    expect(
      db.prepare(
        "SELECT attempts, locked_until FROM privacy_attempts WHERE user_id = 'member'",
      ).get(),
    ).toEqual({
      attempts: PIN_MAX_FAILURES,
      locked_until: now + PIN_LOCK_MS,
    });

    const locked = await call("POST", { action: "unlock", pin: PIN }, {
      token: "member-second-token",
      csrf: "csrf-second",
    });
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toBe(String(PIN_LOCK_MS / 1000));
    const lockedBody = await readJson(locked);
    expect(lockedBody).toMatchObject({
      error: {
        code: "too_many_attempts",
        details: {
          retryAfter: PIN_LOCK_MS / 1000,
          lockedUntil: now + PIN_LOCK_MS,
        },
      },
    });
    expect(JSON.stringify(lockedBody)).not.toContain(PIN);

    const other = await call("POST", { action: "unlock", pin: PIN }, {
      token: "other-token",
      csrf: "csrf-other",
    });
    expect(other.status).toBe(200);

    now += 60_000;
    const stillLocked = await call("POST", { action: "unlock", pin: PIN }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    expect(stillLocked.status).toBe(429);
    expect(stillLocked.headers.get("retry-after")).toBe("540");

    now += PIN_LOCK_MS - 60_000;
    const recovered = await call("POST", { action: "unlock", pin: PIN }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    expect(recovered.status).toBe(200);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM privacy_attempts WHERE user_id = 'member'").get(),
    ).toEqual({ count: 0 });
  });

  it("未达到阈值的失败窗口过期后重新计数，不会误锁正确 PIN", async () => {
    for (let attempt = 0; attempt < PIN_MAX_FAILURES - 2; attempt += 1) {
      await expectHttpError(
        call("POST", { action: "unlock", pin: "908172" }, {
          token: "member-token",
          csrf: "csrf-member",
        }),
        401,
      );
    }
    now += PIN_WINDOW_MS + 1;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expectHttpError(
        call("POST", { action: "unlock", pin: "908172" }, {
          token: "member-token",
          csrf: "csrf-member",
        }),
        401,
      );
    }
    const unlocked = await call("POST", { action: "unlock", pin: PIN }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    expect(unlocked.status).toBe(200);
  });
});

describe("lock、重解锁、touch 与授权过期自动撤销", () => {
  beforeEach(async () => {
    await addSession("member", "member-token", "csrf-member");
  });

  it("lock 撤销当前 grant；重解锁生成新 grantId，旧 expectedId 立即失效", async () => {
    seedPrivacy(pinHash, 15, 1);
    const auth = await authFor("member", "member-token", "csrf-member");
    await call("POST", { action: "unlock", pin: PIN }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    const firstGrant = await requirePrivateGrant(env, auth);

    const locked = await call("POST", { action: "lock" }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    expect(await readJson(locked)).toEqual({
      configured: true,
      unlocked: false,
      expiresAt: null,
      idleMinutes: 15,
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_grants").get()).toEqual({ count: 0 });
    await expectHttpError(requirePrivateGrant(env, auth, firstGrant), 403, "privacy_locked");

    await call("POST", { action: "unlock", pin: PIN }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    const secondGrant = await requirePrivateGrant(env, auth);
    expect(secondGrant).not.toBe(firstGrant);
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_grants").get()).toEqual({ count: 1 });
    await expectHttpError(requirePrivateGrant(env, auth, firstGrant), 403, "privacy_grant_stale");
    await expect(requirePrivateGrant(env, auth, secondGrant)).resolves.toBe(secondGrant);
  });

  it("同一会话再次 unlock 原子替换旧 grantId，不会留下第二个活动 grant", async () => {
    seedPrivacy(pinHash, 15, 1);
    const auth = await authFor("member", "member-token", "csrf-member");
    await call("POST", { action: "unlock", pin: PIN }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    const firstGrant = await requirePrivateGrant(env, auth);

    const second = await call("POST", { action: "unlock", pin: PIN }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    expect(second.status).toBe(200);
    const secondGrant = await requirePrivateGrant(env, auth);
    expect(secondGrant).not.toBe(firstGrant);
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_grants").get()).toEqual({ count: 1 });
    await expectHttpError(requirePrivateGrant(env, auth, firstGrant), 403, "privacy_grant_stale");
  });

  it("touch 仅延长有效 grant 的空闲到期；过期后自动删除并返回 locked/null", async () => {
    seedPrivacy(pinHash, 5, 1);
    const initial = await call("POST", { action: "unlock", pin: PIN }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    expect(await readJson(initial)).toEqual({
      configured: true,
      unlocked: true,
      expiresAt: now + 5 * 60 * 1000,
      idleMinutes: 5,
    });

    now += 4 * 60 * 1000;
    const touched = await call("POST", { action: "touch" }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    expect(await readJson(touched)).toEqual({
      configured: true,
      unlocked: true,
      expiresAt: now + 5 * 60 * 1000,
      idleMinutes: 5,
    });
    expect(
      db.prepare(
        "SELECT last_seen_at, expires_at FROM privacy_grants WHERE session_hash = (SELECT token_hash FROM sessions WHERE user_id = 'member')",
      ).get(),
    ).toEqual({
      last_seen_at: now,
      expires_at: now + 5 * 60 * 1000,
    });

    now += 5 * 60 * 1000;
    const expiredState = await call("GET", undefined, { token: "member-token" });
    expect(await readJson(expiredState)).toEqual({
      configured: true,
      unlocked: false,
      expiresAt: null,
      idleMinutes: 5,
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_grants").get()).toEqual({ count: 0 });

    const touchAfterExpiry = await call("POST", { action: "touch" }, {
      token: "member-token",
      csrf: "csrf-member",
    });
    expect(await readJson(touchAfterExpiry)).toEqual({
      configured: true,
      unlocked: false,
      expiresAt: null,
      idleMinutes: 5,
    });
  });

  it("unlock 与 touch 的 expiresAt 都不超过当前登录 session 到期时间", async () => {
    await addSession("member", "short-token", "csrf-short", now + 2 * 60 * 1000);
    seedPrivacy(pinHash, 15, 1);
    const unlocked = await call("POST", { action: "unlock", pin: PIN }, {
      token: "short-token",
      csrf: "csrf-short",
    });
    expect(await readJson(unlocked)).toEqual({
      configured: true,
      unlocked: true,
      expiresAt: now + 2 * 60 * 1000,
      idleMinutes: 15,
    });

    now += 60_000;
    const touched = await call("POST", { action: "touch" }, {
      token: "short-token",
      csrf: "csrf-short",
    });
    expect(await readJson(touched)).toEqual({
      configured: true,
      unlocked: true,
      expiresAt: now + 60_000,
      idleMinutes: 15,
    });
  });
});

describe("migration 0009 数据库约束", () => {
  it("migration 可重复执行，并强制全局单配置、合法 idle 值与会话唯一 grant", async () => {
    const migration = readFileSync("migrations/0009_privacy.sql", "utf8");
    expect(() => db.exec(migration)).not.toThrow();

    seedPrivacy(pinHash, 15, 1);
    expect(() =>
      db.prepare(
        `INSERT INTO privacy_settings
           (id, pin_hash, idle_minutes, pin_version, updated_at)
         VALUES (2, 'pbkdf2_sha256$100000$salt$hash', 15, 1, 0)`,
      ).run(),
    ).toThrow(/CHECK constraint failed/i);

    expect(() =>
      db.prepare("UPDATE privacy_settings SET idle_minutes = 10 WHERE id = 1").run(),
    ).toThrow(/CHECK constraint failed/i);

    await addSession("member", "member-token", "csrf-member");
    const sessionHash = await sha256Hex("member-token");
    db.prepare(
      `INSERT INTO privacy_grants
         (session_hash, user_id, grant_id, pin_version, created_at, last_seen_at, expires_at)
       VALUES (?, 'member', 'grant-id-000000000001', 1, ?, ?, ?)`,
    ).run(sessionHash, now, now, now + 60_000);

    expect(() =>
      db.prepare(
        `INSERT INTO privacy_grants
           (session_hash, user_id, grant_id, pin_version, created_at, last_seen_at, expires_at)
         VALUES (?, 'member', 'grant-id-000000000002', 1, ?, ?, ?)`,
      ).run(sessionHash, now, now, now + 60_000),
    ).toThrow(/UNIQUE constraint failed/i);
    expect(db.prepare("SELECT COUNT(*) AS count FROM privacy_grants").get()).toEqual({ count: 1 });
  });
});
