import { beforeEach, describe, expect, it, vi } from "vitest";

interface FetchOptions {
  httpsOnly?: boolean;
  maxRedirects?: number;
  maxBytes?: number;
  timeoutMs?: number;
}

const mocks = vi.hoisted(() => ({
  safeFetchText: vi.fn(async (_url: string, _options?: FetchOptions) => ({ text: "", finalUrl: "" })),
  safeFetchSample: vi.fn(async (_url: string): Promise<Uint8Array<ArrayBufferLike>> => new Uint8Array()),
}));

vi.mock("../../src/worker/lib/safe-fetch", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    safeFetchText: mocks.safeFetchText,
    safeFetchSample: mocks.safeFetchSample,
  };
});

import { HttpError } from "../../src/worker/lib/http";
import { checkVod } from "../../src/worker/lib/vod-check";

const API = "https://cms.example/api.php/provide/vod/";
const MEDIA = "https://cdn.play.example/";
const SECRET = "sig=do-not-leak";

function cms(list: unknown[]) {
  return { text: JSON.stringify({ code: 1, list }), finalUrl: "" };
}

function manifest(text: string, finalUrl = MEDIA + "index.m3u8") {
  return { text, finalUrl };
}

function tsSample(packetCount = 3, prefix = 0): Uint8Array {
  const bytes = new Uint8Array(prefix + packetCount * 188);
  for (let i = 0; i < packetCount; i += 1) bytes[prefix + i * 188] = 0x47;
  return bytes;
}

function ftypSample(): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0, 0, 0, 24], 0);
  bytes.set(new TextEncoder().encode("ftypisom"), 4);
  bytes.set([0, 0, 2, 0], 12);
  bytes.set(new TextEncoder().encode("isomiso2"), 16);
  return bytes;
}

function routeCms(
  detail: Record<string, unknown>,
  searchList: unknown[] = [{ vod_id: 7, vod_name: "测试影片" }],
) {
  mocks.safeFetchText.mockImplementation(async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "cms.example") {
      return parsed.searchParams.get("ids") ? cms([detail]) : cms(searchList);
    }
    throw new Error("unexpected URL");
  });
}

beforeEach(() => {
  mocks.safeFetchText.mockReset();
  mocks.safeFetchSample.mockReset();
});

describe("dynamic VOD source check", () => {
  it("stops at a suggested media host without contacting media when no host is confirmed", async () => {
    routeCms({
      vod_id: 7,
      vod_play_url: [
        "线路一$http://insecure.example/a.m3u8",
        "线路二$https://user:pass@cdn.play.example/private.m3u8",
        "线路二B$https://@cdn.play.example/empty-user.m3u8",
        "线路三$https://cdn.play.example:8443/nondefault.m3u8",
        "线路三B$https://cdn.play.example./trailing-dot.m3u8",
        `线路四$https://CDN.PLAY.EXAMPLE:443/Drama/index.M3U8?${SECRET}`,
        "线路五$https://sub.cdn.play.example/other.m3u8",
      ].join("#"),
    });

    const result = await checkVod({ url: API, mediaHost: "", keyword: "测试影片" });

    expect(result.suggestedHost).toBe("cdn.play.example");
    expect(result.steps.map((step) => step.name)).toEqual([
      "MacCMS 搜索", "影片详情", "播放地址", "HLS 清单", "首分片",
    ]);
    expect(result.steps.slice(0, 3).every((step) => step.ok)).toBe(true);
    expect(result.steps[3]).toMatchObject({ ok: false });
    expect(result.steps[3].message).toContain("媒体主机");
    expect(result.steps[4]).toMatchObject({ ok: false, message: "未执行" });
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(2);
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
    for (const [, options] of mocks.safeFetchText.mock.calls) {
      expect(options).toMatchObject({ httpsOnly: true, maxRedirects: 0 });
    }
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
    expect(JSON.stringify(result)).not.toContain("cdn.play.example/");
  });

  it("checks search, detail, a same-host HLS playlist and an MPEG-TS first segment", async () => {
    routeCms({
      vod_id: "7",
      vod_play_url: `正片$https://cdn.play.example:443/show/index.m3u8?${SECRET}#备用$https://cdn.play.example/show/backup.m3u8`,
    });
    const baseFetch = mocks.safeFetchText.getMockImplementation()!;
    mocks.safeFetchText.mockImplementation(async (url, options) => {
      if (url.includes("/show/index.m3u8")) {
        return manifest(`#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nseg-1.ts?${SECRET}\n`, url);
      }
      return baseFetch(url, options);
    });
    mocks.safeFetchSample.mockResolvedValue(tsSample());

    const result = await checkVod({ url: API, mediaHost: "CDN.PLAY.EXAMPLE:443", keyword: "测试影片" });

    expect(result.steps.every((step) => step.ok)).toBe(true);
    expect(result.suggestedHost).toBeUndefined();
    expect(result.steps[4].message).toContain("MPEG-TS");
    expect(result.steps[4].message).toContain("仅格式检测");
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(3);
    expect(mocks.safeFetchSample).toHaveBeenCalledWith(`https://cdn.play.example/show/seg-1.ts?${SECRET}`);
    for (const [, options] of mocks.safeFetchText.mock.calls) {
      expect(options).toMatchObject({ httpsOnly: true, maxRedirects: 0 });
    }
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
    expect(JSON.stringify(result)).not.toContain("https://");
  });

  it("follows one same-host master playlist to a relative fMP4 segment", async () => {
    routeCms({
      vod_id: 7,
      vod_play_url: "正片$https://cdn.play.example/master/index.m3u8",
    });
    const baseFetch = mocks.safeFetchText.getMockImplementation()!;
    mocks.safeFetchText.mockImplementation(async (url, options) => {
      if (url.endsWith("/master/index.m3u8")) {
        return manifest("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow/media.m3u8", url);
      }
      if (url.endsWith("/master/low/media.m3u8")) {
        return manifest("#EXTM3U\n#EXTINF:4,\nchunks/first.m4s", url);
      }
      return baseFetch(url, options);
    });
    mocks.safeFetchSample.mockResolvedValue(ftypSample());

    const result = await checkVod({ url: API, mediaHost: "cdn.play.example", keyword: "测试影片" });

    expect(result.steps.every((step) => step.ok)).toBe(true);
    expect(result.steps[4].message).toContain("fMP4");
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(4);
    expect(mocks.safeFetchSample).toHaveBeenCalledWith("https://cdn.play.example/master/low/chunks/first.m4s");
  });

  it.each([
    ["subdomain", "sub.cdn.play.example"],
    ["host suffix", "cdn.play.example.attacker.test"],
    ["different host", "other.example"],
  ])("never relaxes confirmed host matching for a %s", async (_label, host) => {
    routeCms({ vod_id: 7, vod_play_url: `正片$https://${host}/index.m3u8?${SECRET}` });

    const result = await checkVod({ url: API, mediaHost: "cdn.play.example", keyword: "测试影片" });

    expect(result.steps[2].ok).toBe(false);
    expect(result.steps[2].message).toContain("精确匹配");
    expect(result.steps.slice(3).every((step) => step.message === "未执行")).toBe(true);
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(2);
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
  });

  it.each([
    "https://cdn.play.example/",
    "cdn.play.example/path",
    "cdn.play.example:8443",
    "cdn.play.example:",
    "@cdn.play.example",
    "user@cdn.play.example",
    "*.cdn.play.example",
  ])("rejects an invalid confirmed media host: %s", async (mediaHost) => {
    routeCms({ vod_id: 7, vod_play_url: "正片$https://cdn.play.example/index.m3u8" });

    const result = await checkVod({ url: API, mediaHost, keyword: "测试影片" });

    expect(result.steps[2]).toMatchObject({ ok: false });
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(2);
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
  });

  it("rejects a master variant on another host without requesting it", async () => {
    routeCms({ vod_id: 7, vod_play_url: "正片$https://cdn.play.example/index.m3u8" });
    const cmsFetch = mocks.safeFetchText.getMockImplementation()!;
    mocks.safeFetchText.mockImplementation(async (url, options) => {
      if (url.endsWith("/index.m3u8")) {
        return manifest("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://evil.example/variant.m3u8");
      }
      return cmsFetch(url, options);
    });

    const result = await checkVod({ url: API, mediaHost: "cdn.play.example", keyword: "测试影片" });

    expect(result.steps[3].ok).toBe(false);
    expect(result.steps[3].message).toContain("变体地址");
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(3);
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
  });

  it("rejects a first segment on another host without sampling it", async () => {
    routeCms({ vod_id: 7, vod_play_url: "正片$https://cdn.play.example/index.m3u8" });
    const cmsFetch = mocks.safeFetchText.getMockImplementation()!;
    mocks.safeFetchText.mockImplementation(async (url, options) => {
      if (url.endsWith("/index.m3u8")) {
        return manifest(`#EXTM3U\n#EXTINF:5,\nhttps://other.example/seg.ts?${SECRET}`);
      }
      return cmsFetch(url, options);
    });

    const result = await checkVod({ url: API, mediaHost: "cdn.play.example", keyword: "测试影片" });

    expect(result.steps[3].ok).toBe(false);
    expect(result.steps[3].message).toContain("分片地址");
    expect(result.steps[4]).toMatchObject({ ok: false, message: "未执行" });
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
  });

  it("rejects HTML, redirect errors and non-media samples without leaking upstream details", async () => {
    mocks.safeFetchText.mockResolvedValue({ text: "<!DOCTYPE html><html>login</html>", finalUrl: "" });
    const htmlSearch = await checkVod({ url: API, mediaHost: "", keyword: "测试" });
    expect(htmlSearch.steps[0].ok).toBe(false);
    expect(htmlSearch.steps[0].message).toContain("HTML");
    expect(htmlSearch.steps.slice(1).every((step) => step.message === "未执行")).toBe(true);
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(1);

    mocks.safeFetchText.mockReset();
    routeCms({ vod_id: 7, vod_play_url: "正片$https://cdn.play.example/index.m3u8" });
    const cmsFetch = mocks.safeFetchText.getMockImplementation()!;
    mocks.safeFetchText.mockImplementation(async (url, options) => {
      if (url.endsWith("/index.m3u8")) {
        throw new HttpError(502, "too_many_redirects", `redirected ${url}?${SECRET}`);
      }
      return cmsFetch(url, options);
    });
    const redirect = await checkVod({ url: API, mediaHost: "cdn.play.example", keyword: "测试" });
    expect(redirect.steps[3]).toMatchObject({ ok: false });
    expect(redirect.steps[3].message).toContain("重定向");
    expect(JSON.stringify(redirect)).not.toContain("do-not-leak");

    mocks.safeFetchText.mockReset();
    routeCms({ vod_id: 7, vod_play_url: "正片$https://cdn.play.example/index.m3u8" });
    const cmsFetchAgain = mocks.safeFetchText.getMockImplementation()!;
    mocks.safeFetchText.mockImplementation(async (url, options) => {
      if (url.endsWith("/index.m3u8")) {
        return manifest("#EXTM3U\n#EXTINF:4,\nseg.ts");
      }
      return cmsFetchAgain(url, options);
    });
    mocks.safeFetchSample.mockResolvedValue(new TextEncoder().encode("<!DOCTYPE html><html>bad gateway</html>"));
    const fakeSample = await checkVod({ url: API, mediaHost: "cdn.play.example", keyword: "测试" });
    expect(fakeSample.steps[4].ok).toBe(false);
    expect(fakeSample.steps[4].message).toContain("HTML");
    expect(JSON.stringify(fakeSample)).not.toContain("bad gateway");
  });

  it("accepts M2TS packet alignment but rejects WebM or short random bytes", async () => {
    routeCms({ vod_id: 7, vod_play_url: "正片$https://cdn.play.example/index.m3u8" });
    const cmsFetch = mocks.safeFetchText.getMockImplementation()!;
    mocks.safeFetchText.mockImplementation(async (url, options) => {
      if (url.endsWith("/index.m3u8")) return manifest("#EXTM3U\n#EXTINF:4,\nseg.ts");
      return cmsFetch(url, options);
    });

    mocks.safeFetchSample.mockResolvedValue(tsSample(3, 4));
    const m2ts = await checkVod({ url: API, mediaHost: "cdn.play.example", keyword: "测试" });
    expect(m2ts.steps[4].ok).toBe(true);

    mocks.safeFetchSample.mockResolvedValue(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6]));
    const webm = await checkVod({ url: API, mediaHost: "cdn.play.example", keyword: "测试" });
    expect(webm.steps[4].ok).toBe(false);
    expect(webm.steps[4].message).toContain("MPEG-TS 或 fMP4");

    const singlePacketBytes = new Uint8Array(188);
    singlePacketBytes[0] = 0x47;
    mocks.safeFetchSample.mockResolvedValue(singlePacketBytes);
    const singlePacket = await checkVod({ url: API, mediaHost: "cdn.play.example", keyword: "测试" });
    expect(singlePacket.steps[4].ok).toBe(true);

    mocks.safeFetchSample.mockResolvedValue(new Uint8Array([0x47]));
    const short = await checkVod({ url: API, mediaHost: "cdn.play.example", keyword: "测试" });
    expect(short.steps[4].ok).toBe(false);
  });

  it("stops on missing IDs or malformed CMS responses and validates inputs before network access", async () => {
    mocks.safeFetchText.mockResolvedValue(cms([{ vod_id: "not-a-number", vod_name: "x" }]));
    const missing = await checkVod({ url: API, mediaHost: "", keyword: "测试" });
    expect(missing.steps[0]).toMatchObject({ ok: false, message: "搜索未返回可用影片" });
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(1);

    mocks.safeFetchText.mockReset();
    mocks.safeFetchText.mockResolvedValue({ text: "{\"list\": \"raw upstream detail\"}", finalUrl: "" });
    const malformed = await checkVod({ url: API, mediaHost: "", keyword: "测试" });
    expect(malformed.steps[0].ok).toBe(false);
    expect(JSON.stringify(malformed)).not.toContain("raw upstream detail");

    mocks.safeFetchText.mockReset();
    const emptyKeyword = await checkVod({ url: API, mediaHost: "", keyword: "   " });
    expect(emptyKeyword.steps[0]).toMatchObject({ ok: false });
    const invalidBase = await checkVod({ url: "http://127.0.0.1/api.php/provide/vod/", mediaHost: "", keyword: "测试" });
    expect(invalidBase.steps[0]).toMatchObject({ ok: false });
    expect(mocks.safeFetchText).not.toHaveBeenCalled();
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
  });
});
