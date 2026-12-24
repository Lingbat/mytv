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

async function postLegacy(path: string, body: unknown): Promise<Response> {
  return worker.fetch(new Request(`https://mytv.test${path}`, {
    method: "POST",
    headers: {
      cookie: "mytv_session=admin-token",
      "x-csrf-token": "csrf",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  }), env);
}

beforeEach(async () => {
  checkVod.mockReset();
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  db.exec(readFileSync("migrations/0008_vod_sources.sql", "utf8"));
  db.exec(readFileSync("migrations/0012_private_space.sql", "utf8"));
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('admin', 'admin', 'hash', 'admin', 0, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'admin', 'csrf', ?, ?)`,
  ).run(await sha256Hex("admin-token"), Date.now() - 1000, Date.now() + 600_000);
  db.prepare(
    `INSERT INTO vod_sources
       (id, name, url, media_host, rating, enabled, created_at, updated_at)
     VALUES
       ('xa', '存量普通源', 'https://general.example/api.php/provide/vod/', 'general.example', 'general', 1, 1, 1),
       ('xb', '存量受限源', 'https://adult.example/api.php/provide/vod/', 'adult.example', 'adult', 0, 1, 1)`,
  ).run();
  env = { DB: new SqliteD1(db) as unknown as D1Database } as unknown as Env;
});

afterEach(() => db.close());

describe("0.12.4 retires legacy MacCMS admin POST routes", () => {
  it("rejects old create and standalone check requests without database or checkVod side effects", async () => {
    const beforeSources = db.prepare(
      "SELECT id, name, url, media_host, rating, enabled FROM vod_sources ORDER BY id",
    ).all();
    const beforeAudits = db.prepare("SELECT COUNT(*) AS count FROM audit_log").get();

    const create = await postLegacy("/api/admin/vod-sources", {
      name: "不应创建",
      url: "https://new.example/api.php/provide/vod/",
      mediaHost: "new.example",
      rating: "general",
      enabled: true,
    });
    const check = await postLegacy("/api/admin/vod-sources/check", {
      url: "https://cms.example/api.php/provide/vod/",
      mediaHost: "cdn.example",
      keyword: "测试影片",
    });

    expect(create.status).toBe(405);
    expect(check.status).toBe(405);
    expect(db.prepare(
      "SELECT id, name, url, media_host, rating, enabled FROM vod_sources ORDER BY id",
    ).all()).toEqual(beforeSources);
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_log").get()).toEqual(beforeAudits);
    expect(checkVod).not.toHaveBeenCalled();
  });

  it("keeps GET and PATCH on existing sources with their rating constraints", async () => {
    const listed = await worker.fetch(new Request("https://mytv.test/api/admin/vod-sources", {
      headers: { cookie: "mytv_session=admin-token" },
    }), env);
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toMatchObject({
      sources: [
        { id: "xa", rating: "general", enabled: true },
        { id: "xb", rating: "adult", enabled: false },
      ],
    });

    const restrictedEnable = await worker.fetch(new Request(
      "https://mytv.test/api/admin/vod-sources/xb",
      {
        method: "PATCH",
        headers: {
          cookie: "mytv_session=admin-token",
          "x-csrf-token": "csrf",
          "content-type": "application/json",
        },
        body: JSON.stringify({ enabled: true }),
      },
    ), env);
    expect(restrictedEnable.status).toBe(400);
    expect(db.prepare("SELECT rating, enabled FROM vod_sources WHERE id = 'xb'").get())
      .toEqual({ rating: "adult", enabled: 0 });
  });
});

describe("Ordinary playback operation log", () => {
  it("records only the session actor and fixed type and suppresses repeats", async () => {
    const path = "/api/play/started";
    for (const kind of ["vod","vod","live","hghub","hpp"]) {
      expect((await postLegacy(path,{kind})).status).toBe(200);
    }
    for (const body of [{kind:"private"},{kind:"vod",private:true},{kind:"live",actorId:"other"}]) {
      expect((await postLegacy(path,body)).status).toBe(400);
    }
    const entries = db.prepare("SELECT actor_id,action,detail FROM audit_log ORDER BY action").all();
    expect(entries).toEqual(["hghub","hpp","live","vod"].map(kind => ({
      actor_id:"admin",action:"playback."+kind,detail:null
    })));
  });
});
