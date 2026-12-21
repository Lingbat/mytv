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

import { checkVod } from "../../src/worker/lib/vod-check";

const API = "https://cms.example/api.php/provide/vod/at/xml/";

function xmlVideo(detail = false) {
  return `<rss version="5.1"><list page="1" pagecount="1"><video><id>7</id><name>XML 测试影片</name><type>动作片</type>${
    detail
      ? `<dl><dd flag="xm">正片$https://cdn.play.example/show/index.m3u8</dd></dl>`
      : ""
  }</video></list></rss>`;
}

function tsSample(packetCount = 3): Uint8Array {
  const bytes = new Uint8Array(packetCount * 188);
  for (let i = 0; i < packetCount; i += 1) bytes[i * 188] = 0x47;
  return bytes;
}

beforeEach(() => {
  mocks.safeFetchText.mockReset();
  mocks.safeFetchSample.mockReset();
});

describe("MacCMS XML dynamic VOD check", () => {
  it("uses the same search, detail, playback, HLS and segment checks for XML", async () => {
    mocks.safeFetchText.mockImplementation(async (url) => {
      if (url.includes("/show/index.m3u8")) {
        return { text: "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nseg-1.ts\n", finalUrl: url };
      }
      const parsed = new URL(url);
      if (parsed.hostname === "cms.example") {
        return { text: xmlVideo(!!parsed.searchParams.get("ids")), finalUrl: "" };
      }
      throw new Error("unexpected URL");
    });
    mocks.safeFetchSample.mockResolvedValue(tsSample());

    const result = await checkVod({ url: API, mediaHost: "cdn.play.example", keyword: "XML 测试影片" });

    expect(result.steps.every(step => step.ok)).toBe(true);
    expect(result.steps[0].name).toBe("MacCMS 搜索");
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(3);
    expect(mocks.safeFetchSample).toHaveBeenCalledWith("https://cdn.play.example/show/seg-1.ts");
  });

  it("rejects a list-only XML root with the same structure contract as playback", async () => {
    mocks.safeFetchText.mockResolvedValue({
      text: `<list><video><id>7</id><name>根节点错误</name></video></list>`,
      finalUrl: API,
    });
    const result = await checkVod({ url: API, mediaHost: "", keyword: "测试" });
    expect(result.steps[0].ok).toBe(false);
    expect(result.steps[0].message).toContain("MacCMS");
  });

  it("rejects DTD and external-entity XML without leaking upstream content", async () => {
    mocks.safeFetchText.mockResolvedValue({
      text: `<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///private-secret">]><rss><list/></rss>`,
      finalUrl: "",
    });
    const result = await checkVod({ url: API, mediaHost: "", keyword: "测试" });
    expect(result.steps[0].ok).toBe(false);
    expect(result.steps[0].message).toContain("MacCMS");
    expect(JSON.stringify(result)).not.toContain("private-secret");
    expect(mocks.safeFetchSample).not.toHaveBeenCalled();
  });
});
