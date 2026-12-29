import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { ensureBuiltinRadio } from "../../src/worker/lib/radio-builtin";
import { getRadioCatalog } from "../../src/worker/lib/radio-store";
import { verifyPlaybackToken } from "../../src/worker/lib/token";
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
  constructor(private readonly database: DatabaseSync) {}

  prepare(sql: string): SqliteStatement {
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

const MEMBER_TOKEN = "music-play-member-token";
const MEMBER_CSRF = "music-play-member-csrf";

let db: DatabaseSync;
let env: Env;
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
  meta?: Record<string, unknown>;
}): Promise<string> {
  const protocol = input.protocol ?? "lx";
  const id = await expectedTrackId(protocol, input.platform, input.platformId);
  const now = Date.now();
  db.prepare(
    `INSERT INTO music_tracks
       (id, protocol, platform, platform_id, script_id, title, artist, album, album_id,
        artwork, duration_ms, qualities_json, meta_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'script-1', ?, '周杰伦', '叶惠美', 'album-1', '', 269000,
             '["auto","320k"]', ?, ?, ?)`,
  ).run(
    id,
    protocol,
    input.platform,
    input.platformId,
    input.title,
    JSON.stringify(input.meta ?? { songmid: `MID-${input.platformId}` }),
    now,
    now,
  );
  return id;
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
    const csrf = options.csrf === undefined ? MEMBER_CSRF : options.csrf;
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
    "migrations/0013_radio.sql",
    "migrations/0015_music.sql",
  ]) {
    db.exec(readFileSync(file, "utf8"));
  }
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('member', 'member', 'hash', 'user', 0, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'member', ?, ?, ?)`,
  ).run(await sha256Hex(MEMBER_TOKEN), MEMBER_CSRF, Date.now() - 1000, Date.now() + 600_000);

  resolverFetch = vi.fn();
  env = {
    DB: new SqliteD1(db) as unknown as D1Database,
    SIGNING_SECRET: "music-play-signing-secret",
    ENCRYPTION_SECRET: "music-play-encryption-secret",
    LX_RESOLVER: { fetch: resolverFetch } as unknown as NonNullable<Env["LX_RESOLVER"]>,
  } as Env;
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

describe("POST /api/play for music", () => {
  it("requires auth and CSRF before resolving a music track", async () => {
    const trackId = await insertTrack({ platform: "kw", platformId: "KW-1", title: "晴天" });

    const unauthorized = await api("/api/play", {
      token: null,
      body: { audioType: "music", itemId: trackId, streamId: "auto" },
    });
    expect(unauthorized.status).toBe(401);

    const noCsrf = await api("/api/play", {
      csrf: null,
      body: { audioType: "music", itemId: trackId, streamId: "auto" },
    });
    expect(noCsrf.status).toBe(403);
    expect((await noCsrf.json() as any).error.code).toBe("csrf_failed");

    const unsupported = await api("/api/play", {
      body: { audioType: "podcast", itemId: trackId, streamId: "auto" },
    });
    expect(unsupported.status).toBe(400);
    expect((await unsupported.json() as any).error.code).toBe("unsupported_audio_type");
    expect(resolverFetch).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS c FROM playback_leases").get()).toEqual({ c: 0 });
  });

  it("returns 503 music_resolver_unavailable when the resolver is missing", async () => {
    const trackId = await insertTrack({ platform: "kw", platformId: "KW-1", title: "晴天" });
    delete env.LX_RESOLVER;
    delete env.LX_RESOLVER_URL;
    delete env.LX_RESOLVER_TOKEN;

    const response = await api("/api/play", {
      body: { audioType: "music", itemId: trackId, streamId: "auto" },
    });
    expect(response.status).toBe(503);
    expect((await response.json() as any).error.code).toBe("music_resolver_unavailable");
    expect(db.prepare("SELECT COUNT(*) AS c FROM playback_leases").get()).toEqual({ c: 0 });
  });

  it("issues a shared playback lease and token, reuses it across tracks, and renews/stops", async () => {
    const firstId = await insertTrack({
      platform: "kw",
      platformId: "KW-1",
      title: "晴天",
      meta: { songmid: "MID-1", private: "keep-server-side" },
    });
    const secondId = await insertTrack({
      platform: "wy",
      platformId: "WY-2",
      title: "七里香",
      meta: { songmid: "MID-2" },
    });

    let resolveCalls = 0;
    mockResolver((url, init) => {
      expect(url.pathname).toBe("/v1/resolve");
      expect((init.headers as Record<string, string>)["x-mytv-user"]).toBe("member");
      expect(init.method).toBe("POST");
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      resolveCalls += 1;
      if (resolveCalls === 1) {
        expect(body).toMatchObject({
          protocol: "lx",
          platform: "kw",
          musicInfo: expect.objectContaining({
            platformId: "KW-1",
            title: "晴天",
            artist: "周杰伦",
            album: "叶惠美",
            songmid: "MID-1",
            durationMs: 269000,
          }),
        });
        expect(body).not.toHaveProperty("scriptId");
        expect(body).not.toHaveProperty("quality");
        return resolverJson({
          ok: true,
          protocol: "lx",
          platform: "kw",
          scriptId: "script-1",
          quality: "320k",
          url: "https://cdn.example.test/audio/qingtian.mp3",
          kind: "progressive",
          mime: "audio/mpeg",
          codec: "mp3",
          headers: {
            "user-agent": "MusicAgent/1.0",
            referer: "https://ref.example/player",
            authorization: "Bearer must-not-leak",
            cookie: "session=must-not-leak",
          },
          ms: 12,
        });
      }
      expect(body).toMatchObject({ protocol: "lx", platform: "wy", quality: "320k" });
      expect(body.musicInfo.platformId).toBe("WY-2");
      return resolverJson({
        ok: true,
        protocol: "lx",
        platform: "wy",
        scriptId: "script-1",
        quality: "320k",
        url: "https://cdn.example.test/audio/qilixiang.m3u8",
        kind: "hls",
        headers: { "user-agent": "MusicAgent/2.0" },
      });
    });

    const first = await api("/api/play", {
      body: { audioType: "music", itemId: firstId, streamId: "auto" },
    });
    expect(first.status).toBe(200);
    const issued = await first.json() as any;
    expect(issued).toMatchObject({
      streamId: "320k",
      lineCount: 1,
      kind: "progressive",
      mime: "audio/mpeg",
      codec: "mp3",
      url: expect.stringMatching(/^\/p\//),
      leaseId: expect.any(String),
      expiresAt: expect.any(Number),
      leaseExpiresAt: expect.any(Number),
    });
    expect(issued).not.toHaveProperty("lineIndex");
    expect(JSON.stringify(issued)).not.toContain("cdn.example.test");
    expect(JSON.stringify(issued)).not.toContain("keep-server-side");
    expect(issued.leaseExpiresAt).toBeLessThanOrEqual(issued.expiresAt);

    const lease = db.prepare(
      `SELECT user_id, version_id, channel_index, line_index
       FROM playback_leases WHERE id = ?`,
    ).get(issued.leaseId) as Record<string, unknown>;
    expect(lease).toEqual({
      user_id: "member",
      version_id: `music:${firstId}`,
      channel_index: 0,
      line_index: 0,
    });

    const token = String(issued.url).slice("/p/".length);
    const verified = await verifyPlaybackToken(env, token);
    expect(verified.payload).toMatchObject({
      sv: `music:${firstId}`,
      ci: 0,
      li: 0,
      k: "top",
      rk: "progressive",
    });
    expect(verified.resource).toEqual({
      url: "https://cdn.example.test/audio/qingtian.mp3",
      headers: {
        "user-agent": "MusicAgent/1.0",
        referer: "https://ref.example/player",
      },
      kind: "progressive",
      mime: "audio/mpeg",
    });

    const second = await api("/api/play", {
      body: {
        audioType: "music",
        itemId: secondId,
        streamId: "320k",
        leaseId: issued.leaseId,
      },
    });
    expect(second.status).toBe(200);
    const switched = await second.json() as any;
    expect(switched.leaseId).toBe(issued.leaseId);
    expect(switched).toMatchObject({
      streamId: "320k",
      lineCount: 1,
      kind: "hls",
    });
    expect(db.prepare("SELECT COUNT(*) AS c FROM playback_leases").get()).toEqual({ c: 1 });
    expect(db.prepare(
      "SELECT version_id, channel_index, line_index FROM playback_leases WHERE id = ?",
    ).get(issued.leaseId)).toEqual({
      version_id: `music:${secondId}`,
      channel_index: 0,
      line_index: 0,
    });

    const otherToken = "music-play-second-session";
    const otherCsrf = "music-play-second-csrf";
    db.prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
       VALUES (?, 'member', ?, ?, ?)`,
    ).run(await sha256Hex(otherToken), otherCsrf, Date.now() - 1000, Date.now() + 600_000);
    const otherStop = await api("/api/play/stop", {
      token: otherToken, csrf: otherCsrf, body: { leaseId: issued.leaseId },
    });
    expect(otherStop.status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS c FROM playback_leases").get()).toEqual({ c: 1 });

    const renewed = await api("/api/play/renew", { body: { leaseId: issued.leaseId } });
    expect(renewed.status).toBe(200);
    expect(await renewed.json()).toEqual({
      leaseId: issued.leaseId,
      leaseExpiresAt: expect.any(Number),
    });

    const started = await api("/api/play/started", { body: { kind: "music" } });
    expect(started.status).toBe(200);
    expect(db.prepare(
      "SELECT COUNT(*) AS c FROM audit_log WHERE actor_id = 'member' AND action = 'playback.music'",
    ).get()).toEqual({ c: 1 });

    const stopped = await api("/api/play/stop", { body: { leaseId: issued.leaseId } });
    expect(stopped.status).toBe(200);
    expect((await api("/api/play/stop", { body: { leaseId: issued.leaseId } })).status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS c FROM playback_leases").get()).toEqual({ c: 0 });
  });

  it("serves a music token through the existing /p/<token> proxy and lease checks", async () => {
    const trackId = await insertTrack({ platform: "kw", platformId: "KW-1", title: "晴天" });
    mockResolver(() => resolverJson({
      ok: true,
      protocol: "lx",
      platform: "kw",
      url: "https://cdn.example.test/audio/qingtian.mp3",
      kind: "progressive",
      mime: "audio/mpeg",
      codec: "mp3",
      headers: { "user-agent": "MusicAgent/1.0", referer: "https://ref.example/" },
    }));

    const playResponse = await api("/api/play", {
      body: { audioType: "music", itemId: trackId, streamId: "auto" },
    });
    expect(playResponse.status).toBe(200);
    const issued = await playResponse.json() as any;

    const upstreamFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://cdn.example.test/audio/qingtian.mp3");
      const headers = new Headers(init?.headers);
      expect(headers.get("user-agent")).toBe("MusicAgent/1.0");
      expect(headers.get("referer")).toBe("https://ref.example/");
      expect(headers.has("authorization")).toBe(false);
      expect(headers.has("cookie")).toBe(false);
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x01]), {
        status: 200,
        headers: { "content-type": "text/plain", "content-length": "4" },
      });
    });
    vi.stubGlobal("fetch", upstreamFetch);

    const proxied = await worker.fetch(
      new Request(`https://mytv.test${issued.url}`, {
        headers: { cookie: `mytv_session=${MEMBER_TOKEN}` },
      }),
      env,
    );
    expect(proxied.status).toBe(200);
    expect(proxied.headers.get("content-type")).toBe("audio/mpeg");
    expect(new Uint8Array(await proxied.arrayBuffer())).toEqual(new Uint8Array([0x49, 0x44, 0x33, 0x01]));
    expect(upstreamFetch).toHaveBeenCalledTimes(1);

    // A music token with a valid lease cannot cross over to another user session.
    const other = await worker.fetch(
      new Request(`https://mytv.test${issued.url}`, {
        headers: { cookie: "mytv_session=someone-else" },
      }),
      env,
    );
    expect(other.status).toBe(401);
  });

  it("maps resolver failures and invalid resources without creating leases", async () => {
    const trackId = await insertTrack({ platform: "kw", platformId: "KW-1", title: "晴天" });

    mockResolver(() => resolverJson(
      { ok: false, code: "no_source", message: "没有可用音源" },
      404,
    ));
    const noSource = await api("/api/play", {
      body: { audioType: "music", itemId: trackId, streamId: "auto" },
    });
    expect(noSource.status).toBe(404);
    expect((await noSource.json() as any).error.code).toBe("music_source_not_found");

    mockResolver(() => resolverJson({
      ok: true,
      url: "ftp://cdn.example.test/audio.mp3",
      kind: "progressive",
      headers: {},
    }));
    const badScheme = await api("/api/play", {
      body: { audioType: "music", itemId: trackId, streamId: "auto" },
    });
    expect(badScheme.status).toBe(502);
    expect((await badScheme.json() as any).error.code).toBe("music_resolve_failed");

    mockResolver(() => resolverJson({
      ok: true,
      url: "https://cdn.example.test/audio.mp3",
      kind: "dash",
      headers: {},
    }));
    const badKind = await api("/api/play", {
      body: { audioType: "music", itemId: trackId, streamId: "auto" },
    });
    expect(badKind.status).toBe(502);
    expect((await badKind.json() as any).error.code).toBe("music_resolve_failed");

    mockResolver(() => {
      throw new Error("resolver offline");
    });
    const offline = await api("/api/play", {
      body: { audioType: "music", itemId: trackId, streamId: "auto" },
    });
    expect(offline.status).toBe(503);
    expect((await offline.json() as any).error.code).toBe("music_resolver_unavailable");
    expect(db.prepare("SELECT COUNT(*) AS c FROM playback_leases").get()).toEqual({ c: 0 });
  });

  it("preserves original metadata field types when resolving playback", async () => {
    const trackId = await insertTrack({
      protocol: "musicfree",
      platform: "qishui",
      platformId: "QS-TYPE",
      title: "类型保留",
      meta: {
        id: 123,
        artist: ["A", "B"],
        album: { id: "al-1", name: "Album" },
        artwork: { url: "https://img.example/cover.jpg" },
        duration: 269,
        extra: { nested: true },
      },
    });
    let payload: Record<string, any> | null = null;
    mockResolver((_url, init) => {
      payload = JSON.parse(String(init.body)) as Record<string, any>;
      return resolverJson({
        ok: true,
        protocol: "musicfree",
        platform: "qishui",
        scriptId: "script-1",
        url: "https://cdn.example.test/audio/qingtian.mp3",
        kind: "progressive",
        headers: {},
      });
    });
    const response = await api("/api/play", {
      body: { audioType: "music", itemId: trackId, streamId: "auto" },
    });
    expect(response.status).toBe(200);
    expect(payload!.musicInfo).toMatchObject({
      id: 123,
      artist: ["A", "B"],
      album: { id: "al-1", name: "Album" },
      artwork: { url: "https://img.example/cover.jpg" },
      duration: 269,
      extra: { nested: true },
      platformId: "QS-TYPE",
    });
  });

  it("keeps MusicFree playback pinned to the plugin that produced its metadata", async () => {
    const trackId = await insertTrack({
      protocol: "musicfree",
      platform: "qishui",
      platformId: "QS-1",
      title: "晴天",
      meta: { id: "QS-1", extra: "plugin-shaped" },
    });
    let payload: Record<string, any> | null = null;
    mockResolver((_url, init) => {
      payload = JSON.parse(String(init.body)) as Record<string, any>;
      return resolverJson({
        ok: true,
        protocol: "musicfree",
        platform: "qishui",
        scriptId: "script-1",
        url: "https://cdn.example.test/audio/qingtian.mp3",
        kind: "progressive",
        headers: {},
      });
    });
    const response = await api("/api/play", {
      body: { audioType: "music", itemId: trackId, streamId: "auto" },
    });
    expect(response.status).toBe(200);
    expect(payload).toMatchObject({
      protocol: "musicfree",
      platform: "qishui",
      scriptId: "script-1",
      musicInfo: expect.objectContaining({ id: "QS-1", extra: "plugin-shaped" }),
    });
  });
});

describe("existing radio playback compatibility", () => {
  it("keeps radio playback on its existing version/lease branch", async () => {
    await ensureBuiltinRadio(env);
    const catalog = await getRadioCatalog(env);
    const station = catalog.stations[0];

    const response = await api("/api/play", {
      body: {
        audioType: "radio",
        itemId: station.id,
        streamId: station.streams[0].id,
      },
    });
    expect(response.status).toBe(200);
    const issued = await response.json() as any;
    expect(issued).toMatchObject({
      kind: "hls",
      lineIndex: 0,
      lineCount: expect.any(Number),
      url: expect.stringMatching(/^\/p\//),
    });
    const lease = db.prepare(
      "SELECT version_id, channel_index, line_index FROM playback_leases WHERE id = ?",
    ).get(issued.leaseId) as Record<string, unknown>;
    expect(String(lease.version_id)).toMatch(/^radio:rv_/);
    expect(lease.channel_index).toBe(0);
    expect(lease.line_index).toBe(0);

    // A radio station id is not silently accepted as a music track.
    const musicWithRadioId = await api("/api/play", {
      body: { audioType: "music", itemId: station.id, streamId: "auto" },
    });
    expect(musicWithRadioId.status).toBe(404);
    expect((await musicWithRadioId.json() as any).error.code).toBe("music_track_not_found");
  });
});
