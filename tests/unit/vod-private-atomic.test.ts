import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { patchDynamic } from "../../src/worker/lib/vod-registry";
import { mediaPolicy } from "../../src/worker/routes/vod";

class ProbeD1 {
  private sqls = new WeakMap<object, string>();
  batchLog: string[] = [];

  constructor(
    private readonly database: DatabaseSync,
    private readonly hooks: {
      failOn?: (sql: string) => boolean;
      onAfter?: (sql: string, index: number) => Promise<void> | void;
    } = {},
  ) {}

  prepare(sql: string) {
    let args: unknown[] = [];
    const statement: Record<string, unknown> = {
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
    this.sqls.set(statement, sql);
    return statement;
  }

  async batch(statements: Array<Record<string, unknown>>) {
    this.database.exec("BEGIN");
    try {
      const results = [];
      for (let index = 0; index < statements.length; index += 1) {
        const statement = statements[index];
        const sql = this.sqls.get(statement) ?? "";
        this.batchLog.push(sql);
        if (this.hooks.failOn?.(sql)) throw new Error("simulated batch failure");
        results.push(await (statement.run as () => Promise<unknown>)());
        await this.hooks.onAfter?.(sql, index);
      }
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* ignore rollback failure */ }
      throw error;
    }
  }
}

let db: DatabaseSync;

function makeEnv(hooks: ConstructorParameters<typeof ProbeD1>[1] = {}): { env: Env; probe: ProbeD1 } {
  const probe = new ProbeD1(db, hooks);
  return {
    probe,
    env: { DB: probe as unknown as D1Database, SIGNING_SECRET: "test-secret", ENCRYPTION_SECRET: "test-secret" } as unknown as Env,
  };
}

function markerCount(id: string): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM private_vod_sources WHERE source_id = ?").get(id) as { n: number }).n);
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of ["0001_init", "0003_health", "0008_vod_sources", "0009_privacy"]) {
    db.exec(readFileSync(`migrations/${file}.sql`, "utf8"));
  }
  const insert = db.prepare(
    `INSERT INTO vod_sources
       (id, name, url, media_host, rating, enabled, created_at, updated_at)
     VALUES (?, ?, ?, 'cdn.example', ?, ?, 1, 1)`,
  );
  insert.run("xa", "私密成人源", "https://xa.example/provide/vod/", "adult", 0);
  insert.run("xb", "普通动态源", "https://xb.example/provide/vod/", "general", 1);
  db.prepare("INSERT INTO private_vod_sources (source_id) VALUES ('xa')").run();
});

afterEach(() => db.close());

describe("动态源隐私开关的原子落库与失败关闭", () => {
  it("关闭 privateEnabled 时先删除 private 标记再更新来源行，批内无开放窗口", async () => {
    const observations: string[] = [];
    let envRef: Env;
    const { env, probe } = makeEnv({
      onAfter: async (sql) => {
        if (!sql.includes("DELETE FROM private_vod_sources")) return;
        // Simulate a probe immediately after the first statement, before the
        // follow-up vod_sources UPDATE: the private marker is already revoked.
        const outcome = await mediaPolicy("xa", envRef, true)
          .then(() => "allowed")
          .catch((error: { status?: number }) => `rejected:${error.status}`);
        observations.push(outcome);
      },
    });
    envRef = env;

    const updated = await patchDynamic(env, "xa", { privateEnabled: false });
    expect(updated).toMatchObject({ id: "xa", rating: "adult", privateEnabled: false });

    expect(probe.batchLog).toHaveLength(2);
    expect(probe.batchLog[0]).toContain("DELETE FROM private_vod_sources");
    expect(probe.batchLog[1]).toContain("UPDATE vod_sources");
    expect(observations).toEqual(["rejected:404"]);
    expect(markerCount("xa")).toBe(0);
    expect(db.prepare("SELECT rating, enabled FROM vod_sources WHERE id = 'xa'").get())
      .toEqual({ rating: "adult", enabled: 0 });
  });

  it("改级并重新公开时 DELETE 先于 UPDATE；UPDATE 失败会回滚，来源不会公开暴露", async () => {
    const { env, probe } = makeEnv({
      failOn: (sql) => sql.includes("UPDATE vod_sources"),
    });
    await expect(patchDynamic(env, "xa", { rating: "general", enabled: true }))
      .rejects.toThrow("simulated batch failure");

    expect(probe.batchLog[0]).toContain("DELETE FROM private_vod_sources");
    expect(markerCount("xa")).toBe(1);
    expect(db.prepare("SELECT rating, enabled FROM vod_sources WHERE id = 'xa'").get())
      .toEqual({ rating: "adult", enabled: 0 });
    await expect(mediaPolicy("xa", env, false)).rejects.toMatchObject({ status: 404 });

    // Without the injected failure the same operation is atomic and public.
    const ok = makeEnv();
    const updated = await patchDynamic(ok.env, "xa", { rating: "general", enabled: true });
    expect(updated).toMatchObject({ rating: "general", enabled: true, privateEnabled: false });
    expect(markerCount("xa")).toBe(0);
    const allowed = await mediaPolicy("xa", ok.env, false);
    expect(allowed(new URL("https://cdn.example/video/1.m3u8"))).toBe(true);
  });

  it("启用隐私专区时先切到受限状态再写 private 标记；标记写入失败不会留下半成品", async () => {
    const log: string[] = [];
    const ok = makeEnv({ onAfter: (sql) => { log.push(sql); } });
    const enabled = await patchDynamic(ok.env, "xb", { rating: "mixed", privateEnabled: true });
    expect(enabled).toMatchObject({ rating: "mixed", enabled: false, privateEnabled: true });
    expect(log).toHaveLength(2);
    expect(log[0]).toContain("UPDATE vod_sources");
    expect(log[1]).toContain("INSERT OR IGNORE INTO private_vod_sources");
    expect(markerCount("xb")).toBe(1);
    expect((await mediaPolicy("xb", ok.env, true))(new URL("https://cdn.example/v.m3u8"))).toBe(true);

    // Reset state and make the private marker insert fail: the rating change
    // rolls back so a public source is not left half-converted.
    db.prepare("DELETE FROM private_vod_sources WHERE source_id = 'xb'").run();
    db.prepare("UPDATE vod_sources SET rating = 'general', enabled = 1 WHERE id = 'xb'").run();
    const failing = makeEnv({ failOn: (sql) => sql.includes("INSERT OR IGNORE INTO private_vod_sources") });
    await expect(patchDynamic(failing.env, "xb", { rating: "mixed", privateEnabled: true }))
      .rejects.toThrow("simulated batch failure");
    expect(db.prepare("SELECT rating, enabled FROM vod_sources WHERE id = 'xb'").get())
      .toEqual({ rating: "general", enabled: 1 });
    expect(markerCount("xb")).toBe(0);
  });

  it("停用普通源立即生效，SQLite 触发器保证非私密状态不残留 private 标记", async () => {
    const ok = makeEnv();
    const disabled = await patchDynamic(ok.env, "xb", { enabled: false });
    expect(disabled).toMatchObject({ enabled: false });
    await expect(mediaPolicy("xb", ok.env, false)).rejects.toMatchObject({ status: 404 });
    await expect(mediaPolicy("xb", ok.env, true)).rejects.toMatchObject({ status: 404 });

    // Direct SQL transitions (outside the API) keep the private marker invariant:
    // general/enabled rows never remain private; adult/mixed keep it.
    db.prepare("UPDATE vod_sources SET rating = 'general', enabled = 1 WHERE id = 'xa'").run();
    expect(markerCount("xa")).toBe(0);
    db.prepare("UPDATE vod_sources SET rating = 'adult', enabled = 0 WHERE id = 'xa'").run();
    db.prepare("INSERT INTO private_vod_sources (source_id) VALUES ('xa')").run();
    db.prepare("UPDATE vod_sources SET rating = 'mixed', enabled = 0 WHERE id = 'xa'").run();
    expect(markerCount("xa")).toBe(1);
    db.prepare("UPDATE vod_sources SET enabled = 0 WHERE id = 'xa'").run();
    expect(markerCount("xa")).toBe(1);
    db.prepare("UPDATE vod_sources SET rating = 'general', enabled = 1 WHERE id = 'xa'").run();
    expect(markerCount("xa")).toBe(0);
  });
});
