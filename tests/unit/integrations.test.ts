import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { adminIntegrationsRoutes } from "../../src/worker/routes/admin-integrations";
import { handleError } from "../../src/worker/lib/http";
import { sha256Hex, base64UrlToBytes, bytesToBase64Url } from "../../src/worker/lib/crypto";
import {
  CONFIG_SECRET_MIN_LENGTH,
  INTEGRATION_SECRET_DOMAIN,
  decryptIntegrationSecret,
  encryptIntegrationSecret,
  getConfigSecret,
} from "../../src/worker/lib/integration-secrets";
import {
  AI_ACTIVE_SETTING,
  TMDB_API_KEY_SETTING,
  TMDB_TOKEN_SETTING,
  chatUrlFromBaseUrl,
  getIntegrationsStatus,
  normalizeAiBaseUrl,
  parseProviderPatch,
  parseTmdbPatch,
  resolveAiConfig,
  resolveTmdbCredentials,
} from "../../src/worker/lib/integrations";
import {
  AI_ENDPOINT,
  callDeepSeekChat,
  type AiChatMessage,
  type AiFetch,
} from "../../src/worker/lib/ai";
import { tmdbEnabled, clearTmdbCache } from "../../src/worker/lib/tmdb";
import { handleAiChat } from "../../src/worker/routes/ai";
import { vodPeopleRoutes } from "../../src/worker/routes/vod-people";
import { vodMetaRoutes } from "../../src/worker/routes/vod-meta";
import type { Env } from "../../src/worker/env";

/* ============================ D1 test harness ============================ */

/** 把 node:sqlite 包装成这批路由/解析器用到的 D1 接口子集。 */
class SqliteD1 {
  constructor(private readonly db: DatabaseSync) {}

  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => {
        args = values;
        return statement;
      },
      first: async <T>(): Promise<T | null> => {
        const row = this.db.prepare(sql).get(...(args as never[])) as
          | Record<string, unknown>
          | undefined;
        return (row ?? null) as T | null;
      },
      all: async <T>() => ({
        results: this.db.prepare(sql).all(...(args as never[])) as T[],
        success: true,
        meta: {},
      }),
      run: async () => {
        const result = this.db.prepare(sql).run(...(args as never[]));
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

const CONFIG_SECRET = "mytv-integration-test-secret-0123456789";
const OTHER_SECRET = "another-mytv-integration-secret-0123456789";
const ADMIN_ID = "admin-1";
const USER_ID = "user-1";
const ADMIN_TOKEN = "admin-tok";
const USER_TOKEN = "user-tok";
const ADMIN_CSRF = "admin-csrf";
const USER_CSRF = "user-csrf";

const FAKE_AI_KEY = "sk-fake-ai-key-never-echo-0123456789";
const FAKE_AI_KEY_2 = "sk-fake-ai-key-two-never-echo-0123456789";
const FAKE_TMDB_TOKEN = "fake-tmdb-v4-token-never-echo-0123456789";
const FAKE_TMDB_KEY = "fake-tmdb-v3-key-never-echo";
const FAKE_ENV_AI_KEY = "sk-fake-legacy-env-ai-key";
const FAKE_ENV_TMDB_TOKEN = "fake-legacy-env-tmdb-token";
const FAKE_ENV_TMDB_KEY = "fake-legacy-env-tmdb-key";

let db: DatabaseSync;
let env: Env;

function envWith(extra: Record<string, unknown> = {}): Env {
  return {
    DB: new SqliteD1(db) as unknown as D1Database,
    CONFIG_SECRET,
    ...extra,
  } as unknown as Env;
}

function addUser(id: string, username: string, role: "admin" | "user"): void {
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', ?, 0, 0, 0)`,
  ).run(id, username, role);
}

async function addSession(userId: string, token: string, csrf: string): Promise<void> {
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(await sha256Hex(token), userId, csrf, Date.now() - 1000, Date.now() + 600_000);
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const name of ["0001_init", "0002_sync", "0005_ai", "0007_integrations"]) {
    db.exec(readFileSync(resolve(process.cwd(), "migrations", `${name}.sql`), "utf8"));
  }
  addUser(ADMIN_ID, "admin", "admin");
  addUser(USER_ID, "user", "user");
  await addSession(ADMIN_ID, ADMIN_TOKEN, ADMIN_CSRF);
  await addSession(USER_ID, USER_TOKEN, USER_CSRF);
  env = envWith();
  clearTmdbCache();
});

afterEach(() => {
  db.close();
  clearTmdbCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/* ============================ admin HTTP helpers ============================ */

interface RequestOptions {
  method?: string;
  body?: unknown;
  raw?: string;
  token?: string | null;
  csrf?: string | null;
  origin?: string;
}

interface CallResult {
  status: number;
  body: any;
  text: string;
  response: Response;
}

function adminRequest(path: string, options: RequestOptions = {}): Request {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {};
  if (options.token !== null) headers.cookie = `mytv_session=${options.token ?? ADMIN_TOKEN}`;
  if (method !== "GET" && method !== "HEAD" && options.csrf !== null) {
    headers["x-csrf-token"] = options.csrf ?? ADMIN_CSRF;
  }
  if (options.origin !== undefined) headers.origin = options.origin;
  let body: string | undefined;
  if (options.raw !== undefined) {
    body = options.raw;
    headers["content-type"] = "application/json";
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers["content-type"] = "application/json";
  }
  return new Request("https://mytv.test" + path, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
}

async function callAdmin(
  target: Env,
  path: string,
  options: RequestOptions = {},
): Promise<CallResult | null> {
  const request = adminRequest(path, options);
  try {
    const response = await adminIntegrationsRoutes(request, target, path);
    if (!response) return null;
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, text, response };
  } catch (error) {
    const response = handleError(error);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, text, response };
  }
}

function api(path: string, options: RequestOptions = {}, target: Env = env): Promise<CallResult | null> {
  return callAdmin(target, path, options);
}

function createProvider(body: unknown, target: Env = env): Promise<CallResult | null> {
  return api("/api/admin/integrations/ai/providers", { method: "POST", body }, target);
}

function patchProvider(id: string, body: unknown, target: Env = env): Promise<CallResult | null> {
  return api(`/api/admin/integrations/ai/providers/${encodeURIComponent(id)}`, { method: "PATCH", body }, target);
}

function deleteProvider(id: string, target: Env = env): Promise<CallResult | null> {
  return api(`/api/admin/integrations/ai/providers/${encodeURIComponent(id)}`, { method: "DELETE" }, target);
}

function patchTmdb(body: unknown, target: Env = env): Promise<CallResult | null> {
  return api("/api/admin/integrations/tmdb", { method: "PATCH", body }, target);
}

function settingRow(key: string): { value: string; updated_by: string | null; updated_at: number } | undefined {
  return db.prepare("SELECT value, updated_by, updated_at FROM settings WHERE key = ?").get(key) as
    | { value: string; updated_by: string | null; updated_at: number }
    | undefined;
}

function providerRow(id: string): Record<string, any> | undefined {
  return db.prepare("SELECT * FROM ai_providers WHERE id = ?").get(id) as Record<string, any> | undefined;
}

function allAuditText(): string {
  return JSON.stringify(db.prepare("SELECT action, target_type, target_id, detail FROM audit_log").all());
}

/* ============================ 1. encryption ============================ */

describe("integration-secrets：AES-GCM 加密与 CONFIG_SECRET", () => {
  it("使用随机 12 字节 IV 与 v1 版本前缀，可往返解密且密文不含明文", async () => {
    const a = await encryptIntegrationSecret(CONFIG_SECRET, FAKE_AI_KEY);
    const b = await encryptIntegrationSecret(CONFIG_SECRET, FAKE_AI_KEY);
    expect(a.startsWith("v1:")).toBe(true);
    expect(b.startsWith("v1:")).toBe(true);
    expect(a).not.toBe(b);
    expect(a).not.toContain(FAKE_AI_KEY);
    expect(await decryptIntegrationSecret(CONFIG_SECRET, a)).toBe(FAKE_AI_KEY);
    expect(await decryptIntegrationSecret(CONFIG_SECRET, b)).toBe(FAKE_AI_KEY);
    const ivA = base64UrlToBytes(a.slice(3)).subarray(0, 12);
    const ivB = base64UrlToBytes(b.slice(3)).subarray(0, 12);
    expect(Buffer.from(ivA).equals(Buffer.from(ivB))).toBe(false);
    expect(ivA.length).toBe(12);
  });

  it("不同密钥、被篡改或格式损坏的密文解密失败并返回 null，不抛异常", async () => {
    const cipher = await encryptIntegrationSecret(CONFIG_SECRET, FAKE_TMDB_TOKEN);
    expect(await decryptIntegrationSecret(OTHER_SECRET, cipher)).toBeNull();

    const bytes = base64UrlToBytes(cipher.slice(3));
    bytes[bytes.length - 1] ^= 0x01;
    const tampered = "v1:" + bytesToBase64Url(bytes);
    expect(await decryptIntegrationSecret(CONFIG_SECRET, tampered)).toBeNull();

    const malformed: unknown[] = [
      null,
      undefined,
      123,
      "",
      "v1:",
      "v1:!!!!",
      "v2:" + cipher.slice(3),
      "v1:" + cipher.slice(3, 20),
      cipher + "AAAA",
      "x".repeat(40_000),
    ];
    for (const value of malformed) {
      expect(await decryptIntegrationSecret(CONFIG_SECRET, value)).toBeNull();
    }
    // 没有 v1 前缀的裸 base64 不被接受。
    expect(await decryptIntegrationSecret(CONFIG_SECRET, cipher.slice(3))).toBeNull();
  });

  it("密钥派生域与播放 token 的 ENCRYPTION_SECRET 域分离", async () => {
    expect(INTEGRATION_SECRET_DOMAIN).toBe("mytv-integration-secret-v1:");
    expect(INTEGRATION_SECRET_DOMAIN).not.toBe("mytv-playback-resource-v1:");
    const cipher = await encryptIntegrationSecret(CONFIG_SECRET, FAKE_AI_KEY);
    const combined = base64UrlToBytes(cipher.slice(3));
    const iv = new Uint8Array(combined.subarray(0, 12));
    const ct = new Uint8Array(combined.subarray(12));
    const playbackDigest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`mytv-playback-resource-v1:${CONFIG_SECRET}`),
    );
    const playbackKey = await crypto.subtle.importKey("raw", playbackDigest, { name: "AES-GCM" }, false, [
      "decrypt",
    ]);
    await expect(
      crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: new TextEncoder().encode("mytv-integration-secret-v1") },
        playbackKey,
        ct,
      ),
    ).rejects.toThrow();
  });

  it("getConfigSecret 要求 trim 后至少 24 个字符，过短密钥不能用于加密", async () => {
    expect(CONFIG_SECRET_MIN_LENGTH).toBe(24);
    expect(getConfigSecret({})).toBeNull();
    expect(getConfigSecret({ CONFIG_SECRET: "   " })).toBeNull();
    expect(getConfigSecret({ CONFIG_SECRET: "x".repeat(23) })).toBeNull();
    expect(getConfigSecret({ CONFIG_SECRET: "  " + "x".repeat(23) + "  " })).toBeNull();
    expect(getConfigSecret({ CONFIG_SECRET: "x".repeat(24) })).toBe("x".repeat(24));
    expect(getConfigSecret({ CONFIG_SECRET: "  " + "y".repeat(24) + "  " })).toBe("y".repeat(24));
    await expect(encryptIntegrationSecret("short", FAKE_AI_KEY)).rejects.toThrow();
  });
});

/* ============================ 2. CONFIG_SECRET via routes ============================ */

describe("CONFIG_SECRET 缺失/过短时的路由行为", () => {
  it("GET 状态仍可用并显示 configSecretReady:false；写接口 503 config_secret_missing", async () => {
    env = envWith({ CONFIG_SECRET: undefined, TMDB_API_KEY: FAKE_ENV_TMDB_KEY });
    const status = await api("/api/admin/integrations");
    expect(status!.status).toBe(200);
    expect(status!.body.configSecretReady).toBe(false);
    expect(status!.body.warnings).toContain("config_secret_missing");
    expect(status!.body.tmdb).toMatchObject({
      configured: true,
      source: "env",
      envApiKey: true,
      adminApiKey: false,
      decryptError: false,
    });

    const writes: Array<() => Promise<CallResult | null>> = [
      () => patchTmdb({ apiKey: "some-key" }),
      () => createProvider({ name: "p", baseUrl: "https://api.example.test", model: "m" }),
      () => patchProvider("missing-id", { name: "p" }),
      () => deleteProvider("missing-id"),
    ];
    for (const write of writes) {
      const res = await write();
      expect(res!.status).toBe(503);
      expect(res!.body.error.code).toBe("config_secret_missing");
      expect(res!.body.error.message).toContain("CONFIG_SECRET");
    }
    // 被拒绝的写操作没有产生任何 settings / provider / audit 数据。
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_providers").get()).toEqual({ c: 0 });
    expect(settingRow(TMDB_API_KEY_SETTING)).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS c FROM audit_log").get()).toEqual({ c: 0 });

    // 23 个字符 = 过短，同样拒绝写入。
    env = envWith({ CONFIG_SECRET: "s".repeat(23) });
    const shortStatus = await api("/api/admin/integrations");
    expect(shortStatus!.body.configSecretReady).toBe(false);
    const shortWrite = await patchTmdb({ apiKey: "some-key" });
    expect(shortWrite!.status).toBe(503);
    expect(shortWrite!.body.error.code).toBe("config_secret_missing");

    // 恰好 24 个字符即可用。
    env = envWith({ CONFIG_SECRET: "z".repeat(24) });
    const ok = await patchTmdb({ apiKey: "some-key" });
    expect(ok!.status).toBe(200);
    expect(ok!.body.tmdb.adminApiKey).toBe(true);
  });

  it("已有管理员密文但 CONFIG_SECRET 缺失：状态提示解密失败、运行时按未配置处理（不回退 env）", async () => {
    await patchTmdb({ readAccessToken: FAKE_TMDB_TOKEN });
    env = envWith({ CONFIG_SECRET: undefined, TMDB_READ_ACCESS_TOKEN: FAKE_ENV_TMDB_TOKEN });
    const status = await api("/api/admin/integrations");
    expect(status!.status).toBe(200);
    expect(status!.body.configSecretReady).toBe(false);
    expect(status!.body.tmdb).toMatchObject({
      configured: false,
      source: "admin",
      adminReadToken: true,
      envReadToken: true,
      decryptError: true,
    });
    expect(status!.body.warnings).toContain("tmdb_admin_decrypt_failed");
    expect(status!.text).not.toContain("v1:");
    const creds = await resolveTmdbCredentials(env);
    expect(creds).toMatchObject({ source: "admin", decryptError: true });
    expect(creds.TMDB_READ_ACCESS_TOKEN ?? "").toBe("");
    expect(tmdbEnabled(creds)).toBe(false);
  });
});

/* ============================ 3. auth / CSRF / methods / paths ============================ */

describe("管理员集成路由的鉴权、CSRF、方法与路径", () => {
  it("只处理精确路径：未知路径返回 null", async () => {
    for (const path of [
      "/api/admin/integrations/",
      "/api/admin/integrations/foo",
      "/api/admin/integrations/ai",
      "/api/admin/integrations/ai/providers/",
      "/api/admin/integrations/ai/providers/x/extra",
      "/api/admin/integrationsx",
      "/api/integrations",
    ]) {
      expect(await callAdmin(env, path), path).toBeNull();
    }
  });

  it("已拥有路径的错误方法返回 405（不论是否登录）", async () => {
    const cases: Array<[string, string]> = [
      ["/api/admin/integrations", "POST"],
      ["/api/admin/integrations", "DELETE"],
      ["/api/admin/integrations/tmdb", "GET"],
      ["/api/admin/integrations/tmdb", "POST"],
      ["/api/admin/integrations/tmdb", "PUT"],
      ["/api/admin/integrations/ai/providers", "GET"],
      ["/api/admin/integrations/ai/providers", "PATCH"],
      ["/api/admin/integrations/ai/providers/x", "GET"],
      ["/api/admin/integrations/ai/providers/x", "PUT"],
    ];
    for (const [path, method] of cases) {
      const res = await callAdmin(env, path, { method, token: null });
      expect(res!.status, `${method} ${path}`).toBe(405);
      expect(res!.body.error.code).toBe("method_not_allowed");
    }
  });

  it("需要管理员会话：未登录 401、普通用户 403", async () => {
    expect((await callAdmin(env, "/api/admin/integrations", { token: null }))!.status).toBe(401);
    expect((await callAdmin(env, "/api/admin/integrations", { token: USER_TOKEN }))!.status).toBe(403);

    const write = { name: "p", baseUrl: "https://api.example.test", model: "m" };
    expect(
      (await callAdmin(env, "/api/admin/integrations/ai/providers", { method: "POST", token: null, body: write }))!.status,
    ).toBe(401);
    expect(
      (await callAdmin(env, "/api/admin/integrations/ai/providers", { method: "POST", token: USER_TOKEN, body: write }))!.status,
    ).toBe(403);
    expect(
      (await callAdmin(env, "/api/admin/integrations/tmdb", { method: "PATCH", token: USER_TOKEN, body: { apiKey: "x" } }))!.status,
    ).toBe(403);
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_providers").get()).toEqual({ c: 0 });
    expect(settingRow(TMDB_API_KEY_SETTING)).toBeUndefined();
  });

  it("写操作需要会话 CSRF 与同源 Origin；合法请求成功", async () => {
    // 缺 CSRF / 错 CSRF
    for (const csrf of [null, "wrong-csrf"]) {
      const res = await callAdmin(env, "/api/admin/integrations/tmdb", {
        method: "PATCH",
        csrf,
        body: { apiKey: "x" },
      });
      expect(res!.status).toBe(403);
      expect(res!.body.error.code).toBe("csrf_failed");
    }
    // 非管理员即使带 CSRF 也无效（CSRF 是管理员会话的 csrf）。
    const userCsrf = await callAdmin(env, "/api/admin/integrations/tmdb", {
      method: "PATCH",
      token: USER_TOKEN,
      csrf: USER_CSRF,
      body: { apiKey: "x" },
    });
    expect(userCsrf!.status).toBe(403);
    // Origin 不同源
    const badOrigin = await callAdmin(env, "/api/admin/integrations/tmdb", {
      method: "PATCH",
      origin: "https://evil.example",
      body: { apiKey: "x" },
    });
    expect(badOrigin!.status).toBe(403);
    expect(badOrigin!.body.error.code).toBe("bad_origin");
    expect(settingRow(TMDB_API_KEY_SETTING)).toBeUndefined();

    // 同源 Origin + 正确 CSRF 成功
    const ok = await callAdmin(env, "/api/admin/integrations/tmdb", {
      method: "PATCH",
      origin: "https://mytv.test",
      body: { apiKey: "some-key" },
    });
    expect(ok!.status).toBe(200);
    expect(ok!.body.tmdb.adminApiKey).toBe(true);
  });
});

/* ============================ 4. TMDB API ============================ */

describe("TMDB 设置 API 与运行时解析", () => {
  it("初始状态与 env 回退状态", async () => {
    const empty = await api("/api/admin/integrations");
    expect(empty!.status).toBe(200);
    expect(empty!.body).toMatchObject({
      configSecretReady: true,
      tmdb: {
        configured: false,
        source: "none",
        adminReadToken: false,
        adminApiKey: false,
        envReadToken: false,
        envApiKey: false,
        decryptError: false,
      },
      ai: {
        configured: false,
        source: "none",
        envConfigured: false,
        activeProviderId: null,
        providers: [],
        decryptError: false,
      },
      warnings: [],
    });

    env = envWith({
      TMDB_READ_ACCESS_TOKEN: FAKE_ENV_TMDB_TOKEN,
      TMDB_API_KEY: FAKE_ENV_TMDB_KEY,
      DEEPSEEK_API_KEY: FAKE_ENV_AI_KEY,
    });
    const withEnv = await api("/api/admin/integrations");
    expect(withEnv!.body.tmdb).toMatchObject({
      configured: true,
      source: "env",
      envReadToken: true,
      envApiKey: true,
      adminReadToken: false,
      adminApiKey: false,
    });
    expect(withEnv!.body.ai).toMatchObject({
      configured: true,
      source: "env",
      envConfigured: true,
      activeProviderId: null,
      providers: [],
    });
    expect(withEnv!.text).not.toContain(FAKE_ENV_TMDB_TOKEN);
    expect(withEnv!.text).not.toContain(FAKE_ENV_TMDB_KEY);
    expect(withEnv!.text).not.toContain(FAKE_ENV_AI_KEY);

    const creds = await resolveTmdbCredentials(env);
    expect(creds).toEqual({
      TMDB_READ_ACCESS_TOKEN: FAKE_ENV_TMDB_TOKEN,
      TMDB_API_KEY: FAKE_ENV_TMDB_KEY,
      source: "env",
      decryptError: false,
    });
  });

  it("PATCH 加密保存、空值保持、清除回退 env、冲突与校验、审计不含密钥", async () => {
    env = envWith({
      TMDB_READ_ACCESS_TOKEN: FAKE_ENV_TMDB_TOKEN,
      TMDB_API_KEY: FAKE_ENV_TMDB_KEY,
    });
    const patched = await patchTmdb({ readAccessToken: FAKE_TMDB_TOKEN });
    expect(patched!.status).toBe(200);
    expect(patched!.body.ok).toBe(true);
    expect(patched!.body.tmdb).toMatchObject({
      configured: true,
      source: "admin",
      adminReadToken: true,
      adminApiKey: false,
      envReadToken: true,
      envApiKey: true,
      decryptError: false,
    });
    expect(patched!.text).not.toContain(FAKE_TMDB_TOKEN);
    expect(patched!.text).not.toContain("v1:");

    const tokenRow = settingRow(TMDB_TOKEN_SETTING)!;
    expect(tokenRow.value).toMatch(/^v1:/);
    expect(tokenRow.value).not.toContain(FAKE_TMDB_TOKEN);
    expect(tokenRow.updated_by).toBe(ADMIN_ID);
    expect(tokenRow.updated_at).toBeGreaterThan(0);
    expect(await decryptIntegrationSecret(CONFIG_SECRET, tokenRow.value)).toBe(FAKE_TMDB_TOKEN);

    // 管理员配置优先；有管理员 token 时不得混入 env 的 apiKey。
    let creds = await resolveTmdbCredentials(env);
    expect(creds).toMatchObject({ source: "admin", TMDB_READ_ACCESS_TOKEN: FAKE_TMDB_TOKEN, decryptError: false });
    expect(creds.TMDB_API_KEY ?? "").toBe("");

    // 再保存 apiKey；两个字段互相独立。
    const second = await patchTmdb({ apiKey: FAKE_TMDB_KEY });
    expect(second!.body.tmdb).toMatchObject({ adminReadToken: true, adminApiKey: true, source: "admin" });
    creds = await resolveTmdbCredentials(env);
    expect(creds).toMatchObject({
      TMDB_READ_ACCESS_TOKEN: FAKE_TMDB_TOKEN,
      TMDB_API_KEY: FAKE_TMDB_KEY,
      source: "admin",
    });

    // 省略 / 空字符串 / 纯空白 = 保持原值（不产生新的写入或审计）。
    const auditsBefore = (db.prepare("SELECT COUNT(*) AS c FROM audit_log").get() as { c: number }).c;
    const cipherBefore = settingRow(TMDB_API_KEY_SETTING)!.value;
    const keepOmitted = await patchTmdb({});
    expect(keepOmitted!.status).toBe(400);
    expect(keepOmitted!.body.error.code).toBe("invalid_request");
    const keepEmpty = await patchTmdb({ apiKey: "", readAccessToken: "   " });
    expect(keepEmpty!.status).toBe(200);
    expect(keepEmpty!.body.tmdb).toMatchObject({ adminReadToken: true, adminApiKey: true });
    expect(settingRow(TMDB_API_KEY_SETTING)!.value).toBe(cipherBefore);
    expect((db.prepare("SELECT COUNT(*) AS c FROM audit_log").get() as { c: number }).c).toBe(auditsBefore);

    // 同时给新值和 clear -> 400，原值不变。
    for (const body of [
      { readAccessToken: "new-token-value", clearReadAccessToken: true },
      { apiKey: "new-key-value", clearApiKey: true },
    ]) {
      const conflict = await patchTmdb(body);
      expect(conflict!.status).toBe(400);
      expect(conflict!.body.error.code).toBe("conflicting_update");
    }
    expect(settingRow(TMDB_TOKEN_SETTING)!.value).toBe(tokenRow.value);
    expect(settingRow(TMDB_API_KEY_SETTING)!.value).toBe(cipherBefore);

    // 类型 / 长度 / 控制字符校验，且都不改变已存值。
    const invalid: Array<[unknown, string]> = [
      [{ apiKey: 123 }, "invalid_tmdb_api_key"],
      [{ apiKey: "abc\ndef" }, "invalid_tmdb_api_key"],
      [{ apiKey: "x".repeat(4001) }, "invalid_tmdb_api_key"],
      [{ readAccessToken: 5 }, "invalid_read_access_token"],
      [{ readAccessToken: "a\u0000b" }, "invalid_read_access_token"],
      [{ readAccessToken: "x".repeat(4001) }, "invalid_read_access_token"],
      [{ clearApiKey: "yes" }, "invalid_clear_flag"],
      [{ clearReadAccessToken: 1 }, "invalid_clear_flag"],
      [{ apiKey: null }, "invalid_tmdb_api_key"],
    ];
    for (const [body, code] of invalid) {
      const res = await patchTmdb(body);
      expect(res!.status, JSON.stringify(body)).toBe(400);
      expect(res!.body.error.code, JSON.stringify(body)).toBe(code);
    }
    expect(settingRow(TMDB_TOKEN_SETTING)!.value).toBe(tokenRow.value);
    expect(settingRow(TMDB_API_KEY_SETTING)!.value).toBe(cipherBefore);
    const tooBig = await patchTmdb({ apiKey: "x".repeat(40_000) });
    expect(tooBig!.status).toBe(413);

    // clearApiKey：只删 apiKey；token 仍是 admin。
    const clearedKey = await patchTmdb({ clearApiKey: true });
    expect(clearedKey!.status).toBe(200);
    expect(clearedKey!.body.tmdb).toMatchObject({
      configured: true,
      source: "admin",
      adminReadToken: true,
      adminApiKey: false,
    });
    expect(settingRow(TMDB_API_KEY_SETTING)).toBeUndefined();
    creds = await resolveTmdbCredentials(env);
    expect(creds).toMatchObject({ TMDB_READ_ACCESS_TOKEN: FAKE_TMDB_TOKEN, source: "admin" });
    expect(creds.TMDB_API_KEY ?? "").toBe("");

    // clearReadAccessToken：最后一个管理员字段被删除 -> 回退旧 env。
    const clearedToken = await patchTmdb({ clearReadAccessToken: true });
    expect(clearedToken!.status).toBe(200);
    expect(clearedToken!.body.tmdb).toMatchObject({
      configured: true,
      source: "env",
      adminReadToken: false,
      adminApiKey: false,
      envReadToken: true,
      envApiKey: true,
    });
    expect(settingRow(TMDB_TOKEN_SETTING)).toBeUndefined();
    creds = await resolveTmdbCredentials(env);
    expect(creds).toEqual({
      TMDB_READ_ACCESS_TOKEN: FAKE_ENV_TMDB_TOKEN,
      TMDB_API_KEY: FAKE_ENV_TMDB_KEY,
      source: "env",
      decryptError: false,
    });

    // 审计：只含字段名，不含 token/key/密文。
    const auditRows = db
      .prepare("SELECT action, target_type, target_id, detail FROM audit_log WHERE action = 'integrations.tmdb.update'")
      .all() as Array<{ action: string; target_type: string; target_id: string; detail: string }>;
    expect(auditRows.length).toBeGreaterThanOrEqual(4);
    for (const row of auditRows) {
      expect(row.target_type).toBe("integrations");
      expect(row.target_id).toBe("tmdb");
      expect(row.detail).not.toContain(FAKE_TMDB_TOKEN);
      expect(row.detail).not.toContain(FAKE_TMDB_KEY);
      expect(row.detail).not.toContain(tokenRow.value);
      expect(row.detail).not.toContain("v1:");
    }
    expect(auditRows.some((row) => row.detail.includes("readAccessToken"))).toBe(true);
    const allAudit = allAuditText();
    expect(allAudit).not.toContain(FAKE_TMDB_TOKEN);
    expect(allAudit).not.toContain(FAKE_TMDB_KEY);
    expect(allAudit).not.toContain(tokenRow.value);
  });

  it("解密失败时状态提示 decryptError，运行时按未配置处理且不回退 env", async () => {
    await patchTmdb({ readAccessToken: FAKE_TMDB_TOKEN });
    for (const badSecret of ["w".repeat(23), OTHER_SECRET]) {
      env = envWith({ CONFIG_SECRET: badSecret, TMDB_READ_ACCESS_TOKEN: FAKE_ENV_TMDB_TOKEN });
      const status = await api("/api/admin/integrations");
      expect(status!.status).toBe(200);
      expect(status!.body.tmdb).toMatchObject({
        configured: false,
        source: "admin",
        adminReadToken: true,
        envReadToken: true,
        decryptError: true,
      });
      expect(status!.body.warnings).toContain("tmdb_admin_decrypt_failed");
      expect(status!.text).not.toContain("v1:");
      expect(status!.text).not.toContain(FAKE_TMDB_TOKEN);
      const creds = await resolveTmdbCredentials(env);
      expect(creds).toMatchObject({ source: "admin", decryptError: true });
      expect(creds.TMDB_READ_ACCESS_TOKEN ?? "").toBe("");
      expect(creds.TMDB_API_KEY ?? "").toBe("");
      expect(tmdbEnabled(creds)).toBe(false);
    }
  });

  it("数据库读 settings 失败/缺表时安全回退旧 env 凭据", async () => {
    const broken = {
      DB: {
        prepare() {
          throw new Error("d1 unavailable");
        },
      },
      TMDB_READ_ACCESS_TOKEN: FAKE_ENV_TMDB_TOKEN,
      TMDB_API_KEY: FAKE_ENV_TMDB_KEY,
    } as unknown as Env;
    const creds = await resolveTmdbCredentials(broken);
    expect(creds).toEqual({
      TMDB_READ_ACCESS_TOKEN: FAKE_ENV_TMDB_TOKEN,
      TMDB_API_KEY: FAKE_ENV_TMDB_KEY,
      source: "env",
      decryptError: false,
    });
    const noCreds = await resolveTmdbCredentials({ DB: broken.DB } as unknown as Env);
    expect(noCreds).toMatchObject({ source: "none", decryptError: false });
    expect(tmdbEnabled(noCreds)).toBe(false);
  });
});

/* ============================ 5. AI provider CRUD ============================ */

describe("AI 供应商 CRUD / active / chatUrl / 校验 / 审计", () => {
  it("首个供应商自动 active；创建响应不含 key/密文；baseUrl 规范化与 chatUrl 推导", async () => {
    const first = await createProvider({
      name: "  本地无鉴权  ",
      baseUrl: "https://api.deepseek.com/",
      model: " deepseek-chat ",
      unknownField: "ignored",
    });
    expect(first!.status).toBe(201);
    const p = first!.body.provider;
    expect(p).toMatchObject({
      name: "本地无鉴权",
      baseUrl: "https://api.deepseek.com",
      chatUrl: "https://api.deepseek.com/chat/completions",
      model: "deepseek-chat",
      hasApiKey: false,
      active: true,
    });
    expect(p.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(typeof p.createdAt).toBe("number");
    expect(typeof p.updatedAt).toBe("number");
    expect(first!.body.ok).toBe(true);
    expect(first!.body.ai).toMatchObject({
      configured: true,
      source: "admin",
      envConfigured: false,
      activeProviderId: p.id,
      decryptError: false,
    });
    expect(first!.body.ai.providers).toHaveLength(1);
    expect(first!.body.ai.providers[0].id).toBe(p.id);
    expect(first!.text).not.toContain("api_key_cipher");
    expect(first!.text).not.toContain("unknownField");

    const row = providerRow(p.id)!;
    expect(row.api_key_cipher).toBeNull();
    expect(row.created_by).toBe(ADMIN_ID);
    expect(row.updated_by).toBe(ADMIN_ID);
    expect(row.created_at).toBe(p.createdAt);
    expect(row.updated_at).toBe(p.updatedAt);
    const activeSetting = settingRow(AI_ACTIVE_SETTING)!;
    expect(activeSetting.value).toBe(p.id);
    expect(activeSetting.updated_by).toBe(ADMIN_ID);
    expect(activeSetting.updated_at).toBeGreaterThan(0);

    // 第二个供应商带 key：不抢 active，key 只存密文。
    const second = await createProvider({
      name: "OpenAI 兼容",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      apiKey: FAKE_AI_KEY,
    });
    expect(second!.status).toBe(201);
    const p2 = second!.body.provider;
    expect(p2).toMatchObject({
      name: "OpenAI 兼容",
      baseUrl: "https://api.openai.com/v1",
      chatUrl: "https://api.openai.com/v1/chat/completions",
      model: "gpt-4o-mini",
      hasApiKey: true,
      active: false,
    });
    expect(second!.body.ai.activeProviderId).toBe(p.id);
    expect(second!.body.ai.providers).toHaveLength(2);
    expect(second!.text).not.toContain(FAKE_AI_KEY);
    expect(second!.text).not.toContain("v1:");
    const row2 = providerRow(p2.id)!;
    expect(row2.api_key_cipher).toMatch(/^v1:/);
    expect(row2.api_key_cipher).not.toContain(FAKE_AI_KEY);
    expect(await decryptIntegrationSecret(CONFIG_SECRET, row2.api_key_cipher)).toBe(FAKE_AI_KEY);

    // GET 状态不回显 key/密文，hasApiKey 为布尔值。
    const status = await api("/api/admin/integrations");
    expect(status!.text).not.toContain(FAKE_AI_KEY);
    expect(status!.text).not.toContain(row2.api_key_cipher);
    expect(status!.body.ai.providers.find((x: any) => x.id === p2.id)).toMatchObject({
      hasApiKey: true,
      active: false,
    });

    // 每个创建都有审计；首个自动激活也有 activate 审计；detail 不含 key/密文。
    const actions = (db.prepare("SELECT action FROM audit_log ORDER BY action").all() as Array<{ action: string }>).map(
      (row) => row.action,
    );
    expect(actions.filter((a) => a === "integrations.ai.create")).toHaveLength(2);
    expect(actions.filter((a) => a === "integrations.ai.activate")).toHaveLength(1);
    const audit = allAuditText();
    expect(audit).not.toContain(FAKE_AI_KEY);
    expect(audit).not.toContain(row2.api_key_cipher);
    expect(audit).not.toContain("v1:");
  });

  it("纯函数：chatUrl 规范化与 baseUrl 校验规则", () => {
    const normalize = (url: string) => normalizeAiBaseUrl(url);
    expect(normalize("https://api.deepseek.com")).toBe("https://api.deepseek.com");
    expect(chatUrlFromBaseUrl(normalize("https://api.deepseek.com"))).toBe(
      "https://api.deepseek.com/chat/completions",
    );
    expect(chatUrlFromBaseUrl(normalize("https://api.deepseek.com/"))).toBe(
      "https://api.deepseek.com/chat/completions",
    );
    expect(chatUrlFromBaseUrl(normalize("https://api.openai.com/v1"))).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(chatUrlFromBaseUrl(normalize("https://api.openai.com/v1/"))).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(chatUrlFromBaseUrl(normalize("https://host.example/custom/chat/completions"))).toBe(
      "https://host.example/custom/chat/completions",
    );
    expect(chatUrlFromBaseUrl(normalize("https://host.example/custom/chat/completions/"))).toBe(
      "https://host.example/custom/chat/completions",
    );
    expect(chatUrlFromBaseUrl(normalize("http://127.0.0.1:11434/v1"))).toBe(
      "http://127.0.0.1:11434/v1/chat/completions",
    );
    for (const bad of [
      "ftp://host.example/v1",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "https://user:pass@host.example/v1",
      "https://user@host.example/v1",
      "https://host.example/v1?x=1",
      "https://host.example/v1?",
      "https://host.example/v1#frag",
      "https://host.example/v1#",
      "/v1",
      "not a url",
      "",
      "   ",
      "https://host.example/" + "x".repeat(500),
      "https://host.example/v1\u0000",
      123,
      null,
    ]) {
      expect(() => normalizeAiBaseUrl(bad), String(bad)).toThrow();
    }
  });

  it("创建校验：name/baseUrl/model/apiKey 限制与请求体类型；失败不落库", async () => {
    const base = { name: "valid", baseUrl: "https://api.example.test", model: "valid-model" };
    const cases: Array<[unknown, string]> = [
      [{ ...base, name: "" }, "invalid_name"],
      [{ ...base, name: "   " }, "invalid_name"],
      [{ ...base, name: "n".repeat(61) }, "invalid_name"],
      [{ ...base, name: "bad\nname" }, "invalid_name"],
      [{ ...base, name: 5 }, "invalid_name"],
      [{ ...base, baseUrl: "ftp://api.example.test" }, "invalid_base_url"],
      [{ ...base, baseUrl: "https://user:pass@api.example.test/v1" }, "invalid_base_url"],
      [{ ...base, baseUrl: "https://user@api.example.test/v1" }, "invalid_base_url"],
      [{ ...base, baseUrl: "https://api.example.test/v1?x=1" }, "invalid_base_url"],
      [{ ...base, baseUrl: "https://api.example.test/v1#frag" }, "invalid_base_url"],
      [{ ...base, baseUrl: "https://api.example.test/v1\u0001" }, "invalid_base_url"],
      [{ ...base, baseUrl: "/v1" }, "invalid_base_url"],
      [{ ...base, baseUrl: "https://api.example.test/" + "x".repeat(500) }, "invalid_base_url"],
      [{ ...base, model: "" }, "invalid_model"],
      [{ ...base, model: "m".repeat(121) }, "invalid_model"],
      [{ ...base, model: "bad\nmodel" }, "invalid_model"],
      [{ ...base, apiKey: "bad\nkey" }, "invalid_api_key"],
      [{ ...base, apiKey: 123 }, "invalid_api_key"],
      [{ ...base, apiKey: "k".repeat(4001) }, "invalid_api_key"],
    ];
    for (const [body, code] of cases) {
      const res = await createProvider(body);
      expect(res!.status, JSON.stringify(body)).toBe(400);
      expect(res!.body.error.code, JSON.stringify(body)).toBe(code);
      expect(res!.text).not.toContain(JSON.stringify(body));
    }
    for (const body of [null, [], "text", 5]) {
      const res = await createProvider(body);
      expect(res!.status).toBe(400);
      expect(res!.body.error.code).toBe("invalid_request");
    }
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_providers").get()).toEqual({ c: 0 });
    expect(settingRow(AI_ACTIVE_SETTING)).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS c FROM audit_log").get()).toEqual({ c: 0 });

    // 恰好在边界上的值可以创建（60 / 120 / 4000）。
    const boundary = await createProvider({
      ...base,
      name: "n".repeat(60),
      model: "m".repeat(120),
      apiKey: "k".repeat(4000),
    });
    expect(boundary!.status).toBe(201);
    expect(boundary!.body.provider.hasApiKey).toBe(true);
  });

  it("PATCH 局部更新 / 空 key 保持 / 明文替换 / clear / active 切换；响应与审计不含 key", async () => {
    const first = (await createProvider({ name: "第一", baseUrl: "https://one.example.test/v1", model: "m1" }))!;
    const second = (
      await createProvider({
        name: "第二",
        baseUrl: "https://two.example.test/v1",
        model: "m2",
        apiKey: FAKE_AI_KEY,
      })
    )!;
    const id1 = first.body.provider.id;
    const id2 = second.body.provider.id;
    const row2Before = providerRow(id2)!;

    const renamed = await patchProvider(id2, {
      name: "改名",
      baseUrl: "https://two.example.test/api/v1/",
      model: "m2-next",
      unknown: true,
    });
    expect(renamed!.status).toBe(200);
    expect(renamed!.body.provider).toMatchObject({
      id: id2,
      name: "改名",
      baseUrl: "https://two.example.test/api/v1",
      chatUrl: "https://two.example.test/api/v1/chat/completions",
      model: "m2-next",
      hasApiKey: true,
      active: false,
      createdAt: row2Before.created_at,
    });
    expect(renamed!.body.provider.updatedAt).toBeGreaterThanOrEqual(row2Before.updated_at);
    expect(renamed!.body.ai.activeProviderId).toBe(id1);
    expect(renamed!.text).not.toContain(FAKE_AI_KEY);
    expect(renamed!.text).not.toContain(providerRow(id2)!.api_key_cipher);

    // apiKey: "" 保持原密文；不产生 update 审计。
    const cipherAfterRename = providerRow(id2)!.api_key_cipher;
    const updatesBefore = (db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'integrations.ai.update'").get() as { c: number }).c;
    const keep = await patchProvider(id2, { apiKey: "" });
    expect(keep!.status).toBe(200);
    expect(keep!.body.provider.hasApiKey).toBe(true);
    expect(providerRow(id2)!.api_key_cipher).toBe(cipherAfterRename);
    expect((db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'integrations.ai.update'").get() as { c: number }).c).toBe(updatesBefore);

    // 非空新值重新加密替换。
    const replaced = await patchProvider(id2, { apiKey: FAKE_AI_KEY_2 });
    expect(replaced!.status).toBe(200);
    expect(replaced!.body.provider.hasApiKey).toBe(true);
    expect(replaced!.text).not.toContain(FAKE_AI_KEY_2);
    const cipher2 = providerRow(id2)!.api_key_cipher;
    expect(cipher2).not.toBe(cipherAfterRename);
    expect(await decryptIntegrationSecret(CONFIG_SECRET, cipher2)).toBe(FAKE_AI_KEY_2);
    expect(await decryptIntegrationSecret(CONFIG_SECRET, cipherAfterRename)).toBe(FAKE_AI_KEY);

    // 同时新值 + clear -> 400。
    const conflict = await patchProvider(id2, { apiKey: "sk-yet-another", clearApiKey: true });
    expect(conflict!.status).toBe(400);
    expect(conflict!.body.error.code).toBe("conflicting_update");
    expect(providerRow(id2)!.api_key_cipher).toBe(cipher2);

    const cleared = await patchProvider(id2, { clearApiKey: true });
    expect(cleared!.status).toBe(200);
    expect(cleared!.body.provider.hasApiKey).toBe(false);
    expect(providerRow(id2)!.api_key_cipher).toBeNull();

    // active:true -> 切到第二个并记录 activate 审计。
    const activated = await patchProvider(id2, { active: true });
    expect(activated!.status).toBe(200);
    expect(activated!.body.provider.active).toBe(true);
    expect(activated!.body.ai.activeProviderId).toBe(id2);
    expect(activated!.body.ai.providers.find((x: any) => x.id === id1).active).toBe(false);
    expect(settingRow(AI_ACTIVE_SETTING)!.value).toBe(id2);
    const actions1 = (db.prepare("SELECT action FROM audit_log").all() as Array<{ action: string }>).map((r) => r.action);
    expect(actions1.filter((a) => a === "integrations.ai.activate")).toHaveLength(2);

    // active:false 且当前是它 -> 清空 active，不自动选下一个。
    const deactivated = await patchProvider(id2, { active: false });
    expect(deactivated!.status).toBe(200);
    expect(deactivated!.body.provider.active).toBe(false);
    expect(deactivated!.body.ai.activeProviderId).toBeNull();
    expect(deactivated!.body.ai.providers.every((x: any) => x.active === false)).toBe(true);
    expect(deactivated!.body.ai.configured).toBe(false);
    expect(deactivated!.body.ai.source).toBe("none");
    expect(settingRow(AI_ACTIVE_SETTING)).toBeUndefined();
    const actions2 = (db.prepare("SELECT action FROM audit_log").all() as Array<{ action: string }>).map((r) => r.action);
    expect(actions2).toContain("integrations.ai.deactivate");

    // 旧 env 存在时，没有 active 的运行时回退 env；状态 source=env。
    env = envWith({ DEEPSEEK_API_KEY: FAKE_ENV_AI_KEY });
    const envStatus = await api("/api/admin/integrations");
    expect(envStatus!.body.ai).toMatchObject({
      configured: true,
      source: "env",
      envConfigured: true,
      activeProviderId: null,
    });

    // 非法 PATCH：类型/长度/未知内容；不改变数据。
    const invalid: Array<[unknown, string]> = [
      [{}, "invalid_request"],
      [{ unknownOnly: true }, "invalid_request"],
      [{ name: 5 }, "invalid_name"],
      [{ name: "" }, "invalid_name"],
      [{ baseUrl: "ftp://bad.example" }, "invalid_base_url"],
      [{ model: "" }, "invalid_model"],
      [{ apiKey: 123 }, "invalid_api_key"],
      [{ clearApiKey: "yes" }, "invalid_clear_flag"],
      [{ active: "yes" }, "invalid_active"],
    ];
    for (const [body, code] of invalid) {
      const res = await patchProvider(id1, body);
      expect(res!.status, JSON.stringify(body)).toBe(400);
      expect(res!.body.error.code, JSON.stringify(body)).toBe(code);
    }
    // 不存在 -> 404。
    const missing = await patchProvider("00000000-0000-4000-8000-000000000000", { name: "x" });
    expect(missing!.status).toBe(404);
    expect(missing!.body.error.code).toBe("provider_not_found");
    const badMissingBody = await patchProvider("00000000-0000-4000-8000-000000000000", { name: 5 });
    expect(badMissingBody!.status).toBe(400);

    // 全局审计/响应绝不包含任何 key 或密文。
    const audit = allAuditText();
    for (const secret of [FAKE_AI_KEY, FAKE_AI_KEY_2, cipherAfterRename, cipher2]) {
      expect(audit).not.toContain(secret);
    }
    const finalStatus = await api("/api/admin/integrations");
    expect(finalStatus!.text).not.toContain(FAKE_AI_KEY);
    expect(finalStatus!.text).not.toContain(FAKE_AI_KEY_2);
    expect(finalStatus!.text).not.toContain(cipher2);
    expect(finalStatus!.text).not.toContain("api_key_cipher");
  });

  it("DELETE：删除非 active 不动 active；删除 active 清空 active 且不自动选下一个；不存在 404", async () => {
    const a = (await createProvider({ name: "A", baseUrl: "https://a.example.test/v1", model: "a" }))!;
    const b = (await createProvider({ name: "B", baseUrl: "https://b.example.test/v1", model: "b" }))!;
    const c = (await createProvider({ name: "C", baseUrl: "https://c.example.test/v1", model: "c" }))!;
    const aId = a.body.provider.id;
    const bId = b.body.provider.id;
    const cId = c.body.provider.id;
    expect(a.body.ai.activeProviderId).toBe(aId);

    const delB = await deleteProvider(bId);
    expect(delB!.status).toBe(200);
    expect(delB!.body.ok).toBe(true);
    expect(delB!.body.ai.activeProviderId).toBe(aId);
    expect(delB!.body.ai.providers.map((x: any) => x.id).sort()).toEqual([aId, cId].sort());
    expect(providerRow(bId)).toBeUndefined();

    const delA = await deleteProvider(aId);
    expect(delA!.status).toBe(200);
    expect(delA!.body.ai.activeProviderId).toBeNull();
    expect(delA!.body.ai.providers).toHaveLength(1);
    expect(delA!.body.ai.providers[0]).toMatchObject({ id: cId, active: false });
    expect(delA!.body.ai.configured).toBe(false);
    expect(delA!.body.ai.source).toBe("none");
    expect(settingRow(AI_ACTIVE_SETTING)).toBeUndefined();

    const deleteAudit = db
      .prepare("SELECT detail FROM audit_log WHERE action = 'integrations.ai.delete' ORDER BY created_at, rowid")
      .all() as Array<{ detail: string }>;
    expect(deleteAudit).toHaveLength(2);
    expect(deleteAudit.some((row) => row.detail.includes('"wasActive":true'))).toBe(true);
    expect(allAuditText()).not.toContain("api_key_cipher");

    // 有旧 env key 时，删除 active 后的运行时回退 env。
    env = envWith({ DEEPSEEK_API_KEY: FAKE_ENV_AI_KEY });
    const status = await api("/api/admin/integrations");
    expect(status!.body.ai).toMatchObject({ configured: true, source: "env", activeProviderId: null });
    expect(await resolveAiConfig(env)).toMatchObject({ source: "env", apiKey: FAKE_ENV_AI_KEY });

    const missing = await deleteProvider("no-such-provider");
    expect(missing!.status).toBe(404);
    expect(missing!.body.error.code).toBe("provider_not_found");

    // 删除也需要 CSRF（缺省被拒绝，数据不变）。
    const noCsrf = await callAdmin(env, `/api/admin/integrations/ai/providers/${cId}`, {
      method: "DELETE",
      csrf: null,
    });
    expect(noCsrf!.status).toBe(403);
    expect(providerRow(cId)).toBeDefined();
  });
});

/* ============================ 6. runtime resolution ============================ */

describe("resolveAiConfig / resolveTmdbCredentials 运行时优先级", () => {
  it("有 active 用管理员供应商（解密 key、endpoint、model）；无 active 回退旧 env；取消 active 再回退", async () => {
    env = envWith({ DEEPSEEK_API_KEY: FAKE_ENV_AI_KEY, DEEPSEEK_MODEL: "deepseek-chat" });
    expect(await resolveAiConfig(env)).toEqual({
      apiKey: FAKE_ENV_AI_KEY,
      model: "deepseek-chat",
      endpoint: AI_ENDPOINT,
      source: "env",
    });

    const created = await createProvider({
      name: "自建 AI",
      baseUrl: "https://ai.example.test/v1",
      model: "custom-model",
      apiKey: FAKE_AI_KEY,
    });
    const id = created!.body.provider.id;
    expect(await resolveAiConfig(env)).toEqual({
      apiKey: FAKE_AI_KEY,
      model: "custom-model",
      endpoint: "https://ai.example.test/v1/chat/completions",
      providerId: id,
      source: "admin",
    });
    expect(await resolveTmdbCredentials(env)).toMatchObject({ source: "none" });

    await patchProvider(id, { active: false });
    expect(await resolveAiConfig(env)).toMatchObject({
      apiKey: FAKE_ENV_AI_KEY,
      endpoint: AI_ENDPOINT,
      source: "env",
    });
  });

  it("供应商可无 apiKey（apiKey 为空字符串），支持无鉴权的本地端点", async () => {
    const created = await createProvider({
      name: "本地无鉴权",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "llama3",
    });
    expect(created!.status).toBe(201);
    expect(await resolveAiConfig(env)).toEqual({
      apiKey: "",
      model: "llama3",
      endpoint: "http://127.0.0.1:11434/v1/chat/completions",
      providerId: created!.body.provider.id,
      source: "admin",
    });
  });

  it("active 供应商解密失败/指针悬空/字段损坏 -> 不可用 null，绝不静默回退旧 env", async () => {
    const created = await createProvider({
      name: "X",
      baseUrl: "https://ai.example.test/v1",
      model: "m",
      apiKey: FAKE_AI_KEY,
    });
    const id = created!.body.provider.id;

    env = envWith({ DEEPSEEK_API_KEY: FAKE_ENV_AI_KEY, CONFIG_SECRET: OTHER_SECRET });
    expect(await resolveAiConfig(env)).toBeNull();
    const undecryptable = await getIntegrationsStatus(env);
    expect(undecryptable.ai).toMatchObject({
      configured: false,
      source: "admin",
      envConfigured: true,
      activeProviderId: id,
      decryptError: true,
    });
    expect(undecryptable.ai.providers[0].hasApiKey).toBe(true);
    expect(undecryptable.warnings).toContain("ai_active_decrypt_failed");

    // 指针指向不存在的供应商。
    env = envWith({ DEEPSEEK_API_KEY: FAKE_ENV_AI_KEY });
    db.prepare("UPDATE settings SET value = ? WHERE key = ?").run("missing-provider-id", AI_ACTIVE_SETTING);
    expect(await resolveAiConfig(env)).toBeNull();
    const missing = await getIntegrationsStatus(env);
    expect(missing.ai).toMatchObject({ configured: false, source: "admin", envConfigured: true });
    expect(missing.warnings).toContain("ai_active_provider_missing");

    // 指针恢复，但供应商行字段损坏（CHECK 只约束长度，旧数据/手动改库可能非法）。
    db.prepare("UPDATE settings SET value = ? WHERE key = ?").run(id, AI_ACTIVE_SETTING);
    db.prepare("UPDATE ai_providers SET base_url = 'ftp://bad.example' WHERE id = ?").run(id);
    expect(await resolveAiConfig(env)).toBeNull();
    const invalid = await getIntegrationsStatus(env);
    expect(invalid.ai.configured).toBe(false);
    expect(invalid.warnings).toContain("ai_active_provider_invalid");

    // ai_providers 表读失败（active 仍存在）也不能回退 env。
    db.prepare("UPDATE ai_providers SET base_url = 'https://ai.example.test/v1' WHERE id = ?").run(id);
    const realDb = env.DB;
    const brokenProviders = {
      prepare(sql: string) {
        if (sql.includes("ai_providers")) throw new Error("no such table: ai_providers");
        return realDb.prepare(sql);
      },
    } as unknown as D1Database;
    expect(await resolveAiConfig({ ...env, DB: brokenProviders } as Env)).toBeNull();
  });

  it("settings 查询失败/缺表时 resolveAiConfig 安全回退旧 env", async () => {
    const broken = {
      DB: {
        prepare() {
          throw new Error("d1 unavailable");
        },
      },
      DEEPSEEK_API_KEY: FAKE_ENV_AI_KEY,
    } as unknown as Env;
    expect(await resolveAiConfig(broken)).toEqual({
      apiKey: FAKE_ENV_AI_KEY,
      model: "deepseek-chat",
      endpoint: AI_ENDPOINT,
      source: "env",
    });
    expect(await resolveAiConfig({ DB: broken.DB } as unknown as Env)).toBeNull();
  });
});

/* ============================ 7. AI route wiring ============================ */

const FIXED_NOW = Date.UTC(2026, 11, 20, 4, 0, 0); // Asia/Shanghai 2026-12-20 12:00
const FIXED_DAY = "2026-12-20";

function chatRequest(message: string): Request {
  return new Request("https://mytv.test/api/ai/chat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `mytv_session=${USER_TOKEN}`,
      "x-csrf-token": USER_CSRF,
    },
    body: JSON.stringify({ message }),
  });
}

interface ModelCall {
  url: string;
  authorization: string | null;
  body: { model: string; messages: AiChatMessage[]; tools?: unknown[] };
}

interface ModelStep {
  content?: string;
  toolCalls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
}

function makeModelFetch(steps: ModelStep[]): { fetchImpl: AiFetch; calls: ModelCall[] } {
  const calls: ModelCall[] = [];
  const fetchImpl: AiFetch = async (url, init) => {
    calls.push({
      url: String(url),
      authorization: new Headers(init.headers).get("authorization"),
      body: JSON.parse(String(init.body)) as ModelCall["body"],
    });
    const step = steps.shift();
    if (!step) throw new Error("unexpected model call");
    const message: Record<string, unknown> = { role: "assistant", content: step.content ?? "" };
    if (step.toolCalls) message.tool_calls = step.toolCalls;
    return new Response(
      JSON.stringify({
        choices: [{ message }],
        usage: { prompt_tokens: 5, completion_tokens: 7 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return { fetchImpl, calls };
}

async function callChat(
  request: Request,
  deps: Parameters<typeof handleAiChat>[2] = {},
  target: Env = env,
): Promise<{ status: number; body: any; text: string }> {
  try {
    const response = await handleAiChat(request, target, { now: () => FIXED_NOW, ...deps });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, text };
  } catch (error) {
    const response = handleError(error);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, text };
  }
}

describe("POST /api/ai/chat 使用解析后的 AI endpoint 与 TMDB 凭据", () => {
  it("模型请求发往管理员 endpoint 并携带解密后的 key；TMDB 工具使用管理员 token；只预占一次配额", async () => {
    env = envWith({
      DEEPSEEK_API_KEY: FAKE_ENV_AI_KEY,
      TMDB_READ_ACCESS_TOKEN: FAKE_ENV_TMDB_TOKEN,
    });
    const created = await createProvider({
      name: "自建 AI",
      baseUrl: "https://ai.example.test/v1/",
      model: "custom-model",
      apiKey: FAKE_AI_KEY,
    });
    const providerId = created!.body.provider.id;
    expect((await patchTmdb({ readAccessToken: FAKE_TMDB_TOKEN }))!.status).toBe(200);

    const { fetchImpl, calls } = makeModelFetch([
      { content: JSON.stringify({ allowed: true, category: "catalog" }) },
      {
        content: "",
        toolCalls: [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "tmdb_search_person",
              arguments: JSON.stringify({ query: "集成测试演员甲" }),
            },
          },
        ],
      },
      { content: "资料来自 TMDB：暂时没有找到确切匹配。" },
    ]);
    const tmdbCalls: Array<{ url: string; authorization: string | null }> = [];
    const tmdbFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      tmdbCalls.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return new Response(JSON.stringify({ page: 1, results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const res = await callChat(chatRequest("帮我查一下演员 集成测试演员甲 演过哪些电影？"), {
      fetchImpl,
      tmdbFetch,
    });
    expect(res.status).toBe(200);
    expect(res.body.allowed).toBe(true);
    expect(res.body.category).toBe("catalog");
    expect(res.body.remaining).toBe(19);
    expect(res.body.tools).toEqual([{ name: "tmdb_search_person", ok: true }]);
    expect(res.body.sources).toEqual([{ name: "TMDB", tool: "tmdb_search_person" }]);

    expect(calls).toHaveLength(3); // scope + 带工具的回答 + 工具回填后的最终回答
    for (const call of calls) {
      expect(call.url).toBe("https://ai.example.test/v1/chat/completions");
      expect(call.authorization).toBe(`Bearer ${FAKE_AI_KEY}`);
      expect(call.body.model).toBe("custom-model");
    }
    expect(calls[1].body.tools?.length).toBe(3);

    expect(tmdbCalls).toHaveLength(1);
    expect(tmdbCalls[0].url).toContain("https://api.themoviedb.org/3/search/person");
    expect(tmdbCalls[0].url).toContain("query=");
    expect(tmdbCalls[0].authorization).toBe(`Bearer ${FAKE_TMDB_TOKEN}`);
    expect(tmdbCalls[0].url).not.toContain(FAKE_TMDB_TOKEN);
    expect(tmdbCalls[0].url).not.toContain("api_key");

    const usage = db
      .prepare("SELECT requests, prompt_tokens, completion_tokens FROM ai_usage WHERE day = ? AND user_id = ?")
      .get(FIXED_DAY, USER_ID) as { requests: number; prompt_tokens: number; completion_tokens: number };
    expect(usage.requests).toBe(1); // 工具多轮不重复计配额
    expect(usage.prompt_tokens).toBe(15);
    expect(usage.completion_tokens).toBe(21);

    for (const secret of [
      FAKE_AI_KEY,
      FAKE_ENV_AI_KEY,
      FAKE_TMDB_TOKEN,
      FAKE_ENV_TMDB_TOKEN,
      providerRow(providerId)!.api_key_cipher,
      settingRow(TMDB_TOKEN_SETTING)!.value,
    ]) {
      expect(res.text).not.toContain(secret);
    }
  });

  it("apiKey 为空的供应商：调用自定义 endpoint 时省略 Authorization 头，仍可得到回答", async () => {
    env = envWith();
    const created = await createProvider({
      name: "本地无鉴权",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "llama3",
    });
    expect(created!.status).toBe(201);
    const { fetchImpl, calls } = makeModelFetch([
      { content: JSON.stringify({ allowed: true, category: "app_help" }) },
      { content: "安装入口在浏览器地址栏或顶栏「安装应用」。" },
    ]);
    const res = await callChat(chatRequest("怎么安装 PWA？"), { fetchImpl });
    expect(res.status).toBe(200);
    expect(res.body.reply).toContain("安装");
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
      expect(call.authorization).toBeNull();
      expect(call.body.model).toBe("llama3");
      expect(call.body.tools).toBeUndefined();
    }
  });

  it("active 供应商无法解密时返回 503 且不消耗配额（即使旧 env key 存在）", async () => {
    const created = await createProvider({
      name: "X",
      baseUrl: "https://ai.example.test/v1",
      model: "m",
      apiKey: FAKE_AI_KEY,
    });
    expect(created!.status).toBe(201);
    env = envWith({ CONFIG_SECRET: OTHER_SECRET, DEEPSEEK_API_KEY: FAKE_ENV_AI_KEY });
    const { fetchImpl, calls } = makeModelFetch([]);
    const res = await callChat(chatRequest("怎么安装 PWA？"), { fetchImpl });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("ai_unavailable");
    expect(calls).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_usage").get()).toEqual({ c: 0 });
    expect(res.text).not.toContain(FAKE_ENV_AI_KEY);
  });

  it("没有任何配置（无 active 且无旧 env key）返回 503 ai_unavailable，不预占配额", async () => {
    const { fetchImpl, calls } = makeModelFetch([]);
    const res = await callChat(chatRequest("怎么安装 PWA？"), { fetchImpl });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("ai_unavailable");
    expect(calls).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_usage").get()).toEqual({ c: 0 });
  });

  it("callDeepSeekChat：params.endpoint 覆盖默认值；apiKey 为空时省略 Authorization", async () => {
    const calls: Array<{ url: string; authorization: string | null }> = [];
    const fetchImpl: AiFetch = async (url, init) => {
      calls.push({ url, authorization: new Headers(init.headers).get("authorization") });
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const base = {
      model: "m",
      messages: [{ role: "user" as const, content: "hi" }],
      temperature: 0,
      maxTokens: 16,
      jsonMode: false,
      timeoutMs: 500,
      fetchImpl,
    };
    await callDeepSeekChat({ ...base, apiKey: "", endpoint: "https://custom.example.test/base/chat/completions" });
    await callDeepSeekChat({ ...base, apiKey: "sk-unit-test-ok" });
    expect(calls[0]).toEqual({
      url: "https://custom.example.test/base/chat/completions",
      authorization: null,
    });
    expect(calls[1]).toEqual({ url: AI_ENDPOINT, authorization: "Bearer sk-unit-test-ok" });
  });
});

/* ============================ 8. TMDB routes use resolved creds ============================ */

describe("vod-people / vod-meta 使用解析后的 TMDB 凭据（管理员优先，清除后回退 env）", () => {
  function tmdbSpy() {
    const calls: Array<{ url: string; authorization: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return new Response(JSON.stringify({ page: 1, results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  }

  it("vod-people：管理员 token 覆盖 env；clear 后回退 env；无凭据返回 enabled:false 且不联网", async () => {
    env = envWith({ TMDB_READ_ACCESS_TOKEN: FAKE_ENV_TMDB_TOKEN });
    expect((await patchTmdb({ readAccessToken: FAKE_TMDB_TOKEN }))!.status).toBe(200);
    const spy = tmdbSpy();
    const peopleRequest = (query: string) =>
      new Request("https://mytv.test/api/vod/people?q=" + encodeURIComponent(query), {
        headers: { cookie: `mytv_session=${USER_TOKEN}` },
      });

    const first = await vodPeopleRoutes(peopleRequest("集成演员甲"), env, "/api/vod/people", {
      fetch: spy.fetchImpl,
    });
    expect(first!.status).toBe(200);
    expect(await first!.json()).toEqual({ enabled: true, matched: false, people: [] });
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0].url).toContain("https://api.themoviedb.org/3/search/person");
    expect(spy.calls[0].authorization).toBe(`Bearer ${FAKE_TMDB_TOKEN}`);
    expect(spy.calls[0].url).not.toContain("api_key");

    expect((await patchTmdb({ clearReadAccessToken: true }))!.status).toBe(200);
    const second = await vodPeopleRoutes(peopleRequest("集成演员乙"), env, "/api/vod/people", {
      fetch: spy.fetchImpl,
    });
    expect(await second!.json()).toEqual({ enabled: true, matched: false, people: [] });
    expect(spy.calls).toHaveLength(2);
    expect(spy.calls[1].authorization).toBe(`Bearer ${FAKE_ENV_TMDB_TOKEN}`);

    // 没有管理员配置也没有 env -> 200 enabled:false，不发起 TMDB 请求。
    env = envWith();
    const third = await vodPeopleRoutes(peopleRequest("集成演员丙"), env, "/api/vod/people", {
      fetch: spy.fetchImpl,
    });
    expect(await third!.json()).toEqual({ enabled: false, people: [] });
    expect(spy.calls).toHaveLength(2);
  });

  it("vod-meta：管理员 token 覆盖 env；clear 后回退 env；都无凭据返回 enabled:false", async () => {
    env = envWith({ TMDB_READ_ACCESS_TOKEN: FAKE_ENV_TMDB_TOKEN });
    expect((await patchTmdb({ readAccessToken: FAKE_TMDB_TOKEN }))!.status).toBe(200);
    const spy = tmdbSpy();
    const films: Record<string, { name: string; id: string }> = {
      "iq-777001": { name: "集成优先影片甲", id: "777001" },
      "iq-777002": { name: "集成优先影片乙", id: "777002" },
      "iq-777003": { name: "集成优先影片丙", id: "777003" },
    };
    const providerFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const id = url.searchParams.get("ids") ?? "1";
      const film = Object.values(films).find((item) => item.id === id);
      return Response.json({
        page: 1,
        pagecount: 1,
        list: [
          {
            vod_id: id,
            vod_name: film?.name ?? "集成测试片",
            type_name: "电影",
            vod_year: "2023",
            vod_pic: "",
            vod_play_url: "正片$https://play.ly166.com:65/v/integrations-test.m3u8",
            vod_content: "测试简介",
          },
        ],
      });
    });
    vi.stubGlobal("fetch", providerFetch);
    const metaRequest = (id: string) =>
      new Request("https://mytv.test/api/vod/meta?id=" + encodeURIComponent(id), {
        headers: { cookie: `mytv_session=${USER_TOKEN}` },
      });

    const first = await vodMetaRoutes(metaRequest("iq-777001"), env, "/api/vod/meta", {
      fetch: spy.fetchImpl,
    });
    expect(first!.status).toBe(200);
    expect(await first!.json()).toEqual({ enabled: true, matched: false });
    expect(spy.calls).toHaveLength(2); // movie + tv search
    for (const call of spy.calls) {
      expect(call.url).toContain("https://api.themoviedb.org/3/search/");
      expect(call.url).not.toContain("api_key");
      expect(call.authorization).toBe(`Bearer ${FAKE_TMDB_TOKEN}`);
    }

    expect((await patchTmdb({ clearReadAccessToken: true }))!.status).toBe(200);
    const second = await vodMetaRoutes(metaRequest("iq-777002"), env, "/api/vod/meta", {
      fetch: spy.fetchImpl,
    });
    expect(await second!.json()).toEqual({ enabled: true, matched: false });
    expect(spy.calls).toHaveLength(4);
    expect(spy.calls[2].authorization).toBe(`Bearer ${FAKE_ENV_TMDB_TOKEN}`);
    expect(spy.calls[3].authorization).toBe(`Bearer ${FAKE_ENV_TMDB_TOKEN}`);

    env = envWith();
    const third = await vodMetaRoutes(metaRequest("iq-777003"), env, "/api/vod/meta", {
      fetch: spy.fetchImpl,
    });
    expect(await third!.json()).toEqual({ enabled: false, matched: false });
    expect(spy.calls).toHaveLength(4);
  });
});

/* ============================ 9. pure parsers ============================ */

describe("解析器纯函数（便于 UI/后端约定）", () => {
  it("parseTmdbPatch：空串/空白为保持，clear 与值冲突报 400，非对象/未知字段报 400", () => {
    expect(parseTmdbPatch({ apiKey: "" })).toEqual({ set: [], clear: [], touched: true });
    expect(parseTmdbPatch({ readAccessToken: " tok " })).toEqual({
      set: [{ field: "readAccessToken", value: "tok" }],
      clear: [],
      touched: true,
    });
    expect(parseTmdbPatch({ clearApiKey: true, apiKey: "" })).toEqual({
      set: [],
      clear: ["apiKey"],
      touched: true,
    });
    expect(() => parseTmdbPatch({})).toThrowError(/缺少要更新的字段/);
    expect(() => parseTmdbPatch({ unknown: true })).toThrowError(/缺少要更新的字段/);
    expect(() => parseTmdbPatch(null)).toThrow();
    expect(() => parseTmdbPatch({ clearApiKey: true, apiKey: "x" })).toThrowError(/同时设置和清除/);
    expect(() => parseTmdbPatch({ apiKey: "a\nb" })).toThrow();
  });

  it("parseProviderPatch：apiKey 空串保持（不产生 set/clear），clear 冲突报 400，active 类型检查", () => {
    expect(parseProviderPatch({ apiKey: "" })).toEqual({ touched: true });
    expect(parseProviderPatch({ apiKey: " k " })).toEqual({
      touched: true,
      apiKey: { kind: "set", value: "k" },
    });
    expect(parseProviderPatch({ clearApiKey: true })).toEqual({
      touched: true,
      apiKey: { kind: "clear" },
    });
    expect(parseProviderPatch({ clearApiKey: true, apiKey: "" })).toEqual({
      touched: true,
      apiKey: { kind: "clear" },
    });
    expect(() => parseProviderPatch({ clearApiKey: true, apiKey: "x" })).toThrowError(/同时设置和清除/);
    expect(() => parseProviderPatch({ active: "true" })).toThrow();
    expect(() => parseProviderPatch({})).toThrow();
    expect(() => parseProviderPatch([])).toThrow();
  });
});


/* ============================ 10. plugin status ============================ */

async function callPluginStatus(
  query = "",
  options: RequestOptions = {},
  target: Env = env,
): Promise<CallResult> {
  const request = adminRequest(`/api/admin/integrations/plugin-status${query}`, options);
  try {
    const response = await adminIntegrationsRoutes(
      request,
      target,
      "/api/admin/integrations/plugin-status",
    );
    if (!response) throw new Error("plugin-status route unexpectedly returned null");
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, text, response };
  } catch (error) {
    const response = handleError(error);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, text, response };
  }
}

describe("GET /api/admin/integrations/plugin-status", () => {
  let globalFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    globalFetch = vi.fn();
    vi.stubGlobal("fetch", globalFetch);
  });

  afterEach(() => {
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("完全未配置时返回 missing，仅输出两个状态字段且不写审计", async () => {
    const res = await callPluginStatus();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ lx: "missing", hghub: "missing" });
    expect(Object.keys(res.body).sort()).toEqual(["hghub", "lx"]);
    expect(res.response.headers.get("cache-control")).toBe("no-store");
    expect(db.prepare("SELECT COUNT(*) AS c FROM audit_log").get()).toEqual({ c: 0 });

    const blank = envWith({
      LX_RESOLVER_URL: "   ",
      LX_RESOLVER_TOKEN: " ",
      HGHUB_URL: "",
      HGHUB_TOKEN: "",
    });
    const blankRes = await callPluginStatus("", {}, blank);
    expect(blankRes.status).toBe(200);
    expect(blankRes.body).toEqual({ lx: "missing", hghub: "missing" });
  });

  it("lx：binding 优先，https 与 loopback 复用现有端点解析且不调用绑定", async () => {
    const bindingFetch = vi.fn();
    const pinned = envWith({
      LX_RESOLVER: { fetch: bindingFetch } as unknown as Fetcher,
      LX_RESOLVER_URL: "http://remote-secret.example",
      LX_RESOLVER_TOKEN: "ignored-lx-secret-token",
    });
    let res = await callPluginStatus("", {}, pinned);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ lx: "binding", hghub: "missing" });
    expect(res.text).not.toContain("remote-secret.example");
    expect(res.text).not.toContain("ignored-lx-secret-token");
    expect(bindingFetch).not.toHaveBeenCalled();

    res = await callPluginStatus("", {}, envWith({
      LX_RESOLVER_URL: "https://resolver-secret.example/api/?x=1#frag",
      LX_RESOLVER_TOKEN: "lx-secret-token",
    }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ lx: "https", hghub: "missing" });
    expect(res.text).not.toContain("resolver-secret.example");
    expect(res.text).not.toContain("lx-secret-token");

    res = await callPluginStatus("", {}, envWith({
      LX_RESOLVER_URL: "https://127.0.0.1:8787",
      LX_RESOLVER_TOKEN: "lx-secret-token",
    }));
    expect(res.body).toEqual({ lx: "https", hghub: "missing" });

    for (const origin of [
      "http://localhost:8787",
      "http://127.0.0.1:8787",
      "http://[::1]:8787",
    ]) {
      res = await callPluginStatus("", {}, envWith({
        LX_RESOLVER_URL: origin,
        LX_RESOLVER_TOKEN: "lx-secret-token",
      }));
      expect(res.status, origin).toBe(200);
      expect(res.body, origin).toEqual({ lx: "loopback", hghub: "missing" });
      expect(res.text, origin).not.toContain(origin);
      expect(res.text, origin).not.toContain("lx-secret-token");
    }
  });

  it("lx：部分或无效配置返回 invalid，且不回显 URL/token", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["仅 URL", { LX_RESOLVER_URL: "https://resolver-secret.example/path?secret=abc" }],
      ["仅 token", { LX_RESOLVER_TOKEN: "lx-secret-token" }],
      ["URL 非法", { LX_RESOLVER_URL: "not-a-url-resolver-secret", LX_RESOLVER_TOKEN: "lx-secret-token" }],
      ["非回环 HTTP", { LX_RESOLVER_URL: "http://resolver-secret.example", LX_RESOLVER_TOKEN: "lx-secret-token" }],
      ["不支持协议", { LX_RESOLVER_URL: "ftp://resolver-secret.example", LX_RESOLVER_TOKEN: "lx-secret-token" }],
      ["回环缺 token", { LX_RESOLVER_URL: "http://localhost:8787" }],
    ];
    for (const [name, extra] of cases) {
      const res = await callPluginStatus("", {}, envWith(extra));
      expect(res.status, name).toBe(200);
      expect(res.body, name).toEqual({ lx: "invalid", hghub: "missing" });
      expect(res.response.headers.get("cache-control"), name).toBe("no-store");
      expect(res.text, name).not.toMatch(/resolver-secret|lx-secret-token|secret=abc/);
    }
  });

  it("hghub：binding 优先，识别 https 与合法 Access 配对且不调用绑定", async () => {
    const bridgeFetch = vi.fn();
    const pinned = envWith({
      HGHUB_BRIDGE: { fetch: bridgeFetch } as unknown as Fetcher,
      HGHUB_URL: "http://invalid-hghub-secret.example",
      HGHUB_TOKEN: "hghub-secret-token",
      HGHUB_ACCESS_CLIENT_ID: "partial-access-secret",
    });
    let res = await callPluginStatus("", {}, pinned);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ lx: "missing", hghub: "binding" });
    expect(res.text).not.toContain("invalid-hghub-secret.example");
    expect(res.text).not.toContain("partial-access-secret");
    expect(bridgeFetch).not.toHaveBeenCalled();

    res = await callPluginStatus("", {}, envWith({
      HGHUB_URL: "https://hghub-secret.example/base",
      HGHUB_TOKEN: "hghub-secret-token",
    }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ lx: "missing", hghub: "https" });

    res = await callPluginStatus("", {}, envWith({
      HGHUB_URL: "https://hghub-secret.example/base",
      HGHUB_TOKEN: "hghub-secret-token",
      HGHUB_ACCESS_CLIENT_ID: "access-id-secret",
      HGHUB_ACCESS_CLIENT_SECRET: "access-secret-value",
    }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ lx: "missing", hghub: "https" });
    expect(res.text).not.toMatch(/hghub-secret|hghub-secret-token|access-id-secret|access-secret-value/);
  });

  it("hghub：部分、无效或 Access 不配对返回 invalid，且不回显配置值", async () => {
    const base = {
      HGHUB_URL: "https://hghub-secret.example/base",
      HGHUB_TOKEN: "hghub-secret-token",
    };
    const cases: Array<[string, Record<string, unknown>]> = [
      ["仅 URL", { HGHUB_URL: "https://hghub-secret.example/base" }],
      ["仅 token", { HGHUB_TOKEN: "hghub-secret-token" }],
      ["URL 缺 token", { HGHUB_URL: "https://hghub-secret.example/base", HGHUB_TOKEN: "" }],
      ["TOKEN 仅空白", { ...base, HGHUB_TOKEN: " \t " }],
      ["URL 非法", { HGHUB_URL: "not-a-url-hghub-secret", HGHUB_TOKEN: "hghub-secret-token" }],
      ["非 HTTPS", { HGHUB_URL: "http://hghub-secret.example", HGHUB_TOKEN: "hghub-secret-token" }],
      ["带查询", { HGHUB_URL: "https://hghub-secret.example/base?x=1", HGHUB_TOKEN: "hghub-secret-token" }],
      ["带 fragment", { HGHUB_URL: "https://hghub-secret.example/base#frag", HGHUB_TOKEN: "hghub-secret-token" }],
      ["回环地址", { HGHUB_URL: "https://127.0.0.1", HGHUB_TOKEN: "hghub-secret-token" }],
      ["仅 Access ID", { ...base, HGHUB_ACCESS_CLIENT_ID: "access-id-secret" }],
      ["仅 Access secret", { ...base, HGHUB_ACCESS_CLIENT_SECRET: "access-secret-value" }],
      ["Access 空白 ID", { ...base, HGHUB_ACCESS_CLIENT_ID: "   ", HGHUB_ACCESS_CLIENT_SECRET: "access-secret-value" }],
      ["Access 空串配对", { ...base, HGHUB_ACCESS_CLIENT_ID: "", HGHUB_ACCESS_CLIENT_SECRET: "" }],
      ["只有 Access 配对", { HGHUB_ACCESS_CLIENT_ID: "access-id-secret", HGHUB_ACCESS_CLIENT_SECRET: "access-secret-value" }],
    ];
    for (const [name, extra] of cases) {
      const res = await callPluginStatus("", {}, envWith(extra));
      expect(res.status, name).toBe(200);
      expect(res.body, name).toEqual({ lx: "missing", hghub: "invalid" });
      expect(res.response.headers.get("cache-control"), name).toBe("no-store");
      expect(res.text, name).not.toMatch(/hghub-secret|access-id-secret|access-secret-value/);
    }
  });

  it("要求管理员鉴权、拒绝错误方法与查询参数，并保持 no-store", async () => {
    let res = await callPluginStatus("", { token: null });
    expect(res.status).toBe(401);
    expect(res.response.headers.get("cache-control")).toBe("no-store");

    res = await callPluginStatus("", { token: USER_TOKEN });
    expect(res.status).toBe(403);
    expect(res.response.headers.get("cache-control")).toBe("no-store");

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      res = await callPluginStatus("", { method, token: null });
      expect(res.status, method).toBe(405);
      expect(res.body.error.code, method).toBe("method_not_allowed");
      expect(res.response.headers.get("cache-control"), method).toBe("no-store");
    }

    for (const query of ["?", "?probe=1", "?refresh=1", "?a=b&c=d"]) {
      res = await callPluginStatus(query);
      expect(res.status, query).toBe(400);
      expect(res.body.error.code, query).toBe("invalid_query");
      expect(res.response.headers.get("cache-control"), query).toBe("no-store");
    }
    expect((await callPluginStatus("?probe=1", { token: null })).status).toBe(401);
    expect((await callPluginStatus("?probe=1", { token: USER_TOKEN })).status).toBe(403);

    expect(db.prepare("SELECT COUNT(*) AS c FROM audit_log").get()).toEqual({ c: 0 });
    for (const path of [
      "/api/admin/integrations/plugin-status/extra",
      "/api/admin/integrations/plugin-statusx",
    ]) {
      expect(await callAdmin(env, path), path).toBeNull();
    }
  });
});
