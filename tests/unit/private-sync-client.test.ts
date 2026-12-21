import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { syncRoutes } from "../../src/worker/routes/sync";
// @ts-expect-error Browser module is served directly, outside the Worker TS build.
import { openSync } from "../../public/assets/sync.js";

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
    this.database.exec("BEGIN");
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

let db: DatabaseSync;
let env: Env;
let storage: Map<string, string>;
let stampSeq = 0;

function nextStamp(): string {
  stampSeq += 1;
  return `1${String(stampSeq).padStart(13, "0")}:${"a".repeat(32)}`;
}

function rawItem(id: string, value: unknown, kind = "vodFav", userId = "a"): void {
  db.prepare(
    `INSERT INTO account_items (user_id, kind, item_id, stamp, payload)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, kind, item_id) DO UPDATE SET
       rev = (SELECT seq FROM sqlite_sequence WHERE name = 'account_items') + 1,
       stamp = excluded.stamp, payload = excluded.payload`,
  ).run(userId, kind, id, nextStamp(), JSON.stringify(value));
}

async function syncApi(path: string, options: { method?: string; body?: unknown } = {}) {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { cookie: "mytv_session=member-token" };
  if (method !== "GET") {
    headers["x-csrf-token"] = "csrf";
    headers["content-type"] = "application/json";
  }
  const request = new Request("https://mytv.test" + path, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const response = await syncRoutes(request, env, "/api/sync");
  return response!.json();
}

function storedIds(kind = "vodFav"): string[] {
  return (db.prepare(
    "SELECT item_id FROM account_items WHERE user_id = 'a' AND kind = ? AND payload IS NOT NULL ORDER BY item_id",
  ).all(kind) as Array<{ item_id: string }>).map(row => row.item_id);
}

beforeEach(async () => {
  stampSeq = 0;
  db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of [
    "0001_init",
    "0002_sync",
    "0005_ai",
    "0006_preferences",
    "0008_vod_sources",
    "0009_privacy",
  ]) {
    db.exec(readFileSync(`migrations/${file}.sql`, "utf8"));
  }
  db.prepare(
    "INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at) VALUES ('a','a','hash','user',0,0,0)",
  ).run();
  db.prepare(
    "INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at) VALUES (?, 'a', 'csrf', ?, ?)",
  ).run(await sha256Hex("member-token"), Date.now() - 1000, Date.now() + 600_000);
  const insertSource = db.prepare(
    `INSERT INTO vod_sources
       (id, name, url, media_host, rating, enabled, created_at, updated_at)
     VALUES (?, ?, ?, 'cdn.example', ?, ?, 1, 1)`,
  );
  insertSource.run("xe", "普通动态", "https://xe.example/provide/vod/", "general", 1);
  insertSource.run("xa", "私密片库", "https://xa.example/provide/vod/", "adult", 0);
  db.prepare("INSERT INTO private_vod_sources (source_id) VALUES ('xa')").run();
  env = { DB: new SqliteD1(db) as unknown as D1Database } as unknown as Env;

  storage = new Map<string, string>();
  vi.stubGlobal("window", new EventTarget());
  const doc = new EventTarget() as EventTarget & { hidden: boolean; visibilityState: string };
  doc.hidden = false;
  doc.visibilityState = "visible";
  vi.stubGlobal("document", doc);
  vi.stubGlobal("localStorage", {
    setItem: (k: string, v: string) => storage.set(k, v),
    getItem: (k: string) => storage.get(k) ?? null,
    removeItem: (k: string) => storage.delete(k),
    get length() { return storage.size; },
    key: (i: number) => [...storage.keys()][i] ?? null,
    clear: () => storage.clear(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

describe("服务端 reset 标记与真实 openSync 客户端组合", () => {
  it("来源从公开改为受限后，旧点播同步缓存被清空并重拉，直播记录不受影响", async () => {
    rawItem("iq-1", { id: "iq-1", name: "内置普通收藏", sourceId: "iq" });
    rawItem("xe-1", { id: "xe-1", name: "动态旧收藏", sourceId: "xe" });
    rawItem("live-1", { id: "live-1", groups: [""] }, "liveFav");

    const first = await openSync(syncApi, "a");
    try {
      expect(first.list("vodFav").map((row: { id: string }) => row.id).sort())
        .toEqual(["iq-1", "xe-1"]);
      expect(first.list("liveFav").map((row: { id: string }) => row.id)).toEqual(["live-1"]);
    } finally {
      first.close();
    }
    expect([...storage.keys()].some(key => key.includes("xe-1"))).toBe(true);

    // Admin changes the public dynamic source to a restricted rating.
    db.prepare("UPDATE vod_sources SET rating = 'adult', enabled = 0 WHERE id = 'xe'").run();

    const reopened = await openSync(syncApi, "a");
    try {
      expect(reopened.list("vodFav").map((row: { id: string }) => row.id)).toEqual(["iq-1"]);
      expect(reopened.list("liveFav").map((row: { id: string }) => row.id)).toEqual(["live-1"]);
    } finally {
      reopened.close();
    }
    // The stale restricted record was removed from localStorage; live stayed.
    expect([...storage.keys()].some(key => key.includes("xe-1"))).toBe(false);
    expect([...storage.keys()].some(key => key.includes("live-1"))).toBe(true);
  });

  it("在线会话刷新也会撤销旧缓存；受限 tombstone 与毒化 dirty 不阻塞后续同步", async () => {
    rawItem("iq-1", { id: "iq-1", name: "内置普通收藏", sourceId: "iq" });
    rawItem("xe-1", { id: "xe-1", name: "动态旧收藏", sourceId: "xe" });

    const client = await openSync(syncApi, "a");
    try {
      expect(client.list("vodFav").map((row: { id: string }) => row.id).sort())
        .toEqual(["iq-1", "xe-1"]);

      db.prepare("UPDATE vod_sources SET rating = 'adult', enabled = 0 WHERE id = 'xe'").run();
      await client.refresh();
      expect(client.list("vodFav").map((row: { id: string }) => row.id)).toEqual(["iq-1"]);

      // Deleting the old restricted item sends a null tombstone: accepted,
      // never writes content, and removes the stored restricted row.
      client.remove("vodFav", "xe-1");
      await client.flush();
      expect(storedIds()).toEqual(["iq-1"]);

      // A later ordinary write still succeeds (not blocked by the tombstone).
      client.put("vodFav", { id: "iq-2", name: "内置普通收藏二", sourceId: "iq" });
      await client.flush();
      expect(storedIds()).toEqual(["iq-1", "iq-2"]);

      // A dirty record for a now-restricted id is rejected by the server and
      // removed from the client queue instead of poisoning future flushes.
      client.put("vodFav", { id: "xe-3", name: "受限新收藏", sourceId: "xe" });
      await client.flush();
      expect(storedIds()).not.toContain("xe-3");
      expect(client.list("vodFav").some((row: { id: string }) => row.id === "xe-3")).toBe(false);
      expect([...storage.keys()].some(key => key.includes("xe-3"))).toBe(false);

      client.put("vodFav", { id: "iq-3", name: "内置普通收藏三", sourceId: "iq" });
      await client.flush();
      expect(storedIds()).toEqual(["iq-1", "iq-2", "iq-3"]);
    } finally {
      client.close();
    }
  });
});
