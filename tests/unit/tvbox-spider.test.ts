import { describe, expect, it, vi } from "vitest";
import { runProviderSearch } from "../../src/worker/lib/provider-search";
import {
  ProviderSearchUnavailableError,
  TVBOX_LIMITS,
  TvboxAdapterError,
  createTvboxProvider,
  type TvboxSpider,
} from "../../src/worker/lib/tvbox-spider";

const DIRECT_URL = "https://media.example.com/a/1.m3u8";

function film(id: string | number, name: string, extra: Record<string, unknown> = {}) {
  return {
    vod_id: id,
    vod_name: name,
    vod_play_from: "线路甲$$$线路乙",
    vod_play_url: "第1集$https://media.example.com/a/1.m3u8?token=$keep#第2集$https://media.example.com/a/2.m3u8$$$正片$https://media.example.com/b/1.m3u8",
    ...extra,
  };
}

function makeSpider(overrides: Partial<TvboxSpider> = {}): TvboxSpider {
  return {
    search: vi.fn(async () => ({
      page: 1,
      pagecount: 2,
      list: [
        { vod_id: "series-alpha", vod_name: "星港信号" },
        { vod_id: 42, vod_name: "星港回声" },
      ],
    })),
    detail: vi.fn(async (id) => JSON.stringify({
      list: [film(id, String(id) === "42" ? "星港回声" : "星港信号")],
    })),
    play: vi.fn(async () => ({ parse: 0, jx: 0, playUrl: "", url: DIRECT_URL, header: {} })),
    ...overrides,
  };
}

async function detailOf(spider: TvboxSpider) {
  const provider = createTvboxProvider({ id: "fixture", name: "Fixture", searchable: 1 }, spider);
  const search = await provider.search({ keyword: "星港", page: 1 });
  return { provider, search, detail: await provider.detail(search.list[0].id) };
}

describe("TVBox spider provider adapter", () => {
  it("projects search rows with UUID opaque ids and respects searchable=0", async () => {
    const spider = makeSpider();
    const provider = createTvboxProvider({ id: "fixture", name: "Fixture", searchable: 1 }, spider);
    const result = await provider.search({ keyword: "星港", page: 1 });

    expect(result.more).toBe(true);
    expect(result.list.map((item) => [item.name, item.sourceId, item.source])).toEqual([
      ["星港信号", "fixture", "Fixture"],
      ["星港回声", "fixture", "Fixture"],
    ]);
    expect(result.list[0].id).toMatch(/^tvbox:[0-9a-f-]{36}:i:[0-9a-z]+$/);
    expect(result.list[0].id).not.toContain("series-alpha");
    expect(JSON.stringify(result)).not.toContain("series-alpha");
    expect(spider.search).toHaveBeenCalledWith("星港", 1);

    const disabledSpider = makeSpider();
    const disabled = createTvboxProvider({ id: "disabled", name: "Disabled", searchable: 0 }, disabledSpider);
    await expect(disabled.search({ keyword: "星港", page: 1 })).rejects.toBeInstanceOf(ProviderSearchUnavailableError);
    await expect(runProviderSearch(disabled, { keyword: "星港", page: 1 })).rejects.toMatchObject({
      code: "provider_search_unavailable",
      providerId: "disabled",
    });
    expect(disabledSpider.search).not.toHaveBeenCalled();
  });

  it("parses multi-line detail order, non-numeric ids, numeric ids and the first $ separator", async () => {
    const spider = makeSpider();
    const { provider, search, detail } = await detailOf(spider);

    expect(spider.detail).toHaveBeenCalledWith("series-alpha");
    expect(detail.id).toBe(search.list[0].id);
    expect(detail.name).toBe("星港信号");
    expect(detail.lines.map((line) => line.label)).toEqual(["线路甲", "线路乙"]);
    expect(detail.lines.map((line) => line.episodes.map((episode) => episode.label))).toEqual([
      ["第1集", "第2集"],
      ["正片"],
    ]);
    for (const episode of detail.lines.flatMap((line) => line.episodes)) {
      expect(episode.id).toMatch(/^tvbox:[0-9a-f-]{36}:e:[0-9a-z]+$/);
      expect(episode.id).not.toContain("https://");
    }
    expect(JSON.stringify(detail)).not.toContain("media.example.com");

    expect(await provider.play(detail.lines[0].episodes[0].id)).toEqual({ status: "direct_candidate" });
    expect(spider.play).toHaveBeenCalledWith("线路甲", "https://media.example.com/a/1.m3u8?token=$keep");

    await provider.detail(search.list[1].id);
    expect(spider.detail).toHaveBeenLastCalledWith(42);

    const mismatched = makeSpider({
      detail: vi.fn(async () => film("other-film", "错片")),
    });
    const mismatchProvider = createTvboxProvider({ id: "mismatch", name: "Mismatch", searchable: 1 }, mismatched);
    const mismatchSearch = await mismatchProvider.search({ keyword: "星港", page: 1 });
    await expect(mismatchProvider.detail(mismatchSearch.list[0].id)).rejects.toMatchObject({
      code: "tvbox_invalid_response",
    });
  });

  it("rejects URL and token display text while keeping safe labels", async () => {
    const spider = makeSpider({
      search: vi.fn(async () => ({
        list: [
          { vod_id: "safe", vod_name: "星港信号" },
          { vod_id: "url", vod_name: "https://secret.example.com/name?token=abc" },
          { vod_id: "token", vod_name: "token=secret-value" },
        ],
      })),
      detail: vi.fn(async (id) => ({
        vod_id: id,
        vod_name: "token=detail-secret",
        vod_play_from: "https://secret.example.com/line",
        vod_play_url: "token=episode-secret$https://media.example.com/a/1.m3u8#正常$https://media.example.com/a/2.m3u8",
      })),
    });
    const provider = createTvboxProvider({ id: "labels", name: "Labels", searchable: 1 }, spider);
    const result = await provider.search({ keyword: "星港", page: 1 });
    expect(result.list.map((item) => item.name)).toEqual(["星港信号", "未命名", "未命名"]);
    expect(JSON.stringify(result)).not.toContain("secret");

    const detail = await provider.detail(result.list[0].id);
    expect(detail.name).toBe("星港信号");
    expect(detail.lines[0].label).toBe("线路1");
    expect(detail.lines[0].episodes.map((episode) => episode.label)).toEqual(["第1集", "正常"]);
    expect(JSON.stringify(detail)).not.toContain("secret");
  });

  it("accepts direct candidates only with explicit parse=0, jx 0/absent and validated HTTPS url", async () => {
    const cases: Array<[Record<string, unknown> | string, string]> = [
      [{ parse: 0, jx: 0, playUrl: "", url: DIRECT_URL, header: {} }, "direct_candidate"],
      [{ parse: 0, url: DIRECT_URL }, "direct_candidate"],
      [{ parse: 1, jx: 0, playUrl: "", url: DIRECT_URL }, "needs_parser"],
      [{ parse: 1, jx: 1, playUrl: "https://parser.example.com/x", url: DIRECT_URL }, "needs_parser"],
      [{ parse: 0, jx: 1, playUrl: "", url: DIRECT_URL }, "needs_parser"],
      [{ jx: 1, playUrl: "", url: DIRECT_URL }, "needs_parser"],
      [{ parse: 0, jx: 0, playUrl: "https://parser.example.com/x", url: "" }, "unsupported"],
      [{ parse: 0, jx: 0, playUrl: "https://parser.example.com/x", url: DIRECT_URL }, "unsupported"],
      [{ parse: 0, jx: 0, playUrl: "  ", url: DIRECT_URL }, "direct_candidate"],
      [{ parse: 0, jx: 0, url: "http://media.example.com/a.m3u8" }, "unsupported"],
      [{ parse: 0, jx: 0, url: "https://u:p@media.example.com/a.m3u8" }, "unsupported"],
      [{ parse: 0, jx: 0, url: "https://127.0.0.1/a.m3u8" }, "unsupported"],
      [{ parse: 0, jx: 0, url: "javascript:alert(1)" }, "unsupported"],
      [{ parse: 0, jx: 0, url: DIRECT_URL, header: { Referer: "https://example.com" } }, "unsupported"],
      [{ parse: 0, jx: 0, url: DIRECT_URL, headers: "{\"User-Agent\":\"x\"}" }, "unsupported"],
      [{ url: DIRECT_URL }, "unsupported"],
    ];

    for (const [response, expected] of cases) {
      const spider = makeSpider({ play: vi.fn(async () => response) });
      const { provider, detail } = await detailOf(spider);
      const decision = await provider.play(detail.lines[0].episodes[0].id);
      expect(decision).toEqual({ status: expected });
      expect(Object.keys(decision)).toEqual(["status"]);
      expect(JSON.stringify(decision)).not.toContain("media.example.com");
    }
  });

  it("rejects abnormal play flags without exposing addresses", async () => {
    const abnormal: Array<Record<string, unknown>> = [
      { parse: "0", jx: 0, url: DIRECT_URL },
      { parse: 0, jx: "0", url: DIRECT_URL },
      { parse: 2, jx: 0, url: DIRECT_URL },
      { parse: true, jx: 0, url: DIRECT_URL },
      { parse: 0, jx: 2, url: DIRECT_URL },
      { parse: 0, jx: false, url: DIRECT_URL },
    ];
    for (const response of abnormal) {
      const { provider, detail } = await detailOf(makeSpider({ play: vi.fn(async () => response) }));
      await expect(provider.play(detail.lines[0].episodes[0].id)).rejects.toMatchObject({
        code: "tvbox_invalid_response",
        message: "TVBox 响应无效",
      });
    }
  });

  it("rejects cross-source, raw and unknown references before calling the spider", async () => {
    const firstSpider = makeSpider();
    const secondSpider = makeSpider();
    const first = createTvboxProvider({ id: "first", name: "First", searchable: 1 }, firstSpider);
    const second = createTvboxProvider({ id: "second", name: "Second", searchable: 1 }, secondSpider);
    const firstSearch = await first.search({ keyword: "星港", page: 1 });
    const secondSearch = await second.search({ keyword: "星港", page: 1 });
    const firstDetail = await first.detail(firstSearch.list[0].id);

    expect(firstSearch.list[0].id.split(":")[1]).not.toBe(secondSearch.list[0].id.split(":")[1]);
    await expect(second.detail(firstSearch.list[0].id)).rejects.toMatchObject({ code: "tvbox_cross_source" });
    await expect(first.detail("series-alpha")).rejects.toMatchObject({ code: "tvbox_invalid_reference" });
    await expect(first.play(firstDetail.id)).rejects.toMatchObject({ code: "tvbox_invalid_reference" });
    await expect(second.play(firstDetail.lines[0].episodes[0].id)).rejects.toMatchObject({ code: "tvbox_cross_source" });
    expect(secondSpider.detail).not.toHaveBeenCalled();
    expect(secondSpider.play).not.toHaveBeenCalled();
  });

  it("keeps a detail's returned references alive after bounded eviction and redacts failures", async () => {
    const manyLines = 32;
    const perLine = 70;
    const episodeList = Array.from({ length: perLine }, (_, index) => `第${index + 1}集$https://media.example.com/${index + 1}.m3u8`).join("#");
    const detailSpider = makeSpider({
      detail: vi.fn(async (id) => ({
        vod_id: id,
        vod_name: "大批分集",
        vod_play_from: Array.from({ length: manyLines }, (_, index) => `线${index}`).join("$$$"),
        vod_play_url: Array.from({ length: manyLines }, () => episodeList).join("$$$"),
      })),
    });
    const provider = createTvboxProvider({ id: "bounded-detail", name: "Bounded", searchable: 1 }, detailSpider);
    const searched = await provider.search({ keyword: "星港", page: 1 });
    let latest = await provider.detail(searched.list[0].id);
    await provider.detail(searched.list[0].id);
    latest = await provider.detail(searched.list[0].id);
    const refs = latest.lines.flatMap((line) => line.episodes.map((episode) => episode.id));
    expect(refs).toHaveLength(manyLines * perLine);
    for (const ref of refs) {
      expect((await provider.play(ref)).status).toBe("direct_candidate");
    }

    const searchSpider = makeSpider({
      search: vi.fn(async () => ({
        list: Array.from({ length: TVBOX_LIMITS.searchItems + 25 }, (_, index) => ({
          vod_id: `id-${index}`,
          vod_name: `片-${index}`,
        })),
      })),
    });
    const searchProvider = createTvboxProvider({ id: "bounded", name: "Bounded", searchable: 2 }, searchSpider);
    const result = await searchProvider.search({ keyword: "片", page: 1 });
    expect(result.list).toHaveLength(TVBOX_LIMITS.searchItems);
    expect(result.list[0].name).toBe("片-0");
    expect(result.list.at(-1)?.name).toBe(`片-${TVBOX_LIMITS.searchItems - 1}`);

    const secret = "https://secret.example.com/path?token=do-not-leak";
    const failing = createTvboxProvider(
      { id: "failing", name: "Failing", searchable: 1 },
      makeSpider({ search: vi.fn(async () => { throw new Error(secret); }) }),
    );
    const error = await failing.search({ keyword: "星港", page: 1 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TvboxAdapterError);
    expect((error as TvboxAdapterError).code).toBe("tvbox_spider_error");
    expect((error as Error).message).not.toContain("secret");
    expect((error as Error).message).not.toContain("token");

    const malformed = createTvboxProvider(
      { id: "malformed", name: "Malformed", searchable: 1 },
      makeSpider({ search: vi.fn(async () => "{not-json") }),
    );
    await expect(malformed.search({ keyword: "星港", page: 1 })).rejects.toMatchObject({
      code: "tvbox_invalid_response",
      message: "TVBox 响应无效",
    });
  });
});
