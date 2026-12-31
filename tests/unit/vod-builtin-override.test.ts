import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { providers } from "../../src/worker/lib/vod-builtins";
import {
  builtinSourceKeyForCatalogUrl,
  catalogUrlKey,
  createDynamic,
  getDynamic,
  listDynamic,
  replaceDynamicMediaHosts,
} from "../../src/worker/lib/vod-registry";
import {
  getVodSourceLink,
  listVodSourceLinks,
  markVodSourceLinkResult,
  safeVodLinkError,
} from "../../src/worker/lib/vod-links";
import { vodRoutes } from "../../src/worker/routes/vod";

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

const MIGRATIONS = [
  "0001_init.sql",
  "0003_health.sql",
  "0008_vod_sources.sql",
  "0010_subscriptions.sql",
  "0020_vod_source_playback_modes.sql",
  "0021_vod_source_media_hosts.sql",
  "0022_vod_source_links_and_refresh.sql",
];

const TOKEN = "builtin-override-token";
const BUILTIN_BD_URL = providers.bd.base;
const ENTRY_KEY = catalogUrlKey(BUILTIN_BD_URL);

let db: DatabaseSync;
let env: Env;

function request(path: string): Request {
  return new Request(`https://mytv.test${path}`, {
    headers: { cookie: `mytv_session=${TOKEN}` },
  });
}

function addSubscription(id: string): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO subscriptions
       (id, name, input_kind, remote_url, format, current_version, revision,
        created_by, created_at, updated_at)
     VALUES (?, '百度订阅', 'text', NULL, 'multi', 1, 1, 'member', ?, ?)`,
  ).run(id, now, now);
}

function addOverrideSource(hosts: readonly string[] = ["cdn1.example"]): Promise<{
  id: string;
}> {
  return createDynamic(env, {
    name: "百度（订阅快照）",
    url: BUILTIN_BD_URL,
    mediaHosts: hosts,
    rating: "general",
    playbackMode: "strict-direct",
    enabled: true,
    link: { subscriptionId: "sub-baidu", entryKey: ENTRY_KEY, entryIndex: 0 },
  });
}

function disableOtherBuiltins(): void {
  const insert = db.prepare("INSERT OR IGNORE INTO vod_disabled (provider) VALUES (?)");
  for (const provider of ["iq", "ik", "md", "hn", "lz"]) insert.run(provider);
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  for (const file of MIGRATIONS) db.exec(readFileSync(`migrations/${file}`, "utf8"));
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('member', 'member', 'hash', 'user', 0, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'member', 'csrf', 1, ?)`,
  ).run(await sha256Hex(TOKEN), Date.now() + 600_000);
  env = { DB: new SqliteD1(db) as unknown as D1Database } as unknown as Env;
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

describe("0022 迁移与来源关联", () => {
  it("迁移可重复执行并约束关联唯一性与刷新记录", () => {
    const migration = readFileSync(
      "migrations/0022_vod_source_links_and_refresh.sql",
      "utf8",
    );
    expect(() => db.exec(migration)).not.toThrow();
    expect(() => db.exec(migration)).not.toThrow();

    const links = db.prepare("PRAGMA table_info(vod_source_links)").all() as Array<{
      name: string;
      pk: number;
    }>;
    expect(links.map(column => column.name)).toEqual([
      "source_id",
      "subscription_id",
      "entry_key",
      "entry_index",
      "last_checked_version",
      "last_checked_at",
      "last_success_at",
      "last_status",
      "last_error",
      "created_at",
      "updated_at",
    ]);
    expect(links.filter(column => column.pk > 0).map(column => column.name))
      .toEqual(["source_id"]);

    const runs = db.prepare("PRAGMA table_info(subscription_refresh_runs)").all() as Array<{
      name: string;
      pk: number;
    }>;
    expect(runs.map(column => column.name)).toEqual([
      "subscription_id",
      "run_day",
      "status",
      "version",
      "sources_checked",
      "sources_updated",
      "sources_failed",
      "error",
      "started_at",
      "finished_at",
    ]);
    expect(runs.filter(column => column.pk > 0).map(column => column.name))
      .toEqual(["subscription_id", "run_day"]);

    addSubscription("sub-runs");
    expect(() => db.prepare(
      `INSERT INTO subscription_refresh_runs
         (subscription_id, run_day, status, version, sources_checked,
          sources_updated, sources_failed, error, started_at, finished_at)
       VALUES ('sub-runs', '2026-12-31', 'ok', 1, 1, 0, 0, NULL, 1, 2)`,
    ).run()).not.toThrow();
    expect(() => db.prepare(
      `INSERT INTO subscription_refresh_runs
         (subscription_id, run_day, status, started_at, finished_at)
       VALUES ('sub-runs', 'bad-day', 'running', 1, 2)`,
    ).run()).toThrow(/CHECK constraint failed/);
    expect(() => db.prepare(
      `INSERT INTO subscription_refresh_runs
         (subscription_id, run_day, status, started_at, finished_at)
       VALUES ('sub-runs', '2026-12-31', 'running', 1, 2)`,
    ).run()).toThrow(/UNIQUE constraint failed|PRIMARY KEY/);
  });

  it("strict-direct 可导入与内置 bd 同地址的源并原子写入 link 与审计", async () => {
    addSubscription("sub-baidu");
    expect(builtinSourceKeyForCatalogUrl(BUILTIN_BD_URL)).toBe("bd");
    expect(builtinSourceKeyForCatalogUrl("https://cms.example/api.php/provide/vod/")).toBeNull();
    expect(builtinSourceKeyForCatalogUrl("not a url")).toBeNull();

    const created = await createDynamic(env, {
      name: "百度（订阅快照）",
      url: BUILTIN_BD_URL,
      mediaHosts: ["cdn1.example", "cdn2.example"],
      rating: "general",
      playbackMode: "strict-direct",
      enabled: true,
      link: { subscriptionId: "sub-baidu", entryKey: ENTRY_KEY, entryIndex: 0 },
    }, {
      actorId: "member",
      action: "vod_source.import",
      targetType: "vod_source",
      detail: source => ({ sourceId: source.id }),
    });

    expect(created).toMatchObject({
      id: "xa",
      url: BUILTIN_BD_URL,
      playbackMode: "strict-direct",
      enabled: true,
      mediaHosts: ["cdn1.example", "cdn2.example"],
    });
    expect(db.prepare(
      "SELECT url, media_host, enabled FROM vod_sources WHERE id = 'xa'",
    ).get()).toEqual({
      url: BUILTIN_BD_URL,
      media_host: "cdn1.example",
      enabled: 1,
    });
    expect(db.prepare(
      "SELECT playback_mode FROM vod_source_playback_modes WHERE source_id = 'xa'",
    ).get()).toEqual({ playback_mode: "strict-direct" });
    expect(db.prepare(
      `SELECT host FROM vod_source_media_hosts
        WHERE source_id = 'xa' ORDER BY created_at ASC, host ASC`,
    ).all()).toEqual([{ host: "cdn1.example" }, { host: "cdn2.example" }]);

    const linkRow = db.prepare(
      `SELECT source_id, subscription_id, entry_key, entry_index, last_status,
              last_checked_version, last_checked_at, last_success_at, last_error
         FROM vod_source_links WHERE source_id = 'xa'`,
    ).get();
    expect(linkRow).toEqual({
      source_id: "xa",
      subscription_id: "sub-baidu",
      entry_key: ENTRY_KEY,
      entry_index: 0,
      last_status: "pending",
      last_checked_version: null,
      last_checked_at: null,
      last_success_at: null,
      last_error: null,
    });
    await expect(getVodSourceLink(env, "xa")).resolves.toEqual({
      sourceId: "xa",
      subscriptionId: "sub-baidu",
      entryKey: ENTRY_KEY,
      entryIndex: 0,
      lastCheckedVersion: null,
      lastCheckedAt: null,
      lastSuccessAt: null,
      lastStatus: "pending",
      lastError: null,
    });
    await expect(listVodSourceLinks(env, "sub-baidu")).resolves.toHaveLength(1);
    expect(db.prepare(
      `SELECT action, target_id FROM audit_log WHERE action = 'vod_source.import'`,
    ).get()).toEqual({ action: "vod_source.import", target_id: "xa" });
  });

  it("legacy-proxy 同内置地址仍 409 且提示直连升级，同 URL 第二个动态源也 409", async () => {
    addSubscription("sub-baidu");
    await expect(createDynamic(env, {
      name: "旧代理覆盖",
      url: BUILTIN_BD_URL,
      mediaHost: "cdn1.example",
      rating: "general",
    })).rejects.toMatchObject({ status: 409, code: "vod_source_duplicate" });
    await expect(createDynamic(env, {
      name: "旧代理覆盖",
      url: BUILTIN_BD_URL,
      mediaHost: "cdn1.example",
      rating: "general",
    })).rejects.toThrow(/浏览器直连/);
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 0 });

    await addOverrideSource(["cdn1.example"]);
    await expect(createDynamic(env, {
      name: "重复导入",
      url: BUILTIN_BD_URL,
      mediaHost: "cdn2.example",
      rating: "general",
      playbackMode: "strict-direct",
      enabled: true,
      link: { subscriptionId: "sub-baidu", entryKey: ENTRY_KEY, entryIndex: 1 },
    })).rejects.toMatchObject({ status: 409, code: "vod_source_duplicate" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_links").get()).toEqual({ count: 1 });
  });

  it("删除来源或订阅时关联行级联删除", async () => {
    addSubscription("sub-baidu");
    await addOverrideSource();
    await expect(getVodSourceLink(env, "xa")).resolves.not.toBeNull();

    db.prepare("DELETE FROM vod_sources WHERE id = 'xa'").run();
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_links").get()).toEqual({ count: 0 });

    addSubscription("sub-other");
    await createDynamic(env, {
      name: "另一快照源",
      url: "https://cms.example/api.php/provide/vod/",
      mediaHost: "cdn.example",
      rating: "general",
      playbackMode: "strict-direct",
      enabled: true,
      link: { subscriptionId: "sub-other", entryKey: "https://cms.example/api.php/provide/vod", entryIndex: 0 },
    });
    db.prepare("DELETE FROM subscriptions WHERE id = 'sub-other'").run();
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_links").get()).toEqual({ count: 0 });
    // The imported source survives subscription removal; only its link is dropped.
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 1 });
  });

  it("markVodSourceLinkResult 记录版本与成功时间，并安全截断错误文本", async () => {
    addSubscription("sub-baidu");
    await addOverrideSource();
    expect(safeVodLinkError("bad\n\tmessage")).toBe("bad message");

    await markVodSourceLinkResult(env, "xa", {
      status: "failed",
      version: 2,
      error: "x".repeat(260) + "\n",
      now: 111,
    });
    const failed = await getVodSourceLink(env, "xa");
    expect(failed).toMatchObject({
      lastStatus: "failed",
      lastCheckedVersion: 2,
      lastCheckedAt: 111,
      lastSuccessAt: null,
      entryIndex: 0,
    });
    expect(failed?.lastError).toHaveLength(200);
    expect(failed?.lastError).not.toMatch(/[\n\t]/);

    await markVodSourceLinkResult(env, "xa", {
      status: "ok",
      version: 3,
      entryIndex: 2,
      error: null,
      now: 222,
    });
    await expect(getVodSourceLink(env, "xa")).resolves.toMatchObject({
      lastStatus: "ok",
      lastCheckedVersion: 3,
      lastCheckedAt: 222,
      lastSuccessAt: 222,
      lastError: null,
      entryIndex: 2,
    });

    await markVodSourceLinkResult(env, "xa", {
      status: "failed",
      version: 4,
      error: "upstream timeout",
      now: 333,
    });
    await expect(getVodSourceLink(env, "xa")).resolves.toMatchObject({
      lastStatus: "failed",
      lastCheckedVersion: 4,
      lastCheckedAt: 333,
      lastSuccessAt: 222,
      lastError: "upstream timeout",
      entryIndex: 2,
    });
  });

  it("缺 0022 表时关联导入 503 且不留半成品，链接读取保持旧库兼容", async () => {
    addSubscription("sub-baidu");
    db.exec("DROP TABLE vod_source_links");
    await expect(createDynamic(env, {
      name: "缺迁移覆盖",
      url: BUILTIN_BD_URL,
      mediaHost: "cdn1.example",
      rating: "general",
      playbackMode: "strict-direct",
      enabled: true,
      link: { subscriptionId: "sub-baidu", entryKey: ENTRY_KEY, entryIndex: 0 },
    }, {
      actorId: "member",
      action: "vod_source.import",
      targetType: "vod_source",
      detail: source => ({ sourceId: source.id }),
    })).rejects.toMatchObject({ status: 503, code: "vod_registry_unavailable" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_sources").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_playback_modes").get())
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM vod_source_media_hosts").get())
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log").get()).toEqual({ count: 0 });

    await expect(listVodSourceLinks(env, "sub-baidu")).resolves.toEqual([]);
    await expect(getVodSourceLink(env, "xa")).resolves.toBeNull();
    await expect(markVodSourceLinkResult(env, "xa", {
      status: "ok",
      version: 1,
      now: 1,
    })).rejects.toMatchObject({ status: 503, code: "vod_registry_unavailable" });
  });
});

describe("内置覆盖后的来源目录与聚合搜索", () => {
  it("/api/vod/sources 隐藏被覆盖的 bd 并列出动态源，其他内置源保留", async () => {
    addSubscription("sub-baidu");
    const before = await (await vodRoutes(request("/api/vod/sources"), env, "/api/vod/sources"))!
      .json() as { sources: Array<{ id: string; builtin: boolean }> };
    expect(before.sources.map(source => source.id)).toContain("bd");
    expect(before.sources.find(source => source.id === "bd")?.builtin).toBe(true);

    await addOverrideSource(["cdn1.example"]);
    const after = await (await vodRoutes(request("/api/vod/sources"), env, "/api/vod/sources"))!
      .json() as {
        sources: Array<{
          id: string;
          name: string;
          builtin: boolean;
          playbackMode?: string;
          capabilities: { search: boolean };
        }>;
      };
    const ids = after.sources.map(source => source.id);
    expect(ids).not.toContain("bd");
    for (const id of ["iq", "md", "hn", "ik", "lz"]) expect(ids).toContain(id);
    expect(after.sources.find(source => source.id === "xa")).toMatchObject({
      name: "百度（订阅快照）",
      builtin: false,
      playbackMode: "strict-direct",
      capabilities: { search: true },
    });
    expect(JSON.stringify(after)).not.toContain("cdn1.example");
  });

  it("聚合搜索不重复请求内置 bd，只返回动态覆盖来源的结果", async () => {
    addSubscription("sub-baidu");
    disableOtherBuiltins();
    await addOverrideSource(["cdn1.example"]);

    const cmsCalls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") {
        return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
      }
      if (url.href.startsWith(BUILTIN_BD_URL)) {
        cmsCalls.push(url.href);
        return Response.json({
          page: 1,
          pagecount: 1,
          list: [{
            vod_id: 5,
            vod_name: "覆盖来源影片",
            type_id: 1,
            type_name: "动作片",
            vod_year: "2025",
            vod_time: "2025-01-01 00:00:00",
            vod_play_url: "正片$https://cdn1.example/video/5.m3u8",
          }],
        });
      }
      throw new Error("unexpected upstream host " + url.hostname);
    }));

    const response = await vodRoutes(request("/api/vod?q=%E8%A6%86%E7%9B%96"), env, "/api/vod");
    const result = await response!.json() as {
      list: Array<{ id: string; options: Array<{ id: string; sourceId: string }> }>;
      partial: boolean;
    };
    expect(result.partial).toBe(false);
    expect(result.list).toHaveLength(1);
    expect(result.list[0].options).toEqual([
      expect.objectContaining({ id: "xa-5", sourceId: "xa" }),
    ]);
    expect(result.list.flatMap(item => item.options.map(option => option.sourceId)))
      .not.toContain("bd");
    expect(cmsCalls).toHaveLength(1);
    const called = new URL(cmsCalls[0]);
    expect(called.searchParams.get("ac")).toBe("detail");
    expect(called.searchParams.get("wd")).toBe("覆盖");
    expect(called.searchParams.get("pg")).toBe("1");
  });
});

describe("动态来源媒体主机原子替换", () => {
  it("支持主主机变更、新增与移除主机，并对同值调用保持无写入", async () => {
    addSubscription("sub-baidu");
    const created = await addOverrideSource(["cdn1.example", "cdn2.example"]);
    const before = db.prepare(
      "SELECT media_host, updated_at FROM vod_sources WHERE id = ?",
    ).get(created.id) as { media_host: string; updated_at: number };

    const replaced = await replaceDynamicMediaHosts(
      env,
      created.id,
      ["cdn2.example", "cdn3.example", "cdn4.example"],
      {
        actorId: "member",
        action: "vod_source.refresh_hosts",
        detail: source => ({ sourceId: source.id, hosts: source.mediaHosts }),
      },
    );
    expect(replaced).toMatchObject({
      id: created.id,
      mediaHost: "cdn2.example",
      mediaHosts: ["cdn2.example", "cdn3.example", "cdn4.example"],
      playbackMode: "strict-direct",
    });
    expect(db.prepare(
      "SELECT media_host, updated_at FROM vod_sources WHERE id = ?",
    ).get(created.id)).toMatchObject({ media_host: "cdn2.example" });
    const after = db.prepare(
      "SELECT media_host, updated_at FROM vod_sources WHERE id = ?",
    ).get(created.id) as { media_host: string; updated_at: number };
    expect(after.updated_at).toBeGreaterThanOrEqual(before.updated_at);
    expect(db.prepare(
      `SELECT host, created_at, updated_at FROM vod_source_media_hosts
        WHERE source_id = ? ORDER BY host ASC`,
    ).all(created.id)).toEqual([
      { host: "cdn2.example", created_at: after.updated_at, updated_at: after.updated_at },
      { host: "cdn3.example", created_at: after.updated_at, updated_at: after.updated_at },
      { host: "cdn4.example", created_at: after.updated_at, updated_at: after.updated_at },
    ]);
    expect(db.prepare(
      "SELECT action, target_id, detail FROM audit_log WHERE action = 'vod_source.refresh_hosts'",
    ).get()).toEqual({
      action: "vod_source.refresh_hosts",
      target_id: created.id,
      detail: JSON.stringify({
        sourceId: created.id,
        hosts: ["cdn2.example", "cdn3.example", "cdn4.example"],
      }),
    });

    const noop = await replaceDynamicMediaHosts(
      env,
      created.id,
      ["cdn2.example", "cdn3.example", "cdn4.example"],
    );
    expect(noop.mediaHosts).toEqual(["cdn2.example", "cdn3.example", "cdn4.example"]);
    expect(db.prepare(
      "SELECT updated_at FROM vod_sources WHERE id = ?",
    ).get(created.id)).toEqual({ updated_at: after.updated_at });
    expect(db.prepare(
      "SELECT COUNT(*) AS count FROM audit_log WHERE action = 'vod_source.refresh_hosts'",
    ).get()).toEqual({ count: 1 });

    const reduced = await replaceDynamicMediaHosts(env, created.id, ["cdn4.example"]);
    expect(reduced).toMatchObject({
      mediaHost: "cdn4.example",
      mediaHosts: ["cdn4.example"],
    });
    expect(db.prepare(
      "SELECT host FROM vod_source_media_hosts WHERE source_id = ?",
    ).all(created.id)).toEqual([{ host: "cdn4.example" }]);

    await expect(replaceDynamicMediaHosts(env, created.id, [])).rejects.toMatchObject({
      status: 400,
      code: "invalid_vod_media_host",
    });
    await expect(replaceDynamicMediaHosts(env, created.id, [
      "a.example", "b.example", "c.example", "d.example", "e.example",
    ])).rejects.toMatchObject({ status: 400, code: "invalid_vod_media_host" });
    await expect(replaceDynamicMediaHosts(env, "xb", ["cdn.example"])).rejects.toMatchObject({
      status: 404,
      code: "vod_source_not_found",
    });
    expect(await getDynamic(env, created.id)).toMatchObject({
      mediaHost: "cdn4.example",
      mediaHosts: ["cdn4.example"],
    });
    expect((await listDynamic(env)).find(source => source.id === created.id)?.mediaHosts)
      .toEqual(["cdn4.example"]);
  });

  it("主机写入失败时整批回滚，保留旧主主机与旧主机行", async () => {
    addSubscription("sub-baidu");
    const created = await addOverrideSource(["old1.example", "old2.example"]);
    db.exec(`
      CREATE TRIGGER fail_vod_media_host_insert
      BEFORE INSERT ON vod_source_media_hosts
      WHEN NEW.host = 'boom.example'
      BEGIN
        SELECT RAISE(ABORT, 'host_insert_failed');
      END;
    `);
    await expect(replaceDynamicMediaHosts(
      env,
      created.id,
      ["new1.example", "boom.example"],
    )).rejects.toThrow(/host_insert_failed/);

    expect(db.prepare(
      "SELECT media_host FROM vod_sources WHERE id = ?",
    ).get(created.id)).toEqual({ media_host: "old1.example" });
    expect(db.prepare(
      `SELECT host FROM vod_source_media_hosts
        WHERE source_id = ? ORDER BY host ASC`,
    ).all(created.id)).toEqual([{ host: "old1.example" }, { host: "old2.example" }]);
    await expect(getDynamic(env, created.id)).resolves.toMatchObject({
      mediaHost: "old1.example",
      mediaHosts: ["old1.example", "old2.example"],
    });
  });

  it("缺 0021 媒体主机表时返回 503 且不改动来源", async () => {
    addSubscription("sub-baidu");
    const created = await addOverrideSource(["cdn1.example"]);
    db.exec("DROP TABLE vod_source_media_hosts");
    await expect(replaceDynamicMediaHosts(env, created.id, [
      "next1.example",
      "next2.example",
    ])).rejects.toMatchObject({ status: 503, code: "vod_registry_unavailable" });
    expect(db.prepare(
      "SELECT media_host FROM vod_sources WHERE id = ?",
    ).get(created.id)).toEqual({ media_host: "cdn1.example" });
    await expect(getDynamic(env, created.id)).resolves.toMatchObject({
      mediaHost: "cdn1.example",
      mediaHosts: ["cdn1.example"],
    });
  });
});
