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
    resolveGrant({ url: "/p/top", leaseId: "other-lease", expiresAt: 1_000_000 });
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(releaseLease).toHaveBeenCalledWith("other-lease");
    expect(fetchImpl).not.toHaveBeenCalled();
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
