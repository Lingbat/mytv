import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const mod: any = await import(pathToFileURL(resolve("public/assets/vod-library.js")).href);
const {
  applyTmdbMetadata,
  canBindSource,
  createVodLibrary,
  episodeMatchScore,
  findResumeEpisode,
  hppSourceRef,
  isHppOnlyLibraryValue,
  makeWork,
  normalizeRatings,
  primaryRating,
  sameWork,
  vodSourceRef,
  workIdFor,
} = mod;

function memorySync(initial: Array<{ kind: string; value: any }> = []) {
  const rows = new Map<string, { kind: string; id: string; value: any }>();
  for (const row of initial) rows.set(`${row.kind}/${row.value.id}`, { kind: row.kind, id: row.value.id, value: structuredClone(row.value) });
  return {
    rows,
    list(kind: string) {
      return [...rows.values()].filter((row) => row.kind === kind).map((row) => structuredClone(row.value));
    },
    put(kind: string, value: any) {
      rows.set(`${kind}/${value.id}`, { kind, id: value.id, value: structuredClone(value) });
      return true;
    },
    remove(kind: string, id: string) {
      rows.delete(`${kind}/${id}`);
    },
  };
}

const vodFilm = (sourceId: string, id: string, extra: Record<string, unknown> = {}) => ({
  id,
  sourceId,
  source: sourceId === "iq" ? "爱奇艺" : "南瓜",
  name: "沙丘",
  year: "2021",
  type: "电影",
  ...extra,
});

describe("统一片库身份与评分边界", () => {
  it("无 TMDB/IMDb 可信外部 ID 时同标题年份类型也保持来源隔离", () => {
    const a = makeWork(vodFilm("iq", "iq-1"), vodSourceRef(vodFilm("iq", "iq-1")));
    const b = makeWork(vodFilm("hn", "hn-2"), vodSourceRef(vodFilm("hn", "hn-2")));
    expect(a.workId).toBe("src:vod:iq:iq-1");
    expect(b.workId).toBe("src:vod:hn:hn-2");
    expect(a.workId).not.toBe(b.workId);
    expect(sameWork(a, b)).toBe(false);
    const sameSource = makeWork(vodFilm("iq", "iq-1"), vodSourceRef(vodFilm("iq", "iq-1")));
    expect(sameWork(a, sameSource)).toBe(true);
  });

  it("可信 TMDB/IMDb ID 可跨来源统一，电影与剧集不混淆", () => {
    const tmdbA = makeWork({ name: "沙丘", tmdbId: 438631, mediaType: "movie", type: "电影" }, vodSourceRef(vodFilm("iq", "iq-1")));
    const tmdbB = makeWork({ name: "沙丘", tmdbId: 438631, mediaType: "movie", type: "movie" }, vodSourceRef(vodFilm("hn", "hn-2")));
    expect(tmdbA.workId).toBe("tmdb:movie:438631");
    expect(tmdbB.workId).toBe("tmdb:movie:438631");
    const tv = makeWork({ name: "沙丘", tmdbId: 438631, mediaType: "tv", type: "电视剧" });
    expect(tv.workId).toBe("tmdb:tv:438631");
    const imdbA = makeWork({ name: "影片", imdbId: "tt1234567" });
    const imdbB = makeWork({ name: "不同译名", imdbId: "tt1234567" });
    expect(imdbA.workId).toBe("imdb:tt1234567");
    expect(sameWork(imdbA, imdbB)).toBe(true);
  });

  it("HPP 与普通 VOD 的相同标题不自动合并，来源引用不存播放地址", () => {
    const hpp = makeWork({ id: "m1", name: "沙丘", year: 2021, type: "movie" }, hppSourceRef({ id: "install-1", pluginId: "demo", name: "演示插件" }, "m1"));
    const vod = makeWork(vodFilm("iq", "iq-1"), vodSourceRef(vodFilm("iq", "iq-1")));
    expect(sameWork(hpp, vod)).toBe(false);
    expect(JSON.stringify(hpp.sources)).not.toContain("http");
    expect(hpp.sources[0]).toMatchObject({ sourceType: "hpp", sourceId: "install-1", itemId: "m1" });
  });

  it("IMDb ID 与评分分开，授权评分缺失时回退 TMDB/片源", () => {
    expect(normalizeRatings({ ratings: { authorized: { label: "IMDb", value: 8.8, authorized: false } } }).authorized).toBeUndefined();
    const withAuth = normalizeRatings({ ratings: { authorized: { label: "IMDb", value: 8.8, authorized: true }, tmdb: { value: 7.6 } } });
    expect(withAuth.authorized?.value).toBe(8.8);
    expect(primaryRating(withAuth)?.source).toBe("authorized");
    const fallback = normalizeRatings({ rating: 8.1, ratingSource: "片源标注", ratings: { tmdb: { value: 7.6 } } });
    expect(fallback.provider?.label).toBe("片源标注");
    expect(fallback.tmdb?.value).toBe(7.6);
    expect(primaryRating(fallback)?.source).toBe("tmdb");
    const work = makeWork({ name: "影片", imdbId: "tt1234567", rating: 8.1 });
    expect(work.externalIds.imdbId).toBe("tt1234567");
    expect(work.ratings.authorized).toBeUndefined();
    expect(work.ratings.provider?.value).toBe(8.1);
  });

  it("TV/季集身份与来源分集 ID 分离，跨源可按季集匹配续播", () => {
    const history = { season: 1, episodeNumber: 2, label: "第 2 集" };
    expect(episodeMatchScore(history, { season: 1, episodeNumber: 2, episodeId: "other-plugin-e2", label: "S01E02" })).toBe(50);
    expect(episodeMatchScore(history, { season: 2, episodeNumber: 2, label: "第 2 集" })).toBe(-1);
    const lines = [{ episodes: [{ label: "第 1 集", episodeNumber: 1 }, { label: "第 2 集", episodeNumber: 2 }] }];
    expect(findResumeEpisode(lines, history)).toEqual({ lineIndex: 0, episodeIndex: 1 });
  });
});

describe("统一片库状态、旧数据与显式绑定", () => {
  it("旧收藏按来源隔离读取，保存时迁移到规范键并保留分组/追剧", () => {
    const sync = memorySync([{
      kind: "vodFav",
      value: {
        id: "iq-10",
        name: "旧收藏",
        year: "2001",
        type: "电影",
        playId: "iq-10",
        sourceId: "iq",
        options: [{ id: "iq-10", source: "爱奇艺", sourceId: "iq" }],
        groups: ["周末"],
        added: 100,
        tracking: true,
        count: 2,
      },
    }]);
    const library = createVodLibrary({ sync, now: () => 5000 });
    const rows = library.favorites();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workId: "src:vod:iq:iq-10", groups: ["周末"], tracking: true, playId: "iq-10" });
    const saved = library.saveFavorite(rows[0], { groups: ["周末", "精选"] });
    expect(saved.workId).toBe("src:vod:iq:iq-10");
    expect(sync.rows.has("vodFav/iq-10")).toBe(false);
    const stored = sync.rows.get("vodFav/src:vod:iq:iq-10")!.value;
    expect(stored).toMatchObject({ id: "src:vod:iq:iq-10", schema: 2, groups: ["周末", "精选"], tracking: true });
    expect(stored.options).toBeUndefined();
  });

  it("同名同年来源保持两条记录；用户显式绑定时才合并来源且删除第二条", () => {
    const sync = memorySync();
    const library = createVodLibrary({ sync, now: () => 6000 });
    const a = vodFilm("iq", "iq-1");
    const b = vodFilm("hn", "hn-2");
    const favA = library.saveFavorite(a, { groups: ["收藏组"] });
    const favB = library.saveFavorite(b, { groups: [""] });
    expect(library.favorites()).toHaveLength(2);
    expect(library.suggestBindTargets(b).map((row: any) => row.workId)).toEqual([favA.workId]);
    const bound = library.bindSource(favA, b, vodSourceRef(b));
    expect(bound.workId).toBe(favA.workId);
    expect(library.favorites()).toHaveLength(1);
    expect(library.findFavorite(b)?.workId).toBe(favA.workId);
    expect(library.favorites()[0].sources.map((ref: any) => ref.sourceId)).toEqual(["hn", "iq"]);
    expect(favB.workId).not.toBe(favA.workId);
  });

  it("卸载 HPP 插件后收藏与历史仍保留，重新选源可显式绑定并继续续播", () => {
    const sync = memorySync();
    const library = createVodLibrary({ sync, now: () => 7000 });
    const oldRef = hppSourceRef({ id: "old-install", pluginId: "old.plugin", name: "旧插件" }, "m1");
    const work = makeWork({ id: "m1", name: "离线影片", year: 2024, type: "movie", score: 8.0 }, oldRef);
    library.saveFavorite(work, { source: oldRef, groups: ["保留"] });
    library.recordPlayback({
      work,
      source: oldRef,
      episodeInfo: { index: 0, label: "第 1 集", episodeNumber: 1 },
    }, { time: 120, duration: 1000, completed: false });
    expect(library.favorites()).toHaveLength(1);
    expect(library.history()).toHaveLength(1);
    const storedFav = sync.rows.get(`vodFav/${work.workId}`)!.value;
    expect(isHppOnlyLibraryValue(storedFav)).toBe(true);

    const newRef = hppSourceRef({ id: "new-install", pluginId: "new.plugin", name: "新插件" }, "m9");
    const newWork = makeWork({ id: "m9", name: "离线影片", year: 2024, type: "movie" }, newRef);
    expect(sameWork(work, newWork)).toBe(false);
    expect(library.favorites()).toHaveLength(1);
    const bound = library.bindSource(work, newWork, newRef);
    expect(bound.workId).toBe(work.workId);
    expect(library.findFavorite(newWork)?.workId).toBe(work.workId);
    expect(library.findHistory(newWork)?.workId).toBe(work.workId);
    expect(library.history()[0]).toMatchObject({ label: "第 1 集", time: 120 });
    expect(isHppOnlyLibraryValue(sync.rows.get(`vodFav/${work.workId}`)!.value)).toBe(true);

    library.recordPlayback({
      work: newWork,
      source: newRef,
      episodeInfo: { index: 1, label: "第 2 集", episodeNumber: 2 },
    }, { time: 30, duration: 1000, completed: false });
    expect(library.history()).toHaveLength(1);
    expect(library.history()[0]).toMatchObject({ label: "第 2 集", time: 30, ep: 1 });
  });

  it("TMDB 资料可把来源隔离记录升级为可信外部 ID，IMDb 仅作标识失败回退片源评分", () => {
    const sync = memorySync();
    const library = createVodLibrary({ sync, now: () => 8000 });
    const ref = hppSourceRef({ id: "install", pluginId: "demo", name: "插件" }, "m1");
    const work = makeWork({ id: "m1", name: "升级影片", type: "movie", year: 2022, score: 8.4 }, ref);
    library.saveFavorite(work, { source: ref, groups: ["精选"] });
    library.recordHistory({
      work,
      source: ref,
      episode: { index: 0, label: "正片", episodeNumber: 1 },
      time: 60,
      duration: 1200,
      completed: false,
    });
    const upgraded = library.applyMetadata(work, {
      tmdbId: 909,
      mediaType: "movie",
      title: "升级影片",
      rating: 7.7,
      imdbId: "tt7654321",
      poster: "https://image.tmdb.org/t/p/w500/p.jpg",
    });
    expect(upgraded.workId).toBe("tmdb:movie:909");
    expect(sync.rows.has(`vodFav/${work.workId}`)).toBe(false);
    expect(sync.rows.has(`vodHistory/${work.workId}`)).toBe(false);
    expect(library.favorites()).toHaveLength(1);
    expect(library.favorites()[0]).toMatchObject({
      workId: "tmdb:movie:909",
      groups: ["精选"],
      externalIds: { tmdbId: 909, tmdbType: "movie", imdbId: "tt7654321" },
    });
    expect(library.favorites()[0].ratings).toMatchObject({
      provider: { value: 8.4 },
      tmdb: { value: 7.7 },
    });
    expect(library.favorites()[0].ratings.authorized).toBeUndefined();
    expect(library.history()[0]).toMatchObject({ workId: "tmdb:movie:909", time: 60, duration: 1200 });
    // A failed metadata request simply leaves the caller's work unchanged.
    expect(applyTmdbMetadata(work, {})).toMatchObject({ workId: work.workId, ratings: { provider: { value: 8.4 } } });
  });
});

describe("0.9.1.2 合并与迁移回归", () => {
  it("options 顺序变化得到同一来源键，跨设备重复收藏与历史按同作品合并", () => {
    const optionsA = [
      { id: "iq-1", source: "爱奇艺", sourceId: "iq" },
      { id: "hn-2", source: "南瓜", sourceId: "hn" },
    ];
    const optionsB = [...optionsA].reverse();
    expect(workIdFor({ name: "沙丘", year: 2021, type: "电影", options: optionsA }))
      .toBe(workIdFor({ name: "沙丘", year: 2021, type: "电影", options: optionsB }));

    const iqRef = { sourceType: "vod", sourceId: "iq", playId: "iq-1", sourceName: "爱奇艺" };
    const hnRef = { sourceType: "vod", sourceId: "hn", playId: "hn-2", sourceName: "南瓜" };
    const sync = memorySync([
      {
        kind: "vodFav",
        value: {
          id: "src:vod:iq:iq-1", schema: 2, workId: "src:vod:iq:iq-1",
          name: "沙丘", year: "2021", type: "电影", groups: ["A"], added: 100,
          sources: [iqRef, hnRef],
        },
      },
      {
        kind: "vodFav",
        value: {
          id: "src:vod:hn:hn-2", schema: 2, workId: "src:vod:hn:hn-2",
          name: "沙丘", year: "2021", type: "电影", groups: ["B"], added: 200,
          sources: [hnRef, iqRef],
        },
      },
      {
        kind: "vodHistory",
        value: {
          id: "src:vod:iq:iq-1", schema: 2, workId: "src:vod:iq:iq-1",
          name: "沙丘", year: "2021", type: "电影", label: "正片", ep: 0,
          time: 900, duration: 1000, completed: false, at: 9000,
          sources: [iqRef, hnRef],
        },
      },
      {
        kind: "vodHistory",
        value: {
          id: "src:vod:hn:hn-2", schema: 2, workId: "src:vod:hn:hn-2",
          name: "沙丘", year: "2021", type: "电影", label: "正片", ep: 0,
          time: 100, duration: 1000, completed: false, at: 1000,
          sources: [hnRef, iqRef],
        },
      },
    ]);
    const library = createVodLibrary({ sync, now: () => 1 });
    expect(library.favorites()).toHaveLength(1);
    expect(library.favorites()[0].groups).toEqual(expect.arrayContaining(["A", "B"]));
    expect(library.favorites()[0].syncKeys).toHaveLength(2);
    expect(library.history()).toHaveLength(1);
    expect(library.history()[0]).toMatchObject({ time: 900, at: 9000 });
    expect(library.history()[0].syncKeys).toHaveLength(2);

    library.saveFavorite(library.favorites()[0], { groups: ["A", "B", "合并"] });
    expect(sync.list("vodFav")).toHaveLength(1);
    expect(sync.rows.has("vodFav/src:vod:hn:hn-2")).toBe(true);
    expect(sync.rows.has("vodFav/src:vod:iq:iq-1")).toBe(false);

    library.pruneHistory();
    expect(sync.list("vodHistory")).toHaveLength(1);
    expect(sync.rows.has("vodHistory/src:vod:hn:hn-2")).toBe(true);
    expect(sync.rows.has("vodHistory/src:vod:iq:iq-1")).toBe(false);
    expect(sync.rows.get("vodHistory/src:vod:hn:hn-2")!.value).toMatchObject({ time: 900, at: 9000 });
  });

  it("元数据升级到已有 TMDB 记录时保留双方分组、追剧状态与较新进度", () => {
    const sync = memorySync();
    let tick = 1000;
    const library = createVodLibrary({ sync, now: () => { tick += 1000; return tick; } });
    const refA = hppSourceRef({ id: "install-a", pluginId: "a", name: "A" }, "m1");
    const refB = hppSourceRef({ id: "install-b", pluginId: "b", name: "B" }, "m2");
    const workA = makeWork({ id: "m1", name: "同一影片", year: 2022, type: "movie" }, refA);
    const workB = makeWork({
      id: "m2", name: "同一影片", year: 2022, type: "movie", tmdbId: 909, mediaType: "movie",
    }, refB);
    library.saveFavorite(workA, { source: refA, groups: ["A组"], tracking: false, added: 100 });
    library.saveFavorite(workB, { source: refB, groups: ["B组"], tracking: true, added: 200, count: 2 });
    library.recordHistory({
      work: workB, source: refB, episode: { index: 0, label: "第 1 集", episodeNumber: 1 },
      time: 500, duration: 1000, completed: false, at: 5000,
    });
    library.recordHistory({
      work: workA, source: refA, episode: { index: 0, label: "第 1 集", episodeNumber: 1 },
      time: 100, duration: 1000, completed: false, at: 1000,
    });

    library.applyMetadata(workA, {
      tmdbId: 909, mediaType: "movie", title: "同一影片", year: 2022, rating: 7.7,
    });

    expect(library.favorites()).toHaveLength(1);
    expect(library.favorites()[0]).toMatchObject({
      workId: "tmdb:movie:909", tracking: true, added: 100, count: 2,
    });
    expect(library.favorites()[0].groups).toEqual(expect.arrayContaining(["A组", "B组"]));
    expect(library.history()).toHaveLength(1);
    expect(library.history()[0]).toMatchObject({
      workId: "tmdb:movie:909", label: "第 1 集", time: 500, at: 5000,
    });
    expect(sync.list("vodFav")).toHaveLength(1);
    expect(sync.list("vodHistory")).toHaveLength(1);
    expect(sync.rows.has("vodFav/src:hpp:install-a:m1")).toBe(false);
    expect(sync.rows.has("vodHistory/src:hpp:install-a:m1")).toBe(false);
  });

  it("稀疏插件详情更新不会清空已有年份、类型和海报", () => {
    const sync = memorySync();
    const library = createVodLibrary({ sync, now: () => 1000 });
    const ref = hppSourceRef({ id: "install", pluginId: "demo", name: "插件" }, "m1");
    const full = makeWork({
      id: "m1", name: "影片", year: "2024", type: "movie",
      pic: "https://image.tmdb.org/t/p/w500/poster.jpg",
    }, ref);
    const favorite = library.saveFavorite(full, { source: ref, groups: ["保留"] });
    const sparse = makeWork({ id: "m1", name: "影片", count: 2 }, ref);
    library.saveFavorite({ ...favorite, ...sparse }, {
      groups: favorite.groups, tracking: favorite.tracking, added: favorite.added,
    });
    expect(library.favorites()[0]).toMatchObject({
      year: "2024", type: "movie", pic: "https://image.tmdb.org/t/p/w500/poster.jpg", count: 2,
    });
  });

  it("旧收藏的 16 个来源在迁移保存后完整保留", () => {
    const options = Array.from({ length: 16 }, (_, index) => ({
      id: `iq-${index + 1}`, source: "爱奇艺", sourceId: "iq",
    }));
    const sync = memorySync([{
      kind: "vodFav",
      value: {
        id: "iq-1", name: "旧多源收藏", year: "2020", type: "电影",
        options, groups: ["旧组"], added: 10,
      },
    }]);
    const library = createVodLibrary({ sync, now: () => 2000 });
    const row = library.favorites()[0];
    expect(row.options).toHaveLength(16);
    library.saveFavorite(row, { groups: ["旧组", "新组"] });
    const stored = sync.rows.get(`vodFav/${row.workId}`)!.value;
    expect(stored.sources).toHaveLength(16);
    expect(stored.sources[15]).toMatchObject({ playId: "iq-16", sourceId: "iq" });
  });

  it("canBindSource 只允许同片同年的不同记录绑定，bindSource 同样拒绝错绑", () => {
    const a = makeWork(vodFilm("iq", "iq-1"));
    const b = makeWork(vodFilm("hn", "hn-2"));
    const otherName = makeWork(vodFilm("hn", "hn-3", { name: "另一影片" }));
    const otherYear = makeWork(vodFilm("hn", "hn-4", { year: "2020" }));
    const otherType = makeWork(vodFilm("hn", "hn-5", { type: "电视剧" }));
    const tmdbOne = makeWork({ ...vodFilm("iq", "iq-6"), tmdbId: 11, mediaType: "movie" });
    const tmdbTwo = makeWork({ ...vodFilm("hn", "hn-7"), tmdbId: 12, mediaType: "movie" });

    expect(canBindSource(a, b)).toBe(true);
    expect(canBindSource(a, a)).toBe(false);
    expect(canBindSource(a, otherName)).toBe(false);
    expect(canBindSource(a, otherYear)).toBe(false);
    expect(canBindSource(a, otherType)).toBe(false);
    expect(canBindSource(tmdbOne, tmdbTwo)).toBe(false);

    const sync = memorySync();
    const library = createVodLibrary({ sync, now: () => 3000 });
    library.saveFavorite(a, { groups: ["保留"] });
    expect(library.bindSource(a, otherYear)).toBe(false);
    expect(library.favorites()).toHaveLength(1);
    expect(library.favorites()[0].groups).toEqual(["保留"]);
  });

  it("显式绑定合并两边收藏分组和较新历史，并迁移仅存于新来源的收藏", () => {
    const sync = memorySync();
    const library = createVodLibrary({ sync, now: () => 7000 });
    const oldRef = hppSourceRef({ id: "old-install", pluginId: "old", name: "旧插件" }, "m1");
    const newRef = hppSourceRef({ id: "new-install", pluginId: "new", name: "新插件" }, "m9");
    const oldWork = makeWork({ id: "m1", name: "离线影片", year: 2024, type: "movie" }, oldRef);
    const newWork = makeWork({ id: "m9", name: "离线影片", year: 2024, type: "movie" }, newRef);

    library.saveFavorite(oldWork, { source: oldRef, groups: ["旧组"], tracking: false, added: 100 });
    library.recordHistory({
      work: oldWork, source: oldRef, episode: { index: 0, label: "第 1 集", episodeNumber: 1 },
      time: 100, duration: 1000, completed: false, at: 1000,
    });
    library.saveFavorite(newWork, {
      source: newRef, groups: ["新组"], tracking: true, added: 200, count: 12, fresh: true,
    });
    library.recordHistory({
      work: newWork, source: newRef, episode: { index: 1, label: "第 2 集", episodeNumber: 2 },
      time: 800, duration: 1000, completed: false, at: 9000,
    });

    const bound = library.bindSource(oldWork, newWork, newRef);
    expect(bound.workId).toBe(oldWork.workId);
    expect(library.favorites()).toHaveLength(1);
    expect(library.favorites()[0]).toMatchObject({
      workId: oldWork.workId, fresh: true, count: 12, added: 100,
    });
    expect(library.favorites()[0].groups).toEqual(expect.arrayContaining(["旧组", "新组"]));
    expect(library.favorites()[0].sources.some((ref: any) => ref.sourceId === "new-install")).toBe(true);
    expect(library.history()).toHaveLength(1);
    expect(library.history()[0]).toMatchObject({
      workId: oldWork.workId, label: "第 2 集", ep: 1, time: 800,
    });
    expect(sync.list("vodFav")).toHaveLength(1);
    expect(sync.list("vodHistory")).toHaveLength(1);

    const sync2 = memorySync();
    const library2 = createVodLibrary({ sync: sync2, now: () => 8000 });
    library2.recordHistory({
      work: oldWork, source: oldRef, episode: { index: 0, label: "正片" },
      time: 20, duration: 100, completed: false, at: 100,
    });
    library2.saveFavorite(newWork, { source: newRef, groups: ["新组"], added: 300 });
    expect(library2.favorites()[0].workId).toBe(newWork.workId);
    library2.bindSource(oldWork, newWork, newRef);
    expect(library2.favorites()).toHaveLength(1);
    expect(library2.favorites()[0]).toMatchObject({ workId: oldWork.workId, groups: ["新组"] });
    expect(sync2.rows.has(`vodFav/${newWork.workId}`)).toBe(false);
  });
});
