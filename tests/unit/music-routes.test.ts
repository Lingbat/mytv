import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import {
  MUSIC_AUDIO_INFO_CACHE_TTL_MS,
  MUSIC_DISCOVERY_LEASE_MS,
  MUSIC_DISCOVERY_WAIT_MS,
} from "../../src/worker/lib/music-store";
import worker from "../../src/worker/index";

const realTimeout = globalThis.setTimeout.bind(globalThis);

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
  updatedAt?: number;
}): Promise<string> {
  const protocol = input.protocol ?? "musicfree";
  const id = await expectedTrackId(protocol, input.platform, input.platformId);
  const now = Date.now();
  const updatedAt = input.updatedAt ?? now;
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
    updatedAt,
  );
  return id;
}

function accountStamp(timestamp: number, suffix = "0".repeat(32)): string {
  return `1${String(timestamp).padStart(13, "0")}:${suffix}`;
}

function insertAccountItem(input: {
  userId?: string;
  kind?: string;
  itemId: string;
  payload: unknown;
  stamp?: string;
}): void {
  const payload = input.payload === null
    ? null
    : typeof input.payload === "string"
      ? input.payload
      : JSON.stringify(input.payload);
  db.prepare(
    `INSERT INTO account_items (user_id, kind, item_id, stamp, payload)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, kind, item_id) DO UPDATE SET
       stamp = excluded.stamp,
       payload = excluded.payload`,
  ).run(
    input.userId ?? "member",
    input.kind ?? "musicFav",
    input.itemId,
    input.stamp ?? accountStamp(Date.now()),
    payload,
  );
}

function insertTestUser(userId: string): void {
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', 'user', 0, 1, 1)`,
  ).run(userId, userId);
}


async function expectedEntityId(
  entityType: "album" | "artist" | "playlist",
  protocol: "lx" | "musicfree",
  platform: string,
  platformId: string,
): Promise<string> {
  const digest = await sha256Hex(
    JSON.stringify([entityType, protocol, platform, platformId]),
  );
  return `me_${digest.slice(0, 32)}`;
}

async function expectedChartId(
  protocol: "lx" | "musicfree",
  platform: string,
  platformId: string,
): Promise<string> {
  const digest = await sha256Hex(JSON.stringify([protocol, platform, platformId]));
  return `mc_${digest.slice(0, 32)}`;
}

async function insertEntity(input: {
  entityType?: "album" | "artist" | "playlist";
  protocol?: "lx" | "musicfree";
  platform: string;
  platformId: string;
  title: string;
  artist?: string;
  artwork?: string;
  description?: string;
  trackCount?: number;
  scriptId?: string;
  meta?: Record<string, unknown>;
}): Promise<string> {
  const entityType = input.entityType ?? "album";
  const protocol = input.protocol ?? "musicfree";
  const id = await expectedEntityId(entityType, protocol, input.platform, input.platformId);
  const now = Date.now();
  db.prepare(
    `INSERT INTO music_entities
       (id, entity_type, protocol, platform, platform_id, script_id, title, artist,
        artwork, description, track_count, meta_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    entityType,
    protocol,
    input.platform,
    input.platformId,
    input.scriptId ?? "entity-script",
    input.title,
    input.artist ?? "周杰伦",
    input.artwork ?? "https://img.example/entity.jpg",
    input.description ?? "实体简介",
    input.trackCount ?? 10,
    JSON.stringify(input.meta ?? { id: input.platformId }),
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
  for (const file of [
    "migrations/0001_init.sql",
    "migrations/0002_sync.sql",
    "migrations/0015_music.sql",
    "migrations/0016_music_entities.sql",
    "migrations/0017_music_audio_info.sql",
    "migrations/0018_music_discovery.sql",
  ]) {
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
    SIGNING_SECRET: "music-routes-signing-secret",
    ENCRYPTION_SECRET: "music-routes-encryption-secret",
    LX_RESOLVER: { fetch: resolverFetch } as unknown as NonNullable<Env["LX_RESOLVER"]>,
    LX_RESOLVER_TOKEN: "resolver-token",
  } as Env;
  cache = new MemoryCache();
  vi.stubGlobal("caches", { default: cache as unknown as Cache });
});

afterEach(() => {
  vi.useRealTimers();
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
    expect(cacheKey).toBe(`https://mytv.test/__mytv_internal/music/lyric/v2/${trackId}`);
    expect(cacheKey).not.toContain("member");
    expect(cacheKey).not.toContain(MEMBER_TOKEN);
    const cachedEntry = cache.entries.get(cacheKey)!;
    expect(cachedEntry.headers.get("cache-control")).toBe("public, max-age=604800");
    const envelope = await cachedEntry.clone().json() as { version: number; expiresAt: number; payload: any };
    expect(envelope.version).toBe(2);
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

  it("invalidates corrupted lyric cache entries and does not cache replacement characters", async () => {
    const trackId = await insertTrack({
      protocol: "musicfree",
      platform: "kw",
      platformId: "lyric-corrupt-cache",
      title: "父亲写的散文诗",
      artist: "许飞",
      scriptId: "mf-kuwo",
    });
    const cacheKey = `https://mytv.test/__mytv_internal/music/lyric/v2/${trackId}`;
    cache.entries.set(cacheKey, new Response(JSON.stringify({
      version: 2,
      expiresAt: Date.now() + 60_000,
      payload: {
        lyric: "[00:00.00]��Ǘд�",
        tlyric: "",
        available: true,
      },
    }), { headers: { "content-type": "application/json" } }));

    mockResolver(() => resolverJson({
      ok: true,
      lyric: "[00:00.00]父亲写的散文诗 - 许飞",
      tlyric: "",
    }));

    const fresh = await api(`/api/music/lyric/${trackId}`);
    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toEqual({
      lyric: "[00:00.00]父亲写的散文诗 - 许飞",
      tlyric: "",
      available: true,
    });
    expect(resolverFetch).toHaveBeenCalledTimes(1);

    mockResolver(() => resolverJson({
      ok: true,
      lyric: "[00:00.00]�ı�",
      tlyric: "",
    }));
    const corrupted = await api(`/api/music/lyric/${trackId}?refresh=1`);
    expect(corrupted.status).toBe(200);
    expect((await corrupted.json() as any).lyric).toContain("\uFFFD");
    expect(cache.puts).toHaveLength(1);
    const cached = await cache.entries.get(cacheKey)!.clone().json() as any;
    expect(cached.payload.lyric).toBe("[00:00.00]父亲写的散文诗 - 许飞");
  });

  it("bypasses and overwrites the lyric cache when refresh=1 is requested", async () => {
    const trackId = await insertTrack({
      protocol: "musicfree",
      platform: "kw",
      platformId: "lyric-force-refresh",
      title: "旧歌词",
      scriptId: "mf-kuwo",
    });
    let resolverCalls = 0;
    mockResolver(() => {
      resolverCalls += 1;
      return resolverJson({
        ok: true,
        lyric: resolverCalls === 1 ? "[00:00.00]旧缓存" : "[00:00.00]新歌词",
        tlyric: "",
      });
    });

    const first = await api(`/api/music/lyric/${trackId}`);
    expect((await first.json() as any).lyric).toBe("[00:00.00]旧缓存");
    const cached = await api(`/api/music/lyric/${trackId}`);
    expect((await cached.json() as any).lyric).toBe("[00:00.00]旧缓存");
    expect(resolverCalls).toBe(1);

    const refreshed = await api(`/api/music/lyric/${trackId}?refresh=1`);
    expect(refreshed.status).toBe(200);
    expect(await refreshed.json()).toEqual({
      lyric: "[00:00.00]新歌词",
      tlyric: "",
      available: true,
    });
    expect(resolverCalls).toBe(2);

    const afterRefresh = await api(`/api/music/lyric/${trackId}`);
    expect((await afterRefresh.json() as any).lyric).toBe("[00:00.00]新歌词");
    expect(resolverCalls).toBe(2);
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

describe("music audio info", () => {
  it("authenticates, probes through the binding, caches and refreshes expired metadata", async () => {
    const trackId = await insertTrack({
      protocol: "musicfree",
      platform: "qishui",
      platformId: "audio-cache-1",
      title: "晴天",
      scriptId: "audio-script",
      meta: {
        id: "private-audio-id",
        internalToken: "must-not-leak-audio-meta",
      },
    });

    const unauthorized = await api(`/api/music/audio-info/${trackId}`, { token: null });
    expect(unauthorized.status).toBe(401);
    expect(resolverFetch).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS c FROM music_audio_info").get()).toEqual({ c: 0 });

    const wrongMethod = await api(`/api/music/audio-info/${trackId}`, {
      method: "POST",
      body: {},
    });
    expect(wrongMethod.status).toBe(405);
    expect(resolverFetch).not.toHaveBeenCalled();

    let probeCount = 0;
    mockResolver((url, init) => {
      probeCount += 1;
      expect(url.href).toBe("https://lx-resolver.internal/v1/audio-info");
      expect(init.method).toBe("POST");
      const headers = init.headers as Record<string, string>;
      expect(headers.authorization).toBe("Bearer resolver-token");
      expect(headers["x-mytv-user"]).toBe("member");
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      expect(body).toMatchObject({
        protocol: "musicfree",
        platform: "qishui",
        scriptId: "audio-script",
        quality: "auto",
      });
      expect(body.musicInfo).toMatchObject({
        platformId: "audio-cache-1",
        title: "晴天",
        internalToken: "must-not-leak-audio-meta",
      });

      if (probeCount === 1) {
        return resolverJson({
          ok: true,
          protocol: "musicfree",
          platform: "qishui",
          quality: "auto",
          kind: "progressive",
          mime: "Audio/MPEG",
          codec: "mp3",
          bitrateKbps: 320,
          sampleRateHz: 44100,
          bitDepth: 16,
          channels: 2,
          fileSizeBytes: 12345678,
          durationMs: 269000,
          probeSource: "mp3",
          url: "https://upstream.example/private.mp3?token=secret-upstream-url",
          headers: { authorization: "Bearer secret-upstream-header" },
          scriptId: "secret-resolver-script",
          musicInfo: { secret: "secret-music-info" },
          extra: "ignored-extra",
        });
      }
      return resolverJson({
        ok: true,
        protocol: "musicfree",
        platform: "qishui",
        quality: "auto",
        kind: "hls",
        mime: "application/vnd.apple.mpegurl",
        codec: "aac",
        bitrateKbps: 128,
        sampleRateHz: 48000,
        bitDepth: null,
        channels: 2,
        fileSizeBytes: 777777,
        durationMs: null,
        probeSource: "hls-media",
        url: "https://upstream.example/private.m3u8?token=secret-upstream-url",
        headers: { authorization: "Bearer secret-upstream-header" },
        scriptId: "secret-resolver-script",
        musicInfo: { secret: "secret-music-info" },
      });
    });

    const first = await api(`/api/music/audio-info/${trackId}`);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const firstPayload = await first.json() as Record<string, any>;
    expect(Object.keys(firstPayload).sort()).toEqual([
      "bitDepth",
      "bitrateKbps",
      "cached",
      "channels",
      "codec",
      "durationMs",
      "expiresAt",
      "fileSizeBytes",
      "kind",
      "mime",
      "probeSource",
      "probedAt",
      "quality",
      "sampleRateHz",
      "trackId",
    ].sort());
    expect(firstPayload).toMatchObject({
      trackId,
      quality: "auto",
      kind: "progressive",
      mime: "audio/mpeg",
      codec: "mp3",
      bitrateKbps: 320,
      sampleRateHz: 44100,
      bitDepth: 16,
      channels: 2,
      fileSizeBytes: 12345678,
      durationMs: 269000,
      probeSource: "mp3",
      cached: false,
    });
    expect(typeof firstPayload.probedAt).toBe("number");
    expect(firstPayload.expiresAt - firstPayload.probedAt).toBe(MUSIC_AUDIO_INFO_CACHE_TTL_MS);
    expect(resolverFetch).toHaveBeenCalledTimes(1);

    const stored = db.prepare(
      "SELECT * FROM music_audio_info WHERE track_id = ? AND quality = 'auto'",
    ).get(trackId) as Record<string, any>;
    expect(stored).toMatchObject({
      track_id: trackId,
      quality: "auto",
      kind: "progressive",
      mime: "audio/mpeg",
      codec: "mp3",
      bitrate_kbps: 320,
      sample_rate_hz: 44100,
      bit_depth: 16,
      channels: 2,
      file_size_bytes: 12345678,
      duration_ms: 269000,
      probe_source: "mp3",
    });
    expect(stored).not.toHaveProperty("url");
    expect(stored).not.toHaveProperty("headers");
    expect(stored).not.toHaveProperty("script_id");
    expect(stored).not.toHaveProperty("music_info");
    const storedText = JSON.stringify(stored);
    expect(storedText).not.toContain("secret-upstream");
    expect(storedText).not.toContain("secret-resolver-script");
    expect(storedText).not.toContain("secret-music-info");
    expect(storedText).not.toContain("upstream.example");
    const responseText = JSON.stringify(firstPayload);
    expect(responseText).not.toContain("secret-upstream");
    expect(responseText).not.toContain("secret-resolver-script");
    expect(responseText).not.toContain("secret-music-info");
    expect(responseText).not.toContain("upstream.example");
    for (const key of ["url", "headers", "scriptId", "musicInfo"]) {
      expect(firstPayload).not.toHaveProperty(key);
    }

    const second = await api(`/api/music/audio-info/${trackId}?quality=AUTO`);
    expect(second.status).toBe(200);
    const secondPayload = await second.json() as Record<string, any>;
    expect(secondPayload.cached).toBe(true);
    expect(secondPayload).toMatchObject({
      trackId,
      quality: "auto",
      kind: "progressive",
      mime: "audio/mpeg",
      codec: "mp3",
      bitrateKbps: 320,
      sampleRateHz: 44100,
      bitDepth: 16,
      channels: 2,
      fileSizeBytes: 12345678,
      durationMs: 269000,
      probeSource: "mp3",
      probedAt: firstPayload.probedAt,
      expiresAt: firstPayload.expiresAt,
    });
    expect(resolverFetch).toHaveBeenCalledTimes(1);

    db.prepare(
      "UPDATE music_audio_info SET expires_at = ? WHERE track_id = ? AND quality = 'auto'",
    ).run(Date.now() - 1, trackId);
    const refreshed = await api(`/api/music/audio-info/${trackId}?quality=auto`);
    expect(refreshed.status).toBe(200);
    const refreshedPayload = await refreshed.json() as Record<string, any>;
    expect(refreshedPayload).toMatchObject({
      trackId,
      quality: "auto",
      kind: "hls",
      mime: "application/vnd.apple.mpegurl",
      codec: "aac",
      bitrateKbps: 128,
      sampleRateHz: 48000,
      bitDepth: null,
      channels: 2,
      fileSizeBytes: null,
      durationMs: 269000,
      probeSource: "hls-media",
      cached: false,
    });
    expect(refreshedPayload.probedAt).toBeGreaterThanOrEqual(firstPayload.probedAt);
    expect(refreshedPayload.expiresAt - refreshedPayload.probedAt)
      .toBe(MUSIC_AUDIO_INFO_CACHE_TTL_MS);
    expect(resolverFetch).toHaveBeenCalledTimes(2);
    const refreshedStored = db.prepare(
      "SELECT kind, file_size_bytes, duration_ms, expires_at FROM music_audio_info WHERE track_id = ? AND quality = 'auto'",
    ).get(trackId) as Record<string, any>;
    expect(refreshedStored).toMatchObject({
      kind: "hls",
      file_size_bytes: null,
      duration_ms: 269000,
      expires_at: refreshedPayload.expiresAt,
    });
  });

  it("uses requested quality and the URL fallback /audio-info without leaking private fields", async () => {
    const trackId = await insertTrack({
      protocol: "lx",
      platform: "kw",
      platformId: "audio-url-1",
      title: "稻香",
      scriptId: "lx-audio-script",
      meta: {
        songId: "lx-private-meta",
        internalToken: "secret-lx-meta",
      },
    });
    const globalFetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      expect(String(input)).toBe("https://resolver.example/api/audio-info");
      expect(init?.method).toBe("POST");
      const headers = init?.headers as Record<string, string>;
      expect(headers.authorization).toBe("Bearer url-token");
      expect(headers["x-mytv-user"]).toBeUndefined();
      const body = JSON.parse(String(init?.body)) as Record<string, any>;
      expect(body).toMatchObject({
        protocol: "lx",
        platform: "kw",
        scriptId: "lx-audio-script",
        quality: "320k",
      });
      expect(body.musicInfo).toMatchObject({
        platformId: "audio-url-1",
        songId: "lx-private-meta",
        internalToken: "secret-lx-meta",
      });
      return resolverJson({
        ok: true,
        kind: "progressive",
        mime: "audio/mpeg",
        codec: "mp3",
        bitrateKbps: 320,
        sampleRateHz: 48000,
        bitDepth: 16,
        channels: 2,
        fileSizeBytes: 500000,
        durationMs: 200000,
        probeSource: "mp3",
        url: "https://upstream.example/private-url.mp3",
        headers: { cookie: "secret-header-cookie" },
        scriptId: "secret-script-id",
        musicInfo: { secret: "secret-music-info" },
      });
    });
    vi.stubGlobal("fetch", globalFetch);
    delete env.LX_RESOLVER;
    env.LX_RESOLVER_URL = "https://resolver.example/api/";
    env.LX_RESOLVER_TOKEN = "url-token";

    const response = await api(`/api/music/audio-info/${trackId}?quality=320K`);
    expect(response.status).toBe(200);
    const payload = await response.json() as Record<string, any>;
    expect(payload).toMatchObject({
      trackId,
      quality: "320k",
      kind: "progressive",
      mime: "audio/mpeg",
      cached: false,
    });
    expect(globalFetch).toHaveBeenCalledTimes(1);
    const responseText = JSON.stringify(payload);
    expect(responseText).not.toContain("private-url");
    expect(responseText).not.toContain("secret-header-cookie");
    expect(responseText).not.toContain("secret-script-id");
    expect(responseText).not.toContain("secret-music-info");
    for (const key of ["url", "headers", "scriptId", "musicInfo"]) {
      expect(payload).not.toHaveProperty(key);
    }
  });

  it("cleans strings and bounded numbers, forces HLS fileSize null, and falls back duration", async () => {
    const trackId = await insertTrack({
      protocol: "musicfree",
      platform: "qishui",
      platformId: "audio-clean-1",
      title: "边界清洗",
      scriptId: "clean-script",
    });
    mockResolver((_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      if (body.quality === "hls") {
        return resolverJson({
          ok: true,
          kind: "hls",
          mime: "text/plain; charset=utf-8",
          codec: "bad codec",
          bitrateKbps: 3200000,
          sampleRateHz: 0,
          bitDepth: 65,
          channels: 2.5,
          fileSizeBytes: 123456789,
          durationMs: null,
          probeSource: "flac+estimated",
          url: "https://secret.example/audio",
          headers: { authorization: "Bearer secret-hls-header" },
          scriptId: "secret-hls-script",
          musicInfo: { secret: "secret-hls-info" },
        });
      }
      if (body.quality === "max") {
        return resolverJson({
          ok: true,
          kind: "progressive",
          mime: "audio/flac",
          codec: "flac",
          bitrateKbps: 2_000_000,
          sampleRateHz: 1_000_000,
          bitDepth: 64,
          channels: 64,
          fileSizeBytes: 1_000_000_000_000_000,
          durationMs: 2_592_000_000,
          probeSource: "flac+estimated",
        });
      }
      return resolverJson({
        ok: true,
        kind: "progressive",
        mime: "audio/mpeg",
        codec: "a".repeat(129),
        bitrateKbps: 2_000_001,
        sampleRateHz: "44100",
        bitDepth: 16.5,
        channels: -1,
        fileSizeBytes: -1,
        durationMs: 0,
        probeSource: "b".repeat(65),
        url: "https://secret.example/overflow.mp3",
        headers: { authorization: "Bearer secret-overflow-header" },
        scriptId: "secret-overflow-script",
        musicInfo: { secret: "secret-overflow-info" },
      });
    });

    const hls = await api(`/api/music/audio-info/${trackId}?quality=hls`);
    expect(hls.status).toBe(200);
    const hlsPayload = await hls.json() as Record<string, any>;
    expect(hlsPayload).toMatchObject({
      trackId,
      quality: "hls",
      kind: "hls",
      mime: "application/octet-stream",
      codec: "",
      bitrateKbps: null,
      sampleRateHz: null,
      bitDepth: null,
      channels: null,
      fileSizeBytes: null,
      durationMs: 269000,
      probeSource: "flac+estimated",
      cached: false,
    });
    for (const key of ["url", "headers", "scriptId", "musicInfo"]) {
      expect(hlsPayload).not.toHaveProperty(key);
    }
    expect(JSON.stringify(hlsPayload)).not.toContain("secret");

    const max = await api(`/api/music/audio-info/${trackId}?quality=max`);
    expect(max.status).toBe(200);
    const maxPayload = await max.json() as Record<string, any>;
    expect(maxPayload).toMatchObject({
      quality: "max",
      kind: "progressive",
      mime: "audio/flac",
      codec: "flac",
      bitrateKbps: 2_000_000,
      sampleRateHz: 1_000_000,
      bitDepth: 64,
      channels: 64,
      fileSizeBytes: 1_000_000_000_000_000,
      durationMs: 2_592_000_000,
      probeSource: "flac+estimated",
    });

    const overflow = await api(`/api/music/audio-info/${trackId}?quality=overflow`);
    expect(overflow.status).toBe(200);
    const overflowPayload = await overflow.json() as Record<string, any>;
    expect(overflowPayload).toMatchObject({
      quality: "overflow",
      kind: "progressive",
      mime: "audio/mpeg",
      codec: "",
      bitrateKbps: null,
      sampleRateHz: null,
      bitDepth: null,
      channels: null,
      fileSizeBytes: null,
      durationMs: 269000,
      probeSource: "",
      cached: false,
    });

    const stored = db.prepare(
      "SELECT file_size_bytes, duration_ms, kind FROM music_audio_info WHERE track_id = ? AND quality = 'hls'",
    ).get(trackId) as Record<string, any>;
    expect(stored).toEqual({
      file_size_bytes: null,
      duration_ms: 269000,
      kind: "hls",
    });
  });

  it("maps missing source, resolver failures, non-JSON 503/504 and malformed replies", async () => {
    const ids = new Map<string, string>();
    const cases = [
      "audio-no-source",
      "audio-503",
      "audio-504",
      "audio-502",
      "audio-non-json-503",
      "audio-non-json-504",
      "audio-invalid-kind",
    ];
    for (const platformId of cases) {
      ids.set(platformId, await insertTrack({
        platform: "qishui",
        platformId,
        title: platformId,
      }));
    }
    mockResolver((_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      const platformId = body.musicInfo.platformId as string;
      if (platformId === "audio-no-source") {
        return resolverJson({ ok: false, code: "no_source", message: "没有可用源" }, 404);
      }
      if (platformId === "audio-503") {
        return resolverJson({ ok: false, code: "resolver_unavailable" }, 503);
      }
      if (platformId === "audio-504") {
        return resolverJson({ ok: false, code: "timeout" }, 504);
      }
      if (platformId === "audio-502") {
        return resolverJson({ ok: false, code: "upstream_error" }, 502);
      }
      if (platformId === "audio-non-json-503") {
        return new Response("resolver unavailable", { status: 503 });
      }
      if (platformId === "audio-non-json-504") {
        return new Response("resolver timeout", { status: 504 });
      }
      return resolverJson({ ok: true, kind: "unsupported", mime: "audio/mpeg" });
    });

    const expected: Array<[string, number, string]> = [
      ["audio-no-source", 404, "music_source_not_found"],
      ["audio-503", 503, "music_resolver_unavailable"],
      ["audio-504", 504, "music_resolver_timeout"],
      ["audio-502", 502, "music_audio_info_failed"],
      ["audio-non-json-503", 503, "music_resolver_unavailable"],
      ["audio-non-json-504", 504, "music_resolver_timeout"],
      ["audio-invalid-kind", 502, "music_audio_info_failed"],
    ];
    for (const [platformId, status, code] of expected) {
      const response = await api(`/api/music/audio-info/${ids.get(platformId)}`);
      expect(response.status).toBe(status);
      expect((await response.json() as any).error.code).toBe(code);
    }
    expect(resolverFetch).toHaveBeenCalledTimes(expected.length);
    expect(db.prepare("SELECT COUNT(*) AS c FROM music_audio_info").get()).toEqual({ c: 0 });
  });

  it("rejects invalid or missing track ids and invalid quality before probing", async () => {
    const invalid = await api("/api/music/audio-info/not-a-track");
    expect(invalid.status).toBe(404);
    expect((await invalid.json() as any).error.code).toBe("music_track_not_found");

    const encodedSlash = await api("/api/music/audio-info/mu_%2Fbad");
    expect(encodedSlash.status).toBe(404);
    expect((await encodedSlash.json() as any).error.code).toBe("music_track_not_found");

    const missingId = await expectedTrackId("musicfree", "qishui", "audio-missing");
    const missing = await api(`/api/music/audio-info/${missingId}?quality=bad%20quality`);
    expect(missing.status).toBe(404);
    expect((await missing.json() as any).error.code).toBe("music_track_not_found");

    const trackId = await insertTrack({
      protocol: "musicfree",
      platform: "qishui",
      platformId: "audio-invalid-quality",
      title: "音质校验",
    });
    const badQuality = await api(`/api/music/audio-info/${trackId}?quality=bad%20quality`);
    expect(badQuality.status).toBe(400);
    expect((await badQuality.json() as any).error.code).toBe("invalid_music_quality");

    const tooLong = await api(
      `/api/music/audio-info/${trackId}?quality=${"a".repeat(65)}`,
    );
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json() as any).error.code).toBe("invalid_music_quality");
    expect(resolverFetch).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS c FROM music_audio_info").get()).toEqual({ c: 0 });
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

describe("music recommendations", () => {
  it("authenticates, validates limits, returns no-store and degrades without personal signals", async () => {
    const base = 1_700_000_000_000;
    const ids: string[] = [];
    for (let index = 0; index < 26; index += 1) {
      ids.push(await insertTrack({
        platform: "qishui",
        platformId: `recommend-limit-${index}`,
        title: `推荐曲目 ${index}`,
        updatedAt: base + index,
      }));
    }

    const unauthorized = await api("/api/music/recommendations", { token: null });
    expect(unauthorized.status).toBe(401);
    expect((await unauthorized.json() as any).error.code).toBe("unauthorized");

    const wrongMethod = await api("/api/music/recommendations", {
      method: "POST",
      body: {},
    });
    expect(wrongMethod.status).toBe(405);
    expect((await wrongMethod.json() as any).error.code).toBe("method_not_allowed");

    for (const limit of ["0", "25", "-1", "1.5", "abc", "24x"]) {
      const invalid = await api(`/api/music/recommendations?limit=${limit}`);
      expect(invalid.status).toBe(400);
      expect((await invalid.json() as any).error.code).toBe("invalid_music_recommendations");
    }

    const response = await api("/api/music/recommendations");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const payload = await response.json() as any;
    expect(payload.personalized).toBe(false);
    expect(payload.forYou).toEqual([]);
    expect(payload.topLiked).toEqual([]);
    expect(payload.discover.map((track: any) => track.id)).toEqual(ids.slice(14).reverse());

    const one = await api("/api/music/recommendations?limit=1");
    expect(one.status).toBe(200);
    expect((await one.json() as any).discover.map((track: any) => track.id)).toEqual([ids[25]]);

    const max = await api("/api/music/recommendations?limit=24");
    expect(max.status).toBe(200);
    expect((await max.json() as any).discover.map((track: any) => track.id))
      .toEqual(ids.slice(2).reverse());
  });

  it("ranks same-artist and same-platform signals, excludes seeds, and strips private fields", async () => {
    const base = 1_700_000_100_000;
    const seedFav = await insertTrack({
      platform: "qishui",
      platformId: "recommend-seed-fav",
      title: "收藏种子",
      artist: "周杰伦",
      scriptId: "recommend-seed-script",
      meta: { url: "https://upstream.example/seed-secret", internalToken: "seed-must-not-leak" },
      updatedAt: base + 100,
    });
    const seedRecent = await insertTrack({
      platform: "kw",
      platformId: "recommend-seed-recent",
      title: "最近种子",
      artist: "林俊杰",
      updatedAt: base + 90,
    });
    const zhouSameNew = await insertTrack({
      platform: "qishui",
      platformId: "recommend-zhou-same-new",
      title: "同歌手同平台较新",
      artist: "周杰伦",
      scriptId: "candidate-private-script",
      meta: { url: "https://upstream.example/candidate-secret", internalToken: "must-not-leak" },
      updatedAt: base + 500,
    });
    const zhouSameOlder = await insertTrack({
      platform: "qishui",
      platformId: "recommend-zhou-same-old",
      title: "同歌手同平台较旧",
      artist: "周杰伦",
      updatedAt: base + 480,
    });
    const linSame = await insertTrack({
      platform: "kw",
      platformId: "recommend-lin-same",
      title: "同歌手同平台林",
      artist: "林俊杰",
      updatedAt: base + 450,
    });
    const zhouOtherPlatform = await insertTrack({
      platform: "netease",
      platformId: "recommend-zhou-other",
      title: "仅同歌手周",
      artist: "周杰伦",
      updatedAt: base + 700,
    });
    const linOtherPlatform = await insertTrack({
      platform: "netease",
      platformId: "recommend-lin-other",
      title: "仅同歌手林",
      artist: "林俊杰",
      updatedAt: base + 650,
    });
    const qishuiOnly = await insertTrack({
      platform: "qishui",
      platformId: "recommend-qishui-only",
      title: "仅同平台汽水",
      artist: "其他歌手",
      updatedAt: base + 900,
    });
    const kwOnly = await insertTrack({
      platform: "kw",
      platformId: "recommend-kw-only",
      title: "仅同平台酷我",
      artist: "其他歌手",
      updatedAt: base + 800,
    });
    const unrelatedA = await insertTrack({
      platform: "other",
      platformId: "recommend-unrelated-a",
      title: "无关新曲 A",
      artist: "无关歌手",
      updatedAt: base + 1000,
    });
    const unrelatedB = await insertTrack({
      platform: "other",
      platformId: "recommend-unrelated-b",
      title: "无关新曲 B",
      artist: "无关歌手",
      updatedAt: base + 950,
    });

    insertAccountItem({
      kind: "musicFav",
      itemId: seedFav,
      payload: { id: seedFav, privatePayload: "payload-secret" },
      stamp: accountStamp(base + 300),
    });
    insertAccountItem({
      kind: "musicRecent",
      itemId: seedRecent,
      payload: { id: seedRecent },
      stamp: accountStamp(base + 290),
    });
    // The same track can appear as both favorite and recent; it is still one seed.
    insertAccountItem({
      kind: "musicRecent",
      itemId: seedFav,
      payload: { id: seedFav },
      stamp: accountStamp(base + 280),
    });

    const response = await api("/api/music/recommendations");
    expect(response.status).toBe(200);
    const payload = await response.json() as any;
    expect(payload.personalized).toBe(true);
    expect(payload.forYou.map((track: any) => track.id)).toEqual([
      zhouSameNew,
      zhouSameOlder,
      linSame,
      zhouOtherPlatform,
      linOtherPlatform,
      qishuiOnly,
      kwOnly,
    ]);
    expect(payload.discover.map((track: any) => track.id)).toEqual([unrelatedA, unrelatedB]);
    expect(payload.forYou.map((track: any) => track.id)).not.toContain(seedFav);
    expect(payload.forYou.map((track: any) => track.id)).not.toContain(seedRecent);

    const combinedIds = [...payload.forYou, ...payload.discover].map((track: any) => track.id);
    expect(new Set(combinedIds).size).toBe(combinedIds.length);
    const publicKeys = [
      "album", "artist", "artwork", "durationMs", "id", "platform", "protocol",
      "qualities", "title", "trackId",
    ];
    for (const track of [...payload.forYou, ...payload.discover]) {
      expect(Object.keys(track).sort()).toEqual(publicKeys);
    }
    expect(payload.topLiked).toHaveLength(1);
    expect(payload.topLiked[0]).toMatchObject({ id: seedFav, likeCount: 1, rank: 1 });
    expect(Object.keys(payload.topLiked[0]).sort()).toEqual([...publicKeys, "likeCount", "rank"].sort());
    const serialized = JSON.stringify(payload);
    for (const forbidden of [
      "scriptId",
      "script_id",
      "meta_json",
      "internalToken",
      "must-not-leak",
      "upstream.example",
      "payload-secret",
      "private-meta",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    const limited = await api("/api/music/recommendations?limit=2");
    expect(limited.status).toBe(200);
    const limitedPayload = await limited.json() as any;
    expect(limitedPayload.forYou.map((track: any) => track.id))
      .toEqual([zhouSameNew, zhouSameOlder]);
    expect(limitedPayload.discover.map((track: any) => track.id))
      .toEqual([unrelatedA, unrelatedB]);
  });

  it("isolates personal signals by user", async () => {
    const base = 1_700_000_200_000;
    const adminSeed = await insertTrack({
      platform: "kw",
      platformId: "recommend-admin-seed",
      title: "管理员种子",
      artist: "仅管理员歌手",
      updatedAt: base + 200,
    });
    const adminCandidate = await insertTrack({
      platform: "qishui",
      platformId: "recommend-admin-candidate",
      title: "管理员候选",
      artist: "仅管理员歌手",
      updatedAt: base + 300,
    });

    const memberBeforeResponse = await api("/api/music/recommendations");
    const memberBefore = await memberBeforeResponse.json() as any;
    expect(memberBefore.personalized).toBe(false);
    expect(memberBefore.forYou).toEqual([]);

    insertAccountItem({
      userId: "admin",
      kind: "musicFav",
      itemId: adminSeed,
      payload: { id: adminSeed },
      stamp: accountStamp(base + 400),
    });

    const memberAfter = await (await api("/api/music/recommendations")).json() as any;
    expect(memberAfter.personalized).toBe(memberBefore.personalized);
    expect(memberAfter.forYou).toEqual(memberBefore.forYou);
    expect(memberAfter.discover).toEqual(memberBefore.discover);
    expect(memberAfter.topLiked.map((track: any) => track.id)).toContain(adminSeed);

    const adminResponse = await api("/api/music/recommendations", { token: ADMIN_TOKEN });
    expect(adminResponse.status).toBe(200);
    const adminPayload = await adminResponse.json() as any;
    expect(adminPayload.personalized).toBe(true);
    expect(adminPayload.forYou.map((track: any) => track.id)).toEqual([adminCandidate]);
    expect(adminPayload.forYou.map((track: any) => track.id)).not.toContain(adminSeed);
  });

  it("aggregates real sitewide favorite counts into stable topLiked ranks without leaking account data", async () => {
    const base = 1_700_000_250_000;
    insertTestUser("listener-2");
    insertTestUser("listener-3");

    const mostLiked = await insertTrack({
      platform: "kw",
      platformId: "top-liked-most",
      title: "全站最多喜欢",
      scriptId: "private-top-script",
      meta: { url: "https://upstream.example/top-secret", token: "top-secret" },
      updatedAt: base + 300,
    });
    const second = await insertTrack({
      platform: "tx",
      platformId: "top-liked-second",
      title: "全站第二喜欢",
      updatedAt: base + 900,
    });
    const tiedA = await insertTrack({
      platform: "wy",
      platformId: "top-liked-tied-a",
      title: "同票曲目 A",
      updatedAt: base + 500,
    });
    const tiedB = await insertTrack({
      platform: "mg",
      platformId: "top-liked-tied-b",
      title: "同票曲目 B",
      updatedAt: base + 500,
    });
    const deletedFavorite = await insertTrack({
      platform: "other",
      platformId: "top-liked-deleted-favorite",
      title: "已取消喜欢",
      updatedAt: base + 700,
    });
    const missingTrack = `mu_${"f".repeat(32)}`;

    for (const userId of ["member", "admin", "listener-2"]) {
      insertAccountItem({
        userId,
        kind: "musicFav",
        itemId: mostLiked,
        payload: { id: mostLiked, privateToken: "payload-must-not-leak" },
        stamp: accountStamp(base + 10),
      });
    }
    for (const userId of ["member", "admin"]) {
      insertAccountItem({
        userId,
        kind: "musicFav",
        itemId: second,
        payload: { id: second },
        stamp: accountStamp(base + 11),
      });
    }
    insertAccountItem({
      userId: "member",
      kind: "musicFav",
      itemId: tiedA,
      payload: { id: tiedA },
      stamp: accountStamp(base + 12),
    });
    insertAccountItem({
      userId: "admin",
      kind: "musicFav",
      itemId: tiedB,
      payload: { id: tiedB },
      stamp: accountStamp(base + 13),
    });

    // Other personal kinds and favorite rows for missing tracks must not become chart rows.
    insertAccountItem({
      userId: "listener-3",
      kind: "musicRecent",
      itemId: tiedA,
      payload: { id: tiedA, privateToken: "recent-must-not-leak" },
      stamp: accountStamp(base + 14),
    });
    for (const userId of ["member", "admin"]) {
      insertAccountItem({
        userId,
        kind: "musicFav",
        itemId: missingTrack,
        payload: { id: missingTrack },
        stamp: accountStamp(base + 15),
      });
    }
    insertAccountItem({
      userId: "member",
      kind: "musicFav",
      itemId: deletedFavorite,
      payload: null,
      stamp: accountStamp(base + 16),
    });
    insertAccountItem({
      userId: "member",
      kind: "musicFav",
      itemId: "not-a-track-id",
      payload: { id: "not-a-track-id" },
      stamp: accountStamp(base + 17),
    });

    const response = await api("/api/music/recommendations?limit=24");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const payload = await response.json() as any;
    const tiedIds = [tiedA, tiedB].sort();
    expect(payload.topLiked.map((track: any) => track.id)).toEqual([
      mostLiked,
      second,
      ...tiedIds,
    ]);
    expect(payload.topLiked.map((track: any) => track.likeCount)).toEqual([3, 2, 1, 1]);
    expect(payload.topLiked.map((track: any) => track.rank)).toEqual([1, 2, 3, 4]);
    expect(payload.topLiked.map((track: any) => track.id)).not.toContain(missingTrack);
    expect(payload.topLiked.map((track: any) => track.id)).not.toContain(deletedFavorite);

    const publicKeys = [
      "album", "artist", "artwork", "durationMs", "id", "likeCount", "platform",
      "protocol", "qualities", "rank", "title", "trackId",
    ].sort();
    for (const track of payload.topLiked) {
      expect(Object.keys(track).sort()).toEqual(publicKeys);
    }
    const serialized = JSON.stringify(payload.topLiked);
    for (const forbidden of [
      "member", "admin", "listener-2", "listener-3", "payload", "privateToken",
      "payload-must-not-leak", "recent-must-not-leak", "script_id", "private-top-script",
      "upstream.example", "top-secret", "like_count",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    const limited = await api("/api/music/recommendations?limit=2");
    const limitedPayload = await limited.json() as any;
    expect(limitedPayload.topLiked.map((track: any) => track.id)).toEqual([mostLiked, second]);
    expect(limitedPayload.topLiked.map((track: any) => track.rank)).toEqual([1, 2]);

    const one = await api("/api/music/recommendations?limit=1");
    const onePayload = await one.json() as any;
    expect(onePayload.topLiked.map((track: any) => track.id)).toEqual([mostLiked]);
  });

  it("skips corrupt payloads and invalid ids while honoring item_id fallback", async () => {
    const base = 1_700_000_300_000;
    const validSeed = await insertTrack({
      platform: "alpha",
      platformId: "recommend-valid-seed",
      title: "有效种子",
      artist: "种子甲",
      updatedAt: base + 100,
    });
    const validCandidate = await insertTrack({
      platform: "beta",
      platformId: "recommend-valid-candidate",
      title: "有效候选",
      artist: "种子甲",
      updatedAt: base + 500,
    });
    const corruptSeed = await insertTrack({
      platform: "corrupt-a",
      platformId: "recommend-corrupt-seed",
      title: "损坏种子",
      artist: "损坏歌手",
      updatedAt: base + 90,
    });
    const corruptCandidate = await insertTrack({
      platform: "corrupt-b",
      platformId: "recommend-corrupt-candidate",
      title: "损坏候选",
      artist: "损坏歌手",
      updatedAt: base + 400,
    });
    const arraySeed = await insertTrack({
      platform: "array-a",
      platformId: "recommend-array-seed",
      title: "数组种子",
      artist: "数组歌手",
      updatedAt: base + 80,
    });
    const arrayCandidate = await insertTrack({
      platform: "array-b",
      platformId: "recommend-array-candidate",
      title: "数组候选",
      artist: "数组歌手",
      updatedAt: base + 390,
    });
    const fallbackSeed = await insertTrack({
      platform: "fallback-a",
      platformId: "recommend-fallback-seed",
      title: "回退种子",
      artist: "回退歌手",
      updatedAt: base + 70,
    });
    const fallbackCandidate = await insertTrack({
      platform: "fallback-b",
      platformId: "recommend-fallback-candidate",
      title: "回退候选",
      artist: "回退歌手",
      updatedAt: base + 300,
    });
    const payloadIdSeed = await insertTrack({
      platform: "payload-a",
      platformId: "recommend-payload-seed",
      title: "载荷种子",
      artist: "载荷歌手",
      updatedAt: base + 60,
    });
    const payloadIdCandidate = await insertTrack({
      platform: "payload-b",
      platformId: "recommend-payload-candidate",
      title: "载荷候选",
      artist: "载荷歌手",
      updatedAt: base + 200,
    });
    const deletedSeed = await insertTrack({
      platform: "deleted-a",
      platformId: "recommend-deleted-seed",
      title: "删除种子",
      artist: "删除歌手",
      updatedAt: base + 50,
    });
    const deletedCandidate = await insertTrack({
      platform: "deleted-b",
      platformId: "recommend-deleted-candidate",
      title: "删除候选",
      artist: "删除歌手",
      updatedAt: base + 250,
    });

    insertAccountItem({
      itemId: validSeed,
      payload: { id: validSeed },
      stamp: accountStamp(base + 20),
    });
    insertAccountItem({
      itemId: corruptSeed,
      payload: "{broken-json",
      stamp: accountStamp(base + 19),
    });
    insertAccountItem({
      kind: "musicRecent",
      itemId: arraySeed,
      payload: "[]",
      stamp: accountStamp(base + 18),
    });
    insertAccountItem({
      itemId: "not-a-track-id",
      payload: { id: "also-not-a-track-id" },
      stamp: accountStamp(base + 17),
    });
    insertAccountItem({
      itemId: fallbackSeed,
      payload: { id: "not-a-track-id" },
      stamp: accountStamp(base + 16),
    });
    insertAccountItem({
      itemId: "invalid-item-id",
      payload: { id: payloadIdSeed },
      stamp: accountStamp(base + 15),
    });
    insertAccountItem({
      kind: "musicRecent",
      itemId: deletedSeed,
      payload: null,
      stamp: accountStamp(base + 14),
    });

    const response = await api("/api/music/recommendations");
    expect(response.status).toBe(200);
    const payload = await response.json() as any;
    expect(payload.personalized).toBe(true);
    expect(payload.forYou.map((track: any) => track.id)).toEqual([
      validCandidate,
      fallbackCandidate,
      payloadIdCandidate,
    ]);
    for (const id of [corruptCandidate, arrayCandidate, deletedCandidate]) {
      expect(payload.forYou.map((track: any) => track.id)).not.toContain(id);
    }
    for (const seed of [validSeed, fallbackSeed, payloadIdSeed]) {
      expect(payload.discover.map((track: any) => track.id)).not.toContain(seed);
    }
  });

  it("reads at most the newest 200 account rows when collecting seeds", async () => {
    const base = 1_700_000_400_000;
    const oldSeed = await insertTrack({
      platform: "cap-seed",
      platformId: "recommend-old-seed",
      title: "窗口外种子",
      artist: "窗口外歌手",
      updatedAt: base + 10,
    });
    const oldCandidate = await insertTrack({
      platform: "cap-candidate",
      platformId: "recommend-old-candidate",
      title: "窗口外候选",
      artist: "窗口外歌手",
      updatedAt: base + 20,
    });
    insertAccountItem({
      itemId: oldSeed,
      payload: { id: oldSeed },
      stamp: accountStamp(base - 1000),
    });
    for (let index = 0; index < 200; index += 1) {
      insertAccountItem({
        itemId: `cap-broken-${index}`,
        payload: "{broken-json",
        stamp: accountStamp(base + index),
      });
    }

    const response = await api("/api/music/recommendations");
    expect(response.status).toBe(200);
    const payload = await response.json() as any;
    expect(payload.personalized).toBe(false);
    expect(payload.forYou).toEqual([]);
    expect(payload.discover.map((track: any) => track.id)).toContain(oldCandidate);
  });

  it("caps valid seeds at 60 and keeps the newest seed order", async () => {
    const base = 1_700_000_500_000;
    const seeds: string[] = [];
    const candidates: string[] = [];
    for (let index = 0; index < 61; index += 1) {
      seeds.push(await insertTrack({
        platform: `cap-seed-platform-${index}`,
        platformId: `cap-seed-${index}`,
        title: `种子 ${index}`,
        artist: `种子歌手 ${index}`,
        updatedAt: base + 1000 + index,
      }));
      candidates.push(await insertTrack({
        platform: `cap-candidate-platform-${index}`,
        platformId: `cap-candidate-${index}`,
        title: `候选 ${index}`,
        artist: `种子歌手 ${index}`,
        updatedAt: base + 2000 + index,
      }));
    }
    for (let index = 0; index < 61; index += 1) {
      insertAccountItem({
        itemId: seeds[index],
        payload: { id: seeds[index] },
        stamp: accountStamp(base + 100_000 - index),
      });
    }

    const response = await api("/api/music/recommendations?limit=24");
    expect(response.status).toBe(200);
    const payload = await response.json() as any;
    expect(payload.personalized).toBe(true);
    const forYouIds = payload.forYou.map((track: any) => track.id);
    expect(forYouIds).toContain(candidates[59]);
    expect(forYouIds).not.toContain(candidates[60]);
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

describe("music entity search", () => {
  it("requires auth and validates the search type", async () => {
    const unauthorized = await api("/api/music/search?q=x&type=album", { token: null });
    expect(unauthorized.status).toBe(401);
    expect((await unauthorized.json() as any).error.code).toBe("unauthorized");

    for (const type of ["album", "artist", "playlist"]) {
      const missing = await api(`/api/music/search?type=${type}`);
      expect(missing.status).toBe(400);
      expect((await missing.json() as any).error.code).toBe("invalid_music_search");
    }

    for (const type of ["video", "sheet", "playlists", "ALBUM%20x", ""]) {
      const invalid = await api(`/api/music/search?q=x&type=${type}`);
      expect(invalid.status).toBe(400);
      expect((await invalid.json() as any).error.code).toBe("invalid_music_search");
    }

    const wrongMethod = await api("/api/music/search?q=x&type=album", {
      method: "POST",
      body: {},
    });
    expect(wrongMethod.status).toBe(405);
    expect(resolverFetch).not.toHaveBeenCalled();
  });

  it("keeps track DTOs for music and returns entity DTOs for album, artist and playlist", async () => {
    const bodies: Array<Record<string, any>> = [];
    mockResolver((url, init) => {
      expect(url.pathname).toBe("/v1/search");
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      bodies.push(body);
      if (body.type === "music") {
        return resolverJson({
          ok: true,
          items: [{
            protocol: "musicfree",
            platform: "qishui",
            scriptId: "song-script",
            platformId: "song-1",
            title: "晴天",
            artist: "周杰伦",
            album: "叶惠美",
            artwork: "https://img.example/song.jpg",
            durationMs: 269000,
            qualities: ["320k"],
            meta: { songId: "song-1", internalToken: "song-secret" },
          }],
          hasMore: false,
        });
      }
      if (body.type === "album") {
        return resolverJson({
          ok: true,
          items: [{
            protocol: "musicfree",
            platform: "qishui",
            entityType: "album",
            scriptId: "album-script",
            platformId: "album-1",
            title: "叶惠美",
            artist: "周杰伦",
            artwork: "https://img.example/album.jpg",
            description: "专辑简介",
            trackCount: 11,
            meta: { albumId: "album-1", secret: "album-meta-secret" },
          }],
          hasMore: false,
        });
      }
      if (body.type === "artist") {
        return resolverJson({
          ok: true,
          items: [{
            protocol: "musicfree",
            platform: "qishui",
            entityType: "artist",
            scriptId: "artist-script",
            platformId: "artist-1",
            title: "周杰伦",
            artist: "周杰伦",
            artwork: "https://img.example/artist.jpg",
            description: "歌手简介",
            trackCount: 42,
            meta: { artistId: "artist-1", upstream: "https://upstream.example/secret-artist" },
          }],
          hasMore: false,
        });
      }
      expect(body.type).toBe("sheet");
      return resolverJson({
        ok: true,
        items: [{
          protocol: "musicfree",
          platform: "qishui",
          entityType: "sheet",
          scriptId: "sheet-script",
          platformId: "sheet-1",
          title: "华语经典",
          artist: "",
          artwork: "https://img.example/sheet.jpg",
          description: "歌单简介",
          songCount: 30,
          meta: { sheetId: "sheet-1", secret: "sheet-meta-secret" },
        }],
        hasMore: false,
      });
    });

    const music = await api("/api/music/search?q=%E6%99%B4%E5%A4%A9&type=music&platform=qishui");
    expect(music.status).toBe(200);
    const musicPayload = await music.json() as any;
    expect(musicPayload.items).toEqual([{
      id: await expectedTrackId("musicfree", "qishui", "song-1"),
      protocol: "musicfree",
      platform: "qishui",
      trackId: "song-1",
      title: "晴天",
      artist: "周杰伦",
      album: "叶惠美",
      artwork: "https://img.example/song.jpg",
      durationMs: 269000,
      qualities: ["320k"],
    }]);
    expect(musicPayload.items[0]).not.toHaveProperty("entityType");
    expect(musicPayload).not.toHaveProperty("total");

    const album = await api("/api/music/search?q=%E5%8F%B6%E6%83%A0%E7%BE%8E&type=album&platform=qishui");
    expect(album.status).toBe(200);
    const albumPayload = await album.json() as any;
    const albumEntityId = await expectedEntityId("album", "musicfree", "qishui", "album-1");
    expect(albumPayload).toEqual({
      items: [{
        id: albumEntityId,
        entityType: "album",
        protocol: "musicfree",
        platform: "qishui",
        trackId: "album-1",
        title: "叶惠美",
        artist: "周杰伦",
        artwork: "https://img.example/album.jpg",
        description: "专辑简介",
        trackCount: 11,
      }],
      hasMore: false,
    });
    expect(JSON.stringify(albumPayload)).not.toContain("album-meta-secret");
    expect(JSON.stringify(albumPayload)).not.toContain("album-script");

    const albumRow = db.prepare(
      `SELECT entity_type, protocol, platform, platform_id, script_id, title, artist,
              artwork, description, track_count, meta_json
       FROM music_entities WHERE id = ?`,
    ).get(albumEntityId) as Record<string, any>;
    expect(albumRow).toMatchObject({
      entity_type: "album",
      protocol: "musicfree",
      platform: "qishui",
      platform_id: "album-1",
      script_id: "album-script",
      title: "叶惠美",
      artist: "周杰伦",
      artwork: "https://img.example/album.jpg",
      description: "专辑简介",
      track_count: 11,
    });
    expect(albumRow.meta_json).toBe(JSON.stringify({
      albumId: "album-1",
      secret: "album-meta-secret",
    }));

    const artist = await api("/api/music/search?q=%E5%91%A8%E6%9D%B0%E4%BC%A6&type=artist&platform=qishui");
    expect(artist.status).toBe(200);
    const artistPayload = await artist.json() as any;
    expect(artistPayload.items[0]).toEqual({
      id: await expectedEntityId("artist", "musicfree", "qishui", "artist-1"),
      entityType: "artist",
      protocol: "musicfree",
      platform: "qishui",
      trackId: "artist-1",
      title: "周杰伦",
      artist: "周杰伦",
      artwork: "https://img.example/artist.jpg",
      description: "歌手简介",
      trackCount: 42,
    });
    expect(JSON.stringify(artistPayload)).not.toContain("scriptId");
    expect(JSON.stringify(artistPayload)).not.toContain("upstream.example");

    const playlist = await api("/api/music/search?q=%E5%8D%8E%E8%AF%AD&type=playlist&platform=qishui");
    expect(playlist.status).toBe(200);
    const playlistPayload = await playlist.json() as any;
    expect(playlistPayload.items[0]).toEqual({
      id: await expectedEntityId("playlist", "musicfree", "qishui", "sheet-1"),
      entityType: "playlist",
      protocol: "musicfree",
      platform: "qishui",
      trackId: "sheet-1",
      title: "华语经典",
      artist: "",
      artwork: "https://img.example/sheet.jpg",
      description: "歌单简介",
      trackCount: 30,
    });
    expect(JSON.stringify(playlistPayload)).not.toContain("sheet-meta-secret");
    expect(bodies.map((body) => body.type)).toEqual(["music", "album", "artist", "sheet"]);
    expect(bodies[1]).toMatchObject({
      protocol: "musicfree",
      platform: "qishui",
      keyword: "叶惠美",
      page: 1,
      type: "album",
    });

    const playlistRow = db.prepare(
      "SELECT entity_type, platform_id, script_id FROM music_entities WHERE platform_id = 'sheet-1'",
    ).get() as Record<string, any>;
    expect(playlistRow).toEqual({
      entity_type: "playlist",
      platform_id: "sheet-1",
      script_id: "sheet-script",
    });
  });

  it("normalizes alternate entity fields, skips invalid entries and dedupes upserts", async () => {
    mockResolver((_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      expect(body).toMatchObject({
        protocol: "musicfree",
        platform: "qishui",
        keyword: "norm",
        page: 1,
        type: "album",
      });
      return resolverJson({
        ok: true,
        hasMore: true,
        total: 9,
        items: [
          {
            protocol: "musicfree",
            platform: "qishui",
            platformId: "norm-1",
            title: "范特西",
            singer: "周杰伦",
            cover: "https://img.example/fantasy.jpg",
            desc: "第二张专辑",
            songCount: "10",
            scriptId: "norm-script",
            meta: { albumId: "norm-1", internalToken: "norm-secret-1" },
          },
          {
            protocol: "musicfree",
            platform: "qishui",
            platformId: "norm-1",
            title: "范特西（重制）",
            author: "周杰伦",
            pic: "https://img.example/fantasy-remaster.jpg",
            intro: "重制版",
            count: 12,
            scriptId: "norm-script",
            meta: { albumId: "norm-1", internalToken: "norm-secret-2" },
          },
          {
            protocol: "musicfree",
            platform: "qishui",
            id: "norm-2",
            name: "八度空间",
            creator: "周杰伦",
            picture: "https://img.example/octave.jpg",
            introduction: "第三张专辑",
            trackCount: 10,
            meta: { albumId: "norm-2" },
          },
          { protocol: "musicfree", platform: "qishui", title: "缺少平台标识" },
          { protocol: "musicfree", platform: "qishui", platformId: "norm-3" },
          "junk",
        ],
      });
    });

    const response = await api("/api/music/search?q=norm&type=album&platform=qishui");
    expect(response.status).toBe(200);
    const payload = await response.json() as any;
    expect(payload.total).toBe(9);
    expect(payload.hasMore).toBe(true);
    expect(payload.items).toHaveLength(2);
    expect(payload.items[0]).toEqual({
      id: await expectedEntityId("album", "musicfree", "qishui", "norm-1"),
      entityType: "album",
      protocol: "musicfree",
      platform: "qishui",
      trackId: "norm-1",
      title: "范特西（重制）",
      artist: "周杰伦",
      artwork: "https://img.example/fantasy-remaster.jpg",
      description: "重制版",
      trackCount: 12,
    });
    expect(payload.items[1]).toEqual({
      id: await expectedEntityId("album", "musicfree", "qishui", "norm-2"),
      entityType: "album",
      protocol: "musicfree",
      platform: "qishui",
      trackId: "norm-2",
      title: "八度空间",
      artist: "周杰伦",
      artwork: "https://img.example/octave.jpg",
      description: "第三张专辑",
      trackCount: 10,
    });
    expect(JSON.stringify(payload)).not.toContain("norm-secret");
    expect(JSON.stringify(payload)).not.toContain("norm-script");

    const rows = db.prepare(
      `SELECT id, entity_type, platform_id, script_id, title, artist, artwork, description,
              track_count, meta_json
       FROM music_entities ORDER BY platform_id`,
    ).all() as Array<Record<string, any>>;
    expect(rows).toHaveLength(2);
    const first = rows.find((row) => row.platform_id === "norm-1")!;
    expect(first).toMatchObject({
      entity_type: "album",
      script_id: "norm-script",
      title: "范特西（重制）",
      artist: "周杰伦",
      artwork: "https://img.example/fantasy-remaster.jpg",
      description: "重制版",
      track_count: 12,
    });
    expect(first.meta_json).toContain("norm-secret-2");
    expect(first.meta_json).not.toContain("norm-secret-1");
    const second = rows.find((row) => row.platform_id === "norm-2")!;
    expect(second).toMatchObject({
      script_id: "",
      title: "八度空间",
      track_count: 10,
    });
  });

  it("caches entity searches for 10 minutes with the type in the cache key", async () => {
    mockResolver((_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      if (body.type === "music") {
        return resolverJson({
          ok: true,
          hasMore: false,
          items: [{
            protocol: body.protocol,
            platform: body.platform,
            scriptId: "music-script",
            platformId: "music-1",
            title: "歌曲",
            meta: { id: "music-1" },
          }],
        });
      }
      return resolverJson({
        ok: true,
        hasMore: false,
        items: [{
          protocol: "musicfree",
          platform: "qishui",
          entityType: body.type,
          scriptId: `${body.type}-script`,
          platformId: `${body.type}-1`,
          title: `${body.type} 标题`,
          meta: { id: `${body.type}-1` },
        }],
      });
    });

    const albumPath = "/api/music/search?q=cache&type=album&platform=qishui";
    const first = await api(albumPath);
    expect(first.status).toBe(200);
    const albumPayload = await first.json() as any;
    const second = await api(albumPath);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(albumPayload);
    expect(resolverFetch).toHaveBeenCalledTimes(1);

    const artistPath = "/api/music/search?q=cache&type=artist&platform=qishui";
    expect((await api(artistPath)).status).toBe(200);
    expect(resolverFetch).toHaveBeenCalledTimes(2);

    const musicPath = "/api/music/search?q=cache&platform=qishui";
    expect((await api(musicPath)).status).toBe(200);
    expect(resolverFetch).toHaveBeenCalledTimes(3);

    expect(cache.puts).toHaveLength(3);
    expect(cache.puts[0]).toContain("type=album");
    expect(cache.puts[1]).toContain("type=artist");
    expect(cache.puts[2]).toContain("type=music");
    expect(cache.puts[0]).not.toBe(cache.puts[1]);

    const cached = cache.entries.get(cache.puts[0])!;
    expect(cached.headers.get("cache-control")).toBe("public, max-age=600");
    const envelope = await cached.clone().json() as { expiresAt: number; payload: any };
    expect(envelope.expiresAt).toBeGreaterThan(Date.now() + 590_000);
    expect(envelope.expiresAt).toBeLessThanOrEqual(Date.now() + 600_000);
    expect(envelope.payload.items[0]).toMatchObject({
      entityType: "album",
      trackId: "album-1",
      title: "album 标题",
    });
  });

  it("maps entity search resolver failures", async () => {
    const path = "/api/music/search?q=err&type=album&platform=qishui&protocol=musicfree";
    const cases: Array<{ reply: Response; status: number; code: string }> = [
      {
        reply: resolverJson({ ok: false, code: "resolver_unavailable" }, 503),
        status: 503,
        code: "music_resolver_unavailable",
      },
      {
        reply: resolverJson({ ok: false, code: "timeout" }, 504),
        status: 504,
        code: "music_resolver_timeout",
      },
      {
        reply: resolverJson({ ok: false, code: "not_supported" }),
        status: 404,
        code: "music_entity_not_supported",
      },
      {
        reply: resolverJson({ ok: false, code: "no_source", message: "没有可用脚本" }, 404),
        status: 404,
        code: "music_entity_not_supported",
      },
      {
        reply: resolverJson({ ok: false, code: "upstream_error", message: "boom" }, 500),
        status: 502,
        code: "music_search_failed",
      },
    ];
    for (const entry of cases) {
      resolverFetch.mockReset();
      mockResolver(() => entry.reply.clone());
      const response = await api(path);
      expect(response.status).toBe(entry.status);
      expect((await response.json() as any).error.code).toBe(entry.code);
      expect(resolverFetch).toHaveBeenCalledTimes(1);
    }
  });
});

describe("music entity detail", () => {
  it("returns entity detail, upserts playable tracks and forwards pagination", async () => {
    const entityCalls: Array<Record<string, any>> = [];
    const resolveCalls: Array<Record<string, any>> = [];
    mockResolver((url, init) => {
      const headers = init.headers as Record<string, string>;
      expect(headers.authorization).toBe("Bearer resolver-token");
      expect(headers["x-mytv-user"]).toBe("member");
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      if (url.pathname === "/v1/search") {
        return resolverJson({
          ok: true,
          hasMore: false,
          items: [{
            protocol: "musicfree",
            platform: "qishui",
            entityType: "album",
            scriptId: "album-script",
            platformId: "album-1",
            title: "叶惠美",
            artist: "周杰伦",
            artwork: "https://img.example/yehuimei.jpg",
            description: "专辑简介",
            trackCount: 11,
            meta: {
              albumId: "album-1",
              name: "叶惠美",
              singer: "周杰伦",
              internalToken: "entity-meta-secret",
            },
          }],
        });
      }
      if (url.pathname === "/v1/entity") {
        entityCalls.push(body);
        if (body.page === 3 || body.page === 10000) {
          return resolverJson({
            ok: true,
            protocol: "musicfree",
            platform: "qishui",
            entityType: "album",
            entityId: "album-1",
            items: [],
            hasMore: false,
          });
        }
        return resolverJson({
          ok: true,
          protocol: "musicfree",
          platform: "qishui",
          entityType: "album",
          entityId: "album-1",
          hasMore: true,
          items: [
            {
              protocol: "musicfree",
              platform: "qishui",
              scriptId: "album-script",
              platformId: "track-1",
              title: "以父之名",
              artist: "周杰伦",
              album: "叶惠美",
              artwork: "https://img.example/t1.jpg",
              durationMs: 342000,
              qualities: ["320k", "128k"],
              meta: {
                songId: "track-1",
                streamUrl: "https://upstream.example/secret-1.mp3",
                internalToken: "track-meta-secret",
              },
            },
            {
              protocol: "musicfree",
              platform: "qishui",
              scriptId: "album-script",
              platformId: "track-2",
              title: "晴天",
              artist: "周杰伦",
              album: "叶惠美",
              artwork: "https://img.example/t2.jpg",
              durationMs: 269000,
              qualities: ["320k"],
              meta: { songId: "track-2", internalToken: "track-meta-secret-2" },
            },
            { protocol: "musicfree", platform: "qishui", title: "无 id 曲目" },
            {
              protocol: "musicfree",
              platform: "qishui",
              scriptId: "album-script",
              platformId: "track-2",
              title: "晴天",
              artist: "周杰伦",
              album: "叶惠美",
              artwork: "https://img.example/t2.jpg",
              durationMs: 269000,
              qualities: ["320k"],
              meta: { songId: "track-2", internalToken: "track-meta-secret-2" },
            },
          ],
        });
      }
      if (url.pathname === "/v1/resolve") {
        resolveCalls.push(body);
        return resolverJson({
          ok: true,
          protocol: "musicfree",
          platform: "qishui",
          scriptId: "album-script",
          quality: "320k",
          url: "https://cdn.example.test/audio/yifuzhiming.mp3",
          kind: "progressive",
          headers: { "user-agent": "MusicAgent/1.0" },
        });
      }
      throw new Error(`unexpected resolver path ${url.pathname}`);
    });

    const search = await api(
      "/api/music/search?q=%E5%8F%B6%E6%83%A0%E7%BE%8E&type=album&platform=qishui",
    );
    expect(search.status).toBe(200);
    const entityId = (await search.json() as any).items[0].id as string;
    expect(entityId).toBe(await expectedEntityId("album", "musicfree", "qishui", "album-1"));

    const detail = await api(`/api/music/entity/${entityId}?page=2`);
    expect(detail.status).toBe(200);
    const payload = await detail.json() as any;
    expect(entityCalls).toEqual([{
      protocol: "musicfree",
      platform: "qishui",
      entityType: "album",
      entityId: "album-1",
      scriptId: "album-script",
      page: 2,
      musicInfo: {
        albumId: "album-1",
        name: "叶惠美",
        singer: "周杰伦",
        internalToken: "entity-meta-secret",
      },
    }]);
    expect(payload).toEqual({
      entity: {
        id: entityId,
        entityType: "album",
        protocol: "musicfree",
        platform: "qishui",
        trackId: "album-1",
        title: "叶惠美",
        artist: "周杰伦",
        artwork: "https://img.example/yehuimei.jpg",
        description: "专辑简介",
        trackCount: 11,
      },
      tracks: [
        {
          id: await expectedTrackId("musicfree", "qishui", "track-1"),
          protocol: "musicfree",
          platform: "qishui",
          trackId: "track-1",
          title: "以父之名",
          artist: "周杰伦",
          album: "叶惠美",
          artwork: "https://img.example/t1.jpg",
          durationMs: 342000,
          qualities: ["320k", "128k"],
        },
        {
          id: await expectedTrackId("musicfree", "qishui", "track-2"),
          protocol: "musicfree",
          platform: "qishui",
          trackId: "track-2",
          title: "晴天",
          artist: "周杰伦",
          album: "叶惠美",
          artwork: "https://img.example/t2.jpg",
          durationMs: 269000,
          qualities: ["320k"],
        },
      ],
      hasMore: true,
    });
    const serialized = JSON.stringify(payload);
    for (const secret of [
      "entity-meta-secret",
      "track-meta-secret",
      "album-script",
      "scriptId",
      "upstream.example",
      "streamUrl",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain('"meta"');

    // Detail tracks are persisted server-side and can be fetched + played.
    const trackId = payload.tracks[0].id as string;
    const stored = db.prepare(
      `SELECT script_id, title, artist, album, artwork, duration_ms, qualities_json, meta_json
       FROM music_tracks WHERE id = ?`,
    ).get(trackId) as Record<string, any>;
    expect(stored).toMatchObject({
      script_id: "album-script",
      title: "以父之名",
      artist: "周杰伦",
      album: "叶惠美",
      artwork: "https://img.example/t1.jpg",
      duration_ms: 342000,
      qualities_json: '["320k","128k"]',
    });
    expect(stored.meta_json).toContain("track-meta-secret");
    expect(stored.meta_json).toContain("upstream.example");

    const track = await api(`/api/music/track/${trackId}`);
    expect(track.status).toBe(200);
    expect((await track.json() as any).track).toEqual(payload.tracks[0]);

    const play = await api("/api/play", {
      body: { audioType: "music", itemId: trackId, streamId: "auto" },
    });
    expect(play.status).toBe(200);
    const issued = await play.json() as any;
    expect(issued).toMatchObject({
      streamId: "320k",
      lineCount: 1,
      kind: "progressive",
      url: expect.stringMatching(/^\/p\//),
    });
    expect(resolveCalls).toHaveLength(1);
    expect(resolveCalls[0]).toMatchObject({
      protocol: "musicfree",
      platform: "qishui",
      scriptId: "album-script",
      musicInfo: expect.objectContaining({
        songId: "track-1",
        internalToken: "track-meta-secret",
      }),
    });
    expect(JSON.stringify(issued)).not.toContain("cdn.example.test");
    expect(JSON.stringify(issued)).not.toContain("track-meta-secret");

    // Pagination is forwarded to the resolver and bounded to 1..10000.
    const pageThree = await api(`/api/music/entity/${entityId}?page=3`);
    expect(pageThree.status).toBe(200);
    expect(await pageThree.json()).toEqual({
      entity: payload.entity,
      tracks: [],
      hasMore: false,
    });
    expect(entityCalls[1].page).toBe(3);

    for (const badPage of ["0", "10001", "-1", "abc", "1.5"]) {
      const bad = await api(`/api/music/entity/${entityId}?page=${badPage}`);
      expect(bad.status).toBe(400);
      expect((await bad.json() as any).error.code).toBe("invalid_music_entity_page");
    }
    expect(entityCalls).toHaveLength(2);

    const maxPage = await api(`/api/music/entity/${entityId}?page=10000`);
    expect(maxPage.status).toBe(200);
    expect(entityCalls[2].page).toBe(10000);
  });

  it("maps playlist detail to sheet and omits empty scriptId", async () => {
    const playlistId = await insertEntity({
      entityType: "playlist",
      platform: "qishui",
      platformId: "sheet-1",
      title: "华语经典",
      artist: "",
      description: "歌单简介",
      trackCount: 30,
      scriptId: "sheet-script",
      meta: { sheetId: "sheet-1", source: "qishui" },
    });
    const artistId = await insertEntity({
      entityType: "artist",
      platform: "qishui",
      platformId: "artist-1",
      title: "周杰伦",
      scriptId: "",
      meta: { artistId: "artist-1" },
    });

    const calls: Array<Record<string, any>> = [];
    mockResolver((url, init) => {
      expect(url.pathname).toBe("/v1/entity");
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      calls.push(body);
      if (body.entityId === "sheet-1") {
        return resolverJson({
          ok: true,
          protocol: "musicfree",
          platform: "qishui",
          entityType: "sheet",
          entityId: "sheet-1",
          hasMore: false,
          items: [{
            protocol: "musicfree",
            platform: "qishui",
            scriptId: "sheet-script",
            platformId: "sheet-track-1",
            title: "吻别",
            artist: "张学友",
            album: "吻别",
            artwork: "https://img.example/wenbie.jpg",
            durationMs: 275000,
            qualities: ["320k"],
            meta: { songId: "sheet-track-1" },
          }],
        });
      }
      return resolverJson({
        ok: true,
        protocol: "musicfree",
        platform: "qishui",
        entityType: "artist",
        entityId: "artist-1",
        items: [],
        hasMore: false,
      });
    });

    const playlist = await api(`/api/music/entity/${playlistId}`);
    expect(playlist.status).toBe(200);
    expect(calls[0]).toEqual({
      protocol: "musicfree",
      platform: "qishui",
      entityType: "sheet",
      entityId: "sheet-1",
      scriptId: "sheet-script",
      page: 1,
      musicInfo: { sheetId: "sheet-1", source: "qishui" },
    });
    const playlistPayload = await playlist.json() as any;
    expect(playlistPayload.entity).toMatchObject({
      id: playlistId,
      entityType: "playlist",
      trackId: "sheet-1",
      trackCount: 30,
    });
    expect(playlistPayload.tracks).toHaveLength(1);
    expect(playlistPayload.tracks[0]).toMatchObject({
      trackId: "sheet-track-1",
      title: "吻别",
      artist: "张学友",
    });
    expect(playlistPayload.hasMore).toBe(false);

    const artist = await api(`/api/music/entity/${artistId}?page=1`);
    expect(artist.status).toBe(200);
    expect(calls[1]).toEqual({
      protocol: "musicfree",
      platform: "qishui",
      entityType: "artist",
      entityId: "artist-1",
      page: 1,
      musicInfo: { artistId: "artist-1" },
    });
    expect(calls[1]).not.toHaveProperty("scriptId");
  });

  it("upserts existing entities in place across searches", async () => {
    let version = 0;
    mockResolver(() => {
      version += 1;
      return resolverJson({
        ok: true,
        hasMore: false,
        items: [{
          protocol: "musicfree",
          platform: "qishui",
          entityType: "album",
          scriptId: version === 1 ? "old-script" : "new-script",
          platformId: "upsert-1",
          title: version === 1 ? "旧标题" : "新标题",
          artist: version === 1 ? "旧歌手" : "新歌手",
          artwork: version === 1 ? "" : "https://img.example/new.jpg",
          description: version === 1 ? "旧简介" : "新简介",
          trackCount: version === 1 ? 5 : 8,
          meta: version === 1
            ? { albumId: "upsert-1", token: "old-meta" }
            : { albumId: "upsert-1", token: "new-meta" },
        }],
      });
    });

    const first = await api("/api/music/search?q=upsert&type=album&platform=qishui&limit=20");
    expect(first.status).toBe(200);
    const firstPayload = await first.json() as any;
    const id = firstPayload.items[0].id as string;
    expect(id).toBe(await expectedEntityId("album", "musicfree", "qishui", "upsert-1"));

    const second = await api("/api/music/search?q=upsert&type=album&platform=qishui&limit=5");
    expect(second.status).toBe(200);
    const secondPayload = await second.json() as any;
    expect(secondPayload.items[0]).toMatchObject({
      id,
      title: "新标题",
      artist: "新歌手",
      artwork: "https://img.example/new.jpg",
      description: "新简介",
      trackCount: 8,
    });

    const rows = db.prepare(
      "SELECT id, script_id, title, artist, track_count, meta_json FROM music_entities",
    ).all() as Array<Record<string, any>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id,
      script_id: "new-script",
      title: "新标题",
      artist: "新歌手",
      track_count: 8,
    });
    expect(rows[0].meta_json).toContain("new-meta");
    expect(rows[0].meta_json).not.toContain("old-meta");
  });

  it("falls back to LX_RESOLVER_URL for /entity without a service binding", async () => {
    const entityId = await insertEntity({
      entityType: "album",
      platform: "kw",
      platformId: "url-album",
      title: "URL 专辑",
      meta: { albumId: "url-album" },
    });
    const globalFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://resolver.example/api/entity");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer url-token");
      const body = JSON.parse(String(init?.body)) as Record<string, any>;
      expect(body).toMatchObject({
        protocol: "musicfree",
        platform: "kw",
        entityType: "album",
        entityId: "url-album",
        page: 1,
      });
      return resolverJson({ ok: true, items: [], hasMore: false });
    });
    vi.stubGlobal("fetch", globalFetch);
    delete env.LX_RESOLVER;
    env.LX_RESOLVER_URL = "https://resolver.example/api/";
    env.LX_RESOLVER_TOKEN = "url-token";

    const response = await api(`/api/music/entity/${entityId}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      entity: {
        id: entityId,
        entityType: "album",
        protocol: "musicfree",
        platform: "kw",
        trackId: "url-album",
        title: "URL 专辑",
        artist: "周杰伦",
        artwork: "https://img.example/entity.jpg",
        description: "实体简介",
        trackCount: 10,
      },
      tracks: [],
      hasMore: false,
    });
    expect(globalFetch).toHaveBeenCalledTimes(1);
  });

  it("validates ids and maps missing, unsupported and resolver errors", async () => {
    const entityId = await insertEntity({
      entityType: "album",
      platform: "qishui",
      platformId: "album-err",
      title: "错误专辑",
      meta: { albumId: "album-err" },
    });

    const unauthorized = await api(`/api/music/entity/${entityId}`, { token: null });
    expect(unauthorized.status).toBe(401);
    expect(resolverFetch).not.toHaveBeenCalled();

    const invalidIds = [
      "not-an-id",
      "me_not_a_valid_id",
      `mu_${"0".repeat(32)}`,
      `me_${"A".repeat(32)}`,
      `me_${"0".repeat(31)}`,
    ];
    for (const invalidId of invalidIds) {
      const response = await api(`/api/music/entity/${invalidId}`);
      expect(response.status).toBe(404);
      expect((await response.json() as any).error.code).toBe("music_entity_not_found");
    }

    const missingId = `me_${"0".repeat(32)}`;
    const missing = await api(`/api/music/entity/${missingId}`);
    expect(missing.status).toBe(404);
    expect((await missing.json() as any).error.code).toBe("music_entity_not_found");
    expect(resolverFetch).not.toHaveBeenCalled();

    const wrongMethod = await api(`/api/music/entity/${entityId}`, {
      method: "POST",
      body: {},
    });
    expect(wrongMethod.status).toBe(405);

    const cases: Array<{ reply: Response; status: number; code: string }> = [
      {
        reply: resolverJson({ ok: false, code: "not_supported" }),
        status: 404,
        code: "music_entity_not_supported",
      },
      {
        reply: resolverJson({ ok: false, code: "no_source", message: "没有可用脚本" }, 404),
        status: 404,
        code: "music_entity_not_found",
      },
      {
        reply: resolverJson({ ok: false, code: "resolver_unavailable", message: "繁忙" }, 503),
        status: 503,
        code: "music_resolver_unavailable",
      },
      {
        reply: resolverJson({ ok: false, code: "timeout", message: "超时" }, 504),
        status: 504,
        code: "music_resolver_timeout",
      },
      {
        reply: new Response("gateway timeout", { status: 504 }),
        status: 504,
        code: "music_resolver_timeout",
      },
      {
        reply: resolverJson({ ok: false, code: "upstream_error", message: "爆炸" }, 502),
        status: 502,
        code: "music_entity_failed",
      },
      {
        reply: resolverJson({ ok: false, code: "internal_error", message: "未知" }, 500),
        status: 502,
        code: "music_entity_failed",
      },
    ];
    for (const entry of cases) {
      resolverFetch.mockReset();
      mockResolver(() => entry.reply.clone());
      const response = await api(`/api/music/entity/${entityId}`);
      expect(response.status).toBe(entry.status);
      expect((await response.json() as any).error.code).toBe(entry.code);
      expect(resolverFetch).toHaveBeenCalledTimes(1);
    }
  });
});

describe("migrations/0016_music_entities.sql", () => {
  it("is idempotent and enforces entity constraints", () => {
    expect(() => db.exec(readFileSync("migrations/0016_music_entities.sql", "utf8")))
      .not.toThrow();

    const now = Date.now();
    const insert = db.prepare(
      `INSERT INTO music_entities
         (id, entity_type, protocol, platform, platform_id, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(`me_${"a".repeat(32)}`, "album", "musicfree", "qishui", "dup-1", "专辑", now, now);
    expect(() => insert.run(
      `me_${"b".repeat(32)}`, "album", "musicfree", "qishui", "dup-1", "重复唯一键", now, now,
    )).toThrow();
    expect(() => insert.run(
      `me_${"c".repeat(32)}`, "track", "musicfree", "qishui", "bad-type", "非法类型", now, now,
    )).toThrow();
    expect(() => insert.run(
      `me_${"d".repeat(32)}`, "album", "musicfree", "qishui", "empty-title", "", now, now,
    )).toThrow();
    expect(() => insert.run(
      `me_${"e".repeat(32)}`, "album", "unknown", "qishui", "bad-protocol", "非法协议", now, now,
    )).toThrow();

    const indexes = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'music_entities'",
    ).all() as Array<{ name: string }>;
    const names = indexes.map((row) => row.name);
    expect(names).toContain("idx_music_entities_type_updated");
    expect(names).toContain("idx_music_entities_platform");
    expect(names).toContain("idx_music_entities_updated");
  });
});

describe("migrations/0017_music_audio_info.sql", () => {
  it("is idempotent, enforces audio-info constraints and cascades on track deletion", async () => {
    expect(() => db.exec(readFileSync("migrations/0017_music_audio_info.sql", "utf8")))
      .not.toThrow();

    const columns = db.prepare("PRAGMA table_info(music_audio_info)").all() as Array<{ name: string }>;
    const names = columns.map((column) => column.name);
    for (const name of [
      "track_id",
      "quality",
      "kind",
      "mime",
      "codec",
      "bitrate_kbps",
      "sample_rate_hz",
      "bit_depth",
      "channels",
      "file_size_bytes",
      "duration_ms",
      "probe_source",
      "probed_at",
      "expires_at",
    ]) {
      expect(names).toContain(name);
    }
    for (const name of ["url", "headers", "script_id", "music_info"]) {
      expect(names).not.toContain(name);
    }

    const indexes = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'music_audio_info'",
    ).all() as Array<{ name: string }>;
    expect(indexes.map((row) => row.name)).toContain("idx_music_audio_info_expires_at");

    const trackId = await insertTrack({
      protocol: "musicfree",
      platform: "qishui",
      platformId: "migration-audio-1",
      title: "迁移测试",
    });
    const now = Date.now();
    db.prepare(
      "INSERT INTO music_audio_info (track_id, quality) VALUES (?, ?)",
    ).run(trackId, "defaults");
    const defaults = db.prepare(
      "SELECT * FROM music_audio_info WHERE track_id = ? AND quality = 'defaults'",
    ).get(trackId) as Record<string, any>;
    expect(defaults).toMatchObject({
      track_id: trackId,
      quality: "defaults",
      kind: "progressive",
      mime: "application/octet-stream",
      codec: "",
      bitrate_kbps: null,
      sample_rate_hz: null,
      bit_depth: null,
      channels: null,
      file_size_bytes: null,
      duration_ms: null,
      probe_source: "",
      probed_at: 0,
      expires_at: 0,
    });

    const insert = db.prepare(
      `INSERT INTO music_audio_info
         (track_id, quality, kind, mime, codec, bitrate_kbps, sample_rate_hz, bit_depth,
          channels, file_size_bytes, duration_ms, probe_source, probed_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const validValues = [
      trackId,
      "auto",
      "progressive",
      "audio/mpeg",
      "mp3",
      320,
      44100,
      16,
      2,
      123456,
      269000,
      "mp3",
      now,
      now + MUSIC_AUDIO_INFO_CACHE_TTL_MS,
    ];
    insert.run(...(validValues as never[]));
    expect(() => insert.run(...(validValues as never[]))).toThrow();
    expect(() => insert.run(
      ...([
        trackId,
        "",
        "progressive",
        "audio/mpeg",
        "mp3",
        320,
        44100,
        16,
        2,
        123456,
        269000,
        "mp3",
        now,
        now + 1000,
      ] as never[]),
    )).toThrow();
    expect(() => insert.run(
      ...([
        trackId,
        "bad-kind",
        "stream",
        "audio/mpeg",
        "mp3",
        320,
        44100,
        16,
        2,
        123456,
        269000,
        "mp3",
        now,
        now + 1000,
      ] as never[]),
    )).toThrow();
    expect(() => insert.run(
      ...([
        trackId,
        "bad-bitrate",
        "progressive",
        "audio/mpeg",
        "mp3",
        0,
        44100,
        16,
        2,
        123456,
        269000,
        "mp3",
        now,
        now + 1000,
      ] as never[]),
    )).toThrow();
    expect(() => insert.run(
      ...([
        trackId,
        "bad-file-size",
        "progressive",
        "audio/mpeg",
        "mp3",
        320,
        44100,
        16,
        2,
        -1,
        269000,
        "mp3",
        now,
        now + 1000,
      ] as never[]),
    )).toThrow();
    expect(() => insert.run(
      ...([
        trackId,
        "bad-duration",
        "progressive",
        "audio/mpeg",
        "mp3",
        320,
        44100,
        16,
        2,
        123456,
        0,
        "mp3",
        now,
        now + 1000,
      ] as never[]),
    )).toThrow();
    expect(() => insert.run(
      ...([
        trackId,
        "bad-expiry",
        "progressive",
        "audio/mpeg",
        "mp3",
        320,
        44100,
        16,
        2,
        123456,
        269000,
        "mp3",
        now,
        -1,
      ] as never[]),
    )).toThrow();
    expect(() => insert.run(
      ...([
        trackId,
        "bad-mime",
        "progressive",
        "x".repeat(101),
        "mp3",
        320,
        44100,
        16,
        2,
        123456,
        269000,
        "mp3",
        now,
        now + 1000,
      ] as never[]),
    )).toThrow();
    expect(() => insert.run(
      ...([
        trackId,
        "bad-codec",
        "progressive",
        "audio/mpeg",
        "x".repeat(129),
        320,
        44100,
        16,
        2,
        123456,
        269000,
        "mp3",
        now,
        now + 1000,
      ] as never[]),
    )).toThrow();
    expect(() => insert.run(
      ...([
        trackId,
        "bad-source",
        "progressive",
        "audio/mpeg",
        "mp3",
        320,
        44100,
        16,
        2,
        123456,
        269000,
        "x".repeat(65),
        now,
        now + 1000,
      ] as never[]),
    )).toThrow();
    expect(() => db.prepare(
      `INSERT INTO music_audio_info
         (track_id, quality, kind, mime, codec, probed_at, expires_at)
       VALUES (?, 'nul-mime', 'progressive', 'audio/' || char(0) || 'mpeg', '', ?, ?)`,
    ).run(trackId, now, now + 1)).toThrow();

    db.prepare("DELETE FROM music_tracks WHERE id = ?").run(trackId);
    expect(db.prepare(
      "SELECT COUNT(*) AS c FROM music_audio_info WHERE track_id = ?",
    ).get(trackId)).toEqual({ c: 0 });
  });
});

describe("music discovery bridge integration and daily snapshots", () => {
  const discoveryCacheKey = (platform: string) => `v1:platform=${platform}`;

  function makeChartMeta(platform: string, platformId: string, title: string, groupTitle = "热门榜") {
    return {
      protocol: "musicfree",
      platform,
      scriptId: `secret-${platform}-script`,
      platformId,
      groupTitle,
      title,
      description: "每日更新",
      artwork: `https://img.example/${platformId}.jpg`,
      trackCount: 50,
      meta: { id: platformId, title, secret: "private-chart-meta" },
    };
  }

  function publicChartsPayload(platform = "tx", title = "旧榜") {
    return {
      platforms: [{
        platform,
        groups: [{
          title: "热门榜",
          charts: [{
            id: `mc_${"a".repeat(32)}`,
            protocol: "musicfree",
            platform,
            groupTitle: "热门榜",
            title,
            description: "旧快照",
            artwork: "https://img.example/old.jpg",
            trackCount: 20,
          }],
        }],
      }],
      failures: [],
    };
  }

  function seedDiscoveryCacheRow(input: {
    kind: "charts" | "recommend-tags" | "hot-search";
    platform: string;
    payload: unknown | null;
    schemaVersion?: number;
    fetchedAt?: number;
    expiresAt: number;
    leaseUntil?: number;
    lastStatus?: string;
    lastErrorCode?: string;
  }): void {
    const now = Date.now();
    const payloadJson = input.payload === null
      ? ""
      : JSON.stringify({ schemaVersion: input.schemaVersion ?? 1, ...(input.payload as Record<string, unknown>) });
    db.prepare(
      `INSERT INTO music_discovery_cache
         (kind, platform, cache_key, payload_json, fetched_at, expires_at, lease_until,
          last_status, last_error_code, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(kind, platform, cache_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         fetched_at = excluded.fetched_at,
         expires_at = excluded.expires_at,
         lease_until = excluded.lease_until,
         last_status = excluded.last_status,
         last_error_code = excluded.last_error_code,
         updated_at = excluded.updated_at`,
    ).run(
      input.kind,
      input.platform,
      discoveryCacheKey(input.platform),
      payloadJson,
      input.fetchedAt ?? now,
      input.expiresAt,
      input.leaseUntil ?? 0,
      input.lastStatus ?? "ready",
      input.lastErrorCode ?? "",
      now,
    );
  }

  function readDiscoveryCacheRow(kind: string, platform: string): Record<string, any> {
    return db.prepare(
      `SELECT * FROM music_discovery_cache
       WHERE kind = ? AND platform = ? AND cache_key = ?`,
    ).get(kind, platform, discoveryCacheKey(platform)) as Record<string, any>;
  }

  async function yieldRealEventLoop(): Promise<void> {
    // Allow native async work to finish under CI contention without advancing the fake lease clock.
    await new Promise<void>((resolve) => realTimeout(resolve, 2));
  }

  async function waitForFakeTimer(): Promise<void> {
    for (let i = 0; i < 80 && vi.getTimerCount() === 0; i += 1) {
      await yieldRealEventLoop();
    }
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  }

  async function seedMusicChart(input: {
    platform?: string;
    platformId?: string;
    title?: string;
    meta?: Record<string, unknown>;
  } = {}): Promise<string> {
    const platform = input.platform ?? "tx";
    const platformId = input.platformId ?? "chart-1";
    const title = input.title ?? "飙升榜";
    const id = await expectedChartId("musicfree", platform, platformId);
    const now = Date.now();
    db.prepare(
      `INSERT INTO music_charts
         (id, protocol, platform, platform_id, script_id, group_title, group_order, chart_order,
          title, description, artwork, track_count, meta_json, created_at, updated_at)
       VALUES (?, 'musicfree', ?, ?, 'secret-chart-script', '热门榜', 0, 0, ?, '每日更新',
               'https://img.example/chart.jpg', 50, ?, ?, ?)`,
    ).run(
      id,
      platform,
      platformId,
      title,
      JSON.stringify(input.meta ?? { id: platformId, title, secret: "private-chart-meta" }),
      now,
      now,
    );
    return id;
  }

  it("authenticates all discovery endpoints and validates platform, refresh, tag and page parameters", async () => {
    const chartId = `mc_${"a".repeat(32)}`;
    for (const path of [
      "/api/music/charts",
      `/api/music/charts/${chartId}`,
      "/api/music/recommend-tags",
      "/api/music/recommend-sheets?platform=tx&tagId=hot",
      "/api/music/hot-search",
    ]) {
      const response = await api(path, { token: null });
      expect(response.status).toBe(401);
    }

    for (const path of [
      `/api/music/charts?platform=${"x".repeat(65)}`,
      "/api/music/charts?platform=tx%00",
      "/api/music/charts?refresh=yes",
      "/api/music/recommend-tags?platform=bad%20name",
      "/api/music/recommend-sheets?platform=tx",
      "/api/music/recommend-sheets?platform=tx&tagId=hot&page=0",
      "/api/music/recommend-sheets?platform=tx&tagId=hot&page=10001",
      "/api/music/recommend-sheets?platform=tx&tagId=hot&page=abc",
      "/api/music/recommend-sheets?tagId=hot",
    ]) {
      const response = await api(path);
      expect(response.status).toBe(400);
      expect((await response.json() as any).error.code).toBe("invalid_music_discovery_query");
    }
    expect(resolverFetch).not.toHaveBeenCalled();

    mockResolver(() => resolverJson({ ok: true, items: [], hasMore: false }));
    const boundary = await api("/api/music/recommend-sheets?platform=tx&tagTitle=%E6%96%B0%E6%AD%8C&page=10000");
    expect(boundary.status).toBe(200);
    expect(await boundary.json()).toEqual({ items: [], hasMore: false });
    const call = resolverFetch.mock.calls[0];
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
      protocol: "musicfree",
      platform: "tx",
      tag: { title: "新歌" },
      page: 10000,
    });
  });

  it("aggregates and filters charts, persists server-only chart meta, and strips private fields", async () => {
    const requests: Array<Record<string, any>> = [];
    mockResolver((url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      requests.push(body);
      if (url.pathname !== "/v1/top-lists") return resolverJson({ ok: false, code: "not_found" }, 404);
      const platform = body.platform;
      const platforms = platform
        ? [{ platform, groups: [{ title: "热门榜", charts: [makeChartMeta(platform, "chart-1", "飙升榜")] }] }]
        : [
          { platform: "tx", groups: [{ title: "热门榜", charts: [makeChartMeta("tx", "chart-tx", "QQ热歌榜")] }] },
          { platform: "kw", groups: [{ title: "分类榜", charts: [makeChartMeta("kw", "chart-kw", "酷我飙升榜", "分类榜")] }] },
        ];
      return resolverJson({
        ok: true,
        platforms,
        failures: platform ? [] : [{ platform: "bad", code: "upstream_unreachable" }],
      });
    });

    const aggregate = await api("/api/music/charts");
    expect(aggregate.status).toBe(200);
    const aggregateBody = await aggregate.json() as any;
    expect(aggregateBody.platforms.map((item: any) => item.platform)).toEqual(["tx", "kw"]);
    expect(aggregateBody.failures).toEqual([{ platform: "bad", code: "upstream_unreachable" }]);
    expect(requests[0]).toEqual({ protocol: "musicfree" });
    expect(requests[0]).not.toHaveProperty("platform");

    const single = await api("/api/music/charts?platform=TX");
    expect(single.status).toBe(200);
    expect(requests[1]).toEqual({ protocol: "musicfree", platform: "tx" });
    const singleBody = await single.json() as any;
    expect(singleBody.platforms).toHaveLength(1);
    expect(singleBody.platforms[0].platform).toBe("tx");
    expect(singleBody.failures).toEqual([]);
    const publicChart = singleBody.platforms[0].groups[0].charts[0];
    expect(publicChart.id).toBe(await expectedChartId("musicfree", "tx", "chart-1"));
    expect(Object.keys(publicChart).sort()).toEqual([
      "artwork", "description", "groupTitle", "id", "platform", "protocol", "title", "trackCount",
    ]);
    const publicText = JSON.stringify(singleBody);
    expect(publicText).not.toContain("secret-tx-script");
    expect(publicText).not.toContain("private-chart-meta");
    expect(publicText).not.toContain("platformId");
    expect(publicText).not.toContain("scriptId");

    const stored = db.prepare(
      "SELECT * FROM music_charts WHERE protocol = 'musicfree' AND platform = 'tx' AND platform_id = 'chart-1'",
    ).get() as Record<string, any>;
    expect(stored).toMatchObject({
      id: publicChart.id,
      script_id: "secret-tx-script",
      group_title: "热门榜",
      title: "飙升榜",
      track_count: 50,
    });
    expect(JSON.parse(stored.meta_json)).toMatchObject({ id: "chart-1", secret: "private-chart-meta" });

    const snapshot = readDiscoveryCacheRow("charts", "tx");
    expect(snapshot).toMatchObject({ last_status: "ready", lease_until: 0 });
    expect(JSON.parse(snapshot.payload_json).schemaVersion).toBe(1);
    expect(snapshot.payload_json).not.toContain("private-chart-meta");
    expect(snapshot.payload_json).not.toContain("secret-tx-script");
    expect(snapshot.payload_json).not.toContain("platformId");
  });

  it("rejects corrupt or wrong-version D1 snapshots and refetches instead of serving private or stale structure", async () => {
    const wrongVersion = publicChartsPayload("tx", "错误版本快照");
    seedDiscoveryCacheRow({
      kind: "charts",
      platform: "tx",
      payload: wrongVersion,
      schemaVersion: 2,
      expiresAt: Date.now() + 60_000,
      lastStatus: "ready",
    });
    const badStructure = publicChartsPayload("kw", "坏结构快照");
    (badStructure.platforms[0].groups[0].charts[0] as any).meta = { token: "snapshot-secret" };
    (badStructure.platforms[0].groups[0].charts[0] as any).scriptId = "snapshot-script";
    seedDiscoveryCacheRow({
      kind: "charts",
      platform: "kw",
      payload: badStructure,
      schemaVersion: 1,
      expiresAt: Date.now() + 60_000,
      lastStatus: "ready",
    });

    let call = 0;
    mockResolver((url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      call += 1;
      return resolverJson({
        ok: true,
        platforms: [{
          platform: body.platform,
          groups: [{ title: "热门榜", charts: [makeChartMeta(body.platform, `fresh-${call}`, `新快照-${call}`)] }],
        }],
        failures: [],
      });
    });

    const tx = await api("/api/music/charts?platform=tx");
    expect(tx.status).toBe(200);
    expect((await tx.json() as any).platforms[0].groups[0].charts[0].title).toBe("新快照-1");
    const kw = await api("/api/music/charts?platform=kw");
    expect(kw.status).toBe(200);
    const kwBody = await kw.json() as any;
    expect(kwBody.platforms[0].groups[0].charts[0].title).toBe("新快照-2");
    expect(JSON.stringify(kwBody)).not.toContain("snapshot-secret");
    expect(JSON.stringify(kwBody)).not.toContain("snapshot-script");
    expect(resolverFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readDiscoveryCacheRow("charts", "tx").payload_json).schemaVersion).toBe(1);
    expect(readDiscoveryCacheRow("charts", "kw").payload_json).not.toContain("snapshot-secret");
  });

  it("serves charts, recommend tags and hot search from D1 daily snapshots and refreshes after Shanghai midnight", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T15:00:00.000Z")); // 23:00 Asia/Shanghai
    db.prepare("UPDATE sessions SET created_at = ?, expires_at = ?")
      .run(Date.now() - 1000, Date.now() + 600_000);
    const counters = { charts: 0, tags: 0, hot: 0 };
    mockResolver((url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      if (url.pathname === "/v1/top-lists") {
        counters.charts += 1;
        const platform = body.platform || "tx";
        return resolverJson({
          ok: true,
          platforms: [{
            platform,
            groups: [{ title: "热门榜", charts: [makeChartMeta(platform, `chart-${counters.charts}`, `榜单-${counters.charts}`)] }],
          }],
          failures: [],
        });
      }
      if (url.pathname === "/v1/recommend-tags") {
        counters.tags += 1;
        return resolverJson({
          ok: true,
          platforms: [{
            platform: "tx",
            groups: [{ title: "风格", tags: [{ id: "pop", title: `标签-${counters.tags}`, pinned: false }] }],
          }],
          failures: [],
        });
      }
      if (url.pathname === "/v1/hot-search") {
        counters.hot += 1;
        return resolverJson({
          ok: true,
          platforms: [{ platform: "tx", words: [`热词-${counters.hot}`] }],
          failures: [],
        });
      }
      return resolverJson({ ok: false, code: "not_found" }, 404);
    });

    const firstCharts = await api("/api/music/charts?platform=tx");
    const firstTags = await api("/api/music/recommend-tags?platform=tx");
    const firstHot = await api("/api/music/hot-search?platform=tx");
    expect(firstCharts.status).toBe(200);
    expect(firstTags.status).toBe(200);
    expect(firstHot.status).toBe(200);
    expect(counters).toEqual({ charts: 1, tags: 1, hot: 1 });
    expect((await firstCharts.json() as any).stale).toBeUndefined();

    const sameDayCharts = await api("/api/music/charts?platform=tx");
    const sameDayTags = await api("/api/music/recommend-tags?platform=tx");
    const sameDayHot = await api("/api/music/hot-search?platform=tx");
    expect(sameDayCharts.status).toBe(200);
    expect(sameDayTags.status).toBe(200);
    expect(sameDayHot.status).toBe(200);
    expect(counters).toEqual({ charts: 1, tags: 1, hot: 1 });

    const firstMidnight = Date.parse("2026-12-26T16:00:00.000Z");
    for (const [kind, payload] of [
      ["charts", await sameDayCharts.json()],
      ["recommend-tags", await sameDayTags.json()],
      ["hot-search", await sameDayHot.json()],
    ] as const) {
      expect((payload as any).stale).toBeUndefined();
      expect(readDiscoveryCacheRow(kind, "tx").expires_at).toBe(firstMidnight);
    }

    vi.setSystemTime(new Date("2026-12-26T16:00:01.000Z")); // 00:00:01 Asia/Shanghai next day
    db.prepare("UPDATE sessions SET created_at = ?, expires_at = ?")
      .run(Date.now() - 1000, Date.now() + 600_000);
    const nextCharts = await api("/api/music/charts?platform=tx");
    const nextTags = await api("/api/music/recommend-tags?platform=tx");
    const nextHot = await api("/api/music/hot-search?platform=tx");
    expect(nextCharts.status).toBe(200);
    expect(nextTags.status).toBe(200);
    expect(nextHot.status).toBe(200);
    expect(counters).toEqual({ charts: 2, tags: 2, hot: 2 });
    expect((await nextCharts.json() as any).platforms[0].groups[0].charts[0].title).toBe("榜单-2");
    expect((await nextTags.json() as any).platforms[0].groups[0].tags[0].title).toBe("标签-2");
    expect((await nextHot.json() as any).platforms[0].words).toEqual(["热词-2"]);
    const secondMidnight = Date.parse("2026-12-27T16:00:00.000Z");
    expect(readDiscoveryCacheRow("charts", "tx").expires_at).toBe(secondMidnight);
  });

  it("returns sanitized recommend tags and hot search DTOs with failures and single-source isolation", async () => {
    mockResolver((url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      if (url.pathname === "/v1/recommend-tags") {
        if (body.platform === "bad") {
          return resolverJson({
            ok: true,
            platforms: [],
            failures: [{ platform: "bad", code: "upstream_unreachable" }],
          });
        }
        return resolverJson({
          ok: true,
          platforms: [{
            platform: body.platform || "tx",
            scriptId: "private-tag-script",
            groups: [{
              title: "风格",
              scriptId: "private-group-script",
              tags: [{ id: "pop", title: "流行", pinned: true, platformId: "private-tag-id", meta: { token: "tag-secret" } }],
            }],
          }],
          failures: [{ platform: "kw", code: "timeout" }],
        });
      }
      if (url.pathname === "/v1/hot-search") {
        return resolverJson({
          ok: true,
          platforms: [{
            platform: body.platform || "tx",
            scriptId: "private-hot-script",
            words: ["周杰伦", "周杰伦", "陈奕迅"],
          }],
          failures: [{ platform: "bad", code: "upstream_unreachable" }],
        });
      }
      return resolverJson({ ok: false, code: "not_found" }, 404);
    });

    const tags = await api("/api/music/recommend-tags");
    expect(tags.status).toBe(200);
    const tagsBody = await tags.json() as any;
    expect(tagsBody.platforms[0].groups[0].tags[0]).toEqual({ id: "pop", title: "流行", pinned: true });
    expect(tagsBody.failures).toEqual([{ platform: "kw", code: "timeout" }]);
    expect(JSON.stringify(tagsBody)).not.toContain("private-tag");
    expect(JSON.stringify(tagsBody)).not.toContain("tag-secret");
    const tagsSnapshot = readDiscoveryCacheRow("recommend-tags", "all");
    expect(tagsSnapshot.payload_json).not.toContain("private-tag-script");
    expect(tagsSnapshot.payload_json).not.toContain("tag-secret");

    resolverFetch.mockClear();
    const tagsAgain = await api("/api/music/recommend-tags");
    expect(tagsAgain.status).toBe(200);
    expect(resolverFetch).not.toHaveBeenCalled();

    const tagsSingle = await api("/api/music/recommend-tags?platform=tx");
    expect(tagsSingle.status).toBe(200);
    expect((await tagsSingle.json() as any).platforms[0].platform).toBe("tx");
    expect(resolverFetch).toHaveBeenCalledTimes(1);

    resolverFetch.mockClear();
    const hot = await api("/api/music/hot-search");
    expect(hot.status).toBe(200);
    const hotBody = await hot.json() as any;
    expect(hotBody.platforms[0]).toEqual({ platform: "tx", words: ["周杰伦", "陈奕迅"] });
    expect(hotBody.failures).toEqual([{ platform: "bad", code: "upstream_unreachable" }]);
    expect(JSON.stringify(hotBody)).not.toContain("private-hot-script");
    expect(readDiscoveryCacheRow("hot-search", "all").payload_json).not.toContain("private-hot-script");

    const hotSingle = await api("/api/music/hot-search?platform=kw");
    expect(hotSingle.status).toBe(200);
    const hotSingleBody = await hotSingle.json() as any;
    expect(hotSingleBody.platforms[0].platform).toBe("kw");
    expect(resolverFetch).toHaveBeenCalledTimes(2);

    resolverFetch.mockClear();
    const failed = await api("/api/music/recommend-tags?platform=bad");
    expect(failed.status).toBe(200);
    expect(await failed.json()).toEqual({
      platforms: [],
      failures: [{ platform: "bad", code: "upstream_unreachable" }],
    });
    const failedRow = readDiscoveryCacheRow("recommend-tags", "bad");
    expect(failedRow.payload_json).toBe("");
    expect(failedRow.last_status).toBe("retry");
    expect(failedRow.last_error_code).toBe("upstream_unreachable");
    expect(failedRow.expires_at).toBeGreaterThan(Date.now() + 4 * 60 * 1000);
    expect(failedRow.expires_at).toBeLessThan(Date.now() + 6 * 60 * 1000);
    expect(resolverFetch).toHaveBeenCalledTimes(1);

    const backoff = await api("/api/music/recommend-tags?platform=bad");
    expect(backoff.status).toBe(503);
    expect((await backoff.json() as any).error.code).toBe("music_discovery_retry_later");
    expect(resolverFetch).toHaveBeenCalledTimes(1);
  });

  it("returns stale snapshots immediately while an expired lease is held and honors refresh=1 without breaking the lease", async () => {
    const payload = publicChartsPayload("tx", "旧快照榜");
    seedDiscoveryCacheRow({
      kind: "charts",
      platform: "tx",
      payload,
      fetchedAt: 1000,
      expiresAt: Date.now() - 1000,
      leaseUntil: Date.now() + 10_000,
      lastStatus: "ready",
    });
    mockResolver(() => {
      throw new Error("resolver must not be called while lease is held");
    });

    const stale = await api("/api/music/charts?platform=tx");
    expect(stale.status).toBe(200);
    const staleBody = await stale.json() as any;
    expect(staleBody.stale).toBe(true);
    expect(staleBody.platforms[0].groups[0].charts[0].title).toBe("旧快照榜");
    expect(resolverFetch).not.toHaveBeenCalled();

    seedDiscoveryCacheRow({
      kind: "charts",
      platform: "tx",
      payload,
      fetchedAt: 1000,
      expiresAt: Date.now() + 60_000,
      leaseUntil: Date.now() + 10_000,
      lastStatus: "ready",
    });
    const forced = await api("/api/music/charts?platform=tx&refresh=1");
    expect(forced.status).toBe(200);
    expect((await forced.json() as any).stale).toBe(true);
    expect(resolverFetch).not.toHaveBeenCalled();

    seedDiscoveryCacheRow({
      kind: "charts",
      platform: "tx",
      payload,
      fetchedAt: 1000,
      expiresAt: Date.now() + 60_000,
      leaseUntil: 0,
      lastStatus: "ready",
    });
    resolverFetch.mockReset();
    mockResolver(() => resolverJson({
      ok: true,
      platforms: [{
        platform: "tx",
        groups: [{ title: "热门榜", charts: [makeChartMeta("tx", "chart-forced", "强制刷新榜")] }],
      }],
      failures: [],
    }));
    const refreshed = await api("/api/music/charts?platform=tx&refresh=1");
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json() as any).platforms[0].groups[0].charts[0].title).toBe("强制刷新榜");
    expect(resolverFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps discovery wait and lease budgets above QQ cold-refresh latency and the bridge timeout", () => {
    expect(MUSIC_DISCOVERY_WAIT_MS).toBeGreaterThanOrEqual(6_000);
    expect(MUSIC_DISCOVERY_LEASE_MS).toBeGreaterThan(20_000);
    expect(MUSIC_DISCOVERY_LEASE_MS).toBeGreaterThan(MUSIC_DISCOVERY_WAIT_MS);
  });

  it("lets a concurrent no-cache request wait through a 2.5s cold refresh and read the same snapshot", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let releaseUpstream: ((response: Response) => void) | null = null;
    mockResolver(() => new Promise<Response>((resolve) => {
      releaseUpstream = resolve;
    }));

    const firstPromise = api("/api/music/charts?platform=tx");
    for (let i = 0; i < 80 && releaseUpstream === null; i += 1) await yieldRealEventLoop();
    expect(resolverFetch).toHaveBeenCalledTimes(1);
    expect(releaseUpstream).not.toBeNull();

    const secondPromise = api("/api/music/charts?platform=tx");
    await waitForFakeTimer();
    await vi.advanceTimersByTimeAsync(2_500);

    releaseUpstream!(resolverJson({
      ok: true,
      platforms: [{
        platform: "tx",
        groups: [{ title: "热门榜", charts: [makeChartMeta("tx", "chart-qq-slow", "QQ 冷启动榜")] }],
      }],
      failures: [],
    }));
    const both = Promise.all([firstPromise, secondPromise]);
    let settled = false;
    void both.then(() => { settled = true; }, () => { settled = true; });
    for (let i = 0; i < 20 && !settled; i += 1) {
      await yieldRealEventLoop();
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(settled).toBe(true);
    const [first, second] = await both;
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(resolverFetch).toHaveBeenCalledTimes(1);
    expect((await first.json() as any).platforms[0].groups[0].charts[0].title).toBe("QQ 冷启动榜");
    expect((await second.json() as any).platforms[0].groups[0].charts[0].title).toBe("QQ 冷启动榜");
  });

  it("single-flights an expired snapshot refresh and lets a concurrent no-cache request wait then read the new snapshot", async () => {
    let releaseUpstream: ((response: Response) => void) | null = null;
    mockResolver(() => new Promise<Response>((resolve) => {
      releaseUpstream = resolve;
    }));

    const firstPromise = api("/api/music/charts?platform=tx");
    for (let i = 0; i < 50 && resolverFetch.mock.calls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(resolverFetch).toHaveBeenCalledTimes(1);

    const secondPromise = api("/api/music/charts?platform=tx");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(releaseUpstream).not.toBeNull();
    releaseUpstream!(resolverJson({
      ok: true,
      platforms: [{
        platform: "tx",
        groups: [{ title: "热门榜", charts: [makeChartMeta("tx", "chart-singleflight", "单飞榜")] }],
      }],
      failures: [],
    }));

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(resolverFetch).toHaveBeenCalledTimes(1);
    expect((await first.json() as any).platforms[0].groups[0].charts[0].title).toBe("单飞榜");
    expect((await second.json() as any).platforms[0].groups[0].charts[0].title).toBe("单飞榜");
  });

  it("returns music_discovery_refreshing after waiting for a no-cache lease that does not complete", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const now = Date.now();
    seedDiscoveryCacheRow({
      kind: "charts",
      platform: "tx",
      payload: null,
      expiresAt: 0,
      leaseUntil: now + 10_000,
      lastStatus: "refreshing",
    });
    mockResolver(() => {
      throw new Error("resolver must not be called");
    });

    const pending = api("/api/music/charts?platform=tx");
    await waitForFakeTimer();
    let settled = false;
    const tracked = pending.then((response) => {
      settled = true;
      return response;
    });
    for (let i = 0; i < 40 && !settled; i += 1) {
      await yieldRealEventLoop();
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(settled).toBe(true);
    const response = await tracked;
    expect(response.status).toBe(503);
    expect((await response.json() as any).error.code).toBe("music_discovery_refreshing");
    expect(resolverFetch).not.toHaveBeenCalled();
  });

  it("recovers a cold snapshot when a previous lease expired after an interrupted request", async () => {
    seedDiscoveryCacheRow({
      kind: "charts",
      platform: "tx",
      payload: null,
      expiresAt: 0,
      leaseUntil: Date.now() - 1_000,
      lastStatus: "refreshing",
    });
    mockResolver(() => resolverJson({
      ok: true,
      platforms: [{
        platform: "tx",
        groups: [{ title: "热门榜", charts: [makeChartMeta("tx", "chart-lease-recovered", "租约恢复榜")] }],
      }],
      failures: [],
    }));

    const response = await api("/api/music/charts?platform=tx");
    expect(response.status).toBe(200);
    expect((await response.json() as any).platforms[0].groups[0].charts[0].title).toBe("租约恢复榜");
    expect(resolverFetch).toHaveBeenCalledTimes(1);
    expect(readDiscoveryCacheRow("charts", "tx").last_status).toBe("ready");
  });

  it("keeps the old snapshot and applies a five-minute retry backoff when refresh fails", async () => {
    const payload = publicChartsPayload("tx", "可用旧榜");
    seedDiscoveryCacheRow({
      kind: "charts",
      platform: "tx",
      payload,
      fetchedAt: 1234,
      expiresAt: Date.now() - 1000,
      lastStatus: "ready",
    });
    const oldRow = readDiscoveryCacheRow("charts", "tx");
    mockResolver(() => resolverJson({ ok: false, code: "upstream_unreachable" }, 502));

    const failed = await api("/api/music/charts?platform=tx");
    expect(failed.status).toBe(200);
    expect(await failed.json()).toMatchObject({
      stale: true,
      platforms: [{ platform: "tx", groups: [{ title: "热门榜" }] }],
    });
    expect(resolverFetch).toHaveBeenCalledTimes(1);

    const row = readDiscoveryCacheRow("charts", "tx");
    expect(row.payload_json).toBe(oldRow.payload_json);
    expect(row.fetched_at).toBe(1234);
    expect(row.last_status).toBe("retry");
    expect(row.lease_until).toBe(0);
    expect(row.last_error_code).toBe("music_charts_failed");
    expect(row.expires_at).toBeGreaterThan(Date.now() + 4 * 60 * 1000);
    expect(row.expires_at).toBeLessThan(Date.now() + 6 * 60 * 1000);

    resolverFetch.mockClear();
    const duringBackoff = await api("/api/music/charts?platform=tx");
    expect(duringBackoff.status).toBe(200);
    expect((await duringBackoff.json() as any).stale).toBe(true);
    expect(resolverFetch).not.toHaveBeenCalled();

    resolverFetch.mockReset();
    mockResolver(() => resolverJson({
      ok: true,
      platforms: [{
        platform: "tx",
        groups: [{ title: "热门榜", charts: [makeChartMeta("tx", "chart-refreshed", "刷新后榜首")] }],
      }],
      failures: [],
    }));
    const forced = await api("/api/music/charts?platform=tx&refresh=1");
    expect(forced.status).toBe(200);
    expect((await forced.json() as any).platforms[0].groups[0].charts[0].title).toBe("刷新后榜首");
    expect(resolverFetch).toHaveBeenCalledTimes(1);
    expect(readDiscoveryCacheRow("charts", "tx").last_status).toBe("ready");
  });

  it("maps missing charts and non-mc ids to 404, malformed resolver output to 502, and unavailable resolver to 503", async () => {
    for (const path of [
      "/api/music/charts/not-a-chart",
      `/api/music/charts/mc_${"b".repeat(32)}`,
    ]) {
      const response = await api(path);
      expect(response.status).toBe(404);
      expect((await response.json() as any).error.code).toBe("music_chart_not_found");
    }
    expect(resolverFetch).not.toHaveBeenCalled();

    mockResolver(() => resolverJson({ ok: true }));
    const malformed = await api("/api/music/charts?platform=kw");
    expect(malformed.status).toBe(502);
    expect((await malformed.json() as any).error.code).toBe("music_charts_failed");
    const retryBackoff = await api("/api/music/charts?platform=kw");
    expect(retryBackoff.status).toBe(503);

    delete env.LX_RESOLVER;
    delete env.LX_RESOLVER_TOKEN;
    delete env.LX_RESOLVER_URL;
    const unavailable = await api("/api/music/hot-search?platform=tx");
    expect(unavailable.status).toBe(503);
    expect((await unavailable.json() as any).error.code).toBe("music_resolver_unavailable");
  });

  it("caches chart detail for 30 minutes with a schema-versioned key, upserts playable tracks, and deletes corrupt/expired cache entries", async () => {
    const chartId = await seedMusicChart({
      meta: { id: "chart-1", title: "飙升榜", secret: "private-chart-meta" },
    });
    const trackPlatformId = "song-1";
    const trackId = await expectedTrackId("musicfree", "tx", trackPlatformId);
    const makeDetailReply = (title = "歌曲一") => resolverJson({
      ok: true,
      hasMore: true,
      truncated: false,
      items: [{
        protocol: "musicfree",
        platform: "tx",
        scriptId: "secret-track-script",
        platformId: trackPlatformId,
        title,
        artist: "歌手甲",
        album: "专辑甲",
        artwork: "https://img.example/song.jpg",
        durationMs: 201000,
        qualities: ["320k", "flac"],
        meta: { songId: trackPlatformId, secret: "private-track-meta", token: "track-token" },
      }],
    });
    mockResolver((url, init) => {
      expect(url.pathname).toBe("/v1/top-list-detail");
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      expect(body).toMatchObject({
        protocol: "musicfree",
        platform: "tx",
        scriptId: "secret-chart-script",
        musicInfo: { id: "chart-1", title: "飙升榜", secret: "private-chart-meta" },
      });
      return makeDetailReply();
    });

    const response = await api(`/api/music/charts/${chartId}`);
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.chart.id).toBe(chartId);
    expect(Object.keys(body.chart).sort()).toEqual([
      "artwork", "description", "groupTitle", "id", "platform", "protocol", "title", "trackCount",
    ]);
    expect(body.hasMore).toBe(true);
    expect(body.truncated).toBe(false);
    expect(body.tracks[0]).toEqual({
      id: trackId,
      protocol: "musicfree",
      platform: "tx",
      trackId: trackPlatformId,
      title: "歌曲一",
      artist: "歌手甲",
      album: "专辑甲",
      artwork: "https://img.example/song.jpg",
      durationMs: 201000,
      qualities: ["320k", "flac"],
    });
    const responseText = JSON.stringify(body);
    expect(responseText).not.toContain("private-chart-meta");
    expect(responseText).not.toContain("private-track-meta");
    expect(responseText).not.toContain("secret-chart-script");
    expect(responseText).not.toContain("platformId");
    expect(responseText).not.toContain("scriptId");

    const trackRow = db.prepare("SELECT * FROM music_tracks WHERE id = ?").get(trackId) as Record<string, any>;
    expect(trackRow.script_id).toBe("secret-track-script");
    expect(JSON.parse(trackRow.meta_json)).toMatchObject({ songId: "song-1", secret: "private-track-meta" });

    expect(cache.puts).toHaveLength(1);
    const cacheKey = cache.puts[0];
    expect(cacheKey).toBe(`https://mytv.test/__mytv_internal/music/discovery/v1/chart/${chartId}`);
    expect(cacheKey).not.toContain("member");
    expect(cacheKey).not.toContain("session");
    const envelope = await cache.entries.get(cacheKey)!.clone().json() as any;
    expect(envelope.version).toBe(1);
    expect(envelope.expiresAt).toBeGreaterThan(Date.now() + 29 * 60 * 1000);
    expect(envelope.expiresAt).toBeLessThan(Date.now() + 31 * 60 * 1000);

    resolverFetch.mockClear();
    const cached = await api(`/api/music/charts/${chartId}`);
    expect(cached.status).toBe(200);
    expect((await cached.json() as any).tracks[0].title).toBe("歌曲一");
    expect(resolverFetch).not.toHaveBeenCalled();

    cache.entries.set(cacheKey, new Response(JSON.stringify({
      version: 1,
      expiresAt: Date.now() + 60_000,
      payload: { ...body, tracks: "corrupt", scriptId: "bad-private" },
    }), { headers: { "content-type": "application/json" } }));
    resolverFetch.mockReset();
    mockResolver(() => makeDetailReply("坏缓存修复"));
    const repaired = await api(`/api/music/charts/${chartId}`);
    expect(repaired.status).toBe(200);
    expect((await repaired.json() as any).tracks[0].title).toBe("坏缓存修复");
    expect(resolverFetch).toHaveBeenCalledTimes(1);
    expect(cache.puts).toHaveLength(2);

    const expiredEnvelope = await cache.entries.get(cacheKey)!.clone().json() as any;
    expiredEnvelope.expiresAt = Date.now() - 1;
    cache.entries.set(cacheKey, new Response(JSON.stringify(expiredEnvelope), {
      headers: { "content-type": "application/json" },
    }));
    resolverFetch.mockReset();
    mockResolver(() => makeDetailReply("过期重取"));
    const refreshed = await api(`/api/music/charts/${chartId}`);
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json() as any).tracks[0].title).toBe("过期重取");
    expect(resolverFetch).toHaveBeenCalledTimes(1);

    resolverFetch.mockReset();
    mockResolver(() => makeDetailReply());
    const forced = await api(`/api/music/charts/${chartId}?refresh=1`);
    expect(forced.status).toBe(200);
    expect(resolverFetch).toHaveBeenCalledTimes(1);
  });

  it("reuses playlist entities for recommend sheets, caches with public keys, and keeps entity detail on /api/music/entity/:id", async () => {
    const sheetId = await expectedEntityId("playlist", "musicfree", "tx", "sheet-1");
    mockResolver((url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      if (url.pathname === "/v1/recommend-sheets") {
        return resolverJson({
          ok: true,
          hasMore: true,
          items: [{
            protocol: "musicfree",
            platform: "tx",
            entityType: "sheet",
            scriptId: "secret-sheet-script",
            platformId: "sheet-1",
            title: "推荐歌单",
            artist: "编辑",
            artwork: "https://img.example/sheet.jpg",
            description: "歌单简介",
            trackCount: 21,
            meta: { id: "sheet-1", secret: "private-sheet-meta", token: "sheet-token" },
          }],
        });
      }
      if (url.pathname === "/v1/entity") {
        expect(body).toMatchObject({
          protocol: "musicfree",
          platform: "tx",
          entityType: "sheet",
          entityId: "sheet-1",
          scriptId: "secret-sheet-script",
          page: 1,
          musicInfo: { id: "sheet-1", secret: "private-sheet-meta" },
        });
        return resolverJson({ ok: true, items: [], hasMore: false });
      }
      return resolverJson({ ok: false, code: "not_found" }, 404);
    });

    const response = await api("/api/music/recommend-sheets?platform=tx&tagId=hot&tagTitle=%E7%83%AD%E9%97%A8&page=2");
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.hasMore).toBe(true);
    expect(body.items[0]).toEqual({
      id: sheetId,
      entityType: "playlist",
      protocol: "musicfree",
      platform: "tx",
      trackId: "sheet-1",
      title: "推荐歌单",
      artist: "编辑",
      artwork: "https://img.example/sheet.jpg",
      description: "歌单简介",
      trackCount: 21,
    });
    expect(JSON.stringify(body)).not.toContain("secret-sheet-script");
    expect(JSON.stringify(body)).not.toContain("private-sheet-meta");
    expect(JSON.stringify(body)).not.toContain("platformId");

    const entityRow = db.prepare("SELECT * FROM music_entities WHERE id = ?").get(sheetId) as Record<string, any>;
    expect(entityRow).toMatchObject({
      entity_type: "playlist",
      protocol: "musicfree",
      platform: "tx",
      platform_id: "sheet-1",
      script_id: "secret-sheet-script",
      title: "推荐歌单",
      track_count: 21,
    });
    expect(JSON.parse(entityRow.meta_json)).toMatchObject({ id: "sheet-1", secret: "private-sheet-meta" });

    expect(cache.puts).toHaveLength(1);
    const cacheKey = cache.puts[0];
    expect(cacheKey).toBe(
      "https://mytv.test/__mytv_internal/music/discovery/v1/recommend-sheets?platform=tx&tagId=hot&tagTitle=%E7%83%AD%E9%97%A8&page=2",
    );
    expect(cacheKey).not.toContain("member");
    expect(cacheKey).not.toContain("session");
    const envelope = await cache.entries.get(cacheKey)!.clone().json() as any;
    expect(envelope.version).toBe(1);
    expect(envelope.expiresAt).toBeGreaterThan(Date.now() + 29 * 60 * 1000);
    expect(envelope.expiresAt).toBeLessThan(Date.now() + 31 * 60 * 1000);

    resolverFetch.mockClear();
    const cached = await api("/api/music/recommend-sheets?platform=tx&tagId=hot&tagTitle=%E7%83%AD%E9%97%A8&page=2");
    expect(cached.status).toBe(200);
    expect(resolverFetch).not.toHaveBeenCalled();

    cache.entries.set(cacheKey, new Response(JSON.stringify({
      version: 0,
      expiresAt: Date.now() + 60_000,
      payload: body,
    }), { headers: { "content-type": "application/json" } }));
    resolverFetch.mockReset();
    mockResolver(() => resolverJson({ ok: true, hasMore: false, items: [] }));
    const repaired = await api("/api/music/recommend-sheets?platform=tx&tagId=hot&tagTitle=%E7%83%AD%E9%97%A8&page=2");
    expect(repaired.status).toBe(200);
    expect(await repaired.json()).toEqual({ items: [], hasMore: false });
    expect(resolverFetch).toHaveBeenCalledTimes(1);
    expect(cache.puts).toHaveLength(2);

    resolverFetch.mockReset();
    mockResolver((url, init) => {
      if (url.pathname === "/v1/entity") return resolverJson({ ok: true, items: [], hasMore: false });
      return resolverJson({ ok: true, hasMore: false, items: [] });
    });
    const detail = await api(`/api/music/entity/${sheetId}`);
    expect(detail.status).toBe(200);
    expect((await detail.json() as any).entity).toMatchObject({
      id: sheetId,
      entityType: "playlist",
      title: "推荐歌单",
    });
    const detailCall = resolverFetch.mock.calls[0];
    expect(JSON.parse(String((detailCall[1] as RequestInit).body))).toMatchObject({
      entityType: "sheet",
      entityId: "sheet-1",
    });
  });
});

describe("migrations/0018_music_discovery.sql", () => {
  it("is idempotent and enforces chart and discovery-cache constraints and indexes", () => {
    expect(() => db.exec(readFileSync("migrations/0018_music_discovery.sql", "utf8")))
      .not.toThrow();

    const chartColumns = db.prepare("PRAGMA table_info(music_charts)").all() as Array<{ name: string }>;
    expect(chartColumns.map((column) => column.name)).toEqual(expect.arrayContaining([
      "id", "protocol", "platform", "platform_id", "script_id", "group_title", "group_order",
      "chart_order", "title", "description", "artwork", "track_count", "meta_json",
      "created_at", "updated_at",
    ]));
    const cacheColumns = db.prepare("PRAGMA table_info(music_discovery_cache)").all() as Array<{ name: string }>;
    expect(cacheColumns.map((column) => column.name)).toEqual(expect.arrayContaining([
      "kind", "platform", "cache_key", "payload_json", "fetched_at", "expires_at",
      "lease_until", "last_status", "last_error_code", "updated_at",
    ]));

    const now = Date.now();
    const insertChart = db.prepare(
      `INSERT INTO music_charts
         (id, protocol, platform, platform_id, script_id, group_title, group_order, chart_order,
          title, description, artwork, track_count, meta_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertChart.run(
      `mc_${"a".repeat(32)}`, "musicfree", "tx", "chart-1", "script-1", "热门榜", 0, 0,
      "飙升榜", "每日更新", "https://img.example/chart.jpg", 50, '{"id":"chart-1"}', now, now,
    );
    expect(() => insertChart.run(
      `mc_${"b".repeat(32)}`, "musicfree", "tx", "chart-1", "script-1", "重复", 0, 1,
      "重复榜单", "", "", 0, "{}", now, now,
    )).toThrow();
    expect(() => insertChart.run(
      `mc_${"c".repeat(32)}`, "unknown", "tx", "chart-2", "", "", 0, 0,
      "非法协议", "", "", 0, "{}", now, now,
    )).toThrow();
    expect(() => insertChart.run(
      `mc_${"d".repeat(32)}`, "musicfree", "tx", "chart-3", "", "", -1, 0,
      "非法顺序", "", "", 0, "{}", now, now,
    )).toThrow();
    expect(() => insertChart.run(
      `mc_${"e".repeat(32)}`, "musicfree", "tx", "chart-4", "", "", 0, 0,
      "", "", "", -1, "{}", now, now,
    )).toThrow();
    expect(() => insertChart.run(
      `mc_${"f".repeat(32)}`, "musicfree", "tx", "chart-5", "", "", 0, 0,
      "非法元数据", "", "", 0, "", now, now,
    )).toThrow();

    const insertCache = db.prepare(
      `INSERT INTO music_discovery_cache
         (kind, platform, cache_key, payload_json, fetched_at, expires_at, lease_until,
          last_status, last_error_code, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertCache.run("charts", "tx", "v1:platform=tx", "", 0, 0, 0, "ready", "", now);
    const defaults = db.prepare(
      "SELECT * FROM music_discovery_cache WHERE kind = 'charts' AND platform = 'tx' AND cache_key = 'v1:platform=tx'",
    ).get() as Record<string, any>;
    expect(defaults).toMatchObject({ payload_json: "", fetched_at: 0, expires_at: 0, lease_until: 0, last_status: "ready", last_error_code: "" });
    expect(() => insertCache.run("charts", "tx", "v1:platform=tx", "", 0, 0, 0, "ready", "", now)).toThrow();
    expect(() => insertCache.run("unknown", "tx", "v1:platform=tx", "", 0, 0, 0, "ready", "", now)).toThrow();
    expect(() => insertCache.run("charts", "tx", "negative-expiry", "", 0, -1, 0, "ready", "", now)).toThrow();
    expect(() => insertCache.run("charts", "tx", "bad-status", "", 0, 0, 0, "", "", now)).toThrow();

    const chartIndexes = (db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'music_charts'",
    ).all() as Array<{ name: string }>).map((row) => row.name);
    expect(chartIndexes).toEqual(expect.arrayContaining([
      "idx_music_charts_platform_order", "idx_music_charts_updated",
    ]));
    const cacheIndexes = (db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'music_discovery_cache'",
    ).all() as Array<{ name: string }>).map((row) => row.name);
    expect(cacheIndexes).toEqual(expect.arrayContaining([
      "idx_music_discovery_cache_expires", "idx_music_discovery_cache_lease",
    ]));
  });
});
