import { describe, expect, it, vi } from "vitest";
import {
  tmdbCacheStats,
  tmdbLookup,
  tmdbLookupNoStore,
} from "../../src/worker/lib/tmdb";

const ENV = { TMDB_READ_ACCESS_TOKEN: "tmdb-test-token" } as const;

function mockTmdb() {
  return vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(String(input));
    if (url.origin !== "https://api.themoviedb.org") {
      throw new Error("unexpected TMDB host");
    }
    const path = url.pathname.replace(/^\/3/, "");
    if (path === "/search/movie") {
      const query = url.searchParams.get("query") || "";
      const id = query === "隐私影片" ? 202 : 101;
      return Response.json({
        page: 1,
        results: [{
          id,
          title: query,
          original_title: query,
          release_date: "2024-01-01",
          overview: query + "简介",
          poster_path: "/private-poster.jpg",
          vote_average: 8,
          vote_count: 100,
          popularity: 20,
        }],
      });
    }
    if (path === "/search/tv") return Response.json({page: 1, results: []});
    if (path === "/movie/101" || path === "/movie/202") {
      const id = Number(path.split("/").pop());
      const title = id === 202 ? "隐私影片" : "公共影片";
      return Response.json({
        id,
        title,
        original_title: title,
        overview: title + "简介",
        release_date: "2024-01-01",
        vote_average: 8,
        vote_count: 100,
        genres: [{name: "剧情"}],
        credits: {cast: [{name: "演员", character: "角色", profile_path: "/face.jpg"}]},
        videos: {results: []},
        similar: {results: []},
      });
    }
    return new Response("not found", {status: 404});
  });
}


describe("tmdbLookupNoStore privacy isolation", () => {
  it("neither reads nor writes the shared TMDB caches and does not clear warmed public entries", async () => {
    const fetchMock = mockTmdb();
    const publicFilm = {name: "公共影片", year: "2024", type: "电影"};

    const publicFirst = await tmdbLookup(publicFilm, ENV, {fetch: fetchMock as unknown as typeof fetch});
    expect(publicFirst?.title).toBe("公共影片");
    const callsAfterWarm = fetchMock.mock.calls.length;
    const statsAfterWarm = tmdbCacheStats();
    expect(statsAfterWarm.lookups).toBeGreaterThan(0);

    // Cache-free privacy lookup: network is used every time, including the same title twice.
    const privateFilm = {name: "隐私影片", year: "2024", type: "电影"};
    const privateFirst = await tmdbLookupNoStore(privateFilm, ENV, {fetch: fetchMock as unknown as typeof fetch});
    expect(privateFirst?.title).toBe("隐私影片");
    const afterOne = fetchMock.mock.calls.length;
    expect(afterOne).toBeGreaterThan(callsAfterWarm);
    const privateSecond = await tmdbLookupNoStore(privateFilm, ENV, {fetch: fetchMock as unknown as typeof fetch});
    expect(privateSecond?.title).toBe("隐私影片");
    expect(fetchMock.mock.calls.length).toBeGreaterThan(afterOne);

    // Shared cache counters and entries were not touched by any private lookup.
    expect(tmdbCacheStats()).toEqual(statsAfterWarm);

    // The warmed ordinary lookup is still served from cache without a network call.
    const callsBeforePublic = fetchMock.mock.calls.length;
    const publicAgain = await tmdbLookup(publicFilm, ENV, {fetch: fetchMock as unknown as typeof fetch});
    expect(publicAgain?.title).toBe("公共影片");
    expect(fetchMock.mock.calls.length).toBe(callsBeforePublic);

    // The private title never entered the public lookup cache: ordinary lookup goes to network.
    const callsBeforePrivateAsPublic = fetchMock.mock.calls.length;
    const privateAsPublic = await tmdbLookup(privateFilm, ENV, {fetch: fetchMock as unknown as typeof fetch});
    expect(privateAsPublic?.title).toBe("隐私影片");
    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBeforePrivateAsPublic);

    // Even after an ordinary lookup exists for the same title, noStore must not read it.
    const statsWithPublicPrivateTitle = tmdbCacheStats();
    const callsBeforeNoStoreHit = fetchMock.mock.calls.length;
    const stillNoStore = await tmdbLookupNoStore(privateFilm, ENV, {fetch: fetchMock as unknown as typeof fetch});
    expect(stillNoStore?.title).toBe("隐私影片");
    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBeforeNoStoreHit);
    expect(tmdbCacheStats()).toEqual(statsWithPublicPrivateTitle);
  });
});
