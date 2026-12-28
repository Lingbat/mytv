import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
// @ts-expect-error Playback baseline is a browser-native ES module outside the Worker TS build.
import { getPlaybackBaseline, observePlayback, resetPlaybackBaseline } from "../../public/assets/playback-baseline.js";

let now = 0;
let clockSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  now = 0;
  resetPlaybackBaseline();
  clockSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
});

afterEach(() => {
  clockSpy.mockRestore();
  resetPlaybackBaseline();
});

type FakeVideo = EventTarget & Record<string, any>;

function createVideo(overrides: Record<string, any> = {}): FakeVideo {
  const video = new EventTarget() as FakeVideo;
  Object.assign(video, {
    paused: true,
    seeking: false,
    ended: false,
    readyState: 0,
  }, overrides);
  return video;
}

function fire(video: FakeVideo, type: string): void {
  video.dispatchEvent(new Event(type));
}

function advance(ms: number): void {
  now += ms;
}

describe("playback baseline API and privacy boundaries", () => {
  it("returns zero counts and null empty-sample rates and timings", () => {
    const baseline = getPlaybackBaseline();
    const empty = {
      startup: {
        attempts: 0,
        successes: 0,
        failures: 0,
        successRate: null,
        totalMs: 0,
        averageMs: null,
        p50Ms: null,
        p95Ms: null,
        minMs: null,
        maxMs: null,
      },
      firstFrame: {
        count: 0,
        totalMs: 0,
        averageMs: null,
        p50Ms: null,
        p95Ms: null,
        minMs: null,
        maxMs: null,
      },
      stalls: {
        count: 0,
        recovered: 0,
        unrecovered: 0,
        recoveryRate: null,
        durationSamples: 0,
        totalMs: 0,
        averageMs: null,
        p50Ms: null,
        p95Ms: null,
        minMs: null,
        maxMs: null,
      },
      failures: {
        count: 0,
        startup: 0,
        playback: 0,
        recoveryRate: null,
      },
      recoveries: {
        count: 0,
        stalls: 0,
        failures: 0,
      },
    };
    expect(baseline).toEqual({
      ...empty,
      byKind: {
        vod: empty,
        hpp: empty,
        live: empty,
      },
    });

    baseline.startup.successes = 99;
    expect(getPlaybackBaseline().startup.successes).toBe(0);
  });

  it("accepts only vod, hpp and live with a valid event target", () => {
    const video = createVideo();
    for (const invalid of ["", "VOD", "movie", null, undefined, 1]) {
      expect(() => observePlayback(video, invalid)).toThrow(TypeError);
    }
    expect(() => observePlayback(null, "vod")).toThrow(TypeError);
    expect(() => observePlayback({}, "vod")).toThrow(TypeError);
    for (const kind of ["vod", "hpp", "live"]) {
      const cleanup = observePlayback(createVideo(), kind);
      expect(typeof cleanup).toBe("function");
      cleanup();
    }
  });

  it("refuses privacy-marked media without listeners or metrics", () => {
    const datasetVideo = createVideo({dataset: {privateMedia: "1"}});
    const attributeVideo = createVideo({
      getAttribute: (name: string) => name === "data-private-media" ? "1" : null,
    });
    const owner = {dataset: {privateMedia: "1"}};
    const nestedVideo = createVideo({closest: () => owner});
    for (const video of [datasetVideo, attributeVideo, nestedVideo]) {
      const cleanup = observePlayback(video as FakeVideo, "vod");
      expect(typeof cleanup).toBe("function");
      fire(video as FakeVideo, "play");
      advance(100);
      (video as FakeVideo).paused = false;
      fire(video as FakeVideo, "playing");
      fire(video as FakeVideo, "waiting");
      cleanup();
      cleanup();
    }
    expect(getPlaybackBaseline().startup.attempts).toBe(0);
    expect(getPlaybackBaseline().stalls.count).toBe(0);
  });

  it("never reads or records media addresses, titles or arbitrary dataset identifiers", () => {
    const video = createVideo({
      src: "https://secret.example/private-token.m3u8",
      title: "secret-title",
      dataset: {privateMedia: "0", contentId: "secret-content"},
    });
    const cleanup = observePlayback(video, "vod");
    fire(video, "loadstart");
    advance(100);
    fire(video, "play");
    video.paused = false;
    advance(250);
    fire(video, "playing");
    fire(video, "waiting");
    advance(50);
    fire(video, "playing");
    cleanup();

    const serialized = JSON.stringify(getPlaybackBaseline());
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("m3u8");

    const source = readFileSync(resolve("public/assets/playback-baseline.js"), "utf8");
    expect(source).not.toMatch(/\b(?:fetch|XMLHttpRequest|sendBeacon|WebSocket|EventSource)\b/);
    expect(source).not.toMatch(/\b(?:localStorage|sessionStorage|indexedDB|caches|serviceWorker)\b/);
    expect(source).not.toMatch(/\.(?:src|currentSrc|title)\b/);
  });
});

describe("first presented frame", () => {
  it("requests a frame again when playback resumes before the first frame", () => {
    const callbacks: Array<(at: number) => void> = [];
    const video = createVideo({requestVideoFrameCallback: (handler: typeof callbacks[number]) => callbacks.push(handler)});
    const clean = observePlayback(video, "vod");
    video.paused = false;
    fire(video, "play");
    fire(video, "playing");
    video.paused = true;
    fire(video, "pause");
    advance(100);
    video.paused = false;
    fire(video, "play");
    advance(25);
    callbacks[1](125);
    expect(getPlaybackBaseline().firstFrame).toMatchObject({count: 1, p50Ms: 25});
    clean();
  });

  it("records the compositor's presentation timestamp once for the active source", () => {
    const callbacks: Array<(at: number, metadata: { presentationTime: number }) => void> = [];
    const video = createVideo({
      requestVideoFrameCallback: (handler: typeof callbacks[number]) => callbacks.push(handler),
      cancelVideoFrameCallback: vi.fn(),
    });
    const clean = observePlayback(video, "live");
    fire(video, "loadstart");
    expect(callbacks).toHaveLength(0);
    video.paused = false;
    fire(video, "play");
    advance(15);
    fire(video, "emptied");
    fire(video, "loadstart");
    fire(video, "play");
    advance(200);
    callbacks[0](200, {presentationTime:180});
    expect(getPlaybackBaseline().firstFrame.count).toBe(0);
    callbacks[1](210, {presentationTime:205});
    fire(video, "play");
    fire(video, "playing");
    expect(video.cancelVideoFrameCallback).toHaveBeenCalledExactlyOnceWith(1);
    expect(callbacks).toHaveLength(2);
    expect(getPlaybackBaseline().byKind.live.firstFrame).toMatchObject({count:1,p50Ms:190});
    clean();
  });

  it("ignores late callbacks across baseline reset, cleanup, and privacy-marked media", () => {
    const callbacks: Array<(at: number) => void> = [];
    const video = createVideo({requestVideoFrameCallback: (handler: typeof callbacks[number]) => callbacks.push(handler)});
    const clean = observePlayback(video, "vod");
    fire(video, "loadstart");
    fire(video, "play");
    resetPlaybackBaseline();
    callbacks[0](100);
    fire(video, "loadstart");
    fire(video, "play");
    clean();
    callbacks[1](200);
    const privateVideo = createVideo({dataset:{privateMedia:"1"},requestVideoFrameCallback:vi.fn()});
    observePlayback(privateVideo, "vod");
    fire(privateVideo, "loadstart");
    fire(privateVideo, "play");
    expect(privateVideo.requestVideoFrameCallback).not.toHaveBeenCalled();
    expect(getPlaybackBaseline().firstFrame.count).toBe(0);
  });
});

describe("startup, stalls, failures and recovery", () => {
  it("measures startup, mid-play stalls and stall recovery for the selected kind", () => {
    const video = createVideo();
    const cleanup = observePlayback(video, "vod");

    advance(100);
    fire(video, "play");
    advance(900);
    video.paused = false;
    video.readyState = 4;
    fire(video, "playing");

    advance(2000);
    fire(video, "waiting");
    expect(getPlaybackBaseline().byKind.vod.stalls).toMatchObject({
      count: 1,
      recovered: 0,
      unrecovered: 1,
      durationSamples: 0,
    });
    fire(video, "stalled");
    expect(getPlaybackBaseline().byKind.vod.stalls.count).toBe(1);

    advance(1500);
    fire(video, "playing");
    const baseline = getPlaybackBaseline();
    expect(baseline.byKind.vod.startup).toEqual({
      attempts: 1,
      successes: 1,
      failures: 0,
      successRate: 1,
      totalMs: 900,
      averageMs: 900,
      p50Ms: 900,
      p95Ms: 900,
      minMs: 900,
      maxMs: 900,
    });
    expect(baseline.byKind.vod.stalls).toEqual({
      count: 1,
      recovered: 1,
      unrecovered: 0,
      recoveryRate: 1,
      durationSamples: 1,
      totalMs: 1500,
      averageMs: 1500,
      p50Ms: 1500,
      p95Ms: 1500,
      minMs: 1500,
      maxMs: 1500,
    });
    expect(baseline.byKind.vod.recoveries).toEqual({count: 1, stalls: 1, failures: 0});
    expect(baseline.startup).toEqual(baseline.byKind.vod.startup);
    expect(baseline.stalls).toEqual(baseline.byKind.vod.stalls);
    expect(baseline.byKind.hpp.startup.attempts).toBe(0);
    expect(baseline.byKind.live.stalls.count).toBe(0);
    cleanup();
  });

  it("does not count initial buffering as a stall", () => {
    const video = createVideo();
    const cleanup = observePlayback(video, "live");
    fire(video, "play");
    advance(100);
    fire(video, "waiting");
    fire(video, "stalled");
    expect(getPlaybackBaseline().stalls.count).toBe(0);
    advance(400);
    video.paused = false;
    fire(video, "playing");
    const baseline = getPlaybackBaseline();
    expect(baseline.byKind.live.startup).toMatchObject({attempts: 1, successes: 1, totalMs: 500});
    expect(baseline.byKind.live.stalls.count).toBe(0);
    cleanup();
  });

  it("filters pause and seek waiting, deduplicates stall events and never counts user aborts as recovery", () => {
    const video = createVideo();
    const cleanup = observePlayback(video, "hpp");
    fire(video, "play");
    advance(200);
    video.paused = false;
    fire(video, "playing");

    advance(100);
    video.paused = true;
    fire(video, "waiting");
    fire(video, "stalled");
    expect(getPlaybackBaseline().stalls.count).toBe(0);

    video.paused = false;
    video.seeking = true;
    fire(video, "waiting");
    fire(video, "stalled");
    expect(getPlaybackBaseline().stalls.count).toBe(0);

    video.seeking = false;
    fire(video, "waiting");
    fire(video, "stalled");
    fire(video, "waiting");
    expect(getPlaybackBaseline().stalls.count).toBe(1);
    advance(300);
    fire(video, "pause");
    advance(500);
    fire(video, "play");
    advance(200);
    fire(video, "playing");
    let baseline = getPlaybackBaseline();
    expect(baseline.byKind.hpp.stalls).toMatchObject({
      count: 1,
      recovered: 0,
      unrecovered: 1,
      durationSamples: 1,
      totalMs: 300,
    });
    expect(baseline.byKind.hpp.recoveries.count).toBe(0);

    advance(100);
    fire(video, "waiting");
    expect(getPlaybackBaseline().stalls.count).toBe(2);
    advance(150);
    video.seeking = true;
    fire(video, "seeking");
    video.seeking = false;
    fire(video, "playing");
    baseline = getPlaybackBaseline();
    expect(baseline.stalls).toMatchObject({
      count: 2,
      recovered: 0,
      unrecovered: 2,
      durationSamples: 2,
      totalMs: 450,
    });
    expect(baseline.recoveries.count).toBe(0);
    cleanup();
  });

  it("cancels a tentative stalled signal when time keeps advancing", () => {
    const video = createVideo();
    const cleanup = observePlayback(video, "vod");
    fire(video, "play");
    advance(100);
    video.paused = false;
    fire(video, "playing");
    advance(100);
    fire(video, "stalled");
    expect(getPlaybackBaseline().stalls.count).toBe(1);
    advance(100);
    fire(video, "timeupdate");
    const baseline = getPlaybackBaseline();
    expect(baseline.stalls).toMatchObject({
      count: 0,
      recovered: 0,
      unrecovered: 0,
      durationSamples: 0,
      totalMs: 0,
    });
    expect(baseline.recoveries.count).toBe(0);
    cleanup();
  });

  it("excludes paused time from startup latency", () => {
    const video = createVideo();
    const cleanup = observePlayback(video, "vod");
    fire(video, "play");
    advance(300);
    fire(video, "pause");
    advance(5000);
    fire(video, "play");
    advance(450);
    video.paused = false;
    fire(video, "playing");
    expect(getPlaybackBaseline().startup).toMatchObject({
      attempts: 1,
      successes: 1,
      averageMs: 450,
      minMs: 450,
      maxMs: 450,
    });
    cleanup();
  });

  it("counts startup and playback failures, deduplicates repeats and records later recovery", () => {
    const video = createVideo();
    const cleanup = observePlayback(video, "vod");
    fire(video, "play");
    advance(200);
    fire(video, "error");
    fire(video, "error");
    let baseline = getPlaybackBaseline();
    expect(baseline.startup).toMatchObject({attempts: 1, successes: 0, failures: 1, successRate: 0});
    expect(baseline.failures).toMatchObject({count: 1, startup: 1, playback: 0, recoveryRate: 0});
    expect(baseline.recoveries).toEqual({count: 0, stalls: 0, failures: 0});

    advance(100);
    fire(video, "loadstart");
    advance(300);
    fire(video, "play");
    advance(500);
    video.paused = false;
    fire(video, "playing");
    baseline = getPlaybackBaseline();
    expect(baseline.startup).toMatchObject({
      attempts: 2,
      successes: 1,
      failures: 1,
      successRate: 0.5,
      averageMs: 800,
    });
    expect(baseline.recoveries).toEqual({count: 1, stalls: 0, failures: 1});
    expect(baseline.failures.recoveryRate).toBe(1);

    advance(200);
    fire(video, "waiting");
    advance(1000);
    fire(video, "error");
    baseline = getPlaybackBaseline();
    expect(baseline.stalls).toMatchObject({
      count: 1,
      recovered: 0,
      unrecovered: 1,
      durationSamples: 1,
      totalMs: 1000,
    });
    expect(baseline.failures).toMatchObject({count: 2, startup: 1, playback: 1, recoveryRate: 0.5});

    advance(100);
    fire(video, "loadstart");
    advance(100);
    fire(video, "play");
    advance(250);
    video.paused = false;
    fire(video, "playing");
    baseline = getPlaybackBaseline();
    expect(baseline.startup.successes).toBe(2);
    expect(baseline.failures).toMatchObject({count: 2, startup: 1, playback: 1, recoveryRate: 1});
    expect(baseline.recoveries).toEqual({count: 2, stalls: 0, failures: 2});

    fire(video, "error");
    fire(video, "error");
    expect(getPlaybackBaseline().failures).toMatchObject({count: 3, startup: 1, playback: 2});
    cleanup();
  });

  it("starts a new startup measurement after ended but not when resuming from pause", () => {
    const video = createVideo();
    const cleanup = observePlayback(video, "hpp");
    fire(video, "play");
    advance(400);
    video.paused = false;
    fire(video, "playing");

    fire(video, "pause");
    fire(video, "play");
    advance(500);
    fire(video, "playing");
    expect(getPlaybackBaseline().startup).toMatchObject({attempts: 1, successes: 1, totalMs: 400});

    fire(video, "ended");
    advance(50);
    fire(video, "play");
    advance(200);
    fire(video, "playing");
    const startup = getPlaybackBaseline().startup;
    expect(startup).toMatchObject({attempts: 2, successes: 2, totalMs: 600, averageMs: 300});
    expect(startup.p50Ms).toBe(300);
    cleanup();
  });

  it("computes cumulative averages and interpolated percentiles across attempts", () => {
    const video = createVideo();
    const cleanup = observePlayback(video, "vod");
    const durations = [100, 200, 400];
    for (const duration of durations) {
      fire(video, "play");
      advance(duration);
      video.paused = false;
      fire(video, "playing");
      fire(video, "ended");
    }
    const startup = getPlaybackBaseline().startup;
    expect(startup).toMatchObject({
      attempts: 3,
      successes: 3,
      totalMs: 700,
      averageMs: 233.3,
      minMs: 100,
      maxMs: 400,
      p50Ms: 200,
      p95Ms: 380,
    });
    cleanup();
  });

  it("observes a video that was already playing without inventing a startup sample", () => {
    const video = createVideo({paused: false, readyState: 4});
    const cleanup = observePlayback(video, "live");
    advance(100);
    fire(video, "waiting");
    advance(200);
    fire(video, "playing");
    const baseline = getPlaybackBaseline();
    expect(baseline.startup.attempts).toBe(0);
    expect(baseline.stalls).toMatchObject({count: 1, recovered: 1, totalMs: 200});
    cleanup();
  });
});

describe("aggregation, cleanup and reset", () => {
  it("aggregates all kinds independently and sums them at the top level", () => {
    const vod = createVideo();
    const hpp = createVideo();
    const live = createVideo();
    const cleanVod = observePlayback(vod, "vod");
    const cleanHpp = observePlayback(hpp, "hpp");
    const cleanLive = observePlayback(live, "live");

    for (const video of [vod, hpp, live]) {
      fire(video, "play");
      advance(100);
      video.paused = false;
      fire(video, "playing");
    }
    advance(100);
    fire(vod, "waiting");
    advance(200);
    fire(vod, "playing");
    fire(hpp, "error");

    const baseline = getPlaybackBaseline();
    expect(baseline.byKind.vod.startup.attempts).toBe(1);
    expect(baseline.byKind.hpp.startup.attempts).toBe(1);
    expect(baseline.byKind.live.startup.attempts).toBe(1);
    expect(baseline.startup.attempts).toBe(3);
    expect(baseline.startup.successes).toBe(3);
    expect(baseline.failures).toMatchObject({count: 1, startup: 0, playback: 1});
    expect(baseline.stalls.count).toBe(1);
    expect(baseline.recoveries.count).toBe(1);

    cleanVod();
    advance(100);
    fire(vod, "error");
    expect(getPlaybackBaseline().failures.count).toBe(1);
    cleanVod();
    cleanHpp();
    cleanLive();
  });

  it("cleans up idempotently, removes listeners and finalizes an active stall", () => {
    const video = createVideo();
    const cleanup = observePlayback(video, "vod");
    fire(video, "play");
    advance(100);
    video.paused = false;
    fire(video, "playing");
    advance(100);
    fire(video, "waiting");
    advance(250);
    cleanup();
    cleanup();

    let baseline = getPlaybackBaseline();
    expect(baseline.stalls).toMatchObject({count: 1, recovered: 0, unrecovered: 1, totalMs: 250});
    fire(video, "playing");
    fire(video, "error");
    expect(getPlaybackBaseline()).toEqual(baseline);
    baseline = getPlaybackBaseline();
    expect(baseline.failures.count).toBe(0);
  });

  it("clears accumulators on reset and measures only transitions after the reset", () => {
    const video = createVideo();
    const cleanup = observePlayback(video, "live");
    fire(video, "play");
    advance(100);
    video.paused = false;
    fire(video, "playing");
    advance(100);
    fire(video, "waiting");
    advance(100);
    fire(video, "playing");
    expect(getPlaybackBaseline().startup.attempts).toBe(1);
    expect(getPlaybackBaseline().stalls.count).toBe(1);

    resetPlaybackBaseline();
    expect(getPlaybackBaseline().startup.attempts).toBe(0);
    expect(getPlaybackBaseline().stalls.count).toBe(0);

    advance(100);
    fire(video, "waiting");
    advance(150);
    fire(video, "playing");
    const baseline = getPlaybackBaseline();
    expect(baseline.startup.attempts).toBe(0);
    expect(baseline.stalls.count).toBe(1);
    expect(baseline.stalls.recovered).toBe(1);
    expect(baseline.stalls.totalMs).toBe(150);
    expect(baseline.recoveries.count).toBe(1);
    cleanup();
  });

  it("does not carry a startup sample across reset", () => {
    const video = createVideo();
    const cleanup = observePlayback(video, "vod");
    fire(video, "play");
    advance(100);
    resetPlaybackBaseline();
    advance(100);
    video.paused = false;
    fire(video, "playing");
    expect(getPlaybackBaseline().startup.attempts).toBe(0);

    fire(video, "ended");
    fire(video, "play");
    advance(300);
    fire(video, "playing");
    expect(getPlaybackBaseline().startup).toMatchObject({attempts: 1, successes: 1, totalMs: 300});
    cleanup();
  });

  it("drops an in-flight stall and its later recovery across reset", () => {
    const video = createVideo();
    const cleanup = observePlayback(video, "hpp");
    fire(video, "play");
    advance(100);
    video.paused = false;
    fire(video, "playing");
    fire(video, "waiting");
    expect(getPlaybackBaseline().stalls.count).toBe(1);

    resetPlaybackBaseline();
    advance(200);
    fire(video, "playing");
    const baseline = getPlaybackBaseline();
    expect(baseline.stalls).toMatchObject({count: 0, recovered: 0, durationSamples: 0, totalMs: 0});
    expect(baseline.recoveries.count).toBe(0);
    cleanup();
  });
});
