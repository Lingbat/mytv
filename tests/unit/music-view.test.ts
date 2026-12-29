import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountMusic, buildMusicItem, formatMusicDuration, supportsMusicEntry, filterMusicSearchItems } = await import(
  pathToFileURL(resolve("public/assets/music.js")).href
);
const { createMusicCollections, createMusicEntityLikes } = await import(
  pathToFileURL(resolve("public/assets/music-collections.js")).href
);
const { resetSessionCatalogScope, setSessionCatalogScope } = await import(
  pathToFileURL(resolve("public/assets/catalog-cache.js")).href
);

const read = (path: string) => readFileSync(resolve(path), "utf8");
const index = read("public/index.html");
const app = read("public/assets/app.js");
const musicSource = read("public/assets/music.js");
const musicCollectionsSource = read("public/assets/music-collections.js");
const musicCss = read("public/assets/music.css");
const radioIntegration = read("tests/unit/radio-integration.test.ts");

afterEach(() => {
  resetSessionCatalogScope();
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
  checked = false;
  focused = false;
  scrollIntoView: ((options?: any) => void) | null = null;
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

function lyricsPanel(root: FakeNode) {
  return byAttr(root, "data-music-lyrics-panel")[0];
}

function lyricRows(root: FakeNode) {
  return byAttr(root, "data-music-lyric-line");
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

const HEX_TRACKS = [
  { ...TRACKS[0], id: "mu_" + "1".repeat(32) },
  { ...TRACKS[1], id: "mu_" + "2".repeat(32) },
];

const ENTITIES = [
  {
    id: "me_artist_1",
    entityType: "artist",
    protocol: "lx",
    platform: "wy",
    trackId: "artist-1",
    title: "周杰伦",
    artist: "周杰伦",
    artwork: "https://img.example/artist.jpg",
    description: "华语流行歌手",
    trackCount: 30,
    scriptId: "private-script",
    meta: { upstream: "https://upstream.example/private" },
  },
  {
    id: "me_album_1",
    entityType: "album",
    protocol: "lx",
    platform: "wy",
    trackId: "album-1",
    title: "十一月的萧邦",
    artist: "周杰伦",
    artwork: "",
    description: "第六张录音室专辑",
    trackCount: 2,
  },
  {
    id: "me_playlist_1",
    entityType: "playlist",
    protocol: "lx",
    platform: "wy",
    trackId: "playlist-1",
    title: "周杰伦精选",
    artist: "编辑",
    artwork: "",
    description: "精选作品合集",
    trackCount: 12,
  },
];

const CHART_ID_1 = "mc_" + "1".repeat(32);
const CHART_ID_2 = "mc_" + "2".repeat(32);
const CHART_ID_KW = "mc_" + "3".repeat(32);

const CHART_META_1 = {
  id: CHART_ID_1,
  protocol: "lx",
  platform: "tx",
  groupTitle: "热门榜",
  title: "QQ 热歌榜",
  description: "实时热门歌曲",
  artwork: "https://img.example/chart-1.jpg",
  trackCount: 100,
};

const CHART_META_2 = {
  id: CHART_ID_2,
  protocol: "lx",
  platform: "tx",
  groupTitle: "风格榜",
  title: "华语流行榜",
  description: "华语流行趋势",
  artwork: "",
  trackCount: 50,
};

const CHART_META_KW = {
  id: CHART_ID_KW,
  protocol: "lx",
  platform: "kw",
  groupTitle: "热门榜",
  title: "酷我热歌榜",
  description: "酷我热门",
  artwork: "",
  trackCount: 80,
};

function chartsPayload(platform = "tx") {
  if (platform === "kw") {
    return {
      platforms: [{ platform: "kw", groups: [{ title: "热门榜", charts: [CHART_META_KW] }] }],
      failures: [],
    };
  }
  return {
    platforms: [{
      platform,
      groups: [
        { title: "热门榜", charts: [CHART_META_1] },
        { title: "风格榜", charts: [CHART_META_2] },
      ],
    }],
    failures: [],
  };
}

function tagsPayload(platform = "tx") {
  return {
    platforms: [{
      platform,
      groups: [
        { title: "推荐", tags: [{ id: "pinned-hot", title: "精选推荐", pinned: true }] },
        {
          title: "心情",
          tags: [
            { id: "calm", title: "治愈", pinned: false },
            { id: "night", title: "夜晚", pinned: false },
          ],
        },
      ],
    }],
    failures: [],
  };
}

const RECOMMEND_SHEET_1 = {
  id: "me_sheet_1",
  entityType: "playlist",
  protocol: "lx",
  platform: "tx",
  trackId: "sheet-1",
  title: "通勤精选",
  artist: "编辑",
  artwork: "https://img.example/sheet-1.jpg",
  description: "适合通勤的 playlist",
  trackCount: 20,
};

const RECOMMEND_SHEET_2 = {
  id: "me_sheet_2",
  entityType: "playlist",
  protocol: "lx",
  platform: "tx",
  trackId: "sheet-2",
  title: "夜晚放松",
  artist: "编辑",
  artwork: "",
  description: "夜晚放松歌单",
  trackCount: 15,
};

function hotSearchPayload(platform = "tx") {
  return {
    platforms: [{
      platform,
      words: platform === "kw" ? ["酷我热词", "夜曲"] : ["周杰伦", "起风了", "夜曲"],
    }],
    failures: [],
  };
}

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
  let currentTime = 0;
  const listeners = new Set<(state: any) => void>();
  const unsubscribe = vi.fn();
  const snapshot = () => ({ status, current, queue, index, currentTime, streamId: "" });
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
  const setCurrentTime = (next: number) => {
    currentTime = Number(next) || 0;
    emit();
  };
  return { getState, subscribe, setQueue, playItem, pause, play, setStatus, setCurrentTime, emit, unsubscribe, listeners };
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
      const type = params.get("type") || "music";
      if (overrides.searchByType && type in overrides.searchByType) {
        return overrides.searchByType[type];
      }
      return overrides.search ?? { items: TRACKS, hasMore: false, total: 2 };
    }
    if (pathname === "/api/music/recommendations") {
      if (overrides.recommendationsError) throw overrides.recommendationsError;
      if (typeof overrides.recommendations === "function") return overrides.recommendations(params, init);
      return overrides.recommendations ?? { forYou: [], discover: [], personalized: false };
    }
    if (pathname === "/api/music/charts") {
      if (overrides.chartsError) throw overrides.chartsError;
      const platform = params.get("platform") || "tx";
      if (typeof overrides.charts === "function") return overrides.charts(platform, params, init);
      if (overrides.chartsByPlatform && platform in overrides.chartsByPlatform) {
        return overrides.chartsByPlatform[platform];
      }
      return overrides.charts ?? { platforms: [{ platform, groups: [] }], failures: [] };
    }
    if (pathname.startsWith("/api/music/charts/")) {
      const chartId = decodeURIComponent(pathname.slice("/api/music/charts/".length));
      const error = typeof overrides.chartDetailError === "function"
        ? overrides.chartDetailError(chartId, params)
        : overrides.chartDetailError;
      if (error) throw error;
      if (typeof overrides.chartDetail === "function") return overrides.chartDetail(chartId, params, init);
      return overrides.chartDetail ?? {
        chart: {
          id: chartId,
          protocol: "lx",
          platform: "tx",
          groupTitle: "",
          title: "榜单",
          description: "",
          artwork: "",
          trackCount: 0,
        },
        tracks: [],
        hasMore: false,
        truncated: false,
      };
    }
    if (pathname === "/api/music/recommend-tags") {
      if (overrides.tagsError) throw overrides.tagsError;
      const platform = params.get("platform") || "tx";
      if (typeof overrides.tags === "function") return overrides.tags(platform, params, init);
      if (overrides.tagsByPlatform && platform in overrides.tagsByPlatform) {
        return overrides.tagsByPlatform[platform];
      }
      return overrides.tags ?? { platforms: [{ platform, groups: [] }], failures: [] };
    }
    if (pathname === "/api/music/recommend-sheets") {
      if (overrides.recommendSheetsError) throw overrides.recommendSheetsError;
      if (typeof overrides.recommendSheets === "function") return overrides.recommendSheets(params, init);
      return overrides.recommendSheets ?? { items: [], hasMore: false };
    }
    if (pathname === "/api/music/hot-search") {
      if (overrides.hotSearchError) throw overrides.hotSearchError;
      const platform = params.get("platform") || "tx";
      if (typeof overrides.hotSearch === "function") return overrides.hotSearch(platform, params, init);
      if (overrides.hotSearchByPlatform && platform in overrides.hotSearchByPlatform) {
        return overrides.hotSearchByPlatform[platform];
      }
      return overrides.hotSearch ?? { platforms: [{ platform, words: [] }], failures: [] };
    }
    if (pathname.startsWith("/api/music/audio-info/")) {
      const trackId = decodeURIComponent(pathname.slice("/api/music/audio-info/".length));
      const quality = params.get("quality") || "auto";
      const error = typeof overrides.audioInfoError === "function"
        ? overrides.audioInfoError(trackId, quality, params)
        : overrides.audioInfoError;
      if (error) throw error;
      if (typeof overrides.audioInfo === "function") return overrides.audioInfo(trackId, quality, init);
      return overrides.audioInfo ?? {
        trackId,
        quality,
        kind: "progressive",
        mime: "audio/mpeg",
        codec: "mp3",
        bitrateKbps: 320,
        sampleRateHz: 44100,
        bitDepth: 16,
        channels: 2,
        fileSizeBytes: 5242880,
        durationMs: 269000,
        probeSource: "ffprobe",
        probedAt: 1,
        expiresAt: 2,
        cached: false,
      };
    }
    if (pathname.startsWith("/api/music/entity/")) {
      const id = decodeURIComponent(pathname.slice("/api/music/entity/".length));
      const error = typeof overrides.entityError === "function"
        ? overrides.entityError(id, params)
        : overrides.entityError;
      if (error) throw error;
      if (typeof overrides.entity === "function") return overrides.entity(id, params, init);
      if (overrides.entity) return overrides.entity;
      if (Array.isArray(overrides.entities)) {
        const entity = overrides.entities.find((item: any) => item.id === id);
        if (entity) return { entity, tracks: TRACKS, hasMore: false };
      }
      const entity = ENTITIES.find(item => item.id === id) || null;
      return { entity, tracks: entity ? TRACKS : [], hasMore: false };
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
          trackCount: TRACKS.length,
          updatedAt: "2026-12-25T00:00:00.000Z",
          tracks: TRACKS,
        },
      };
    }
    if (pathname.startsWith("/api/music/lyric/")) {
      const trackId = decodeURIComponent(pathname.slice("/api/music/lyric/".length));
      const error = typeof overrides.lyricsError === "function"
        ? overrides.lyricsError(trackId)
        : overrides.lyricsError;
      if (error) throw error;
      if (typeof overrides.lyrics === "function") return overrides.lyrics(trackId, init);
      return overrides.lyrics ?? { lyric: "", tlyric: "", available: false };
    }
    if (pathname === "/api/music/tracks") {
      if (overrides.tracksError) throw overrides.tracksError;
      const raw = params.get("ids") || "";
      const ids = raw.split(",").filter(Boolean);
      const catalog = Array.isArray(overrides.trackCatalog) ? overrides.trackCatalog : TRACKS;
      const byId = new Map(catalog.map((track: any) => [track.id, track]));
      return { tracks: ids.map(id => byId.get(id)).filter(Boolean) };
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
    preferences: options.preferences,
    library,
    collections: "collections" in options ? options.collections : null,
    ...("entityLikes" in options ? { entityLikes: options.entityLikes } : {}),
    ...(typeof options.onLyricsChange === "function" ? { onLyricsChange: options.onLyricsChange } : {}),
    ...(typeof options.onLyricsFocusReturn === "function" ? { onLyricsFocusReturn: options.onLyricsFocusReturn } : {}),
  });
  return { root, api, session, library, view };
}

function createCollectionsSync() {
  const data = new Map<string, Map<string, any>>();
  const listeners = new Set<(kinds: Set<string>) => void>();
  const table = (kind: string) => {
    if (!data.has(kind)) data.set(kind, new Map());
    return data.get(kind)!;
  };
  const sync: any = {
    data,
    listeners,
    list: vi.fn((kind: string) => [...table(kind).values()].map(item => JSON.parse(JSON.stringify(item)))),
    put: vi.fn((kind: string, value: any) => {
      if (!value || typeof value.id !== "string" || !value.id) return false;
      table(kind).set(value.id, JSON.parse(JSON.stringify(value)));
      return true;
    }),
    remove: vi.fn((kind: string, id: string) => {
      data.get(kind)?.delete(id);
      return true;
    }),
    subscribe: vi.fn((listener: (kinds: Set<string>) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    emit(kind: string) {
      for (const listener of [...listeners]) listener(new Set([kind]));
    },
  };
  return sync;
}

function createEntityLikes(initial: any[] = []) {
  const sync = createCollectionsSync();
  const likes = createMusicEntityLikes({ sync });
  for (const entity of initial) likes.toggleLike(entity, true);
  return { likes, sync };
}

function mountCollections(options: any = {}) {
  const sync = options.sync || createCollectionsSync();
  const catalog = options.catalog || HEX_TRACKS;
  const api = options.api || makeApi({
    search: { items: catalog, hasMore: false, total: catalog.length },
    trackCatalog: catalog,
    playlists: { playlists: [] },
  });
  const collections = "collections" in options
    ? options.collections
    : createMusicCollections({ sync, api });
  const mounted = mountWith({ ...options, api, collections });
  return { ...mounted, sync, collections, catalog };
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

function searchTypeButton(root: FakeNode, type: string) {
  return byAttr(root, "data-music-search-type", type)[0] as FakeNode;
}

function sortSelect(root: FakeNode) {
  return byAttr(root, "data-music-sort")[0] as FakeNode;
}

function entityCards(root: FakeNode) {
  return byAttr(root, "data-music-entity");
}

function entityCard(root: FakeNode, id: string) {
  return byAttr(root, "data-music-entity", id)[0] as FakeNode;
}

function entityLikeButton(root: FakeNode, key: string) {
  return byAttr(root, "data-music-entity-like", key)[0] as FakeNode;
}

function entityCollectionButton(root: FakeNode, key: string) {
  return byAttr(root, "data-music-entity-collection-add", key)[0] as FakeNode;
}

function tabButton(root: FakeNode, tab: string) {
  return findAll(root, node =>
    node.getAttribute("data-music-tab") === tab
    && node.getAttribute("id") === "music-tab-" + tab
    && node.getAttribute("role") === "tab",
  )[0];
}

function subTabButton(root: FakeNode, prefix: string, value: string) {
  return findAll(root, node =>
    node.getAttribute("data-music-subtab") === prefix
    && node.getAttribute("data-music-subtab-value") === value,
  )[0] as FakeNode;
}

function discoverPlatformButton(root: FakeNode, platform: string) {
  return findAll(root, node =>
    node.tagName === "BUTTON" && node.getAttribute("data-music-discover-platform") === platform,
  )[0] as FakeNode;
}

function chartCards(root: FakeNode) {
  return byAttr(root, "data-music-chart");
}

function chartCard(root: FakeNode, id: string) {
  return byAttr(root, "data-music-chart", id)[0] as FakeNode;
}

function discoverTagButton(root: FakeNode, id: string) {
  return byAttr(root, "data-music-discover-tag-id", id)[0] as FakeNode;
}

function hotChip(root: FakeNode, word: string) {
  return byAttr(root, "data-music-hot-word", word)[0] as FakeNode;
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

function audioInfoButton(root: FakeNode, id: string) {
  return byAttr(root, "data-music-audio-info", id)[0] as FakeNode;
}

function audioInfoDialog(root: FakeNode) {
  return byAttr(root, "data-music-audio-info-dialog")[0] as FakeNode;
}

function audioInfoPanel(root: FakeNode) {
  return byAttr(root, "data-music-audio-info-panel")[0] as FakeNode;
}

function audioInfoField(root: FakeNode, key: string) {
  return byAttr(root, "data-music-audio-info-field", key)[0] as FakeNode;
}

function homeSection(root: FakeNode, kind: string) {
  return byAttr(root, "data-music-home-section", kind)[0] as FakeNode;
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

async function openSearchView(root: FakeNode) {
  const cta = byAction(root, "home-search");
  if (cta) {
    fire(cta, "click");
  } else {
    const input = searchInput(root);
    input.value = "";
    fire(searchForm(root), "submit");
  }
  await settle();
}

async function chooseSearchType(root: FakeNode, type: string) {
  fire(searchTypeButton(root, type), "click");
  await settle();
}

function chooseSort(root: FakeNode, value: string) {
  const select = sortSelect(root);
  select.value = value;
  fire(select, "change");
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
    expect(app).toMatch(/import\s*\{[^}]*\bmountMusic\b[^}]*\}\s*from '\.\/music\.js'/);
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
    expect(app).toContain("import {createMusicCollections, createMusicEntityLikes} from './music-collections.js';");
    expect(app).toContain("let musicCollections = null;");
    expect(app).toContain("let musicEntityLikes = null;");
    expect(app).toContain("function ensureMusicCollections()");
    expect(app).toContain("function ensureMusicEntityLikes()");
    expect(app).toContain("if (!accountSync || !authState.user) return null;");
    expect(app).toContain("musicCollections = createMusicCollections({ sync: accountSync, api: apiRequest });");
    expect(app).toContain("musicEntityLikes = createMusicEntityLikes({ sync: accountSync });");
    expect(app).toContain("collections: ensureMusicCollections(),");
    expect(app).toContain("entityLikes: ensureMusicEntityLikes(),");
    expect(app).toContain("try { musicCollections?.destroy?.(); } catch { /* ignore music collection cleanup */ }");
    expect(app).toContain("musicCollections = null;");
    expect(app).toContain("try { musicEntityLikes?.destroy?.(); } catch { /* ignore music entity like cleanup */ }");
    expect(app).toContain("musicEntityLikes = null;");
    const ensureCollections = app.slice(
      app.indexOf("function ensureMusicCollections()"),
      app.indexOf("function ensureAudioDock()"),
    );
    expect(ensureCollections).toContain("function ensureMusicEntityLikes()");
    expect(ensureCollections).not.toContain("restoreQueue");
    expect(app).toContain("disposeAudio();");
    expect(app).toContain("function ensureAudioDock()");
    expect(app).toContain("function ensureDockLibrary(audioKind)");
    expect(app).toContain("if (audioKind === 'radio') return ensureAudioLibrary();");
    expect(app).toContain("getLibrary: ensureDockLibrary,");
    expect(app).toContain("current.type === 'music' ? '/music' : '/radio'");
    expect(app).toContain("onLyrics: () => {");
    expect(app).toContain("musicNavigation.toggleLyrics?.()");
    expect(app).toContain("pendingMusicLyrics = true;");
    expect(app).toContain("if (pendingMusicLyrics) {");
    expect(app).toContain("mount.openLyrics?.();");
    expect(app).toContain("loadLyrics: (trackId) => apiRequest('/api/music/lyric/' + encodeURIComponent(trackId))");
    expect(app).toContain("onLyricsChange: open => { audioDockCleanup?.setLyricsOpen?.(open); }");
    expect(app).toContain("audioDockCleanup?.focusLyricsButton?.();");
    expect(app).toContain("audioDockCleanup?.setLyricsOpen?.(false);");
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
    expect(musicSource).toContain("/api/music/charts");
    expect(musicSource).toContain("/api/music/charts/");
    expect(musicSource).toContain("/api/music/recommend-tags");
    expect(musicSource).toContain("/api/music/recommend-sheets");
    expect(musicSource).toContain("/api/music/hot-search");
    expect(musicSource).toContain("/api/music/playlists");
    expect(musicSource).toContain("/api/music/recommendations?limit=");
    expect(musicSource).toContain("/api/music/audio-info/");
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
    expect(musicSource).toContain("data-music-tab");
    expect(musicSource).toContain("data-music-subtabs");
    expect(musicSource).toContain("data-music-entity-like");
    expect(musicSource).toContain("data-music-entity-collection-add");
    expect(musicSource).toContain("♡");
    expect(musicSource).toContain("♥");
    expect(musicSource).not.toContain("★");
    expect(musicSource).not.toContain("☆");
    expect(musicSource).toContain("return { destroy, refresh, capture, restore, openSearchFor, openSongDetail, openLyrics, closeLyrics, toggleLyrics, isLyricsOpen };");
    expect(musicSource).not.toContain("music-lyrics-entry");
    expect(musicSource).not.toContain("'data-music-action': 'lyrics'");
    expect(musicCss).not.toContain(".music-lyrics-entry");
    expect(musicSource).toContain("id: 'auto'");
    expect(musicSource).not.toContain("/api/play");
    expect(musicSource).not.toContain("/p/");
  });

  it("music-collections.js 只使用账号同步与批量曲目接口，不写敏感存储", () => {
    for (const forbidden of [
      "localStorage",
      "sessionStorage",
      "document.cookie",
      "indexedDB",
      "new Audio",
      "innerHTML",
    ]) {
      expect(musicCollectionsSource, forbidden).not.toContain(forbidden);
    }
    expect(musicCollectionsSource).toContain("musicCollection");
    expect(musicCollectionsSource).toContain("musicCollectionItem");
    expect(musicCollectionsSource).toContain("musicEntityLike");
    expect(musicCollectionsSource).toContain("createMusicEntityLikes");
    expect(musicCollectionsSource).toContain("/api/music/tracks?ids=");
    expect(musicCollectionsSource).toContain("TRACK_BATCH_SIZE = 100");
    expect(musicCollectionsSource).toContain("mc_");
  });

  it("music.css 限定在 .music-page、包含焦点可见与移动端布局", () => {
    expect(musicCss).toContain(".music-page");
    expect(musicCss).toContain(":focus-visible");
    expect(musicCss).toContain("@media (max-width: 760px)");
    expect(musicCss).toContain("env(safe-area-inset-bottom");
    expect(musicCss).toContain(".music-workspace");
    expect(musicCss).toContain("grid-template-columns: minmax(148px, 184px) minmax(0, 1fr)");
    expect(musicCss).toContain(".music-recommendations-error");
    expect(musicCss).toContain(".music-audio-info-dialog-backdrop");
    expect(musicCss).toContain(".music-audio-info-grid");
    expect(musicCss).toContain("overflow-x: auto");
    expect(musicCss).toContain('.music-app:not([data-music-tab="home"]) .music-hero');
    expect(musicCss).toContain(".music-subtabs");
    expect(musicCss).toContain(".music-search-view-head");
    expect(musicCss).toContain(".music-discover-platforms");
    expect(musicCss).toContain(".music-chart-grid");
    expect(musicCss).toContain(".music-chart-detail");
    expect(musicCss).toContain(".music-recommend-tags");
    expect(musicCss).toContain(".music-hot-search");
    expect(musicCss).toContain(".music-home-discovery-entry");
    expect(musicCss).toContain(".music-entity-actions");
    expect(musicCss).toContain(".music-entity-like");
    expect(musicCss).toContain(".music-entity-collection-add");
    expect(musicCss).toContain("#fb7185");
    const favCss = musicCss.slice(musicCss.indexOf(".music-page .music-fav {"), musicCss.indexOf(".music-page .music-more"));
    expect(favCss).not.toContain("--amber");
    expect(musicCss).not.toMatch(/(^|\n)\s*body\s*\{/);
  });

  it("0.15 radio 集成测试已更新为包含音乐入口的四段导航断言", () => {
    expect(radioIntegration).toContain('id="nav-music" href="/music" data-link');
    expect(radioIntegration).not.toContain("且 0.14 不开放音乐入口");
  });
});

/* ================================ 歌词视图 ================================ */

describe("music lyrics view", () => {
  it("hero 不再渲染歌词按钮；存在当前音乐时可通过 mounted API 打开/关闭并按曲目复用内存缓存", async () => {
    const empty = mountWith();
    await settle();
    expect(byAction(empty.root, "lyrics")).toBeUndefined();
    expect(lyricsPanel(empty.root).hidden).toBe(true);
    expect(empty.view.openLyrics()).toBe(false);
    expect(empty.view.toggleLyrics()).toBe(false);
    expect(empty.view.isLyricsOpen()).toBe(false);
    empty.view.destroy();

    const radioSession = createSession({
      id: "radio_1",
      type: "radio",
      title: "交通广播",
      sourceId: "radio:test",
      streams: [{ id: "auto" }],
    });
    const radio = mountWith({ session: radioSession });
    await settle();
    expect(radio.view.openLyrics()).toBe(false);
    expect(lyricsPanel(radio.root).hidden).toBe(true);
    radio.view.destroy();

    const session = createSession(buildMusicItem(TRACKS[0]));
    const api = makeApi({
      lyrics: { lyric: "[00:00.00]起风了", tlyric: "", available: true },
    });
    const onLyricsChange = vi.fn();
    const { root, view } = mountWith({ session, api, onLyricsChange });
    await settle();

    expect(byAction(root, "lyrics")).toBeUndefined();
    const panel = lyricsPanel(root);
    expect(panel.hidden).toBe(true);
    expect(view.isLyricsOpen()).toBe(false);

    expect(view.openLyrics()).toBe(true);
    await settle();
    expect(view.isLyricsOpen()).toBe(true);
    expect(panel.hidden).toBe(false);
    expect(requestCalls(api, "/api/music/lyric/mu_track_1")).toHaveLength(1);
    expect(panel.textContent).toContain("起风了");
    expect(onLyricsChange).toHaveBeenLastCalledWith(true);

    expect(view.closeLyrics({ restoreFocus: false })).toBe(false);
    await settle(1);
    expect(view.isLyricsOpen()).toBe(false);
    expect(panel.hidden).toBe(true);
    expect(onLyricsChange).toHaveBeenLastCalledWith(false);

    expect(view.toggleLyrics()).toBe(true);
    await settle();
    expect(requestCalls(api, "/api/music/lyric/mu_track_1")).toHaveLength(1);
    expect(panel.textContent).toContain("起风了");
    expect(view.toggleLyrics()).toBe(false);
    expect(panel.hidden).toBe(true);
    view.destroy();
  });

  it("成功渲染原文与翻译歌词，并随 AudioSession currentTime 更新高亮和自动滚动", async () => {
    const session = createSession(buildMusicItem(TRACKS[0]));
    const api = makeApi({
      lyrics: {
        lyric: "[00:00.00]起风了\n[00:02.00]我曾难自拔于世界之大",
        tlyric: "[00:00.00]The wind rises\n[00:02.00]I once could not free myself",
        available: true,
      },
    });
    const { root, view } = mountWith({ session, api });
    await settle();
    expect(view.openLyrics()).toBe(true);
    await settle();

    const rows = lyricRows(root);
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("起风了");
    expect(rows[0].textContent).toContain("The wind rises");
    expect(rows[1].textContent).toContain("我曾难自拔于世界之大");
    expect(rows[1].textContent).toContain("I once could not free myself");
    expect(rows[0].className).toContain("is-active");
    expect(rows[0].getAttribute("aria-current")).toBe("true");
    expect(rows[1].getAttribute("aria-current")).toBeNull();

    const scroller = vi.fn();
    rows[1].scrollIntoView = scroller;
    session.setCurrentTime(2.5);
    await settle();
    expect(rows[0].getAttribute("aria-current")).toBeNull();
    expect(rows[0].className).not.toContain("is-active");
    expect(rows[1].getAttribute("aria-current")).toBe("true");
    expect(rows[1].className).toContain("is-active");
    expect(scroller).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("available:false 或无 lyric/tlyric 时显示暂无歌词而不当作错误", async () => {
    const unavailable = mountWith({
      session: createSession(buildMusicItem(TRACKS[0])),
      api: makeApi({ lyrics: { lyric: "", tlyric: "", available: false } }),
    });
    await settle();
    expect(unavailable.view.openLyrics()).toBe(true);
    await settle();
    const panel = lyricsPanel(unavailable.root);
    expect(panel.textContent).toContain("暂无歌词");
    expect(byAttr(panel, "role", "alert")).toHaveLength(0);
    unavailable.view.destroy();

    const blank = mountWith({
      session: createSession(buildMusicItem(TRACKS[0])),
      api: makeApi({ lyrics: { lyric: " \n ", tlyric: "", available: true } }),
    });
    await settle();
    expect(blank.view.openLyrics()).toBe(true);
    await settle();
    expect(lyricsPanel(blank.root).textContent).toContain("暂无歌词");
    blank.view.destroy();
  });

  it("503 显示服务暂不可用文案，其他错误提供重试并可恢复", async () => {
    let unavailableCalls = 0;
    const unavailableApi = makeApi({
      lyrics: () => {
        unavailableCalls += 1;
        if (unavailableCalls === 1) {
          throw Object.assign(new Error("upstream resolver unavailable"), {
            status: 503,
            code: "music_resolver_unavailable",
          });
        }
        return { lyric: "[00:00.00]重试成功", tlyric: "", available: true };
      },
    });
    const unavailable = mountWith({
      session: createSession(buildMusicItem(TRACKS[0])),
      api: unavailableApi,
    });
    await settle();
    expect(unavailable.view.openLyrics()).toBe(true);
    await settle();
    expect(lyricsPanel(unavailable.root).textContent).toContain("音乐解析服务暂不可用，请稍后重试。");
    const retry503 = byAction(unavailable.root, "retry-lyrics");
    expect(retry503).toBeTruthy();
    fire(retry503, "click");
    await settle();
    expect(unavailableCalls).toBe(2);
    expect(lyricsPanel(unavailable.root).textContent).toContain("重试成功");
    unavailable.view.destroy();

    let failedCalls = 0;
    const failedApi = makeApi({
      lyrics: () => {
        failedCalls += 1;
        if (failedCalls === 1) throw new Error("网络连接失败，请检查网络后重试。");
        return { lyric: "[00:00.00]再次成功", tlyric: "", available: true };
      },
    });
    const failed = mountWith({
      session: createSession(buildMusicItem(TRACKS[0])),
      api: failedApi,
    });
    await settle();
    expect(failed.view.openLyrics()).toBe(true);
    await settle();
    expect(lyricsPanel(failed.root).textContent).toContain("网络连接失败，请检查网络后重试。");
    const retryOther = byAction(failed.root, "retry-lyrics");
    expect(retryOther).toBeTruthy();
    fire(retryOther, "click");
    await settle();
    expect(failedCalls).toBe(2);
    expect(lyricsPanel(failed.root).textContent).toContain("再次成功");
    failed.view.destroy();
  });

  it("检测到乱码歌词时不展示乱码，重试会绕过服务端歌词缓存", async () => {
    let lyricCalls = 0;
    const api = makeApi({
      lyrics: () => {
        lyricCalls += 1;
        if (lyricCalls === 1) {
          return { lyric: "[00:00.00]��Ǘд�ļ", tlyric: "", available: true };
        }
        return { lyric: "[00:00.00]父亲写的散文诗 - 许飞", tlyric: "", available: true };
      },
    });
    const { root, view } = mountWith({
      session: createSession(buildMusicItem(TRACKS[0])),
      api,
    });
    await settle();
    expect(view.openLyrics()).toBe(true);
    await settle();
    expect(lyricsPanel(root).textContent).toContain("歌词内容异常，请点击“重试”重新获取。");
    expect(lyricsPanel(root).textContent).not.toContain("��Ǘд�ļ");

    const retry = byAction(root, "retry-lyrics");
    expect(retry).toBeTruthy();
    fire(retry, "click");
    await settle();
    expect(lyricsPanel(root).textContent).toContain("父亲写的散文诗 - 许飞");
    const calls = requestCalls(api, "/api/music/lyric/mu_track_1");
    expect(calls).toHaveLength(2);
    expect(calls[1].params.get("refresh")).toBe("1");
    view.destroy();
  });

  it("切换曲目自动刷新歌词，切到电台时关闭并清空面板", async () => {
    const session = createSession(buildMusicItem(TRACKS[0]));
    const api = makeApi({
      lyrics: (trackId: string) => {
        if (trackId === "mu_track_1") return { lyric: "[00:00.00]第一首歌词", tlyric: "", available: true };
        if (trackId === "mu_track_2") return { lyric: "[00:00.00]第二首歌词", tlyric: "", available: true };
        return { lyric: "", tlyric: "", available: false };
      },
    });
    const onLyricsChange = vi.fn();
    const { root, view } = mountWith({ session, api, onLyricsChange });
    await settle();
    expect(view.openLyrics()).toBe(true);
    await settle();
    expect(lyricsPanel(root).textContent).toContain("第一首歌词");

    session.playItem(buildMusicItem(TRACKS[1]));
    await settle();
    expect(lyricsPanel(root).hidden).toBe(false);
    expect(requestCalls(api, "/api/music/lyric/mu_track_2")).toHaveLength(1);
    expect(lyricsPanel(root).textContent).toContain("第二首歌词");
    expect(lyricsPanel(root).textContent).not.toContain("第一首歌词");

    session.playItem({
      id: "radio_1",
      type: "radio",
      title: "交通广播",
      sourceId: "radio:test",
      streams: [{ id: "auto" }],
    });
    await settle();
    expect(view.isLyricsOpen()).toBe(false);
    expect(onLyricsChange).toHaveBeenLastCalledWith(false);
    expect(lyricsPanel(root).hidden).toBe(true);
    expect(lyricRows(root)).toHaveLength(0);
    expect(lyricsPanel(root).textContent).not.toContain("第二首歌词");
    view.destroy();
  });

  it("切回已缓存曲目时会中止旧请求，迟到的歌词不会覆盖当前曲目", async () => {
    let releaseTrackOne: (value: any) => void = () => {};
    const pendingTrackOne = new Promise(resolve => { releaseTrackOne = resolve; });
    const api = makeApi({
      lyrics: (trackId: string) => {
        if (trackId === "mu_track_2") return { lyric: "[00:00.00]第二首缓存", tlyric: "", available: true };
        return pendingTrackOne;
      },
    });
    const session = createSession(buildMusicItem(TRACKS[1]));
    const { root, view } = mountWith({ session, api });
    await settle();
    expect(view.openLyrics()).toBe(true);
    await settle();
    expect(lyricsPanel(root).textContent).toContain("第二首缓存");

    session.playItem(buildMusicItem(TRACKS[0]));
    await settle(2);
    const firstRequest = requestCalls(api, "/api/music/lyric/mu_track_1")[0];
    expect(firstRequest).toBeTruthy();
    expect(firstRequest.init.signal.aborted).toBe(false);

    session.playItem(buildMusicItem(TRACKS[1]));
    await settle();
    expect(firstRequest.init.signal.aborted).toBe(true);
    expect(lyricsPanel(root).textContent).toContain("第二首缓存");

    releaseTrackOne({ lyric: "[00:00.00]迟到第一首", tlyric: "", available: true });
    await settle();
    expect(lyricsPanel(root).textContent).toContain("第二首缓存");
    expect(lyricsPanel(root).textContent).not.toContain("迟到第一首");
    view.destroy();
  });

  it("Escape 关闭歌词并回调归还焦点，销毁时 abort 歌词请求并忽略迟到结果", async () => {
    const onLyricsFocusReturn = vi.fn();
    const onLyricsChange = vi.fn();
    const escaped = mountWith({
      session: createSession(buildMusicItem(TRACKS[0])),
      api: makeApi({ lyrics: { lyric: "[00:00.00]可用歌词", tlyric: "", available: true } }),
      onLyricsFocusReturn,
      onLyricsChange,
    });
    await settle();
    expect(escaped.view.openLyrics()).toBe(true);
    await settle();
    fire(lyricsPanel(escaped.root), "keydown", { key: "Escape" });
    await settle(1);
    expect(lyricsPanel(escaped.root).hidden).toBe(true);
    expect(escaped.view.isLyricsOpen()).toBe(false);
    expect(onLyricsFocusReturn).toHaveBeenCalledTimes(1);
    expect(onLyricsChange.mock.calls.map(([open]) => open)).toEqual([true, false]);
    escaped.view.destroy();

    let lyricInit: any = null;
    let release: (value: any) => void = () => {};
    const pending = new Promise(resolve => { release = resolve; });
    const pendingApi = makeApi({
      lyrics: (_trackId: string, init: any) => {
        lyricInit = init;
        return pending;
      },
    });
    const pendingView = mountWith({
      session: createSession(buildMusicItem(TRACKS[0])),
      api: pendingApi,
    });
    await settle();
    expect(pendingView.view.openLyrics()).toBe(true);
    await settle(2);
    expect(lyricInit && lyricInit.signal).toBeTruthy();
    expect(lyricInit.signal.aborted).toBe(false);
    pendingView.view.destroy();
    expect(lyricInit.signal.aborted).toBe(true);
    expect(pendingView.root.children).toHaveLength(0);
    release({ lyric: "[00:00.00]迟到歌词", tlyric: "", available: true });
    await settle();
    expect(pendingView.root.children).toHaveLength(0);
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
  it("reuses shared playlists within a session and refreshes recommendations on return", async () => {
    const until = Date.now() + 120_000;
    setSessionCatalogScope("catalog-listener", until);
    const api = makeApi({
      playlists: { playlists: [{ id: "pl_public", title: "公开歌单", description: "公开介绍" }] },
    });

    const first = mountWith({ api });
    await settle();
    first.view.destroy();
    const second = mountWith({ api });
    await settle();
    expect(second.root.textContent).toContain("公开歌单");
    expect(requestCalls(api, "/api/music/playlists")).toHaveLength(1);
    expect(requestCalls(api, "/api/music/recommendations")).toHaveLength(2);

    await second.view.refresh();
    expect(requestCalls(api, "/api/music/playlists")).toHaveLength(2);
    second.view.destroy();
    setSessionCatalogScope("another-listener", until);
    const next = mountWith({ api });
    await settle();
    expect(requestCalls(api, "/api/music/playlists")).toHaveLength(3);
    next.view.destroy();
  });

  it("fetches music metadata again when artwork uses a signed URL", async () => {
    setSessionCatalogScope("catalog-listener", Date.now() + 120_000);
    const api = makeApi({
      search: { items: [{ ...TRACKS[0], artwork: "https://img.example/cover.jpg?signature=fixture" }] },
    });
    const initial = { tab: "search", query: "example" };
    const first = mountWith({ api, initial });
    await settle();
    first.view.destroy();
    const second = mountWith({ api, initial });
    await settle();
    expect(requestCalls(api, "/api/music/search")).toHaveLength(2);
    second.view.destroy();
  });

  it("默认进入音乐首页、显示六个导航栏目并加载共享歌单，不发起搜索请求", async () => {
    const { root, api, session, library, view } = mountWith();
    await settle();
    expect(root.textContent).toContain("音乐");
    expect(searchForm(root)).toBeTruthy();
    expect(searchInput(root).getAttribute("type")).toBe("search");
    const navTabs = findAll(root, node => node.classList.contains("music-tab"));
    expect(navTabs.map(node => node.getAttribute("data-music-tab"))).toEqual([
      "home",
      "discover",
      "playlists",
      "favorites",
      "collections",
      "recent",
      "settings",
    ]);
    expect(navTabs.map(node => node.textContent)).toEqual(["首页", "发现", "歌单", "喜欢", "收藏", "最近", "设置"]);
    expect(byAttr(root, "data-music-home-discover-entry")).toHaveLength(1);
    expect(requestCalls(api, "/api/music/charts")[0]?.params.get("platform")).toBe("tx");
    expect(requestCalls(api, "/api/music/recommend-tags")[0]?.params.get("platform")).toBe("tx");
    expect(requestCalls(api, "/api/music/hot-search")[0]?.params.get("platform")).toBe("tx");
    expect(byAttr(root, "data-music-tab", "search")).toHaveLength(0);
    expect(tabButton(root, "home").getAttribute("aria-selected")).toBe("true");
    expect(tabButton(root, "home").getAttribute("aria-current")).toBe("page");
    expect(tabButton(root, "home").getAttribute("role")).toBe("tab");
    expect(byAttr(root, "role", "tabpanel")[0].getAttribute("id")).toBe("music-panel");
    expect(byAttr(root, "data-music-search-types")).toHaveLength(0);
    expect(byAttr(root, "data-music-sort")).toHaveLength(0);
    expect(findAll(root, node => node.classList.contains("music-app"))[0].getAttribute("data-music-tab")).toBe("home");
    expect(byAttr(root, "data-music-home")).toHaveLength(1);
    expect(root.textContent).toContain("音乐首页");
    expect(requestCalls(api, "/api/music/search")).toHaveLength(0);
    expect(requestCalls(api, "/api/music/playlists")).toHaveLength(1);
    expect(session.subscribe).toHaveBeenCalledTimes(1);
    expect(library.subscribe).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("首页全空时显示欢迎与搜索引导，点击后进入搜索并聚焦输入框", async () => {
    const session = createSession();
    const { root, api, session: mountedSession, view } = mountWith({ session });
    await settle();
    expect(byAttr(root, "data-music-home-welcome")).toHaveLength(1);
    expect(root.textContent).toContain("欢迎来到 MyTV 音乐");
    expect(root.textContent).toContain("搜索音乐");
    expect(root.textContent).toContain("曲库暂无歌曲或歌单");
    expect(byAttr(root, "data-music-home-empty", "catalog")).toHaveLength(1);
    for (const kind of ["for-you", "discover", "top-liked", "playlists", "recent", "favorites"]) {
      expect(byAttr(root, "data-music-home-section", kind)).toHaveLength(0);
    }
    const random = byAction(root, "random-play");
    expect(random).toBeTruthy();
    expect(random.disabled).toBe(true);
    fire(random, "click");
    await settle();
    expect(mountedSession.setQueue).not.toHaveBeenCalled();
    const cta = byAction(root, "home-search");
    expect(cta).toBeTruthy();
    fire(cta, "click");
    await settle();
    const app = findAll(root, node => node.classList.contains("music-app"))[0];
    expect(app.getAttribute("data-music-tab")).toBe("search");
    expect(tabButton(root, "home").getAttribute("aria-selected")).toBe("false");
    expect(tabButton(root, "home").getAttribute("aria-current")).toBeNull();
    expect(byAttr(root, "role", "tabpanel")[0].getAttribute("aria-label")).toBe("搜索结果");
    expect(byAttr(root, "data-music-search-types")).toHaveLength(1);
    expect(byAttr(root, "data-music-sort")).toHaveLength(1);
    expect(searchInput(root).focused).toBe(true);
    expect(root.textContent).toContain("搜索全站曲库");
    expect(requestCalls(api, "/api/music/search")).toHaveLength(0);
    view.destroy();
  });

  it("首页按现有数据展示继续播放、最近收听、我的喜欢与共享歌单", async () => {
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

  it("提交搜索调用 /api/music/search?q=&type=music&page=&limit=&platform= 并渲染结果字段", async () => {
    const { root, api, view } = mountWith();
    await submitSearch(root, "起风了");
    const calls = requestCalls(api, "/api/music/search");
    expect(calls).toHaveLength(1);
    expect(calls[0].params.get("q")).toBe("起风了");
    expect(calls[0].params.get("type")).toBe("music");
    expect(calls[0].params.get("page")).toBe("1");
    expect(calls[0].params.get("limit")).toBe("20");
    expect(calls[0].params.get("platform")).toBeNull();
    expect(searchTypeButton(root, "music").getAttribute("aria-pressed")).toBe("true");
    expect(sortSelect(root).value).toBe("relevance");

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

  it("歌曲/歌手/专辑/歌单类型切换按 type 请求并渲染实体卡片，空关键词不请求", async () => {
    const api = makeApi({
      searchByType: {
        music: { items: TRACKS, hasMore: false, total: 2 },
        artist: { items: [ENTITIES[0]], hasMore: false, total: 1 },
        album: { items: [ENTITIES[1]], hasMore: false, total: 1 },
        playlist: { items: [ENTITIES[2]], hasMore: false, total: 1 },
      },
    });
    const { root, view } = mountWith({ api });
    await submitSearch(root, "周杰伦");
    expect(requestCalls(api, "/api/music/search").at(-1)!.params.get("type")).toBe("music");
    expect(trackRows(root)).toHaveLength(2);

    await chooseSearchType(root, "artist");
    let call = requestCalls(api, "/api/music/search").at(-1)!;
    expect(call.params.get("q")).toBe("周杰伦");
    expect(call.params.get("type")).toBe("artist");
    expect(searchTypeButton(root, "artist").getAttribute("aria-pressed")).toBe("true");
    expect(searchTypeButton(root, "music").getAttribute("aria-pressed")).toBe("false");
    expect(trackRows(root)).toHaveLength(0);
    expect(entityCards(root)).toHaveLength(1);
    const artistCard = entityCard(root, "me_artist_1");
    expect(artistCard.textContent).toContain("周杰伦");
    expect(artistCard.textContent).toContain("华语流行歌手");
    expect(artistCard.textContent).toContain("30 首");
    expect(artistCard.textContent).toContain("网易云");
    expect(artistCard.textContent).toContain("查看详情");
    expect(root.textContent).not.toContain("private-script");
    expect(root.textContent).not.toContain("upstream.example");

    await chooseSearchType(root, "album");
    call = requestCalls(api, "/api/music/search").at(-1)!;
    expect(call.params.get("type")).toBe("album");
    expect(call.params.get("q")).toBe("周杰伦");
    expect(entityCard(root, "me_album_1").textContent).toContain("十一月的萧邦");
    expect(entityCard(root, "me_album_1").textContent).toContain("2 首");

    await chooseSearchType(root, "playlist");
    call = requestCalls(api, "/api/music/search").at(-1)!;
    expect(call.params.get("type")).toBe("playlist");
    expect(entityCard(root, "me_playlist_1").textContent).toContain("周杰伦精选");
    expect(entityCard(root, "me_playlist_1").textContent).toContain("编辑");
    expect(entityCard(root, "me_playlist_1").textContent).toContain("网易云");

    fire(searchTypeButton(root, "playlist"), "keydown", { key: "ArrowLeft" });
    await settle();
    expect(searchTypeButton(root, "album").getAttribute("aria-pressed")).toBe("true");
    expect(searchTypeButton(root, "album").focused).toBe(true);
    expect(requestCalls(api, "/api/music/search").at(-1)!.params.get("type")).toBe("album");

    await chooseSearchType(root, "music");
    fire(byAction(root, "clear-search"), "click");
    await settle();
    const before = requestCalls(api, "/api/music/search").length;
    await chooseSearchType(root, "artist");
    expect(requestCalls(api, "/api/music/search")).toHaveLength(before);
    expect(root.textContent).toContain("搜索歌手");
    view.destroy();
  });

  it("切换类型时忽略旧类型迟到结果，避免串类型", async () => {
    let releaseMusic: (value: any) => void = () => {};
    let musicInit: any = null;
    const pendingMusic = new Promise<any>(resolve => { releaseMusic = resolve; });
    const api = makeApi({
      search: (params: URLSearchParams, init: any) => {
        if (params.get("type") === "music") {
          musicInit = init;
          return pendingMusic;
        }
        return { items: [ENTITIES[0]], hasMore: false, total: 1 };
      },
    });
    const { root, view } = mountWith({ api });
    const input = searchInput(root);
    input.value = "周杰伦";
    fire(input, "input");
    fire(searchForm(root), "submit");
    await settle(2);
    await chooseSearchType(root, "artist");
    expect(entityCards(root)).toHaveLength(1);
    expect(musicInit?.signal?.aborted).toBe(true);

    releaseMusic({ items: TRACKS, hasMore: false, total: 2 });
    await settle();
    expect(entityCards(root)).toHaveLength(1);
    expect(trackRows(root)).toHaveLength(0);
    expect(view.capture()).toMatchObject({ searchType: "artist" });
    view.destroy();
  });

  it("实体卡片进入详情，支持播放全部、单曲播放、收藏、分页去重与返回原搜索状态", async () => {
    const thirdTrack = {
      ...TRACKS[0],
      id: "mu_track_3",
      title: "晴天",
      platform: "wy",
      trackId: "186016",
      qualities: ["320k"],
    };
    const api = makeApi({
      searchByType: {
        music: { items: TRACKS, hasMore: false, total: 2 },
        album: { items: [ENTITIES[1]], hasMore: false, total: 1 },
      },
      entity: (id: string, params: URLSearchParams) => {
        const page = Number(params.get("page") || "1");
        expect(id).toBe("me_album_1");
        return {
          entity: ENTITIES[1],
          tracks: page === 1 ? [TRACKS[0], TRACKS[1]] : [TRACKS[1], thirdTrack],
          hasMore: page === 1,
        };
      },
    });
    const { root, session, library, view } = mountWith({ api });
    await submitSearch(root, "周杰伦");
    const platform = platformSelect(root);
    platform.value = "wy";
    fire(platform, "change");
    await settle();
    await chooseSearchType(root, "album");
    expect(entityCards(root)).toHaveLength(1);
    const searchCallsBeforeDetail = requestCalls(api, "/api/music/search").length;

    fire(entityCard(root, "me_album_1"), "click");
    await settle(20);
    const detailCalls = requestCalls(api, "/api/music/entity/me_album_1");
    expect(detailCalls).toHaveLength(1);
    expect(detailCalls[0].params.get("page")).toBe("1");
    expect(byAttr(root, "data-music-entity-detail", "me_album_1")).toHaveLength(1);
    expect(root.textContent).toContain("十一月的萧邦");
    expect(root.textContent).toContain("第六张录音室专辑");
    expect(root.textContent).toContain("2 首");
    expect(root.textContent).toContain("QQ 音乐");
    expect(root.textContent).toContain("LX");
    expect(root.textContent).toContain("歌手：周杰伦");
    expect(trackRows(root)).toHaveLength(2);
    expect(byAttr(root, "data-music-favorite", "mu_track_2")).toHaveLength(1);
    expect(byAttr(root, "data-music-collection-add", "mu_track_2")).toHaveLength(1);

    fire(byAction(root, "play-entity-all"), "click");
    await settle();
    expect(session.setQueue).toHaveBeenCalledTimes(1);
    const [allItems, allTarget] = session.setQueue.mock.calls[0] as [any[], number];
    expect(allTarget).toBe(0);
    expect(allItems.map(item => item.id)).toEqual(["mu_track_1", "mu_track_2"]);

    fire(trackButton(root, "mu_track_2"), "click");
    await settle();
    expect(session.setQueue).toHaveBeenCalledTimes(2);
    const [singleItems, singleTarget] = session.setQueue.mock.calls[1] as [any[], number];
    expect(singleTarget).toBe(1);
    expect(singleItems.map(item => item.id)).toEqual(["mu_track_1", "mu_track_2"]);
    fire(favoriteButton(root, "mu_track_2"), "click");
    await settle();
    expect(library.toggleFavorite).toHaveBeenCalledTimes(1);

    fire(byAction(root, "load-more-entity"), "click");
    await settle();
    const pagedCalls = requestCalls(api, "/api/music/entity/me_album_1");
    expect(pagedCalls).toHaveLength(2);
    expect(pagedCalls[1].params.get("page")).toBe("2");
    expect(trackRows(root).map(node => node.getAttribute("data-music-id"))).toEqual([
      "mu_track_1",
      "mu_track_2",
      "mu_track_3",
    ]);
    expect(byAction(root, "load-more-entity")).toBeFalsy();

    fire(byAction(root, "entity-back"), "click");
    await settle();
    expect(entityCards(root)).toHaveLength(1);
    expect(searchInput(root).value).toBe("周杰伦");
    expect(platformSelect(root).value).toBe("wy");
    expect(searchTypeButton(root, "album").getAttribute("aria-pressed")).toBe("true");
    expect(sortSelect(root).value).toBe("name");
    expect(requestCalls(api, "/api/music/search")).toHaveLength(searchCallsBeforeDetail);
    view.destroy();
  });

  it("实体详情展示真实类型、平台协议、歌手、曲目数、简介与封面", async () => {
    const musicFreeArtist = {
      ...ENTITIES[0],
      id: "me_artist_mf",
      protocol: "musicfree",
      platform: "qishui",
      artwork: "https://img.example/musicfree-artist.jpg",
    };
    const api = makeApi({
      searchByType: {
        artist: { items: [musicFreeArtist], hasMore: false, total: 1 },
      },
      entities: [musicFreeArtist],
    });
    const { root, view } = mountWith({ api });
    await submitSearch(root, "周杰伦");
    await chooseSearchType(root, "artist");
    fire(entityCard(root, "me_artist_mf"), "click");
    await settle(20);
    const detail = byAttr(root, "data-music-entity-detail", "me_artist_mf")[0];
    expect(detail).toBeTruthy();
    expect(detail.textContent).toContain("歌手");
    expect(detail.textContent).toContain("汽水");
    expect(detail.textContent).toContain("MusicFree");
    expect(detail.textContent).toContain("歌手：周杰伦");
    expect(detail.textContent).toContain("30 首");
    expect(detail.textContent).toContain("华语流行歌手");
    const covers = findAll(detail, node => node.classList.contains("music-entity-banner-cover"));
    expect(covers).toHaveLength(1);
    expect(covers[0].tagName).toBe("IMG");
    expect(covers[0].getAttribute("src")).toBe("https://img.example/musicfree-artist.jpg");
    view.destroy();
  });

  it("实体详情覆盖加载中、普通错误重试与加载更多失败重试", async () => {
    let release: (value: any) => void = () => {};
    const pending = new Promise<any>(resolve => { release = resolve; });
    const loadingApi = makeApi({
      searchByType: {
        music: { items: TRACKS, hasMore: false, total: 2 },
        album: { items: [ENTITIES[1]], hasMore: false, total: 1 },
      },
      entity: () => pending,
    });
    const loading = mountWith({ api: loadingApi });
    await submitSearch(loading.root, "周杰伦");
    await chooseSearchType(loading.root, "album");
    fire(entityCard(loading.root, "me_album_1"), "click");
    await settle(2);
    expect(loading.root.textContent).toContain("正在加载专辑详情…");
    release({ entity: ENTITIES[1], tracks: TRACKS, hasMore: false });
    await settle(20);
    expect(trackRows(loading.root)).toHaveLength(2);
    loading.view.destroy();

    let pageOneFailures = 1;
    let pageTwoFailures = 1;
    const errorApi = makeApi({
      searchByType: {
        music: { items: TRACKS, hasMore: false, total: 2 },
        album: { items: [ENTITIES[1]], hasMore: false, total: 1 },
      },
      entity: (_id: string, params: URLSearchParams) => {
        const page = Number(params.get("page") || "1");
        if (page === 1 && pageOneFailures > 0) {
          pageOneFailures -= 1;
          throw Object.assign(new Error("详情服务暂不可用"), { status: 502, code: "music_entity_error" });
        }
        if (page === 2 && pageTwoFailures > 0) {
          pageTwoFailures -= 1;
          throw Object.assign(new Error("加载更多暂不可用"), { status: 502, code: "music_entity_error" });
        }
        return page === 1
          ? { entity: ENTITIES[1], tracks: [TRACKS[0]], hasMore: true }
          : { entity: ENTITIES[1], tracks: [TRACKS[1]], hasMore: false };
      },
    });
    const failed = mountWith({ api: errorApi });
    await submitSearch(failed.root, "周杰伦");
    await chooseSearchType(failed.root, "album");
    fire(entityCard(failed.root, "me_album_1"), "click");
    await settle();
    let alert = byAttr(failed.root, "role", "alert")[0];
    expect(alert.textContent).toContain("详情加载失败");
    expect(alert.textContent).toContain("详情服务暂不可用");
    fire(byAction(failed.root, "retry-entity"), "click");
    await settle();
    expect(trackRows(failed.root)).toHaveLength(1);
    fire(byAction(failed.root, "load-more-entity"), "click");
    await settle();
    alert = byAttr(failed.root, "role", "alert")[0];
    expect(alert.textContent).toContain("加载更多失败");
    expect(alert.textContent).toContain("加载更多暂不可用");
    expect(trackRows(failed.root)).toHaveLength(1);
    fire(byAction(failed.root, "retry-entity-more"), "click");
    await settle();
    expect(trackRows(failed.root)).toHaveLength(2);
    expect(byAction(failed.root, "load-more-entity")).toBeFalsy();
    failed.view.destroy();
  });

  it("实体详情 404 不支持与未找到展示专用空态并支持重试，空曲目禁用播放全部", async () => {
    let failures = 1;
    const api = makeApi({
      searchByType: {
        music: { items: TRACKS, hasMore: false, total: 2 },
        artist: { items: [ENTITIES[0]], hasMore: false, total: 1 },
      },
      entity: () => {
        if (failures > 0) {
          failures -= 1;
          throw Object.assign(new Error("not supported"), {
            status: 404,
            code: "music_entity_not_supported",
          });
        }
        return { entity: ENTITIES[0], tracks: TRACKS, hasMore: false };
      },
    });
    const unsupported = mountWith({ api });
    await submitSearch(unsupported.root, "周杰伦");
    await chooseSearchType(unsupported.root, "artist");
    fire(entityCard(unsupported.root, "me_artist_1"), "click");
    await settle();
    expect(unsupported.root.textContent).toContain("当前平台暂不支持该类型");
    expect(byAttr(unsupported.root, "role", "alert")).toHaveLength(0);
    fire(byAction(unsupported.root, "retry-entity"), "click");
    await settle(20);
    expect(trackRows(unsupported.root)).toHaveLength(2);
    unsupported.view.destroy();

    const missing = mountWith({
      api: makeApi({
        searchByType: {
          music: { items: TRACKS, hasMore: false, total: 2 },
          album: { items: [ENTITIES[1]], hasMore: false, total: 1 },
        },
        entityError: Object.assign(new Error("not found"), {
          status: 404,
          code: "music_entity_not_found",
        }),
      }),
    });
    await submitSearch(missing.root, "不存在");
    await chooseSearchType(missing.root, "album");
    fire(entityCard(missing.root, "me_album_1"), "click");
    await settle();
    expect(missing.root.textContent).toContain("未找到该专辑");
    expect(byAttr(missing.root, "role", "alert")).toHaveLength(0);
    missing.view.destroy();

    const empty = mountWith({
      api: makeApi({
        searchByType: {
          music: { items: TRACKS, hasMore: false, total: 2 },
          playlist: { items: [ENTITIES[2]], hasMore: false, total: 1 },
        },
        entity: { entity: ENTITIES[2], tracks: [], hasMore: false },
      }),
    });
    await submitSearch(empty.root, "空歌单");
    await chooseSearchType(empty.root, "playlist");
    fire(entityCard(empty.root, "me_playlist_1"), "click");
    await settle();
    expect(empty.root.textContent).toContain("暂无可播放曲目");
    expect((byAction(empty.root, "play-entity-all") as FakeNode).disabled).toBe(true);
    empty.view.destroy();
  });

  it("实体搜索 404 不支持/未找到不显示通用搜索失败，并保留重试", async () => {
    let unsupportedFailures = 1;
    const unsupportedApi = makeApi({
      search: (params: URLSearchParams) => {
        if (params.get("type") === "artist" && unsupportedFailures > 0) {
          unsupportedFailures -= 1;
          throw Object.assign(new Error("not supported"), {
            status: 404,
            code: "music_entity_not_supported",
          });
        }
        return { items: [ENTITIES[0]], hasMore: false, total: 1 };
      },
    });
    const unsupported = mountWith({ api: unsupportedApi });
    await submitSearch(unsupported.root, "周杰伦");
    await chooseSearchType(unsupported.root, "artist");
    expect(unsupported.root.textContent).toContain("当前平台暂不支持该类型");
    expect(byAttr(unsupported.root, "role", "alert")).toHaveLength(0);
    fire(byAction(unsupported.root, "retry-search"), "click");
    await settle();
    expect(entityCards(unsupported.root)).toHaveLength(1);
    unsupported.view.destroy();

    const notFound = mountWith({
      api: makeApi({
        search: (params: URLSearchParams) => {
          if (params.get("type") === "album") {
            throw Object.assign(new Error("not found"), {
              status: 404,
              code: "music_entity_not_found",
            });
          }
          return { items: TRACKS, hasMore: false, total: 2 };
        },
      }),
    });
    await submitSearch(notFound.root, "不存在");
    await chooseSearchType(notFound.root, "album");
    expect(notFound.root.textContent).toContain("没有找到相关专辑");
    expect(byAttr(notFound.root, "role", "alert")).toHaveLength(0);
    expect(byAction(notFound.root, "retry-search")).toBeTruthy();
    notFound.view.destroy();
  });

  it("歌曲按相关度/时长/音质稳定排序，平台筛选与排序状态重新搜索后保持", async () => {
    const tracks = [
      { ...TRACKS[0], id: "sort_a", title: "A", durationMs: 200000, qualities: ["128k"] },
      { ...TRACKS[1], id: "sort_b", title: "B", durationMs: 100000, qualities: ["320k"] },
      { ...TRACKS[0], id: "sort_c", title: "C", durationMs: 100000, qualities: ["320k"], platform: "tx" },
    ];
    const api = makeApi({
      search: (params: URLSearchParams) => {
        if (params.get("platform") === "tx") return { items: [tracks[2]], hasMore: false, total: 1 };
        return { items: tracks, hasMore: false, total: tracks.length };
      },
    });
    const { root, view } = mountWith({ api });
    await submitSearch(root, "排序");
    const ids = () => trackRows(root).map(node => node.getAttribute("data-music-id"));
    expect(ids()).toEqual(["sort_a", "sort_b", "sort_c"]);

    chooseSort(root, "duration_asc");
    expect(ids()).toEqual(["sort_b", "sort_c", "sort_a"]);
    chooseSort(root, "duration_desc");
    expect(ids()).toEqual(["sort_a", "sort_b", "sort_c"]);
    chooseSort(root, "quality_desc");
    expect(ids()).toEqual(["sort_b", "sort_c", "sort_a"]);

    const platform = platformSelect(root);
    platform.value = "tx";
    fire(platform, "change");
    await settle();
    const filtered = requestCalls(api, "/api/music/search").at(-1)!;
    expect(filtered.params.get("type")).toBe("music");
    expect(filtered.params.get("platform")).toBe("tx");
    expect(sortSelect(root).value).toBe("quality_desc");
    expect(ids()).toEqual(["sort_c"]);
    chooseSort(root, "relevance");
    fire(searchForm(root), "submit");
    await settle();
    expect(requestCalls(api, "/api/music/search").at(-1)!.params.get("platform")).toBe("tx");
    expect(sortSelect(root).value).toBe("relevance");
    view.destroy();
  });

  it("实体默认按名称稳定排序，支持曲目数降序、平台筛选和排序快照", async () => {
    const entities = [
      { ...ENTITIES[0], id: "ent_b1", title: "B", trackCount: 5 },
      { ...ENTITIES[0], id: "ent_a", title: "A", trackCount: 3 },
      { ...ENTITIES[0], id: "ent_b2", title: "B", trackCount: 5 },
    ];
    const api = makeApi({
      search: (params: URLSearchParams) => {
        if (params.get("type") === "music") return { items: TRACKS, hasMore: false, total: 2 };
        return { items: entities, hasMore: false, total: entities.length };
      },
    });
    const { root, view } = mountWith({ api });
    await submitSearch(root, "排序");
    await chooseSearchType(root, "artist");
    const entityIds = () => entityCards(root).map(node => node.getAttribute("data-music-entity"));
    expect(sortSelect(root).value).toBe("name");
    expect(entityIds()).toEqual(["ent_a", "ent_b1", "ent_b2"]);

    chooseSort(root, "track_count_desc");
    expect(entityIds()).toEqual(["ent_b1", "ent_b2", "ent_a"]);
    const platform = platformSelect(root);
    platform.value = "wy";
    fire(platform, "change");
    await settle();
    const filtered = requestCalls(api, "/api/music/search").at(-1)!;
    expect(filtered.params.get("type")).toBe("artist");
    expect(filtered.params.get("platform")).toBe("wy");
    expect(sortSelect(root).value).toBe("track_count_desc");
    fire(searchForm(root), "submit");
    await settle();
    expect(requestCalls(api, "/api/music/search").at(-1)!.params.get("type")).toBe("artist");
    expect(sortSelect(root).value).toBe("track_count_desc");
    expect(view.capture()).toMatchObject({ searchType: "artist", sort: "track_count_desc", platform: "wy" });
    view.destroy();
  });

  it("四种搜索类型的加载更多均追加去重", async () => {
    const thirdTrack = { ...TRACKS[0], id: "mu_track_3", title: "晴天", platform: "wy" };
    const secondArtist = { ...ENTITIES[0], id: "me_artist_2", title: "陈奕迅", trackCount: 20 };
    const secondAlbum = { ...ENTITIES[1], id: "me_album_2", title: "叶惠美", trackCount: 2 };
    const secondPlaylist = { ...ENTITIES[2], id: "me_playlist_2", title: "华语经典", trackCount: 8 };
    const cases: Array<{ type: string; first: any[]; second: any[]; expected: string[] }> = [
      { type: "music", first: [TRACKS[0], TRACKS[1]], second: [TRACKS[1], thirdTrack], expected: ["mu_track_1", "mu_track_2", "mu_track_3"] },
      { type: "artist", first: [ENTITIES[0]], second: [ENTITIES[0], secondArtist], expected: ["me_artist_1", "me_artist_2"] },
      { type: "album", first: [ENTITIES[1]], second: [ENTITIES[1], secondAlbum], expected: ["me_album_1", "me_album_2"] },
      { type: "playlist", first: [ENTITIES[2]], second: [ENTITIES[2], secondPlaylist], expected: ["me_playlist_1", "me_playlist_2"] },
    ];

    for (const testCase of cases) {
      const api = makeApi({
        search: (params: URLSearchParams) => {
          if (params.get("type") !== testCase.type) return { items: [], hasMore: false, total: 0 };
          const page = Number(params.get("page") || "1");
          return page === 1
            ? { items: testCase.first, hasMore: true, total: testCase.expected.length }
            : { items: testCase.second, hasMore: false, total: testCase.expected.length };
        },
      });
      const mounted = mountWith({ api });
      await submitSearch(mounted.root, "分页");
      if (testCase.type !== "music") await chooseSearchType(mounted.root, testCase.type);
      expect(mounted.root.textContent).toContain("搜索结果");
      fire(byAction(mounted.root, "load-more-search"), "click");
      await settle();
      const lastCall = requestCalls(api, "/api/music/search").at(-1)!;
      expect(lastCall.params.get("type")).toBe(testCase.type);
      expect(lastCall.params.get("page")).toBe("2");
      const ids = testCase.type === "music"
        ? trackRows(mounted.root).map(node => node.getAttribute("data-music-id"))
        : entityCards(mounted.root).map(node => node.getAttribute("data-music-entity"));
      expect(ids).toHaveLength(testCase.expected.length);
      expect(new Set(ids).size).toBe(testCase.expected.length);
      expect([...ids].sort()).toEqual([...testCase.expected].sort());
      expect(byAction(mounted.root, "load-more-search")).toBeFalsy();
      mounted.view.destroy();
    }
  });

  it("搜索/详情快照恢复查询、类型、排序、平台和已加载结果，旧快照默认 music/relevance", async () => {
    const api = makeApi({
      searchByType: {
        music: { items: TRACKS, hasMore: false, total: 2 },
        album: { items: [ENTITIES[1]], hasMore: false, total: 1 },
      },
      entity: { entity: ENTITIES[1], tracks: TRACKS, hasMore: false },
    });
    const first = mountWith({ api });
    await submitSearch(first.root, "周杰伦");
    const platform = platformSelect(first.root);
    platform.value = "wy";
    fire(platform, "change");
    await settle();
    await chooseSearchType(first.root, "album");
    chooseSort(first.root, "track_count_desc");
    fire(entityCard(first.root, "me_album_1"), "click");
    await settle(20);
    const snapshot = first.view.capture();
    expect(snapshot).toMatchObject({
      v: 1,
      tab: "search",
      query: "周杰伦",
      platform: "wy",
      searchType: "album",
      sort: "track_count_desc",
      entityId: "me_album_1",
      entityType: "album",
    });
    first.view.destroy();

    const restored = mountWith({ api, initial: snapshot });
    await settle(30);
    expect(byAttr(restored.root, "data-music-entity-detail", "me_album_1")).toHaveLength(1);
    expect(trackRows(restored.root)).toHaveLength(2);
    expect(searchInput(restored.root).value).toBe("周杰伦");
    expect(platformSelect(restored.root).value).toBe("wy");
    expect(searchTypeButton(restored.root, "album").getAttribute("aria-pressed")).toBe("true");
    expect(sortSelect(restored.root).value).toBe("track_count_desc");
    fire(byAction(restored.root, "entity-back"), "click");
    await settle();
    expect(entityCards(restored.root)).toHaveLength(1);
    expect(searchInput(restored.root).value).toBe("周杰伦");
    expect(platformSelect(restored.root).value).toBe("wy");
    restored.view.destroy();

    const inPlace = mountWith({ api });
    await settle();
    await inPlace.view.restore(snapshot);
    await settle(20);
    expect(byAttr(inPlace.root, "data-music-entity-detail", "me_album_1")).toHaveLength(1);
    expect(trackRows(inPlace.root)).toHaveLength(2);
    expect(searchTypeButton(inPlace.root, "album").getAttribute("aria-pressed")).toBe("true");
    expect(sortSelect(inPlace.root).value).toBe("track_count_desc");
    inPlace.view.destroy();

    const oldApi = makeApi();
    const old = mountWith({
      api: oldApi,
      initial: { v: 1, tab: "search", query: "起风了", platform: "", playlistId: "", collectionId: "" },
    });
    await settle(20);
    expect(searchTypeButton(old.root, "music").getAttribute("aria-pressed")).toBe("true");
    expect(sortSelect(old.root).value).toBe("relevance");
    expect(byAttr(old.root, "data-music-entity-detail")).toHaveLength(0);
    expect(requestCalls(oldApi, "/api/music/search")[0].params.get("type")).toBe("music");
    old.view.destroy();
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

  it("renders compact track rows with aligned source, duration and action columns", async () => {
    const session = { ...createSession(), appendToQueue: vi.fn(() => true) };
    const { root, view } = mountWith({ session });
    await submitSearch(root, "起风了");
    const row = byAttr(root, "data-music-id", TRACKS[0].id)[0];
    const play = trackButton(root, TRACKS[0].id);
    const meta = findAll(row, node => node.classList.contains("music-track-meta"))[0];
    const source = findAll(row, node => node.classList.contains("music-track-source"))[0];
    const duration = findAll(row, node => node.classList.contains("music-track-duration"))[0];
    const actions = findAll(row, node => node.classList.contains("music-track-actions"))[0];
    const titleRow = findAll(play, node => node.getAttribute("data-music-title-row") !== null)[0];
    expect(titleRow).toBeTruthy();
    expect(titleRow.textContent).toContain(TRACKS[0].title);
    expect(findAll(play, node => node.getAttribute("data-music-track-entity") !== null)).toHaveLength(0);
    expect(findAll(play, node => node.classList.contains("music-platform-tag"))).toHaveLength(0);
    expect(findAll(play, node => node.classList.contains("music-track-duration"))).toHaveLength(0);
    expect(findAll(meta, node => node.getAttribute("data-music-track-entity") !== null).map(node => node.getAttribute("data-music-track-entity")))
      .toEqual(["artist", "album"]);
    expect(meta.textContent).toContain(TRACKS[0].artist);
    expect(meta.textContent).toContain(TRACKS[0].album);
    expect(source.textContent).toContain("汽水");
    expect(duration.textContent).toBe("4:29");
    const order = row.children.filter(child => child instanceof FakeNode).map(child =>
      child.classList.contains("music-track-main") ? "main"
        : child.classList.contains("music-track-meta") ? "meta"
          : child.classList.contains("music-track-source") ? "source"
            : child.classList.contains("music-track-duration") ? "duration"
              : child.classList.contains("music-track-actions") ? "actions" : "other");
    expect(order).toEqual(["main", "meta", "source", "duration", "actions"]);
    const buttons = findAll(actions, node => node.tagName === "BUTTON");
    expect(buttons.map(node => node.getAttribute("data-music-queue-add") ? "queue"
      : node.getAttribute("data-music-favorite") ? "favorite"
        : node.getAttribute("data-music-collection-add") ? "collection"
          : node.getAttribute("data-music-action") || "")).toEqual(["queue", "favorite", "collection", "audio-info"]);
    fire(buttons[0], "click");
    expect(session.appendToQueue).toHaveBeenCalledWith(expect.objectContaining({ id: TRACKS[0].id }));
    fire(findAll(meta, node => node.getAttribute("data-music-track-entity") === "artist")[0], "click");
    await settle();
    expect(session.setQueue).not.toHaveBeenCalled();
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

  it("喜欢写入 AudioLibrary music 实例并在喜欢栏目查看/取消，未登录时禁用喜欢", async () => {
    const { root, library, view } = mountWith();
    await submitSearch(root, "起风了");
    const fav = favoriteButton(root, "mu_track_1");
    expect(fav.getAttribute("aria-pressed")).toBe("false");
    fire(fav, "click");
    await settle();
    expect(library.toggleFavorite).toHaveBeenCalledTimes(1);
    expect(library.toggleFavorite.mock.calls[0][0]).toMatchObject({ id: "mu_track_1", type: "music" });
    expect(fav.getAttribute("aria-pressed")).toBe("true");
    expect(fav.textContent).toBe("♥");
    expect(fav.getAttribute("aria-label")).toContain("取消喜欢");

    await openTab(root, "favorites");
    expect(trackRows(root)).toHaveLength(1);
    expect(trackRows(root)[0].textContent).toContain("起风了");
    fire(favoriteButton(root, "mu_track_1"), "click");
    await settle();
    expect(root.textContent).toContain("还没有喜欢的歌曲");
    view.destroy();

    const offline = mountWith({ library: null });
    await submitSearch(offline.root, "起风了");
    expect(favoriteButton(offline.root, "mu_track_1").disabled).toBe(true);
    await openTab(offline.root, "favorites");
    expect(offline.root.textContent).toContain("还没有喜欢的歌曲");
    offline.view.destroy();
  });

  it("最近栏目展示播放过的歌曲并可直接播放", async () => {
    const { root, session, library, view } = mountWith();
    await openTab(root, "recent");
    expect(findAll(root, node => node.classList.contains("music-app"))[0].getAttribute("data-music-tab")).toBe("recent");
    expect(byAttr(root, "data-music-search-types")).toHaveLength(0);
    expect(root.textContent).toContain("还没有最近播放");
    await openSearchView(root);
    await submitSearch(root, "起风了");
    fire(trackButton(root, "mu_track_1"), "click");
    await settle();
    expect(library.recordRecent).toHaveBeenCalled();
    await openTab(root, "recent");
    expect(trackRows(root)).toHaveLength(1);
    expect(trackRows(root)[0].textContent).toContain("起风了");
    await openSearchView(root);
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
    expect(root.textContent).toContain("2 首");
    expect(root.textContent).toContain("更新于 2026-12-25");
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

  it("键盘可操作：方向键切换七个栏目、搜索视图无导航选中、Escape 与清除按钮复位", async () => {
    const { root, view } = mountWith();
    await settle();
    const app = findAll(root, node => node.classList.contains("music-app"))[0];
    expect(tabButton(root, "home").getAttribute("aria-selected")).toBe("true");
    fire(tabButton(root, "home"), "keydown", { key: "ArrowDown" });
    await settle();
    expect(tabButton(root, "discover").getAttribute("aria-selected")).toBe("true");
    expect(tabButton(root, "discover").getAttribute("aria-current")).toBe("page");
    expect(tabButton(root, "discover").focused).toBe(true);
    fire(tabButton(root, "discover"), "keydown", { key: "ArrowRight" });
    await settle();
    expect(tabButton(root, "playlists").getAttribute("aria-selected")).toBe("true");
    expect(tabButton(root, "playlists").focused).toBe(true);
    fire(tabButton(root, "playlists"), "keydown", { key: "ArrowLeft" });
    await settle();
    expect(tabButton(root, "discover").getAttribute("aria-selected")).toBe("true");
    fire(tabButton(root, "discover"), "keydown", { key: "ArrowLeft" });
    await settle();
    expect(tabButton(root, "home").getAttribute("aria-selected")).toBe("true");
    fire(tabButton(root, "home"), "keydown", { key: "End" });
    await settle();
    expect(tabButton(root, "settings").getAttribute("aria-selected")).toBe("true");
    expect(tabButton(root, "settings").focused).toBe(true);
    fire(tabButton(root, "settings"), "keydown", { key: "Home" });
    await settle();
    expect(tabButton(root, "home").getAttribute("aria-selected")).toBe("true");

    await submitSearch(root, "起风了");
    expect(trackRows(root)).toHaveLength(2);
    expect(app.getAttribute("data-music-tab")).toBe("search");
    for (const tab of ["home", "discover", "playlists", "favorites", "collections", "recent", "settings"]) {
      expect(tabButton(root, tab).getAttribute("aria-selected")).toBe("false");
      expect(tabButton(root, tab).getAttribute("aria-current")).toBeNull();
    }
    expect(byAttr(root, "role", "tabpanel")[0].getAttribute("aria-label")).toBe("搜索结果");
    fire(searchInput(root), "keydown", { key: "Escape" });
    await settle();
    expect(searchInput(root).value).toBe("");
    expect(trackRows(root)).toHaveLength(0);
    expect(root.textContent).toContain("搜索全站曲库");
    expect(app.getAttribute("data-music-tab")).toBe("search");

    const input = searchInput(root);
    input.value = "夜曲";
    fire(input, "input");
    expect(byAction(root, "clear-search").hidden).toBe(false);
    fire(byAction(root, "clear-search"), "click");
    expect(byAction(root, "clear-search").hidden).toBe(true);
    expect(byAction(root, "search-home")).toBeTruthy();
    fire(byAction(root, "search-home"), "click");
    await settle();
    expect(tabButton(root, "home").getAttribute("aria-selected")).toBe("true");
    expect(app.getAttribute("data-music-tab")).toBe("home");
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
    expect(restoredDetail.root.textContent).toContain("还没有喜欢的歌曲");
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

describe("music 0.15.6c1b information architecture", () => {
  it("全局搜索从任意栏目进入搜索视图，导航无选中且旧搜索快照兼容", async () => {
    const { root, api, view } = mountWith();
    await settle();
    const app = () => findAll(root, node => node.classList.contains("music-app"))[0];
    expect(app().getAttribute("data-music-tab")).toBe("home");
    expect(byAttr(root, "data-music-search-types")).toHaveLength(0);
    expect(byAttr(root, "data-music-sort")).toHaveLength(0);

    await openTab(root, "playlists");
    expect(app().getAttribute("data-music-tab")).toBe("playlists");
    expect(byAttr(root, "data-music-search-types")).toHaveLength(0);
    await openTab(root, "favorites");
    expect(app().getAttribute("data-music-tab")).toBe("favorites");
    expect(byAttr(root, "data-music-subtabs", "likes")).toHaveLength(1);
    await openTab(root, "collections");
    expect(app().getAttribute("data-music-tab")).toBe("collections");
    expect(byAttr(root, "data-music-subtabs", "collections")).toHaveLength(1);

    await submitSearch(root, "起风了");
    expect(app().getAttribute("data-music-tab")).toBe("search");
    expect(byAttr(root, "role", "tabpanel")[0].getAttribute("aria-label")).toBe("搜索结果");
    expect(byAttr(root, "data-music-search-head")).toHaveLength(1);
    expect(byAttr(root, "data-music-search-types")[0].getAttribute("role")).toBe("tablist");
    expect(searchTypeButton(root, "music").getAttribute("role")).toBe("tab");
    expect(platformSelect(root)).toBeTruthy();
    expect(sortSelect(root)).toBeTruthy();
    expect(byAction(root, "search-clear")).toBeTruthy();
    expect(byAction(root, "search-home")).toBeTruthy();
    for (const tab of ["home", "discover", "playlists", "favorites", "collections", "recent"]) {
      expect(tabButton(root, tab).getAttribute("aria-selected")).toBe("false");
      expect(tabButton(root, tab).getAttribute("aria-current")).toBeNull();
    }
    fire(byAction(root, "search-home"), "click");
    await settle();
    expect(app().getAttribute("data-music-tab")).toBe("home");
    expect(byAttr(root, "data-music-search-types")).toHaveLength(0);

    const oldSearch = mountWith({ initial: { v: 1, tab: "search", query: "起风了" } });
    await settle(20);
    expect(findAll(oldSearch.root, node => node.classList.contains("music-app"))[0].getAttribute("data-music-tab")).toBe("search");
    expect(trackRows(oldSearch.root)).toHaveLength(2);
    expect(oldSearch.view.capture()).toMatchObject({ likesType: "music", collectionsType: "folders" });
    oldSearch.view.destroy();

    const before = requestCalls(api, "/api/music/search").length;
    await view.restore({ v: 1, tab: "search", query: "" });
    expect(byAttr(root, "role", "tabpanel")[0].getAttribute("aria-label")).toBe("搜索结果");
    expect(root.textContent).toContain("搜索全站曲库");
    expect(requestCalls(api, "/api/music/search")).toHaveLength(before);

    await view.restore({ v: 1, tab: "favorites", likesType: "artist", collectionsType: "music" });
    expect(view.capture()).toMatchObject({ tab: "favorites", likesType: "artist", collectionsType: "music" });
    expect(subTabButton(root, "likes", "artist").getAttribute("aria-selected")).toBe("true");
    await view.restore({ v: 1, tab: "favorites", query: "", platform: "", playlistId: "" });
    expect(subTabButton(root, "likes", "music").getAttribute("aria-selected")).toBe("true");
    expect(root.textContent).toContain("还没有喜欢的歌曲");
    view.destroy();
  });

  it("喜欢二级 Tab 支持方向键、实体喜欢/取消与真实空态", async () => {
    const entityLikes = createEntityLikes([ENTITIES[0]]);
    const library = createLibrary({ favorites: [buildMusicItem(TRACKS[0])] });
    const { root, view } = mountWith({ library, entityLikes: entityLikes.likes });
    await settle();
    await openTab(root, "favorites");
    expect(byAttr(root, "data-music-subtabs", "likes")[0].getAttribute("role")).toBe("tablist");
    expect(["music", "artist", "album", "playlist"].map(value => subTabButton(root, "likes", value).getAttribute("role")))
      .toEqual(["tab", "tab", "tab", "tab"]);
    expect(subTabButton(root, "likes", "music").getAttribute("aria-selected")).toBe("true");
    expect(subTabButton(root, "likes", "music").getAttribute("aria-controls")).toBe("music-likes-panel");
    expect(byAttr(root, "data-music-subpanel", "likes")[0].getAttribute("role")).toBe("tabpanel");
    expect(trackRows(root)).toHaveLength(1);

    fire(subTabButton(root, "likes", "artist"), "click");
    await settle();
    expect(subTabButton(root, "likes", "artist").getAttribute("aria-selected")).toBe("true");
    expect(entityCards(root)).toHaveLength(1);
    expect(entityCard(root, "me_artist_1").textContent).toContain("周杰伦");
    const likeButton = entityLikeButton(root, "artist:me_artist_1");
    expect(likeButton.textContent).toBe("♥");
    expect(likeButton.getAttribute("aria-pressed")).toBe("true");
    expect(likeButton.getAttribute("aria-label")).toContain("取消喜欢");
    expect(entityCollectionButton(root, "artist:me_artist_1")).toBeTruthy();

    fire(subTabButton(root, "likes", "artist"), "keydown", { key: "ArrowRight" });
    await settle();
    expect(subTabButton(root, "likes", "album").getAttribute("aria-selected")).toBe("true");
    expect(subTabButton(root, "likes", "album").focused).toBe(true);
    expect(root.textContent).toContain("还没有喜欢的专辑");
    expect(root.textContent).not.toContain("已取消喜欢");

    fire(subTabButton(root, "likes", "album"), "keydown", { key: "ArrowLeft" });
    await settle();
    fire(entityLikeButton(root, "artist:me_artist_1"), "click");
    await settle();
    expect(entityLikes.likes.list("artist")).toHaveLength(0);
    expect(library.toggleFavorite).not.toHaveBeenCalled();
    expect(root.textContent).toContain("还没有喜欢的歌手");
    expect(byAttr(root, "data-music-notice")[0].textContent).toContain("已取消喜欢");
    view.destroy();
  });

  it("实体卡片无按钮嵌套，卡片与详情提供喜欢和收藏夹，未知元信息显示占位", async () => {
    const minimal = {
      id: "me_artist_2",
      entityType: "artist",
      protocol: "",
      platform: "wy",
      trackId: "artist-2",
      title: "未知歌手实体",
      artist: "",
      artwork: "",
      description: "",
      trackCount: null,
    };
    const api = makeApi({
      searchByType: {
        music: { items: HEX_TRACKS, hasMore: false, total: 2 },
        artist: { items: [ENTITIES[0], minimal], hasMore: false, total: 2 },
      },
      entity: (id: string) => ({
        entity: id === minimal.id ? minimal : ENTITIES[0],
        tracks: id === minimal.id ? [] : HEX_TRACKS,
        hasMore: false,
      }),
      trackCatalog: HEX_TRACKS,
      playlists: { playlists: [] },
    });
    const sync = createCollectionsSync();
    const collections = createMusicCollections({ sync, api });
    const folder = collections.create("实体收藏夹");
    const entityLikes = createEntityLikes();
    const { root, library, view } = mountWith({ api, collections, entityLikes: entityLikes.likes });
    await submitSearch(root, "周杰伦");
    await chooseSearchType(root, "artist");

    const main = entityCard(root, "me_artist_1");
    expect(main.tagName).toBe("BUTTON");
    expect(findAll(main, node => node !== main && node.tagName === "BUTTON")).toHaveLength(0);
    const card = main.parentNode as FakeNode;
    expect(card.className).toContain("music-entity-card");
    expect(findAll(card, node => node.tagName === "BUTTON")).toHaveLength(3);
    const like = entityLikeButton(root, "artist:me_artist_1");
    expect(like.textContent).toBe("♡");
    expect(like.getAttribute("aria-pressed")).toBe("false");
    fire(like, "click");
    await settle();
    expect(entityLikeButton(root, "artist:me_artist_1").textContent).toBe("♥");
    expect(entityLikeButton(root, "artist:me_artist_1").getAttribute("aria-pressed")).toBe("true");
    expect(entityLikes.likes.isLiked(ENTITIES[0])).toBe(true);
    expect(library.toggleFavorite).not.toHaveBeenCalled();

    const add = entityCollectionButton(root, "artist:me_artist_1");
    fire(add, "click");
    await settle();
    expect(byAttr(root, "data-music-collection-dialog")[0].hidden).toBe(false);
    expect(byAttr(root, "data-music-collection-dialog-panel")[0].getAttribute("data-music-collection-dialog-kind")).toBe("entity");
    expect(byAttr(root, "data-music-collection-dialog-panel")[0].textContent).toContain("歌手 · 周杰伦");
    fire(byAttr(root, "data-music-collection-choice", folder.id)[0], "click");
    await settle(20);
    expect(byAttr(root, "data-music-collection-dialog")[0].hidden).toBe(true);
    expect(add.getAttribute("aria-expanded")).toBe("false");
    expect(collections.get(folder.id).entities.map((item: any) => item.entityId)).toEqual(["me_artist_1"]);

    fire(entityCard(root, "me_artist_2"), "click");
    await settle(20);
    const detailBanner = byAttr(root, "data-music-entity-detail", "me_artist_2")[0];
    expect(detailBanner.textContent).toContain("歌手");
    expect(detailBanner.textContent).toContain("未知歌手");
    expect(detailBanner.textContent).toContain("暂无简介");
    expect(detailBanner.textContent).toContain("曲目数未知");
    expect(detailBanner.textContent).toContain("网易云");
    expect(byAttr(detailBanner, "data-music-entity-source")).toHaveLength(1);
    const unknownCover = findAll(detailBanner, node => node.classList.contains("music-entity-banner-cover"))[0];
    expect(unknownCover.tagName).toBe("SPAN");
    expect(entityLikeButton(root, "artist:me_artist_2")).toBeTruthy();
    expect(entityCollectionButton(root, "artist:me_artist_2")).toBeTruthy();

    fire(entityCollectionButton(root, "artist:me_artist_2"), "click");
    await settle();
    const nameInput = byAttr(root, "data-music-collection-dialog-name")[0] as FakeNode;
    nameInput.value = "新建实体夹";
    fire(byAttr(root, "data-music-collection-dialog-form")[0], "submit");
    await settle(30);
    const created = collections.list().find((item: any) => item.name === "新建实体夹");
    expect(created).toBeTruthy();
    expect(collections.get(created.id).entities[0].entityId).toBe("me_artist_2");

    fire(byAction(root, "entity-back"), "click");
    await settle();
    expect(entityCards(root)).toHaveLength(2);
    expect(searchInput(root).value).toBe("周杰伦");
    view.destroy();
  });

  it("收藏二级 Tab 展示跨收藏夹去重歌曲/实体，并支持空态与同步刷新", async () => {
    const sync = createCollectionsSync();
    const api = makeApi({
      search: { items: HEX_TRACKS, hasMore: false, total: 2 },
      trackCatalog: HEX_TRACKS,
      playlists: { playlists: [] },
    });
    const collections = createMusicCollections({ sync, api });
    const first = collections.create("收藏夹一");
    const second = collections.create("收藏夹二");
    collections.addTrack(first.id, HEX_TRACKS[0].id);
    collections.addTrack(second.id, HEX_TRACKS[0].id);
    collections.addTrack(second.id, HEX_TRACKS[1].id);
    collections.addEntity(first.id, ENTITIES[0]);
    collections.addEntity(second.id, ENTITIES[0]);
    collections.addEntity(second.id, ENTITIES[1]);
    const { root, view } = mountWith({ api, collections, entityLikes: createEntityLikes().likes });
    await settle();
    await openTab(root, "collections");
    await settle(20);
    expect(byAttr(root, "data-music-subtabs", "collections")[0].getAttribute("role")).toBe("tablist");
    expect(["folders", "music", "artist", "album", "playlist"].map(value => subTabButton(root, "collections", value).getAttribute("role")))
      .toEqual(["tab", "tab", "tab", "tab", "tab"]);
    expect(subTabButton(root, "collections", "folders").getAttribute("aria-selected")).toBe("true");

    fire(subTabButton(root, "collections", "music"), "click");
    await settle(30);
    expect(trackRows(root).map(node => node.getAttribute("data-music-id"))).toEqual([HEX_TRACKS[0].id, HEX_TRACKS[1].id]);
    expect(root.textContent).toContain("跨收藏夹去重");
    const trackCalls = requestCalls(api, "/api/music/tracks");
    expect(trackCalls).toHaveLength(1);
    expect(trackCalls[0].params.get("ids")?.split(",")).toEqual([HEX_TRACKS[0].id, HEX_TRACKS[1].id]);

    fire(subTabButton(root, "collections", "music"), "keydown", { key: "ArrowRight" });
    await settle(30);
    expect(subTabButton(root, "collections", "artist").getAttribute("aria-selected")).toBe("true");
    expect(subTabButton(root, "collections", "artist").focused).toBe(true);
    expect(entityCards(root)).toHaveLength(1);
    expect(entityCard(root, "me_artist_1")).toBeTruthy();
    expect(entityLikeButton(root, "artist:me_artist_1")).toBeTruthy();
    expect(entityCollectionButton(root, "artist:me_artist_1")).toBeTruthy();

    fire(subTabButton(root, "collections", "album"), "click");
    await settle(20);
    expect(entityCards(root).map(node => node.getAttribute("data-music-entity"))).toEqual(["me_album_1"]);
    fire(subTabButton(root, "collections", "playlist"), "click");
    await settle(20);
    expect(root.textContent).toContain("还没有收藏的歌单");

    collections.addEntity(first.id, ENTITIES[2]);
    await settle(40);
    expect(entityCard(root, "me_playlist_1")).toBeTruthy();
    view.destroy();
  });

  it("收藏夹详情同时展示歌曲和实体，并支持移出实体与旧曲目移出", async () => {
    const sync = createCollectionsSync();
    const api = makeApi({
      search: { items: HEX_TRACKS, hasMore: false, total: 2 },
      trackCatalog: HEX_TRACKS,
      playlists: { playlists: [] },
    });
    const collections = createMusicCollections({ sync, api });
    const folder = collections.create("混合收藏");
    collections.addTrack(folder.id, HEX_TRACKS[0].id);
    collections.addEntity(folder.id, ENTITIES[0]);
    const { root, view } = mountWith({ api, collections, entityLikes: createEntityLikes().likes });
    await settle();
    await openTab(root, "collections");
    await settle(20);
    expect(byAttr(root, "data-music-collection-id", folder.id)[0].textContent).toContain("1 首 · 1 个收藏项");
    fire(byAttr(root, "data-music-collection-open", folder.id)[0], "click");
    await settle(30);
    expect(byAttr(root, "data-music-collection-section", "tracks")).toHaveLength(1);
    expect(byAttr(root, "data-music-collection-section", "entities")).toHaveLength(1);
    expect(trackRows(root)).toHaveLength(1);
    expect(entityCards(root)).toHaveLength(1);
    expect(entityLikeButton(root, "artist:me_artist_1")).toBeTruthy();
    expect(entityCollectionButton(root, "artist:me_artist_1")).toBeTruthy();

    fire(byAttr(root, "data-music-entity-remove", "artist:me_artist_1")[0], "click");
    await settle(30);
    expect(collections.get(folder.id).entities).toEqual([]);
    expect(collections.get(folder.id).trackIds).toEqual([HEX_TRACKS[0].id]);
    expect(byAttr(root, "data-music-collection-section", "entities")).toHaveLength(0);
    expect(trackRows(root)).toHaveLength(1);

    fire(byAttr(root, "data-music-collection-remove", HEX_TRACKS[0].id)[0], "click");
    await settle(30);
    expect(root.textContent).toContain("这个收藏夹还没有歌曲或收藏项");
    view.destroy();
  });
});

describe("music collections view", () => {
  it("创建收藏夹、加入曲目、打开播放全部、移出并两段删除，默认收藏与共享歌单不混用", async () => {
    const { root, api, session, library, collections, sync, view } = mountCollections();
    await settle();
    await openTab(root, "collections");
    await settle();
    expect(root.textContent).toContain("还没有收藏夹");

    const nameInput = byAttr(root, "data-music-collection-name-input")[0];
    nameInput.value = "  通勤歌单  ";
    fire(byAttr(root, "data-music-collection-create-form")[0], "submit");
    await settle(20);
    expect(root.textContent).toContain("通勤歌单");
    expect(byAttr(root, "data-music-notice")[0].textContent).toContain("已创建收藏夹");
    expect(collections.list()).toHaveLength(1);
    const collectionId = collections.list()[0].id;
    expect(byAttr(root, "data-music-collection-id", collectionId)).toHaveLength(1);

    fire(byAttr(root, "data-music-collection-rename", collectionId)[0], "click");
    await settle();
    const renameInput = byAttr(root, "data-music-collection-rename-input", collectionId)[0];
    expect(renameInput.value).toBe("通勤歌单");
    renameInput.value = "上班路上";
    fire(byAttr(root, "data-music-collection-rename-form", collectionId)[0], "submit");
    await settle(20);
    expect(collections.get(collectionId).name).toBe("上班路上");
    expect(root.textContent).toContain("上班路上");

    await openSearchView(root);
    await submitSearch(root, "起风了");
    expect(trackRows(root)).toHaveLength(2);
    const addButton = byAttr(root, "data-music-collection-add", HEX_TRACKS[0].id)[0];
    expect(addButton.disabled).toBe(false);
    fire(addButton, "click");
    await settle();
    const picker = byAttr(root, "data-music-collection-dialog")[0];
    expect(picker.hidden).toBe(false);
    expect(addButton.getAttribute("aria-expanded")).toBe("true");
    const pickerPanel = byAttr(root, "data-music-collection-dialog-panel")[0];
    expect(pickerPanel.getAttribute("role")).toBe("dialog");
    expect(pickerPanel.getAttribute("aria-modal")).toBe("true");
    expect(pickerPanel.textContent).toContain("加入收藏夹");
    expect(pickerPanel.textContent).toContain("上班路上");
    fire(byAttr(root, "data-music-collection-choice", collectionId)[0], "click");
    await settle(20);
    expect(picker.hidden).toBe(true);
    expect(addButton.getAttribute("aria-expanded")).toBe("false");
    expect(collections.get(collectionId).trackIds).toEqual([HEX_TRACKS[0].id]);
    expect(library.toggleFavorite).not.toHaveBeenCalled();
    expect(sync.data.get("musicCollectionItem").size).toBe(1);
    expect(byAttr(root, "data-music-notice")[0].textContent).toContain("已加入收藏夹");

    await openTab(root, "collections");
    await settle(20);
    expect(root.textContent).toContain("1 首");
    fire(byAttr(root, "data-music-collection-open", collectionId)[0], "click");
    await settle(20);
    expect(byAttr(root, "data-music-collection-detail", collectionId)).toHaveLength(1);
    expect(trackRows(root)).toHaveLength(1);
    expect(trackRows(root)[0].textContent).toContain("起风了");
    const trackRequests = requestCalls(api, "/api/music/tracks");
    expect(trackRequests).toHaveLength(1);
    expect(trackRequests[0].params.get("ids")).toBe(HEX_TRACKS[0].id);

    fire(byAction(root, "play-collection"), "click");
    await settle();
    expect(session.setQueue).toHaveBeenCalledTimes(1);
    expect((session.setQueue.mock.calls[0][0] as any[]).map(item => item.id)).toEqual([HEX_TRACKS[0].id]);

    fire(byAttr(root, "data-music-collection-remove", HEX_TRACKS[0].id)[0], "click");
    await settle(20);
    expect(collections.get(collectionId).trackIds).toEqual([]);
    expect(root.textContent).toContain("这个收藏夹还没有歌曲");

    fire(byAction(root, "collection-back"), "click");
    await settle();
    expect(byAttr(root, "data-music-collection-id", collectionId)).toHaveLength(1);
    fire(byAttr(root, "data-music-collection-delete", collectionId)[0], "click");
    await settle();
    expect(byAttr(root, "data-music-collection-delete-confirm", collectionId)).toHaveLength(1);
    fire(byAttr(root, "data-music-collection-delete-confirm", collectionId)[0], "click");
    await settle(20);
    expect(collections.list()).toEqual([]);
    expect(root.textContent).toContain("还没有收藏夹");
    expect(library.getFavorites()).toEqual([]);
    view.destroy();
  });

  it("选择面板支持现场新建收藏夹，也可选择已有收藏夹，并显示操作反馈", async () => {
    const sync = createCollectionsSync();
    const api = makeApi({
      search: { items: HEX_TRACKS, hasMore: false, total: 2 },
      trackCatalog: HEX_TRACKS,
      playlists: { playlists: [] },
    });
    const collections = createMusicCollections({ sync, api });
    const existing = collections.create("旧收藏夹");
    const { root, session, view } = mountWith({ api, collections });
    await settle();
    await openSearchView(root);
    await submitSearch(root, "周杰伦");

    fire(byAttr(root, "data-music-collection-add", HEX_TRACKS[1].id)[0], "click");
    await settle();
    expect(byAttr(root, "data-music-collection-choice", existing.id)).toHaveLength(1);
    const dialogName = byAttr(root, "data-music-collection-dialog-name")[0];
    dialogName.value = "跑步歌单";
    fire(byAttr(root, "data-music-collection-dialog-form")[0], "submit");
    await settle(30);
    expect(byAttr(root, "data-music-collection-dialog")[0].hidden).toBe(true);
    const created = collections.list().find((item: any) => item.name === "跑步歌单");
    expect(created).toBeTruthy();
    expect(collections.get(created.id).trackIds).toEqual([HEX_TRACKS[1].id]);
    expect(byAttr(root, "data-music-notice")[0].textContent).toContain("已加入收藏夹");

    fire(byAttr(root, "data-music-collection-add", HEX_TRACKS[0].id)[0], "click");
    await settle();
    const pickerPanel = byAttr(root, "data-music-collection-dialog-panel")[0];
    expect(byAttr(pickerPanel, "data-music-collection-choice", existing.id)).toHaveLength(1);
    expect(byAttr(pickerPanel, "data-music-collection-choice", created.id)).toHaveLength(1);
    fire(byAttr(root, "data-music-collection-choice", existing.id)[0], "click");
    await settle(20);
    expect(collections.get(existing.id).trackIds).toEqual([HEX_TRACKS[0].id]);
    expect(collections.get(created.id).trackIds).toEqual([HEX_TRACKS[1].id]);
    expect(byAttr(root, "data-music-notice")[0].textContent).toContain("旧收藏夹");

    await openTab(root, "collections");
    await settle(20);
    expect(root.textContent).toContain("2 个收藏夹");
    expect(root.textContent).toContain("旧收藏夹");
    expect(root.textContent).toContain("跑步歌单");
    fire(byAttr(root, "data-music-collection-open", created.id)[0], "click");
    await settle(20);
    expect(trackRows(root)).toHaveLength(1);
    expect(trackRows(root)[0].textContent).toContain("夜曲");
    fire(trackButton(root, HEX_TRACKS[1].id), "click");
    await settle();
    expect(session.setQueue).toHaveBeenCalledTimes(1);
    expect((session.setQueue.mock.calls[0][0] as any[]).map(item => item.id)).toEqual([HEX_TRACKS[1].id]);
    view.destroy();
  });

  it("收藏夹快照保存 collectionId，并能恢复旧版只包含旧栏目的快照", async () => {
    const sync = createCollectionsSync();
    const api = makeApi({
      search: { items: HEX_TRACKS, hasMore: false, total: 2 },
      trackCatalog: HEX_TRACKS,
      playlists: { playlists: [] },
    });
    const collections = createMusicCollections({ sync, api });
    const created = collections.create("快照收藏夹");
    collections.addTrack(created.id, HEX_TRACKS[0].id);

    const first = mountWith({ api, collections });
    await settle();
    await openTab(first.root, "collections");
    await settle(20);
    fire(byAttr(first.root, "data-music-collection-open", created.id)[0], "click");
    await settle(20);
    const snapshot = first.view.capture();
    expect(snapshot).toMatchObject({ v: 1, tab: "collections", collectionId: created.id });
    first.view.destroy();

    const restored = mountWith({ api, collections, initial: snapshot });
    await settle(30);
    expect(byAttr(restored.root, "data-music-collection-detail", created.id)).toHaveLength(1);
    expect(trackRows(restored.root)).toHaveLength(1);
    expect(trackRows(restored.root)[0].textContent).toContain("起风了");

    await restored.view.restore({ v: 1, tab: "favorites", query: "", platform: "", playlistId: "" });
    await settle(20);
    expect(tabButton(restored.root, "favorites").getAttribute("aria-selected")).toBe("true");
    expect(restored.root.textContent).toContain("还没有喜欢的歌曲");
    expect(restored.view.capture().collectionId).toBe("");

    await restored.view.restore({ v: 1, tab: "collections", query: "", platform: "", playlistId: "" });
    await settle(20);
    expect(byAttr(restored.root, "data-music-collection-id", created.id)).toHaveLength(1);
    expect(byAttr(restored.root, "data-music-collection-detail")).toHaveLength(0);
    restored.view.destroy();
  });

  it("订阅同步变化会刷新收藏夹列表与打开中的详情", async () => {
    const { root, collections, view } = mountCollections();
    await settle();
    await openTab(root, "collections");
    await settle();
    const created = collections.create("外部同步");
    await settle(20);
    expect(byAttr(root, "data-music-collection-id", created.id)).toHaveLength(1);
    fire(byAttr(root, "data-music-collection-open", created.id)[0], "click");
    await settle(20);
    collections.addTrack(created.id, HEX_TRACKS[0].id);
    await settle(30);
    expect(trackRows(root)).toHaveLength(1);
    expect(trackRows(root)[0].textContent).toContain("起风了");
    view.destroy();
  });

  it("收藏夹曲目批量接口失败时显示错误与重试入口", async () => {
    const sync = createCollectionsSync();
    const api = makeApi({
      search: { items: HEX_TRACKS, hasMore: false, total: 2 },
      trackCatalog: HEX_TRACKS,
      tracksError: Object.assign(new Error("批量曲目接口暂不可用"), { status: 500 }),
      playlists: { playlists: [] },
    });
    const collections = createMusicCollections({ sync, api });
    const created = collections.create("错误收藏夹");
    collections.addTrack(created.id, HEX_TRACKS[0].id);
    const { root, view } = mountWith({ api, collections });
    await settle();
    await openTab(root, "collections");
    await settle(20);
    fire(byAttr(root, "data-music-collection-open", created.id)[0], "click");
    await settle(30);
    const alert = byAttr(root, "role", "alert")[0];
    expect(alert).toBeTruthy();
    expect(alert.textContent).toContain("收藏夹加载失败");
    expect(alert.textContent).toContain("批量曲目接口暂不可用");
    expect(byAction(root, "retry-collection")).toBeTruthy();
    view.destroy();
  });

  it("无 collections 服务时禁用加入收藏夹按钮并在收藏夹栏目提示", async () => {
    const { root, view } = mountWith();
    await settle();
    await openSearchView(root);
    await submitSearch(root, "起风了");
    const addButton = byAttr(root, "data-music-collection-add", TRACKS[0].id)[0];
    expect(addButton).toBeTruthy();
    expect(addButton.disabled).toBe(true);
    expect(addButton.getAttribute("title")).toContain("登录并开启同步");
    fire(addButton, "click");
    await settle();
    expect(byAttr(root, "data-music-collection-dialog")[0].hidden).toBe(true);
    expect(byAttr(root, "data-music-notice")[0].textContent).toContain("登录并开启同步");
    await openTab(root, "collections");
    await settle();
    expect(root.textContent).toContain("个人收藏夹不可用");
    expect(root.textContent).toContain("登录并开启同步");
    view.destroy();
  });
});

/* ================================ 推荐与音频信息 ================================ */

describe("music recommendations", () => {
  it("首页按需请求推荐并渲染 forYou/discover，可播放且 refresh 强制刷新", async () => {
    let recommendationCalls = 0;
    const api = makeApi({
      recommendations: () => {
        recommendationCalls += 1;
        if (recommendationCalls === 1) {
          return {
            forYou: [TRACKS[0]],
            discover: [TRACKS[1]],
            topLiked: [],
            personalized: true,
          };
        }
        return {
          forYou: [],
          discover: [{ ...TRACKS[1], id: "mu_track_refresh", title: "刷新推荐" }],
          topLiked: [],
          personalized: false,
        };
      },
    });
    const session = createSession();
    const { root, view } = mountWith({ api, session });
    await settle(20);

    const recommendationCallsLogged = requestCalls(api, "/api/music/recommendations");
    expect(recommendationCallsLogged).toHaveLength(1);
    expect(recommendationCallsLogged[0].params.get("limit")).toBe("6");
    expect(homeSection(root, "for-you").textContent).toContain("起风了");
    expect(homeSection(root, "discover").textContent).toContain("新歌速递");
    expect(homeSection(root, "discover").textContent).toContain("夜曲");
    expect(byAttr(root, "data-music-home-section", "top-liked")).toHaveLength(0);
    expect(byAttr(homeSection(root, "for-you"), "data-music-track", TRACKS[0].id)).toHaveLength(1);

    fire(byAttr(homeSection(root, "for-you"), "data-music-track", TRACKS[0].id)[0], "click");
    await settle(20);
    expect(session.setQueue).toHaveBeenCalledTimes(1);
    expect(session.setQueue.mock.calls[0][0][0].id).toBe(TRACKS[0].id);
    expect(session.setQueue.mock.calls[0][1]).toBe(0);
    expect(session.setQueue.mock.calls[0][2]).toEqual({ autoplay: true });

    await openSearchView(root);
    await openTab(root, "home");
    expect(requestCalls(api, "/api/music/recommendations")).toHaveLength(1);

    await view.refresh();
    await settle(20);
    expect(requestCalls(api, "/api/music/recommendations")).toHaveLength(2);
    expect(byAttr(root, "data-music-home-section", "for-you")).toHaveLength(0);
    expect(homeSection(root, "discover").textContent).toContain("刷新推荐");
    view.destroy();
  });

  it("非个人化或空推荐不渲染空区块，推荐失败可重试且不阻塞现有首页", async () => {
    const personalizedOff = mountWith({
      api: makeApi({
        recommendations: { forYou: [TRACKS[0]], discover: [], topLiked: [], personalized: false },
      }),
    });
    await settle(20);
    expect(byAttr(personalizedOff.root, "data-music-home-section", "for-you")).toHaveLength(0);
    expect(byAttr(personalizedOff.root, "data-music-home-section", "discover")).toHaveLength(0);
    expect(byAttr(personalizedOff.root, "data-music-home-welcome")).toHaveLength(1);
    personalizedOff.view.destroy();

    const empty = mountWith({
      api: makeApi({
        recommendations: { forYou: [], discover: [], topLiked: [], personalized: true },
      }),
    });
    await settle(20);
    expect(byAttr(empty.root, "data-music-home-section", "for-you")).toHaveLength(0);
    expect(byAttr(empty.root, "data-music-home-section", "discover")).toHaveLength(0);
    expect(byAttr(empty.root, "data-music-home-welcome")).toHaveLength(1);
    empty.view.destroy();

    let retryCalls = 0;
    const api = makeApi({
      playlists: {
        playlists: [{
          id: "pl_1",
          title: "深夜电台",
          description: "",
          cover: "",
          trackCount: 2,
          updatedAt: "",
        }],
      },
      recommendations: () => {
        retryCalls += 1;
        if (retryCalls === 1) {
          throw Object.assign(new Error("upstream unavailable"), {
            status: 503,
            code: "music_resolver_unavailable",
          });
        }
        return { forYou: [TRACKS[0]], discover: [TRACKS[1]], topLiked: [], personalized: true };
      },
    });
    const library = createLibrary({
      favorites: [buildMusicItem(TRACKS[1])],
      recents: [buildMusicItem(TRACKS[0])],
    });
    const session = createSession(buildMusicItem(TRACKS[0]));
    const failed = mountWith({ api, session, library });
    await settle(20);
    expect(failed.root.textContent).toContain("推荐加载失败");
    expect(failed.root.textContent).toContain("音乐解析服务暂不可用");
    for (const kind of ["continue", "recent", "favorites", "playlists"]) {
      expect(byAttr(failed.root, "data-music-home-section", kind)).toHaveLength(1);
    }
    const retry = byAction(failed.root, "retry-recommendations");
    expect(retry).toBeTruthy();
    fire(retry, "click");
    await settle(20);
    expect(retryCalls).toBe(2);
    expect(homeSection(failed.root, "for-you").textContent).toContain("起风了");
    expect(homeSection(failed.root, "discover").textContent).toContain("夜曲");
    expect(byAction(failed.root, "retry-recommendations")).toBeUndefined();
    failed.view.destroy();

    const emptyError = mountWith({
      api: makeApi({
        recommendationsError: Object.assign(new Error("推荐不可用"), { status: 503 }),
      }),
    });
    await settle(20);
    expect(byAttr(emptyError.root, "data-music-home-welcome")).toHaveLength(1);
    expect(byAction(emptyError.root, "retry-recommendations")).toBeTruthy();
    emptyError.view.destroy();
  });

  it("新用户无历史时显示欢迎、搜索与可用随机入口，并按真实数据渲染新歌、榜单和歌单", async () => {
    const api = makeApi({
      recommendations: {
        forYou: [TRACKS[0]],
        discover: [TRACKS[1]],
        topLiked: [{ ...TRACKS[0], likeCount: 8, rank: 1 }],
        personalized: false,
      },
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
    const { root, view } = mountWith({ api });
    await settle(20);
    const welcome = byAttr(root, "data-music-home-welcome")[0];
    expect(welcome).toBeTruthy();
    expect(welcome.textContent).toContain("欢迎来到 MyTV 音乐");
    expect(welcome.textContent).toContain("还没有播放记录或喜欢");
    expect(byAttr(welcome, "data-music-action", "home-search")).toHaveLength(1);
    const random = byAttr(welcome, "data-music-action", "random-play")[0] as FakeNode;
    expect(random).toBeTruthy();
    expect(random.disabled).toBe(false);
    expect(byAttr(root, "data-music-home-section", "for-you")).toHaveLength(0);
    expect(byAttr(root, "data-music-home-section", "discover")).toHaveLength(1);
    expect(byAttr(root, "data-music-home-section", "top-liked")).toHaveLength(1);
    expect(byAttr(root, "data-music-home-section", "playlists")).toHaveLength(1);
    expect(root.textContent).toContain("新歌速递");
    expect(root.textContent).toContain("全站喜欢榜");
    view.destroy();
  });

  it("全站喜欢榜显示真实喜欢数和名次，过滤无效记录且空榜隐藏", async () => {
    const api = makeApi({
      recommendations: {
        forYou: [],
        discover: [],
        topLiked: [
          { ...TRACKS[0], likeCount: 9, rank: 1 },
          { ...TRACKS[1], likeCount: 3, rank: 2 },
          { ...TRACKS[0], id: "mu_bad_zero", title: "零喜欢不应显示", likeCount: 0, rank: 3 },
          { ...TRACKS[1], id: "mu_bad_missing", title: "缺失喜欢不应显示", rank: 3 },
        ],
        personalized: false,
      },
      playlists: { playlists: [] },
    });
    const { root, view } = mountWith({ api });
    await settle(20);
    const chart = homeSection(root, "top-liked");
    expect(chart).toBeTruthy();
    expect(chart.textContent).toContain("全站喜欢榜");
    expect(chart.textContent).toContain("9 人喜欢");
    expect(chart.textContent).toContain("3 人喜欢");
    expect(chart.textContent).toContain("第 1 名");
    expect(chart.textContent).toContain("第 2 名");
    expect(chart.textContent).not.toContain("零喜欢不应显示");
    expect(chart.textContent).not.toContain("缺失喜欢不应显示");
    expect(chart.textContent).not.toContain("0 人喜欢");
    expect(byAttr(chart, "data-music-rank").map(node => node.textContent)).toEqual(["第 1 名", "第 2 名"]);
    expect(byAttr(chart, "data-music-like-count").map(node => node.getAttribute("data-music-like-count"))).toEqual(["9", "3"]);
    view.destroy();

    const emptyChart = mountWith({
      api: makeApi({
        recommendations: {
          forYou: [],
          discover: [TRACKS[1]],
          topLiked: [],
          personalized: false,
        },
      }),
    });
    await settle(20);
    expect(byAttr(emptyChart.root, "data-music-home-section", "top-liked")).toHaveLength(0);
    emptyChart.view.destroy();
  });

  it("随机播放从真实候选去重组成队列，并启用 shuffle/repeat 与已加载歌单曲目", async () => {
    const extraTrack = {
      ...TRACKS[0],
      id: "mu_track_3",
      title: "晴天",
      platform: "wy",
      trackId: "186016",
    };
    const api = makeApi({
      recommendations: {
        forYou: [TRACKS[0]],
        discover: [TRACKS[1], TRACKS[0]],
        topLiked: [
          { ...TRACKS[1], likeCount: 4, rank: 1 },
          { ...extraTrack, likeCount: 2, rank: 2 },
        ],
        personalized: true,
      },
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
      playlist: {
        playlist: {
          id: "pl_1",
          title: "深夜电台",
          description: "适合睡前的安静歌单",
          cover: "",
          trackCount: 2,
          updatedAt: "2026-12-25T00:00:00.000Z",
          tracks: [extraTrack, TRACKS[0]],
        },
      },
    });
    const library = createLibrary({
      favorites: [buildMusicItem(TRACKS[0])],
      recents: [buildMusicItem(TRACKS[1])],
    });
    const session = createSession();
    const { root, view } = mountWith({ api, library, session });
    await settle(20);
    await openTab(root, "playlists");
    fire(byAttr(root, "data-music-playlist", "pl_1")[0], "click");
    await settle(30);
    expect(trackRows(root)).toHaveLength(2);
    await openTab(root, "home");

    const random = byAction(root, "random-play");
    expect(random).toBeTruthy();
    expect(random.disabled).toBe(false);
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
    fire(random, "click");
    await settle(30);
    randomSpy.mockRestore();

    expect(session.setQueue).toHaveBeenCalledTimes(1);
    const [items, target, options] = session.setQueue.mock.calls[0] as [any[], number, any];
    expect(items.map(item => item.id)).toEqual([
      TRACKS[0].id,
      TRACKS[1].id,
      extraTrack.id,
    ]);
    expect(new Set(items.map(item => item.id)).size).toBe(items.length);
    expect(target).toBe(1);
    expect(options).toEqual({ autoplay: true, shuffle: true, repeat: "all" });
    expect(library.recordRecent).toHaveBeenCalled();
    view.destroy();
  });
});

describe("music audio info", () => {
  const MP3_INFO = {
    trackId: TRACKS[0].id,
    quality: "auto",
    kind: "progressive",
    mime: "audio/mpeg",
    codec: "mp3",
    bitrateKbps: 320,
    sampleRateHz: 44100,
    bitDepth: 16,
    channels: 2,
    fileSizeBytes: 5242880,
    durationMs: 269000,
    probeSource: "ffprobe+estimated",
    probedAt: 1,
    expiresAt: 2,
    cached: false,
  };

  it("曲目行按钮使用当前会话 streamId 请求并展示 MP3 字段、估算码率与关闭焦点恢复", async () => {
    const session = createSession(buildMusicItem(TRACKS[0]));
    const baseState = session.getState();
    session.getState.mockReturnValue({ ...baseState, streamId: "320k" });
    const seen: any = {};
    const api = makeApi({
      audioInfo: (trackId: string, quality: string, init: any) => {
        seen.trackId = trackId;
        seen.quality = quality;
        seen.init = init;
        return { ...MP3_INFO, trackId, quality, probeSource: "ffprobe+estimated" };
      },
    });
    const { root, view } = mountWith({ api, session });
    await settle();
    await openSearchView(root);
    await submitSearch(root, "起风了");

    const trigger = audioInfoButton(root, TRACKS[0].id);
    expect(trigger).toBeTruthy();
    expect(trigger.textContent).toBe("ⓘ");
    expect(trigger.getAttribute("data-music-action")).toBe("audio-info");
    expect(trigger.getAttribute("aria-label")).toContain("音频信息");
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-controls")).toBe(audioInfoPanel(root).getAttribute("id"));

    fire(trigger, "click");
    await settle(20);
    expect(seen.trackId).toBe(TRACKS[0].id);
    expect(seen.quality).toBe("320k");
    expect(seen.init && seen.init.signal).toBeTruthy();
    const infoCalls = requestCalls(api, "/api/music/audio-info/" + TRACKS[0].id);
    expect(infoCalls).toHaveLength(1);
    expect(infoCalls[0].params.get("quality")).toBe("320k");
    expect(session.setQueue).not.toHaveBeenCalled();
    expect(session.playItem).not.toHaveBeenCalled();

    const dialog = audioInfoDialog(root);
    const panel = audioInfoPanel(root);
    expect(dialog.hidden).toBe(false);
    expect(panel.getAttribute("role")).toBe("dialog");
    expect(panel.getAttribute("aria-modal")).toBe("true");
    expect(panel.getAttribute("aria-label")).toContain("音频信息");
    expect(panel.getAttribute("aria-labelledby")).toBe("music-audio-info-title");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(panel.textContent).toContain("起风了");
    expect(panel.textContent).toContain("买辣椒也用券");
    expect(panel.textContent).toContain("专辑：起风了");
    expect(panel.textContent).toContain("平台：汽水");
    expect(panel.textContent).toContain("当前音质：320k");
    expect(audioInfoField(root, "format").textContent).toContain("MP3");
    expect(audioInfoField(root, "mime").textContent).toContain("audio/mpeg");
    expect(audioInfoField(root, "codec").textContent).toContain("mp3");
    expect(audioInfoField(root, "bitrate").textContent).toContain("320 kbps（估算）");
    expect(audioInfoField(root, "bitrate").getAttribute("data-music-audio-info-estimated")).toBe("true");
    expect(audioInfoField(root, "sample-rate").textContent).toContain("44100 Hz");
    expect(audioInfoField(root, "bit-depth").textContent).toContain("16 bit");
    expect(audioInfoField(root, "channels").textContent).toContain("2 声道（立体声）");
    expect(audioInfoField(root, "file-size").textContent).toContain("5.00 MB");
    expect(audioInfoField(root, "kind").textContent).toContain("渐进式");
    expect(audioInfoField(root, "duration").textContent).toContain("4:29");
    expect(audioInfoField(root, "probe-source").textContent).toContain("ffprobe+estimated");

    fire(byAction(root, "close-audio-info"), "click");
    await settle();
    expect(dialog.hidden).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.focused).toBe(true);
    view.destroy();
  });

  it("展示 FLAC 字段，并对 null/空字段显示未知占位", async () => {
    let calls = 0;
    const api = makeApi({
      audioInfo: (trackId: string, quality: string) => {
        calls += 1;
        if (calls === 1) {
          return {
            ...MP3_INFO,
            trackId,
            quality,
            mime: "audio/flac",
            codec: "flac",
            bitrateKbps: 1411,
            sampleRateHz: 96000,
            bitDepth: 24,
            channels: 2,
            fileSizeBytes: 31457280,
            probeSource: "ffprobe",
          };
        }
        return {
          ...MP3_INFO,
          trackId,
          quality,
          mime: "audio/flac",
          codec: "flac",
          bitrateKbps: null,
          sampleRateHz: null,
          bitDepth: null,
          channels: null,
          fileSizeBytes: null,
          durationMs: null,
          probeSource: "",
        };
      },
    });
    const { root, view } = mountWith({ api });
    await settle();
    await openSearchView(root);
    await submitSearch(root, "起风了");
    const trigger = audioInfoButton(root, TRACKS[0].id);
    fire(trigger, "click");
    await settle(20);

    expect(audioInfoField(root, "format").textContent).toContain("FLAC");
    expect(audioInfoField(root, "mime").textContent).toContain("audio/flac");
    expect(audioInfoField(root, "codec").textContent).toContain("flac");
    expect(audioInfoField(root, "bitrate").textContent).toContain("1411 kbps");
    expect(audioInfoField(root, "bitrate").getAttribute("data-music-audio-info-estimated")).toBeNull();
    expect(audioInfoField(root, "sample-rate").textContent).toContain("96000 Hz");
    expect(audioInfoField(root, "bit-depth").textContent).toContain("24 bit");
    expect(audioInfoField(root, "channels").textContent).toContain("2 声道");
    expect(audioInfoField(root, "file-size").textContent).toContain("30.0 MB");
    expect(audioInfoField(root, "kind").textContent).toContain("渐进式");
    expect(audioInfoField(root, "duration").textContent).toContain("4:29");

    fire(byAction(root, "close-audio-info"), "click");
    await settle();
    fire(audioInfoButton(root, TRACKS[0].id), "click");
    await settle(20);
    for (const key of ["bitrate", "sample-rate", "bit-depth", "channels", "file-size", "duration", "probe-source"]) {
      expect(audioInfoField(root, key).textContent).toContain("未知");
    }
    view.destroy();
  });

  it("HLS 不显示虚构文件大小，并保留码率估算与未知字段说明", async () => {
    const api = makeApi({
      audioInfo: (trackId: string, quality: string) => ({
        ...MP3_INFO,
        trackId,
        quality,
        kind: "hls",
        mime: "application/vnd.apple.mpegurl",
        codec: "aac",
        bitrateKbps: 128,
        sampleRateHz: null,
        bitDepth: null,
        channels: 2,
        fileSizeBytes: null,
        durationMs: null,
        probeSource: "ffprobe+estimated",
      }),
    });
    const session = createSession(buildMusicItem(TRACKS[1]));
    const { root, view } = mountWith({ api, session });
    await settle();
    await openSearchView(root);
    await submitSearch(root, "周杰伦");
    fire(audioInfoButton(root, TRACKS[1].id), "click");
    await settle(20);

    const panel = audioInfoPanel(root);
    expect(audioInfoField(root, "format").textContent).toContain("HLS");
    expect(audioInfoField(root, "format").textContent).toContain("AAC");
    expect(audioInfoField(root, "mime").textContent).toContain("application/vnd.apple.mpegurl");
    expect(audioInfoField(root, "codec").textContent).toContain("aac");
    expect(audioInfoField(root, "bitrate").textContent).toContain("128 kbps（估算）");
    expect(audioInfoField(root, "kind").textContent).toContain("HLS");
    expect(audioInfoField(root, "file-size").textContent).toContain("HLS 不提供文件大小");
    expect(audioInfoField(root, "file-size").textContent).not.toContain("0 B");
    expect(audioInfoField(root, "sample-rate").textContent).toContain("未知");
    expect(audioInfoField(root, "bit-depth").textContent).toContain("未知");
    expect(audioInfoField(root, "duration").textContent).toContain("未知");
    expect(panel.textContent).not.toContain("0 B");
    view.destroy();
  });

  it("覆盖加载、404 缺源、空结果、重试恢复与关闭 abort", async () => {
    let pendingSignal: any = null;
    let release: (value: any) => void = () => {};
    const pending = new Promise(resolve => { release = resolve; });
    const pendingApi = makeApi({
      audioInfo: (_trackId: string, _quality: string, init: any) => {
        pendingSignal = init && init.signal;
        return pending;
      },
    });
    const loading = mountWith({ api: pendingApi });
    await settle();
    await openSearchView(loading.root);
    await submitSearch(loading.root, "起风了");
    fire(audioInfoButton(loading.root, TRACKS[0].id), "click");
    await settle(3);
    expect(audioInfoPanel(loading.root).textContent).toContain("正在获取音频信息");
    expect(byAction(loading.root, "retry-audio-info")).toBeUndefined();
    expect(pendingSignal && pendingSignal.aborted).toBe(false);
    fire(byAction(loading.root, "close-audio-info"), "click");
    await settle();
    expect(audioInfoDialog(loading.root).hidden).toBe(true);
    expect(pendingSignal.aborted).toBe(true);
    release({ ...MP3_INFO });
    await settle();
    expect(audioInfoDialog(loading.root).hidden).toBe(true);
    loading.view.destroy();

    let calls = 0;
    const retryApi = makeApi({
      audioInfo: () => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error("未找到可用的音乐播放源"), {
            status: 404,
            code: "music_source_not_found",
          });
        }
        if (calls === 2) return null;
        return { ...MP3_INFO };
      },
    });
    const retryView = mountWith({ api: retryApi });
    await settle();
    await openSearchView(retryView.root);
    await submitSearch(retryView.root, "起风了");
    fire(audioInfoButton(retryView.root, TRACKS[0].id), "click");
    await settle(20);
    expect(audioInfoPanel(retryView.root).textContent).toContain("未找到可用播放源");
    expect(audioInfoPanel(retryView.root).textContent).toContain("未找到可用的播放源");
    expect(byAction(retryView.root, "retry-audio-info")).toBeTruthy();
    fire(byAction(retryView.root, "retry-audio-info"), "click");
    await settle(20);
    expect(calls).toBe(2);
    expect(audioInfoPanel(retryView.root).textContent).toContain("暂无音频信息");
    expect(audioInfoPanel(retryView.root).textContent).toContain("未获取到可用的音频信息");
    fire(byAction(retryView.root, "retry-audio-info"), "click");
    await settle(20);
    expect(calls).toBe(3);
    expect(audioInfoField(retryView.root, "format").textContent).toContain("MP3");
    expect(byAction(retryView.root, "retry-audio-info")).toBeUndefined();
    retryView.view.destroy();
  });

  it("切歌、销毁时取消音频信息请求，Late resolution 不覆盖已关闭面板", async () => {
    const signals: any[] = [];
    const api = makeApi({
      audioInfo: (_trackId: string, _quality: string, init: any) => {
        signals.push(init && init.signal);
        return new Promise(() => {});
      },
    });
    const session = createSession(buildMusicItem(TRACKS[0]));
    const { root, view } = mountWith({ api, session });
    await settle();
    await openSearchView(root);
    await submitSearch(root, "起风了");
    fire(audioInfoButton(root, TRACKS[0].id), "click");
    await settle(3);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    session.playItem(buildMusicItem(TRACKS[1]));
    await settle(20);
    expect(signals[0].aborted).toBe(true);
    expect(audioInfoDialog(root).hidden).toBe(true);
    expect(audioInfoButton(root, TRACKS[0].id).getAttribute("aria-expanded")).toBe("false");

    fire(audioInfoButton(root, TRACKS[1].id), "click");
    await settle(3);
    expect(signals).toHaveLength(2);
    expect(signals[1].aborted).toBe(false);
    view.destroy();
    expect(signals[1].aborted).toBe(true);
    expect(root.children).toHaveLength(0);
  });

  it("Escape 按收藏夹选择弹层、音频信息、歌词的优先级关闭并恢复各自焦点", async () => {
    const collections: any = {
      available: true,
      list: vi.fn(() => []),
      get: vi.fn(() => null),
      addTrack: vi.fn(async () => true),
      create: vi.fn(async () => ({ id: "mc_1", name: "测试收藏夹" })),
      subscribe: vi.fn(() => () => {}),
    };
    const api = makeApi({
      lyrics: { lyric: "[00:00.00]可用歌词", tlyric: "", available: true },
      audioInfo: { ...MP3_INFO },
    });
    const onLyricsFocusReturn = vi.fn();
    const { root, view } = mountWith({
      api,
      session: createSession(buildMusicItem(TRACKS[0])),
      collections,
      onLyricsFocusReturn,
    });
    await settle(20);

    expect(view.openLyrics()).toBe(true);
    await settle(20);
    expect(lyricsPanel(root).hidden).toBe(false);

    const infoTrigger = audioInfoButton(root, TRACKS[0].id);
    fire(infoTrigger, "click");
    await settle(20);
    expect(audioInfoDialog(root).hidden).toBe(false);
    expect(lyricsPanel(root).hidden).toBe(false);

    const addToCollection = byAttr(root, "data-music-collection-add", TRACKS[0].id)[0];
    fire(addToCollection, "click");
    await settle();
    expect(byAttr(root, "data-music-collection-dialog")[0].hidden).toBe(false);

    fire(audioInfoPanel(root), "keydown", { key: "Escape" });
    await settle(1);
    expect(byAttr(root, "data-music-collection-dialog")[0].hidden).toBe(true);
    expect(audioInfoDialog(root).hidden).toBe(false);
    expect(lyricsPanel(root).hidden).toBe(false);

    fire(audioInfoPanel(root), "keydown", { key: "Escape" });
    await settle(1);
    expect(audioInfoDialog(root).hidden).toBe(true);
    expect(lyricsPanel(root).hidden).toBe(false);
    expect(infoTrigger.focused).toBe(true);

    fire(lyricsPanel(root), "keydown", { key: "Escape" });
    await settle(1);
    expect(lyricsPanel(root).hidden).toBe(true);
    expect(view.isLyricsOpen()).toBe(false);
    expect(onLyricsFocusReturn).toHaveBeenCalledTimes(1);
    view.destroy();
  });
});

/* ================================ 发现与热搜 0.15.7c ================================ */

describe("music discovery and hot search", () => {
  it("进入音乐页按当前平台并行预取榜单/推荐标签/热搜，进入发现与切回同平台不重复请求", async () => {
    const api = makeApi({
      charts: (platform: string) => chartsPayload(platform),
      tags: (platform: string) => tagsPayload(platform),
      hotSearch: (platform: string) => hotSearchPayload(platform),
    });
    const { root, view } = mountWith({ api });
    await settle(20);

    expect(requestCalls(api, "/api/music/charts")).toHaveLength(1);
    expect(requestCalls(api, "/api/music/recommend-tags")).toHaveLength(1);
    expect(requestCalls(api, "/api/music/hot-search")).toHaveLength(1);
    expect(requestCalls(api, "/api/music/charts")[0].params.get("platform")).toBe("tx");
    expect(requestCalls(api, "/api/music/recommend-tags")[0].params.get("platform")).toBe("tx");
    expect(requestCalls(api, "/api/music/hot-search")[0].params.get("platform")).toBe("tx");

    await openTab(root, "discover");
    expect(requestCalls(api, "/api/music/charts")).toHaveLength(1);
    expect(requestCalls(api, "/api/music/recommend-tags")).toHaveLength(1);
    expect(requestCalls(api, "/api/music/hot-search")).toHaveLength(1);
    expect(discoverPlatformButton(root, "tx").getAttribute("aria-pressed")).toBe("true");
    expect(chartCards(root)).toHaveLength(2);

    fire(discoverPlatformButton(root, "kw"), "click");
    await settle(20);
    expect(requestCalls(api, "/api/music/charts")).toHaveLength(2);
    expect(requestCalls(api, "/api/music/charts").at(-1)!.params.get("platform")).toBe("kw");
    expect(requestCalls(api, "/api/music/charts").at(-1)!.params.get("refresh")).toBeNull();
    expect(requestCalls(api, "/api/music/recommend-tags")).toHaveLength(1);
    expect(chartCards(root)).toHaveLength(1);

    fire(subTabButton(root, "discover", "recommends"), "click");
    await settle(20);
    expect(requestCalls(api, "/api/music/recommend-tags")).toHaveLength(2);
    expect(requestCalls(api, "/api/music/recommend-tags").at(-1)!.params.get("platform")).toBe("kw");
    expect(discoverTagButton(root, "pinned-hot")).toBeTruthy();

    fire(discoverPlatformButton(root, "tx"), "click");
    await settle(20);
    expect(discoverTagButton(root, "pinned-hot")).toBeTruthy();
    expect(requestCalls(api, "/api/music/recommend-tags")).toHaveLength(2);
    expect(requestCalls(api, "/api/music/charts")).toHaveLength(2);
    view.destroy();
  });

  it("遇到 music_discovery_refreshing 时按 1s/2s/4s 自动重试且重试不带 refresh=1", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const api = makeApi({
      charts: (platform: string) => {
        attempts += 1;
        if (attempts <= 3) {
          const error = new Error("音乐发现数据正在刷新，请稍后重试");
          (error as any).status = 503;
          (error as any).code = "music_discovery_refreshing";
          throw error;
        }
        return chartsPayload(platform);
      },
      tags: (platform: string) => tagsPayload(platform),
      hotSearch: (platform: string) => hotSearchPayload(platform),
    });
    const { root, view } = mountWith({ api });
    await settle(20);
    const calls = () => requestCalls(api, "/api/music/charts");
    expect(calls()).toHaveLength(1);
    expect(calls()[0].params.get("refresh")).toBeNull();

    await vi.advanceTimersByTimeAsync(999);
    await settle(5);
    expect(calls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle(20);
    expect(calls()).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1_999);
    await settle(5);
    expect(calls()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle(20);
    expect(calls()).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(3_999);
    await settle(5);
    expect(calls()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    await settle(30);
    expect(calls()).toHaveLength(4);
    expect(calls().every(call => call.params.get("refresh") === null)).toBe(true);
    await openTab(root, "discover");
    await settle(20);
    expect(chartCards(root)).toHaveLength(2);
    expect(byAttr(root, "data-music-discover-state", "ready")).toHaveLength(1);
    view.destroy();
  });

  it("销毁视图时取消 discovery 自动重试且不再发起新请求", async () => {
    vi.useFakeTimers();
    const api = makeApi({
      charts: () => {
        const error = new Error("音乐发现数据正在刷新，请稍后重试");
        (error as any).status = 503;
        (error as any).code = "music_discovery_refreshing";
        throw error;
      },
    });
    const { view } = mountWith({ api });
    await settle(20);
    expect(requestCalls(api, "/api/music/charts")).toHaveLength(1);
    view.destroy();
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(20);
    expect(requestCalls(api, "/api/music/charts")).toHaveLength(1);
  });

  it("预取平台优先使用 discoverPlatform，旧快照无该字段时回落有效搜索平台", async () => {
    const oldApi = makeApi({
      charts: (platform: string) => chartsPayload(platform),
      tags: (platform: string) => tagsPayload(platform),
      hotSearch: (platform: string) => hotSearchPayload(platform),
    });
    const old = mountWith({
      api: oldApi,
      initial: { v: 1, tab: "home", query: "", platform: "kw", playlistId: "" },
    });
    await settle(20);
    expect(requestCalls(oldApi, "/api/music/charts")[0].params.get("platform")).toBe("kw");
    expect(requestCalls(oldApi, "/api/music/recommend-tags")[0].params.get("platform")).toBe("kw");
    expect(requestCalls(oldApi, "/api/music/hot-search")[0].params.get("platform")).toBe("kw");
    old.view.destroy();

    const priorityApi = makeApi({
      charts: (platform: string) => chartsPayload(platform),
      tags: (platform: string) => tagsPayload(platform),
      hotSearch: (platform: string) => hotSearchPayload(platform),
    });
    const priority = mountWith({
      api: priorityApi,
      initial: { v: 1, tab: "home", query: "", platform: "kw", discoverPlatform: "wy" },
    });
    await settle(20);
    expect(requestCalls(priorityApi, "/api/music/charts")[0].params.get("platform")).toBe("wy");
    expect(requestCalls(priorityApi, "/api/music/recommend-tags")[0].params.get("platform")).toBe("wy");
    expect(requestCalls(priorityApi, "/api/music/hot-search")[0].params.get("platform")).toBe("wy");
    priority.view.destroy();
  });

  it("发现页展示平台与分组榜单，详情错误可重试，播放全部和单曲复用 AudioSession 队列", async () => {
    let detailAttempts = 0;
    const api = makeApi({
      charts: (platform: string) => chartsPayload(platform),
      chartDetail: (chartId: string, params: URLSearchParams) => {
        detailAttempts += 1;
        if (detailAttempts === 1) {
          throw Object.assign(new Error("详情服务开小差了"), { status: 500 });
        }
        return {
          chart: chartId === CHART_ID_KW ? CHART_META_KW : CHART_META_1,
          tracks: TRACKS,
          hasMore: false,
          truncated: true,
        };
      },
    });
    const session = createSession();
    const { root, session: mountedSession, view } = mountWith({ api, session });
    await settle(20);
    await openTab(root, "discover");

    expect(findAll(root, node => node.classList.contains("music-app"))[0].getAttribute("data-music-tab")).toBe("discover");
    expect(tabButton(root, "discover").getAttribute("aria-current")).toBe("page");
    const platformButtons = findAll(root, node =>
      node.tagName === "BUTTON" && node.hasAttribute("data-music-discover-platform"),
    );
    expect(platformButtons).toHaveLength(6);
    expect(platformButtons.map(node => node.textContent)).toEqual([
      "QQ 音乐",
      "酷我",
      "网易云",
      "酷狗",
      "咪咕",
      "汽水音乐",
    ]);
    expect(discoverPlatformButton(root, "tx").getAttribute("aria-pressed")).toBe("true");
    expect(byAttr(root, "data-music-chart-group", "热门榜")).toHaveLength(1);
    expect(byAttr(root, "data-music-chart-group", "风格榜")).toHaveLength(1);
    expect(chartCards(root)).toHaveLength(2);
    expect(chartCard(root, CHART_ID_1).textContent).toContain("QQ 热歌榜");
    expect(chartCard(root, CHART_ID_2).textContent).toContain("华语流行榜");

    fire(chartCard(root, CHART_ID_1), "click");
    await settle(20);
    expect(byAttr(root, "data-music-chart-detail", CHART_ID_1)).toHaveLength(1);
    expect(byAction(root, "retry-discover-chart").textContent).toBe("重试");
    expect(root.textContent).toContain("榜单详情加载失败");
    fire(byAction(root, "retry-discover-chart"), "click");
    await settle(20);
    expect(detailAttempts).toBe(2);
    expect(requestCalls(api, "/api/music/charts/" + CHART_ID_1).at(-1)!.params.get("refresh")).toBeNull();
    const detail = byAttr(root, "data-music-chart-detail", CHART_ID_1)[0];
    expect(detail.textContent).toContain("QQ 热歌榜");
    expect(detail.textContent).toContain("100 首曲目");
    expect(detail.textContent).toContain("实时热门歌曲");
    expect(byAttr(root, "data-music-chart-truncated")[0].textContent).toBe("已展示前 2 首");
    expect(byAction(root, "play-chart-all").disabled).toBe(false);

    fire(byAction(root, "play-chart-all"), "click");
    await settle(10);
    expect(mountedSession.setQueue).toHaveBeenCalledTimes(1);
    const [allItems, allTarget, allOptions] = mountedSession.setQueue.mock.calls[0] as [any[], number, any];
    expect(allItems.map(item => item.id)).toEqual([TRACKS[0].id, TRACKS[1].id]);
    expect(allTarget).toBe(0);
    expect(allOptions).toEqual({ autoplay: true });

    fire(trackButton(root, TRACKS[1].id), "click");
    await settle(20);
    expect(mountedSession.setQueue).toHaveBeenCalledTimes(2);
    const [singleItems, singleTarget, singleOptions] = mountedSession.setQueue.mock.calls[1] as [any[], number, any];
    expect(singleItems.map(item => item.id)).toEqual([TRACKS[0].id, TRACKS[1].id]);
    expect(singleTarget).toBe(1);
    expect(singleOptions).toEqual({ autoplay: true });
    expect(byAttr(root, "data-music-id", TRACKS[1].id)[0].getAttribute("aria-current")).toBe("true");

    fire(byAction(root, "discover-chart-back"), "click");
    await settle();
    expect(byAttr(root, "data-music-chart-detail")).toHaveLength(0);
    expect(chartCards(root)).toHaveLength(2);
    view.destroy();
  });

  it("推荐歌单展示 pinned 与分组标签，支持加载更多并进入歌单详情后恢复发现状态", async () => {
    const api = makeApi({
      tags: (platform: string) => tagsPayload(platform),
      recommendSheets: (params: URLSearchParams) => {
        const page = Number(params.get("page") || "1");
        if (params.get("tagId") !== "pinned-hot") return { items: [], hasMore: false };
        if (page <= 1) return { items: [RECOMMEND_SHEET_1], hasMore: true };
        return { items: [RECOMMEND_SHEET_2], hasMore: false };
      },
      entities: [...ENTITIES, RECOMMEND_SHEET_1, RECOMMEND_SHEET_2],
    });
    const { root, view } = mountWith({ api });
    await settle(20);
    await openTab(root, "discover");
    fire(subTabButton(root, "discover", "recommends"), "click");
    await settle(20);

    expect(byAttr(root, "data-music-recommend-tag-group", "pinned")[0].textContent).toContain("推荐");
    expect(discoverTagButton(root, "pinned-hot").textContent).toBe("精选推荐");
    expect(byAttr(root, "data-music-recommend-tag-group", "心情")[0].textContent).toContain("治愈");
    expect(byAttr(root, "data-music-recommend-tag-group", "心情")[0].textContent).toContain("夜晚");
    expect(byAttr(root, "data-music-recommend-sheets-state", "idle")).toHaveLength(1);

    fire(discoverTagButton(root, "pinned-hot"), "click");
    await settle(20);
    expect(discoverTagButton(root, "pinned-hot").getAttribute("aria-pressed")).toBe("true");
    let sheetCalls = requestCalls(api, "/api/music/recommend-sheets");
    expect(sheetCalls).toHaveLength(1);
    expect(sheetCalls[0].params.get("platform")).toBe("tx");
    expect(sheetCalls[0].params.get("tagId")).toBe("pinned-hot");
    expect(sheetCalls[0].params.get("tagTitle")).toBe("精选推荐");
    expect(sheetCalls[0].params.get("page")).toBe("1");
    expect(entityCards(root)).toHaveLength(1);
    expect(entityCard(root, "me_sheet_1").textContent).toContain("通勤精选");

    fire(byAction(root, "discover-recommend-more"), "click");
    await settle(20);
    sheetCalls = requestCalls(api, "/api/music/recommend-sheets");
    expect(sheetCalls).toHaveLength(2);
    expect(sheetCalls[1].params.get("page")).toBe("2");
    expect(entityCards(root)).toHaveLength(2);
    expect(byAction(root, "discover-recommend-more")).toBeFalsy();

    fire(entityCard(root, "me_sheet_1"), "click");
    await settle(20);
    expect(byAttr(root, "data-music-entity-detail", "me_sheet_1")).toHaveLength(1);
    expect(byAction(root, "entity-back").textContent).toContain("返回发现");
    const beforeBack = requestCalls(api, "/api/music/recommend-sheets").length;
    fire(byAction(root, "entity-back"), "click");
    await settle(20);
    expect(byAttr(root, "data-music-discover")).toHaveLength(1);
    expect(discoverPlatformButton(root, "tx").getAttribute("aria-pressed")).toBe("true");
    expect(subTabButton(root, "discover", "recommends").getAttribute("aria-selected")).toBe("true");
    expect(discoverTagButton(root, "pinned-hot").getAttribute("aria-pressed")).toBe("true");
    expect(entityCards(root)).toHaveLength(2);
    expect(requestCalls(api, "/api/music/recommend-sheets")).toHaveLength(beforeBack);
    view.destroy();
  });

  it("搜索页热搜展示当前平台词条，点击词条执行现有搜索并按平台变化刷新", async () => {
    const api = makeApi({
      hotSearch: (platform: string) => hotSearchPayload(platform),
      search: { items: TRACKS, hasMore: false, total: 2 },
    });
    const { root, view } = mountWith({ api });
    await settle(20);
    await openSearchView(root);
    await settle(20);
    expect(byAttr(root, "data-music-hot-search")).toHaveLength(1);
    expect(byAttr(root, "data-music-hot-platform", "tx")).toHaveLength(1);
    expect(byAttr(root, "data-music-hot-search")[0].textContent).toContain("QQ 音乐");
    expect(hotChip(root, "周杰伦").tagName).toBe("BUTTON");
    expect(hotChip(root, "起风了")).toBeTruthy();

    fire(hotChip(root, "周杰伦"), "click");
    await settle(20);
    expect(searchInput(root).value).toBe("周杰伦");
    expect(requestCalls(api, "/api/music/search").at(-1)!.params.get("q")).toBe("周杰伦");
    expect(trackRows(root)).toHaveLength(2);

    const select = platformSelect(root);
    select.value = "kw";
    fire(select, "change");
    await settle(20);
    expect(requestCalls(api, "/api/music/hot-search").filter(call => call.params.get("platform") === "kw")).toHaveLength(1);
    expect(byAttr(root, "data-music-hot-platform", "kw")).toHaveLength(1);
    expect(hotChip(root, "酷我热词")).toBeTruthy();
    view.destroy();
  });

  it("恢复搜索结果后收到热搜响应时保留列表节点及焦点", async () => {
    let finishHotSearch!: (data: ReturnType<typeof hotSearchPayload>) => void;
    const hotSearch = new Promise<ReturnType<typeof hotSearchPayload>>(resolve => { finishHotSearch = resolve; });
    const api = makeApi({
      hotSearch: () => hotSearch,
      search: { items: TRACKS, hasMore: false, total: 2 },
    });
    const { root, view } = mountWith({ api, initial: { tab: "search", query: "夜曲", platform: "tx" } });
    await settle(20);

    const track = byAttr(root, "data-music-track")[0];
    track.focus();
    expect(byAttr(root, "data-music-hot-state", "loading")).toHaveLength(1);
    finishHotSearch(hotSearchPayload("tx"));
    await settle(20);

    expect(hotChip(root, "周杰伦")).toBeTruthy();
    expect(byAttr(root, "data-music-track")[0]).toBe(track);
    view.destroy();
  });

  it("榜单/标签的单平台 failures、空结果和错误重试都有明确状态", async () => {
    const emptyApi = makeApi({
      charts: (platform: string) => ({ platforms: [{ platform, groups: [] }], failures: [] }),
    });
    const empty = mountWith({ api: emptyApi });
    await settle(20);
    await openTab(empty.root, "discover");
    await settle(20);
    expect(byAttr(empty.root, "data-music-discover-state", "empty")).toHaveLength(1);
    expect(empty.root.textContent).toContain("暂无榜单");
    empty.view.destroy();

    let chartAttempts = 0;
    let tagAttempts = 0;
    const recoverApi = makeApi({
      charts: (platform: string) => {
        chartAttempts += 1;
        if (chartAttempts === 1) {
          return {
            platforms: [{ platform, groups: [] }],
            failures: [{ platform, code: "music_charts_failed" }],
          };
        }
        return chartsPayload(platform);
      },
      tags: (platform: string) => {
        tagAttempts += 1;
        if (tagAttempts === 1) {
          return {
            platforms: [{ platform, groups: [] }],
            failures: [{ platform, code: "music_recommend_tags_failed" }],
          };
        }
        return tagsPayload(platform);
      },
    });
    const recover = mountWith({ api: recoverApi });
    await settle(20);
    await openTab(recover.root, "discover");
    await settle(20);
    expect(byAttr(recover.root, "data-music-discover-state", "error")).toHaveLength(1);
    expect(recover.root.textContent).toContain("榜单加载失败");
    fire(byAction(recover.root, "retry-discover-charts"), "click");
    await settle(20);
    expect(byAttr(recover.root, "data-music-discover-state", "ready")).toHaveLength(1);
    expect(chartCards(recover.root)).toHaveLength(2);
    expect(requestCalls(recoverApi, "/api/music/charts").at(-1)!.params.get("refresh")).toBeNull();
    await recover.view.refresh();
    expect(requestCalls(recoverApi, "/api/music/charts").at(-1)!.params.get("refresh")).toBe("1");

    fire(subTabButton(recover.root, "discover", "recommends"), "click");
    await settle(20);
    expect(byAttr(recover.root, "data-music-recommend-tags-state", "error")).toHaveLength(1);
    expect(recover.root.textContent).toContain("推荐标签加载失败");
    fire(byAction(recover.root, "retry-discover-tags"), "click");
    await settle(20);
    expect(byAttr(recover.root, "data-music-recommend-tags-state", "ready")).toHaveLength(1);
    expect(byAttr(recover.root, "data-music-recommend-tag-group", "pinned")).toHaveLength(1);
    expect(requestCalls(recoverApi, "/api/music/recommend-tags").at(-1)!.params.get("refresh")).toBeNull();
    recover.view.destroy();
  });

  it("热搜失败或为空只显示轻量状态，不阻断手动搜索并支持重试", async () => {
    let attempts = 0;
    const api = makeApi({
      hotSearch: (platform: string) => {
        attempts += 1;
        if (attempts === 1) throw new Error("热搜服务暂时不可用");
        return hotSearchPayload(platform);
      },
      search: { items: TRACKS, hasMore: false, total: 2 },
    });
    const { root, view } = mountWith({ api });
    await settle(20);
    await openSearchView(root);
    await settle(20);
    expect(byAttr(root, "data-music-hot-state", "error")).toHaveLength(1);
    expect(byAction(root, "retry-hot-search")).toBeTruthy();
    expect(byAttr(root, "role", "alert").some(node => node.textContent.includes("热搜"))).toBe(false);

    await submitSearch(root, "夜曲");
    expect(requestCalls(api, "/api/music/search").at(-1)!.params.get("q")).toBe("夜曲");
    expect(trackRows(root)).toHaveLength(2);

    fire(byAction(root, "retry-hot-search"), "click");
    await settle(20);
    expect(hotChip(root, "周杰伦")).toBeTruthy();
    expect(requestCalls(api, "/api/music/hot-search").at(-1)!.params.get("refresh")).toBeNull();
    view.destroy();

    const empty = mountWith({
      api: makeApi({ hotSearch: (platform: string) => ({ platforms: [{ platform, words: [] }], failures: [] }) }),
    });
    await settle(20);
    await openSearchView(empty.root);
    await settle(20);
    expect(byAttr(empty.root, "data-music-hot-state", "empty")).toHaveLength(1);
    expect(empty.root.textContent).toContain("暂无热搜词");
    empty.view.destroy();
  });

  it("发现快照捕获/恢复保留平台、二级页、标签与榜单详情，旧快照兼容", async () => {
    const apiFactory = () => makeApi({
      charts: (platform: string) => chartsPayload(platform),
      chartDetail: (chartId: string) => ({
        chart: chartId === CHART_ID_KW ? CHART_META_KW : CHART_META_1,
        tracks: TRACKS,
        hasMore: false,
        truncated: true,
      }),
      tags: (platform: string) => tagsPayload(platform),
      hotSearch: (platform: string) => hotSearchPayload(platform),
      recommendSheets: (params: URLSearchParams) => {
        const page = Number(params.get("page") || "1");
        return page <= 1
          ? { items: [RECOMMEND_SHEET_1], hasMore: true }
          : { items: [RECOMMEND_SHEET_2], hasMore: false };
      },
      entities: [...ENTITIES, RECOMMEND_SHEET_1, RECOMMEND_SHEET_2],
    });

    const first = mountWith({ api: apiFactory() });
    await settle(20);
    await openTab(first.root, "discover");
    fire(discoverPlatformButton(first.root, "kw"), "click");
    await settle(20);
    fire(subTabButton(first.root, "discover", "recommends"), "click");
    await settle(20);
    fire(discoverTagButton(first.root, "pinned-hot"), "click");
    await settle(20);
    const snapshot = first.view.capture();
    expect(snapshot).toMatchObject({
      tab: "discover",
      discoverSection: "recommends",
      discoverPlatform: "kw",
      discoverTagId: "pinned-hot",
      discoverTagTitle: "精选推荐",
    });
    first.view.destroy();

    const restored = mountWith({ api: apiFactory(), initial: snapshot });
    await settle(30);
    expect(byAttr(restored.root, "data-music-discover")).toHaveLength(1);
    expect(discoverPlatformButton(restored.root, "kw").getAttribute("aria-pressed")).toBe("true");
    expect(subTabButton(restored.root, "discover", "recommends").getAttribute("aria-selected")).toBe("true");
    expect(discoverTagButton(restored.root, "pinned-hot").getAttribute("aria-pressed")).toBe("true");
    expect(entityCards(restored.root)).toHaveLength(1);
    restored.view.destroy();

    const chartMount = mountWith({ api: apiFactory() });
    await settle(20);
    await openTab(chartMount.root, "discover");
    fire(chartCard(chartMount.root, CHART_ID_1), "click");
    await settle(20);
    const chartSnapshot = chartMount.view.capture();
    expect(chartSnapshot).toMatchObject({
      tab: "discover",
      discoverSection: "charts",
      discoverPlatform: "tx",
      chartId: CHART_ID_1,
    });
    chartMount.view.destroy();

    const restoredChart = mountWith({ api: apiFactory(), initial: chartSnapshot });
    await settle(30);
    expect(byAttr(restoredChart.root, "data-music-chart-detail", CHART_ID_1)).toHaveLength(1);
    expect(byAttr(restoredChart.root, "data-music-chart-truncated")).toHaveLength(1);
    restoredChart.view.destroy();

    const old = mountWith({
      api: apiFactory(),
      initial: { v: 1, tab: "home", query: "", platform: "kw", playlistId: "" },
    });
    await settle(20);
    expect(old.view.capture()).toMatchObject({
      tab: "home",
      discoverSection: "charts",
      discoverPlatform: "kw",
      chartId: "",
      discoverTagId: "",
    });
    await openTab(old.root, "discover");
    await settle(20);
    expect(discoverPlatformButton(old.root, "kw").getAttribute("aria-pressed")).toBe("true");
    expect(requestCalls(old.api, "/api/music/charts").some(call => call.params.get("platform") === "kw")).toBe(true);
    old.view.destroy();
  });

  it("首页入口、发现平台与二级 Tab 支持键盘切换和 ARIA 状态", async () => {
    const api = makeApi({
      charts: (platform: string) => chartsPayload(platform),
      tags: (platform: string) => tagsPayload(platform),
      hotSearch: (platform: string) => hotSearchPayload(platform),
    });
    const { root, view } = mountWith({ api });
    await settle(20);
    const homeEntry = byAction(root, "home-discover");
    expect(homeEntry).toBeTruthy();
    expect(homeEntry.textContent).toContain("发现平台榜单 / 推荐歌单");
    fire(homeEntry, "click");
    await settle(20);
    const app = findAll(root, node => node.classList.contains("music-app"))[0];
    expect(app.getAttribute("data-music-tab")).toBe("discover");
    expect(tabButton(root, "discover").getAttribute("aria-selected")).toBe("true");
    expect(tabButton(root, "discover").getAttribute("aria-current")).toBe("page");
    expect(byAttr(root, "data-music-discover-platforms")[0].getAttribute("role")).toBe("group");

    fire(discoverPlatformButton(root, "tx"), "keydown", { key: "ArrowRight" });
    await settle(20);
    expect(discoverPlatformButton(root, "kw").getAttribute("aria-pressed")).toBe("true");
    expect(discoverPlatformButton(root, "kw").focused).toBe(true);
    fire(discoverPlatformButton(root, "kw"), "keydown", { key: "End" });
    await settle(20);
    expect(discoverPlatformButton(root, "qishui").getAttribute("aria-pressed")).toBe("true");
    expect(discoverPlatformButton(root, "qishui").focused).toBe(true);

    expect(byAttr(root, "data-music-subtabs", "discover")[0].getAttribute("role")).toBe("tablist");
    expect(subTabButton(root, "discover", "charts").getAttribute("aria-controls")).toBe("music-discover-panel");
    expect(byAttr(root, "id", "music-discover-panel")[0].getAttribute("role")).toBe("tabpanel");
    fire(subTabButton(root, "discover", "charts"), "keydown", { key: "ArrowRight" });
    await settle(20);
    expect(subTabButton(root, "discover", "recommends").getAttribute("aria-selected")).toBe("true");
    expect(subTabButton(root, "discover", "recommends").focused).toBe(true);
    view.destroy();
  });
});


describe("music entity entry contracts", () => {
  it("capability matrix defaults closed and keeps supported paths open", () => {
    for (const platform of ["kw", "kg", "wy", "qishui"]) {
      for (const type of ["music", "artist", "album", "playlist"]) {
        expect(supportsMusicEntry(platform, type)).toBe(true);
        expect(supportsMusicEntry(platform, type, "entity")).toBe(true);
      }
    }
    for (const [platform, type] of [["mg", "artist"], ["tx", "artist"], ["tx", "album"], ["maoerfm", "artist"], ["maoerfm", "playlist"], ["unknown", "music"]]) {
      expect(supportsMusicEntry(platform, type)).toBe(false);
      expect(supportsMusicEntry(platform, type, "entity")).toBe(false);
    }
    expect(supportsMusicEntry("mg", "album")).toBe(true);
    expect(supportsMusicEntry("tx", "playlist")).toBe(true);
    expect(supportsMusicEntry("maoerfm", "album")).toBe(true);
    expect(supportsMusicEntry("qs", "artist")).toBe(true);
    expect(supportsMusicEntry("", "artist", "entity")).toBe(true);
  });

  it("restores aggregated-search and discover entity details without blocking them", async () => {
    const aggregated = mountWith({ initial: {
      v: 1, tab: "search", query: "周杰伦", platform: "",
      searchType: "artist", entityId: "me_artist_1", entityType: "artist",
    } });
    await settle(30);
    expect(byAttr(aggregated.root, "data-music-entity-detail", "me_artist_1")).toHaveLength(1);
    expect(trackRows(aggregated.root)).toHaveLength(2);
    expect(requestCalls(aggregated.api, "/api/music/entity/me_artist_1")).toHaveLength(1);
    aggregated.view.destroy();

    const discover = mountWith({ initial: {
      v: 1, tab: "discover", query: "", platform: "", discoverPlatform: "tx",
      discoverSection: "recommends", entityId: "me_playlist_1", entityType: "playlist",
    } });
    await settle(30);
    expect(byAttr(discover.root, "data-music-entity-detail", "me_playlist_1")).toHaveLength(1);
    expect(trackRows(discover.root)).toHaveLength(2);
    discover.view.destroy();
  });

  it("case setting refreshes already loaded pages without losing pagination or playback selector", async () => {
    let sensitive = false;
    let notify = () => {};
    const unsubscribe = vi.fn();
    const tracks = [{ ...TRACKS[0], title: "Hello", id: "case_a" }, { ...TRACKS[1], title: "hello", id: "case_b" }];
    const mounted = mountWith({ preferences: { get: () => ({ caseSensitiveSearch: sensitive }), subscribe: (fn: any) => { notify = fn; return unsubscribe; } },
      api: makeApi({ search: { items: tracks, hasMore: true } }) });
    await mounted.view.openSearchFor({ type: "music", query: "Hello", platform: "wy" });
    expect(trackRows(mounted.root)).toHaveLength(2);
    sensitive = true; notify();
    expect(trackRows(mounted.root)).toHaveLength(1);
    expect(byAction(mounted.root, "load-more-search")).toBeTruthy();
    fire(trackButton(mounted.root, "case_a"), "click");
    await settle();
    expect(mounted.session.setQueue).toHaveBeenCalled();
    sensitive = false; notify();
    expect(trackRows(mounted.root)).toHaveLength(2);
    expect(filterMusicSearchItems(tracks, "Hello", true)).toHaveLength(1);
    mounted.view.destroy();
    expect(unsubscribe).toHaveBeenCalled();
  });

  it("platform switch falls back from artist and blocks disabled entity detail requests", async () => {
    const blocked = { ...ENTITIES[0], id: "blocked_artist", platform: "mg" };
    const mounted = mountWith({ api: makeApi({ searchByType: { artist: { items: [blocked], hasMore: false } } }) });
    await mounted.view.openSearchFor({ type: "artist", query: "Singer", platform: "wy" });
    fire(entityCard(mounted.root, blocked.id), "click"); await settle();
    expect(requestCalls(mounted.api, "/api/music/entity/" + blocked.id)).toHaveLength(0);
    const platform = platformSelect(mounted.root); platform.value = "mg"; fire(platform, "change"); await settle();
    expect(mounted.view.capture()).toMatchObject({ searchType: "music", platform: "mg" });
    expect(searchTypeButton(mounted.root, "artist").disabled).toBe(true);
    expect(requestCalls(mounted.api, "/api/music/search").at(-1)!.params.get("type")).toBe("music");
    expect(mounted.root.textContent).toContain("暂不可用");
    mounted.view.destroy();
  });

  it("song detail explicitly searches exact title and artist alternatives with deduplication", async () => {
    const song = { ...TRACKS[0], title: "Hello", artist: "Singer", platform: "wy", trackId: "original" };
    const other = { ...song, id: "other", platform: "kw", trackId: "other", qualities: ["320k"] };
    const mounted = mountWith({ api: makeApi({ search: { items: [song, other, other, { ...other, id: "wrong", artist: "Different" }], hasMore: false } }) });
    mounted.view.openSongDetail(song); await settle();
    expect(audioInfoDialog(mounted.root).hidden).toBe(false);
    expect(requestCalls(mounted.api, "/api/music/search")).toHaveLength(0);
    fire(byAction(mounted.root, "find-other-sources"), "click"); await settle();
    const calls = requestCalls(mounted.api, "/api/music/search");
    expect(calls[0].params.get("q")).toBe("Hello Singer");
    expect(calls[0].params.get("type")).toBe("music");
    expect(calls[0].params.has("platform")).toBe(false);
    expect(byAttr(mounted.root, "data-music-action", "play-other-source")).toHaveLength(1);
    expect(audioInfoDialog(mounted.root).textContent).toContain("320k");
    fire(byAction(mounted.root, "play-other-source"), "click"); await settle();
    expect(mounted.session.setQueue).toHaveBeenCalled();
    mounted.view.destroy();
  });

  it("artist and album inline text search supported platforms without playing the row", async () => {
    const mounted = mountWith({ api: makeApi({ search: { items: [{ ...TRACKS[0], platform: "wy" }], hasMore: false } }) });
    await mounted.view.openSearchFor({ query: "song", type: "music", platform: "wy" });
    const row = byAttr(mounted.root, "data-music-id", TRACKS[0].id)[0];
    const play = trackButton(mounted.root, TRACKS[0].id);
    const meta = findAll(row, node => node.classList.contains("music-track-meta"))[0];
    expect(findAll(play, node => node.getAttribute("data-music-track-entity") !== null)).toHaveLength(0);
    expect(findAll(meta, node => node.getAttribute("data-music-track-entity") !== null).map(node => node.getAttribute("data-music-track-entity")))
      .toEqual(["artist", "album"]);
    fire(findAll(meta, node => node.getAttribute("data-music-track-entity") === "artist")[0], "click"); await settle();
    expect(mounted.view.capture()).toMatchObject({ searchType: "artist", query: TRACKS[0].artist, platform: "wy" });
    expect(mounted.session.setQueue).not.toHaveBeenCalled();
    await mounted.view.openSearchFor({ query: "song", type: "music", platform: "wy" });
    const nextMeta = findAll(mounted.root, node => node.classList.contains("music-track-meta"))[0];
    fire(findAll(nextMeta, node => node.getAttribute("data-music-track-entity") === "album")[0], "click"); await settle();
    expect(mounted.view.capture()).toMatchObject({ searchType: "album", query: TRACKS[0].album });
    expect(mounted.session.setQueue).not.toHaveBeenCalled();
    mounted.view.openSongDetail({ title: "Known", artist: "Singer", album: "Album" }); await settle();
    expect(audioInfoDialog(mounted.root).textContent).toContain("Known");
    expect(audioInfoPanel(mounted.root).getAttribute("data-music-audio-info-state")).toBe("empty");
    mounted.view.destroy();
  });

  it("greys unsupported inline artist text without adding unavailable copy or requests", async () => {
    const api = makeApi({ search: { items: [{ ...TRACKS[0], platform: "mg" }], hasMore: false } });
    const mounted = mountWith({ api });
    await mounted.view.openSearchFor({ query: "song", type: "music", platform: "mg" });
    const artist = byAttr(mounted.root, "data-music-track-entity", "artist")[0];
    expect(artist.disabled).toBe(true);
    expect(artist.textContent).toBe(TRACKS[0].artist);
    expect(artist.textContent).not.toContain("暂不可用");
    const before = requestCalls(api, "/api/music/search").length;
    fire(artist, "click"); await settle();
    expect(requestCalls(api, "/api/music/search")).toHaveLength(before);
    mounted.view.destroy();
  });
});


describe("music settings tab", () => {
  it("is last, persists preferences, and survives snapshot restore without search requests", async () => {
    const prefState: Record<string, any> = {
      defaultQuality: "standard",
      missingQualityBehavior: "lower",
      playbackFailureBehavior: "otherQuality",
      caseSensitiveSearch: false,
    };
    const preferences = {
      get: vi.fn(() => ({ ...prefState })),
      set: vi.fn((patch: Record<string, any>) => Object.assign(prefState, patch)),
      subscribe: vi.fn(() => vi.fn()),
    };
    const mounted = mountWith({ preferences });
    await settle();
    const tabs = findAll(mounted.root, node => node.classList.contains("music-tab"));
    expect(tabs.map(node => node.getAttribute("data-music-tab"))).toEqual([
      "home", "discover", "playlists", "favorites", "collections", "recent", "settings",
    ]);
    fire(tabButton(mounted.root, "settings"), "click"); await settle();
    expect(byAttr(mounted.root, "data-music-settings-panel")).toHaveLength(1);
    expect(tabButton(mounted.root, "settings").getAttribute("aria-selected")).toBe("true");
    const quality = byAttr(mounted.root, "data-music-setting", "defaultQuality")[0];
    expect(quality.value).toBe("standard");
    quality.value = "high";
    fire(quality, "change");
    expect(prefState.defaultQuality).toBe("high");
    const checkbox = byAttr(mounted.root, "data-music-setting", "caseSensitiveSearch")[0];
    expect(checkbox.checked).toBe(false);
    checkbox.checked = true;
    fire(checkbox, "change");
    expect(prefState.caseSensitiveSearch).toBe(true);
    const snapshot = mounted.view.capture();
    expect(snapshot.tab).toBe("settings");
    expect(requestCalls(mounted.api, "/api/music/search")).toHaveLength(0);
    mounted.view.destroy();

    const restored = mountWith({ preferences, initial: snapshot });
    await settle();
    expect(restored.view.capture().tab).toBe("settings");
    expect(byAttr(restored.root, "data-music-setting", "defaultQuality")[0].value).toBe("high");
    expect(byAttr(restored.root, "data-music-setting", "caseSensitiveSearch")[0].checked).toBe(true);
    expect(requestCalls(restored.api, "/api/music/search")).toHaveLength(0);
    restored.view.destroy();
  });
});

describe("music detail defensive states", () => {
  it("filters every search entity type and refreshes loaded results when case changes", async () => {
    for (const type of ["artist", "album", "playlist"]) {
      let notify = () => {};
      let sensitive = true;
      const mounted = mountWith({ preferences: { get: () => ({ caseSensitiveSearch: sensitive }), subscribe: (fn: any) => { notify = fn; } },
        api: makeApi({ search: { items: [{ ...ENTITIES[0], id: type + "_upper", entityType: type, title: "HELLO" }, { ...ENTITIES[0], id: type + "_lower", entityType: type, title: "hello" }], hasMore: false } }) });
      await mounted.view.openSearchFor({ type, query: "HELLO", platform: "wy" });
      expect(entityCards(mounted.root)).toHaveLength(1);
      sensitive = false; notify();
      expect(entityCards(mounted.root)).toHaveLength(2);
      fire(entityCard(mounted.root, type + "_upper"), "click"); await settle();
      expect(requestCalls(mounted.api, "/api/music/entity/" + type + "_upper")).toHaveLength(1);
      mounted.view.destroy();
    }
  });
  it("alternative sources expose loading, error retry and empty states", async () => {
    let rejectRequest: any;
    let attempts = 0;
    const mounted = mountWith({ api: makeApi({ search: () => ++attempts === 1
      ? new Promise((_resolve, reject) => { rejectRequest = reject; }) : { items: [], hasMore: false } }) });
    mounted.view.openSongDetail(TRACKS[0]); await settle();
    fire(byAction(mounted.root, "find-other-sources"), "click"); await settle();
    expect(byAction(mounted.root, "find-other-sources").disabled).toBe(true);
    expect(audioInfoDialog(mounted.root).textContent).toContain("正在查找");
    rejectRequest(new Error("synthetic")); await settle();
    expect(audioInfoDialog(mounted.root).textContent).toContain("查找失败");
    fire(byAction(mounted.root, "find-other-sources"), "click"); await settle();
    expect(audioInfoDialog(mounted.root).textContent).toContain("没有找到标题和歌手一致");
    mounted.view.destroy();
  });
  it("blocked direct searches do not call artist/album endpoints and keyboard skips disabled tabs", async () => {
    const mounted = mountWith();
    for (const [platform, type] of [["mg", "artist"], ["tx", "album"], ["maoerfm", "playlist"]]) {
      const before = requestCalls(mounted.api, "/api/music/search").length;
      await mounted.view.openSearchFor({ platform, type, query: "Test" });
      expect(requestCalls(mounted.api, "/api/music/search")).toHaveLength(before);
      expect(mounted.root.textContent).toContain("暂不可用");
    }
    await mounted.view.openSearchFor({ platform: "tx", type: "music", query: "Test" });
    fire(searchTypeButton(mounted.root, "music"), "keydown", { key: "ArrowRight" }); await settle();
    expect(mounted.view.capture().searchType).toBe("playlist");
    mounted.view.destroy();
  });
});

describe("music detail review regressions", () => {
  it("cycles focus both ways across dialog controls, closes with Escape and returns focus to dock trigger", async () => {
    const mounted = mountWith();
    const trigger = fakeH("button", {}, "播放器详情");
    mounted.view.openSongDetail({ ...TRACKS[0], platform: "wy" }, trigger);
    await settle();
    const panel = audioInfoPanel(mounted.root);
    const close = byAction(mounted.root, "close-audio-info");
    const find = byAction(mounted.root, "find-other-sources");
    const controls = [close, ...byAttr(audioInfoDialog(mounted.root), "data-music-track-entity"), find];
    for (let index = 0; index < controls.length; index++) {
      for (const control of controls) control.focused = false;
      const event = fire(controls[index], "keydown", { key: "Tab" });
      expect(event.defaultPrevented).toBe(true);
      expect(controls[(index + 1) % controls.length].focused).toBe(true);
      for (const control of controls) control.focused = false;
      fire(controls[index], "keydown", { key: "Tab", shiftKey: true });
      expect(controls[(index - 1 + controls.length) % controls.length].focused).toBe(true);
    }
    const link = fakeH("a", { href: "#synthetic" }, "链接");
    const input = fakeH("input", { type: "text" });
    const hidden = fakeH("div", { hidden: true }, fakeH("button", {}, "隐藏"));
    const disabled = fakeH("button", { disabled: true }, "禁用");
    const skipped = fakeH("button", { tabindex: "-1" }, "跳过");
    panel.append(link, input, hidden, disabled, skipped);
    link.focused = false;
    fire(find, "keydown", { key: "Tab" });
    expect(link.focused).toBe(true);
    input.focused = false;
    fire(link, "keydown", { key: "Tab" });
    expect(input.focused).toBe(true);
    close.focused = false;
    fire(input, "keydown", { key: "Tab" });
    expect(close.focused).toBe(true);
    fire(input, "keydown", { key: "Escape" });
    expect(audioInfoDialog(mounted.root).hidden).toBe(true);
    expect(trigger.focused).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    mounted.view.destroy();
  });

  it("keeps focus in the panel when every control is disabled, and restores list trigger on close", async () => {
    const mounted = mountWith();
    await mounted.view.openSearchFor({ query: "Test", platform: "wy" });
    const trigger = audioInfoButton(mounted.root, TRACKS[0].id);
    fire(trigger, "click"); await settle();
    const panel = audioInfoPanel(mounted.root);
    for (const node of findAll(panel, node => node.tagName === "BUTTON")) node.disabled = true;
    for (const shiftKey of [false, true]) {
      panel.focused = false;
      const event = fire(panel, "keydown", { key: "Tab", shiftKey });
      expect(event.defaultPrevented).toBe(true);
      expect(panel.focused).toBe(true);
    }
    panel.replaceChildren();
    for (const shiftKey of [false, true]) {
      panel.focused = false;
      fire(panel, "keydown", { key: "Tab", shiftKey });
      expect(panel.focused).toBe(true);
    }
    fire(panel, "keydown", { key: "Escape" });
    expect(trigger.focused).toBe(true);
    expect(audioInfoDialog(mounted.root).hidden).toBe(true);
    mounted.view.destroy();
  });

  it("requires matching album or close valid durations, including AudioItem seconds conversion", async () => {
    const base = { ...TRACKS[0], title: "Hello", artist: "Singer", platform: "wy", album: "", durationMs: undefined, duration: 200, trackId: "original" };
    const candidate = (id: string, extra: any) => ({ ...base, platform: "kw", id, trackId: id, duration: undefined, ...extra });
    const entries = [
      candidate("near", { durationMs: 201999 }),
      candidate("boundary", { durationMs: 202000 }),
      candidate("far", { durationMs: 202001 }),
      candidate("unknown", { durationMs: undefined }),
      candidate("zero", { durationMs: 0 }),
      candidate("negative", { durationMs: -1000 }),
      candidate("nan", { durationMs: "invalid" }),
      candidate("other-artist", { artist: "Another", durationMs: 200000 }),
      candidate("live-title", { title: "Hello (Live)", durationMs: 200000 }),
    ];
    const mounted = mountWith({ api: makeApi({ search: { items: entries, hasMore: false } }) });
    mounted.view.openSongDetail(base); await settle();
    fire(byAction(mounted.root, "find-other-sources"), "click"); await settle();
    expect(byAttr(mounted.root, "data-music-action", "play-other-source")).toHaveLength(2);
    mounted.view.destroy();

    const albumBase = { ...base, album: "Studio", duration: undefined, durationMs: undefined };
    const albumMounted = mountWith({ api: makeApi({ search: { items: [
      candidate("same-album", { album: "  STUDIO  " }),
      candidate("other-album", { album: "Live", durationMs: 200000 }),
      candidate("no-evidence", { album: "" }),
    ], hasMore: false } }) });
    albumMounted.view.openSongDetail(albumBase); await settle();
    fire(byAction(albumMounted.root, "find-other-sources"), "click"); await settle();
    expect(byAttr(albumMounted.root, "data-music-action", "play-other-source")).toHaveLength(1);
    albumMounted.view.destroy();
  });

  it("rejects different albums even with equal durations and excludes candidates without corroboration", async () => {
    const song = { ...TRACKS[0], album: "Studio", durationMs: 200000 };
    const mounted = mountWith({ api: makeApi({ search: { items: [
      { ...song, id: "live", trackId: "live", platform: "kw", album: "Live" },
      { ...song, id: "rerecorded", trackId: "rerecorded", platform: "kg", album: "", durationMs: 220000 },
      { ...song, id: "insufficient", trackId: "insufficient", platform: "mg", album: "", durationMs: undefined },
    ], hasMore: false } }) });
    mounted.view.openSongDetail(song); await settle();
    fire(byAction(mounted.root, "find-other-sources"), "click"); await settle();
    expect(byAttr(mounted.root, "data-music-action", "play-other-source")).toHaveLength(0);
    expect(audioInfoDialog(mounted.root).textContent).toContain("证据充分");
    mounted.view.destroy();
  });

  it("normalizes known platforms and falls unknown platforms back to aggregated search", async () => {
    const mounted = mountWith();
    await mounted.view.openSearchFor({ query: "Test", type: "artist", platform: "  WY  " });
    expect(mounted.view.capture()).toMatchObject({ platform: "wy", searchType: "artist" });
    await mounted.view.openSearchFor({ query: "Test", type: "album", platform: "not-a-platform" });
    expect(mounted.view.capture()).toMatchObject({ platform: "", searchType: "album" });
    expect(platformSelect(mounted.root).value).toBe("");
    const call = requestCalls(mounted.api, "/api/music/search").at(-1)!;
    expect(call.params.has("platform")).toBe(false);
    expect(call.params.get("type")).toBe("album");
    mounted.view.destroy();
  });
});
