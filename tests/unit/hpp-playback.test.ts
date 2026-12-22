import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { handleError, HttpError } from "../../src/worker/lib/http";
import { hppRoutes } from "../../src/worker/routes/hpp";
import { playbackRoutes } from "../../src/worker/routes/playback";
import { proxyRoutes } from "../../src/worker/routes/proxy";
import {
  createPlaybackToken,
  hppPlaybackVersionId,
  parseHppPlaybackVersionId,
  verifyPlaybackToken,
} from "../../src/worker/lib/token";

type Json = Record<string, any>;

type SqliteStatement = {
  readonly sql: string;
  readonly args: unknown[];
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
  batchCount = 0;

  constructor(private readonly database: DatabaseSync) {}

  prepare(sql: string): SqliteStatement {
    this.queries.push(sql);
    let args: unknown[] = [];
    const statement: SqliteStatement = {
      sql,
      get args() { return args; },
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
    this.batchCount += 1;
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

const ADMIN_TOKEN = "hpp-play-admin-token";
const USER_TOKEN = "hpp-play-user-token";
const ADMIN_CSRF = "hpp-play-admin-csrf";
const USER_CSRF = "hpp-play-user-csrf";
const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946";

let db: DatabaseSync;
let d1: SqliteD1;
let env: Env;

function pluginCode(id: string): string {
  return [
    `export const meta = { id: ${JSON.stringify(id)}, name: "HPP ${id}", version: "1.0.0", protocol: 1, mature: false };`,
    `export default function() { return { search: { search() { return { items: [] }; } } }; }`,
  ].join("\n");
}

type RouteOptions = {
  method?: string;
  token?: string | null;
  csrf?: string | null;
  body?: unknown;
  origin?: string;
  headers?: Record<string, string>;
};

async function requestRoute(path: string, options: RouteOptions = {}): Promise<Response> {
  const method = (options.method ?? (options.body === undefined ? "GET" : "POST")).toUpperCase();
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const token = options.token === undefined ? ADMIN_TOKEN : options.token;
  if (token !== null) headers.cookie = `mytv_session=${token}`;
  if (method !== "GET" && method !== "HEAD") {
    const csrf = options.csrf === undefined
      ? (token === USER_TOKEN ? USER_CSRF : ADMIN_CSRF)
      : options.csrf;
    if (csrf !== null) headers["x-csrf-token"] = csrf;
  }
  if (options.origin) headers.origin = options.origin;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const request = new Request(`https://mytv.test${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  try {
    let response = await hppRoutes(request, env, path);
    if (!response) response = await playbackRoutes(request, env, path);
    if (!response) throw new HttpError(404, "not_found", "接口不存在");
    return response;
  } catch (error) {
    return handleError(error);
  }
}

async function jsonOf(response: Response): Promise<Json> {
  return (await response.json()) as Json;
}

async function installAndEnable(
  pluginId: string,
  options: { apiHost?: string; mediaHost?: string } = {},
): Promise<string> {
  const install = await requestRoute("/api/admin/hpp", {
    method: "POST",
    body: {
      code: pluginCode(pluginId),
      apiHost: options.apiHost === undefined ? "api.example" : options.apiHost,
      mediaHost: options.mediaHost === undefined ? "cdn.example" : options.mediaHost,
      confirmedGeneral: true,
    },
  });
  expect(install.status).toBe(201);
  const id = (await jsonOf(install)).plugin.id as string;
  const enabled = await requestRoute(`/api/admin/hpp/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: { enabled: true },
  });
  expect(enabled.status).toBe(200);
  return id;
}

function publicDohResponse(url: URL): Response {
  const type = url.searchParams.get("type") === "AAAA" ? "AAAA" : "A";
  return Response.json({
    Status: 0,
    Answer: [{
      name: url.searchParams.get("name") || "example",
      type: type === "A" ? 1 : 28,
      data: type === "A" ? PUBLIC_V4 : PUBLIC_V6,
    }],
  });
}

type FetchHandler = (url: URL, init?: any) => Promise<Response> | Response;

function stubFetch(
  handler: FetchHandler = () => {
    throw new Error("unexpected upstream fetch");
  },
  dohHandler: (url: URL, init?: any) => Promise<Response> | Response = publicDohResponse,
) {
  const mock = vi.fn(async (input: any, init?: any) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") return await dohHandler(url, init);
    return await handler(url, init);
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

function upstreamCalls(mock: { mock: { calls: any[][] } }) {
  return mock.mock.calls
    .map(([input, init]) => ({ url: new URL(String(input)), init }))
    .filter(({ url }) => url.hostname !== "cloudflare-dns.com");
}

function dohCalls(mock: { mock: { calls: any[][] } }) {
  return mock.mock.calls
    .map(([input]) => new URL(String(input)))
    .filter((url) => url.hostname === "cloudflare-dns.com");
}

function memberProxyRequest(path: string, method = "GET", range?: string): Request {
  const headers: Record<string, string> = { cookie: `mytv_session=${USER_TOKEN}` };
  if (range) headers.range = range;
  return new Request(`https://mytv.test${path}`, { method, headers });
}

async function proxy(path: string, method = "GET", range?: string): Promise<Response> {
  try {
    const pathname = new URL(path, "https://mytv.test").pathname;
    const response = await proxyRoutes(memberProxyRequest(path, method, range), env, pathname);
    if (!response) throw new HttpError(404, "not_found", "播放地址不存在");
    return response;
  } catch (error) {
    return handleError(error);
  }
}

function hppPluginLookups(): number {
  return d1.queries.filter((sql) => /FROM hpp_plugins WHERE id = \? AND enabled = 1/.test(sql)).length;
}

async function play(id: string, body: Record<string, unknown>): Promise<Response> {
  return requestRoute(`/api/hpp/${encodeURIComponent(id)}/play`, {
    method: "POST",
    token: USER_TOKEN,
    body,
  });
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  db.exec(readFileSync("migrations/0011_hpp.sql", "utf8"));
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', ?, 0, 1, 1)`,
  ).run("admin", "admin", "admin");
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES (?, ?, 'hash', ?, 0, 1, 1)`,
  ).run("member", "member", "user");
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'admin', ?, 1, ?)`,
  ).run(await sha256Hex(ADMIN_TOKEN), ADMIN_CSRF, Date.now() + 3_600_000);
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'member', ?, 1, ?)`,
  ).run(await sha256Hex(USER_TOKEN), USER_CSRF, Date.now() + 3_600_000);
  d1 = new SqliteD1(db);
  env = {
    DB: d1 as unknown as D1Database,
    SIGNING_SECRET: "hpp-playback-signing-secret-for-tests",
    ENCRYPTION_SECRET: "hpp-playback-encryption-secret-for-tests",
  } as unknown as Env;
  stubFetch();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.close();
});

describe("POST /api/hpp/:installationId/play", () => {
  it("区分解析不可用与主机拒绝，均不签发媒体授权", async () => {
    const id = await installAndEnable("media-dns-offline");
    const mock = stubFetch(undefined, () => new Response(null, { status: 503 }));
    const unavailable = await play(id, { url: "https://cdn.example/media.mp4?token=PRIVATE" });
    expect(unavailable.status).toBe(502);
    const payload = await jsonOf(unavailable);
    expect(payload.error.code).toBe("hpp_dns_unavailable");
    expect(JSON.stringify(payload)).not.toMatch(/cdn\.example|PRIVATE|leaseId/);
    expect((await play(id, { url: "https://other.example/media.mp4" })).status).toBe(403);
    expect(upstreamCalls(mock)).toHaveLength(0);
  });

  it("校验登录/CSRF、精确媒体主机、格式与 header 白名单，不泄露上游 URL", async () => {
    const id = await installAndEnable("play-validation");
    const emptyHostId = await installAndEnable("play-empty-host", { mediaHost: "" });

    expect((await requestRoute(`/api/hpp/${id}/play`, {
      method: "POST",
      token: null,
      body: { url: "https://cdn.example/video.m3u8" },
    })).status).toBe(401);
    expect((await requestRoute(`/api/hpp/${id}/play`, {
      method: "POST",
      token: USER_TOKEN,
      csrf: null,
      body: { url: "https://cdn.example/video.m3u8" },
    })).status).toBe(403);
    expect((await requestRoute(`/api/hpp/${id}/play`, {
      method: "POST",
      token: USER_TOKEN,
      origin: "https://evil.example",
      body: { url: "https://cdn.example/video.m3u8" },
    })).status).toBe(403);
    expect((await requestRoute("/api/hpp/00000000-0000-4000-8000-000000000000/play", {
      method: "POST",
      token: USER_TOKEN,
      body: { url: "https://cdn.example/video.m3u8" },
    })).status).toBe(404);

    const invalidCases: Array<[Record<string, unknown>, number, string]> = [
      [{ url: "http://cdn.example/video.m3u8" }, 400, "invalid_hpp_play_url"],
      [{ url: "https://user:pass@cdn.example/video.m3u8" }, 400, "invalid_hpp_play_url"],
      [{ url: "https://cdn.example:8443/video.m3u8" }, 400, "invalid_hpp_play_url"],
      [{ url: "https://evil.example/video.m3u8" }, 403, "hpp_host_not_allowed"],
      [{ url: "https://sub.cdn.example/video.m3u8" }, 403, "hpp_host_not_allowed"],
      [{ url: "https://cdn.example/video.m3u8", format: "dash" }, 400, "invalid_hpp_media_format"],
      [{ url: "https://cdn.example/no-extension" }, 400, "invalid_hpp_media_format"],
      [{ url: "https://cdn.example/video.m3u8", headers: { cookie: "sid=1" } }, 400, "hpp_play_header_not_allowed"],
      [{ url: "https://cdn.example/video.m3u8", headers: { authorization: "Bearer x" } }, 400, "hpp_play_header_not_allowed"],
      [{ url: "https://cdn.example/video.m3u8", headers: { range: "bytes=0-1" } }, 400, "hpp_play_header_not_allowed"],
      [{ url: "https://cdn.example/video.m3u8", leaseId: "" }, 400, "invalid_lease"],
      [{ url: "https://cdn.example/video.m3u8", extra: true }, 400, "invalid_hpp_play_request"],
    ];
    for (const [body, status, code] of invalidCases) {
      const response = await play(id, body);
      expect(response.status, JSON.stringify(body)).toBe(status);
      const text = JSON.stringify(await jsonOf(response));
      expect(text).toContain(code);
      expect(text).not.toContain("cdn.example");
      expect(text).not.toContain("user:pass");
      expect(text).not.toContain("evil.example");
    }
    expect((await play(emptyHostId, { url: "https://cdn.example/video.m3u8" })).status).toBe(403);
    expect(db.prepare("SELECT COUNT(*) AS n FROM playback_leases").get()).toEqual({ n: 0 });
  });

  it("按 URL 推断或显式指定 hls/progressive，签发 hpp:<id> token，可复用 lease 且受并发限制", async () => {
    const id = await installAndEnable("play-token");
    const secondId = await installAndEnable("play-second");

    const inferred = await play(id, {
      url: "https://cdn.example/live/master.m3u8?token=SECRET_QUERY",
      headers: { Referer: "https://ref.example/", "User-Agent": "HPP-Test" },
    });
    expect(inferred.status).toBe(200);
    const grant = await jsonOf(inferred);
    expect(grant.leaseId).toEqual(expect.any(String));
    expect(grant.kind).toBe("hls");
    expect(grant.url).toMatch(/^\/p\/[A-Za-z0-9_.-]+$/);
    expect(grant.expiresAt).toEqual(expect.any(Number));
    expect(JSON.stringify(grant)).not.toContain("cdn.example");
    expect(JSON.stringify(grant)).not.toContain("SECRET_QUERY");
    expect(parseHppPlaybackVersionId(hppPlaybackVersionId(id))).toBe(id);

    const topToken = String(grant.url).slice(3);
    const verified = await verifyPlaybackToken(env, topToken);
    expect(verified.payload.sv).toBe(`hpp:${id}`);
    expect(verified.payload.k).toBe("top");
    expect(verified.payload.ci).toBe(0);
    expect(verified.payload.li).toBe(0);
    expect(verified.resource).toEqual({
      url: "https://cdn.example/live/master.m3u8?token=SECRET_QUERY",
      headers: { referer: "https://ref.example/", "user-agent": "HPP-Test" },
      kind: "hls",
    });
    expect(db.prepare("SELECT version_id, channel_index, line_index FROM playback_leases WHERE id = ?")
      .get(grant.leaseId)).toEqual({ version_id: `hpp:${id}`, channel_index: 0, line_index: 0 });

    const explicit = await play(id, {
      url: "https://cdn.example/video/no-extension",
      format: "progressive",
      leaseId: grant.leaseId,
    });
    expect(explicit.status).toBe(200);
    const reused = await jsonOf(explicit);
    expect(reused.leaseId).toBe(grant.leaseId);
    expect(reused.kind).toBe("progressive");
    expect((await verifyPlaybackToken(env, String(reused.url).slice(3))).resource.kind).toBe("progressive");

    db.prepare("UPDATE settings SET value = '1' WHERE key = 'max_concurrent'").run();
    const limited = await play(secondId, { url: "https://cdn.example/other.mp4" });
    expect(limited.status).toBe(429);
    expect((await jsonOf(limited)).error.code).toBe("concurrency_limit");
    const reusedAcrossPlugin = await play(secondId, {
      url: "https://cdn.example/other.mp4",
      leaseId: grant.leaseId,
    });
    expect(reusedAcrossPlugin.status).toBe(200);
    expect((await jsonOf(reusedAcrossPlugin)).leaseId).toBe(grant.leaseId);
    expect(db.prepare("SELECT version_id FROM playback_leases WHERE id = ?").get(grant.leaseId))
      .toEqual({ version_id: `hpp:${secondId}` });

    const stopped = await requestRoute("/api/play/stop", {
      method: "POST",
      token: USER_TOKEN,
      body: { leaseId: grant.leaseId },
    });
    expect(stopped.status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS n FROM playback_leases").get()).toEqual({ n: 0 });
    expect((await requestRoute("/api/play/stop", {
      method: "POST",
      token: USER_TOKEN,
      body: { leaseId: grant.leaseId },
    })).status).toBe(200);
  });
});

describe("HPP /p 受控媒体代理", () => {
  it("逐次 await hppMediaPolicy 复核，重写 HLS 子地址且不让真实 URL 进入响应", async () => {
    const id = await installAndEnable("proxy-hls");
    stubFetch();
    const grant = await jsonOf(await play(id, {
      url: "https://cdn.example/live/master.m3u8?token=SECRET_QUERY",
      format: "hls",
    }));
    const topPath = String(grant.url);
    const pluginBefore = hppPluginLookups();

    const upstreamMock = stubFetch((url, init) => {
      if (url.pathname === "/live/master.m3u8") {
        return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nhttps://cdn.example/live/variant.m3u8?k=1\n", {
          status: 200,
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (url.pathname === "/live/variant.m3u8") {
        return new Response("#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:4,\nseg1.ts\n", {
          status: 200,
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (url.pathname === "/live/key.bin") {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: init?.method === "HEAD" ? 200 : 206,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return new Response(new Uint8Array([7, 8, 9]), {
        status: init?.method === "HEAD" ? 200 : 206,
        headers: { "content-type": "video/mp2t", "content-range": "bytes 0-2/3" },
      });
    });

    const dohBefore = 0;
    const top = await proxy(topPath);
    expect(top.status).toBe(200);
    expect(top.headers.get("content-type")).toContain("mpegurl");
    const topText = await top.text();
    expect(topText).toContain("#EXTM3U");
    expect(topText).not.toContain("cdn.example");
    expect(topText).not.toContain("SECRET_QUERY");
    const childUrl = new URL(topText.split(/\r?\n/).find((line) => line.startsWith("/p/media/")) || "", "https://mytv.test");
    expect(childUrl.pathname).toMatch(/^\/p\/media\/[a-f0-9]{32}$/);
    expect(childUrl.searchParams.get("t")).toBeTruthy();
    expect(hppPluginLookups() - pluginBefore).toBe(1);
    expect(dohCalls(upstreamMock).length - dohBefore).toBe(2);

    const beforeVariant = { lookups: hppPluginLookups(), doh: dohCalls(upstreamMock).length };
    const variant = await proxy(childUrl.pathname + childUrl.search);
    expect(variant.status, await variant.clone().text()).toBe(200);
    const variantText = await variant.text();
    expect(variantText).toContain("#EXT-X-KEY");
    expect(variantText).not.toContain("cdn.example");
    const childPaths = Array.from(variantText.matchAll(/\/p\/media\/[a-f0-9]{32}\?t=[^\s"]+/g)).map((m) => m[0]);
    expect(childPaths).toHaveLength(2);
    expect(hppPluginLookups() - beforeVariant.lookups).toBe(1);
    expect(dohCalls(upstreamMock).length - beforeVariant.doh).toBe(2);

    const key = await proxy(childPaths[0], "HEAD");
    expect(key.status).toBe(200);
    expect(await key.text()).toBe("");
    expect(hppPluginLookups() - beforeVariant.lookups).toBe(2);
    expect(upstreamCalls(upstreamMock).find((c) => c.url.pathname === "/live/key.bin")?.init.method).toBe("HEAD");

    const segment = await proxy(childPaths[1], "GET", "bytes=0-2");
    expect(segment.status).toBe(206);
    expect(await segment.arrayBuffer()).toEqual(new Uint8Array([7, 8, 9]).buffer);
    expect(hppPluginLookups() - beforeVariant.lookups).toBe(3);
    expect(dohCalls(upstreamMock).length - beforeVariant.doh).toBe(6);
    const segmentCall = upstreamCalls(upstreamMock).find((c) => c.url.pathname === "/live/seg1.ts");
    expect(segmentCall?.init.redirect).toBe("manual");
    const segmentHeaders = new Headers(segmentCall?.init.headers);
    expect(segmentHeaders.get("range")).toBe("bytes=0-2");
    expect(segmentHeaders.has("cookie")).toBe(false);
    expect(segmentHeaders.has("authorization")).toBe(false);

    const headBefore = hppPluginLookups();
    const head = await proxy(topPath, "HEAD");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(hppPluginLookups() - headBefore).toBe(1);
    expect(upstreamCalls(upstreamMock).at(-1)?.init.method).toBe("HEAD");
  });

  it("拒绝 3xx、跨主机最终 URL 与 DNS 失败，且不跟随重定向或泄露上游地址", async () => {
    const id = await installAndEnable("proxy-redirect");
    stubFetch();
    const grant = await jsonOf(await play(id, {
      url: "https://cdn.example/video.m3u8",
      format: "hls",
    }));
    const topPath = String(grant.url);

    const redirectMock = stubFetch(() => new Response(null, {
      status: 302,
      headers: { location: "https://evil.example/private.m3u8?token=SECRET" },
    }));
    const redirected = await proxy(topPath);
    expect(redirected.status).toBe(502);
    const redirectBody = await jsonOf(redirected);
    expect(redirectBody.error.code).toBe("hpp_redirect_blocked");
    expect(upstreamCalls(redirectMock)).toHaveLength(1);
    expect(upstreamCalls(redirectMock)[0].init.redirect).toBe("manual");
    expect(JSON.stringify(redirectBody)).not.toContain("evil.example");
    expect(JSON.stringify(redirectBody)).not.toContain("SECRET");

    const crossHostMock = stubFetch(() => {
      const response = new Response("not allowed", { status: 200 });
      Object.defineProperty(response, "url", { value: "https://evil.example/private.m3u8" });
      return response;
    });
    const crossHost = await proxy(topPath);
    expect(crossHost.status, await crossHost.clone().text()).toBe(403);
    expect((await jsonOf(crossHost)).error.code).toBe("hpp_playback_not_allowed");
    expect(upstreamCalls(crossHostMock).every((call) => call.url.hostname === "cdn.example")).toBe(true);

    const privateDoh = stubFetch(
      () => new Response("must not fetch", { status: 200 }),
      (url) => {
        const type = url.searchParams.get("type") === "AAAA" ? "AAAA" : "A";
        return Response.json({
          Status: 0,
          Answer: [{ type: type === "A" ? 1 : 28, data: type === "A" ? "10.0.0.5" : "fe80::1" }],
        });
      },
    );
    const blocked = await proxy(topPath);
    expect(blocked.status).toBe(403);
    expect((await jsonOf(blocked)).error.code).toBe("hpp_playback_not_allowed");
    expect(upstreamCalls(privateDoh)).toHaveLength(0);
  });

  it("HPP token 不可当 VOD/live 使用，VOD/live token 也不能借用 HPP lease", async () => {
    const id = await installAndEnable("proxy-token-type");
    stubFetch();
    const grant = await jsonOf(await play(id, {
      url: "https://cdn.example/video.mp4",
      format: "progressive",
    }));

    // No source_versions/source_channels rows exist; a correct HPP branch still proxies.
    const upstreamMock = stubFetch(() => new Response(new Uint8Array([1, 2]), {
      status: 200,
      headers: { "content-type": "video/mp4" },
    }));
    const ok = await proxy(String(grant.url));
    expect(ok.status).toBe(200);
    expect(await ok.arrayBuffer()).toEqual(new Uint8Array([1, 2]).buffer);

    const liveToken = await createPlaybackToken(env, {
      userId: "member",
      sessionHash: await sha256Hex(USER_TOKEN),
      leaseId: grant.leaseId,
      versionId: "hpp:" + "other",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: Date.now() + 600_000,
      kind: "top",
      resource: { url: "https://cdn.example/other.mp4", headers: {}, kind: "progressive" },
    });
    const wrongHpp = await proxy(`/p/${liveToken.token}`);
    expect(wrongHpp.status).toBe(403);
    expect((await jsonOf(wrongHpp)).error.code).toBe("invalid_hpp_token");

    const liveForHppLease = await createPlaybackToken(env, {
      userId: "member",
      sessionHash: await sha256Hex(USER_TOKEN),
      leaseId: grant.leaseId,
      versionId: "live-version",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: Date.now() + 600_000,
      kind: "top",
      resource: { url: "https://cdn.example/video.mp4", headers: {}, kind: "progressive" },
    });
    const wrongLive = await proxy(`/p/${liveForHppLease.token}`);
    expect(wrongLive.status).toBe(403);
    expect((await jsonOf(wrongLive)).error.code).toBe("lease_invalid");

    const vodForHppLease = await createPlaybackToken(env, {
      userId: "member",
      sessionHash: await sha256Hex(USER_TOKEN),
      leaseId: grant.leaseId,
      versionId: "vod:missing-1",
      channelIndex: 0,
      lineIndex: 0,
      sessionExpiresAt: Date.now() + 600_000,
      kind: "top",
      resource: { url: "https://cdn.example/video.mp4", headers: {}, kind: "progressive" },
    });
    const wrongVod = await proxy(`/p/${vodForHppLease.token}`);
    expect(wrongVod.status).toBe(403);
    expect((await jsonOf(wrongVod)).error.code).toBe("lease_invalid");
    expect(upstreamCalls(upstreamMock)).toHaveLength(1);
  });

  it("保留 HLS 2 MiB 读取上限并取消超限响应流", async () => {
    const id = await installAndEnable("proxy-size");
    stubFetch();
    const grant = await jsonOf(await play(id, {
      url: "https://cdn.example/large.m3u8",
      format: "hls",
    }));
    const chunk = new Uint8Array(512 * 1024).fill(35);
    let pulls = 0;
    let cancelled = false;
    stubFetch(() => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls >= 6) {
          controller.close();
          return;
        }
        pulls += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 }), {
      status: 200,
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    }));
    const response = await proxy(String(grant.url));
    expect(response.status).toBe(502);
    expect((await jsonOf(response)).error.code).toBe("invalid_playlist");
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(6);
  });
});

describe("HPP 播放租约与每日额度", () => {
  it("代理请求消耗现有每日额度，超限返回 429", async () => {
    const id = await installAndEnable("proxy-quota");
    stubFetch();
    const grant = await jsonOf(await play(id, {
      url: "https://cdn.example/quota.mp4",
      format: "progressive",
    }));
    db.prepare("UPDATE settings SET value = '1' WHERE key = 'daily_user_limit'").run();
    stubFetch(() => new Response(new Uint8Array([1]), {
      status: 200,
      headers: { "content-type": "video/mp4" },
    }));
    const first = await proxy(String(grant.url));
    expect(first.status).toBe(200);
    const second = await proxy(String(grant.url));
    expect(second.status).toBe(429);
    expect((await jsonOf(second)).error.code).toBe("daily_limit");
  });
});
