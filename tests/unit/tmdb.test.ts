import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import { HttpError } from "../../src/worker/lib/http";
import { sha256Hex } from "../../src/worker/lib/crypto";
import {
  TmdbUnavailableError,
  clearTmdbCache,
  mediaHint,
  normalizeTitle,
  normalizeTmdbDetail,
  scoreTmdbCandidate,
  tmdbCacheStats,
  tmdbEnabled,
  tmdbImage,
  tmdbLookup,
  tmdbText,
  yearOf,
  type TmdbMediaType,
} from "../../src/worker/lib/tmdb";
import { proxyTmdbImage, vodMetaRoutes } from "../../src/worker/routes/vod-meta";
import worker from "../../src/worker/index";
// @ts-expect-error Browser module is served directly, outside the Worker TS build.
import { tmdbArtworkUrl } from "../../public/assets/vod.js";

type Json = Record<string, any>;

const V4 = { TMDB_READ_ACCESS_TOKEN: "v4-test-token-must-not-leak" };
const V3 = { TMDB_API_KEY: "v3-test-key-must-not-leak" };

function movieSearch(id: number, title: string, year: string, extra: Json = {}): Json {
  return {
    id,
    title,
    original_title: title,
    release_date: `${year}-01-01`,
    overview: `《${title}》简介`,
    poster_path: `/p${id}.jpg`,
    vote_average: 8.1,
    vote_count: 1200,
    popularity: 80,
    ...extra,
  };
}

function tvSearch(id: number, title: string, year: string, extra: Json = {}): Json {
  return {
    id,
    name: title,
    original_name: title,
    first_air_date: `${year}-01-01`,
    overview: `《${title}》简介`,
    poster_path: `/p${id}.jpg`,
    vote_average: 8.1,
    vote_count: 1200,
    popularity: 80,
    ...extra,
  };
}

function movieDetail(id: number, title: string, year: string, extra: Json = {}): Json {
  return {
    id,
    title,
    original_title: title,
    tagline: "",
    overview: `《${title}》的简介。`,
    vote_average: 8.1,
    vote_count: 1200,
    genres: [{ id: 1, name: "剧情" }],
    runtime: 120,
    release_date: `${year}-01-01`,
    original_language: "zh",
    production_countries: [{ name: "中国" }],
    poster_path: `/p${id}.jpg`,
    backdrop_path: `/b${id}.jpg`,
    credits: {
      cast: [{ name: "演员甲", character: "角色甲", profile_path: `/c${id}.jpg` }],
      crew: [
        { job: "Director", name: "导演甲" },
        { job: "Writer", name: "编剧甲" },
      ],
    },
    videos: {
      results: [
        { site: "YouTube", type: "Trailer", key: "abcdefghijk", name: "预告", official: true, iso_639_1: "zh" },
      ],
    },
    recommendations: { results: [] },
    similar: { results: [] },
    ...extra,
  };
}

function tvDetail(id: number, title: string, year: string, extra: Json = {}): Json {
  return {
    id,
    name: title,
    original_name: title,
    tagline: "",
    overview: `《${title}》的简介。`,
    vote_average: 8.1,
    vote_count: 1200,
    genres: [{ id: 2, name: "剧情" }],
    number_of_seasons: 2,
    number_of_episodes: 16,
    first_air_date: `${year}-01-01`,
    original_language: "zh",
    production_countries: [{ name: "中国" }],
    poster_path: `/p${id}.jpg`,
    backdrop_path: `/b${id}.jpg`,
    created_by: [{ name: "主创甲" }],
    credits: {
      cast: [{ name: "演员乙", character: "角色乙", profile_path: `/c${id}.jpg` }],
      crew: [{ job: "Writer", name: "编剧乙" }],
    },
    videos: { results: [] },
    recommendations: { results: [] },
    similar: { results: [] },
    ...extra,
  };
}

interface Fixture {
  movie?: Json[];
  tv?: Json[];
  details?: Record<string, Json>;
}

function tmdbMock(fixture: Fixture) {
  return vi.fn(async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.origin !== "https://api.themoviedb.org") throw new Error("unexpected request host");
    const path = url.pathname.replace(/^\/3/, "");
    if (path === "/search/movie" || path === "/search/tv") {
      const results = path === "/search/movie" ? fixture.movie ?? [] : fixture.tv ?? [];
      return Response.json({ page: 1, total_pages: 1, results });
    }
    const match = /^\/(movie|tv)\/(\d+)$/.exec(path);
    if (match) {
      const detail = fixture.details?.[`${match[1]}:${match[2]}`];
      if (detail) return Response.json(detail);
    }
    return new Response("upstream-secret-body-not-for-browsers", { status: 404 });
  });
}

function asFetch(mock: ReturnType<typeof vi.fn>): typeof fetch {
  return mock as unknown as typeof fetch;
}

describe("归一化与 provider 类型提示", () => {
  it("标题归一化处理全角、空白、大小写与标点", () => {
    expect(normalizeTitle(" 流浪　地球：3 ")).toBe("流浪地球3");
    expect(normalizeTitle("The Shawshank Redemption")).toBe("theshawshankredemption");
    expect(normalizeTitle("ＡＢＣ－１２")).toBe("abc12");
    expect(normalizeTitle("沙丘：第二部")).toBe(normalizeTitle("沙丘 第二部"));
    expect(normalizeTitle(null)).toBe("");
    expect(normalizeTitle(42)).toBe("");
  });

  it("TMDb 文本去掉标签、控制字符并限制长度", () => {
    expect(tmdbText("  <b>标题</b>\n\n第二行  ", 80)).toBe("标题 第二行");
    expect(tmdbText("x".repeat(200), 20)).toHaveLength(20);
    expect(tmdbText(undefined, 20)).toBe("");
  });

  it("年份与类型提示按 provider 的 type_name 判断", () => {
    expect(yearOf("2023-04-01")).toBe("2023");
    expect(yearOf(" 2023 ")).toBe("2023");
    expect(yearOf("202")).toBe("");
    expect(yearOf(undefined)).toBe("");
    expect(mediaHint("电影")).toBe("movie");
    expect(mediaHint("动作片")).toBe("movie");
    expect(mediaHint("喜剧片")).toBe("movie");
    expect(mediaHint("剧场版")).toBe("movie");
    expect(mediaHint("电视剧")).toBe("tv");
    expect(mediaHint("国产剧")).toBe("tv");
    expect(mediaHint("短剧")).toBe("tv");
    expect(mediaHint("综艺")).toBe("tv");
    expect(mediaHint("纪录片")).toBe("tv");
    expect(mediaHint("动漫")).toBe("tv");
    expect(mediaHint("动画片")).toBe("tv");
    expect(mediaHint("")).toBe("any");
    expect(mediaHint("未分类")).toBe("any");
  });

  it("只生成 TMDB 官方图片地址，其他路径一律拒绝", () => {
    expect(tmdbImage("/abc.jpg", "w500")).toBe("https://image.tmdb.org/t/p/w500/abc.jpg");
    expect(tmdbImage("/A_b-1.PNG", "w1280")).toBe("https://image.tmdb.org/t/p/w1280/A_b-1.PNG");
    for (const path of [
      "https://evil.example/x.jpg",
      "http://image.tmdb.org/t/p/w500/x.jpg",
      "//image.tmdb.org/t/p/w500/x.jpg",
      "/../x.jpg",
      "/a/../x.jpg",
      "/x.svg",
      "/x.jpg?size=original",
      "/x.jpg#hash",
      "/x.jpg\r\nInjected: 1",
      "",
      null,
    ]) {
      expect(tmdbImage(path, "w500")).toBe("");
    }
    expect(tmdbImage("/x.jpg", "original" as never)).toBe("");
  });
});

describe("匹配评分", () => {
  const candidate = (extra: Json = {}) => ({
    title: "流浪地球2",
    originalTitle: "The Wandering Earth II",
    year: "2023",
    mediaType: "movie" as TmdbMediaType,
    popularity: 100,
    voteCount: 5000,
    ...extra,
  });

  it("片名完全一致优先，并接受 original_title 与标点归一化差异", () => {
    const exact = scoreTmdbCandidate("流浪地球 2", "2023", "movie", candidate());
    expect(exact).not.toBeNull();
    expect(exact!).toBeGreaterThan(100);
    const original = scoreTmdbCandidate("The Wandering Earth II", "", "any", candidate());
    expect(original).not.toBeNull();
    expect(scoreTmdbCandidate("完全无关的片名", "2023", "movie", candidate())).toBeNull();
  });

  it("年份边界：±2 年内可接受，超过两年直接排除", () => {
    const year = (value: string) => ({ title: "沙丘", originalTitle: "Dune", year: value, mediaType: "movie" as TmdbMediaType, popularity: 10, voteCount: 10 });
    expect(scoreTmdbCandidate("沙丘", "2021", "movie", year("2021"))).not.toBeNull();
    expect(scoreTmdbCandidate("沙丘", "2023", "movie", year("2024"))).not.toBeNull();
    expect(scoreTmdbCandidate("沙丘", "2023", "movie", year("2021"))).not.toBeNull();
    expect(scoreTmdbCandidate("沙丘", "2024", "movie", year("2021"))).toBeNull();
    expect(scoreTmdbCandidate("沙丘", "2024", "movie", year("2020"))).toBeNull();
  });

  it("同名翻拍按年份区分，类型按 provider 提示优先", () => {
    const base = { title: "沙丘", originalTitle: "Dune", mediaType: "movie" as TmdbMediaType, popularity: 20, voteCount: 100 };
    const newer = scoreTmdbCandidate("沙丘", "2021", "movie", { ...base, year: "2021" })!;
    const oneOff = scoreTmdbCandidate("沙丘", "2021", "movie", { ...base, year: "2022" })!;
    expect(newer).toBeGreaterThan(oneOff);
    expect(scoreTmdbCandidate("沙丘", "2021", "movie", { ...base, year: "1984" })).toBeNull();

    const movie = scoreTmdbCandidate("共享标题", "2023", "movie", { ...base, title: "共享标题", originalTitle: "Shared", year: "2023", mediaType: "movie" })!;
    const tv = scoreTmdbCandidate("共享标题", "2023", "movie", { ...base, title: "共享标题", originalTitle: "Shared", year: "2023", mediaType: "tv" })!;
    expect(movie).not.toBeNull();
    expect(tv).toBeNull();
    const tvPreferred = scoreTmdbCandidate("共享标题", "2023", "tv", { ...base, title: "共享标题", originalTitle: "Shared", year: "2023", mediaType: "tv" })!;
    const movieNonPreferred = scoreTmdbCandidate("共享标题", "2023", "tv", { ...base, title: "共享标题", originalTitle: "Shared", year: "2023", mediaType: "movie" })!;
    expect(tvPreferred).not.toBeNull();
    expect(movieNonPreferred).toBeNull();
  });

  it("没有年份的弱相似标题不会被接受", () => {
    const base = { title: "流浪地球2", originalTitle: "The Wandering Earth II", mediaType: "movie" as TmdbMediaType, popularity: 50, voteCount: 1000 };
    expect(scoreTmdbCandidate("流浪地球2", "", "movie", { ...base, year: "2023" })).not.toBeNull();
    expect(scoreTmdbCandidate("流浪地球", "", "movie", { ...base, year: "2023" })).toBeNull();
    expect(scoreTmdbCandidate("流浪", "", "movie", { ...base, year: "2023" })).toBeNull();
    expect(scoreTmdbCandidate("流浪地球", "", "movie", { ...base, year: "" })).toBeNull();
    expect(scoreTmdbCandidate("流浪地球", "2019", "movie", { ...base, year: "2023" })).toBeNull();
    expect(scoreTmdbCandidate("流浪地球", "2024", "movie", { ...base, year: "2023" })).not.toBeNull();
    expect(scoreTmdbCandidate("流浪地球", "2019", "movie", { ...base, year: "2019" })).not.toBeNull();
  });
});

describe("tmdbLookup 匹配（mock fetch）", () => {
  beforeEach(() => clearTmdbCache());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("按类型在同名同年电影/剧集中选择，并复用搜索缓存", async () => {
    const fetchMock = tmdbMock({
      movie: [movieSearch(101, "同名", "2023")],
      tv: [tvSearch(201, "同名", "2023")],
      details: {
        "movie:101": movieDetail(101, "同名电影", "2023"),
        "tv:201": tvDetail(201, "同名剧集", "2023"),
      },
    });
    const deps = { fetch: asFetch(fetchMock) };
    const movie = await tmdbLookup({ name: "同名", year: "2023", type: "电影" }, V4, deps);
    expect(movie?.mediaType).toBe("movie");
    expect(movie?.tmdbId).toBe(101);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][0]).toContain("/movie/101");

    const tv = await tmdbLookup({ name: "同名", year: "2023", type: "国产剧" }, V4, deps);
    expect(tv?.mediaType).toBe("tv");
    expect(tv?.tmdbId).toBe(201);
    // Same search cache, only the TV detail request is new.
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[3][0]).toContain("/tv/201");
  });

  it("同名翻拍按年份选择正确条目", async () => {
    const fetchMock = tmdbMock({
      movie: [movieSearch(301, "沙丘", "2021"), movieSearch(302, "沙丘", "1984")],
      details: {
        "movie:301": movieDetail(301, "沙丘", "2021"),
        "movie:302": movieDetail(302, "沙丘", "1984"),
      },
    });
    const deps = { fetch: asFetch(fetchMock) };
    expect((await tmdbLookup({ name: "沙丘", year: "2021", type: "电影" }, V4, deps))?.tmdbId).toBe(301);
    expect((await tmdbLookup({ name: "沙丘", year: "1984", type: "电影" }, V4, deps))?.tmdbId).toBe(302);
  });

  it("年份相差一年仍可匹配，相差太远或同名不相关则不匹配", async () => {
    const fetchMock = tmdbMock({
      movie: [movieSearch(401, "边界影片", "2024")],
      details: { "movie:401": movieDetail(401, "边界影片", "2024") },
    });
    const deps = { fetch: asFetch(fetchMock) };
    expect((await tmdbLookup({ name: "边界影片", year: "2023", type: "电影" }, V4, deps))?.tmdbId).toBe(401);
    expect(await tmdbLookup({ name: "边界影片", year: "2020", type: "电影" }, V4, deps)).toBeNull();
    expect(await tmdbLookup({ name: "完全无关", year: "2024", type: "电影" }, V4, deps)).toBeNull();
    expect(await tmdbLookup({ name: "   ", year: "2024", type: "电影" }, V4, deps)).toBeNull();
  });

  it("片名不同但 original_title 一致时可以匹配", async () => {
    const fetchMock = tmdbMock({
      movie: [movieSearch(501, "肖申克的救赎", "1994", { original_title: "The Shawshank Redemption" })],
      details: { "movie:501": movieDetail(501, "肖申克的救赎", "1994") },
    });
    const meta = await tmdbLookup(
      { name: "The Shawshank Redemption", year: "1994", type: "电影" },
      V4,
      { fetch: asFetch(fetchMock) },
    );
    expect(meta?.tmdbId).toBe(501);
  });

  it("无结果时返回 null 且不请求详情", async () => {
    const fetchMock = tmdbMock({ movie: [], tv: [] });
    const meta = await tmdbLookup({ name: "不存在的片名", year: "2023", type: "电影" }, V4, { fetch: asFetch(fetchMock) });
    expect(meta).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("DTO 归一化与安全过滤", () => {
  const raw: Json = {
    id: 603,
    title: "黑客帝国",
    original_title: "The Matrix",
    overview: "  一个黑客\n发现了<b>真相</b>。 <script>alert(1)</script>  ",
    tagline: "欢迎来到真实世界",
    vote_average: 8.23,
    vote_count: 25000,
    genres: [{ name: "动作" }, { name: "科幻" }, { name: "动作" }, { name: "" }],
    runtime: 136,
    release_date: "1999-03-30",
    original_language: "en",
    production_countries: [{ name: "美国" }],
    poster_path: "/matrix.jpg",
    backdrop_path: "/matrix-bg.jpg",
    credits: {
      cast: Array.from({ length: 14 }, (_, i) => ({
        name: `演员${i}`,
        character: `角色${i}`,
        profile_path: i === 0 ? "/face.jpg" : i === 1 ? "https://evil.example/face.jpg" : null,
      })),
      crew: [
        { job: "Director", name: "Lana Wachowski" },
        { job: "Director", name: "Lilly Wachowski" },
        { job: "Director", name: "Lana Wachowski" },
        { job: "Writer", name: "Lana Wachowski" },
        { job: "Screenplay", name: "David" },
        { job: "Producer", name: "不应出现" },
      ],
    },
    videos: {
      results: [
        { site: "YouTube", type: "Teaser", key: "teaser12345", name: "Teaser", official: false, iso_639_1: "en" },
        { site: "YouTube", type: "Trailer", key: "bad\" onclick", name: "bad", official: true },
        { site: "Vimeo", type: "Trailer", key: "vimeokey123", name: "bad site", official: true },
        { site: "YouTube", type: "Clip", key: "clipkey1234", name: "clip", official: true },
        { site: "YouTube", type: "Trailer", key: "ABCDEFGHIJK", name: "官方预告", official: true, iso_639_1: "zh" },
      ],
    },
    recommendations: {
      results: [
        { media_type: "movie", id: 604, title: "推荐一", release_date: "2003-01-01", poster_path: "/r1.jpg", overview: "推荐简介", vote_average: 7.8 },
        { media_type: "movie", id: 603, title: "自己不应出现" },
        { media_type: "x", id: 605, title: "非法媒体类型" },
        { media_type: "movie", id: 604, title: "重复推荐一" },
        { media_type: "movie", id: 606, title: "推荐二", release_date: "2004-01-01", poster_path: "https://evil.example/p.jpg" },
      ],
    },
    similar: {
      results: Array.from({ length: 10 }, (_, i) => ({
        media_type: "tv",
        id: 900 + i,
        name: `相似剧${i}`,
        first_air_date: "2020-05-01",
        poster_path: `/s${i}.jpg`,
        overview: "相似简介",
        vote_average: 7.1,
      })),
    },
    // Raw upstream fields that must never be copied into the DTO.
    homepage: "javascript:alert(1)",
    secret: "raw-upstream-field",
  };

  it("电影 DTO 字段、评分、去重、人数上限与目录限制正确", () => {
    const meta = normalizeTmdbDetail(raw, "movie");
    expect(meta.tmdbId).toBe(603);
    expect(meta.mediaType).toBe("movie");
    expect(meta.title).toBe("黑客帝国");
    expect(meta.originalTitle).toBe("The Matrix");
    expect(meta.rating).toBe(8.2);
    expect(meta.voteCount).toBe(25000);
    expect(meta.genres).toEqual(["动作", "科幻"]);
    expect(meta.runtime).toBe(136);
    expect(meta.seasons).toBeNull();
    expect(meta.episodes).toBeNull();
    expect(meta.releaseDate).toBe("1999-03-30");
    expect(meta.originalLanguage).toBe("en");
    expect(meta.countries).toEqual(["美国"]);
    expect(meta.poster).toBe("https://image.tmdb.org/t/p/w500/matrix.jpg");
    expect(meta.backdrop).toBe("https://image.tmdb.org/t/p/w1280/matrix-bg.jpg");
    expect(meta.cast).toHaveLength(12);
    expect(meta.cast[0]).toEqual({
      name: "演员0",
      character: "角色0",
      profile: "https://image.tmdb.org/t/p/w185/face.jpg",
    });
    expect(meta.cast[1].profile).toBe("");
    expect(meta.cast[2].profile).toBe("");
    expect(meta.directors).toEqual(["Lana Wachowski", "Lilly Wachowski"]);
    expect(meta.writers).toEqual(["Lana Wachowski", "David"]);
    expect(meta.trailer).toEqual({
      name: "官方预告",
      url: "https://www.youtube.com/watch?v=ABCDEFGHIJK",
    });
    expect(meta.similar).toHaveLength(8);
    expect(meta.similar.some((item) => item.tmdbId === 603)).toBe(false);
    expect(meta.similar.map((item) => item.tmdbId)).toEqual([604, 606, 900, 901, 902, 903, 904, 905]);
    expect(meta.similar[0]).toMatchObject({
      tmdbId: 604,
      mediaType: "movie",
      title: "推荐一",
      year: "2003",
      poster: "https://image.tmdb.org/t/p/w500/r1.jpg",
      rating: 7.8,
    });
    // The external poster URL was dropped; only TMDB paths survive.
    expect(meta.similar[1].poster).toBe("");
    // overview is plain text with tags stripped; no raw upstream fields copied.
    expect(meta.overview).not.toContain("<script>");
    expect(meta.overview).toContain("真相");
    expect(Object.keys(meta).sort()).toEqual([
      "backdrop", "cast", "countries", "directors", "episodes", "genres", "mediaType",
      "originalLanguage", "originalTitle", "overview", "poster", "rating", "releaseDate",
      "runtime", "seasons", "similar", "tagline", "title", "tmdbId", "trailer",
      "voteCount", "writers",
    ]);
    expect(Object.keys(meta.cast[0]).sort()).toEqual(["character", "name", "profile"]);
    expect(Object.keys(meta.similar[0]).sort()).toEqual([
      "mediaType", "originalTitle", "overview", "poster", "rating", "title", "tmdbId", "year",
    ]);
    expect(JSON.stringify(meta)).not.toContain("raw-upstream-field");
    expect(JSON.stringify(meta)).not.toContain("javascript:");
  });

  it("剧集 DTO 使用 name/first_air_date，并给出季数/集数/主创", () => {
    const tv = normalizeTmdbDetail(
      {
        id: 1399,
        name: "权力的游戏",
        original_name: "Game of Thrones",
        overview: "剧集简介",
        vote_average: 8.44,
        vote_count: 20000,
        genres: [{ name: "剧情" }],
        episode_run_time: [60],
        number_of_seasons: 8,
        number_of_episodes: 73,
        first_air_date: "2011-04-17",
        original_language: "en",
        origin_country: ["US"],
        poster_path: "/got.jpg",
        backdrop_path: "/got-bg.jpg",
        created_by: [{ name: "David Benioff" }, { name: "D. B. Weiss" }],
        credits: { cast: [], crew: [{ job: "Writer", name: "编剧丙" }] },
        videos: { results: [] },
      },
      "tv",
    );
    expect(tv).toMatchObject({
      tmdbId: 1399,
      mediaType: "tv",
      title: "权力的游戏",
      originalTitle: "Game of Thrones",
      runtime: null,
      seasons: 8,
      episodes: 73,
      releaseDate: "2011-04-17",
      rating: 8.4,
      countries: ["US"],
      poster: "https://image.tmdb.org/t/p/w500/got.jpg",
      backdrop: "https://image.tmdb.org/t/p/w1280/got-bg.jpg",
      trailer: null,
    });
    expect(tv.directors).toEqual(["David Benioff", "D. B. Weiss"]);
    expect(tv.writers).toEqual(expect.arrayContaining(["编剧丙", "David Benioff", "D. B. Weiss"]));
  });

  it("预告片必须同时满足 YouTube、Trailer/Teaser 与 11 位 key", () => {
    const withVideos = (results: unknown[]) =>
      normalizeTmdbDetail({ id: 1, title: "x", videos: { results } }, "movie").trailer;
    expect(withVideos([])).toBeNull();
    expect(withVideos([{ site: "YouTube", type: "Trailer", key: "short" }])).toBeNull();
    expect(withVideos([{ site: "YouTube", type: "Trailer", key: "abcdefghijkl" }])).toBeNull();
    expect(withVideos([{ site: "YouTube", type: "Clip", key: "abcdefghijk" }])).toBeNull();
    expect(withVideos([{ site: "YouTube", type: "Trailer", key: "javascript:" }])).toBeNull();
    expect(withVideos([{ site: "Dailymotion", type: "Trailer", key: "abcdefghijk" }])).toBeNull();
    expect(withVideos([{ site: "YouTube", type: "Teaser", key: "abc_DEF-123", name: "先导" }])).toEqual({
      name: "先导",
      url: "https://www.youtube.com/watch?v=abc_DEF-123",
    });
    expect(
      withVideos([
        { site: "YouTube", type: "Teaser", key: "teaser12345", official: true, name: "Teaser" },
        { site: "YouTube", type: "Trailer", key: "trailer1234", official: true, name: "Trailer" },
      ]),
    ).toEqual({ name: "Trailer", url: "https://www.youtube.com/watch?v=trailer1234" });
  });

  it("非法媒体类型或缺失 id 时不构造危险链接", () => {
    const meta = normalizeTmdbDetail(
      {
        id: 5,
        title: "x",
        poster_path: "https://image.tmdb.org/t/p/w500/../x.jpg",
        backdrop_path: "/ok.jpg",
        original_language: "<script>",
      },
      "movie",
    );
    expect(meta.poster).toBe("");
    expect(meta.backdrop).toBe("https://image.tmdb.org/t/p/w1280/ok.jpg");
    expect(meta.originalLanguage).toBe("");
    expect(normalizeTmdbDetail({ title: "无 id" }, "movie", 7).tmdbId).toBe(7);
  });
});

describe("TMDb 配置、优先级与错误封装", () => {
  beforeEach(() => clearTmdbCache());

  it("未配置或只有空白时优雅禁用，且不发起任何请求", async () => {
    expect(tmdbEnabled({})).toBe(false);
    expect(tmdbEnabled({ TMDB_API_KEY: "   " })).toBe(false);
    expect(tmdbEnabled(V3)).toBe(true);
    expect(tmdbEnabled(V4)).toBe(true);
    const fetchMock = vi.fn();
    expect(await tmdbLookup({ name: "电影", year: "2023", type: "电影" }, {}, { fetch: asFetch(fetchMock) })).toBeNull();
    expect(await tmdbLookup({ name: "电影", year: "2023", type: "电影" }, { TMDB_API_KEY: "  " }, { fetch: asFetch(fetchMock) })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("v4 Bearer 优先且不出现在 URL；v3 仅作为 api_key 回退", async () => {
    const fixture: Fixture = {
      movie: [movieSearch(101, "配置测试", "2023")],
      details: { "movie:101": movieDetail(101, "配置测试", "2023") },
    };
    const v4Fetch = tmdbMock(fixture);
    const v4Meta = await tmdbLookup(
      { name: "配置测试", year: "2023", type: "电影" },
      { TMDB_READ_ACCESS_TOKEN: V4.TMDB_READ_ACCESS_TOKEN, TMDB_API_KEY: V3.TMDB_API_KEY },
      { fetch: asFetch(v4Fetch) },
    );
    expect(v4Meta?.tmdbId).toBe(101);
    for (const [url, init] of v4Fetch.mock.calls) {
      expect(String(url)).not.toContain("api_key");
      expect(String(url)).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
      expect(String(url)).not.toContain(V3.TMDB_API_KEY);
      // Workers fetch rejects redirect:"error"; redirects must be manual and rejected.
      expect((init as RequestInit).redirect).toBe("manual");
      expect((init as RequestInit).headers).toMatchObject({
        Authorization: `Bearer ${V4.TMDB_READ_ACCESS_TOKEN}`,
      });
    }
    expect(JSON.stringify(v4Meta)).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
    expect(JSON.stringify(v4Meta)).not.toContain(V3.TMDB_API_KEY);

    clearTmdbCache();
    const v3Fetch = tmdbMock(fixture);
    const v3Meta = await tmdbLookup(
      { name: "配置测试", year: "2023", type: "电影" },
      V3,
      { fetch: asFetch(v3Fetch) },
    );
    expect(v3Meta?.tmdbId).toBe(101);
    const [v3Url, v3Init] = v3Fetch.mock.calls[0];
    expect(new URL(String(v3Url)).searchParams.get("api_key")).toBe(V3.TMDB_API_KEY);
    expect((v3Init as RequestInit).headers).not.toHaveProperty("Authorization");
    expect(JSON.stringify(v3Meta)).not.toContain(V3.TMDB_API_KEY);
  });

  it("HTTP 错误、网络错误与非法 JSON 统一封装且不泄露上游原文或令牌", async () => {
    const secretBody = "upstream-secret-body token=SHOULD-NOT-APPEAR";
    const cases: Array<[string, ReturnType<typeof vi.fn>]> = [
      ["http", vi.fn(async () => new Response(secretBody, { status: 500 }))],
      ["network", vi.fn(async () => { throw new TypeError(secretBody); })],
      ["json", vi.fn(async () => new Response("not json " + secretBody, { status: 200 }))],
      ["shape", vi.fn(async () => Response.json(null))],
      ["redirect", vi.fn(async () => new Response("", { status: 302, headers: { location: "https://example.invalid/redirected" } }))],
    ];
    for (const [label, fetchMock] of cases) {
      let caught: unknown;
      try {
        await tmdbLookup(
          { name: "错误测试", year: "2023", type: "电影" },
          V4,
          { fetch: asFetch(fetchMock) },
        );
      } catch (error) {
        caught = error;
      }
      expect(caught, label).toBeInstanceOf(TmdbUnavailableError);
      const error = caught as Error;
      expect(error.message).toBe("tmdb unavailable");
      expect(error.message).not.toContain("upstream-secret-body");
      expect(String(error)).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
    }
  });

  it("超时会中止请求并抛出 TmdbUnavailableError", async () => {
    const hanging = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        if (signal.aborted) reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      });
    });
    const started = Date.now();
    await expect(
      tmdbLookup(
        { name: "超时测试", year: "2023", type: "电影" },
        V4,
        { fetch: asFetch(hanging), timeoutMs: 15 },
      ),
    ).rejects.toBeInstanceOf(TmdbUnavailableError);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(hanging).toHaveBeenCalled();
  });
});

describe("进程内 TTL 缓存与容量", () => {
  beforeEach(() => clearTmdbCache());

  it("搜索 24h、详情 12h、最终结果 12h，过期后按层重新请求", async () => {
    const fixture: Fixture = {
      movie: [movieSearch(101, "缓存测试", "2023")],
      details: { "movie:101": movieDetail(101, "缓存测试", "2023") },
    };
    const fetchMock = tmdbMock(fixture);
    const start = 1_700_000_000_000;
    let now = start;
    const deps = { fetch: asFetch(fetchMock), now: () => now };
    const film = { name: "缓存测试", year: "2023", type: "电影" };

    const first = await tmdbLookup(film, V4, deps);
    expect(first?.tmdbId).toBe(101);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Complete cache hit: no API call at all.
    const second = await tmdbLookup(film, V4, deps);
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // 13h: lookup + detail expired, search cache (24h) still valid.
    now = start + 13 * 60 * 60 * 1000;
    const third = await tmdbLookup(film, V4, deps);
    expect(third).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[3][0]).toContain("/movie/101");

    // 25h+1ms: all three layers expired.
    now = start + 25 * 60 * 60 * 1000 + 1;
    const fourth = await tmdbLookup(film, V4, deps);
    expect(fourth).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(7);

    clearTmdbCache();
    await tmdbLookup(film, V4, deps);
    expect(fetchMock).toHaveBeenCalledTimes(10);
  });

  it("同一影片的并发查询只发起一组上游请求", async () => {
    const delayed = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return tmdbMock({
        movie: [movieSearch(101, "并发测试", "2023")],
        details: { "movie:101": movieDetail(101, "并发测试", "2023") },
      })(input);
    });
    const film = { name: "并发测试", year: "2023", type: "电影" };
    const [a, b] = await Promise.all([
      tmdbLookup(film, V4, { fetch: asFetch(delayed) }),
      tmdbLookup(film, V4, { fetch: asFetch(delayed) }),
    ]);
    expect(a?.tmdbId).toBe(101);
    expect(b?.tmdbId).toBe(101);
    expect(delayed).toHaveBeenCalledTimes(3);
  });

  it("缓存键数量有上限，不会无限增长", async () => {
    const empty = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toContain("/search/");
      return Response.json({ page: 1, total_pages: 0, results: [] });
    });
    const deps = { fetch: asFetch(empty) };
    for (let i = 0; i < 205; i++) {
      expect(await tmdbLookup({ name: `不存在的影片${i}`, year: "2023", type: "电影" }, V4, deps)).toBeNull();
    }
    const stats = tmdbCacheStats();
    expect(stats.lookups).toBe(200);
    expect(stats.searches).toBe(200);
    expect(stats.lookups).toBeLessThanOrEqual(200);
    expect(stats.searches).toBeLessThanOrEqual(200);
  });
});

describe("TMDB 路由契约（/api/vod/meta 与 /api/vod/image）", () => {
  const SESSION_TOKEN = "tmdb-route-test-session";

  function fakeEnv(secrets: Partial<Env> = {}, disabled: string[] = []): Env {
    const DB = {
      prepare(sql: string) {
        if (sql.includes("FROM sessions")) {
          return {
            bind: () => ({
              first: async () => ({
                session_hash: await sha256Hex(SESSION_TOKEN),
                user_id: "user-1",
                csrf_token: "csrf",
                session_created_at: 1,
                expires_at: Date.now() + 60 * 60 * 1000,
                user_agent: null,
                ip: null,
                username: "route-tester",
                password_hash: "hash",
                role: "user",
                disabled: 0,
                user_created_at: 1,
                user_updated_at: 1,
                last_login_at: null,
              }),
            }),
          };
        }
        if (sql.includes("vod_disabled")) {
          return { all: async () => ({ results: disabled.map((provider) => ({ provider })) }) };
        }
        if (sql.includes("FROM vod_sources")) {
          return {
            all: async () => ({ results: [] }),
            bind: () => ({ first: async () => null }),
          };
        }
        throw new Error("unexpected SQL in test: " + sql);
      },
    };
    return { DB, ASSETS: {} as Fetcher, ...secrets } as unknown as Env;
  }

  function providerMock(name: string, year: string, type: string, tmdb: any) {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      if (url.hostname === "iqiyizyapi.com") {
        const id = url.searchParams.get("ids") ?? "1";
        return Response.json({
          page: 1,
          pagecount: 1,
          list: [
            {
              vod_id: id,
              vod_name: name,
              type_name: type,
              vod_year: year,
              vod_pic: "",
              vod_play_url: "正片$https://play.ly166.com:65/v/route-test.m3u8",
              vod_content: "测试简介",
            },
          ],
        });
      }
      return tmdb(input, init);
    });
  }

  const requestFor = (id: string, cookie = true) =>
    new Request("https://mytv.test/api/vod/meta?id=" + encodeURIComponent(id), {
      headers: cookie ? { cookie: `mytv_session=${SESSION_TOKEN}` } : {},
    });

  const imageRequest = (query: string, cookie = true) =>
    new Request("https://mytv.test/api/vod/image?" + query, {
      headers: cookie ? { cookie: `mytv_session=${SESSION_TOKEN}` } : {},
    });

  beforeEach(() => clearTmdbCache());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("Worker 入口已注册该路由（未登录经 index 返回 401 JSON）", async () => {
    const response = await worker.fetch(new Request("https://mytv.test/api/vod/meta?id=iq-1"), fakeEnv());
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "unauthorized" } });
  });

  it("只处理 /api/vod/meta，其他路径返回 null 且不鉴权", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(await vodMetaRoutes(new Request("https://mytv.test/api/vod"), fakeEnv(), "/api/vod")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("未登录返回 401，不访问片源或 TMDB", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(
      vodMetaRoutes(requestFor("iq-1", false), fakeEnv(V4), "/api/vod/meta"),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("只接受合法片源 id，不接受额外查询参数或 TMDB id", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    for (const id of ["iq-abc", "zz-1", "iq-12345678901", "", "iq-1/extra", "iq-1%00"]) {
      await expect(
        vodMetaRoutes(requestFor(id), fakeEnv(V4), "/api/vod/meta"),
      ).rejects.toMatchObject({ status: 400, code: "bad_vod" });
    }
    const injected = new Request(
      "https://mytv.test/api/vod/meta?id=iq-abc&query=anything&tmdbId=999&language=en",
      { headers: { cookie: `mytv_session=${SESSION_TOKEN}` } },
    );
    await expect(vodMetaRoutes(injected, fakeEnv(V4), "/api/vod/meta")).rejects.toMatchObject({
      status: 400,
      code: "bad_vod",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("未配置 TMDB 时返回 enabled:false，仅通过片源 detail 校验 id", async () => {
    const tmdb = vi.fn();
    const fetchMock = providerMock("未配置影片", "2023", "电影", tmdb);
    vi.stubGlobal("fetch", fetchMock);
    const response = await vodMetaRoutes(requestFor("iq-8101"), fakeEnv(), "/api/vod/meta");
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ enabled: false, matched: false });
    expect(tmdb).not.toHaveBeenCalled();
    const hosts = fetchMock.mock.calls.map(([input]) => new URL(String(input)).hostname);
    expect(hosts).toEqual(["iqiyizyapi.com"]);
  });

  it("已禁用片源不查询 TMDB；TMDB 只使用 provider 校验后的片名/年份/类型", async () => {
    const tmdb = tmdbMock({
      movie: [movieSearch(101, "流浪地球2", "2023")],
      details: { "movie:101": movieDetail(101, "流浪地球2", "2023") },
    });
    vi.stubGlobal("fetch", providerMock("流浪地球2", "2023", "电影", tmdb));
    await expect(
      vodMetaRoutes(requestFor("iq-8102"), fakeEnv(V4, ["iq"]), "/api/vod/meta"),
    ).rejects.toMatchObject({ status: 502, code: "vod_unavailable" });
    expect(tmdb).not.toHaveBeenCalled();
  });

  it("成功时返回安全 DTO，不泄露令牌、上游原文或其他用户数据", async () => {
    const tmdb = tmdbMock({
      movie: [movieSearch(101, "流浪地球2", "2023")],
      details: { "movie:101": movieDetail(101, "流浪地球2", "2023") },
    });
    const fetchMock = providerMock("流浪地球2", "2023", "电影", tmdb);
    vi.stubGlobal("fetch", fetchMock);
    const response = await vodMetaRoutes(requestFor("iq-8103"), fakeEnv(V4), "/api/vod/meta");
    expect(response?.status).toBe(200);
    const text = await response!.text();
    const body = JSON.parse(text);
    expect(body).toMatchObject({
      enabled: true,
      matched: true,
      meta: {
        tmdbId: 101,
        mediaType: "movie",
        title: "流浪地球2",
        poster: "https://image.tmdb.org/t/p/w500/p101.jpg",
        backdrop: "https://image.tmdb.org/t/p/w1280/b101.jpg",
      },
    });
    expect(body.meta.poster).toMatch(/^https:\/\/image\.tmdb\.org\/t\/p\/w500\//);
    expect(text).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
    expect(text).not.toContain("route-tester");
    expect(text).not.toContain("password");
    expect(text).not.toContain("upstream-secret-body");
    // Provider metadata (desc/name/year/type) still comes from the provider and
    // the TMDB section is additive: no provider fields are present in meta.
    expect(body.meta).not.toHaveProperty("desc");
    expect(body.meta).not.toHaveProperty("options");
    // TMDB requests used the Bearer header, never the v3 query fallback.
    const tmdbCalls = fetchMock.mock.calls.filter(([input]) =>
      new URL(String(input)).hostname === "api.themoviedb.org",
    );
    expect(tmdbCalls).toHaveLength(3);
    for (const [input, init] of tmdbCalls) {
      expect(String(input)).not.toContain("api_key");
      expect((init as RequestInit).headers).toMatchObject({
        Authorization: `Bearer ${V4.TMDB_READ_ACCESS_TOKEN}`,
      });
    }
  });

  it("TMDB 无匹配时返回 200 enabled:true matched:false", async () => {
    const tmdb = tmdbMock({ movie: [], tv: [] });
    vi.stubGlobal("fetch", providerMock("没有对应影片", "2023", "电影", tmdb));
    const response = await vodMetaRoutes(requestFor("iq-8104"), fakeEnv(V4), "/api/vod/meta");
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ enabled: true, matched: false });
  });

  it("TMDB 上游错误映射为 502 tmdb_unavailable，不把上游原文返回浏览器", async () => {
    const tmdb = vi.fn(async () => new Response("upstream-secret-body token=SHOULD-NOT-LEAK", { status: 500 }));
    vi.stubGlobal("fetch", providerMock("上游失败影片", "2023", "电影", tmdb));
    let caught: unknown;
    try {
      await vodMetaRoutes(requestFor("iq-8105"), fakeEnv(V4), "/api/vod/meta");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HttpError);
    const error = caught as HttpError;
    expect(error.status).toBe(502);
    expect(error.code).toBe("tmdb_unavailable");
    expect(error.message).toBe("TMDB 资料暂时不可用，请稍后重试");
    expect(JSON.stringify(error)).not.toContain("upstream-secret-body");
    expect(JSON.stringify(error)).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
  });

  it("图片代理未登录返回 401，不访问 image.tmdb.org", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(
      vodMetaRoutes(imageRequest("size=w500&file=abc.jpg", false), fakeEnv(), "/api/vod/image"),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("Worker 入口已注册图片路由（未登录经 index 返回 401 JSON）", async () => {
    const response = await worker.fetch(
      new Request("https://mytv.test/api/vod/image?size=w500&file=abc.jpg"),
      fakeEnv(),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "unauthorized" } });
  });

  it("图片代理只接受白名单 size 与严格 TMDB 文件名，拒绝路径穿越和任意 URL", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const badQueries = [
      "size=original&file=abc.jpg",
      "size=w99&file=abc.jpg",
      "size=W500&file=abc.jpg",
      "size=w500",
      "size=w500&file=",
      "file=abc.jpg",
      "size=w500&file=../abc.jpg",
      "size=w500&file=%2F..%2Fabc.jpg",
      "size=w500&file=a/b.jpg",
      "size=w500&file=%2Fabc%2Fdef.jpg",
      "size=w500&file=abc.svg",
      "size=w500&file=abc.jpg%00.png",
      "size=w500&file=a..jpg",
      "size=w500&file=.jpg",
      "size=w500&file=abc.jpg%3Fsize=original",
      "size=w500&file=https%3A%2F%2Fevil.example%2Fx.jpg",
      "size=w500&file=//evil.example/x.jpg",
      "size=w500&file=..%2Fx.jpg&file=abc.jpg",
    ];
    for (const query of badQueries) {
      await expect(
        vodMetaRoutes(imageRequest(query), fakeEnv(), "/api/vod/image"),
      ).rejects.toMatchObject({ status: 400, code: "bad_image" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("图片代理成功时流式透传，带 image content-type、length、缓存和安全头", async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(bytes, {
        status: 200,
        headers: { "content-type": "image/jpeg", "content-length": String(bytes.length) },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    // %2Fabc.jpg exercises the optional single leading slash in `file`.
    const response = await vodMetaRoutes(
      imageRequest("size=w500&file=%2Fabc.jpg"),
      fakeEnv(),
      "/api/vod/image",
    );
    expect(response?.status).toBe(200);
    expect(response!.headers.get("content-type")).toBe("image/jpeg");
    expect(response!.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(response!.headers.get("content-length")).toBe("8");
    expect(response!.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await response!.arrayBuffer())).toEqual(bytes);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://image.tmdb.org/t/p/w500/abc.jpg");
    expect(init).toMatchObject({ method: "GET", redirect: "manual", headers: { Accept: "image/*" } });
    expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal);
    // No TMDB API credential and no browser cookie is forwarded to the image host.
    expect(String(url)).not.toContain("api_key");
    expect(JSON.stringify(init)).not.toContain(SESSION_TOKEN);
    expect(JSON.stringify(init)).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
  });

  it("图片文件名不带前导斜杠同样可代理，content-length 缺失时不伪造", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/webp" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const response = await vodMetaRoutes(
      imageRequest("size=w780&file=abc_DEF-1.webp"),
      fakeEnv(),
      "/api/vod/image",
    );
    expect(response?.status).toBe(200);
    expect(response!.headers.get("content-type")).toBe("image/webp");
    expect(response!.headers.get("content-length")).toBeNull();
    expect(new Uint8Array(await response!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://image.tmdb.org/t/p/w780/abc_DEF-1.webp");
  });

  it("上游带 content-encoding 时不沿用压缩后的 content-length", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-encoding": "gzip",
          "content-length": "999",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const response = await vodMetaRoutes(
      imageRequest("size=w500&file=abc.png"),
      fakeEnv(),
      "/api/vod/image",
    );
    expect(response?.status).toBe(200);
    expect(response!.headers.get("content-length")).toBeNull();
    expect(new Uint8Array(await response!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("图片上游非 2xx、3xx、非图片或网络错误一律 502 image_unavailable 且不泄露上游信息", async () => {
    const secret = "upstream-secret-body token=SHOULD-NOT-LEAK";
    const cases: Array<[string, any]> = [
      ["404", vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(secret, { status: 404 }))],
      ["500", vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(secret, { status: 500 }))],
      ["html", vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(secret, { status: 200, headers: { "content-type": "text/html" } }))],
      ["json", vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ error: secret }))],
      ["octet-stream", vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1, 2]), { status: 200, headers: { "content-type": "application/octet-stream" } }))],
      ["empty-200", vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 200, headers: { "content-type": "image/jpeg" } }))],
      ["302", vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 302, headers: { "content-type": "image/jpeg", location: "https://evil.example/x.jpg" } }))],
      ["301", vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(secret, { status: 301, headers: { "content-type": "image/jpeg", location: "https://evil.example/x.jpg" } }))],
      ["network", vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => { throw new TypeError(secret); })],
    ];
    for (const [label, fetchMock] of cases) {
      vi.stubGlobal("fetch", fetchMock);
      let caught: unknown;
      try {
        await vodMetaRoutes(imageRequest("size=w500&file=abc.jpg"), fakeEnv(), "/api/vod/image");
      } catch (error) {
        caught = error;
      }
      expect(caught, label).toBeInstanceOf(HttpError);
      expect(caught).toMatchObject({
        status: 502,
        code: "image_unavailable",
        message: "图片暂时无法加载，请稍后重试",
      });
      expect(JSON.stringify(caught)).not.toContain("upstream-secret-body");
      expect(JSON.stringify(caught)).not.toContain("evil.example");
      const [url, init] = fetchMock.mock.calls[0];
      expect(String(url)).toBe("https://image.tmdb.org/t/p/w500/abc.jpg");
      expect(init).toMatchObject({ redirect: "manual" });
    }
  });

  it("图片上游超时（可注入）映射为 502 image_unavailable", async () => {
    const hanging = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      }),
    );
    const started = Date.now();
    await expect(
      proxyTmdbImage("w500", "abc.jpg", { fetch: hanging as unknown as typeof fetch, timeoutMs: 15 }),
    ).rejects.toMatchObject({ status: 502, code: "image_unavailable" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("图片代理助手只接受规范化的白名单参数", async () => {
    const fetchSpy = vi.fn();
    await expect(
      proxyTmdbImage("original", "abc.jpg", { fetch: fetchSpy as unknown as typeof fetch }),
    ).rejects.toMatchObject({ status: 400, code: "bad_image" });
    await expect(
      proxyTmdbImage("w500", "/abc.jpg", { fetch: fetchSpy as unknown as typeof fetch }),
    ).rejects.toMatchObject({ status: 400, code: "bad_image" });
    await expect(
      proxyTmdbImage("w500", "../abc.jpg", { fetch: fetchSpy as unknown as typeof fetch }),
    ).rejects.toMatchObject({ status: 400, code: "bad_image" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("可选 IMDb id 与 TMDB 评分分离，非法外部标识直接丢弃", () => {
    const meta = normalizeTmdbDetail({
      id: 77,
      title: "外部标识影片",
      release_date: "2023-01-01",
      vote_average: 7.6,
      vote_count: 100,
      external_ids: { imdb_id: "tt1234567" },
    }, "movie");
    expect(meta.imdbId).toBe("tt1234567");
    expect(meta.rating).toBe(7.6);
    expect(meta).not.toHaveProperty("imdbRating");
    expect(normalizeTmdbDetail({ id: 78, title: "坏标识", external_ids: { imdb_id: "javascript:1" } }, "movie")).not.toHaveProperty("imdbId");
  });

  it("HPP 普通插件 TMDB 查询严格校验参数，返回 IMDb 标识与独立评分", async () => {
    const tmdb = tmdbMock({
      movie: [movieSearch(101, "插件影片", "2023")],
      details: {
        "movie:101": { ...movieDetail(101, "插件影片", "2023"), external_ids: { imdb_id: "tt1234567" } },
      },
    });
    vi.stubGlobal("fetch", tmdb);
    const request = new Request(
      "https://mytv.test/api/vod/meta/hpp?title=" + encodeURIComponent("插件影片") + "&year=2023&type=movie",
      { headers: { cookie: `mytv_session=${SESSION_TOKEN}` } },
    );
    const response = await vodMetaRoutes(request, fakeEnv(V4), "/api/vod/meta/hpp");
    expect(response?.status).toBe(200);
    const body = await response!.json() as Json;
    expect(body).toMatchObject({
      enabled: true,
      matched: true,
      meta: { tmdbId: 101, mediaType: "movie", imdbId: "tt1234567", rating: 8.1 },
    });
    expect(body.meta).not.toHaveProperty("imdbRating");
    const calls = tmdb.mock.calls.map(([input]) => new URL(String(input)));
    expect(calls).toHaveLength(3);
    expect(calls.some((url) => url.pathname === "/3/movie/101" &&
      url.searchParams.get("append_to_response")?.includes("external_ids"))).toBe(true);
    expect(calls.every((url) => !url.searchParams.has("api_key"))).toBe(true);
    expect(JSON.stringify(body)).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
  });

  it("HPP TMDB 查询拒绝多余/重复/畸形参数和未登录请求，未配置时不发起网络", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const authHeaders = { cookie: `mytv_session=${SESSION_TOKEN}` };
    const hpp = (query: string, cookie = true) => new Request(
      "https://mytv.test/api/vod/meta/hpp?" + query,
      { headers: cookie ? authHeaders : {} },
    );
    await expect(vodMetaRoutes(hpp("title=x", false), fakeEnv(V4), "/api/vod/meta/hpp"))
      .rejects.toMatchObject({ status: 401, code: "unauthorized" });
    for (const query of [
      "title=x&tmdbId=1",
      "title=x&platform=web",
      "title=x&title=y",
      "title=x&year=23",
      "title=x&year=2023&year=2024",
      "title=" + "x".repeat(121),
      "year=2023",
    ]) {
      await expect(vodMetaRoutes(hpp(query), fakeEnv(V4), "/api/vod/meta/hpp"))
        .rejects.toMatchObject({ status: 400, code: "bad_hpp_meta" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    const disabled = await vodMetaRoutes(hpp("title=" + encodeURIComponent("无配置影片")), fakeEnv(), "/api/vod/meta/hpp");
    expect(await disabled?.json()).toEqual({ enabled: false, matched: false });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("HPP 类型提示支持插件英文类型并保留 unknown 回退", () => {
    expect(mediaHint("movie")).toBe("movie");
    expect(mediaHint("series")).toBe("tv");
    expect(mediaHint("anime")).toBe("tv");
    expect(mediaHint("variety")).toBe("tv");
    expect(mediaHint("documentary")).toBe("tv");
    expect(mediaHint("other")).toBe("any");
  });
});

describe("前端 TMDB 图片同源改写", () => {
  it("仅把通过严格校验的 TMDB 官方图片路径改写到 /api/vod/image", () => {
    expect(tmdbArtworkUrl("https://image.tmdb.org/t/p/w500/abc.jpg")).toBe(
      "/api/vod/image?size=w500&file=abc.jpg",
    );
    expect(tmdbArtworkUrl("https://image.tmdb.org/t/p/w1280/a_b-C.webp")).toBe(
      "/api/vod/image?size=w1280&file=a_b-C.webp",
    );
    expect(tmdbArtworkUrl("https://image.tmdb.org/t/p/w185/face.JPG")).toBe(
      "/api/vod/image?size=w185&file=face.JPG",
    );
    expect(tmdbArtworkUrl("https://image.tmdb.org/t/p/w500/abc.jpg?x=1")).toBe("");
    expect(tmdbArtworkUrl("http://image.tmdb.org/t/p/w500/abc.jpg")).toBe("");
    expect(tmdbArtworkUrl("https://evil.example/t/p/w500/abc.jpg")).toBe("");
    expect(tmdbArtworkUrl("https://image.tmdb.org/t/p/original/abc.jpg")).toBe("");
    expect(tmdbArtworkUrl("https://image.tmdb.org/t/p/w500/a/b.jpg")).toBe("");
    expect(tmdbArtworkUrl("https://image.tmdb.org/t/p/w500/../abc.jpg")).toBe("");
    expect(tmdbArtworkUrl("https://image.tmdb.org/t/p/w500/abc.svg")).toBe("");
    expect(tmdbArtworkUrl("javascript:alert(1)")).toBe("");
    expect(tmdbArtworkUrl(null)).toBe("");
    expect(tmdbArtworkUrl("")).toBe("");
  });
});
