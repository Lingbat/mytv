import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountHgHubPanel }: any = await import(pathToFileURL(resolve("public/assets/hghub-panel.js")).href);

class TestNode extends EventTarget {
  tagName: string;
  children: Array<TestNode | string> = [];
  attrs = new Map<string, string>();
  hidden = false;
  open = false;
  checked = false;
  disabled = false;
  value = "";
  text = "";
  parent: TestNode | null = null;
  style: Record<string, string> = {};
  currentTime = 0;

  constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
  setAttribute(key: string, value: unknown) { this.attrs.set(key, String(value)); }
  getAttribute(key: string) { return this.attrs.get(key) ?? null; }
  removeAttribute(key: string) { this.attrs.delete(key); }
  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) {
      if (item == null || item === false) continue;
      const node = item instanceof TestNode ? item : String(item);
      if (node instanceof TestNode) {
        node.remove();
        node.parent = this;
      }
      this.children.push(node);
    }
  }
  replaceChildren(...items: unknown[]) {
    for (const child of this.children) if (child instanceof TestNode) child.parent = null;
    this.children = [];
    this.text = "";
    this.append(...items);
  }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(child => child !== this);
    this.parent = null;
  }
  get textContent() { return this.children.length ? this.children.map(child => child instanceof TestNode ? child.textContent : child).join("") : this.text; }
  set textContent(value: unknown) { this.replaceChildren(); this.text = String(value ?? ""); }
  contains(target: unknown): boolean { return target === this || this.children.some(child => child instanceof TestNode && child.contains(target)); }
  closest(selector: string): TestNode | null {
    let current: TestNode | null = this;
    while (current) {
      if (selector === "[data-hghub-action]" && current.attrs.has("data-hghub-action")) return current;
      current = current.parent;
    }
    return null;
  }
  querySelectorAll(selector: string): TestNode[] {
    const found: TestNode[] = [];
    const matches = (node: TestNode) => {
      if (selector === "video") return node.tagName === "VIDEO";
      const attrSelector = selector.match(/^\[([^=\]]+)(?:="?([^\]"]+)"?)?\]$/);
      if (!attrSelector) return false;
      return node.attrs.has(attrSelector[1]) && (attrSelector[2] === undefined || node.attrs.get(attrSelector[1]) === attrSelector[2]);
    };
    const visit = (node: TestNode) => {
      for (const child of node.children) if (child instanceof TestNode) {
        if (matches(child)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  fire(type: string, target: TestNode = this) {
    const event = new Event(type, {bubbles: true, cancelable: true});
    Object.defineProperty(event, "target", {value: target});
    this.dispatchEvent(event);
  }
  pause() {}
  load() {}
  play() { return Promise.resolve(); }
  canPlayType() { return "probably"; }
}

function h(tag: string, attrs?: Record<string, any> | null, ...children: unknown[]) {
  const node = new TestNode(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === "hidden") node.hidden = Boolean(value);
    else if (key === "open") node.open = Boolean(value);
    else if (key === "checked") node.checked = Boolean(value);
    else if (key === "disabled") node.disabled = Boolean(value);
    else if (key === "value") node.value = String(value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children);
  return node;
}

const methods = ["search.search", "media.getDetail", "media.resolvePlayback"];
const providers = (count: number) => Array.from({length: count}, (_, index) => ({
  id: `private-${index + 1}`,
  name: `来源 ${index + 1}`,
  version: "1",
  methods,
}));
const byAction = (root: TestNode, action: string) => root.querySelectorAll("[data-hghub-action]").filter(node => node.getAttribute("data-hghub-action") === action);
const settle = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); };
const firePanel = (root: TestNode, type: string, target: TestNode) => (root.children[0] as TestNode).fire(type, target);
const enableAggregate = (root: TestNode, ids: string[]) => {
  const toggle = byAction(root, "aggregate-toggle")[0];
  toggle.checked = true;
  firePanel(root, "change", toggle);
  for (const id of ids) {
    const option = byAction(root, "aggregate-source").find(node => node.getAttribute("data-provider") === id)!;
    option.checked = true;
    firePanel(root, "change", option);
  }
};
const searchInput = (root: TestNode) => root.querySelector('[type="search"]')!;
const submit = (root: TestNode, value = "q") => {
  const input = searchInput(root);
  input.value = value;
  const form = byAction(root, "search")[0];
  form.fire("submit", form);
};

afterEach(() => vi.useRealTimers());

describe("私密 HGhub 多源搜索", () => {
  it("默认单源，只请求勾选来源，最多三路并发，并保留来源详情与播放返回", async () => {
    const root = new TestNode("div");
    const calls: Array<{path: string; body: any; signal?: AbortSignal}> = [];
    const pending = new Map<string, (value: any) => void>();
    let active = 0;
    let maximumActive = 0;
    let holdSearch = false;
    const api = vi.fn((path: string, options: any) => {
      calls.push({path, body: options?.body, signal: options?.signal});
      if (path.endsWith("providers")) return Promise.resolve({providers: providers(4)});
      if (path.endsWith("search")) {
        if (!holdSearch) return Promise.resolve({items: []});
        const providerId = options.body.provider;
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        return new Promise(resolveResult => pending.set(providerId, value => {
          active -= 1;
          resolveResult(value);
        }));
      }
      if (path.endsWith("detail")) return Promise.resolve({
        id: options.body.id,
        title: "结果详情",
        playlists: [{id: "playlist-one", episodes: [{id: "episode-one", label: "第 1 集"}]}],
      });
      if (path.endsWith("resolve")) return Promise.resolve({mode: "direct", format: "progressive", url: ""});
      return Promise.resolve({items: []});
    });
    const cleanup = mountHgHubPanel(root, {h, apiRequest: api, privateSpace: true});
    try {
      await settle();
      expect(byAction(root, "aggregate-toggle")[0].checked).toBe(false);
      expect(byAction(root, "aggregate-source").filter(node => node.checked).map(node => node.getAttribute("data-provider"))).toEqual(["private-1"]);
      submit(root);
      await settle();
      expect(calls.filter(call => call.path.endsWith("search")).map(call => call.body.provider)).toEqual(["private-1"]);
      expect(calls.filter(call => call.path.endsWith("search")).every(call => call.body.space === "private")).toBe(true);

      holdSearch = true;
      enableAggregate(root, ["private-2", "private-3", "private-4"]);
      expect(byAction(root, "aggregate-toggle")[0].checked).toBe(true);
      expect(byAction(root, "aggregate-source").filter(node => node.checked)).toHaveLength(4);
      submit(root);
      await settle();
      expect(maximumActive).toBe(3);
      expect(calls.filter(call => call.path.endsWith("search"))).toHaveLength(4);
      for (const id of ["private-1", "private-2", "private-3"]) pending.get(id)!({items: [{id: `media-${id}`, title: `Item ${id}`}]});
      await settle();
      expect(calls.filter(call => call.path.endsWith("search"))).toHaveLength(5);
      pending.get("private-4")!({items: [{id: "media-private-4", title: "Item private-4"}]});
      await settle();
      expect(calls.filter(call => call.path.endsWith("search")).map(call => call.body.provider).sort()).toEqual(["private-1", "private-1", "private-2", "private-3", "private-4"]);
      expect(calls.filter(call => call.path.endsWith("search")).every(call => call.body.query === "q")).toBe(true);
      expect(root.textContent).toContain("来源 4");
      const result = byAction(root, "detail").find(node => node.getAttribute("data-provider") === "private-4")!;
      firePanel(root, "click", result);
      await settle();
      expect(calls.filter(call => call.path.endsWith("detail")).at(-1)?.body.provider).toBe("private-4");
      firePanel(root, "click", byAction(root, "back-list")[0]);
      expect(byAction(root, "detail").some(node => node.getAttribute("data-provider") === "private-4")).toBe(true);
      firePanel(root, "click", byAction(root, "detail").find(node => node.getAttribute("data-provider") === "private-4")!);
      await settle();
      firePanel(root, "click", byAction(root, "episode")[0]);
      await settle();
      expect(calls.filter(call => call.path.endsWith("resolve")).at(-1)?.body.provider).toBe("private-4");
    } finally { cleanup(); }
  });

  it("单来源超时会标记该来源并保留其他来源结果", async () => {
    vi.useFakeTimers();
    const root = new TestNode("div");
    const api = vi.fn((path: string, options: any) => {
      if (path.endsWith("providers")) return Promise.resolve({providers: providers(2)});
      if (path.endsWith("search") && options.body.provider === "private-1") return new Promise(() => {});
      if (path.endsWith("search")) return Promise.resolve({items: [{id: "media-two", title: "Item two"}]});
      return Promise.resolve({items: []});
    });
    const cleanup = mountHgHubPanel(root, {h, apiRequest: api, privateSpace: true});
    try {
      await settle();
      enableAggregate(root, ["private-2"]);
      expect(byAction(root, "aggregate-toggle")[0].checked).toBe(true);
      submit(root);
      await settle();
      await vi.advanceTimersByTimeAsync(12_001);
      await settle();
      expect(root.textContent).toContain("搜索超时");
      expect(byAction(root, "detail").some(node => node.getAttribute("data-provider") === "private-2")).toBe(true);
    } finally { cleanup(); }
  });

  it("取消搜索会中止已发请求且锁定清理会清空临时查询和结果", async () => {
    const root = new TestNode("div");
    const calls: Array<{path: string; signal?: AbortSignal}> = [];
    const api = vi.fn((path: string, options: any) => {
      calls.push({path, signal: options?.signal});
      if (path.endsWith("providers")) return Promise.resolve({providers: providers(4)});
      if (path.endsWith("search")) return new Promise(() => {});
      return Promise.resolve({items: []});
    });
    const cleanup = mountHgHubPanel(root, {h, apiRequest: api, privateSpace: true});
    await settle();
    enableAggregate(root, ["private-2", "private-3", "private-4"]);
    submit(root, "q");
    await settle();
    expect(calls.filter(call => call.path.endsWith("search"))).toHaveLength(3);
    firePanel(root, "click", byAction(root, "cancel-private-search")[0]);
    expect(calls.filter(call => call.path.endsWith("search")).every(call => call.signal?.aborted)).toBe(true);
    expect(root.textContent).toContain("多源搜索已取消");
    const input = searchInput(root);
    cleanup();
    expect(input.value).toBe("");
    expect(root.children).toHaveLength(0);
  });
});
