import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { ensureBuiltinRadio } from "../../src/worker/lib/radio-builtin";
import { getRadioCatalog, resolveRadioPlayback } from "../../src/worker/lib/radio-store";

class SqliteD1 {
  constructor(readonly database: DatabaseSync) {}
  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => { args = values; return statement; },
      first: async <T>(): Promise<T | null> => {
        const row = this.database.prepare(sql).get(...(args as never[])) as Record<string, unknown> | undefined;
        return row ? row as unknown as T : null;
      },
      all: async <T>() => ({ results: this.database.prepare(sql).all(...(args as never[])) as T[], success: true as const, meta: {} }),
      run: async () => {
        const result = this.database.prepare(sql).run(...(args as never[]));
        return { success: true as const, results: [] as never[], meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
      },
    };
    return statement;
  }
  async batch(statements: Array<{ run: () => Promise<unknown> }>) {
    const out = [];
    for (const statement of statements) out.push(await statement.run());
    return out;
  }
}

const open: DatabaseSync[] = [];
function openDb(): { db: DatabaseSync; env: Env } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of ["0001_init", "0002_sync", "0013_radio"]) db.exec(readFileSync(`migrations/${file}.sql`, "utf8"));
  open.push(db);
  return { db, env: { DB: new SqliteD1(db) as unknown as D1Database } as unknown as Env };
}
afterEach(() => { while (open.length) open.pop()!.close(); });

describe("0.14.0 built-in verified radio source", () => {
  it("seeds only the six sustained samples, hides URLs, and stays idempotent", async () => {
    const { db, env } = openDb();
    await ensureBuiltinRadio(env);
    await ensureBuiltinRadio(env);
    const first = await getRadioCatalog(env);
    expect(first.stations).toHaveLength(6);
    expect(first.stations.map(s => s.title)).toEqual(expect.arrayContaining([
      "怀集音乐之声", "中广新闻网", "中广流行网", "NPR 24 Hour Program Stream",
      "Radio Paradise Main Mix", "BBC Radio 5 Live",
    ]));
    expect(db.prepare("SELECT COUNT(*) AS c FROM radio_versions").get()).toEqual({ c: 1 });
    expect(first.stations.every(s => s.type === "radio" && s.isLive && s.streams.length === 1)).toBe(true);
    const serialized = JSON.stringify(first);
    expect(serialized).not.toMatch(/qtfm|revma|streamguys|radioparadise\.com\/aac|akamaized/);
    expect(serialized).not.toContain("headers");
    expect(serialized).not.toContain("url");

    const station = first.stations[0];
    const resolved = await resolveRadioPlayback(env, station.id, station.streams[0].id);
    expect(resolved.versionId).toMatch(/^radio:/);
    expect(resolved.resource.url).toMatch(/^https?:\/\//);
    expect(resolved.lineCount).toBe(1);
  });

  it("keeps admin disable state authoritative after seeding", async () => {
    const { db, env } = openDb();
    await ensureBuiltinRadio(env);
    db.prepare("UPDATE radio_sources SET enabled = 0 WHERE id = 'builtin:radio-browser:0.14.0'").run();
    await ensureBuiltinRadio(env);
    expect((await getRadioCatalog(env)).stations).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) AS c FROM radio_versions").get()).toEqual({ c: 1 });
  });
});
