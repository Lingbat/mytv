import { afterEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountHgHubPanel }: any = await import(pathToFileURL(resolve("public/assets/hghub-panel.js")).href);

class FakeNode extends EventTarget {
  tagName: string;
  children: Array<FakeNode | string> = [];
  attrs = new Map<string, string>();
  hidden = false;
  open = false;
  disabled = false;
  value = "";
  text = "";
  parent: FakeNode | null = null;
  style: Record<string, string> = {};
  scrollOptions: unknown[] = [];
  focusCalls = 0;
  src = "";
  currentTime = 0;
  constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
  setAttribute(name: string, value: unknown) { this.attrs.set(name, String(value)); }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  removeAttribute(name: string) { this.attrs.delete(name); }
  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) {
      if (item == null || item === false) continue;
      const child = item instanceof FakeNode ? item : String(item);
      if (child instanceof FakeNode) {
        child.parent?.removeChild(child);
        child.parent = this;
      }
      this.children.push(child);
    }
  }
  replaceChildren(...items: unknown[]) {
    for (const child of this.children) if (child instanceof FakeNode) child.parent = null;
    this.children = []; this.text = ""; this.append(...items);
  }
  removeChild(child: FakeNode) { this.children = this.children.filter(item => item !== child); child.parent = null; }
  remove() { this.parent?.removeChild(this); }
  contains(target: unknown): boolean { return target === this || this.children.some(child => child instanceof FakeNode && child.contains(target)); }
  closest(selector: string): FakeNode | null {
    let node: FakeNode | null = this;
    while (node) {
      if (selector === "[data-hghub-action]" && node.attrs.has("data-hghub-action")) return node;
      node = node.parent;
    }
    return null;
  }
  querySelectorAll(selector: string): FakeNode[] {
    const out: FakeNode[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.children) if (child instanceof FakeNode) {
        if ((selector === "video" && child.tagName === "VIDEO") || (selector === "iframe" && child.tagName === "IFRAME")) out.push(child);
        walk(child);
      }
    };
    walk(this); return out;
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] || null; }
  get textContent() { return this.children.length ? this.children.map(child => child instanceof FakeNode ? child.textContent : child).join("") : this.text; }
  set textContent(value: unknown) { this.replaceChildren(); this.text = String(value ?? ""); }
  fire(type: string, target: FakeNode = this) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "target", { value: target });
    this.dispatchEvent(event);
  }
  getBoundingClientRect() { return { top: 132, bottom: 372, height: 240 }; }
  scrollIntoView(options?: unknown) { this.scrollOptions.push(options); }
  focus() { this.focusCalls++; }
  pause() {}
  load() {}
  play() { return Promise.resolve(); }
  canPlayType() { return "probably"; }
}

function h(tag: string, attrs?: Record<string, any> | null, ...children: unknown[]) {
  const node = new FakeNode(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === "hidden") node.hidden = Boolean(value);
    else if (key === "open") node.open = Boolean(value);
    else if (key === "disabled") node.disabled = Boolean(value);
    else if (key === "value") node.value = String(value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children);
  return node;
}
function byAction(root: FakeNode, action: string) {
  const found: FakeNode[] = [];
  const walk = (node: FakeNode) => {
    if (node.getAttribute("data-hghub-action") === action) found.push(node);
    for (const child of node.children) if (child instanceof FakeNode) walk(child);
  };
  walk(root); return found;
}
function findRole(root: FakeNode, role: string): FakeNode | undefined {
  if (root.getAttribute("data-hghub-role") === role) return root;
  for (const child of root.children) if (child instanceof FakeNode) {
    const found = findRole(child, role);
    if (found) return found;
  }
}
async function settle() { for (let i = 0; i < 7; i++) await Promise.resolve(); }
function makeObservers() {
  const observers: Array<{ callback: (entries: any[]) => void; target?: FakeNode; signal: (isIntersecting: boolean) => void }> = [];
  class FakeIntersectionObserver {
    callback: (entries: any[]) => void;
    target?: FakeNode;
    constructor(callback: (entries: any[]) => void) { this.callback = callback; observers.push(this); }
    observe(target: FakeNode) { this.target = target; }
    disconnect() {}
    signal(isIntersecting: boolean) { this.callback([{ isIntersecting }]); }
  }
  return { observers, FakeIntersectionObserver };
}
function mediaApi() {
  return vi.fn(async (path: string, options: any) => {
    if (path.endsWith("providers")) return { providers: [{ id: "source-a", name: "来源 A" }] };
    if (path.endsWith("home")) return { items: [{ id: "media-a", title: "影片 A" }] };
    if (path.endsWith("detail")) return { id: "media-a", title: "影片 A", playlists: [
      { id: "line-a", label: "正片", episodes: [{ id: "ep-a", label: "第 1 集" }] },
    ] };
    if (path.endsWith("resolve")) return {
      mode: "direct", format: "progressive", frameTicket: "ticket_1234567890123456",
      url: "https://media.example/video.mp4", requestOptions: options,
    };
    return { items: [] };
  });
}
async function startIframePlayback(root: FakeNode, stage: FakeNode) {
  const panel = root.children[0] as FakeNode;
  panel.open = true; panel.fire("toggle", panel); await settle();
  panel.fire("click", byAction(panel, "detail")[0]); await settle();
  stage.fire("click", byAction(stage, "episode")[0]); await settle();
  const frame = stage.querySelector("iframe")!;
  expect(frame).toBeDefined();
  const video = new FakeNode("video");
  Object.defineProperty(frame, "contentDocument", { value: { querySelector: () => video } });
  Object.defineProperty(frame, "contentWindow", { value: {} });
  frame.fire("load", frame); await settle();
  return { panel, frame, video, player: findRole(stage, "player")! };
}

afterEach(() => vi.unstubAllGlobals());

describe("HGhub 0.12.1 docking and back", () => {
  it("uses a desktop side-by-side stage and back stops playback before restoring the list", async () => {
    const { observers, FakeIntersectionObserver } = makeObservers();
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    vi.stubGlobal("window", { scrollY: 420, innerHeight: 900, scrollTo: vi.fn() });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") ? false : false }));
    const root = new FakeNode("div");
    const stage = new FakeNode("section");
    const api = mediaApi();
    const unregisterBack = vi.fn();
    const unregisterStop = vi.fn();
    let back!: () => boolean;
    const cleanup = mountHgHubPanel(root, {
      h, apiRequest: api, stageRoot: stage,
      registerBack: (fn: typeof back) => { back = fn; return unregisterBack; },
      registerStop: () => unregisterStop,
    });
    try {
      await settle();
      panelCheck(root);
      const { frame, player } = await startIframePlayback(root, stage);
      expect(stage.getAttribute("data-hghub-layout")).toBe("watch");
      expect(observers.at(-1)?.target).toBeDefined();
      observers.at(-1)?.signal(false);
      expect(player.getAttribute("data-docked")).toBe("true");
      expect(player.getAttribute("data-compact")).toBeNull();
      expect(stage.querySelector("iframe")).toBe(frame);
      const css = await readFile(resolve("public/assets/hghub-panel.css"), "utf8");
      expect(css).toContain("grid-template-columns:minmax(0,2fr) minmax(280px,1fr)");
      expect(css).toContain('.hghub-stage[data-hghub-layout="watch"]>.hghub-player:not([data-docked="true"])');
      expect(css).toContain('.hghub-player[data-docked="true"] [data-hghub-action="expand-dock"]{display:none}');
      expect(css).toContain('.hghub-player[data-docked="true"]>[data-hghub-action="retry-play"]');
      expect(css).toContain('.hghub-player[data-docked="true"]>[data-hghub-action="refresh-play"]');

      expect(back()).toBe(true);
      expect(stage.querySelector("iframe")).toBeNull();
      expect(player.hidden).toBe(true);
      expect(findRole(stage, "detail")?.hidden).toBe(false);
      expect(stage.getAttribute("data-hghub-layout")).toBe("detail");
      expect(back()).toBe(true);
      expect(byAction(root, "detail")).toHaveLength(1);
      expect(stage.getAttribute("data-hghub-layout")).toBeNull();
      expect((globalThis.window as any).scrollTo).toHaveBeenCalledWith({ top: 420, behavior: "smooth" });
      expect(byAction(root, "detail")[0].focusCalls).toBe(1);
      expect(back()).toBe(false);
    } finally { cleanup(); }
    expect(unregisterBack).toHaveBeenCalledTimes(1);
    expect(unregisterStop).toHaveBeenCalledTimes(1);
    expect(stage.children).toHaveLength(0);
    expect(stage.getAttribute("data-hghub-layout")).toBeNull();
    expect(root.children).toHaveLength(0);
  });

  it("keeps the same iframe in a 56px mobile strip and when expanding it", async () => {
    const { observers, FakeIntersectionObserver } = makeObservers();
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    vi.stubGlobal("window", { scrollY: 0, innerHeight: 700, scrollTo: vi.fn() });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") }));
    const root = new FakeNode("div");
    const stage = new FakeNode("section");
    const cleanup = mountHgHubPanel(root, { h, apiRequest: mediaApi(), stageRoot: stage });
    try {
      await settle();
      const { frame, player } = await startIframePlayback(root, stage);
      observers.at(-1)?.signal(false);
      expect(player.getAttribute("data-docked")).toBe("true");
      expect(player.getAttribute("data-compact")).toBe("true");
      expect(stage.querySelector("iframe")).toBe(frame);
      stage.fire("click", byAction(stage, "expand-dock")[0]);
      expect(player.getAttribute("data-compact")).toBeNull();
      expect(player.getAttribute("data-docked")).toBe("true");
      expect(stage.querySelector("iframe")).toBe(frame);
      expect(frame.src).toContain("/api/hghub/frame?ticket=ticket_1234567890123456");
      const css = await readFile(resolve("public/assets/hghub-panel.css"), "utf8");
      expect(css).toContain("height:56px;min-height:56px;max-height:56px");
      expect(css).toContain('[data-hghub-action="expand-dock"]');
    } finally { cleanup(); }
    expect(stage.children).toHaveLength(0);
    expect(root.children).toHaveLength(0);
  });
});

function panelCheck(root: FakeNode) {
  const panel = root.children[0];
  expect(panel).toBeInstanceOf(FakeNode);
  if (panel instanceof FakeNode) expect(panel.getAttribute("data-hghub-role")).toBe("panel");
}
