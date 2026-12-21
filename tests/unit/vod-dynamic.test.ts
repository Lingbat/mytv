import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { mediaPolicy, vodRoutes } from "../../src/worker/routes/vod";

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

function request(path: string): Request {
  return new Request(`https://mytv.test${path}`, {
    headers: { cookie: "mytv_session=dynamic-test-token" },
  });
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  for (const file of ["0001_init.sql", "0003_health.sql", "0008_vod_sources.sql"]) {
    db.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('admin', 'admin', 'hash', 'admin', 0, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'admin', 'csrf', 1, ?)`,
  ).run(await sha256Hex("dynamic-test-token"), Date.now() + 600_000);
  for (const provider of ["iq", "ik", "md", "bd", "hn", "lz"]) {
    db.prepare("INSERT INTO vod_disabled (provider) VALUES (?)").run(provider);
  }
  env = { DB: new SqliteD1(db) as unknown as D1Database } as unknown as Env;
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

describe("动态点播源接入", () => {
  it("只把已启用普通源纳入搜索和详情，并立即执行媒体主机策略", async () => {
    const insert = db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'general', ?, 1, 1)`,
    );
    insert.run("xa", "动态片库", "https://cms.example/api.php/provide/vod/", "cdn.example", 1);
    insert.run("xb", "停用片库", "https://off.example/api.php/provide/vod/", "offcdn.example", 0);

    const dynamicFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") return new Response("{}", { status: 503 });
      if (url.hostname !== "cms.example") throw new Error("unexpected host " + url.hostname);
      return Response.json({
        page: 1,
        pagecount: 2,
        list: [
          {
            vod_id: 7,
            vod_name: "动态影片",
            type_name: "动作片",
            vod_year: "2024",
            vod_play_url: "正片$https://cdn.example/video/index.m3u8",
          },
          {
            vod_id: 8,
            vod_name: "子域名影片",
            type_name: "动作片",
            vod_year: "2024",
            vod_play_url: "正片$https://sub.cdn.example/video/index.m3u8",
          },
        ],
      });
    });
    vi.stubGlobal("fetch", dynamicFetch);

    const search = await vodRoutes(request("/api/vod?q=%E5%8A%A8%E6%80%81"), env, "/api/vod");
    const result = await search!.json() as {
      list: Array<{ options: Array<{ id: string; source: string }> }>;
      partial: boolean;
    };
    expect(result.partial).toBe(false);
    expect(result.list).toHaveLength(1);
    expect(result.list[0].options).toEqual([
      expect.objectContaining({ id: "xa-7", source: "动态片库" }),
    ]);
    expect(JSON.stringify(result)).not.toContain(".m3u8");

    const cmsCalls = dynamicFetch.mock.calls
      .map(([input]) => new URL(String(input)))
      .filter(url => url.hostname === "cms.example");
    expect(cmsCalls).toHaveLength(1);
    expect(cmsCalls[0].searchParams.get("ac")).toBe("detail");
    expect(cmsCalls[0].searchParams.get("wd")).toBe("动态");
    expect(cmsCalls[0].searchParams.get("pg")).toBe("1");

    const detail = await vodRoutes(request("/api/vod?id=xa-7"), env, "/api/vod");
    expect(await detail!.json()).toMatchObject({
      id: "xa-7",
      name: "动态影片",
      source: "动态片库",
      episodes: ["正片"],
    });

    const allowed = await mediaPolicy("xa", env);
    expect(allowed(new URL("https://cdn.example/video/seg.ts"))).toBe(true);
    expect(allowed(new URL("https://sub.cdn.example/video/seg.ts"))).toBe(false);
    expect(allowed(new URL("http://cdn.example/video/seg.ts"))).toBe(false);
    expect(allowed(new URL("https://cdn.example:8443/video/seg.ts"))).toBe(false);
    await expect(mediaPolicy("xb", env)).rejects.toMatchObject({ status: 400 });

    db.prepare("UPDATE vod_sources SET enabled = 0 WHERE id = 'xa'").run();
    await expect(mediaPolicy("xa", env)).rejects.toMatchObject({ status: 400 });
    await expect(vodRoutes(request("/api/vod?id=xa-7"), env, "/api/vod"))
      .rejects.toMatchObject({ status: 400, code: "bad_vod" });
  });

  it("隐藏的分级来源即使被外部写库也无法进入搜索或播放", async () => {
    db.prepare("DROP TABLE vod_sources").run();
    db.exec(readFileSync("migrations/0008_vod_sources.sql", "utf8"));
    // CHECK permits only general when enabled; simulate a compromised legacy row
    // by using a trigger-free schema with raw data and verify the reader guard.
    db.exec("PRAGMA ignore_check_constraints = ON");
    db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES ('xa', '受限源', 'https://adult.example/api.php/provide/vod/', 'adultcdn.example', 'adult', 1, 1, 1)`,
    ).run();
    db.exec("PRAGMA ignore_check_constraints = OFF");

    const fetchMock = vi.fn(async () => {
      throw new Error("must not fetch restricted source");
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(vodRoutes(request("/api/vod?q=test"), env, "/api/vod"))
      .rejects.toMatchObject({ status: 502, code: "vod_unavailable" });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(mediaPolicy("xa", env)).rejects.toMatchObject({ status: 400 });
  });
});
