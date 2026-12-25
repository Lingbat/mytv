import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const { mountAudioDock }: any = await import(pathToFileURL(resolve("public/assets/audio-dock.js")).href);

class FakeNode extends EventTarget {
  tagName: string;
  attrs = new Map<string, string>();
  children: Array<FakeNode | string> = [];
  parentNode: FakeNode | null = null;
  value = "";
  listenerCounts = new Map<string, number>();
  style = { setProperty: vi.fn() };

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }

  get hidden() {
    return this.attrs.has("hidden");
  }

  set hidden(value: boolean) {
    if (value) this.attrs.set("hidden", "");
    else this.attrs.delete("hidden");
  }

  get className() {
    return this.attrs.get("class") ?? "";
  }

  set className(value: string) {
    this.attrs.set("class", String(value));
  }

  get textContent() {
    return this.children.map(child => child instanceof FakeNode ? child.textContent : child).join("");
  }

  set textContent(value: string) {
    for (const child of this.children) {
      if (child instanceof FakeNode) child.parentNode = null;
    }
    this.children = [];
    if (value) this.children.push(String(value));
  }

  setAttribute(name: string, value: unknown) {
    this.attrs.set(name, String(value));
  }

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
  }

  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) {
      if (item === null || item === undefined || item === false) continue;
      if (item instanceof FakeNode) {
        if (item.parentNode) item.parentNode.removeChild(item);
        item.parentNode = this;
        this.children.push(item);
      } else {
        this.children.push(String(item));
      }
    }
  }

  replaceChildren(...items: unknown[]) {
    for (const child of this.children) {
      if (child instanceof FakeNode) child.parentNode = null;
    }
    this.children = [];
    this.append(...items);
  }

  removeChild(child: FakeNode) {
    this.children = this.children.filter(item => item !== child);
    child.parentNode = null;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: any) {
    super.addEventListener(type, listener, options);
    if (listener) this.listenerCounts.set(type, (this.listenerCounts.get(type) || 0) + 1);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: any) {
    super.removeEventListener(type, listener, options);
    if (listener) this.listenerCounts.set(type, Math.max(0, (this.listenerCounts.get(type) || 0) - 1));
  }

  fire(type: string, init: Record<string, unknown> = {}) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    for (const [key, value] of Object.entries(init)) {
      Object.defineProperty(event, key, { value, configurable: true });
    }
    return this.dispatchEvent(event);
  }

  click() {
    this.fire("click");
  }

  focus() {
    this.fire("focus");
  }

  listenerTotal() {
    let total = 0;
    for (const count of this.listenerCounts.values()) total += count;
    return total;
  }
}

class FakeDocument extends FakeNode {
  body = new FakeNode("body");
  head = new FakeNode("head");
  defaultView = null;

  constructor() {
    super("#document");
  }

  createElement(tag: string) {
    return new FakeNode(tag);
  }

  createTextNode(text: string) {
    return text;
  }

  querySelector() {
    return null;
  }
}

function h(tag: string, attrs?: Record<string, any> | null, ...children: unknown[]) {
  const node = new FakeNode(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "hidden") node.hidden = Boolean(value);
    else if (key === "value") { node.value = String(value); node.setAttribute(key, String(value)); }
    else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, String(value));
  }
  node.append(...children);
  return node;
}

function walk(root: FakeNode, visit: (node: FakeNode) => void) {
  visit(root);
  for (const child of root.children) {
    if (child instanceof FakeNode) walk(child, visit);
  }
}

function all(root: FakeNode, predicate: (node: FakeNode) => boolean) {
  const found: FakeNode[] = [];
  walk(root, node => { if (predicate(node)) found.push(node); });
  return found;
}

function one(root: FakeNode, predicate: (node: FakeNode) => boolean) {
  const node = all(root, predicate)[0];
  if (!node) throw new Error("Fake DOM node not found");
  return node;
}

function byAction(root: FakeNode, action: string) {
  return one(root, node => node.getAttribute("data-audio-action") === action);
}

function byLabel(root: FakeNode, label: string) {
  return one(root, node => node.getAttribute("aria-label") === label);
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

function state(current: any = radio(), overrides: Record<string, any> = {}) {
  return {
    status: "playing",
    current,
    queue: current ? [current] : [],
    index: current ? 0 : -1,
    volume: 0.7,
    muted: false,
    streamId: current ? "str_1" : "",
    ...overrides,
  };
}

function createSession(initial = state(), mode: { immediate?: boolean; disableGetState?: boolean } = {}) {
  let current = initial;
  const listeners = new Set<(next: any) => void>();
  const unsubscribeSpies: Array<ReturnType<typeof vi.fn>> = [];
  let lastListener: ((next: any) => void) | null = null;

  const api: Record<string, any> = {
    subscribe: vi.fn((listener: (next: any) => void) => {
      lastListener = listener;
      listeners.add(listener);
      if (mode.immediate) listener(current);
      const off = vi.fn(() => { listeners.delete(listener); });
      unsubscribeSpies.push(off);
      return off;
    }),
    play: vi.fn(),
    pause: vi.fn(),
    stop: vi.fn(),
    selectStream: vi.fn(),
    previous: vi.fn(),
    next: vi.fn(),
    setVolume: vi.fn(),
    seek: vi.fn(),
  };
  if (!mode.disableGetState) api.getState = vi.fn(() => current);

  return {
    api,
    emit(next: any) {
      current = { ...current, ...next };
      for (const listener of [...listeners]) listener(current);
    },
    emitWithoutState() {
      for (const listener of [...listeners]) listener(undefined);
    },
    invokeCaptured(next: any) {
      lastListener?.(next);
    },
    get listener() {
      return lastListener;
    },
    get unsubscribeSpies() {
      return unsubscribeSpies;
    },
  };
}

function createLibrary(initial: { favorites?: string[]; available?: boolean } = {}) {
  const favorites = new Set(initial.favorites || []);
  const listeners = new Set<(event: any) => void>();
  const unsubscribeSpies: Array<ReturnType<typeof vi.fn>> = [];
  const library: Record<string, any> = {
    available: initial.available !== false,
    isFavorite: vi.fn((value: any) => {
      const id = typeof value === "string" ? value : value?.id;
      return Boolean(id && favorites.has(id));
    }),
    toggleFavorite: vi.fn((value: any) => {
      if (!library.available) return false;
      const id = typeof value === "string" ? value : value?.id;
      if (!id) return false;
      if (favorites.has(id)) {
        favorites.delete(id);
        library.emit();
        return false;
      }
      favorites.add(id);
      library.emit();
      return true;
    }),
    subscribe: vi.fn((listener: (event: any) => void) => {
      listeners.add(listener);
      const off = vi.fn(() => { listeners.delete(listener); });
      unsubscribeSpies.push(off);
      return off;
    }),
    setFavorite(id: string, favorite: boolean) {
      if (favorite) favorites.add(id);
      else favorites.delete(id);
    },
    emit() {
      const event = { kinds: ["musicFav"], available: library.available };
      for (const listener of [...listeners]) listener(event);
    },
    unsubscribeSpies,
  };
  return library;
}

function mount(initial = state(), options: Record<string, any> = {}, mode = {}) {
  const fake = createSession(initial, mode);
  const root = new FakeNode("div");
  const mounted = mountAudioDock(root, h, fake.api, options);
  const dock = one(root, node => node.getAttribute("data-audio-dock") === "true");
  const spacer = one(root, node => (node.getAttribute("class") || "").includes("audio-dock-spacer"));
  return { root, dock, spacer, fake, mounted };
}

afterEach(() => vi.unstubAllGlobals());

describe("mountAudioDock", () => {
  it("hides when there is no current item and renders from an immediate subscribe callback", () => {
    const empty = mount(state(null), {}, { immediate: true });
    expect(empty.dock.hidden).toBe(true);
    expect(empty.spacer.hidden).toBe(true);
    expect(empty.dock.getAttribute("data-audio-kind")).toBe("idle");
    expect(empty.dock.className).not.toContain("is-music");

    // A session that only supplies state through its immediate subscribe callback.
    const immediateFake = createSession(state(), { immediate: true, disableGetState: true });
    const immediateRoot = new FakeNode("div");
    const immediate = mountAudioDock(immediateRoot, h, immediateFake.api);
    const immediateDock = one(immediateRoot, node => node.getAttribute("data-audio-dock") === "true");
    expect(immediateDock.hidden).toBe(false);
    expect(one(immediateDock, node => node.getAttribute("class") === "audio-dock-title").textContent)
      .toBe("城市交通广播");
    expect(immediateDock.getAttribute("data-audio-kind")).toBe("radio");
    expect(immediateDock.className).not.toContain("is-music");
    expect(immediateFake.api.getState).toBeUndefined();
    immediate.destroy();
  });

  it("renders station metadata, falls back to text artwork, and omits live duration/progress/seek controls", () => {
    const { dock, spacer, root } = mount(state(), {}, { immediate: true });

    expect(dock.hidden).toBe(false);
    expect(spacer.hidden).toBe(false);
    expect(dock.getAttribute("data-status")).toBe("playing");
    expect(one(dock, node => node.getAttribute("class") === "audio-dock-title").textContent).toBe("城市交通广播");
    const status = one(dock, node => node.getAttribute("role") === "status");
    expect(status.textContent).toBe("正在播放");
    expect(status.getAttribute("aria-live")).toBe("polite");

    const fallback = one(dock, node => (node.getAttribute("class") || "").includes("audio-dock-artwork-fallback"));
    expect(fallback.textContent).toBe("城");
    expect(dock.textContent).not.toMatch(/\b\d{1,2}:\d{2}\b/);
    expect(all(dock, node => node.tagName === "PROGRESS" || node.getAttribute("role") === "progressbar")).toHaveLength(0);
    expect(all(dock, node => node.getAttribute("type") === "range" && node.getAttribute("aria-label") !== "音量")).toHaveLength(0);
    expect(all(dock, node => node.getAttribute("data-audio-action") === "seek")).toHaveLength(0);

    const artworkState = state(radio({ artwork: "/api/radio/art/1" }));
    const session = createSession(artworkState, { immediate: true });
    const host = new FakeNode("div");
    const api = mountAudioDock(host, h, session.api);
    const artDock = one(host, node => node.getAttribute("data-audio-dock") === "true");
    const img = one(artDock, node => node.tagName === "IMG");
    expect(img.getAttribute("src")).toBe("/api/radio/art/1");
    expect(root.children.length).toBeGreaterThanOrEqual(2);
    api.destroy();
  });

  it("shows a keyboard-accessible seek bar with aria-valuetext only for seekable music", async () => {
    const { dock, fake, mounted } = mount(
      state(music(), { duration: 225, currentTime: 65, streamId: "auto" }),
      {},
      { immediate: true },
    );
    try {
      const seek = byAction(dock, "seek");
      expect(seek.tagName).toBe("INPUT");
      expect(seek.getAttribute("type")).toBe("range");
      expect(seek.getAttribute("aria-label")).toBe("播放进度");
      expect(seek.getAttribute("min")).toBe("0");
      expect(seek.getAttribute("max")).toBe("225");
      expect(seek.getAttribute("aria-valuetext")).toBe("1:05 / 3:45");
      expect(seek.value).toBe("65");
      const wrapper = one(dock, node => (node.getAttribute("class") || "").includes("audio-dock-progress-wrap"));
      expect(wrapper.hidden).toBe(false);

      let focused = 0;
      seek.addEventListener("focus", () => { focused += 1; });
      seek.focus();
      expect(focused).toBe(1);

      fake.emit({ currentTime: 90, duration: 225 });
      expect(seek.value).toBe("90");
      expect(seek.getAttribute("aria-valuetext")).toBe("1:30 / 3:45");

      seek.value = "100";
      seek.fire("input");
      seek.fire("change");
      expect(fake.api.seek).toHaveBeenCalledTimes(1);
      expect(fake.api.seek).toHaveBeenCalledWith(100);

      seek.value = "999";
      seek.fire("change");
      expect(fake.api.seek).toHaveBeenLastCalledWith(225);
      expect(seek.getAttribute("aria-valuetext")).toBe("3:45 / 3:45");

      const css = await readFile(resolve("public/assets/audio-dock.css"), "utf8");
      expect(css).toContain(".audio-dock-progress");
      expect(css).toContain("--audio-progress");
      expect(css).toContain("audio-dock-progress-wrap[hidden]");
      expect(css).toContain(".audio-dock.is-music");
      expect(css).toContain('data-audio-kind="music"');
      expect(css).toContain('data-audio-action="favorite"');
    } finally {
      mounted.destroy();
    }
  });

  it("omits music progress for radio, non-seekable music, zero duration, and clears it on item switch", () => {
    const seekableRadio = radio({
      duration: 225,
      capabilities: { ...radio().capabilities, seekable: true },
    });
    const { dock, fake, mounted } = mount(
      state(seekableRadio, { duration: 225, currentTime: 50 }),
      {},
      { immediate: true },
    );
    try {
      expect(all(dock, node => node.getAttribute("data-audio-action") === "seek")).toHaveLength(0);
      expect(all(dock, node => node.getAttribute("type") === "range" && node.getAttribute("aria-label") !== "音量"))
        .toHaveLength(0);

      const nonSeekableMusic = music({
        capabilities: { ...music().capabilities, seekable: false },
      });
      fake.emit(state(nonSeekableMusic, { duration: 225, currentTime: 40 }));
      expect(all(dock, node => node.getAttribute("data-audio-action") === "seek")).toHaveLength(0);

      fake.emit(state(music(), { duration: 0, currentTime: 0 }));
      expect(all(dock, node => node.getAttribute("data-audio-action") === "seek")).toHaveLength(0);

      fake.emit(state(music(), { duration: 225, currentTime: 20 }));
      expect(all(dock, node => node.getAttribute("data-audio-action") === "seek")).toHaveLength(1);
      fake.emit(state(radio(), { duration: null, currentTime: 0 }));
      expect(all(dock, node => node.getAttribute("data-audio-action") === "seek")).toHaveLength(0);
      expect(dock.textContent).not.toMatch(/\b\d{1,2}:\d{2}\b/);
    } finally {
      mounted.destroy();
    }
  });

  it("switches to music dock mode with favorite, track controls, quality label and music open copy", () => {
    const first = music();
    const second = music({ id: "mu_2", title: "第二首", artist: "另一位歌手" });
    const library = createLibrary();
    const getLibrary = vi.fn(() => library);
    const onOpen = vi.fn();
    const { dock, fake, mounted } = mount(
      state(first, {
        queue: [first, second],
        index: 0,
        duration: 225,
        currentTime: 30,
        streamId: "128k",
      }),
      { document: new FakeDocument(), getLibrary, onOpen },
      { immediate: true },
    );
    try {
      expect(dock.getAttribute("data-audio-kind")).toBe("music");
      expect(dock.className).toContain("is-music");
      expect(getLibrary).toHaveBeenCalledTimes(1);
      expect(library.subscribe).toHaveBeenCalledTimes(1);

      const favorite = byAction(dock, "favorite");
      expect(favorite.hidden).toBe(false);
      expect(favorite.getAttribute("aria-pressed")).toBe("false");
      expect(favorite.getAttribute("aria-label")).toBe("收藏 夜曲");
      expect(favorite.getAttribute("title")).toBe("收藏 夜曲");
      expect(favorite.textContent).toBe("♡");

      favorite.click();
      expect(library.toggleFavorite).toHaveBeenCalledTimes(1);
      expect(library.toggleFavorite.mock.calls[0][0]).toMatchObject({ id: "mu_1", type: "music" });
      expect(favorite.getAttribute("aria-pressed")).toBe("true");
      expect(favorite.getAttribute("aria-label")).toBe("取消收藏 夜曲");
      expect(favorite.getAttribute("title")).toBe("取消收藏 夜曲");
      expect(favorite.textContent).toBe("♥");

      library.setFavorite("mu_1", false);
      library.emit();
      expect(favorite.getAttribute("aria-pressed")).toBe("false");
      expect(favorite.getAttribute("aria-label")).toBe("收藏 夜曲");
      expect(favorite.textContent).toBe("♡");

      expect(byAction(dock, "stop").hidden).toBe(true);
      expect(byAction(dock, "previous").hidden).toBe(false);
      expect(byAction(dock, "previous").getAttribute("aria-label")).toBe("上一首");
      expect(byAction(dock, "previous").getAttribute("title")).toBe("上一首");
      expect(byAction(dock, "next").hidden).toBe(false);
      expect(byAction(dock, "next").getAttribute("aria-label")).toBe("下一首");
      expect(byAction(dock, "next").getAttribute("title")).toBe("下一首");

      const streamWrap = one(dock, node => (node.getAttribute("class") || "").includes("audio-dock-stream"));
      const streamSelect = byAction(dock, "stream");
      expect(streamWrap.textContent).toContain("音质");
      expect(streamSelect.getAttribute("aria-label")).toBe("切换音质");
      const meta = one(dock, node => node.getAttribute("class") === "audio-dock-meta");
      expect(meta.textContent).toContain("周杰伦");
      expect(meta.textContent).toContain("十一月的萧邦");
      const open = byAction(dock, "open");
      expect(open.getAttribute("aria-label")).toBe("打开 夜曲");
      expect(open.getAttribute("title")).toBe("打开 夜曲");
      open.click();
      expect(onOpen).toHaveBeenCalledTimes(1);

      fake.emit({ current: first, queue: [first], index: 0 });
      expect(byAction(dock, "previous").hidden).toBe(true);
      expect(byAction(dock, "next").hidden).toBe(true);
      expect(byAction(dock, "next").getAttribute("disabled")).toBe("");
    } finally {
      mounted.destroy();
    }
  });

  it("disables favorites with a login/sync hint when the music library is unavailable", () => {
    const library = createLibrary({ available: false });
    const { dock, mounted } = mount(
      state(music()),
      { getLibrary: () => library },
      { immediate: true },
    );
    try {
      const favorite = byAction(dock, "favorite");
      expect(favorite.hidden).toBe(false);
      expect(favorite.getAttribute("disabled")).toBe("");
      expect(favorite.getAttribute("aria-label")).toContain("收藏 夜曲");
      expect(favorite.getAttribute("aria-label")).toContain("登录并开启同步后可收藏");
      expect(favorite.getAttribute("title")).toBe("登录并开启同步后可收藏");
      favorite.click();
      expect(library.toggleFavorite).not.toHaveBeenCalled();
    } finally {
      mounted.destroy();
    }

    const missing = mount(state(music()), { getLibrary: () => null }, { immediate: true });
    try {
      expect(byAction(missing.dock, "favorite").getAttribute("disabled")).toBe("");
      expect(byAction(missing.dock, "favorite").getAttribute("title")).toBe("登录并开启同步后可收藏");
    } finally {
      missing.mounted.destroy();
    }
  });

  it("keeps the music library lazy for idle/radio and restores radio controls when switching back", () => {
    const library = createLibrary();
    const getLibrary = vi.fn(() => library);
    const idle = mount(state(null), { getLibrary }, { immediate: true });
    expect(getLibrary).not.toHaveBeenCalled();
    expect(idle.dock.getAttribute("data-audio-kind")).toBe("idle");
    idle.mounted.destroy();

    const { dock, fake, mounted } = mount(state(radio()), { getLibrary }, { immediate: true });
    try {
      expect(getLibrary).not.toHaveBeenCalled();
      expect(dock.getAttribute("data-audio-kind")).toBe("radio");
      expect(byAction(dock, "favorite").hidden).toBe(true);
      expect(byAction(dock, "stop").hidden).toBe(false);
      expect(byAction(dock, "previous").getAttribute("aria-label")).toBe("上一台");
      expect(byAction(dock, "next").getAttribute("aria-label")).toBe("下一台");
      const streamWrap = one(dock, node => (node.getAttribute("class") || "").includes("audio-dock-stream"));
      expect(streamWrap.textContent).toContain("线路");
      expect(byAction(dock, "stream").getAttribute("aria-label")).toBe("切换线路");

      fake.emit(state(music()));
      expect(getLibrary).toHaveBeenCalledTimes(1);
      expect(dock.getAttribute("data-audio-kind")).toBe("music");
      expect(dock.className).toContain("is-music");
      expect(byAction(dock, "stop").hidden).toBe(true);
      expect(byAction(dock, "previous").getAttribute("aria-label")).toBe("上一首");
      expect(streamWrap.textContent).toContain("音质");

      fake.emit(state(radio()));
      expect(dock.getAttribute("data-audio-kind")).toBe("radio");
      expect(dock.className).not.toContain("is-music");
      expect(byAction(dock, "favorite").hidden).toBe(true);
      expect(byAction(dock, "stop").hidden).toBe(false);
      expect(byAction(dock, "previous").getAttribute("aria-label")).toBe("上一台");
      expect(byAction(dock, "next").getAttribute("aria-label")).toBe("下一台");
      expect(streamWrap.textContent).toContain("线路");
      expect(byAction(dock, "stream").getAttribute("aria-label")).toBe("切换线路");
    } finally {
      mounted.destroy();
    }
  });

  it("wires play, pause, stop and stream switching through session methods", () => {
    const { dock, fake, mounted } = mount(state(), {}, { immediate: true });
    try {
      expect(dock.getAttribute("data-audio-kind")).toBe("radio");
      expect(dock.className).not.toContain("is-music");
      expect(byAction(dock, "favorite").hidden).toBe(true);
      expect(byAction(dock, "stop").hidden).toBe(false);
      byAction(dock, "play").click();
      byAction(dock, "pause").click();
      byAction(dock, "stop").click();
      expect(fake.api.play).toHaveBeenCalledTimes(1);
      expect(fake.api.pause).toHaveBeenCalledTimes(1);
      expect(fake.api.stop).toHaveBeenCalledTimes(1);
      expect(byAction(dock, "previous").getAttribute("aria-label")).toBe("上一台");
      expect(byAction(dock, "next").getAttribute("aria-label")).toBe("下一台");

      const select = byAction(dock, "stream");
      expect(all(select, node => node.tagName === "OPTION").map(node => node.getAttribute("value")))
        .toEqual(["str_1", "str_2"]);
      select.value = "str_2";
      select.fire("change");
      expect(fake.api.selectStream).toHaveBeenCalledWith("str_2");

      const single = state(radio({ streams: [radio().streams[0]] }));
      fake.emit(single);
      const wrapper = one(dock, node => (node.getAttribute("class") || "").includes("audio-dock-stream"));
      expect(wrapper.hidden).toBe(true);
      expect(wrapper.textContent).toContain("线路");
      expect(byAction(dock, "stream").getAttribute("aria-label")).toBe("切换线路");
    } finally {
      mounted.destroy();
    }
  });

  it("collapses a stopped station into a floating launcher with hover, pinned and outside-click states", async () => {
    const fakeDoc = new FakeDocument();
    const { dock, spacer, fake, mounted } = mount(state(), { document: fakeDoc }, { immediate: true });
    try {
      const launcher = byAction(dock, "restore");
      const bar = one(dock, node => node.getAttribute("class") === "audio-dock-bar");
      const details = one(dock, node => node.getAttribute("class") === "audio-dock-details");
      let launcherFocused = 0;
      let playFocused = 0;
      launcher.addEventListener("focus", () => { launcherFocused += 1; });
      byAction(dock, "play").addEventListener("focus", () => { playFocused += 1; });

      // Playing keeps the familiar full-width dock.
      expect(dock.getAttribute("data-surface")).toBe("full");
      expect(launcher.hidden).toBe(true);
      expect(bar.hidden).toBe(false);
      expect(spacer.hidden).toBe(false);

      fake.emit({ status: "idle" });
      expect(dock.hidden).toBe(false);
      expect(dock.getAttribute("data-status")).toBe("idle");
      expect(dock.getAttribute("data-surface")).toBe("stopped");
      expect(dock.getAttribute("data-stopped-open")).toBe("false");
      expect(launcher.hidden).toBe(false);
      expect(launcher.getAttribute("aria-expanded")).toBe("false");
      expect(bar.hidden).toBe(true);
      expect(details.hidden).toBe(true);
      expect(spacer.hidden).toBe(true);
      expect(one(dock, node => node.getAttribute("role") === "status").textContent).toBe("已停止");

      // Hover expands the compact surface; leaving collapses it again.
      dock.fire("mouseenter");
      expect(dock.getAttribute("data-stopped-open")).toBe("true");
      expect(launcher.hidden).toBe(true);
      expect(bar.hidden).toBe(false);
      expect(details.hidden).toBe(false);
      dock.fire("mouseleave");
      expect(dock.getAttribute("data-stopped-open")).toBe("false");
      expect(launcher.hidden).toBe(false);
      expect(bar.hidden).toBe(true);

      // Clicking the launcher pins the panel open and moves focus to Play.
      launcher.click();
      expect(dock.getAttribute("data-stopped-open")).toBe("true");
      expect(launcher.getAttribute("aria-expanded")).toBe("true");
      expect(playFocused).toBe(1);

      // Escape closes it and returns focus to the launcher.
      dock.fire("keydown", { key: "Escape" });
      expect(dock.getAttribute("data-stopped-open")).toBe("false");
      expect(launcher.hidden).toBe(false);
      expect(launcherFocused).toBeGreaterThanOrEqual(1);

      // Keyboard-opened panels stay open while focus moves inside the dock, then close on focus exit.
      launcher.fire("click", { detail: 0 });
      expect(dock.getAttribute("data-stopped-open")).toBe("true");
      dock.fire("focusout", { relatedTarget: byAction(dock, "play") });
      expect(dock.getAttribute("data-stopped-open")).toBe("true");
      dock.fire("focusout", { relatedTarget: new FakeNode("button") });
      expect(dock.getAttribute("data-stopped-open")).toBe("false");

      // An outside pointer press also dismisses a pinned panel.
      launcher.click();
      expect(dock.getAttribute("data-stopped-open")).toBe("true");
      fakeDoc.fire("pointerdown", { target: new FakeNode("div") });
      expect(dock.getAttribute("data-stopped-open")).toBe("false");

      // Escape on the document collapses a hover-opened panel even without focus inside.
      dock.fire("mouseenter");
      expect(dock.getAttribute("data-stopped-open")).toBe("true");
      fakeDoc.fire("keydown", { key: "Escape" });
      expect(dock.getAttribute("data-stopped-open")).toBe("false");

      // Clicking Play inside the stopped panel resumes the full bar.
      launcher.click();
      byAction(dock, "play").click();
      expect(fake.api.play).toHaveBeenCalled();
      fake.emit({ status: "playing" });
      expect(dock.getAttribute("data-surface")).toBe("full");
      expect(launcher.hidden).toBe(true);
      expect(bar.hidden).toBe(false);
      expect(spacer.hidden).toBe(false);

      // Stopping again starts collapsed rather than remembering the pinned state.
      fake.emit({ status: "idle" });
      expect(dock.getAttribute("data-stopped-open")).toBe("false");
      expect(launcher.hidden).toBe(false);

      const css = await readFile(resolve("public/assets/audio-dock.css"), "utf8");
      expect(css).toContain('.audio-dock[data-surface="stopped"]');
      expect(css).toContain('.audio-dock-launcher');
      expect(css).toContain('data-stopped-open="true"');
    } finally {
      mounted.destroy();
    }
  });

  it("stops reserving dock space and fully hides when the queue is cleared from idle", () => {
    const { dock, spacer, fake, mounted } = mount(state(), {}, { immediate: true });
    try {
      fake.emit({ status: "idle" });
      expect(spacer.hidden).toBe(true);
      expect(dock.getAttribute("data-surface")).toBe("stopped");
      fake.emit({ status: "idle", current: null, queue: [], index: -1 });
      expect(dock.hidden).toBe(true);
      expect(spacer.hidden).toBe(true);
      expect(byAction(dock, "restore").hidden).toBe(true);
      expect(dock.getAttribute("data-audio-kind")).toBe("idle");
      expect(dock.className).not.toContain("is-music");
    } finally {
      mounted.destroy();
    }
  });

  it("shows previous and next controls in the collapsed bar only when the unified queue has multiple items", () => {
    const first = radio();
    const second = radio({ id: "rst_2", title: "第二台" });
    const initial = state(first, { queue: [first, second], index: 0 });
    const { dock, fake, mounted } = mount(initial, {}, { immediate: true });
    try {
      expect(byAction(dock, "previous").hidden).toBe(false);
      expect(byAction(dock, "next").hidden).toBe(false);
      byAction(dock, "next").click();
      byAction(dock, "previous").click();
      expect(fake.api.next).toHaveBeenCalledTimes(1);
      expect(fake.api.previous).toHaveBeenCalledTimes(1);

      fake.emit({ queue: [first], index: 0 });
      expect(byAction(dock, "previous").hidden).toBe(true);
      expect(byAction(dock, "next").hidden).toBe(true);
      expect(byAction(dock, "next").getAttribute("disabled")).toBe("");
    } finally {
      mounted.destroy();
    }
  });

  it("toggles play/pause with Space when audio is active and ignores editable targets", () => {
    const fakeDoc = new FakeDocument();
    const { fake, mounted } = mount(state(), { document: fakeDoc }, { immediate: true });
    try {
      const press = (target?: any) => {
        const event = new Event("keydown", { cancelable: true });
        Object.defineProperty(event, "code", { value: "Space" });
        Object.defineProperty(event, "key", { value: " " });
        if (target) Object.defineProperty(event, "target", { value: target });
        fakeDoc.dispatchEvent(event);
      };
      press();
      expect(fake.api.pause).toHaveBeenCalledTimes(1);
      fake.emit({ status: "paused" });
      press();
      expect(fake.api.play).toHaveBeenCalledTimes(1);
      const input = new FakeNode("input");
      press(input);
      expect(fake.api.pause).toHaveBeenCalledTimes(1);
      const button = new FakeNode("button");
      press(button);
      expect(fake.api.pause).toHaveBeenCalledTimes(1);
    } finally {
      mounted.destroy();
    }
  });

  it("opens a floating mini-player fallback and controls the same AudioSession", () => {
    const fakeDoc = new FakeDocument();
    const first = radio();
    const second = radio({ id: "rst_2", title: "第二台" });
    const { dock, fake, mounted } = mount(
      state(first, { queue: [first, second], index: 0 }),
      { document: fakeDoc },
      { immediate: true },
    );
    try {
      byAction(dock, "mini").click();
      const mini = one(fakeDoc.body, node => node.getAttribute("data-audio-mini-player") === "inline");
      expect(one(mini, node => node.getAttribute("class") === "audio-mini-title").textContent).toBe("城市交通广播");
      byAction(mini, "next").click();
      byAction(mini, "pause").click();
      expect(fake.api.next).toHaveBeenCalledTimes(1);
      expect(fake.api.pause).toHaveBeenCalledTimes(1);
      byAction(mini, "close").click();
      expect(fakeDoc.body.children).toHaveLength(0);
      expect(byAction(dock, "mini").getAttribute("aria-pressed")).toBe("false");
    } finally {
      mounted.destroy();
    }
  });

  it("keeps the floating mini-player in music mode with track labels and no radio stop", () => {
    const fakeDoc = new FakeDocument();
    const first = music();
    const second = music({ id: "mu_2", title: "第二首" });
    const { dock, fake, mounted } = mount(
      state(first, { queue: [first, second], index: 0 }),
      { document: fakeDoc, getLibrary: () => createLibrary() },
      { immediate: true },
    );
    try {
      byAction(dock, "mini").click();
      const mini = one(fakeDoc.body, node => node.getAttribute("data-audio-mini-player") === "inline");
      expect(mini.getAttribute("data-audio-kind")).toBe("music");
      expect(mini.className).toContain("is-music");
      expect(mini.getAttribute("aria-label")).toBe("音乐浮动小窗");
      expect(byAction(mini, "stop").hidden).toBe(true);
      expect(byAction(mini, "previous").getAttribute("aria-label")).toBe("上一首");
      expect(byAction(mini, "next").getAttribute("aria-label")).toBe("下一首");
      byAction(mini, "next").click();
      expect(fake.api.next).toHaveBeenCalledTimes(1);
      byAction(mini, "close").click();
      expect(fakeDoc.body.children).toHaveLength(0);
    } finally {
      mounted.destroy();
    }
  });

  it("uses Document Picture-in-Picture for the floating player when available", async () => {
    const fakeDoc = new FakeDocument();
    const pipDoc = new FakeDocument();
    const pipWindow = {
      document: pipDoc,
      close: vi.fn(),
      focus: vi.fn(),
      addEventListener: vi.fn(),
    };
    const dpip = { requestWindow: vi.fn(async () => pipWindow) };
    const { dock, fake, mounted } = mount(state(), { document: fakeDoc, documentPictureInPicture: dpip }, { immediate: true });
    try {
      byAction(dock, "mini").click();
      await Promise.resolve();
      await Promise.resolve();
      expect(dpip.requestWindow).toHaveBeenCalledWith({ width: 360, height: 132 });
      const mini = one(pipDoc.body, node => node.getAttribute("data-audio-mini-player") === "pip");
      expect(one(mini, node => node.getAttribute("class") === "audio-mini-title").textContent).toBe("城市交通广播");

      const space = new Event("keydown", { cancelable: true });
      Object.defineProperty(space, "code", { value: "Space" });
      Object.defineProperty(space, "key", { value: " " });
      pipDoc.dispatchEvent(space);
      expect(fake.api.pause).toHaveBeenCalledTimes(1);
      fake.emit({ status: "paused" });
      const spaceAgain = new Event("keydown", { cancelable: true });
      Object.defineProperty(spaceAgain, "code", { value: "Space" });
      Object.defineProperty(spaceAgain, "key", { value: " " });
      pipDoc.dispatchEvent(spaceAgain);
      expect(fake.api.play).toHaveBeenCalledTimes(1);

      byAction(mini, "close").click();
      expect(pipWindow.close).toHaveBeenCalledTimes(1);
      expect(byAction(dock, "mini").getAttribute("aria-pressed")).toBe("false");
    } finally {
      mounted.destroy();
    }
  });

  it("closes a late Document Picture-in-Picture window when the dock is destroyed mid-open", async () => {
    const fakeDoc = new FakeDocument();
    const pipDoc = new FakeDocument();
    let resolveWindow!: (value: any) => void;
    const pipWindow = {
      document: pipDoc,
      close: vi.fn(),
      focus: vi.fn(),
      addEventListener: vi.fn(),
    };
    const dpip = {
      requestWindow: vi.fn(() => new Promise(resolve => { resolveWindow = resolve as (value: any) => void; })),
    };
    const { dock, mounted } = mount(
      state(),
      { document: fakeDoc, documentPictureInPicture: dpip },
      { immediate: true },
    );
    byAction(dock, "mini").click();
    mounted.destroy();
    resolveWindow(pipWindow);
    await Promise.resolve();
    await Promise.resolve();
    expect(pipWindow.close).toHaveBeenCalledTimes(1);
    expect(pipDoc.body.children).toHaveLength(0);
  });

  it("updates volume through the session and reflects state changes", () => {
    const initial = state(undefined, { volume: 0.4 });
    const { dock, fake, mounted } = mount(initial, {}, { immediate: true });
    try {
      const volume = byAction(dock, "volume");
      expect(volume.getAttribute("aria-label")).toBe("音量");
      expect(volume.value).toBe("0.4");

      volume.value = "0.35";
      volume.fire("input");
      volume.fire("change");
      expect(fake.api.setVolume).toHaveBeenCalledTimes(1);
      expect(fake.api.setVolume).toHaveBeenCalledWith(0.35);

      fake.emit({ volume: 0.8 });
      expect(volume.value).toBe("0.8");
      expect(one(dock, node => (node.getAttribute("class") || "") === "audio-dock-volume-value").textContent)
        .toBe("80%");
    } finally {
      mounted.destroy();
    }
  });

  it("shows readable states for every playback condition", () => {
    const { dock, fake, mounted } = mount(state(), {}, { immediate: true });
    try {
      const expected: Record<string, string> = {
        playing: "正在播放",
        buffering: "正在缓冲",
        reconnecting: "正在重连",
        paused: "已暂停",
        error: "播放出错",
        unsupported: "不支持",
      };
      for (const [status, label] of Object.entries(expected)) {
        fake.emit({ status });
        expect(dock.getAttribute("data-status")).toBe(status);
        expect(dock.textContent).toContain(label);
        expect(all(dock, node => node.getAttribute("role") === "status")).toHaveLength(1);
      }
    } finally {
      mounted.destroy();
    }
  });

  it("starts as a mini bar on small viewports and expands with keyboard-accessible aria state", async () => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query.includes("max-width: 720px") })));
    const { dock, mounted } = mount(state(), {}, { immediate: true });
    try {
      const expand = byAction(dock, "expand");
      const details = one(dock, node => node.getAttribute("id") === expand.getAttribute("aria-controls"));
      expect(expand.getAttribute("aria-label")).toBe("展开完整控制");
      expect(expand.getAttribute("aria-expanded")).toBe("false");
      expect(expand.getAttribute("aria-pressed")).toBe("false");
      expect(details.hidden).toBe(true);

      expand.click();
      expect(expand.getAttribute("aria-label")).toBe("收起完整控制");
      expect(expand.getAttribute("aria-expanded")).toBe("true");
      expect(expand.getAttribute("aria-pressed")).toBe("true");
      expect(details.hidden).toBe(false);
      expect(byAction(dock, "volume").getAttribute("aria-label")).toBe("音量");

      dock.fire("keydown", { key: "Escape" });
      expect(details.hidden).toBe(true);
      expect(expand.getAttribute("aria-expanded")).toBe("false");

      const buttons = all(dock, node => node.tagName === "BUTTON");
      for (const button of buttons) expect(button.getAttribute("aria-label")).toBeTruthy();
      const css = await readFile(resolve("public/assets/audio-dock.css"), "utf8");
      expect(css).toContain("position: fixed");
      expect(css).toContain("@media (max-width: 720px)");
      expect(css).toContain("audio-dock-spacer");
      expect(css).toContain(":focus-visible");
    } finally {
      mounted.destroy();
    }
  });

  it("offers an optional accessible open action without changing the session contract", () => {
    const onOpen = vi.fn();
    const { dock, mounted } = mount(state(), { onOpen }, { immediate: true });
    try {
      const open = byAction(dock, "open");
      expect(open.tagName).toBe("BUTTON");
      expect(open.getAttribute("aria-label")).toBe("打开 城市交通广播");
      open.click();
      expect(onOpen).toHaveBeenCalledTimes(1);
    } finally {
      mounted.destroy();
    }
  });

  it("unsubscribes, removes listeners and timers, and ignores updates after destroy", () => {
    const { root, dock, fake, mounted } = mount(state(), {}, { immediate: true });
    expect(dock.listenerTotal()).toBeGreaterThan(0);

    mounted.destroy();
    expect(fake.unsubscribeSpies[0]).toHaveBeenCalledTimes(1);
    expect(dock.listenerTotal()).toBe(0);
    expect(root.children).toHaveLength(0);
    expect(all(dock, node => node.getAttribute("class") === "audio-dock-title")[0].textContent).toBe("城市交通广播");

    const titleBefore = one(dock, node => node.getAttribute("class") === "audio-dock-title").textContent;
    const statusBefore = one(dock, node => node.getAttribute("role") === "status").textContent;
    fake.invokeCaptured(state(radio({ title: "销毁后的更新" }), { status: "paused" }));
    fake.emit(state(radio({ title: "销毁后的更新" }), { status: "paused" }));
    expect(one(dock, node => node.getAttribute("class") === "audio-dock-title").textContent).toBe(titleBefore);
    expect(dock.textContent).toContain(statusBefore);

    mounted.destroy();
    expect(fake.unsubscribeSpies[0]).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes the music library and session on destroy and ignores late music updates", () => {
    const library = createLibrary();
    const { dock, fake, mounted } = mount(
      state(music()),
      { getLibrary: () => library },
      { immediate: true },
    );
    const titleNode = one(dock, node => node.getAttribute("class") === "audio-dock-title");
    expect(library.subscribe).toHaveBeenCalledTimes(1);

    mounted.destroy();
    expect(library.unsubscribeSpies[0]).toHaveBeenCalledTimes(1);
    expect(fake.unsubscribeSpies[0]).toHaveBeenCalledTimes(1);
    expect(dock.listenerTotal()).toBe(0);

    library.setFavorite("mu_1", true);
    library.emit();
    fake.invokeCaptured(state(music({ title: "销毁后的歌曲" }), { status: "paused" }));
    expect(titleNode.textContent).toBe("夜曲");
    expect(byAction(dock, "favorite").getAttribute("aria-pressed")).toBe("false");
  });

  it("keeps DOM construction and runtime side effects inside the provided session boundary", async () => {
    const source = await readFile(resolve("public/assets/audio-dock.js"), "utf8");
    expect(source).not.toMatch(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/);
    expect(source).not.toMatch(/\bdocument\.createElement\b/);
    expect(source).not.toMatch(/\bnew\s+(?:Audio|Hls)\b|\bAudioContext\b/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/\blocalStorage\b|\bsessionStorage\b/);
  });
});
