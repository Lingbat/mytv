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

  it("enters unsupported without retrying", async () => {
    vi.useFakeTimers();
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
    expect(unsupportedHarness.releaseLease).toHaveBeenCalledWith("lease-u", { keepalive: false });

    vi.useRealTimers();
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
