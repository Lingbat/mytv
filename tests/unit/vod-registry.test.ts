import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { HttpError } from "../../src/worker/lib/http";
import { sha256Hex } from "../../src/worker/lib/crypto";
import {
  createDynamic,
  listDynamic,
  normalizeCandidate,
} from "../../src/worker/lib/vod-registry";
import { vodAdminRoutes } from "../../src/worker/routes/vod-admin";

let db: DatabaseSync;
let env: Env;

class SqliteD1 {
  constructor(private readonly database: DatabaseSync) {}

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
        meta: {},
      }),
      run: async () => {
        const result = this.database.prepare(sql).run(...(args as never[]));
        return {
          success: true,
          results: [],
          meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
        };
      },
    };
    return statement;
  }
}

async function addUser(id: string, role: "admin" | "user"): Promise<void> {
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', ?, 0, 0, 0)`,
  ).run(id, `user_${id}`, role);
}

async function addSession(userId: string, token: string, csrf = "csrf"): Promise<void> {
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(await sha256Hex(token), userId, csrf, Date.now() - 1000, Date.now() + 600_000);
}

function makeEnv(database: DatabaseSync): Env {
  return { DB: new SqliteD1(database) as unknown as D1Database } as unknown as Env;
}

function adminRequest(
  path: string,
  method: "GET" | "POST" | "PATCH",
  body?: unknown,
  options: { token?: string | null; csrf?: string | null } = {},
): Request {
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? "admin-token" : options.token;
  if (token) headers.cookie = `mytv_session=${token}`;
  if (method !== "GET") {
    const csrf = options.csrf === undefined ? "csrf" : options.csrf;
    if (csrf !== null) headers["x-csrf-token"] = csrf;
  }
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://mytv.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function callAdmin(
  path: string,
  method: "GET" | "POST" | "PATCH",
  body?: unknown,
  options?: { token?: string | null; csrf?: string | null },
): Promise<Response | null> {
  return vodAdminRoutes(adminRequest(path, method, body, options), env, path);
}

const CANDIDATE = {
  url: "https://cms.example/api.php/provide/vod/",
  mediaHost: "cdn.example",
};

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  db.exec(readFileSync("migrations/0008_vod_sources.sql", "utf8"));
  await addUser("admin", "admin");
  await addUser("member", "user");
  await addSession("admin", "admin-token", "csrf");
  await addSession("member", "member-token", "csrf");
  env = makeEnv(db);
});

afterEach(() => db.close());

describe("候选规范化", () => {
  it("接受显式 JSON 与 XML 接口", () => {
    const jsonUrl = "https://cms.example/api.php/provide/vod/at/json/";
    const xmlUrl = "https://cms.example/api.php/provide/vod/at/xml/";
    expect(normalizeCandidate({url: jsonUrl, mediaHost: "cdn.example"}).url).toBe(jsonUrl);
    expect(normalizeCandidate({url: xmlUrl, mediaHost: "cdn.example"}).url).toBe(xmlUrl);
  });

  it("规范化 HTTPS MacCMS 基础接口和单一媒体主机名", () => {
    expect(normalizeCandidate({
      url: "https://CMS.EXAMPLE:443/api.php/provide/vod",
      mediaHost: " CDN.Example.:443 ",
    })).toEqual({
      url: "https://cms.example/api.php/provide/vod/",
      mediaHost: "cdn.example",
    });
    expect(normalizeCandidate({
      url: "https://cms.example/provide/vod/",
      mediaHost: "1.1.1.1",
    })).toEqual({
      url: "https://cms.example/provide/vod/",
      mediaHost: "1.1.1.1",
    });
    expect(normalizeCandidate({
      url: "https://cms.example./provide/vod",
      mediaHost: "cdn.example",
    })).toEqual({
      url: "https://cms.example/provide/vod/",
      mediaHost: "cdn.example",
    });
    expect(normalizeCandidate({
      url: "https://cms.example/custom/api.php/provide/vod",
      mediaHost: "cdn.example",
    }).url).toBe("https://cms.example/custom/api.php/provide/vod/");
  });

  it.each([
    "http://cms.example/api.php/provide/vod/",
    "https://user:secret@cms.example/api.php/provide/vod/",
    "https://cms.example:8443/api.php/provide/vod/",
    "https://cms.example/api.php/provide/vod/?ac=list",
    "https://cms.example/api.php/provide/vod/?",
    "https://cms.example/api.php/provide/vod/#x",
    "https://cms.example/api.php/provide/vod/?at=xml",
    "https://cms.example/api.php/provide/vod/extra",
    "https://cms.example/api.php\\provide\\vod\\",
    "https://cms.\nexample/api.php/provide/vod/",
    "https://cms.example/api.php/ provide/vod/",
    "https://localhost/api.php/provide/vod/",
    "https://127.0.0.1/api.php/provide/vod/",
    "https://10.0.0.8/api.php/provide/vod/",
  ])("拒绝不合格的接口地址 %s", (url) => {
    expect(() => normalizeCandidate({ url, mediaHost: "cdn.example" })).toThrow(HttpError);
  });

  it.each([
    "*.cdn.example",
    "a.example,b.example",
    "https://cdn.example",
    "cdn.example/path",
    "cdn.example:8443",
    "cdn.example:",
    "cdn.example:notaport",
    "user@cdn.example",
    "cdn.example?x=1",
    "cdn.example#x",
    "a_b.example",
    "singlelabel",
    "cdn.example..",
    "localhost",
    "127.0.0.1",
    "10.0.0.8",
    "192.168.1.1",
    "169.254.169.254",
    "[::1]",
    "cdn.example,evil.example",
  ])("拒绝不精确或非公开的媒体主机 %s", (mediaHost) => {
    expect(() => normalizeCandidate({
      url: "https://cms.example/api.php/provide/vod/",
      mediaHost,
    })).toThrow(HttpError);
  });

  it("拒绝非对象候选，不把空值默认为有效来源", () => {
    for (const input of [null, undefined, [], "https://cms.example/api.php/provide/vod/", 1]) {
      expect(() => normalizeCandidate(input)).toThrow(HttpError);
    }
  });

  it("媒体主机仅允许省略端口或显式 HTTPS 默认端口 443", () => {
    const url = "https://cms.example/api.php/provide/vod/";
    expect(normalizeCandidate({ url, mediaHost: "cdn.example:443" }))
      .toEqual({ url, mediaHost: "cdn.example" });
  });
});

describe("动态源存储与迁移约束", () => {
  it("旧库缺表时 listDynamic 只读返回空，其他数据库错误不吞掉", async () => {
    const missing = {
      DB: {
        prepare: () => ({
          all: async () => {
            throw new Error("D1_ERROR: no such table: vod_sources: SQLITE_ERROR");
          },
        }),
      },
    } as unknown as Env;
    await expect(listDynamic(missing)).resolves.toEqual([]);

    const broken = {
      DB: {
        prepare: () => ({
          all: async () => {
            throw new Error("D1_ERROR: database is locked");
          },
        }),
      },
    } as unknown as Env;
    await expect(listDynamic(broken)).rejects.toThrow("database is locked");
  });

  it("读取行时稳定映射字段和布尔值", async () => {
    db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES ('xb', '普通源', ?, 'b.example', 'general', 1, 1, 2),
              ('xa', '未知源', ?, 'a.example', 'unknown', 0, 1, 2)`,
    ).run(
      "https://b.example/api.php/provide/vod/",
      "https://a.example/api.php/provide/vod/",
    );
    await expect(listDynamic(env)).resolves.toEqual([
      {
        id: "xa",
        name: "未知源",
        url: "https://a.example/api.php/provide/vod/",
        mediaHost: "a.example",
        rating: "unknown",
        enabled: false,
        privateEnabled: false,
      },
      {
        id: "xb",
        name: "普通源",
        url: "https://b.example/api.php/provide/vod/",
        mediaHost: "b.example",
        rating: "general",
        enabled: true,
        privateEnabled: false,
      },
    ]);
  });

  it("D1 CHECK 拒绝错误 ID、非法分级以及非 general 启用", () => {
    const insert = db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 1)`,
    );
    expect(() => insert.run(
      "aa", "错误 ID", "https://a.example/api.php/provide/vod/", "a.example", "unknown", 0,
    )).toThrow(/CHECK constraint failed/);
    expect(() => insert.run(
      "xa", "非法评级", "https://a.example/api.php/provide/vod/", "a.example", "mature", 0,
    )).toThrow(/CHECK constraint failed/);
    expect(() => insert.run(
      "xb", "越权启用", "https://b.example/api.php/provide/vod/", "b.example", "mixed", 1,
    )).toThrow(/CHECK constraint failed/);
    expect(() => insert.run(
      "xc", "普通启用", "https://c.example/api.php/provide/vod/", "c.example", "general", 1,
    )).not.toThrow();
  });

  it("顺序分配 x/y/z 开头的两位小写 ID 且最多注册 20 项", async () => {
    const insert = db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'unknown', 0, 1, 1)`,
    );
    for (let index = 0; index < 19; index += 1) {
      const id = `x${String.fromCharCode(97 + index)}`;
      insert.run(id, `已有 ${index}`, `https://old${index}.example/api.php/provide/vod/`, `old${index}.example`);
    }

    const source = await createDynamic(env, {
      name: "第二十个",
      url: "https://new.example/api.php/provide/vod/",
      mediaHost: "new.example",
      rating: "general",
    });
    expect(source.id).toBe("xt");
    expect(source.enabled).toBe(false);

    await expect(createDynamic(env, {
      name: "第二十一个",
      url: "https://over.example/api.php/provide/vod/",
      mediaHost: "over.example",
      rating: "unknown",
    })).rejects.toMatchObject({ status: 409, code: "vod_source_limit" });
  });

  it("重复 URL 会被拒绝，包括规范化后命中六个内置源", async () => {
    await createDynamic(env, {
      name: "自建",
      url: "https://cms.example/api.php/provide/vod/",
      mediaHost: "cdn.example",
      rating: "unknown",
    });
    await expect(createDynamic(env, {
      name: "重复自建",
      url: "https://cms.example:443/api.php/provide/vod",
      mediaHost: "cdn2.example",
      rating: "unknown",
    })).rejects.toMatchObject({ status: 409, code: "vod_source_duplicate" });
    await expect(createDynamic(env, {
      name: "同一基础接口的 XML 路径",
      url: "https://cms.example/api.php/provide/vod/at/xml/",
      mediaHost: "cdn3.example",
      rating: "unknown",
    })).rejects.toMatchObject({ status: 409, code: "vod_source_duplicate" });

    for (const url of [
      "https://iqiyizyapi.com/api.php/provide/vod/",
      "https://iqiyizyapi.com./api.php/provide/vod/",
      "https://ikunzyapi.com/api.php/provide/vod/",
      "https://www.moduzy.com/api.php/provide/vod/",
      "https://api.apibdzy.com/api.php/provide/vod/",
      "https://www.hongniuzy2.com/api.php/provide/vod/",
      "https://lzzyapi.com/api.php/provide/vod/",
    ]) {
      await expect(createDynamic(env, {
        name: "内置重复",
        url,
        mediaHost: "unique.example",
        rating: "unknown",
      })).rejects.toMatchObject({ status: 409, code: "vod_source_duplicate" });
    }
  });

  it("分级变更始终维持非 general 停用不变量", async () => {
    const created = await createDynamic(env, {
      name: "普通源",
      url: "https://cms.example/api.php/provide/vod/",
      mediaHost: "cdn.example",
      rating: "general",
    });
    await expect(createDynamic(env, {
      name: "重复 ID 不应覆盖",
      url: "https://other.example/api.php/provide/vod/",
      mediaHost: "other.example",
      rating: "general",
    })).resolves.toMatchObject({ id: "xb" });
    expect(created.enabled).toBe(false);
  });
});

describe("管理员动态片源路由", () => {
  it("要求管理员会话和写操作 CSRF", async () => {
    await expect(callAdmin("/api/admin/vod-sources", "GET", undefined, { token: null }))
      .rejects.toMatchObject({ status: 401 });
    await expect(callAdmin("/api/admin/vod-sources", "GET", undefined, { token: "member-token" }))
      .rejects.toMatchObject({ status: 403 });
    await expect(callAdmin("/api/admin/vod-sources/aa", "PATCH", {}, { token: null }))
      .rejects.toMatchObject({ status: 401 });

    const created = await callAdmin("/api/admin/vod-sources", "POST", {
      name: "自建源",
      url: CANDIDATE.url,
      mediaHost: CANDIDATE.mediaHost,
    });
    expect(created?.status).toBe(201);
    await expect(created?.json()).resolves.toEqual({
      source: {
        id: "xa",
        name: "自建源",
        url: CANDIDATE.url,
        mediaHost: CANDIDATE.mediaHost,
        rating: "unknown",
        enabled: false,
        privateEnabled: false,
      },
    });

    await expect(callAdmin("/api/admin/vod-sources", "POST", {
      name: "无令牌",
      url: "https://other.example/api.php/provide/vod/",
      mediaHost: "other.example",
    }, { csrf: null })).rejects.toMatchObject({ status: 403, code: "csrf_failed" });

    const listed = await callAdmin("/api/admin/vod-sources", "GET");
    expect(listed?.status).toBe(200);
    await expect(listed?.json()).resolves.toMatchObject({
      sources: [{ id: "xa", rating: "unknown", enabled: false }],
    });
  });

  it("POST 默认未知且停用，即使显式给出 general 也不会直接启用", async () => {
    const response = await callAdmin("/api/admin/vod-sources", "POST", {
      name: "  普通源  ",
      url: "https://general.example/api.php/provide/vod",
      mediaHost: "Video.General.Example",
      rating: "general",
      enabled: true,
    });
    expect(response?.status).toBe(201);
    await expect(response?.json()).resolves.toEqual({
      source: {
        id: "xa",
        name: "普通源",
        url: "https://general.example/api.php/provide/vod/",
        mediaHost: "video.general.example",
        rating: "general",
        enabled: false,
        privateEnabled: false,
      },
    });
  });

  it("只有 general 可以启用；降级自动停用，非法组合被拒绝并保持原状态", async () => {
    await callAdmin("/api/admin/vod-sources", "POST", {
      name: "待分类",
      url: CANDIDATE.url,
      mediaHost: CANDIDATE.mediaHost,
      rating: "unknown",
    });

    await expect(callAdmin("/api/admin/vod-sources/xa", "PATCH", { enabled: true }))
      .rejects.toMatchObject({ status: 400, code: "vod_source_not_general" });
    await expect(callAdmin("/api/admin/vod-sources/xa", "PATCH", {
      rating: "general",
      enabled: true,
    })).resolves.toMatchObject({ status: 200 });

    const downgraded = await callAdmin("/api/admin/vod-sources/xa", "PATCH", { rating: "mixed" });
    await expect(downgraded?.json()).resolves.toMatchObject({
      source: { id: "xa", rating: "mixed", enabled: false },
    });
    expect(db.prepare("SELECT rating, enabled FROM vod_sources WHERE id = 'xa'").get())
      .toEqual({ rating: "mixed", enabled: 0 });

    await callAdmin("/api/admin/vod-sources/xa", "PATCH", { rating: "general", enabled: true });
    await expect(callAdmin("/api/admin/vod-sources/xa", "PATCH", {
      rating: "adult",
      enabled: true,
    })).rejects.toMatchObject({ status: 400, code: "vod_source_not_general" });
    expect(db.prepare("SELECT rating, enabled FROM vod_sources WHERE id = 'xa'").get())
      .toEqual({ rating: "general", enabled: 1 });
  });

  it("拒绝非法方法、编号、字段和不存在记录", async () => {
    await expect(callAdmin("/api/admin/vod-sources", "PATCH", {})).rejects.toMatchObject({
      status: 405,
    });
    await expect(callAdmin("/api/admin/vod-sources/aa", "PATCH", {})).rejects.toMatchObject({
      status: 400,
    });
    await expect(callAdmin("/api/admin/vod-sources/xa", "PATCH", { enabled: "yes" }))
      .rejects.toMatchObject({ status: 400, code: "invalid_enabled" });
    await expect(callAdmin("/api/admin/vod-sources/xa", "PATCH", { rating: "other" }))
      .rejects.toMatchObject({ status: 400, code: "invalid_rating" });
    await expect(callAdmin("/api/admin/vod-sources/xa", "PATCH", { enabled: false }))
      .rejects.toMatchObject({ status: 404, code: "vod_source_not_found" });
    await expect(callAdmin("/api/admin/vod-sources/xa/extra", "PATCH", {}))
      .resolves.toBeNull();
  });

  it("POST 校验名称、分级、接口与媒体域", async () => {
    const base = { name: "合法", ...CANDIDATE };
    for (const body of [
      { ...base, name: "" },
      { ...base, name: "x".repeat(81) },
      { ...base, name: "bad\nname" },
      { ...base, rating: "mature" },
      { ...base, url: "http://cms.example/api.php/provide/vod/" },
      { ...base, mediaHost: "*.cdn.example" },
    ]) {
      await expect(callAdmin("/api/admin/vod-sources", "POST", body))
        .rejects.toBeInstanceOf(HttpError);
    }
  });
});
