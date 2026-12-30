import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error Isolated browser pilot modules are intentionally outside the TS source build.
import { createChannelPilot, mountChannelPilot } from "../../scripts/direct-pilot/channels.js";
// @ts-expect-error Isolated browser pilot modules are intentionally outside the TS source build.
import { createAudioChannels } from "../../scripts/direct-pilot/audio-channels.js";
// @ts-expect-error Isolated browser pilot modules are intentionally outside the TS source build.
import { createVideoChannels } from "../../scripts/direct-pilot/video-channels.js";

const CSRF = "pilot-channel-csrf";
const MEDIA_ORIGIN = "https://media.pilot.example";
const PLANS = "/api/v2/playback/plans";
const RENEW = "/api/v2/playback/leases/renew";
const STOP = "/api/v2/playback/leases/stop";

const MEDIA = Object.freeze({
  audio: { path: "/tone.wav", engine: "html-media", format: "progressive" },
  video: { path: "/master.m3u8", engine: "mse", format: "hls" },
  "live-1": { path: "/live-1.m3u8", engine: "mse", format: "hls" },
  "live-2": { path: "/live-2.m3u8", engine: "mse", format: "hls" },
  "vod-1": { path: "/vod-1.m3u8", engine: "mse", format: "hls" },
  "vod-2": { path: "/vod-2.m3u8", engine: "mse", format: "hls" },
  "music-1": { path: "/music-1.wav", engine: "html-media", format: "progressive" },
  "music-2": { path: "/music-2.wav", engine: "html-media", format: "progressive" },
  "radio-1": { path: "/radio-1.wav", engine: "html-media", format: "progressive" },
  "radio-2": { path: "/radio-2.wav", engine: "html-media", format: "progressive" },
});

type Listener = (...args: any[]) => void;
type FetchCall = { url: string; init: any; body: any };

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeMediaElement {
  tagName = "VIDEO";
  src = "";
  crossOrigin = "";
  currentTime = 0;
  duration = 0;
  paused = true;
  hidden = false;
  error: { code?: number } | null = null;
  className = "";
  parentNode: any = null;
  children: any[] = [];
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Set<Listener>>();

  load = vi.fn(() => {});
  pause = vi.fn(() => { this.paused = true; });
  play = vi.fn(async () => { this.paused = false; });
  canPlayType = vi.fn((mime: string) => {
    return ["audio/wav", "audio/wave", "audio/x-wav"].includes(mime) ? "maybe" : "";
  });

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

  listenerCount(type?: string): number {
    if (type) return this.listeners.get(type)?.size ?? 0;
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "src") this.src = "";
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  closest(): null {
    return null;
  }

  appendChild(child: any): any {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  dispatch(type: string, event: any = {}): any {
    const results: any[] = [];
    for (const listener of Array.from(this.listeners.get(type) || [])) {
      results.push(listener(event));
    }
    return results.length === 1 ? results[0] : results;
  }
}

class FakeHls {
  static instances: FakeHls[] = [];
  static supported = true;
  static isSupported = vi.fn(() => FakeHls.supported);
  static Events = Object.freeze({ ERROR: "hlsError", MANIFEST_PARSED: "hlsManifestParsed" });

  config: any;
  media: any = null;
  source = "";
  destroyed = false;
  private readonly listeners = new Map<string, Set<Listener>>();

  attachMedia = vi.fn((media: any) => { this.media = media; });
  loadSource = vi.fn((url: string) => { this.source = url; });
  destroy = vi.fn(() => { this.destroyed = true; });

  constructor(config: any) {
    this.config = config;
    FakeHls.instances.push(this);
  }

  on(event: string, listener: Listener): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  emit(event: string, ...args: any[]): void {
    for (const listener of Array.from(this.listeners.get(event) || [])) listener(...args);
  }
}

function jsonResponse(body: unknown, status = 200): any {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn(async () => body),
  };
}

class PilotServer {
  maxSlots: number;
  calls: FetchCall[] = [];
  leases = new Map<string, { id: string; generation: number; itemId: string; active: boolean }>();
  nextId = 0;
  planOverride: ((call: FetchCall, base: () => any) => any) | null = null;
  deferManifest = false;
  manifestCalls: Array<{ url: string; init: any }> = [];

  constructor(maxSlots = 1) {
    this.maxSlots = maxSlots;
  }

  private makePlan(call: FetchCall, row: { id: string; generation: number; itemId: string }): any {
    const preset = (MEDIA as any)[row.itemId];
    const now = Date.now();
    return {
      version: 2,
      mediaPolicy: "strict-direct",
      planId: `plan-${row.id}-${row.generation}`,
      requestId: call.body.requestId,
      providerRevision: "r1",
      issuedAt: now - 1000,
      kind: "web-direct",
      startBefore: now + 60_000,
      lease: {
        id: row.id,
        generation: row.generation,
        renewAfter: now + 30_000,
        expiresAt: now + 60_000,
      },
      target: {
        engine: preset.engine,
        format: preset.format,
        url: `${MEDIA_ORIGIN}${preset.path}`,
        mediaOrigins: [MEDIA_ORIGIN],
      },
    };
  }

  private basePlan(call: FetchCall): any {
    const body = call.body;
    const itemId = body.media.itemId;
    if (!Object.prototype.hasOwnProperty.call(MEDIA, itemId)) {
      return jsonResponse({ version: 2, error: { code: "media_not_found", message: "not found" } }, 404);
    }
    if (body.replaces) {
      const row = this.leases.get(body.replaces.id);
      if (!row || !row.active || row.generation !== body.replaces.generation) {
        return jsonResponse({ version: 2, error: { code: "lease_conflict", message: "conflict" } }, 409);
      }
      row.generation += 1;
      row.itemId = itemId;
      return jsonResponse(this.makePlan(call, row));
    }
    const active = Array.from(this.leases.values()).filter((row) => row.active).length;
    if (active >= this.maxSlots) {
      return jsonResponse(
        { version: 2, error: { code: "rate_limited", message: "并发额度已满", requestId: body.requestId } },
        429,
      );
    }
    const row = { id: `lease-${++this.nextId}`, generation: 1, itemId, active: true };
    this.leases.set(row.id, row);
    return jsonResponse(this.makePlan(call, row));
  }

  install(): void {
    const mock = vi.fn((url: string, init: any) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      const call = { url, init, body };
      this.calls.push(call);
      if (typeof url === "string" && url.startsWith(`${MEDIA_ORIGIN}/`)) {
        this.manifestCalls.push({ url, init });
        if (this.deferManifest) {
          return new Promise((_resolve, reject) => {
            const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            if (init?.signal?.aborted) abort();
            else init?.signal?.addEventListener("abort", abort, { once: true });
          });
        }
        const bytes = new TextEncoder().encode("#EXTM3U\n");
        return Promise.resolve({
          ok: true,
          status: 200,
          url,
          redirected: false,
          headers: { get: () => null },
          arrayBuffer: async () => bytes.buffer,
        });
      }
      if (url === PLANS) {
        return Promise.resolve(this.planOverride ? this.planOverride(call, () => this.basePlan(call)) : this.basePlan(call));
      }
      if (url === RENEW) {
        const row = this.leases.get(body.lease.id);
        if (!row || !row.active || row.generation !== body.lease.generation) {
          return Promise.resolve(jsonResponse({ version: 2, error: { code: "lease_invalid", message: "invalid" } }, 403));
        }
        const now = Date.now();
        return Promise.resolve(jsonResponse({
          version: 2,
          lease: {
            id: row.id,
            generation: row.generation,
            renewAfter: now + 30_000,
            expiresAt: now + 60_000,
          },
        }));
      }
      if (url === STOP) {
        const row = this.leases.get(body.lease.id);
        if (row && row.active && row.generation === body.lease.generation) row.active = false;
        return Promise.resolve(jsonResponse({ version: 2, ok: true }));
      }
      return Promise.resolve(jsonResponse({ version: 2, error: { code: "unexpected_path", message: "unexpected" } }, 404));
    });
    vi.stubGlobal("fetch", mock);
  }

  callsTo(path: string): FetchCall[] {
    return this.calls.filter((call) => call.url === path);
  }

  activeLeases() {
    return Array.from(this.leases.values()).filter((row) => row.active);
  }
}

const pilots: any[] = [];

function track<T>(controller: T): T {
  pilots.push(controller);
  return controller;
}

function makePilot(
  server: PilotServer,
  element: FakeMediaElement,
  enabledChannels: string[],
  extra: Record<string, unknown> = {},
) {
  server.install();
  return track(createChannelPilot({
    element,
    csrf: CSRF,
    mediaOrigin: MEDIA_ORIGIN,
    Hls: FakeHls,
    enabledChannels,
    ...extra,
  }));
}

async function completePending(pending: Promise<any>, itemId: string, element: FakeMediaElement): Promise<any> {
  await flush(5);
  const preset = (MEDIA as any)[itemId];
  if (preset.engine === "html-media") {
    element.dispatch("playing");
  } else {
    const hls = [...FakeHls.instances].reverse().find((instance) => instance.media === element && !instance.destroyed);
    expect(hls, `Hls instance for ${itemId}`).toBeTruthy();
    hls!.emit(FakeHls.Events.MANIFEST_PARSED);
    await flush(2);
    element.dispatch("playing");
  }
  return pending;
}

function playItem(pilot: any, itemId: string, element: FakeMediaElement): Promise<any> {
  return completePending(pilot.play(itemId), itemId, element);
}

class FakeDomNode {
  tagName: string;
  children: any[] = [];
  parentNode: any = null;
  attributes = new Map<string, string>();
  textContent = "";
  className = "";
  value = "";
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes.set(name, String(value));
    if (name === "value") this.value = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild(child: any): any {
    if (child.parentNode && Array.isArray(child.parentNode.children)) {
      child.parentNode.children = child.parentNode.children.filter((node: any) => node !== child);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  remove(): void {
    const parent = this.parentNode;
    if (!parent) return;
    if (Array.isArray(parent.children)) {
      parent.children = parent.children.filter((node: any) => node !== this);
    }
    this.parentNode = null;
  }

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

  dispatch(type: string, event: any = {}): any {
    const results: any[] = [];
    for (const listener of Array.from(this.listeners.get(type) || [])) results.push(listener(event));
    return results.length === 1 ? results[0] : results;
  }
}

class FakeDocument {
  body = new FakeDomNode("body");
  video: FakeMediaElement;
  visibilityState = "visible";

  constructor(video?: FakeMediaElement) {
    this.video = video || new FakeMediaElement();
  }

  createElement(tag: string) {
    return tag.toLowerCase() === "video" ? new FakeMediaElement() : new FakeDomNode(tag);
  }

  querySelector(selector: string) {
    return selector === "video" ? this.video : null;
  }
}

function walk(node: any): any[] {
  const nodes = [node];
  for (const child of Array.isArray(node?.children) ? node.children : []) nodes.push(...walk(child));
  return nodes;
}

beforeEach(() => {
  FakeHls.instances.length = 0;
  FakeHls.supported = true;
  pilots.length = 0;
});

afterEach(async () => {
  for (const pilot of pilots.splice(0)) {
    try {
      if (typeof pilot.unmount === "function") await pilot.unmount();
      else await pilot.stop();
    } catch { /* best-effort test cleanup */ }
  }
  vi.unstubAllGlobals();
});

describe("channel pilot switches and shared atomic player", () => {
  it("defaults all four new channels off, keeps legacy ids, and rejects private or arbitrary input", async () => {
    const server = new PilotServer(2);
    const element = new FakeMediaElement();
    const pilot = makePilot(server, element, []);

    expect(pilot.snapshot().enabledChannels).toEqual([]);
    for (const itemId of ["live-1", "vod-1", "music-1", "radio-1"]) {
      await expect(pilot.play(itemId)).rejects.toMatchObject({ code: "channel_disabled" });
    }
    await expect(pilot.play("private-live-1")).rejects.toMatchObject({ code: "private_rejected" });
    await expect(pilot.play("vod-1", { scope: "private" })).rejects.toMatchObject({ code: "private_rejected" });
    for (const itemId of ["https://evil.example/live-1.m3u8", "../live-1", { itemId: "live-1" }]) {
      await expect(pilot.play(itemId)).rejects.toMatchObject({ code: "invalid_item" });
    }
    expect(server.calls).toHaveLength(0);

    await playItem(pilot, "audio", element);
    expect(pilot.snapshot()).toMatchObject({ channel: "audio", itemId: "audio", active: true });
    await playItem(pilot, "video", element);
    expect(pilot.snapshot()).toMatchObject({ channel: "video", itemId: "video", active: true });
    expect(server.callsTo(PLANS).map((call) => call.body.media.itemId)).toEqual(["audio", "video"]);
  });

  it("validates options and enabled channel names", () => {
    const element = new FakeMediaElement();
    const base = { element, csrf: CSRF, mediaOrigin: MEDIA_ORIGIN, Hls: FakeHls };
    expect(() => createChannelPilot({ ...base, mediaOrigin: "http://media.pilot.example" }))
      .toThrow(expect.objectContaining({ code: "invalid_options" }));
    expect(() => createChannelPilot({ ...base, enabledChannels: "live" }))
      .toThrow(expect.objectContaining({ code: "invalid_options" }));
    expect(() => createChannelPilot({ ...base, enabledChannels: ["live", "private"] }))
      .toThrow(expect.objectContaining({ code: "invalid_options" }));
    expect(() => createChannelPilot({ ...base, csrf: "" }))
      .toThrow(expect.objectContaining({ code: "invalid_options" }));
  });

  it("opens switches independently and enforces the selected list before fetching", async () => {
    const server = new PilotServer(2);
    const element = new FakeMediaElement();
    const pilot = makePilot(server, element, ["live", "music", "live"]);
    expect(pilot.snapshot().enabledChannels).toEqual(["live", "music"]);

    await playItem(pilot, "live-1", element);
    await pilot.stop();
    await expect(pilot.play("vod-1")).rejects.toMatchObject({ code: "channel_disabled" });
    await expect(pilot.play("radio-1")).rejects.toMatchObject({ code: "channel_disabled" });
    expect(server.callsTo(PLANS).map((call) => call.body.media.itemId)).toEqual(["live-1"]);
    await playItem(pilot, "music-1", element);
    expect(pilot.snapshot()).toMatchObject({ channel: "music", itemId: "music-1" });
    const nextMusic = pilot.next();
    await completePending(nextMusic, "music-2", element);
    expect(pilot.snapshot()).toMatchObject({ channel: "music", itemId: "music-2" });
    const wrapMusic = pilot.next();
    await completePending(wrapMusic, "music-1", element);
    expect(pilot.snapshot()).toMatchObject({ channel: "music", itemId: "music-1" });
    expect(server.callsTo(PLANS).map((call) => call.body.media.itemId))
      .toEqual(["live-1", "music-1", "music-2", "music-1"]);
  });

  it("switches across adapters through one shared player without stopping first or mixing progress", async () => {
    const server = new PilotServer(2);
    const element = new FakeMediaElement();
    const pilot = makePilot(server, element, ["live", "vod", "music", "radio"]);

    element.duration = 60;
    await playItem(pilot, "vod-1", element);
    element.currentTime = 18;
    element.dispatch("timeupdate");
    expect(pilot.snapshot().video).toMatchObject({
      status: "playing",
      current: { id: "vod-1" },
      currentTime: 18,
      duration: 60,
    });

    await playItem(pilot, "music-1", element);
    expect(server.callsTo(STOP)).toHaveLength(0);
    expect(server.callsTo(PLANS)[1].body.replaces).toEqual({ id: "lease-1", generation: 1 });
    expect(pilot.snapshot()).toMatchObject({ channel: "music", itemId: "music-1" });
    expect(pilot.snapshot().video).toMatchObject({
      status: "idle",
      current: { id: "vod-1" },
      currentTime: 18,
      duration: 60,
    });

    element.duration = 12;
    element.currentTime = 3;
    element.dispatch("timeupdate");
    await flush(2);
    expect(pilot.snapshot().video).toMatchObject({ status: "idle", currentTime: 18, duration: 60 });
    expect(pilot.snapshot().audio).toMatchObject({ status: "playing", current: { id: "music-1" }, currentTime: 3 });

    element.duration = 60;
    element.currentTime = 0;
    await playItem(pilot, "vod-1", element);
    expect(server.callsTo(STOP)).toHaveLength(0);
    expect(server.callsTo(PLANS)[2].body.replaces).toEqual({ id: "lease-1", generation: 2 });
    expect(element.currentTime).toBe(18);
    expect(pilot.snapshot()).toMatchObject({ channel: "vod", itemId: "vod-1", active: true });
    expect(pilot.snapshot().audio).toMatchObject({
      status: "idle",
      current: { id: "music-1" },
      currentTime: 3,
      duration: 12,
    });
    expect(pilot.snapshot().video).toMatchObject({ status: "playing", currentTime: 18, duration: 60 });

    await pilot.stop();
    const stops = server.callsTo(STOP);
    expect(stops).toHaveLength(1);
    expect(stops[0].body.lease).toEqual({ id: "lease-1", generation: 3 });
  });

  it("hands off a late main plan to the newest cross-channel request without stopping or overwriting it", async () => {
    const server = new PilotServer(2);
    let releaseLive: (() => void) | undefined;
    server.planOverride = (call, base) => {
      if (call.body.media.itemId === "live-1" && !call.body.replaces) {
        return new Promise((resolve) => {
          releaseLive = () => resolve(base());
        });
      }
      return base();
    };
    const element = new FakeMediaElement();
    const pilot = makePilot(server, element, ["live", "music"]);

    const livePending = pilot.play("live-1");
    const liveRejected = expect(livePending).rejects.toMatchObject({ code: "cancelled" });
    await flush(3);
    expect(pilot.snapshot()).toMatchObject({ channel: "live", itemId: "live-1" });

    const musicPending = pilot.play("music-1");
    await flush(3);
    expect(pilot.snapshot()).toMatchObject({ channel: "music", itemId: "music-1" });
    releaseLive!();
    await liveRejected;
    for (let index = 0; index < 20 && !element.src.endsWith("/music-1.wav"); index += 1) await flush(2);
    expect(element.src).toBe(`${MEDIA_ORIGIN}/music-1.wav`);
    element.dispatch("playing");
    await musicPending;

    expect(server.callsTo(PLANS)).toHaveLength(2);
    expect(server.callsTo(PLANS)[1].body.replaces).toEqual({ id: "lease-1", generation: 1 });
    expect(server.callsTo(STOP)).toHaveLength(0);
    expect(pilot.snapshot()).toMatchObject({ channel: "music", itemId: "music-1", active: true });
    expect(pilot.snapshot().video).toMatchObject({ status: "idle", current: { id: "live-1" } });
  });
});

describe("channel pilot controls and adapter boundaries", () => {
  it("exposes audio controls, updates unified state after next, and gates cross-channel actions", async () => {
    const server = new PilotServer(2);
    const element = new FakeMediaElement();
    element.duration = 12;
    const pilot = makePilot(server, element, ["vod", "music", "radio"]);

    await playItem(pilot, "music-1", element);
    expect(pilot.seek(2)).toBe(true);
    expect(element.currentTime).toBe(2);
    await pilot.pause();
    expect(pilot.snapshot()).toMatchObject({ channel: "music", itemId: "music-1", status: "paused" });
    await pilot.resume();
    expect(pilot.snapshot()).toMatchObject({ channel: "music", itemId: "music-1", status: "playing" });

    const nextPending = pilot.next();
    await completePending(nextPending, "music-2", element);
    expect(pilot.snapshot()).toMatchObject({ channel: "music", itemId: "music-2" });
    expect(pilot.snapshot().audio).toMatchObject({ index: 1, current: { id: "music-2" } });

    element.duration = 60;
    await playItem(pilot, "vod-1", element);
    const planCount = server.callsTo(PLANS).length;
    await expect(pilot.pause()).rejects.toMatchObject({ code: "channel_mismatch" });
    await expect(pilot.next()).rejects.toMatchObject({ code: "channel_mismatch" });
    expect(pilot.previewNext()).toMatchObject({ id: "vod-2" });
    expect(server.callsTo(PLANS)).toHaveLength(planCount);
  });

  it("filters disabled audio channels before next() calls play", async () => {
    const player = { play: vi.fn(async (_itemId: string) => {}), stop: vi.fn(async () => {}), seek: vi.fn() };
    const element = new FakeMediaElement();

    const musicOnly = createAudioChannels({ player, element, enabledChannels: ["music"] });
    expect((await musicOnly.next()).current.id).toBe("music-1");
    player.play.mockClear();
    await musicOnly.play("music-1");
    expect((await musicOnly.next()).current.id).toBe("music-2");
    expect((await musicOnly.next()).current.id).toBe("music-1");
    await expect(musicOnly.play("radio-1")).rejects.toMatchObject({ code: "channel_disabled" });
    expect(player.play.mock.calls.map((call) => call[0])).toEqual(["music-1", "music-2", "music-1"]);

    player.play.mockClear();
    const radioOnly = createAudioChannels({ player, element, enabledChannels: ["radio"] });
    expect((await radioOnly.next()).current.id).toBe("radio-1");
    expect((await radioOnly.next()).current.id).toBe("radio-2");
    expect((await radioOnly.next()).current.id).toBe("radio-1");
    expect(player.play.mock.calls.map((call) => call[0])).toEqual(["radio-1", "radio-2", "radio-1"]);

    player.play.mockClear();
    const none = createAudioChannels({ player, element, enabledChannels: [] });
    await expect(none.next()).rejects.toMatchObject({ code: "channel_disabled" });
    expect(player.play).not.toHaveBeenCalled();
  });

  it("detach invalidates pending adapter responses, clears state to idle, and never stops the shared player", async () => {
    const opening = deferred();
    const player = {
      play: vi.fn(() => opening.promise),
      stop: vi.fn(async () => {}),
      seek: vi.fn(),
    };
    const element = new FakeMediaElement();
    const video = createVideoChannels({ player, element, enabledChannels: ["vod"] });
    const pending = video.play("vod-1");
    const detached = video.detach();
    expect(detached).toMatchObject({ status: "idle", current: { id: "vod-1" } });
    expect(player.stop).not.toHaveBeenCalled();
    opening.resolve();
    await pending;
    expect(video.snapshot().status).toBe("idle");

    const audioOpening = deferred();
    player.play = vi.fn(() => audioOpening.promise);
    const audio = createAudioChannels({ player, element, enabledChannels: ["music"] });
    const starting = audio.play("music-1");
    expect(audio.detach()).toMatchObject({ status: "idle", current: { id: "music-1" } });
    expect(player.stop).not.toHaveBeenCalled();
    audioOpening.resolve();
    await starting;
    expect(audio.snapshot().status).toBe("idle");
  });
});

describe("live split screen and quota handling", () => {
  it("opens a separate live player on another element, closes it independently, and recycles on leave or stop", async () => {
    const server = new PilotServer(2);
    const main = new FakeMediaElement();
    const extra = new FakeMediaElement();
    const pilot = makePilot(server, main, ["live", "vod"]);
    await playItem(pilot, "live-1", main);
    const mainHls = [...FakeHls.instances].find((instance) => instance.media === main)!;

    await expect(pilot.openSplit(extra, "vod-1")).rejects.toMatchObject({ code: "split_live_only" });
    await expect(pilot.openSplit(main, "live-2")).rejects.toMatchObject({ code: "split_same_element" });
    await expect(pilot.openSplit(extra, "https://evil.example/live.m3u8")).rejects.toMatchObject({ code: "invalid_item" });

    const opening = pilot.openSplit(extra, "live-2");
    await flush(5);
    const splitHls = [...FakeHls.instances].reverse().find((instance) => instance.media === extra && !instance.destroyed);
    expect(splitHls).toBeTruthy();
    expect(splitHls).not.toBe(mainHls);
    expect(mainHls.destroy).not.toHaveBeenCalled();
    splitHls!.emit(FakeHls.Events.MANIFEST_PARSED);
    await flush(2);
    extra.dispatch("playing");
    await opening;
    expect(pilot.snapshot().split).toMatchObject({ itemId: "live-2", channel: "live", active: true });
    expect(server.callsTo(PLANS)[1].body.replaces).toBeUndefined();
    expect(server.activeLeases()).toHaveLength(2);

    await pilot.closeSplit();
    expect(pilot.snapshot().split).toBeNull();
    expect(pilot.snapshot()).toMatchObject({ channel: "live", itemId: "live-1", active: true });
    expect(server.activeLeases().map((row) => row.itemId)).toEqual(["live-1"]);
    expect(mainHls.destroy).not.toHaveBeenCalled();

    const reopen = pilot.openSplit(extra, "live-2");
    await flush(5);
    const secondSplitHls = [...FakeHls.instances].reverse().find((instance) => instance.media === extra && !instance.destroyed)!;
    secondSplitHls.emit(FakeHls.Events.MANIFEST_PARSED);
    await flush(2);
    extra.dispatch("playing");
    await reopen;

    await playItem(pilot, "vod-1", main);
    expect(pilot.snapshot().split).toBeNull();
    expect(secondSplitHls.destroy).toHaveBeenCalled();
    expect(server.activeLeases().map((row) => row.itemId)).toEqual(["vod-1"]);

    await playItem(pilot, "live-2", main);
    const finalOpen = pilot.openSplit(extra, "live-1");
    await flush(5);
    const finalSplitHls = [...FakeHls.instances].reverse().find((instance) => instance.media === extra && !instance.destroyed)!;
    finalSplitHls.emit(FakeHls.Events.MANIFEST_PARSED);
    await flush(2);
    extra.dispatch("playing");
    await finalOpen;
    expect(server.activeLeases()).toHaveLength(2);

    await pilot.stop();
    expect(server.activeLeases()).toHaveLength(0);
    expect(pilot.snapshot()).toMatchObject({ active: false, split: null });
  });

  it("propagates quota failure explicitly without touching the main lease or picture", async () => {
    const server = new PilotServer(1);
    const main = new FakeMediaElement();
    const extra = new FakeMediaElement();
    const pilot = makePilot(server, main, ["live"]);
    await playItem(pilot, "live-1", main);
    const mainHls = [...FakeHls.instances].find((instance) => instance.media === main)!;
    const stopsBefore = server.callsTo(STOP).length;

    await expect(pilot.openSplit(extra, "live-2")).rejects.toMatchObject({
      code: "rate_limited",
      status: 429,
    });
    expect(server.callsTo(STOP)).toHaveLength(stopsBefore);
    expect(mainHls.destroy).not.toHaveBeenCalled();
    expect(server.activeLeases().map((row) => row.itemId)).toEqual(["live-1"]);
    expect(pilot.snapshot()).toMatchObject({ channel: "live", itemId: "live-1", active: true, split: null });
  });

  it("reclaims a late split lease after closeSplit while the main live picture stays intact", async () => {
    const server = new PilotServer(2);
    let releaseSplit: (() => void) | undefined;
    server.planOverride = (call, base) => {
      if (call.body.media.itemId === "live-2" && !call.body.replaces) {
        return new Promise((resolve) => {
          releaseSplit = () => resolve(base());
        });
      }
      return base();
    };
    const main = new FakeMediaElement();
    const extra = new FakeMediaElement();
    const pilot = makePilot(server, main, ["live"]);
    await playItem(pilot, "live-1", main);
    const mainHls = [...FakeHls.instances].find((instance) => instance.media === main)!;

    const opening = pilot.openSplit(extra, "live-2");
    const openingRejected = expect(opening).rejects.toMatchObject({ code: "cancelled" });
    await flush(5);
    expect(releaseSplit).toBeTypeOf("function");
    await pilot.closeSplit();
    releaseSplit!();
    await openingRejected;
    await flush(20);

    expect(server.activeLeases().map((row) => row.itemId)).toEqual(["live-1"]);
    expect(server.callsTo(STOP)).toHaveLength(1);
    expect(mainHls.destroy).not.toHaveBeenCalled();
    expect(pilot.snapshot()).toMatchObject({ channel: "live", itemId: "live-1", active: true, split: null });
  });
});

describe("explicit VOD prefetch", () => {
  it("does not prefetch by default and only prefetches while vod-1 is stably playing", async () => {
    const server = new PilotServer(2);
    const element = new FakeMediaElement();
    element.duration = 60;
    const pilot = makePilot(server, element, ["vod", "music"]);

    await expect(pilot.prefetchNext()).rejects.toMatchObject({ code: "not_playing" });
    await playItem(pilot, "vod-1", element);
    expect(server.callsTo(PLANS)).toHaveLength(1);
    expect(server.manifestCalls).toHaveLength(0);
    expect(pilot.snapshot().prefetch).toBe(false);

    const result = await pilot.prefetchNext();
    expect(result).toMatchObject({ ok: true, bytes: 8 });
    expect(server.callsTo(PLANS).some((call) => call.body.media.itemId === "vod-2")).toBe(true);
    expect(server.manifestCalls).toHaveLength(1);
    expect(server.manifestCalls[0].url).toBe(`${MEDIA_ORIGIN}/vod-2.m3u8`);
    expect(server.manifestCalls[0].init).toMatchObject({ credentials: "omit", mode: "cors" });
    expect(server.activeLeases().map((row) => row.itemId)).toEqual(["vod-1"]);
    expect(pilot.snapshot().prefetch).toBe(false);

    await playItem(pilot, "vod-2", element);
    expect(await pilot.prefetchNext()).toBeNull();
    expect(server.manifestCalls).toHaveLength(1);
    await playItem(pilot, "music-1", element);
    await expect(pilot.prefetchNext()).rejects.toMatchObject({ code: "channel_mismatch" });
  });

  it("aborts an in-flight prefetch on cross-channel switch, seek, and stop", async () => {
    {
      const server = new PilotServer(2);
      server.deferManifest = true;
      const element = new FakeMediaElement();
      const pilot = makePilot(server, element, ["vod", "music"]);
      await playItem(pilot, "vod-1", element);
      const pending = pilot.prefetchNext();
      for (let index = 0; index < 30 && server.manifestCalls.length === 0; index += 1) await flush(2);
      const signal = server.manifestCalls[0].init.signal;
      expect(signal.aborted).toBe(false);
      await playItem(pilot, "music-1", element);
      await expect(pending).resolves.toMatchObject({ ok: false, reason: "aborted" });
      expect(signal.aborted).toBe(true);
      expect(server.activeLeases().map((row) => row.itemId)).toEqual(["music-1"]);
    }
    {
      const server = new PilotServer(2);
      server.deferManifest = true;
      const element = new FakeMediaElement();
      element.duration = 60;
      const pilot = makePilot(server, element, ["vod"]);
      await playItem(pilot, "vod-1", element);
      const pending = pilot.prefetchNext();
      for (let index = 0; index < 30 && server.manifestCalls.length === 0; index += 1) await flush(2);
      const signal = server.manifestCalls[0].init.signal;
      const seeking = pilot.seek(1);
      await expect(pending).resolves.toMatchObject({ ok: false, reason: "aborted" });
      expect(signal.aborted).toBe(true);
      await seeking;
      expect(server.activeLeases().map((row) => row.itemId)).toEqual(["vod-1"]);
    }
    {
      const server = new PilotServer(2);
      server.deferManifest = true;
      const element = new FakeMediaElement();
      const pilot = makePilot(server, element, ["vod"]);
      await playItem(pilot, "vod-1", element);
      const pending = pilot.prefetchNext();
      for (let index = 0; index < 30 && server.manifestCalls.length === 0; index += 1) await flush(2);
      const signal = server.manifestCalls[0].init.signal;
      await pilot.stop();
      await expect(pending).resolves.toMatchObject({ ok: false, reason: "aborted" });
      expect(signal.aborted).toBe(true);
      expect(server.activeLeases()).toHaveLength(0);
    }
  });
});

describe("mountChannelPilot local panel", () => {
  it("reuses the page video, never autoplays, renders Chinese grouped controls and short safe state", async () => {
    const server = new PilotServer(2);
    const video = new FakeMediaElement();
    const doc = new FakeDocument(video);
    vi.stubGlobal("document", doc);
    server.install();

    const controller = track(mountChannelPilot({
      csrf: CSRF,
      mediaOrigin: MEDIA_ORIGIN,
      Hls: FakeHls,
      enabledChannels: ["live", "music"],
    }));
    expect(controller.snapshot().enabledChannels).toEqual(["live", "music"]);
    expect(server.calls).toHaveLength(0);
    expect(video.play).not.toHaveBeenCalled();
    expect(FakeHls.instances).toHaveLength(0);

    const nodes = walk(doc.body);
    const panel = nodes.find((node) => node.getAttribute?.("data-direct-pilot") === "channels");
    expect(panel).toBeTruthy();
    const groups = nodes.filter((node) => node.getAttribute?.("data-pilot-group"));
    expect(groups.map((node) => node.getAttribute("data-pilot-group"))).toEqual([
      "play", "control", "prefetch", "split",
    ]);
    expect(groups.map((node) => node.children[0].textContent)).toEqual([
      "频道播放", "播放控制", "点播预取", "直播副屏",
    ]);
    for (const group of groups) {
      const row = group.children[1];
      expect(row.style.flexWrap).toBe("wrap");
    }

    const playButtons = nodes.filter((node) => node.getAttribute?.("data-pilot-play"));
    expect(playButtons.map((node) => node.getAttribute("data-pilot-play"))).toEqual([
      "video", "audio", "live-1", "live-2", "music-1", "music-2",
    ]);
    expect(playButtons.map((node) => node.textContent)).toEqual([
      "播放 原视频", "播放 原音频", "播放 直播 1", "播放 直播 2", "播放 音乐 1", "播放 音乐 2",
    ]);
    for (const button of nodes.filter((node) => node.tagName === "BUTTON")) {
      expect(button.style.minHeight).toBe("44px");
      expect(button.style.minWidth).toBe("44px");
    }
    expect(nodes.some((node) => node.getAttribute?.("data-pilot-split") === "live-1")).toBe(true);
    expect(nodes.some((node) => node.getAttribute?.("data-pilot-play") === "vod-1")).toBe(false);
    expect(nodes.some((node) => node.getAttribute?.("data-pilot-play") === "radio-1")).toBe(false);

    const status = nodes.find((node) => node.getAttribute?.("data-pilot-status"));
    const details = nodes.find((node) => node.tagName === "DETAILS");
    const raw = nodes.find((node) => node.getAttribute?.("data-pilot-raw-status"));
    expect(status.textContent).toBe("未播放");
    expect(details.getAttribute("open")).toBeNull();
    expect(raw.textContent).not.toContain("http");
    expect(raw.textContent).not.toContain("queue");
    expect(raw.textContent).not.toContain("sourceId");
    expect(raw.textContent).not.toContain("token");

    const musicButton = playButtons.find((node) => node.getAttribute("data-pilot-play") === "music-1")!;
    const click = musicButton.dispatch("click");
    await flush(5);
    expect(server.callsTo(PLANS)).toHaveLength(1);
    video.dispatch("playing");
    await click;
    expect(controller.snapshot()).toMatchObject({ channel: "music", itemId: "music-1", active: true });
    expect(status.textContent).toBe("播放中：音乐 1");
    expect(details.getAttribute("open")).toBeNull();

    const splitButton = walk(doc.body).find((node) => node.getAttribute?.("data-pilot-split") === "live-1")!;
    const openingSplit = splitButton.dispatch("click");
    await flush(5);
    const splitVideo = walk(doc.body).find((node) => node.tagName === "VIDEO" && node !== video);
    expect(splitVideo).toBeTruthy();
    const splitHls = [...FakeHls.instances].reverse().find((instance) => instance.media === splitVideo && !instance.destroyed);
    expect(splitHls).toBeTruthy();
    splitHls!.emit(FakeHls.Events.MANIFEST_PARSED);
    await flush(2);
    splitVideo!.dispatch("playing");
    await openingSplit;
    expect(splitVideo!.hidden).toBe(false);

    const closeSplit = walk(doc.body).find((node) => node.getAttribute?.("data-pilot-close-split"))!;
    await closeSplit.dispatch("click");
    expect(splitVideo!.hidden).toBe(true);
    expect(splitVideo!.getAttribute("hidden")).toBe("");
    expect(controller.snapshot().split).toBeNull();
  });

  it("unmounts panel and media listeners cleanly across repeated mounts", async () => {
    const server = new PilotServer(2);
    const video = new FakeMediaElement();
    const doc = new FakeDocument(video);
    vi.stubGlobal("document", doc);
    server.install();
    const mountOptions = {
      csrf: CSRF,
      mediaOrigin: MEDIA_ORIGIN,
      Hls: FakeHls,
      enabledChannels: ["live", "music"],
    };
    const panels = () => walk(doc.body).filter(
      (node) => node.getAttribute?.("data-direct-pilot") === "channels",
    );

    const first = mountChannelPilot(mountOptions);
    expect(typeof first.unmount).toBe("function");
    expect(panels()).toHaveLength(1);
    expect(video.listenerCount()).toBeGreaterThan(0);

    const playing = first.play("live-1");
    await flush(5);
    const hls = [...FakeHls.instances].reverse().find(
      (instance) => instance.media === video && !instance.destroyed,
    )!;
    hls.emit(FakeHls.Events.MANIFEST_PARSED);
    await flush(2);
    video.dispatch("playing");
    await playing;
    expect(server.activeLeases()).toHaveLength(1);

    const unmounting = first.unmount();
    expect(panels()).toHaveLength(0);
    await unmounting;
    expect(first.snapshot()).toMatchObject({ active: false, split: null });
    expect(server.activeLeases()).toHaveLength(0);
    expect(hls.destroy).toHaveBeenCalled();
    expect(video.listenerCount()).toBe(0);

    await first.unmount();
    expect(video.listenerCount()).toBe(0);

    const second = mountChannelPilot(mountOptions);
    expect(panels()).toHaveLength(1);
    expect(video.listenerCount()).toBeGreaterThan(0);
    await second.unmount();
    expect(panels()).toHaveLength(0);
    expect(video.listenerCount()).toBe(0);
  });

  it("reports short Chinese preview and explicit prefetch results without dumping raw state", async () => {
    const server = new PilotServer(2);
    const video = new FakeMediaElement();
    const doc = new FakeDocument(video);
    vi.stubGlobal("document", doc);
    server.install();

    const controller = track(mountChannelPilot({
      csrf: CSRF,
      mediaOrigin: MEDIA_ORIGIN,
      Hls: FakeHls,
      enabledChannels: ["vod"],
    }));
    const playButton = walk(doc.body).find((node) => node.getAttribute?.("data-pilot-play") === "vod-1");
    const playClick = playButton.dispatch("click");
    await flush(5);
    const hls = [...FakeHls.instances].reverse().find((instance) => instance.media === video && !instance.destroyed)!;
    hls.emit(FakeHls.Events.MANIFEST_PARSED);
    await flush(2);
    video.dispatch("playing");
    await playClick;

    const previewButton = walk(doc.body).find((node) => node.getAttribute?.("data-pilot-preview"));
    await previewButton.dispatch("click");
    const previewResult = walk(doc.body).find((node) => node.getAttribute?.("data-pilot-preview-result"));
    expect(previewResult.textContent).toBe("下一项：点播 2");

    const prefetchButton = walk(doc.body).find((node) => node.getAttribute?.("data-pilot-prefetch"));
    await prefetchButton.dispatch("click");
    const prefetchResult = walk(doc.body).find((node) => node.getAttribute?.("data-pilot-prefetch-result"));
    expect(prefetchResult.textContent).toBe("预取完成（8 字节）");
    expect(controller.snapshot()).toMatchObject({ channel: "vod", itemId: "vod-1", active: true });
    const raw = walk(doc.body).find((node) => node.getAttribute?.("data-pilot-raw-status"));
    expect(raw.textContent).not.toContain("http");
    expect(raw.textContent).not.toContain("token");
  });
});
