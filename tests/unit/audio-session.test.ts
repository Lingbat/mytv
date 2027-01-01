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
  currentTime = 0;
  duration = Number.NaN;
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

class FakeLifecycleTarget extends EventTarget {
  listenerCounts = new Map<string, number>();
  visibilityState = "visible";
  hidden = false;
  defaultView: any = null;

  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: any) {
    super.addEventListener(type, listener, options);
    if (listener) this.listenerCounts.set(type, (this.listenerCounts.get(type) || 0) + 1);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: any) {
    super.removeEventListener(type, listener, options);
    if (listener) this.listenerCounts.set(type, Math.max(0, (this.listenerCounts.get(type) || 0) - 1));
  }

  listenerCount(type: string) {
    return this.listenerCounts.get(type) || 0;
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

function music(overrides: Record<string, any> = {}) {
  return {
    id: "mu_1",
    type: "music",
    title: "夜曲",
    sourceId: "music:qishui",
    sourceItemId: "track-1",
    isLive: false,
    capabilities: {
      seekable: true,
      hasLyrics: false,
      hasQualityOptions: true,
      hasAlternativeStreams: false,
    },
    artwork: "",
    artist: "周杰伦",
    album: "十一月的萧邦",
    duration: 225,
    streams: [
      { id: "auto", codec: "", bitrateKbps: null, protocol: "progressive", hls: false },
      { id: "128k", codec: "mp3", bitrateKbps: 128, protocol: "progressive", hls: false },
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
  it("edits a mixed queue while loading and playing without changing the current grant", async () => {
    const harness = createHarness();
    const { session, audio, resolveStream, releaseLease } = harness;
    const opening = deferred();
    resolveStream.mockImplementationOnce(() => opening.promise);
    const track = music();
    const station = radio();
    const other = radio({ id: "rst_2" });

    expect(session.appendToQueue(track)).toBe(true);
    expect(session.appendToQueue(station)).toBe(true);
    expect(session.appendToQueue(station)).toBe(false);
    expect(session.getState()).toMatchObject({ status: "idle", index: 0, current: { id: track.id } });
    expect(resolveStream).not.toHaveBeenCalled();

    const playing = session.play();
    await flush();
    expect(session.getState()).toMatchObject({ status: "buffering", resolvingStream: true });
    expect(session.appendToQueue(other)).toBe(true);
    expect(session.moveQueueItemNext(other.id)).toBe(true);
    expect(session.removeQueueItem(track.id)).toBe(false);
    expect(session.removeQueueItem(station.id)).toBe(true);
    expect(session.getState().queue.map((item: any) => item.id)).toEqual([track.id, other.id]);

    opening.resolve({ url: "/p/test", kind: "progressive", leaseId: "lease-1" });
    await playing;
    expect(session.getState()).toMatchObject({ status: "playing", index: 0, current: { id: track.id } });
    expect(session.getState().resolvingStream).toBeUndefined();
    expect(resolveStream).toHaveBeenCalledTimes(1);
    expect(releaseLease).not.toHaveBeenCalled();
    expect(audio.play).toHaveBeenCalledTimes(1);

    await session.setQueue([station], 0);
    expect(session.removeQueueItem(station.id)).toBe(true);
    expect(session.getState()).toMatchObject({ status: "playing", queue: [], index: -1, current: { id: track.id } });
    expect(releaseLease).not.toHaveBeenCalled();
    await session.destroy();
  });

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

  it("retries at most twice on a single-stream station and enters error", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    harness.audio.play = vi.fn(async () => {
      throw new Error("network down");
    });
    const { session, resolveStream, releaseLease } = harness;
    const singleLine = radio({ streams: [radio().streams[0]] });

    await session.playItem(singleLine);
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 1 });
    expect(resolveStream).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(resolveStream).toHaveBeenCalledTimes(2);
    expect(resolveStream.mock.calls[1][1].leaseId).toBe("lease-rst_1-str_1");
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 2 });

    await vi.advanceTimersByTimeAsync(1000);
    expect(resolveStream).toHaveBeenCalledTimes(3);
    expect(session.getState().status).toBe("error");
    expect(releaseLease).toHaveBeenCalledWith("lease-rst_1-str_1", { keepalive: false });

    await vi.advanceTimersByTimeAsync(10000);
    expect(resolveStream).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("falls back from unknown or non-standard kinds instead of reporting unsupported", async () => {
    const unknownResolve = vi.fn(async () => ({
      url: "/p/unknown-kind-secret",
      leaseId: "lease-unknown",
      kind: "unknown",
      expiresAt: 1,
      lineIndex: 0,
      lineCount: 1,
      streamId: "str_1",
    }));
    const unknownHarness = createHarness({ resolveStream: unknownResolve });
    await unknownHarness.session.playItem(radio());
    expect(unknownHarness.session.getState().status).toBe("playing");
    expect(unknownResolve).toHaveBeenCalledTimes(1);
    expect(unknownHarness.audio.play).toHaveBeenCalled();
    expect(unknownHarness.audio.src).toContain("/p/unknown-kind-secret");

    const hlsAliasResolve = vi.fn(async () => ({
      url: "/p/hls-alias-secret",
      leaseId: "lease-hls-alias",
      kind: "unknown",
      mime: "application/vnd.apple.mpegurl; charset=utf-8",
      expiresAt: 1,
      lineIndex: 0,
      lineCount: 1,
      streamId: "str_1",
    }));
    const aliasHarness = createHarness({ resolveStream: hlsAliasResolve });
    await aliasHarness.session.playItem(radio());
    expect(aliasHarness.session.getState().status).toBe("playing");
    expect(FakeHls.instances).toHaveLength(1);
    expect(FakeHls.instances[0].loadSource).toHaveBeenCalledWith("/p/hls-alias-secret");
  });

  it("classifies a confirmed unsupported MIME as a codec error without retrying", async () => {
    const resolveStream = vi.fn(async () => ({
      url: "/p/unsupported-codec-secret",
      leaseId: "lease-codec",
      kind: "progressive",
      mime: "audio/x-ms-wma",
      codec: "wma",
      expiresAt: 1,
      lineIndex: 0,
      lineCount: 1,
      streamId: "auto",
    }));
    const harness = createHarness({ resolveStream });
    harness.audio.canPlayType.mockImplementation((mime: string) => mime === "audio/x-ms-wma" ? "" : "maybe");
    await harness.session.playItem(music());
    expect(harness.session.getState()).toMatchObject({
      status: "unsupported",
      errorCode: "unsupported_audio_codec",
    });
    expect(resolveStream).toHaveBeenCalledTimes(1);
    expect(harness.audio.play).not.toHaveBeenCalled();
    expect(harness.releaseLease).toHaveBeenCalledWith("lease-codec", { keepalive: false });
  });

  it("treats browser source errors for a playable MIME as source unavailability, not unsupported", async () => {
    vi.useFakeTimers();
    const resolveStream = vi.fn(async (_item: any, context: any) => ({
      url: "/p/playable-mp3-secret",
      leaseId: "lease-mp3",
      kind: "progressive",
      mime: "audio/mpeg",
      codec: "mp3",
      expiresAt: 10_000_000,
      lineIndex: 0,
      lineCount: 1,
      streamId: context.streamId || "auto",
    }));
    const harness = createHarness({ resolveStream });
    harness.audio.play = vi.fn(async () => {
      throw Object.assign(new Error("The element has no supported sources"), {
        name: "NotSupportedError",
        code: 4,
      });
    });
    await harness.session.playItem(music({
      streams: [{ id: "auto", codec: "", bitrateKbps: null, protocol: "progressive", hls: false }],
    }));
    expect(harness.session.getState().status).toBe("reconnecting");
    await vi.runAllTimersAsync();
    expect(harness.session.getState()).toMatchObject({
      status: "error",
      errorCode: "source_unavailable",
    });
    expect(harness.audio.canPlayType).toHaveBeenCalledWith("audio/mpeg");
    expect(harness.releaseLease).toHaveBeenCalledWith("lease-mp3", { keepalive: false });
  });

  it("retries HLS manifest errors but marks codec negotiation errors as unsupported", async () => {
    vi.useFakeTimers();
    const manifestHarness = createHarness();
    await manifestHarness.session.playItem(radio(), { streamId: "str_2" });
    FakeHls.instances[0].emitError({
      fatal: true,
      type: "networkError",
      details: "manifestParsingError",
      error: new Error("bad manifest"),
    });
    expect(manifestHarness.session.getState().status).toBe("reconnecting");
    manifestHarness.session.destroy();
    vi.useRealTimers();

    const codecHarness = createHarness();
    await codecHarness.session.playItem(radio(), { streamId: "str_2" });
    FakeHls.instances[0].emitError({
      fatal: true,
      type: "mediaError",
      details: "bufferAddCodecError",
      error: new Error("codec missing"),
    });
    expect(codecHarness.session.getState()).toMatchObject({
      status: "unsupported",
      errorCode: "unsupported_audio_codec",
    });
    codecHarness.session.destroy();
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

  it("recovers a fatal HLS error after resuming the same instance and ignores a replaced instance", async () => {
    vi.useFakeTimers();
    const { session, createAudio, resolveStream } = createHarness();
    await session.playItem(radio(), { streamId: "str_2" });
    const first = FakeHls.instances[0];
    const [lateError] = first.listeners.get(FakeHls.Events.ERROR)!;
    const fatalError = { fatal: true, type: "networkError", details: "fragLoadError" };

    await session.pause();
    await session.play();
    expect(FakeHls.instances).toEqual([first]);
    first.emitError(fatalError);
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(first.destroy).toHaveBeenCalledOnce();
    expect(FakeHls.instances).toHaveLength(2);
    expect(resolveStream).toHaveBeenCalledTimes(2);
    expect(createAudio).toHaveBeenCalledOnce();

    lateError(FakeHls.Events.ERROR, fatalError);
    expect(session.getState().status).toBe("playing");
    await session.destroy();
  });

  it("defers recovery from a paused HLS failure until the user presses play", async () => {
    vi.useFakeTimers();
    const { session, resolveStream } = createHarness({ longPlay: true });
    await session.playItem(radio(), { streamId: "str_2" });
    const first = FakeHls.instances[0];

    await session.pause();
    first.emitError({ fatal: true, details: "fragLoadError" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(first.destroy).toHaveBeenCalledOnce();
    expect(resolveStream).toHaveBeenCalledOnce();
    expect(session.getState().status).toBe("paused");

    await session.play();
    expect(FakeHls.instances).toHaveLength(2);
    expect(resolveStream.mock.calls[1][1].leaseId).toBe("lease-rst_1-str_2");
    expect(session.getState().status).toBe("playing");
    await session.destroy();
  });

  it("ignores a late play rejection after a media error has already scheduled recovery", async () => {
    vi.useFakeTimers();
    const { session, audio, resolveStream } = createHarness();
    const pendingPlay = deferred<void>();
    audio.play.mockImplementationOnce(() => pendingPlay.promise);
    const starting = session.playItem(radio());
    await flush();
    expect(audio.play).toHaveBeenCalledOnce();

    audio.fire("error", { error: { code: 2 } });
    pendingPlay.reject(new DOMException("play interrupted", "NotAllowedError"));
    await starting;
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(resolveStream).toHaveBeenCalledTimes(2);
    expect(session.getState().status).toBe("playing");
    await session.destroy();
  });

  it("keeps an autoplay permission rejection paused with no stall retry", async () => {
    vi.useFakeTimers();
    const { session, audio, resolveStream } = createHarness({ longPlay: true });
    audio.play.mockRejectedValueOnce(new DOMException("gesture required", "NotAllowedError"));
    await session.playItem(radio());
    expect(session.getState().status).toBe("paused");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(resolveStream).toHaveBeenCalledOnce();
    expect(session.getState().status).toBe("paused");
    await session.destroy();
  });

  it("bounds retries when HLS playback never starts or reports a fatal error", async () => {
    vi.useFakeTimers();
    const { session, audio, resolveStream, releaseLease } = createHarness();
    const pendingPlays = Array.from({ length: 3 }, () => deferred<void>());
    for (const pending of pendingPlays) audio.play.mockImplementationOnce(() => pending.promise);
    const starting = session.playItem(radio({ streams: [radio().streams[1]] }));

    await vi.advanceTimersByTimeAsync(14_999);
    expect(resolveStream).toHaveBeenCalledOnce();
    expect(session.getState().status).toBe("buffering");
    await vi.advanceTimersByTimeAsync(32_001);
    expect(resolveStream).toHaveBeenCalledTimes(3);
    expect(session.getState()).toMatchObject({ status: "error", errorCode: "source_unavailable" });
    expect(releaseLease).toHaveBeenCalledOnce();
    for (const pending of pendingPlays) pending.resolve();
    await starting;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(resolveStream).toHaveBeenCalledTimes(3);
    expect(session.getState().status).toBe("error");
    await session.destroy();
  });

  it("allows buffered progress and resumes music from its position after a sustained stall", async () => {
    vi.useFakeTimers();
    const { session, audio, resolveStream } = createHarness();
    audio.load.mockImplementation(() => { audio.currentTime = 0; });
    await session.playItem(music());
    audio.fire("stalled");
    await vi.advanceTimersByTimeAsync(4000);
    audio.currentTime = 4;
    audio.fire("timeupdate");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(resolveStream).toHaveBeenCalledOnce();

    audio.fire("waiting");
    expect(session.seek(40)).toBe(true);
    audio.fire("playing");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(resolveStream).toHaveBeenCalledOnce();

    audio.fire("waiting");
    await vi.advanceTimersByTimeAsync(16_000);
    expect(resolveStream).toHaveBeenCalledTimes(2);
    expect(session.getState()).toMatchObject({ status: "playing", currentTime: 40 });
    await session.destroy();
  });

  it("cancels old stall timers when switching tracks or pausing", async () => {
    vi.useFakeTimers();
    const { session, audio, resolveStream } = createHarness({ longPlay: true });
    const second = music({ id: "mu_2", title: "Second track" });
    await session.setQueue([music(), second], 0, { autoplay: true });
    audio.fire("waiting");
    await session.next();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(resolveStream).toHaveBeenCalledTimes(2);
    expect(session.getState()).toMatchObject({ status: "playing", current: { id: "mu_2" } });

    audio.fire("stalled");
    await session.pause();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(resolveStream).toHaveBeenCalledTimes(2);
    expect(session.getState().status).toBe("paused");
    await session.destroy();
  });

  it("keeps a new station selected while clearing the old queue waits for lease release", async () => {
    const stopped = deferred<void>();
    const releaseLease = vi.fn(() => stopped.promise);
    const { session, audio } = createHarness({ releaseLease });
    await session.playItem(radio());
    const clearing = session.setQueue([]);
    expect(session.getState()).toMatchObject({ status: "idle", current: null, queue: [] });

    await session.playItem(radio({ id: "rst_2" }));
    stopped.resolve();
    await clearing;
    expect(session.getState()).toMatchObject({ status: "playing", current: { id: "rst_2" } });
    expect(audio.src).toContain("rst_2");
    await session.destroy();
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

  it("suspends for video by stopping audio, clearing the current item, and releasing immediately", async () => {
    const harness = createHarness();
    const { session, audio, mediaSession, releaseLease, resolveStream } = harness;
    const first = radio();
    const second = radio({ id: "rst_2", title: "第二台" });
    await session.setQueue([first, second], 0);
    await session.playItem(first);
    mediaSession.metadata = { title: "视频标题" };

    await session.suspendForVideo();

    const state = session.getState();
    expect(state.status).toBe("idle");
    expect(state.current).toBeNull();
    expect(state.streamId).toBe("");
    expect(state.errorCode).toBeUndefined();
    expect(state.queue.map((item: any) => item.id)).toEqual(["rst_1", "rst_2"]);
    expect(state.index).toBe(0);
    expect(releaseLease).toHaveBeenCalledWith("lease-rst_1-str_1", { keepalive: false });
    expect(audio.pause).toHaveBeenCalled();
    expect(audio.src).toBe("");
    // Video owns the Media Session metadata; suspending audio must not clear it.
    expect(mediaSession.metadata).toEqual({ title: "视频标题" });

    // An explicit user restart resumes from the retained queue without a lease.
    await session.play();
    expect(resolveStream.mock.calls[resolveStream.mock.calls.length - 1][1].leaseId).toBeNull();
    expect(session.getState()).toMatchObject({ status: "playing", current: { id: "rst_1" } });
  });

  it("makes suspendForVideo a no-op when audio is already idle with no current item or lease", async () => {
    const harness = createHarness();
    const { session, audio, releaseLease } = harness;
    await session.suspendForVideo();
    expect(session.getState()).toMatchObject({ status: "idle", current: null });
    expect(releaseLease).not.toHaveBeenCalled();
    expect(audio.pause).not.toHaveBeenCalled();

    await session.playItem(radio());
    await session.suspendForVideo();
    expect(releaseLease).toHaveBeenCalledTimes(1);
    await session.suspendForVideo();
    expect(releaseLease).toHaveBeenCalledTimes(1);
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

describe("0.14.4 lease renewal and multi-line fallback", () => {
  function renewalHarness(options: Record<string, any> = {}) {
    const clock = { value: 1_000_000 };
    const renewLease = options.renewLease ?? vi.fn(async (leaseId: string) => ({
      leaseId,
      leaseExpiresAt: clock.value + 120_000,
    }));
    const resolveStream = options.resolveStream ?? vi.fn(async (item: any, context: any) => ({
      url: `/p/${item.id}-${context.streamId}-token`,
      leaseId: `lease-${item.id}-${context.streamId}`,
      kind: "progressive",
      expiresAt: clock.value + 3_600_000,
      leaseExpiresAt: clock.value + 120_000,
      lineIndex: 0,
      lineCount: item.streams.length,
      streamId: context.streamId,
    }));
    const harness = createHarness({
      renewLease,
      resolveStream,
      now: () => clock.value,
    });
    async function advance(ms: number) {
      clock.value += ms;
      await vi.advanceTimersByTimeAsync(ms);
    }
    return { ...harness, renewLease, resolveStream, clock, advance };
  }

  it("renews the lease before its idle expiry and reschedules from the new expiry", async () => {
    vi.useFakeTimers();
    const harness = renewalHarness();
    const { session, renewLease, advance } = harness;

    await session.playItem(radio());
    expect(session.getState()).toMatchObject({
      status: "playing",
      streamId: "str_1",
      expiresAt: 1_000_000 + 120_000,
    });
    expect(renewLease).not.toHaveBeenCalled();

    await advance(59_999);
    expect(renewLease).not.toHaveBeenCalled();
    await advance(1);
    expect(renewLease).toHaveBeenCalledTimes(1);
    expect(renewLease).toHaveBeenCalledWith("lease-rst_1-str_1");
    expect(session.getState().status).toBe("playing");

    // 60% of the renewed 120s idle TTL is 72s, capped at the 60s renewal ceiling.
    await advance(59_999);
    expect(renewLease).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(renewLease).toHaveBeenCalledTimes(2);

    await session.stop();
    await advance(120_000);
    expect(renewLease).toHaveBeenCalledTimes(2);
  });

  it("keeps playing after a transient renewal failure and retries after 5 seconds", async () => {
    vi.useFakeTimers();
    const clock = { value: 2_000_000 };
    const renewLease = vi.fn()
      .mockRejectedValueOnce(new Error("network down"))
      .mockImplementation(async (leaseId: string) => ({
        leaseId,
        leaseExpiresAt: clock.value + 120_000,
      }));
    const harness = renewalHarness({
      renewLease,
      resolveStream: vi.fn(async (item: any, context: any) => ({
        url: `/p/${item.id}-${context.streamId}-token`,
        leaseId: `lease-${item.id}-${context.streamId}`,
        kind: "progressive",
        expiresAt: clock.value + 3_600_000,
        leaseExpiresAt: clock.value + 120_000,
        lineIndex: 0,
        lineCount: 2,
        streamId: context.streamId,
      })),
    });
    const { session, audio } = harness;

    await session.playItem(radio());
    await harness.advance(60_000);
    expect(renewLease).toHaveBeenCalledTimes(1);
    expect(session.getState().status).toBe("playing");
    expect(audio.pause).not.toHaveBeenCalled();

    await harness.advance(4_999);
    expect(renewLease).toHaveBeenCalledTimes(1);
    await harness.advance(1);
    expect(renewLease).toHaveBeenCalledTimes(2);
    expect(session.getState().status).toBe("playing");

    await session.pause();
    await harness.advance(120_000);
    expect(renewLease).toHaveBeenCalledTimes(2);
  });

  it("reconnects with a fresh lease when renewal reports the lease is no longer valid", async () => {
    vi.useFakeTimers();
    const invalid = Object.assign(new Error("lease invalid"), { status: 403, code: "lease_invalid" });
    const renewLease = vi.fn()
      .mockRejectedValueOnce(invalid)
      .mockImplementation(async (leaseId: string) => ({
        leaseId,
        leaseExpiresAt: 1_000_000 + 60_000 + 1_000 + 120_000,
      }));
    let issued = 0;
    const resolveStream = vi.fn(async (item: any, context: any) => {
      issued += 1;
      return {
        url: `/p/${item.id}-${context.streamId}-token`,
        leaseId: issued === 1 ? "lease-old-str_1" : "lease-fresh-str_1",
        kind: "progressive",
        expiresAt: 1_000_000 + 60_000 + 1_000 + 3_600_000,
        leaseExpiresAt: 1_000_000 + 60_000 + 1_000 + 120_000,
        lineIndex: 0,
        lineCount: 2,
        streamId: context.streamId,
      };
    });
    const harness = renewalHarness({ renewLease, resolveStream });
    const { session, audio } = harness;

    await session.playItem(radio());
    expect(resolveStream).toHaveBeenCalledTimes(1);
    expect(resolveStream.mock.calls[0][1].leaseId).toBeNull();

    await harness.advance(60_000);
    expect(renewLease).toHaveBeenCalledWith("lease-old-str_1");
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 1 });

    await harness.advance(1_000);
    expect(resolveStream).toHaveBeenCalledTimes(2);
    expect(resolveStream.mock.calls[1][1]).toMatchObject({ streamId: "str_1", leaseId: null });
    expect(session.getState().status).toBe("playing");
    expect(harness.releaseLease).not.toHaveBeenCalled();
    expect(audio.pause).toHaveBeenCalled();

    await harness.advance(60_000);
    expect(renewLease).toHaveBeenLastCalledWith("lease-fresh-str_1");
    expect(renewLease).toHaveBeenCalledTimes(2);
  });

  it("retries renewal after a hung renew request times out instead of stopping the chain", async () => {
    vi.useFakeTimers();
    const harness = renewalHarness();
    harness.renewLease.mockImplementationOnce(() => new Promise(() => {}));

    await harness.session.playItem(radio());
    await harness.advance(60_000);
    expect(harness.renewLease).toHaveBeenCalledTimes(1);
    expect(harness.session.getState().status).toBe("playing");

    // The hung request is cut off after 10s and treated as a transient failure.
    await harness.advance(10_000);
    expect(harness.renewLease).toHaveBeenCalledTimes(1);
    expect(harness.session.getState().status).toBe("playing");

    await harness.advance(5_000);
    expect(harness.renewLease).toHaveBeenCalledTimes(2);
    expect(harness.session.getState().status).toBe("playing");
    await harness.session.pause();
  });

  it("pauses, stops and destroys do not keep renewing in the background", async () => {
    vi.useFakeTimers();
    const paused = renewalHarness();
    await paused.session.playItem(radio());
    await paused.session.pause();
    await paused.advance(120_000);
    expect(paused.renewLease).not.toHaveBeenCalled();

    const stopped = renewalHarness();
    await stopped.session.playItem(radio());
    await stopped.session.stop();
    await stopped.advance(120_000);
    expect(stopped.renewLease).not.toHaveBeenCalled();

    const destroyed = renewalHarness();
    await destroyed.session.playItem(radio());
    await destroyed.session.destroy();
    await destroyed.advance(120_000);
    expect(destroyed.renewLease).not.toHaveBeenCalled();
    expect(destroyed.releaseLease).toHaveBeenCalledWith("lease-rst_1-str_1", { keepalive: false });
  });

  it("does not schedule renewals when no future expiry is known", async () => {
    vi.useFakeTimers();
    const renewLease = vi.fn(async (leaseId: string) => ({ leaseId }));
    const resolveStream = vi.fn(async (item: any, context: any) => ({
      url: `/p/${item.id}-${context.streamId}-token`,
      leaseId: `lease-${item.id}-${context.streamId}`,
      kind: "progressive",
      streamId: context.streamId,
      lineIndex: 0,
      lineCount: 2,
    }));
    const harness = renewalHarness({ renewLease, resolveStream });
    await harness.session.playItem(radio());
    expect(harness.session.getState().expiresAt).toBeNull();
    await harness.advance(120_000);
    expect(renewLease).not.toHaveBeenCalled();
    expect(harness.session.getState().status).toBe("playing");
  });

  it("switches to the next public stream after the current line exhausts its retries", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const { session, resolveStream, audio, onPlaybackStarted } = harness;
    resolveStream.mockImplementation(async (item: any, context: any) => ({
      url: `/p/${item.id}-${context.streamId}-token`,
      leaseId: "lease-shared-line",
      kind: context.streamId === "str_2" ? "hls" : "progressive",
      expiresAt: 123456,
      streamId: context.streamId,
      lineIndex: context.streamId === "str_2" ? 1 : 0,
      lineCount: 2,
    }));
    audio.play = vi.fn(async () => {
      if (session.getState().streamId === "str_1") throw new Error("network down");
      audio.paused = false;
    });

    await session.playItem(radio());
    expect(resolveStream).toHaveBeenCalledTimes(1);
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 1, streamId: "str_1" });

    await vi.advanceTimersByTimeAsync(1000);
    expect(resolveStream).toHaveBeenCalledTimes(2);
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 2, streamId: "str_1" });

    await vi.advanceTimersByTimeAsync(1000);
    expect(resolveStream).toHaveBeenCalledTimes(3);
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 0, streamId: "str_2" });

    await vi.advanceTimersByTimeAsync(1000);
    expect(resolveStream).toHaveBeenCalledTimes(4);
    expect(resolveStream.mock.calls[3][1]).toMatchObject({
      streamId: "str_2",
      leaseId: "lease-shared-line",
    });
    expect(session.getState()).toMatchObject({
      status: "playing",
      streamId: "str_2",
      lineIndex: 1,
      lineCount: 2,
      retryCount: 0,
    });
    expect(onPlaybackStarted).toHaveBeenCalledTimes(1);
  });

  it("ends in error after every line fails and bounds the total attempts", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const { session, resolveStream, releaseLease } = harness;
    harness.audio.play = vi.fn(async () => {
      throw new Error("network down");
    });

    await session.playItem(radio());
    await vi.advanceTimersByTimeAsync(5000);
    expect(resolveStream).toHaveBeenCalledTimes(6);
    expect(resolveStream.mock.calls.map(call => call[1].streamId)).toEqual([
      "str_1", "str_1", "str_1", "str_2", "str_2", "str_2",
    ]);
    expect(session.getState().status).toBe("error");
    expect(releaseLease).toHaveBeenCalledWith("lease-rst_1-str_1", { keepalive: false });

    await vi.advanceTimersByTimeAsync(30000);
    expect(resolveStream).toHaveBeenCalledTimes(6);
  });

  it("manual retry resets the failed-line set and starts a fresh bounded cycle", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const { session, resolveStream } = harness;
    harness.audio.play = vi.fn(async () => {
      throw new Error("network down");
    });

    await session.playItem(radio());
    await vi.advanceTimersByTimeAsync(5000);
    expect(session.getState().status).toBe("error");
    expect(resolveStream).toHaveBeenCalledTimes(6);

    await session.retry();
    expect(session.getState().status).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(5000);
    expect(resolveStream).toHaveBeenCalledTimes(12);
    expect(resolveStream.mock.calls.slice(6).map(call => call[1].streamId)).toEqual([
      "str_2", "str_2", "str_2", "str_1", "str_1", "str_1",
    ]);
    expect(session.getState().status).toBe("error");
  });
});

describe("0.15.1 music playback capabilities", () => {
  async function settle() {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
  }

  it("uses music /api/play semantics, exposes duration/currentTime, and seeks within bounds", async () => {
    const harness = createHarness();
    const { session, audio, resolveStream } = harness;
    const seen: any[] = [];
    session.subscribe((state: any) => seen.push(state));

    await session.playItem(music());

    expect(resolveStream).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "mu_1",
        type: "music",
        artist: "周杰伦",
        album: "十一月的萧邦",
        duration: 225,
      }),
      expect.objectContaining({
        audioType: "music",
        itemId: "mu_1",
        quality: "auto",
        streamId: "auto",
        leaseId: null,
      }),
    );
    expect(session.getState()).toMatchObject({
      status: "playing",
      streamId: "auto",
      duration: 225,
      currentTime: 0,
      repeat: "off",
      shuffle: false,
    });

    audio.currentTime = 42;
    audio.fire("timeupdate");
    expect(session.getState().currentTime).toBe(42);
    expect(seen.at(-1).currentTime).toBe(42);

    expect(session.seek(90)).toBe(true);
    expect(audio.currentTime).toBe(90);
    expect(session.getState().currentTime).toBe(90);

    expect(session.seek(999)).toBe(true);
    expect(audio.currentTime).toBe(225);
    expect(session.getState().currentTime).toBe(225);

    expect(session.seek(-4)).toBe(true);
    expect(audio.currentTime).toBe(0);
    expect(session.getState().currentTime).toBe(0);

    const qualityHarness = createHarness();
    await qualityHarness.session.playItem(music(), { streamId: "128k" });
    expect(qualityHarness.resolveStream.mock.calls[0][1]).toMatchObject({
      audioType: "music",
      itemId: "mu_1",
      quality: "128k",
      streamId: "128k",
    });
  });

  it("keeps radio playback on the radio request contract without fake seek state", async () => {
    const harness = createHarness();
    const { session, resolveStream } = harness;
    await session.playItem(radio());

    expect(resolveStream.mock.calls[0][1]).toMatchObject({
      audioType: "radio",
      itemId: "rst_1",
      streamId: "str_1",
    });
    expect(session.getState()).toMatchObject({
      duration: null,
      currentTime: 0,
      repeat: "off",
      shuffle: false,
    });
    expect(session.seek(30)).toBe(false);
  });

  it("reports Media Session position state only when the browser supports it", async () => {
    const setPositionState = vi.fn();
    const harness = createHarness({
      mediaSession: { metadata: null, setPositionState },
    });
    const { session, audio } = harness;

    await session.playItem(music());
    expect(setPositionState).toHaveBeenLastCalledWith({
      duration: 225,
      playbackRate: 1,
      position: 0,
    });

    audio.currentTime = 63;
    audio.fire("timeupdate");
    expect(setPositionState).toHaveBeenLastCalledWith({
      duration: 225,
      playbackRate: 1,
      position: 63,
    });

    setPositionState.mockClear();
    await session.pause();
    expect(setPositionState).toHaveBeenCalledWith();

    setPositionState.mockClear();
    await session.play();
    expect(setPositionState).toHaveBeenLastCalledWith({
      duration: 225,
      playbackRate: 1,
      position: 63,
    });

    setPositionState.mockClear();
    await session.stop();
    expect(setPositionState).toHaveBeenLastCalledWith();

    const noSupport = createHarness();
    await expect(noSupport.session.playItem(music())).resolves.toBeUndefined();
  });

  it("auto-advances music on ended, stops at the queue end for repeat off, and repeats one/all", async () => {
    const a = music({ id: "mu_a", title: "A" });
    const b = music({ id: "mu_b", title: "B" });
    const c = music({ id: "mu_c", title: "C" });

    const offHarness = createHarness();
    await offHarness.session.setQueue([a, b, c], 0, { repeat: "off" });
    await offHarness.session.play();
    offHarness.audio.fire("ended");
    await settle();
    expect(offHarness.session.getState()).toMatchObject({ index: 1, status: "playing" });
    expect(offHarness.session.getState().current.id).toBe("mu_b");
    offHarness.audio.fire("ended");
    await settle();
    expect(offHarness.session.getState().current.id).toBe("mu_c");
    const resolvesBeforeEnd = offHarness.resolveStream.mock.calls.length;
    offHarness.audio.fire("ended");
    await settle();
    expect(offHarness.session.getState()).toMatchObject({ status: "paused", index: 2 });
    expect(offHarness.session.getState().current.id).toBe("mu_c");
    expect(offHarness.resolveStream).toHaveBeenCalledTimes(resolvesBeforeEnd);

    const allHarness = createHarness();
    await allHarness.session.setQueue([a, b, c], 2, { repeat: "all" });
    await allHarness.session.play();
    allHarness.audio.fire("ended");
    await settle();
    expect(allHarness.session.getState()).toMatchObject({ index: 0, status: "playing" });
    expect(allHarness.session.getState().current.id).toBe("mu_a");

    const oneHarness = createHarness();
    await oneHarness.session.setQueue([a, b], 0, { repeat: "one" });
    await oneHarness.session.play();
    const resolvesBeforeRepeat = oneHarness.resolveStream.mock.calls.length;
    oneHarness.audio.fire("ended");
    await settle();
    expect(oneHarness.session.getState()).toMatchObject({ index: 0, status: "playing" });
    expect(oneHarness.session.getState().current.id).toBe("mu_a");
    expect(oneHarness.resolveStream).toHaveBeenCalledTimes(resolvesBeforeRepeat + 1);
    expect(oneHarness.resolveStream.mock.calls[resolvesBeforeRepeat][1]).toMatchObject({
      audioType: "music",
      streamId: "auto",
    });
  });

  it("supports shuffle mode without immediately repeating the current track", async () => {
    const harness = createHarness({ random: () => 0 });
    const a = music({ id: "mu_a", title: "A" });
    const b = music({ id: "mu_b", title: "B" });
    const c = music({ id: "mu_c", title: "C" });
    await harness.session.setQueue([a, b, c], 0, { shuffle: true });
    await harness.session.play();

    harness.audio.fire("ended");
    await settle();
    expect(harness.session.getState().current.id).toBe("mu_b");
    harness.audio.fire("ended");
    await settle();
    expect(harness.session.getState().current.id).toBe("mu_c");
    harness.audio.fire("ended");
    await settle();
    expect(harness.session.getState().status).toBe("paused");
    expect(harness.session.getState().current.id).toBe("mu_c");

    expect(harness.session.setRepeat("all")).toBe("all");
    expect(harness.session.setShuffle(false)).toBe(false);
    expect(harness.session.getState()).toMatchObject({ repeat: "all", shuffle: false });
  });
});

describe("0.15.6d long play recovery", () => {
  async function settleAsync() {
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
  }

  function lifecycleTargets() {
    const win = new FakeLifecycleTarget();
    const doc = new FakeLifecycleTarget();
    doc.defaultView = win;
    return { win, doc };
  }

  it("exposes explicit longPlay state without changing repeat or shuffle semantics", async () => {
    const harness = createHarness();
    const { session, resolveStream } = harness;
    const a = music({ id: "mu_a", title: "A" });
    const b = music({ id: "mu_b", title: "B", streams: [music().streams[0]] });

    await session.setQueue([a, b], 0, { repeat: "all", shuffle: true });
    expect(session.getState()).toMatchObject({
      longPlay: false,
      repeat: "all",
      shuffle: true,
    });

    expect(session.setLongPlay(true)).toBe(true);
    expect(session.getState()).toMatchObject({
      longPlay: true,
      repeat: "all",
      shuffle: true,
    });

    await session.playItem(radio({ id: "rst_other", streams: [radio().streams[0]] }));
    expect(session.getState().longPlay).toBe(true);
    expect(session.getState().repeat).toBe("all");
    expect(session.getState().shuffle).toBe(true);

    await session.pause();
    expect(session.getState()).toMatchObject({ status: "paused", longPlay: true });
    await session.stop();
    expect(session.getState()).toMatchObject({ status: "idle", longPlay: true });
    expect(session.setLongPlay(false)).toBe(false);
    expect(session.getState().longPlay).toBe(false);

    const enabled = createHarness({ longPlay: true });
    expect(enabled.session.getState().longPlay).toBe(true);
    await enabled.session.playItem(radio());
    expect(enabled.resolveStream).toHaveBeenCalledTimes(1);
    await enabled.session.destroy();
  });

  it("uses bounded six-step backoff in long play and enters error after the final failure", async () => {
    vi.useFakeTimers();
    const harness = createHarness({ longPlay: true });
    const { session, resolveStream, releaseLease, audio } = harness;
    audio.play = vi.fn(async () => {
      throw new Error("network down");
    });
    const singleLine = radio({ streams: [radio().streams[0]] });

    await session.playItem(singleLine);
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 1 });
    expect(resolveStream).toHaveBeenCalledTimes(1);

    const delays = [1000, 2000, 4000, 8000, 15000, 30000];
    let calls = 1;
    for (const delay of delays) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(resolveStream).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      calls += 1;
      expect(resolveStream).toHaveBeenCalledTimes(calls);
    }

    expect(session.getState().status).toBe("error");
    expect(resolveStream).toHaveBeenCalledTimes(7);
    expect(releaseLease).toHaveBeenCalledWith("lease-rst_1-str_1", { keepalive: false });

    await vi.advanceTimersByTimeAsync(120_000);
    expect(resolveStream).toHaveBeenCalledTimes(7);
  });

  it("can recover successfully during the long-play backoff window", async () => {
    vi.useFakeTimers();
    const harness = createHarness({ longPlay: true });
    const { session, resolveStream, audio } = harness;
    let failures = 2;
    audio.play = vi.fn(async () => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("network down");
      }
      audio.paused = false;
    });
    const singleLine = radio({ streams: [radio().streams[0]] });

    await session.playItem(singleLine);
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 2 });
    expect(resolveStream).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1999);
    expect(resolveStream).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(resolveStream).toHaveBeenCalledTimes(3);
    expect(session.getState()).toMatchObject({ status: "playing", retryCount: 0 });
  });

  it("schedules a conservative 30s renewal when long play has no lease expiry", async () => {
    vi.useFakeTimers();
    const clock = { value: 1_000_000 };
    const renewLease = vi.fn(async (leaseId: string) => ({
      leaseId,
      leaseExpiresAt: clock.value + 120_000,
    }));
    const resolveStream = vi.fn(async (item: any, context: any) => ({
      url: `/p/${item.id}-${context.streamId}-token`,
      leaseId: `lease-${item.id}-${context.streamId}`,
      kind: "progressive",
      streamId: context.streamId,
      lineIndex: 0,
      lineCount: item.streams.length,
    }));
    const harness = createHarness({
      longPlay: true,
      renewLease,
      resolveStream,
      now: () => clock.value,
    });
    const { session } = harness;

    await session.playItem(radio());
    expect(session.getState().expiresAt).toBeNull();
    const advance = async (ms: number) => {
      clock.value += ms;
      await vi.advanceTimersByTimeAsync(ms);
    };

    await advance(29_999);
    expect(renewLease).not.toHaveBeenCalled();
    await advance(1);
    expect(renewLease).toHaveBeenCalledTimes(1);
    expect(session.getState().status).toBe("playing");

    await advance(59_999);
    expect(renewLease).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(renewLease).toHaveBeenCalledTimes(2);
    await session.stop();
  });

  it("keeps renewing across 120s leases and the one-hour token boundary", async () => {
    vi.useFakeTimers();
    const clock = { value: 2_000_000 };
    const renewLease = vi.fn(async (leaseId: string) => ({
      leaseId,
      leaseExpiresAt: clock.value + 120_000,
      expiresAt: clock.value + 3_600_000,
    }));
    const resolveStream = vi.fn(async (item: any, context: any) => ({
      url: `/p/${item.id}-${context.streamId}-token`,
      leaseId: `lease-${item.id}-${context.streamId}`,
      kind: "progressive",
      expiresAt: clock.value + 3_600_000,
      leaseExpiresAt: clock.value + 120_000,
      streamId: context.streamId,
      lineIndex: 0,
      lineCount: item.streams.length,
    }));
    const harness = createHarness({
      longPlay: true,
      renewLease,
      resolveStream,
      now: () => clock.value,
    });
    const { session, audio } = harness;

    await session.playItem(radio());
    let atTokenBoundary = 0;
    for (let minute = 1; minute <= 75; minute += 1) {
      clock.value += 60_000;
      await vi.advanceTimersByTimeAsync(60_000);
      if (minute === 60) atTokenBoundary = renewLease.mock.calls.length;
    }

    expect(atTokenBoundary).toBeGreaterThanOrEqual(60);
    expect(renewLease.mock.calls.length).toBeGreaterThan(atTokenBoundary);
    expect(renewLease.mock.calls.length).toBeGreaterThanOrEqual(75);
    expect(resolveStream).toHaveBeenCalledTimes(1);
    expect(session.getState().status).toBe("playing");
    expect(audio.pause).not.toHaveBeenCalled();
    await session.stop();
  });

  it("backs off after transient renewal failures in long play without stopping playback", async () => {
    vi.useFakeTimers();
    const clock = { value: 3_000_000 };
    let failures = 2;
    const renewLease = vi.fn(async (leaseId: string) => {
      if (failures > 0) {
        failures -= 1;
        throw Object.assign(new Error("temporary renewal failure"), { status: 503 });
      }
      return { leaseId, leaseExpiresAt: clock.value + 120_000 };
    });
    const resolveStream = vi.fn(async (item: any, context: any) => ({
      url: `/p/${item.id}-${context.streamId}-token`,
      leaseId: `lease-${item.id}-${context.streamId}`,
      kind: "progressive",
      leaseExpiresAt: clock.value + 120_000,
      streamId: context.streamId,
      lineIndex: 0,
      lineCount: item.streams.length,
    }));
    const harness = createHarness({
      longPlay: true,
      renewLease,
      resolveStream,
      now: () => clock.value,
    });
    const { session, audio } = harness;
    const advance = async (ms: number) => {
      clock.value += ms;
      await vi.advanceTimersByTimeAsync(ms);
    };

    await session.playItem(radio());
    await advance(60_000);
    expect(renewLease).toHaveBeenCalledTimes(1);
    expect(session.getState().status).toBe("playing");
    expect(audio.pause).not.toHaveBeenCalled();

    await advance(1999);
    expect(renewLease).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(renewLease).toHaveBeenCalledTimes(2);

    await advance(3999);
    expect(renewLease).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(renewLease).toHaveBeenCalledTimes(3);
    expect(session.getState().status).toBe("playing");
    expect(audio.pause).not.toHaveBeenCalled();
    await session.stop();
  });

  it("preserves long play across station switches and still releases leases on switch and stop", async () => {
    const harness = createHarness({ longPlay: true });
    const { session, releaseLease } = harness;
    const first = radio({ id: "rst_a", streams: [radio().streams[0]] });
    const second = radio({ id: "rst_b", streams: [radio().streams[0]] });

    await session.playItem(first);
    await session.playItem(second);
    expect(session.getState().longPlay).toBe(true);
    expect(releaseLease).toHaveBeenCalledWith("lease-rst_a-str_1", { keepalive: false });

    await session.stop();
    expect(session.getState().longPlay).toBe(true);
    expect(releaseLease).toHaveBeenCalledWith("lease-rst_b-str_1", { keepalive: false });
  });

  it("uses a fresh lease when long-play renewal reports an invalid lease", async () => {
    vi.useFakeTimers();
    const clock = { value: 4_000_000 };
    const invalid = Object.assign(new Error("lease invalid"), { status: 403, code: "lease_invalid" });
    const renewLease = vi.fn()
      .mockRejectedValueOnce(invalid)
      .mockImplementation(async (leaseId: string) => ({
        leaseId,
        leaseExpiresAt: clock.value + 120_000,
      }));
    let issued = 0;
    const resolveStream = vi.fn(async (item: any, context: any) => {
      issued += 1;
      return {
        url: `/p/${item.id}-${context.streamId}-token`,
        leaseId: issued === 1 ? "lease-old-str_1" : "lease-fresh-str_1",
        kind: "progressive",
        leaseExpiresAt: clock.value + 120_000,
        streamId: context.streamId,
        lineIndex: 0,
        lineCount: item.streams.length,
      };
    });
    const harness = createHarness({
      longPlay: true,
      renewLease,
      resolveStream,
      now: () => clock.value,
    });
    const { session, audio, releaseLease } = harness;
    const advance = async (ms: number) => {
      clock.value += ms;
      await vi.advanceTimersByTimeAsync(ms);
    };

    await session.playItem(radio({ streams: [radio().streams[0]] }));
    await advance(60_000);
    expect(renewLease).toHaveBeenCalledWith("lease-old-str_1");
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 1 });
    expect(audio.pause).toHaveBeenCalled();

    await advance(1000);
    expect(resolveStream.mock.calls[1][1]).toMatchObject({ leaseId: null, streamId: "str_1" });
    expect(session.getState().status).toBe("playing");
    expect(releaseLease).not.toHaveBeenCalled();
    await session.stop();
  });

  it("auto-retries a long-play error on online recovery but never when long play is off", async () => {
    vi.useFakeTimers();
    const firstTargets = lifecycleTargets();
    let offline = true;
    const onlineHarness = createHarness({
      longPlay: true,
      window: firstTargets.win,
      document: firstTargets.doc,
    });
    onlineHarness.audio.play = vi.fn(async () => {
      if (offline) throw new Error("offline");
      onlineHarness.audio.paused = false;
    });
    const singleLine = radio({ streams: [radio().streams[0]] });

    await onlineHarness.session.playItem(singleLine);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onlineHarness.session.getState().status).toBe("error");
    expect(onlineHarness.resolveStream).toHaveBeenCalledTimes(7);

    offline = false;
    firstTargets.win.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    await settleAsync();
    expect(onlineHarness.resolveStream).toHaveBeenCalledTimes(8);
    expect(onlineHarness.session.getState().status).toBe("playing");
    await onlineHarness.session.destroy();

    const secondTargets = lifecycleTargets();
    const offHarness = createHarness({
      longPlay: false,
      window: secondTargets.win,
      document: secondTargets.doc,
    });
    offHarness.audio.play = vi.fn(async () => {
      throw new Error("offline");
    });
    await offHarness.session.playItem(singleLine);
    await vi.advanceTimersByTimeAsync(2000);
    expect(offHarness.session.getState().status).toBe("error");
    expect(offHarness.resolveStream).toHaveBeenCalledTimes(3);

    secondTargets.win.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    await settleAsync();
    expect(offHarness.resolveStream).toHaveBeenCalledTimes(3);
    expect(offHarness.session.getState().status).toBe("error");
    await offHarness.session.destroy();
  });

  it("retries reconnecting playback when the page becomes visible and never resumes a user pause", async () => {
    vi.useFakeTimers();
    const targets = lifecycleTargets();
    let offline = true;
    const harness = createHarness({
      longPlay: true,
      window: targets.win,
      document: targets.doc,
    });
    harness.audio.play = vi.fn(async () => {
      if (offline) throw new Error("offline");
      harness.audio.paused = false;
    });
    const singleLine = radio({ streams: [radio().streams[0]] });

    await harness.session.playItem(singleLine);
    expect(harness.session.getState().status).toBe("reconnecting");
    expect(harness.resolveStream).toHaveBeenCalledTimes(1);

    offline = false;
    targets.doc.visibilityState = "visible";
    targets.doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    await settleAsync();
    expect(harness.resolveStream).toHaveBeenCalledTimes(2);
    expect(harness.session.getState().status).toBe("playing");

    const callsBeforePause = harness.resolveStream.mock.calls.length;
    await harness.session.pause();
    targets.win.dispatchEvent(new Event("online"));
    targets.doc.visibilityState = "visible";
    targets.doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    await settleAsync();
    expect(harness.session.getState().status).toBe("paused");
    expect(harness.resolveStream).toHaveBeenCalledTimes(callsBeforePause);
    await harness.session.destroy();
  });

  it("uses the current station's retry budget after an old online recovery is superseded", async () => {
    vi.useFakeTimers();
    const { win, doc } = lifecycleTargets();
    const { session, resolveStream, releaseLease } = createHarness({ longPlay: true, window: win, document: doc });
    const late = deferred();
    const singleStream = [radio().streams[0]];
    resolveStream
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => late.promise)
      .mockRejectedValueOnce(new Error("new station offline"));

    await session.playItem(radio({ streams: singleStream }));
    win.dispatchEvent(new Event("online"));
    await settleAsync();
    expect(resolveStream).toHaveBeenCalledTimes(2);
    win.dispatchEvent(new Event("pageshow"));
    await settleAsync();
    expect(resolveStream).toHaveBeenCalledTimes(2);
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 1 });

    await session.playItem(radio({ id: "rst_2", streams: singleStream }));
    expect(resolveStream.mock.calls[1][1].signal.aborted).toBe(true);
    win.dispatchEvent(new Event("online"));
    await settleAsync();
    expect(resolveStream).toHaveBeenCalledTimes(4);
    expect(session.getState()).toMatchObject({ status: "playing", current: { id: "rst_2" } });

    late.resolve({ url: "/p/late", leaseId: "late-lease" });
    await settleAsync();
    expect(releaseLease).toHaveBeenCalledWith("late-lease", { keepalive: false });
    expect(session.getState()).toMatchObject({ status: "playing", current: { id: "rst_2" } });
    await session.destroy();
  });

  it("checks the lease immediately when a playing long-play page becomes visible", async () => {
    vi.useFakeTimers();
    const clock = { value: 5_000_000 };
    const targets = lifecycleTargets();
    const renewLease = vi.fn(async (leaseId: string) => ({
      leaseId,
      leaseExpiresAt: clock.value + 120_000,
    }));
    const resolveStream = vi.fn(async (item: any, context: any) => ({
      url: `/p/${item.id}-${context.streamId}-token`,
      leaseId: `lease-${item.id}-${context.streamId}`,
      kind: "progressive",
      leaseExpiresAt: clock.value + 120_000,
      streamId: context.streamId,
      lineIndex: 0,
      lineCount: item.streams.length,
    }));
    const harness = createHarness({
      longPlay: true,
      renewLease,
      resolveStream,
      now: () => clock.value,
      window: targets.win,
      document: targets.doc,
    });

    await harness.session.playItem(radio());
    expect(renewLease).not.toHaveBeenCalled();
    clock.value += 10_000;
    targets.doc.visibilityState = "visible";
    targets.doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    await settleAsync();
    expect(renewLease).toHaveBeenCalledTimes(1);
    expect(renewLease).toHaveBeenCalledWith("lease-rst_1-str_1");
    await harness.session.destroy();
  });

  it("removes online, pageshow and visibility listeners on destroy", async () => {
    const targets = lifecycleTargets();
    const harness = createHarness({
      longPlay: true,
      window: targets.win,
      document: targets.doc,
    });
    expect(targets.win.listenerCount("online")).toBe(1);
    expect(targets.win.listenerCount("pageshow")).toBe(1);
    expect(targets.doc.listenerCount("visibilitychange")).toBe(1);

    await harness.session.destroy();
    expect(targets.win.listenerCount("online")).toBe(0);
    expect(targets.win.listenerCount("pageshow")).toBe(0);
    expect(targets.doc.listenerCount("visibilitychange")).toBe(0);

    targets.win.dispatchEvent(new Event("online"));
    targets.win.dispatchEvent(new Event("pageshow"));
    targets.doc.visibilityState = "visible";
    targets.doc.dispatchEvent(new Event("visibilitychange"));
    await settleAsync();
    expect(harness.resolveStream).not.toHaveBeenCalled();
  });

  it("requests and releases screen wake lock across long-play playback, visibility, pause, stop and toggle", async () => {
    const targets = lifecycleTargets();
    const sentinel = { release: vi.fn(async () => {}) };
    const wakeLock = { request: vi.fn(async () => sentinel) };
    const harness = createHarness({
      longPlay: true,
      window: targets.win,
      document: targets.doc,
      wakeLock,
    });
    const { session } = harness;

    await session.playItem(radio());
    await settleAsync();
    expect(wakeLock.request).toHaveBeenCalledTimes(1);
    expect(wakeLock.request).toHaveBeenCalledWith("screen");
    expect(sentinel.release).not.toHaveBeenCalled();

    targets.doc.visibilityState = "hidden";
    targets.doc.dispatchEvent(new Event("visibilitychange"));
    await settleAsync();
    expect(sentinel.release).toHaveBeenCalledTimes(1);

    targets.doc.visibilityState = "visible";
    targets.doc.dispatchEvent(new Event("visibilitychange"));
    await settleAsync();
    expect(wakeLock.request).toHaveBeenCalledTimes(2);

    await session.pause();
    await settleAsync();
    expect(sentinel.release).toHaveBeenCalledTimes(2);

    await session.play();
    await settleAsync();
    expect(wakeLock.request).toHaveBeenCalledTimes(3);

    await session.stop();
    await settleAsync();
    expect(sentinel.release).toHaveBeenCalledTimes(3);

    await session.playItem(radio());
    await settleAsync();
    expect(wakeLock.request).toHaveBeenCalledTimes(4);
    session.setLongPlay(false);
    await settleAsync();
    expect(sentinel.release).toHaveBeenCalledTimes(4);

    session.setLongPlay(true);
    await settleAsync();
    expect(wakeLock.request).toHaveBeenCalledTimes(5);
    await session.destroy();
    await settleAsync();
    expect(sentinel.release).toHaveBeenCalledTimes(5);
  });

  it("degrades silently when wake lock is unavailable or rejected and releases it on unsupported codec", async () => {
    const unavailable = createHarness({ longPlay: true, wakeLock: null });
    await unavailable.session.playItem(radio());
    expect(unavailable.session.getState().status).toBe("playing");
    await unavailable.session.stop();

    const rejectedWakeLock = {
      request: vi.fn(async () => {
        throw new Error("wake lock denied");
      }),
    };
    const rejected = createHarness({ longPlay: true, wakeLock: rejectedWakeLock });
    await rejected.session.playItem(radio());
    await settleAsync();
    expect(rejected.session.getState().status).toBe("playing");
    expect(rejectedWakeLock.request).toHaveBeenCalledWith("screen");
    await rejected.session.stop();

    const sentinel = { release: vi.fn(async () => {}) };
    const wakeLock = { request: vi.fn(async () => sentinel) };
    const resolveStream = vi.fn(async () => ({
      url: "/p/unsupported-codec-secret",
      leaseId: "lease-codec",
      kind: "progressive",
      mime: "audio/x-ms-wma",
      codec: "wma",
      streamId: "str_1",
      lineIndex: 0,
      lineCount: 1,
    }));
    const unsupported = createHarness({
      longPlay: true,
      wakeLock,
      resolveStream,
    });
    unsupported.audio.canPlayType.mockImplementation((mime: string) => (
      mime === "audio/x-ms-wma" ? "" : "maybe"
    ));

    await unsupported.session.playItem(radio({ streams: [radio().streams[0]] }));
    await settleAsync();
    expect(unsupported.session.getState().status).toBe("unsupported");
    expect(resolveStream).toHaveBeenCalledTimes(1);
    expect(wakeLock.request).toHaveBeenCalledTimes(1);
    expect(sentinel.release).toHaveBeenCalledTimes(1);
  });

  it("keeps all music ended semantics unchanged when long play is enabled", async () => {
    const a = music({ id: "mu_a", title: "A" });
    const b = music({ id: "mu_b", title: "B" });
    const c = music({ id: "mu_c", title: "C" });

    const sequential = createHarness({ longPlay: true });
    await sequential.session.setQueue([a, b, c], 0, { repeat: "off" });
    await sequential.session.play();
    sequential.audio.fire("ended");
    await settleAsync();
    expect(sequential.session.getState()).toMatchObject({ index: 1, status: "playing" });
    sequential.audio.fire("ended");
    await settleAsync();
    expect(sequential.session.getState().current.id).toBe("mu_c");
    const resolvesBeforeQueueEnd = sequential.resolveStream.mock.calls.length;
    sequential.audio.fire("ended");
    await settleAsync();
    expect(sequential.session.getState()).toMatchObject({ status: "paused", index: 2 });
    expect(sequential.resolveStream).toHaveBeenCalledTimes(resolvesBeforeQueueEnd);

    const all = createHarness({ longPlay: true });
    await all.session.setQueue([a, b], 1, { repeat: "all" });
    await all.session.play();
    all.audio.fire("ended");
    await settleAsync();
    expect(all.session.getState()).toMatchObject({ index: 0, status: "playing" });
    expect(all.session.getState().current.id).toBe("mu_a");

    const one = createHarness({ longPlay: true });
    await one.session.setQueue([a, b], 0, { repeat: "one" });
    await one.session.play();
    const resolvesBeforeOne = one.resolveStream.mock.calls.length;
    one.audio.fire("ended");
    await settleAsync();
    expect(one.session.getState()).toMatchObject({ index: 0, status: "playing" });
    expect(one.resolveStream).toHaveBeenCalledTimes(resolvesBeforeOne + 1);

    const shuffled = createHarness({ longPlay: true, random: () => 0 });
    await shuffled.session.setQueue([a, b, c], 0, { shuffle: true });
    await shuffled.session.play();
    shuffled.audio.fire("ended");
    await settleAsync();
    expect(shuffled.session.getState().current.id).toBe("mu_b");
    shuffled.audio.fire("ended");
    await settleAsync();
    expect(shuffled.session.getState().current.id).toBe("mu_c");
    const resolvesBeforeShuffleEnd = shuffled.resolveStream.mock.calls.length;
    shuffled.audio.fire("ended");
    await settleAsync();
    expect(shuffled.session.getState()).toMatchObject({ status: "paused", index: 2 });
    expect(shuffled.resolveStream).toHaveBeenCalledTimes(resolvesBeforeShuffleEnd);
  });

  it("reconnects and falls back to another line when a live radio stream ends in long play", async () => {
    vi.useFakeTimers();
    const harness = createHarness({ longPlay: true });
    const { session, audio, resolveStream } = harness;
    let firstPlay = true;
    audio.play = vi.fn(async () => {
      if (firstPlay) {
        firstPlay = false;
        audio.paused = false;
        return;
      }
      if (session.getState().streamId === "str_1") {
        throw new Error("live retry failed");
      }
      audio.paused = false;
    });

    await session.playItem(radio());
    expect(session.getState()).toMatchObject({ status: "playing", streamId: "str_1" });
    expect(resolveStream).toHaveBeenCalledTimes(1);

    audio.fire("ended");
    expect(session.getState()).toMatchObject({ status: "reconnecting", retryCount: 1 });
    await vi.advanceTimersByTimeAsync(61_000);

    expect(resolveStream).toHaveBeenCalledTimes(8);
    expect(session.getState()).toMatchObject({
      status: "playing",
      streamId: "str_2",
      retryCount: 0,
    });
  });
});

describe('music preference playback policies', () => {
  it('chooses preferred quality and keeps explicit switching immediate', async () => {
    const { session, resolveStream } = createHarness({ getPreferences: () => ({ defaultQuality: 'standard' }) });
    await session.playItem(music());
    expect(resolveStream.mock.calls[0][1].streamId).toBe('128k');
    await session.selectStream('auto');
    expect(resolveStream.mock.calls.at(-1)?.[1].streamId).toBe('auto');
    await session.destroy();
  });
  it.each(['otherQuality', 'next', 'pause', 'switchSource'])('bounds retries for %s', async behavior => {
    vi.useFakeTimers();
    const resolver = vi.fn(async () => { throw Error('unavailable'); });
    const alternate = vi.fn(async () => music({ id: 'alternate', sourceId: 'music:other', streams: [{ id: '128k', bitrateKbps: 128 }] }));
    const { session } = createHarness({ resolveStream: resolver, getPreferences: () => ({ playbackFailureBehavior: behavior }), resolveAlternateSource: alternate });
    await session.setQueue([music(), music({ id: 'second' })], 0, { autoplay: true });
    await vi.advanceTimersByTimeAsync(60000);
    expect(session.getState().status).toBe(behavior === 'pause' ? 'paused' : 'error');
    expect(resolver.mock.calls.length).toBeLessThanOrEqual(12);
    if (behavior === 'pause') expect(resolver).toHaveBeenCalledTimes(3);
    if (behavior === 'next') expect(session.getState().current.id).toBe('second');
    if (behavior === 'otherQuality') expect(resolver).toHaveBeenCalledTimes(6);
    if (behavior === 'switchSource') expect(alternate).toHaveBeenCalledTimes(1);
    await session.destroy();
  });
  it('uses the highest available stream by default so 320k-only music is not skipped', async () => {
    const { session, resolveStream } = createHarness({ getPreferences: () => ({ defaultQuality: 'super', missingQualityBehavior: 'lower' }) });
    const onlyHigh = music({ streams: [{ id: '320k', codec: 'mp3', bitrateKbps: 320 }, { id: 'auto' }] });
    await session.setQueue([onlyHigh], 0, { autoplay: true });
    expect(resolveStream.mock.calls[0][1].streamId).toBe('320k');
    expect(session.getState().current.id).toBe(onlyHigh.id);
    await session.destroy();
  });
  it('skips unavailable preferred quality without resolving it', async () => {
    const { session, resolveStream } = createHarness({ getPreferences: () => ({ defaultQuality: 'super', missingQualityBehavior: 'skip' }) });
    await session.setQueue([music(), music({ id: 'lossless', streams: [{ id: 'flac' }] })], 0, { autoplay: true });
    await flush();
    expect(session.getState().current.id).toBe('lossless');
    expect(resolveStream).toHaveBeenCalledTimes(1);
    await session.destroy();
  });
});

describe('bounded automatic source recovery', () => {
  it('does not repeat auto when resolution reports a concrete stream id', async () => {
    vi.useFakeTimers();
    const audio = new FakeAudio();
    audio.play = vi.fn(async () => { throw Error('media failed'); });
    const resolver = vi.fn(async () => ({ url: '/p/test', streamId: '128k', kind: 'progressive' }));
    const { session } = createHarness({ createAudio: () => audio, resolveStream: resolver, getPreferences: () => ({ playbackFailureBehavior: 'otherQuality' }) });
    await session.playItem(music());
    await vi.advanceTimersByTimeAsync(60000);
    expect(session.getState().status).toBe('error');
    expect(resolver).toHaveBeenCalledTimes(6);
    await session.destroy();
  });
  it('falls back to remaining quality when alternate lookup fails, once only', async () => {
    vi.useFakeTimers();
    const alternate = vi.fn(async () => { throw Error('lookup unavailable'); });
    const resolver = vi.fn(async () => { throw Error('media unavailable'); });
    const { session } = createHarness({ resolveStream: resolver, resolveAlternateSource: alternate, getPreferences: () => ({ playbackFailureBehavior: 'switchSource' }) });
    await session.playItem(music());
    await vi.advanceTimersByTimeAsync(60000);
    expect(alternate).toHaveBeenCalledTimes(1);
    expect(resolver).toHaveBeenCalledTimes(6);
    expect(session.getState().status).toBe('error');
    await session.destroy();
  });
  it('ignores an alternate lookup that completes after an explicit song change', async () => {
    vi.useFakeTimers();
    const pending = deferred();
    const alternate = vi.fn(() => pending.promise);
    const { session } = createHarness({ resolveStream: vi.fn(async () => { throw Error(); }), resolveAlternateSource: alternate, getPreferences: () => ({ playbackFailureBehavior: 'switchSource' }) });
    await session.playItem(music());
    await vi.advanceTimersByTimeAsync(2500);
    expect(alternate).toHaveBeenCalledTimes(1);
    await session.playItem(music({ id: 'selected' }), { autoplay: false });
    pending.resolve(music({ id: 'alternate', sourceId: 'music:other' }));
    await flush();
    expect(session.getState().current.id).toBe('selected');
    await session.destroy();
  });
});

describe('alternate source queue reconciliation', () => {
  const alternate = music({ id: 'alternate', sourceId: 'music:other', title: 'Existing recording' });
  function setup(pending: ReturnType<typeof deferred>, extra = {}) {
    const resolveStream = vi.fn(async (item: any, context: any) => {
      if (item.id === 'mu_1') throw Error('failed recording');
      return { url: '/p/test', streamId: context.streamId, kind: 'progressive' };
    });
    return createHarness({
      resolveStream,
      resolveAlternateSource: () => pending.promise,
      getPreferences: () => ({ playbackFailureBehavior: 'switchSource' }),
      ...extra,
    });
  }
  it.each([true, false])('reuses an existing alternate before/after the failed item (%s)', async before => {
    vi.useFakeTimers();
    const pending = deferred();
    const { session } = setup(pending);
    const tail = music({ id: 'tail' });
    await session.setQueue(before ? [alternate, music(), tail] : [music(), alternate, tail], before ? 1 : 0, { autoplay: true });
    await vi.advanceTimersByTimeAsync(2500);
    pending.resolve({ ...alternate, title: 'Lookup copy must not overwrite existing metadata' });
    await flush(); await flush();
    const state = session.getState();
    expect(state.queue.map((item: any) => item.id)).toEqual(['alternate', 'tail']);
    expect(state.current.title).toBe('Existing recording');
    expect(state.index).toBe(0);
    expect(state.queue[state.index]).toEqual(state.current);
    expect(new Set(state.queue.map((item: any) => item.id)).size).toBe(state.queue.length);
    await session.destroy();
  });
  it('safely replaces a new alternate at the current position after a pending queue edit', async () => {
    vi.useFakeTimers();
    const pending = deferred();
    const { session } = setup(pending);
    await session.setQueue([music({ id: 'before' }), music(), music({ id: 'tail' })], 1, { autoplay: true });
    await vi.advanceTimersByTimeAsync(2500);
    session.removeQueueItem('before');
    pending.resolve(alternate);
    await flush(); await flush();
    expect(session.getState()).toMatchObject({ index: 0, current: { id: 'alternate' } });
    expect(session.getState().queue.map((item: any) => item.id)).toEqual(['alternate', 'tail']);
    await session.destroy();
  });
  it('declines alternate adoption when the active item is no longer in the queue', async () => {
    vi.useFakeTimers();
    const pending = deferred();
    const { session, resolveStream } = setup(pending);
    await session.playItem(music());
    await vi.advanceTimersByTimeAsync(2500);
    await session.setQueue([music({ id: 'remaining' })], 0);
    expect(session.getState().index).toBe(-1);
    pending.resolve(alternate);
    await vi.advanceTimersByTimeAsync(10000);
    const state = session.getState();
    expect(state.queue.map((item: any) => item.id)).toEqual(['remaining']);
    expect(state.index).toBe(-1);
    expect(state.current.id).toBe('mu_1');
    expect(state.status).toBe('error');
    expect(resolveStream.mock.calls.every(([item]: any[]) => item.id !== 'alternate')).toBe(true);
    await session.destroy();
  });
  it('remaps shuffle visits by identity when an existing alternate shifts position', async () => {
    vi.useFakeTimers();
    const pending = deferred();
    const { session, audio } = setup(pending, { random: () => 0 });
    await session.setQueue([music({ id: 'visited' }), music(), alternate, music({ id: 'unvisited' })], 0, { autoplay: true, shuffle: true });
    await session.next();
    expect(session.getState().current.id).toBe('mu_1');
    await vi.advanceTimersByTimeAsync(2500);
    pending.resolve(alternate);
    await flush(); await flush();
    expect(session.getState()).toMatchObject({ index: 1, current: { id: 'alternate' } });
    audio.fire('ended');
    await flush(); await flush();
    expect(session.getState().current.id).toBe('unvisited');
    await session.destroy();
  });
});
