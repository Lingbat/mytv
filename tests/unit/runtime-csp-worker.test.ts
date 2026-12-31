import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import worker from "../../src/worker/index";
import { RUNTIME_CSP_BASELINE } from "../../src/worker/lib/runtime-csp";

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

function cspTokens(policy: string, directive: string): string[] {
  const rule = policy
    .split(";")
    .map(value => value.trim())
    .find(value => value.split(/\s+/)[0]?.toLowerCase() === directive);
  expect(rule).toBeDefined();
  return rule!.split(/\s+/).slice(1);
}

function otherDirectives(policy: string): string[] {
  return policy
    .split(";")
    .map(value => value.trim())
    .filter(Boolean)
    .filter(rule => !/^(?:media-src|connect-src)(?:\s|$)/i.test(rule));
}

function makeEnv(response: Response): Env {
  return {
    DB: new SqliteD1(db) as unknown as D1Database,
    ASSETS: {
      fetch: async () => response,
    },
  } as unknown as Env;
}

function insertStrictDirect(
  id: string,
  host: string,
  enabled = 1,
  extraHosts: string[] = [],
): void {
  db.prepare(
    `INSERT INTO vod_sources
       (id, name, url, media_host, rating, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'general', ?, 1, 1)`,
  ).run(id, `来源 ${id}`, `https://${id}.example/provide/vod/`, host, enabled);
  db.prepare(
    `INSERT OR IGNORE INTO vod_source_playback_modes
       (source_id, playback_mode, created_at, updated_at)
     VALUES (?, 'strict-direct', 1, 1)`,
  ).run(id);
  const insertHost = db.prepare(
    `INSERT OR IGNORE INTO vod_source_media_hosts
       (source_id, host, created_at, updated_at)
     VALUES (?, ?, 1, 1)`,
  );
  for (const value of [host, ...extraHosts]) insertHost.run(id, value);
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  for (const file of [
    "0001_init.sql",
    "0008_vod_sources.sql",
    "0009_privacy.sql",
    "0020_vod_source_playback_modes.sql",
    "0021_vod_source_media_hosts.sql",
  ]) {
    db.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
});

afterEach(() => {
  db.close();
});

describe("Worker runtime CSP for HTML shells", () => {
  it("injects only enabled general strict-direct hosts into GET HTML and preserves build-time CSP", async () => {
    insertStrictDirect("xa", "cdn.example", 1, ["edge.example", "bad.example:443", "*.evil.example"]);
    insertStrictDirect("xb", "off.example", 0);
    insertStrictDirect("xe", "*.bad.example");
    db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES ('xc', '旧动态源', 'https://legacy.example/provide/vod/', 'legacy.example', 'general', 1, 1, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO vod_sources
         (id, name, url, media_host, rating, enabled, created_at, updated_at)
       VALUES ('xd', '隐私源', 'https://adult.example/provide/vod/', 'adult.example', 'adult', 0, 1, 1)`,
    ).run();

    const buildTime = RUNTIME_CSP_BASELINE
      .replace("media-src 'self' blob:;", "media-src 'self' blob: https://build.example;")
      .replace("connect-src 'self';", "connect-src 'self' https://build.example;");
    const response = await worker.fetch(
      new Request("https://mytv.test/"),
      makeEnv(new Response("<!doctype html><html></html>", {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": buildTime,
        },
      })),
    );

    const policy = response.headers.get("content-security-policy") || "";
    expect(cspTokens(policy, "media-src")).toEqual([
      "'self'", "blob:", "https://build.example", "https://cdn.example", "https://edge.example",
    ]);
    expect(cspTokens(policy, "connect-src")).toEqual([
      "'self'", "https://build.example", "https://cdn.example", "https://edge.example",
    ]);
    expect(otherDirectives(policy)).toEqual(otherDirectives(buildTime));
    expect(policy).not.toContain("off.example");
    expect(policy).not.toContain("legacy.example");
    expect(policy).not.toContain("adult.example");
    expect(policy).not.toContain("*.bad.example");
    expect(policy).not.toContain("bad.example:443");
    expect(policy).not.toContain("*.evil.example");
  });

  it("adds the baseline CSP when an HTML response lacks one", async () => {
    insertStrictDirect("xa", "cdn.example");
    const response = await worker.fetch(
      new Request("https://mytv.test/"),
      makeEnv(new Response("<html></html>", { headers: { "content-type": "text/html" } })),
    );
    const policy = response.headers.get("content-security-policy") || "";
    expect(cspTokens(policy, "media-src")).toEqual(["'self'", "blob:", "https://cdn.example"]);
    expect(cspTokens(policy, "connect-src")).toEqual(["'self'", "https://cdn.example"]);
    expect(otherDirectives(policy)).toEqual(otherDirectives(RUNTIME_CSP_BASELINE));
  });

  it("does not modify non-GET, non-HTML or registry-unavailable responses", async () => {
    insertStrictDirect("xa", "cdn.example");
    const existing = "default-src 'self'; media-src 'self'; connect-src 'self'";
    const postResponse = await worker.fetch(
      new Request("https://mytv.test/", { method: "POST" }),
      makeEnv(new Response("<html></html>", {
        headers: { "content-type": "text/html", "content-security-policy": existing },
      })),
    );
    expect(postResponse.headers.get("content-security-policy")).toBe(existing);

    const scriptResponse = await worker.fetch(
      new Request("https://mytv.test/assets/app.js"),
      makeEnv(new Response("console.log('ok')", {
        headers: { "content-type": "text/javascript", "content-security-policy": existing },
      })),
    );
    expect(scriptResponse.headers.get("content-security-policy")).toBe(existing);

    const noRegistry = await worker.fetch(
      new Request("https://mytv.test/"),
      {
        ASSETS: { fetch: async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }) },
      } as unknown as Env,
    );
    expect(noRegistry.headers.get("content-security-policy")).toBe(RUNTIME_CSP_BASELINE);
  });
});
