import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountHgHubPanel }: any = await import(pathToFileURL(resolve("public/assets/hghub-panel.js")).href);
const { createHghubLibraryClient, mountHghubLibraryActions }: any = await import(pathToFileURL(resolve("public/assets/hghub-library.js")).href);

class Node extends EventTarget {
  children: Array<Node | string> = [];
  attrs = new Map<string, string>();
  hidden = false;
  disabled = false;
  open = false;
  value = "";
  text = "";
  parent: Node | null = null;
  currentTime = 0;
  error: { code: number } | null = null;
  constructor(public tagName: string) { super(); this.tagName = tagName.toUpperCase(); }
  setAttribute(key: string, value: unknown) { this.attrs.set(key, String(value)); }
  getAttribute(key: string) { return this.attrs.get(key) ?? null; }
  removeAttribute(key: string) { this.attrs.delete(key); }
  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) if (item != null && item !== false) {
      const child = item instanceof Node ? item : String(item);
      if (child instanceof Node) { child.parent?.removeChild(child); child.parent = this; }
      this.children.push(child);
    }
  }
  replaceChildren(...items: unknown[]) {
    for (const child of this.children) if (child instanceof Node) child.parent = null;
    this.children = []; this.text = ""; this.append(...items);
  }
  removeChild(child: Node) { this.children = this.children.filter(item => item !== child); child.parent = null; }
  remove() { this.parent?.removeChild(this); }
  contains(target: unknown): boolean { return target === this || this.children.some(child => child instanceof Node && child.contains(target)); }
  closest(selector: string): Node | null {
    let node: Node | null = this;
    while (node) { if (selector === "[data-hghub-action]" && node.attrs.has("data-hghub-action")) return node; node = node.parent; }
    return null;
  }
  get textContent() { return this.children.length ? this.children.map(child => child instanceof Node ? child.textContent : child).join("") : this.text; }
  set textContent(value: unknown) { this.replaceChildren(); this.text = String(value ?? ""); }
  fire(type: string, target: Node = this) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "target", { value: target });
    this.dispatchEvent(event);
  }
  pause() {}
  load() {}
  play() { return Promise.resolve(); }
  canPlayType() { return "probably"; }
}

function h(tag: string, attrs?: Record<string, any> | null, ...children: unknown[]) {
  const node = new Node(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === "hidden") node.hidden = Boolean(value);
    else if (key === "disabled") node.disabled = Boolean(value);
    else if (key === "open") node.open = Boolean(value);
    else if (key === "value") node.value = String(value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children);
  return node;
}
function all(root: Node, predicate: (node: Node) => boolean): Node[] {
  const found: Node[] = [];
  const walk = (node: Node) => { if (predicate(node)) found.push(node); for (const child of node.children) if (child instanceof Node) walk(child); };
  walk(root); return found;
}
function byAction(root: Node, action: string) { return all(root, node => node.getAttribute("data-hghub-action") === action); }
function byLibraryAction(root: Node, action: string) { return all(root, node => node.getAttribute("data-hghub-library-action") === action); }
function role(root: Node, name: string) { return all(root, node => node.getAttribute("data-hghub-role") === name)[0]; }
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }
function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>(resolve => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}
const LIBRARY_KEY = "c".repeat(64);
function savedRow(tracking: boolean) {
  return { key: LIBRARY_KEY, provider: "source-a", title: "影片 A", tracking, updatedAt: 1_800_000_000_000, available: true, episodeCount: 2 };
}

afterEach(() => vi.unstubAllGlobals());

describe("HGhub 0.12.2 catalog cards and detail", () => {
  it("shows one source badge, poster fallback and safe detail metadata with favorite and tracking actions", async () => {
    const root = new Node("div");
    const bodies: any[] = [];
    const api = vi.fn(async (path: string, options: any) => {
      const body = options?.body || {};
      bodies.push([path, body]);
      if (path.endsWith("providers")) return { providers: [
        { id: "source-a", name: "来源甲" }, { id: "source-b", name: "来源乙" },
      ] };
      if (path.endsWith("home")) return { items: [{ id: body.provider === "source-b" ? "media-b" : "media-a", title: body.provider === "source-b" ? "影片 B" : "影片 A", year: "2024", subtitle: "已完结" }] };
      if (path.endsWith("detail")) return {
        id: body.id, title: body.id === "media-b" ? "影片 B" : "影片 A", year: "2024",
        description: "来源提供的剧情简介。", coverTicket: "cover_1234567890123456",
        playlists: [{ id: "line-a", label: "正片", episodes: [{ id: "ep-a", label: "第 1 集" }] }],
      };
      if (path.endsWith("reopen")) return {
        provider: "source-a", id: "media_handle_000001", title: "影片 A", year: "2024", libraryKey: LIBRARY_KEY,
        description: "从收藏重新打开。", playlists: [{ id: "line-a", episodes: [{ id: "ep-a", label: "第 1 集" }] }],
      };
      if (path.endsWith("library")) {
        if (body.action === "list") return { items: [] };
        if (body.action === "save") return { items: [savedRow(Boolean(body.tracking))] };
        if (body.action === "track") return { items: [savedRow(Boolean(body.tracking))] };
        if (body.action === "remove") return { items: [] };
      }
      return { items: [] };
    });
    const client = createHghubLibraryClient(api);
    const libraryBack = vi.fn();
    const unregisterOpen = vi.fn();
    let openSaved!: (provider: string, key: string) => Promise<unknown>;
    const cleanup = mountHgHubPanel(root, {
      h, apiRequest: api, onLibraryBack: libraryBack,
      registerOpen: (open: typeof openSaved) => { openSaved = open; return unregisterOpen; },
      onDetailActions: (container: Node, context: any) => mountHghubLibraryActions(container, {
        provider: context.provider, media: context.media, client, h,
      }),
    });
    try {
      await settle();
      const panel = root.children[0] as Node;
      panel.open = true; panel.fire("toggle", panel); await settle();
      const card = byAction(root, "detail")[0];
      expect(role(card, "source-badge")?.textContent).toBe("来源甲");
      expect(card.textContent).toContain("2024 · 已完结");
      expect(card.textContent).toContain("暂无海报");

      panel.fire("click", card); await settle();
      const detail = role(root, "detail")!;
      expect(detail.textContent).toContain("来源甲");
      expect(detail.textContent).toContain("年份 2024");
      expect(detail.textContent).toContain("来源提供的剧情简介。");
      const image = all(detail, node => node.tagName === "IMG")[0];
      const fallback = all(detail, node => node.getAttribute("class") === "hghub-artwork-fallback")[0];
      expect(image).toBeDefined(); expect(fallback.hidden).toBe(true);
      image.fire("error");
      expect(image.hidden).toBe(true); expect(fallback.hidden).toBe(false);

      await settle();
      const favorite = byLibraryAction(detail, "favorite")[0];
      const tracking = byLibraryAction(detail, "tracking")[0];
      expect(favorite.textContent).toBe("☆ 收藏");
      favorite.fire("click"); await settle();
      expect(bodies).toContainEqual(["/api/hghub/library", { action: "save", provider: "source-a", id: "media-a", tracking: false }]);
      expect(favorite.textContent).toBe("取消收藏");
      tracking.fire("click"); await settle();
      expect(bodies).toContainEqual(["/api/hghub/library", { action: "track", key: LIBRARY_KEY, tracking: true }]);
      expect(tracking.textContent).toBe("✓ 已追剧");

      panel.fire("click", byAction(detail, "back-list")[0]);
      expect(libraryBack).not.toHaveBeenCalled();
      await openSaved("source-a", LIBRARY_KEY);
      panel.fire("click", byAction(role(root, "detail")!, "back-list")[0]);
      expect(libraryBack).toHaveBeenCalledTimes(1);

      await openSaved("source-a", LIBRARY_KEY);
      const source = all(root, node => node.tagName === "SELECT" && node.getAttribute("aria-label") === "点播来源")[0];
      source.value = "source-b"; panel.fire("change", source); await settle();
      panel.fire("click", byAction(root, "detail")[0]); await settle();
      panel.fire("click", byAction(role(root, "detail")!, "back-list")[0]);
      expect(libraryBack).toHaveBeenCalledTimes(1);
    } finally { cleanup(); }
    expect(unregisterOpen).toHaveBeenCalledTimes(1);
  });

  it("keeps an explicit loading message while the home request is pending and shows an empty state", async () => {
    const root = new Node("div");
    const home = deferred<any>();
    const api = vi.fn(async (path: string) => {
      if (path.endsWith("providers")) return { providers: [{ id: "source-a", name: "来源甲" }] };
      if (path.endsWith("home")) return home.promise;
      return { items: [] };
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api });
    try {
      await settle();
      const panel = root.children[0] as Node;
      panel.open = true; panel.fire("toggle", panel); await settle();
      expect(all(root, node => node.getAttribute("class") === "hghub-loading")[0]?.textContent).toContain("正在加载来源内容");
      home.resolve({ items: [] }); await settle();
      expect(all(root, node => node.getAttribute("class") === "hghub-empty")[0]?.textContent).toContain("没有找到内容");
    } finally { cleanup(); }
  });

  it("offers retry, alternate line and admin domain confirmation while redacting the failed URL", async () => {
    const root = new Node("div");
    const requests: any[] = [];
    let firstResolve = true;
    const api = vi.fn(async (path: string, options: any) => {
      const body = options?.body || {};
      requests.push([path, body]);
      if (path.endsWith("providers")) return { providers: [{ id: "source-a", name: "来源甲" }] };
      if (path.endsWith("home")) return { items: [{ id: "media-a", title: "影片 A" }] };
      if (path.endsWith("detail")) return { id: "media-a", title: "影片 A", playlists: [
        { id: "line-a", label: "线路甲", episodes: [{ id: "ep-a", label: "第 1 集" }] },
        { id: "line-b", label: "线路乙", episodes: [{ id: "ep-b", label: "第 1 集" }] },
      ] };
      if (path.endsWith("resolve") && firstResolve && body.playlistId === "line-a") {
        firstResolve = false;
        throw Object.assign(new Error("播放失败 https://media.example/path/movie.m3u8?token=private-value"), {
          details: { candidateTicket: "A".repeat(32), kind: "entry", host: "stream.example" },
        });
      }
      if (path.endsWith("resolve")) return { mode: "direct", format: "progressive", url: "https://media.example/video.mp4" };
      return { items: [] };
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api, isAdmin: true });
    try {
      await settle();
      const panel = root.children[0] as Node;
      panel.open = true; panel.fire("toggle", panel); await settle();
      panel.fire("click", byAction(root, "detail")[0]); await settle();
      panel.fire("click", byAction(role(root, "detail")!, "episode")[0]); await settle();
      expect(root.textContent).toContain("播放失败");
      expect(root.textContent).toContain("stream.example");
      expect(root.textContent).not.toContain("private-value");
      expect(byAction(root, "retry-play").length).toBeGreaterThan(0);
      expect(byAction(root, "refresh-play").length).toBeGreaterThan(0);
      expect(byAction(root, "approve-candidate")).toHaveLength(1);
      expect(byAction(root, "switch-line")).toHaveLength(1);

      panel.fire("click", byAction(root, "switch-line")[0]); await settle();
      expect(requests.filter(([path]) => path.endsWith("resolve")).at(-1)?.[1].playlistId).toBe("line-b");
      expect(root.textContent).not.toContain("private-value");
    } finally { cleanup(); }
  });
});
