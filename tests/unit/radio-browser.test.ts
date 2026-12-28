import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";
import {
  RADIO_BROWSER_FACETS_TTL_MS,
  RADIO_BROWSER_MIRROR_TIMEOUT_MS,
  RADIO_BROWSER_SEARCH_TTL_MS,
  getRadioBrowserFacets,
  searchRadioBrowser,
} from "../../src/worker/lib/radio-browser";
import {
  RADIO_ART_MAX_BYTES,
  fetchRadioArtwork,
} from "../../src/worker/lib/radio-art";
import {
  RADIO_DIRECTORY_PLAYBACK_PREFIX,
  assertRadioPlaybackActive,
  resolveRadioPlayback,
  stableRadioStationId,
} from "../../src/worker/lib/radio-store";
import { radioRoutes } from "../../src/worker/routes/radio";

class SqliteD1 {
  constructor(readonly database: DatabaseSync) {}

  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => {
        args = values;
        return statement;
      },
      first: async <T>(): Promise<T | null> => {
        const row = this.database.prepare(sql).get(...(args as never[])) as
          | Record<string, unknown>
          | undefined;
        return row ? (row as unknown as T) : null;
      },
      all: async <T>() => ({
        results: this.database.prepare(sql).all(...(args as never[])) as T[],
        success: true,
        meta: { changes: 0, last_row_id: 0 },
      }),
      run: async () => {
        const result = this.database.prepare(sql).run(...(args as never[]));
        return {
          success: true,
          results: [],
          meta: {
            changes: Number(result.changes),
            last_row_id: Number(result.lastInsertRowid),
          },
        };
      },
    };
    return statement;
  }

  async batch(statements: Array<{ run: () => Promise<unknown> }>) {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }
}

const openDatabases: DatabaseSync[] = [];

function openDatabase(): { db: DatabaseSync; env: Env } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of ["0001_init", "0013_radio", "0014_radio_directory"]) {
    db.exec(readFileSync(`migrations/${file}.sql`, "utf8"));
  }
  openDatabases.push(db);
  return {
    db,
    env: {
      DB: new SqliteD1(db) as unknown as D1Database,
      RADIO_BROWSER_MIRRORS: "https://mirror-one.example,https://mirror-two.example",
    } as unknown as Env,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (openDatabases.length > 0) openDatabases.pop()!.close();
});

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function requestUrl(input: unknown): URL {
  if (input instanceof URL) return input;
  if (typeof input === "string") return new URL(input);
  if (input && typeof input === "object" && "url" in input) {
    return new URL(String((input as { url: unknown }).url));
  }
  return new URL(String(input));
}

function asFetch(mock: unknown): typeof fetch {
  return mock as typeof fetch;
}

function stationFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stationuuid: "11111111-1111-4111-8111-111111111111",
    name: "Jazz Example",
    url_resolved: "https://stream.jazz.example/live.m3u8",
    url: "https://stream.jazz.example/live.m3u8",
    favicon: "https://art.jazz.example/logo.png",
    codec: "AAC",
    bitrate: 128,
    countrycode: "US",
    country: "United States",
    state: "New York",
    city: "New York",
    language: "English,French",
    tags: "Jazz,News",
    frequency: "101.9",
    homepage: "",
    ...overrides,
  };
}

function seedDirectoryArtwork(
  db: DatabaseSync,
  stationId: string,
  artworkUrl: string,
): void {
  db.prepare(
    `INSERT INTO radio_directory_stations
       (station_id, source_item_id, title, artwork_url, updated_at)
     VALUES (?, ?, ?, ?, 1)`,
  ).run(stationId, `item-${stationId}`, "Artwork Station", artworkUrl);
}

function seedRadioArtwork(
  db: DatabaseSync,
  stationId: string,
  artworkUrl: string,
): void {
  const sourceId = "src_art";
  const versionId = "v_art";
  db.prepare(
    `INSERT INTO radio_sources
       (id, name, adapter, input_kind, enabled, priority, active_version_id,
        created_at, updated_at)
     VALUES (?, 'Art Source', 'builtin', 'builtin', 1, 1, ?, 1, 1)`,
  ).run(sourceId, versionId);
  db.prepare(
    `INSERT INTO radio_versions
       (id, source_id, format, sha256, station_count, stream_count, created_at)
     VALUES (?, ?, 'builtin-json', ?, 1, 0, 1)`,
  ).run(versionId, sourceId, "a".repeat(64));
  db.prepare(
    `INSERT INTO radio_stations
       (version_id, station_id, source_item_id, channel_index, title, artwork)
     VALUES (?, ?, 'native-art', 0, 'Radio Art', ?)`,
  ).run(versionId, stationId, artworkUrl);
}

describe("Radio Browser directory search", () => {
  it("returns and caches an empty result on demand", async () => {
    const { db, env } = openDatabase();
    const fetchMock = vi.fn(async (_input: unknown) => jsonResponse([]));
    const now = 1_000_000;

    const result = await searchRadioBrowser(
      env,
      { q: "empty", countryCode: "us", language: "english", genre: "jazz", page: 1, limit: 24 },
      { fetch: asFetch(fetchMock), now: () => now },
    );

    expect(result).toEqual({ stations: [], unsupportedCount: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const upstream = requestUrl(fetchMock.mock.calls[0][0]);
    expect(upstream.origin).toBe("https://mirror-one.example");
    expect(upstream.pathname).toBe("/json/stations/search");
    expect(upstream.searchParams.get("hidebroken")).toBe("true");
    expect(upstream.searchParams.get("order")).toBe("votes");
    expect(upstream.searchParams.get("reverse")).toBe("true");
    expect(upstream.searchParams.get("name")).toBe("empty");
    expect(upstream.searchParams.get("countrycode")).toBe("US");
    expect(upstream.searchParams.get("language")).toBe("english");
    expect(upstream.searchParams.get("tag")).toBe("jazz");
    expect(upstream.searchParams.get("limit")).toBe("24");
    expect(upstream.searchParams.get("offset")).toBe("0");

    const cacheRows = db.prepare(
      "SELECT payload, expires_at, updated_at FROM radio_directory_cache",
    ).all() as Array<{ payload: string; expires_at: number; updated_at: number }>;
    expect(cacheRows).toHaveLength(1);
    expect(JSON.parse(cacheRows[0].payload)).toEqual({ stations: [], unsupportedCount: 0 });
    expect(cacheRows[0].expires_at).toBe(now + RADIO_BROWSER_SEARCH_TTL_MS);
    expect(cacheRows[0].updated_at).toBe(now);
    expect(db.prepare("SELECT COUNT(*) AS c FROM radio_directory_stations").get()).toEqual({ c: 0 });
  });

  it("falls back to the second mirror after an HTTP 500", async () => {
    const { env } = openDatabase();
    const fetchMock = vi.fn(async (input: unknown) => {
      if (requestUrl(input).hostname === "mirror-one.example") {
        return jsonResponse({ error: "down" }, 500);
      }
      return jsonResponse([stationFixture()]);
    });

    const result = await searchRadioBrowser(
      env,
      { q: "jazz" },
      { fetch: asFetch(fetchMock), now: () => 2_000 },
    );

    expect(result.stations).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestUrl(fetchMock.mock.calls[0][0]).hostname).toBe("mirror-one.example");
    expect(requestUrl(fetchMock.mock.calls[1][0]).hostname).toBe("mirror-two.example");
  });

  it("falls back to the second mirror after the first one times out", async () => {
    vi.useFakeTimers();
    const { env } = openDatabase();
    const fetchMock = vi.fn((input: unknown) => {
      if (requestUrl(input).hostname === "mirror-one.example") {
        return new Promise<Response>(() => {});
      }
      return Promise.resolve(jsonResponse([stationFixture()]));
    });

    const pending = searchRadioBrowser(
      env,
      { q: "timeout" },
      { fetch: asFetch(fetchMock), now: () => 3_000 },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RADIO_BROWSER_MIRROR_TIMEOUT_MS + 1);
    const result = await pending;

    expect(result.stations).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("returns stale cached results when every mirror fails and throws 502 without cache", async () => {
    const { env } = openDatabase();
    const now = 4_000_000;
    const firstFetch = vi.fn(async () => jsonResponse([stationFixture()]));
    const first = await searchRadioBrowser(
      env,
      { q: "stale-test" },
      { fetch: asFetch(firstFetch), now: () => now },
    );

    const failFetch = vi.fn(async () => {
      throw new Error("network unavailable https://mirror-one.example/secret");
    });
    const stale = await searchRadioBrowser(
      env,
      { q: "stale-test" },
      { fetch: asFetch(failFetch), now: () => now + RADIO_BROWSER_SEARCH_TTL_MS + 1 },
    );
    expect(stale).toEqual({ ...first, stale: true });
    expect(failFetch).toHaveBeenCalledTimes(2);

    const { env: emptyEnv } = openDatabase();
    await expect(searchRadioBrowser(
      emptyEnv,
      { q: "never-cached" },
      { fetch: asFetch(failFetch), now: () => now },
    )).rejects.toMatchObject({ status: 502, code: "radio_browser_unavailable" });
  });

  it("reuses a fresh cache without a second upstream fetch", async () => {
    const { env } = openDatabase();
    const fetchMock = vi.fn(async (_input: unknown) => jsonResponse([stationFixture()]));
    const first = await searchRadioBrowser(
      env,
      { q: " jazz ", countryCode: "us", language: "english", genre: "jazz", page: "2", limit: "10" },
      { fetch: asFetch(fetchMock), now: () => 5_000 },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const upstream = requestUrl(fetchMock.mock.calls[0][0]);
    expect(upstream.searchParams.get("offset")).toBe("10");
    expect(upstream.searchParams.get("limit")).toBe("10");

    const cached = await searchRadioBrowser(
      env,
      { q: "jazz", countryCode: "US", language: "english", genre: "jazz", page: 2, limit: 10 },
      { fetch: asFetch(fetchMock), now: () => 6_000 },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cached).toEqual(first);
  });

  it("filters unsupported stream formats and reports unsupportedCount", async () => {
    const { db, env } = openDatabase();
    const valid = stationFixture({
      stationuuid: "22222222-2222-4222-8222-222222222222",
      url_resolved: "https://stream.ok.example/live.m3u8",
      url: "https://stream.ok.example/live.m3u8",
      codec: "MP3",
      bitrate: 128,
    });
    const invalid = [
      stationFixture({ stationuuid: "bad-mms", url_resolved: "", url: "mms://stream.bad.example/live" }),
      stationFixture({ stationuuid: "bad-rtsp", url_resolved: "", url: "rtsp://stream.bad.example/live" }),
      stationFixture({ stationuuid: "bad-file", url_resolved: "", url: "file:///etc/passwd" }),
      stationFixture({ stationuuid: "bad-private", url_resolved: "", url: "http://127.0.0.1/private.mp3" }),
    ];
    const fetchMock = vi.fn(async () => jsonResponse([valid, ...invalid]));

    const result = await searchRadioBrowser(
      env,
      { q: "formats" },
      { fetch: asFetch(fetchMock), now: () => 7_000 },
    );

    expect(result.stations).toHaveLength(1);
    expect(result.unsupportedCount).toBe(4);
    const station = result.stations[0];
    expect(station.id).toBe(stableRadioStationId("radio-browser", "22222222-2222-4222-8222-222222222222"));
    expect(station.sourceId).toBe("radio-browser");
    expect(station.streams).toEqual([{
      id: station.streams[0].id,
      codec: "mp3",
      bitrateKbps: 128,
      protocol: "hls",
      hls: true,
    }]);
    expect(db.prepare("SELECT COUNT(*) AS c FROM radio_directory_stations").get()).toEqual({ c: 1 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM radio_directory_streams").get()).toEqual({ c: 1 });
  });

  it("keeps raw upstream URLs and search terms out of public responses, cache payloads and logs", async () => {
    const { db, env } = openDatabase();
    const fetchMock = vi.fn(async () => jsonResponse([stationFixture({
      url_resolved: "https://stream-secret.example/live.mp3?token=topsecret",
      url: "https://stream-secret.example/live.mp3?token=topsecret",
      favicon: "https://favicon-secret.example/logo.png",
      homepage: "",
    })]));
    const spies = [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "info").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
    ];

    const result = await searchRadioBrowser(
      env,
      { q: "private-search-term" },
      { fetch: asFetch(fetchMock), now: () => 8_000 },
    );
    const station = result.stations[0];
    const publicText = JSON.stringify(result);
    expect(station.artwork).toBe(`/api/radio/art/${station.id}`);
    expect(publicText).not.toContain("stream-secret.example");
    expect(publicText).not.toContain("favicon-secret.example");
    expect(publicText).not.toContain("topsecret");
    expect(publicText).not.toContain("private-search-term");
    expect(publicText).not.toMatch(/"url"\s*:/);
    expect(publicText).not.toMatch(/"headers"\s*:/);
    expect(publicText).not.toMatch(/"favicon"\s*:/);

    const cachePayload = (db.prepare(
      "SELECT payload FROM radio_directory_cache LIMIT 1",
    ).get() as { payload: string }).payload;
    expect(cachePayload).not.toContain("stream-secret.example");
    expect(cachePayload).not.toContain("favicon-secret.example");
    expect(cachePayload).not.toContain("private-search-term");
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe("Radio Browser facets", () => {
  it("mirrors fallback, caches for 24 hours, and degrades or serves stale without leaking URLs", async () => {
    const { env } = openDatabase();
    const now = 9_000_000;
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = requestUrl(input);
      if (url.hostname === "mirror-one.example") {
        return jsonResponse({ error: "down" }, 500);
      }
      if (url.pathname === "/json/countries") {
        return jsonResponse([
          { iso_3166_1: "US", name: "United States" },
          { iso_3166_1: "CN", name: "China" },
        ]);
      }
      if (url.pathname === "/json/languages") {
        return jsonResponse([{ name: "English" }, "Chinese"]);
      }
      if (url.pathname === "/json/tags") {
        return jsonResponse([{ name: "News" }, { name: "Jazz" }]);
      }
      return jsonResponse({ error: "missing" }, 404);
    });

    const facets = await getRadioBrowserFacets(
      env,
      { fetch: asFetch(fetchMock), now: () => now },
    );
    expect(facets).toEqual({
      countries: [
        { code: "CN", name: "China" },
        { code: "US", name: "United States" },
      ],
      languages: ["Chinese", "English"],
      genres: ["Jazz", "News"],
    });
    expect(fetchMock).toHaveBeenCalledTimes(6);

    const cached = await getRadioBrowserFacets(
      env,
      { fetch: asFetch(fetchMock), now: () => now + 1_000 },
    );
    expect(cached).toEqual(facets);
    expect(fetchMock).toHaveBeenCalledTimes(6);

    const failFetch = vi.fn(async () => {
      throw new Error("https://mirror-one.example/secret");
    });
    const stale = await getRadioBrowserFacets(
      env,
      { fetch: asFetch(failFetch), now: () => now + RADIO_BROWSER_FACETS_TTL_MS + 1 },
    );
    expect(stale).toEqual(facets);
    expect(JSON.stringify(stale)).not.toContain("mirror-one.example");

    const { env: emptyEnv } = openDatabase();
    const degraded = await getRadioBrowserFacets(
      emptyEnv,
      { fetch: asFetch(failFetch), now: () => now },
    );
    expect(degraded).toEqual({ countries: [], languages: [], genres: [] });
  });
});

describe("directory playback resolution", () => {
  it("resolves a searched directory station and revalidates its line", async () => {
    const { db, env } = openDatabase();
    const upstream = "https://stream.play.example/live.m3u8?token=upstream-only";
    const fetchMock = vi.fn(async () => jsonResponse([stationFixture({
      url_resolved: upstream,
      url: upstream,
    })]));
    const result = await searchRadioBrowser(
      env,
      { q: "playback" },
      { fetch: asFetch(fetchMock), now: () => 10_000 },
    );
    const station = result.stations[0];
    const stream = station.streams[0];

    const resolved = await resolveRadioPlayback(env, station.id, stream.id);
    expect(resolved).toEqual({
      versionId: `${RADIO_DIRECTORY_PLAYBACK_PREFIX}${stream.id}`,
      channelIndex: 0,
      lineIndex: 0,
      lineCount: 1,
      resource: {
        url: upstream,
        headers: {},
        kind: "hls",
      },
      streamId: stream.id,
    });
    expect(resolved.versionId).toBe(`radio:dir:${stream.id}`);
    await expect(assertRadioPlaybackActive(env, resolved.versionId, 0, 0)).resolves.toBeUndefined();
    await expect(assertRadioPlaybackActive(env, resolved.versionId, 1, 0))
      .rejects.toMatchObject({ status: 403 });
    await expect(assertRadioPlaybackActive(env, resolved.versionId, 0, 1))
      .rejects.toMatchObject({ status: 403 });

    db.prepare("DELETE FROM radio_directory_streams WHERE stream_id = ?").run(stream.id);
    await expect(assertRadioPlaybackActive(env, resolved.versionId, 0, 0))
      .rejects.toMatchObject({ status: 403 });
    await expect(resolveRadioPlayback(env, station.id, stream.id))
      .rejects.toMatchObject({ status: 404, code: "radio_stream_not_found" });
  });
});

describe("radio artwork proxy", () => {
  it("proxies image responses with a private one-week cache and no upstream headers", async () => {
    const { db, env } = openDatabase();
    const stationId = stableRadioStationId("radio-browser", "art-directory");
    seedDirectoryArtwork(db, stationId, "https://93.184.216.34/logo.png");
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const fetchMock = vi.fn(async () => new Response(bytes, {
      status: 200,
      headers: {
        "content-type": "image/png; charset=binary",
        "content-length": String(bytes.byteLength),
        "set-cookie": "upstream=secret",
      },
    }));

    const response = await fetchRadioArtwork(env, stationId, {
      fetch: asFetch(fetchMock),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("private, max-age=604800");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("also resolves artwork from an active radio station", async () => {
    const { db, env } = openDatabase();
    const stationId = stableRadioStationId("src_art", "native-art");
    seedRadioArtwork(db, stationId, "https://93.184.216.38/station.png");
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "image/png" },
    }));

    const response = await fetchRadioArtwork(env, stationId, {
      fetch: asFetch(fetchMock),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, max-age=604800");
  });

  it("rejects non-image MIME types and oversized bodies without leaking the upstream address", async () => {
    const { db, env } = openDatabase();
    const htmlId = stableRadioStationId("radio-browser", "art-html");
    const largeId = stableRadioStationId("radio-browser", "art-large");
    seedDirectoryArtwork(db, htmlId, "https://93.184.216.34/html.png");
    seedDirectoryArtwork(db, largeId, "https://93.184.216.34/large.png");

    const htmlError = await fetchRadioArtwork(env, htmlId, {
      fetch: asFetch(vi.fn(async () => new Response("<html></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }))),
    }).catch((error) => error);
    expect(htmlError).toMatchObject({ status: 502, code: "radio_art_unavailable" });
    expect(String(htmlError.message)).not.toContain("93.184.216.34");

    const tooLarge = new Uint8Array(RADIO_ART_MAX_BYTES + 1);
    const largeError = await fetchRadioArtwork(env, largeId, {
      fetch: asFetch(vi.fn(async () => new Response(tooLarge, {
        status: 200,
        headers: { "content-type": "image/png" },
      }))),
    }).catch((error) => error);
    expect(largeError).toMatchObject({ status: 502, code: "radio_art_unavailable" });
    expect(String(largeError.message)).not.toContain("93.184.216.34");
  });

  it("validates every manual redirect hop, allows two redirects, and blocks private/non-http(s)", async () => {
    const { db, env } = openDatabase();
    const successId = stableRadioStationId("radio-browser", "art-redirect-ok");
    const limitId = stableRadioStationId("radio-browser", "art-redirect-limit");
    const privateId = stableRadioStationId("radio-browser", "art-redirect-private");
    const fileId = stableRadioStationId("radio-browser", "art-file");
    seedDirectoryArtwork(db, successId, "https://93.184.216.34/start");
    seedDirectoryArtwork(db, limitId, "https://93.184.216.34/limit");
    seedDirectoryArtwork(db, privateId, "https://93.184.216.34/private");
    seedDirectoryArtwork(db, fileId, "file:///etc/passwd");

    const redirects = [
      new Response(null, { status: 302, headers: { location: "https://93.184.216.35/one.png" } }),
      new Response(null, { status: 302, headers: { location: "https://93.184.216.36/two.png" } }),
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    ];
    const okFetch = vi.fn(async () => redirects.shift()!);
    const ok = await fetchRadioArtwork(env, successId, { fetch: asFetch(okFetch) });
    expect(ok.status).toBe(200);
    expect(okFetch).toHaveBeenCalledTimes(3);

    const tooManyRedirects = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: "https://93.184.216.37/next.png" },
    }));
    await expect(fetchRadioArtwork(env, limitId, { fetch: asFetch(tooManyRedirects) }))
      .rejects.toMatchObject({ status: 502 });
    expect(tooManyRedirects).toHaveBeenCalledTimes(3);

    const privateFetch = vi.fn(async (input: unknown) => {
      const url = requestUrl(input);
      if (url.hostname === "93.184.216.34") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1/private.png" },
        });
      }
      throw new Error("private host must not be fetched");
    });
    const privateError = await fetchRadioArtwork(env, privateId, {
      fetch: asFetch(privateFetch),
    }).catch((error) => error);
    expect(privateError).toMatchObject({ status: 502, code: "radio_art_unavailable" });
    expect(String(privateError.message)).not.toContain("127.0.0.1");
    expect(privateFetch).toHaveBeenCalledTimes(1);

    const fileFetch = vi.fn();
    await expect(fetchRadioArtwork(env, fileId, { fetch: asFetch(fileFetch) }))
      .rejects.toMatchObject({ status: 502 });
    expect(fileFetch).not.toHaveBeenCalled();
  });

  it("times out a hanging artwork fetch with a generic 502", async () => {
    vi.useFakeTimers();
    const { db, env } = openDatabase();
    const stationId = stableRadioStationId("radio-browser", "art-timeout");
    seedDirectoryArtwork(db, stationId, "https://93.184.216.34/timeout.png");
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));

    const pending = fetchRadioArtwork(env, stationId, {
      fetch: asFetch(fetchMock),
      timeoutMs: 50,
    });
    const observed = pending.catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(51);
    const error = await observed;
    expect(error).toMatchObject({ status: 502, code: "radio_art_unavailable" });
  });
});

describe("radio directory routes", () => {
  it("requires auth, serves search/facets no-store, and proxies artwork privately", async () => {
    const { db, env } = openDatabase();
    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
       VALUES ('u1', 'u1', 'hash', 'user', 0, 1, 1)`,
    ).run();
    const token = "radio-directory-session";
    db.prepare(
      `INSERT INTO sessions
         (token_hash, user_id, csrf_token, created_at, expires_at)
       VALUES (?, 'u1', 'csrf', 1, ?)`,
    ).run(await sha256Hex(token), Date.now() + 600_000);
    const cookie = `mytv_session=${token}`;
    const unauth = new Request("https://mytv.test/api/radio/search?q=jazz");
    await expect(radioRoutes(unauth, env, "/api/radio/search"))
      .rejects.toMatchObject({ status: 401 });

    const stationUuid = "33333333-3333-4333-8333-333333333333";
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = requestUrl(input);
      if (url.hostname === "93.184.216.40") {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return jsonResponse([stationFixture({
        stationuuid: stationUuid,
        url_resolved: "https://stream-hidden.example/live.m3u8",
        url: "https://stream-hidden.example/live.m3u8",
        favicon: "https://93.184.216.40/logo.png",
        homepage: "",
      })]);
    });
    vi.stubGlobal("fetch", asFetch(fetchMock));

    const searchResponse = await radioRoutes(
      new Request("https://mytv.test/api/radio/search?q=route-test", { headers: { cookie } }),
      env,
      "/api/radio/search",
    );
    expect(searchResponse?.status).toBe(200);
    expect(searchResponse?.headers.get("cache-control")).toBe("no-store");
    const body = await searchResponse!.json() as Awaited<ReturnType<typeof searchRadioBrowser>>;
    const bodyText = JSON.stringify(body);
    expect(bodyText).not.toContain("stream-hidden.example");
    expect(bodyText).not.toContain("route-test");
    const station = body.stations[0];
    expect(station.artwork).toBe(`/api/radio/art/${station.id}`);

    const artResponse = await radioRoutes(
      new Request(`https://mytv.test/api/radio/art/${station.id}`, { headers: { cookie } }),
      env,
      `/api/radio/art/${station.id}`,
    );
    expect(artResponse?.status).toBe(200);
    expect(artResponse?.headers.get("cache-control")).toBe("private, max-age=604800");
    expect(artResponse?.headers.get("vary")?.split(",").map(value => value.trim().toLowerCase())).toContain("cookie");
    expect(artResponse?.headers.get("content-type")).toBe("image/png");

    const facetsResponse = await radioRoutes(
      new Request("https://mytv.test/api/radio/facets", { headers: { cookie } }),
      env,
      "/api/radio/facets",
    );
    expect(facetsResponse?.status).toBe(200);
    expect(facetsResponse?.headers.get("cache-control")).toBe("no-store");
  });
});
