import { beforeEach, describe, expect, it, vi } from "vitest";

interface FetchOptions {
  httpsOnly?: boolean;
  maxRedirects?: number;
  maxBytes?: number;
  timeoutMs?: number;
}

interface FetchResult {
  text: string;
  finalUrl?: string;
}

const mocks = vi.hoisted(() => ({
  safeFetchText: vi.fn(async (_url: string, _options?: FetchOptions): Promise<FetchResult> => ({
    text: "",
    finalUrl: "",
  })),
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
import { providers } from "../../src/worker/lib/vod-builtins";
import { discoverVodMediaHosts } from "../../src/worker/lib/vod-host-discovery";

const API = "https://cms.example/api.php/provide/vod/";
const SECRET = "sig=do-not-leak";
const KNOWN_BAIDU_HOSTS = [
  "b3.bdzybf22.com",
  "tsb3.bdzybf22.com",
  "b2.bdzybf22.com",
  "vod6.bdzybf11.com",
];
const CMS_OPTIONS = {
  httpsOnly: true,
  maxRedirects: 0,
  maxBytes: 3 * 1024 * 1024,
  timeoutMs: 12_000,
};
const HLS_OPTIONS = {
  httpsOnly: true,
  maxRedirects: 0,
  maxBytes: 64 * 1024,
  timeoutMs: 3_500,
};

function cms(list: unknown[]): FetchResult {
  return { text: JSON.stringify({ code: 1, list }), finalUrl: "" };
}

function manifest(text: string, finalUrl: string): FetchResult {
  return { text, finalUrl };
}

async function caughtError(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    return error as HttpError;
  }
  throw new Error("expected request to fail");
}

beforeEach(() => {
  mocks.safeFetchText.mockReset();
  mocks.safeFetchSample.mockReset();
});

describe("discoverVodMediaHosts", () => {
  it("extracts ordered metadata hosts, filters unsafe candidates and keeps at most four without reading MP4 manifests", async () => {
    const rows = [
      {
        vod_play_url: [
          `线路一$http://insecure.example/video.mp4?${SECRET}`,
          `线路二$https://user:pass@auth.example/video.mp4?${SECRET}`,
          `线路三$https://@empty-user.example/video.mp4?${SECRET}`,
          `线路四$https://port.example:8443/video.mp4?${SECRET}`,
          `线路五$https://trailing.example./video.mp4?${SECRET}`,
          `线路六$https://127.0.0.1/private.mp4?${SECRET}`,
          `线路七$https://10.0.0.1/private.mp4?${SECRET}`,
          `线路八$https://*.wild.example/video.mp4?${SECRET}`,
          `线路九$https://FIRST.EXAMPLE/video.mp4?${SECRET}&amp;quality=1`,
          `线路十$https://second.example:443/clip.MP4?${SECRET}`,
          `线路十一$https://third.example/third.mp4?${SECRET}`,
          `线路十二$https://fourth.example/fourth.mp4?${SECRET}`,
        ].join("#"),
      },
      {
        vod_play_url: [
          `线路一$https://first.example/duplicate.mp4?${SECRET}`,
          `线路二$https://fifth.example/fifth.mp4?${SECRET}`,
        ].join("#") + `$$$线路三$https://sixth.example/sixth.mp4?${SECRET}`,
      },
    ];
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "cms.example" && parsed.searchParams.get("ac") === "detail") {
        return cms(rows);
      }
      throw new Error("unexpected request");
    });

    const result = await discoverVodMediaHosts({ url: API });

    expect(result).toEqual({
      mediaHosts: ["first.example", "second.example", "third.example", "fourth.example"],
      metadataHosts: ["first.example", "second.example", "third.example", "fourth.example"],
      manifestHosts: [],
      manifestsRead: 0,
    });
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(1);
    const [cmsUrl, cmsOptions] = mocks.safeFetchText.mock.calls[0];
    const parsedCmsUrl = new URL(cmsUrl);
    expect(parsedCmsUrl.origin + parsedCmsUrl.pathname).toBe(API);
    expect(parsedCmsUrl.searchParams.get("ac")).toBe("detail");
    expect(parsedCmsUrl.searchParams.get("pg")).toBe("1");
    expect(cmsOptions).toEqual(CMS_OPTIONS);
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
    expect(JSON.stringify(result)).not.toContain("https://");
  });

  it("discovers an absolute tsb3 segment host from a b3 playlist and puts the metadata host first", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "cms.example") {
        return cms([{ vod_play_url: `正片$https://b3.bdzybf22.com/live/index.m3u8?${SECRET}` }]);
      }
      if (parsed.hostname === "b3.bdzybf22.com") {
        return manifest(
          [
            "#EXTM3U",
            "#EXT-X-TARGETDURATION:6",
            "#EXTINF:6,",
            `https://tsb3.bdzybf22.com/seg/one.ts?${SECRET}`,
            "#EXTINF:6,",
            `seg/two.ts?${SECRET}`,
          ].join("\n"),
          url,
        );
      }
      throw new Error("unexpected media request");
    });

    const result = await discoverVodMediaHosts({ url: API });

    expect(result.mediaHosts).toEqual(["b3.bdzybf22.com", "tsb3.bdzybf22.com"]);
    expect(result.metadataHosts).toEqual(["b3.bdzybf22.com"]);
    expect(result.manifestHosts).toEqual(["tsb3.bdzybf22.com", "b3.bdzybf22.com"]);
    expect(result.manifestsRead).toBe(1);
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(2);
    expect(mocks.safeFetchText.mock.calls[1][1]).toEqual(HLS_OPTIONS);
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
    expect(JSON.stringify(result)).not.toContain("https://");
  });

  it("puts a manifest-confirmed host second ahead of secondary metadata hosts", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "cms.example") {
        return cms([{
          vod_play_url: [
            `一$https://b3.bdzybf22.com/live/index.m3u8?${SECRET}`,
            `二$https://vod6.bdzybf11.com/live/index.m3u8?${SECRET}`,
            `三$https://b2.bdzybf22.com/live/index.m3u8?${SECRET}`,
          ].join("#"),
        }]);
      }
      if (parsed.hostname === "b3.bdzybf22.com") {
        return manifest(
          ["#EXTM3U", "#EXTINF:4,", `https://tsb3.bdzybf22.com/seg/one.ts?${SECRET}`].join("\n"),
          url,
        );
      }
      throw new HttpError(502, "source_fetch_timeout", `timeout ${url}?${SECRET}`);
    });

    const result = await discoverVodMediaHosts({ url: API });

    expect(result.metadataHosts).toEqual([
      "b3.bdzybf22.com",
      "vod6.bdzybf11.com",
      "b2.bdzybf22.com",
    ]);
    expect(result.manifestHosts).toEqual(["tsb3.bdzybf22.com"]);
    expect(result.mediaHosts).toEqual([
      "b3.bdzybf22.com",
      "tsb3.bdzybf22.com",
      "vod6.bdzybf11.com",
      "b2.bdzybf22.com",
    ]);
    expect(result.manifestsRead).toBe(1);
    expect(result.fallback).toBeUndefined();
  });

  it("follows one master variant, discovers URI attribute hosts and never fetches segments or recurses", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "cms.example") {
        return cms([{ vod_play_url: `正片$https://master.example/live/master.m3u8?${SECRET}` }]);
      }
      if (parsed.hostname === "master.example") {
        return manifest(
          [
            "#EXTM3U",
            "#EXT-X-STREAM-INF:BANDWIDTH=800000",
            `//variant.example/low/index.m3u8?${SECRET}`,
          ].join("\n"),
          url,
        );
      }
      if (parsed.hostname === "variant.example") {
        return manifest(
          [
            "#EXTM3U",
            `#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/key.bin?${SECRET}"`,
            "#EXTINF:4,",
            `https://segments.example/seg/one.ts?${SECRET}`,
            `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",URI="https://audio.example/audio.m3u8?${SECRET}"`,
            "#EXTINF:4,",
            `relative-seg.ts?${SECRET}`,
          ].join("\n"),
          url,
        );
      }
      throw new Error("unexpected segment or nested manifest request");
    });

    const result = await discoverVodMediaHosts({ url: API });

    expect(result.metadataHosts).toEqual(["master.example"]);
    expect(result.manifestHosts).toEqual([
      "variant.example",
      "keys.example",
      "segments.example",
      "audio.example",
    ]);
    expect(result.mediaHosts).toEqual([
      "master.example",
      "variant.example",
      "keys.example",
      "segments.example",
    ]);
    expect(result.manifestsRead).toBe(2);
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(3);
    expect(mocks.safeFetchText.mock.calls[1][1]).toEqual(HLS_OPTIONS);
    expect(mocks.safeFetchText.mock.calls[2][1]).toEqual(HLS_OPTIONS);
    for (const [, options] of mocks.safeFetchText.mock.calls) {
      expect(options).toMatchObject({ httpsOnly: true, maxRedirects: 0 });
    }
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
    expect(JSON.stringify(result)).not.toContain("https://");
  });

  it("caps distinct manifest hosts at two and total manifest requests at three", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "cms.example") {
        return cms([{
          vod_play_url: [
            `一$https://a.example/master.m3u8?${SECRET}`,
            `二$https://b.example/live.m3u8?${SECRET}`,
            `三$https://c.example/live.m3u8?${SECRET}`,
          ].join("#"),
        }]);
      }
      if (parsed.hostname === "a.example") {
        return manifest(
          ["#EXTM3U", "#EXT-X-STREAM-INF:BANDWIDTH=800000", `https://v.example/a-variant.m3u8?${SECRET}`].join("\n"),
          url,
        );
      }
      if (parsed.hostname === "v.example") {
        return manifest(["#EXTM3U", "#EXTINF:4,", "segment.ts"].join("\n"), url);
      }
      if (parsed.hostname === "b.example") {
        return manifest(["#EXTM3U", "#EXTINF:4,", `https://cdn-b.example/segment.ts?${SECRET}`].join("\n"), url);
      }
      throw new Error("unexpected request");
    });

    const result = await discoverVodMediaHosts({ url: API });
    const requested = mocks.safeFetchText.mock.calls.map(([url]) => new URL(url).hostname);

    expect(requested).toEqual(["cms.example", "a.example", "v.example", "b.example"]);
    expect(result.metadataHosts).toEqual(["a.example", "b.example", "c.example"]);
    expect(result.manifestHosts).toEqual(["v.example", "cdn-b.example"]);
    expect(result.mediaHosts).toEqual(["a.example", "v.example", "cdn-b.example", "b.example"]);
    expect(result.manifestsRead).toBe(3);
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
  });

  it("falls back to the verified Baidu media hosts when both CMS reads fail", async () => {
    mocks.safeFetchText.mockRejectedValue(
      new HttpError(502, "source_fetch_failed", `upstream failed ${providers.bd.base}?${SECRET}`),
    );

    const result = await discoverVodMediaHosts({ url: providers.bd.base });

    expect(result).toEqual({
      mediaHosts: KNOWN_BAIDU_HOSTS,
      metadataHosts: [],
      manifestHosts: [],
      manifestsRead: 0,
      fallback: true,
    });
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(2);
    expect(mocks.safeFetchText.mock.calls.every(([url]) =>
      new URL(url).hostname === "api.apibdzy.com")).toBe(true);
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
    expect(JSON.stringify(result)).not.toContain("https://");
  });

  it("merges verified Baidu hosts ahead of secondary metadata when manifest confirmation fails", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "api.apibdzy.com") {
        return cms([{
          vod_play_url: [
            `正片$https://b3.bdzybf22.com/live/index.m3u8?${SECRET}`,
            `备用$https://vod6.bdzybf11.com/live/index.m3u8?${SECRET}`,
            `备用二$https://b2.bdzybf22.com/live/index.m3u8?${SECRET}`,
          ].join("#"),
        }]);
      }
      throw new HttpError(502, "source_fetch_timeout", `timeout ${url}?${SECRET}`);
    });

    const result = await discoverVodMediaHosts({ url: providers.bd.base });

    expect(result).toEqual({
      mediaHosts: [
        "b3.bdzybf22.com",
        "tsb3.bdzybf22.com",
        "b2.bdzybf22.com",
        "vod6.bdzybf11.com",
      ],
      metadataHosts: [
        "b3.bdzybf22.com",
        "vod6.bdzybf11.com",
        "b2.bdzybf22.com",
      ],
      manifestHosts: [],
      manifestsRead: 0,
      fallback: true,
    });
    expect(result.mediaHosts[1]).toBe("tsb3.bdzybf22.com");
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
  });

  it("throws a redacted 422 error when all manifest reads fail", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "cms.example") {
        return cms([{ vod_play_url: `正片$https://cdn.play.example/index.m3u8?${SECRET}` }]);
      }
      throw new HttpError(502, "source_fetch_timeout", `timeout https://cdn.play.example/index.m3u8?${SECRET}`);
    });

    const error = await caughtError(discoverVodMediaHosts({ url: API }));

    expect(error.status).toBe(422);
    expect(error.code).toBe("vod_media_host_unresolved");
    expect(error.message).toBe(
      "已从 CMS 获取播放地址，但读取 HLS 清单确认媒体主机失败，请稍后重试",
    );
    expect(error.message).not.toContain("do-not-leak");
    expect(error.message).not.toContain("https://");
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(2);
    expect(mocks.safeFetchText.mock.calls[1][1]).toEqual(HLS_OPTIONS);
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
  });

  it("rejects HTML or non-EXTM3U playlist responses without returning a partial result", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "cms.example") {
        return cms([{ vod_play_url: `正片$https://cdn.play.example/index.m3u8?${SECRET}` }]);
      }
      return manifest(`<!doctype html><html><body>bad gateway ${SECRET}</body></html>`, url);
    });

    const error = await caughtError(discoverVodMediaHosts({ url: API }));

    expect(error).toMatchObject({
      status: 422,
      code: "vod_media_host_unresolved",
      message: "已从 CMS 获取播放地址，但读取 HLS 清单确认媒体主机失败，请稍后重试",
    });
    expect(error.message).not.toContain("bad gateway");
    expect(error.message).not.toContain("do-not-leak");
  });

  it("throws the no-candidate 422 error when CMS returns only unsafe or unsupported URLs", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      if (new URL(url).hostname === "cms.example") {
        return cms([{
          vod_play_url: [
            `一$http://insecure.example/video.mp4?${SECRET}`,
            `二$https://user:pass@auth.example/video.mp4?${SECRET}`,
            `三$https://127.0.0.1/private.m3u8?${SECRET}`,
            `四$https://cdn.play.example/not-media.flv?${SECRET}`,
          ].join("#"),
        }]);
      }
      throw new Error("unexpected request");
    });

    const error = await caughtError(discoverVodMediaHosts({ url: API }));

    expect(error).toMatchObject({
      status: 422,
      code: "vod_media_host_unresolved",
      message: "CMS 未返回可自动识别的 HTTPS m3u8/mp4 播放地址",
    });
    expect(error.message).not.toContain("do-not-leak");
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(1);
    expect(mocks.safeFetchText.mock.calls[0][1]).toEqual(CMS_OPTIONS);
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
  });

  it("returns a redacted diagnostic 502 when both CMS metadata requests fail", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.searchParams.get("ac") === "detail") {
        throw new HttpError(502, "source_dns_unavailable", `DoH lookup failed for ${url}?${SECRET}`);
      }
      throw new HttpError(504, "source_fetch_timeout", `upstream timeout ${url}?${SECRET}`);
    });

    const error = await caughtError(discoverVodMediaHosts({ url: API }));

    expect(error.status).toBe(502);
    expect(error.code).toBe("vod_media_host_unresolved");
    expect(error.message).toBe(
      "读取该来源 CMS 元数据失败（域名安全预检暂不可用、请求超时），请稍后重试",
    );
    expect(error.details).toBeUndefined();
    expect(error.message).not.toContain("do-not-leak");
    expect(error.message).not.toContain("https://");
    expect(error.message).not.toContain("source_dns_unavailable");
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(2);
    expect(new URL(mocks.safeFetchText.mock.calls[0][0]).searchParams.get("ac")).toBe("detail");
    expect(new URL(mocks.safeFetchText.mock.calls[1][0]).searchParams.get("ac")).toBe("videolist");
    expect(mocks.safeFetchText.mock.calls[0][1]).toEqual(CMS_OPTIONS);
    expect(mocks.safeFetchText.mock.calls[1][1]).toEqual(CMS_OPTIONS);
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
  });

  it("deduplicates CMS failure reasons and maps parse errors safely", async () => {
    mocks.safeFetchText.mockRejectedValue(
      new HttpError(502, "source_dns_unavailable", `DoH failed ${API}?${SECRET}`),
    );
    const duplicate = await caughtError(discoverVodMediaHosts({ url: API }));
    expect(duplicate.message).toBe(
      "读取该来源 CMS 元数据失败（域名安全预检暂不可用），请稍后重试",
    );
    expect(duplicate.message).not.toContain("do-not-leak");

    mocks.safeFetchText.mockResolvedValue({ text: "{not-json", finalUrl: "" });
    const parseError = await caughtError(discoverVodMediaHosts({ url: API }));
    expect(parseError.status).toBe(502);
    expect(parseError.message).toBe("读取该来源 CMS 元数据失败（响应解析失败），请稍后重试");
    expect(parseError.message).not.toContain("not-json");
  });

  it("retries videolist once when detail returns zero rows", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname !== "cms.example") throw new Error("unexpected request");
      if (parsed.searchParams.get("ac") === "detail") return cms([]);
      if (parsed.searchParams.get("ac") === "videolist") {
        return cms([{ vod_play_url: `正片$https://cdn.play.example/video.mp4?${SECRET}` }]);
      }
      throw new Error("unexpected CMS action");
    });

    const result = await discoverVodMediaHosts({ url: API });

    expect(result.mediaHosts).toEqual(["cdn.play.example"]);
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(2);
    expect(new URL(mocks.safeFetchText.mock.calls[0][0]).searchParams.get("ac")).toBe("detail");
    expect(new URL(mocks.safeFetchText.mock.calls[1][0]).searchParams.get("ac")).toBe("videolist");
    expect(new URL(mocks.safeFetchText.mock.calls[1][0]).searchParams.get("pg")).toBe("1");
  });

  it("returns no-candidate 422 when detail succeeds empty and videolist fails", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname !== "cms.example") throw new Error("unexpected request");
      if (parsed.searchParams.get("ac") === "detail") return cms([]);
      throw new HttpError(502, "source_fetch_timeout", `timeout ${API}?${SECRET}`);
    });

    const error = await caughtError(discoverVodMediaHosts({ url: API }));

    expect(error.status).toBe(422);
    expect(error.code).toBe("vod_media_host_unresolved");
    expect(error.message).toBe("CMS 未返回可自动识别的 HTTPS m3u8/mp4 播放地址");
    expect(error.message).not.toContain("do-not-leak");
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(2);
    expect(new URL(mocks.safeFetchText.mock.calls[0][0]).searchParams.get("ac")).toBe("detail");
    expect(new URL(mocks.safeFetchText.mock.calls[1][0]).searchParams.get("ac")).toBe("videolist");
  });

  it("returns no-candidate 422 when detail fails but videolist succeeds empty", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname !== "cms.example") throw new Error("unexpected request");
      if (parsed.searchParams.get("ac") === "detail") {
        throw new HttpError(502, "source_dns_unavailable", `DoH failed ${SECRET}`);
      }
      return cms([]);
    });

    const error = await caughtError(discoverVodMediaHosts({ url: API }));

    expect(error.status).toBe(422);
    expect(error.code).toBe("vod_media_host_unresolved");
    expect(error.message).toBe("CMS 未返回可自动识别的 HTTPS m3u8/mp4 播放地址");
    expect(error.message).not.toContain("do-not-leak");
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(2);
    expect(new URL(mocks.safeFetchText.mock.calls[0][0]).searchParams.get("ac")).toBe("detail");
    expect(new URL(mocks.safeFetchText.mock.calls[1][0]).searchParams.get("ac")).toBe("videolist");
  });

  it("rejects an invalid CMS endpoint before network access without leaking the URL", async () => {
    const error = await caughtError(discoverVodMediaHosts({
      url: `http://cms.example/api.php/provide/vod/?${SECRET}`,
    }));

    expect(error.status).toBe(400);
    expect(error.code).toBe("invalid_vod_source_url");
    expect(error.message).not.toContain("do-not-leak");
    expect(error.message).not.toContain("http://");
    expect(mocks.safeFetchText).not.toHaveBeenCalled();
  });
});
