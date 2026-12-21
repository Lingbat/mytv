import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import { HttpError, handleError } from "../../src/worker/lib/http";
import {
  TmdbUnavailableError,
  clearTmdbCache,
  normalizeTmdbPersonDetails,
  normalizeTmdbPersonSummary,
  tmdbCacheStats,
  tmdbEnabled,
  tmdbImage,
  tmdbPersonDetails,
  tmdbPersonSearch,
} from "../../src/worker/lib/tmdb";
import { vodPeopleRoutes } from "../../src/worker/routes/vod-people";

type Json = Record<string, any>;

const V4 = { TMDB_READ_ACCESS_TOKEN: "v4-people-token-must-not-leak" };
const V3 = { TMDB_API_KEY: "v3-people-key-must-not-leak" };
const SECRET = "upstream-secret-body token=SHOULD-NOT-LEAK";

function movieCredit(id: number, title: string, year: string, extra: Json = {}): Json {
  return {
    id,
    media_type: "movie",
    title,
    original_title: `${title}（原题）`,
    release_date: `${year}-03-04`,
    poster_path: `/m${id}.jpg`,
    vote_average: 7.5,
    vote_count: 100,
    popularity: 10,
    character: "角色",
    credit_id: `credit-${id}`,
    ...extra,
  };
}

function tvCredit(id: number, title: string, year: string, extra: Json = {}): Json {
  return {
    id,
    media_type: "tv",
    name: title,
    original_name: `${title}（原题）`,
    first_air_date: `${year}-03-04`,
    poster_path: `/t${id}.jpg`,
    vote_average: 7.5,
    vote_count: 100,
    popularity: 10,
    character: "角色",
    credit_id: `credit-${id}`,
    ...extra,
  };
}

function personSearchItem(id: number, name: string, extra: Json = {}): Json {
  return {
    id,
    name,
    original_name: `${name} Original`,
    profile_path: `/person${id}.jpg`,
    known_for_department: "Acting",
    popularity: 50 + id,
    known_for: [
      { id: 1000 + id, media_type: "movie", title: `电影${id}`, release_date: "2020-01-01" },
      { id: 2000 + id, media_type: "tv", name: `剧集${id}`, first_air_date: "2021-01-01" },
    ],
    ...extra,
  };
}

function personDetail(id: number, name: string, extra: Json = {}): Json {
  return {
    id,
    name,
    original_name: `${name} Original`,
    profile_path: `/person${id}.jpg`,
    biography: `${name} 的简介。`,
    birthday: "1974-04-03",
    place_of_birth: "中国北京",
    known_for_department: "Acting",
    homepage: "https://evil.example/raw-homepage",
    also_known_as: ["raw-alias-should-not-leak"],
    combined_credits: {
      cast: [
        movieCredit(501, "流浪地球", "2019", {
          popularity: 80,
          vote_average: 7.9,
          vote_count: 1000,
          character: "刘培强",
          credit_id: "credit-501",
          poster_path: "/m501.jpg",
        }),
        tvCredit(601, "繁花", "2023", {
          popularity: 90,
          vote_average: 8.5,
          vote_count: 2000,
          character: "阿宝",
          credit_id: "credit-601",
          poster_path: "/t601.jpg",
        }),
      ],
      crew: [movieCredit(701, "幕后作品", "2018", { popularity: 999 })],
    },
    ...extra,
  };
}

interface PeopleFixture {
  people?: Json[];
  details?: Record<string, Json>;
}

function tmdbMock(fixture: PeopleFixture) {
  return vi.fn(async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.origin !== "https://api.themoviedb.org") throw new Error("unexpected request host");
    const path = url.pathname.replace(/^\/3/, "");
    if (path === "/search/person") {
      return Response.json({ page: 1, total_pages: 1, results: fixture.people ?? [] });
    }
    const match = /^\/person\/(\d+)$/.exec(path);
    if (match) {
      const detail = fixture.details?.[match[1]];
      if (detail) return Response.json(detail);
      return new Response(SECRET, { status: 404 });
    }
    return new Response("upstream-secret-body-not-for-browsers", { status: 404 });
  });
}

function asFetch(mock: ReturnType<typeof vi.fn>): typeof fetch {
  return mock as unknown as typeof fetch;
}

async function capture(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

/** Fetch mocks covering the transports that must map to TmdbUnavailableError. */
function failureCases(): Array<[string, ReturnType<typeof vi.fn>]> {
  return [
    ["429", vi.fn(async () => new Response(SECRET, { status: 429 }))],
    ["500", vi.fn(async () => new Response(SECRET, { status: 500 }))],
    ["network", vi.fn(async () => { throw new TypeError(SECRET); })],
    ["bad-json", vi.fn(async () => new Response("not json " + SECRET, { status: 200 }))],
    ["shape-null", vi.fn(async () => Response.json(null))],
    ["shape-array", vi.fn(async () => Response.json([{ id: 1 }]))],
    ["redirect-302", vi.fn(async () => new Response("", { status: 302, headers: { location: "https://example.invalid/next" } }))],
    ["redirect-301", vi.fn(async () => new Response("", { status: 301, headers: { location: "https://example.invalid/next" } }))],
  ];
}

function hangingFetch() {
  return vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return;
      if (signal.aborted) reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      signal.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      );
    });
  });
}

describe("演员 DTO 归一化与图片安全", () => {
  it("搜索候选只复制白名单字段并生成官方 w185 头像", () => {
    const raw = personSearchItem(12, "吴京", {
      name: "  <b>吴京</b>\n ",
      original_name: "Wu Jing",
      profile_path: "/wujing.jpg",
      known_for_department: "Acting",
      popularity: 123.4567,
      homepage: "https://evil.example/raw-homepage",
      access_token: "raw-token-must-not-leak",
      known_for: [
        { id: 101, media_type: "movie", title: "战狼", release_date: "2015-04-02" },
        { id: 202, media_type: "tv", name: "小李飞刀", first_air_date: "1999-01-01" },
        { id: 101, media_type: "movie", title: "战狼", release_date: "2015-04-02" },
        { id: 303, media_type: "person", name: "不是作品" },
        { id: "bad", media_type: "movie", title: "坏 id" },
        { id: 404, media_type: "movie", title: "无年份" },
        { id: 405, media_type: "tv", name: "" },
      ],
    });
    const person = normalizeTmdbPersonSummary(raw);
    expect(person).toEqual({
      tmdbId: 12,
      name: "吴京",
      originalName: "Wu Jing",
      profile: "https://image.tmdb.org/t/p/w185/wujing.jpg",
      knownForDepartment: "Acting",
      popularity: 123.457,
      knownFor: [
        { title: "战狼", year: "2015", mediaType: "movie" },
        { title: "小李飞刀", year: "1999", mediaType: "tv" },
        { title: "无年份", year: "", mediaType: "movie" },
      ],
    });
    expect(Object.keys(person!).sort()).toEqual(
      ["knownFor", "knownForDepartment", "name", "originalName", "popularity", "profile", "tmdbId"].sort(),
    );
    expect(Object.keys(person!.knownFor[0]).sort()).toEqual(["mediaType", "title", "year"]);
    const text = JSON.stringify(person);
    expect(text).not.toContain("evil.example");
    expect(text).not.toContain("raw-token");
    expect(text).not.toContain("homepage");
  });

  it("演员头像与作品海报只允许 TMDB 官方图片路径", () => {
    const badPaths: unknown[] = [
      "https://evil.example/x.jpg",
      "http://image.tmdb.org/t/p/w185/x.jpg",
      "//image.tmdb.org/t/p/w185/x.jpg",
      "/../x.jpg",
      "/a/../x.jpg",
      "/x.svg",
      "/x.jpg?size=original",
      "/x.jpg#hash",
      "/x.jpg\r\nInjected: 1",
      "",
      null,
    ];
    for (const path of badPaths) {
      expect(normalizeTmdbPersonSummary(personSearchItem(12, "吴京", { profile_path: path }))!.profile).toBe("");
      const raw = personDetail(12, "吴京");
      raw.profile_path = path;
      raw.combined_credits.cast[0].poster_path = path;
      const detail = normalizeTmdbPersonDetails(raw)!;
      expect(detail.profile).toBe("");
      expect(detail.credits.find((credit) => credit.tmdbId === 501)!.poster).toBe("");
    }
    expect(tmdbImage("/ok_name-1.webp", "w185")).toBe(
      "https://image.tmdb.org/t/p/w185/ok_name-1.webp",
    );
    expect(normalizeTmdbPersonSummary(personSearchItem(12, "吴京", { profile_path: "/ok.jpg" }))!.profile).toBe(
      "https://image.tmdb.org/t/p/w185/ok.jpg",
    );
    expect(normalizeTmdbPersonDetails(personDetail(12, "吴京"))!.profile).toBe(
      "https://image.tmdb.org/t/p/w500/person12.jpg",
    );
  });

  it("搜索候选缺少 id/名字返回 null，original_name 可兜底，known_for 最多 6 条", () => {
    expect(normalizeTmdbPersonSummary(null)).toBeNull();
    expect(normalizeTmdbPersonSummary({ id: 0, name: "无 id" })).toBeNull();
    expect(normalizeTmdbPersonSummary({ id: 12, name: "  ", original_name: "" })).toBeNull();
    expect(normalizeTmdbPersonSummary({ id: 10_000_000_000, name: "超长 id" })).toBeNull();
    const fallback = normalizeTmdbPersonSummary({ id: 12, original_name: "Wu Jing" });
    expect(fallback?.name).toBe("Wu Jing");
    expect(fallback?.originalName).toBe("Wu Jing");

    const knownFor = Array.from({ length: 10 }, (_, index) => ({
      id: index + 1,
      media_type: "movie",
      title: `作品${index + 1}`,
      release_date: "2020-01-01",
    }));
    expect(normalizeTmdbPersonSummary(personSearchItem(12, "吴京", { known_for: knownFor }))!.knownFor).toHaveLength(6);
  });

  it("演员详情字段、文本清洗、生日校验与 biography 2000 字截断", () => {
    const person = normalizeTmdbPersonDetails(personDetail(12, "吴京"))!;
    expect(person).toEqual({
      tmdbId: 12,
      name: "吴京",
      originalName: "吴京 Original",
      profile: "https://image.tmdb.org/t/p/w500/person12.jpg",
      biography: "吴京 的简介。",
      birthday: "1974-04-03",
      placeOfBirth: "中国北京",
      knownForDepartment: "Acting",
      credits: [
        {
          tmdbId: 601,
          mediaType: "tv",
          title: "繁花",
          originalTitle: "繁花（原题）",
          year: "2023",
          releaseDate: "2023-03-04",
          poster: "https://image.tmdb.org/t/p/w500/t601.jpg",
          rating: 8.5,
          voteCount: 2000,
          character: "阿宝",
          popularity: 90,
          creditId: "credit-601",
        },
        {
          tmdbId: 501,
          mediaType: "movie",
          title: "流浪地球",
          originalTitle: "流浪地球（原题）",
          year: "2019",
          releaseDate: "2019-03-04",
          poster: "https://image.tmdb.org/t/p/w500/m501.jpg",
          rating: 7.9,
          voteCount: 1000,
          character: "刘培强",
          popularity: 80,
          creditId: "credit-501",
        },
      ],
    });
    expect(Object.keys(person).sort()).toEqual(
      ["biography", "birthday", "credits", "knownForDepartment", "name", "originalName", "placeOfBirth", "profile", "tmdbId"].sort(),
    );
    expect(Object.keys(person.credits[0]).sort()).toEqual(
      ["character", "creditId", "mediaType", "originalTitle", "popularity", "poster", "rating", "releaseDate", "title", "tmdbId", "voteCount", "year"].sort(),
    );
    const text = JSON.stringify(person);
    expect(text).not.toContain("evil.example");
    expect(text).not.toContain("raw-alias");
    expect(text).not.toContain("幕后作品");
    expect(text).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);

    const truncated = normalizeTmdbPersonDetails(
      personDetail(12, "吴京", {
        biography: "<b>" + "x".repeat(2100) + "</b>",
        birthday: "1974/04/03",
        place_of_birth: "<i>北京</i>\n中国",
      }),
    )!;
    expect(truncated.biography).toHaveLength(2000);
    expect(truncated.birthday).toBe("");
    expect(truncated.placeOfBirth).toBe("北京 中国");
    expect(
      normalizeTmdbPersonDetails(personDetail(12, "吴京", { birthday: " 1974-04-03 " }))!.birthday,
    ).toBe("1974-04-03");
  });

  it("详情缺少可用身份返回 null，id 缺失时可用 fallbackId，raw id 优先", () => {
    expect(normalizeTmdbPersonDetails(null)).toBeNull();
    expect(normalizeTmdbPersonDetails({})).toBeNull();
    expect(normalizeTmdbPersonDetails({ id: 12 })).toBeNull();
    expect(normalizeTmdbPersonDetails({ id: 0, name: "坏 id" })).toBeNull();
    expect(normalizeTmdbPersonDetails({ id: 12, name: "" }, 77)).toBeNull();
    expect(normalizeTmdbPersonDetails({ name: "兜底名字" }, 77)!.tmdbId).toBe(77);
    expect(normalizeTmdbPersonDetails({ id: 12, name: "原始", original_name: "" }, 77)).toMatchObject({
      tmdbId: 12,
      name: "原始",
      originalName: "原始",
    });
    const fallback = normalizeTmdbPersonDetails({ name: "兜底名字" }, 77)!;
    expect(fallback.credits).toEqual([]);
    expect(fallback.profile).toBe("");
  });

  it("credits 只取 cast、过滤无效 title/年份、按 media_type+id 去重且 movie/tv 同 id 均保留", () => {
    const raw = personDetail(12, "吴京", {
      combined_credits: {
        cast: [
          movieCredit(501, "流浪地球", "2019", { popularity: 80, character: "首次角色" }),
          movieCredit(501, "流浪地球", "2019", { popularity: 80, character: "重复角色" }),
          tvCredit(501, "同号剧集", "2020", { popularity: 70, character: "电视角色" }),
          { ...movieCredit(502, "无类型", "2020"), media_type: "person" },
          movieCredit(0, "坏 id", "2020"),
          { ...movieCredit(503, "无标题", "2020"), title: "", original_title: "" },
          { ...movieCredit(504, "无日期", "2020"), release_date: "" },
          { ...movieCredit(505, "坏日期", "2020"), release_date: "2020/01/01" },
          { id: 506, media_type: "movie", title: "缺日期" },
          { id: 508, media_type: "tv", name: "无年份剧集" },
          movieCredit(507, "有效作品", "2021", { popularity: 5 }),
        ],
        crew: [movieCredit(701, "幕后作品", "2018", { popularity: 999 })],
      },
    });
    const credits = normalizeTmdbPersonDetails(raw)!.credits;
    expect(credits.map((credit) => `${credit.mediaType}:${credit.tmdbId}`)).toEqual([
      "movie:501",
      "tv:501",
      "movie:507",
    ]);
    expect(credits[0].character).toBe("首次角色");
    expect(credits.find((credit) => credit.tmdbId === 701)).toBeUndefined();
    expect(credits.find((credit) => credit.tmdbId === 506)).toBeUndefined();
  });

  it("creditId 仅接受安全字符，非法时置空", () => {
    const raw = personDetail(12, "吴京", {
      combined_credits: {
        cast: [
          movieCredit(501, "流浪地球", "2019", { credit_id: "bad id<script>", poster_path: "https://evil.example/post.jpg" }),
          movieCredit(502, "安全作品", "2020", { credit_id: "safe_credit-2" }),
        ],
      },
    });
    const credits = normalizeTmdbPersonDetails(raw)!.credits;
    expect(credits.find((credit) => credit.tmdbId === 501)!.creditId).toBe("");
    expect(credits.find((credit) => credit.tmdbId === 501)!.poster).toBe("");
    expect(credits.find((credit) => credit.tmdbId === 502)!.creditId).toBe("safe_credit-2");
  });

  it("credits 按热度降序、同热度按年份降序、再按标题排序", () => {
    const cast = [
      movieCredit(1, "低热度", "2024", { popularity: 1 }),
      tvCredit(2, "同热度旧作", "2001", { popularity: 10 }),
      movieCredit(3, "同热度新作", "2022", { popularity: 10 }),
      movieCredit(4, "同热度同年乙", "2020", { popularity: 10 }),
      movieCredit(5, "同热度同年甲", "2020", { popularity: 10 }),
      movieCredit(6, "最高热度", "1990", { popularity: 99 }),
    ];
    const credits = normalizeTmdbPersonDetails(
      personDetail(12, "吴京", { combined_credits: { cast } }),
    )!.credits;
    expect(credits.map((credit) => credit.title)).toEqual([
      "最高热度",
      "同热度新作",
      "同热度同年乙",
      "同热度同年甲",
      "同热度旧作",
      "低热度",
    ]);
  });

  it("credits 最多 40 条，保留热度最高的 40 部", () => {
    const cast = Array.from({ length: 45 }, (_, index) =>
      movieCredit(1000 + index, `作品${index + 1}`, "2020", { popularity: index + 1 }),
    );
    const credits = normalizeTmdbPersonDetails(
      personDetail(12, "吴京", { combined_credits: { cast } }),
    )!.credits;
    expect(credits).toHaveLength(40);
    expect(credits[0].title).toBe("作品45");
    expect(credits[39].title).toBe("作品6");
    expect(credits.some((credit) => credit.tmdbId === 1000)).toBe(false);
  });
});

describe("tmdbPersonSearch（mock fetch）", () => {
  beforeEach(() => clearTmdbCache());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("请求 /search/person 的固定参数与 Bearer，最多 6 个候选，字段白名单且不泄漏令牌", async () => {
    const people = [
      personSearchItem(100, "吴京", {
        access_token: "raw-token-must-not-leak",
        homepage: "https://evil.example/raw-homepage",
        biography: "raw-biography-must-not-leak",
      }),
      ...Array.from({ length: 6 }, (_, index) => personSearchItem(101 + index, `演员${index + 2}`)),
      personSearchItem(100, "重复演员"),
    ];
    const fetchMock = tmdbMock({ people });
    const deps = { fetch: asFetch(fetchMock) };
    const results = await tmdbPersonSearch(" 吴京 ", V4, deps);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [input, init] = fetchMock.mock.calls[0];
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.themoviedb.org");
    expect(url.pathname).toBe("/3/search/person");
    expect(url.searchParams.get("query")).toBe("吴京");
    expect(url.searchParams.get("language")).toBe("zh-CN");
    expect(url.searchParams.get("include_adult")).toBe("false");
    expect(url.searchParams.get("page")).toBe("1");
    expect(url.searchParams.has("api_key")).toBe(false);
    expect(url.searchParams.has("append_to_response")).toBe(false);
    const requestInit = init as RequestInit;
    expect(requestInit.redirect).toBe("manual");
    expect(requestInit.headers).toMatchObject({
      Authorization: `Bearer ${V4.TMDB_READ_ACCESS_TOKEN}`,
    });
    expect(String(input)).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);

    expect(results).toHaveLength(6);
    expect(results.map((person) => person.tmdbId)).toEqual([100, 101, 102, 103, 104, 105]);
    expect(results[0]).toEqual({
      tmdbId: 100,
      name: "吴京",
      originalName: "吴京 Original",
      profile: "https://image.tmdb.org/t/p/w185/person100.jpg",
      knownForDepartment: "Acting",
      popularity: 150,
      knownFor: [
        { title: "电影100", year: "2020", mediaType: "movie" },
        { title: "剧集100", year: "2021", mediaType: "tv" },
      ],
    });
    const text = JSON.stringify(results);
    expect(text).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
    expect(text).not.toContain("raw-token");
    expect(text).not.toContain("evil.example");
    expect(text).not.toContain("raw-biography");
    expect(text).not.toContain("upstream-secret");
    for (const person of results) {
      expect(person.profile).toMatch(/^https:\/\/image\.tmdb\.org\/t\/p\/w185\//);
      expect(Object.keys(person).sort()).toEqual(
        ["knownFor", "knownForDepartment", "name", "originalName", "popularity", "profile", "tmdbId"].sort(),
      );
    }

    // Second call is served from the 24h in-process cache: no upstream call,
    // no credentials in the cached DTO.
    const cached = await tmdbPersonSearch("吴京", V4, deps);
    expect(cached).toEqual(results);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(tmdbCacheStats().personSearches).toBe(1);
  });

  it("仅配置 v3 key 时回退为 api_key，且不带 Authorization", async () => {
    const fetchMock = tmdbMock({ people: [personSearchItem(100, "吴京")] });
    const results = await tmdbPersonSearch("吴京", V3, { fetch: asFetch(fetchMock) });
    expect(results).toHaveLength(1);
    const [input, init] = fetchMock.mock.calls[0];
    const url = new URL(String(input));
    expect(url.searchParams.get("api_key")).toBe(V3.TMDB_API_KEY);
    expect(url.searchParams.has("language")).toBe(true);
    expect((init as RequestInit).headers).not.toHaveProperty("Authorization");
    expect(JSON.stringify(results)).not.toContain(V3.TMDB_API_KEY);
  });

  it("未配置凭据或空白/纯标点 query 返回空数组且不发起请求", async () => {
    const spy = vi.fn();
    for (const env of [{}, { TMDB_API_KEY: "   " }, { TMDB_READ_ACCESS_TOKEN: "" }]) {
      expect(await tmdbPersonSearch("吴京", env, { fetch: asFetch(spy) })).toEqual([]);
    }
    for (const query of ["", "   ", "\u0000\n", "！！？", "  　 "]) {
      expect(await tmdbPersonSearch(query, V4, { fetch: asFetch(spy) })).toEqual([]);
    }
    expect(spy).not.toHaveBeenCalled();
    expect(tmdbEnabled(V4)).toBe(true);
    expect(tmdbEnabled({})).toBe(false);
  });

  it("空结果返回 []", async () => {
    const fetchMock = tmdbMock({});
    expect(await tmdbPersonSearch("查无此人", V4, { fetch: asFetch(fetchMock) })).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("429/500/坏 JSON/网络错误/非法对象/3xx 统一抛出 TmdbUnavailableError 且不泄露原文或令牌", async () => {
    for (const [label, fetchMock] of failureCases()) {
      clearTmdbCache();
      const caught = await capture(tmdbPersonSearch("错误测试", V4, { fetch: asFetch(fetchMock) }));
      expect(caught, label).toBeInstanceOf(TmdbUnavailableError);
      const error = caught as TmdbUnavailableError;
      expect(error.message, label).toBe("tmdb unavailable");
      expect(String(error), label).not.toContain("SHOULD-NOT-LEAK");
      expect(String(error), label).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
      expect(error, label).not.toHaveProperty("cause");
      expect(fetchMock, label).toHaveBeenCalledTimes(1);
    }
    // Failures are not cached: a later successful call still works.
    clearTmdbCache();
    await expect(tmdbPersonSearch("错误测试", V4, { fetch: asFetch(failureCases()[0][1]) })).rejects.toBeInstanceOf(
      TmdbUnavailableError,
    );
    const ok = tmdbMock({ people: [personSearchItem(100, "错误测试")] });
    expect(await tmdbPersonSearch("错误测试", V4, { fetch: asFetch(ok) })).toHaveLength(1);
  });

  it("超时会中止请求并抛出 TmdbUnavailableError", async () => {
    const hanging = hangingFetch();
    const started = Date.now();
    await expect(
      tmdbPersonSearch("超时测试", V4, { fetch: asFetch(hanging), timeoutMs: 15 }),
    ).rejects.toBeInstanceOf(TmdbUnavailableError);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(hanging).toHaveBeenCalled();
  });

  it("搜索缓存 TTL 24h，过期后重新请求", async () => {
    const fetchMock = tmdbMock({ people: [personSearchItem(100, "缓存演员")] });
    const start = 1_700_000_000_000;
    let now = start;
    const deps = { fetch: asFetch(fetchMock), now: () => now };
    const first = await tmdbPersonSearch("缓存演员", V4, deps);
    expect(first).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    now = start + 24 * 60 * 60 * 1000 - 1;
    expect(await tmdbPersonSearch("缓存演员", V4, deps)).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    now = start + 24 * 60 * 60 * 1000 + 1;
    expect(await tmdbPersonSearch("缓存演员", V4, deps)).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("同一演员查询并发只发起一次上游请求", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return tmdbMock({ people: [personSearchItem(100, "并发演员")] })(input, init);
    });
    const [a, b] = await Promise.all([
      tmdbPersonSearch("并发演员", V4, { fetch: asFetch(fetchMock) }),
      tmdbPersonSearch("并发演员", V4, { fetch: asFetch(fetchMock) }),
    ]);
    expect(a).toHaveLength(1);
    expect(b).toEqual(a);
    expect(calls).toBe(1);
  });

  it("搜索缓存键数量有上限（100），不会无限增长", async () => {
    const empty = vi.fn(async () => Response.json({ page: 1, total_pages: 0, results: [] }));
    for (let index = 0; index < 105; index++) {
      expect(
        await tmdbPersonSearch(`查无此人${index}`, V4, { fetch: asFetch(empty) }),
      ).toEqual([]);
    }
    const stats = tmdbCacheStats();
    expect(stats.personSearches).toBe(100);
    expect(stats.personSearches).toBeLessThanOrEqual(100);
    expect(empty).toHaveBeenCalledTimes(105);
    expect(stats).not.toHaveProperty("data");
  });
});

describe("tmdbPersonDetails（mock fetch）", () => {
  beforeEach(() => clearTmdbCache());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("请求 /person/{id} 的固定参数与 Bearer，归一化 movie/tv 作品并缓存", async () => {
    const fetchMock = tmdbMock({ details: { "123": personDetail(123, "吴京") } });
    const deps = { fetch: asFetch(fetchMock) };
    const first = await tmdbPersonDetails(123, V4, deps);
    expect(first).toEqual(normalizeTmdbPersonDetails(personDetail(123, "吴京"), 123));
    expect(first?.credits.map((credit) => `${credit.mediaType}:${credit.tmdbId}`)).toEqual([
      "tv:601",
      "movie:501",
    ]);
    expect(first?.credits.find((credit) => credit.tmdbId === 701)).toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [input, init] = fetchMock.mock.calls[0];
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.themoviedb.org");
    expect(url.pathname).toBe("/3/person/123");
    expect(url.searchParams.get("language")).toBe("zh-CN");
    expect(url.searchParams.get("append_to_response")).toBe("combined_credits");
    expect(url.searchParams.has("api_key")).toBe(false);
    const requestInit = init as RequestInit;
    expect(requestInit.redirect).toBe("manual");
    expect(requestInit.headers).toMatchObject({
      Authorization: `Bearer ${V4.TMDB_READ_ACCESS_TOKEN}`,
    });
    expect(String(input)).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);

    const text = JSON.stringify(first);
    expect(text).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
    expect(text).not.toContain("evil.example");
    expect(text).not.toContain("raw-alias");
    expect(text).not.toContain("upstream-secret");

    const second = await tmdbPersonDetails(123, V4, deps);
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("TMDB 404 返回 null（代表未匹配）并缓存该空结果，不泄露上游原文", async () => {
    const fetchMock = tmdbMock({ details: {} });
    const deps = { fetch: asFetch(fetchMock) };
    expect(await tmdbPersonDetails(999, V4, deps)).toBeNull();
    expect(await tmdbPersonDetails(999, V4, deps)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(tmdbCacheStats().personDetails).toBe(1);
  });

  it("不可用 payload（空对象/无名字）返回 null；有效 payload 可用 fallbackId", async () => {
    for (const body of [{}, { id: 123 }, { id: 123, name: "" }, { results: [] }]) {
      clearTmdbCache();
      const fetchMock = vi.fn(async () => Response.json(body));
      expect(await tmdbPersonDetails(123, V4, { fetch: asFetch(fetchMock) })).toBeNull();
    }
    clearTmdbCache();
    const fetchMock = vi.fn(async () => Response.json({ name: "只有名字" }));
    const person = await tmdbPersonDetails(123, V4, { fetch: asFetch(fetchMock) });
    expect(person?.tmdbId).toBe(123);
    expect(person?.name).toBe("只有名字");
  });

  it("非法 id 或未配置 TMDB 返回 null 且不发起请求", async () => {
    const spy = vi.fn();
    for (const id of [0, -1, 1.5, NaN, Infinity, 10_000_000_000]) {
      expect(await tmdbPersonDetails(id, V4, { fetch: asFetch(spy) })).toBeNull();
    }
    expect(await tmdbPersonDetails(123, {}, { fetch: asFetch(spy) })).toBeNull();
    expect(await tmdbPersonDetails(123, { TMDB_API_KEY: "  " }, { fetch: asFetch(spy) })).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("429/500/坏 JSON/网络错误/非法对象/3xx 统一抛出 TmdbUnavailableError 且不泄露原文或令牌", async () => {
    for (const [label, fetchMock] of failureCases()) {
      clearTmdbCache();
      const caught = await capture(tmdbPersonDetails(123, V4, { fetch: asFetch(fetchMock) }));
      expect(caught, label).toBeInstanceOf(TmdbUnavailableError);
      const error = caught as TmdbUnavailableError;
      expect(error.message, label).toBe("tmdb unavailable");
      expect(String(error), label).not.toContain("SHOULD-NOT-LEAK");
      expect(String(error), label).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
      expect(fetchMock, label).toHaveBeenCalledTimes(1);
    }
  });

  it("超时会中止请求并抛出 TmdbUnavailableError", async () => {
    const hanging = hangingFetch();
    const started = Date.now();
    await expect(
      tmdbPersonDetails(123, V4, { fetch: asFetch(hanging), timeoutMs: 15 }),
    ).rejects.toBeInstanceOf(TmdbUnavailableError);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(hanging).toHaveBeenCalled();
  });

  it("详情缓存 TTL 12h，过期后重新请求", async () => {
    const fetchMock = tmdbMock({ details: { "123": personDetail(123, "缓存演员") } });
    const start = 1_700_000_000_000;
    let now = start;
    const deps = { fetch: asFetch(fetchMock), now: () => now };
    const first = await tmdbPersonDetails(123, V4, deps);
    expect(first?.tmdbId).toBe(123);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    now = start + 12 * 60 * 60 * 1000 - 1;
    expect(await tmdbPersonDetails(123, V4, deps)).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    now = start + 12 * 60 * 60 * 1000 + 1;
    expect(await tmdbPersonDetails(123, V4, deps)).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("详情缓存键数量有上限（200），不会无限增长", async () => {
    const dynamic = vi.fn(async (input: RequestInfo | URL) => {
      const id = Number(new URL(String(input)).pathname.split("/").pop());
      return Response.json(
        personDetail(id, `演员${id}`, { combined_credits: { cast: [], crew: [] } }),
      );
    });
    for (let index = 1; index <= 205; index++) {
      const person = await tmdbPersonDetails(index, V4, { fetch: asFetch(dynamic) });
      expect(person?.tmdbId).toBe(index);
    }
    expect(tmdbCacheStats().personDetails).toBe(200);
    expect(tmdbCacheStats().personDetails).toBeLessThanOrEqual(200);
    expect(dynamic).toHaveBeenCalledTimes(205);
  });
});

describe("演员路由契约（/api/vod/people）", () => {
  const SESSION_TOKEN = "tmdb-people-route-test-session";

  function fakeEnv(secrets: Partial<Env> = {}): Env {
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
                username: "people-route-tester",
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
        throw new Error("unexpected SQL in test: " + sql);
      },
    };
    return { DB, ASSETS: {} as Fetcher, ...secrets } as unknown as Env;
  }

  const requestFor = (query: string, cookie = true, method = "GET") =>
    new Request("https://mytv.test/api/vod/people" + (query ? "?" + query : ""), {
      method,
      headers: cookie ? { cookie: `mytv_session=${SESSION_TOKEN}` } : {},
    });

  beforeEach(() => clearTmdbCache());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("只处理精确路径 /api/vod/people，其余返回 null 且不鉴权、不请求上游", async () => {
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    for (const path of ["/api/vod/people/", "/api/vod/people/x", "/api/vod/peoplex", "/api/vod/meta", "/api/vod", "/api/vod/people/extra"]) {
      expect(
        await vodPeopleRoutes(requestFor("q=%E5%90%B4%E4%BA%AC", false), fakeEnv(V4), path),
      ).toBeNull();
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("缺少登录态返回 401，搜索与详情都不访问上游", async () => {
    const spy = vi.fn();
    for (const query of ["q=%E5%90%B4%E4%BA%AC", "id=123"]) {
      await expect(
        vodPeopleRoutes(requestFor(query, false), fakeEnv(V4), "/api/vod/people", {
          fetch: asFetch(spy),
        }),
      ).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("非 GET 方法返回 405 method_not_allowed", async () => {
    await expect(
      vodPeopleRoutes(
        requestFor("q=%E5%90%B4%E4%BA%AC", true, "POST"),
        fakeEnv(V4),
        "/api/vod/people",
      ),
    ).rejects.toMatchObject({ status: 405, code: "method_not_allowed" });
  });

  it("未配置 TMDB 时搜索与详情都返回 200 禁用态，不访问上游", async () => {
    const spy = vi.fn();
    const env = fakeEnv();
    const search = await vodPeopleRoutes(
      requestFor("q=" + encodeURIComponent("吴京")),
      env,
      "/api/vod/people",
      { fetch: asFetch(spy) },
    );
    expect(search?.status).toBe(200);
    expect(await search!.json()).toEqual({ enabled: false, people: [] });
    const detail = await vodPeopleRoutes(requestFor("id=123"), env, "/api/vod/people", {
      fetch: asFetch(spy),
    });
    expect(detail?.status).toBe(200);
    expect(await detail!.json()).toEqual({ enabled: false, matched: false });
    expect(spy).not.toHaveBeenCalled();
    // Disabled env stays disabled even for otherwise-valid params.
    expect(tmdbEnabled(env)).toBe(false);
  });

  it("非法 q 返回 400 bad_people（清洗后为空、超 50 字符、无参数或 q+id 同时给）", async () => {
    const spy = vi.fn();
    const badQueries = [
      "q=",
      "q=%20%20",
      "q=%00%07",
      "q=%E2%80%8B",
      "q=" + "a".repeat(51),
      "q=" + encodeURIComponent("吴".repeat(51)),
    ];
    for (const query of badQueries) {
      await expect(
        vodPeopleRoutes(requestFor(query), fakeEnv(V4), "/api/vod/people", {
          fetch: asFetch(spy),
        }),
      ).rejects.toMatchObject({ status: 400, code: "bad_people" });
    }
    for (const query of ["", "id=123&q=" + encodeURIComponent("吴京")]) {
      await expect(
        vodPeopleRoutes(requestFor(query), fakeEnv(V4), "/api/vod/people", {
          fetch: asFetch(spy),
        }),
      ).rejects.toMatchObject({ status: 400, code: "bad_people" });
    }
    // Parameters are validated before the enabled check: disabled TMDB still 400s.
    await expect(
      vodPeopleRoutes(requestFor("q=%20"), fakeEnv(), "/api/vod/people"),
    ).rejects.toMatchObject({ status: 400, code: "bad_people" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("非法 id 返回 400 bad_people（仅 1..10 位十进制数字且 >0）", async () => {
    const spy = vi.fn();
    for (const id of ["0", "0000", "abc", "12345678901", "-1", "1.5", "12%203", "0x10", "%20", "", "%EF%BC%91%EF%BC%92%EF%BC%93"]) {
      await expect(
        vodPeopleRoutes(requestFor("id=" + id), fakeEnv(V4), "/api/vod/people", {
          fetch: asFetch(spy),
        }),
      ).rejects.toMatchObject({ status: 400, code: "bad_people" });
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("q 先清除控制/格式字符再校验长度，恰好 50 字符可通过", async () => {
    const fetchMock = tmdbMock({ people: [personSearchItem(100, "吴京")] });
    const cleaned = await vodPeopleRoutes(
      requestFor("q=" + encodeURIComponent(" 吴\u200b京\u0000\n ")),
      fakeEnv(V4),
      "/api/vod/people",
      { fetch: asFetch(fetchMock) },
    );
    expect(cleaned?.status).toBe(200);
    const cleanedBody = (await cleaned!.json()) as { matched: boolean };
    expect(cleanedBody.matched).toBe(true);
    const upstream = new URL(String(fetchMock.mock.calls[0][0]));
    expect(upstream.searchParams.get("query")).toBe("吴京");

    const length50 = await vodPeopleRoutes(
      requestFor("q=" + "a".repeat(50)),
      fakeEnv(),
      "/api/vod/people",
    );
    expect(length50?.status).toBe(200);
    expect(await length50!.json()).toEqual({ enabled: false, people: [] });
  });

  it("只识别 q/id，其他查询参数被忽略且不会透传给 TMDB", async () => {
    const fetchMock = tmdbMock({ people: [personSearchItem(100, "吴京")] });
    const query =
      "q=" +
      encodeURIComponent("吴京") +
      "&language=en&page=7&include_adult=true&query=evil&append_to_response=videos&api_key=client-key-to-ignore&tmdbId=999";
    const response = await vodPeopleRoutes(requestFor(query), fakeEnv(V4), "/api/vod/people", {
      fetch: asFetch(fetchMock),
    });
    expect(response?.status).toBe(200);
    const upstream = new URL(String(fetchMock.mock.calls[0][0]));
    expect(upstream.searchParams.get("language")).toBe("zh-CN");
    expect(upstream.searchParams.get("page")).toBe("1");
    expect(upstream.searchParams.get("include_adult")).toBe("false");
    expect(upstream.searchParams.get("query")).toBe("吴京");
    expect(upstream.searchParams.has("append_to_response")).toBe(false);
    expect(upstream.searchParams.get("api_key")).toBeNull();
  });

  it("搜索成功返回 enabled/matched/people 安全 DTO，响应不泄漏令牌与上游原文，并命中缓存", async () => {
    const people = [
      personSearchItem(100, "吴京", {
        access_token: "raw-token-must-not-leak",
        homepage: "https://evil.example/raw-homepage",
        biography: "raw-biography-must-not-leak",
      }),
      ...Array.from({ length: 6 }, (_, index) => personSearchItem(101 + index, `演员${index + 2}`)),
    ];
    const fetchMock = tmdbMock({ people });
    const env = fakeEnv(V4);
    const response = await vodPeopleRoutes(
      requestFor("q=" + encodeURIComponent(" 吴京 ")),
      env,
      "/api/vod/people",
      { fetch: asFetch(fetchMock) },
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toContain("application/json");
    expect(response?.headers.get("cache-control")).toBe("no-store");
    const text = await response!.text();
    const body = JSON.parse(text);
    expect(Object.keys(body).sort()).toEqual(["enabled", "matched", "people"]);
    expect(body.enabled).toBe(true);
    expect(body.matched).toBe(true);
    expect(body.people).toHaveLength(6);
    expect(body.people[0]).toEqual({
      tmdbId: 100,
      name: "吴京",
      originalName: "吴京 Original",
      profile: "https://image.tmdb.org/t/p/w185/person100.jpg",
      knownForDepartment: "Acting",
      popularity: 150,
      knownFor: [
        { title: "电影100", year: "2020", mediaType: "movie" },
        { title: "剧集100", year: "2021", mediaType: "tv" },
      ],
    });
    for (const secret of [
      V4.TMDB_READ_ACCESS_TOKEN,
      "raw-token",
      "evil.example",
      "raw-biography",
      "upstream-secret",
      "people-route-tester",
    ]) {
      expect(text).not.toContain(secret);
    }
    const upstream = new URL(String(fetchMock.mock.calls[0][0]));
    expect(upstream.pathname).toBe("/3/search/person");
    expect(upstream.searchParams.get("query")).toBe("吴京");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const again = await vodPeopleRoutes(
      requestFor("q=" + encodeURIComponent("吴京")),
      fakeEnv(V4),
      "/api/vod/people",
      { fetch: asFetch(fetchMock) },
    );
    expect(await again!.json()).toEqual(body);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("搜索空结果返回 200 enabled:true matched:false people:[]", async () => {
    const fetchMock = tmdbMock({});
    const response = await vodPeopleRoutes(
      requestFor("q=" + encodeURIComponent("没有这个演员")),
      fakeEnv(V4),
      "/api/vod/people",
      { fetch: asFetch(fetchMock) },
    );
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({ enabled: true, matched: false, people: [] });
  });

  it("详情成功返回 enabled/matched/person 安全 DTO，忽略额外参数并命中缓存", async () => {
    const fetchMock = tmdbMock({ details: { "123": personDetail(123, "吴京") } });
    const response = await vodPeopleRoutes(
      requestFor("id=123&foo=bar&language=en&page=3"),
      fakeEnv(V4),
      "/api/vod/people",
      { fetch: asFetch(fetchMock) },
    );
    expect(response?.status).toBe(200);
    const text = await response!.text();
    const body = JSON.parse(text);
    expect(Object.keys(body).sort()).toEqual(["enabled", "matched", "person"]);
    expect(body.enabled).toBe(true);
    expect(body.matched).toBe(true);
    expect(body.person.tmdbId).toBe(123);
    expect(body.person.name).toBe("吴京");
    expect(body.person.credits.map((credit: Json) => `${credit.mediaType}:${credit.tmdbId}`)).toEqual([
      "tv:601",
      "movie:501",
    ]);
    for (const secret of [
      V4.TMDB_READ_ACCESS_TOKEN,
      "evil.example",
      "raw-alias",
      "upstream-secret",
      "people-route-tester",
    ]) {
      expect(text).not.toContain(secret);
    }
    const upstream = new URL(String(fetchMock.mock.calls[0][0]));
    expect(upstream.pathname).toBe("/3/person/123");
    expect(upstream.searchParams.get("language")).toBe("zh-CN");
    expect(upstream.searchParams.get("append_to_response")).toBe("combined_credits");
    expect(upstream.searchParams.has("page")).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const again = await vodPeopleRoutes(requestFor("id=123"), fakeEnv(V4), "/api/vod/people", {
      fetch: asFetch(fetchMock),
    });
    expect(await again!.json()).toEqual(body);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("详情 404 返回 200 enabled:true matched:false，并缓存空结果", async () => {
    const fetchMock = tmdbMock({ details: {} });
    const response = await vodPeopleRoutes(requestFor("id=999"), fakeEnv(V4), "/api/vod/people", {
      fetch: asFetch(fetchMock),
    });
    expect(response?.status).toBe(200);
    const text = await response!.text();
    expect(JSON.parse(text)).toEqual({ enabled: true, matched: false });
    expect(text).not.toContain("upstream-secret");
    expect(text).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
    await vodPeopleRoutes(requestFor("id=999"), fakeEnv(V4), "/api/vod/people", {
      fetch: asFetch(fetchMock),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("上游 429/500/坏 JSON/网络错误/3xx 映射为 502 tmdb_unavailable，不泄露上游或令牌（搜索与详情）", async () => {
    for (const [label, fetchMock] of failureCases()) {
      clearTmdbCache();
      const caught = await capture(
        vodPeopleRoutes(
          requestFor("q=" + encodeURIComponent("错误测试")),
          fakeEnv(V4),
          "/api/vod/people",
          { fetch: asFetch(fetchMock) },
        ),
      );
      expect(caught, label).toBeInstanceOf(HttpError);
      const error = caught as HttpError;
      expect(error.status, label).toBe(502);
      expect(error.code, label).toBe("tmdb_unavailable");
      expect(error.message, label).toBe("TMDB 资料暂时不可用，请稍后重试");
      expect(JSON.stringify(error), label).not.toContain("SHOULD-NOT-LEAK");
      expect(JSON.stringify(error), label).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
      const rendered = handleError(error);
      expect(rendered.status, label).toBe(502);
      const renderedText = await rendered.text();
      expect(renderedText, label).not.toContain("SHOULD-NOT-LEAK");
      expect(renderedText, label).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
      expect(JSON.parse(renderedText), label).toMatchObject({
        error: { code: "tmdb_unavailable", message: "TMDB 资料暂时不可用，请稍后重试" },
      });
    }
    for (const [label, fetchMock] of failureCases()) {
      clearTmdbCache();
      const caught = await capture(
        vodPeopleRoutes(requestFor("id=123"), fakeEnv(V4), "/api/vod/people", {
          fetch: asFetch(fetchMock),
        }),
      );
      expect(caught, "detail " + label).toBeInstanceOf(HttpError);
      const error = caught as HttpError;
      expect(error.status, "detail " + label).toBe(502);
      expect(error.code, "detail " + label).toBe("tmdb_unavailable");
      expect(error.message, "detail " + label).not.toContain("SHOULD-NOT-LEAK");
      expect(JSON.stringify(error), "detail " + label).not.toContain(V4.TMDB_READ_ACCESS_TOKEN);
    }
  });

  it("上游超时经路由映射为 502 tmdb_unavailable", async () => {
    const hanging = hangingFetch();
    const caught = await capture(
      vodPeopleRoutes(
        requestFor("q=" + encodeURIComponent("超时测试")),
        fakeEnv(V4),
        "/api/vod/people",
        { fetch: asFetch(hanging), timeoutMs: 15 },
      ),
    );
    expect(caught).toBeInstanceOf(HttpError);
    expect(caught).toMatchObject({ status: 502, code: "tmdb_unavailable" });
    expect(hanging).toHaveBeenCalled();
  });
});
