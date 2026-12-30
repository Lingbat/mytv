import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { handleError, HttpError } from "../../src/worker/lib/http";
import { proxyRoutes } from "../../src/worker/routes/proxy";
import { hppRoutes } from "../../src/worker/routes/hpp";
import { playbackRoutes } from "../../src/worker/routes/playback";
import { createPlaybackToken } from "../../src/worker/lib/token";
import { DEFAULT_SOURCE_M3U } from "../../src/data/default-source";

// 0.17.0 工作包 A1 · legacy-proxy L0 现状基线（反例）。
// 这些用例刻意固定"云端中转"行为：Worker 发起上游媒体请求并把响应送回终端。
// strict-direct 迁移后，同断言应翻转为"发包前拒绝"（见 docs/architecture/baseline/A1-worker-media-egress.md）。

const PUBLIC_V4 = "93.184.216.34";
const MEDIA = "https://media.example/live/master.m3u8";
const SEGMENT = "https://media.example/live/seg0.ts";

type FetchCall = { url: URL; init: RequestInit | undefined };

type SqliteStatement = {
  readonly sql: string;
  readonly args: unknown[];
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
      sql,
      get args() { return args; },
      bind: (...values: unknown[]) => { args = values; return statement; },
      first: async <T>(column?: string): Promise<T | null> => {
        const row = this.database.prepare(sql).get(...(args as never[])) as
          | Record<string, unknown> | undefined;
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

const USER_TOKEN = "a1-legacy-user";
const USER_CSRF = "a1-legacy-csrf";
const ADMIN_TOKEN = "a1-legacy-admin";
const ADMIN_CSRF = "a1-legacy-admin-csrf";

let db: DatabaseSync;
let d1: SqliteD1;
let env: Env;

function stubFetch(
  handler: (url: URL, init?: RequestInit) => Promise<Response> | Response,
): { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") {
      const type = url.searchParams.get("type") === "AAAA" ? 28 : 1;
      return Response.json({
        Status: 0,
        Answer: [{ name: url.searchParams.get("name") ?? "", type, data: type === 1 ? PUBLIC_V4 : "2606:2800:220:1:248:1893:25c8:1946" }],
      });
    }
    calls.push({ url, init });
    return await handler(url, init);
  }));
  return { calls };
}

function upstreamCalls(calls: FetchCall[]): FetchCall[] {
  return calls;
}

async function requestRoute(path: string, options: {
  method?: string; token?: string | null; csrf?: string | null; body?: unknown; range?: string;
} = {}): Promise<Response> {
  const method = (options.method ?? (options.body === undefined ? "GET" : "POST")).toUpperCase();
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? USER_TOKEN : options.token;
  if (token !== null) headers.cookie = `mytv_session=${token}`;
  if (method !== "GET" && method !== "HEAD") {
    const csrf = options.csrf === undefined
      ? (token === USER_TOKEN ? USER_CSRF : ADMIN_CSRF)
      : options.csrf;
    if (csrf !== null) headers["x-csrf-token"] = csrf;
  }
  if (options.range) headers.range = options.range;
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

async function proxy(path: string, method = "GET", range?: string): Promise<Response> {
  const pathname = new URL(path, "https://mytv.test").pathname;
  const headers: Record<string, string> = { cookie: `mytv_session=${USER_TOKEN}` };
  if (range) headers.range = range;
  const request = new Request(`https://mytv.test${path}`, { method, headers });
  try {
    const response = await proxyRoutes(request, env, pathname);
    if (!response) throw new HttpError(404, "not_found", "播放地址不存在");
    return response;
  } catch (error) {
    return handleError(error);
  }
}

async function createLeaseAndToken(
  versionId: string,
  resource: { url: string; headers: Record<string, string>; kind: string },
  kind: "top" | "child" = "top",
): Promise<string> {
  const leaseId = "lease-" + crypto.randomUUID().slice(0, 8);
  const now = Date.now();
  db.prepare(
    `INSERT INTO playback_leases (id, user_id, session_hash, version_id, channel_index, line_index, created_at, last_seen_at, expires_at)
     VALUES (?, 'member', ?, ?, 0, 0, ?, ?, ?)`,
  ).run(leaseId, USER_TOKEN ? await sha256Hex(USER_TOKEN) : "", versionId, now, now, now + 3_600_000);
  const signed = await createPlaybackToken(env, {
    userId: "member",
    sessionHash: await sha256Hex(USER_TOKEN),
    leaseId,
    versionId,
    channelIndex: 0,
    lineIndex: 0,
    sessionExpiresAt: now + 3_600_000,
    ttlMs: 600_000,
    kind,
    resource: {
      url: resource.url,
      headers: resource.headers,
      kind: resource.kind as never,
    },
    now,
  });
  return signed.token;
}

function pluginCode(id: string): string {
  return [
    `export const meta = { id: ${JSON.stringify(id)}, name: "HPP ${id}", version: "1.0.0", protocol: 1, mature: false };`,
    `export default function() { return { search: { search() { return { items: [] }; } } }; }`,
  ].join("\n");
}

async function installAndEnableHpp(id: string): Promise<string> {
  const install = await requestRoute("/api/admin/hpp", {
    method: "POST",
    token: ADMIN_TOKEN,
    body: { code: pluginCode(id), apiHost: "api.example", mediaHost: "cdn.example", confirmedGeneral: true },
  });
  expect(install.status).toBe(201);
  const pluginId = ((await install.json()) as { plugin: { id: string } }).plugin.id;
  const enabled = await requestRoute(`/api/admin/hpp/${encodeURIComponent(pluginId)}`, {
    method: "PATCH",
    token: ADMIN_TOKEN,
    body: { enabled: true },
  });
  expect(enabled.status).toBe(200);
  return pluginId;
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  db.exec(readFileSync("migrations/0008_vod_sources.sql", "utf8"));
  db.exec(readFileSync("migrations/0011_hpp.sql", "utf8"));
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('admin', 'admin', 'hash', 'admin', 0, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('member', 'member', 'hash', 'user', 0, 1, 1)`,
  ).run();
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'admin', ?, 1, ?)`,
  ).run(await sha256Hex(ADMIN_TOKEN), ADMIN_CSRF, now + 3_600_000);
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'member', ?, 1, ?)`,
  ).run(await sha256Hex(USER_TOKEN), USER_CSRF, now + 3_600_000);
  db.prepare(
    `INSERT INTO vod_sources (id, name, url, media_host, rating, enabled, created_at, updated_at)
     VALUES ('xa', 'A1 基线动态源', 'https://cms.example/api.php/provide/vod/', 'cdn.example', 'general', 1, ?, ?)`,
  ).run(now, now);
  d1 = new SqliteD1(db);
  env = {
    DB: d1 as unknown as D1Database,
    SIGNING_SECRET: "a1-legacy-signing-secret",
    ENCRYPTION_SECRET: "a1-legacy-encryption-secret",
  } as unknown as Env;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.close();
});

describe("L0 现状基线：/p/ 通用媒体代理（legacy-proxy）", () => {
  it("L0 现状基线：/p/ 播放清单由 Worker 发起上游 GET 并云端重写为子令牌（strict-direct 迁移后应改为拒绝）", async () => {
    const token = await createLeaseAndToken("live-default", { url: MEDIA, headers: {}, kind: "hls" });
    const stub = stubFetch(() =>
      new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://media.example/live/variant.m3u8\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      }),
    );
    const response = await proxy(`/p/${token}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("mpegurl");
    const text = await response.text();
    expect(text).toContain("#EXTM3U");
    expect(text).toContain("/p/media/");
    expect(text).not.toContain("media.example");
    const media = upstreamCalls(stub.calls);
    expect(media).toHaveLength(1);
    expect(media[0].url.toString()).toBe(MEDIA);
    expect((media[0].init?.method as string) ?? "GET").toBe("GET");
    expect(media[0].init?.headers instanceof Headers
      ? (media[0].init?.headers as Headers).get("range")
      : (media[0].init?.headers as Record<string, string>)?.range).toBeFalsy();
  });

  it("L0 现状基线：/p/ 分片与 HEAD 透传由 Worker 发起上游请求并携带 Range（strict-direct 迁移后应改为拒绝）", async () => {
    const token = await createLeaseAndToken("live-default", { url: SEGMENT, headers: {}, kind: "progressive" });
    const stub = stubFetch(() =>
      new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        headers: { "content-type": "video/mp2t", "content-range": "bytes 0-3/8" },
      }),
    );
    const ranged = await proxy(`/p/${token}`, "GET", "bytes=0-3");
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 0-3/8");
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    let calls = upstreamCalls(stub.calls);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.toString()).toBe(SEGMENT);
    expect(calls[0].init?.method).toBe("GET");
    const upstreamHeaders = calls[0].init?.headers as Headers;
    expect(upstreamHeaders.get("range")).toBe("bytes=0-3");

    const head = await proxy(`/p/${token}`, "HEAD");
    expect(head.status).toBe(206);
    expect(await head.text()).toBe("");
    calls = upstreamCalls(stub.calls);
    expect(calls).toHaveLength(2);
    expect(calls[1].init?.method).toBe("HEAD");
  });

  it("L0 现状基线：点播 .jpg 伪装 TS 由 Worker 读取全量字节并剥离头部（strict-direct 迁移后应改为拒绝）", async () => {
    const token = await createLeaseAndToken("vod:xa-1", { url: "https://cdn.example/seg0.jpg", headers: {}, kind: "progressive" });
    const jpegPrefix = new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0x03]);
    const ts = new Uint8Array(377);
    ts[0] = 0x47; ts[188] = 0x47; ts[376] = 0x47;
    const body = new Uint8Array(jpegPrefix.length + ts.length);
    body.set(jpegPrefix, 0);
    body.set(ts, jpegPrefix.length);
    const stub = stubFetch(() =>
      new Response(body, { status: 200, headers: { "content-type": "image/jpeg" } }),
    );
    const response = await proxy(`/p/${token}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/mp2t");
    const stripped = new Uint8Array(await response.arrayBuffer());
    expect(stripped.length).toBe(body.length - jpegPrefix.length);
    expect(stripped[0]).toBe(0x47);
    const calls = upstreamCalls(stub.calls);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.toString()).toBe("https://cdn.example/seg0.jpg");
  });
});

describe("L0 现状基线：HPP 受控播放（legacy-proxy）", () => {
  it("L0 现状基线：HPP 媒体由 Worker 发起上游 GET 且重定向被拒绝不跟随（strict-direct 迁移后应改为拒绝）", async () => {
    const id = await installAndEnableHpp("a1-hpp-baseline");
    stubFetch(() => new Response(null, { status: 204 }));
    const play = await requestRoute(`/api/hpp/${encodeURIComponent(id)}/play`, {
      method: "POST",
      body: { url: "https://cdn.example/live/master.m3u8" },
    });
    expect(play.status).toBe(200);
    const grant = (await play.json()) as { url: string };

    const redirectStub = stubFetch(() =>
      new Response(null, { status: 302, headers: { location: "https://media.example/elsewhere.m3u8" } }),
    );
    const blocked = await proxy(grant.url);
    expect(blocked.status).toBe(502);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("hpp_redirect_blocked");
    expect(upstreamCalls(redirectStub.calls)).toHaveLength(1);

    const okStub = stubFetch(() =>
      new Response("#EXTM3U\n#EXTINF:4,\nhttps://cdn.example/live/seg0.ts\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      }),
    );
    const ok = await proxy(grant.url);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("/p/media/");
    const calls = upstreamCalls(okStub.calls);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.toString()).toBe("https://cdn.example/live/master.m3u8");
    expect(calls[0].init?.method).toBe("GET");
  });
});

describe("L0 现状基线：内置 IP 端点 socket 直连（legacy-proxy）", () => {
  it("L0 现状基线：内置 IP 端点经 socket HTTP/1.0 直连抓取媒体（strict-direct 迁移后应改为拒绝）", async () => {
    // 端点取自仓库内置默认源数据，不在测试中新增真实地址。
    const bundledLine = DEFAULT_SOURCE_M3U.split(/\r?\n/).find(
      (line) => /^http:\/\/\d+\.\d+\.\d+\.\d+[:/]/.test(line.trim()),
    );
    if (!bundledLine) throw new Error("未找到内置 IP 端点");
    const origin = new URL(bundledLine.trim()).origin;
    const target = origin + "/live/seg0.ts";
    const written: string[] = [];
    const connected: Array<{ hostname: string; port: number }> = [];
    const socketResponse = "HTTP/1.0 206 Partial Content\r\nContent-Range: bytes 0-3/8\r\nContent-Length: 4\r\n\r\nABCD";
    const connect = vi.fn((address: { hostname: string; port: number }) => {
      connected.push(address);
      const encoder = new TextEncoder();
      return {
        writable: new WritableStream<Uint8Array>({
          write(chunk) { written.push(new TextDecoder().decode(chunk)); },
        }),
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(socketResponse));
            controller.close();
          },
        }),
        close: vi.fn(async () => undefined),
      };
    });
    vi.doMock("cloudflare:sockets", () => ({ connect }));
    const { requestMedia } = await import("../../src/worker/lib/ip-media");
    const response = await requestMedia(new URL(target), "GET", new Headers({ range: "bytes=0-3" }));
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 0-3/8");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([65, 66, 67, 68]));
    expect(connected).toHaveLength(1);
    expect(connected[0].hostname).toBe(new URL(target).hostname);
    expect(connected[0].port).toBe(Number(new URL(target).port));
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("GET /live/seg0.ts HTTP/1.0");
    expect(written[0].toLowerCase()).toContain("range: bytes=0-3");
    expect(written[0]).toContain("Accept-Encoding: identity");
    vi.doUnmock("cloudflare:sockets");
  });
});
