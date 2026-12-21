import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";

const checkVod = vi.hoisted(() => vi.fn());
vi.mock("../../src/worker/lib/vod-check", () => ({ checkVod }));

import worker from "../../src/worker/index";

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

let db: DatabaseSync;
let env: Env;

async function call(body: unknown, options: {
  method?: string;
  token?: string | null;
  csrf?: string | null;
} = {}): Promise<Response> {
  const method = options.method ?? "POST";
  const token = options.token === undefined ? "admin-token" : options.token;
  const headers: Record<string, string> = {};
  if (token) headers.cookie = `mytv_session=${token}`;
  if (method !== "GET") {
    const csrf = options.csrf === undefined ? "csrf" : options.csrf;
    if (csrf !== null) headers["x-csrf-token"] = csrf;
  }
  if (body !== undefined) headers["content-type"] = "application/json";
  return worker.fetch(new Request("https://mytv.test/api/admin/vod-sources/check", {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
}

beforeEach(async () => {
  checkVod.mockReset();
  checkVod.mockResolvedValue({
    steps: [
      { name: "MacCMS 搜索", ok: true, message: "ok" },
      { name: "首分片", ok: false, message: "未执行" },
    ],
  });
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  for (const [id, role] of [["admin", "admin"], ["member", "user"]] as const) {
    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
       VALUES (?, ?, 'hash', ?, 0, 1, 1)`,
    ).run(id, `user_${id}`, role);
  }
  for (const [user, token] of [["admin", "admin-token"], ["member", "member-token"]] as const) {
    db.prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
       VALUES (?, ?, 'csrf', 1, ?)`,
    ).run(await sha256Hex(token), user, Date.now() + 600_000);
  }
  env = {
    DB: new SqliteD1(db) as unknown as D1Database,
    ASSETS: { fetch: vi.fn() } as unknown as Fetcher,
  };
});

afterEach(() => db.close());

describe("POST /api/admin/vod-sources/check", () => {
  it("要求管理员、POST 与 CSRF，并拒绝空关键词或畸形请求", async () => {
    expect((await call({ url: "https://cms.example/api.php/provide/vod/", keyword: "测试" }, { token: null })).status)
      .toBe(401);
    expect((await call({ url: "https://cms.example/api.php/provide/vod/", keyword: "测试" }, { token: "member-token" })).status)
      .toBe(403);
    expect((await call({ url: "https://cms.example/api.php/provide/vod/", keyword: "测试" }, { csrf: null })).status)
      .toBe(403);
    expect((await call(undefined, { method: "GET" })).status).toBe(405);
    expect((await call({ url: "https://cms.example/api.php/provide/vod/", keyword: "" })).status)
      .toBe(400);
    expect((await call(null)).status).toBe(400);
    expect(checkVod).not.toHaveBeenCalled();
  });

  it("只把规范化接口交给检测；未选择主机时带空主机并返回建议", async () => {
    checkVod.mockResolvedValue({
      steps: [],
      suggestedHost: "cdn.example",
    });
    const response = await call({
      url: "https://CMS.EXAMPLE:443/api.php/provide/vod",
      keyword: "  测试影片  ",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ steps: [], suggestedHost: "cdn.example" });
    expect(checkVod).toHaveBeenCalledWith({
      url: "https://cms.example/api.php/provide/vod/",
      mediaHost: "",
      keyword: "测试影片",
    });
  });

  it("显式 XML 接口也会规范化后交给格式检测", async () => {
    const xmlUrl = "https://cms.example/api.php/provide/vod/at/xml/";
    const response = await call({ url: xmlUrl, keyword: "XML 测试" });
    expect(response.status).toBe(200);
    expect(checkVod).toHaveBeenCalledWith({
      url: xmlUrl,
      mediaHost: "",
      keyword: "XML 测试",
    });
  });

  it("管理员明确提交媒体主机后才将规范化主机交给检测", async () => {
    const response = await call({
      url: "https://cms.example/api.php/provide/vod/",
      mediaHost: " CDN.Example.:443 ",
      keyword: "测试影片",
    });
    expect(response.status).toBe(200);
    expect(checkVod).toHaveBeenCalledWith({
      url: "https://cms.example/api.php/provide/vod/",
      mediaHost: "cdn.example",
      keyword: "测试影片",
    });

    const rejected = await call({
      url: "https://cms.example/api.php/provide/vod/",
      mediaHost: "*.cdn.example",
      keyword: "测试影片",
    });
    expect(rejected.status).toBe(400);
    expect(checkVod).toHaveBeenCalledTimes(1);
  });
});
