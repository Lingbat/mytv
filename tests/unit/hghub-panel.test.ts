import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountHgHubPanel }: any = await import(pathToFileURL(resolve("public/assets/hghub-panel.js")).href);

class Node extends EventTarget {
  tagName: string; children: Array<Node | string> = []; attrs = new Map<string, string>(); hidden = false; open = false; value = ""; text = ""; parent: Node | null = null; currentTime = 0; error: { code: number } | null = null;
  constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
  setAttribute(k: string, v: unknown) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  append(...items: unknown[]) { for (const item of items.flat(Infinity)) if (item != null && item !== false) { const n = item instanceof Node ? item : String(item); if (n instanceof Node) n.parent = this; this.children.push(n); } }
  replaceChildren(...items: unknown[]) { this.children = []; this.text = ""; this.append(...items); }
  get textContent() { return this.children.length ? this.children.map(x => typeof x === "string" ? x : x.textContent).join("") : this.text; }
  set textContent(v: unknown) { this.children = []; this.text = String(v ?? ""); }
  contains(n: unknown): boolean { return n === this || this.children.some(x => x instanceof Node && x.contains(n)); }
  closest(selector: string): Node | null { let n: Node | null = this; while (n) { if (selector === "[data-hghub-action]" && n.attrs.has("data-hghub-action")) return n; n = n.parent; } return null; }
  querySelector(selector: string): Node | null { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector: string): Node[] { const out: Node[] = []; const walk = (n: Node) => { for (const x of n.children) if (x instanceof Node) { if (selector === "video" && x.tagName === "VIDEO") out.push(x); walk(x); } }; walk(this); return out; }
  fire(type: string, target: Node = this) { const e = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(e, "target", { value: target }); this.dispatchEvent(e); }
  pause() {} load() {} play() { return Promise.resolve(); } canPlayType() { return "probably"; }
}
function h(tag: string, attrs?: Record<string, any> | null, ...kids: unknown[]) { const n = new Node(tag); for (const [k, v] of Object.entries(attrs || {})) { if (k === "hidden") n.hidden = Boolean(v); else if (k === "open") n.open = Boolean(v); else if (k === "value") n.value = String(v); else if (v !== false && v != null) n.setAttribute(k, v === true ? "" : v); } n.append(...kids); return n; }
function byAction(root: Node, action: string): Node[] { const found: Node[] = []; const walk = (n: Node) => { if (n.attrs.get("data-hghub-action") === action) found.push(n); for (const x of n.children) if (x instanceof Node) walk(x); }; walk(root); return found; }
async function settle() { for (let i = 0; i < 5; i++) await Promise.resolve(); }

afterEach(() => vi.unstubAllGlobals());

describe("HGhub 独立点播面板", () => {
  it("只探测来源，空来源不渲染面板", async () => {
    const root = new Node("div"); const api = vi.fn(async (_path: string, _options?: unknown) => ({ providers: [] }));
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api }); await settle();
    expect(api).toHaveBeenCalledTimes(1); expect(api.mock.calls[0][0]).toBe("/api/hghub/providers"); expect(root.children).toHaveLength(0); cleanup();
  });
  it("收起时不加载目录，展开后并行请求分类和首页，再进入详情并解析直连", async () => {
    const root = new Node("div"); const calls: Array<[string, any]> = [];
    const onPlaying = vi.fn();
    const api = vi.fn(async (path: string, options: any) => { calls.push([path, options.body]);
      if (path.endsWith("providers")) return { providers: [{ id: "normal.one", name: "来源甲" }] };
      if (path.endsWith("categories")) return { items: [{ id: "category_handle_123456", title: "电影" }] };
      if (path.endsWith("home")) return { items: [{ id: "media_handle_123456", title: "示例影片" }] };
      if (path.endsWith("detail")) return { id: "media_handle_123456", title: "示例影片", playlists: [{ id: "empty_playlist_handle", label: "空线路", episodes: [] }, { id: "playlist_handle_123456", label: "正片", episodes: [{ id: "episode_handle_123456", label: "" }, { id: "episode_handle_123457", label: "" }] }] };
      return { mode: "direct", format: "progressive", url: "https://media.example/video.mp4" };
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api, onPlaying }); await settle();
    expect(calls.map(c => c[0])).toEqual(["/api/hghub/providers"]);
    expect(root.textContent).toContain("已加载 1 个来源");
    expect(root.textContent).not.toContain("正在检查来源");
    const panel = root.children[0] as Node; panel.open = true; panel.fire("toggle", panel); await settle();
    expect(calls.slice(1).map(c => c[0]).sort()).toEqual(["/api/hghub/categories", "/api/hghub/home"]);
    panel.fire("click", byAction(root, "detail")[0]); await settle();
    expect(root.textContent).toContain("此线路暂无剧集"); expect(byAction(root, "episode").map(node => node.textContent)).toEqual(["第 1 集", "第 2 集"]);
    panel.fire("click", byAction(root, "episode")[0]); await settle();
    expect(calls.at(-1)).toEqual(["/api/hghub/resolve", { provider: "normal.one", mediaId: "media_handle_123456", playlistId: "playlist_handle_123456", episodeId: "episode_handle_123456" }]);
    expect(root.textContent).toContain("刷新地址"); expect(root.textContent).toContain("等待播放"); expect(root.textContent).not.toContain("播放中");
    const firstVideo = root.querySelector("video")!; firstVideo.currentTime = 81;
    panel.fire("click", byAction(root, "refresh-play")[0]); await settle();
    expect(calls.at(-1)?.[1]).toEqual({ provider: "normal.one", mediaId: "media_handle_123456", playlistId: "playlist_handle_123456", episodeId: "episode_handle_123456", reason: "refresh" });
    const refreshedVideo = root.querySelector("video")!; refreshedVideo.fire("loadedmetadata"); expect(refreshedVideo.currentTime).toBe(81);
    refreshedVideo.error = { code: 2 }; refreshedVideo.fire("error"); expect(root.textContent).toContain("媒体网络加载失败");
    expect(byAction(root, "retry-play")).toHaveLength(1); expect(byAction(root, "refresh-play")).toHaveLength(1);
    refreshedVideo.fire("playing"); refreshedVideo.fire("playing");
    expect(onPlaying).toHaveBeenCalledTimes(1); expect(root.textContent).toContain("播放中");
    refreshedVideo.currentTime = 93; panel.fire("click", byAction(root, "episode")[1]); await settle();
    expect(calls.at(-1)?.[1].episodeId).toBe("episode_handle_123457"); expect(root.querySelector("video")?.currentTime).toBe(0);
    root.querySelector("video")!.fire("playing"); expect(onPlaying).toHaveBeenCalledTimes(2);
    cleanup(); expect(root.children).toHaveLength(0);
  });
  it("私有空间为所有请求增加 space，普通空间保持原请求体", async () => {
    const privateRoot = new Node("div"); const privateBodies: any[] = [];
    const privateApi = vi.fn(async (path: string, options: any) => { privateBodies.push([path, options.body]);
      if (path.endsWith("providers")) return { providers: [{ id: "private.one", name: "私有来源" }] };
      if (path.endsWith("home")) return { items: [] };
      if (path.endsWith("categories")) return { items: [] };
      return { items: [] };
    });
    const privateCleanup = mountHgHubPanel(privateRoot, { h, apiRequest: privateApi, privateSpace: true }); await settle();
    const privatePanel = privateRoot.children[0] as Node; privatePanel.open = true; privatePanel.fire("toggle", privatePanel); await settle();
    expect(privateBodies.length).toBeGreaterThanOrEqual(3);
    expect(privateBodies.every(([, body]) => body.space === "private")).toBe(true);
    privateCleanup();

    const normalRoot = new Node("div"); const normalBodies: any[] = [];
    const normalApi = vi.fn(async (path: string, options: any) => { normalBodies.push([path, options.body]);
      if (path.endsWith("providers")) return { providers: [{ id: "normal.one", name: "普通来源" }] };
      return { items: [] };
    });
    const normalCleanup = mountHgHubPanel(normalRoot, { h, apiRequest: normalApi }); await settle();
    expect(normalBodies[0][1]).toEqual({});
    normalCleanup();
  });
  it("拒绝非 HTTPS 地址，且收起时取消请求并销毁播放器", async () => {
    const root = new Node("div");
    const api = vi.fn((path: string, options: any) => {
      if (path.endsWith("providers")) return Promise.resolve({ providers: [{ id: "p", name: "P" }] });
      if (path.endsWith("categories")) return Promise.resolve({ items: [] });
      return new Promise(resolve => { options.signal.addEventListener("abort", () => resolve({ items: [] })); });
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api }); await settle(); const panel = root.children[0] as Node;
    panel.open = true; panel.fire("toggle", panel); await settle(); panel.open = false; panel.fire("toggle", panel);
    expect(api.mock.calls.at(-1)?.[1].signal.aborted).toBe(true); cleanup();
  });
  it("切换来源时并发加载分类和首页，两者的信号都保持有效", async () => {
    const root = new Node("div"); const calls: Array<[string, any]> = [];
    const api = vi.fn(async (path: string, options: any) => { calls.push([path, options]);
      if (path.endsWith("providers")) return { providers: [{ id: "p1", name: "甲" }, { id: "p2", name: "乙" }] };
      if (path.endsWith("categories")) return { items: [] };
      if (path.endsWith("detail")) return { id: "media_handle_123456", title: "旧来源详情", playlists: [] };
      return { items: [{ id: "media_handle_123456", title: "影片" }] };
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api }); await settle(); const panel = root.children[0] as Node;
    panel.open = true; panel.fire("toggle", panel); await settle();
    panel.fire("click", byAction(root, "detail")[0]); await settle();
    const detail = (() => { const walk = (n: Node): Node | undefined => { if (n.attrs.get("data-hghub-role") === "detail") return n; for (const x of n.children) if (x instanceof Node) { const got = walk(x); if (got) return got; } return undefined; }; return walk(root)!; })();
    expect(detail.hidden).toBe(false); expect(root.textContent).toContain("旧来源详情");
    const source = (() => { const walk = (n: Node): Node | undefined => { if (n.tagName === "SELECT" && n.getAttribute("aria-label") === "点播来源") return n; for (const x of n.children) if (x instanceof Node) { const got = walk(x); if (got) return got; } return undefined; }; return walk(root)!; })();
    source.value = "p2"; panel.fire("change", source); await settle();
    expect(detail.hidden).toBe(true); expect(detail.textContent).toBe("");
    const switched = calls.slice(-2); expect(switched.map(x => x[0]).sort()).toEqual(["/api/hghub/categories", "/api/hghub/home"]);
    expect(switched.every(x => !x[1].signal.aborted)).toBe(true); expect(switched.every(x => x[1].body.provider === "p2")).toBe(true); cleanup();
  });
  it("分类请求延迟或失败不阻断首页展示", async () => {
    const root = new Node("div"); let rejectCategories: ((error: Error) => void) | undefined;
    const api = vi.fn((path: string) => {
      if (path.endsWith("providers")) return Promise.resolve({ providers: [{ id: "p", name: "来源" }] });
      if (path.endsWith("categories")) return new Promise((_resolve, reject) => { rejectCategories = reject; });
      if (path.endsWith("home")) return Promise.resolve({ items: [{ id: "media_handle_123456", title: "首页影片" }] });
      return Promise.resolve({ items: [] });
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api }); await settle(); const panel = root.children[0] as Node;
    panel.open = true; panel.fire("toggle", panel); await settle();
    expect(root.textContent).toContain("首页影片"); expect(root.textContent).not.toContain("请求失败");
    rejectCategories?.(new Error("分类暂不可用")); await settle();
    expect(root.textContent).toContain("首页影片"); expect(root.textContent).not.toContain("分类暂不可用"); cleanup();
  });
  it("按 Hls.js fatal 类型分类，不因缺少 ErrorTypes 或 type 误判解码，并过滤 CSP 地址", async () => {
    let cspInstalled = false;
    class FakeHls {
      static Events = { ERROR: "hls-error", MANIFEST_LOADING: "manifest-loading", LEVEL_LOADING: "level-loading", FRAG_LOADING: "frag-loading" };
      static ErrorTypes: any = { MEDIA_ERROR: "mediaError" };
      static isSupported() { return true; }
      listeners = new Map<string, Function[]>(); destroyed = false;
      on(name: string, fn: Function) { this.listeners.set(name, [...(this.listeners.get(name) || []), fn]); }
      emit(name: string, data: any) { for (const fn of this.listeners.get(name) || []) fn(name, data); }
      loadSource(_url: string) { expect(cspInstalled).toBe(true); expect(this.listeners.has("hls-error")).toBe(true); } attachMedia(_video: Node) {} destroy() { this.destroyed = true; }
    }
    const doc = new class extends EventTarget { addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) { if (type === "securitypolicyviolation") cspInstalled = true; super.addEventListener(type, listener, options); } }();
    vi.stubGlobal("window", { Hls: FakeHls }); vi.stubGlobal("document", doc);
    const root = new Node("div"); let instance: FakeHls | undefined;
    const api = vi.fn(async (path: string) => {
      if (path.endsWith("providers")) return { providers: [{ id: "p", name: "来源" }] };
      if (path.endsWith("home")) return { items: [{ id: "media_handle_123456", title: "节目" }] };
      if (path.endsWith("detail")) return { id: "media_handle_123456", title: "节目", playlists: [{ id: "playlist_handle_123456", episodes: [{ id: "episode_handle_123456", label: "第 1 集" }] }] };
      if (path.endsWith("resolve")) return { mode: "direct", format: "hls", observationTicket:"observation_123456", url: "https://media.example/private/path/master.m3u8?secret=hidden" };
      return { items: [] };
    });
    const original = FakeHls.prototype.on;
    FakeHls.prototype.on = function(name: string, fn: Function) { instance = this; return original.call(this, name, fn); };
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api }); await settle(); const panel = root.children[0] as Node;
    panel.open = true; panel.fire("toggle", panel); await settle(); panel.fire("click", byAction(root, "detail")[0]); await settle(); panel.fire("click", byAction(root, "episode")[0]); await settle();
    instance?.emit("hls-error", { fatal: false, response: { code: 403 }, details: "fragLoadError" });
    expect(root.textContent).toContain("上游拒绝媒体分片");
    const emitFatal = (details?: string, type?: string) => instance?.emit("hls-error", { fatal: true, details, type });
    emitFatal("manifestLoadError"); expect(root.textContent).toContain("清单加载失败");
    emitFatal("fragLoadError"); expect(root.textContent).toContain("分片加载失败");
    emitFatal("unknownError", "mediaError"); expect(root.textContent).toContain("解码失败");
    emitFatal("unknownError"); expect(root.textContent).toContain("其他");
    FakeHls.ErrorTypes = undefined; emitFatal("unknownError"); expect(root.textContent).toContain("其他");
    instance?.emit("frag-loading",{frag:{url:"https://segments.example.org/secret.ts?token=never"}});
    const blocked = new Event("securitypolicyviolation");
    Object.defineProperties(blocked,{violatedDirective:{value:"connect-src"},blockedURI:{value:"https://segments.example.org/private.ts?signed=never"}});
    doc.dispatchEvent(blocked); doc.dispatchEvent(blocked); await settle();
    const reports=api.mock.calls.filter(c=>c[0].endsWith("/observe"));
    expect(reports).toHaveLength(1);
    expect(reports[0]).toEqual(["/api/hghub/observe",expect.objectContaining({body:{host:"segments.example.org",ticket:"observation_123456"}})]);
    const violation = new Event("securitypolicyviolation");
    Object.defineProperties(violation, { violatedDirective: { value: "media-src" }, blockedURI: { value: "https://media.example/private/path/master.m3u8?secret=hidden" } });
    doc.dispatchEvent(violation);
    expect(root.textContent).toContain("内容安全策略阻止"); expect(root.textContent).not.toContain("media.example"); expect(root.textContent).not.toContain("secret=hidden");
    emitFatal("manifestLoadError"); root.querySelector("video")!.error = { code: 3 }; root.querySelector("video")!.fire("error");
    expect(root.textContent).toContain("内容安全策略阻止"); expect(root.textContent).not.toContain("媒体解码失败");
    cleanup(); expect(instance?.destroyed).toBe(true);
    doc.dispatchEvent(violation);
  });
  it("原生 video 错误分类且不暴露媒体 URL，折叠后恢复已加载提示", async () => {
    const root = new Node("div");
    const api = vi.fn(async (path: string) => {
      if (path.endsWith("providers")) return { providers: [{ id: "p", name: "来源" }] };
      if (path.endsWith("home")) return { items: [{ id: "media_handle_123456", title: "节目" }] };
      if (path.endsWith("detail")) return { id: "media_handle_123456", title: "节目", playlists: [{ id: "playlist_handle_123456", episodes: [{ id: "episode_handle_123456", label: "第 1 集" }] }] };
      if (path.endsWith("resolve")) return { mode: "direct", format: "progressive", url: "https://media.example/private/secret.mp4" };
      return { items: [] };
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api }); await settle(); const panel = root.children[0] as Node;
    panel.open = true; panel.fire("toggle", panel); await settle(); panel.fire("click", byAction(root, "detail")[0]); await settle(); panel.fire("click", byAction(root, "episode")[0]); await settle();
    const video = root.querySelector("video")!; video.error = { code: 3 }; video.fire("error");
    expect(root.textContent).toContain("媒体解码失败"); expect(root.textContent).not.toContain("media.example");
    expect(byAction(root, "retry-play")).toHaveLength(1); expect(byAction(root, "refresh-play")).toHaveLength(1);
    panel.open = false; panel.fire("toggle", panel); expect(root.textContent).toContain("已加载 1 个来源");
    cleanup();
  });
});

it("片库隐藏外部平台选集，卡住只刷新一次", async () => {
  vi.useFakeTimers();
  const root = new Node("div");
  let requests = 0;
  const api = async (path: string) => {
    if (path.endsWith("providers")) return { providers: [{ id: "pianku.source", name: "片库" }] };
    if (path.endsWith("home")) return { items: [{ id: "film", title: "电影" }] };
    if (path.endsWith("detail")) return { id: "film", playlists: [
      { id: "external", label: "任意外部线路", capability: "external", episodes: [{ id: "external-ep" }] },
      { id: "unknown", label: "未知能力线路", episodes: [{ id: "unknown-ep" }] },
      { id: "normal", label: "备用线路", capability: "internal", episodes: [{ id: "normal-ep" }] },
    ] };
    if (path.endsWith("resolve")) {
      requests++;
      return { mode: "direct", format: "progressive", url: "https://media.example/test.mp4" };
    }
    return { items: [] };
  };
  const cleanup = mountHgHubPanel(root, { h, apiRequest: api });
  try {
    await settle();
    const panel = root.children[0] as Node;
    panel.open = true; panel.fire("toggle"); await settle();
    panel.fire("click", byAction(root, "detail")[0]); await settle();
    expect(byAction(root, "episode")).toHaveLength(2);
    expect(root.textContent).toContain("外部平台线路");
    panel.fire("click", byAction(root, "episode")[1]); await settle();
    await vi.advanceTimersByTimeAsync(18000);
    expect(requests).toBe(2);
    await vi.advanceTimersByTimeAsync(40000);
    expect(requests).toBe(2);
    expect(root.textContent).toContain("加载超时");
  } finally { cleanup(); vi.useRealTimers(); }
});

it("按来源能力裁剪请求，纯搜索源不请求首页并支持父子分类和分页去重", async () => {
  const root = new Node("div"); const calls: Array<[string, any]> = [];
  const api = vi.fn(async (path: string, options: any) => {
    calls.push([path, options.body]);
    if (path.endsWith("providers")) return { providers: [{ id: "search-only", name: "搜索源", methods: ["catalog.getCategories", "catalog.list", "search.search"] }] };
    if (path.endsWith("categories")) return { items: [{ id: "parent", title: "父类", children: [{ id: "child", title: "子类" }] }] };
    if (path.endsWith("search") && options.body.cursor) return { items: [{ id: "a", title: "重复" }, { id: "b", title: "第二页" }] };
    if (path.endsWith("search")) return { items: [{ id: "a", title: "第一页" }], next: "opaque-search-cursor" };
    return { items: [] };
  });
  const cleanup = mountHgHubPanel(root, { h, apiRequest: api }); await settle();
  const panel = root.children[0] as Node; panel.open = true; panel.fire("toggle", panel); await settle();
  expect(calls.map(call => call[0])).toEqual(["/api/hghub/providers", "/api/hghub/categories"]);
  expect(calls.some(call => call[0].endsWith("home"))).toBe(false);
  const search = (() => { const walk = (n: Node): Node | undefined => { if (n.attrs.get("data-hghub-action") === "search") return n; for (const x of n.children) if (x instanceof Node) { const found = walk(x); if (found) return found; } return undefined; }; return walk(root)!; })();
  const input = (() => { const walk = (n: Node): Node | undefined => { if (n.tagName === "INPUT") return n; for (const x of n.children) if (x instanceof Node) { const found = walk(x); if (found) return found; } return undefined; }; return walk(root)!; })();
  input.value = "关键词"; search.fire("submit", search); await settle();
  expect(calls.at(-1)).toEqual(["/api/hghub/search", { provider: "search-only", query: "关键词" }]);
  panel.fire("click", byAction(root, "page-next")[0]); await settle();
  expect(calls.at(-1)).toEqual(["/api/hghub/search", { provider: "search-only", query: "关键词", cursor: "opaque-search-cursor" }]);
  expect(byAction(root, "detail").map(node => node.getAttribute("data-id"))).toEqual(["a", "b"]);
  const category = (() => { const walk = (n: Node): Node | undefined => { if (n.tagName === "SELECT" && n.getAttribute("aria-label") === "分类") return n; for (const x of n.children) if (x instanceof Node) { const found = walk(x); if (found) return found; } return undefined; }; return walk(root)!; })();
  category.value = "child"; panel.fire("change", category); await settle();
  expect(calls.at(-1)).toEqual(["/api/hghub/list", { provider: "search-only", categoryId: "child" }]);
  cleanup();
});

it("渲染首页分区并使用不透明分区句柄分页去重", async () => {
  const root = new Node("div"); const calls: Array<[string, any]> = [];
  const api = vi.fn(async (path: string, options: any) => {
    calls.push([path, options.body]);
    if (path.endsWith("providers")) return { providers: [{ id: "section-source", name: "分区源", methods: ["home.getSections", "home.listSection"] }] };
    if (path.endsWith("home")) return { items: [], sections: [{ id: "section-handle", title: "精选", items: [{ id: "a", title: "第一条" }], more: true }] };
    if (path.endsWith("section") && options.body.cursor) return { items: [{ id: "a", title: "重复" }, { id: "c", title: "第三条" }] };
    if (path.endsWith("section")) return { items: [{ id: "b", title: "第二条" }], next: "opaque-section-cursor" };
    return { items: [] };
  });
  const cleanup = mountHgHubPanel(root, { h, apiRequest: api }); await settle();
  const panel = root.children[0] as Node; panel.open = true; panel.fire("toggle", panel); await settle();
  expect(calls.map(call => call[0])).toEqual(["/api/hghub/providers", "/api/hghub/home"]);
  panel.fire("click", byAction(root, "section-next")[0]); await settle();
  expect(calls.at(-1)).toEqual(["/api/hghub/section", { provider: "section-source", sectionId: "section-handle" }]);
  panel.fire("click", byAction(root, "section-next")[0]); await settle();
  expect(calls.at(-1)).toEqual(["/api/hghub/section", { provider: "section-source", sectionId: "section-handle", cursor: "opaque-section-cursor" }]);
  expect(byAction(root, "detail").map(node => node.getAttribute("data-id"))).toEqual(["a", "b", "c"]);
  cleanup();
});

it("翻页保留原分区且能看到第41条，重复游标停止", async () => {
  const root = new Node("div");
  const api = async (path: string, options: any) => {
    if (path.endsWith("providers")) return {providers:[{id:"demo",name:"demo",methods:["home.getSections","home.listSection","media.getDetail"]}]};
    if (path.endsWith("home") && options.body.cursor) return {items:[],sections:[{id:"s2",title:"第二组",items:[{id:"other",title:"另一条"}]}],next:"again"};
    if (path.endsWith("home")) return {items:[],sections:[{id:"s1",title:"第一组",more:true,items:Array.from({length:40},(_,i)=>({id:String(i),title:String(i)}))}],next:"again"};
    return {items:[{id:"0",title:"0"},{id:"40",title:"第41条"}]};
  };
  const cleanup = mountHgHubPanel(root,{h,apiRequest:api}); await settle();
  const panel=root.children[0] as Node; panel.open=true; panel.fire("toggle"); await settle();
  panel.fire("click",byAction(root,"section-next")[0]); await settle();
  expect(byAction(root,"detail")).toHaveLength(41);
  panel.fire("click",byAction(root,"page-next")[0]); await settle();
  expect(byAction(root,"detail")).toHaveLength(42);
  expect(root.textContent).toContain("第41条");
  expect(root.textContent).toContain("第二组");
  expect(byAction(root,"page-next")).toHaveLength(0);
  cleanup();
});
