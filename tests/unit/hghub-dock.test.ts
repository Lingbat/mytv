import { afterEach, describe, expect, it, vi } from "vitest";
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
  currentTime = 0;
  src = "";
  ownerDocument?: EventTarget;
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
        if ((selector === "video" && child.tagName === "VIDEO") || (selector === "iframe" && child.tagName === "IFRAME") ||
            selector === '[data-hghub-action="approve-candidate"]' && child.getAttribute("data-hghub-action") === "approve-candidate") out.push(child);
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
  scrollIntoView(options?: unknown) { this.scrollOptions.push(options); }
  getBoundingClientRect() { return { top: 120, bottom: 360, height: 240 }; }
  focus() {}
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

async function settle() { for (let i = 0; i < 6; i += 1) await Promise.resolve(); }

afterEach(() => vi.unstubAllGlobals());

describe("HGhub details and player dock", () => {
  it("keeps the playing iframe in place while docking, restoring, unpinning and returning to the selected list position", async () => {
    const observers: Array<{ callback: (entries: any[]) => void; target?: FakeNode; signal: (intersecting: boolean) => void }> = [];
    class FakeIntersectionObserver {
      callback: (entries: any[]) => void;
      target?: FakeNode;
      constructor(callback: (entries: any[]) => void) { this.callback = callback; observers.push(this); }
      observe(target: FakeNode) { this.target = target; }
      disconnect() {}
      signal(isIntersecting: boolean) { this.callback([{ isIntersecting }]); }
    }
    let scrollY = 440;
    const scrollTo = vi.fn(({ top }: { top: number }) => { scrollY = top; });
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    vi.stubGlobal("window", { get scrollY() { return scrollY; }, innerHeight: 800, scrollTo, addEventListener() {}, removeEventListener() {} });
    vi.stubGlobal("matchMedia", () => ({ matches: false }));

    const root = new FakeNode("div");
    const stageRoot = new FakeNode("section");
    const api = vi.fn(async (path: string) => {
      if (path.endsWith("providers")) return { providers: [{ id: "source-a", name: "来源 A" }] };
      if (path.endsWith("home")) return { items: [{ id: "media-a", title: "影片 A" }] };
      if (path.endsWith("detail")) return { id: "media-a", title: "影片 A", playlists: [{ id: "line-a", label: "正片", episodes: [{ id: "ep-a", label: "第 1 集" }] }] };
      if (path.endsWith("resolve")) return { mode: "direct", format: "progressive", frameTicket: "ticket_1234567890123456", url: "https://media.example/video.mp4" };
      return { items: [] };
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api, stageRoot });
    await settle();
    expect(root.children).toHaveLength(1);
    expect(stageRoot.children).toHaveLength(0);
    const panel = root.children[0] as FakeNode;
    panel.open = true; panel.fire("toggle", panel); await settle();
    panel.fire("click", byAction(panel, "detail")[0]); await settle();
    const detail = (() => {
      const walk = (node: FakeNode): FakeNode | undefined => {
        if (node.getAttribute("data-hghub-role") === "detail") return node;
        for (const child of node.children) if (child instanceof FakeNode) { const found = walk(child); if (found) return found; }
      };
      return walk(stageRoot)!;
    })();
    expect(detail.scrollOptions).toHaveLength(1);
    expect(detail.scrollOptions[0]).toEqual({ behavior: "smooth", block: "start" });
    expect(panel.contains(detail)).toBe(false);
    expect(stageRoot.contains(panel)).toBe(false);
    expect(panel.textContent).toContain("HGhub 点播");
    expect(stageRoot.textContent).not.toContain("HGhub 点播");
    expect(stageRoot.contains(byAction(panel, "detail")[0])).toBe(false);
    panel.fire("click", byAction(stageRoot, "episode")[0]); await settle();
    const frame = stageRoot.querySelector("iframe")!;
    expect(frame).toBeDefined();
    const media = new FakeNode("video");
    Object.defineProperty(frame, "contentDocument", { value: { querySelector: () => media } });
    Object.defineProperty(frame, "contentWindow", { value: {} });
    frame.fire("load", frame); await settle();
    const player = (() => {
      const walk = (node: FakeNode): FakeNode | undefined => {
        if (node.getAttribute("data-hghub-role") === "player") return node;
        for (const child of node.children) if (child instanceof FakeNode) { const found = walk(child); if (found) return found; }
      };
      return walk(stageRoot)!;
    })();
    expect(player.contains(frame)).toBe(true);
    observers.at(-1)?.signal(false);
    expect(player.getAttribute("data-docked")).toBe("true");
    expect(player.querySelector("iframe")).toBe(frame);
    expect(frame.parent).toBe(player);
    stageRoot.fire("click", byAction(stageRoot, "restore-player")[0]);
    expect(player.getAttribute("data-docked")).toBe(null);
    expect(frame.parent).toBe(player);
    expect(byAction(stageRoot, "restore-player")[0]).toBeDefined();
    observers.at(-1)?.signal(false);
    stageRoot.fire("click", byAction(stageRoot, "cancel-pin")[0]);
    expect(player.getAttribute("data-docked")).toBe(null);
    expect(player.getAttribute("data-pinned")).toBe("true");
    observers.at(-1)?.signal(false);
    expect(player.getAttribute("data-docked")).toBe(null);
    stageRoot.fire("click", byAction(stageRoot, "back-list")[0]);
    expect(scrollTo).toHaveBeenCalledWith({ top: 440, behavior: "smooth" });
    expect(scrollY).toBe(440);
    stageRoot.fire("click", byAction(stageRoot, "close-dock")[0]);
    expect(player.hidden).toBe(true);
    expect(player.querySelector("iframe")).toBe(null);
    expect(detail.hidden).toBe(true);
    expect(detail.children).toHaveLength(0);
    panel.open = false; panel.fire("toggle", panel);
    expect(stageRoot.children).toHaveLength(0);
    expect(detail.children).toHaveLength(0);
    expect(player.hidden).toBe(true);
    cleanup();
    expect(stageRoot.children).toHaveLength(0);
    expect(root.children).toHaveLength(0);
  });

  it("segments long episode lists, highlights the current episode and advances only on an explicit click", async () => {
    const root = new FakeNode("div");
    let resolves = 0;
    const episodes = Array.from({ length: 62 }, (_, index) => ({ id: `episode-${index + 1}`, label: `第 ${index + 1} 集` }));
    const api = vi.fn(async (path: string) => {
      if (path.endsWith("providers")) return { providers: [{ id: "p", name: "来源" }] };
      if (path.endsWith("home")) return { items: [{ id: "m", title: "连续剧" }] };
      if (path.endsWith("detail")) return { id: "m", title: "连续剧", playlists: [
        { id: "line-one", label: "主线路", episodes },
        { id: "line-two", label: "备用线路", episodes: [{ id: "backup-1", label: "备用 1" }] },
      ] };
      if (path.endsWith("resolve")) { resolves += 1; return { mode: "direct", format: "progressive", url: "https://media.example/video.mp4" }; }
      return { items: [] };
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api });
    await settle();
    const panel = root.children[0] as FakeNode;
    panel.open = true; panel.fire("toggle", panel); await settle();
    panel.fire("click", byAction(panel, "detail")[0]); await settle();
    expect(byAction(panel, "episode")).toHaveLength(51);
    expect(byAction(panel, "episode-page")).toHaveLength(3);
    panel.fire("click", byAction(panel, "episode-page").find(button => button.getAttribute("data-list") === "line-one" && button.getAttribute("data-page") === "1")!);
    expect(byAction(panel, "episode")).toHaveLength(13);
    const last = byAction(panel, "episode").find(button => button.getAttribute("data-episode") === "episode-62")!;
    panel.fire("click", last); await settle();
    expect(resolves).toBe(1);
    expect(last.getAttribute("data-current")).toBe("true");
    expect(byAction(panel, "episode-prev")[0].disabled).toBe(false);
    expect(byAction(panel, "episode-next")[0].disabled).toBe(false);
    panel.fire("click", byAction(panel, "episode-next")[0]); await settle();
    expect(resolves).toBe(2);
    expect(byAction(panel, "episode").find(button => button.getAttribute("data-episode") === "backup-1")?.getAttribute("data-current")).toBe("true");
    panel.fire("click", byAction(panel, "episode-prev")[0]); await settle();
    expect(resolves).toBe(3);
    expect(api.mock.calls.filter(([path]) => path.endsWith("resolve"))).toHaveLength(3);
    expect(byAction(panel, "episode").find(button => button.getAttribute("data-episode") === "episode-62")?.getAttribute("data-current")).toBe("true");
    cleanup();
  });

  it("shows the exact entry host, reports a failed approval, then retries once after a successful private approval", async () => {
    const root = new FakeNode("div");
    const ticket = "A".repeat(32);
    let resolveCalls = 0;
    let approvalCalls = 0;
    const api = vi.fn(async (path: string, options: any) => {
      if (path.endsWith("providers")) return { providers: [{ id: "p", name: "来源" }] };
      if (path.endsWith("home")) return { items: [{ id: "m", title: "影片" }] };
      if (path.endsWith("detail")) return { id: "m", title: "影片", playlists: [{ id: "line", episodes: [{ id: "ep", label: "第 1 集" }] }] };
      if (path.endsWith("resolve")) {
        resolveCalls += 1;
        if (resolveCalls === 1) throw Object.assign(new Error("播放域名未批准"), {
          details: { candidateTicket: ticket, kind: "entry", host: "media.example" },
        });
        return { mode: "direct", format: "progressive", url: "https://media.example/video.mp4" };
      }
      if (path === "/api/admin/hghub") {
        approvalCalls += 1;
        expect(options.body).toEqual({ action: "approveCandidate", candidateTicket: ticket, kind: "entry", space: "private" });
        if (approvalCalls === 1) throw new Error("管理员审批暂不可用");
        return { ok: true };
      }
      return { items: [] };
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api, privateSpace: true, isAdmin: true });
    await settle();
    const panel = root.children[0] as FakeNode;
    panel.open = true; panel.fire("toggle", panel); await settle();
    panel.fire("click", byAction(panel, "detail")[0]); await settle();
    panel.fire("click", byAction(panel, "episode")[0]); await settle();
    expect(root.textContent).toContain("播放入口域名 media.example");
    expect(root.textContent).not.toContain("https://");
    expect(root.textContent).not.toContain("video.mp4");
    const approve = byAction(panel, "approve-candidate")[0];
    panel.fire("click", approve); await settle();
    expect(root.textContent).toContain("批准失败：管理员审批暂不可用");
    expect(approve.disabled).toBe(false);
    expect(resolveCalls).toBe(1);
    panel.fire("click", approve); await settle();
    expect(approvalCalls).toBe(2);
    expect(resolveCalls).toBe(2);
    expect(root.querySelector("video")).toBeDefined();
    cleanup();
  });

  it("uses an observed segment candidate host without displaying the blocked URL", async () => {
    const root = new FakeNode("div");
    const doc = new EventTarget();
    const ticket = "B".repeat(32);
    let resolveCalls = 0;
    vi.stubGlobal("document", doc);
    const api = vi.fn(async (path: string, options: any) => {
      if (path.endsWith("providers")) return { providers: [{ id: "p", name: "来源" }] };
      if (path.endsWith("home")) return { items: [{ id: "m", title: "影片" }] };
      if (path.endsWith("detail")) return { id: "m", title: "影片", playlists: [{ id: "line", episodes: [{ id: "ep" }] }] };
      if (path.endsWith("resolve")) {
        resolveCalls += 1;
        return resolveCalls === 1
          ? { mode: "direct", format: "progressive", frameTicket: "frame_1234567890123456", observationTicket: "observe_12345678901234", url: "https://media.example/video.mp4" }
          : { mode: "direct", format: "progressive", url: "https://media.example/video.mp4" };
      }
      if (path.endsWith("observe")) return { ok: true, candidateTicket: ticket, kind: "segment", host: "segments.example" };
      if (path === "/api/admin/hghub") return { ok: true };
      return { items: [] };
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api, isAdmin: true });
    await settle();
    const panel = root.children[0] as FakeNode;
    panel.open = true; panel.fire("toggle", panel); await settle();
    panel.fire("click", byAction(panel, "detail")[0]); await settle();
    panel.fire("click", byAction(panel, "episode")[0]); await settle();
    const frame = root.querySelector("iframe")!;
    const video = new FakeNode("video"); video.ownerDocument = doc;
    Object.defineProperty(frame, "contentDocument", { value: { querySelector: () => video } });
    Object.defineProperty(frame, "contentWindow", { value: {} });
    frame.fire("load", frame); await settle();
    const violation = new Event("securitypolicyviolation");
    Object.defineProperties(violation, {
      violatedDirective: { value: "connect-src" },
      blockedURI: { value: "https://segments.example/path/secret.ts?token=hidden" },
    });
    doc.dispatchEvent(violation); await settle();
    expect(root.textContent).toContain("媒体分片域名 segments.example");
    expect(root.textContent).not.toContain("secret.ts");
    expect(root.textContent).not.toContain("token=hidden");
    panel.fire("click", byAction(panel, "approve-candidate")[0]); await settle();
    expect(resolveCalls).toBe(2);
    cleanup();
  });

  it("calls detail extensions and saved-item openers, then runs both cleanup callbacks", async () => {
    const root = new FakeNode("div");
    const detailCleanups = vi.fn();
    const unregisterOpen = vi.fn();
    const unregisterStop = vi.fn();
    const onStart = vi.fn();
    let openSaved: ((provider: string, key: string) => Promise<unknown>) | undefined;
    let openEpisode: ((listId: string, episodeId: string) => Promise<unknown>) | undefined;
    let stopPanel: (() => void) | undefined;
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const api = vi.fn(async (path: string, options: any) => {
      if (path.endsWith("providers")) return { providers: [{ id: "p", name: "来源" }] };
      if (path.endsWith("home")) return { items: [{ id: "m1", title: "影片一" }, { id: "m2", title: "影片二" }] };
      if (path.endsWith("detail")) return { id: options.body.id, title: options.body.id, playlists: [{ id: "line", episodes: [{ id: "ep" }] }] };
      if (path.endsWith("reopen")) return { provider: "p", id: "reopened_handle_123456", title: "重新打开", playlists: [{ id: "line", episodes: [{ id: "ep" }] }] };
      if (path.endsWith("resolve")) return { mode: "direct", format: "progressive", url: "https://media.example/video.mp4" };
      return { items: [] };
    });
    const cleanup = mountHgHubPanel(root, {
      h, apiRequest: api,
      onDetailActions: (container: FakeNode, context: any) => {
        expect(container).toBeDefined(); expect(context.provider).toBe("p"); expect(typeof context.open).toBe("function");
        openEpisode = context.open;
        container.append(h("button", {}, "外部收藏操作"));
        return detailCleanups;
      },
      registerOpen: (open: typeof openSaved) => { openSaved = open; return unregisterOpen; },
      registerStop: (stop: typeof stopPanel) => { stopPanel = stop; return unregisterStop; },
      onStart,
    });
    await settle();
    expect(typeof openSaved).toBe("function");
    const key = "a".repeat(64);
    await openSaved!("p", key);
    expect(api.mock.calls.at(-1)?.[0]).toBe("/api/hghub/reopen");
    expect(api.mock.calls.at(-1)?.[1].body).toEqual({ key });
    expect(api.mock.calls.filter(([path]) => path.endsWith("detail"))).toHaveLength(0);
    const panel = root.children[0] as FakeNode;
    panel.fire("toggle", panel);
    expect(api.mock.calls.filter(([path]) => path.endsWith("home"))).toHaveLength(0);
    const detail = (() => {
      const walk = (node: FakeNode): FakeNode | undefined => {
        if (node.getAttribute("data-hghub-role") === "detail") return node;
        for (const child of node.children) if (child instanceof FakeNode) { const found = walk(child); if (found) return found; }
      };
      return walk(root)!;
    })();
    expect(detail.scrollOptions.at(-1)).toEqual({ behavior: "auto", block: "start" });
    await openEpisode!("line", "ep");
    expect(api.mock.calls.at(-1)?.[1].body.episodeId).toBe("ep");
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(typeof stopPanel).toBe("function");
    stopPanel!();
    expect(root.querySelector("video")).toBe(null);
    expect(detailCleanups).toHaveBeenCalledTimes(0);
    panel.fire("click", byAction(panel, "back-list")[0]);
    expect(detailCleanups).toHaveBeenCalledTimes(1);
    await openSaved!("p", "b".repeat(64));
    expect(detailCleanups).toHaveBeenCalledTimes(1);
    panel.open = false; panel.fire("toggle", panel);
    expect(detailCleanups).toHaveBeenCalledTimes(2);
    await openSaved!("p", "c".repeat(64));
    cleanup();
    expect(detailCleanups).toHaveBeenCalledTimes(3);
    expect(unregisterOpen).toHaveBeenCalledTimes(1);
    expect(unregisterStop).toHaveBeenCalledTimes(1);
  });

  it("uses the internal panel position for private mode even when a stage root is supplied", async () => {
    const root = new FakeNode("div");
    const stageRoot = new FakeNode("section");
    const api = vi.fn(async (path: string) => path.endsWith("providers") ? { providers: [{ id: "p", name: "私密来源" }] } : { items: [] });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api, privateSpace: true, stageRoot });
    await settle();
    expect(stageRoot.children).toHaveLength(0);
    expect((root.children[0] as FakeNode)?.getAttribute("data-hghub-role")).toBe("panel");
    cleanup();
  });
});
