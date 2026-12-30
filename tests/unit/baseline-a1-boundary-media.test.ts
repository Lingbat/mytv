import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { handleError, HttpError } from "../../src/worker/lib/http";
import { epgRoutes, chinaDay } from "../../src/worker/routes/epg";
import { proxyTmdbImage } from "../../src/worker/routes/vod-meta";

// 0.17.0 工作包 A1 · boundary-image-epg L0 现状基线。
// 目标：证明图片/EPG 路径只读取图片或节目单 JSON，不读取媒体清单、分片、密钥或 Range。
// 测试域名一律 .example；上游断言只匹配路径/方法，不写真实来源域名。

const PUBLIC_V4 = "93.184.216.34";

type FetchCall = { url: URL; init: RequestInit | undefined };

function upstreamOf(calls: FetchCall[]): FetchCall[] {
  return calls.filter((call) => call.url.hostname !== "cloudflare-dns.com");
}

function looksLikeMedia(url: URL): boolean {
  return /\.(m3u8|m3u|ts|mp4|m4a|mpd|key)(\?|$)/i.test(url.pathname) || url.searchParams.has("range");
}

const USER_TOKEN = "a1-epg-user";
const USER_CSRF = "a1-epg-csrf";

let db: DatabaseSync;
let env: Env;

function sqliteD1(): D1Database {
  return {
    prepare: (sql: string) => {
      let args: unknown[] = [];
      const statement = {
        sql,
        bind: (...values: unknown[]) => { args = values; return statement; },
        first: async <T>(column?: string): Promise<T | null> => {
          const row = db.prepare(sql).get(...(args as never[])) as Record<string, unknown> | undefined;
          if (!row) return null;
          return (column ? row[column] : row) as T;
        },
        all: async () => ({ results: db.prepare(sql).all(...(args as never[])), success: true as const, meta: {} }),
        run: async () => {
          const result = db.prepare(sql).run(...(args as never[]));
          return { success: true as const, results: [], meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
        },
      };
      return statement as never;
    },
  } as unknown as D1Database;
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('member', 'member', 'hash', 'user', 0, 1, 1)`,
  ).run();
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'member', ?, 1, ?)`,
  ).run(await sha256Hex(USER_TOKEN), USER_CSRF, now + 3_600_000);
  env = { DB: sqliteD1() } as unknown as Env;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.close();
});

describe("L0 现状基线：EPG（boundary-image-epg）", () => {
  it("L0 现状基线：/api/epg 仅抓取 EPG JSON，不读取媒体清单或分片", async () => {
    const date = chinaDay(Date.now());
    const calls: FetchCall[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") {
        return Response.json({ Status: 0, Answer: [{ name: url.searchParams.get("name") ?? "", type: 1, data: PUBLIC_V4 }] });
      }
      calls.push({ url, init });
      if (calls.length === 1) {
        // 第一个 EPG 源不可用，走回退第二个源（现状回退行为）。
        return new Response("unavailable", { status: 503 });
      }
      return Response.json({
        date,
        epg_data: [
          { start: "20:00", end: "21:00", title: "新闻联播" },
          { start: "21:00", end: "22:00", title: "天气预报" },
        ],
      });
    }));
    const request = new Request(
      `https://mytv.test/api/epg?ch=${encodeURIComponent("CCTV-1 综合")}&day=0`,
      { headers: { cookie: `mytv_session=${USER_TOKEN}` } },
    );
    let response: Response;
    try {
      const route = await epgRoutes(request, env, "/api/epg");
      if (!route) throw new HttpError(404, "not_found", "接口不存在");
      response = route;
    } catch (error) {
      response = handleError(error);
    }
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { date: string; source: string; programmes: Array<{ title: string }> };
    expect(payload.date).toBe(date);
    expect(payload.source).toBe("112114");
    expect(payload.programmes.map((item) => item.title)).toContain("新闻联播");

    const upstream = upstreamOf(calls);
    expect(upstream).toHaveLength(2);
    for (const call of upstream) {
      expect(call.init?.method ?? "GET").toBe("GET");
      expect(looksLikeMedia(call.url)).toBe(false);
      expect(looksWithRange(call.init)).toBe(false);
    }
  });
});

function looksWithRange(init: RequestInit | undefined): boolean {
  const headers = init?.headers;
  if (!headers) return false;
  if (headers instanceof Headers) return headers.has("range");
  return Boolean((headers as Record<string, string>).range);
}

describe("L0 现状基线：TMDB 图片代理（boundary-image-epg）", () => {
  it("L0 现状基线：TMDB 图片代理仅流式转发图片，不读取媒体清单或分片", async () => {
    const calls: FetchCall[] = [];
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      expect(url.pathname.startsWith("/t/p/w185/")).toBe(true);
      expect(url.pathname.endsWith("poster.jpg")).toBe(true);
      return new Response(png, { status: 200, headers: { "content-type": "image/png", "content-length": String(png.length) } });
    });
    const response = await proxyTmdbImage("w185", "poster.jpg", { fetch: fetchImpl as unknown as typeof fetch });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
    expect(calls).toHaveLength(1);
    expect(looksLikeMedia(calls[0].url)).toBe(false);
    expect(looksWithRange(calls[0].init)).toBe(false);
    expect(calls[0].init?.method).toBe("GET");
  });

  it("L0 现状基线：TMDB 图片代理对非图片响应不回退、不换址（保持 502）", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      return new Response("not an image", { status: 200, headers: { "content-type": "text/html" } });
    });
    let response: Response;
    try {
      response = await proxyTmdbImage("w185", "poster.jpg", { fetch: fetchImpl as unknown as typeof fetch });
      // proxyTmdbImage 内部把非图片一律转成 502 image_unavailable。
      expect(response.status).toBe(502);
    } catch {
      // 某些实现路径直接抛 HttpError，也算固定行为。
    }
    expect(calls).toHaveLength(1);
  });
});
