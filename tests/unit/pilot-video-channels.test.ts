import { afterEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error Isolated browser pilot module is intentionally outside the TS source build.
import { createVideoChannels } from "../../scripts/direct-pilot/video-channels.js";

type Listener = (...args: any[]) => void;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeMediaElement {
  currentTime = 0;
  duration = 0;
  paused = true;
  hidden = false;
  private readonly listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string): void {
    for (const listener of Array.from(this.listeners.get(type) || [])) listener();
  }
}

function makeHarness(options: {
  enabledChannels?: string[];
  play?: any;
  stop?: any;
  seek?: any;
} = {}) {
  const player = {
    play: vi.fn(options.play || (async (_itemId: string) => {})),
    stop: vi.fn(options.stop || (async () => {})),
    seek: vi.fn(options.seek || ((_seconds: number) => {})),
  };
  const element = new FakeMediaElement();
  const channels = createVideoChannels({
    player,
    element,
    enabledChannels: options.enabledChannels ?? ["live", "vod"],
  });
  return { channels, player, element };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("pilot video channels catalog", () => {
  it("normalizes live channels and the normal MacCMS synthetic directory", () => {
    const { channels } = makeHarness();
    const snapshot = channels.snapshot();
    expect(snapshot).toMatchObject({
      providerId: "pilot",
      providerRevision: "r1",
      scope: "general",
      status: "idle",
      current: null,
      index: -1,
      kind: null,
      canSeek: false,
      seekable: false,
      ended: false,
      currentTime: 0,
      duration: null,
      next: null,
      prefetch: false,
    });
    expect(snapshot.queue.map((item: any) => item.id)).toEqual([
      "live-1",
      "live-2",
      "vod-1",
      "vod-2",
    ]);
    expect(snapshot.queue.map((item: any) => item.type)).toEqual([
      "live",
      "live",
      "vod",
      "vod",
    ]);
    expect(snapshot.queue[0]).toMatchObject({
      sourceId: "live",
      sourceItemId: "live-1",
      isLive: true,
      engine: "mse",
      format: "hls",
      directory: { id: "pilot-live", kind: "live" },
      episode: null,
      capabilities: { seekable: false },
    });
    expect(snapshot.queue[2]).toMatchObject({
      sourceId: "pv",
      sourceItemId: "vod-1",
      isLive: false,
      engine: "mse",
      format: "hls",
      directoryId: "src:vod:pv:pv-1",
      directory: {
        kind: "maccms",
        sourceId: "pv",
        name: "MacCMS 点播试点",
        type: "国产剧",
        year: "2026",
        episodeCount: 2,
      },
      episode: {
        episodeId: "vod-1",
        episodeNumber: 1,
        index: 0,
        label: "第 1 集",
        itemId: "vod-1",
      },
      capabilities: { seekable: true },
    });
    expect(snapshot.queue[3].episode).toMatchObject({
      episodeId: "vod-2",
      episodeNumber: 2,
      index: 1,
      label: "第 2 集",
      itemId: "vod-2",
    });
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("http://");
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("token");
  });

  it("rejects unknown, legacy, URL and private ids before touching playback or network", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { channels, player } = makeHarness();
    for (const itemId of ["audio", "video", "live-3", "vod-3", "https://example.test/vod-1.m3u8", ""]) {
      await expect(channels.play(itemId)).rejects.toMatchObject({ code: "invalid_item" });
    }
    for (const itemId of ["private-1", "vod-1:private", "private:vod-1", "adult-1", "隐私视频"]) {
      await expect(channels.play(itemId)).rejects.toMatchObject({ code: "private_rejected" });
    }
    await expect(channels.play("vod-1", { scope: "private" }))
      .rejects.toMatchObject({ code: "private_rejected" });
    expect(player.play).not.toHaveBeenCalled();
    expect(player.stop).not.toHaveBeenCalled();
    expect(player.seek).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(channels.snapshot()).toMatchObject({ status: "idle", current: null, index: -1 });
  });

  it("keeps live and vod disabled when enabledChannels is omitted", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const player = {
      play: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      seek: vi.fn(),
    };
    const element = new FakeMediaElement();
    const channels = createVideoChannels({ player, element });

    for (const itemId of ["live-1", "live-2", "vod-1", "vod-2"]) {
      await expect(channels.play(itemId)).rejects.toMatchObject({ code: "channel_disabled" });
    }
    expect(player.play).not.toHaveBeenCalled();
    expect(player.stop).not.toHaveBeenCalled();
    expect(player.seek).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(channels.snapshot()).toMatchObject({ status: "idle", current: null, index: -1, prefetch: false });
  });

  it("validates the injected player and media element", () => {
    expect(() => (createVideoChannels as any)()).toThrow(expect.objectContaining({ code: "invalid_options" }));
    expect(() => (createVideoChannels as any)({ player: {}, element: {} }))
      .toThrow(expect.objectContaining({ code: "invalid_options" }));
    expect(() => (createVideoChannels as any)({
      player: { play() {}, stop() {}, seek() {} },
      element: null,
    })).toThrow(expect.objectContaining({ code: "invalid_options" }));
  });

  it("returns detached snapshot copies", async () => {
    const { channels } = makeHarness();
    await channels.play("vod-1");
    const first = channels.snapshot();
    first.current.title = "changed";
    first.queue[2].directory.name = "changed";
    const second = channels.snapshot();
    expect(second.current.title).not.toBe("changed");
    expect(second.queue[2].directory.name).toBe("MacCMS 点播试点");
  });
});

describe("pilot video live controls and rapid switching", () => {
  it("plays live without seeking and exposes async play/seek/stop promises", async () => {
    const { channels, player } = makeHarness();
    const playing = channels.play("live-1");
    expect(playing).toBeInstanceOf(Promise);
    expect(await playing).toMatchObject({
      status: "playing",
      index: 0,
      current: { id: "live-1", type: "live", isLive: true },
      canSeek: false,
      currentTime: 0,
      duration: null,
      prefetch: false,
    });
    expect(player.play).toHaveBeenLastCalledWith("live-1");

    const seeking = channels.seek(2);
    expect(seeking).toBeInstanceOf(Promise);
    await expect(seeking).rejects.toMatchObject({ code: "not_seekable" });
    expect(player.seek).not.toHaveBeenCalled();

    const stopping = channels.stop();
    expect(stopping).toBeInstanceOf(Promise);
    expect(await stopping).toMatchObject({ status: "idle", current: { id: "live-1" } });
    expect(player.stop).toHaveBeenCalledTimes(1);
  });

  it("lets a newer rapid switch intent win and ignores late older completions", async () => {
    const first = deferred();
    const second = deferred();
    const { channels, player } = makeHarness({
      play: (itemId: string) => itemId === "live-1" ? first.promise : second.promise,
    });
    const older = channels.play("live-1");
    expect(channels.snapshot()).toMatchObject({
      status: "buffering",
      current: { id: "live-1" },
    });
    const newer = channels.play("live-2");
    expect(channels.snapshot()).toMatchObject({
      status: "buffering",
      current: { id: "live-2" },
    });

    first.resolve();
    await older;
    expect(channels.snapshot()).toMatchObject({
      status: "buffering",
      current: { id: "live-2" },
    });

    second.resolve();
    await newer;
    expect(channels.snapshot()).toMatchObject({
      status: "playing",
      index: 1,
      current: { id: "live-2" },
    });
    expect(player.play.mock.calls.map(call => call[0])).toEqual(["live-1", "live-2"]);
  });

  it("keeps the newest intent state when an older pending play rejects", async () => {
    const first = deferred();
    const second = deferred();
    const staleError = Object.assign(new Error("superseded"), { code: "cancelled" });
    const { channels } = makeHarness({
      play: (itemId: string) => itemId === "live-1" ? first.promise : second.promise,
    });
    const older = channels.play("live-1");
    const newer = channels.play("live-2");
    first.reject(staleError);
    await expect(older).rejects.toBe(staleError);
    expect(channels.snapshot()).toMatchObject({
      status: "buffering",
      current: { id: "live-2" },
    });
    second.resolve();
    await newer;
    expect(channels.snapshot()).toMatchObject({
      status: "playing",
      current: { id: "live-2" },
    });
  });
});

describe("pilot video MacCMS episodes, seek and progress restore", () => {
  it("selects episodes, previews next metadata only, and restores per-episode progress", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { channels, player, element } = makeHarness();

    await channels.play("vod-1");
    element.duration = 60;
    element.currentTime = 12;
    element.dispatch("timeupdate");
    expect(channels.snapshot()).toMatchObject({
      status: "playing",
      current: { id: "vod-1" },
      currentTime: 12,
      duration: 60,
      canSeek: true,
    });

    const callsBeforePreview = {
      play: player.play.mock.calls.length,
      stop: player.stop.mock.calls.length,
      seek: player.seek.mock.calls.length,
    };
    const next = channels.previewNext();
    expect(next).toMatchObject({
      id: "vod-2",
      type: "vod",
      sourceId: "pv",
      directory: { id: "src:vod:pv:pv-1", kind: "maccms", episodeCount: 2 },
      episode: { episodeId: "vod-2", episodeNumber: 2, index: 1, label: "第 2 集" },
    });
    expect(next).not.toHaveProperty("url");
    expect(player.play).toHaveBeenCalledTimes(callsBeforePreview.play);
    expect(player.stop).toHaveBeenCalledTimes(callsBeforePreview.stop);
    expect(player.seek).toHaveBeenCalledTimes(callsBeforePreview.seek);
    expect(fetchMock).not.toHaveBeenCalled();

    next.directory.name = "changed";
    expect(channels.previewNext().directory.name).toBe("MacCMS 点播试点");

    await channels.play("live-1");
    element.duration = 0;
    element.currentTime = 0;
    expect(channels.previewNext()).toBeNull();
    await channels.play("vod-1");
    expect(player.seek).toHaveBeenLastCalledWith(12);
    expect(channels.snapshot()).toMatchObject({
      status: "playing",
      current: { id: "vod-1" },
      currentTime: 12,
    });

    await channels.play("vod-2");
    expect(player.play).toHaveBeenLastCalledWith("vod-2");
    expect(channels.snapshot()).toMatchObject({
      status: "playing",
      index: 3,
      current: { id: "vod-2" },
      duration: null,
    });
    expect(channels.previewNext()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("seeks asynchronously only for playing VOD and clamps to duration", async () => {
    const { channels, player, element } = makeHarness();
    await expect(channels.seek(1)).rejects.toMatchObject({ code: "not_seekable" });
    await channels.play("vod-1");
    element.duration = 30;
    const seeking = channels.seek(9.5);
    expect(seeking).toBeInstanceOf(Promise);
    expect(await seeking).toMatchObject({
      status: "playing",
      currentTime: 9.5,
      duration: 30,
      canSeek: true,
    });
    expect(player.seek).toHaveBeenLastCalledWith(9.5);

    await channels.seek(99);
    expect(player.seek).toHaveBeenLastCalledWith(30);
    expect(channels.snapshot().currentTime).toBe(30);

    const calls = player.seek.mock.calls.length;
    await expect(channels.seek(-1)).rejects.toMatchObject({ code: "invalid_seek" });
    await expect(channels.seek(Number.NaN)).rejects.toMatchObject({ code: "invalid_seek" });
    expect(player.seek).toHaveBeenCalledTimes(calls);

    await channels.play("live-1");
    await expect(channels.seek(2)).rejects.toMatchObject({ code: "not_seekable" });
    await channels.stop();
    await expect(channels.seek(2)).rejects.toMatchObject({ code: "not_seekable" });
  });

  it("marks natural completion and does not resume a completed episode at its end", async () => {
    const { channels, player, element } = makeHarness();
    await channels.play("vod-1");
    element.duration = 20;
    element.currentTime = 20;
    element.dispatch("ended");
    expect(channels.snapshot()).toMatchObject({
      status: "idle",
      ended: true,
      current: { id: "vod-1" },
    });

    await channels.play("vod-1");
    expect(player.seek).not.toHaveBeenCalled();
    expect(channels.snapshot()).toMatchObject({
      status: "playing",
      ended: false,
      currentTime: 0,
    });
  });

  it("keeps an explicit seek position when switching before the media element updates", async () => {
    const { channels, player, element } = makeHarness();
    await channels.play("vod-1");
    element.duration = 30;
    await channels.seek(11);
    expect(element.currentTime).toBe(0);
    await channels.play("live-1");
    element.currentTime = 0;
    await channels.play("vod-1");
    expect(player.seek).toHaveBeenLastCalledWith(11);
    expect(channels.snapshot().currentTime).toBe(11);
  });

  it("captures progress when stopped and restores it on the next play of that episode", async () => {
    const { channels, player, element } = makeHarness();
    await channels.play("vod-2");
    element.duration = 40;
    element.currentTime = 7.5;
    element.dispatch("timeupdate");
    await channels.stop();
    expect(channels.snapshot()).toMatchObject({ status: "idle", current: { id: "vod-2" } });

    element.currentTime = 0;
    await channels.play("vod-2");
    expect(player.seek).toHaveBeenLastCalledWith(7.5);
    expect(channels.snapshot()).toMatchObject({
      status: "playing",
      current: { id: "vod-2" },
      currentTime: 7.5,
      duration: 40,
    });
  });
});

describe("pilot video hidden prefetch boundary and instance isolation", () => {
  it("never prefetches or requests the next episode while hidden", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("document", { visibilityState: "hidden" });
    const { channels, player, element } = makeHarness();
    element.hidden = true;
    await channels.play("vod-1");
    const next = channels.previewNext();
    expect(next).toMatchObject({ id: "vod-2" });
    element.duration = 20;
    element.currentTime = 20;
    element.dispatch("ended");
    expect(channels.snapshot()).toMatchObject({
      hidden: true,
      prefetch: false,
      status: "idle",
      ended: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(player.play.mock.calls.map(call => call[0])).toEqual(["vod-1"]);
    expect(player.stop).not.toHaveBeenCalled();
  });

  it("keeps single-surface instances independent for upper-layer multi-screen quotas", async () => {
    const first = makeHarness();
    const second = makeHarness();
    await first.channels.play("live-1");
    await second.channels.play("vod-1");
    expect(first.channels.snapshot().current.id).toBe("live-1");
    expect(second.channels.snapshot().current.id).toBe("vod-1");
    expect(first.channels.snapshot().status).toBe("playing");
    expect(second.channels.snapshot().status).toBe("playing");
  });

  it("records sanitized player failures without retries or proxy fallback", async () => {
    const failure = Object.assign(new Error("https://secret.example/token=abc unavailable"), {
      code: "source_unavailable",
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { channels, player } = makeHarness({
      play: () => Promise.reject(failure),
    });
    await expect(channels.play("vod-1")).rejects.toBe(failure);
    expect(channels.snapshot()).toMatchObject({
      status: "error",
      current: { id: "vod-1" },
      errorCode: "source_unavailable",
      error: {
        code: "source_unavailable",
        message: "直连试点视频播放失败",
      },
    });
    expect(JSON.stringify(channels.snapshot())).not.toContain("secret.example");
    expect(player.play).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
