import { describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { createCatalogCache } = await import(pathToFileURL(resolve("public/assets/catalog-cache.js")).href);
const { becauseYouWatched, guessYouLike, projectVodCatalog, projectVodMetadata, readVodCatalogShelf, todayUpdates } = await import(
  pathToFileURL(resolve("public/assets/vod.js")).href
);

const at = Date.parse("2026-01-10T04:00:00Z");
const image = "https://tu.iqiyizyimg.com/artwork/fixture.jpg";

function catalog(id: string, name: string, pic = image) {
  return {
    list: [{ id, name, pic, type: "剧情片", desc: "简介", genres: ["剧情"], updated: at / 1000,
      options: [{ id, source: "示例源", episodesCount: 3 }],
    }],
    categories: [{ id: "1", name: "电影", parentId: "" }, { id: "2", name: "剧情", parentId: "1" }],
    more: true,
    partial: false,
  };
}

describe("ordinary VOD catalog reuse", () => {
  it("reuses successful pages by source, filter and page while preserving nested categories", async () => {
    const cache = createCatalogCache();
    const request = vi.fn(async () => catalog("iq-1", "电影"));
    const base = "/api/vod?source=iq&page=1&category=2";
    const get = (url: string) => readVodCatalogShelf(cache, url, request);
    expect(await get(base)).toEqual(await get(base));
    expect(cache.get(base).categories.at(-1).parentId).toBe("1");
    expect(request).toHaveBeenCalledTimes(1);
    await get(base.replace("source=iq", "source=xa"));
    await get(base.replace("page=1", "page=2"));
    await get(base.replace("category=2", "category=1"));
    expect(request).toHaveBeenCalledTimes(4);
    cache.clear();
    await get(base);
    expect(request).toHaveBeenCalledTimes(5);
  });

  it("paints a cached shelf, then supplies fresh candidates to every dynamic discovery section", async () => {
    const cache = createCatalogCache();
    const old = catalog("iq-1", "旧影片");
    const fresh = catalog("iq-2", "最新影片");
    const request = vi.fn().mockResolvedValueOnce(old).mockResolvedValueOnce(fresh);
    const url = "/api/vod?cat=0&sub=2&page=1&q=";
    await readVodCatalogShelf(cache, url, request);
    const paintStatic = vi.fn();
    const pending = readVodCatalogShelf(cache, url, request, { onCached: paintStatic });
    expect(paintStatic).toHaveBeenCalledWith(old);
    const data = await pending;
    const history = [{ id: "iq-9", name: "刚看过的影片", type: "剧情片", genres: ["剧情"] }];
    expect(todayUpdates(data.list, at).map((row: { name: string }) => row.name)).toEqual(["最新影片"]);
    expect(becauseYouWatched(data.list, history).map((row: { name: string }) => row.name)).toEqual(["最新影片"]);
    expect(guessYouLike(data.list, history).map((row: { name: string }) => row.name)).toEqual(["最新影片"]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(cache.get(url)).toEqual(fresh);
  });

  it("bypasses degraded listings and signed artwork and projects safe catalog data", async () => {
    const cache = createCatalogCache();
    const signed = catalog("iq-1", "有图影片", image + "?token=fixture");
    const request = vi.fn().mockResolvedValueOnce({ ...catalog("iq-1", "片源故障"), partial: true })
      .mockResolvedValueOnce(signed).mockResolvedValue(catalog("iq-1", "正常影片"));
    const url = "/api/vod?source=iq&page=1";
    await expect(readVodCatalogShelf(cache, url, request)).resolves.toMatchObject({ partial: true });
    expect(cache.get(url)).toBeUndefined();
    await expect(readVodCatalogShelf(cache, url, request)).resolves.toEqual(signed);
    expect(cache.get(url)).toBeUndefined();
    await readVodCatalogShelf(cache, url, request);
    await readVodCatalogShelf(cache, url, request);
    expect(request).toHaveBeenCalledTimes(3);
    const normal = catalog("iq-1", "正常影片");
    normal.list[0].options[0] = Object.assign(normal.list[0].options[0], { url: "https://example.invalid/stream.m3u8" });
    expect(JSON.stringify(projectVodCatalog({ ...normal, csrfToken: "fixture" }))).not.toMatch(/csrfToken|stream\.m3u8/);
  });

  it("reuses only positive TMDB summaries with public artwork and excludes playback links", async () => {
    const cache = createCatalogCache();
    const metadata = {
      enabled: true,
      matched: true,
      meta: { tmdbId: 7, mediaType: "movie", overview: "普通介绍",
        poster: "https://image.tmdb.org/t/p/w500/sample.jpg",
        backdrop: "https://example.invalid/backdrop.png?token=fixture",
        trailer: { name: "预告片", url: "https://www.youtube.com/watch?v=abcdefghijk" },
        stream: "https://example.invalid/playlist.m3u8",
      },
    };
    const request = vi.fn().mockResolvedValueOnce({ enabled: true, matched: false }).mockResolvedValue(metadata);
    const get = (id: string) => cache.load(id, request, { project: projectVodMetadata });
    await get("iq-1");
    expect(cache.get("iq-1")).toBeUndefined();
    const value = await get("iq-1");
    expect(value.meta).toMatchObject({ overview: "普通介绍", poster: metadata.meta.poster, backdrop: "",
      trailer: { name: "预告片", videoId: "abcdefghijk" } });
    expect(JSON.stringify(value)).not.toMatch(/token=|\.m3u8|youtube\.com/);
    expect(await get("iq-1")).toEqual(value);
    expect(request).toHaveBeenCalledTimes(2);
    await get("iq-2");
    expect(request).toHaveBeenCalledTimes(3);
  });
});
