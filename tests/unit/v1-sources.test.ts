import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import worker from "../../src/worker/index";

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
  constructor(private readonly database: DatabaseSync) {}

  prepare(sql: string): SqliteStatement {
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
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map((statement) => statement.runSync());
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }
}

const USER_TOKEN = "v1-sources-user-token";
const USER_CSRF = "v1-sources-user-csrf";
const HPP_ENABLED_ID = "11111111-1111-4111-8111-111111111111";
const HPP_DISABLED_ID = "22222222-2222-4222-8222-222222222222";
const HPP_SECRET_MARKER = "HPP_CODE_SECRET_MARKER_DO_NOT_LEAK";
const DYNAMIC_URL = "https://cms.example/api.php/provide/vod/";
const DYNAMIC_NAME = "动态普通";

let db: DatabaseSync;
let d1: SqliteD1;
let env: Env;

function jsonOf(response: Response): Promise<Json> {
  return response.json() as Promise<Json>;
}

function isDoH(url: URL): boolean {
  return url.hostname === "cloudflare-dns.com";
}

function dohResponse(url: URL): Response {
  const type = url.searchParams.get("type") === "AAAA" ? "AAAA" : "A";
  return Response.json({
    Status: 0,
    Answer: type === "A"
      ? [{ name: url.searchParams.get("name") || "example", type: 1, data: "93.184.216.34" }]
      : [],
  });
}

function upstreamFilm(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    vod_id: id,
    vod_name: "流浪地球",
    type_id: 10,
    type_name: "动作片",
    vod_year: "2019",
    vod_area: "中国大陆",
    vod_actor: "吴京",
    vod_director: "郭帆",
    vod_class: "科幻",
    vod_tag: "灾难",
    vod_douban_score: "8.4",
    vod_remarks: "正片",
    vod_time: "2025-01-02 03:04:05",
    vod_play_url: `正片$https://cdn.example/${id}.m3u8`,
    ...overrides,
  };
}

function installUpstreamMock(): { fetchMock: ReturnType<typeof vi.fn>; upstreamUrls: URL[] } {
  const upstreamUrls: URL[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (isDoH(url)) return dohResponse(url);
    upstreamUrls.push(url);
    if (url.hostname === "cms.example") {
      if (url.searchParams.get("ac") === "list") {
        return Response.json({
          class: [
            { type_id: 10, type_name: "动作片" },
            { type_id: 11, type_name: "喜剧片" },
          ],
        });
      }
      const ids = url.searchParams.get("ids");
      const t = url.searchParams.get("t");
      if (ids === "101") {
        return Response.json({ page: 1, pagecount: 1, list: [upstreamFilm(101)] });
      }
      if (ids === "102") {
        return Response.json({
          page: 1,
          pagecount: 1,
          list: [upstreamFilm(102, { vod_play_url: "第一集$https://cdn.example/102e1.m3u8#第二集$https://cdn.example/102e2.m3u8" })],
        });
      }
      if (t === "10") {
        return Response.json({ page: 1, pagecount: 3, list: [upstreamFilm(101)] });
      }
      return Response.json({
        page: 1,
        pagecount: 3,
        list: [
          upstreamFilm(101),
          upstreamFilm(102, {
            vod_name: "次要影片",
            vod_year: "2024",
            vod_douban_score: "7.2",
          }),
          upstreamFilm(999, { vod_name: "越界分类", type_id: 999, type_name: "其它" }),
        ],
      });
    }
    throw new Error(`unexpected upstream host ${url.hostname}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, upstreamUrls };
}

type ApiOptions = {
  method?: string;
  token?: string | null;
  csrf?: string | null;
  body?: unknown;
  origin?: string;
};

async function api(path: string, options: ApiOptions = {}): Promise<Response> {
  const method = (options.method ?? (options.body === undefined ? "GET" : "POST")).toUpperCase();
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? USER_TOKEN : options.token;
  if (token !== null) headers.cookie = `mytv_session=${token}`;
  if (method !== "GET" && method !== "HEAD") {
    const csrf = options.csrf === undefined ? USER_CSRF : options.csrf;
    if (csrf !== null) headers["x-csrf-token"] = csrf;
  }
  if (options.origin) headers.origin = options.origin;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return worker.fetch(
    new Request(`https://mytv.test${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
    env,
  );
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  for (const file of [
    "migrations/0001_init.sql",
    "migrations/0003_health.sql",
    "migrations/0008_vod_sources.sql",
    "migrations/0009_privacy.sql",
    "migrations/0011_hpp.sql",
  ]) {
    db.exec(readFileSync(file, "utf8"));
  }

  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('member', 'member', 'hash', 'user', 0, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'member', ?, 1, ?)`,
  ).run(await sha256Hex(USER_TOKEN), USER_CSRF, Date.now() + 600_000);

  // 停用一个内置来源，验证默认目录只包含已启用条目。
  db.prepare("INSERT INTO vod_disabled (provider) VALUES ('hn')").run();

  const insertDynamic = db.prepare(
    `INSERT INTO vod_sources (id, name, url, media_host, rating, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertDynamic.run("xa", DYNAMIC_NAME, DYNAMIC_URL, "cdn.example", "general", 1, 1, 1);
  insertDynamic.run("xb", "动态停用", "https://off.example/api.php/provide/vod/", "offcdn.example", "general", 0, 2, 2);
  insertDynamic.run("xc", "私密成人", "https://priv.example/api.php/provide/vod/", "privcdn.example", "adult", 0, 3, 3);
  insertDynamic.run("xd", "受限混合", "https://mix.example/api.php/provide/vod/", "mixcdn.example", "mixed", 0, 4, 4);
  db.prepare("INSERT INTO private_vod_sources (source_id) VALUES ('xc'), ('xd')").run();

  const insertHpp = db.prepare(
    `INSERT INTO hpp_plugins
       (id, plugin_id, name, version, api_host, media_host, code, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertHpp.run(
    HPP_ENABLED_ID,
    "demo.plugin",
    "演示插件",
    "1.2.3",
    "api.example",
    "media.example",
    `export const meta = { id: "demo.plugin" }; // ${HPP_SECRET_MARKER}`,
    1,
    5,
    5,
  );
  insertHpp.run(
    HPP_DISABLED_ID,
    "off.plugin",
    "停用插件",
    "0.9.0",
    "",
    "",
    `export const meta = { id: "off.plugin" }; // ${HPP_SECRET_MARKER}`,
    0,
    6,
    6,
  );

  d1 = new SqliteD1(db);
  env = {
    DB: d1 as unknown as D1Database,
    SIGNING_SECRET: "v1-sources-signing-secret",
    ENCRYPTION_SECRET: "v1-sources-encryption-secret",
  } as unknown as Env;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.close();
});

describe("GET /api/v1/sources 来源目录", () => {
  it("只列出已启用普通来源与已启用 HPP 元数据，并严格保护凭据与私密信息", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("目录接口不得触发上游或插件请求");
    });
    vi.stubGlobal("fetch", fetchMock);

    const seenAt = Date.now();
    db.prepare("INSERT INTO line_stats VALUES('vod',?,0,4,3,2400,?)").run("爱奇资源", seenAt - 2000);
    db.prepare("INSERT INTO line_stats VALUES('vod-v1','xa',0,2,2,400,?)").run(seenAt - 1000);
    const response = await api("/api/v1/sources");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await jsonOf(response);
    expect(body.version).toBe(1);
    expect(body.sources.map((s: Json) => s.id)).toEqual([
      "iq",
      "md",
      "bd",
      "ik",
      "lz",
      "xa",
      `hpp:${HPP_ENABLED_ID}`,
    ]);

    const iq = body.sources.find((s: Json) => s.id === "iq");
    expect(iq).toMatchObject({
      id: "iq",
      name: "爱奇资源",
      kind: "vod",
      execution: "server",
      builtin: true,
      adapter: "maccms",
    });
    expect(iq.capabilities).toEqual({
      search: true,
      home: true,
      categories: true,
      detail: true,
      episodes: true,
      playback: true,
      health: true,
    });
    expect(iq.health).toMatchObject({
      attempts: 4,
      wins: 3,
      failures: 1,
      successRate: 0.75,
      avgFirstFrameMs: 800,
      score: 63,
    });
    expect(typeof iq.health.lastSeenAt).toBe("number");

    const dynamic = body.sources.find((s: Json) => s.id === "xa");
    expect(dynamic).toMatchObject({
      id: "xa",
      name: DYNAMIC_NAME,
      kind: "vod",
      execution: "server",
      builtin: false,
      adapter: "maccms",
      health: {
        attempts: 2,
        wins: 2,
        failures: 0,
        successRate: 1,
        avgFirstFrameMs: 200,
        score: 95,
      },
    });

    const hpp = body.sources.find((s: Json) => s.id === `hpp:${HPP_ENABLED_ID}`);
    expect(hpp).toMatchObject({
      id: `hpp:${HPP_ENABLED_ID}`,
      name: "演示插件",
      kind: "hpp",
      execution: "client",
      pluginId: "demo.plugin",
      version: "1.2.3",
      apiHost: "api.example",
      mediaHost: "media.example",
    });
    expect(hpp.capabilities).toEqual({
      search: true,
      home: false,
      categories: false,
      detail: true,
      episodes: true,
      playback: true,
      health: false,
    });

    expect(body.sources.some((s: Json) => s.id === "hn")).toBe(false);
    expect(body.sources.some((s: Json) => s.id === "xb" || s.id === "xc" || s.id === "xd")).toBe(false);
    expect(body.sources.some((s: Json) => s.id === `hpp:${HPP_DISABLED_ID}`)).toBe(false);

    const raw = JSON.stringify(body);
    expect(raw).not.toContain(HPP_SECRET_MARKER);
    expect(raw).not.toContain("priv.example");
    expect(raw).not.toContain("mix.example");
    expect(raw).not.toContain("off.example");
    expect(raw).not.toContain(DYNAMIC_URL);
    expect(raw).not.toContain("mytv_session");
    expect(raw).not.toContain(USER_CSRF);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("要求登录，非法方法返回 405，private 参数明确拒绝", async () => {
    expect((await api("/api/v1/sources", { token: null })).status).toBe(401);
    expect((await api("/api/v1/sources?private=1", { token: null })).status).toBe(401);
    expect((await api("/api/v1/sources", { method: "POST", body: {} })).status).toBe(405);
    const privateAttempt = await api("/api/v1/sources?private=1");
    expect(privateAttempt.status).toBe(400);
    expect((await jsonOf(privateAttempt)).error.code).toBe("bad_private");
  });
});

describe("GET /api/v1/sources/:id/capabilities 与来源隔离", () => {
  it("普通来源与 HPP 插件返回能力描述，HPP 支持编码或原始冒号路径", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("capabilities 不得触发网络请求");
    });
    vi.stubGlobal("fetch", fetchMock);

    expect((await api("/api/v1/sources/xa/capabilities", { token: null })).status).toBe(401);
    const vod = await api("/api/v1/sources/xa/capabilities");
    expect(vod.status).toBe(200);
    expect(await jsonOf(vod)).toMatchObject({
      id: "xa",
      name: DYNAMIC_NAME,
      kind: "vod",
      execution: "server",
      capabilities: {
        search: true,
        home: true,
        categories: true,
        detail: true,
        episodes: true,
        playback: true,
        health: true,
      },
    });

    const encoded = await api(`/api/v1/sources/${encodeURIComponent(`hpp:${HPP_ENABLED_ID}`)}/capabilities`);
    expect(encoded.status).toBe(200);
    const hppBody = await jsonOf(encoded);
    expect(hppBody).toMatchObject({
      id: `hpp:${HPP_ENABLED_ID}`,
      kind: "hpp",
      execution: "client",
      pluginId: "demo.plugin",
      version: "1.2.3",
      apiHost: "api.example",
      mediaHost: "media.example",
      capabilities: {
        search: true,
        home: false,
        categories: false,
        detail: true,
        episodes: true,
        playback: true,
        health: false,
      },
    });
    expect(JSON.stringify(hppBody)).not.toContain(HPP_SECRET_MARKER);

    const rawColon = await api(`/api/v1/sources/hpp:${HPP_ENABLED_ID}/capabilities`);
    expect(rawColon.status).toBe(200);
    expect((await jsonOf(rawColon)).id).toBe(`hpp:${HPP_ENABLED_ID}`);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("停用、私密、未知来源统一 404，且不触发上游请求", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("不可用来源不得触发网络请求");
    });
    vi.stubGlobal("fetch", fetchMock);

    for (const id of [
      "hn", // 停用内置
      "xb", // 停用动态
      "xc", // 私密成人
      "xd", // 私密混合
      "zz", // 未知
      `hpp:${HPP_DISABLED_ID}`,
      "hpp:00000000-0000-4000-8000-000000000000",
    ]) {
      const response = await api(`/api/v1/sources/${encodeURIComponent(id)}/capabilities`);
      expect(response.status).toBe(404);
      expect((await jsonOf(response)).error.code).toBe("source_not_found");
    }

    const privateQuery = await api("/api/v1/sources/xa/search?q=test&private=0");
    expect(privateQuery.status).toBe(400);
    expect((await jsonOf(privateQuery)).error.code).toBe("bad_private");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("HPP 仅描述客户端能力，不在服务端执行", () => {
  it("所有 HPP 内容、播放和健康执行入口均返回 409 且不出站", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("服务端不得执行 HPP 或访问其主机");
    });
    vi.stubGlobal("fetch", fetchMock);
    const hppId = encodeURIComponent(`hpp:${HPP_ENABLED_ID}`);

    const gets = [
      `/api/v1/sources/${hppId}/search?q=test&page=1`,
      `/api/v1/sources/${hppId}/home?page=1`,
      `/api/v1/sources/${hppId}/categories`,
      `/api/v1/sources/${hppId}/detail?id=hpp-1`,
      `/api/v1/sources/${hppId}/episodes?id=hpp-1`,
      `/api/v1/sources/${hppId}/health`,
    ];
    for (const path of gets) {
      const response = await api(path);
      expect(response.status).toBe(409);
      expect((await jsonOf(response)).error.code).toBe("client_execution_required");
    }

    for (const path of [
      `/api/v1/sources/${hppId}/health`,
      `/api/v1/sources/${hppId}/playback`,
      `/api/v1/sources/${hppId}/play`,
    ]) {
      const response = await api(path, { body: { ok: true, ms: 1, id: `hpp:${HPP_ENABLED_ID}`, lineIndex: 0 } });
      expect(response.status).toBe(409);
      const body = await jsonOf(response);
      expect(body.error.code).toBe("client_execution_required");
      expect(JSON.stringify(body)).not.toContain(HPP_SECRET_MARKER);
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("普通来源浏览、搜索、详情与选集契约", () => {
  it("单来源搜索委派现有独立搜索并返回原 {list,more,...} 形状", async () => {
    const { upstreamUrls } = installUpstreamMock();

    const response = await api("/api/v1/sources/xa/search?q=流浪地球&page=2&sort=rating&minRating=7");
    expect(response.status).toBe(200);
    const body = await jsonOf(response);
    expect(body.partial).toBe(false);
    expect(body.more).toBe(true);
    expect(body.categories.map((c: Json) => c.id)).toEqual(["10", "11"]);
    expect(body.list.map((v: Json) => v.id)).toEqual(["xa-101", "xa-102"]);
    expect(body.list[0]).toMatchObject({
      id: "xa-101",
      sourceId: "xa",
      name: "流浪地球",
      source: DYNAMIC_NAME,
      episodesCount: 1,
    });
    expect(body.list[0].options.map((o: Json) => o.id)).toEqual(["xa-101"]);

    const detailCalls = upstreamUrls.filter(url => url.searchParams.get("ac") === "detail");
    expect(detailCalls).toHaveLength(1);
    expect(detailCalls[0].searchParams.get("wd")).toBe("流浪地球");
    expect(detailCalls[0].searchParams.get("pg")).toBe("2");
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(".m3u8");
    expect(raw).not.toContain("cms.example");

    upstreamUrls.length=0;
    const compact=await api("/api/v1/sources/xa/search?q=测试&compact=1");
    expect(compact.status).toBe(200);
    expect((await jsonOf(compact)).categories).toEqual([]);
    expect(upstreamUrls).toHaveLength(1);
    const categoryOnSearch = await api("/api/v1/sources/xa/search?q=x&category=10");
    expect(categoryOnSearch.status).toBe(400);
  });

  it("首页与分类接口委派现有浏览契约，并拒绝混用搜索参数", async () => {
    const { upstreamUrls } = installUpstreamMock();

    const home = await api("/api/v1/sources/xa/home?page=1&sort=rating");
    expect(home.status).toBe(200);
    const homeBody = await jsonOf(home);
    expect(homeBody.categories).toHaveLength(2);
    expect(homeBody.list.length).toBeGreaterThan(0);
    expect(typeof homeBody.more).toBe("boolean");
    expect(homeBody.partial).toBe(false);
    const firstLoad = upstreamUrls.filter(url => url.searchParams.get("ac") === "detail")[0];
    expect(firstLoad.searchParams.get("pg")).toBe("1");
    expect(firstLoad.searchParams.get("wd")).toBeNull();
    expect(firstLoad.searchParams.get("t")).toBeNull();

    expect((await api("/api/v1/sources/xa/home?q=x")).status).toBe(400);
    expect((await api("/api/v1/sources/xa/home?category=10")).status).toBe(400);

    upstreamUrls.length = 0;
    const categories = await api("/api/v1/sources/xa/categories");
    expect(categories.status).toBe(200);
    expect((await jsonOf(categories)).categories).toHaveLength(2);

    upstreamUrls.length = 0;
    const filtered = await api("/api/v1/sources/xa/categories?category=10&page=1");
    expect(filtered.status).toBe(200);
    expect((await jsonOf(filtered)).list.map((v: Json) => v.id)).toEqual(["xa-101"]);
    const filteredLoad = upstreamUrls.find(url => url.searchParams.get("ac") === "detail");
    expect(filteredLoad?.searchParams.get("t")).toBe("10");
    expect(filteredLoad?.searchParams.get("pg")).toBe("1");

    expect((await api("/api/v1/sources/xa/categories?category=999")).status).toBe(400);
    expect((await api("/api/v1/sources/xa/categories?q=x")).status).toBe(400);
  });

  it("详情与选集保持既有响应字段，并校验影片归属当前来源", async () => {
    const { upstreamUrls } = installUpstreamMock();

    const detail = await api("/api/v1/sources/xa/detail?id=xa-101");
    expect(detail.status).toBe(200);
    const detailBody = await jsonOf(detail);
    expect(detailBody).toMatchObject({
      id: "xa-101",
      sourceId: "xa",
      name: "流浪地球",
      episodes: ["正片"],
      related: [],
    });
    expect(JSON.stringify(detailBody)).not.toContain(".m3u8");

    const pathDetail = await api("/api/v1/sources/xa/detail/xa-101");
    expect(pathDetail.status).toBe(200);
    expect((await jsonOf(pathDetail)).id).toBe("xa-101");

    const episodes = await api("/api/v1/sources/xa/episodes?filmId=xa-102");
    expect(episodes.status).toBe(200);
    const episodesBody = await jsonOf(episodes);
    expect(episodesBody).toMatchObject({
      version: 1,
      id: "xa-102",
      sourceId: "xa",
      name: "流浪地球",
      episodes: ["第一集", "第二集"],
      episodesCount: 2,
    });
    expect(JSON.stringify(episodesBody)).not.toContain(".m3u8");

    const wrongSource = await api("/api/v1/sources/xa/detail?id=iq-101");
    expect(wrongSource.status).toBe(400);
    expect((await jsonOf(wrongSource)).error.code).toBe("bad_vod");

    const missingId = await api("/api/v1/sources/xa/detail");
    expect(missingId.status).toBe(400);
    expect((await jsonOf(missingId)).error.code).toBe("bad_vod");

    const mismatched = await api("/api/v1/sources/xa/detail?id=xa-101&filmId=xa-102");
    expect(mismatched.status).toBe(400);

    expect(upstreamUrls.some(url => url.searchParams.get("ids") === "999")).toBe(false);
  });
});

describe("健康检测读写契约", () => {
  it("合并网页旧统计与 v1 健康统计，并按成功率与平均首帧输出分数", async () => {
    const now = Date.now();
    db.prepare("INSERT INTO line_stats VALUES('vod-v1','xa',0,2,2,400,?)").run(now - 1000);
    db.prepare("INSERT INTO line_stats VALUES('vod',?,0,3,1,900,?)").run(DYNAMIC_NAME, now);
    const response = await api("/api/v1/sources/xa/health");
    expect(response.status).toBe(200);
    const health = await jsonOf(response);
    expect(health).toMatchObject({
      attempts: 5,
      wins: 3,
      failures: 2,
      successRate: 0.6,
      avgFirstFrameMs: 433,
      totalMs: 1300,
      score: 54,
    });
    expect(health.lines).toEqual([
      { idx: 0, attempts: 5, wins: 3, total_ms: 1300, seen: now },
    ]);
  });

  it("通过既有 /api/health 契约写入，并读取持久化汇总；无数据与失败不伪造成 0", async () => {
    installUpstreamMock();

    const missingCsrf = await api("/api/v1/sources/xa/health", {
      csrf: null,
      body: { ok: true, ms: 100 },
    });
    expect(missingCsrf.status).toBe(403);
    expect((await jsonOf(missingCsrf)).error.code).toBe("csrf_failed");

    const first = await api("/api/v1/sources/xa/health", { body: { ok: true, ms: 1200 } });
    expect(first.status).toBe(200);
    expect(await jsonOf(first)).toEqual({ ok: true });

    const second = await api("/api/v1/sources/xa/health", {
      body: { kind: "vod", key: "xa", ok: false, ms: 900 },
    });
    expect(second.status).toBe(200);

    const row = db.prepare(
      "SELECT kind, ref, idx, attempts, wins, total_ms FROM line_stats",
    ).get() as Record<string, unknown>;
    expect(row).toMatchObject({
      kind: "vod-v1",
      ref: "xa",
      idx: 0,
      attempts: 2,
      wins: 1,
      total_ms: 1200,
    });

    const read = await api("/api/v1/sources/xa/health");
    expect(read.status).toBe(200);
    const health = await jsonOf(read);
    expect(health).toMatchObject({
      version: 1,
      sourceId: "xa",
      name: DYNAMIC_NAME,
      kind: "vod",
      execution: "server",
      attempts: 2,
      wins: 1,
      failures: 1,
      successRate: 0.5,
      avgFirstFrameMs: 1200,
      totalMs: 1200,
    });
    expect(typeof health.lastSeenAt).toBe("number");
    expect(health.lines).toHaveLength(1);
    expect(health.lines[0]).toMatchObject({ idx: 0, attempts: 2, wins: 1, total_ms: 1200 });

    const unknownHealth = await api("/api/v1/sources/ik/health");
    expect(unknownHealth.status).toBe(200);
    expect(await jsonOf(unknownHealth)).toMatchObject({
      attempts: 0,
      wins: 0,
      failures: 0,
      successRate: null,
      avgFirstFrameMs: null,
      lastSeenAt: null,
      lines: [],
    });

    const wrongKind = await api("/api/v1/sources/xa/health", {
      body: { kind: "live", key: "xa", ok: true, ms: 1 },
    });
    expect(wrongKind.status).toBe(400);
    const wrongKey = await api("/api/v1/sources/xa/health", {
      body: { kind: "vod", key: "iq", ok: true, ms: 1 },
    });
    expect(wrongKey.status).toBe(400);

    // 模拟统计表查询失败：返回 503，而不是把查询失败解释为 0 次。
    const brokenEnv = {
      ...env,
      DB: {
        prepare(sql: string) {
          if (/FROM\s+line_stats/i.test(sql)) throw new Error("simulated query failure");
          return (env.DB as unknown as { prepare: (sql: string) => D1PreparedStatement }).prepare(sql);
        },
      } as unknown as D1Database,
    } as Env;
    const failure = await worker.fetch(
      new Request("https://mytv.test/api/v1/sources/ik/health", {
        headers: { cookie: `mytv_session=${USER_TOKEN}` },
      }),
      brokenEnv,
    );
    expect(failure.status).toBe(503);
    expect((await jsonOf(failure)).error.code).toBe("health_unavailable");
  });
});

describe("播放签发与可安全复用别名", () => {
  it("委派 /api/play 签发同源令牌和租约，校验来源/私密/CSRF/同源", async () => {
    const { fetchMock } = installUpstreamMock();

    const missingCsrf = await api("/api/v1/sources/xa/playback", {
      csrf: null,
      body: { id: "xa-101", lineIndex: 0 },
    });
    expect(missingCsrf.status).toBe(403);

    const crossOrigin = await api("/api/v1/sources/xa/playback", {
      origin: "https://evil.example",
      body: { id: "xa-101", lineIndex: 0 },
    });
    expect(crossOrigin.status).toBe(403);
    expect((await jsonOf(crossOrigin)).error.code).toBe("bad_origin");

    const privateAttempt = await api("/api/v1/sources/xa/playback", {
      body: { id: "xa-101", lineIndex: 0, private: true },
    });
    expect(privateAttempt.status).toBe(400);
    expect((await jsonOf(privateAttempt)).error.code).toBe("private_not_supported");

    const wrongSource = await api("/api/v1/sources/xa/playback", {
      body: { channelId: "vod:iq-101", lineIndex: 0 },
    });
    expect(wrongSource.status).toBe(400);
    expect((await jsonOf(wrongSource)).error.code).toBe("bad_vod");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS c FROM playback_leases").get()).toEqual({ c: 0 });

    const issued = await api("/api/v1/sources/xa/playback", {
      body: { id: "xa-101", lineIndex: 0 },
    });
    expect(issued.status).toBe(200);
    const played = await jsonOf(issued);
    expect(played.lineIndex).toBe(0);
    expect(played.lineCount).toBe(1);
    expect(played.kind).toBe("hls");
    expect(played.url).toMatch(/^\/p\//);
    expect(typeof played.expiresAt).toBe("number");
    expect(typeof played.leaseId).toBe("string");
    expect(JSON.stringify(played)).not.toContain("cdn.example");

    const lease = db.prepare(
      "SELECT user_id, version_id, channel_index, line_index FROM playback_leases WHERE id = ?",
    ).get(played.leaseId) as Record<string, unknown>;
    expect(lease).toMatchObject({
      user_id: "member",
      version_id: "vod:xa-101",
      channel_index: 0,
      line_index: 0,
    });

    // 复用现有 channelId + leaseId 契约的 /play 别名。
    const alias = await api("/api/v1/sources/xa/play", {
      body: { channelId: "vod:xa-102", lineIndex: 1, leaseId: played.leaseId },
    });
    expect(alias.status).toBe(200);
    const aliasBody = await jsonOf(alias);
    expect(aliasBody.leaseId).toBe(played.leaseId);
    expect(aliasBody.lineIndex).toBe(1);
    expect(aliasBody.lineCount).toBe(2);
    expect(aliasBody.url).toMatch(/^\/p\//);
    expect(JSON.stringify(aliasBody)).not.toContain("cdn.example");
  });
});
