import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { loadAiUserData } from "../../src/worker/lib/ai";
import { HttpError } from "../../src/worker/lib/http";
import {
  PRIVACY_PATH,
  PRIVATE_SPACE_META_PATH,
  PRIVATE_SPACE_PATH,
  privacyRoutes,
} from "../../src/worker/routes/privacy";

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

  async batch(statements: Array<{ run: () => Promise<{ meta: { changes: number } }> }>) {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }
}

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PIN_HASH = "pbkdf2_sha256$100000$c2FsdA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

let db: DatabaseSync;
let env: Env;
let now: number;

function openDatabase(withPrivateSpace = true): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  for (const file of ["0001_init", "0002_sync", "0008_vod_sources", "0009_privacy"]) {
    database.exec(readFileSync(`migrations/${file}.sql`, "utf8"));
  }
  if (withPrivateSpace) {
    const migration = readFileSync("migrations/0012_private_space.sql", "utf8");
    database.exec(migration);
    database.exec(migration);
  }
  return database;
}

function wrap(database: DatabaseSync): Env {
  return { DB: new SqliteD1(database) as unknown as D1Database } as unknown as Env;
}

function seedUser(database: DatabaseSync, id: string): void {
  database.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', 'user', 0, 0, 0)`,
  ).run(id, `user_${id}`);
}

async function seedSession(
  database: DatabaseSync,
  userId: string,
  token: string,
  csrf: string,
): Promise<string> {
  const sessionHash = await sha256Hex(token);
  database.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(sessionHash, userId, csrf, now - 1000, now + SESSION_TTL_MS);
  return sessionHash;
}

async function seedGrant(database: DatabaseSync, sessionHash: string, userId: string, id: string): Promise<void> {
  database.prepare(
    `INSERT INTO privacy_grants
       (session_hash, user_id, grant_id, pin_version, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, 1, ?, ?, ?)
     ON CONFLICT(session_hash) DO UPDATE SET
       user_id = excluded.user_id,
       grant_id = excluded.grant_id,
       pin_version = excluded.pin_version,
       created_at = excluded.created_at,
       last_seen_at = excluded.last_seen_at,
       expires_at = excluded.expires_at`,
  ).run(sessionHash, userId, id, now, now, now + 15 * 60 * 1000);
}

function seedBase(database: DatabaseSync): void {
  seedUser(database, "a");
  seedUser(database, "b");
  database.prepare(
    `INSERT INTO privacy_settings
       (id, pin_hash, idle_minutes, pin_version, updated_by, updated_at)
     VALUES (1, ?, 15, 1, 'a', ?)`,
  ).run(PIN_HASH, now);
  const insertSource = database.prepare(
    `INSERT INTO vod_sources
       (id, name, url, media_host, rating, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, 1, 1)`,
  );
  insertSource.run("xa", "秘密片库", "https://xa.example/provide/vod/", "xa.example", "adult");
  insertSource.run("xb", "混合片库", "https://xb.example/provide/vod/", "xb.example", "mixed");
  insertSource.run("xc", "普通片库", "https://xc.example/provide/vod/", "xc.example", "general");
  const mark = database.prepare("INSERT INTO private_vod_sources (source_id) VALUES (?)");
  mark.run("xa");
  mark.run("xb");
}

function makeRequest(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string | null;
    csrf?: string | null;
    origin?: string;
  } = {},
): Request {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {};
  if (options.token !== null) headers.cookie = `mytv_session=${options.token ?? "token-a1"}`;
  if (method !== "GET" && options.csrf !== null) headers["x-csrf-token"] = options.csrf ?? "csrf-a1";
  if (options.origin) headers.origin = options.origin;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://mytv.test${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

async function call(
  path: string,
  options: Parameters<typeof makeRequest>[1] = {},
): Promise<Response> {
  const response = await privacyRoutes(makeRequest(path, options), env, path.split("?")[0]);
  if (!response) throw new Error("privacy route returned null");
  return response;
}

async function readJson(response: Response): Promise<Record<string, any>> {
  return await response.json() as Record<string, any>;
}

async function expectError(promise: Promise<unknown>, status: number, code: string): Promise<HttpError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HttpError);
  const error = caught as HttpError;
  expect(error.status).toBe(status);
  expect(error.code).toBe(code);
  return error;
}

const favoriteA = {
  id: "xa-1",
  sourceId: "xa",
  name: "同名秘密影片",
  year: "2024",
  type: "电影",
};
const favoriteB = {
  id: "xb-2",
  sourceId: "xb",
  name: "同名秘密影片",
  year: "2024",
  type: "电影",
};

beforeEach(async () => {
  now = Date.UTC(2026, 11, 22, 0, 0, 0);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  db = openDatabase(true);
  env = wrap(db);
  seedBase(db);
  const a1 = await seedSession(db, "a", "token-a1", "csrf-a1");
  await seedSession(db, "a", "token-a2", "csrf-a2");
  const b1 = await seedSession(db, "b", "token-b1", "csrf-b1");
  await seedGrant(db, a1, "a", "grant-a1-000000000001");
  await seedGrant(db, b1, "b", "grant-b1-000000000001");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  db.close();
});

describe("隐私独立空间路由与授权边界", () => {
  it("沿用登录会话与实时 grant，错误方法/未登录/CSRF 均在写入前拒绝", async () => {
    await expect(privacyRoutes(makeRequest("/api/other"), env, "/api/other")).resolves.toBeNull();
    await expectError(call(PRIVATE_SPACE_PATH, {token: null}), 401, "unauthorized");
    await expectError(call(PRIVATE_SPACE_PATH, {method: "PUT"}), 405, "method_not_allowed");
    await expectError(call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "favorite", item: favoriteA}, csrf: null}), 403, "csrf_failed");
    await expectError(call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "favorite", item: favoriteA},
      origin: "https://evil.example",
    }), 403, "bad_origin");
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_space_items").get()).toEqual({ n: 0 });

    // 同账号另一会话没有自己的 grant；B 账号即使解锁也读不到 A 的数据。
    await expectError(call(PRIVATE_SPACE_PATH, {token: "token-a2", csrf: "csrf-a2"}), 403, "privacy_locked");
    const saved = await call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "favorite", item: {...favoriteA, sourceName: "伪造来源"}},
    });
    expect(saved.status).toBe(200);
    expect((await readJson(saved)).item.sourceName).toBe("秘密片库");
    const otherUser = await call(PRIVATE_SPACE_PATH, {token: "token-b1", csrf: "csrf-b1"});
    expect((await readJson(otherUser)).items.favorite).toEqual([]);
  });

  it("收藏由服务端绑定当前账号和私有片源，影片 ID 与来源 ID 分离且不进入普通同步", async () => {
    const first = await call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "favorite", item: favoriteA}});
    expect(first.status).toBe(200);
    const firstBody = await readJson(first);
    expect(firstBody.item).toMatchObject({
      id: "xa-1",
      sourceId: "xa",
      sourceName: "秘密片库",
      name: "同名秘密影片",
      itemId: "xa:xa-1",
    });

    const second = await call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "favorite", item: favoriteB}});
    expect(second.status).toBe(200);
    const rows = db.prepare(
      "SELECT kind, item_id FROM private_space_items WHERE user_id = 'a' ORDER BY item_id",
    ).all();
    expect(rows).toEqual([
      { kind: "favorite", item_id: "xa:xa-1" },
      { kind: "favorite", item_id: "xb:xb-2" },
    ]);
    // The second record uses its own source/film composite, not the title.
    expect((await readJson(second)).item.itemId).toBe("xb:xb-2");
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_space_items WHERE user_id = 'a'").get()).toEqual({ n: 2 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM account_items").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log").get()).toEqual({ n: 0 });
    const aiData = await loadAiUserData(env.DB, "a");
    expect(JSON.stringify(aiData)).not.toContain("同名秘密影片");
    expect(JSON.stringify(aiData)).not.toContain("xa-1");

    await expectError(call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "favorite", item: {...favoriteA, sourceId: "xc", id: "xc-1"}},
    }), 404, "private_source_unavailable");
    await expectError(call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "favorite", item: {...favoriteA, id: "xb-1"}},
    }), 400, "invalid_private_item");

    // Locking only revokes this session; another unlocked session of the same account sees the synced favorites.
    await call(PRIVACY_PATH, {method: "POST", body: {action: "lock"}});
    expect((await call(PRIVACY_PATH)).status).toBe(200);
    await expectError(call(PRIVATE_SPACE_PATH), 403, "privacy_locked");
    const a2Hash = await sha256Hex("token-a2");
    await seedGrant(db, a2Hash, "a", "grant-a2-000000000001");
    const a2 = await readJson(await call(PRIVATE_SPACE_PATH, {token: "token-a2", csrf: "csrf-a2"}));
    expect(a2.items.favorite.map((row: any) => row.itemId).sort()).toEqual(["xa:xa-1", "xb:xb-2"]);
  });

  it("历史/进度/搜索默认关闭，显式开启后写入，关闭对应同步立即清理该类记录", async () => {
    const initial = await readJson(await call(PRIVATE_SPACE_PATH));
    expect(initial.settings).toEqual({
      historySync: false,
      progressSync: false,
      searchSync: false,
      metadataOptIn: false,
    });
    expect(initial.items).toEqual({favorite: [], history: [], progress: [], search: []});

    const historyItem = {
      id: "xa-1", sourceId: "xa", name: "同名秘密影片", year: "2024", type: "电影",
      episodeIndex: 0, episodeLabel: "第1集",
    };
    for (const [action, item] of [
      ["recordHistory", historyItem],
      ["recordProgress", {id: "xa-1", sourceId: "xa", name: "同名秘密影片", episodeIndex: 0, episodeLabel: "第1集", time: 60, duration: 120}],
    ] as const) {
      await expectError(call(PRIVATE_SPACE_PATH, {method: "POST", body: {action, item}}), 409, "private_sync_disabled");
    }
    await expectError(call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "recordSearch", sourceId: "xa", query: "测试"},
    }), 409, "private_sync_disabled");

    const enabled = await call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "updateSettings", settings: {historySync: true, progressSync: true, searchSync: true}},
    });
    expect(enabled.status).toBe(200);
    expect((await readJson(enabled)).settings).toMatchObject({
      historySync: true, progressSync: true, searchSync: true, metadataOptIn: false,
    });

    expect((await call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "recordHistory", item: historyItem}})).status).toBe(200);
    const progress = await call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "recordProgress", item: {id: "xa-1", sourceId: "xa", name: "同名秘密影片", episodeIndex: 0, episodeLabel: "第1集", time: 500, duration: 120}},
    });
    expect((await readJson(progress)).item).toMatchObject({time: 120, duration: 120, sourceId: "xa"});
    expect((await call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "recordSearch", sourceId: "xa", query: "  测试  "}})).status).toBe(200);
    expect((await call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "recordSearch", sourceId: "xa", query: "测试"}})).status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_space_items WHERE kind = 'search'").get()).toEqual({ n: 1 });

    const state = await readJson(await call(PRIVATE_SPACE_PATH));
    expect(state.items.history).toHaveLength(1);
    expect(state.items.progress).toHaveLength(1);
    expect(state.items.search).toHaveLength(1);
    expect(state.items.search[0]).toMatchObject({sourceId: "xa", query: "测试"});

    // A second unlocked session of the same account sees the same opt-in records.
    const a2Hash = await sha256Hex("token-a2");
    await seedGrant(db, a2Hash, "a", "grant-a2-000000000001");
    const crossDevice = await readJson(await call(PRIVATE_SPACE_PATH, {token: "token-a2", csrf: "csrf-a2"}));
    expect(crossDevice.settings).toMatchObject({historySync: true, progressSync: true, searchSync: true});
    expect(crossDevice.items.history).toHaveLength(1);
    expect(crossDevice.items.progress).toHaveLength(1);
    expect(crossDevice.items.search).toHaveLength(1);

    const removed = await readJson(await call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "remove", kind: "search", itemId: crossDevice.items.search[0].itemId},
    }));
    expect(removed).toEqual({ok: true, removed: true});
    expect((await readJson(await call(PRIVATE_SPACE_PATH))).items.search).toEqual([]);
    expect((await call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "recordSearch", sourceId: "xa", query: "测试"}})).status).toBe(200);

    // Turning a sync type off clears only that kind and leaves the other opt-ins intact.
    const disabled = await readJson(await call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "updateSettings", settings: {historySync: false}},
    }));
    expect(disabled.settings.historySync).toBe(false);
    expect(disabled.items.history).toEqual([]);
    expect(disabled.items.progress).toHaveLength(1);
    expect(disabled.items.search).toHaveLength(1);

    await expectError(call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "updateSettings", settings: {unknown: true}},
    }), 400, "invalid_private_settings");
  });

  it("关闭同步的设置校验与写入原子衔接，迟到的历史写入不能残留", async () => {
    await call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "updateSettings", settings: {historySync: true}},
    });
    const dbApi = env.DB as unknown as {prepare: (sql: string) => any};
    const originalPrepare = dbApi.prepare.bind(dbApi);
    let raced = false;
    const spy = vi.spyOn(dbApi, "prepare").mockImplementation((sql: string) => {
      const statement = originalPrepare(sql);
      if (raced || !sql.includes("INSERT INTO private_space_items") || !sql.includes("private_space_settings")) {
        return statement;
      }
      const racedStatement = {
        bind(...values: unknown[]) {
          statement.bind(...values);
          return racedStatement;
        },
        async run() {
          raced = true;
          // Simulate a concurrent disable request committing after this
          // write request arrived but before its INSERT executes.
          db.prepare("UPDATE private_space_settings SET history_sync = 0, updated_at = ? WHERE user_id = 'a'").run(now);
          db.prepare("DELETE FROM private_space_items WHERE user_id = 'a' AND kind = 'history'").run();
          return statement.run();
        },
      };
      return racedStatement;
    });

    await expectError(call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "recordHistory", item: {
        id: "xa-1", sourceId: "xa", name: "同名秘密影片", episodeIndex: 0, episodeLabel: "第1集",
      }},
    }), 409, "private_sync_disabled");
    expect(raced).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_space_items WHERE user_id = 'a' AND kind = 'history'").get())
      .toEqual({n: 0});
    expect(spy).toHaveBeenCalled();

    // Even if a legacy/corrupt row exists while its opt-in is off, GET must
    // not expose it while the user's current setting is disabled.
    await call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "updateSettings", settings: {historySync: true}},
    });
    await call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "recordHistory", item: {
        id: "xa-1", sourceId: "xa", name: "同名秘密影片", episodeIndex: 0, episodeLabel: "第1集",
      }},
    });
    db.prepare("UPDATE private_space_settings SET history_sync = 0 WHERE user_id = 'a'").run();
    const state = await readJson(await call(PRIVATE_SPACE_PATH));
    expect(state.settings.historySync).toBe(false);
    expect(state.items.history).toEqual([]);
  });

  it("授权清理只删除当前账号的指定范围，并支持恢复默认关闭设置", async () => {
    await call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "favorite", item: favoriteA}});
    await call(PRIVATE_SPACE_PATH, {token: "token-b1", csrf: "csrf-b1", method: "POST", body: {action: "favorite", item: favoriteB}});
    await call(PRIVATE_SPACE_PATH, {
      method: "POST",
      body: {action: "updateSettings", settings: {historySync: true, searchSync: true, metadataOptIn: true}},
    });
    await call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "recordHistory", item: {
      id: "xa-1", sourceId: "xa", name: "同名秘密影片", episodeIndex: 0, episodeLabel: "第1集",
    }}});
    await call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "recordSearch", sourceId: "xa", query: "清理测试"}});

    const cleared = await readJson(await call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "clear", scope: "favorite"}}));
    expect(cleared.items.favorite).toEqual([]);
    expect(cleared.items.history).toHaveLength(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_space_items WHERE user_id = 'b'").get()).toEqual({ n: 1 });

    const all = await readJson(await call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "clear", scope: "all"}}));
    expect(all.settings).toEqual({historySync: false, progressSync: false, searchSync: false, metadataOptIn: false});
    expect(all.items).toEqual({favorite: [], history: [], progress: [], search: []});
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_space_items WHERE user_id = 'a'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM private_space_items WHERE user_id = 'b'").get()).toEqual({ n: 1 });
  });

  it("未执行 0012 时旧隐私状态仍可用，新独立空间返回可识别的 503", async () => {
    const legacy = openDatabase(false);
    try {
      seedBase(legacy);
      const sessionHash = await seedSession(legacy, "a", "token-legacy", "csrf-legacy");
      await seedGrant(legacy, sessionHash, "a", "grant-legacy-000000001");
      const legacyEnv = wrap(legacy);
      const oldResponse = await privacyRoutes(makeRequest(PRIVACY_PATH, {token: "token-legacy", csrf: "csrf-legacy"}), legacyEnv, PRIVACY_PATH);
      expect(oldResponse?.status).toBe(200);
      await expectError(
        privacyRoutes(makeRequest(PRIVATE_SPACE_PATH, {token: "token-legacy", csrf: "csrf-legacy"}), legacyEnv, PRIVATE_SPACE_PATH)!,
        503,
        "private_space_unavailable",
      );
    } finally {
      legacy.close();
    }
  });
});

describe("隐私空间第三方资料开关", () => {
  it("默认关闭时不会访问片源或 TMDB；即使开关开启但未配置凭据也不请求网络", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expectError(call(PRIVATE_SPACE_META_PATH, {method: "GET"}), 405, "method_not_allowed");
    await expectError(call(PRIVATE_SPACE_META_PATH, {
      method: "POST",
      body: {sourceId: "xa", filmId: "xa-1"},
      csrf: null,
    }), 403, "csrf_failed");
    const off = await readJson(await call(PRIVATE_SPACE_META_PATH, {
      method: "POST",
      body: {sourceId: "xa", filmId: "xa-1"},
    }));
    expect(off).toEqual({enabled: false, matched: false});
    expect(fetchMock).not.toHaveBeenCalled();

    await call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "updateSettings", settings: {metadataOptIn: true}}});
    const noCredentials = await readJson(await call(PRIVATE_SPACE_META_PATH, {
      method: "POST",
      body: {sourceId: "xa", filmId: "xa-1"},
    }));
    expect(noCredentials).toEqual({enabled: false, matched: false});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("显式开启且配置 TMDB 后只返回文本资料，不下发第三方图片或播放地址", async () => {
    env.TMDB_READ_ACCESS_TOKEN = "tmdb-test-token";
    await call(PRIVATE_SPACE_PATH, {method: "POST", body: {action: "updateSettings", settings: {metadataOptIn: true}}});
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        const type = new URL(url).searchParams.get("type");
        return new Response(JSON.stringify({
          Status: 0,
          Answer: type === "A" ? [{type: 1, data: "93.184.216.34"}] : [],
        }), {status: 200, headers: {"content-type": "application/dns-json"}});
      }
      if (url.startsWith("https://xa.example/provide/vod/")) {
        return new Response(JSON.stringify({
          list: [{
            vod_id: 1,
            vod_name: "同名秘密影片",
            vod_year: "2024",
            type_name: "电影",
            vod_play_url: "正片$https://xa.example/media.m3u8",
            vod_content: "仅片源简介",
          }],
        }), {status: 200, headers: {"content-type": "application/json"}});
      }
      if (url.includes("/search/movie")) {
        return new Response(JSON.stringify({
          results: [{
            id: 99, title: "同名秘密影片", original_title: "Secret Same Name",
            release_date: "2024-01-01", poster_path: "/poster.jpg",
            popularity: 10, vote_average: 8.1, vote_count: 100,
          }],
        }), {status: 200, headers: {"content-type": "application/json"}});
      }
      if (url.includes("/search/tv")) {
        return new Response(JSON.stringify({results: []}), {status: 200, headers: {"content-type": "application/json"}});
      }
      if (url.includes("/movie/99")) {
        return new Response(JSON.stringify({
          id: 99, title: "同名秘密影片", original_title: "Secret Same Name",
          overview: "第三方简介", tagline: "一句宣传语", release_date: "2024-01-01",
          runtime: 112, vote_average: 8.1, vote_count: 100,
          genres: [{name: "剧情"}],
          credits: {cast: [{name: "演员甲", character: "角色乙", profile_path: "/face.jpg"}]},
          videos: {results: []},
          similar: {results: []},
        }), {status: 200, headers: {"content-type": "application/json"}});
      }
      return new Response(JSON.stringify({}), {status: 404, headers: {"content-type": "application/json"}});
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await call(PRIVATE_SPACE_META_PATH, {
      method: "POST",
      body: {sourceId: "xa", filmId: "xa-1"},
    });
    expect(response.status).toBe(200);
    const body = await readJson(response);
    expect(body).toMatchObject({enabled: true, matched: true});
    expect(body.meta).toMatchObject({
      title: "同名秘密影片",
      overview: "第三方简介",
      genres: ["剧情"],
      cast: [{name: "演员甲", character: "角色乙"}],
    });
    expect(calls.some(url => url.startsWith("https://xa.example/provide/vod/"))).toBe(true);
    const serialized = JSON.stringify(body);
    for (const forbidden of ["poster.jpg", "face.jpg", "image.tmdb.org", "media.m3u8"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});
