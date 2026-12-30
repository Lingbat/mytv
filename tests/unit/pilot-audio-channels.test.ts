import { afterEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error Isolated browser pilot module is intentionally outside the TS source build.
import { createAudioChannels } from "../../scripts/direct-pilot/audio-channels.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHarness(options: {
  enabledChannels?: string[];
  getPreferences?: () => unknown;
  play?: any;
  stop?: any;
  seek?: any;
} = {}) {
  const player = {
    play: vi.fn(options.play || (async (_itemId: string) => {})),
    stop: vi.fn(options.stop || (async () => {})),
    seek: vi.fn(options.seek || ((_seconds: number) => {})),
  };
  const element = {
    currentTime: 0,
    duration: 0,
    paused: true,
    play: vi.fn(async () => { element.paused = false; }),
    pause: vi.fn(() => { element.paused = true; }),
  };
  const channels = createAudioChannels({
    player,
    element,
    enabledChannels: options.enabledChannels ?? ["music", "radio"],
    ...(options.getPreferences ? { getPreferences: options.getPreferences } : {}),
  });
  return { channels, player, element };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("pilot audio channels catalog", () => {
  it("normalizes the controlled mixed music and radio catalog with safe public metadata", () => {
    const { channels } = makeHarness();
    const snapshot = channels.snapshot();
    expect(snapshot).toMatchObject({
      status: "idle",
      current: null,
      index: -1,
      canSeek: false,
      paused: false,
      currentTime: 0,
      duration: null,
    });
    expect(snapshot.queue.map((item: any) => item.id)).toEqual([
      "music-1",
      "music-2",
      "radio-1",
      "radio-2",
    ]);
    expect(snapshot.queue.map((item: any) => item.type)).toEqual([
      "music",
      "music",
      "radio",
      "radio",
    ]);
    expect(snapshot.queue[0]).toMatchObject({
      sourceId: "pilot",
      sourceItemId: "music-1",
      isLive: false,
      capabilities: { seekable: true, hasAlternativeStreams: false },
      streams: [{ id: "auto", protocol: "progressive", hls: false }],
    });
    expect(snapshot.queue[2]).toMatchObject({
      sourceId: "pilot",
      sourceItemId: "radio-1",
      isLive: true,
      capabilities: { seekable: false },
    });
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("http://");
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("token");
  });

  it("rejects unknown and out-of-scope ids without touching playback or network", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { channels, player } = makeHarness();
    for (const itemId of ["live-1", "vod-1", "audio", "music-3", "https://example.test/a.wav", ""]) {
      await expect(channels.play(itemId)).rejects.toMatchObject({ code: "invalid_item" });
    }
    expect(player.play).not.toHaveBeenCalled();
    expect(player.stop).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(channels.snapshot()).toMatchObject({ status: "idle", current: null, index: -1 });
  });

  it("keeps music and radio disabled when enabledChannels is omitted", async () => {
    const player = {
      play: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      seek: vi.fn(),
    };
    const element = {
      currentTime: 0,
      duration: 0,
      paused: true,
      play: vi.fn(async () => {}),
      pause: vi.fn(),
    };
    const channels = createAudioChannels({ player, element });

    for (const itemId of ["music-1", "music-2", "radio-1", "radio-2"]) {
      await expect(channels.play(itemId)).rejects.toMatchObject({ code: "channel_disabled" });
    }
    await expect(channels.next()).rejects.toMatchObject({ code: "channel_disabled" });
    await expect(channels.resume()).rejects.toMatchObject({ code: "channel_disabled" });
    expect(player.play).not.toHaveBeenCalled();
    expect(player.stop).not.toHaveBeenCalled();
    expect(channels.snapshot()).toMatchObject({ status: "idle", current: null, index: -1 });
  });

  it("validates the injected player and media element", () => {
    expect(() => (createAudioChannels as any)()).toThrow(expect.objectContaining({ code: "invalid_options" }));
    expect(() => (createAudioChannels as any)({ player: {}, element: {} }))
      .toThrow(expect.objectContaining({ code: "invalid_options" }));
  });

  it("returns detached snapshot copies", async () => {
    const { channels, element } = makeHarness();
    await channels.play("music-1");
    element.duration = 12;
    element.currentTime = 3;
    const first = channels.snapshot();
    first.current.title = "changed";
    first.queue[0].streams[0].id = "changed";
    const second = channels.snapshot();
    expect(second.current.title).not.toBe("changed");
    expect(second.queue[0].streams[0].id).toBe("auto");
  });
});

describe("pilot audio channel controls", () => {
  it("plays and switches through a mixed queue without stopping the shared player first", async () => {
    const { channels, player } = makeHarness();
    const first = await channels.play("music-1");
    expect(first).toMatchObject({
      status: "playing",
      index: 0,
      current: { id: "music-1" },
      canSeek: true,
    });
    expect(player.play).toHaveBeenLastCalledWith("music-1");

    expect((await channels.next()).current.id).toBe("music-2");
    expect((await channels.next()).current.id).toBe("radio-1");
    expect((await channels.next()).current.id).toBe("radio-2");
    expect((await channels.next()).current.id).toBe("music-1");
    expect(player.play.mock.calls.map(call => call[0])).toEqual([
      "music-1",
      "music-2",
      "radio-1",
      "radio-2",
      "music-1",
    ]);
    expect(player.stop).not.toHaveBeenCalled();

    const direct = await channels.play("radio-2");
    expect(direct).toMatchObject({ status: "playing", index: 3, current: { id: "radio-2" } });
  });

  it("respects user pause and resumes the same media without re-resolving", async () => {
    const { channels, player, element } = makeHarness();
    await channels.play("radio-1");
    const paused = await channels.pause();
    expect(paused).toMatchObject({
      status: "paused",
      paused: true,
      userPaused: true,
      current: { id: "radio-1" },
      index: 2,
    });
    expect(element.pause).toHaveBeenCalledTimes(1);
    expect(player.stop).not.toHaveBeenCalled();

    const resumed = await channels.resume();
    expect(resumed).toMatchObject({ status: "playing", paused: false, current: { id: "radio-1" } });
    expect(element.play).toHaveBeenCalledTimes(1);
    expect(player.play).toHaveBeenCalledTimes(1);

    await channels.pause();
    const switched = await channels.next();
    expect(switched).toMatchObject({ status: "playing", index: 3, current: { id: "radio-2" } });
    expect(switched.paused).toBe(false);
  });

  it("keeps an explicit pause when an in-flight play resolves later", async () => {
    const opening = deferred();
    const { channels, element } = makeHarness({ play: () => opening.promise });
    const starting = channels.play("music-1");
    expect(channels.snapshot().status).toBe("buffering");
    await channels.pause();
    expect(channels.snapshot().status).toBe("paused");
    opening.resolve();
    await starting;
    expect(channels.snapshot()).toMatchObject({ status: "paused", userPaused: true });
    expect(element.pause).toHaveBeenCalledTimes(2);
  });

  it("stops through the shared player and ignores a late play completion", async () => {
    const opening = deferred();
    const { channels, player } = makeHarness({ play: () => opening.promise });
    const starting = channels.play("music-1");
    const stopped = await channels.stop();
    expect(stopped.status).toBe("idle");
    expect(player.stop).toHaveBeenCalledTimes(1);
    opening.resolve();
    await starting;
    expect(channels.snapshot()).toMatchObject({ status: "idle", current: { id: "music-1" } });
  });

  it("allows seeking only seekable pilot music and never sends radio or invalid positions", async () => {
    const { channels, player, element } = makeHarness();
    await channels.play("music-1");
    element.duration = 12;
    expect(channels.seek(4.5)).toBe(true);
    expect(player.seek).toHaveBeenLastCalledWith(4.5);
    expect(channels.snapshot()).toMatchObject({ currentTime: 4.5, duration: 12, canSeek: true });
    expect(channels.seek(30)).toBe(true);
    expect(player.seek).toHaveBeenLastCalledWith(12);
    const calls = player.seek.mock.calls.length;
    expect(channels.seek(-1)).toBe(false);
    expect(channels.seek(Number.NaN)).toBe(false);
    expect(player.seek).toHaveBeenCalledTimes(calls);

    await channels.play("radio-1");
    const radioCalls = player.seek.mock.calls.length;
    expect(channels.seek(2)).toBe(false);
    expect(player.seek).toHaveBeenCalledTimes(radioCalls);
    expect(channels.snapshot()).toMatchObject({
      currentTime: 0,
      duration: null,
      canSeek: false,
      seekable: false,
    });
  });

  it("keeps the current item on next switch errors without retries or fallback", async () => {
    const failure = Object.assign(new Error("direct unavailable"), { code: "source_unavailable" });
    let failNext = false;
    const { channels, player, element } = makeHarness({
      getPreferences: () => ({ playbackFailureBehavior: "next" }),
      play: (itemId: string) => {
        if (failNext && itemId === "radio-1") return Promise.reject(failure);
        return Promise.resolve();
      },
    });
    await channels.play("music-1");
    await channels.next();
    failNext = true;
    await expect(channels.next()).rejects.toBe(failure);
    expect(channels.snapshot()).toMatchObject({
      status: "error",
      index: 2,
      current: { id: "radio-1" },
      errorCode: "source_unavailable",
      error: { code: "source_unavailable" },
    });
    expect(player.play.mock.calls.map(call => call[0])).toEqual(["music-1", "music-2", "radio-1"]);
    expect(player.stop).not.toHaveBeenCalled();
    expect(element.play).not.toHaveBeenCalled();

    const blockedResume = await channels.resume();
    expect(blockedResume.status).toBe("error");
    expect(player.play).toHaveBeenCalledTimes(3);

    failNext = false;
    const explicitNext = await channels.next();
    expect(explicitNext).toMatchObject({
      status: "playing",
      index: 3,
      current: { id: "radio-2" },
    });
    expect(explicitNext.errorCode).toBeUndefined();
  });

  it("does not allow an older play completion to overwrite a newer channel", async () => {
    const first = deferred();
    const second = deferred();
    const { channels } = makeHarness({
      play: (itemId: string) => itemId === "music-1" ? first.promise : second.promise,
    });
    const older = channels.play("music-1");
    const newer = channels.play("radio-1");
    second.resolve();
    await newer;
    first.resolve();
    await older;
    expect(channels.snapshot()).toMatchObject({
      status: "playing",
      index: 2,
      current: { id: "radio-1" },
    });
  });

  it("normalizes optional music preferences without changing controlled playback or prefetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { channels, player } = makeHarness({
      getPreferences: () => ({
        defaultQuality: "high",
        missingQualityBehavior: "skip",
        playbackFailureBehavior: "switchSource",
        token: "discard",
      }),
    });
    await channels.play("music-1");
    const snapshot = channels.snapshot();
    expect(snapshot.preferences).toEqual({
      defaultQuality: "high",
      missingQualityBehavior: "skip",
      playbackFailureBehavior: "switchSource",
      caseSensitiveSearch: false,
    });
    expect(JSON.stringify(snapshot)).not.toContain("discard");
    expect(snapshot.streamId).toBe("auto");
    expect(player.play).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
