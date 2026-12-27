import { describe, expect, it, vi } from "vitest";
// @ts-expect-error Prefetch helpers are browser-native ES modules outside the Worker TS build.
import { PrefetchCache, chooseVariant, createCacheLoader, createPrefetchLoaders, findLevelIndex, isPrefetchUsable, parseAttributeList, parseByteRange, parseMasterPlaylist, parseMediaPlaylist, prefetchCacheKey, prefetchNextEpisode, resolveUrl, shouldPrefetchNext } from "../../public/assets/prefetch.js";

const BASE = "https://mytv.test/vod";

function textResponse(body: string, url?: string): Response {
  const response = new Response(body, { status: 200 });
  if (url) Object.defineProperty(response, "url", { value: url, configurable: true });
  return response;
}

function bytesResponse(bytes: Uint8Array, url?: string, headers: Record<string, string> = {}): Response {
  const copy = new Uint8Array(bytes);
  const response = new Response(copy.buffer, { status: 200, headers });
  if (url) Object.defineProperty(response, "url", { value: url, configurable: true });
  return response;
}

function bytes(count: number, fill: number): Uint8Array {
  return new Uint8Array(count).fill(fill);
}

function tick(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ------------------------------ playlist parsing ------------------------------ */

describe("HLS playlist parsing", () => {
  it("parses master variants with quoted attributes, relative and absolute URLs", () => {
    const master = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"',
      "low/index.m3u8",
      "# a stray comment between the tag and its URI must be ignored",
      '#EXT-X-STREAM-INF:BANDWIDTH=2400000,AVERAGE-BANDWIDTH=2000000,RESOLUTION=1280x720,FRAME-RATE=25.0',
      "https://cdn.example/hi/index.m3u8?sig=1&x=2",
      '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,URI="iframe.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",URI="audio/en.m3u8"',
      "",
    ].join("\r\n");
    const parsed = parseMasterPlaylist(master, "https://mytv.test/p/top");
    expect(parsed.variants).toHaveLength(2);
    expect(parsed.variants[0]).toMatchObject({
      url: "https://mytv.test/p/low/index.m3u8",
      bandwidth: 800000,
      width: 640,
      height: 360,
      codecs: "avc1.4d401e,mp4a.40.2",
    });
    expect(parsed.variants[1]).toMatchObject({
      url: "https://cdn.example/hi/index.m3u8?sig=1&x=2",
      bandwidth: 2400000,
      averageBandwidth: 2000000,
      width: 1280,
      height: 720,
      frameRate: 25,
    });
  });

  it("parses EXTINF / EXT-X-MAP / EXT-X-KEY / EXT-X-BYTERANGE and implicit range offsets", () => {
    const media = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:6",
      "#EXT-X-MEDIA-SEQUENCE:3",
      '#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x01',
      "#EXTINF:5.5,",
      "seg/000.ts",
      '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/k.bin"',
      "#EXTINF:6.0,",
      "#EXT-X-BYTERANGE:1000@2000",
      "seg/001.ts",
      "#EXTINF:6.0,",
      "#EXT-X-BYTERANGE:500",
      "seg/001.ts",
      "#EXT-X-ENDLIST",
      "",
    ].join("\n");
    const parsed = parseMediaPlaylist(media, "https://mytv.test/p/media/list.m3u8?t=abc");
    expect(parsed.isMaster).toBe(false);
    expect(parsed.endList).toBe(true);
    expect(parsed.targetDuration).toBe(6);
    expect(parsed.mediaSequence).toBe(3);
    expect(parsed.segments).toHaveLength(3);
    expect(parsed.segments[0]).toMatchObject({
      url: "https://mytv.test/p/media/seg/000.ts",
      duration: 5.5,
      sequence: 3,
    });
    expect(parsed.segments[0].rangeStart).toBeUndefined();
    expect(parsed.segments[0].map).toMatchObject({
      url: "https://mytv.test/p/media/init.mp4",
      rangeStart: 0,
      rangeEnd: 720,
    });
    expect(parsed.segments[0].keys).toHaveLength(1);
    expect(parsed.segments[0].keys[0].url).toBe("https://mytv.test/p/media/key.bin");
    expect(parsed.segments[1]).toMatchObject({
      rangeStart: 2000,
      rangeEnd: 3000,
      duration: 6,
      sequence: 4,
    });
    expect(parsed.segments[1].keys[0].url).toBe("https://keys.example/k.bin");
    // implicit offset continues from the previous range end for the same resource
    expect(parsed.segments[2]).toMatchObject({ rangeStart: 3000, rangeEnd: 3500 });
    expect(parsed.maps).toHaveLength(1);
    expect(parsed.keys).toHaveLength(2);
  });

  it("marks master playlists and VOD endList so live playlists are never prefetched", () => {
    const master = parseMediaPlaylist("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n", "https://x.test/a/");
    expect(master.isMaster).toBe(true);
    const live = parseMediaPlaylist("#EXTM3U\n#EXTINF:4,\nlive.ts\n", "https://x.test/a/");
    expect(live.isMaster).toBe(false);
    expect(live.endList).toBe(false);
    expect(live.segments).toHaveLength(1);
  });

  it("handles attribute lists, byte ranges, URL resolution and variant/cache helpers", () => {
    expect(parseAttributeList('A=1,B="x,y",C=foo')).toEqual({ A: "1", B: "x,y", C: "foo" });
    expect(parseByteRange("1000@2000")).toEqual({ length: 1000, offset: 2000 });
    expect(parseByteRange("500", 3000)).toEqual({ length: 500, offset: 3000 });
    expect(parseByteRange("bad", 0)).toBeNull();
    expect(resolveUrl("seg.ts", "https://mytv.test/p/media/list.m3u8?t=1")).toBe(
      "https://mytv.test/p/media/seg.ts",
    );
    expect(resolveUrl("https://cdn.example/a.ts", "https://mytv.test/")).toBe("https://cdn.example/a.ts");
    expect(resolveUrl("", "https://mytv.test/")).toBe("");

    const cheapest = chooseVariant([
      { url: "https://x/hi.m3u8", bandwidth: 3_000_000 },
      { url: "https://x/lo.m3u8", bandwidth: 500_000 },
      { url: "https://x/unknown.m3u8" },
    ]);
    expect(cheapest.url).toBe("https://x/lo.m3u8");
    expect(chooseVariant([])).toBeNull();

    expect(prefetchCacheKey("/p/top", 0, 0, BASE)).toBe("https://mytv.test/p/top");
    expect(prefetchCacheKey("../media/a.ts", 0, 0, BASE)).toBe("https://mytv.test/media/a.ts");
    expect(prefetchCacheKey("/p/media/a.ts", 2000, 3000, BASE)).toBe(
      "https://mytv.test/p/media/a.ts|bytes=2000-3000",
    );
  });

  it("finds the hls.js level index by matching the prefetched media URL", () => {
    const levels = [
      { uri: "https://mytv.test/p/media/low.m3u8?t=1", url: ["https://mytv.test/p/media/low.m3u8?t=1"] },
      { url: ["https://mytv.test/p/media/high.m3u8?t=2"] },
    ];
    expect(findLevelIndex(levels, "/p/media/low.m3u8?t=1", BASE)).toBe(0);
    expect(findLevelIndex(levels, "/p/media/high.m3u8?t=2", BASE)).toBe(1);
    expect(findLevelIndex(levels, "/p/media/other.m3u8", BASE)).toBe(-1);
    expect(findLevelIndex(null, "/p/media/low.m3u8?t=1", BASE)).toBe(-1);
  });
});

/* ------------------------------ trigger predicate ------------------------------ */

describe("shouldPrefetchNext", () => {
  const ready = { episodeIndex: 0, episodeCount: 2, remaining: 20, paused: false, stopAtEnd: false, saveData: false };

  it("starts near the end while playing when another episode exists", () => {
    expect(shouldPrefetchNext(ready)).toBe(true);
    expect(shouldPrefetchNext({ ...ready, episodeIndex: 3, episodeCount: 8, remaining: 30 })).toBe(true);
    expect(shouldPrefetchNext({ ...ready, remaining: 0.5 })).toBe(true);
  });

  it("never prefetches the last episode, stopAtEnd, saveData or while paused", () => {
    expect(shouldPrefetchNext({ ...ready, episodeIndex: 1, episodeCount: 2 })).toBe(false);
    expect(shouldPrefetchNext({ ...ready, episodeIndex: 0, episodeCount: 1 })).toBe(false);
    expect(shouldPrefetchNext({ ...ready, stopAtEnd: true })).toBe(false);
    expect(shouldPrefetchNext({ ...ready, saveData: true })).toBe(false);
    expect(shouldPrefetchNext({ ...ready, paused: true })).toBe(false);
  });

  it("requires a finite remaining time inside the 30 second window", () => {
    expect(shouldPrefetchNext({ ...ready, remaining: 31 })).toBe(false);
    expect(shouldPrefetchNext({ ...ready, remaining: 0 })).toBe(false);
    expect(shouldPrefetchNext({ ...ready, remaining: -1 })).toBe(false);
    expect(shouldPrefetchNext({ ...ready, remaining: NaN })).toBe(false);
    expect(shouldPrefetchNext({ ...ready, episodeCount: 2.5 })).toBe(false);
    expect(shouldPrefetchNext({ ...ready, episodeIndex: -1 })).toBe(false);
    expect(shouldPrefetchNext({})).toBe(false);
  });
});

/* ----------------------------------- cache ----------------------------------- */

describe("PrefetchCache and usability", () => {
  it("tracks byte totals and clears every entry", () => {
    const cache = new PrefetchCache();
    cache.set("a", { kind: "segment", data: bytes(10, 1), byteLength: 10 });
    cache.set("b", { kind: "segment", data: bytes(20, 2), byteLength: 20 });
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBe(30);
    cache.set("a", { kind: "segment", data: bytes(5, 3), byteLength: 5 });
    expect(cache.bytes).toBe(25);
    cache.delete("b");
    expect(cache.bytes).toBe(5);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
    expect(cache.set("c", { kind: "segment", byteLength: 1 })).toBe(false);
    expect(cache.getByKey("a")).toBeNull();
  });

  it("only accepts a non-expired prefetch for the exact episode and lease", () => {
    const cache = new PrefetchCache();
    cache.set("a", { kind: "playlist", data: "#EXTM3U", byteLength: 7 });
    const prefetch = { ok: true, cache, episode: 2, leaseId: "lease-1", expiresAt: 10_000 };
    expect(isPrefetchUsable(prefetch, { episode: 2, leaseId: "lease-1", now: 5_000 })).toBe(true);
    expect(isPrefetchUsable(prefetch, { episode: 3, leaseId: "lease-1", now: 5_000 })).toBe(false);
    expect(isPrefetchUsable(prefetch, { episode: 2, leaseId: "lease-2", now: 5_000 })).toBe(false);
    expect(isPrefetchUsable(prefetch, { episode: 2, leaseId: "lease-1", now: 9_000 })).toBe(false);
    expect(isPrefetchUsable(prefetch, { episode: 2, leaseId: "lease-1", now: 10_000 })).toBe(false);
    expect(isPrefetchUsable({ ...prefetch, ok: false }, { episode: 2, leaseId: "lease-1", now: 5_000 })).toBe(false);
    cache.clear();
    expect(isPrefetchUsable(prefetch, { episode: 2, leaseId: "lease-1", now: 5_000 })).toBe(false);
  });
});

/* ----------------------- end-to-end prefetch + hls loader ---------------------- */

const MASTER = [
  "#EXTM3U",
  "#EXT-X-STREAM-INF:BANDWIDTH=2000000",
  "/p/media/high.m3u8?t=2",
  "#EXT-X-STREAM-INF:BANDWIDTH=500000",
  "/p/media/low.m3u8?t=1",
  "",
].join("\n");

const MEDIA = [
  "#EXTM3U",
  "#EXT-X-TARGETDURATION:4",
  '#EXT-X-MAP:URI="/p/media/init.mp4?t=3"',
  '#EXT-X-KEY:METHOD=AES-128,URI="/p/media/key.bin?t=4"',
  "#EXTINF:4.0,",
  "/p/media/s0.ts?t=5",
  "#EXTINF:4.0,",
  "/p/media/s1.ts?t=6",
  "#EXTINF:4.0,",
  "/p/media/s2.ts?t=7",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const TOP_URL = "https://mytv.test/p/top";
const LOW_URL = "https://mytv.test/p/media/low.m3u8?t=1";
const HIGH_URL = "https://mytv.test/p/media/high.m3u8?t=2";
const INIT_URL = "https://mytv.test/p/media/init.mp4?t=3";
const KEY_URL = "https://mytv.test/p/media/key.bin?t=4";
const SEG_URLS = [
  "https://mytv.test/p/media/s0.ts?t=5",
  "https://mytv.test/p/media/s1.ts?t=6",
  "https://mytv.test/p/media/s2.ts?t=7",
];

interface FetchCall {
  url: string;
  init: any;
}

function makeFetch(options: { failUrl?: string; missingEndList?: boolean; notHls?: boolean; reject?: boolean } = {}) {
  const calls: FetchCall[] = [];
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    calls.push({ url, init });
    if (options.reject || options.failUrl === url) throw new Error("network down");
    if (url === TOP_URL) {
      return textResponse(options.notHls ? "this is not a playlist" : MASTER, options.notHls ? undefined : TOP_URL);
    }
    if (url === LOW_URL) {
      return textResponse(
        options.missingEndList ? MEDIA.replace("#EXT-X-ENDLIST", "") : MEDIA,
        LOW_URL,
      );
    }
    if (url === INIT_URL) return bytesResponse(bytes(8, 7), INIT_URL);
    if (url === KEY_URL) return bytesResponse(bytes(4, 9), KEY_URL);
    const index = SEG_URLS.indexOf(url);
    if (index >= 0) return bytesResponse(bytes(600, 40 + index), url);
    throw new Error("unexpected URL " + url);
  });
  return { calls, fetchImpl };
}

function runPrefetch(overrides: Record<string, unknown> = {}) {
  const { calls, fetchImpl } = { ...makeFetch(), ...(overrides as any) };
  const requestGrant = vi.fn(async () => ({
    url: "/p/top",
    leaseId: "lease-1",
    expiresAt: 1_000_000,
  }));
  const releaseLease = vi.fn(async () => {});
  const result = prefetchNextEpisode({
    baseUrl: BASE,
    requestGrant,
    leaseId: "lease-1",
    releaseLease,
    fetchImpl,
    now: () => 500_000,
    ...overrides,
  });
  return { result, requestGrant, releaseLease, calls, fetchImpl };
}

describe("prefetchNextEpisode through same-origin /p URLs", () => {
  it("fetches master → cheapest variant → media → init/key → first two segments and caches the exact URLs", async () => {
    const { result, requestGrant, calls, releaseLease } = runPrefetch();
    const ready = await result;
    expect(ready.ok).toBe(true);
    expect(requestGrant).toHaveBeenCalledTimes(1);
    expect(releaseLease).not.toHaveBeenCalled();
    expect(ready.variantUrl).toBe(LOW_URL);
    expect(ready.mediaUrl).toBe(LOW_URL);
    expect(ready.segments).toEqual([SEG_URLS[0], SEG_URLS[1]]);
    expect(ready.bytes).toBeLessThanOrEqual(6 * 1024 * 1024);
    expect(ready.expiresAt).toBe(500_000 + 90_000);
    // exact order and no request for the high variant or the third segment
    expect(calls.map((call: FetchCall) => call.url)).toEqual([
      TOP_URL,
      LOW_URL,
      INIT_URL,
      KEY_URL,
      SEG_URLS[0],
      SEG_URLS[1],
    ]);
    // every request is GET, same-origin credentials, aborted via signal; only byte-range requests carry Range
    for (const call of calls) {
      expect(call.init.method).toBe("GET");
      expect(call.init.credentials).toBe("same-origin");
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
      expect(call.init.headers.Range).toBeUndefined();
    }
    const cache = ready.cache;
    expect(cache.size).toBe(6);
    expect(cache.getByKey(TOP_URL).kind).toBe("playlist");
    expect(cache.getByKey(LOW_URL).data).toBe(MEDIA);
    expect(cache.getByKey(INIT_URL).kind).toBe("init");
    expect(cache.getByKey(KEY_URL).kind).toBe("key");
    expect(cache.getByKey(SEG_URLS[0]).kind).toBe("segment");
    expect(cache.bytes).toBe(ready.bytes);
  });

  it("enforces the byte cap after the first segment when the budget only fits one", async () => {
    const playlistBytes = new TextEncoder().encode(MASTER).byteLength +
      new TextEncoder().encode(MEDIA).byteLength;
    const budget = playlistBytes + 8 + 4 + 700;
    const { result } = runPrefetch({ maxBytes: budget });
    const ready = await result;
    expect(ready.ok).toBe(true);
    expect(ready.segments).toEqual([SEG_URLS[0]]);
    expect(ready.bytes).toBeLessThanOrEqual(budget);
    expect(ready.cache.getByKey(SEG_URLS[1])).toBeNull();
  });

  it("skips the grant when speculative preloading is disabled and clamps cellular preloads", async () => {
    const requestGrant = vi.fn();
    for (const options of [{ preloadMode: "save-data" }, { live: true }, { connection: { saveData: true } }]) {
      expect(await prefetchNextEpisode({ ...options, requestGrant })).toMatchObject({
        ok: false, reason: "preload_disabled",
      });
    }
    expect(requestGrant).not.toHaveBeenCalled();

    const { result } = runPrefetch({
      preloadMode: "smooth", connection: { effectiveType: "3g" },
      maxSegments: 10, maxBytes: 20 * 1024 * 1024,
    });
    expect(await result).toMatchObject({ ok: true, segments: [SEG_URLS[0]] });
  });

  it("honours maxSegments and byte-range segment requests", async () => {
    const rangedMedia = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:4",
      "#EXTINF:4,",
      "#EXT-X-BYTERANGE:600@0",
      "/p/media/blob.ts?t=9",
      "#EXTINF:4,",
      "#EXT-X-BYTERANGE:600@600",
      "/p/media/blob.ts?t=9",
      "#EXT-X-ENDLIST",
    ].join("\n");
    const blob = "https://mytv.test/p/media/blob.ts?t=9";
    const seen: FetchCall[] = [];
    const ready = await prefetchNextEpisode({
      baseUrl: BASE,
      requestGrant: async () => ({ url: "/p/top", leaseId: "l", expiresAt: 1_000_000 }),
      leaseId: "l",
      fetchImpl: async (url: string, init: any) => {
        seen.push({ url, init });
        if (url === TOP_URL) return textResponse(rangedMedia, TOP_URL);
        if (url === blob) {
          expect(init.headers.Range).toMatch(/^bytes=(\d+)-(\d+)$/);
          return new Response(bytes(600, 3) as unknown as BodyInit, { status: 206 });
        }
        throw new Error("unexpected " + url);
      },
      now: () => 500_000,
      maxSegments: 2,
    });
    expect(ready.ok).toBe(true);
    expect(ready.segments).toHaveLength(2);
    expect(seen.map((call) => call.init.headers.Range)).toEqual([
      undefined,
      "bytes=0-599",
      "bytes=600-1199",
    ]);
    expect(ready.cache.get(blob, 0, 600, BASE)).toBeTruthy();
    expect(ready.cache.get(blob, 600, 1200, BASE)).toBeTruthy();
    expect(ready.cache.get(blob, 0, 0, BASE)).toBeNull();
  });

  it("rejects a brand-new lease, releases it and performs no fetch", async () => {
    const { fetchImpl } = makeFetch();
    const releaseLease = vi.fn(async () => {});
    const cache = new PrefetchCache();
    const result = await prefetchNextEpisode({
      baseUrl: BASE,
      requestGrant: async () => ({ url: "/p/top", leaseId: "other-lease", expiresAt: 1_000_000 }),
      leaseId: "lease-1",
      releaseLease,
      fetchImpl,
      cache,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("lease_mismatch");
    expect(releaseLease).toHaveBeenCalledWith("other-lease");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(cache.size).toBe(0);
  });

  it("fails silently and clears the cache for progressive, live, bad and failed responses", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["not_hls", { notHls: true }],
      ["not_vod_playlist", { missingEndList: true }],
      ["fetch_failed", { reject: true }],
    ];
    for (const [reason, options] of cases) {
      const { fetchImpl } = makeFetch(options);
      const cache = new PrefetchCache();
      const result = await prefetchNextEpisode({
        baseUrl: BASE,
        requestGrant: async () => ({ url: "/p/top", leaseId: "lease-1", expiresAt: 1_000_000 }),
        leaseId: "lease-1",
        fetchImpl,
        cache,
      });
      expect(result.ok, reason).toBe(false);
      expect(result.reason, reason).toBe(reason);
      expect(result.cache, reason).toBeNull();
      expect(cache.size, reason).toBe(0);
      expect(cache.cleared, reason).toBe(true);
    }
  });

  it("aborts on timeout and when the caller cancels, leaving no cache", async () => {
    const cache = new PrefetchCache();
    const hangingFetch = (_url: string, init: any) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    const timedOut = await prefetchNextEpisode({
      baseUrl: BASE,
      requestGrant: async () => ({ url: "/p/top", leaseId: "lease-1", expiresAt: 1_000_000 }),
      leaseId: "lease-1",
      fetchImpl: hangingFetch,
      cache,
      maxMillis: 20,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.reason).toBe("timeout");
    expect(cache.size).toBe(0);

    const controller = new AbortController();
    const cancelled = prefetchNextEpisode({
      baseUrl: BASE,
      requestGrant: async () => ({ url: "/p/top", leaseId: "lease-1", expiresAt: 1_000_000 }),
      leaseId: "lease-1",
      fetchImpl: hangingFetch,
      signal: controller.signal,
    });
    controller.abort();
    expect((await cancelled).ok).toBe(false);
    expect((await cancelled).reason).toBe("aborted");
  });

  it("drops a prefetch if the caller aborts while the grant request is in flight", async () => {
    let resolveGrant!: (grant: any) => void;
    const requestGrant = () => new Promise((resolve) => { resolveGrant = resolve; });
    const releaseLease = vi.fn(async () => {});
    const fetchImpl = vi.fn();
    const controller = new AbortController();
    const pending = prefetchNextEpisode({
      baseUrl: BASE,
      requestGrant,
      leaseId: "lease-1",
      releaseLease,
      fetchImpl,
      signal: controller.signal,
      maxMillis: 5_000,
    });
    controller.abort();
    const result = await pending;
    expect(result).toMatchObject({ ok: false, reason: "aborted" });
    expect(releaseLease).not.toHaveBeenCalled();
    resolveGrant({ url: "/p/top", leaseId: "other-lease", expiresAt: 1_000_000 });
    await Promise.resolve();
    expect(releaseLease).toHaveBeenCalledWith("other-lease");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("times out while waiting for a grant", async () => {
    const result = await prefetchNextEpisode({
      baseUrl: BASE, leaseId: "lease-1", requestGrant: () => new Promise(() => {}),
      fetchImpl: vi.fn(), maxMillis: 20,
    });
    expect(result).toMatchObject({ ok: false, reason: "timeout", cache: null });
  });

  it.each(["aborted", "timeout"])("clears partial cache when reading the second body is %s", async (reason) => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const cache = new PrefetchCache();
      const { fetchImpl } = makeFetch();
      let bodyStarted!: () => void;
      const enteredBody = new Promise<void>((resolve) => { bodyStarted = resolve; });
      const { result } = runPrefetch({
        signal: controller.signal, cache, maxMillis: 1000,
        fetchImpl: async (url: string, init: any) => {
          if (url !== SEG_URLS[1]) return fetchImpl(url, init);
          const body = new ReadableStream({
            pull(stream) {
              init.signal.addEventListener("abort", () => {
                stream.error(new DOMException("The operation was aborted", "AbortError"));
              }, { once: true });
              bodyStarted();
            },
          });
          return new Response(body);
        },
      });
      await enteredBody;
      expect(cache.getByKey(SEG_URLS[0])).toBeTruthy();
      if (reason === "aborted") controller.abort();
      else await vi.advanceTimersByTimeAsync(1000);
      expect(await result).toMatchObject({ ok: false, reason, cache: null });
      expect(cache.size).toBe(0);
      expect(cache.cleared).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

/* ------------------------------- hls.js loader -------------------------------- */

class FakeDefaultLoader {
  static instances: FakeDefaultLoader[] = [];
  stats = {
    loading: { start: 0, first: 0, end: 0 },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
    loaded: 0,
    total: 0,
    retry: 0,
    aborted: false,
    chunkCount: 0,
    bwEstimate: 0,
  };
  context: any = null;
  config: any = null;
  callbacks: any = null;
  fallbackCalls: Array<{ context: any; config: any; callbacks: any }> = [];
  aborted = false;
  destroyed = false;

  constructor(config: any) {
    (this as any).config = config;
    FakeDefaultLoader.instances.push(this);
  }

  load(context: any, config: any, callbacks: any) {
    this.context = context;
    this.config = config;
    this.callbacks = callbacks;
    this.fallbackCalls.push({ context, config, callbacks });
  }

  abort() {
    this.aborted = true;
    this.callbacks?.onAbort?.(this.stats, this.context, null);
  }

  destroy() {
    this.destroyed = true;
  }
}

const FAKE_HLS = { DefaultConfig: { loader: FakeDefaultLoader } };

async function readyCache(): Promise<{ cache: any; ready: any }> {
  const { result } = runPrefetch();
  const ready = await result;
  expect(ready.ok).toBe(true);
  return { cache: ready.cache, ready };
}

describe("cache-aware hls.js loader", () => {
  it("serves a cached playlist hit via onSuccess without using the network fallback", async () => {
    const { cache } = await readyCache();
    const Loader = createCacheLoader(FAKE_HLS, cache, { baseUrl: BASE, defer: false });
    const loader = new Loader({});
    const callbacks = { onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn(), onAbort: vi.fn() };
    const context = { url: TOP_URL, responseType: "text", type: "manifest" };
    loader.load(context, { loadPolicy: {} }, callbacks);
    expect(loader.fallbackCalls).toHaveLength(0);
    expect(callbacks.onSuccess).toHaveBeenCalledTimes(1);
    const [response, stats, deliveredContext] = callbacks.onSuccess.mock.calls[0];
    expect(response.data).toBe(MASTER);
    expect(response.url).toBe(TOP_URL);
    expect(deliveredContext).toBe(context);
    expect(stats.loaded).toBe(new TextEncoder().encode(MASTER).byteLength);
    expect(stats.total).toBe(stats.loaded);
    expect(stats.loading.end).toBeGreaterThanOrEqual(stats.loading.start);
    expect(cache.hitCount).toBe(1);
    expect(cache.missCount).toBe(0);
  });

  it("serves cached segment bytes as a fresh ArrayBuffer copy on every hit", async () => {
    const { cache } = await readyCache();
    const Loader = createCacheLoader(FAKE_HLS, cache, { baseUrl: BASE, defer: false });
    const run = () => {
      const loader = new Loader({});
      const callbacks = { onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn(), onAbort: vi.fn() };
      const context = { url: SEG_URLS[0], responseType: "arraybuffer", type: "media-fragment", rangeStart: 0, rangeEnd: 0 };
      loader.load(context, { loadPolicy: {} }, callbacks);
      expect(loader.fallbackCalls).toHaveLength(0);
      expect(callbacks.onSuccess).toHaveBeenCalledTimes(1);
      return callbacks.onSuccess.mock.calls[0][0].data as ArrayBuffer;
    };
    const first = run();
    expect(new Uint8Array(first)[0]).toBe(40);
    expect(first.byteLength).toBe(600);
    // Mutating a delivered copy must not touch the cached bytes.
    new Uint8Array(first)[0] = 1;
    const second = run();
    expect(new Uint8Array(second)[0]).toBe(40);
    expect(second).not.toBe(first);
    // Simulate hls.js transferring the buffer to its demux worker: the cached
    // bytes stay intact and a later hit still gets a fresh, usable buffer.
    (second as any).transfer?.();
    const third = run();
    expect(new Uint8Array(third)[0]).toBe(40);
    expect(cache.hitCount).toBe(3);
  });

  it("falls back to the default hls.js loader on a cache miss or URL/range mismatch", async () => {
    const { cache } = await readyCache();
    const Loader = createCacheLoader(FAKE_HLS, cache, { baseUrl: BASE, defer: false });
    const loader = new Loader({});
    const callbacks = { onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn(), onAbort: vi.fn() };
    const context = { url: "https://mytv.test/p/media/missing.ts?t=99", responseType: "arraybuffer", type: "media-fragment", rangeStart: 0, rangeEnd: 0 };
    loader.load(context, { loadPolicy: {} }, callbacks);
    expect(loader.fallbackCalls).toHaveLength(1);
    expect(loader.fallbackCalls[0].context).toBe(context);
    expect(loader.fallbackCalls[0].callbacks).toBe(callbacks);
    expect(callbacks.onSuccess).not.toHaveBeenCalled();
    expect(cache.missCount).toBe(1);
    // A byte-range mismatch on a cached URL must miss (normal network path).
    const ranged = new Loader({});
    ranged.load({ url: SEG_URLS[0], responseType: "arraybuffer", type: "media-fragment", rangeStart: 10, rangeEnd: 20 }, { loadPolicy: {} }, callbacks);
    expect(ranged.fallbackCalls).toHaveLength(1);
  });

  it("creates loader/pLoader/fLoader config and delivers hits asynchronously by default", async () => {
    const { cache } = await readyCache();
    const loaders = createPrefetchLoaders(FAKE_HLS, cache, { baseUrl: BASE });
    expect(loaders.pLoader).toBe(loaders.loader);
    expect(loaders.fLoader).toBe(loaders.loader);
    const loader = new loaders.pLoader({});
    const callbacks = { onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn(), onAbort: vi.fn() };
    loader.load({ url: LOW_URL, responseType: "text", type: "level" }, { loadPolicy: {} }, callbacks);
    expect(callbacks.onSuccess).not.toHaveBeenCalled();
    await tick(5);
    expect(callbacks.onSuccess).toHaveBeenCalledTimes(1);
    expect(callbacks.onSuccess.mock.calls[0][0].data).toBe(MEDIA);
  });

  it("does not deliver a hit after abort before the deferred callback runs", async () => {
    const { cache } = await readyCache();
    const Loader = createCacheLoader(FAKE_HLS, cache, { baseUrl: BASE });
    const loader = new Loader({});
    const callbacks = { onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn(), onAbort: vi.fn() };
    loader.load({ url: TOP_URL, responseType: "text", type: "manifest" }, { loadPolicy: {} }, callbacks);
    loader.abort();
    await tick(5);
    expect(callbacks.onSuccess).not.toHaveBeenCalled();
    expect(callbacks.onAbort).toHaveBeenCalledTimes(1);
  });

  it("throws when no default loader is available", () => {
    expect(() => createCacheLoader({ DefaultConfig: {} }, new PrefetchCache())).toThrow();
  });
});

/* --------------------------- target seek prefetch ---------------------------- */

type DirectHandler = (url: string, init: any) => Response | Promise<Response>;

function directHarness(media: string, handlers: Record<string, DirectHandler> = {}) {
  const calls: FetchCall[] = [];
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    calls.push({ url, init });
    const handler = handlers[url];
    if (handler) return await handler(url, init);
    if (url === TOP_URL) return textResponse(media, TOP_URL);
    if (url.startsWith("https://mytv.test/p/media/")) return bytesResponse(bytes(600, 60 + calls.length), url);
    throw new Error("unexpected URL " + url);
  });
  const requestGrant = vi.fn(async () => ({
    url: "/p/top",
    leaseId: "lease-1",
    expiresAt: 1_000_000,
  }));
  const releaseLease = vi.fn(async () => {});
  const run = (overrides: Record<string, unknown> = {}) => prefetchNextEpisode({
    baseUrl: BASE,
    requestGrant,
    leaseId: "lease-1",
    releaseLease,
    fetchImpl,
    now: () => 500_000,
    ...overrides,
  });
  return { calls, fetchImpl, requestGrant, releaseLease, run };
}

const TARGET_MEDIA = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "#EXT-X-TARGETDURATION:6",
  "#EXTINF:5.5,",
  "/p/media/t0.ts?w=1",
  "#EXTINF:6.0,",
  "/p/media/t1.ts?w=1",
  "#EXTINF:4.5,",
  "/p/media/t2.ts?w=1",
  "#EXTINF:6.0,",
  "/p/media/t3.ts?w=1",
  "#EXT-X-ENDLIST",
  "",
].join("\n");

const T_URLS = [0, 1, 2, 3].map((i) => `https://mytv.test/p/media/t${i}.ts?w=1`);

function hangingResponse(init: any): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    }, { once: true });
  });
}

function longClearMedia(count: number, lastDuration: number): string {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-TARGETDURATION:5"];
  for (let i = 0; i < count; i++) {
    lines.push(`#EXTINF:${i === count - 1 ? lastDuration : 5},`);
    lines.push(`/p/media/long${i}.ts?w=1`);
  }
  lines.push("#EXT-X-ENDLIST");
  return lines.join("\n") + "\n";
}

describe("prefetchNextEpisode target-window mode", () => {
  it("locates the EXTINF segment across a boundary and warms at most two segments with its window metadata", async () => {
    const { calls, run } = directHarness(TARGET_MEDIA);
    // 8s is inside [5.5, 11.5); maxSegments=9 is clamped to the warm limit of two.
    const ready = await run({ targetSeconds: 8, expectedDuration: 22, maxSegments: 9 });
    expect(ready.ok).toBe(true);
    expect(ready.segments).toEqual([T_URLS[1], T_URLS[2]]);
    expect(ready.startSeconds).toBe(5.5);
    expect(ready.endSeconds).toBe(16);
    expect(ready.duration).toBe(22);
    expect(calls.map((call) => call.url)).toEqual([TOP_URL, T_URLS[1], T_URLS[2]]);
    expect(ready.cache.getByKey(T_URLS[0])).toBeNull();
    expect(ready.cache.getByKey(T_URLS[3])).toBeNull();

    // Exactly on a boundary belongs to the following segment.
    const boundary = directHarness(TARGET_MEDIA);
    const atBoundary = await boundary.run({ targetSeconds: 11.5 });
    expect(atBoundary.ok).toBe(true);
    expect(atBoundary.segments).toEqual([T_URLS[2], T_URLS[3]]);
    expect(atBoundary.startSeconds).toBe(11.5);
    expect(atBoundary.endSeconds).toBe(22);

    // The tail warms only the remaining segment and reports the real end.
    const tail = directHarness(TARGET_MEDIA);
    const nearEnd = await tail.run({ targetSeconds: 21.9, expectedDuration: 22 });
    expect(nearEnd.ok).toBe(true);
    expect(nearEnd.segments).toEqual([T_URLS[3]]);
    expect(nearEnd.startSeconds).toBe(16);
    expect(nearEnd.endSeconds).toBe(22);
    expect(tail.calls.map((call) => call.url)).toEqual([TOP_URL, T_URLS[3]]);

    // Zero selects the opening segment, while maxSegments=1 still limits the window.
    const start = directHarness(TARGET_MEDIA);
    const first = await start.run({ targetSeconds: 0, maxSegments: 1 });
    expect(first.ok).toBe(true);
    expect(first.segments).toEqual([T_URLS[0]]);
    expect(first.startSeconds).toBe(0);
    expect(first.endSeconds).toBe(5.5);
  });

  it("validates expectedDuration with max(3s, 1%) tolerance", async () => {
    const withinThree = await directHarness(TARGET_MEDIA).run({ targetSeconds: 8, expectedDuration: 25 });
    expect(withinThree.ok).toBe(true);
    expect(withinThree.duration).toBe(22);

    const outsideThree = await directHarness(TARGET_MEDIA).run({ targetSeconds: 8, expectedDuration: 25.01 });
    expect(outsideThree.ok).toBe(false);
    expect(outsideThree.reason).toBe("duration_mismatch");
    expect(outsideThree.cache).toBeNull();

    // 79 * 5 + 3.2 = 398.2 seconds: the one-percent tolerance (3.95s) exceeds three seconds.
    const longMedia = longClearMedia(80, 3.2);
    const withinPercent = await directHarness(longMedia).run({ targetSeconds: 0, expectedDuration: 395 });
    expect(withinPercent.ok).toBe(true);
    expect(withinPercent.duration).toBe(398.2);

    const outsidePercent = await directHarness(longMedia).run({ targetSeconds: 0, expectedDuration: 394 });
    expect(outsidePercent.ok).toBe(false);
    expect(outsidePercent.reason).toBe("duration_mismatch");

    // The guard is optional and also works without a target; the original path then stays metadata-free.
    const defaultPath = await directHarness(longMedia).run({ expectedDuration: 395 });
    expect(defaultPath.ok).toBe(true);
    expect(defaultPath.startSeconds).toBeUndefined();
    expect(defaultPath.endSeconds).toBeUndefined();
  });

  it("rejects invalid target values and invalid expected durations before requesting a grant", async () => {
    for (const targetSeconds of [-0.01, Number.NaN, Number.POSITIVE_INFINITY, "8"]) {
      const { run, requestGrant, fetchImpl } = directHarness(TARGET_MEDIA);
      const result = await run({ targetSeconds });
      expect(result.ok, String(targetSeconds)).toBe(false);
      expect(result.reason, String(targetSeconds)).toBe("invalid_target");
      expect(requestGrant).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    }
    for (const expectedDuration of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "22"]) {
      const { run, requestGrant, fetchImpl } = directHarness(TARGET_MEDIA);
      const result = await run({ targetSeconds: 8, expectedDuration });
      expect(result.ok, String(expectedDuration)).toBe(false);
      expect(result.reason, String(expectedDuration)).toBe("invalid_expected_duration");
      expect(requestGrant).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("rejects non-VOD, unclear timelines and out-of-range targets without warming segments", async () => {
    const live = TARGET_MEDIA.replace("#EXT-X-ENDLIST", "");
    const liveResult = await directHarness(live).run({ targetSeconds: 8 });
    expect(liveResult.ok).toBe(false);
    expect(liveResult.reason).toBe("not_vod_playlist");

    const event = TARGET_MEDIA.replace("#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-PLAYLIST-TYPE:EVENT");
    const eventResult = await directHarness(event).run({ targetSeconds: 8 });
    expect(eventResult.ok).toBe(false);
    expect(eventResult.reason).toBe("not_vod_playlist");

    const missingExtinf = [
      "#EXTM3U",
      "#EXT-X-PLAYLIST-TYPE:VOD",
      "#EXTINF:4,",
      "/p/media/missing0.ts?w=1",
      "/p/media/missing1.ts?w=1",
      "#EXTINF:4,",
      "/p/media/missing2.ts?w=1",
      "#EXT-X-ENDLIST",
    ].join("\n");
    const unknown = directHarness(missingExtinf);
    const unknownResult = await unknown.run({ targetSeconds: 2 });
    expect(unknownResult.ok).toBe(false);
    expect(unknownResult.reason).toBe("timeline_unknown");
    expect(unknown.calls.map((call) => call.url)).toEqual([TOP_URL]);

    const badExtinf = missingExtinf.replace("#EXTINF:4,\n/p/media/missing2.ts?w=1", "#EXTINF:not-a-number,\n/p/media/missing2.ts?w=1");
    const badResult = await directHarness(badExtinf).run({ targetSeconds: 2 });
    expect(badResult.ok).toBe(false);
    expect(badResult.reason).toBe("timeline_unknown");

    for (const targetSeconds of [22, 22.01, 100]) {
      const { run, calls } = directHarness(TARGET_MEDIA);
      const result = await run({ targetSeconds });
      expect(result.ok, String(targetSeconds)).toBe(false);
      expect(result.reason, String(targetSeconds)).toBe("target_out_of_range");
      expect(calls.map((call) => call.url)).toEqual([TOP_URL]);
    }
  });

  it("rejects non-same-origin, non-/p/ and redirected URLs before warming them", async () => {
    const badGrant = directHarness(TARGET_MEDIA);
    const grantResult = await badGrant.run({
      requestGrant: async () => ({ url: "/api/play", leaseId: "lease-1", expiresAt: 1_000_000 }),
      targetSeconds: 0,
    });
    expect(grantResult.ok).toBe(false);
    expect(grantResult.reason).toBe("unsafe_url");
    expect(badGrant.fetchImpl).not.toHaveBeenCalled();

    for (const segmentUrl of ["https://evil.example/p/stolen.ts", "/api/internal.ts", "/p/%2e%2e/api/internal.ts"]) {
      const media = TARGET_MEDIA.replace("/p/media/t0.ts?w=1", segmentUrl);
      const harness = directHarness(media);
      const result = await harness.run({ targetSeconds: 0 });
      expect(result.ok, segmentUrl).toBe(false);
      expect(result.reason, segmentUrl).toBe("unsafe_url");
      expect(harness.calls.map((call) => call.url), segmentUrl).toEqual([TOP_URL]);
    }

    const externalVariant = [
      "#EXTM3U",
      "#EXT-X-STREAM-INF:BANDWIDTH=1000000",
      "https://evil.example/master.m3u8",
      "",
    ].join("\n");
    const masterHarness = directHarness(externalVariant);
    const masterResult = await masterHarness.run({ targetSeconds: 0 });
    expect(masterResult.ok).toBe(false);
    expect(masterResult.reason).toBe("unsafe_url");
    expect(masterHarness.calls.map((call) => call.url)).toEqual([TOP_URL]);

    // A proxy response whose final URL escaped the protected same-origin prefix is rejected.
    const redirected = directHarness(TARGET_MEDIA, {
      [T_URLS[0]]: () => bytesResponse(bytes(600, 1), "https://evil.example/p/escaped.ts"),
    });
    const redirectResult = await redirected.run({ targetSeconds: 0 });
    expect(redirectResult.ok).toBe(false);
    expect(redirectResult.reason).toBe("unsafe_url");
    expect(redirectResult.cache).toBeNull();
    expect(redirected.calls.map((call) => call.url)).toEqual([TOP_URL, T_URLS[0]]);

    const wrongPath = directHarness(TARGET_MEDIA, {
      [T_URLS[0]]: () => bytesResponse(bytes(600, 1), "https://mytv.test/api/not-a-proxy"),
    });
    const wrongPathResult = await wrongPath.run({ targetSeconds: 0 });
    expect(wrongPathResult.ok).toBe(false);
    expect(wrongPathResult.reason).toBe("unsafe_url");
  });

  it("never accepts an HTTP 200 HTML or empty response as a warmed playlist, key, init or segment", async () => {
    const html = "<!DOCTYPE html><html><head><title>Gateway error</title></head><body>try later</body></html>";
    const topHtml = directHarness("");
    topHtml.fetchImpl.mockImplementationOnce(async () => textResponse(html, TOP_URL));
    const topResult = await topHtml.run({ targetSeconds: 0 });
    expect(topResult.ok).toBe(false);
    expect(topResult.reason).toBe("invalid_response");
    expect(topResult.cache).toBeNull();

    const segmentHtml = directHarness(TARGET_MEDIA, {
      [T_URLS[0]]: () => textResponse(html, T_URLS[0]),
    });
    const segmentResult = await segmentHtml.run({ targetSeconds: 0 });
    expect(segmentResult.ok).toBe(false);
    expect(segmentResult.reason).toBe("invalid_response");
    expect(segmentResult.cache).toBeNull();
    expect(segmentHtml.calls.map((call) => call.url)).toEqual([TOP_URL, T_URLS[0]]);

    const typedHtml = directHarness(TARGET_MEDIA, {
      [T_URLS[0]]: () => new Response(bytes(600, 1) as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    });
    const typedResult = await typedHtml.run({ targetSeconds: 0 });
    expect(typedResult.ok).toBe(false);
    expect(typedResult.reason).toBe("invalid_response");

    const empty = directHarness(TARGET_MEDIA, {
      [T_URLS[0]]: () => new Response(null, { status: 200 }),
    });
    const emptyResult = await empty.run({ targetSeconds: 0 });
    expect(emptyResult.ok).toBe(false);
    expect(emptyResult.reason).toBe("invalid_response");

    const noContent = directHarness(TARGET_MEDIA, {
      [T_URLS[0]]: () => new Response(null, { status: 204 }),
    });
    const noContentResult = await noContent.run({ targetSeconds: 0 });
    expect(noContentResult.ok).toBe(false);
    expect(noContentResult.reason).toBe("target_segment_failed");

    const keyHtml = directHarness(MEDIA, {
      [KEY_URL]: () => textResponse(html, KEY_URL),
    });
    const keyResult = await keyHtml.run({ targetSeconds: 0 });
    expect(keyResult.ok).toBe(false);
    expect(keyResult.reason).toBe("invalid_response");
    expect(keyResult.cache).toBeNull();
    expect(keyHtml.calls.some((call) => call.url.startsWith("https://mytv.test/p/media/s"))).toBe(false);

    const initHtml = directHarness(MEDIA, {
      [INIT_URL]: () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }),
    });
    const initResult = await initHtml.run({ targetSeconds: 0 });
    expect(initResult.ok).toBe(false);
    expect(initResult.reason).toBe("invalid_response");
    expect(initResult.cache).toBeNull();
  });

  it("keeps the next-episode path compatible while allowing a partial warm after the target succeeds", async () => {
    // Original next-episode mode: first segment is usable, the second fails mid-way, first stays cached.
    const defaultHarness = runPrefetch({ fetchImpl: makeFetch({ failUrl: SEG_URLS[1] }).fetchImpl });
    const defaultReady = await defaultHarness.result;
    expect(defaultReady.ok).toBe(true);
    expect(defaultReady.segments).toEqual([SEG_URLS[0]]);
    expect(defaultReady.cache.getByKey(SEG_URLS[0]).kind).toBe("segment");
    expect(defaultReady.cache.getByKey(SEG_URLS[1])).toBeNull();
    expect(defaultReady.startSeconds).toBeUndefined();

    // Target mode: the target segment succeeds, the following segment has a transport failure.
    const target = directHarness(TARGET_MEDIA, {
      [T_URLS[1]]: () => new Response("gateway timeout", { status: 504 }),
    });
    const partial = await target.run({ targetSeconds: 3 });
    expect(partial.ok).toBe(true);
    expect(partial.segments).toEqual([T_URLS[0]]);
    expect(partial.startSeconds).toBe(0);
    expect(partial.endSeconds).toBe(5.5);
    expect(partial.duration).toBe(22);
    expect(partial.cache.getByKey(T_URLS[1])).toBeNull();
    expect(target.calls.map((call) => call.url)).toEqual([TOP_URL, T_URLS[0], T_URLS[1]]);

    // A bad HTTP 200 document on the following segment is an illegal response, not a partial success.
    const secondHtml = directHarness(TARGET_MEDIA, {
      [T_URLS[1]]: () => textResponse("<!DOCTYPE html><html><body>edge error</body></html>", T_URLS[1]),
    });
    const secondHtmlResult = await secondHtml.run({ targetSeconds: 3 });
    expect(secondHtmlResult.ok).toBe(false);
    expect(secondHtmlResult.reason).toBe("invalid_response");
    expect(secondHtmlResult.cache).toBeNull();
  });

  it("rejects a failed target segment and clears every partial entry", async () => {
    const cache = new PrefetchCache();
    const forbidden = directHarness(TARGET_MEDIA, {
      [T_URLS[1]]: () => new Response("forbidden", { status: 403 }),
    });
    const denied = await forbidden.run({ targetSeconds: 8, cache });
    expect(denied.ok).toBe(false);
    expect(denied.reason).toBe("target_segment_failed");
    expect(denied.cache).toBeNull();
    expect(cache.size).toBe(0);
    expect(cache.cleared).toBe(true);
    expect(forbidden.calls.map((call) => call.url)).toEqual([TOP_URL, T_URLS[1]]);

    const dropped = directHarness(TARGET_MEDIA, {
      [T_URLS[1]]: () => { throw new Error("socket closed"); },
    });
    const droppedResult = await dropped.run({ targetSeconds: 8 });
    expect(droppedResult.ok).toBe(false);
    expect(droppedResult.reason).toBe("target_segment_failed");
    expect(droppedResult.cache).toBeNull();
  });

  it("counts both playlists, optional init/key and media segments against maxBytes", async () => {
    const playlistBytes = new TextEncoder().encode(MASTER).byteLength +
      new TextEncoder().encode(MEDIA).byteLength;
    const noRoomForMedia = playlistBytes - 1;
    const tooSmall = runPrefetch({ targetSeconds: 0, maxBytes: noRoomForMedia });
    const budgetFailed = await tooSmall.result;
    expect(budgetFailed.ok).toBe(false);
    expect(budgetFailed.reason).toBe("budget");
    expect(budgetFailed.cache).toBeNull();

    // Room for the playlists, init, key and exactly one 600-byte segment; maxSegments is clamped to two.
    const budget = playlistBytes + 8 + 4 + 700;
    const cache = new PrefetchCache();
    const partial = runPrefetch({ targetSeconds: 5, maxSegments: 5, maxBytes: budget, cache });
    const warm = await partial.result;
    expect(warm.ok).toBe(true);
    expect(warm.segments).toEqual([SEG_URLS[1]]);
    expect(warm.startSeconds).toBe(4);
    expect(warm.endSeconds).toBe(8);
    expect(warm.duration).toBe(12);
    expect(warm.bytes).toBeLessThanOrEqual(budget);
    expect(warm.bytes).toBe(playlistBytes + 8 + 4 + 600);
    expect(warm.cache.getByKey(SEG_URLS[2])).toBeNull();
  });

  it("supports strict reuse mode only for plain clear segments and otherwise skips without warming", async () => {
    const clear = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-PLAYLIST-TYPE:VOD",
      "#EXT-X-TARGETDURATION:4",
      "#EXTINF:4,",
      "/p/media/clear0.ts?strict=1",
      "#EXTINF:4,",
      "/p/media/clear1.ts?strict=1",
      "#EXT-X-ENDLIST",
    ].join("\n");
    const clearHarness = directHarness(clear);
    const strictReady = await clearHarness.run({ targetSeconds: 1, strict: true });
    expect(strictReady.ok).toBe(true);
    expect(strictReady.segments).toEqual([
      "https://mytv.test/p/media/clear0.ts?strict=1",
      "https://mytv.test/p/media/clear1.ts?strict=1",
    ]);
    expect(strictReady.startSeconds).toBe(0);
    expect(strictReady.endSeconds).toBe(8);

    // The default next-episode path also accepts plain clear media under strict mode.
    const strictDefaultHarness = directHarness(clear);
    const strictDefault = await strictDefaultHarness.run({ strict: true });
    expect(strictDefault.ok).toBe(true);
    expect(strictDefault.segments).toHaveLength(2);

    // The master → variant fixture is rejected in strict mode after parsing, before init/key/media.
    const strictMasterHarness = runPrefetch({ strict: true });
    const strictMaster = await strictMasterHarness.result;
    expect(strictMaster.ok).toBe(false);
    expect(strictMaster.reason).toBe("unsafe_reuse");
    expect(strictMaster.cache).toBeNull();
    expect(strictMasterHarness.calls.map((call: FetchCall) => call.url)).toEqual([TOP_URL, LOW_URL]);

    // Existing fixtures with EXT-X-MAP + encrypted key are still accepted by the legacy default...
    const legacy = await runPrefetch().result;
    expect(legacy.ok).toBe(true);

    // ...and a strict loader refuses those cached init/key/encrypted entries, falling back to hls.js.
    const StrictLoader = createCacheLoader(FAKE_HLS, legacy.cache, { baseUrl: BASE, defer: false, strict: true });
    for (const url of [INIT_URL, KEY_URL, SEG_URLS[0], SEG_URLS[1]]) {
      const strictInstance = new StrictLoader({});
      const strictCallbacks = { onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn(), onAbort: vi.fn() };
      strictInstance.load({ url, responseType: "arraybuffer", type: "media-fragment", rangeStart: 0, rangeEnd: 0 }, { loadPolicy: {} }, strictCallbacks);
      expect(strictInstance.fallbackCalls, url).toHaveLength(1);
      expect(strictCallbacks.onSuccess, url).not.toHaveBeenCalled();
    }
    // A plain clear strict warm is served by the same strict loader without a fallback.
    const clearStrictLoader = createCacheLoader(FAKE_HLS, strictReady.cache, { baseUrl: BASE, defer: false, strict: true });
    const clearInstance = new clearStrictLoader({});
    const clearCallbacks = { onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn(), onAbort: vi.fn() };
    clearInstance.load({
      url: "https://mytv.test/p/media/clear0.ts?strict=1",
      responseType: "arraybuffer",
      type: "media-fragment",
      rangeStart: 0,
      rangeEnd: 0,
    }, { loadPolicy: {} }, clearCallbacks);
    expect(clearInstance.fallbackCalls).toHaveLength(0);
    expect(clearCallbacks.onSuccess).toHaveBeenCalledTimes(1);

    // ...but strict mode skips them before any init/key/segment request.
    const strictEncryptedHarness = directHarness(MEDIA);
    const strictEncrypted = await strictEncryptedHarness.run({ targetSeconds: 0, strict: true });
    expect(strictEncrypted.ok).toBe(false);
    expect(strictEncrypted.reason).toBe("unsafe_reuse");
    expect(strictEncrypted.cache).toBeNull();
    expect(strictEncryptedHarness.calls.map((call) => call.url)).toEqual([TOP_URL]);

    const variants: Array<[string, string]> = [
      ["range", [
        "#EXTM3U", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-TARGETDURATION:4",
        "#EXTINF:4,", "#EXT-X-BYTERANGE:600@0", "/p/media/ranged.ts?strict=1", "#EXT-X-ENDLIST",
      ].join("\n")],
      ["init", [
        "#EXTM3U", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-TARGETDURATION:4",
        '#EXT-X-MAP:URI="/p/media/init-only.mp4?strict=1"',
        "#EXTINF:4,", "/p/media/init-seg.ts?strict=1", "#EXT-X-ENDLIST",
      ].join("\n")],
      ["key", [
        "#EXTM3U", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-TARGETDURATION:4",
        '#EXT-X-KEY:METHOD=AES-128,URI="/p/media/key-only.bin?strict=1"',
        "#EXTINF:4,", "/p/media/key-seg.ts?strict=1", "#EXT-X-ENDLIST",
      ].join("\n")],
      ["sample-aes", [
        "#EXTM3U", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-TARGETDURATION:4",
        '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay-key"',
        "#EXTINF:4,", "/p/media/sample-aes.ts?strict=1", "#EXT-X-ENDLIST",
      ].join("\n")],
      ["session-key", [
        "#EXTM3U", "#EXT-X-STREAM-INF:BANDWIDTH=1000000",
        "#EXT-X-SESSION-KEY:METHOD=AES-128,URI=\"https://keys.example/session.bin\"",
        "/p/media/session-low.m3u8?strict=1",
      ].join("\n")],
    ];
    for (const [label, source] of variants) {
      const harness = directHarness(source);
      const result = await harness.run({ targetSeconds: 0, strict: true });
      expect(result.ok, label).toBe(false);
      expect(result.reason, label).toBe("unsafe_reuse");
      expect(result.cache, label).toBeNull();
      expect(harness.calls.every((call) => call.url === TOP_URL), label).toBe(true);
    }
  });

  it("aborts a target warm in flight without committing the already fetched first segment", async () => {
    const controller = new AbortController();
    let enteredSecond!: () => void;
    const secondStarted = new Promise<void>((resolve) => { enteredSecond = resolve; });
    const cache = new PrefetchCache();
    const harness = directHarness(TARGET_MEDIA, {
      [T_URLS[1]]: (_url, init) => {
        enteredSecond();
        return hangingResponse(init);
      },
    });
    // The opening segment resolves normally; the second chosen segment blocks until cancellation.
    const pending = harness.run({ targetSeconds: 3, signal: controller.signal, cache, maxMillis: 5_000 });
    await secondStarted;
    expect(harness.calls.map((call) => call.url)).toEqual([TOP_URL, T_URLS[0], T_URLS[1]]);
    expect(harness.calls[2].init.signal).toBeInstanceOf(AbortSignal);
    // The playlist and first segment are already cached while the second request is pending.
    expect(cache.getByKey(T_URLS[0])).toBeTruthy();
    controller.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("aborted");
    expect(result.cache).toBeNull();
    expect(cache.size).toBe(0);
    expect(cache.cleared).toBe(true);
  });

  it("aborts when the caller signal activates during the target segment", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const harness = directHarness(TARGET_MEDIA, {
      [T_URLS[1]]: (_url, init) => {
        started();
        return hangingResponse(init);
      },
    });
    const pending = harness.run({ targetSeconds: 8, signal: controller.signal, maxMillis: 5_000 });
    await entered;
    controller.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("aborted");
    expect(result.cache).toBeNull();
    expect(harness.calls.map((call) => call.url)).toEqual([TOP_URL, T_URLS[1]]);
  });

  it("reuses validated target entries in memory without another network request and feeds the hls.js loader", async () => {
    const { calls, fetchImpl } = makeFetch();
    const cache = new PrefetchCache();
    const requestGrant = vi.fn(async () => ({
      url: "/p/top",
      leaseId: "lease-1",
      expiresAt: 1_000_000,
    }));
    const common = {
      baseUrl: BASE,
      requestGrant,
      leaseId: "lease-1",
      fetchImpl,
      now: () => 500_000,
      cache,
      targetSeconds: 5,
      maxSegments: 5,
    };
    const first = await prefetchNextEpisode(common);
    expect(first.ok).toBe(true);
    expect(first.segments).toEqual([SEG_URLS[1], SEG_URLS[2]]);
    expect(first.startSeconds).toBe(4);
    expect(first.endSeconds).toBe(12);
    expect(first.duration).toBe(12);
    expect(calls.map((call) => call.url)).toEqual([
      TOP_URL, LOW_URL, INIT_URL, KEY_URL, SEG_URLS[1], SEG_URLS[2],
    ]);
    const networkCalls = calls.length;

    const second = await prefetchNextEpisode(common);
    expect(second.ok).toBe(true);
    expect(calls.length).toBe(networkCalls);
    expect(second.cache).toBe(first.cache);
    expect(second.segments).toEqual([SEG_URLS[1], SEG_URLS[2]]);
    expect(second.startSeconds).toBe(4);
    expect(second.endSeconds).toBe(12);
    expect(second.duration).toBe(12);
    expect(second.bytes).toBe(first.bytes);
    expect(second.bytes).toBeLessThanOrEqual(6 * 1024 * 1024);
    expect(cache.getByKey(SEG_URLS[0])).toBeNull();

    // The warmed middle window is served from the same in-memory cache through hls.js' loader.
    const Loader = createCacheLoader(FAKE_HLS, cache, { baseUrl: BASE, defer: false });
    const loader = new Loader({});
    const callbacks = { onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn(), onAbort: vi.fn() };
    const context = { url: SEG_URLS[1], responseType: "arraybuffer", type: "media-fragment", rangeStart: 0, rangeEnd: 0 };
    loader.load(context, { loadPolicy: {} }, callbacks);
    expect(loader.fallbackCalls).toHaveLength(0);
    expect(callbacks.onSuccess).toHaveBeenCalledTimes(1);
    const delivered = callbacks.onSuccess.mock.calls[0][0].data as ArrayBuffer;
    expect(delivered.byteLength).toBe(600);
    expect(new Uint8Array(delivered)[0]).toBe(41);
    expect(cache.get(SEG_URLS[1])?.data).toBeInstanceOf(Uint8Array);
  });
});
