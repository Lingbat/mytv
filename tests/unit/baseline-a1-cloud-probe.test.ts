import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { handleError, HttpError } from "../../src/worker/lib/http";
import { checkVod } from "../../src/worker/lib/vod-check";
import { checkRadioStreamHealth } from "../../src/worker/lib/radio-health";
import { safeFetchSample } from "../../src/worker/lib/safe-fetch";

// 0.17.0 工作包 A1 · cloud-probe L0 现状基线（反例）。
// 这些用例刻意固定"云端读取媒体仅用于检测"的现状：字节不转发，但上游媒体确实被云端请求。
// strict-direct 迁移后，同断言应翻转为"发包前拒绝"。

const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946";

interface SafeFetchCall { url: string; options: unknown }

const mocks = vi.hoisted(() => ({
  safeFetchText: vi.fn(async (_url: string, _options?: Record<string, unknown>) => ({ text: "", finalUrl: "" })),
}));

vi.mock("../../src/worker/lib/safe-fetch", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    safeFetchText: mocks.safeFetchText,
  };
});

vi.mock("../../src/worker/lib/radio-store", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    resolveRadioPlayback: vi.fn(async () => ({
      versionId: "radio:v1",
      channelIndex: 0,
      lineIndex: 0,
      lineCount: 1,
      resource: { url: "https://stream.example/audio.mp3", headers: {}, kind: "progressive" },
      streamId: "stream-1",
    })),
  };
});

type FetchCall = { url: URL; init: RequestInit | undefined };

function headerValue(init: RequestInit | undefined, name: string): string | null {
  const headers = init?.headers;
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(name);
  const record = headers as Record<string, string>;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === target) return value ?? null;
  }
  return null;
}

function stubGlobalFetch(): { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") {
      const isAaaa = url.searchParams.get("type") === "AAAA";
      return Response.json({
        Status: 0,
        Answer: [{ name: url.searchParams.get("name") ?? "", type: isAaaa ? 28 : 1, data: isAaaa ? PUBLIC_V6 : PUBLIC_V4 }],
      });
    }
    calls.push({ url, init });
    throw new Error("unexpected upstream fetch " + url.href);
  }));
  return { calls };
}

const USER_TOKEN = "a1-probe-user";
const USER_CSRF = "a1-probe-csrf";

let db: DatabaseSync;
let env: Env;

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  db.exec(readFileSync("migrations/0013_radio.sql", "utf8"));
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
     VALUES ('member', 'member', 'hash', 'user', 0, 1, 1)`,
  ).run();
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
     VALUES (?, 'member', ?, 1, ?)`,
  ).run(await sha256Hex(USER_TOKEN), USER_CSRF, now + 3_600_000);
  env = { DB: { prepare: (sql: string) => {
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
  } } as unknown as D1Database } as unknown as Env;
  mocks.safeFetchText.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.close();
});

function tsSample(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(3 * 188));
  for (let i = 0; i < 3; i += 1) bytes[i * 188] = 0x47;
  return bytes;
}

describe("L0 现状基线：订阅检测 checkVod（cloud-probe）", () => {
  it("L0 现状基线：订阅检测 checkVod 云端读取 HLS 清单与首分片（strict-direct 迁移后应改为拒绝）", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "cms.example") {
        if (parsed.searchParams.get("wd")) {
          return { text: JSON.stringify({ code: 1, list: [{ vod_id: 7, vod_name: "基线影片" }] }), finalUrl: "" };
        }
        return {
          text: JSON.stringify({
            code: 1,
            list: [{ vod_id: 7, vod_play_url: "正片$https://cdn.example/play/index.m3u8" }],
          }),
          finalUrl: "",
        };
      }
      if (parsed.hostname === "cdn.example") {
        // HLS 清单经 safeFetchText 抓取（与生产一致），分片经 safeFetchSample。
        if (parsed.pathname.endsWith("index.m3u8")) {
          return {
            text: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvariant.m3u8\n",
            finalUrl: "https://cdn.example/play/index.m3u8",
          };
        }
        return {
          text: "#EXTM3U\n#EXTINF:4,\nseg0.ts\n",
          finalUrl: "https://cdn.example/play/variant.m3u8",
        };
      }
      throw new Error("unexpected safeFetchText " + url);
    });
    const upstream: FetchCall[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") {
        return Response.json({ Status: 0, Answer: [{ name: url.searchParams.get("name") ?? "", type: 1, data: PUBLIC_V4 }] });
      }
      upstream.push({ url, init });
      return new Response(tsSample(), {
        status: 206,
        headers: { "content-type": "video/mp2t", "content-range": "bytes 0-563/9999" },
      });
    }));
    const result = await checkVod({ url: "https://cms.example/api.php/provide/vod/", keyword: "基线", mediaHost: "cdn.example" });
    expect(result.steps.map((step) => step.ok)).toEqual([true, true, true, true, true]);
    const textCalls: SafeFetchCall[] = mocks.safeFetchText.mock.calls.map(
      ([url, options]) => ({ url: String(url), options }),
    );
    expect(textCalls).toHaveLength(4);
    expect(textCalls[0].url).toContain("cms.example");
    expect(textCalls[2].url).toContain("index.m3u8");
    expect(textCalls[3].url).toContain("variant.m3u8");
    expect(upstream).toHaveLength(1);
    expect(upstream[0].url.pathname.endsWith("seg0.ts")).toBe(true);
    expect(headerValue(upstream[0].init, "range")).toBe("bytes=0-4095");
  });

  it("L0 现状基线：safeFetchSample 以 Range bytes=0-4095 探测媒体分片（strict-direct 迁移后应改为拒绝）", async () => {
    const { calls } = stubGlobalFetch();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") {
        return Response.json({ Status: 0, Answer: [{ name: url.searchParams.get("name") ?? "", type: 1, data: PUBLIC_V4 }] });
      }
      calls.push({ url, init });
      return new Response(tsSample(), { status: 206, headers: { "content-type": "video/mp2t" } });
    }));
    const sample = await safeFetchSample("https://cdn.example/media/seg0.ts");
    expect(sample.length).toBe(3 * 188);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.toString()).toBe("https://cdn.example/media/seg0.ts");
    expect(headerValue(calls[0].init, "range")).toBe("bytes=0-4095");
  });

  it("L0 现状基线：首分片探测失败不换线不重试（strict-direct 迁移后应改为拒绝）", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "cms.example") {
        if (parsed.searchParams.get("wd")) {
          return { text: JSON.stringify({ code: 1, list: [{ vod_id: 7, vod_name: "基线影片" }] }), finalUrl: "" };
        }
        return {
          text: JSON.stringify({
            code: 1,
            list: [{ vod_id: 7, vod_play_url: "正片$https://cdn.example/play/index.m3u8" }],
          }),
          finalUrl: "",
        };
      }
      if (parsed.hostname === "cdn.example") {
        if (parsed.pathname.endsWith("index.m3u8")) {
          return {
            text: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvariant.m3u8\n",
            finalUrl: "https://cdn.example/play/index.m3u8",
          };
        }
        return {
          text: "#EXTM3U\n#EXTINF:4,\nseg0.ts\n",
          finalUrl: "https://cdn.example/play/variant.m3u8",
        };
      }
      throw new Error("unexpected safeFetchText " + url);
    });
    let segmentRequests = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") {
        return Response.json({ Status: 0, Answer: [{ name: url.searchParams.get("name") ?? "", type: 1, data: PUBLIC_V4 }] });
      }
      segmentRequests += 1;
      return new Response("denied", { status: 403 });
    }));
    const result = await checkVod({ url: "https://cms.example/api.php/provide/vod/", keyword: "基线", mediaHost: "cdn.example" });
    expect(result.steps[4].ok).toBe(false);
    expect(segmentRequests).toBe(1);
  });
});

describe("L0 现状基线：电台健康探测（cloud-probe）", () => {
  it("L0 现状基线：/api/radio/health 云端 GET 音频流读取首块（strict-direct 迁移后应改为拒绝）", async () => {
    const { calls } = stubGlobalFetch();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") {
        return Response.json({ Status: 0, Answer: [{ name: url.searchParams.get("name") ?? "", type: 1, data: PUBLIC_V4 }] });
      }
      calls.push({ url, init });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-type": "audio/mpeg" } });
    }));
    const health = await checkRadioStreamHealth(env, "station-1", "stream-1");
    expect(health.status).toBe("ok");
    expect(health.cached).toBe(false);
    const upstream = calls;
    expect(upstream).toHaveLength(1);
    expect(upstream[0].url.toString()).toBe("https://stream.example/audio.mp3");
    expect(upstream[0].init?.method).toBe("GET");

    const secondCalls = calls.length;
    const cached = await checkRadioStreamHealth(env, "station-1", "stream-1");
    expect(cached.status).toBe("ok");
    expect(cached.cached).toBe(true);
    expect(calls.length).toBe(secondCalls);
  });
});
