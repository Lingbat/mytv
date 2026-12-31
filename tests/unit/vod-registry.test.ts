import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { HttpError } from "../../src/worker/lib/http";
import { sha256Hex } from "../../src/worker/lib/crypto";
import {
  createDynamic,
  getDynamic,
  listDynamic,
  normalizeCandidate,
  normalizeMediaHosts,
  patchDynamic,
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

  async batch(statements: Array<{ run: () => Promise<{ meta: { changes: number } }> }>) {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* ignore rollback failure */ }
      throw error;
    }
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
  method: "GET" | "PATCH",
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
  method: "GET" | "PATCH",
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
      mediaHosts: ["cdn.example"],
    });
    expect(normalizeCandidate({
      url: "https://cms.example/provide/vod/",
      mediaHost: "1.1.1.1",
    })).toEqual({
      url: "https://cms.example/provide/vod/",
      mediaHost: "1.1.1.1",
      mediaHosts: ["1.1.1.1"],
    });
    expect(normalizeCandidate({
      url: "https://cms.example./provide/vod",
      mediaHost: "cdn.example",
    })).toEqual({
      url: "https://cms.example/provide/vod/",
      mediaHost: "cdn.example",
      mediaHosts: ["cdn.example"],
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
      .toEqual({ url, mediaHost: "cdn.example", mediaHosts: ["cdn.example"] });
  });

  it("normalizeMediaHosts 支持单值或 1–4 数组，逐项校验、去重并保留顺序", () => {
    expect(normalizeMediaHosts(" CDN.Example.:443 ")).toEqual(["cdn.example"]);
    expect(normalizeMediaHosts([
      "cdn2.example",
      "CDN.Example.:443",
      "cdn2.example",
      "cdn3.example",
    ])).toEqual(["cdn2.example", "cdn.example", "cdn3.example"]);
    expect(normalizeMediaHosts([
      "cdn1.example", "cdn2.example", "cdn3.example", "cdn4.example",
    ])).toHaveLength(4);
    for (const value of [
      [],
      ["cdn1.example", "cdn2.example", "cdn3.example", "cdn4.example", "cdn5.example"],
      ["cdn.example", "*.example.com"],
      ["cdn.example", "cdn.example:8443"],
      [123],
    ]) {
      expect(() => normalizeMediaHosts(value)).toThrow(HttpError);
    }

    const url = "https://cms.example/api.php/provide/vod/";
    expect(normalizeCandidate({
      url,
      mediaHost: "ignored.example",
      mediaHosts: ["first.example", "second.example", "first.example"],
    })).toEqual({
      url,
      mediaHost: "first.example",
      mediaHosts: ["first.example", "second.example"],
    });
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
        mediaHosts: ["a.example"],
        rating: "unknown",
        enabled: false,
        playbackMode: "legacy-proxy",
        privateEnabled: false,
      },
      {
        id: "xb",
        name: "普通源",
        url: "https://b.example/api.php/provide/vod/",
        mediaHost: "b.example",
        mediaHosts: ["b.example"],
        rating: "general",
        enabled: true,
        playbackMode: "legacy-proxy",
        privateEnabled: false,
      },
    ]);
    await expect(getDynamic(env, "xb")).resolves.toMatchObject({
      id: "xb",
      playbackMode: "legacy-proxy",
    });
  });

  it("0020 可重复执行，旧库缺模式表时稳定降级为 legacy-proxy", async () => {
    db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES ('xa', '旧库来源', 'https://cms.example/api.php/provide/vod/', 'cdn.example', 'general', 1, 1, 1)`,
    ).run();

    await expect(getDynamic(env, "xa")).resolves.toMatchObject({
      playbackMode: "legacy-proxy",
    });
    await expect(listDynamic(env)).resolves.toMatchObject([
      { id: "xa", playbackMode: "legacy-proxy" },
    ]);

    const migration = readFileSync("migrations/0020_vod_source_playback_modes.sql", "utf8");
    expect(() => db.exec(migration)).not.toThrow();
    expect(() => db.exec(migration)).not.toThrow();

    const columns = (db.prepare("PRAGMA table_info(vod_source_playback_modes)").all() as Array<{ name: string }>)
      .map(column => column.name);
    expect(columns).toEqual(["source_id", "playback_mode", "created_at", "updated_at"]);

    db.prepare(
      `INSERT INTO vod_source_playback_modes (source_id, playback_mode, created_at, updated_at)
       VALUES ('xa', 'strict-direct', 2, 2)`,
    ).run();
    await expect(getDynamic(env, "xa")).resolves.toMatchObject({
      playbackMode: "strict-direct",
    });
    expect(() => db.prepare(
      `INSERT INTO vod_source_playback_modes (source_id, playback_mode, created_at, updated_at)
       VALUES ('xa', 'legacy-proxy', 2, 2)`,
    ).run()).toThrow(/CHECK constraint failed|UNIQUE constraint failed/);
  });

  it("0021 可重复执行，多主机读取始终把 media_host 放第一并级联删除", async () => {
    db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES ('xa', '多主机来源', 'https://cms.example/provide/vod/', 'cdn-primary.example', 'general', 1, 1, 1)`,
    ).run();
    await expect(getDynamic(env, "xa")).resolves.toMatchObject({
      mediaHost: "cdn-primary.example",
      mediaHosts: ["cdn-primary.example"],
    });

    const migration = readFileSync("migrations/0021_vod_source_media_hosts.sql", "utf8");
    expect(() => db.exec(migration)).not.toThrow();
    expect(() => db.exec(migration)).not.toThrow();
    const columns = (db.prepare("PRAGMA table_info(vod_source_media_hosts)").all() as Array<{
      name: string;
      pk: number;
    }>);
    expect(columns.map(column => column.name)).toEqual([
      "source_id", "host", "created_at", "updated_at",
    ]);
    expect(columns.filter(column => column.pk > 0).map(column => column.name))
      .toEqual(["source_id", "host"]);

    db.prepare(
      `INSERT INTO vod_source_media_hosts (source_id, host, created_at, updated_at)
       VALUES ('xa', 'cdn-primary.example', 1, 1), ('xa', 'cdn2.example', 2, 2)`,
    ).run();
    await expect(getDynamic(env, "xa")).resolves.toMatchObject({
      mediaHost: "cdn-primary.example",
      mediaHosts: ["cdn-primary.example", "cdn2.example"],
    });
    await expect(listDynamic(env)).resolves.toMatchObject([{
      id: "xa",
      mediaHost: "cdn-primary.example",
      mediaHosts: ["cdn-primary.example", "cdn2.example"],
    }]);

    db.prepare("DELETE FROM vod_sources WHERE id = 'xa'").run();
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_media_hosts").get())
      .toEqual({ count: 0 });
  });

  it("strict-direct 创建要求 0020，失败时不留半成品；enabled 必须为 general", async () => {
    await expect(createDynamic(env, {
      name: "缺少迁移",
      url: "https://direct.example/api.php/provide/vod/",
      mediaHost: "media.example",
      rating: "general",
      playbackMode: "strict-direct",
      enabled: true,
    })).rejects.toMatchObject({ status: 503, code: "vod_registry_unavailable" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 0 });

    db.exec(readFileSync("migrations/0020_vod_source_playback_modes.sql", "utf8"));
    const created = await createDynamic(env, {
      name: "直连来源",
      url: "https://direct.example/api.php/provide/vod/",
      mediaHost: "media.example",
      rating: "general",
      playbackMode: "strict-direct",
      enabled: true,
    });
    expect(created).toMatchObject({
      id: "xa",
      playbackMode: "strict-direct",
      enabled: true,
    });
    expect(db.prepare(
      "SELECT playback_mode FROM vod_source_playback_modes WHERE source_id = ?",
    ).get("xa")).toEqual({ playback_mode: "strict-direct" });

    await expect(createDynamic(env, {
      name: "非法启用",
      url: "https://restricted.example/api.php/provide/vod/",
      mediaHost: "restricted.example",
      rating: "mixed",
      playbackMode: "strict-direct",
      enabled: true,
    })).rejects.toMatchObject({ status: 400, code: "vod_source_not_general" });
    await expect(createDynamic(env, {
      name: "非普通直连",
      url: "https://restricted.example/api.php/provide/vod/",
      mediaHost: "restricted.example",
      rating: "mixed",
      playbackMode: "strict-direct",
      enabled: false,
    })).rejects.toMatchObject({ status: 400, code: "vod_source_not_general" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 1 });

    const legacy = await createDynamic(env, {
      name: "旧流程来源",
      url: "https://legacy.example/api.php/provide/vod/",
      mediaHost: "legacy.example",
      rating: "general",
    });
    expect(legacy).toMatchObject({ playbackMode: "legacy-proxy", enabled: false });
    expect(db.prepare(
      "SELECT COUNT(*) AS count FROM vod_source_playback_modes WHERE source_id = ?",
    ).get(legacy.id)).toEqual({ count: 0 });

    await expect(patchDynamic(env, created.id, { rating: "mixed" }))
      .rejects.toMatchObject({ status: 400, code: "vod_source_not_general" });
    await expect(patchDynamic(env, created.id, { rating: "adult" }))
      .rejects.toMatchObject({ status: 400, code: "vod_source_not_general" });
    await expect(patchDynamic(env, created.id, { privateEnabled: true }))
      .rejects.toMatchObject({ status: 400, code: "vod_source_not_private" });
    await expect(callAdmin(`/api/admin/vod-sources/${created.id}`, "PATCH", { rating: "mixed" }))
      .rejects.toMatchObject({ status: 400, code: "vod_source_not_general" });
    await expect(callAdmin(`/api/admin/vod-sources/${created.id}`, "PATCH", { privateEnabled: true }))
      .rejects.toMatchObject({ status: 400, code: "vod_source_not_private" });
    expect(db.prepare("SELECT rating, enabled FROM vod_sources WHERE id = ?").get(created.id))
      .toEqual({ rating: "general", enabled: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log").get()).toEqual({ count: 0 });

    const patched = await patchDynamic(env, created.id, { enabled: false });
    expect(patched).toMatchObject({ playbackMode: "strict-direct", enabled: false });
    expect(db.prepare(
      "SELECT playback_mode FROM vod_source_playback_modes WHERE source_id = ?",
    ).get(created.id)).toEqual({ playback_mode: "strict-direct" });
  });

  it("strict-direct 多主机缺 0021 时 503，单主机保持旧行为，建表后写入全部主机行", async () => {
    db.exec(readFileSync("migrations/0020_vod_source_playback_modes.sql", "utf8"));
    await expect(createDynamic(env, {
      name: "缺迁移双主机",
      url: "https://multi-missing.example/provide/vod/",
      mediaHosts: ["first.example", "second.example"],
      rating: "general",
      playbackMode: "strict-direct",
      enabled: true,
    })).rejects.toMatchObject({ status: 503, code: "vod_registry_unavailable" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_playback_modes").get())
      .toEqual({ count: 0 });

    const legacySingle = await createDynamic(env, {
      name: "旧库单主机",
      url: "https://single.example/provide/vod/",
      mediaHost: "primary.example",
      rating: "general",
      playbackMode: "strict-direct",
      enabled: true,
    });
    expect(legacySingle).toMatchObject({
      mediaHost: "primary.example",
      mediaHosts: ["primary.example"],
      playbackMode: "strict-direct",
    });
    expect(() => db.prepare("SELECT COUNT(*) AS count FROM vod_source_media_hosts").get())
      .toThrow(/no such table/);

    db.exec(readFileSync("migrations/0021_vod_source_media_hosts.sql", "utf8"));
    db.exec(readFileSync("migrations/0021_vod_source_media_hosts.sql", "utf8"));
    const multi = await createDynamic(env, {
      name: "双主机直连",
      url: "https://multi.example/provide/vod/",
      mediaHosts: ["first.example", "second.example"],
      rating: "general",
      playbackMode: "strict-direct",
      enabled: true,
    });
    expect(multi).toMatchObject({
      id: "xb",
      mediaHost: "first.example",
      mediaHosts: ["first.example", "second.example"],
      playbackMode: "strict-direct",
    });
    expect(db.prepare(
      `SELECT host FROM vod_source_media_hosts
        WHERE source_id = ? ORDER BY created_at ASC, host ASC`,
    ).all("xb")).toEqual([
      { host: "first.example" },
      { host: "second.example" },
    ]);
    await expect(getDynamic(env, "xb")).resolves.toMatchObject({
      mediaHost: "first.example",
      mediaHosts: ["first.example", "second.example"],
    });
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
    const source = await createDynamic(env, {
      name: "存量来源",
      ...CANDIDATE,
      rating: "unknown",
    });
    await expect(callAdmin("/api/admin/vod-sources", "GET", undefined, { token: null }))
      .rejects.toMatchObject({ status: 401 });
    await expect(callAdmin("/api/admin/vod-sources", "GET", undefined, { token: "member-token" }))
      .rejects.toMatchObject({ status: 403 });
    await expect(callAdmin(`/api/admin/vod-sources/${source.id}`, "PATCH", {}, { token: null }))
      .rejects.toMatchObject({ status: 401 });
    await expect(callAdmin(`/api/admin/vod-sources/${source.id}`, "PATCH", {}, { csrf: null }))
      .rejects.toMatchObject({ status: 403, code: "csrf_failed" });

    const listed = await callAdmin("/api/admin/vod-sources", "GET");
    expect(listed?.status).toBe(200);
    await expect(listed?.json()).resolves.toMatchObject({
      sources: [{ id: source.id, rating: "unknown", enabled: false }],
    });
  });

  it("保留存量来源分级与启用 PATCH 约束", async () => {
    const source = await createDynamic(env, {
      name: "待分类",
      ...CANDIDATE,
      rating: "unknown",
    });

    await expect(callAdmin(`/api/admin/vod-sources/${source.id}`, "PATCH", { enabled: true }))
      .rejects.toMatchObject({ status: 400, code: "vod_source_not_general" });
    await expect(callAdmin(`/api/admin/vod-sources/${source.id}`, "PATCH", {
      rating: "general",
      enabled: true,
    })).resolves.toMatchObject({ status: 200 });

    const downgraded = await callAdmin(`/api/admin/vod-sources/${source.id}`, "PATCH", { rating: "mixed" });
    await expect(downgraded?.json()).resolves.toMatchObject({
      source: { id: source.id, rating: "mixed", enabled: false },
    });
    expect(db.prepare("SELECT rating, enabled FROM vod_sources WHERE id = ?").get(source.id))
      .toEqual({ rating: "mixed", enabled: 0 });

    await callAdmin(`/api/admin/vod-sources/${source.id}`, "PATCH", { rating: "general", enabled: true });
    await expect(callAdmin(`/api/admin/vod-sources/${source.id}`, "PATCH", {
      rating: "adult",
      enabled: true,
    })).rejects.toMatchObject({ status: 400, code: "vod_source_not_general" });
    expect(db.prepare("SELECT rating, enabled FROM vod_sources WHERE id = ?").get(source.id))
      .toEqual({ rating: "general", enabled: 1 });
  });

  it("现有 PATCH 不改写已有 strict-direct 播放模式", async () => {
    db.exec(readFileSync("migrations/0020_vod_source_playback_modes.sql", "utf8"));
    const source = await createDynamic(env, {
      name: "直连源",
      ...CANDIDATE,
      rating: "general",
      playbackMode: "strict-direct",
      enabled: true,
    });
    const response = await callAdmin(`/api/admin/vod-sources/${source.id}`, "PATCH", {
      playbackMode: "legacy-proxy",
      enabled: false,
    });
    expect(response?.status).toBe(200);
    await expect(response!.json()).resolves.toMatchObject({
      source: { id: source.id, enabled: false, playbackMode: "strict-direct" },
    });
    expect(db.prepare(
      "SELECT playback_mode FROM vod_source_playback_modes WHERE source_id = ?",
    ).get(source.id)).toEqual({ playback_mode: "strict-direct" });
  });

  it("拒绝非法方法、编号、字段和不存在记录", async () => {
    await expect(callAdmin("/api/admin/vod-sources", "PATCH", {})).rejects.toMatchObject({
      status: 405,
    });
    await expect(callAdmin("/api/admin/vod-sources/aa", "PATCH", {})).rejects.toMatchObject({
      status: 400,
    });
    const source = await createDynamic(env, {
      name: "字段校验来源",
      ...CANDIDATE,
      rating: "unknown",
    });
    await expect(callAdmin(`/api/admin/vod-sources/${source.id}`, "PATCH", { enabled: "yes" }))
      .rejects.toMatchObject({ status: 400, code: "invalid_enabled" });
    await expect(callAdmin(`/api/admin/vod-sources/${source.id}`, "PATCH", { rating: "other" }))
      .rejects.toMatchObject({ status: 400, code: "invalid_rating" });
    await expect(callAdmin("/api/admin/vod-sources/xb", "PATCH", { enabled: false }))
      .rejects.toMatchObject({ status: 404, code: "vod_source_not_found" });
    await expect(callAdmin(`/api/admin/vod-sources/${source.id}/extra`, "PATCH", {}))
      .resolves.toBeNull();
  });
});
