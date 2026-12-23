import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { handleError, HttpError } from "../../src/worker/lib/http";
import {
  HPP_HTTP_TIMEOUT_MS,
  HPP_RATE_MAX_REQUESTS,
  HPP_RATE_WINDOW_MS,
  MAX_ENABLED_HPP_PLUGINS,
  MAX_HPP_CODE_BYTES,
  MAX_HPP_RESPONSE_BYTES,
  consumeHppRequestBudget,
  hppMediaPolicy,
  normalizeHppHost,
} from "../../src/worker/lib/hpp-store";
import { HPP_DOH_TIMEOUT_MS } from "../../src/worker/lib/hpp-net";
import { hppRoutes } from "../../src/worker/routes/hpp";

type Json = Record<string, any>;

type SqliteStatement = {
  readonly sql: string;
  readonly args: unknown[];
  bind: (...values: unknown[]) => SqliteStatement;
  first: <T>(column?: string) => Promise<T | null>;
  all: <T>() => Promise<{ results: T[]; success: true; meta: Record<string, never> }>;
  run: () => Promise<{
    success: true;
    results: never[];
    meta: { changes: number; last_row_id: number };
  }>;
  runSync: () => {
    success: true;
    results: never[];
    meta: { changes: number; last_row_id: number };
  };
};

class SqliteD1 {
  readonly queries: string[] = [];
  batchCount = 0;

  constructor(private readonly database: DatabaseSync) {}

  prepare(sql: string): SqliteStatement {
    this.queries.push(sql);
    let args: unknown[] = [];
    const statement: SqliteStatement = {
      sql,
      get args() {
        return args;
      },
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
        success: true as const,
        meta: {},
      }),
      run: async () => statement.runSync(),
      runSync: () => {
        const result = this.database.prepare(sql).run(...(args as never[]));
        return {
          success: true as const,
          results: [] as never[],
          meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
        };
      },
    };
    return statement;
  }

  async batch(statements: SqliteStatement[]) {
    this.batchCount += 1;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map((statement) => statement.runSync());
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original batch failure.
      }
      throw error;
    }
  }
}

const ADMIN_TOKEN = "hpp-admin-token";
const USER_TOKEN = "hpp-user-token";
const ADMIN_CSRF = "hpp-admin-csrf";
const USER_CSRF = "hpp-user-csrf";

let db: DatabaseSync;
let d1: SqliteD1;
let env: Env;

function pluginCode(options: {
  id?: string;
  name?: string;
  version?: string;
  mature?: boolean | null;
} = {}): string {
  const id = options.id ?? "demo";
  const name = options.name ?? "Demo Plugin";
  const version = options.version ?? "1.0.0";
  const maturePart = options.mature === null ? "" : `, mature: ${options.mature ?? false}`;
  return [
    `// HPP fixture ${id}`,
    `export const meta = { id: ${JSON.stringify(id)}, name: ${JSON.stringify(name)}, version: ${JSON.stringify(version)}${maturePart}, protocol: 1 };`,
    `export default function(hg) { const marker = "HPP_PLUGIN_BODY_${id}"; return marker; }`,
  ].join("\n");
}

async function jsonOf(response: Response): Promise<Json> {
  return (await response.json()) as Json;
}

type ApiOptions = {
  method?: string;
  token?: string | null;
  csrf?: string | null;
  body?: unknown;
  origin?: string;
  headers?: Record<string, string>;
};

async function api(path: string, options: ApiOptions = {}): Promise<Response> {
  const method = (options.method ?? (options.body === undefined ? "GET" : "POST")).toUpperCase();
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const token = options.token === undefined ? ADMIN_TOKEN : options.token;
  if (token !== null) headers.cookie = `mytv_session=${token}`;
  if (method !== "GET" && method !== "HEAD") {
    const csrf = options.csrf === undefined
      ? (token === USER_TOKEN ? USER_CSRF : ADMIN_CSRF)
      : options.csrf;
    if (csrf !== null) headers["x-csrf-token"] = csrf;
  }
  if (options.origin) headers.origin = options.origin;
  if (options.body !== undefined) headers["content-type"] = "application/json";

  const request = new Request(`https://mytv.test${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  try {
    const response = await hppRoutes(request, env, path);
    if (!response) throw new HttpError(404, "not_found", "接口不存在");
    return response;
  } catch (error) {
    return handleError(error);
  }
}

async function install(options: {
  id?: string;
  code?: string;
  apiHost?: unknown;
  mediaHost?: unknown;
  confirmedGeneral?: unknown;
  token?: string | null;
  csrf?: string | null;
} = {}): Promise<{ response: Response; body: Json }> {
  const response = await api("/api/admin/hpp", {
    method: "POST",
    token: options.token,
    csrf: options.csrf,
    body: {
      code: options.code ?? pluginCode({ id: options.id ?? "demo" }),
      apiHost: options.apiHost === undefined ? "api.example" : options.apiHost,
      mediaHost: options.mediaHost === undefined ? "cdn.example" : options.mediaHost,
      confirmedGeneral: options.confirmedGeneral === undefined ? true : options.confirmedGeneral,
    },
  });
  return { response, body: await jsonOf(response) };
}

async function patchEnabled(
  id: string,
  enabled: boolean,
  options: Omit<ApiOptions, "method" | "body"> = {},
): Promise<Response> {
  return await api(`/api/admin/hpp/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: { enabled },
    ...options,
  });
}

async function configurePlugin(
  id: string,
  body: Json,
  options: Omit<ApiOptions, "method" | "body"> = {},
): Promise<Response> {
  return await api(`/api/admin/hpp/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body,
    ...options,
  });
}

async function installAndEnable(options: {
  id: string;
  apiHost?: string;
  mediaHost?: string;
  code?: string;
}): Promise<{ id: string; code: string }> {
  const code = options.code ?? pluginCode({ id: options.id });
  const created = await install({
    id: options.id,
    code,
    apiHost: options.apiHost === undefined ? "api.example" : options.apiHost,
    mediaHost: options.mediaHost === undefined ? "cdn.example" : options.mediaHost,
  });
  expect(created.response.status).toBe(201);
  const id = created.body.plugin.id as string;
  const enabled = await patchEnabled(id, true);
  expect(enabled.status).toBe(200);
  return { id, code };
}

const PUBLIC_DNS_V4 = "93.184.216.34";
const PUBLIC_DNS_V6 = "2606:2800:220:1:248:1893:25c8:1946";

function publicDohResponse(url: URL): Response {
  const type = url.searchParams.get("type") === "AAAA" ? "AAAA" : "A";
  const name = url.searchParams.get("name") || "api.example";
  return Response.json({
    Status: 0,
    Answer: [{
      name,
      type: type === "A" ? 1 : 28,
      data: type === "A" ? PUBLIC_DNS_V4 : PUBLIC_DNS_V6,
    }],
  });
}

function stubFetch(
  handler: (url: URL, init?: any) => Promise<Response> | Response,
  dohHandler: (url: URL, init?: any) => Promise<Response> | Response = publicDohResponse,
) {
  const mock = vi.fn(async (input: any, init?: any) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") return await dohHandler(url, init);
    return await handler(url, init);
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

function pluginCalls(mock: { mock: { calls: any[][] } }) {
  return mock.mock.calls
    .map(([input, init]) => ({ url: new URL(String(input)), init }))
    .filter(({ url }) => url.hostname !== "cloudflare-dns.com");
}

function dohCalls(mock: { mock: { calls: any[][] } }) {
  return mock.mock.calls
    .map(([input, init]) => ({ url: new URL(String(input)), init }))
    .filter(({ url }) => url.hostname === "cloudflare-dns.com");
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  db.exec(readFileSync("migrations/0011_hpp.sql", "utf8"));

  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', ?, 0, 1, 1)`,
  ).run("admin", "admin", "admin");
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', ?, 0, 1, 1)`,
  ).run("member", "member", "user");
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'admin', ?, 1, ?)`,
  ).run(await sha256Hex(ADMIN_TOKEN), ADMIN_CSRF, Date.now() + 600_000);
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'member', ?, 1, ?)`,
  ).run(await sha256Hex(USER_TOKEN), USER_CSRF, Date.now() + 600_000);

  d1 = new SqliteD1(db);
  env = { DB: d1 as unknown as D1Database } as unknown as Env;
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new Error("unexpected fetch");
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.close();
});

describe("HPP 路由认证、方法与 CSRF", () => {
  it("管理端要求管理员，普通端要求登录；已匹配路径的非法方法返回 405", async () => {
    expect((await api("/api/admin/hpp", { token: null })).status).toBe(401);
    expect((await api("/api/admin/hpp", { token: USER_TOKEN })).status).toBe(403);
    expect((await api("/api/admin/hpp")).status).toBe(200);

    expect((await api("/api/hpp", { token: null })).status).toBe(401);
    expect((await api("/api/hpp", { token: USER_TOKEN })).status).toBe(200);

    expect((await api("/api/hpp/missing", { token: null })).status).toBe(401);
    expect((await api("/api/hpp/missing", { token: USER_TOKEN })).status).toBe(404);

    expect((await api("/api/admin/hpp/preview", { method: "GET" })).status).toBe(405);
    expect((await api("/api/admin/hpp/123", { method: "PUT", body: {} })).status).toBe(405);
    expect((await api("/api/hpp/x/http", { method: "GET", token: USER_TOKEN })).status).toBe(405);

    const unknown = new Request("https://mytv.test/api/unknown");
    expect(await hppRoutes(unknown, env, "/api/unknown")).toBeNull();
  });

  it("所有写操作严格校验 CSRF（及同源），失败时不触发上游或数据库写入", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("must not fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    const previewBody = { url: "https://raw.example/plugin.js" };
    expect((await api("/api/admin/hpp/preview", { body: previewBody, csrf: null })).status).toBe(403);
    expect((await api("/api/admin/hpp/preview", { body: previewBody, csrf: "wrong" })).status).toBe(403);
    expect((await api("/api/admin/hpp/preview", { body: previewBody, origin: "https://evil.example" })).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();

    const body = {
      code: pluginCode({ id: "csrf-test" }),
      apiHost: "api.example",
      mediaHost: "cdn.example",
      confirmedGeneral: true,
    };
    expect((await api("/api/admin/hpp", { body, csrf: null })).status).toBe(403);
    expect((await api("/api/admin/hpp", { body, csrf: "wrong" })).status).toBe(403);
    expect((await api("/api/admin/hpp", { body, origin: "https://evil.example" })).status).toBe(403);
    expect(db.prepare("SELECT COUNT(*) AS n FROM hpp_plugins").get()).toEqual({ n: 0 });

    const installed = await install({ id: "csrf-target" });
    expect(installed.response.status).toBe(201);
    const id = installed.body.plugin.id as string;

    expect((await api(`/api/admin/hpp/${id}`, {
      method: "PATCH",
      body: { enabled: true },
      csrf: null,
    })).status).toBe(403);
    expect((await api(`/api/admin/hpp/${id}`, {
      method: "PATCH",
      body: { enabled: true },
      csrf: "wrong",
    })).status).toBe(403);
    expect((await api(`/api/admin/hpp/${id}`, { method: "DELETE", csrf: null })).status).toBe(403);
    expect(db.prepare("SELECT enabled FROM hpp_plugins WHERE id = ?").get(id)).toEqual({ enabled: 0 });

    const httpBody = { url: "https://api.example/data", method: "GET", responseType: "json" };
    expect((await api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      csrf: null,
      body: httpBody,
    })).status).toBe(403);
    expect((await api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      csrf: "wrong",
      body: httpBody,
    })).status).toBe(403);
    expect((await api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      origin: "https://evil.example",
      body: httpBody,
    })).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("HPP 安装、静态校验与存储", () => {
  it("安装普通插件：规范化主机、随机 UUID、默认停用、pluginId 去重，响应不回显 code", async () => {
    const secretCode = `${pluginCode({ id: "demo", name: "Demo Plugin", version: "1.2.3" })}\n// SECRET_BODY_ONLY_IN_DB`;
    const response = await api("/api/admin/hpp", {
      body: {
        code: secretCode,
        apiHost: " API.Example.:443 ",
        mediaHost: " CDN.Example. ",
        confirmedGeneral: true,
        // 客户端夹带的这些字段不得影响默认停用、也不得落库。
        enabled: true,
        meta: { id: "evil", mature: true },
      },
    });
    expect(response.status).toBe(201);
    const created = await jsonOf(response);
    expect(created.plugin).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      pluginId: "demo",
      name: "Demo Plugin",
      version: "1.2.3",
      enabled: false,
      apiHost: "api.example",
      mediaHost: "cdn.example",
    });
    expect(created.plugin.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(JSON.stringify(created)).not.toContain("SECRET_BODY_ONLY_IN_DB");
    expect(JSON.stringify(created)).not.toContain("export const meta");

    const row = db.prepare("SELECT * FROM hpp_plugins WHERE id = ?").get(created.plugin.id) as Record<string, any>;
    expect(row).toMatchObject({
      plugin_id: "demo",
      name: "Demo Plugin",
      version: "1.2.3",
      api_host: "api.example",
      media_host: "cdn.example",
      code: secretCode,
      enabled: 0,
      created_by: "admin",
    });

    const adminList = await jsonOf(await api("/api/admin/hpp"));
    expect(adminList).toEqual({ plugins: [{...created.plugin,revision:1,originalName:"Demo Plugin",reviewedRating:"general"}] });
    expect(JSON.stringify(adminList)).not.toContain("SECRET_BODY_ONLY_IN_DB");

    // 禁用状态下普通用户不可见、不可取代码
    const userList = await jsonOf(await api("/api/hpp", { token: USER_TOKEN }));
    expect(userList).toEqual({ plugins: [] });
    expect((await api(`/api/hpp/${created.plugin.id}`, { token: USER_TOKEN })).status).toBe(404);

    // pluginId 去重（包括大小写差异）
    const duplicate = await install({
      code: pluginCode({ id: "demo", name: "Another", version: "9.9.9" }),
      apiHost: "other.example",
      mediaHost: "",
    });
    expect(duplicate.response.status).toBe(409);
    expect(duplicate.body.error.code).toBe("hpp_plugin_exists");

    // 空 apiHost / mediaHost 合法；新 pluginId 产生不同随机 UUID
    const second = await install({ id: "second", apiHost: "", mediaHost: "" });
    expect(second.response.status).toBe(201);
    expect(second.body.plugin.id).not.toBe(created.plugin.id);
    expect(second.body.plugin.apiHost).toBe("");
    expect(second.body.plugin.mediaHost).toBe("");
    expect(db.prepare("SELECT COUNT(*) AS n FROM hpp_plugins").get()).toEqual({ n: 2 });
  });

  it("成人声明仅隔离入库，未知/非法 meta 与未确认安装仍拒绝", async () => {
    const adult = await install({ id: "adult", code: pluginCode({ id: "adult", mature: true }) });
    expect(adult.response.status).toBe(201);
    expect(adult.body.plugin.enabled).toBe(false);
    const adultId = adult.body.plugin.id;
    expect((await jsonOf(await api(`/api/admin/hpp/${adultId}`))).plugin).toMatchObject({ reviewedRating: "adult", originalMature: true });
    expect((await patchEnabled(adultId, true)).status).toBe(409);
    expect((await api(`/api/hpp/${adultId}`, { token: USER_TOKEN })).status).toBe(404);
    const downgrade = await api(`/api/admin/hpp/${adultId}`, { method: "PATCH", body: { action: "rating", revision: 1, reviewedRating: "general" } });
    expect(downgrade.status).toBe(409);

    const unknownMaturity = await install({ id: "unknown-maturity", code: pluginCode({ id: "unknown-maturity", mature: null }) });
    expect(unknownMaturity.response.status).toBe(422);
    expect(unknownMaturity.body.error.code).toBe("invalid_hpp_meta");

    const plainScript = await install({ id: "plain", code: "console.log('not a plugin');" });
    expect(plainScript.response.status).toBe(422);
    expect(plainScript.body.error.code).toBe("invalid_hpp_meta");

    const dynamicMeta = await install({ id: "dynamic", code: "export const meta = buildMeta();" });
    expect(dynamicMeta.response.status).toBe(422);
    expect(dynamicMeta.body.error.code).toBe("invalid_hpp_meta");

    const mutatedMeta = await install({
      id: "mutated",
      code: [
        'export const meta = { id: "mutated", name: "Mutated", version: "1.0.0", protocol: 1, mature: false };',
        "meta.mature = true;",
        "export default function(hg) { return hg; }",
      ].join("\n"),
    });
    expect(mutatedMeta.response.status).toBe(422);
    expect(mutatedMeta.body.error.code).toBe("invalid_hpp_meta");

    const postInitMutation = await install({
      id: "post-init",
      code: [
        'export const meta = { id: "post-init", name: "Post Init", version: "1.0.0", protocol: 1, mature: false };',
        'export default function(hg) { meta.mature = true; return hg; }',
      ].join("\n"),
    });
    expect(postInitMutation.response.status).toBe(422);
    expect(postInitMutation.body.error.code).toBe("invalid_hpp_meta");

    const unconfirmed = await install({ id: "unconfirmed", confirmedGeneral: false });
    expect(unconfirmed.response.status).toBe(400);
    expect(unconfirmed.body.error.code).toBe("hpp_confirmation_required");

    const missingConfirm = await api("/api/admin/hpp", {
      body: { code: pluginCode({ id: "missing-confirm" }), apiHost: "", mediaHost: "" },
    });
    expect(missingConfirm.status).toBe(400);

    const missingCode = await api("/api/admin/hpp", {
      body: { apiHost: "", mediaHost: "", confirmedGeneral: true },
    });
    expect(missingCode.status).toBe(400);

    expect(db.prepare("SELECT COUNT(*) AS n FROM hpp_plugins").get()).toEqual({ n: 1 });
  });

  it("管理员分级变更使用 revision 审计，受限自动停用且恢复普通不自动启用", async () => {
    const created = await install({ id: "rating-flow" });
    const id = created.body.plugin.id;
    expect((await patchEnabled(id, true)).status).toBe(200);
    const mixed = await api(`/api/admin/hpp/${id}`, { method: "PATCH", body: { action: "rating", revision: 2, reviewedRating: "mixed" } });
    expect((await jsonOf(mixed)).plugin).toMatchObject({ enabled: false, reviewedRating: "mixed", revision: 3 });
    expect((await patchEnabled(id, true)).status).toBe(409);
    const general = await api(`/api/admin/hpp/${id}`, { method: "PATCH", body: { action: "rating", revision: 3, reviewedRating: "general" } });
    expect((await jsonOf(general)).plugin).toMatchObject({ enabled: false, reviewedRating: "general", revision: 4 });
    expect((await patchEnabled(id, true)).status).toBe(200);
  });

  it("apiHost/mediaHost 只存精确 HTTPS 主机名，拒绝通配符、端口、路径、凭据和私网地址", async () => {
    const ok = await install({
      id: "host-ok",
      apiHost: "API.Example.:443",
      mediaHost: "CDN.Example.",
    });
    expect(ok.response.status).toBe(201);
    expect(ok.body.plugin).toMatchObject({ apiHost: "api.example", mediaHost: "cdn.example" });
    expect(normalizeHppHost("", "apiHost")).toBe("");
    expect(normalizeHppHost(" CDN.Example.:443 ", "mediaHost")).toBe("cdn.example");

    const badHosts = [
      "*.example.com",
      "api.example:8443",
      "api.example/path",
      "api.example?x=1",
      "api.example#frag",
      "user:pass@api.example",
      "https://api.example",
      "127.0.0.1",
      "10.0.0.1",
      "localhost",
      "api.example:443:443",
      "com.cn",
    ];
    for (const bad of badHosts) {
      const asApi = await install({ id: "bad-api", apiHost: bad, mediaHost: "" });
      expect(asApi.response.status, `apiHost=${bad}`).toBe(400);
      const asMedia = await install({ id: "bad-media", apiHost: "", mediaHost: bad });
      expect(asMedia.response.status, `mediaHost=${bad}`).toBe(400);
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM hpp_plugins WHERE plugin_id LIKE 'bad-%'").get()).toEqual({ n: 0 });
  });

  it("code 按 UTF-8 字节严格限制 256 KiB（精确边界允许）", async () => {
    const base = pluginCode({ id: "exact-limit" });
    const baseBytes = new TextEncoder().encode(base).byteLength;
    const exact = base + " ".repeat(MAX_HPP_CODE_BYTES - baseBytes);
    expect(new TextEncoder().encode(exact).byteLength).toBe(MAX_HPP_CODE_BYTES);

    const exactRes = await install({ code: exact });
    expect(exactRes.response.status).toBe(201);

    const overAscii = base + " ".repeat(MAX_HPP_CODE_BYTES - baseBytes + 1);
    const overRes = await install({ id: "over-ascii", code: overAscii });
    expect(overRes.response.status).toBe(413);
    expect(overRes.body.error.code).toBe("hpp_code_too_large");

    // 字符数远小于 256K，但 UTF-8 字节数超过 256 KiB。
    const multibyte = "测".repeat(Math.ceil((MAX_HPP_CODE_BYTES + 1) / 3));
    expect(multibyte.length).toBeLessThan(MAX_HPP_CODE_BYTES);
    expect(new TextEncoder().encode(multibyte).byteLength).toBeGreaterThan(MAX_HPP_CODE_BYTES);
    const multibyteRes = await install({ id: "over-utf8", code: multibyte });
    expect(multibyteRes.response.status).toBe(413);
    expect(multibyteRes.body.error.code).toBe("hpp_code_too_large");

    expect(db.prepare("SELECT COUNT(*) AS n FROM hpp_plugins").get()).toEqual({ n: 1 });
  });
});

describe("HPP 启停、用户可见性与固定 404", () => {
  it("默认停用，最多同时启用至配置上限；停用后用户接口统一 404；卸载后不再列出", async () => {
    const installedIds: string[] = [];
    for (let i = 0; i < MAX_ENABLED_HPP_PLUGINS + 1; i += 1) {
      const result = await install({ id: `plug-${i}`, apiHost: "api.example", mediaHost: "cdn.example" });
      expect(result.response.status).toBe(201);
      expect(result.body.plugin.enabled).toBe(false);
      installedIds.push(result.body.plugin.id as string);
    }
    expect(new Set(installedIds).size).toBe(MAX_ENABLED_HPP_PLUGINS + 1);

    expect((await jsonOf(await api("/api/hpp", { token: USER_TOKEN }))).plugins).toEqual([]);
    expect((await api(`/api/hpp/${installedIds[0]}`, { token: USER_TOKEN })).status).toBe(404);

    for (let i = 0; i < MAX_ENABLED_HPP_PLUGINS; i += 1) {
      const res = await patchEnabled(installedIds[i], true);
      expect(res.status).toBe(200);
      expect((await jsonOf(res)).plugin.enabled).toBe(true);
    }

    const userList = await jsonOf(await api("/api/hpp", { token: USER_TOKEN }));
    expect(userList.plugins).toHaveLength(MAX_ENABLED_HPP_PLUGINS);
    expect(userList.plugins.find((p: Json) => p.id === installedIds[0])).toEqual({
      id: installedIds[0],
      pluginId: "plug-0",
      name: "Demo Plugin",
      version: "1.0.0",
      apiHost: "api.example",
      mediaHost: "cdn.example",
    });
    expect(JSON.stringify(userList)).not.toContain("HPP_PLUGIN_BODY");

    const codeRes = await api(`/api/hpp/${installedIds[0]}`, { token: USER_TOKEN });
    expect(codeRes.status).toBe(200);
    expect(await jsonOf(codeRes)).toEqual({ code: pluginCode({ id: "plug-0" }) });

    // 超出上限的插件启用被拒绝，仍保持停用且对普通用户 404。
    const overLimit = await patchEnabled(installedIds[MAX_ENABLED_HPP_PLUGINS], true);
    expect(overLimit.status).toBe(409);
    expect((await jsonOf(overLimit)).error.code).toBe("hpp_enabled_limit");
    expect(db.prepare("SELECT enabled FROM hpp_plugins WHERE id = ?").get(installedIds[MAX_ENABLED_HPP_PLUGINS])).toEqual({ enabled: 0 });
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'hpp.update' AND target_id = ?")
        .get(installedIds[MAX_ENABLED_HPP_PLUGINS]),
    ).toEqual({ n: 0 });
    expect((await api(`/api/hpp/${installedIds[MAX_ENABLED_HPP_PLUGINS]}`, { token: USER_TOKEN })).status).toBe(404);

    // 已启用插件重复启用是幂等的。
    expect((await patchEnabled(installedIds[1], true)).status).toBe(200);

    // 停用后用户列表隐藏、取代码与受限 HTTP 均统一 404。
    const disabled = await patchEnabled(installedIds[0], false);
    expect(disabled.status).toBe(200);
    expect((await jsonOf(disabled)).plugin.enabled).toBe(false);
    const disabledUser = await api(`/api/hpp/${installedIds[0]}`, { token: USER_TOKEN });
    expect(disabledUser.status).toBe(404);
    expect(await jsonOf(disabledUser)).toEqual({
      error: { code: "hpp_not_found", message: "HPP 插件不存在" },
    });

    // 释放一个启用名额后，超出上限的插件可以启用。
    expect((await patchEnabled(installedIds[MAX_ENABLED_HPP_PLUGINS], true)).status).toBe(200);

    const fixed404 = { error: { code: "hpp_not_found", message: "HPP 插件不存在" } };
    const unknownId = "00000000-0000-4000-8000-000000000000";
    const unknownPatch = await patchEnabled(unknownId, true);
    expect(unknownPatch.status).toBe(404);
    expect(await jsonOf(unknownPatch)).toEqual(fixed404);
    const unknownDelete = await api(`/api/admin/hpp/${unknownId}`, { method: "DELETE" });
    expect(unknownDelete.status).toBe(404);
    expect(await jsonOf(unknownDelete)).toEqual(fixed404);
    const unknownUser = await api(`/api/hpp/${unknownId}`, { token: USER_TOKEN });
    expect(unknownUser.status).toBe(404);
    expect(await jsonOf(unknownUser)).toEqual(fixed404);

    expect((await api(`/api/admin/hpp/${installedIds[1]}`, {
      method: "PATCH",
      body: { enabled: 1 },
    })).status).toBe(400);

    const adminListBeforeDelete = await jsonOf(await api("/api/admin/hpp"));
    expect(adminListBeforeDelete.plugins.find((p: Json) => p.id === installedIds[1])).toMatchObject({
      pluginId: "plug-1",
      enabled: true,
    });
    expect(JSON.stringify(adminListBeforeDelete)).not.toContain("HPP_PLUGIN_BODY");

    const deleted = await api(`/api/admin/hpp/${installedIds[MAX_ENABLED_HPP_PLUGINS]}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect(await jsonOf(deleted)).toEqual({ ok: true });
    const adminListAfterDelete = await jsonOf(await api("/api/admin/hpp"));
    expect(adminListAfterDelete.plugins.find((p: Json) => p.id === installedIds[MAX_ENABLED_HPP_PLUGINS])).toBeUndefined();
    const deleteAgain = await api(`/api/admin/hpp/${installedIds[MAX_ENABLED_HPP_PLUGINS]}`, { method: "DELETE" });
    expect(deleteAgain.status).toBe(404);
    expect(await jsonOf(deleteAgain)).toEqual(fixed404);
  });
});

describe("管理员 HPP 详情与配置", () => {
  it("GET /api/admin/hpp/:id 返回 originalName 与 revision；显示名可修改、清空恢复原名", async () => {
    const installed = await install({
      id: "detail-plugin",
      code: pluginCode({ id: "detail-plugin", name: "Original Name", version: "1.2.3" }),
      apiHost: "api.example",
      mediaHost: "cdn.example",
    });
    expect(installed.response.status).toBe(201);
    const id = installed.body.plugin.id as string;

    expect((await api(`/api/admin/hpp/${id}`, { token: null })).status).toBe(401);
    expect((await api(`/api/admin/hpp/${id}`, { token: USER_TOKEN })).status).toBe(403);
    const initialRes = await api(`/api/admin/hpp/${id}`);
    expect(initialRes.status).toBe(200);
    const initial = await jsonOf(initialRes);
    expect(initial.plugin).toEqual({
      ...installed.body.plugin,
      originalName: "Original Name",
      revision: 1,
      reviewedRating: "general",
      originalMature: false,
    });
    expect(JSON.stringify(initial)).not.toContain("HPP_PLUGIN_BODY_detail-plugin");
    expect(JSON.stringify(initial)).not.toContain("export const meta");

    // 旧启停接口保持可用，并使后续配置表单持有的旧 revision 失效。
    expect((await patchEnabled(id, true)).status).toBe(200);
    const enabled = await jsonOf(await api(`/api/admin/hpp/${id}`));
    expect(enabled.plugin).toMatchObject({ enabled: true, originalName: "Original Name", revision: 2 });

    // 仅改显示名、主机规范化后未变化，不要求停用或确认主机。
    const renamedRes = await configurePlugin(id, {
      action: "configure",
      revision: 2,
      displayName: "  自定义名称  ",
      apiHost: " API.Example.:443 ",
      mediaHost: "cdn.example",
      confirmedHosts: false,
    });
    expect(renamedRes.status).toBe(200);
    const renamed = await jsonOf(renamedRes);
    expect(renamed.plugin).toEqual({
      id,
      pluginId: "detail-plugin",
      name: "自定义名称",
      originalName: "Original Name",
      version: "1.2.3",
      enabled: true,
      apiHost: "api.example",
      mediaHost: "cdn.example",
      revision: 3,
      reviewedRating: "general",
      originalMature: false,
    });
    expect((await jsonOf(await api("/api/hpp", { token: USER_TOKEN }))).plugins[0].name).toBe("自定义名称");

    // displayName 为空（或纯空白）时从原始代码声明恢复，而不是从旧 name 列猜。
    const restoredRes = await configurePlugin(id, {
      action: "configure",
      revision: 3,
      displayName: "   ",
      apiHost: "api.example",
      mediaHost: "cdn.example",
      confirmedHosts: false,
    });
    expect(restoredRes.status).toBe(200);
    const restored = await jsonOf(restoredRes);
    expect(restored.plugin).toMatchObject({
      name: "Original Name",
      originalName: "Original Name",
      enabled: true,
      revision: 4,
    });
    expect(db.prepare("SELECT name, version, code FROM hpp_plugins WHERE id = ?").get(id)).toMatchObject({
      name: "Original Name",
      version: "1.2.3",
      code: pluginCode({ id: "detail-plugin", name: "Original Name", version: "1.2.3" }),
    });

    const audits = db.prepare(
      "SELECT action, detail FROM audit_log WHERE target_id = ? AND action = 'hpp.configure' ORDER BY created_at ASC, rowid ASC",
    ).all(id) as Array<{ action: string; detail: string }>;
    expect(audits).toHaveLength(2);
    expect(JSON.parse(audits[0].detail)).toMatchObject({
      pluginId: "detail-plugin",
      revision: 2,
      hostChanged: false,
      confirmedHosts: false,
      enabled: true,
      before: { name: "Original Name", enabled: true },
      after: { name: "自定义名称", enabled: true },
    });
    expect(JSON.parse(audits[1].detail)).toMatchObject({
      revision: 3,
      before: { name: "自定义名称" },
      after: { name: "Original Name" },
    });
  });

  it("修改主机必须先停用并显式确认，保存后保持停用，并复用精确主机规则", async () => {
    const installed = await install({
      id: "host-config",
      apiHost: "api.old.example",
      mediaHost: "cdn.old.example",
    });
    const id = installed.body.plugin.id as string;
    expect((await patchEnabled(id, true)).status).toBe(200);
    expect((await jsonOf(await api(`/api/admin/hpp/${id}`))).plugin.revision).toBe(2);

    const whileEnabled = await configurePlugin(id, {
      action: "configure",
      revision: 2,
      displayName: "Demo Plugin",
      apiHost: "api.new.example",
      mediaHost: "cdn.old.example",
      confirmedHosts: true,
    });
    expect(whileEnabled.status).toBe(409);
    expect((await jsonOf(whileEnabled)).error.code).toBe("hpp_plugin_enabled");
    expect(db.prepare("SELECT api_host, enabled FROM hpp_plugins WHERE id = ?").get(id)).toEqual({
      api_host: "api.old.example",
      enabled: 1,
    });

    expect((await patchEnabled(id, false)).status).toBe(200);
    expect(db.prepare("SELECT enabled FROM hpp_plugins WHERE id = ?").get(id)).toEqual({ enabled: 0 });
    const before = await jsonOf(await api(`/api/admin/hpp/${id}`));
    expect(before.plugin.revision).toBe(3);

    const unconfirmed = await configurePlugin(id, {
      action: "configure",
      revision: 3,
      displayName: "Demo Plugin",
      apiHost: "api.new.example",
      mediaHost: "cdn.new.example",
      confirmedHosts: false,
    });
    expect(unconfirmed.status).toBe(400);
    expect((await jsonOf(unconfirmed)).error.code).toBe("hpp_host_confirmation_required");
    expect(db.prepare("SELECT api_host, media_host, enabled FROM hpp_plugins WHERE id = ?").get(id)).toEqual({
      api_host: "api.old.example",
      media_host: "cdn.old.example",
      enabled: 0,
    });

    const changed = await configurePlugin(id, {
      action: "configure",
      revision: 3,
      displayName: "Demo Plugin",
      apiHost: " API.New.Example.:443 ",
      mediaHost: "CDN.New.Example.",
      confirmedHosts: true,
    });
    expect(changed.status).toBe(200);
    const changedBody = await jsonOf(changed);
    expect(changedBody.plugin).toMatchObject({
      apiHost: "api.new.example",
      mediaHost: "cdn.new.example",
      enabled: false,
      revision: 4,
    });
    expect(db.prepare("SELECT api_host, media_host, enabled FROM hpp_plugins WHERE id = ?").get(id)).toEqual({
      api_host: "api.new.example",
      media_host: "cdn.new.example",
      enabled: 0,
    });

    const audit = db.prepare(
      "SELECT detail FROM audit_log WHERE target_id = ? AND action = 'hpp.configure' ORDER BY rowid DESC LIMIT 1",
    ).get(id) as { detail: string };
    expect(JSON.parse(audit.detail)).toMatchObject({
      revision: 3,
      hostChanged: true,
      confirmedHosts: true,
      changedFields: ["apiHost", "mediaHost"],
      before: { apiHost: "api.old.example", mediaHost: "cdn.old.example", enabled: false },
      after: { apiHost: "api.new.example", mediaHost: "cdn.new.example", enabled: false },
    });

    // 清空主机同样属于缩小授权范围，也必须停用后显式确认。
    const clearUnconfirmed = await configurePlugin(id, {
      action: "configure",
      revision: 4,
      displayName: "Demo Plugin",
      apiHost: "api.new.example",
      mediaHost: "",
      confirmedHosts: false,
    });
    expect(clearUnconfirmed.status).toBe(400);
    const cleared = await configurePlugin(id, {
      action: "configure",
      revision: 4,
      displayName: "Demo Plugin",
      apiHost: "api.new.example",
      mediaHost: "",
      confirmedHosts: true,
    });
    expect(cleared.status).toBe(200);
    expect((await jsonOf(cleared)).plugin).toMatchObject({ mediaHost: "", enabled: false, revision: 5 });

    for (const badHost of ["127.0.0.1", "*.example", "api.example:8443", "http://api.example", "api.example/path"]) {
      const invalid = await configurePlugin(id, {
        action: "configure",
        revision: 5,
        displayName: "Demo Plugin",
        apiHost: badHost,
        mediaHost: "",
        confirmedHosts: true,
      });
      expect(invalid.status).toBe(400);
      expect((await jsonOf(invalid)).error.code).toBe("invalid_hpp_api_host");
    }
    expect((await jsonOf(await api(`/api/admin/hpp/${id}`))).plugin.revision).toBe(5);
  });

  it("revision 冲突、额外/不可变字段和非法配置值均被拒绝且不写入", async () => {
    const installed = await install({
      id: "lock-plugin",
      code: pluginCode({ id: "lock-plugin", name: "Lock Plugin", version: "1.0.0" }),
      apiHost: "api.example",
      mediaHost: "cdn.example",
    });
    const id = installed.body.plugin.id as string;
    const first = await configurePlugin(id, {
      action: "configure",
      revision: 1,
      displayName: "First Name",
      apiHost: "api.example",
      mediaHost: "cdn.example",
      confirmedHosts: false,
    });
    expect(first.status).toBe(200);
    expect((await jsonOf(first)).plugin.revision).toBe(2);

    const stale = await configurePlugin(id, {
      action: "configure",
      revision: 1,
      displayName: "Stale Name",
      apiHost: "api.example",
      mediaHost: "cdn.example",
      confirmedHosts: false,
    });
    expect(stale.status).toBe(409);
    expect((await jsonOf(stale)).error.code).toBe("hpp_configure_conflict");
    expect(db.prepare("SELECT name, version, plugin_id, enabled FROM hpp_plugins WHERE id = ?").get(id)).toEqual({
      name: "First Name",
      version: "1.0.0",
      plugin_id: "lock-plugin",
      enabled: 0,
    });
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE target_id = ? AND action = 'hpp.configure'").get(id),
    ).toEqual({ n: 1 });

    const baseConfigure = {
      action: "configure",
      revision: 2,
      displayName: "First Name",
      apiHost: "api.example",
      mediaHost: "cdn.example",
      confirmedHosts: false,
    };
    for (const extra of [
      { id: "other-id" },
      { pluginId: "other-plugin" },
      { code: pluginCode({ id: "evil", mature: true }) },
      { version: "9.9.9" },
      { protocol: 2 },
      { mature: true },
      { enabled: true },
    ]) {
      const rejected = await configurePlugin(id, { ...baseConfigure, ...extra });
      expect(rejected.status).toBe(400);
      expect((await jsonOf(rejected)).error.code).toBe("invalid_body");
    }
    const legacyWithExtra = await api(`/api/admin/hpp/${id}`, {
      method: "PATCH",
      body: { enabled: true, code: "ignored" },
    });
    expect(legacyWithExtra.status).toBe(400);
    expect((await jsonOf(legacyWithExtra)).error.code).toBe("invalid_body");

    const invalidBodies: Array<[Json, string]> = [
      [{ ...baseConfigure, action: "enable" }, "invalid_action"],
      [{ ...baseConfigure, revision: "2" }, "invalid_hpp_revision"],
      [{ ...baseConfigure, revision: -1 }, "invalid_hpp_revision"],
      [{ ...baseConfigure, revision: 2.5 }, "invalid_hpp_revision"],
      [{ ...baseConfigure, displayName: 5 }, "invalid_hpp_display_name"],
      [{ ...baseConfigure, displayName: "bad\nname" }, "invalid_hpp_display_name"],
      [{ ...baseConfigure, displayName: "n".repeat(161) }, "invalid_hpp_display_name"],
      [{ ...baseConfigure, confirmedHosts: "true" }, "invalid_hpp_confirmed_hosts"],
    ];
    for (const [body, code] of invalidBodies) {
      const rejected = await configurePlugin(id, body);
      expect(rejected.status).toBe(400);
      expect((await jsonOf(rejected)).error.code).toBe(code);
    }

    const row = db.prepare(
      "SELECT plugin_id, name, version, api_host, media_host, enabled, code FROM hpp_plugins WHERE id = ?",
    ).get(id) as Record<string, unknown>;
    expect(row).toEqual({
      plugin_id: "lock-plugin",
      name: "First Name",
      version: "1.0.0",
      api_host: "api.example",
      media_host: "cdn.example",
      enabled: 0,
      code: pluginCode({ id: "lock-plugin", name: "Lock Plugin", version: "1.0.0" }),
    });
    expect((await jsonOf(await api(`/api/admin/hpp/${id}`))).plugin.revision).toBe(2);
  });

  it("配置审计写入失败时状态与 revision 一起回滚，并返回固定 503", async () => {
    const installed = await install({ id: "configure-audit" });
    const id = installed.body.plugin.id as string;
    db.exec(`
      CREATE TRIGGER fail_hpp_configure_audit
      BEFORE INSERT ON audit_log
      BEGIN
        SELECT RAISE(ABORT, 'audit failure');
      END;
    `);
    const failed = await configurePlugin(id, {
      action: "configure",
      revision: 1,
      displayName: "Must Roll Back",
      apiHost: "api.example",
      mediaHost: "cdn.example",
      confirmedHosts: false,
    });
    expect(failed.status).toBe(503);
    expect((await jsonOf(failed)).error.code).toBe("hpp_storage_unavailable");
    expect(db.prepare("SELECT name, updated_at FROM hpp_plugins WHERE id = ?").get(id)).toEqual({
      name: "Demo Plugin",
      updated_at: expect.any(Number),
    });
    expect((await jsonOf(await api(`/api/admin/hpp/${id}`))).plugin).toMatchObject({
      name: "Demo Plugin",
      originalName: "Demo Plugin",
      revision: 1,
    });
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE target_id = ? AND action = 'hpp.configure'").get(id),
    ).toEqual({ n: 0 });

    db.exec("DROP TRIGGER fail_hpp_configure_audit;");
    const retried = await configurePlugin(id, {
      action: "configure",
      revision: 1,
      displayName: "Must Roll Back",
      apiHost: "api.example",
      mediaHost: "cdn.example",
      confirmedHosts: false,
    });
    expect(retried.status).toBe(200);
    expect((await jsonOf(retried)).plugin).toMatchObject({ name: "Must Roll Back", revision: 2 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE target_id = ?").get(id)).toEqual({ n: 2 });
  });
});

describe("POST /api/admin/hpp/preview", () => {
  it("经 inspectionUrl 与 safeFetchText 读取 GitHub .js，只返回 {code}", async () => {
    const code = pluginCode({ id: "preview-demo" });
    const blob = "https://github.com/acme/repo/blob/main/plugins/preview-demo.js?plain=1#L3";
    const raw = "https://raw.githubusercontent.com/acme/repo/main/plugins/preview-demo.js";
    const fetchMock = stubFetch((url, init) => {
      if (url.hostname === "cloudflare-dns.com") return Response.json({ Answer: [] });
      expect(url.href).toBe(raw);
      expect(init?.method ?? "GET").toBe("GET");
      expect(init?.redirect).toBe("manual");
      const headers = new Headers(init?.headers);
      expect(headers.has("cookie")).toBe(false);
      expect(headers.has("authorization")).toBe(false);
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(code, { status: 200, headers: { "content-type": "text/javascript" } });
    });

    const response = await api("/api/admin/hpp/preview", { body: { url: blob } });
    expect(response.status).toBe(200);
    expect(await jsonOf(response)).toMatchObject({ code, compatibility:{admitted:true} });
    const calls = pluginCalls(fetchMock);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.href).toBe(raw);
    const forwardedHeaders = new Headers(calls[0].init?.headers);
    expect(forwardedHeaders.has("cookie")).toBe(false);
    expect(forwardedHeaders.has("authorization")).toBe(false);
  });

  it("拒绝非 HTTPS、非 .js、凭据、私网地址，且不泄露 URL 或凭据", async () => {
    const fetchMock = stubFetch(() => {
      throw new Error("must not fetch");
    });
    const cases: Array<{ url: unknown }> = [
      { url: "http://raw.example/plugin.js" },
      { url: "https://raw.example/plugin.json" },
      { url: "https://raw.example/plugins/plugin.jsx" },
      { url: "https://127.0.0.1/plugin.js" },
      { url: "https://10.0.0.1/plugin.js" },
      { url: "https://user:super-secret@raw.example/plugin.js" },
      { url: 42 },
      { url: "" },
    ];
    for (const { url } of cases) {
      const res = await api("/api/admin/hpp/preview", { body: { url } });
      expect(res.status, `url=${String(url)}`).toBe(400);
      const serialized = JSON.stringify(await jsonOf(res));
      expect(serialized).not.toContain("super-secret");
      expect(serialized).not.toContain("raw.example");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("拒绝超限文本、上游错误和重定向，错误不回显上游正文或 URL", async () => {
    const oversized = "x".repeat(MAX_HPP_CODE_BYTES + 1);
    const url = "https://raw.example/plugin.js";
    let mode: "oversize" | "error" | "redirect" = "oversize";
    const fetchMock = stubFetch((requestUrl) => {
      if (requestUrl.hostname === "cloudflare-dns.com") return Response.json({ Answer: [] });
      if (mode === "oversize") return new Response(oversized, { status: 200 });
      if (mode === "error") return new Response("SECRET_UPSTREAM_BODY", { status: 500 });
      return Response.redirect("http://127.0.0.1/redirected.js", 302);
    });

    const overRes = await api("/api/admin/hpp/preview", { body: { url } });
    expect(overRes.status).toBe(413);
    const overBody = await jsonOf(overRes);
    expect(overBody.error.code).toBe("hpp_code_too_large");
    expect(JSON.stringify(overBody)).not.toContain(url);
    expect(JSON.stringify(overBody)).not.toContain("SECRET_UPSTREAM_BODY");

    mode = "error";
    const errorRes = await api("/api/admin/hpp/preview", { body: { url } });
    expect(errorRes.status).toBe(502);
    const errorBody = await jsonOf(errorRes);
    expect(JSON.stringify(errorBody)).not.toContain("SECRET_UPSTREAM_BODY");
    expect(JSON.stringify(errorBody)).not.toContain(url);

    mode = "redirect";
    const before = fetchMock.mock.calls.length;
    const redirectRes = await api("/api/admin/hpp/preview", { body: { url } });
    expect(redirectRes.status).toBe(400);
    const redirectBody = await jsonOf(redirectRes);
    expect(JSON.stringify(redirectBody)).not.toContain("127.0.0.1");
    expect(JSON.stringify(redirectBody)).not.toContain(url);
    const requested = fetchMock.mock.calls.map(([input]) => new URL(String(input)));
    expect(fetchMock.mock.calls.length).toBeGreaterThan(before);
    expect(requested.some((u) => u.hostname === "127.0.0.1")).toBe(false);
  });
});

describe("POST /api/hpp/:id/http 受限代理", () => {
  it("支持 GET/HEAD/POST、json/text/arrayBuffer，并只转发白名单请求头与固定响应头", async () => {
    const { id } = await installAndEnable({ id: "http-ok" });
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const fetchMock = stubFetch((url, init) => {
      calls.push({ url, init });
      if (init?.method === "POST") {
        return new Response("plain result", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8", "set-cookie": "secret=1" },
        });
      }
      if (init?.method === "HEAD") {
        return new Response(new Uint8Array([0, 1, 254, 255]), {
          status: 200,
          headers: { "content-type": "application/octet-stream", "set-cookie": "sid=upstream-secret" },
        });
      }
      return new Response(JSON.stringify({ items: [1, 2] }), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "set-cookie": "sid=upstream-secret; HttpOnly",
          "x-upstream-secret": "hidden-header",
        },
      });
    });

    const response = await api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      headers: {
        authorization: "Bearer inbound-secret",
        "x-custom": "should-not-forward",
      },
      body: {
        url: "https://api.example:443/v1/items?q=1",
        method: "GET",
        headers: { Accept: "application/json", "Content-Type": "application/json; charset=utf-8" },
        body: null,
        responseType: "json",
      },
    });
    expect(response.status).toBe(200);
    const body = await jsonOf(response);
    expect(body).toEqual({
      status: 200,
      ok: true,
      data: { items: [1, 2] },
      headers: { "content-type": "application/json; charset=utf-8" },
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("set-cookie");
    expect(serialized).not.toContain("sid=upstream-secret");
    expect(serialized).not.toContain("hidden-header");
    expect(serialized).not.toContain("inbound-secret");
    expect(pluginCalls(fetchMock)).toHaveLength(1);
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.redirect).toBe("manual");
    expect(calls[0].init.body).toBeUndefined();
    const getHeaders = new Headers(calls[0].init.headers);
    expect(getHeaders.get("accept")).toBe("application/json");
    expect(getHeaders.get("content-type")).toBe("application/json; charset=utf-8");
    expect(getHeaders.get("accept-encoding")).toBe("identity");
    expect(getHeaders.get("user-agent")).toBe("MyTV-HPP/0.9");
    expect(getHeaders.has("cookie")).toBe(false);
    expect(getHeaders.has("authorization")).toBe(false);
    expect(getHeaders.has("x-custom")).toBe(false);

    const postText = "hello 插件";
    const textRes = await api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      body: {
        url: "https://api.example/plain",
        method: "POST",
        headers: { "content-type": "text/plain; charset=utf-8" },
        body: postText,
        responseType: "text",
      },
    });
    expect(textRes.status).toBe(200);
    expect(await jsonOf(textRes)).toEqual({
      status: 200,
      ok: true,
      data: "plain result",
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
    expect(calls[1].init.method).toBe("POST");
    expect(calls[1].init.body).toBe(postText);
    expect(new Headers(calls[1].init.headers).get("content-type")).toBe("text/plain; charset=utf-8");

    const binRes = await api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      body: {
        url: "https://api.example/binary",
        method: "HEAD",
        headers: {},
        body: null,
        responseType: "arrayBuffer",
      },
    });
    expect(binRes.status).toBe(200);
    const binBody = await jsonOf(binRes);
    expect(binBody).toEqual({
      status: 200,
      ok: true,
      bodyBase64: Buffer.from([0, 1, 254, 255]).toString("base64"),
      headers: { "content-type": "application/octet-stream" },
    });
    expect(Object.prototype.hasOwnProperty.call(binBody, "data")).toBe(false);
    expect(calls[2].init.method).toBe("HEAD");
    expect(calls[2].init.body).toBeUndefined();
    expect(pluginCalls(fetchMock)).toHaveLength(3);
  });

  it("严格拒绝非法方法、非 POST 请求体、越界 POST 体、非白名单请求头和未知字段", async () => {
    const { id } = await installAndEnable({ id: "http-syntax" });
    const fetchMock = vi.fn(async () => {
      throw new Error("must not fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    const call = (body: Record<string, unknown>) => api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      body,
    });
    const base = {
      url: "https://api.example/ok",
      method: "GET",
      headers: {},
      body: null,
      responseType: "text",
    };

    for (const method of ["DELETE", "PUT", "PATCH", "OPTIONS", ""]) {
      expect((await call({ ...base, method })).status, method).toBe(400);
    }
    expect((await call({ url: base.url, responseType: "text" })).status).toBe(400);
    expect((await call({ ...base, body: "not-json" })).status).toBe(400);
    expect((await call({ ...base, method: "POST", body: 42 })).status).toBe(400);
    expect((await call({ ...base, method: "POST", body: "x".repeat(256 * 1024 + 1) })).status).toBe(413);
    expect((await call({ ...base, method: "POST", body: "测".repeat(87_382) })).status).toBe(413);
    for (const headers of [
      { cookie: "sid=1" },
      { authorization: "Bearer secret" },
      { origin: "https://mytv.test" },
      { "x-csrf-token": "csrf" },
      { "content-type": "application/json", Cookie: "dup=1" },
    ]) {
      expect((await call({ ...base, headers })).status).toBe(400);
    }
    expect((await call({ ...base, cookie: "body=cookie" })).status).toBe(400);
    expect((await call({ ...base, responseType: "xml" })).status).toBe(400);
    expect((await call({ ...base, responseType: "blob" })).status).toBe(400);
    expect((await call({ ...base, responseType: undefined })).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("每次查 D1 确认 enabled；停用后旧授权立即失败；未知/停用统一 404", async () => {
    const { id } = await installAndEnable({ id: "http-disable" });
    const fetchMock = stubFetch(() => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));

    const first = await api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      body: { url: "https://api.example/ok", method: "GET", responseType: "json" },
    });
    expect(first.status).toBe(200);
    expect(pluginCalls(fetchMock)).toHaveLength(1);

    expect((await patchEnabled(id, false)).status).toBe(200);

    const fixed404 = { error: { code: "hpp_not_found", message: "HPP 插件不存在" } };
    const second = await api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      body: { url: "https://api.example/ok", method: "GET", responseType: "json" },
    });
    expect(second.status).toBe(404);
    expect(await jsonOf(second)).toEqual(fixed404);
    expect(pluginCalls(fetchMock)).toHaveLength(1);

    // 停用后即使请求体无效也统一 404（先查库确认 enabled）
    const disabledInvalid = await api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      body: { url: "not-a-url", method: "GET", responseType: "json" },
    });
    expect(disabledInvalid.status).toBe(404);
    expect(await jsonOf(disabledInvalid)).toEqual(fixed404);

    expect((await api(`/api/hpp/${id}`, { token: USER_TOKEN })).status).toBe(404);
    expect((await jsonOf(await api("/api/hpp", { token: USER_TOKEN }))).plugins).toEqual([]);

    const unknown = await api("/api/hpp/00000000-0000-4000-8000-000000000000/http", {
      token: USER_TOKEN,
      body: { url: "https://api.example/ok", method: "GET", responseType: "json" },
    });
    expect(unknown.status).toBe(404);
    expect(await jsonOf(unknown)).toEqual(fixed404);

    const { id: secondId } = await installAndEnable({ id: "http-invalid-type" });
    for (const responseType of ["xml", "", 1]) {
      const res = await api(`/api/hpp/${secondId}/http`, {
        token: USER_TOKEN,
        body: { url: "https://api.example/ok", method: "GET", responseType },
      });
      expect(res.status).toBe(400);
    }
    const missingType = await api(`/api/hpp/${secondId}/http`, {
      token: USER_TOKEN,
      body: { url: "https://api.example/ok", method: "GET" },
    });
    expect(missingType.status).toBe(400);
    expect(pluginCalls(fetchMock)).toHaveLength(1);
  });

  it("拒绝非 HTTPS、凭据、非标准端口、子域名和空 apiHost，且错误不回显凭据", async () => {
    const { id } = await installAndEnable({ id: "http-host", apiHost: "api.example", mediaHost: "" });
    const { id: emptyApiId } = await installAndEnable({ id: "http-empty-api", apiHost: "", mediaHost: "" });
    const fetchMock = vi.fn(async () => {
      throw new Error("must not fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    const cases: Array<{ url: string; status: number }> = [
      { url: "http://api.example/data", status: 400 },
      { url: "https://user:pass@api.example/data", status: 400 },
      { url: "https://api.example:8443/data", status: 400 },
      { url: "https://api.example:80/data", status: 400 },
      { url: "https://evil.example/data", status: 403 },
      { url: "https://sub.api.example/data", status: 403 },
      { url: "https://api.example./data", status: 403 },
      { url: "https://api.example.evil.test/data", status: 403 },
      { url: "not-a-url", status: 400 },
      { url: "", status: 400 },
    ];
    for (const { url, status } of cases) {
      const res = await api(`/api/hpp/${id}/http`, {
        token: USER_TOKEN,
        body: { url, method: "GET", responseType: "text" },
      });
      expect(res.status, url).toBe(status);
      const serialized = JSON.stringify(await jsonOf(res));
      expect(serialized).not.toContain("user:pass");
      expect(serialized).not.toContain("evil.example");
    }
    const emptyApi = await api(`/api/hpp/${emptyApiId}/http`, {
      token: USER_TOKEN,
      body: { url: "https://api.example/data", method: "GET", responseType: "text" },
    });
    expect(emptyApi.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("拒绝重定向、非 200 与无效 JSON，错误不泄露上游正文或 URL", async () => {
    const { id } = await installAndEnable({ id: "http-errors" });
    let mode: "redirect" | "status" | "json" = "redirect";
    const fetchMock = stubFetch(() => {
      if (mode === "redirect") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/leak?token=SECRET_LOCATION" },
        });
      }
      if (mode === "status") {
        return new Response("SECRET_UPSTREAM_BODY", { status: 500 });
      }
      return new Response("not-json SECRET_BAD_JSON", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const check = async (expectedCode: string, expectedStatus: number) => {
      const res = await api(`/api/hpp/${id}/http`, {
        token: USER_TOKEN,
        body: {
          url: "https://api.example/secret-endpoint?token=SECRET_QUERY",
          method: "GET",
          responseType: "json",
        },
      });
      expect(res.status).toBe(expectedStatus);
      const serialized = JSON.stringify(await jsonOf(res));
      expect(serialized).toContain(expectedCode);
      expect(serialized).not.toContain("SECRET_UPSTREAM_BODY");
      expect(serialized).not.toContain("SECRET_BAD_JSON");
      expect(serialized).not.toContain("SECRET_LOCATION");
      expect(serialized).not.toContain("SECRET_QUERY");
      expect(serialized).not.toContain("evil.example");
      expect(serialized).not.toContain("secret-endpoint");
    };

    await check("hpp_redirect_blocked", 502);
    expect(pluginCalls(fetchMock)).toHaveLength(1);
    expect(pluginCalls(fetchMock)[0].init?.redirect).toBe("manual");

    mode = "status";
    await check("hpp_http_failed", 502);
    mode = "json";
    await check("hpp_invalid_response", 502);
    expect(pluginCalls(fetchMock)).toHaveLength(3);
  });

  it("响应超过 2 MiB 时提前取消且不读完整流；超时返回固定 504", async () => {
    const { id } = await installAndEnable({ id: "http-size" });

    let pullsDeclared = 0;
    let cancelledDeclared = false;
    const declaredStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullsDeclared += 1;
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelledDeclared = true;
      },
    }, { highWaterMark: 0 });
    const fetchDeclared = stubFetch(() => new Response(declaredStream, {
      status: 200,
      headers: {
        "content-type": "text/plain",
        "content-length": String(MAX_HPP_RESPONSE_BYTES + 1),
      },
    }));
    const declaredRes = await api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      body: { url: "https://api.example/large", method: "GET", responseType: "text" },
    });
    expect(declaredRes.status).toBe(413);
    expect((await jsonOf(declaredRes)).error.code).toBe("hpp_response_too_large");
    expect(pullsDeclared).toBe(0);
    expect(cancelledDeclared).toBe(true);
    expect(pluginCalls(fetchDeclared)).toHaveLength(1);

    const chunk = new Uint8Array(512 * 1024);
    const totalChunks = 10;
    let pullsStream = 0;
    let cancelledStream = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pullsStream >= totalChunks) {
          controller.close();
          return;
        }
        pullsStream += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelledStream = true;
      },
    }, { highWaterMark: 0 });
    const fetchStream = stubFetch(() => new Response(stream, {
      status: 200,
      headers: { "content-type": "text/plain" },
    }));
    const streamRes = await api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      body: { url: "https://api.example/stream", method: "GET", responseType: "text" },
    });
    expect(streamRes.status).toBe(413);
    expect((await jsonOf(streamRes)).error.code).toBe("hpp_response_too_large");
    expect(cancelledStream).toBe(true);
    expect(pullsStream).toBeGreaterThanOrEqual(4);
    expect(pullsStream).toBeLessThan(totalChunks);
    expect(pluginCalls(fetchStream)).toHaveLength(1);

    vi.useFakeTimers();
    try {
      let fetchStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        fetchStarted = resolve;
      });
      const fetchTimeout = vi.fn((input: unknown, init?: { signal?: AbortSignal }) => {
        const requestUrl = new URL(String(input));
        if (requestUrl.hostname === "cloudflare-dns.com") {
          return Promise.resolve(publicDohResponse(requestUrl));
        }
        fetchStarted();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      });
      vi.stubGlobal("fetch", fetchTimeout);
      const pending = api(`/api/hpp/${id}/http`, {
        token: USER_TOKEN,
        body: { url: "https://api.example/slow", method: "GET", responseType: "text" },
      });
      await started;
      await vi.advanceTimersByTimeAsync(HPP_HTTP_TIMEOUT_MS + 1);
      const timeoutRes = await pending;
      expect(timeoutRes.status).toBe(504);
      expect((await jsonOf(timeoutRes)).error.code).toBe("hpp_http_timeout");
      expect(pluginCalls(fetchTimeout)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("hppMediaPolicy", () => {
  it("每次调用重新查库，精确匹配 HTTPS 默认端口且拒绝 userinfo、空 mediaHost 与停用插件", async () => {
    const fetchMock = stubFetch(() => {
      throw new Error("media policy must only issue DoH checks");
    });
    const { id } = await installAndEnable({
      id: "media-plugin",
      apiHost: "",
      mediaHost: " CDN.Example.:443 ",
    });

    const beforeQueries = d1.queries.length;
    const policy = await hppMediaPolicy(env, id);
    expect(d1.queries.length).toBeGreaterThan(beforeQueries);
    expect(d1.queries.at(-1)).toMatch(/FROM hpp_plugins[\s\S]*WHERE id = \? AND enabled = 1/);

    expect(await policy(new URL("https://cdn.example/a.m3u8"))).toBe(true);
    expect(await policy(new URL("https://cdn.example:443/a.m3u8"))).toBe(true);
    expect(await policy(new URL("https://cdn.example/video?token=1#frag"))).toBe(true);
    expect(dohCalls(fetchMock).length).toBeGreaterThanOrEqual(6);
    expect(pluginCalls(fetchMock)).toHaveLength(0);

    expect(await policy(new URL("https://sub.cdn.example/a.m3u8"))).toBe(false);
    expect(await policy(new URL("http://cdn.example/a.m3u8"))).toBe(false);
    expect(await policy(new URL("https://cdn.example:8443/a.m3u8"))).toBe(false);
    expect(await policy(new URL("https://user:pass@cdn.example/a.m3u8"))).toBe(false);
    expect(await policy(new URL("https://cdn.example./a.m3u8"))).toBe(false);
    expect(await policy(new URL("https://cdn.example.evil.test/a.m3u8"))).toBe(false);

    // 直接改库停用后，新调用必须重新查 D1 并返回恒 false；旧回调只是旧快照。
    db.prepare("UPDATE hpp_plugins SET enabled = 0 WHERE id = ?").run(id);
    const beforeDisabledQuery = d1.queries.length;
    const disabledPolicy = await hppMediaPolicy(env, id);
    expect(d1.queries.length).toBeGreaterThan(beforeDisabledQuery);
    expect(await disabledPolicy(new URL("https://cdn.example/a.m3u8"))).toBe(false);
    expect(await policy(new URL("https://cdn.example/a.m3u8"))).toBe(true);

    db.prepare("UPDATE hpp_plugins SET enabled = 1 WHERE id = ?").run(id);
    const reenabledPolicy = await hppMediaPolicy(env, id);
    expect(await reenabledPolicy(new URL("https://cdn.example/a.m3u8"))).toBe(true);

    const empty = await install({ id: "media-empty", apiHost: "", mediaHost: "" });
    expect(empty.response.status).toBe(201);
    expect((await patchEnabled(empty.body.plugin.id, true)).status).toBe(200);
    const emptyPolicy = await hppMediaPolicy(env, empty.body.plugin.id);
    expect(await emptyPolicy(new URL("https://cdn.example/a.m3u8"))).toBe(false);

    const unknownPolicy = await hppMediaPolicy(env, "00000000-0000-4000-8000-000000000000");
    expect(await unknownPolicy(new URL("https://cdn.example/a.m3u8"))).toBe(false);
  });

  it("DoH 失败关闭：私网、IPv6 映射、503、无答案和超时均返回 false", async () => {
    const { id } = await installAndEnable({ id: "media-dns", apiHost: "", mediaHost: "cdn.example" });
    const mode = { kind: "public" as "public" | "private-v4" | "mapped-v6" | "503" | "empty" | "timeout" };
    const fetchMock = stubFetch(
      () => {
        throw new Error("must not issue media fetch");
      },
      async (url, init) => {
        if (mode.kind === "public") return publicDohResponse(url);
        if (mode.kind === "503") return new Response(null, { status: 503 });
        if (mode.kind === "empty") return Response.json({ Status: 0, Answer: [] });
        if (mode.kind === "timeout") {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        const type = url.searchParams.get("type");
        if (mode.kind === "private-v4") {
          return Response.json(type === "A"
            ? { Status: 0, Answer: [{ type: 1, data: "10.0.0.8" }] }
            : { Status: 0, Answer: [] });
        }
        return Response.json(type === "A"
          ? { Status: 0, Answer: [] }
          : { Status: 0, Answer: [{ type: 28, data: "::ffff:127.0.0.1" }] });
      },
    );
    const policy = await hppMediaPolicy(env, id);
    expect(await policy(new URL("https://cdn.example/video"))).toBe(true);

    for (const kind of ["private-v4", "mapped-v6", "503", "empty"] as const) {
      mode.kind = kind;
      expect(await policy(new URL("https://cdn.example/video")), kind).toBe(false);
    }
    mode.kind = "timeout";
    const before = fetchMock.mock.calls.length;
    vi.useFakeTimers();
    try {
      const pending = policy(new URL("https://cdn.example/video"));
      await vi.advanceTimersByTimeAsync(HPP_DOH_TIMEOUT_MS + 1);
      expect(await pending).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(fetchMock.mock.calls.length).toBeGreaterThan(before);
    expect(pluginCalls(fetchMock)).toHaveLength(0);
  });
});

describe("migrations/0011_hpp.sql", () => {
  it("定义 hpp_plugins 及代码字节、唯一性与启停 CHECK 约束", () => {
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'hpp_plugins'").get(),
    ).toEqual({ name: "hpp_plugins" });

    const insert = db.prepare(
      `INSERT INTO hpp_plugins
         (id, plugin_id, name, version, api_host, media_host, code, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, 1)`,
    );
    insert.run("id-1", "schema-demo", "Schema Demo", "1.0.0", "api.example", "cdn.example", "code", 1);
    expect(() => insert.run("id-2", "SCHEMA-DEMO", "Other", "1.0.0", "", "", "code", 0))
      .toThrow(/UNIQUE/);
    expect(() => insert.run("id-3", "schema-enabled", "Enabled", "1.0.0", "", "", "code", 2))
      .toThrow(/CHECK/);
    expect(() => insert.run(
      "id-4",
      "schema-large",
      "Large",
      "1.0.0",
      "",
      "",
      "x".repeat(MAX_HPP_CODE_BYTES + 1),
      0,
    )).toThrow(/CHECK/);
    expect(() => insert.run("id-5", "", "Empty", "1.0.0", "", "", "code", 0))
      .toThrow(/CHECK/);
    insert.run("id-6", "schema-exact", "Exact", "1.0.0", "", "", "x".repeat(MAX_HPP_CODE_BYTES), 0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM hpp_plugins").get()).toEqual({ n: 2 });
  });
});

describe("HPP 出站 DoH 失败关闭", () => {
  type DnsMode = "ok" | "one-503" | "503" | "empty" | "private-v4" | "link-local-v4" | "reserved-v6" | "mapped-v6" | "timeout";

  it("DoH 503、无答案、私网、链路本地和 IPv6 映射答案均在请求上游前拒绝", async () => {
    const { id } = await installAndEnable({ id: "http-dns", apiHost: "api.example", mediaHost: "" });
    let targetCalls = 0;
    let mode: DnsMode = "ok";
    let timeoutLookupStarted!: () => void;
    const timeoutLookup = new Promise<void>((resolve) => {
      timeoutLookupStarted = resolve;
    });
    const fetchMock = stubFetch(
      () => {
        targetCalls += 1;
        return Response.json({ ok: true });
      },
      async (url, init) => {
        const type = url.searchParams.get("type") === "AAAA" ? "AAAA" : "A";
        if (mode === "ok") {
          return Response.json(type === "A"
            ? { Status: 0, Answer: [{ type: 1, data: PUBLIC_DNS_V4 }] }
            : { Status: 0, Answer: [] });
        }
        if (mode === "one-503") {
          return type === "AAAA"
            ? new Response(null, { status: 503 })
            : Response.json({ Status: 0, Answer: [{ type: 1, data: PUBLIC_DNS_V4 }] });
        }
        if (mode === "503") return new Response(null, { status: 503 });
        if (mode === "empty") return Response.json({ Status: 0, Answer: [] });
        if (mode === "private-v4") {
          return Response.json(type === "A"
            ? { Status: 0, Answer: [{ type: 1, data: "10.20.30.40" }] }
            : { Status: 0, Answer: [] });
        }
        if (mode === "link-local-v4") {
          return Response.json(type === "A"
            ? { Status: 0, Answer: [{ type: 1, data: "169.254.169.254" }] }
            : { Status: 0, Answer: [] });
        }
        if (mode === "reserved-v6") {
          return Response.json(type === "A"
            ? { Status: 0, Answer: [] }
            : { Status: 0, Answer: [{ type: 28, data: "fe80::1" }] });
        }
        if (mode === "mapped-v6") {
          return Response.json(type === "A"
            ? { Status: 0, Answer: [] }
            : { Status: 0, Answer: [{ type: 28, data: "::ffff:127.0.0.1" }] });
        }
        timeoutLookupStarted();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    );

    const call = () => api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      body: { url: "https://api.example/v1/data", method: "GET", responseType: "json" },
    });

    // 只有 A 记录、AAAA 查询为空是正常公网域名，应当放行。
    const ok = await call();
    expect(ok.status).toBe(200);
    expect(targetCalls).toBe(1);

    const rejections: Array<[DnsMode, number, string]> = [
      ["one-503", 502, "hpp_dns_unavailable"],
      ["503", 502, "hpp_dns_unavailable"],
      ["empty", 502, "hpp_dns_unavailable"],
      ["private-v4", 403, "hpp_host_not_allowed"],
      ["link-local-v4", 403, "hpp_host_not_allowed"],
      ["reserved-v6", 403, "hpp_host_not_allowed"],
      ["mapped-v6", 403, "hpp_host_not_allowed"],
    ];
    for (const [nextMode, status, code] of rejections) {
      mode = nextMode;
      const before = targetCalls;
      const response = await call();
      expect(response.status, nextMode).toBe(status);
      expect((await jsonOf(response)).error.code, nextMode).toBe(code);
      expect(targetCalls, nextMode).toBe(before);
    }

    mode = "timeout";
    vi.useFakeTimers();
    try {
      const before = targetCalls;
      const pending = call();
      await timeoutLookup;
      await vi.advanceTimersByTimeAsync(HPP_DOH_TIMEOUT_MS + 1);
      const timeoutResponse = await pending;
      expect(timeoutResponse.status).toBe(502);
      expect((await jsonOf(timeoutResponse)).error.code).toBe("hpp_dns_unavailable");
      expect(targetCalls).toBe(before);
    } finally {
      vi.useRealTimers();
    }

    expect(pluginCalls(fetchMock)).toHaveLength(1);
  });
});

describe("HPP 服务端 D1 请求预算", () => {
  it("并发 UPSERT 原子计数、固定窗口边界重置，并按用户和插件隔离", async () => {
    const first = await install({ id: "rate-plugin-a" });
    const second = await install({ id: "rate-plugin-b" });
    expect(first.response.status).toBe(201);
    expect(second.response.status).toBe(201);
    const pluginA = first.body.plugin.id as string;
    const pluginB = second.body.plugin.id as string;
    const start = 1_000_000;

    const attempts = await Promise.allSettled(
      Array.from({ length: HPP_RATE_MAX_REQUESTS + 20 }, () =>
        consumeHppRequestBudget(env, "admin", pluginA, start)),
    );
    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(HPP_RATE_MAX_REQUESTS);
    const rejected = attempts.filter((result) => result.status === "rejected");
    expect(rejected).toHaveLength(20);
    for (const result of rejected) {
      if (result.status === "rejected") {
        expect(result.reason).toBeInstanceOf(HttpError);
        expect(result.reason).toMatchObject({ status: 429, code: "hpp_rate_limited" });
      }
    }
    expect(
      db.prepare("SELECT requests, window_started_at FROM hpp_rate_limits WHERE user_id = ? AND plugin_id = ?")
        .get("admin", pluginA),
    ).toEqual({ requests: HPP_RATE_MAX_REQUESTS, window_started_at: start });

    await expect(
      consumeHppRequestBudget(env, "admin", pluginA, start + HPP_RATE_WINDOW_MS - 1),
    ).rejects.toMatchObject({ status: 429, code: "hpp_rate_limited" });

    expect(await consumeHppRequestBudget(
      env,
      "admin",
      pluginA,
      start + HPP_RATE_WINDOW_MS,
    )).toEqual({ requests: 1, windowStartedAt: start + HPP_RATE_WINDOW_MS });

    // 同一插件不受其他用户预算影响，同一用户也不受其他插件预算影响。
    expect(await consumeHppRequestBudget(
      env,
      "member",
      pluginA,
      start + HPP_RATE_WINDOW_MS,
    )).toEqual({ requests: 1, windowStartedAt: start + HPP_RATE_WINDOW_MS });
    expect(await consumeHppRequestBudget(
      env,
      "admin",
      pluginB,
      start + HPP_RATE_WINDOW_MS,
    )).toEqual({ requests: 1, windowStartedAt: start + HPP_RATE_WINDOW_MS });
  });

  it("并发路由请求恰好放行 60 次，超限固定 429，不触发 DoH 或上游请求", async () => {
    const { id } = await installAndEnable({ id: "http-rate", apiHost: "api.example", mediaHost: "" });
    const fetchMock = stubFetch(() => Response.json({ ok: true }));
    const responses = await Promise.all(
      Array.from({ length: HPP_RATE_MAX_REQUESTS + 5 }, () =>
        api(`/api/hpp/${id}/http`, {
          token: USER_TOKEN,
          body: { url: "https://api.example/v1/rate", method: "GET", responseType: "json" },
        })),
    );
    expect(responses.filter((response) => response.status === 200)).toHaveLength(HPP_RATE_MAX_REQUESTS);
    const limited = responses.filter((response) => response.status === 429);
    expect(limited).toHaveLength(5);
    for (const response of limited) {
      expect(await jsonOf(response)).toEqual({
        error: { code: "hpp_rate_limited", message: "HPP 请求过于频繁，请稍后再试" },
      });
    }
    expect(pluginCalls(fetchMock)).toHaveLength(HPP_RATE_MAX_REQUESTS);
    expect(dohCalls(fetchMock)).toHaveLength(HPP_RATE_MAX_REQUESTS * 2);
    expect(
      db.prepare("SELECT requests FROM hpp_rate_limits WHERE user_id = ? AND plugin_id = ?")
        .get("member", id),
    ).toEqual({ requests: HPP_RATE_MAX_REQUESTS });
  });

  it("限流表缺失时 fail-closed 返回 503 且不请求上游", async () => {
    const { id } = await installAndEnable({ id: "http-rate-missing", apiHost: "api.example", mediaHost: "" });
    db.exec("DROP TABLE hpp_rate_limits");
    const fetchMock = stubFetch(() => {
      throw new Error("must not fetch upstream");
    });
    const response = await api(`/api/hpp/${id}/http`, {
      token: USER_TOKEN,
      body: { url: "https://api.example/v1/data", method: "GET", responseType: "json" },
    });
    expect(response.status).toBe(503);
    expect((await jsonOf(response)).error.code).toBe("hpp_storage_unavailable");
    expect(pluginCalls(fetchMock)).toHaveLength(0);
    expect(dohCalls(fetchMock)).toHaveLength(0);
  });
});

describe("HPP 插件写操作与 audit_log 原子提交", () => {
  it("安装、启停、卸载各自在单个 batch 中提交插件状态与审计，重复安装不留半提交", async () => {
    const before = d1.batchCount;
    const created = await install({ id: "audit-ok" });
    expect(created.response.status).toBe(201);
    const id = created.body.plugin.id as string;
    expect(d1.batchCount).toBe(before + 1);

    const duplicate = await install({ id: "audit-ok" });
    expect(duplicate.response.status).toBe(409);
    expect(db.prepare("SELECT COUNT(*) AS n FROM hpp_plugins").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'hpp.install'").get()).toEqual({ n: 1 });

    expect((await patchEnabled(id, true)).status).toBe(200);
    expect((await patchEnabled(id, false)).status).toBe(200);
    const deleted = await api(`/api/admin/hpp/${id}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);

    const audits = db.prepare(
      "SELECT action, target_id, detail FROM audit_log WHERE target_id = ? ORDER BY created_at ASC, rowid ASC",
    ).all(id) as Array<{ action: string; target_id: string; detail: string }>;
    expect(audits.map((row) => row.action)).toEqual([
      "hpp.install",
      "hpp.update",
      "hpp.update",
      "hpp.uninstall",
    ]);
    expect(JSON.parse(audits[0].detail)).toMatchObject({ pluginId: "audit-ok", enabled: false });
    expect(JSON.parse(audits[1].detail)).toMatchObject({ enabled: true });
    expect(JSON.parse(audits[2].detail)).toMatchObject({ enabled: false });
    expect(JSON.parse(audits[3].detail)).toMatchObject({ pluginId: "audit-ok" });
    expect(d1.batchCount).toBe(before + 5);
  });

  it("audit_log 写入失败时 install/patch/delete 全部回滚并返回固定 503", async () => {
    db.exec(`
      CREATE TRIGGER fail_hpp_audit
      BEFORE INSERT ON audit_log
      BEGIN
        SELECT RAISE(ABORT, 'audit failure');
      END;
    `);

    const failedInstall = await install({ id: "audit-rollback" });
    expect(failedInstall.response.status).toBe(503);
    expect(failedInstall.body.error.code).toBe("hpp_storage_unavailable");
    expect(db.prepare("SELECT COUNT(*) AS n FROM hpp_plugins").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log").get()).toEqual({ n: 0 });

    db.exec("DROP TRIGGER fail_hpp_audit;");
    const installed = await install({ id: "audit-existing" });
    expect(installed.response.status).toBe(201);
    const id = installed.body.plugin.id as string;
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log").get()).toEqual({ n: 1 });

    db.exec(`
      CREATE TRIGGER fail_hpp_audit
      BEFORE INSERT ON audit_log
      BEGIN
        SELECT RAISE(ABORT, 'audit failure');
      END;
    `);

    const failedEnable = await patchEnabled(id, true);
    expect(failedEnable.status).toBe(503);
    expect((await jsonOf(failedEnable)).error.code).toBe("hpp_storage_unavailable");
    expect(db.prepare("SELECT enabled FROM hpp_plugins WHERE id = ?").get(id)).toEqual({ enabled: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log").get()).toEqual({ n: 1 });

    const failedDelete = await api(`/api/admin/hpp/${id}`, { method: "DELETE" });
    expect(failedDelete.status).toBe(503);
    expect((await jsonOf(failedDelete)).error.code).toBe("hpp_storage_unavailable");
    expect(db.prepare("SELECT enabled FROM hpp_plugins WHERE id = ?").get(id)).toEqual({ enabled: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log").get()).toEqual({ n: 1 });

    db.exec("DROP TRIGGER fail_hpp_audit;");
    expect((await patchEnabled(id, true)).status).toBe(200);
    expect((await api(`/api/admin/hpp/${id}`, { method: "DELETE" })).status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS n FROM hpp_plugins WHERE id = ?").get(id)).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log").get()).toEqual({ n: 3 });
  });
});

describe("migrations/0011_hpp.sql 幂等与限流表约束", () => {
  it("可重复执行，并约束主键、CHECK、外键级联及插件 ID 长度", () => {
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'hpp_rate_limits'").get(),
    ).toEqual({ name: "hpp_rate_limits" });
    expect(() => db.exec(readFileSync("migrations/0011_hpp.sql", "utf8"))).not.toThrow();

    const insertPlugin = db.prepare(
      `INSERT INTO hpp_plugins
         (id, plugin_id, name, version, api_host, media_host, code, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, 1, 1)`,
    );
    insertPlugin.run("rate-pk", "rate-plugin", "Rate Plugin", "1.0.0", "", "", "code");
    expect(() => insertPlugin.run("rate-too-long", "a".repeat(65), "Long", "1.0.0", "", "", "code"))
      .toThrow(/CHECK/);

    const insertRate = db.prepare(
      "INSERT INTO hpp_rate_limits (user_id, plugin_id, window_started_at, requests) VALUES (?, ?, ?, ?)",
    );
    insertRate.run("admin", "rate-pk", 100, 1);
    expect(() => insertRate.run("admin", "rate-pk", 100, 1)).toThrow(/UNIQUE|PRIMARY/);
    expect(() => insertRate.run("member", "rate-pk", 100, -1)).toThrow(/CHECK/);
    expect(() => insertRate.run("member", "missing-plugin", 100, 1)).toThrow(/FOREIGN KEY/);

    db.prepare("DELETE FROM hpp_plugins WHERE id = ?").run("rate-pk");
    expect(db.prepare("SELECT COUNT(*) AS n FROM hpp_rate_limits WHERE plugin_id = ?").get("rate-pk"))
      .toEqual({ n: 0 });
  });
});

describe("HPP 缺表 fail-closed", () => {
  it("hpp_plugins 缺失时列表为空、用户/管理操作拒绝、安装返回 503 且无上游请求", async () => {
    db.exec("DROP TABLE hpp_rate_limits");
    db.exec("DROP TABLE hpp_plugins");
    const fetchMock = vi.fn(async () => {
      throw new Error("must not fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(await jsonOf(await api("/api/admin/hpp"))).toEqual({ plugins: [] });
    expect(await jsonOf(await api("/api/hpp", { token: USER_TOKEN }))).toEqual({ plugins: [] });
    expect((await api("/api/hpp/missing", { token: USER_TOKEN })).status).toBe(404);
    expect((await api("/api/hpp/missing/http", {
      token: USER_TOKEN,
      body: { url: "https://api.example/data", method: "GET", responseType: "json" },
    })).status).toBe(404);
    expect((await patchEnabled("missing", true)).status).toBe(404);
    expect((await api("/api/admin/hpp/missing", { method: "DELETE" })).status).toBe(404);

    const installWhileMissing = await install({ id: "missing-table" });
    expect(installWhileMissing.response.status).toBe(503);
    expect(installWhileMissing.body.error.code).toBe("hpp_storage_unavailable");

    const policy = await hppMediaPolicy(env, "missing");
    expect(await policy(new URL("https://cdn.example/video"))).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("0.9.5 插件更新与本地覆盖", () => {
  it("保留安装身份和本地名称，拒绝越权、旧版、变更 ID、分级和过期修订", async () => {
    const response=await api("/api/admin/hpp",{body:{
      code:pluginCode({id:"updatable"}),displayName:"本地片库",
      apiHost:"",mediaHost:"cdn.example",confirmedGeneral:true,
    }});
    expect(response.status).toBe(201);
    const {plugin}=await jsonOf(response);
    expect(plugin.name).toBe("本地片库");
    const path="/api/admin/hpp/"+plugin.id;
    const detail=async()=> (await jsonOf(await api(path))).plugin;
    const before=await detail();
    const code=pluginCode({id:"updatable",version:"1.0.10",name:"新版名称"});
    const update={revision:before.revision,code,confirmedGeneral:true};
    const upgrade=(body:Json,extra:ApiOptions={})=>api(path+"/upgrade",{body,...extra});
    expect((await upgrade(update,{csrf:null})).status).toBe(403);
    expect((await upgrade(update,{token:USER_TOKEN})).status).toBe(403);
    expect((await upgrade({...update,mediaHost:"other.example"})).status).toBe(400);
    expect((await upgrade({...update,confirmedGeneral:false})).status).toBe(400);
    expect((await upgrade({...update,code:pluginCode({id:"other",version:"2.0.0"})})).status).toBe(422);
    expect((await upgrade({...update,code:pluginCode({id:"updatable",version:"2.0.0",mature:true})})).status).toBe(422);
    expect(await detail()).toEqual(before);
    const updated=await upgrade(update);
    expect(updated.status).toBe(200);
    expect((await jsonOf(updated)).plugin).toEqual({...before,name:"本地片库",originalName:"新版名称",version:"1.0.10",revision:before.revision+1});
    expect((await upgrade(update)).status).toBe(409);
    expect((await api(path,{method:"PATCH",body:{enabled:true,revision:before.revision}})).status).toBe(409);
    expect((await detail()).enabled).toBe(false);
    expect((await jsonOf(await api("/api/admin/hpp"))).plugins[0]).toMatchObject({originalName:"新版名称",name:"本地片库",revision:before.revision+1});
    expect((await upgrade({...update,revision:before.revision+1,code:pluginCode({id:"updatable",version:"1.0.9"})})).status).toBe(409);
    await patchEnabled(plugin.id,true);
    const enabled=await detail();
    expect((await upgrade({...update,revision:enabled.revision,code:pluginCode({id:"updatable",version:"2.0.0"})})).status).toBe(409);
    expect((await jsonOf(await api("/api/hpp/"+plugin.id))).code).toBe(code);
  });
});

describe("0.9.5.x 分级待审核与运行副本",()=>{
  it("未分级默认不安装，管理员确认绑定本版本原文，升级仍须重新复核",async()=>{
    const code=pluginCode({id:"review.me",mature:null});
    const input={code,apiHost:"",mediaHost:"media.example",confirmedGeneral:true};
    const post=(data:Json)=>api("/api/admin/hpp",{body:data});
    expect((await post(input)).status).toBe(422);
    expect((await post({...input,reviewedRating:"mixed"})).status).toBe(422);
    expect((await post({...input,reviewedRating:"general",confirmedGeneral:false})).status).toBe(400);
    expect((await post({...input,reviewedRating:"general",code:pluginCode({mature:true})})).status).toBe(422);
    expect((await post({...input,reviewedRating:"general",code:code+"\nsideEffect()"})).status).toBe(422);
    const created=await post({...input,reviewedRating:"general"});
    expect(created.status).toBe(201);
    const {plugin}=await jsonOf(created);
    expect(plugin.enabled).toBe(false);
    const id=plugin.id;
    const source=()=>db.prepare("SELECT code FROM hpp_plugins WHERE id=?").get(id);
    expect(source()).toEqual({code});
    const admin="/api/admin/hpp/"+id;
    expect((await jsonOf(await api(admin))).plugin.originalName).toBe("Demo Plugin");
    expect((await patchEnabled(id,true)).status).toBe(200);
    const runtime=await jsonOf(await api("/api/hpp/"+id,{token:USER_TOKEN}));
    expect(runtime.code).toContain("mature:false,");
    expect(source()).toEqual({code});
    await patchEnabled(id,false);
    const next={code:pluginCode({id:"review.me",mature:null,version:"1.1.0"}),confirmedGeneral:true,
      revision:(await jsonOf(await api(admin))).plugin.revision};
    expect((await api(admin+"/upgrade",{body:next})).status).toBe(422);
    expect((await api(admin+"/upgrade",{body:{...next,reviewedRating:"general"}})).status).toBe(200);
    expect(source()).toEqual({code:next.code});
    await patchEnabled(id,true);
    expect((await api("/api/hpp/"+id,{token:USER_TOKEN})).status).toBe(200);
    db.prepare("UPDATE hpp_plugins SET code=code||' ' WHERE id=?").run(id);
    expect((await api("/api/hpp/"+id,{token:USER_TOKEN})).status).toBe(404);
  });
});
