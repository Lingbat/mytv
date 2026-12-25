import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountMusic, buildMusicItem, formatMusicDuration } = await import(
  pathToFileURL(resolve("public/assets/music.js")).href
);

const read = (path: string) => readFileSync(resolve(path), "utf8");
const index = read("public/index.html");
const app = read("public/assets/app.js");
const musicSource = read("public/assets/music.js");
const musicCss = read("public/assets/music.css");
const radioIntegration = read("tests/unit/radio-integration.test.ts");

afterEach(() => {
  vi.useRealTimers();
});

class FakeNode extends EventTarget {
  tagName: string;
  children: Array<FakeNode | string> = [];
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  parentNode: FakeNode | null = null;
  hidden = false;
  disabled = false;
  value = "";
  focused = false;
  private text = "";

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }

  get className(): string {
    return this.attributes.get("class") || "";
  }

  set className(value: string) {
    this.attributes.set("class", String(value));
  }

  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const write = (values: string[]) => { this.className = values.join(" "); };
    return {
      add: (...items: string[]) => {
        const next = names();
        for (const item of items) if (!next.includes(item)) next.push(item);
        write(next);
      },
      remove: (...items: string[]) => write(names().filter(item => !items.includes(item))),
      contains: (item: string) => names().includes(item),
    };
  }

  setAttribute(name: string, value: unknown) {
    const key = String(name);
    const next = String(value);
    this.attributes.set(key, next);
    if (key === "value") this.value = next;
    if (key === "hidden") this.hidden = true;
    if (key === "disabled") this.disabled = true;
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string) {
    return this.attributes.has(name);
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === "hidden") this.hidden = false;
    if (name === "disabled") this.disabled = false;
  }

  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) {
      if (item === null || item === undefined || item === false) continue;
      if (item instanceof FakeNode) {
        item.parentNode = this;
        this.children.push(item);
      } else {
        this.children.push(String(item));
      }
    }
  }

  replaceChildren(...items: unknown[]) {
    this.children = [];
    this.text = "";
    this.append(...items);
  }

  get textContent(): string {
    if (this.children.length) {
      return this.children.map(child => (typeof child === "string" ? child : child.textContent)).join("");
    }
    return this.text;
  }

  set textContent(value: unknown) {
    this.children = [];
    this.text = String(value ?? "");
  }

  focus() {
    this.focused = true;
  }

  click() {
    this.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
  }

  override dispatchEvent(event: Event) {
    if (!event.bubbles) return super.dispatchEvent(event);
    let current: FakeNode | null = this;
    while (current) {
      Object.defineProperty(event, "target", { value: this, configurable: true });
      Object.defineProperty(event, "currentTarget", { value: current, configurable: true });
      EventTarget.prototype.dispatchEvent.call(current, event);
      current = current.parentNode;
    }
    return !event.defaultPrevented;
  }
}

function fakeH(tag: string, attrs?: Record<string, unknown> | null, ...children: unknown[]) {
  const node = new FakeNode(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = String(value);
    else if (key === "text") node.textContent = String(value);
    else if (key === "dataset") node.dataset = { ...(value as Record<string, string>) };
    else if (key === "on") {
      for (const [event, handler] of Object.entries(value as Record<string, EventListener>)) {
        node.addEventListener(event, handler);
      }
    } else if (key === "value") {
      node.value = String(value);
      node.setAttribute("value", value);
    } else if (key === "hidden") {
      node.hidden = Boolean(value);
      if (value) node.setAttribute("hidden", "");
    } else if (key === "disabled") {
      node.disabled = Boolean(value);
      if (value) node.setAttribute("disabled", "");
    } else if (value === true) {
      node.setAttribute(key, "");
    } else {
      node.setAttribute(key, String(value));
    }
  }
  node.append(...children);
  return node;
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const matches: FakeNode[] = [];
  const walk = (node: FakeNode) => {
    if (predicate(node)) matches.push(node);
    for (const child of node.children) if (child instanceof FakeNode) walk(child);
  };
  walk(root);
  return matches;
}

function byAttr(root: FakeNode, name: string, value?: string) {
  return findAll(root, node => {
    const actual = node.getAttribute(name);
    return value === undefined ? actual !== null : actual === value;
  });
}

function byAction(root: FakeNode, action: string) {
  return byAttr(root, "data-music-action", action)[0];
}

function fire(node: FakeNode, type: string, props: Record<string, unknown> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(event, key, { value, configurable: true });
  }
  node.dispatchEvent(event);
  return event;
}

async function settle(rounds = 10) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

const TRACKS = [
  {
    id: "mu_track_1",
    protocol: "lx",
    platform: "qishui",
    trackId: "7711446756395255843",
    title: "起风了",
    artist: "买辣椒也用券",
    album: "起风了",
    artwork: "https://img.example/cover-1.jpg",
    durationMs: 269000,
    qualities: ["128k", "320k"],
  },
  {
    id: "mu_track_2",
    protocol: "lx",
    platform: "tx",
    trackId: "102442116",
    title: "夜曲",
    artist: "周杰伦",
    album: "十一月的萧邦",
    artwork: "",
    durationMs: 226000,
    qualities: ["128k"],
  },
];

function requestInfo(path: string, init?: any) {
  const url = new URL(String(path), "https://mytv.test");
  return { path: url.pathname, params: url.searchParams, raw: String(path), init };
}

function requestCalls(api: any, pathname: string) {
  return (api.mock.calls as any[][])
    .map(call => requestInfo(call[0], call[1]))
    .filter(call => call.path === pathname);
}

function createSession(initial: any = null) {
  let status = initial ? "paused" : "idle";
  let current: any = initial;
  let queue: any[] = initial ? [initial] : [];
  let index = initial ? 0 : -1;
  const listeners = new Set<(state: any) => void>();
  const unsubscribe = vi.fn();
  const snapshot = () => ({ status, current, queue, index });
  const emit = () => {
    for (const listener of [...listeners]) listener(snapshot());
  };
  const getState = vi.fn(() => snapshot());
  const subscribe = vi.fn((listener: any) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      unsubscribe();
    };
  });
  const setQueue = vi.fn(async (items: any[], nextIndex: number, _options?: any) => {
    queue = Array.isArray(items) ? items.slice() : [];
    index = Number.isInteger(nextIndex) ? nextIndex : 0;
    current = queue[index] || null;
    status = "playing";
    emit();
  });
  const playItem = vi.fn(async (item: any) => {
    queue = [item];
    index = 0;
    current = item;
    status = "playing";
    emit();
  });
  const pause = vi.fn(async () => {
    status = "paused";
    emit();
  });
  const play = vi.fn(async () => {
    status = "playing";
    emit();
  });
  const setStatus = (next: string) => {
    status = next;
    emit();
  };
  return { getState, subscribe, setQueue, playItem, pause, play, setStatus, emit, unsubscribe, listeners };
}

function createLibrary(initial: { favorites?: any[]; recents?: any[]; available?: boolean } = {}) {
  let favorites = (initial.favorites || []).slice();
  let recents = (initial.recents || []).slice();
  const listeners = new Set<(event: any) => void>();
  const notify = (kind: string) => {
    for (const listener of [...listeners]) listener({ kinds: [kind], available: initial.available !== false });
  };
  const isFavorite = vi.fn((id: any) => favorites.some(item => item.id === (typeof id === "string" ? id : id?.id)));
  const getFavorites = vi.fn(() => favorites.map(item => ({ ...item })));
  const getRecent = vi.fn(() => recents.map(item => ({ ...item })));
  const toggleFavorite = vi.fn((item: any) => {
    const existed = favorites.some(entry => entry.id === item.id);
    if (existed) favorites = favorites.filter(entry => entry.id !== item.id);
    else favorites = [{ ...item }, ...favorites];
    notify("musicFav");
    return !existed;
  });
  const recordRecent = vi.fn((item: any) => {
    recents = [{ ...item }, ...recents.filter(entry => entry.id !== item.id)];
    notify("musicRecent");
    return true;
  });
  const subscribe = vi.fn((listener: any) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  return {
    available: initial.available !== false,
    getFavorites,
    getRecent,
    isFavorite,
    toggleFavorite,
    recordRecent,
    subscribe,
  };
}

function makeApi(overrides: any = {}) {
  return vi.fn(async (path: string, init?: any) => {
    const { path: pathname, params } = requestInfo(path, init);
    if (pathname === "/api/music/search") {
      if (overrides.searchError) throw overrides.searchError;
      if (typeof overrides.search === "function") return overrides.search(params, init);
      return overrides.search ?? { items: TRACKS, hasMore: false, total: 2 };
    }
    if (pathname === "/api/music/playlists") {
      if (overrides.playlistsError) throw overrides.playlistsError;
      return overrides.playlists ?? { playlists: [] };
    }
    if (pathname.startsWith("/api/music/playlists/")) {
      if (overrides.playlistError) throw overrides.playlistError;
      const id = decodeURIComponent(pathname.slice("/api/music/playlists/".length));
      if (typeof overrides.playlist === "function") return overrides.playlist(id);
      return overrides.playlist ?? {
        playlist: {
          id,
          title: "深夜电台",
          description: "适合睡前的安静歌单",
          cover: "",
          updatedAt: "2026-12-25T00:00:00.000Z",
          tracks: TRACKS,
        },
      };
    }
    throw new Error("unexpected request " + path);
  });
}

function mountWith(options: any = {}) {
  const root = new FakeNode("main");
  const session = options.session || createSession();
  const library = "library" in options ? options.library : createLibrary();
  const api = options.api || makeApi(options.apiOverrides || {});
  const view = mountMusic(root as any, fakeH as any, api as any, session as any, {
    initial: options.initial || null,
    library,
  });
  return { root, api, session, library, view };
}

function searchForm(root: FakeNode) {
  return findAll(root, node => node.tagName === "FORM")[0];
}

function searchInput(root: FakeNode) {
  return byAttr(root, "aria-label", "搜索音乐")[0] as FakeNode;
}

function platformSelect(root: FakeNode) {
  return byAttr(root, "aria-label", "音乐平台")[0] as FakeNode;
}

function tabButton(root: FakeNode, tab: string) {
  return byAttr(root, "data-music-tab", tab)[0];
}

function trackRows(root: FakeNode) {
  return byAttr(root, "data-music-id");
}

function trackButton(root: FakeNode, id: string) {
  return byAttr(root, "data-music-track", id)[0];
}

function favoriteButton(root: FakeNode, id: string) {
  return byAttr(root, "data-music-favorite", id)[0];
}

async function submitSearch(root: FakeNode, value: string) {
  const input = searchInput(root);
  input.value = value;
  fire(input, "input");
  fire(searchForm(root), "submit");
  await settle();
}

async function openTab(root: FakeNode, tab: string) {
  fire(tabButton(root, tab), "click");
  await settle();
}

/* ================================ 静态接线 ================================ */

describe("music page wiring", () => {
  it("在电台与遥控之间加入音乐导航并接入 music.css", () => {
    const nav = index.slice(
      index.indexOf('<nav class="primary-nav"'),
      index.indexOf("</nav>", index.indexOf('<nav class="primary-nav"')),
    );
    const live = nav.indexOf("直播");
    const vod = nav.indexOf("点播");
    const radio = nav.indexOf("电台");
    const music = nav.indexOf("音乐");
    const remote = nav.indexOf("遥控");
    expect(live).toBeGreaterThanOrEqual(0);
    expect(live).toBeLessThan(vod);
    expect(vod).toBeLessThan(radio);
    expect(radio).toBeLessThan(music);
    expect(music).toBeLessThan(remote);
    expect(nav).toContain('id="nav-music" href="/music" data-link');
    expect(index).toContain('<link rel="stylesheet" href="/assets/music.css">');
    expect(index).toContain('id="audio-dock-root"');
    expect(index.indexOf('id="audio-dock-root"')).toBeGreaterThan(index.indexOf('id="app"'));
  });

  it("app.js 注册 /music 路由、顶栏高亮、快照恢复与清理生命周期", () => {
    expect(app).toContain("import {mountMusic} from './music.js';");
    expect(app).toContain("if (path === '/music') {");
    expect(app).toContain("document.title = '音乐 · MyTV';");
    expect(app).toContain("appRoot.replaceChildren(renderTopbar('music'), main);");
    expect(app).toContain("mountMusic(main, h, apiRequest, session, {");
    expect(app).toContain("library: ensureMusicLibrary(),");
    expect(app).toContain("musicNavigation = mount;");
    expect(app).toContain("if (musicNavigation === mount) musicNavigation = null;");
    expect(app).toContain("try { mount.destroy?.(); } catch { /* keep navigation usable */ }");
    expect(app).toContain("if (active === 'music') {");
    expect(app).toContain("byId('nav-music',bar)");
    expect(app).toContain("if (route === '/music' && renderedRoute === route && musicNavigation) {");
    expect(app).toContain("renderRoute({fromHistory: true, musicSnapshot: snapshot.music || null});");
    expect(app).toContain("await musicNavigation.restore(snapshot.music || null);");
  });

  it("app.js 复用全局 AudioSession，音乐收藏/最近走 AudioLibrary music kinds，退出/换号清理", () => {
    expect(app).toContain("function ensureMusicLibrary()");
    expect(app).toContain("musicLibrary = createAudioLibrary({");
    expect(app).toContain("kinds: { favorite: 'musicFav', recent: 'musicRecent', queue: 'musicQueue' },");
    expect(app).toContain("types: ['music'],");
    expect(app).toContain("musicLibrary.restoreQueue?.()");
    expect(app).toContain("try { musicLibrary?.destroy?.(); } catch { /* ignore music library cleanup */ }");
    const dispose = app.slice(app.indexOf("function disposeAudio()"), app.indexOf("function ensureAudioSession()"));
    expect(dispose).toContain("disposeAudioLibrary();");
    expect(dispose).toContain("audioSession?.destroy?.()");
    expect(app).toContain("disposeAudio();");
    expect(app).toContain("function ensureAudioDock()");
    expect(app).toContain("getLibrary: () => ensureMusicLibrary(),");
    expect(app).toContain("current.type === 'music' ? '/music' : '/radio'");
    const report = app.slice(app.indexOf("function reportPlaybackStart(kind)"), app.indexOf("async function apiRequest"));
    expect(report).toContain("kind !== 'radio' && kind !== 'music'");
    expect(app).not.toContain("createAudioSession({ resolveStream: (item, {streamId");
  });

  it("music.js 不新建播放器、不写敏感存储，只调用契约内 API", () => {
    for (const forbidden of [
      "localStorage",
      "sessionStorage",
      "document.cookie",
      "indexedDB",
      "new Audio",
      "createElement('audio')",
      'createElement("audio")',
      "innerHTML",
    ]) {
      expect(musicSource, forbidden).not.toContain(forbidden);
    }
    expect(musicSource).toContain("/api/music/search");
    expect(musicSource).toContain("/api/music/playlists");
    expect(musicSource).toContain("session.setQueue");
    expect(musicSource).toContain("toggleFavorite");
    expect(musicSource).toContain("recordRecent");
    expect(musicSource).toContain("getFavorites");
    expect(musicSource).toContain("getRecent");
    expect(musicSource).toContain("isLive: false");
    expect(musicSource).toContain("seekable: true");
    expect(musicSource).toContain("hasQualityOptions: true");
    expect(musicSource).toContain("hasAlternativeStreams: false");
    expect(musicSource).toContain("音乐解析服务暂不可用");
    expect(musicSource).toContain("id: 'auto'");
    expect(musicSource).not.toContain("/api/play");
    expect(musicSource).not.toContain("/p/");
  });

  it("music.css 限定在 .music-page、包含焦点可见与移动端布局", () => {
    expect(musicCss).toContain(".music-page");
    expect(musicCss).toContain(":focus-visible");
    expect(musicCss).toContain("@media (max-width: 760px)");
    expect(musicCss).toContain("env(safe-area-inset-bottom");
    expect(musicCss).toContain(".music-workspace");
    expect(musicCss).toContain("grid-template-columns: minmax(148px, 184px) minmax(0, 1fr)");
    expect(musicCss).toContain("overflow-x: auto");
    expect(musicCss).not.toMatch(/(^|\n)\s*body\s*\{/);
  });

  it("0.15 radio 集成测试已更新为包含音乐入口的四段导航断言", () => {
    expect(radioIntegration).toContain('id="nav-music" href="/music" data-link');
    expect(radioIntegration).not.toContain("且 0.14 不开放音乐入口");
  });
});

/* ================================ 纯函数 ================================ */

describe("music item helpers", () => {
  it("把搜索曲目转换为 4.3 AudioItem 契约", () => {
    const item = buildMusicItem(TRACKS[0]);
    expect(item).toMatchObject({
      id: "mu_track_1",
      type: "music",
      title: "起风了",
      artist: "买辣椒也用券",
      album: "起风了",
      artwork: "https://img.example/cover-1.jpg",
      duration: 269,
      sourceId: "music:qishui",
      sourceItemId: "7711446756395255843",
      isLive: false,
      capabilities: {
        seekable: true,
        hasLyrics: false,
        hasQualityOptions: true,
        hasAlternativeStreams: false,
      },
    });
    expect(item.streams[0]).toEqual({ id: "auto", codec: "", bitrateKbps: null, protocol: "progressive", hls: false });
    expect(item.streams.map((stream: any) => stream.id)).toEqual(["auto", "128k", "320k"]);
    expect(item.streams[1].bitrateKbps).toBe(128);
  });

  it("可从收藏/最近保存的 AudioItem 还原并保留音质流", () => {
    const saved = buildMusicItem({
      id: "mu_track_2",
      type: "music",
      title: "夜曲",
      artist: "周杰伦",
      album: "十一月的萧邦",
      duration: 226,
      sourceId: "music:tx",
      sourceItemId: "102442116",
      streams: [{ id: "auto" }, { id: "128k" }, { id: "320k" }],
    });
    expect(saved.streams.map((stream: any) => stream.id)).toEqual(["auto", "128k", "320k"]);
    expect(saved.sourceId).toBe("music:tx");
    expect(saved.duration).toBe(226);
  });

  it("格式化时长并拒绝不安全封面地址", () => {
    expect(formatMusicDuration(269000)).toBe("4:29");
    expect(formatMusicDuration(226000)).toBe("3:46");
    expect(formatMusicDuration(0)).toBe("--:--");
    const unsafe = buildMusicItem({ ...TRACKS[0], artwork: "javascript:alert(1)" });
    expect(unsafe.artwork).toBe("");
  });
});

/* ================================ 页面行为 ================================ */

describe("music view", () => {
  it("默认进入音乐首页、显示五个栏目并加载共享歌单，不发起搜索请求", async () => {
    const { root, api, session, library, view } = mountWith();
    await settle();
    expect(root.textContent).toContain("音乐");
    expect(searchForm(root)).toBeTruthy();
    expect(searchInput(root).getAttribute("type")).toBe("search");
    expect(byAttr(root, "data-music-tab").map(node => node.getAttribute("data-music-tab"))).toEqual([
      "home",
      "search",
      "playlists",
      "favorites",
      "recent",
    ]);
    expect(tabButton(root, "home").getAttribute("aria-selected")).toBe("true");
    expect(tabButton(root, "home").getAttribute("aria-current")).toBe("page");
    expect(tabButton(root, "search").getAttribute("aria-current")).toBeNull();
    expect(tabButton(root, "home").getAttribute("role")).toBe("tab");
    expect(byAttr(root, "role", "tabpanel")[0].getAttribute("id")).toBe("music-panel");
    expect(byAttr(root, "data-music-home")).toHaveLength(1);
    expect(root.textContent).toContain("音乐首页");
    expect(requestCalls(api, "/api/music/search")).toHaveLength(0);
    expect(requestCalls(api, "/api/music/playlists")).toHaveLength(1);
    expect(session.subscribe).toHaveBeenCalledTimes(1);
    expect(library.subscribe).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("首页全空时显示欢迎与搜索引导，点击后进入搜索并聚焦输入框", async () => {
    const { root, api, view } = mountWith();
    await settle();
    expect(byAttr(root, "data-music-home-welcome")).toHaveLength(1);
    expect(root.textContent).toContain("欢迎来到 MyTV 音乐");
    expect(root.textContent).toContain("搜索音乐");
    const cta = byAction(root, "home-search");
    expect(cta).toBeTruthy();
    fire(cta, "click");
    await settle();
    expect(tabButton(root, "search").getAttribute("aria-selected")).toBe("true");
    expect(tabButton(root, "search").getAttribute("aria-current")).toBe("page");
    expect(tabButton(root, "home").getAttribute("aria-current")).toBeNull();
    expect(searchInput(root).focused).toBe(true);
    expect(root.textContent).toContain("搜索全站曲库");
    expect(requestCalls(api, "/api/music/search")).toHaveLength(0);
    view.destroy();
  });

  it("首页按现有数据展示继续播放、最近收听、我的收藏与共享歌单", async () => {
    const playing = buildMusicItem(TRACKS[0]);
    const recentTracks = [
      playing,
      ...Array.from({ length: 7 }, (_, index) => ({
        ...playing,
        id: "mu_recent_" + (index + 1),
        title: "最近歌曲 " + (index + 1),
      })),
    ];
    const library = createLibrary({
      favorites: [buildMusicItem(TRACKS[1])],
      recents: recentTracks,
    });
    const session = createSession(playing);
    const playlistApi = makeApi({
      playlists: {
        playlists: [{
          id: "pl_1",
          title: "深夜电台",
          description: "适合睡前的安静歌单",
          cover: "",
          trackCount: 2,
          updatedAt: "2026-12-25T00:00:00.000Z",
        }],
      },
    });
    const { root, view } = mountWith({ session, library, api: playlistApi });
    await settle(20);

    for (const kind of ["continue", "recent", "favorites", "playlists"]) {
      expect(byAttr(root, "data-music-home-section", kind)).toHaveLength(1);
    }
    expect(byAttr(root, "data-music-home-welcome")).toHaveLength(0);
    expect(byAttr(root, "data-music-home-section", "continue")[0].textContent).toContain("起风了");
    expect(byAttr(root, "data-music-home-section", "recent")[0].textContent).toContain("起风了");
    expect(byAttr(byAttr(root, "data-music-home-section", "recent")[0], "data-music-id")).toHaveLength(6);
    expect(byAttr(root, "data-music-home-section", "recent")[0].textContent).toContain("最近 6 首");
    expect(byAttr(root, "data-music-home-section", "favorites")[0].textContent).toContain("夜曲");
    expect(byAttr(root, "data-music-home-section", "playlists")[0].textContent).toContain("深夜电台");

    const playingRows = byAttr(root, "data-music-id", "mu_track_1");
    expect(playingRows).toHaveLength(2);
    for (const row of playingRows) expect(row.className).toContain("is-current");

    const continueSection = byAttr(root, "data-music-home-section", "continue")[0];
    const continueButton = findAll(continueSection, node => node.getAttribute("data-music-track") === "mu_track_1")[0];
    fire(continueButton, "click");
    await settle();
    expect(session.play).toHaveBeenCalledTimes(1);
    expect(session.setQueue).not.toHaveBeenCalled();
    for (const row of byAttr(root, "data-music-id", "mu_track_1")) {
      expect(row.className).toContain("is-playing");
    }

    fire(byAttr(root, "data-music-playlist", "pl_1")[0], "click");
    await settle(20);
    expect(tabButton(root, "playlists").getAttribute("aria-selected")).toBe("true");
    expect(tabButton(root, "playlists").getAttribute("aria-current")).toBe("page");
    expect(requestCalls(playlistApi, "/api/music/playlists/pl_1")).toHaveLength(1);
    expect(root.textContent).toContain("适合睡前的安静歌单");
    expect(byAction(root, "playlist-back")).toBeTruthy();
    view.destroy();
  });

  it("首页继续播放仅在当前播放项为音乐时显示", async () => {
    const radio = {
      id: "radio_1",
      type: "radio",
      title: "交通广播",
      sourceId: "radio:test",
      streams: [{ id: "auto" }],
    };
    const radioSession = createSession(radio);
    const { root, view } = mountWith({ session: radioSession });
    await settle();
    expect(byAttr(root, "data-music-home-section", "continue")).toHaveLength(0);
    expect(findAll(root, node => node.tagName === "H3" && node.textContent === "继续播放")).toHaveLength(0);
    expect(root.textContent).not.toContain("交通广播");
    view.destroy();
  });

  it("提交搜索调用 /api/music/search?q=&page=&limit=&platform= 并渲染结果字段", async () => {
    const { root, api, view } = mountWith();
    await submitSearch(root, "起风了");
    const calls = requestCalls(api, "/api/music/search");
    expect(calls).toHaveLength(1);
    expect(calls[0].params.get("q")).toBe("起风了");
    expect(calls[0].params.get("page")).toBe("1");
    expect(calls[0].params.get("limit")).toBe("20");
    expect(calls[0].params.get("platform")).toBeNull();

    const rows = trackRows(root);
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("起风了");
    expect(rows[0].textContent).toContain("买辣椒也用券");
    expect(rows[0].textContent).toContain("4:29");
    expect(rows[0].textContent).toContain("汽水");
    expect(rows[1].textContent).toContain("夜曲");
    expect(rows[1].textContent).toContain("周杰伦");
    expect(rows[1].textContent).toContain("十一月的萧邦");
    expect(rows[1].textContent).toContain("3:46");
    expect(rows[1].textContent).toContain("QQ 音乐");
    expect(byAttr(root, "data-music-favorite", "mu_track_1")).toHaveLength(1);
    expect(root.textContent).toContain("共 2 首");
    view.destroy();
  });

  it("选择平台后带 platform 参数重新搜索，并支持加载更多分页追加", async () => {
    const api = makeApi({
      search: (params: URLSearchParams) => {
        const page = Number(params.get("page") || "1");
        if (page === 1) return { items: [TRACKS[0]], hasMore: true, total: 2 };
        return { items: [TRACKS[1]], hasMore: false, total: 2 };
      },
    });
    const { root, view } = mountWith({ api });
    await submitSearch(root, "周杰伦");
    expect(trackRows(root)).toHaveLength(1);
    const more = byAction(root, "load-more-search");
    expect(more).toBeTruthy();
    fire(more, "click");
    await settle();
    const calls = requestCalls(api, "/api/music/search");
    expect(calls[calls.length - 1].params.get("page")).toBe("2");
    expect(trackRows(root)).toHaveLength(2);
    expect(byAction(root, "load-more-search")).toBeFalsy();

    const select = platformSelect(root);
    select.value = "tx";
    fire(select, "change");
    await settle();
    const platformCall = requestCalls(api, "/api/music/search").at(-1)!;
    expect(platformCall.params.get("platform")).toBe("tx");
    expect(platformCall.params.get("page")).toBe("1");
    view.destroy();
  });

  it("空结果、普通错误重试与 503 解析服务不可用提示", async () => {
    const empty = mountWith({ apiOverrides: { search: { items: [], hasMore: false, total: 0 } } });
    await submitSearch(empty.root, "不存在的歌");
    expect(empty.root.textContent).toContain("没有找到相关歌曲");
    empty.view.destroy();

    let failures = 1;
    const api = makeApi({
      search: () => {
        if (failures > 0) {
          failures -= 1;
          throw Object.assign(new Error("搜索服务开小差了"), { status: 500, code: "internal_error" });
        }
        return { items: TRACKS, hasMore: false, total: 2 };
      },
    });
    const retry = mountWith({ api });
    await submitSearch(retry.root, "起风了");
    const alert = byAttr(retry.root, "role", "alert")[0];
    expect(alert.textContent).toContain("搜索失败");
    expect(alert.textContent).toContain("搜索服务开小差了");
    fire(byAction(retry.root, "retry-search"), "click");
    await settle();
    expect(trackRows(retry.root)).toHaveLength(2);
    retry.view.destroy();

    const unavailable = mountWith({
      apiOverrides: {
        searchError: Object.assign(new Error("upstream resolver unavailable"), {
          status: 503,
          code: "music_resolver_unavailable",
        }),
      },
    });
    await submitSearch(unavailable.root, "起风了");
    expect(byAttr(unavailable.root, "role", "alert")[0].textContent).toContain("音乐解析服务暂不可用，请稍后重试。");
    unavailable.view.destroy();
  });

  it("点击曲目以 music AudioItem 写入 AudioSession 队列并播放，同时记录最近收听", async () => {
    const { root, session, library, view } = mountWith();
    await submitSearch(root, "起风了");
    fire(trackButton(root, "mu_track_1"), "click");
    await settle();

    expect(session.setQueue).toHaveBeenCalledTimes(1);
    const [items, target, options] = session.setQueue.mock.calls[0] as [any[], number, any];
    expect(target).toBe(0);
    expect(options).toEqual({ autoplay: true });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: "mu_track_1",
      type: "music",
      title: "起风了",
      artist: "买辣椒也用券",
      album: "起风了",
      duration: 269,
      sourceId: "music:qishui",
      sourceItemId: "7711446756395255843",
      isLive: false,
      capabilities: {
        seekable: true,
        hasLyrics: false,
        hasQualityOptions: true,
        hasAlternativeStreams: false,
      },
    });
    expect(items[0].streams.map((stream: any) => stream.id)).toEqual(["auto", "128k", "320k"]);
    expect(items[1].id).toBe("mu_track_2");
    expect(library.recordRecent).toHaveBeenCalledTimes(1);
    expect(library.recordRecent.mock.calls[0][0]).toMatchObject({ id: "mu_track_1", type: "music" });

    const row = byAttr(root, "data-music-id", "mu_track_1")[0];
    expect(row.className).toContain("is-current");
    expect(row.className).toContain("is-playing");
    expect(row.getAttribute("aria-current")).toBe("true");
    expect(row.textContent).toContain("播放中");
    expect(trackButton(root, "mu_track_1").getAttribute("aria-label")).toBe("暂停 起风了");
    view.destroy();
  });

  it("再次点击当前曲目切换暂停/继续，点击另一首按队列索引播放并移动高亮", async () => {
    const { root, session, view } = mountWith();
    await submitSearch(root, "起风了");
    fire(trackButton(root, "mu_track_1"), "click");
    await settle();
    fire(trackButton(root, "mu_track_1"), "click");
    await settle();
    expect(session.pause).toHaveBeenCalledTimes(1);
    expect(byAttr(root, "data-music-id", "mu_track_1")[0].textContent).toContain("已暂停");
    fire(trackButton(root, "mu_track_1"), "click");
    await settle();
    expect(session.play).toHaveBeenCalledTimes(1);
    expect(session.setQueue).toHaveBeenCalledTimes(1);

    fire(trackButton(root, "mu_track_2"), "click");
    await settle();
    expect(session.setQueue).toHaveBeenCalledTimes(2);
    const [items, target] = session.setQueue.mock.calls[1] as [any[], number];
    expect(target).toBe(1);
    expect(items.map(item => item.id)).toEqual(["mu_track_1", "mu_track_2"]);
    expect(byAttr(root, "data-music-id", "mu_track_2")[0].getAttribute("aria-current")).toBe("true");
    expect(byAttr(root, "data-music-id", "mu_track_1")[0].getAttribute("aria-current")).toBeNull();
    view.destroy();
  });

  it("收藏写入 AudioLibrary music 实例并在收藏栏目查看/取消，未登录时禁用收藏", async () => {
    const { root, library, view } = mountWith();
    await submitSearch(root, "起风了");
    const fav = favoriteButton(root, "mu_track_1");
    expect(fav.getAttribute("aria-pressed")).toBe("false");
    fire(fav, "click");
    await settle();
    expect(library.toggleFavorite).toHaveBeenCalledTimes(1);
    expect(library.toggleFavorite.mock.calls[0][0]).toMatchObject({ id: "mu_track_1", type: "music" });
    expect(fav.getAttribute("aria-pressed")).toBe("true");
    expect(fav.textContent).toBe("★");

    await openTab(root, "favorites");
    expect(trackRows(root)).toHaveLength(1);
    expect(trackRows(root)[0].textContent).toContain("起风了");
    fire(favoriteButton(root, "mu_track_1"), "click");
    await settle();
    expect(root.textContent).toContain("还没有收藏歌曲");
    view.destroy();

    const offline = mountWith({ library: null });
    await submitSearch(offline.root, "起风了");
    expect(favoriteButton(offline.root, "mu_track_1").disabled).toBe(true);
    await openTab(offline.root, "favorites");
    expect(offline.root.textContent).toContain("还没有收藏歌曲");
    offline.view.destroy();
  });

  it("最近栏目展示播放过的歌曲并可直接播放", async () => {
    const { root, session, library, view } = mountWith();
    await openTab(root, "recent");
    expect(root.textContent).toContain("还没有最近播放");
    await openTab(root, "search");
    await submitSearch(root, "起风了");
    fire(trackButton(root, "mu_track_1"), "click");
    await settle();
    expect(library.recordRecent).toHaveBeenCalled();
    await openTab(root, "recent");
    expect(trackRows(root)).toHaveLength(1);
    expect(trackRows(root)[0].textContent).toContain("起风了");
    await openTab(root, "search");
    await openTab(root, "recent");
    fire(trackButton(root, "mu_track_1"), "click");
    await settle();
    expect(session.setQueue.mock.calls.length).toBeGreaterThanOrEqual(1);
    view.destroy();
  });

  it("共享歌单列表空态占位、列表卡片与详情播放", async () => {
    const emptyApi = makeApi({ playlists: { playlists: [] } });
    const empty = mountWith({ api: emptyApi });
    await openTab(empty.root, "playlists");
    expect(requestCalls(emptyApi, "/api/music/playlists")).toHaveLength(1);
    expect(empty.root.textContent).toContain("暂无共享歌单");
    empty.view.destroy();

    const api = makeApi({
      playlists: {
        playlists: [
          { id: "pl_1", title: "深夜电台", description: "适合睡前的安静歌单", cover: "", trackCount: 2, updatedAt: "2026-12-25T00:00:00.000Z" },
        ],
      },
    });
    const { root, session, view } = mountWith({ api });
    await openTab(root, "playlists");
    const card = byAttr(root, "data-music-playlist", "pl_1")[0];
    expect(card).toBeTruthy();
    expect(card.textContent).toContain("深夜电台");
    expect(card.textContent).toContain("2 首");
    expect(card.textContent).toContain("更新于 2026-12-25");
    fire(card, "click");
    await settle();
    expect(requestCalls(api, "/api/music/playlists/pl_1")).toHaveLength(1);
    expect(root.textContent).toContain("适合睡前的安静歌单");
    expect(trackRows(root)).toHaveLength(2);
    fire(trackButton(root, "mu_track_2"), "click");
    await settle();
    const [items, target] = session.setQueue.mock.calls[0] as [any[], number];
    expect(target).toBe(1);
    expect(items.map(item => item.id)).toEqual(["mu_track_1", "mu_track_2"]);
    fire(byAction(root, "playlist-back"), "click");
    await settle();
    expect(byAttr(root, "data-music-playlist", "pl_1")).toHaveLength(1);
    view.destroy();
  });

  it("歌单接口 404/503 优雅降级为空态，详情错误提供重试", async () => {
    for (const status of [404, 503]) {
      const api = makeApi({
        playlistsError: Object.assign(new Error(status === 503 ? "音乐解析服务暂不可用" : "not found"), { status }),
      });
      const { root, view } = mountWith({ api });
      await openTab(root, "playlists");
      expect(root.textContent).toContain("暂无共享歌单");
      view.destroy();
    }

    let detailFailures = 1;
    const api = makeApi({
      playlists: { playlists: [{ id: "pl_1", title: "深夜电台", description: "", cover: "", trackCount: 0, updatedAt: "" }] },
      playlist: (id: string) => {
        if (detailFailures > 0) {
          detailFailures -= 1;
          throw Object.assign(new Error("歌单加载失败"), { status: 500 });
        }
        return { playlist: { id, title: "深夜电台", description: "", cover: "", updatedAt: "", tracks: TRACKS } };
      },
    });
    const { root, view } = mountWith({ api });
    await openTab(root, "playlists");
    fire(byAttr(root, "data-music-playlist", "pl_1")[0], "click");
    await settle();
    const alert = byAttr(root, "role", "alert")[0];
    expect(alert.textContent).toContain("歌单加载失败");
    fire(byAction(root, "retry-playlist"), "click");
    await settle();
    expect(trackRows(root)).toHaveLength(2);
    view.destroy();
  });

  it("键盘可操作：方向键切换栏目、Escape 清空搜索、清空按钮复位", async () => {
    const { root, view } = mountWith();
    await settle();
    expect(tabButton(root, "home").getAttribute("aria-selected")).toBe("true");
    fire(tabButton(root, "home"), "keydown", { key: "ArrowDown" });
    await settle();
    expect(tabButton(root, "search").getAttribute("aria-selected")).toBe("true");
    expect(tabButton(root, "search").getAttribute("aria-current")).toBe("page");
    expect(tabButton(root, "search").focused).toBe(true);
    fire(tabButton(root, "search"), "keydown", { key: "ArrowRight" });
    await settle();
    expect(tabButton(root, "playlists").getAttribute("aria-selected")).toBe("true");
    expect(tabButton(root, "playlists").getAttribute("aria-current")).toBe("page");
    fire(tabButton(root, "playlists"), "keydown", { key: "ArrowLeft" });
    await settle();
    expect(tabButton(root, "search").getAttribute("aria-selected")).toBe("true");

    await submitSearch(root, "起风了");
    expect(trackRows(root)).toHaveLength(2);
    fire(searchInput(root), "keydown", { key: "Escape" });
    await settle();
    expect(searchInput(root).value).toBe("");
    expect(trackRows(root)).toHaveLength(0);
    expect(root.textContent).toContain("搜索全站曲库");

    const input = searchInput(root);
    input.value = "夜曲";
    fire(input, "input");
    expect(byAction(root, "clear-search").hidden).toBe(false);
    fire(byAction(root, "clear-search"), "click");
    expect(byAction(root, "clear-search").hidden).toBe(true);
    view.destroy();
  });

  it("快照捕获与恢复保留栏目、关键词和歌单详情", async () => {
    const first = mountWith();
    await settle();
    expect(first.view.capture()).toMatchObject({ v: 1, tab: "home", query: "", platform: "" });
    await submitSearch(first.root, "起风了");
    const snapshot = first.view.capture();
    expect(snapshot).toMatchObject({ v: 1, tab: "search", query: "起风了", platform: "" });
    first.view.destroy();

    const restored = mountWith({ initial: snapshot });
    await settle();
    expect(searchInput(restored.root).value).toBe("起风了");
    expect(trackRows(restored.root)).toHaveLength(2);
    expect(requestCalls(restored.api, "/api/music/search")).toHaveLength(1);
    restored.view.destroy();

    const playlistApi = makeApi({
      playlists: { playlists: [{ id: "pl_1", title: "深夜电台", description: "", cover: "", trackCount: 2, updatedAt: "" }] },
    });
    const detail = mountWith({ api: playlistApi });
    await openTab(detail.root, "playlists");
    fire(byAttr(detail.root, "data-music-playlist", "pl_1")[0], "click");
    await settle();
    const detailSnapshot = detail.view.capture();
    expect(detailSnapshot).toMatchObject({ tab: "playlists", playlistId: "pl_1" });
    detail.view.destroy();

    const restoredDetail = mountWith({ api: playlistApi, initial: detailSnapshot });
    await settle(20);
    expect(restoredDetail.root.textContent).toContain("适合睡前的安静歌单");
    expect(trackRows(restoredDetail.root)).toHaveLength(2);
    await restoredDetail.view.restore({ v: 1, tab: "favorites", query: "", platform: "", playlistId: "" });
    expect(restoredDetail.root.textContent).toContain("还没有收藏歌曲");
    restoredDetail.view.destroy();

    const oldRecent = mountWith({
      initial: { v: 1, tab: "recent", query: "", platform: "", playlistId: "" },
    });
    await settle();
    expect(tabButton(oldRecent.root, "recent").getAttribute("aria-selected")).toBe("true");
    expect(tabButton(oldRecent.root, "recent").getAttribute("aria-current")).toBe("page");
    expect(oldRecent.root.textContent).toContain("还没有最近播放");
    oldRecent.view.destroy();
  });

  it("销毁时退订音频会话/音频库并清空视图，忽略迟到的请求结果", async () => {
    let release: (value: any) => void = () => {};
    const pending = new Promise(resolve => { release = resolve; });
    const api = vi.fn(async () => pending);
    const { root, session, library, view } = mountWith({ api });
    const input = searchInput(root);
    input.value = "起风了";
    fire(searchForm(root), "submit");
    await settle(2);
    view.destroy();
    expect(root.children).toHaveLength(0);
    expect(session.unsubscribe).toHaveBeenCalledTimes(1);
    expect(library.subscribe).toHaveBeenCalled();
    release({ items: TRACKS, hasMore: false, total: 2 });
    await settle();
    expect(root.children).toHaveLength(0);
  });
});
