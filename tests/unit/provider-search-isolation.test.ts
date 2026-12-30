import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import worker from "../../src/worker/index";

type Json = Record<string, any>;

interface D1Statement {
  bind: (...values: unknown[]) => D1Statement;
  first: <T>(column?: string) => Promise<T | null>;
  all: <T>() => Promise<{ results: T[]; success: true; meta: Record<string, never> }>;
  run: () => Promise<{
    success: true;
    results: never[];
    meta: { changes: number; last_row_id: number };
  }>;
}

class SqliteD1 {
  constructor(private readonly database: DatabaseSync) {}

  prepare(sql: string): D1Statement {
    let values: unknown[] = [];
    const execute = () => this.database.prepare(sql).run(...(values as never[]));
    const statement: D1Statement = {
      bind: (...next) => {
        values = next;
        return statement;
      },
      first: async <T>(column?: string): Promise<T | null> => {
        const row = this.database.prepare(sql).get(...(values as never[])) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        return (column ? row[column] : row) as T;
      },
      all: async <T>() => ({
        results: this.database.prepare(sql).all(...(values as never[])) as T[],
        success: true as const,
        meta: {},
      }),
      run: async () => {
        const result = execute();
        return {
          success: true as const,
          results: [] as never[],
          meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
        };
      },
    };
    return statement;
  }

  async batch(statements: D1Statement[]) {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const results: Array<Awaited<ReturnType<D1Statement["run"]>>> = [];
      for (const statement of statements) results.push(await statement.run());
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch { /* ignore rollback failure */ }
      throw error;
    }
  }
}

const USER_TOKEN = "provider-search-session-token";
const USER_CSRF = "provider-search-csrf-token";
const CLIENT_AUTH = "provider-search-client-authorization";
const RESOLVER_TOKEN = "provider-search-resolver-token";
const CMS_HOST = "cms.example";
const CMS_URL = `https://${CMS_HOST}/api.php/provide/vod/`;
const CMS_NAME = "动态普通源";
const CMS_KEYWORD = "流浪地球";

let db: DatabaseSync;
let env: Env;
let fetchMock: ReturnType<typeof vi.fn>;
let resolverFetch: ReturnType<typeof vi.fn>;
let cmsCalls: Array<{ url: URL; init?: RequestInit }>;

function attachResolver(): void {
  env.LX_RESOLVER = { fetch: resolverFetch } as unknown as NonNullable<Env["LX_RESOLVER"]>;
  env.LX_RESOLVER_TOKEN = RESOLVER_TOKEN;
}

function upstreamFilm(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    vod_id: id,
    vod_name: "流浪地球",
    type_id: 10,
    type_name: "动作片",
    vod_year: "2019",
    vod_play_url: `正片$https://media.example/${id}.m3u8`,
    ...overrides,
  };
}

function dohResponse(url: URL): Response {
  const type = url.searchParams.get("type") === "AAAA" ? "AAAA" : "A";
  return Response.json({
    Status: 0,
    Answer: type === "A"
      ? [{ name: url.searchParams.get("name") || "example", type: 1, data: "93.184.216.34" }]
      : [],
  });
}

async function api(
  path: string,
  options: { method?: string; token?: string | null; body?: unknown } = {},
): Promise<Response> {
  const method = (options.method ?? (options.body === undefined ? "GET" : "POST")).toUpperCase();
  const headers: Record<string, string> = {
    authorization: `Bearer ${CLIENT_AUTH}`,
    "x-csrf-token": USER_CSRF,
  };
  const token = options.token === undefined ? USER_TOKEN : options.token;
  if (token !== null) headers.cookie = `mytv_session=${token}`;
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

async function jsonOf(response: Response): Promise<Json> {
  return await response.json() as Json;
}

function expectNoClientSession(
  url: URL,
  init?: RequestInit,
  allowResolverServiceAuth = false,
): void {
  const headers = new Headers(init?.headers);
  expect(headers.has("cookie")).toBe(false);
  expect(headers.has("x-csrf-token")).toBe(false);
  if (!allowResolverServiceAuth) {
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("x-mytv-user")).toBe(false);
  }
  const serialized = `${url.href} ${JSON.stringify([...headers])} ${String(init?.body ?? "")}`;
  const markers = [USER_TOKEN, USER_CSRF, CLIENT_AUTH];
  if (!allowResolverServiceAuth) markers.push(RESOLVER_TOKEN);
  for (const marker of markers) {
    expect(serialized).not.toContain(marker);
  }
}

async function expectCmsKeywordSearch(): Promise<void> {
  const before = cmsCalls.length;
  const response = await api(
    `/api/v1/sources/xa/search?q=${encodeURIComponent(CMS_KEYWORD)}&page=2`,
  );
  expect(response.status).toBe(200);
  const body = await jsonOf(response);
  expect(body).toMatchObject({ partial: false, more: true });
  expect(body.categories.map((category: Json) => category.id)).toEqual(["10", "11"]);
  expect(body.list.map((item: Json) => item.id)).toEqual(["xa-201", "xa-202"]);
  expect(body.list[0]).toMatchObject({
    sourceId: "xa",
    name: CMS_KEYWORD,
    source: CMS_NAME,
    episodesCount: 1,
  });

  const calls = cmsCalls.slice(before);
  expect(calls).toHaveLength(2);
  const detail = calls.find(call => call.url.searchParams.get("ac") === "detail");
  expect(detail?.url.origin).toBe(`https://${CMS_HOST}`);
  expect([...detail!.url.searchParams.keys()].sort()).toEqual(["ac", "pg", "wd"]);
  expect(detail?.url.searchParams.get("wd")).toBe(CMS_KEYWORD);
  expect(detail?.url.searchParams.get("pg")).toBe("2");
  for (const call of calls) {
    expect(call.url.hostname).toBe(CMS_HOST);
    expectNoClientSession(call.url, call.init);
  }

  const raw = JSON.stringify(body);
  expect(raw).not.toContain(CMS_HOST);
  expect(raw).not.toContain(".m3u8");
  for (const marker of [USER_TOKEN, USER_CSRF, CLIENT_AUTH, RESOLVER_TOKEN]) {
    expect(raw).not.toContain(marker);
  }
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  for (const file of [
    "migrations/0001_init.sql",
    "migrations/0008_vod_sources.sql",
    "migrations/0009_privacy.sql",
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
     VALUES (?, 'member', ?, 1, ?)`,
  ).run(await sha256Hex(USER_TOKEN), USER_CSRF, Date.now() + 600_000);
  db.prepare(
    `INSERT INTO vod_sources (id, name, url, media_host, rating, enabled, created_at, updated_at)
     VALUES ('xa', ?, ?, 'media.example', 'general', 1, 1, 1)`,
  ).run(CMS_NAME, CMS_URL);

  env = {
    DB: new SqliteD1(db) as unknown as D1Database,
    SIGNING_SECRET: "provider-search-signing-secret",
    ENCRYPTION_SECRET: "provider-search-encryption-secret",
  } as Env;
  resolverFetch = vi.fn();
  cmsCalls = [];
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "cloudflare-dns.com") {
      expectNoClientSession(url, init);
      return dohResponse(url);
    }
    cmsCalls.push({ url, init });
    if (url.hostname !== CMS_HOST) throw new Error("unexpected upstream host");
    if (url.searchParams.get("ac") === "list") {
      return Response.json({
        class: [
          { type_id: 10, type_name: "动作片" },
          { type_id: 11, type_name: "喜剧片" },
        ],
      });
    }
    return Response.json({
      page: 2,
      pagecount: 3,
      list: [
        upstreamFilm(201),
        upstreamFilm(202, { vod_name: "次要影片", type_id: 11, type_name: "喜剧片" }),
      ],
    });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.close();
});

describe("provider search isolation at existing business routes", () => {
  it("keeps MacCMS keyword search working when LX is not configured", async () => {
    const lx = await api("/api/music/search?q=lighthouse&protocol=lx");
    expect(lx.status).toBe(503);
    expect((await jsonOf(lx)).error.code).toBe("music_resolver_unavailable");
    expect(resolverFetch).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    await expectCmsKeywordSearch();
  });

  it("keeps MacCMS keyword search working after a bad LX response", async () => {
    attachResolver();
    resolverFetch.mockResolvedValue(new Response("{broken", {
      status: 200,
      headers: { "content-type": "application/json" },
    }));

    const lx = await api("/api/music/search?q=lighthouse&protocol=lx");
    expect(lx.status).toBe(502);
    expect((await jsonOf(lx)).error.code).toBe("music_resolver_invalid_response");
    expect(resolverFetch).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();

    await expectCmsKeywordSearch();
  });

  it("keeps MacCMS keyword search working after an LX timeout without proxy fallback", async () => {
    attachResolver();
    const realSetTimeout = globalThis.setTimeout;
    let abortRequest: (() => void) | undefined;
    const timerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: TimerHandler, timeout?: number, ...args: any[]) => {
      if (timeout === 30_000 && typeof handler === "function") {
        abortRequest = () => handler(...args);
        const timer = realSetTimeout(() => {}, 60_000);
        timer.unref?.();
        return timer;
      }
      return realSetTimeout(handler, timeout, ...args);
    }) as typeof setTimeout);
    let aborted = false;
    resolverFetch.mockImplementationOnce((_input: unknown, init?: RequestInit) => (
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        }, { once: true });
      })
    ));

    const pending = api("/api/music/search?q=lighthouse&protocol=lx");
    for (let attempt = 0; attempt < 100 && !abortRequest; attempt += 1) {
      await new Promise<void>(resolve => realSetTimeout(resolve, 0));
    }
    expect(abortRequest).toBeTypeOf("function");
    expect(resolverFetch).toHaveBeenCalledTimes(1);
    abortRequest!();
    const lx = await pending;
    expect(lx.status).toBe(504);
    expect((await jsonOf(lx)).error.code).toBe("music_resolver_timeout");
    expect(aborted).toBe(true);
    expect(resolverFetch).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    timerSpy.mockRestore();

    await expectCmsKeywordSearch();
  });

  it("keeps normal LX and MacCMS keyword search parameters and results compatible", async () => {
    attachResolver();
    const lxCalls: Array<{ url: URL; init: RequestInit }> = [];
    resolverFetch.mockImplementation(async (input: unknown, init: RequestInit = {}) => {
      lxCalls.push({ url: new URL(String(input)), init });
      return Response.json({
        ok: true,
        items: [{
          protocol: "lx",
          platform: "kw",
          scriptId: "lx-test-script",
          platformId: "lx-1",
          title: "晴天",
          artist: "周杰伦",
          album: "叶惠美",
          durationMs: 269000,
          qualities: ["128k"],
          meta: { privateToken: "provider-private-meta" },
        }],
        hasMore: false,
        total: 1,
      });
    });

    const lx = await api("/api/music/search?q=%E6%99%B4%E5%A4%A9&platform=kw&protocol=lx&page=2&limit=20");
    expect(lx.status).toBe(200);
    const lxBody = await jsonOf(lx);
    expect(lxBody).toMatchObject({ hasMore: false, total: 1 });
    expect(lxBody.items).toHaveLength(1);
    expect(lxBody.items[0]).toMatchObject({
      protocol: "lx",
      platform: "kw",
      trackId: "lx-1",
      title: "晴天",
      artist: "周杰伦",
      album: "叶惠美",
      durationMs: 269000,
      qualities: ["128k"],
    });
    expect(lxBody.items[0].id).toMatch(/^mu_[a-f0-9]{32}$/);
    expect(JSON.stringify(lxBody)).not.toContain("provider-private-meta");
    expect(JSON.stringify(lxBody)).not.toContain("lx-test-script");
    expect(lxCalls).toHaveLength(1);
    expect(lxCalls[0].url.href).toBe("https://lx-resolver.internal/v1/search");
    expect(lxCalls[0].init.method).toBe("POST");
    expect(JSON.parse(String(lxCalls[0].init.body))).toEqual({
      protocol: "lx",
      platform: "kw",
      keyword: "晴天",
      page: 2,
      type: "music",
    });
    const lxHeaders = new Headers(lxCalls[0].init.headers);
    expect(lxHeaders.get("authorization")).toBe(`Bearer ${RESOLVER_TOKEN}`);
    expect(lxHeaders.get("x-mytv-user")).toBe("member");
    expectNoClientSession(lxCalls[0].url, lxCalls[0].init, true);

    await expectCmsKeywordSearch();
  });

  it("keeps core Web flows isolated without optional services or an Engine", async () => {
    // Satisfy ensureDefaultSource's fast path so the bundled real playlist is not loaded.
    db.prepare(
      `INSERT INTO sources
         (id, type, name, adapter, input_kind, remote_url, enabled, priority, is_default,
          active_version_id, created_by, created_at, updated_at, last_status, last_error)
       VALUES ('src_default', 'live', '隔离直播夹具', 'm3u', 'builtin', NULL, 1, 10, 1,
               'ver_default_v1', NULL, 1, 1, 'ok', NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO source_versions
         (id, source_id, format, sha256, channel_count, url_count, created_at, created_by)
       VALUES ('ver_default_v1', 'src_default', 'm3u', 'fixture-sha', 1, 1, 1, NULL)`,
    ).run();
    db.prepare(
      "INSERT INTO source_contents (version_id, content) VALUES ('ver_default_v1', '#EXTM3U')",
    ).run();
    db.prepare(
      `INSERT INTO source_channels
         (id, version_id, channel_index, source_group, group_name, name, title, logo,
          line_count, lines_json)
       VALUES ('ver_default_v1:0', 'ver_default_v1', 0, '测试分组', '测试分组', '测试直播频道',
               '测试直播频道', '', 1, ?)`,
    ).run(JSON.stringify([{ url: "https://live.example/stream.m3u8", headers: {}, kind: "hls" }]));

    for (const key of [
      "LX_RESOLVER", "LX_RESOLVER_URL", "LX_RESOLVER_TOKEN",
      "HGHUB_BRIDGE", "HGHUB_URL", "HGHUB_TOKEN",
      "HGHUB_ACCESS_CLIENT_ID", "HGHUB_ACCESS_CLIENT_SECRET",
    ]) {
      expect(env).not.toHaveProperty(key);
    }
    expect(Object.keys(env).some(key => /engine/i.test(key))).toBe(false);

    const protectedRequests: Array<[string, { method?: string; token?: string | null; body?: unknown }]> = [
      ["/api/me", { token: null }],
      ["/api/music/search?q=lighthouse&protocol=lx", { token: null }],
      ["/api/hghub/search", { token: null, body: { provider: "fixture", query: "fixture" } }],
      ["/api/live/catalog", { token: null }],
      ["/api/v1/sources/xa/search?q=fixture", { token: null }],
      ["/api/v1/sources/xa/detail/xa-201", { token: null }],
      ["/api/play", { token: null, body: { channelId: "vod:xa-201", lineIndex: 0 } }],
      ["/api/play/stop", { token: null, body: { leaseId: "missing-lease" } }],
    ];
    for (const [path, options] of protectedRequests) {
      const response = await api(path, options);
      expect(response.status).toBe(401);
      expect((await jsonOf(response)).error.code).toBe("unauthorized");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resolverFetch).not.toHaveBeenCalled();

    const meResponse = await api("/api/me");
    expect(meResponse.status).toBe(200);
    expect(await jsonOf(meResponse)).toMatchObject({
      user: { id: "member", username: "member", role: "user" },
      csrfToken: USER_CSRF,
    });

    const lx = await api("/api/music/search?q=lighthouse&protocol=lx");
    expect(lx.status).toBe(503);
    expect((await jsonOf(lx)).error.code).toBe("music_resolver_unavailable");
    const hghub = await api("/api/hghub/search", {
      body: { provider: "fixture", query: "fixture" },
    });
    expect(hghub.status).toBe(503);
    expect((await jsonOf(hghub)).error.code).toBe("hghub_unavailable");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resolverFetch).not.toHaveBeenCalled();

    const liveCatalogResponse = await api("/api/live/catalog");
    expect(liveCatalogResponse.status).toBe(200);
    const liveCatalog = await jsonOf(liveCatalogResponse);
    expect(liveCatalog.source).toMatchObject({
      id: "src_default",
      name: "隔离直播夹具",
      versionId: "ver_default_v1",
      channelCount: 1,
    });
    expect(liveCatalog.channels).toHaveLength(1);
    expect(liveCatalog.channels[0]).toMatchObject({
      id: "ver_default_v1:0",
      name: "测试直播频道",
      lineCount: 1,
      lineKinds: ["hls"],
    });
    const liveCatalogRaw = JSON.stringify(liveCatalog);
    expect(liveCatalogRaw).not.toContain("live.example");
    expect(liveCatalogRaw).not.toContain(".m3u8");
    expect(liveCatalogRaw).not.toContain(USER_TOKEN);
    expect(fetchMock).not.toHaveBeenCalled();

    await expectCmsKeywordSearch();

    const detailResponse = await api("/api/v1/sources/xa/detail/xa-201");
    expect(detailResponse.status).toBe(200);
    const detail = await jsonOf(detailResponse);
    expect(detail).toMatchObject({
      id: "xa-201",
      sourceId: "xa",
      name: CMS_KEYWORD,
      episodes: ["正片"],
      episodesCount: 1,
    });
    const detailRaw = JSON.stringify(detail);
    expect(detailRaw).not.toContain(CMS_HOST);
    expect(detailRaw).not.toContain("media.example");
    expect(detailRaw).not.toContain(".m3u8");

    const vodResponse = await api("/api/play", {
      body: { channelId: "vod:xa-201", lineIndex: 0 },
    });
    expect(vodResponse.status).toBe(200);
    const vod = await jsonOf(vodResponse);
    expect(vod).toMatchObject({ lineIndex: 0, lineCount: 1, kind: "hls" });
    expect(vod.url).toMatch(/^\/p\//);
    expect(typeof vod.leaseId).toBe("string");
    expect(JSON.stringify(vod)).not.toContain("media.example");

    const livePlayResponse = await api("/api/play", {
      body: { channelId: liveCatalog.channels[0].id, lineIndex: 0 },
    });
    expect(livePlayResponse.status).toBe(200);
    const livePlay = await jsonOf(livePlayResponse);
    expect(livePlay).toMatchObject({ lineIndex: 0, lineCount: 1, kind: "hls" });
    expect(livePlay.url).toMatch(/^\/p\//);
    expect(typeof livePlay.leaseId).toBe("string");
    expect(JSON.stringify(livePlay)).not.toContain("live.example");

    const expectedSessionHash = await sha256Hex(USER_TOKEN);
    const leases = db.prepare(
      "SELECT id, user_id, session_hash, version_id, channel_index, line_index FROM playback_leases",
    ).all() as Array<Record<string, unknown>>;
    expect(leases).toHaveLength(2);
    expect(new Set(leases.map(lease => lease.version_id))).toEqual(
      new Set(["vod:xa-201", liveCatalog.source.versionId]),
    );
    for (const lease of leases) {
      expect(lease).toMatchObject({
        user_id: "member",
        session_hash: expectedSessionHash,
        channel_index: 0,
        line_index: 0,
      });
    }

    for (const leaseId of [vod.leaseId, livePlay.leaseId]) {
      const stopResponse = await api("/api/play/stop", { body: { leaseId } });
      expect(stopResponse.status).toBe(200);
      expect(await jsonOf(stopResponse)).toEqual({ ok: true });
    }
    expect(db.prepare("SELECT COUNT(*) AS count FROM playback_leases").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM sources").get()).toEqual({ count: 1 });

    expect(resolverFetch).not.toHaveBeenCalled();
    const upstreamHosts = fetchMock.mock.calls.map(([input]) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.hostname;
    });
    expect(upstreamHosts.length).toBeGreaterThan(0);
    expect(upstreamHosts.every(host => host === CMS_HOST || host === "cloudflare-dns.com")).toBe(true);
    expect(cmsCalls.length).toBeGreaterThanOrEqual(4);
    for (const call of cmsCalls) {
      expect(call.url.hostname).toBe(CMS_HOST);
      expectNoClientSession(call.url, call.init);
    }
  });
});
