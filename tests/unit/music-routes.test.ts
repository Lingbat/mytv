import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import worker from "../../src/worker/index";

type SqliteStatement = {
  readonly sql: string;
  bind: (...values: unknown[]) => SqliteStatement;
  first: <T>(column?: string) => Promise<T | null>;
  all: <T>() => Promise<{ results: T[]; success: true; meta: Record<string, never> }>;
  run: () => Promise<{
    success: true;
    results: never[];
    meta: { changes: number; last_row_id: number };
  }>;
  runSync: () => {
    success: true;
    results: never[];
    meta: { changes: number; last_row_id: number };
  };
};

class SqliteD1 {
  readonly queries: string[] = [];
  constructor(private readonly database: DatabaseSync) {}

  prepare(sql: string): SqliteStatement {
    this.queries.push(sql);
    let args: unknown[] = [];
    const statement: SqliteStatement = {
      sql,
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
          meta: {
            changes: Number(result.changes),
            last_row_id: Number(result.lastInsertRowid),
          },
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

class MemoryCache {
  readonly entries = new Map<string, Response>();
  readonly puts: string[] = [];

  private keyOf(input: RequestInfo | URL): string {
    if (typeof input === "string") return input;
    if (input instanceof Request) return input.url;
    return String(input);
  }

  async match(input: RequestInfo | URL): Promise<Response | undefined> {
    const hit = this.entries.get(this.keyOf(input));
    return hit ? hit.clone() : undefined;
  }

  async put(input: RequestInfo | URL, response: Response): Promise<void> {
    const key = this.keyOf(input);
    this.entries.set(key, response.clone());
    this.puts.push(key);
  }

  async delete(input: RequestInfo | URL): Promise<boolean> {
    return this.entries.delete(this.keyOf(input));
  }
}

const MEMBER_TOKEN = "music-member-token";
const MEMBER_CSRF = "music-member-csrf";
const ADMIN_TOKEN = "music-admin-token";
const ADMIN_CSRF = "music-admin-csrf";

let db: DatabaseSync;
let d1: SqliteD1;
let env: Env;
let cache: MemoryCache;
let resolverFetch: ReturnType<typeof vi.fn>;

async function expectedTrackId(
  protocol: "lx" | "musicfree",
  platform: string,
  platformId: string,
): Promise<string> {
  const digest = await sha256Hex(JSON.stringify([protocol, platform, platformId]));
  return `mu_${digest.slice(0, 32)}`;
}

async function insertTrack(input: {
  protocol?: "lx" | "musicfree";
  platform: string;
  platformId: string;
  title: string;
  artist?: string;
  album?: string;
  scriptId?: string;
  meta?: Record<string, unknown>;
}): Promise<string> {
  const protocol = input.protocol ?? "musicfree";
  const id = await expectedTrackId(protocol, input.platform, input.platformId);
  const now = Date.now();
  db.prepare(
    `INSERT INTO music_tracks
       (id, protocol, platform, platform_id, script_id, title, artist, album, album_id,
        artwork, duration_ms, qualities_json, meta_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'album-1', 'https://img.example/cover.jpg',
             269000, '["auto","320k"]', ?, ?, ?)`,
  ).run(
    id,
    protocol,
    input.platform,
    input.platformId,
    input.scriptId ?? "script-1",
    input.title,
    input.artist ?? "周杰伦",
    input.album ?? "叶惠美",
    JSON.stringify(input.meta ?? { songId: "private-meta" }),
    now,
    now,
  );
  return id;
}

async function seedSession(userId: string, token: string, csrf: string): Promise<void> {
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(await sha256Hex(token), userId, csrf, Date.now() - 1000, Date.now() + 600_000);
}

function mockResolver(
  handler: (url: URL, init: RequestInit) => Response | Promise<Response>,
): void {
  resolverFetch.mockImplementation(async (input: unknown, init?: RequestInit) => {
    return handler(new URL(String(input)), init ?? {});
  });
}

function resolverJson(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function api(
  path: string,
  options: {
    method?: string;
    token?: string | null;
    csrf?: string | null;
    body?: unknown;
  } = {},
): Promise<Response> {
  const method = (options.method ?? (options.body === undefined ? "GET" : "POST")).toUpperCase();
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? MEMBER_TOKEN : options.token;
  if (token !== null) headers.cookie = `mytv_session=${token}`;
  if (method !== "GET" && method !== "HEAD" && token !== null) {
    const csrf = options.csrf === undefined
      ? (token === ADMIN_TOKEN ? ADMIN_CSRF : MEMBER_CSRF)
      : options.csrf;
    if (csrf !== null) headers["x-csrf-token"] = csrf;
  }
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return worker.fetch(
    new Request(`https://mytv.test${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
    env,
  );
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of ["migrations/0001_init.sql", "migrations/0015_music.sql"]) {
    db.exec(readFileSync(file, "utf8"));
  }
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('member', 'member', 'hash', 'user', 0, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('admin', 'admin', 'hash', 'admin', 0, 1, 1)`,
  ).run();
  await seedSession("member", MEMBER_TOKEN, MEMBER_CSRF);
  await seedSession("admin", ADMIN_TOKEN, ADMIN_CSRF);

  d1 = new SqliteD1(db);
  resolverFetch = vi.fn();
  env = {
    DB: d1 as unknown as D1Database,
    LX_RESOLVER: { fetch: resolverFetch } as unknown as NonNullable<Env["LX_RESOLVER"]>,
    LX_RESOLVER_TOKEN: "resolver-token",
  } as Env;
  cache = new MemoryCache();
  vi.stubGlobal("caches", { default: cache as unknown as Cache });
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

describe("music search and resolver client", () => {
  it("returns 503 music_resolver_unavailable when the resolver is not configured", async () => {
    delete env.LX_RESOLVER;
    delete env.LX_RESOLVER_TOKEN;
    delete env.LX_RESOLVER_URL;
    const response = await api("/api/music/search?q=%E6%99%B4%E5%A4%A9");
    expect(response.status).toBe(503);
    expect((await response.json() as any).error.code).toBe("music_resolver_unavailable");
    expect(db.prepare("SELECT COUNT(*) AS c FROM music_tracks").get()).toEqual({ c: 0 });
  });

  it("authenticates search, upserts stable track ids and caches for 10 minutes", async () => {
    mockResolver((url, init) => {
      expect(url.pathname).toBe("/v1/search");
      expect(init.method).toBe("POST");
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer resolver-token");
      expect((init.headers as Record<string, string>)["x-mytv-user"]).toBe("member");
      expect(url.href).toBe("https://lx-resolver.internal/v1/search");
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (body.platform === "qishui") {
        expect(body).toEqual({
          protocol: "musicfree",
          platform: "qishui",
          keyword: "晴天",
          page: 1,
          type: "music",
        });
      } else {
        expect(body).toMatchObject({
          protocol: "musicfree",
          platform: "kw",
          keyword: "晴天",
          page: 2,
          type: "music",
        });
      }
      return resolverJson({
        ok: true,
        items: [
          {
            protocol: "musicfree",
            platform: "qishui",
            scriptId: "qishui-1",
            platformId: "7711446756395255843",
            title: "晴天",
            artist: "周杰伦",
            album: "叶惠美",
            artwork: "https://img.example/qingtian.jpg",
            durationMs: 269000,
            qualities: ["320k", "128k"],
            meta: { songId: "7711446756395255843", internalToken: "do-not-leak" },
          },
          {
            protocol: "musicfree",
            platform: "qishui",
            scriptId: "qishui-1",
            platformId: "2",
            title: "七里香",
            artist: "周杰伦",
            album: "七里香",
            artwork: "https://img.example/qilixiang.jpg",
            durationMs: 299000,
            qualities: [],
            meta: { songId: "2" },
          },
          { protocol: "musicfree", platform: "qishui", title: "无效条目" },
        ],
        hasMore: true,
        total: 42,
      });
    });

    const path = "/api/music/search?q=%E6%99%B4%E5%A4%A9&page=1&limit=20&platform=qishui";
    const first = await api(path);
    expect(first.status).toBe(200);
    const payload = await first.json() as any;
    const expectedFirstId = await expectedTrackId("musicfree", "qishui", "7711446756395255843");
    expect(payload.items).toHaveLength(2);
    expect(payload.items[0]).toMatchObject({
      id: expectedFirstId,
      protocol: "musicfree",
      platform: "qishui",
      trackId: "7711446756395255843",
      title: "晴天",
      artist: "周杰伦",
      album: "叶惠美",
      artwork: "https://img.example/qingtian.jpg",
      durationMs: 269000,
      qualities: ["320k", "128k"],
    });
    expect(payload).toMatchObject({ hasMore: true, total: 42 });
    expect(payload.items[0]).not.toHaveProperty("meta");
    expect(payload.items[0]).not.toHaveProperty("scriptId");
    expect(JSON.stringify(payload)).not.toContain("do-not-leak");
    expect(JSON.stringify(payload)).not.toContain("qishui-1");

    const rows = db.prepare(
      "SELECT id, meta_json, qualities_json, created_at, updated_at FROM music_tracks ORDER BY id",
    ).all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => row.id === expectedFirstId && String(row.meta_json).includes("songId"))).toBe(true);
    expect(rows.some((row) => row.qualities_json === '["320k","128k"]')).toBe(true);

    expect(cache.puts).toHaveLength(1);
    const cachedEntry = cache.entries.get(cache.puts[0])!;
    expect(cachedEntry.headers.get("cache-control")).toBe("public, max-age=600");
    const envelope = await cachedEntry.clone().json() as { expiresAt: number; payload: any };
    expect(envelope.expiresAt).toBeGreaterThan(Date.now() + 590_000);
    expect(envelope.expiresAt).toBeLessThanOrEqual(Date.now() + 600_000);
    expect(envelope.payload.items).toHaveLength(2);

    const second = await api(path);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(payload);
    expect(resolverFetch).toHaveBeenCalledTimes(1);

    // A different page misses the cache and prefers MusicFree metadata search.
    const pageTwo = await api(
      "/api/music/search?q=%E6%99%B4%E5%A4%A9&page=2&limit=5&platform=kw",
    );
    expect(pageTwo.status).toBe(200);
    expect(resolverFetch).toHaveBeenCalledTimes(2);
    const secondInit = resolverFetch.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(secondInit.body))).toMatchObject({
      protocol: "musicfree",
      platform: "kw",
      page: 2,
    });
  });

  it("defaults search to MusicFree and falls back to LX with qishui→qs mapping", async () => {
    const calls: Array<Record<string, any>> = [];
    mockResolver((_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      calls.push(body);
      if (calls.length === 1) {
        expect(body).toMatchObject({
          protocol: "musicfree",
          platform: "qishui",
          keyword: "晴天",
          page: 1,
        });
        return resolverJson({ ok: true, items: [], hasMore: false });
      }
      expect(body).toMatchObject({
        protocol: "lx",
        platform: "qs",
        keyword: "晴天",
        page: 1,
      });
      return resolverJson({
        ok: true,
        items: [{
          protocol: "lx",
          platform: "qs",
          scriptId: "lx-main",
          platformId: "qs-1",
          title: "晴天",
          artist: "周杰伦",
          qualities: ["128k"],
          meta: { id: "qs-1" },
        }],
        hasMore: false,
      });
    });

    const response = await api("/api/music/search?q=%E6%99%B4%E5%A4%A9&platform=qishui");
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    const payload = await response.json() as any;
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0]).toMatchObject({
      protocol: "lx",
      platform: "qs",
      trackId: "qs-1",
      qualities: ["128k"],
    });
  });

  it("honors an explicit protocol without cross-protocol fallback", async () => {
    const calls: Array<Record<string, any>> = [];
    mockResolver((_url, init) => {
      calls.push(JSON.parse(String(init.body)) as Record<string, any>);
      return resolverJson({ ok: false, code: "no_source" }, 404);
    });

    const response = await api("/api/music/search?q=x&platform=kw&protocol=lx");
    expect(response.status).toBe(502);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ protocol: "lx", platform: "kw" });
  });

  it("compacts oversized metadata to playback fields and keeps it across sparse upserts", async () => {
    mockResolver((_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      const rich = body.keyword === "rich";
      return resolverJson({
        ok: true,
        hasMore: false,
        items: [{
          protocol: "musicfree",
          platform: "qishui",
          scriptId: "script-1",
          platformId: "S-1",
          title: "类型保留",
          artist: "歌手",
          qualities: rich ? ["320k"] : [],
          meta: rich
            ? { songmid: "MID-1", hash: "HASH-1", huge: "x".repeat(40_000) }
            : {},
        }],
      });
    });

    expect((await api("/api/music/search?q=rich&platform=qishui")).status).toBe(200);
    const first = db.prepare(
      "SELECT meta_json, qualities_json FROM music_tracks WHERE platform_id = 'S-1'",
    ).get() as Record<string, string>;
    expect(first.meta_json).toContain("songmid");
    expect(first.meta_json).toContain("MID-1");
    expect(first.meta_json).toContain("HASH-1");
    expect(first.meta_json).not.toContain("huge");
    expect(first.qualities_json).toBe('["320k"]');

    expect((await api("/api/music/search?q=sparse&platform=qishui")).status).toBe(200);
    const second = db.prepare(
      "SELECT meta_json, qualities_json FROM music_tracks WHERE platform_id = 'S-1'",
    ).get() as Record<string, string>;
    expect(second.meta_json).toContain("MID-1");
    expect(second.meta_json).toContain("HASH-1");
    expect(second.qualities_json).toBe('["320k"]');
  });

  it("requires authentication and validates search parameters", async () => {
    const unauthorized = await api("/api/music/search?q=x", { token: null });
    expect(unauthorized.status).toBe(401);
    expect((await unauthorized.json() as any).error.code).toBe("unauthorized");

    const missing = await api("/api/music/search");
    expect(missing.status).toBe(400);
    expect((await missing.json() as any).error.code).toBe("invalid_music_search");

    const badLimit = await api("/api/music/search?q=x&limit=500");
    expect(badLimit.status).toBe(400);

    const wrongMethod = await api("/api/music/search?q=x", { method: "POST", body: {} });
    expect(wrongMethod.status).toBe(405);
  });

  it("falls back to LX_RESOLVER_URL + bearer token and prefers the service binding", async () => {
    const globalFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://resolver.example/api/search");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer url-token");
      expect(String(init?.body)).toContain('"keyword":"fallback"');
      return resolverJson({
        ok: true,
        items: [{
          protocol: "lx",
          platform: "kw",
          platformId: "kw-1",
          title: "回退",
        }],
        hasMore: false,
      });
    });
    vi.stubGlobal("fetch", globalFetch);
    delete env.LX_RESOLVER;
    env.LX_RESOLVER_URL = "https://resolver.example/api/";
    env.LX_RESOLVER_TOKEN = "url-token";

    const fallback = await api("/api/music/search?q=fallback&platform=kw&protocol=musicfree");
    expect(fallback.status).toBe(200);
    expect(globalFetch).toHaveBeenCalledTimes(1);

    mockResolver(() => resolverJson({ ok: true, items: [], hasMore: false }));
    env.LX_RESOLVER = { fetch: resolverFetch } as unknown as NonNullable<Env["LX_RESOLVER"]>;
    const preferred = await api("/api/music/search?q=binding&platform=kw&protocol=musicfree");
    expect(preferred.status).toBe(200);
    expect(resolverFetch).toHaveBeenCalledTimes(1);
    expect(globalFetch).toHaveBeenCalledTimes(1);
    const bindingInit = resolverFetch.mock.calls[0][1] as RequestInit;
    expect(new Headers(bindingInit.headers).get("authorization")).toBe("Bearer url-token");
  });
});

describe("music lyrics", () => {
  it("authenticates, calls /lyric with preserved musicInfo, and caches for seven days", async () => {
    const trackId = await insertTrack({
      protocol: "musicfree",
      platform: "qishui",
      platformId: "lyric-1",
      title: "晴天",
      artist: "周杰伦",
      album: "叶惠美",
      scriptId: "lyric-script",
      meta: {
        id: 123456,
        artist: ["周杰伦", "组合"],
        album: { id: "album-original", name: "叶惠美" },
        songmid: "MID-LYR",
        internalToken: "must-not-leak",
      },
    });

    const unauthorized = await api(`/api/music/lyric/${trackId}`, { token: null });
    expect(unauthorized.status).toBe(401);
    expect(resolverFetch).not.toHaveBeenCalled();
    expect(cache.puts).toHaveLength(0);

    mockResolver((url, init) => {
      expect(url.href).toBe("https://lx-resolver.internal/v1/lyric");
      expect(init.method).toBe("POST");
      const headers = init.headers as Record<string, string>;
      expect(headers.authorization).toBe("Bearer resolver-token");
      expect(headers["x-mytv-user"]).toBe("member");
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      expect(body).toMatchObject({
        protocol: "musicfree",
        platform: "qishui",
        scriptId: "lyric-script",
      });
      expect(body.musicInfo).toMatchObject({
        id: 123456,
        artist: ["周杰伦", "组合"],
        album: { id: "album-original", name: "叶惠美" },
        songmid: "MID-LYR",
        internalToken: "must-not-leak",
        protocol: "musicfree",
        platform: "qishui",
        platformId: "lyric-1",
        title: "晴天",
        albumId: "album-1",
        artwork: "https://img.example/cover.jpg",
        durationMs: 269000,
        duration: 269000,
      });
      return resolverJson({
        ok: true,
        lyric: "[00:00.00]晴天",
        tlyric: "[00:00.00]Sunny Day",
        scriptId: "leak-script",
        meta: { secret: "must-not-leak" },
        url: "https://upstream.example/secret-lyric-url",
        musicInfo: { internalToken: "must-not-leak" },
      });
    });

    const first = await api(`/api/music/lyric/${trackId}`);
    expect(first.status).toBe(200);
    const payload = await first.json() as any;
    expect(payload).toEqual({
      lyric: "[00:00.00]晴天",
      tlyric: "[00:00.00]Sunny Day",
      available: true,
    });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("scriptId");
    expect(serialized).not.toContain("leak-script");
    expect(serialized).not.toContain("meta");
    expect(serialized).not.toContain("must-not-leak");
    expect(serialized).not.toContain("upstream.example");

    expect(cache.puts).toHaveLength(1);
    const cacheKey = cache.puts[0];
    expect(cacheKey).toBe(`https://mytv.test/__mytv_internal/music/lyric/${trackId}`);
    expect(cacheKey).not.toContain("member");
    expect(cacheKey).not.toContain(MEMBER_TOKEN);
    const cachedEntry = cache.entries.get(cacheKey)!;
    expect(cachedEntry.headers.get("cache-control")).toBe("public, max-age=604800");
    const envelope = await cachedEntry.clone().json() as { expiresAt: number; payload: any };
    expect(envelope.expiresAt).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);
    expect(envelope.expiresAt).toBeLessThanOrEqual(Date.now() + 7 * 24 * 60 * 60 * 1000);
    expect(envelope.payload).toEqual(payload);

    const second = await api(`/api/music/lyric/${trackId}`);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(payload);

    // The cache key is user-independent, so another signed-in user reuses it.
    const otherUser = await api(`/api/music/lyric/${trackId}`, { token: ADMIN_TOKEN });
    expect(otherUser.status).toBe(200);
    expect(await otherUser.json()).toEqual(payload);
    expect(resolverFetch).toHaveBeenCalledTimes(1);
    expect(cache.puts).toHaveLength(1);
  });

  it("returns an empty available:false payload for not_supported and no_source", async () => {
    const unsupportedId = await insertTrack({
      protocol: "lx",
      platform: "kw",
      platformId: "lyric-unsupported",
      title: "不支持歌词",
    });
    const noSourceId = await insertTrack({
      protocol: "musicfree",
      platform: "qishui",
      platformId: "lyric-no-source",
      title: "无歌词源",
    });

    mockResolver((_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      if (body.protocol === "lx") {
        expect(body).not.toHaveProperty("scriptId");
        return resolverJson({ ok: false, code: "not_supported" });
      }
      return resolverJson({ ok: false, code: "no_source" }, 404);
    });

    const unsupported = await api(`/api/music/lyric/${unsupportedId}`);
    expect(unsupported.status).toBe(200);
    expect(await unsupported.json()).toEqual({ lyric: "", tlyric: "", available: false });

    const noSource = await api(`/api/music/lyric/${noSourceId}`);
    expect(noSource.status).toBe(200);
    expect(await noSource.json()).toEqual({ lyric: "", tlyric: "", available: false });

    // Unavailable results are cached as well, so the second request does not
    // call the resolver again.
    const unsupportedAgain = await api(`/api/music/lyric/${unsupportedId}`);
    expect(unsupportedAgain.status).toBe(200);
    expect(await unsupportedAgain.json()).toEqual({ lyric: "", tlyric: "", available: false });
    expect(resolverFetch).toHaveBeenCalledTimes(2);
    expect(cache.puts).toHaveLength(2);
  });

  it("uses LX_RESOLVER_URL + /lyric when no service binding is configured", async () => {
    const trackId = await insertTrack({
      protocol: "lx",
      platform: "kw",
      platformId: "lyric-direct-url",
      title: "直连歌词",
    });
    const globalFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://resolver.example/api/lyric");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer url-token");
      expect(headers.get("x-mytv-user")).toBeNull();
      const body = JSON.parse(String(init?.body)) as Record<string, any>;
      expect(body).toMatchObject({ protocol: "lx", platform: "kw" });
      expect(body.musicInfo.platformId).toBe("lyric-direct-url");
      return resolverJson({ ok: true, lyric: "[00:00.00]直连" });
    });
    vi.stubGlobal("fetch", globalFetch);
    delete env.LX_RESOLVER;
    env.LX_RESOLVER_URL = "https://resolver.example/api/";
    env.LX_RESOLVER_TOKEN = "url-token";

    const response = await api(`/api/music/lyric/${trackId}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      lyric: "[00:00.00]直连",
      tlyric: "",
      available: true,
    });
    expect(globalFetch).toHaveBeenCalledTimes(1);
  });

  it("maps resolver unavailable, timeout, and other failures to 503/504/502", async () => {
    const unavailableId = await insertTrack({
      platform: "qishui",
      platformId: "lyric-unavailable",
      title: "解析服务不可用",
    });
    const timeoutId = await insertTrack({
      platform: "qishui",
      platformId: "lyric-timeout",
      title: "解析服务超时",
    });
    const failedId = await insertTrack({
      platform: "qishui",
      platformId: "lyric-failed",
      title: "歌词解析失败",
    });

    mockResolver((_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      const platformId = body.musicInfo.platformId as string;
      if (platformId === "lyric-unavailable") {
        return resolverJson({ ok: false, code: "resolver_unavailable" }, 503);
      }
      if (platformId === "lyric-timeout") {
        return resolverJson({ ok: false, code: "timeout" }, 504);
      }
      return resolverJson({ ok: false, code: "upstream_unreachable" }, 502);
    });

    const unavailable = await api(`/api/music/lyric/${unavailableId}`);
    expect(unavailable.status).toBe(503);
    expect((await unavailable.json() as any).error.code).toBe("music_resolver_unavailable");

    const timeout = await api(`/api/music/lyric/${timeoutId}`);
    expect(timeout.status).toBe(504);
    expect((await timeout.json() as any).error.code).toBe("music_resolver_timeout");

    const failed = await api(`/api/music/lyric/${failedId}`);
    expect(failed.status).toBe(502);
    expect((await failed.json() as any).error.code).toBe("music_lyric_failed");

    expect(cache.puts).toHaveLength(0);
  });

  it("returns 404 for missing/invalid tracks and rejects oversized lyric payloads", async () => {
    mockResolver(() => resolverJson({
      ok: true,
      lyric: "x".repeat(256 * 1024 + 1),
      tlyric: "",
    }));

    const missingId = await expectedTrackId("musicfree", "qishui", "lyric-missing");
    const missing = await api(`/api/music/lyric/${missingId}`);
    expect(missing.status).toBe(404);
    expect((await missing.json() as any).error.code).toBe("music_track_not_found");
    expect(resolverFetch).not.toHaveBeenCalled();
    expect(cache.puts).toHaveLength(0);

    const invalid = await api("/api/music/lyric/not-a-track");
    expect(invalid.status).toBe(404);
    expect((await invalid.json() as any).error.code).toBe("music_track_not_found");
    expect(resolverFetch).not.toHaveBeenCalled();

    const trackId = await insertTrack({
      platform: "qishui",
      platformId: "lyric-oversized",
      title: "歌词过大",
    });
    const oversized = await api(`/api/music/lyric/${trackId}`);
    expect(oversized.status).toBe(502);
    expect((await oversized.json() as any).error.code).toBe("music_lyric_invalid_response");
    expect(cache.puts).toHaveLength(0);

    const wrongMethod = await api(`/api/music/lyric/${trackId}`, { method: "POST", body: {} });
    expect(wrongMethod.status).toBe(405);
  });
});

describe("music batch tracks", () => {
  it("requires auth, preserves request order, deduplicates, and skips missing ids", async () => {
    const t1 = await insertTrack({ platform: "qishui", platformId: "batch-1", title: "晴天" });
    const t2 = await insertTrack({ platform: "qishui", platformId: "batch-2", title: "七里香" });
    const t3 = await insertTrack({ platform: "qishui", platformId: "batch-3", title: "稻香" });
    const missing = await expectedTrackId("musicfree", "qishui", "batch-missing");

    const unauthorized = await api(`/api/music/tracks?ids=${t1}`, { token: null });
    expect(unauthorized.status).toBe(401);

    const response = await api(
      `/api/music/tracks?ids=${t3},${missing},${t1},${t3},${t2}`,
    );
    expect(response.status).toBe(200);
    const payload = await response.json() as any;
    expect(payload.tracks.map((track: any) => track.id)).toEqual([t3, t1, t2]);
    expect(payload.tracks[0]).toEqual({
      id: t3,
      protocol: "musicfree",
      platform: "qishui",
      trackId: "batch-3",
      title: "稻香",
      artist: "周杰伦",
      album: "叶惠美",
      artwork: "https://img.example/cover.jpg",
      durationMs: 269000,
      qualities: ["auto", "320k"],
    });
    expect(JSON.stringify(payload)).not.toContain("private-meta");

    const missingOnly = await api(`/api/music/tracks?ids=${missing}`);
    expect(missingOnly.status).toBe(200);
    expect(await missingOnly.json()).toEqual({ tracks: [] });

    const hundredIds = Array.from(
      { length: 100 },
      (_, index) => `mu_${index.toString(16).padStart(32, "0")}`,
    );
    hundredIds[17] = t2;
    const hundred = await api(`/api/music/tracks?ids=${hundredIds.join(",")}`);
    expect(hundred.status).toBe(200);
    expect((await hundred.json() as any).tracks.map((track: any) => track.id)).toEqual([t2]);
  });

  it("rejects missing, empty, malformed, and over-100 id lists with 400", async () => {
    const trackId = await insertTrack({ platform: "qishui", platformId: "batch-invalid-1", title: "晴天" });
    const overLimit = Array.from(
      { length: 101 },
      (_, index) => `mu_${index.toString(16).padStart(32, "0")}`,
    ).join(",");
    const invalidQueries = [
      "",
      "?ids=",
      `?ids=${trackId},`,
      "?ids=mu_not_a_valid_track",
      `?ids=${trackId.toUpperCase()}`,
      `?ids=${overLimit}`,
    ];
    for (const query of invalidQueries) {
      const response = await api(`/api/music/tracks${query}`);
      expect(response.status).toBe(400);
      expect((await response.json() as any).error.code).toBe("invalid_music_track_ids");
    }

    const wrongMethod = await api(`/api/music/tracks?ids=${trackId}`, {
      method: "POST",
      body: {},
    });
    expect(wrongMethod.status).toBe(405);
  });
});

describe("music tracks and playlists", () => {
  it("serves track details only to authenticated users", async () => {
    const trackId = await insertTrack({
      platform: "qishui",
      platformId: "track-1",
      title: "晴天",
    });
    const response = await api(`/api/music/track/${trackId}`);
    expect(response.status).toBe(200);
    expect((await response.json() as any).track).toEqual({
      id: trackId,
      protocol: "musicfree",
      platform: "qishui",
      trackId: "track-1",
      title: "晴天",
      artist: "周杰伦",
      album: "叶惠美",
      artwork: "https://img.example/cover.jpg",
      durationMs: 269000,
      qualities: ["auto", "320k"],
    });

    const unknown = await api(
      `/api/music/track/${await expectedTrackId("musicfree", "qishui", "missing")}`,
    );
    expect(unknown.status).toBe(404);
    expect((await unknown.json() as any).error.code).toBe("music_track_not_found");

    const unauthorized = await api(`/api/music/track/${trackId}`, { token: null });
    expect(unauthorized.status).toBe(401);
  });

  it("lists playlists and enforces admin + CSRF with full item sync", async () => {
    const t1 = await insertTrack({ platform: "qishui", platformId: "1", title: "晴天" });
    const t2 = await insertTrack({ platform: "qishui", platformId: "2", title: "七里香" });

    const empty = await api("/api/music/playlists");
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ playlists: [] });
    expect((await api("/api/music/playlists", { token: null })).status).toBe(401);

    const memberCreate = await api("/api/music/playlists", {
      body: { title: "成员歌单", items: [t1] },
    });
    expect(memberCreate.status).toBe(403);
    expect((await memberCreate.json() as any).error.code).toBe("forbidden");

    const noCsrf = await api("/api/music/playlists", {
      token: ADMIN_TOKEN,
      csrf: null,
      body: { title: "无 CSRF", items: [t1] },
    });
    expect(noCsrf.status).toBe(403);
    expect((await noCsrf.json() as any).error.code).toBe("csrf_failed");

    const wrongCsrf = await api("/api/music/playlists", {
      token: ADMIN_TOKEN,
      csrf: "wrong",
      body: { title: "错 CSRF", items: [t1] },
    });
    expect(wrongCsrf.status).toBe(403);

    const invalidBody = await api("/api/music/playlists", {
      token: ADMIN_TOKEN,
      body: { title: "", items: [t1] },
    });
    expect(invalidBody.status).toBe(400);
    expect((await invalidBody.json() as any).error.code).toBe("invalid_music_playlist");

    const createdResponse = await api("/api/music/playlists", {
      token: ADMIN_TOKEN,
      body: {
        title: "通勤歌单",
        description: "每天路上听",
        cover: "https://img.example/playlist.jpg",
        items: [t1, { trackId: t2 }],
      },
    });
    expect(createdResponse.status).toBe(201);
    const created = (await createdResponse.json() as any).playlist;
    expect(created).toMatchObject({
      title: "通勤歌单",
      description: "每天路上听",
      cover: "https://img.example/playlist.jpg",
      trackCount: 2,
    });
    expect(created.tracks.map((track: any) => track.id)).toEqual([t1, t2]);
    expect(created.id).toMatch(/^pl_/);
    expect(db.prepare("SELECT created_by FROM music_playlists WHERE id = ?").get(created.id))
      .toEqual({ created_by: "admin" });
    const itemRows = db.prepare(
      "SELECT track_id, position FROM music_playlist_items WHERE playlist_id = ? ORDER BY position",
    ).all(created.id) as Array<{ track_id: string; position: number }>;
    expect(itemRows).toEqual([
      { track_id: t1, position: 0 },
      { track_id: t2, position: 1 },
    ]);

    const list = await api("/api/music/playlists");
    expect(list.status).toBe(200);
    expect((await list.json() as any).playlists).toEqual([
      expect.objectContaining({
        id: created.id,
        title: "通勤歌单",
        trackCount: 2,
        updatedAt: expect.any(Number),
      }),
    ]);

    const detail = await api(`/api/music/playlists/${created.id}`);
    expect(detail.status).toBe(200);
    expect((await detail.json() as any).playlist.tracks.map((track: any) => track.id))
      .toEqual([t1, t2]);

    const memberUpdate = await api(`/api/music/playlists/${created.id}`, {
      method: "PUT",
      body: { title: "成员改", items: [t2] },
    });
    expect(memberUpdate.status).toBe(403);

    const updateNoCsrf = await api(`/api/music/playlists/${created.id}`, {
      method: "PUT",
      token: ADMIN_TOKEN,
      csrf: null,
      body: { title: "无 CSRF 改", items: [t2] },
    });
    expect(updateNoCsrf.status).toBe(403);
    expect((await updateNoCsrf.json() as any).error.code).toBe("csrf_failed");

    const updated = await api(`/api/music/playlists/${created.id}`, {
      method: "PUT",
      token: ADMIN_TOKEN,
      body: {
        title: "通勤歌单（精简）",
        description: "只留一首",
        cover: "/assets/playlist-cover.jpg",
        items: [t2],
      },
    });
    expect(updated.status).toBe(200);
    const updatedPayload = (await updated.json() as any).playlist;
    expect(updatedPayload.title).toBe("通勤歌单（精简）");
    expect(updatedPayload.trackCount).toBe(1);
    expect(updatedPayload.tracks.map((track: any) => track.id)).toEqual([t2]);
    expect(db.prepare(
      "SELECT track_id, position FROM music_playlist_items WHERE playlist_id = ?",
    ).all(created.id)).toEqual([{ track_id: t2, position: 0 }]);

    const missingTrackId = await expectedTrackId("musicfree", "qishui", "missing");
    const invalidSync = await api(`/api/music/playlists/${created.id}`, {
      method: "PUT",
      token: ADMIN_TOKEN,
      body: { title: "不应写入", items: [missingTrackId] },
    });
    expect(invalidSync.status).toBe(400);
    expect((await invalidSync.json() as any).error.code).toBe("invalid_music_playlist_items");
    const unchanged = await api(`/api/music/playlists/${created.id}`);
    expect((await unchanged.json() as any).playlist).toMatchObject({
      title: "通勤歌单（精简）",
      trackCount: 1,
    });

    const unknown = await api(`/api/music/playlists/${await expectedTrackId("lx", "kw", "nope")}`);
    expect(unknown.status).toBe(404);
    expect((await unknown.json() as any).error.code).toBe("music_playlist_not_found");
  });
});
