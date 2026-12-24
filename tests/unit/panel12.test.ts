import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountHgHubPanel }: any = await import(pathToFileURL(resolve("public/assets/hghub-panel.js")).href);

class Node extends EventTarget {
  tagName: string;
  children: Array<Node | string> = [];
  attrs = new Map<string, string>();
  hidden = false;
  open = false;
  value = "";
  text = "";
  parent: Node | null = null;
  currentTime = 0;
  error: { code: number } | null = null;
  pauseCalls = 0;
  constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
  setAttribute(key: string, value: unknown) { this.attrs.set(key, String(value)); }
  getAttribute(key: string) { return this.attrs.get(key) ?? null; }
  removeAttribute(key: string) { this.attrs.delete(key); }
  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) if (item != null && item !== false) {
      const node = item instanceof Node ? item : String(item);
      if (node instanceof Node) node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...items: unknown[]) { this.children = []; this.text = ""; this.append(...items); }
  get textContent() { return this.children.length ? this.children.map(item => typeof item === "string" ? item : item.textContent).join("") : this.text; }
  set textContent(value: unknown) { this.children = []; this.text = String(value ?? ""); }
  contains(node: unknown): boolean { return node === this || this.children.some(item => item instanceof Node && item.contains(node)); }
  closest(selector: string): Node | null {
    let node: Node | null = this;
    while (node) { if (selector === "[data-hghub-action]" && node.attrs.has("data-hghub-action")) return node; node = node.parent; }
    return null;
  }
  querySelector(selector: string): Node | null { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector: string): Node[] {
    const found: Node[] = [];
    const walk = (node: Node) => { for (const child of node.children) if (child instanceof Node) { if (selector === "video" && child.tagName === "VIDEO") found.push(child); walk(child); } };
    walk(this);
    return found;
  }
  fire(type: string, target: Node = this) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "target", { value: target });
    this.dispatchEvent(event);
  }
  pause() { this.pauseCalls++; }
  load() {}
  play() { return Promise.resolve(); }
  canPlayType() { return "probably"; }
}

function h(tag: string, attrs?: Record<string, any> | null, ...children: unknown[]) {
  const node = new Node(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === "hidden") node.hidden = Boolean(value);
    else if (key === "open") node.open = Boolean(value);
    else if (key === "value") node.value = String(value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children);
  return node;
}

function findBy(root: Node, predicate: (node: Node) => boolean): Node | undefined {
  if (predicate(root)) return root;
  for (const child of root.children) if (child instanceof Node) {
    const found = findBy(child, predicate);
    if (found) return found;
  }
}
function byAction(root: Node, action: string): Node[] {
  const found: Node[] = [];
  const walk = (node: Node) => {
    if (node.attrs.get("data-hghub-action") === action) found.push(node);
    for (const child of node.children) if (child instanceof Node) walk(child);
  };
  walk(root);
  return found;
}
async function settle() { for (let i = 0; i < 6; i++) await Promise.resolve(); }
function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>(resolve => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}

afterEach(() => vi.unstubAllGlobals());

describe("HGhub 0.12 provider selection", () => {
  it("registers safe provider labels and switches external selection without stale results or playback", async () => {
    const root = new Node("div");
    const oldHome = deferred<any>();
    let oldHomeRequests = 0;
    const calls: Array<{ path: string; body: any; signal: AbortSignal }> = [];
    const api = vi.fn(async (path: string, options: any) => {
      calls.push({ path, body: options.body, signal: options.signal });
      if (path.endsWith("providers")) return { providers: [
        { id: "alpha", name: "甲来源", methods: ["home.getSections", "catalog.getCategories", "catalog.list", "media.getDetail", "media.resolvePlayback", "secret.internal.method"] },
        { id: "beta", name: "乙来源", methods: ["home.getSections", "catalog.getCategories", "catalog.list", "media.getDetail", "media.resolvePlayback", "secret.internal.method"] },
      ] };
      if (path.endsWith("home") && options.body.provider === "alpha") {
        oldHomeRequests++;
        if (oldHomeRequests === 1) return oldHome.promise;
        return { items: [{ id: "alpha-item", title: "甲来源内容" }] };
      }
      if (path.endsWith("home")) return { items: [{ id: "beta-item", title: "乙来源内容" }] };
      if (path.endsWith("detail")) return { id: "beta-item", title: "乙来源节目", playlists: [
        { id: "beta-list", episodes: [{ id: "beta-episode", label: "第 1 集" }] },
      ] };
      if (path.endsWith("resolve")) return { mode: "direct", format: "progressive", url: "https://media.example/video.mp4" };
      return { items: [] };
    });
    let registered: Array<{ id: string; name: string }> = [];
    let choose!: (id: string) => Promise<boolean>;
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api, onProviders(providers: any, select: any) {
      registered = providers;
      choose = select;
    } });
    try {
      await settle();
      expect(registered).toEqual([{ id: "alpha", name: "甲来源" }, { id: "beta", name: "乙来源" }]);
      expect(findBy(root, node => node.tagName === "SELECT" && node.getAttribute("aria-label") === "点播来源")).toBeUndefined();
      expect(root.textContent).not.toContain("secret.internal.method");
      expect(calls.map(call => call.path)).toEqual(["/api/hghub/providers"]);

      const firstAlphaSelection = choose("alpha");
      await settle();
      const alphaRequest = calls.find(call => call.path.endsWith("home") && call.body.provider === "alpha")!;
      await choose("beta");
      expect(root.textContent).toContain("乙来源内容");
      expect(alphaRequest.signal.aborted).toBe(true);
      oldHome.resolve({ items: [{ id: "stale-alpha", title: "迟到的甲来源结果" }] });
      await firstAlphaSelection;
      await settle();
      expect(root.textContent).toContain("乙来源内容");
      expect(root.textContent).not.toContain("迟到的甲来源结果");

      const betaHomeCount = calls.filter(call => call.path.endsWith("home") && call.body.provider === "beta").length;
      const panel = root.children[0] as Node;
      panel.fire("click", byAction(root, "refresh")[0]);
      await settle();
      expect(calls.filter(call => call.path.endsWith("home") && call.body.provider === "beta")).toHaveLength(betaHomeCount + 1);
      expect(root.textContent).toContain("乙来源内容");

      const detailButton = byAction(root, "detail")[0];
      expect(detailButton).toBeDefined();
      panel.fire("click", detailButton);
      await settle();
      const episodeButton = byAction(root, "episode")[0];
      expect(episodeButton).toBeDefined();
      panel.fire("click", episodeButton);
      await settle();
      const video = root.querySelector("video");
      expect(video).not.toBeNull();
      await choose("alpha");
      expect(video?.pauseCalls).toBeGreaterThan(0);
      expect(root.querySelector("video")).toBeNull();
      expect(root.textContent).toContain("甲来源内容");
    } finally { cleanup(); }
  });

  it("keeps the independent selector and opens private space on mount", async () => {
    const root = new Node("div");
    const bodies: any[] = [];
    const api = vi.fn(async (path: string, options: any) => {
      bodies.push([path, options.body]);
      if (path.endsWith("providers")) return { providers: [{ id: "private-a", name: "私密甲" }, { id: "private-b", name: "私密乙" }] };
      return { items: [] };
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api, privateSpace: true, onProviders: vi.fn() });
    try {
      const panel = root.children[0] as Node;
      panel.fire("toggle");
      expect(bodies.map(([path]) => path)).toEqual(["/api/hghub/providers"]);
      await settle();
      expect(panel.hidden).toBe(false);
      expect(bodies.some(([path, body]) => path.endsWith("home") && body.provider === "private-a")).toBe(true);
      expect(panel.open).toBe(true);
      const source = findBy(root, node => node.tagName === "SELECT" && node.getAttribute("aria-label") === "点播来源");
      expect(source).toBeDefined();
      expect(bodies.every(([, body]) => body.space === "private")).toBe(true);
      source!.value = "private-b";
      panel.fire("change", source!);
      await settle();
      expect(bodies.some(([path, body]) => path.endsWith("home") && body.provider === "private-b" && body.space === "private")).toBe(true);
    } finally { cleanup(); }
  });
});
