import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountRadio } = await import(
  pathToFileURL(resolve("public/assets/radio.js")).href
);
const { resetSessionCatalogScope, setSessionCatalogScope } = await import(
  pathToFileURL(resolve("public/assets/catalog-cache.js")).href
);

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
  selected = false;
  focused = false;
  scrollTop = 0;
  scrollLeft = 0;
  addListenerCalls = 0;
  removeListenerCalls = 0;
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
      toggle: (item: string, force?: boolean) => {
        const has = names().includes(item);
        const active = force === undefined ? !has : Boolean(force);
        const next = names().filter(name => name !== item);
        if (active) next.push(item);
        write(next);
        return active;
      },
    };
  }

  setAttribute(name: string, value: unknown) {
    const key = String(name);
    const next = String(value);
    this.attributes.set(key, next);
    if (key === "value") this.value = next;
    if (key === "hidden") this.hidden = true;
    if (key === "disabled") this.disabled = true;
    if (key === "selected") this.selected = true;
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
      return this.children.map(child => typeof child === "string" ? child : child.textContent).join("");
    }
    return this.text;
  }

  set textContent(value: unknown) {
    this.children = [];
    this.text = String(value ?? "");
  }

  override addEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    this.addListenerCalls += 1;
    super.addEventListener(type, callback, options);
  }

  override removeEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) {
    this.removeListenerCalls += 1;
    super.removeEventListener(type, callback, options);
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
  return byAttr(root, "data-radio-action", action)[0];
}

function cards(root: FakeNode) {
  return byAttr(root, "data-radio-id");
}

function fire(node: FakeNode, type: string, props: Record<string, unknown> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(event, key, { value, configurable: true });
  }
  node.dispatchEvent(event);
  return event;
}

async function settle(rounds = 8) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

function makeFacets() {
  return {
    countries: [
      { code: "CN", name: "中国大陆" },
      { code: "US", name: "美国" },
      { code: "JP", name: "日本" },
    ],
    languages: ["普通话", "英语", "日语"],
    genres: ["新闻", "评论", "音乐", "谈话"],
  };
}

function makeCatalog() {
  return {
    stations: [
      {
        id: "rst_cn", type: "radio", title: "中国之声", sourceId: "builtin:cn", sourceItemId: "cn-1",
        isLive: true, countryCode: "CN", countryName: "中国大陆", region: "", city: "北京",
        genres: ["新闻", "评论"], frequency: "FM 106.1", languages: ["普通话"],
        artwork: "/api/radio/artwork/rst_cn",
        streams: [
          { id: "s1", codec: "mp3", bitrateKbps: 128, protocol: "progressive", hls: false },
          { id: "s2", codec: "aac", bitrateKbps: 64, protocol: "progressive", hls: false },
        ],
      },
      {
        id: "rst_music", type: "radio", title: "音乐广播", sourceId: "builtin:cn", sourceItemId: "cn-2",
        isLive: true, countryCode: "CN", countryName: "中国大陆", region: "上海", city: "上海",
        genres: ["音乐"], frequency: "FM 101.7", languages: ["普通话"], tags: ["流行"],
        streams: [{ id: "s3", codec: "aac", bitrateKbps: 96, protocol: "progressive", hls: false }],
      },
      {
        id: "rst_jazz", type: "radio", title: "Jazz FM", sourceId: "builtin:us", sourceItemId: "us-1",
        isLive: true, countryCode: "US", countryName: "美国", region: "纽约州", city: "纽约",
        genres: ["音乐"], frequency: "91.5 MHz", languages: ["英语"], tags: ["爵士"],
        streams: [{ id: "s4", codec: "mp3", bitrateKbps: 128, protocol: "progressive", hls: false }],
      },
      {
        id: "rst_talk", type: "radio", title: "Tokyo Talk", sourceId: "builtin:jp", sourceItemId: "jp-1",
        isLive: true, countryCode: "JP", countryName: "日本", region: "东京都", city: "东京",
        genres: ["新闻", "谈话"], languages: ["日语"], streams: [],
      },
    ],
    facets: {
      countries: ["中国大陆", "美国", "日本"],
      languages: ["普通话", "英语", "日语"],
      genres: ["新闻", "评论", "音乐", "谈话"],
    },
    generatedAt: "2026-12-25T00:00:00.000Z",
  };
}

function makeDirectoryCatalog() {
  const stream = (id: string, codec = "mp3") => [
    { id, codec, bitrateKbps: 128, protocol: "progressive", hls: false },
  ];
  return {
    stations: [
      {
        id: "rst_cn", type: "radio", title: "中国之声", sourceId: "builtin:cn", sourceItemId: "cn-1",
        isLive: true, countryCode: "CN", countryName: "中国大陆", region: "全国", city: "北京",
        genres: ["新闻", "评论"], languages: ["普通话"], frequency: "FM 106.1",
        artwork: "/api/radio/artwork/rst_cn",
        streams: [{ id: "s1", codec: "mp3", bitrateKbps: 128, protocol: "progressive", hls: false }],
      },
      {
        id: "rst_music", type: "radio", title: "音乐广播", sourceId: "builtin:cn", sourceItemId: "cn-2",
        isLive: true, countryCode: "CN", countryName: "中国大陆", region: "上海", city: "上海",
        genres: ["音乐", "流行"], languages: ["普通话"], frequency: "FM 101.7",
        streams: stream("s3"),
      },
      {
        id: "rst_jazz", type: "radio", title: "Jazz FM", sourceId: "builtin:us", sourceItemId: "us-1",
        isLive: true, countryCode: "US", countryName: "美国", region: "纽约州", city: "纽约",
        genres: ["音乐", "爵士"], languages: ["英语"], frequency: "91.5 MHz",
        streams: stream("s4"),
      },
      {
        id: "rst_talk", type: "radio", title: "Tokyo Talk", sourceId: "builtin:jp", sourceItemId: "jp-1",
        isLive: true, countryCode: "JP", countryName: "日本", region: "", city: "东京",
        genres: ["新闻", "谈话"], languages: ["日语"], streams: [],
      },
      {
        id: "rst_hebei", type: "radio", title: "河北音乐广播", sourceId: "builtin:cn", sourceItemId: "cn-3",
        isLive: true, countryCode: "CN", countryName: "中国大陆", region: "河北", city: "石家庄",
        genres: ["音乐", "流行", "经典"], languages: ["普通话"], streams: stream("s5"),
      },
      {
        id: "rst_dance", type: "radio", title: "EuroDance 90 radio", sourceId: "builtin:fr", sourceItemId: "fr-1",
        isLive: true, countryCode: "FR", countryName: "法国", region: "", city: "",
        genres: ["舞曲", "电子", "90年代"], languages: ["法语"], streams: stream("s6"),
      },
      {
        id: "rst_bridge", type: "radio", title: "Bridge Radio 华语 HITS", sourceId: "builtin:hk", sourceItemId: "hk-1",
        isLive: true, countryCode: "HK", countryName: "中国香港", region: "香港", city: "",
        genres: ["流行", "华语"], languages: ["中文", "英语"], streams: stream("s7"),
      },
      {
        id: "rst_curated", type: "radio", title: "体育精选台", sourceId: "builtin:cn", sourceItemId: "cn-4",
        isLive: true, countryCode: "CN", countryName: "中国大陆", region: "北京", city: "北京",
        genres: ["体育", "精选"], languages: ["普通话"], streams: stream("s8"),
      },
      {
        id: "rst_taipei", type: "radio", title: "台北健康電台", sourceId: "builtin:tw", sourceItemId: "tw-1",
        isLive: true, countryCode: "TW", countryName: "中国台湾", region: "台湾", city: "台北",
        genres: ["音乐", "资讯"], languages: ["中文"], streams: stream("s9"),
      },
    ],
    facets: {
      countries: ["中国大陆", "美国", "日本", "法国", "中国香港", "中国台湾"],
      languages: ["普通话", "英语", "日语", "法语", "中文"],
      genres: ["音乐", "新闻", "评论", "谈话", "体育", "资讯", "流行", "经典", "爵士", "电子", "舞曲", "90年代", "华语", "精选"],
    },
    generatedAt: "2026-12-25T00:00:00.000Z",
  };
}

function makeOnlineStation(overrides: Record<string, unknown> = {}) {
  return {
    id: "rst_online",
    type: "radio",
    title: "Online Jazz",
    sourceId: "radio-browser:1",
    sourceItemId: "1",
    isLive: true,
    countryCode: "US",
    countryName: "美国",
    region: "纽约州",
    city: "纽约",
    genres: ["爵士"],
    languages: ["英语"],
    frequency: "88.1 FM",
    artwork: "/api/radio/art/rst_online",
    homepage: "https://upstream.example/home",
    streams: [
      {
        id: "str_online",
        codec: "mp3",
        bitrateKbps: 128,
        protocol: "progressive",
        hls: false,
        url: "https://upstream.example/live",
        headers: { Authorization: "Bearer secret-token" },
      },
    ],
    ...overrides,
  };
}

function makeSearchResponse(stations: unknown[] = [], overrides: Record<string, unknown> = {}) {
  return {
    stations,
    page: 1,
    limit: 16,
    hasMore: false,
    unsupportedCount: 0,
    stale: false,
    source: "radio-browser",
    ...overrides,
  };
}

function requestInfo(path: string, init?: any) {
  const url = new URL(String(path), "https://mytv.test");
  return {
    path: url.pathname,
    params: url.searchParams,
    raw: String(path),
    init,
  };
}

function requestCalls(api: any, pathname: string) {
  return (api.mock.calls as any[][])
    .map(call => requestInfo(call[0], call[1]))
    .filter(call => call.path === pathname);
}

function searchCalls(api: any) {
  return requestCalls(api, "/api/radio/search");
}

function localCards(root: FakeNode) {
  return byAttr(root, "data-radio-origin", "local");
}

function onlineCards(root: FakeNode) {
  return byAttr(root, "data-radio-origin", "online");
}

function allAttributeText(root: FakeNode) {
  return findAll(root, () => true)
    .flatMap(node => [...node.attributes.values()])
    .join(" ");
}

function createSession(initialCurrent: unknown = null) {
  let current = initialCurrent;
  const listeners = new Set<(state: any) => void>();
  const unsubscribe = vi.fn();
  const subscribe = vi.fn((listener: (state: any) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      unsubscribe();
    };
  });
  let queue: any[] = current ? [current] : [];
  let index = current ? 0 : -1;
  const getState = vi.fn(() => ({ current, queue, index }));
  const playItem = vi.fn(async (item: any, _options?: any) => {
    current = { id: item.id, item };
    queue = [item];
    index = 0;
    for (const listener of [...listeners]) listener(getState());
  });
  const setQueue = vi.fn(async (items: any[], nextIndex: number, _options?: any) => {
    queue = Array.isArray(items) ? items.slice() : [];
    index = Number.isInteger(nextIndex) ? nextIndex : 0;
    current = queue[index] ? { id: queue[index].id, item: queue[index] } : null;
    for (const listener of [...listeners]) listener(getState());
  });
  const emitCurrent = (next: unknown) => {
    current = next;
    const state = getState();
    for (const listener of [...listeners]) listener(state);
  };
  return { getState, subscribe, playItem, setQueue, emitCurrent, unsubscribe, listeners };
}

function mountWith(catalog: unknown, session = createSession(), options: any = {}) {
  const root = new FakeNode("main");
  const facets = options.facets ?? makeFacets();
  const api = options.api || vi.fn(async (path: string) => {
    const { path: pathname } = requestInfo(path);
    if (pathname === "/api/radio/catalog") {
      if (options.catalogError) throw options.catalogError;
      return options.catalog ?? catalog;
    }
    if (pathname === "/api/radio/facets") {
      if (options.facetsError) throw options.facetsError;
      return facets;
    }
    if (pathname === "/api/radio/search") {
      if (options.searchError) throw options.searchError;
      if (typeof options.search === "function") return options.search(path);
      return options.search ?? makeSearchResponse([]);
    }
    throw new Error("unexpected request " + path);
  });
  const view = mountRadio(root as any, fakeH as any, api as any, session as any, options.mountOptions || {});
  return { root, api, session, view };
}

async function typeQuery(root: FakeNode, value: string) {
  const search = byAttr(root, "aria-label", "搜索电台")[0] as any;
  search.value = value;
  fire(search, "input");
  return search;
}

describe("radio view", () => {
  it("isolates catalog and search reuse by session and search criteria", async () => {
    vi.useFakeTimers();
    const until = Date.now() + 120_000;
    setSessionCatalogScope("radio-listener", until);
    const catalog = makeCatalog();
    catalog.stations[0].artwork = "/api/radio/art/rst_cn";
    const first = mountWith(catalog, createSession(), { search: makeSearchResponse([catalog.stations[0]]) });
    await settle(20);
    await typeQuery(first.root, "first");
    await vi.advanceTimersByTimeAsync(350);
    first.view.destroy();

    const { api } = first;
    const second = mountWith(catalog, createSession(), { api });
    await settle(20);
    await typeQuery(second.root, "first");
    await vi.advanceTimersByTimeAsync(350);
    expect(requestCalls(api, "/api/radio/catalog")).toHaveLength(1);
    expect(requestCalls(api, "/api/radio/facets")).toHaveLength(1);
    expect(searchCalls(api)).toHaveLength(1);
    await typeQuery(second.root, "second");
    await vi.advanceTimersByTimeAsync(350);
    expect(searchCalls(api)).toHaveLength(2);

    await second.view.refresh();
    await vi.advanceTimersByTimeAsync(350);
    expect(requestCalls(api, "/api/radio/catalog")).toHaveLength(2);
    expect(requestCalls(api, "/api/radio/facets")).toHaveLength(2);
    expect(searchCalls(api)).toHaveLength(3);
    second.view.destroy();

    setSessionCatalogScope("another-listener", until);
    const next = mountWith(catalog, createSession(), { api });
    await settle(20);
    expect(requestCalls(api, "/api/radio/catalog")).toHaveLength(3);
    expect(requestCalls(api, "/api/radio/facets")).toHaveLength(3);
    next.view.destroy();
  });

  it("loads catalog and facets in parallel, renders metadata, and refreshes both", async () => {
    let catalogRequests = 0;
    let facetsRequests = 0;
    let releaseCatalog!: (value: unknown) => void;
    let releaseFacets!: (value: unknown) => void;
    const api = vi.fn((path: string, _init?: any) => {
      const { path: pathname } = requestInfo(path);
      if (pathname === "/api/radio/catalog") {
        catalogRequests += 1;
        if (catalogRequests === 1) return new Promise(resolve => { releaseCatalog = resolve; });
        return Promise.resolve(makeCatalog());
      }
      if (pathname === "/api/radio/facets") {
        facetsRequests += 1;
        if (facetsRequests === 1) return new Promise(resolve => { releaseFacets = resolve; });
        return Promise.resolve(makeFacets());
      }
      throw new Error("unexpected request " + path);
    });
    const root = new FakeNode("main");
    const session = createSession();
    const view = mountRadio(root as any, fakeH as any, api as any, session as any);

    expect(root.textContent).toContain("正在加载电台目录");
    expect(catalogRequests).toBe(1);
    expect(facetsRequests).toBe(1);
    expect(searchCalls(api)).toHaveLength(0);
    const catalogInit = requestCalls(api, "/api/radio/catalog")[0].init;
    const facetsInit = requestCalls(api, "/api/radio/facets")[0].init;
    expect(catalogInit.signal).toBeTruthy();
    expect(facetsInit.signal).toBeTruthy();
    expect(catalogInit.signal.aborted).toBe(false);
    expect(facetsInit.signal.aborted).toBe(false);

    releaseFacets(makeFacets());
    await settle();
    expect(root.textContent).toContain("正在加载电台目录");
    releaseCatalog(makeCatalog());
    await settle();

    for (const label of ["推荐", "收藏", "最近收听"]) {
      expect(byAttr(root, "data-radio-scope").some(button => button.textContent.includes(label))).toBe(true);
    }
    expect(root.textContent).toContain("还没有最近收听");
    expect(root.textContent).toContain("内容分类");
    expect(root.textContent).toContain("地区");
    expect(findAll(root, node => (node.className || "").includes("radio-category-card"))).toHaveLength(0);
    expect(byAttr(root, "data-radio-group", "categories")).toHaveLength(1);
    expect(byAttr(root, "data-radio-group", "regions")).toHaveLength(1);
    const topCategories = byAttr(root, "data-radio-category").filter(button => !button.getAttribute("data-radio-subcategory"));
    expect(topCategories.map(button => button.getAttribute("data-radio-category"))).toEqual(expect.arrayContaining(["音乐", "新闻", "评论", "谈话"]));
    expect(topCategories).toHaveLength(4);
    expect(byAttr(root, "data-radio-scope", "region").some(button => button.getAttribute("data-radio-region-group") === "domestic" && !button.getAttribute("data-radio-region-key"))).toBe(true);
    expect(byAttr(root, "data-radio-region-key", "上海")).toHaveLength(1);
    expect(byAttr(root, "data-radio-region-key", "全国/其他")).toHaveLength(1);
    expect(localCards(root)).toHaveLength(4);
    expect(byAttr(root, "data-radio-section", "online")[0].hidden).toBe(true);

    expect(byAttr(root, "aria-label", "按地区筛选")).toHaveLength(0);
    expect(byAttr(root, "aria-label", "按分类筛选")).toHaveLength(0);
    const languageSelect = byAttr(root, "aria-label", "按语言筛选")[0] as any;
    expect(languageSelect.children.filter((child: unknown) => child instanceof FakeNode).map((child: any) => child.value)).toEqual(["", "普通话", "英语", "日语"]);

    const china = byAttr(root, "data-radio-id", "rst_cn")[0];
    expect(china.textContent).toContain("中国之声");
    expect(china.textContent).toContain("中国大陆 · 北京");
    expect(china.textContent).toContain("新闻");
    expect(china.textContent).toContain("评论");
    expect(china.textContent).toContain("FM 106.1");
    expect(china.textContent).toContain("普通话");
    expect(china.textContent).toContain("MP3");
    expect(china.textContent).toContain("128 kbps");
    expect(china.textContent).toContain("2 条线路");
    const music = byAttr(root, "data-radio-id", "rst_music")[0];
    expect(music.textContent.match(/上海/g)?.length).toBeGreaterThanOrEqual(1);
    expect(music.textContent).toContain("中国大陆 · 上海");
    expect(music.textContent).not.toContain("上海 · 上海");
    const jazzCard = byAttr(root, "data-radio-id", "rst_jazz")[0];
    expect(jazzCard.textContent).toContain("美国 · 纽约州 · 纽约");
    const artworkImage = findAll(china, node => node.tagName === "IMG")[0];
    expect(artworkImage.getAttribute("src")).toBe("/api/radio/artwork/rst_cn");

    const talk = byAttr(root, "data-radio-id", "rst_talk")[0];
    expect(talk.textContent).toContain("Tokyo Talk");
    expect(talk.textContent).toContain("日语");
    expect(talk.textContent).not.toContain("undefined");
    expect(talk.textContent).not.toContain("kbps");
    expect(talk.textContent).not.toContain("条线路");
    expect(findAll(talk, node => node.tagName === "IMG")).toHaveLength(0);

    await view.refresh();
    await settle();
    expect(catalogRequests).toBe(2);
    expect(facetsRequests).toBe(2);
    expect(searchCalls(api)).toHaveLength(0);
    expect(localCards(root)).toHaveLength(4);
    view.destroy();
  });

  it("keeps the local catalog usable when facets fail and degrades cleanly when both endpoints fail", async () => {
    const fallbackCatalog = makeCatalog();
    delete (fallbackCatalog as any).facets;
    const facetsFailed = mountWith(fallbackCatalog, createSession(), { facetsError: new Error("facets down") });
    await settle();
    expect(facetsFailed.root.textContent).not.toContain("无法加载电台目录");
    expect(localCards(facetsFailed.root)).toHaveLength(4);
    expect(byAttr(facetsFailed.root, "aria-label", "按地区筛选")).toHaveLength(0);
    expect(byAttr(facetsFailed.root, "data-radio-region-key", "上海")).toHaveLength(1);
    expect(byAttr(facetsFailed.root, "data-radio-region-key", "全国/其他")).toHaveLength(1);
    const languageSelect = byAttr(facetsFailed.root, "aria-label", "按语言筛选")[0] as any;
    expect(languageSelect.children.filter((child: unknown) => child instanceof FakeNode).map((child: any) => child.value)).toEqual(["", "普通话", "英语", "日语"]);
    expect(searchCalls(facetsFailed.api)).toHaveLength(0);
    facetsFailed.view.destroy();

    vi.useFakeTimers();
    const catalogFailed = mountWith(makeCatalog(), createSession(), {
      catalogError: new Error("catalog down"),
      facets: makeFacets(),
      search: makeSearchResponse([makeOnlineStation()]),
    });
    await settle();
    expect(catalogFailed.root.textContent).toContain("无法加载电台目录");
    expect(localCards(catalogFailed.root)).toHaveLength(0);
    const failedSearch = byAttr(catalogFailed.root, "aria-label", "搜索电台")[0] as any;
    failedSearch.value = "jazz";
    fire(failedSearch, "input");
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    expect(searchCalls(catalogFailed.api)).toHaveLength(1);
    expect(onlineCards(catalogFailed.root)).toHaveLength(1);
    catalogFailed.view.destroy();
    vi.useRealTimers();

    const bothFailed = mountWith(makeCatalog(), createSession(), {
      catalogError: new Error("网络中断"),
      facetsError: new Error("facets down"),
    });
    await settle();
    expect(bothFailed.root.textContent).toContain("无法加载电台目录");
    expect(bothFailed.root.textContent).toContain("网络中断");
    expect(localCards(bothFailed.root)).toHaveLength(0);
    bothFailed.view.destroy();
  });

  it("filters locally by text, directory category/region nodes, and language without unintended online traffic", async () => {
    vi.useFakeTimers();
    const { root, api, view } = mountWith(makeCatalog(), createSession(), { search: makeSearchResponse([]) });
    await settle();

    const search = await typeQuery(root, "美");
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_jazz"]);
    expect(searchCalls(api)).toHaveLength(0);
    const clearSearch = byAction(root, "clear-search")!;
    expect(clearSearch.hidden).toBe(false);
    clearSearch.click();
    expect(localCards(root)).toHaveLength(4);

    // 地区 > 国内 parent selects all domestic stations and auto-expands its children.
    const domestic = byAttr(root, "data-radio-region-group", "domestic").find(button => !button.getAttribute("data-radio-region-key"))!;
    domestic.click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_cn", "rst_music"]);
    expect(domestic.getAttribute("aria-current")).toBe("true");
    const domesticToggle = byAttr(root, "data-radio-branch-toggle", "region:domestic")[0];
    expect(domesticToggle.getAttribute("aria-expanded")).toBe("true");
    const shanghai = byAttr(root, "data-radio-region-key", "上海")[0];
    expect(shanghai.parentNode?.hidden).toBe(false);
    shanghai.click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_music"]);
    expect(shanghai.getAttribute("aria-current")).toBe("true");
    expect(domestic.getAttribute("aria-current")).toBeNull();
    expect(domestic.classList.contains("is-ancestor")).toBe(true);
    byAction(root, "clear-filters")!.click();
    await vi.advanceTimersByTimeAsync(400);
    expect(searchCalls(api)).toHaveLength(0);
    expect(localCards(root)).toHaveLength(4);

    // 内容分类 parents live only in the left directory tree.
    const music = byAttr(root, "data-radio-category", "音乐").find(button => !button.getAttribute("data-radio-subcategory"))!;
    music.click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_music", "rst_jazz"]);
    expect(music.getAttribute("aria-current")).toBe("true");
    byAction(root, "clear-filters")!.click();
    await vi.advanceTimersByTimeAsync(400);
    expect(searchCalls(api)).toHaveLength(0);
    expect(localCards(root)).toHaveLength(4);

    const languageSelect = byAttr(root, "aria-label", "按语言筛选")[0] as any;
    expect(languageSelect.children.filter((child: unknown) => child instanceof FakeNode).map((child: any) => child.value)).toEqual(["", "普通话", "英语", "日语"]);
    languageSelect.value = "日语";
    fire(languageSelect, "change");
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_talk"]);
    byAction(root, "clear-filters")!.click();
    await vi.advanceTimersByTimeAsync(400);
    expect(searchCalls(api)).toHaveLength(0);

    // 地区 > 海外 parent selects global stations.
    const global = byAttr(root, "data-radio-region-group", "global").find(button => !button.getAttribute("data-radio-region-key"))!;
    global.click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_jazz", "rst_talk"]);
    expect(global.getAttribute("aria-current")).toBe("true");
    byAttr(root, "data-radio-scope", "favorites")[0].click();
    expect(localCards(root)).toHaveLength(0);
    expect(root.textContent).toContain("暂无收藏");
    byAttr(root, "data-radio-scope", "recent")[0].click();
    expect(localCards(root)).toHaveLength(0);
    expect(byAction(root, "back-recommended")).toBeTruthy();
    byAction(root, "back-recommended")!.click();
    expect(localCards(root)).toHaveLength(4);
    expect(searchCalls(api)).toHaveLength(0);
    view.destroy();
  });

  it("debounces online searches for two or more characters and sends contract parameters", async () => {
    vi.useFakeTimers();
    const { root, api, view } = mountWith(makeCatalog(), createSession(), {
      search: makeSearchResponse([makeOnlineStation()]),
    });
    await settle();
    expect(searchCalls(api)).toHaveLength(0);

    const search = await typeQuery(root, "j");
    await vi.advanceTimersByTimeAsync(500);
    expect(searchCalls(api)).toHaveLength(0);

    search.value = "ja";
    fire(search, "input");
    await vi.advanceTimersByTimeAsync(200);
    search.value = "jazz";
    fire(search, "input");
    await vi.advanceTimersByTimeAsync(349);
    expect(searchCalls(api)).toHaveLength(0);
    expect(root.textContent).toContain("正在搜索在线目录");

    await vi.advanceTimersByTimeAsync(1);
    await settle();
    const calls = searchCalls(api);
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/api/radio/search");
    expect([...calls[0].params.entries()]).toEqual([
      ["q", "jazz"],
      ["countryCode", ""],
      ["language", ""],
      ["genre", ""],
      ["page", "1"],
      ["limit", "16"],
    ]);
    expect(calls[0].init.signal).toBeTruthy();
    expect(calls[0].init.signal.aborted).toBe(false);
    expect(root.textContent).toContain("在线目录");
    expect(onlineCards(root)).toHaveLength(1);
    expect(onlineCards(root)[0].textContent).toContain("Online Jazz");
    view.destroy();
  });

  it("triggers online search from directory category/region nodes and the language filter", async () => {
    vi.useFakeTimers();
    const { root, api, view } = mountWith(makeCatalog(), createSession(), {
      search: makeSearchResponse([makeOnlineStation()]),
    });
    await settle();

    const music = byAttr(root, "data-radio-category", "音乐").find(button => !button.getAttribute("data-radio-subcategory"))!;
    music.click();
    await vi.advanceTimersByTimeAsync(349);
    expect(searchCalls(api)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    let calls = searchCalls(api);
    expect(calls).toHaveLength(1);
    expect(calls[0].params.get("q")).toBe("");
    expect(calls[0].params.get("countryCode")).toBe("");
    expect(calls[0].params.get("language")).toBe("");
    expect(calls[0].params.get("genre")).toBe("音乐");
    expect(calls[0].params.get("page")).toBe("1");
    expect(calls[0].params.get("limit")).toBe("16");

    const languageSelect = byAttr(root, "aria-label", "按语言筛选")[0] as any;
    languageSelect.value = "英语";
    fire(languageSelect, "change");
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    calls = searchCalls(api);
    expect(calls).toHaveLength(2);
    expect(calls[1].params.get("countryCode")).toBe("");
    expect(calls[1].params.get("language")).toBe("英语");
    expect(calls[1].params.get("genre")).toBe("音乐");

    const global = byAttr(root, "data-radio-region-group", "global").find(button => !button.getAttribute("data-radio-region-key"))!;
    global.click();
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    const usa = byAttr(root, "data-radio-region-key", "美国")[0];
    expect(usa.parentNode?.hidden).toBe(false);
    usa.click();
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    calls = searchCalls(api);
    const last = calls[calls.length - 1];
    expect(last.params.get("countryCode")).toBe("US");
    expect(last.params.get("language")).toBe("英语");
    expect(last.params.get("genre")).toBe("");

    const beforeClear = searchCalls(api).length;
    byAction(root, "clear-filters")!.click();
    await vi.advanceTimersByTimeAsync(400);
    await settle();
    expect(searchCalls(api)).toHaveLength(beforeClear);
    expect(byAttr(root, "data-radio-scope", "recommended")[0].getAttribute("aria-current")).toBe("true");

    const news = byAttr(root, "data-radio-category", "新闻").find(button => !button.getAttribute("data-radio-subcategory"))!;
    news.click();
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    calls = searchCalls(api);
    const newsCall = calls[calls.length - 1];
    expect(newsCall.params.get("countryCode")).toBe("");
    expect(newsCall.params.get("language")).toBe("");
    expect(newsCall.params.get("genre")).toBe("新闻");
    view.destroy();
  });

  it("shows online empty, error, timeout, stale, and unsupported states without breaking the local directory", async () => {
    vi.useFakeTimers();
    const empty = mountWith(makeCatalog(), createSession(), { search: makeSearchResponse([]) });
    await settle();
    await typeQuery(empty.root, "ja");
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    expect(empty.root.textContent).toContain("在线目录没有找到匹配的电台");
    expect(localCards(empty.root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_jazz"]);
    empty.view.destroy();

    const failed = mountWith(makeCatalog(), createSession(), {
      searchError: new Error("在线服务断开 https://upstream.example/secret"),
    });
    await settle();
    await typeQuery(failed.root, "ja");
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    expect(failed.root.textContent).toContain("无法搜索在线目录");
    expect(failed.root.textContent).toContain("在线服务断开");
    expect(failed.root.textContent).not.toContain("upstream.example");
    expect(localCards(failed.root)).toHaveLength(1);
    failed.view.destroy();

    const timedOut = mountWith(makeCatalog(), createSession(), {
      search: () => new Promise(() => {}),
      mountOptions: { onlineSearchTimeoutMs: 20 },
    });
    await settle();
    await typeQuery(timedOut.root, "ja");
    await vi.advanceTimersByTimeAsync(350);
    expect(timedOut.root.textContent).toContain("正在搜索在线目录");
    await vi.advanceTimersByTimeAsync(20);
    await settle();
    expect(timedOut.root.textContent).toContain("在线搜索超时");
    expect(timedOut.root.textContent).toContain("超时");
    timedOut.view.destroy();

    const notices = mountWith(makeCatalog(), createSession(), {
      search: makeSearchResponse([makeOnlineStation()], { stale: true, unsupportedCount: 3, hasMore: true }),
    });
    await settle();
    await typeQuery(notices.root, "ja");
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    expect(notices.root.textContent).toContain("缓存结果");
    expect(notices.root.textContent).toContain("3 个在线电台");
    expect(notices.root.textContent).toContain("不支持");
    expect(byAttr(notices.root, "data-radio-online-notice", "stale")).toHaveLength(1);
    expect(byAttr(notices.root, "data-radio-online-notice", "unsupported")).toHaveLength(1);
    notices.view.destroy();
  });

  it("plays an online result, highlights the current station, and hides upstream URLs", async () => {
    vi.useFakeTimers();
    const station = makeOnlineStation();
    const external = makeOnlineStation({
      id: "rst_external_art",
      title: "External Art",
      artwork: "https://upstream.example/logo.png",
    });
    const session = createSession();
    const { root, view } = mountWith(makeCatalog(), session, {
      search: makeSearchResponse([station, external]),
    });
    await settle();
    await typeQuery(root, "jazz");
    await vi.advanceTimersByTimeAsync(350);
    await settle();

    const [onlineCard, externalCard] = onlineCards(root);
    expect(onlineCard.textContent).toContain("Online Jazz");
    expect(onlineCard.textContent).toContain("美国");
    expect(onlineCard.textContent).toContain("英语");
    expect(findAll(onlineCard, node => node.tagName === "IMG")[0].getAttribute("src")).toBe("/api/radio/art/rst_online");
    expect(findAll(externalCard, node => node.tagName === "IMG")).toHaveLength(0);
    expect(root.textContent).not.toContain("upstream.example");
    expect(root.textContent).not.toContain("secret-token");
    expect(allAttributeText(root)).not.toContain("upstream.example");
    expect(allAttributeText(root)).not.toContain("secret-token");

    onlineCard.click();
    expect(session.setQueue).toHaveBeenCalledTimes(1);
    expect(session.setQueue).toHaveBeenCalledWith([station, external], 0, { autoplay: true });
    expect(onlineCard.classList.contains("is-current")).toBe(true);
    expect(onlineCard.getAttribute("aria-current")).toBe("true");
    expect(findAll(onlineCard, node => node.className === "radio-current-badge")[0].hidden).toBe(false);

    session.emitCurrent(null);
    expect(onlineCard.classList.contains("is-current")).toBe(false);
    expect(onlineCard.getAttribute("aria-current")).toBeNull();
    view.destroy();
  });

  it("aborts superseded searches and discards stale responses", async () => {
    vi.useFakeTimers();
    const pendingSearches: Array<{ signal?: AbortSignal; resolve: (value: unknown) => void }> = [];
    const api = vi.fn((path: string, init?: any) => {
      const { path: pathname } = requestInfo(path);
      if (pathname === "/api/radio/catalog") return Promise.resolve(makeCatalog());
      if (pathname === "/api/radio/facets") return Promise.resolve(makeFacets());
      if (pathname === "/api/radio/search") {
        return new Promise(resolve => {
          pendingSearches.push({ signal: init?.signal, resolve });
        });
      }
      throw new Error("unexpected request " + path);
    });
    const { root, view } = mountWith(makeCatalog(), createSession(), { api });
    await settle();

    const search = await typeQuery(root, "first");
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    expect(pendingSearches).toHaveLength(1);
    expect(pendingSearches[0].signal?.aborted).toBe(false);

    search.value = "second";
    fire(search, "input");
    expect(pendingSearches[0].signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    expect(pendingSearches).toHaveLength(2);

    pendingSearches[1].resolve(makeSearchResponse([makeOnlineStation({ id: "rst_second", title: "Second Online" })]));
    await settle();
    expect(onlineCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_second"]);

    pendingSearches[0].resolve(makeSearchResponse([makeOnlineStation({ id: "rst_first", title: "First Online" })]));
    await settle();
    expect(onlineCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_second"]);
    expect(root.textContent).not.toContain("First Online");
    view.destroy();
  });

  it("aborts catalog, facets, and online search requests on destroy and removes listeners", async () => {
    vi.useFakeTimers();
    const pending: Record<string, { signal?: AbortSignal }> = {};
    const api = vi.fn((path: string, init?: any) => {
      const { path: pathname } = requestInfo(path);
      pending[pathname] = { signal: init?.signal };
      return new Promise(() => {});
    });
    const root = new FakeNode("main");
    const session = createSession();
    const view = mountRadio(root as any, fakeH as any, api as any, session as any);
    const search = byAttr(root, "aria-label", "搜索电台")[0] as any;
    const refresh = byAction(root, "refresh")!;
    search.value = "jazz";
    fire(search, "input");
    await vi.advanceTimersByTimeAsync(350);

    expect(pending["/api/radio/catalog"].signal?.aborted).toBe(false);
    expect(pending["/api/radio/facets"].signal?.aborted).toBe(false);
    expect(pending["/api/radio/search"].signal?.aborted).toBe(false);
    expect(search.addListenerCalls).toBeGreaterThanOrEqual(2);
    expect(refresh.addListenerCalls).toBeGreaterThanOrEqual(1);

    view.destroy();
    expect(pending["/api/radio/catalog"].signal?.aborted).toBe(true);
    expect(pending["/api/radio/facets"].signal?.aborted).toBe(true);
    expect(pending["/api/radio/search"].signal?.aborted).toBe(true);
    expect(session.unsubscribe).toHaveBeenCalledTimes(1);
    expect(search.removeListenerCalls).toBeGreaterThanOrEqual(2);
    expect(refresh.removeListenerCalls).toBeGreaterThanOrEqual(1);
    expect(root.children).toHaveLength(0);
  });

  it("shows an empty local result state and lets the user clear filters", async () => {
    vi.useFakeTimers();
    const { root, api, view } = mountWith(makeCatalog());
    await settle();
    const search = await typeQuery(root, "不存在的电台");
    expect(localCards(root)).toHaveLength(0);
    expect(root.textContent).toContain("没有找到匹配的电台");
    const clear = byAction(root, "clear-filters")!;
    expect(clear).toBeTruthy();
    clear.click();
    await vi.advanceTimersByTimeAsync(400);
    expect(search.value).toBe("");
    expect(localCards(root)).toHaveLength(4);
    expect(searchCalls(api)).toHaveLength(0);
    view.destroy();
  });

  it("shows a loading error and retries catalog and facets", async () => {
    let catalogAttempts = 0;
    const api = vi.fn(async (path: string) => {
      const { path: pathname } = requestInfo(path);
      if (pathname === "/api/radio/catalog") {
        catalogAttempts += 1;
        if (catalogAttempts === 1) throw new Error("网络中断");
        return makeCatalog();
      }
      if (pathname === "/api/radio/facets") return makeFacets();
      throw new Error("unexpected request " + path);
    });
    const root = new FakeNode("main");
    const view = mountRadio(root as any, fakeH as any, api as any, createSession() as any);
    await settle();

    expect(root.textContent).toContain("无法加载电台目录");
    expect(root.textContent).toContain("网络中断");
    expect(localCards(root)).toHaveLength(0);
    expect(requestCalls(api, "/api/radio/catalog")).toHaveLength(1);
    expect(requestCalls(api, "/api/radio/facets")).toHaveLength(1);

    byAction(root, "retry")!.click();
    await settle();
    expect(requestCalls(api, "/api/radio/catalog")).toHaveLength(2);
    expect(requestCalls(api, "/api/radio/facets")).toHaveLength(2);
    expect(localCards(root)).toHaveLength(4);
    view.destroy();
  });

  it("uses the account audio library for favorites, recent listening, and the visible queue", async () => {
    const catalog = makeCatalog();
    let favorites = [catalog.stations[1]];
    let recent = [catalog.stations[2]];
    const listeners = new Set<(event: any) => void>();
    const emit = (kinds: string[]) => {
      for (const listener of [...listeners]) listener({ kinds });
    };
    const library = {
      available: true,
      getFavorites: vi.fn(() => favorites.slice()),
      getRecent: vi.fn(() => recent.slice()),
      toggleFavorite: vi.fn((item: any) => {
        const index = favorites.findIndex(entry => entry.id === item.id);
        if (index >= 0) {
          favorites = favorites.filter(entry => entry.id !== item.id);
          emit(["radioFav"]);
          return false;
        }
        favorites = [item, ...favorites];
        emit(["radioFav"]);
        return true;
      }),
      subscribe: vi.fn((listener: (event: any) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
    };
    const session = createSession();
    const { root, view } = mountWith(catalog, session, { mountOptions: { library } });
    await settle();

    const recentGrid = findAll(root, node => (node.className || "").includes("radio-recent-grid"))[0];
    expect(recentGrid.hidden).toBe(false);
    expect(findAll(recentGrid, node => node.getAttribute("data-radio-origin") === "recent")
      .map(node => node.getAttribute("data-radio-id"))).toEqual(["rst_jazz"]);
    const favoriteButtons = byAttr(root, "data-radio-action", "favorite");
    expect(favoriteButtons).toHaveLength(5);
    const chinaFavorite = favoriteButtons.find(button => button.getAttribute("data-radio-id") === "rst_cn");
    expect(chinaFavorite?.getAttribute("aria-pressed")).toBe("false");
    chinaFavorite?.click();
    expect(library.toggleFavorite).toHaveBeenCalledWith(catalog.stations[0]);
    expect(chinaFavorite?.getAttribute("aria-pressed")).toBe("true");

    byAttr(root, "data-radio-scope", "favorites")[0].click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_cn", "rst_music"]);
    const chinaFavoriteAgain = byAttr(root, "data-radio-action", "favorite")
      .find(button => button.getAttribute("data-radio-id") === "rst_cn");
    chinaFavoriteAgain?.click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_music"]);

    byAttr(root, "data-radio-scope", "recent")[0].click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_jazz"]);
    localCards(root)[0].click();
    expect(session.setQueue).toHaveBeenCalledWith([catalog.stations[2]], 0, { autoplay: true });

    recent = [catalog.stations[0], catalog.stations[2]];
    emit(["radioRecent"]);
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_cn", "rst_jazz"]);
    view.destroy();
    expect(listeners.size).toBe(0);
  });

  it("plays the original local catalog item with autoplay and follows session current-state changes", async () => {
    const catalog = makeCatalog();
    const session = createSession({ id: "rst_cn" });
    const { root, view } = mountWith(catalog, session);
    await settle();

    const chinaCard = byAttr(root, "data-radio-id", "rst_cn")[0];
    const jazzCard = byAttr(root, "data-radio-id", "rst_jazz")[0];
    expect(chinaCard.classList.contains("is-current")).toBe(true);
    expect(chinaCard.getAttribute("aria-current")).toBe("true");
    expect(jazzCard.classList.contains("is-current")).toBe(false);

    jazzCard.click();
    expect(session.setQueue).toHaveBeenCalledTimes(1);
    expect(session.setQueue).toHaveBeenCalledWith(catalog.stations, 2, { autoplay: true });
    expect(jazzCard.classList.contains("is-current")).toBe(true);
    expect(jazzCard.getAttribute("aria-current")).toBe("true");
    expect(findAll(jazzCard, node => node.className === "radio-current-badge")[0].hidden).toBe(false);
    expect(chinaCard.classList.contains("is-current")).toBe(false);
    expect(chinaCard.getAttribute("aria-current")).toBeNull();

    session.emitCurrent("rst_talk");
    const talkCard = byAttr(root, "data-radio-id", "rst_talk")[0];
    expect(talkCard.classList.contains("is-current")).toBe(true);
    expect(jazzCard.classList.contains("is-current")).toBe(false);
    for (const listener of session.listeners) listener({ status: "playing" });
    expect(talkCard.classList.contains("is-current")).toBe(true);

    chinaCard.focus();
    fire(chinaCard, "keydown", { key: "ArrowRight" });
    expect(byAttr(root, "data-radio-id", "rst_music")[0].focused).toBe(true);
    view.destroy();
  });

  it("captures and restores the directory node, language, query and scroll state without URLs or station ids", async () => {
    const previousWindow = (globalThis as any).window;
    const fakeWindow = { scrollY: 480, scrollTo: vi.fn() };
    (globalThis as any).window = fakeWindow;
    try {
      const catalog = makeCatalog();
      catalog.stations[0] = { ...catalog.stations[0], playUrl: "https://secret.example/live?token=secret-token" } as any;
      const session = createSession({ id: "rst_jazz" });
      const first = mountWith(catalog, session);
      await settle();

      await typeQuery(first.root, "美");
      const global = byAttr(first.root, "data-radio-region-group", "global").find(button => !button.getAttribute("data-radio-region-key"))!;
      global.click();
      const usa = byAttr(first.root, "data-radio-region-key", "美国")[0];
      usa.click();
      const languageSelect = byAttr(first.root, "aria-label", "按语言筛选")[0] as any;
      languageSelect.value = "英语";
      fire(languageSelect, "change");
      first.root.scrollTop = 312;
      const nav = findAll(first.root, node => (node.className || "").split(/\s+/).includes("radio-nav"))[0];
      nav.scrollLeft = 88;

      const snapshot = first.view.capture();
      expect(snapshot).toMatchObject({
        v: 2,
        scope: "region",
        query: "美",
        language: "英语",
        category: "",
        subcategory: "",
        regionGroup: "global",
        regionKey: "美国",
        scrollY: 480,
        scrollTop: 312,
        navScrollLeft: 88,
      });
      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain("secret");
      expect(serialized).not.toContain("token");
      expect(serialized).not.toContain("http");
      expect(serialized).not.toContain("rst_jazz");
      first.view.destroy();

      const secondRoot = new FakeNode("main");
      const secondApi = vi.fn(async (path: string) => {
        const { path: pathname } = requestInfo(path);
        if (pathname === "/api/radio/catalog") return makeCatalog();
        if (pathname === "/api/radio/facets") return makeFacets();
        if (pathname === "/api/radio/search") return makeSearchResponse([]);
        throw new Error("unexpected request " + path);
      });
      const secondSession = createSession();
      const secondView = mountRadio(secondRoot as any, fakeH as any, secondApi as any, secondSession as any);
      await secondView.restore(snapshot);
      await settle();

      expect((byAttr(secondRoot, "aria-label", "搜索电台")[0] as any).value).toBe("美");
      expect((byAttr(secondRoot, "aria-label", "按语言筛选")[0] as any).value).toBe("英语");
      expect(byAttr(secondRoot, "data-radio-region-key", "美国")[0].getAttribute("aria-current")).toBe("true");
      expect(localCards(secondRoot).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_jazz"]);
      expect(secondRoot.scrollTop).toBe(312);
      expect(findAll(secondRoot, node => (node.className || "").split(/\s+/).includes("radio-nav"))[0].scrollLeft).toBe(88);
      expect(fakeWindow.scrollTo).toHaveBeenCalledWith({ top: 480, left: 0, behavior: "auto" });

      // Legacy v1 snapshots map onto the new tree nodes.
      await secondView.restore({ v: 1, scope: "recommended", query: "美", region: "美国", language: "英语", category: "", city: "", scrollY: 0, scrollTop: 0, navScrollLeft: 0 });
      await settle();
      expect(byAttr(secondRoot, "data-radio-region-key", "美国")[0].getAttribute("aria-current")).toBe("true");
      expect(localCards(secondRoot).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_jazz"]);

      await secondView.restore({ v: 1, scope: "domestic", query: "", region: "", language: "", category: "", city: "" });
      await settle();
      expect(byAttr(secondRoot, "data-radio-region-group", "domestic").find(button => !button.getAttribute("data-radio-region-key"))?.getAttribute("aria-current")).toBe("true");
      expect(localCards(secondRoot).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_cn", "rst_music"]);

      await secondView.restore({ v: 1, scope: "category", query: "", region: "", language: "", category: "音乐", city: "" });
      await settle();
      expect(byAttr(secondRoot, "data-radio-category", "音乐").find(button => !button.getAttribute("data-radio-subcategory"))?.getAttribute("aria-current")).toBe("true");
      expect(localCards(secondRoot).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_music", "rst_jazz"]);

      await secondView.restore({ v: 1, scope: "recommended", query: "", region: "US", language: "", category: "", city: "" });
      await settle();
      expect(byAttr(secondRoot, "data-radio-region-key", "美国")[0].getAttribute("aria-current")).toBe("true");
      expect(localCards(secondRoot).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_jazz"]);
      secondView.destroy();
    } finally {
      if (previousWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = previousWindow;
    }
  });

  it("renders hostile metadata as text and rejects unsafe or upstream artwork URLs", async () => {
    const { root, view } = mountWith({
      items: [{
        id: "rst_xss",
        type: "radio",
        title: '<img src=x onerror="alert(1)">',
        region: "<svg onload=alert(1)>",
        tags: ["<script>alert(1)</script>"],
        artwork: "javascript:alert(1)",
      }, {
        id: "rst_remote_art",
        type: "radio",
        title: "Remote Art",
        artwork: "https://upstream.example/logo.png",
      }],
    });
    await settle();

    const card = byAttr(root, "data-radio-id", "rst_xss")[0];
    expect(card.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(card.textContent).toContain("<script>alert(1)</script>");
    expect(findAll(card, node => ["IMG", "SCRIPT", "SVG"].includes(node.tagName))).toHaveLength(0);
    const remote = byAttr(root, "data-radio-id", "rst_remote_art")[0];
    expect(findAll(remote, node => node.tagName === "IMG")).toHaveLength(0);
    expect(JSON.stringify(view.capture())).not.toContain("javascript");
    expect(allAttributeText(root)).not.toContain("upstream.example");
    view.destroy();
  });

  it("cleans up card, filter and directory listeners after a loaded catalog is destroyed", async () => {
    const { root, view, session } = mountWith(makeCatalog());
    await settle();
    const card = localCards(root)[0];
    const languageSelect = byAttr(root, "aria-label", "按语言筛选")[0];
    const directoryButton = byAttr(root, "data-radio-scope", "recommended")[0];
    const branchToggle = byAttr(root, "data-radio-branch-toggle", "region:domestic")[0];
    expect(card.addListenerCalls).toBeGreaterThanOrEqual(1);
    expect(languageSelect.addListenerCalls).toBeGreaterThanOrEqual(1);
    expect(directoryButton.addListenerCalls).toBeGreaterThanOrEqual(1);
    expect(branchToggle.addListenerCalls).toBeGreaterThanOrEqual(1);

    view.destroy();
    expect(card.removeListenerCalls).toBeGreaterThanOrEqual(1);
    expect(languageSelect.removeListenerCalls).toBeGreaterThanOrEqual(1);
    expect(directoryButton.removeListenerCalls).toBeGreaterThanOrEqual(1);
    expect(branchToggle.removeListenerCalls).toBeGreaterThanOrEqual(1);
    expect(session.unsubscribe).toHaveBeenCalledTimes(1);
    expect(root.children).toHaveLength(0);
  });
});

it("keeps the styles scoped to the radio page and leaves the global audio dock alone", () => {
  const css = readFileSync(resolve("public/assets/radio.css"), "utf8");
  expect(css).toContain(".radio-page .radio-app");
  expect(css).toContain(".radio-page .radio-online");
  expect(css).toContain(".radio-page .radio-online-notice-stale");
  expect(css).toContain(".radio-page .radio-nav-tree");
  expect(css).toContain(".radio-page .radio-nav-sublist");
  expect(css).toContain(".radio-page .radio-drawer-toggle");
  expect(css).toContain(".radio-page .radio-active-filters");
  expect(css).not.toContain(".radio-category-card");
  expect(css).toMatch(/padding:[^;]*calc\([^;]*env\(safe-area-inset-bottom/);
  expect(css).not.toMatch(/(^|\n)\s*(body|html|:root)\b/);
  expect(css).not.toContain("#audio-dock-root");
  expect(css).toMatch(/@media \(max-width: 640px\)[\s\S]*grid-template-columns: minmax\(0, 1fr\)/);
});

describe("radio view 0.14.4 health checks and periodic refresh", () => {
  function newStation(overrides: Record<string, unknown> = {}) {
    return {
      id: "rst_new",
      type: "radio",
      title: "新音乐台",
      sourceId: "builtin:new",
      sourceItemId: "new-1",
      isLive: true,
      countryCode: "CN",
      countryName: "中国大陆",
      region: "北京",
      city: "北京",
      genres: ["音乐"],
      languages: ["普通话"],
      streams: [{ id: "s_new", codec: "mp3", bitrateKbps: 128, protocol: "progressive", hls: false }],
      ...overrides,
    };
  }

  it("checks the active stream on demand and renders a sanitized health result", async () => {
    const catalog = makeCatalog();
    const api = vi.fn(async (path: string, _init?: any) => {
      const { path: pathname } = requestInfo(path);
      if (pathname === "/api/radio/catalog") return catalog;
      if (pathname === "/api/radio/facets") return makeFacets();
      if (pathname === "/api/radio/search") return makeSearchResponse([]);
      if (pathname === "/api/radio/health") {
        return {
          health: {
            stationId: "rst_cn",
            streamId: "s2",
            status: "ok",
            checkedAt: 1_798_200_000_000,
            latencyMs: 321.4,
            httpStatus: 200,
            errorCode: null,
            cached: false,
            url: "https://secret.example/live",
            headers: { Authorization: "Bearer top-secret" },
          },
        };
      }
      throw new Error("unexpected request " + path);
    });
    const session = createSession({ id: "rst_cn", item: catalog.stations[0] });
    session.getState.mockImplementation(() => ({
      current: { id: "rst_cn" },
      queue: [catalog.stations[0]],
      index: 0,
      streamId: "s2",
    }));
    const { root, view } = mountWith(catalog, session, { api });
    await settle();

    const healthButtons = byAttr(root, "data-radio-action", "health");
    expect(healthButtons.map(button => button.getAttribute("data-radio-id"))).toEqual(["rst_cn", "rst_music", "rst_jazz"]);
    const chinaButton = healthButtons[0];
    expect(chinaButton.getAttribute("aria-label")).toBe("检查线路：中国之声");

    chinaButton.click();
    await settle();
    const calls = requestCalls(api, "/api/radio/health");
    expect(calls).toHaveLength(1);
    expect(calls[0].init).toMatchObject({
      method: "POST",
      body: { stationId: "rst_cn", streamId: "s2" },
    });
    expect(chinaButton.disabled).toBe(false);
    expect(chinaButton.getAttribute("aria-busy")).toBe("false");

    const status = byAttr(root, "data-radio-health-status")[0];
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe("线路可用 · 321 ms");
    expect(status.getAttribute("data-health-status")).toBe("ok");
    expect(status.getAttribute("role")).toBe("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.parentNode?.tagName).not.toBe("BUTTON");
    expect(allAttributeText(root)).not.toContain("secret.example");
    expect(allAttributeText(root)).not.toContain("top-secret");
    view.destroy();
  });

  it("uses the first stream when the station is not playing and maps failed checks safely", async () => {
    const catalog = makeCatalog();
    let call = 0;
    let resolvePending!: (value: unknown) => void;
    const api = vi.fn((path: string, _init?: any) => {
      const { path: pathname } = requestInfo(path);
      if (pathname === "/api/radio/catalog") return Promise.resolve(catalog);
      if (pathname === "/api/radio/facets") return Promise.resolve(makeFacets());
      if (pathname === "/api/radio/search") return Promise.resolve(makeSearchResponse([]));
      if (pathname === "/api/radio/health") {
        call += 1;
        if (call === 1) {
          return new Promise(resolve => { resolvePending = resolve; });
        }
        return Promise.reject(new Error("network down"));
      }
      throw new Error("unexpected request " + path);
    });
    const { root, view } = mountWith(catalog, createSession(), { api });
    await settle();

    const button = byAttr(root, "data-radio-action", "health")[0];
    button.click();
    expect(button.disabled).toBe(true);
    expect(byAttr(root, "data-radio-health-status")[0].hidden).toBe(false);
    expect(byAttr(root, "data-radio-health-status")[0].textContent).toBe("正在检查线路…");
    button.click();
    expect(requestCalls(api, "/api/radio/health")).toHaveLength(1);
    expect(requestCalls(api, "/api/radio/health")[0].init.body).toEqual({ stationId: "rst_cn", streamId: "s1" });

    resolvePending({
      health: {
        stationId: "rst_cn",
        streamId: "s1",
        status: "failed",
        checkedAt: 1,
        latencyMs: null,
        httpStatus: 503,
        errorCode: "http_503",
        cached: true,
      },
    });
    await settle();
    const status = byAttr(root, "data-radio-health-status")[0];
    expect(status.getAttribute("data-health-status")).toBe("failed");
    expect(status.textContent).toBe("线路暂不可用（HTTP 503）（近期结果）");
    expect(button.disabled).toBe(false);

    button.click();
    await settle();
    expect(requestCalls(api, "/api/radio/health")).toHaveLength(2);
    expect(status.textContent).toBe("线路检查失败，请稍后重试");

    // A later re-render keeps the most recent saved health result for the same stream.
    await view.refresh();
    await settle();
    const statusAfterRefresh = byAttr(root, "data-radio-health-status")[0];
    expect(statusAfterRefresh.hidden).toBe(false);
    expect(statusAfterRefresh.textContent).toBe("线路检查失败，请稍后重试");
    view.destroy();
  });

  it("aborts an in-flight health check when the view is destroyed", async () => {
    const catalog = makeCatalog();
    let pendingSignal: AbortSignal | null = null;
    const api = vi.fn((path: string, init: any = {}) => {
      const { path: pathname } = requestInfo(path);
      if (pathname === "/api/radio/catalog") return Promise.resolve(catalog);
      if (pathname === "/api/radio/facets") return Promise.resolve(makeFacets());
      if (pathname === "/api/radio/search") return Promise.resolve(makeSearchResponse([]));
      if (pathname === "/api/radio/health") {
        pendingSignal = init.signal;
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        });
      }
      throw new Error("unexpected request " + path);
    });
    const { root, view } = mountWith(catalog, createSession(), { api });
    await settle();
    byAttr(root, "data-radio-action", "health")[0].click();
    expect(pendingSignal).toBeTruthy();
    expect(pendingSignal!.aborted).toBe(false);
    view.destroy();
    expect(pendingSignal!.aborted).toBe(true);
    await settle();
  });

  it("silently refreshes the catalog on an interval without loading flicker or interrupting playback", async () => {
    vi.useFakeTimers();
    let releaseSecond!: (value: unknown) => void;
    let catalogCalls = 0;
    const api = vi.fn((path: string) => {
      const { path: pathname } = requestInfo(path);
      if (pathname === "/api/radio/catalog") {
        catalogCalls += 1;
        if (catalogCalls === 1) return Promise.resolve(makeCatalog());
        if (catalogCalls === 2) return new Promise(resolve => { releaseSecond = resolve; });
        return Promise.reject(new Error("temporary outage"));
      }
      if (pathname === "/api/radio/facets") return Promise.resolve(makeFacets());
      if (pathname === "/api/radio/search") return Promise.resolve(makeSearchResponse([]));
      throw new Error("unexpected request " + path);
    });
    const session = createSession({ id: "rst_cn", item: makeCatalog().stations[0] });
    const { root, view } = mountWith(makeCatalog(), session, { api, mountOptions: { autoRefreshMs: 1000 } });
    await settle();
    expect(catalogCalls).toBe(1);
    expect(localCards(root)).toHaveLength(4);
    expect(localCards(root)[0].classList.contains("is-current")).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);
    expect(catalogCalls).toBe(2);
    expect(root.textContent).not.toContain("正在加载电台目录");
    expect(localCards(root)).toHaveLength(4);

    const refreshed = makeCatalog();
    (refreshed.stations as any[]).push(newStation());
    releaseSecond(refreshed);
    await settle();
    expect(localCards(root)).toHaveLength(5);
    expect(root.textContent).toContain("新音乐台");
    expect(session.setQueue).not.toHaveBeenCalled();
    expect(session.playItem).not.toHaveBeenCalled();
    expect((session.getState() as any).current.id).toBe("rst_cn");
    expect(localCards(root)[0].classList.contains("is-current")).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(catalogCalls).toBe(3);
    expect(localCards(root)).toHaveLength(5);
    expect(root.textContent).not.toContain("无法加载电台目录");
    expect(session.setQueue).not.toHaveBeenCalled();

    view.destroy();
    await vi.advanceTimersByTimeAsync(5000);
    expect(catalogCalls).toBe(3);
  });

  it("silent refresh updates saved favorite entries to the latest public streams", async () => {
    vi.useFakeTimers();
    const catalog = makeCatalog();
    const updated = makeCatalog();
    (updated.stations as any[])[0] = {
      ...updated.stations[0],
      streams: [{ id: "s9", codec: "aac", bitrateKbps: 96, protocol: "progressive", hls: false }],
    };
    let catalogCalls = 0;
    const api = vi.fn((path: string) => {
      const { path: pathname } = requestInfo(path);
      if (pathname === "/api/radio/catalog") {
        catalogCalls += 1;
        return Promise.resolve(catalogCalls === 1 ? catalog : updated);
      }
      if (pathname === "/api/radio/facets") return Promise.resolve(makeFacets());
      if (pathname === "/api/radio/search") return Promise.resolve(makeSearchResponse([]));
      throw new Error("unexpected request " + path);
    });
    const library = {
      available: true,
      getFavorites: vi.fn(() => [catalog.stations[0]]),
      getRecent: vi.fn(() => []),
      toggleFavorite: vi.fn(),
      subscribe: vi.fn(() => () => {}),
    };
    const session = createSession();
    const { root, view } = mountWith(catalog, session, { api, mountOptions: { library, autoRefreshMs: 1000 } });
    await settle();
    expect(catalogCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(catalogCalls).toBe(2);

    byAttr(root, "data-radio-scope", "favorites")[0].click();
    const favoriteCard = localCards(root)[0];
    expect(favoriteCard.getAttribute("data-radio-id")).toBe("rst_cn");
    favoriteCard.click();
    expect(session.setQueue).toHaveBeenCalledTimes(1);
    const playedItem = (session.setQueue.mock.calls[0][0] as any[])[0];
    expect(playedItem.streams).toEqual([{ id: "s9", codec: "aac", bitrateKbps: 96, protocol: "progressive", hls: false }]);
    view.destroy();
  });

  it("skips periodic refresh while the document is hidden and resumes when visible", async () => {
    vi.useFakeTimers();
    const previousDocument = (globalThis as any).document;
    const doc: any = {
      hidden: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    (globalThis as any).document = doc;
    try {
      let catalogCalls = 0;
      const api = vi.fn((path: string) => {
        const { path: pathname } = requestInfo(path);
        if (pathname === "/api/radio/catalog") {
          catalogCalls += 1;
          return Promise.resolve(makeCatalog());
        }
        if (pathname === "/api/radio/facets") return Promise.resolve(makeFacets());
        if (pathname === "/api/radio/search") return Promise.resolve(makeSearchResponse([]));
        throw new Error("unexpected request " + path);
      });
      const { view } = mountWith(makeCatalog(), createSession(), { api, mountOptions: { autoRefreshMs: 1000 } });
      await settle();
      expect(catalogCalls).toBe(1);
      expect(doc.addEventListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));

      await vi.advanceTimersByTimeAsync(3000);
      expect(catalogCalls).toBe(1);

      doc.hidden = false;
      await vi.advanceTimersByTimeAsync(1000);
      expect(catalogCalls).toBe(2);

      view.destroy();
      expect(doc.removeEventListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
      await vi.advanceTimersByTimeAsync(5000);
      expect(catalogCalls).toBe(2);
    } finally {
      if (previousDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = previousDocument;
    }
  });
});

describe("radio view left directory tree", () => {
  it("renders a two-level content category tree with counts, hidden empty nodes and music styles", async () => {
    const { root, view } = mountWith(makeDirectoryCatalog(), createSession());
    await settle();

    // The old category card grid is gone; categories only live in the sidebar tree.
    expect(findAll(root, node => (node.className || "").includes("radio-category-card"))).toHaveLength(0);
    expect(findAll(root, node => (node.className || "").includes("radio-categories"))).toHaveLength(0);
    expect(byAttr(root, "data-radio-group", "categories")).toHaveLength(1);

    const topButtons = byAttr(root, "data-radio-category").filter(button => !button.getAttribute("data-radio-subcategory"));
    expect(topButtons.map(button => button.getAttribute("data-radio-category"))).toEqual([
      "音乐", "新闻", "评论", "谈话", "体育", "资讯",
    ]);
    const musicParent = topButtons[0];
    expect(musicParent.textContent).toContain("6");
    expect(topButtons[1].textContent).toContain("2");
    // Empty categories/styles are hidden.
    expect(topButtons.some(button => button.getAttribute("data-radio-category") === "精选")).toBe(false);

    const toggle = byAttr(root, "data-radio-branch-toggle", "category:音乐")[0];
    const sublist = byAttr(root, "data-radio-branch", "category:音乐")[0];
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(sublist.hidden).toBe(true);

    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(sublist.hidden).toBe(false);
    const styles = byAttr(root, "data-radio-subcategory").filter(button => button.getAttribute("data-radio-category") === "音乐");
    expect(styles.map(button => button.getAttribute("data-radio-subcategory"))).toEqual([
      "流行", "经典", "爵士", "电子", "舞曲", "90年代", "华语",
    ]);
    expect(styles[0].textContent).toContain("3");
    expect(styles.some(button => button.getAttribute("data-radio-subcategory") === "精选")).toBe(false);

    styles[0].click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual([
      "rst_music", "rst_hebei", "rst_bridge",
    ]);
    expect(styles[0].getAttribute("aria-current")).toBe("true");
    expect(musicParent.classList.contains("is-ancestor")).toBe(true);
    expect(musicParent.getAttribute("aria-current")).toBeNull();
    const nodeChip = byAttr(root, "data-radio-filter-chip", "node")[0];
    expect(nodeChip.textContent).toContain("内容分类：音乐 › 流行");

    // 体育精选台 carries 精选 but is not music: it stays under 体育 only.
    byAction(root, "clear-filters")!.click();
    const sports = byAttr(root, "data-radio-category", "体育")[0];
    sports.click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_curated"]);
    expect(byAttr(root, "data-radio-category", "体育")[0].getAttribute("aria-current")).toBe("true");
    view.destroy();
  });

  it("builds the region tree from station.region and filters domestic/overseas nodes", async () => {
    const { root, view } = mountWith(makeDirectoryCatalog(), createSession());
    await settle();

    const regionsGroup = byAttr(root, "data-radio-group", "regions")[0];
    expect(regionsGroup.textContent).toContain("国内");
    expect(regionsGroup.textContent).toContain("海外");
    const domesticToggle = byAttr(root, "data-radio-branch-toggle", "region:domestic")[0];
    const domesticSublist = byAttr(root, "data-radio-branch", "region:domestic")[0];
    expect(domesticToggle.getAttribute("aria-expanded")).toBe("false");
    expect(domesticSublist.hidden).toBe(true);

    domesticToggle.click();
    expect(domesticToggle.getAttribute("aria-expanded")).toBe("true");
    expect(domesticSublist.hidden).toBe(false);
    const domesticKeys = byAttr(root, "data-radio-region-key")
      .filter(button => button.getAttribute("data-radio-region-group") === "domestic")
      .map(button => button.getAttribute("data-radio-region-key"));
    expect(domesticKeys).toEqual(expect.arrayContaining(["上海", "河北", "全国/其他", "香港", "台湾", "北京"]));

    // station.region (河北) is merged into region options/regionKeys and filters for real.
    byAttr(root, "data-radio-region-key", "河北")[0].click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_hebei"]);
    expect(byAttr(root, "data-radio-region-key", "河北")[0].getAttribute("aria-current")).toBe("true");
    expect(byAttr(root, "data-radio-filter-chip", "node")[0].textContent).toContain("地区：国内 › 河北");

    const domesticParent = byAttr(root, "data-radio-region-group", "domestic")
      .find(button => !button.getAttribute("data-radio-region-key"))!;
    domesticParent.click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual([
      "rst_cn", "rst_music", "rst_hebei", "rst_bridge", "rst_curated", "rst_taipei",
    ]);
    expect(domesticParent.getAttribute("aria-current")).toBe("true");

    const globalToggle = byAttr(root, "data-radio-branch-toggle", "region:global")[0];
    const globalParent = byAttr(root, "data-radio-region-group", "global")
      .find(button => !button.getAttribute("data-radio-region-key"))!;
    globalParent.click();
    expect(globalToggle.getAttribute("aria-expanded")).toBe("true");
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual([
      "rst_jazz", "rst_talk", "rst_dance",
    ]);
    const globalKeys = byAttr(root, "data-radio-region-key")
      .filter(button => button.getAttribute("data-radio-region-group") === "global")
      .map(button => button.getAttribute("data-radio-region-key"));
    expect(globalKeys).toEqual(expect.arrayContaining(["美国", "日本", "法国"]));

    byAttr(root, "data-radio-region-key", "法国")[0].click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_dance"]);
    expect(byAttr(root, "data-radio-region-key", "法国")[0].getAttribute("aria-current")).toBe("true");
    globalParent.click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual([
      "rst_jazz", "rst_talk", "rst_dance",
    ]);
    view.destroy();
  });

  it("shows removable active-filter breadcrumbs and a clear action", async () => {
    const { root, view } = mountWith(makeDirectoryCatalog(), createSession());
    await settle();
    expect(byAttr(root, "data-radio-filter-chip")).toHaveLength(0);
    expect(byAction(root, "clear-filters")).toBeFalsy();

    const music = byAttr(root, "data-radio-category", "音乐").find(button => !button.getAttribute("data-radio-subcategory"))!;
    music.click();
    const style = byAttr(root, "data-radio-subcategory", "流行")[0];
    expect(style.parentNode?.hidden).toBe(false);
    style.click();
    const languageSelect = byAttr(root, "aria-label", "按语言筛选")[0] as any;
    languageSelect.value = "英语";
    fire(languageSelect, "change");

    let chips = byAttr(root, "data-radio-filter-chip");
    expect(chips.map(chip => chip.getAttribute("data-radio-filter-chip"))).toEqual(["node", "language"]);
    expect(chips[0].textContent).toContain("内容分类：音乐 › 流行");
    expect(chips[1].textContent).toContain("语言：英语");
    expect(byAction(root, "clear-filters")).toBeTruthy();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_bridge"]);

    chips[1].click();
    chips = byAttr(root, "data-radio-filter-chip");
    expect(chips.map(chip => chip.getAttribute("data-radio-filter-chip"))).toEqual(["node"]);
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_music", "rst_hebei", "rst_bridge"]);

    chips[0].click();
    expect(byAttr(root, "data-radio-filter-chip")).toHaveLength(0);
    expect(byAction(root, "clear-filters")).toBeFalsy();
    expect(byAttr(root, "data-radio-scope", "recommended")[0].getAttribute("aria-current")).toBe("true");
    expect(localCards(root)).toHaveLength(9);

    await typeQuery(root, "河北");
    const searchChips = byAttr(root, "data-radio-filter-chip");
    expect(searchChips.map(chip => chip.getAttribute("data-radio-filter-chip"))).toEqual(["query"]);
    expect(searchChips[0].textContent).toContain("搜索：河北");
    searchChips[0].click();
    expect((byAttr(root, "aria-label", "搜索电台")[0] as any).value).toBe("");
    expect(localCards(root)).toHaveLength(9);
    view.destroy();
  });

  it("maps legacy v1 region codes and Chinese region names onto the right tree nodes", async () => {
    const { root, view } = mountWith(makeDirectoryCatalog(), createSession());
    await settle();
    const legacy = (region: string) => ({
      v: 1, scope: "recommended", query: "", region, language: "", category: "", city: "",
    });
    const domesticParent = () => byAttr(root, "data-radio-region-group", "domestic")
      .find(button => !button.getAttribute("data-radio-region-key"))!;

    await view.restore(legacy("CN"));
    await settle();
    expect(domesticParent().getAttribute("aria-current")).toBe("true");
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual([
      "rst_cn", "rst_music", "rst_hebei", "rst_bridge", "rst_curated", "rst_taipei",
    ]);

    await view.restore(legacy("中国香港"));
    await settle();
    expect(byAttr(root, "data-radio-region-key", "香港")[0].getAttribute("aria-current")).toBe("true");
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_bridge"]);

    await view.restore(legacy("中国台湾"));
    await settle();
    expect(byAttr(root, "data-radio-region-key", "台湾")[0].getAttribute("aria-current")).toBe("true");
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_taipei"]);

    await view.restore(legacy("US"));
    await settle();
    expect(byAttr(root, "data-radio-region-key", "美国")[0].getAttribute("aria-current")).toBe("true");
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_jazz"]);
    view.destroy();
  });

  it("re-runs online search with the resolved region code after the catalog finishes loading", async () => {
    vi.useFakeTimers();
    let releaseCatalog!: (value: unknown) => void;
    const api = vi.fn((path: string) => {
      const { path: pathname } = requestInfo(path);
      if (pathname === "/api/radio/catalog") return new Promise(resolve => { releaseCatalog = resolve; });
      if (pathname === "/api/radio/facets") return Promise.resolve(makeFacets());
      if (pathname === "/api/radio/search") return Promise.resolve(makeSearchResponse([makeOnlineStation()]));
      throw new Error("unexpected request " + path);
    });
    const root = new FakeNode("main");
    const view = mountRadio(root as any, fakeH as any, api as any, createSession() as any, {
      initial: { v: 1, scope: "recommended", query: "", region: "US", language: "", category: "", city: "" },
    });
    await settle();
    await vi.advanceTimersByTimeAsync(400);
    expect(searchCalls(api)).toHaveLength(0);

    releaseCatalog(makeCatalog());
    await settle();
    await vi.advanceTimersByTimeAsync(350);
    await settle();
    const calls = searchCalls(api);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const last = calls[calls.length - 1];
    expect(last.params.get("countryCode")).toBe("US");
    expect(last.params.get("genre")).toBe("");
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_jazz"]);
    expect(byAttr(root, "data-radio-region-key", "美国")[0].getAttribute("aria-current")).toBe("true");
    view.destroy();
  });

  it("places stations without any geographic fields under 国内 → 全国/其他", async () => {
    const { root, view } = mountWith({
      stations: [{
        id: "rst_nogeo", type: "radio", title: "无地区电台", genres: ["音乐"],
        languages: ["普通话"],
        streams: [{ id: "s_nogeo", codec: "mp3", bitrateKbps: 128, protocol: "progressive", hls: false }],
      }],
    }, createSession());
    await settle();
    const domesticParent = byAttr(root, "data-radio-region-group", "domestic")
      .find(button => !button.getAttribute("data-radio-region-key"))!;
    expect(domesticParent).toBeTruthy();
    expect(domesticParent.textContent).toContain("1");
    expect(byAttr(root, "data-radio-region-key", "全国/其他")).toHaveLength(1);
    domesticParent.click();
    expect(localCards(root).map(card => card.getAttribute("data-radio-id"))).toEqual(["rst_nogeo"]);
    view.destroy();
  });

  it("exposes an accessible directory drawer and keyboard-operable tree controls", async () => {
    const { root, view } = mountWith(makeDirectoryCatalog(), createSession());
    await settle();

    const drawerToggle = byAction(root, "toggle-directory")!;
    expect(drawerToggle.tagName).toBe("BUTTON");
    expect(drawerToggle.getAttribute("aria-expanded")).toBe("false");
    expect(drawerToggle.getAttribute("aria-controls")).toBe("radio-directory-panel");
    const sidebar = byAttr(root, "id", "radio-directory-panel")[0];
    expect(sidebar.classList.contains("is-open")).toBe(false);

    drawerToggle.click();
    expect(drawerToggle.getAttribute("aria-expanded")).toBe("true");
    expect(sidebar.classList.contains("is-open")).toBe(true);
    expect(drawerToggle.textContent).toContain("目录：推荐");
    // Opening moves focus into the drawer so forward Tab traverses the tree.
    const recommended = byAttr(root, "data-radio-scope", "recommended")[0];
    expect(recommended.focused).toBe(true);

    const music = byAttr(root, "data-radio-category", "音乐").find(button => !button.getAttribute("data-radio-subcategory"))!;
    music.click();
    expect(drawerToggle.getAttribute("aria-expanded")).toBe("false");
    expect(sidebar.classList.contains("is-open")).toBe(false);
    expect(music.getAttribute("aria-current")).toBe("true");
    expect(drawerToggle.textContent).toContain("目录：音乐");
    // Selecting a node closes the drawer and restores focus to the toggle.
    expect(drawerToggle.focused).toBe(true);

    drawerToggle.click();
    expect(sidebar.classList.contains("is-open")).toBe(true);
    expect(music.focused).toBe(true);
    fire(music, "keydown", { key: "Escape" });
    expect(drawerToggle.getAttribute("aria-expanded")).toBe("false");
    expect(sidebar.classList.contains("is-open")).toBe(false);
    expect(drawerToggle.focused).toBe(true);

    for (const node of [...byAttr(root, "data-radio-scope"), ...byAttr(root, "data-radio-branch-toggle")]) {
      expect(node.tagName).toBe("BUTTON");
      expect(node.disabled).toBe(false);
    }
    const musicToggle = byAttr(root, "data-radio-branch-toggle", "category:音乐")[0];
    expect(musicToggle.getAttribute("aria-expanded")).toBe("true");
    musicToggle.click();
    expect(musicToggle.getAttribute("aria-expanded")).toBe("false");
    expect(byAttr(root, "data-radio-branch", "category:音乐")[0].hidden).toBe(true);
    view.destroy();
  });
});
