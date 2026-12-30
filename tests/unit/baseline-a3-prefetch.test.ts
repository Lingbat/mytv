/**
 * A3 基线反例：L0 现状基线 / strict-direct 迁移后应改为直连或拒绝。
 *
 * 固定当前行为：点播下一集预取（prefetchNextEpisode）与换线探测（probeBackup）
 * 的全部媒体请求都发往同源 `/p/<token>`（Worker 中继），且拒绝任何
 * 非同源直连媒体地址。本测试只固定现状，不实现 strict-direct。
 */
import { describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// @ts-expect-error 浏览器原生 ES module，不在 Worker TS 构建内。
import { prefetchNextEpisode } from "../../public/assets/prefetch.js";
const { probeBackup } = (await import(pathToFileURL(resolve("public/assets/vod-recovery.js")).href)) as { probeBackup: (args: Record<string, unknown>) => Promise<{ warm?: { ok?: boolean } } | null> };

const BASE = "https://mytv.invalid/";
const ORIGIN = "https://mytv.invalid";

function textResponse(body: string, url?: string): Response {
  const response = new Response(body, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
  if (url) Object.defineProperty(response, "url", { value: url, configurable: true });
  return response;
}

function bytesResponse(bytes: Uint8Array, url?: string): Response {
  const copy = new Uint8Array(bytes);
  const response = new Response(copy.buffer, { status: 200, headers: { "content-type": "video/mp2t" } });
  if (url) Object.defineProperty(response, "url", { value: url, configurable: true });
  return response;
}

const MASTER = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n" +
  "#EXTINF:2.0,\n/p/media/seg-1.ts\n" +
  "#EXTINF:2.0,\n/p/media/seg-2.ts\n#EXT-X-ENDLIST\n";

function mockFetch(record: Array<string>) {
  return vi.fn(async (input: string | URL) => {
    const url = String(input);
    record.push(url);
    if (url.endsWith(".m3u8")) return textResponse(MASTER, url);
    return bytesResponse(new Uint8Array(64).fill(7), url);
  });
}

describe("L0 现状基线 / strict-direct 迁移后应改为直连或拒绝：下一集预取（prefetchNextEpisode）", () => {
  it("媒体、清单、分片请求全部发往同源 /p/，且不发起任何直连上游请求", async () => {
    const urls: Array<string> = [];
    const fetchImpl = mockFetch(urls);
    const result = await prefetchNextEpisode({
      baseUrl: BASE,
      leaseId: "lease-fixture",
      requestGrant: async () => ({ url: "/p/top.m3u8", leaseId: "lease-fixture" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    expect(urls.length).toBeGreaterThan(1);
    for (const url of urls) {
      expect(url.startsWith(ORIGIN + "/p/")).toBe(true);
    }
    expect(urls.some((url) => !url.includes(ORIGIN))).toBe(false);
    // 固定请求形态：同源凭据、无缓存、禁止重定向（L0 现状）。
    const init = (fetchImpl.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(init.credentials).toBe("same-origin");
    expect(init.cache).toBe("no-store");
    expect(init.redirect).toBe("error");
  });

  it("拒绝直连上游地址：grant 返回非 /p/ 时 fetch 不被调用并返回 unsafe_url", async () => {
    const fetchImpl = vi.fn(async () => new Response(""));
    const result = await prefetchNextEpisode({
      baseUrl: BASE,
      leaseId: "lease-fixture",
      requestGrant: async () => ({ url: "https://upstream.example/top.m3u8", leaseId: "lease-fixture" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("unsafe_url");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("清单内出现跨源媒体地址时整链失败，不请求该地址", async () => {
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith(".m3u8")) {
        return textResponse(
          "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXTINF:2.0,\nhttps://upstream.example/media/seg-1.ts\n#EXT-X-ENDLIST\n",
          url,
        );
      }
      return bytesResponse(new Uint8Array(8), url);
    });
    const result = await prefetchNextEpisode({
      baseUrl: BASE,
      leaseId: "lease-fixture",
      requestGrant: async () => ({ url: "/p/top.m3u8", leaseId: "lease-fixture" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(false);
    const called = fetchImpl.mock.calls.map((call) => String(call[0]));
    expect(called.every((url) => url.startsWith(ORIGIN + "/p/"))).toBe(true);
  });
});

describe("L0 现状基线 / strict-direct 迁移后应改为直连或拒绝：换线探测（probeBackup）", () => {
  const film = { id: "iq-1", sourceId: "iq", name: "样片", year: "2026", type: "电影", episodes: ["正片"] };
  const candidate = { id: "yt-2", sourceId: "yt", name: "样片", year: "2026", type: "电影", episodes: ["正片"] };

  function setup(fetchImpl: typeof fetch) {
    return {
      film,
      episode: 0,
      candidates: [{ id: "yt-2" }],
      time: 2,
      duration: 4,
      leaseId: "lease-fixture",
      signal: new AbortController().signal,
      tried: new Set<string>(),
      notify: vi.fn(),
      baseUrl: BASE,
      fetchImpl,
    };
  }

  it("目标分片探测仍经同源 /p/ 中继：grant 复用租约，媒体请求不直连上游", async () => {
    const urls: Array<string> = [];
    const fetchImpl = mockFetch(urls);
    const api = vi.fn(async (path: string) => {
      if (path.startsWith("/api/v1/sources/yt/detail")) return candidate;
      return { url: "/p/top.m3u8", leaseId: "lease-fixture" };
    });
    const result = await probeBackup({ ...setup(fetchImpl as unknown as typeof fetch), api: api as never });
    expect(result?.warm?.ok).toBe(true);
    expect(api.mock.calls[1]?.[0]).toBe("/api/play");
    const grantCall = api.mock.calls[1] as unknown as [string, { body: { leaseId: string } }];
    expect(grantCall[1].body.leaseId).toBe("lease-fixture");
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url.startsWith(ORIGIN + "/p/")).toBe(true);
  });

  it("探测清单引用直连上游地址时探测失败，不产生云端媒体以外的请求", async () => {
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith(".m3u8")) {
        return textResponse(
          "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXTINF:2.0,\nhttps://upstream.example/media/seg-1.ts\n#EXT-X-ENDLIST\n",
          url,
        );
      }
      return bytesResponse(new Uint8Array(8), url);
    });
    const api = vi.fn(async (path: string) => {
      if (path.startsWith("/api/v1/sources/yt/detail")) return candidate;
      return { url: "/p/top.m3u8", leaseId: "lease-fixture" };
    });
    const result = await probeBackup({ ...setup(fetchImpl as unknown as typeof fetch), api: api as never });
    expect(result).toBeNull();
    const called = fetchImpl.mock.calls.map((call) => String(call[0]));
    expect(called.every((url) => url.startsWith(ORIGIN + "/p/"))).toBe(true);
  });
});
