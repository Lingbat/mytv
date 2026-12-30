import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { createPlaybackToken } from "../../src/worker/lib/token";
import { createProxyEgressObserver } from "../../src/worker/lib/pilot-telemetry";
import { proxyRoutes } from "../../src/worker/routes/proxy";

const WINDOW = "w-0123456789ab";
const USER_TOKEN = "hpp-egress-user-token";
const USER_CSRF = "hpp-egress-user-csrf";
const PLUGIN_ID = "hpp-egress-fixture";
const LEASE_ID = "lease-hpp-egress";
const MEDIA_URL = "https://cdn.example/live/master.m3u8?token=CANARY_QUERY";
const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946";

type SqliteStatement = {
  bind: (...values: unknown[]) => SqliteStatement;
  first: <T>(column?: string) => Promise<T | null>;
  all: <T>() => Promise<{ results: T[]; success: true; meta: Record<string, never> }>;
  run: () => Promise<{ success: true; results: never[]; meta: { changes: number; last_row_id: number } }>;
  runSync: () => { success: true; results: never[]; meta: { changes: number; last_row_id: number } };
};

class SqliteD1 {
  constructor(private readonly database: DatabaseSync) {}

  prepare(sql: string): SqliteStatement {
    let args: unknown[] = [];
    const statement: SqliteStatement = {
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
        success: true as const,
        meta: {},
      }),
      run: async () => statement.runSync(),
      runSync: () => {
        const result = this.database.prepare(sql).run(...(args as never[]));
        return {
          success: true as const,
          results: [] as never[],
          meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
        };
      },
    };
    return statement;
  }

  async batch(statements: SqliteStatement[]) {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map((statement) => statement.runSync());
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }
}

let db: DatabaseSync;
let env: Env;
let lines: string[] = [];

function publicDohResponse(url: URL): Response {
  const type = url.searchParams.get("type") === "AAAA" ? "AAAA" : "A";
  return Response.json({
    Status: 0,
    Answer: [{ name: url.searchParams.get("name") || "cdn.example", type: type === "A" ? 1 : 28, data: type === "A" ? PUBLIC_V4 : PUBLIC_V6 }],
  });
}

function stubMediaFetch(handler: (url: URL, init?: RequestInit) => Promise<Response> | Response) {
  const mediaCalls: Array<{ url: URL; init?: RequestInit }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") return publicDohResponse(url);
    mediaCalls.push({ url, init });
    return await handler(url, init);
  }));
  return { mediaCalls };
}

async function signedHppPath(): Promise<string> {
  const now = Date.now();
  const sessionHash = await sha256Hex(USER_TOKEN);
  const signed = await createPlaybackToken(env, {
    userId: "member",
    sessionHash,
    leaseId: LEASE_ID,
    versionId: `hpp:${PLUGIN_ID}`,
    channelIndex: 0,
    lineIndex: 0,
    sessionExpiresAt: now + 3_600_000,
    ttlMs: 600_000,
    kind: "top",
    resource: { url: MEDIA_URL, headers: {}, kind: "hls" },
    now,
  });
  return `/p/${signed.token}`;
}

function playbackRequest(path: string, method = "GET"): Request {
  return new Request(`https://mytv.test${path}`, {
    method,
    headers: { cookie: `mytv_session=${USER_TOKEN}` },
  });
}

function events(): any[] {
  return lines.map((line) => JSON.parse(line));
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  db.exec(readFileSync("migrations/0011_hpp.sql", "utf8"));
  const now = Date.now();
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('member', 'member', 'hash', 'user', 0, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'member', ?, 1, ?)`,
  ).run(await sha256Hex(USER_TOKEN), USER_CSRF, now + 3_600_000);
  db.prepare(
    `INSERT INTO hpp_plugins
     (id, plugin_id, name, version, api_host, media_host, code, enabled, created_by, created_at, updated_at)
     VALUES (?, ?, 'HPP egress fixture', '1.0.0', 'api.example', 'cdn.example', 'fixture-code', 1, 'member', ?, ?)`,
  ).run(PLUGIN_ID, PLUGIN_ID, now, now);
  db.prepare(
    `INSERT INTO playback_leases
     (id, user_id, session_hash, version_id, channel_index, line_index, created_at, last_seen_at, expires_at)
     VALUES (?, 'member', ?, ?, 0, 0, ?, ?, ?)`,
  ).run(LEASE_ID, await sha256Hex(USER_TOKEN), `hpp:${PLUGIN_ID}`, now, now, now + 3_600_000);
  env = {
    DB: new SqliteD1(db) as unknown as D1Database,
    SIGNING_SECRET: "hpp-egress-signing-secret-for-tests",
    ENCRYPTION_SECRET: "hpp-egress-encryption-secret-for-tests",
  } as unknown as Env;
  lines = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(String(args[0]));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.close();
});

describe("HPP /p real fetch-hop telemetry", () => {
  it("counts the HPP media fetch once with actual bytes and keeps HLS semantics unchanged", async () => {
    const upstreamBody = "#EXTM3U\n#EXTINF:4,\nhttps://cdn.example/live/seg0.ts\n";
    const stub = stubMediaFetch((url) => {
      expect(url.hostname).toBe("cdn.example");
      return new Response(upstreamBody, {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    });
    const path = await signedHppPath();
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    const response = await proxyRoutes(playbackRequest(path), env, path, observer);
    expect(response?.status).toBe(200);
    const text = await response!.text();
    expect(text).toContain("#EXTM3U");
    expect(text).toContain("/p/media/");
    expect(text).not.toContain("cdn.example");
    expect(text).not.toContain("CANARY_QUERY");
    expect(stub.mediaCalls).toHaveLength(1);
    const parsed = events();
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual({
      schema: "mytv.egress.v1",
      window: WINDOW,
      layer: "worker",
      kind: "media",
      requests: 1,
      bytes: Buffer.byteLength(upstreamBody),
      blocked: 0,
    });
    expect(lines[0]).not.toMatch(/cdn\.example|CANARY|token/i);
  });

  it("counts HPP HEAD as a request with zero observed body bytes", async () => {
    const stub = stubMediaFetch((_url, init) => {
      expect(init?.method).toBe("HEAD");
      return new Response(null, {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    });
    const path = await signedHppPath();
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    const response = await proxyRoutes(playbackRequest(path, "HEAD"), env, path, observer);
    expect(response?.status).toBe(200);
    expect(await response!.text()).toBe("");
    expect(stub.mediaCalls).toHaveLength(1);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ requests: 1, bytes: 0, blocked: 0 });
  });

  it("records HPP upstream 403 as an observed request, never as a pre-egress block", async () => {
    const stub = stubMediaFetch(() => new Response("forbidden-CANARY", {
      status: 403,
      headers: { "content-type": "text/plain" },
    }));
    const path = await signedHppPath();
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    await expect(proxyRoutes(playbackRequest(path), env, path, observer))
      .rejects.toMatchObject({ status: 502, code: "upstream_unavailable" });
    expect(stub.mediaCalls).toHaveLength(1);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      layer: "worker",
      kind: "media",
      requests: 1,
      bytes: null,
      blocked: 0,
    });
    expect(observer.attempted).toBe(true);
  });

  it("records HPP redirect as a request with unobserved bytes, not blocked", async () => {
    const stub = stubMediaFetch(() => new Response("redirect-body-CANARY", {
      status: 302,
      headers: { location: "https://blocked.example/CANARY.m3u8" },
    }));
    const path = await signedHppPath();
    const observer = createProxyEgressObserver({ MYTV_EGRESS_WINDOW: WINDOW })!;
    await expect(proxyRoutes(playbackRequest(path), env, path, observer))
      .rejects.toMatchObject({ status: 502, code: "hpp_redirect_blocked" });
    expect(stub.mediaCalls).toHaveLength(1);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      layer: "worker",
      kind: "media",
      requests: 1,
      bytes: null,
      blocked: 0,
    });
  });
});
