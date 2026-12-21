import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import {
  buildAnswerMessages,
  loadAiUserData,
  loadRestrictedVodSources,
  type AiFetch,
} from "../../src/worker/lib/ai";
import { handleAiChat, type AiRouteDeps } from "../../src/worker/routes/ai";
import { preferencesRoutes } from "../../src/worker/routes/preferences";
import { syncRoutes } from "../../src/worker/routes/sync";

class SqliteD1 {
  constructor(private readonly database: DatabaseSync) {}

  prepare(sql: string) {
    return this.statement(sql, []);
  }

  private statement(sql: string, args: unknown[]) {
    return {
      bind: (...values: unknown[]) => this.statement(sql, values),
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
  }

  async batch(statements: Array<{ run: () => Promise<{ meta: { changes: number } }> }>) {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }
}

let db: DatabaseSync;
let env: Env;
let stampCounter = 0;

function openDatabase(migrations: string[]): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  for (const name of migrations) {
    database.exec(readFileSync(`migrations/${name}.sql`, "utf8"));
  }
  return database;
}

function wrap(database: DatabaseSync): { d1: D1Database; env: Env } {
  const d1 = new SqliteD1(database) as unknown as D1Database;
  return { d1, env: { DB: d1 } as unknown as Env };
}

async function addUser(database: DatabaseSync, id: string): Promise<void> {
  database.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', 'user', 0, 0, 0)`,
  ).run(id, `user_${id}`);
  database.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, ?, 'csrf', ?, ?)`,
  ).run(await sha256Hex(id), id, Date.now() - 1000, Date.now() + 600_000);
}

function addVodSources(database: DatabaseSync): void {
  const insert = database.prepare(
    `INSERT INTO vod_sources
       (id, name, url, media_host, rating, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1)`,
  );
  insert.run("xa", "秘密片库", "https://xa.example/provide/vod/", "xa.example", "adult", 0);
  insert.run("xb", "混合片库", "https://xb.example/provide/vod/", "xb.example", "mixed", 0);
  insert.run("xc", "未知片库", "https://xc.example/provide/vod/", "xc.example", "unknown", 0);
  insert.run("xd", "伪装私密", "https://xd.example/provide/vod/", "xd.example", "general", 1);
  insert.run("xe", "普通动态", "https://xe.example/provide/vod/", "xe.example", "general", 1);
}

function markPrivateSources(database: DatabaseSync): void {
  const mark = database.prepare("INSERT INTO private_vod_sources (source_id) VALUES (?)");
  mark.run("xa");
  // Legacy/corrupted flag on a general row must still be treated as restricted.
  mark.run("xd");
}

function apiRequest(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    session?: string | null;
    csrf?: string | null;
  } = {},
): Request {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {};
  if (options.session !== null) headers.cookie = `mytv_session=${options.session ?? "a"}`;
  if (method !== "GET" && options.csrf !== null) headers["x-csrf-token"] = options.csrf ?? "csrf";
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://mytv.test${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

function nextStamp(): string {
  stampCounter += 1;
  return `1${String(stampCounter).padStart(13, "0")}:${"a".repeat(32)}`;
}

function change(id: string, value: unknown, kind = "vodFav") {
  return { kind, id, stamp: nextStamp(), value };
}

function rawItem(
  database: DatabaseSync,
  kind: string,
  id: string,
  value: unknown,
  userId = "a",
): void {
  database.prepare(
    `INSERT INTO account_items (user_id, kind, item_id, stamp, payload) VALUES (?, ?, ?, ?, ?)`,
  ).run(userId, kind, id, nextStamp(), JSON.stringify(value));
}

async function syncGet(targetEnv: Env, after = 0, options: Parameters<typeof apiRequest>[1] = {}) {
  return syncRoutes(
    apiRequest(`/api/sync?uid=a&after=${after}`, options),
    targetEnv,
    "/api/sync",
  );
}

async function syncPost(targetEnv: Env, body: unknown, options: Parameters<typeof apiRequest>[1] = {}) {
  return syncRoutes(
    apiRequest("/api/sync?uid=a&after=0", { method: "POST", body, ...options }),
    targetEnv,
    "/api/sync",
  );
}

async function preferenceGet(targetEnv: Env, options: Parameters<typeof apiRequest>[1] = {}) {
  return preferencesRoutes(apiRequest("/api/preferences", options), targetEnv, "/api/preferences");
}

async function preferencePost(
  targetEnv: Env,
  body: unknown,
  options: Parameters<typeof apiRequest>[1] = {},
) {
  return preferencesRoutes(
    apiRequest("/api/preferences", { method: "POST", body, ...options }),
    targetEnv,
    "/api/preferences",
  );
}

async function rejected(promise: Promise<unknown>): Promise<{ status: number; code: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    return error as { status: number; code: string; message: string };
  }
  throw new Error("expected request to reject");
}

beforeEach(async () => {
  stampCounter = 0;
  db = openDatabase([
    "0001_init",
    "0002_sync",
    "0005_ai",
    "0006_preferences",
    "0008_vod_sources",
    "0009_privacy",
  ]);
  await addUser(db, "a");
  await addUser(db, "b");
  addVodSources(db);
  markPrivateSources(db);
  env = wrap(db).env;
});

afterEach(() => {
  db.close();
});

describe("服务端受限来源隔离策略", () => {
  it("合并 adult/mixed/unknown 分级与 private 标记，并保留普通 general 动态源", async () => {
    const policy = await loadRestrictedVodSources(wrap(db).d1);
    expect([...policy.ids].sort()).toEqual(["xa", "xb", "xc", "xd"]);
    expect([...policy.names].sort()).toEqual(["伪装私密", "混合片库", "未知片库", "秘密片库"].sort());
    expect(policy.ids.has("xe")).toBe(false);
    expect(policy.names.has("普通动态")).toBe(false);
  });

  it("缺少 private_vod_sources 时仍按 vod_sources 分级降级，不破坏普通动态源", async () => {
    const legacy = openDatabase(["0001_init", "0002_sync", "0006_preferences", "0008_vod_sources"]);
    await addUser(legacy, "a");
    addVodSources(legacy);
    const legacyEnv = wrap(legacy).env;
    try {
      const policy = await loadRestrictedVodSources(wrap(legacy).d1);
      expect([...policy.ids].sort()).toEqual(["xa", "xb", "xc"]);
      expect(policy.names.has("秘密片库")).toBe(true);

      const denied = await rejected(syncPost(legacyEnv, [
        change("fav-ordinary", { id: "fav-ordinary", name: "普通收藏" }),
        change("xa-7", { id: "xa-7", name: "受限影片" }),
      ]));
      expect(denied).toMatchObject({ status: 403, code: "private_sync_forbidden" });

      const allowedEdit = change("xe-7", {
        id: "xe-7",
        name: "普通动态影片",
        source: "普通动态",
        options: [{ id: "xe-7", source: "普通动态" }],
      });
      expect((await syncPost(legacyEnv, [allowedEdit]))?.status).toBe(200);
      const listed = await (await syncGet(legacyEnv))!.json() as {
        rows: Array<{ id: string }>;
      };
      expect(listed.rows.map(row => row.id)).toEqual(["xe-7"]);
    } finally {
      legacy.close();
    }
  });

  it("vod_sources 与 private_vod_sources 都缺失时安全降级为空集合", async () => {
    const legacy = openDatabase(["0001_init", "0002_sync", "0005_ai", "0006_preferences"]);
    await addUser(legacy, "a");
    const { d1 } = wrap(legacy);
    const legacyEnv = wrap(legacy).env;
    try {
      const policy = await loadRestrictedVodSources(d1);
      expect([...policy.ids]).toEqual([]);
      expect([...policy.names]).toEqual([]);

      const ordinary = { id: "iq-9", name: "普通旧库影片", source: "爱奇资源" };
      await syncPost(legacyEnv, [change("iq-9", ordinary)]);
      const synced = await (await syncGet(legacyEnv))!.json() as { rows: Array<{ value: unknown }> };
      expect(synced.rows[0].value).toEqual(ordinary);

      await preferencePost(legacyEnv, { kind: "vod", key: "旧片", value: "爱奇资源" });
      const prefs = await (await preferenceGet(legacyEnv))!.json() as {
        vod: Record<string, string>;
      };
      expect(prefs.vod["旧片"]).toBe("爱奇资源");

      rawItem(legacy, "vodHistory", "iq-10", { name: "旧库历史" });
      const ai = await loadAiUserData(d1, "a");
      expect(ai.history.map(row => row.name)).toEqual(["旧库历史"]);
    } finally {
      legacy.close();
    }
  });
});

describe("普通同步与旧污染过滤", () => {
  it("普通直播、内置点播与普通动态源保持同步和 rev 游标行为", async () => {
    const edits = [
      change("live:1", { id: "live:1", name: "央视新闻", channelId: "channel-uuid" }, "liveFav"),
      change("iq-123", {
        id: "iq-123",
        name: "普通电影",
        source: "爱奇资源",
        options: [{ id: "iq-123", source: "爱奇资源" }],
      }),
      change("xe-42", {
        id: "xe-42",
        name: "普通动态影片",
        source: "普通动态",
        playId: "xe-42",
        options: [{ id: "xe-42", source: "普通动态" }],
      }),
      change("普通动态", { id: "普通动态", latency: 25, failed: 0 }, "vodLine"),
    ];
    const accepted = await (await syncPost(env, edits))!.json() as { accepted: boolean[] };
    expect(accepted.accepted).toEqual([true, true, true, true]);

    const first = await (await syncGet(env))!.json() as {
      rows: Array<{ rev: number; id: string; value: unknown }>;
      more: boolean;
    };
    expect(first.rows.map(row => row.id)).toEqual(edits.map(edit => edit.id));
    expect(first.rows.map(row => row.value)).toEqual(edits.map(edit => edit.value));
    expect(first.more).toBe(false);

    const tail = await (await syncGet(env, first.rows[1].rev))!.json() as {
      rows: Array<{ id: string }>;
    };
    expect(tail.rows.map(row => row.id)).toEqual(["xe-42", "普通动态"]);
  });

  it("任一 edit 命中受限/未知稳定 sourceId、嵌套 playId/options/id 时整批 403 且零写入", async () => {
    const forbiddenBatches = [
      [
        change("ordinary-1", { id: "ordinary-1", name: "普通一" }),
        change("xa-7", { id: "xa-7", name: "受限影片", source: "秘密片库" }),
      ],
      [
        change("ordinary-2", { id: "ordinary-2", name: "普通二" }),
        change("fav-2", { id: "fav-2", name: "嵌套播放", playId: "xb-7" }),
      ],
      [
        change("ordinary-3", { id: "ordinary-3", name: "普通三" }),
        change("fav-3", {
          id: "fav-3",
          name: "嵌套选项",
          options: [{ id: "xc-7", source: "未知片库" }],
        }),
      ],
      [
        change("ordinary-4", { id: "ordinary-4", name: "普通四" }),
        change("fav-4", { id: "fav-4", name: "私有标记", options: [{ id: "xd-9" }] }),
      ],
      [
        change("ordinary-5", { id: "ordinary-5", name: "普通五" }),
        change("fav-5", { id: "fav-5", name: "稳定 sourceId", sourceId: "xa" }),
      ],
      [
        change("ordinary-6", { id: "ordinary-6", name: "普通六" }),
        change("fav-6", { id: "fav-6", name: "深层嵌套", meta: { nested: [{ playId: "xc-8" }] } }),
      ],
    ];

    for (const batch of forbiddenBatches) {
      const error = await rejected(syncPost(env, batch));
      expect(error).toMatchObject({ status: 403, code: "private_sync_forbidden" });
      expect(error.message).not.toMatch(/xa-|xb-|xc-|xd-|秘密片库|混合片库|未知片库|伪装私密/);
      expect(db.prepare("SELECT COUNT(*) AS n FROM account_items").get()).toEqual({ n: 0 });
    }
  });

  it("GET 过滤旧污染行，跨过整页污染后仍返回普通行并保留 rev 游标", async () => {
    for (let index = 0; index < 99; index += 1) {
      const ordinaryId = `polluted-${index}`;
      if (index % 4 === 0) {
        rawItem(db, "vodHistory", `xa-${index}`, {
          id: `xa-${index}`,
          name: `私有历史${index}`,
          source: "秘密片库",
        });
      } else if (index % 4 === 1) {
        rawItem(db, "vodHistory", ordinaryId, {
          id: ordinaryId,
          name: `私有历史${index}`,
          playId: "xb-2",
        });
      } else if (index % 4 === 2) {
        rawItem(db, "vodHistory", ordinaryId, {
          id: ordinaryId,
          name: `私有历史${index}`,
          options: [{ id: "xc-3", source: "未知片库" }],
        });
      } else {
        rawItem(db, "vodHistory", ordinaryId, {
          id: ordinaryId,
          name: `私有历史${index}`,
          source: "伪装私密",
          sourceId: "xd",
        });
      }
    }
    rawItem(db, "vodFav", "xa-999", { id: "xa-999", name: "仅以来源名作旧 ID", source: "秘密片库" });
    const normal = rawItem(db, "vodHistory", "xe-100", {
      id: "xe-100",
      name: "普通历史",
      source: "普通动态",
      options: [{ id: "xe-100", source: "普通动态" }],
    });
    rawItem(db, "liveFav", "live-1", { id: "live-1", groups: [""] });

    const page = await (await syncGet(env))!.json() as {
      rows: Array<{ rev: number; id: string; value: unknown }>;
      more: boolean;
      reset?: boolean;
      policy?: string;
      cursor?: number;
    };
    expect(page.rows.map(row => row.id)).toEqual(["xe-100", "live-1"]);
    expect(page.more).toBe(false);
    expect(page.rows[0].rev).toBeGreaterThan(100);
    expect(page.reset).toBe(true);
    expect(typeof page.policy).toBe("string");
    expect(page.cursor).toBeGreaterThanOrEqual(page.rows[1].rev);
    const serialized = JSON.stringify(page);
    for (const secret of ["xa-", "xb-", "xc-", "xd-", "秘密片库", "混合片库", "未知片库", "伪装私密", "私有历史"]) {
      expect(serialized).not.toContain(secret);
    }

    const tail = await (await syncGet(env, page.rows[0].rev))!.json() as {
      rows: Array<{ id: string }>;
    };
    expect(tail.rows.map(row => row.id)).toEqual(["live-1"]);
  });

  it("多数旧污染行穿插时，100 条分页的 more 与 rev 不丢普通记录", async () => {
    for (let index = 0; index < 80; index += 1) {
      rawItem(db, "vodHistory", `xa-${index}`, { id: `xa-${index}`, name: "旧污染" });
    }
    const normalIds: string[] = [];
    for (let index = 0; index < 105; index += 1) {
      const id = `xe-${1000 + index}`;
      normalIds.push(id);
      rawItem(db, "vodHistory", id, { id, name: `普通历史${index}`, source: "普通动态" });
    }

    const first = await (await syncGet(env))!.json() as {
      rows: Array<{ rev: number; id: string }>;
      more: boolean;
    };
    expect(first.rows.map(row => row.id)).toEqual(normalIds.slice(0, 100));
    expect(first.more).toBe(true);

    const second = await (await syncGet(env, first.rows[99].rev))!.json() as {
      rows: Array<{ rev: number; id: string }>;
      more: boolean;
    };
    expect(second.rows.map(row => row.id)).toEqual(normalIds.slice(100));
    expect(second.more).toBe(false);
    expect(new Set([...first.rows, ...second.rows].map(row => row.id)).size).toBe(105);
  });

  it("普通同步与偏好对受限和不存在来源返回完全一致的拒绝且零写入", async () => {
    const restricted = await rejected(syncPost(env, [
      change("xa-7", { id: "xa-7", name: "受限影片", sourceId: "xa", playId: "xa-7" }),
    ]));
    const unknown = await rejected(syncPost(env, [
      change("zz-7", { id: "zz-7", name: "未知影片", sourceId: "zz", playId: "zz-7" }),
    ]));
    expect(unknown).toEqual(restricted);
    expect(restricted).toMatchObject({ status: 403, code: "private_sync_forbidden" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM account_items").get()).toEqual({ n: 0 });

    const prefRestricted = await rejected(preferencePost(env, { kind: "vod", key: "k", value: "xa" }));
    const prefUnknown = await rejected(preferencePost(env, { kind: "vod", key: "k", value: "zz" }));
    const prefRestrictedName = await rejected(preferencePost(env, { kind: "vod", key: "k", value: "秘密片库" }));
    const prefUnknownName = await rejected(preferencePost(env, { kind: "vod", key: "k", value: "从未存在的片源" }));
    expect(prefUnknown).toEqual(prefRestricted);
    expect(prefRestrictedName).toEqual(prefRestricted);
    expect(prefUnknownName).toEqual(prefRestricted);
    expect(prefRestricted).toMatchObject({ status: 403, code: "private_preference_forbidden" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM source_preferences").get()).toEqual({ n: 0 });
  });

  it("同名受限源不会误伤内置源与公开动态源的同步、偏好和 AI 数据", async () => {
    // Restricted sources deliberately reuse public display names. Isolation must
    // use stable sourceIds (iq/xe vs xa/xb), never display names.
    db.prepare("UPDATE vod_sources SET name = '爱奇资源' WHERE id = 'xa'").run();
    db.prepare("UPDATE vod_sources SET name = '普通动态' WHERE id = 'xb'").run();

    const publicEdits = [
      change("iq-123", {
        id: "iq-123", name: "内置同名普通片", source: "爱奇资源", sourceId: "iq",
        playId: "iq-123", options: [{ id: "iq-123", source: "爱奇资源", sourceId: "iq" }],
      }),
      change("xe-42", {
        id: "xe-42", name: "动态同名普通片", source: "普通动态", sourceId: "xe",
        playId: "xe-42", options: [{ id: "xe-42", source: "普通动态", sourceId: "xe" }],
      }),
    ];
    expect((await syncPost(env, publicEdits))!.status).toBe(200);

    const restrictedCollision = await rejected(syncPost(env, [
      change("xa-7", {
        id: "xa-7", name: "受限同名影片", source: "普通动态", sourceId: "xa",
        playId: "xa-7", options: [{ id: "xa-7", source: "普通动态", sourceId: "xa" }],
      }),
    ]));
    expect(restrictedCollision).toMatchObject({ status: 403, code: "private_sync_forbidden" });

    const listed = await (await syncGet(env))!.json() as { rows: Array<{ id: string }> };
    expect(listed.rows.map(row => row.id)).toEqual(["iq-123", "xe-42"]);

    const ai = await loadAiUserData(wrap(db).d1, "a");
    expect(ai.favorites.map(row => row.name).sort()).toEqual(["内置同名普通片", "动态同名普通片"].sort());
    expect(JSON.stringify(ai)).not.toContain("受限同名影片");

    // Unknown source ids are filtered from AI context exactly like restricted
    // ones, and an unknown filmId is stripped from the prompt pageContext.
    rawItem(db, "vodHistory", "zz-9", { id: "zz-9", name: "未知来源影片", sourceId: "zz" });
    const aiWithUnknown = await loadAiUserData(wrap(db).d1, "a");
    expect(JSON.stringify(aiWithUnknown)).not.toContain("未知来源影片");
    const prompt = buildAnswerMessages(
      { message: "继续播放", history: [], context: { route: "/vod", filmId: "zz-9" } },
      aiWithUnknown,
    );
    const promptText = String(prompt[1]?.content ?? "");
    expect(promptText).not.toContain("zz-9");
    expect(promptText).toContain('"pageContext":{"route":"/vod"}');

    expect((await preferencePost(env, { kind: "vod", key: "内置片", value: "爱奇资源" }))!.status).toBe(200);
    expect((await preferencePost(env, { kind: "vod", key: "动态片", value: "普通动态" }))!.status).toBe(200);
    const prefs = await (await preferenceGet(env))!.json() as { vod: Record<string, string> };
    expect(prefs.vod).toMatchObject({ 内置片: "爱奇资源", 动态片: "普通动态" });
    // Restricted stable IDs remain rejected and identical to unknown ids.
    const deniedId = await rejected(preferencePost(env, { kind: "vod", key: "冲突", value: "xa" }));
    const deniedUnknown = await rejected(preferencePost(env, { kind: "vod", key: "冲突", value: "zz" }));
    expect(deniedUnknown).toEqual(deniedId);
    expect((await (await preferenceGet(env))!.json() as { vod: Record<string, string> }).vod).not.toHaveProperty("冲突");
  });

  it("公开来源改为受限后 GET 返回不含 ID 的 reset 并隐藏旧行", async () => {
    rawItem(db, "vodFav", "xe-7", {
      id: "xe-7", name: "旧公开收藏", source: "普通动态", sourceId: "xe",
      options: [{ id: "xe-7", source: "普通动态", sourceId: "xe" }],
    });
    rawItem(db, "vodFav", "iq-1", {
      id: "iq-1", name: "普通内置收藏", source: "爱奇资源", sourceId: "iq",
      options: [{ id: "iq-1", source: "爱奇资源", sourceId: "iq" }],
    });
    rawItem(db, "vodFav", "xe-8", {
      id: "xe-8", name: "旧公开收藏二", source: "普通动态", sourceId: "xe",
      options: [{ id: "xe-8", source: "普通动态", sourceId: "xe" }],
    });
    const before = await (await syncGet(env))!.json() as {
      rows: Array<{ id: string }>; reset?: boolean; policy?: string;
    };
    expect(before.rows.map(row => row.id)).toEqual(["xe-7", "iq-1", "xe-8"]);
    expect(before.reset).toBeUndefined();
    expect(typeof before.policy).toBe("string");

    db.prepare("UPDATE vod_sources SET rating = 'adult', enabled = 0 WHERE id = 'xe'").run();
    const after = await (await syncGet(env))!.json() as {
      rows: Array<{ id: string; rev: number }>; reset?: boolean; policy?: string; cursor?: number;
    };
    expect(after.rows.map(row => row.id)).toEqual(["iq-1"]);
    expect(after.reset).toBe(true);
    expect(typeof after.policy).toBe("string");
    expect(after.policy).not.toBe(before.policy);
    expect(after.cursor).toBeGreaterThan(after.rows[0].rev);
    const serialized = JSON.stringify(after);
    expect(serialized).not.toContain("xe-7");
    expect(serialized).not.toContain("xe-8");
    expect(serialized).not.toContain("普通动态");
  });

  it("null tombstone 可删除旧受限/未知记录且不写回内容，后续普通写入不被阻塞", async () => {
    rawItem(db, "vodFav", "xa-7", {
      id: "xa-7", name: "旧受限收藏", sourceId: "xa",
      options: [{ id: "xa-7", sourceId: "xa" }],
    });
    const response = await syncPost(env, [
      change("xa-7", null),
      change("iq-55", { id: "iq-55", name: "普通收藏", source: "爱奇资源", sourceId: "iq" }),
      change("zz-9", null),
    ]);
    expect(await response!.json()).toMatchObject({ accepted: [true, true, true] });
    expect(db.prepare("SELECT COUNT(*) AS n FROM account_items WHERE kind = 'vodFav' AND item_id = 'xa-7'").get())
      .toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM account_items WHERE kind = 'vodFav' AND item_id = 'zz-9'").get())
      .toEqual({ n: 0 });
    expect(db.prepare("SELECT payload FROM account_items WHERE kind = 'vodFav' AND item_id = 'iq-55'").get())
      .toMatchObject({ payload: expect.stringContaining("普通收藏") });

    // A non-null restricted write is still rejected atomically, while the next
    // normal public write succeeds.
    await expect(syncPost(env, [
      change("xa-7", { id: "xa-7", name: "受限影片", sourceId: "xa" }),
      change("iq-56", { id: "iq-56", name: "普通收藏二", source: "爱奇资源", sourceId: "iq" }),
    ])).rejects.toMatchObject({ status: 403, code: "private_sync_forbidden" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM account_items WHERE item_id = 'iq-56'").get()).toEqual({ n: 0 });
    expect((await syncPost(env, [
      change("iq-56", { id: "iq-56", name: "普通收藏二", source: "爱奇资源", sourceId: "iq" }),
    ]))!.status).toBe(200);
  });
});

describe("全局播放源偏好隔离", () => {
  it("POST 拒绝受限来源名称且不覆盖旧值，live 偏好不变", async () => {
    const key = JSON.stringify(["普通片", "2024", "movie"]);
    expect((await preferencePost(env, { kind: "vod", key, value: "普通动态" }))?.status).toBe(200);
    await preferencePost(env, { kind: "live", key: "央视::新闻", value: 3 });

    for (const value of ["秘密片库", "混合片库", "未知片库", "伪装私密", "  秘密片库\u200b "]) {
      const error = await rejected(preferencePost(env, { kind: "vod", key, value }));
      expect(error).toMatchObject({ status: 403, code: "private_preference_forbidden" });
      expect(error.message).not.toMatch(/秘密片库|混合片库|未知片库|伪装私密/);
    }
    expect(db.prepare(
      "SELECT value FROM source_preferences WHERE kind = 'vod' AND target_key = ?",
    ).get(key)).toEqual({ value: "xe" });

    // live 仍可保存任意合法频道 key 与线路索引，不受 VOD 来源名规则影响。
    expect((await preferencePost(env, { kind: "live", key: "秘密片库", value: 7 }))?.status).toBe(200);
  });

  it("GET 过滤历史遗留的受限 VOD 来源名，保留普通 VOD 与全部 live 偏好", async () => {
    const insert = db.prepare(
      `INSERT INTO source_preferences (kind, target_key, value, updated_at) VALUES (?, ?, ?, 1)`,
    );
    insert.run("live", "央视::新闻", "4");
    insert.run("live", "秘密片库", "8");
    insert.run("vod", "普通片", "普通动态");
    for (const [index, value] of ["秘密片库", "混合片库", "未知片库", "伪装私密", "  秘密片库\u200b "].entries()) {
      insert.run("vod", `旧记录-${index}`, value);
    }

    const snapshot = await (await preferenceGet(env))!.json() as {
      live: Record<string, number>;
      vod: Record<string, string>;
    };
    expect(snapshot).toEqual({
      live: { "央视::新闻": 4, "秘密片库": 8 },
      vod: { 普通片: "普通动态" },
    });
  });

  it("未登录与 CSRF 回归对同步、偏好和 AI 仍先拒绝", async () => {
    const ordinary = change("fav-auth", { id: "fav-auth", name: "普通认证测试" });
    await expect(syncGet(env, 0, { session: null })).rejects.toMatchObject({ status: 401 });
    await expect(syncPost(env, [ordinary], { csrf: "wrong" })).rejects.toMatchObject({
      status: 403,
      code: "csrf_failed",
    });
    await expect(preferenceGet(env, { session: null })).rejects.toMatchObject({ status: 401 });
    await expect(preferencePost(
      env,
      { kind: "vod", key: "g::t", value: "秘密片库" },
      { csrf: "wrong" },
    )).rejects.toMatchObject({ status: 403, code: "csrf_failed" });

    const deps: AiRouteDeps = {
      aiConfig: { apiKey: "test", model: "test", endpoint: "https://ai.test/chat", source: "env" },
      tmdbTools: null,
    };
    await expect(handleAiChat(
      apiRequest("/api/ai/chat", {
        method: "POST",
        body: { message: "怎么用手机遥控电脑？" },
        session: null,
      }),
      env,
      deps,
    )).rejects.toMatchObject({ status: 401 });
    await expect(handleAiChat(
      apiRequest("/api/ai/chat", {
        method: "POST",
        body: { message: "怎么用手机遥控电脑？" },
        csrf: "wrong",
      }),
      env,
      deps,
    )).rejects.toMatchObject({ status: 403, code: "csrf_failed" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM account_items").get()).toEqual({ n: 0 });
  });
});

describe("AI 历史、收藏与 prompt 过滤", () => {
  it("旧污染行不挤占 10 条名额，普通历史与收藏顺序保持不变", async () => {
    for (let index = 1; index <= 12; index += 1) {
      rawItem(db, "vodHistory", `old-history-${index}`, {
        id: `old-history-${index}`,
        name: `普通历史${index}`,
        label: `第${index}集`,
      });
      rawItem(db, "vodFav", `old-fav-${index}`, {
        id: `old-fav-${index}`,
        name: `普通收藏${index}`,
        count: index,
      });
    }
    for (let index = 1; index <= 105; index += 1) {
      if (index % 4 === 0) {
        rawItem(db, "vodHistory", `xa-${index}`, {
          id: `xa-${index}`,
          name: `私有历史${index}`,
          source: "秘密片库",
        });
      } else if (index % 4 === 1) {
        rawItem(db, "vodHistory", `bad-play-${index}`, {
          id: `bad-play-${index}`,
          name: `私有历史${index}`,
          playId: "xb-2",
        });
      } else if (index % 4 === 2) {
        rawItem(db, "vodHistory", `bad-option-${index}`, {
          id: `bad-option-${index}`,
          name: `私有历史${index}`,
          options: [{ id: "xc-3", source: "未知片库" }],
        });
      } else {
        rawItem(db, "vodHistory", `bad-source-${index}`, {
          id: `bad-source-${index}`,
          name: `私有历史${index}`,
          source: "伪装私密",
          sourceId: "xd",
        });
      }
    }
    for (let index = 1; index <= 12; index += 1) {
      rawItem(db, "vodFav", `fav-polluted-${index}`, {
        id: `fav-polluted-${index}`,
        name: `私有收藏${index}`,
        source: "混合片库",
        sourceId: "xb",
      });
    }

    const { d1 } = wrap(db);
    const data = await loadAiUserData(d1, "a");
    expect(data.history.map(row => row.name)).toEqual(
      Array.from({ length: 10 }, (_, index) => `普通历史${12 - index}`),
    );
    expect(data.favorites.map(row => row.name)).toEqual(
      Array.from({ length: 10 }, (_, index) => `普通收藏${12 - index}`),
    );
    const serialized = JSON.stringify(data);
    for (const secret of [
      "私有历史",
      "私有收藏",
      "xa-",
      "xb-2",
      "xc-3",
      "秘密片库",
      "混合片库",
      "未知片库",
      "伪装私密",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("AI 路由在发给模型的 answer prompt 中排除污染账户数据与受限 filmId 上下文", async () => {
    rawItem(db, "vodHistory", "xe-77", {
      id: "xe-77",
      name: "普通可见影片",
      label: "第2集",
      source: "普通动态",
    });
    rawItem(db, "vodHistory", "xa-88", {
      id: "xa-88",
      name: "绝密影片",
      label: "第9集",
      source: "秘密片库",
      options: [{ id: "xa-88", source: "秘密片库" }],
    });
    rawItem(db, "vodFav", "fav-xa-1", {
      id: "fav-xa-1",
      name: "绝密收藏",
      playId: "xa-88",
    });

    const calls: Array<{ url: string; body: { response_format?: { type: string } } }> = [];
    const fetchImpl: AiFetch = async (url, init) => {
      const body = JSON.parse(String(init.body)) as { response_format?: { type: string } };
      calls.push({ url, body });
      const isScope = body.response_format?.type === "json_object";
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: isScope ? '{"allowed":true,"category":"self_data"}' : "已根据普通记录回答。",
          },
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const response = await handleAiChat(
      apiRequest("/api/ai/chat", {
        method: "POST",
        body: {
          message: "我上次看到哪一集了？",
          context: { route: "/vod", filmId: "xa-88" },
        },
      }),
      env,
      {
        aiConfig: { apiKey: "test", model: "test", endpoint: "https://ai.test/chat", source: "env" },
        tmdbTools: null,
        fetchImpl,
      },
    );
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    const answerRequest = calls[1] as { url: string; body: { messages?: Array<{ content: string }> } };
    const answerPrompt = answerRequest.body.messages?.[1]?.content ?? "";
    expect(answerPrompt).toContain("普通可见影片");
    expect(answerPrompt).not.toContain("普通动态");
    for (const secret of ["xa-88", "绝密影片", "绝密收藏", "秘密片库"]) {
      expect(answerPrompt).not.toContain(secret);
    }
    expect(answerPrompt).toContain('"pageContext":{"route":"/vod"}');
  });
});
