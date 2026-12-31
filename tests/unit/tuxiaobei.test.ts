import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import { HttpError } from "../../src/worker/lib/http";
import type { SafeFetchOptions } from "../../src/worker/lib/safe-fetch";

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(async () => ({ user: { id: "user-1" } })),
  safeFetchText: vi.fn(),
}));

vi.mock("../../src/worker/lib/session", () => ({ requireAuth: mocks.requireAuth }));
vi.mock("../../src/worker/lib/safe-fetch", () => ({ safeFetchText: mocks.safeFetchText }));

import { TUXIAOBEI_PATH, tuxiaobeiRoutes } from "../../src/worker/routes/tuxiaobei";

const env = {} as Env;
const SITE = "https://www.tuxiaobei.com";
const SEARCH_OPTIONS = {
  httpsOnly: true,
  maxRedirects: 1,
  userAgent: "MyTV-Tuxiaobei/1.0",
  validateUrl: expect.any(Function),
};

function htmlResponse(text: string, finalUrl: string, contentType = "text/html; charset=utf-8") {
  return { text, finalUrl, contentType };
}

function mockFetchHtml(result: ReturnType<typeof htmlResponse>) {
  mocks.safeFetchText.mockImplementationOnce(
    async (_url: string, options?: SafeFetchOptions) => {
      options?.validateUrl?.(new URL(result.finalUrl));
      return result;
    },
  );
}

function request(path: string, init?: RequestInit): Request {
  return new Request(`https://mytv.test${path}`, init);
}

beforeEach(() => {
  mocks.requireAuth.mockReset();
  mocks.requireAuth.mockResolvedValue({ user: { id: "user-1" } });
  mocks.safeFetchText.mockReset();
});

describe("tuxiaobeiRoutes", () => {
  it("only matches the fixed path and authenticated GET", async () => {
    expect(await tuxiaobeiRoutes(request("/api/other"), env, "/api/other")).toBeNull();
    expect(mocks.requireAuth).not.toHaveBeenCalled();

    await expect(
      tuxiaobeiRoutes(request(TUXIAOBEI_PATH, { method: "POST" }), env, TUXIAOBEI_PATH),
    ).rejects.toMatchObject({ status: 405, code: "method_not_allowed" });
    expect(mocks.requireAuth).not.toHaveBeenCalled();

    mocks.requireAuth.mockRejectedValueOnce(new HttpError(401, "unauthorized", "请先登录"));
    await expect(
      tuxiaobeiRoutes(request(`${TUXIAOBEI_PATH}?q=test`), env, TUXIAOBEI_PATH),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    expect(mocks.safeFetchText).not.toHaveBeenCalled();
  });

  it("fetches the fixed search page and returns only minimal static HTML entries", async () => {
    mockFetchHtml(
      htmlResponse(
        `
          <!-- <a href="/play/999"><p class="tit">评论假项</p></a> -->
          <script>var fake = '<a href="/play/998"><p class="tit">脚本假项</p></a>';</script>
          <a href="/play/1037"><p class="tit">数鸭子 &amp; 儿歌</p></a>
          <a href="https://www.tuxiaobei.com/play/2389"><p class="tit"><span>蚂蚁搬家</span></p></a>
          <a href="/play/1037"><p class="tit">重复项</p></a>
          <a href="https://evil.test/play/777"><p class="tit">外站</p></a>
          <a href="/play/778?next=https://evil.test"><p class="tit">带参数</p></a>
        `,
        `${SITE}/search/%e6%95%b0%20%e9%b8%ad%e5%ad%90`,
      ),
    );

    const response = await tuxiaobeiRoutes(
      request(`${TUXIAOBEI_PATH}?q=${encodeURIComponent("数 鸭子")}`),
      env,
      TUXIAOBEI_PATH,
    );

    expect(mocks.requireAuth).toHaveBeenCalledTimes(1);
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(1);
    expect(mocks.safeFetchText).toHaveBeenCalledWith(
      `${SITE}/search/%E6%95%B0%20%E9%B8%AD%E5%AD%90`,
      SEARCH_OPTIONS,
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(await response?.json()).toEqual({
      list: [
        { id: "1037", name: "数鸭子 & 儿歌" },
        { id: "2389", name: "蚂蚁搬家" },
      ],
      more: false,
    });
  });

  it("accepts a same-origin canonical 小星星 redirect and returns target results", async () => {
    mockFetchHtml(
      htmlResponse(
        `
          <div class="location"><span><a>搜索:小星星</a></span></div>
          <ul class="imgList all_img">
            <li><a href="/play/1311"><p class="tit">小星星</p></a></li>
            <li><a href="/play/2384"><p class="tit">小星星(新)</p></a></li>
          </ul>
        `,
        `${SITE}/search/%e5%b0%8f%e6%98%9f%e6%98%9f`,
      ),
    );

    const response = await tuxiaobeiRoutes(
      request(`${TUXIAOBEI_PATH}?q=${encodeURIComponent("小星星")}`),
      env,
      TUXIAOBEI_PATH,
    );

    expect(mocks.safeFetchText).toHaveBeenCalledWith(
      `${SITE}/search/%E5%B0%8F%E6%98%9F%E6%98%9F`,
      SEARCH_OPTIONS,
    );
    expect(await response?.json()).toEqual({
      list: [
        { id: "1311", name: "小星星" },
        { id: "2384", name: "小星星(新)" },
      ],
      more: false,
    });
  });

  it.each([`${TUXIAOBEI_PATH}?q=`, TUXIAOBEI_PATH])(
    "uses the fixed /animate page for an empty q (%s)",
    async (path) => {
      mockFetchHtml(
        htmlResponse(
          `
            <a href="/play/1037"><p class="tit">数鸭子</p></a>
            <a href="/play/2389"><p class="tit">蚂蚁搬家</p></a>
            <a href="/play/1037"><p class="tit">重复推荐</p></a>
          `,
          `${SITE}/animate`,
        ),
      );

      const response = await tuxiaobeiRoutes(request(path), env, TUXIAOBEI_PATH);
      expect(mocks.safeFetchText).toHaveBeenCalledWith(
        `${SITE}/animate`,
        SEARCH_OPTIONS,
      );
      expect(await response?.json()).toEqual({
        list: [
          { id: "1037", name: "数鸭子" },
          { id: "2389", name: "蚂蚁搬家" },
        ],
        more: false,
      });
    },
  );

  it("parses detail metadata from static JSON-LD without fetching media", async () => {
    const mediaUrl = "https://resource-cdn.tuxiaobei.com/video/f7/eb/f7eb8e025565ec70a46efc2d1636d10e.mp4";
    const jsonLd = JSON.stringify({
      title: "数鸭子",
      data: {
        VideoObject: [
          {
            encodingFormat: "mp4",
            contentUrl: mediaUrl,
            headline: "数鸭子儿歌",
            thumbnail: { contentUrl: "https://resource-cdn.tuxiaobei.com/video/poster.png" },
          },
        ],
      },
    });
    mockFetchHtml(
      htmlResponse(
        `
          <script>var playUrl = '/play/get-url?id=1037'; var fake = 'https://resource-cdn.tuxiaobei.com/video/fake.mp4';</script>
          <script type="application/ld+json">${jsonLd}</script>
        `,
        `${SITE}/play/1037`,
      ),
    );

    const response = await tuxiaobeiRoutes(
      request(`${TUXIAOBEI_PATH}?id=1037`),
      env,
      TUXIAOBEI_PATH,
    );

    expect(mocks.safeFetchText).toHaveBeenCalledTimes(1);
    expect(mocks.safeFetchText).toHaveBeenCalledWith(
      `${SITE}/play/1037`,
      SEARCH_OPTIONS,
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(await response?.json()).toEqual({ id: "1037", name: "数鸭子", url: mediaUrl });
  });

  it("rejects redirects that leave the requested canonical search target", async () => {
    const invalidFinalUrls = [
      `${SITE}/animate`,
      `${SITE}/`,
      `${SITE}/search/${encodeURIComponent("别的")}`,
      `${SITE}/search/${encodeURIComponent("小星星")}?from=search`,
      `https://evil.test/search/${encodeURIComponent("小星星")}`,
    ];
    for (const finalUrl of invalidFinalUrls) {
      mockFetchHtml(
        htmlResponse(
          `<a href="/play/1037"><p class="tit">推荐而非目标</p></a>`,
          finalUrl,
        ),
      );
      await expect(
        tuxiaobeiRoutes(
          request(`${TUXIAOBEI_PATH}?q=${encodeURIComponent("小星星")}`),
          env,
          TUXIAOBEI_PATH,
        ),
      ).rejects.toMatchObject({ status: 502, code: "tuxiaobei_invalid_response" });
    }
  });

  it("rejects a detail redirect to a different video id", async () => {
    const jsonLd = JSON.stringify({
      title: "小星星",
      data: {
        VideoObject: [{
          encodingFormat: "mp4",
          contentUrl: "https://resource-cdn.tuxiaobei.com/video/f7/eb/f7eb8e025565ec70a46efc2d1636d10e.mp4",
        }],
      },
    });
    mockFetchHtml(
      htmlResponse(
        `<script type="application/ld+json">${jsonLd}</script>`,
        `${SITE}/play/2384`,
      ),
    );
    await expect(
      tuxiaobeiRoutes(request(`${TUXIAOBEI_PATH}?id=1311`), env, TUXIAOBEI_PATH),
    ).rejects.toMatchObject({ status: 502, code: "tuxiaobei_invalid_response" });
  });

  it("rejects invalid query combinations before any upstream request", async () => {
    const invalidPaths = [
      `${TUXIAOBEI_PATH}?q=test&id=1037`,
      `${TUXIAOBEI_PATH}?id=abc`,
      `${TUXIAOBEI_PATH}?id=`,
      `${TUXIAOBEI_PATH}?id=1&id=2`,
      `${TUXIAOBEI_PATH}?q=a&q=b`,
      `${TUXIAOBEI_PATH}?q=test&url=https://evil.test`,
      `${TUXIAOBEI_PATH}?q=${"a".repeat(81)}`,
      `${TUXIAOBEI_PATH}?q=.`,
      `${TUXIAOBEI_PATH}?q=..`,
      `${TUXIAOBEI_PATH}?q=%2E%2E`,
      `${TUXIAOBEI_PATH}?q=%00`,
    ];
    for (const path of invalidPaths) {
      await expect(tuxiaobeiRoutes(request(path), env, TUXIAOBEI_PATH)).rejects.toMatchObject({
        status: 400,
        code: "invalid_tuxiaobei_query",
      });
    }
    expect(mocks.safeFetchText).not.toHaveBeenCalled();
  });

  it.each([
    "http://resource-cdn.tuxiaobei.com/video/a.mp4",
    "https://user:pass@resource-cdn.tuxiaobei.com/video/a.mp4",
    "https://resource-cdn.tuxiaobei.com/video/a.m3u8",
    "https://resource-cdn.tuxiaobei.com/video/a.mp4?token=secret",
    "https://resource-cdn.tuxiaobei.com/video/a.mp4#fragment",
    "https://evil.tuxiaobei.com/video/a.mp4",
    "https://resource-cdn.tuxiaobei.com/other/a.mp4",
    "https://resource-cdn.tuxiaobei.com/video/../secret.mp4",
    "https://resource-cdn.tuxiaobei.com/video/",
    "https://resource-cdn.tuxiaobei.com/video/a.mp4/",
    "https://resource-cdn.tuxiaobei.com/video//a.mp4",
    "https://resource-cdn.tuxiaobei.com/video/%2e%2e/a.mp4",
  ])("rejects disallowed media metadata %s", async (mediaUrl) => {
    const jsonLd = JSON.stringify({
      title: "测试",
      data: { VideoObject: [{ encodingFormat: "mp4", contentUrl: mediaUrl }] },
    });
    mockFetchHtml(
      htmlResponse(
        `<script type="application/ld+json">${jsonLd}</script>`,
        `${SITE}/play/1037`,
      ),
    );
    await expect(
      tuxiaobeiRoutes(request(`${TUXIAOBEI_PATH}?id=1037`), env, TUXIAOBEI_PATH),
    ).rejects.toMatchObject({ status: 502, code: "tuxiaobei_invalid_response" });
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(1);
  });

  it("rejects non-HTML upstream responses", async () => {
    mockFetchHtml(
      htmlResponse(
        JSON.stringify({ list: [] }),
        `${SITE}/search/test`,
        "application/json",
      ),
    );
    await expect(
      tuxiaobeiRoutes(request(`${TUXIAOBEI_PATH}?q=test`), env, TUXIAOBEI_PATH),
    ).rejects.toMatchObject({ status: 502, code: "tuxiaobei_invalid_response" });
  });
});
