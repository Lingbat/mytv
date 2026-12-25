import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const { createAudioSession, normalizeAudioItem }: any = await import(
  pathToFileURL(resolve("public/assets/audio-session.js")).href
);

class FakeAudio extends EventTarget {
  src = "";
  volume = 1;
  muted = false;
  paused = true;
  error: any = null;
  play = vi.fn(async () => {
    this.paused = false;
  });
  pause = vi.fn(() => {
    this.paused = true;
  });
  load = vi.fn();
  removeAttribute = vi.fn((name: string) => {
    if (name === "src") this.src = "";
  });
  canPlayType = vi.fn((_type: string) => "maybe");

  fire(type: string, extra: Record<string, unknown> = {}) {
    const event = new Event(type);
    Object.assign(event, extra);
    this.dispatchEvent(event);
  }
}

class FakeHls {
  static instances: FakeHls[] = [];
  static Events = { ERROR: "hlsError" };
  static supported = true;
  static isSupported = vi.fn(() => FakeHls.supported);

  config: any;
  listeners = new Map<string, Set<(...args: any[]) => void>>();
  loadSource = vi.fn();
  attachMedia = vi.fn();
  destroy = vi.fn();
  destroyed = false;

  constructor(config: any) {
    this.config = config;
    FakeHls.instances.push(this);
  }

  on(event: string, handler: (...args: any[]) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(handler);
  }

  off(event: string, handler: (...args: any[]) => void) {
    this.listeners.get(event)?.delete(handler);
  }

  emitError(data: any) {
    for (const handler of this.listeners.get(FakeHls.Events.ERROR) || []) {
      handler(FakeHls.Events.ERROR, data);
    }
  }

  destroyImpl() {}
}

function radio(overrides: Record<string, any> = {}) {
  return {
    id: "rst_1",
    type: "radio",
    title: "城市交通广播",
    sourceId: "builtin:test",
    sourceItemId: "traffic",
    isLive: true,
    capabilities: {
      seekable: false,
      hasLyrics: false,
      hasQualityOptions: false,
      hasAlternativeStreams: true,
    },
    artwork: "",
    artist: "",
    album: "",
    duration: null,
    streams: [
      { id: "str_1", codec: "mp3", bitrateKbps: 128, protocol: "progressive", hls: false },
      { id: "str_2", codec: "aac", bitrateKbps: 64, protocol: "hls", hls: true },
    ],
    ...overrides,
  };
}

function deferred<T = any>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

function createHarness(overrides: Record<string, any> = {}) {
  FakeHls.instances = [];
  FakeHls.supported = true;
  const audio = new FakeAudio();
  const mediaSession = { metadata: null as any };
  const resolveStream = vi.fn(async (item: any, context: any) => ({
    url: `/p/${item.id}-${context.streamId}-secret-token`,
    leaseId: `lease-${item.id}-${context.streamId}`,
    kind: context.streamId === "str_2" ? "hls" : "progressive",
    expiresAt: 123456,
    lineIndex: 0,
    lineCount: item.streams.length,
    streamId: context.streamId,
  }));
  const releaseLease = vi.fn(async () => {});
  const onPlaybackStarted = vi.fn();
  const onBeforePlay = vi.fn(async () => {});
  const createAudio = vi.fn(() => audio);
  const getHls = vi.fn(() => FakeHls as any);
  const session = createAudioSession({
    resolveStream,
    releaseLease,
    onPlaybackStarted,
    onBeforePlay,
    createAudio,
    getHls,
    mediaSession,
    pauseReleaseMs: 30000,
    ...overrides,
  });
  return {
    session,
    audio,
    mediaSession,
    resolveStream,
    releaseLease,
    onPlaybackStarted,
    onBeforePlay,
    createAudio,
    getHls,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("normalizeAudioItem", () => {
  it("returns bounded public metadata without URLs, tokens, or headers", () => {
    const normalized = normalizeAudioItem({
      id: "  rst_1 ",
      type: "radio",
      title: " 城市交通广播 ",
      sourceId: "builtin:test",
      sourceItemId: "traffic",
      isLive: true,
      url: "/p/secret-play-url",
      token: "secret-token",
      headers: { Authorization: "Bearer secret" },
      capabilities: {
        seekable: false,
        hasLyrics: false,
        hasQualityOptions: false,
        hasAlternativeStreams: true,
        token: "capability-secret",
      },
      artwork: "/api/radio/art/1",
      artist: "  ",
      album: "",
      duration: null,
      streams: [
        {
          id: "str_1",
          codec: "mp3",
          bitrateKbps: 128,
          protocol: "progressive",
          hls: false,
          url: "https://upstream.example/secret.m3u8",
          token: "stream-secret",
          headers: { Cookie: "session=secret" },
        },
      ],
    });

    expect(normalized).toEqual({
      id: "rst_1",
      type: "radio",
      title: "城市交通广播",
      sourceId: "builtin:test",
      sourceItemId: "traffic",
      isLive: true,
      capabilities: {
        seekable: false,
        hasLyrics: false,
        hasQualityOptions: false,
        hasAlternativeStreams: true,
      },
      artwork: "/api/radio/art/1",
      artist: "",
      album: "",
      duration: null,
      streams: [
        { id: "str_1", codec: "mp3", bitrateKbps: 128, protocol: "progressive", hls: false },
      ],
    });
    const serialized = JSON.stringify(normalized);
    expect(serialized).not.toContain("secret-play-url");
    expect(serialized).not.toContain("secret-token");
    expect(serialized).not.toContain("upstream.example");
    expect(serialized).not.toContain("Authorization");
    expect(normalizeAudioItem(null)).toBeNull();
    expect(normalizeAudioItem({ title: "missing id" })).toBeNull();
  });
});

describe("createAudioSession", () => {
  it("plays successfully with one Audio, ordered pre-play, safe public state, and Media Session metadata", async () => {
    const harness = createHarness();
    const { session, audio, mediaSession, resolveStream, onBeforePlay, onPlaybackStarted, createAudio } = harness;
    const seen: any[] = [];
    const unsubscribe = session.subscribe((state: any) => seen.push(state));
    const item = radio();

    await session.playItem(item);

    expect(createAudio).toHaveBeenCalledTimes(1);
    expect(onBeforePlay.mock.invocationCallOrder[0]).toBeLessThan(resolveStream.mock.invocationCallOrder[0]);
    expect(onBeforePlay).toHaveBeenCalledWith(expect.objectContaining({ id: "rst_1" }));
    expect(resolveStream).toHaveBeenCalledWith(
      expect.objectContaining({ id: "rst_1" }),
      expect.objectContaining({ streamId: "str_1", leaseId: null, signal: expect.any(AbortSignal) }),
    );
    expect(audio.src).toContain("/p/rst_1-str_1-");
    expect(session.getState()).toMatchObject({
      status: "playing",
      index: 0,
      streamId: "str_1",
      lineIndex: 0,
      lineCount: 2,
    });
    expect(onPlaybackStarted).toHaveBeenCalledTimes(1);
    expect(onPlaybackStarted).toHaveBeenCalledWith("radio");
    expect(mediaSession.metadata).toMatchObject({ title: "城市交通广播", artist: "", album: "" });

    audio.fire("playing");
    await flush();
    expect(onPlaybackStarted).toHaveBeenCalledTimes(1);

    const snapshot = JSON.stringify(session.getState());
    const subscribed = JSON.stringify(seen);
    expect(snapshot).not.toContain("/p/");
    expect(snapshot).not.toContain("secret-token");
    expect(snapshot).not.toContain("upstream.example");
    expect(subscribed).not.toContain("/p/");
    expect(subscribed).not.toContain("secret-token");

    await session.playItem(radio({ id: "rst_2", title: "第二台" }));
    expect(createAudio).toHaveBeenCalledTimes(1);
    expect(mediaSession.metadata).toMatchObject({ title: "第二台" });
    unsubscribe();
  });

  it("releases the lease after pauseReleaseMs, clears the source, and re-resolves with null on resume", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const { session, audio, resolveStream, releaseLease } = harness;

    await session.playItem(radio());
    expect(resolveStream).toHaveBeenCalledTimes(1);
    expect(resolveStream.mock.calls[0][1].leaseId).toBeNull();

    await session.pause();
    expect(session.getState().status).toBe("paused");
    expect(releaseLease).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(29999);
    expect(releaseLease).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(releaseLease).toHaveBeenCalledWith("lease-rst_1-str_1", { keepalive: false });
    expect(audio.src).toBe("");
    expect(session.getState().status).toBe("paused");

    await session.play();
    expect(resolveStream).toHaveBeenCalledTimes(2);
    expect(resolveStream.mock.calls[1][1].leaseId).toBeNull();
    expect(session.getState().status).toBe("playing");
  });

  it("discards a stale response after a station switch and aborts the old request", async () => {
    const harness = createHarness();
    const first = deferred();
    const second = deferred();
    const signals: AbortSignal[] = [];
    harness.resolveStream.mockImplementation((_item: any, context: any) => {
      signals.push(context.signal);
      return signals.length === 1 ? first.promise : second.promise;
    });
    const { session, audio, releaseLease } = harness;
    const a = radio({ id: "rst_a", title: "A" });
    const b = radio({ id: "rst_b", title: "B" });

    const pA = session.playItem(a);
    await flush();
    const pB = session.playItem(b);
    await flush();
    expect(signals[0].aborted).toBe(true);

    second.resolve({
      url: "/p/b-secret",
      leaseId: "lease-b",
      kind: "progressive",
      expiresAt: 2,
      lineIndex: 0,
      lineCount: 2,
      streamId: "str_1",
    });
    await pB;
    expect(session.getState().current.id).toBe("rst_b");
    expect(audio.src).toBe("/p/b-secret");

    first.resolve({
      url: "/p/a-late-secret",
      leaseId: "lease-a",
      kind: "progressive",
      expiresAt: 1,
      lineIndex: 0,
      lineCount: 2,
      streamId: "str_1",
    });
    await pA;
    await flush();

    expect(session.getState().current.id).toBe("rst_b");
    expect(audio.src).toBe("/p/b-secret");
    expect(releaseLease).toHaveBeenCalledWith("lease-a", { keepalive: false });
    expect(JSON.stringify(session.getState())).not.toContain("secret");
  });

  it("reuses the old lease on switch and releases it when the Worker returns a new lease", async () => {
    const harness = createHarness();
    const { session, resolveStream, releaseLease } = harness;
    await session.playItem(radio({ id: "rst_a", title: "A" }));
    await session.playItem(radio({ id: "rst_b", title: "B" }));

    expect(resolveStream.mock.calls[1][1].leaseId).toBe("lease-rst_a-str_1");
    expect(releaseLease).toHaveBeenCalledWith("lease-rst_a-str_1", { keepalive: false });
    expect(session.getState().current.id).toBe("rst_b");

    await session.stop();
    expect(releaseLease).toHaveBeenCalledWith("lease-rst_b-str_1", { keepalive: false });
    expect(session.getState().status).toBe("idle");
  });

  it("retries at most twice and enters unsupported without retrying", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    harness.audio.play = vi.fn(async () => {
      throw new Error("network down");
    });
    const { session, resolveStream } = harness;

    await session.playItem(radio());
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 1 });
    expect(resolveStream).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(resolveStream).toHaveBeenCalledTimes(2);
    expect(resolveStream.mock.calls[1][1].leaseId).toBe("lease-rst_1-str_1");
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 2 });

    await vi.advanceTimersByTimeAsync(1000);
    expect(resolveStream).toHaveBeenCalledTimes(3);
    expect(session.getState().status).toBe("error");

    vi.useRealTimers();
    const unsupportedResolve = vi.fn(async () => ({
      url: "/p/unsupported-secret",
      leaseId: "lease-u",
      kind: "unknown",
      expiresAt: 1,
      lineIndex: 0,
      lineCount: 1,
      streamId: "str_1",
    }));
    const unsupportedHarness = createHarness({ resolveStream: unsupportedResolve });
    await unsupportedHarness.session.playItem(radio());
    expect(unsupportedHarness.session.getState().status).toBe("unsupported");
    expect(unsupportedResolve).toHaveBeenCalledTimes(1);
    expect(unsupportedHarness.audio.play).not.toHaveBeenCalled();
  });

  it("cancels a pending retry on pause", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    harness.audio.play = vi.fn(async () => {
      throw new Error("network down");
    });
    const { session, resolveStream } = harness;
    await session.playItem(radio());
    expect(session.getState().status).toBe("reconnecting");
    await session.pause();
    await vi.advanceTimersByTimeAsync(10000);
    expect(resolveStream).toHaveBeenCalledTimes(1);
    expect(session.getState().status).toBe("paused");
  });

  it("supports next/previous with queue switching and wraps", async () => {
    const harness = createHarness();
    const { session, resolveStream } = harness;
    const a = radio({ id: "rst_a", title: "A" });
    const b = radio({ id: "rst_b", title: "B" });
    const c = radio({ id: "rst_c", title: "C" });
    await session.setQueue([a, b, c], 0);
    await session.play();
    expect(session.getState().current.id).toBe("rst_a");

    await session.next();
    expect(session.getState().current.id).toBe("rst_b");
    expect(resolveStream.mock.calls[resolveStream.mock.calls.length - 1][1].leaseId).toBe("lease-rst_a-str_1");

    await session.previous();
    expect(session.getState().current.id).toBe("rst_a");

    await session.previous();
    expect(session.getState().current.id).toBe("rst_c");
  });

  it("suspends for video by pausing, clearing media, and releasing immediately", async () => {
    const harness = createHarness();
    const { session, audio, releaseLease, resolveStream } = harness;
    await session.playItem(radio());
    await session.suspendForVideo();

    expect(session.getState().status).toBe("paused");
    expect(releaseLease).toHaveBeenCalledWith("lease-rst_1-str_1", { keepalive: false });
    expect(audio.pause).toHaveBeenCalled();
    expect(audio.src).toBe("");

    await session.play();
    expect(resolveStream.mock.calls[resolveStream.mock.calls.length - 1][1].leaseId).toBeNull();
  });

  it("configures Hls with capLevelToPlayerSize false and falls back to native HLS", async () => {
    const hlsHarness = createHarness();
    await hlsHarness.session.playItem(radio(), { streamId: "str_2" });
    expect(FakeHls.instances).toHaveLength(1);
    expect(FakeHls.instances[0].config).toEqual({ capLevelToPlayerSize: false });
    expect(FakeHls.instances[0].loadSource).toHaveBeenCalledWith(
      expect.stringContaining("/p/rst_1-str_2-"),
    );
    expect(FakeHls.instances[0].attachMedia).toHaveBeenCalledWith(hlsHarness.audio);
    hlsHarness.session.destroy();

    const nativeHarness = createHarness({ getHls: () => null });
    nativeHarness.audio.canPlayType.mockReturnValue("maybe");
    await nativeHarness.session.playItem(radio(), { streamId: "str_2" });
    expect(nativeHarness.audio.src).toContain("/p/rst_1-str_2-");
    expect(nativeHarness.session.getState().status).toBe("playing");
  });

  it("destroy is idempotent, clears media and metadata, and releases the lease once", async () => {
    const harness = createHarness();
    const { session, audio, mediaSession, releaseLease } = harness;
    await session.playItem(radio(), { streamId: "str_2" });
    const hlsInstance = FakeHls.instances[0];

    const firstDestroy = session.destroy();
    const secondDestroy = session.destroy();
    expect(secondDestroy).toBe(firstDestroy);
    await Promise.all([firstDestroy, secondDestroy]);
    await session.destroy();

    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(releaseLease).toHaveBeenCalledWith("lease-rst_1-str_2", { keepalive: false });
    expect(hlsInstance.destroy).toHaveBeenCalledTimes(1);
    expect(audio.src).toBe("");
    expect(mediaSession.metadata).toBeNull();
    expect(session.getState()).toMatchObject({ status: "idle", current: null, queue: [], index: -1 });
  });
});
