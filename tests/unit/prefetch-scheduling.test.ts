import { describe, expect, it } from "vitest";
const {
  canSchedulePrefetch,
  forwardBufferedSeconds,
  nextEpisodePrefetchPolicy,
  PREFETCH_MAX_BYTES,
  PREFETCH_MAX_MILLIS,
  PREFETCH_MAX_SEGMENTS,
  PREFETCH_STABLE_MILLIS,
  PREFETCH_TARGET_SECONDS,
  selectPrefetchSegments,
  shouldPrefetchNext,
  PREFETCH_TRIGGER_SECONDS,
} = await import(new URL("../../public/assets/prefetch.js", import.meta.url).href);

function timeRanges(ranges: Array<[number, number]>) {
  return {
    length: ranges.length,
    start(index: number) {
      if (!ranges[index]) throw new RangeError("range index out of bounds");
      return ranges[index][0];
    },
    end(index: number) {
      if (!ranges[index]) throw new RangeError("range index out of bounds");
      return ranges[index][1];
    },
  };
}

describe("next-episode prefetch scheduling", () => {
  const healthy = {
    bufferAheadSeconds: PREFETCH_TARGET_SECONDS,
    stableForMs: PREFETCH_STABLE_MILLIS,
    visible: true,
    paused: false,
    seeking: false,
    waiting: false,
    saveData: false,
  };

  it("measures only the continuous buffered range containing current playback", () => {
    const ranges = timeRanges([[0, 12], [20, 40]]);
    expect(forwardBufferedSeconds(ranges, 3)).toBe(9);
    expect(forwardBufferedSeconds(ranges, 25)).toBe(15);
    expect(forwardBufferedSeconds(ranges, 15)).toBe(0);
    expect(forwardBufferedSeconds(ranges, 40)).toBe(0);
    expect(forwardBufferedSeconds(ranges, Number.NaN)).toBe(0);
  });

  it("requires ten seconds of buffer, eight seconds of stability, and a visible active player", () => {
    expect(canSchedulePrefetch(healthy)).toBe(true);
    for (const change of [
      { bufferAheadSeconds: 9.99 },
      { stableForMs: PREFETCH_STABLE_MILLIS - 1 },
      { visible: false },
      { paused: true },
      { seeking: true },
      { waiting: true },
      { saveData: true },
    ]) {
      expect(canSchedulePrefetch({ ...healthy, ...change })).toBe(false);
    }
    expect(canSchedulePrefetch({ ...healthy, bufferAheadSeconds: Number.NaN })).toBe(false);
  });

  it("lets smooth mode start sooner on a healthy connection with ten seconds of buffer", () => {
    const state = { ...healthy, stableForMs: 5000, connection: { effectiveType: "4g" } };
    expect(canSchedulePrefetch({ ...state, preloadMode: "balanced" })).toBe(false);
    expect(canSchedulePrefetch({ ...state, preloadMode: "smooth" })).toBe(true);
    expect(canSchedulePrefetch({ ...state, preloadMode: "smooth", bufferAheadSeconds: 9 })).toBe(false);
    expect(canSchedulePrefetch({ ...state, preloadMode: "smooth", live: true })).toBe(false);
  });

  it("throttles cellular and 3G, and blocks speculative work in data saver or 2G", () => {
    for (const connection of [{ effectiveType: "3g" }, { type: "cellular" }]) {
      expect(nextEpisodePrefetchPolicy({ preloadMode: "smooth", connection })).toEqual({
        enabled: true, stableMillis: PREFETCH_STABLE_MILLIS,
        maxSegments: 1, maxBytes: 2 * 1024 * 1024, maxMillis: 4000,
      });
    }
    for (const connection of [{ saveData: true }, { effectiveType: "2g" }, { effectiveType: "slow-2g" }]) {
      expect(canSchedulePrefetch({ ...healthy, preloadMode: "smooth", connection })).toBe(false);
    }
    expect(canSchedulePrefetch({ ...healthy, preloadMode: "save-data" })).toBe(false);
  });

  it("keeps the 30-second episode window and existing request limits", () => {
    expect(shouldPrefetchNext({
      episodeIndex: 0,
      episodeCount: 2,
      remaining: PREFETCH_TRIGGER_SECONDS,
      paused: false,
      stopAtEnd: false,
      saveData: false,
    })).toBe(true);
    expect(shouldPrefetchNext({
      episodeIndex: 0,
      episodeCount: 2,
      remaining: PREFETCH_TRIGGER_SECONDS + 1,
      paused: false,
      stopAtEnd: false,
      saveData: false,
    })).toBe(false);
    expect(PREFETCH_MAX_SEGMENTS).toBe(2);
    expect(PREFETCH_MAX_BYTES).toBe(6 * 1024 * 1024);
    expect(PREFETCH_MAX_MILLIS).toBe(8000);
  });

  it("stops on the segment that reaches about ten seconds and never exceeds two", () => {
    const segments = [
      { duration: 6 },
      { duration: 4 },
      { duration: 8 },
    ];
    expect(selectPrefetchSegments(segments)).toEqual(segments.slice(0, 2));
    expect(selectPrefetchSegments([{ duration: 12 }, ...segments])).toEqual([{ duration: 12 }]);
    expect(selectPrefetchSegments([{ duration: 3 }, { duration: 4 }, { duration: 8 }])).toHaveLength(2);
  });
});
