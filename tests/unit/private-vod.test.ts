import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const privacyModule = await import(pathToFileURL(resolve("public/assets/vod.js")).href);
const { mountPrivateVod, normalizePrivacyStatus, formatPrivacyRemaining, mountVod } = privacyModule;
const { enhancePlayer } = await import(pathToFileURL(resolve("public/assets/player.js")).href);
const { mountVodSources } = await import(pathToFileURL(resolve("public/assets/source-inspector.js")).href);
const { createRemote } = await import(pathToFileURL(resolve("public/assets/remote.js")).href);

class FakeNode extends EventTarget {
  getBoundingClientRect() { return {top: 0, bottom: 0, height: 0}; }
  tagName: string;
  children: Array<FakeNode | string> = [];
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  parentNode: FakeNode | null = null;
  ownerDocument: FakeDocument | null = null;
  hidden = false;
  disabled = false;
  checked = false;
  paused = true;
  value = "";
  selected = false;
  focused = false;
  removed = false;
  pauseCount = 0;
  playCount = 0;
  loadCount = 0;
  volume = 1;
  muted = false;
  currentTime = 0;
  duration = 100;
  ended = false;
  readyState = 0;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  videoWidth = 0;
  videoHeight = 0;
  style: Record<string, string> = {};
  buffered = { length: 0, start: () => 0, end: () => 0 };
  textTracks: unknown[] = [];
  audioTracks: unknown[] = [];
  seekable: { length: number; start: (i: number) => number; end: (i: number) => number } = {
    length: 1, start: () => 0, end: () => 100,
  };
  open = false;
  removedAttributes: string[] = [];
  private text = "";
  private connectedRoot = false;

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }

  markConnected() {
    this.connectedRoot = true;
  }

  get isConnected(): boolean {
    let cursor: FakeNode | null = this;
    while (cursor) {
      if (cursor.connectedRoot) return true;
      cursor = cursor.parentNode;
    }
    return false;
  }

  get className(): string {
    return this.attributes.get("class") || "";
  }

  get parentElement(): FakeNode | null {
    return this.parentNode;
  }

  set className(value: string) {
    this.attributes.set("class", String(value));
  }

  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const write = (list: string[]) => { this.className = list.join(" "); };
    return {
      add: (...items: string[]) => {
        const list = names();
        for (const item of items) if (!list.includes(item)) list.push(item);
        write(list);
      },
      remove: (...items: string[]) => write(names().filter(item => !items.includes(item))),
      contains: (item: string) => names().includes(item),
      toggle: (item: string, force?: boolean) => {
        const has = names().includes(item);
        const next = force === undefined ? !has : Boolean(force);
        if (next && !has) write([...names(), item]);
        else if (!next && has) write(names().filter(name => name !== item));
        return next;
      },
    };
  }

  get childNodes(): Array<FakeNode | string> {
    return this.children;
  }

  get firstChild(): FakeNode | string | null {
    return this.children[0] ?? null;
  }

  get lastChild(): FakeNode | string | null {
    return this.children[this.children.length - 1] ?? null;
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

  setAttribute(name: string, value: unknown) {
    const key = String(name);
    const text = String(value);
    this.attributes.set(key, text);
    if (key === "value") this.value = text;
    if (key === "hidden") this.hidden = true;
    if (key === "disabled") this.disabled = true;
    if (key === "selected") this.selected = true;
  }

  removeAttribute(name: string) {
    const key = String(name);
    this.attributes.delete(key);
    this.removedAttributes.push(key);
    if (key === "hidden") this.hidden = false;
    if (key === "disabled") this.disabled = false;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(String(name)) ?? null;
  }

  private detach(child: FakeNode | string) {
    if (typeof child !== "string" && child.parentNode === this) child.parentNode = null;
  }

  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) {
      if (item === null || item === undefined || item === false) continue;
      if (item instanceof FakeNode) {
        if (item.parentNode) item.parentNode.children = item.parentNode.children.filter(child => child !== item);
        item.parentNode = this;
        if (!item.ownerDocument) item.ownerDocument = this.ownerDocument;
        this.children.push(item);
      } else {
        this.children.push(String(item));
      }
    }
  }

  appendChild(item: FakeNode) {
    this.append(item);
    return item;
  }

  insertBefore(item: FakeNode, reference: FakeNode | string | null) {
    if (!reference) return this.appendChild(item);
    const index = this.children.indexOf(reference);
    if (index < 0) return this.appendChild(item);
    if (item.parentNode) item.parentNode.children = item.parentNode.children.filter(child => child !== item);
    item.parentNode = this;
    this.children.splice(index, 0, item);
    return item;
  }

  replaceChildren(...items: unknown[]) {
    for (const child of this.children) if (typeof child !== "string") child.parentNode = null;
    this.children = [];
    this.text = "";
    this.append(...items);
  }

  remove() {
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter(child => child !== this);
      this.parentNode = null;
    }
    this.removed = true;
  }

  before(...items: FakeNode[]) {
    if (!this.parentNode) return;
    const parent = this.parentNode;
    const index = parent.children.indexOf(this);
    for (const item of items) {
      if (item.parentNode) item.parentNode.children = item.parentNode.children.filter(child => child !== item);
      item.parentNode = parent;
      parent.children.splice(index, 0, item);
    }
  }

  after(...items: FakeNode[]) {
    if (!this.parentNode) return;
    const parent = this.parentNode;
    const index = parent.children.indexOf(this) + 1;
    for (const item of items) {
      if (item.parentNode) item.parentNode.children = item.parentNode.children.filter(child => child !== item);
      item.parentNode = parent;
      parent.children.splice(index, 0, item);
    }
  }

  replaceWith(...items: FakeNode[]) {
    if (!this.parentNode) return;
    this.before(...items);
    this.remove();
  }

  contains(node: FakeNode | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some(child => typeof child !== "string" && child.contains(node));
  }

  matches(selector: string): boolean {
    return selector.split(",").map(part => part.trim()).filter(Boolean).some(part => {
      if (part.startsWith(".")) return this.classList.contains(part.slice(1));
      if (part.startsWith("#")) return this.getAttribute("id") === part.slice(1);
      const attr = /^([a-z0-9]+)?\[([^=\]]+)(?:="([^"]*)")?\]$/i.exec(part);
      if (attr) {
        if (attr[1] && this.tagName !== attr[1].toUpperCase()) return false;
        if (attr[2] === "data-vod-id") {
          const actual = this.dataset.vodId ?? this.getAttribute("data-vod-id");
          return attr[3] === undefined ? actual !== undefined && actual !== null : actual === attr[3];
        }
        const dataKey = attr[2].startsWith("data-")
          ? attr[2].slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase())
          : null;
        const actual = this.getAttribute(attr[2]) ?? (dataKey ? this.dataset[dataKey] : null);
        return attr[3] === undefined ? actual !== null && actual !== undefined : actual === attr[3];
      }
      return this.tagName === part.toUpperCase();
    });
  }

  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] || null;
  }

  querySelectorAll(selector: string): FakeNode[] {
    const found: FakeNode[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.children) {
        if (typeof child === "string") continue;
        if (child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  showModal() { this.open = true; }
  close() { this.open = false; }

  closest(selector: string): FakeNode | null {
    let cursor: FakeNode | null = this;
    while (cursor) {
      if (cursor.matches(selector)) return cursor;
      cursor = cursor.parentNode;
    }
    return null;
  }

  focus() { this.focused = true; }
  blur() { this.focused = false; }
  scrollIntoView() { /* no-op */ }
  pause() { this.paused = true; this.pauseCount += 1; }
  play() { this.paused = false; this.playCount += 1; return Promise.resolve(); }
  load() { this.loadCount += 1; }
}

class FakeDocument extends EventTarget {
  hidden = false;
  visibilityState = "visible";
  defaultView: FakeWindow | null = null;
  activeElement: FakeNode | null = null;
  documentElement: FakeNode;
  body: FakeNode;

  constructor() {
    super();
    this.documentElement = new FakeNode("html");
    this.documentElement.ownerDocument = this;
    this.documentElement.markConnected();
    this.body = new FakeNode("body");
    this.body.ownerDocument = this;
    this.body.markConnected();
    this.documentElement.append(this.body);
  }

  createElement(tag: string) {
    const node = new FakeNode(tag);
    node.ownerDocument = this;
    return node;
  }

  getElementById(id: string): FakeNode | null {
    return this.querySelector("#" + id);
  }

  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] || null;
  }

  querySelectorAll(selector: string): FakeNode[] {
    const groups = selector.split(",").map(part => part.trim()).filter(Boolean);
    const found: FakeNode[] = [];
    const matchesChain = (node: FakeNode, chain: string[]): boolean => {
      if (!node.matches(chain[chain.length - 1])) return false;
      let ancestor = node.parentNode;
      for (let index = chain.length - 2; index >= 0; index -= 1) {
        while (ancestor && !ancestor.matches(chain[index])) ancestor = ancestor.parentNode;
        if (!ancestor) return false;
        ancestor = ancestor.parentNode;
      }
      return true;
    };
    const walk = (node: FakeNode) => {
      for (const child of node.children) {
        if (typeof child === "string") continue;
        for (const group of groups) {
          if (matchesChain(child, group.split(/\s+/))) {
            found.push(child);
            break;
          }
        }
        walk(child);
      }
    };
    walk(this.documentElement);
    return found;
  }
}

class FakeWindow extends EventTarget {
  document: FakeDocument;
  localStorage: ReturnType<typeof createStorage>;
  scrollY = 0;
  scrollTo = vi.fn();
  Hls: unknown = null;
  history!: FakeHistory;

  constructor(doc: FakeDocument, storage: ReturnType<typeof createStorage>) {
    super();
    this.document = doc;
    this.localStorage = storage;
    doc.defaultView = this;
  }
}

class FakeHistory {
  state: unknown = null;
  entries: Array<{ state: unknown }> = [{ state: null }];
  index = 0;
  private readonly win: FakeWindow;

  constructor(win: FakeWindow) {
    this.win = win;
  }

  pushState(state: unknown) {
    this.entries = this.entries.slice(0, this.index + 1);
    this.entries.push({ state });
    this.index += 1;
    this.state = state;
  }

  replaceState(state: unknown) {
    this.entries[this.index].state = state;
    this.state = state;
  }

  back() {
    this.go(-1);
  }

  forward() {
    this.go(1);
  }

  go(delta: number) {
    const next = this.index + delta;
    if (next < 0 || next >= this.entries.length) return;
    this.index = next;
    this.state = this.entries[next].state;
    this.win.dispatchEvent(new Event("popstate"));
  }
}

function createStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.has(key) ? values.get(key)! : null,
    setItem: (key: string, value: string) => { values.set(String(key), String(value)); },
    removeItem: (key: string) => { values.delete(String(key)); },
    clear: () => values.clear(),
  };
}

function fakeH(tag: string, attrs?: Record<string, unknown> | null, ...children: unknown[]) {
  const node = new FakeNode(tag);
  node.ownerDocument = (globalThis as any).document || null;
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = String(value);
    else if (key === "text") node.textContent = String(value);
    else if (key === "dataset") node.dataset = {...(value as Record<string, string>)};
    else if (key === "on") {
      for (const [event, handler] of Object.entries(value as Record<string, EventListener>)) {
        node.addEventListener(event, handler);
      }
    } else if (key === "value") {
      node.value = String(value);
      node.setAttribute("value", value);
    } else if (key === "hidden") node.hidden = Boolean(value);
    else if (key === "disabled") node.disabled = Boolean(value);
    else if (key === "selected") {
      node.selected = Boolean(value);
      if (value) node.setAttribute("selected", "");
    } else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, String(value));
  }
  node.append(...children);
  return node;
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean | undefined): FakeNode[] {
  const matches: FakeNode[] = [];
  const walk = (node: FakeNode) => {
    if (predicate(node)) matches.push(node);
    for (const child of node.children) if (typeof child !== "string") walk(child);
  };
  walk(root);
  return matches;
}

function findClass(root: FakeNode, name: string): FakeNode[] {
  return findAll(root, node => node.classList.contains(name));
}

function findButton(root: FakeNode, text: string): FakeNode | undefined {
  return findAll(root, node => node.tagName === "BUTTON" && node.textContent.trim() === text)[0];
}

async function flush(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function createMediaHarness() {
  const doc = new FakeDocument();
  const storage = createStorage();
  const win = new FakeWindow(doc, storage);
  class FakeHls extends EventTarget {
    static instances: FakeHls[] = [];
    static Events = {ERROR: "hlsError", MANIFEST_PARSED: "hlsManifestParsed"};
    static isSupported() { return true; }
    handlers = new Map<string, Array<(event: unknown, data: any) => void>>();
    destroy = vi.fn();
    attachMedia = vi.fn();
    loadSource = vi.fn((url: string) => { this.url = url; });
    url = "";
    constructor(public config: Record<string, unknown>) {
      super();
      FakeHls.instances.push(this);
    }
    on(event: string, handler: (event: unknown, data: any) => void) {
      const list = this.handlers.get(event) || [];
      list.push(handler);
      this.handlers.set(event, list);
    }
    emit(event: string, data?: unknown) {
      for (const handler of this.handlers.get(event) || []) handler({}, data);
    }
  }
  win.Hls = FakeHls;
  const dispose = vi.fn();
  const enhancePlayerImpl = vi.fn((video: FakeNode, _options?: Record<string, unknown>) => {
    video.dataset.enhanced = "1";
    return dispose;
  });
  return {doc, storage, win, FakeHls, dispose, enhancePlayerImpl};
}

function createPrivateView(
  api: ReturnType<typeof vi.fn>,
  harness = createMediaHarness(),
  BroadcastChannelImpl: unknown = null,
) {
  const root = new FakeNode("main");
  root.markConnected();
  const container = new FakeNode("div");
  const normalList = new FakeNode("div");
  normalList.textContent = "普通点播列表";
  const normalSearch = new FakeNode("form");
  root.append(container, normalList, normalSearch);
  const view = mountPrivateVod({
    root,
    container,
    h: fakeH,
    api,
    normalNodes: [normalList, normalSearch],
    documentRef: harness.doc,
    windowRef: harness.win,
    enhancePlayerImpl: harness.enhancePlayerImpl,
    BroadcastChannelImpl,
  });
  mountedViews.push(view);
  return {root, container, normalList, normalSearch, view, harness};
}

const mountedViews: any[] = [];

async function openUnlockedDetail(api: ReturnType<typeof vi.fn>, harness = createMediaHarness()) {
  const ctx = createPrivateView(api, harness);
  await flush();
  ctx.view.entry.dispatchEvent(new Event("click"));
  const pin = findAll(ctx.view.dialog!, node => node.getAttribute("class")?.includes("vprivacy-pin") === true)[0];
  pin.value = "123456";
  pin.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
  await flush();
  const select = findAll(ctx.view.zone, node => node.getAttribute("aria-label") === "选择隐私片源")[0];
  select.value = "s1";
  select.dispatchEvent(new Event("change"));
  await flush();
  const card = findAll(ctx.view.zone, node => node.classList.contains("vprivate-card"))[0];
  card.dispatchEvent(new Event("click"));
  await flush();
  return ctx;
}

function baseApi(options: {unlockStatus?: Record<string, unknown>; privateList?: Record<string, unknown>; privateDetailPic?: string} = {}) {
  return vi.fn(async (path: string, init?: Record<string, any>) => {
    if (path === "/api/privacy" && (!init || !init.method || init.method === "GET")) {
      return {pinSet: true, unlocked: false, idleMinutes: 15};
    }
    if (path === "/api/privacy" && init?.method === "POST") {
      if (init.body.action === "unlock") {
        return options.unlockStatus || {
          pinSet: true, unlocked: true, idleMinutes: 15,
          expiresAt: Date.now() + 15 * 60 * 1000,
        };
      }
      if (init.body.action === "lock") return {ok: true};
      if (init.body.action === "touch") return {
        pinSet: true, unlocked: true, idleMinutes: 15,
        expiresAt: Date.now() + 15 * 60 * 1000,
      };
    }
    if (path === "/api/vod/sources?private=1") {
      return {
        sources: [
          {id: "s1", name: "隐私来源一", rating: "adult", privateEnabled: true},
          {id: "s2", name: "隐私来源二", rating: "mixed", privateEnabled: true},
        ],
      };
    }
    if (path.startsWith("/api/vod?private=1&source=s1&id=s1-1")) {
      return {
        id: "s1-1", name: "隐私影片", year: 2026, type: "电影", desc: "仅当前来源可见",
        pic: options.privateDetailPic || "",
        episodes: ["第1集", "第2集"], source: "s1", options: [{id: "s1-1", source: "s1"}],
      };
    }
    if (path.startsWith("/api/vod?private=1&source=s1")) {
      return options.privateList || {
        categories: [{id: "cat1", name: "隐私分类"}],
        list: [{id: "s1-1", name: "隐私影片", year: 2026, type: "电影"}],
        more: true,
      };
    }
    if (path === "/api/play" && init?.method === "POST") {
      return {leaseId: "lease-1", url: "/p/protected-top-token", lineIndex: 0};
    }
    if (path === "/api/play/stop") return {ok: true};
    throw new Error("unexpected request " + path);
  });
}

afterEach(() => {
  for (const view of mountedViews.splice(0)) {
    try { view.destroy(); } catch { /* ignore cleanup after failed assertions */ }
  }
  try { privacyModule.clearPrivacyAccess(); } catch { /* ignore */ }
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("VOD content and privacy", () => {
  it("starts with the privacy zone hidden and renders status from /api/privacy", async () => {
    const api = vi.fn(async (path: string) => {
      if (path === "/api/privacy") return {pinSet: true, unlocked: false, idleMinutes: 15};
      throw new Error("unexpected request " + path);
    });
    const {view, harness} = createPrivateView(api as any);
    expect(view.zone.hidden).toBe(true);
    expect(view.zone.children).toHaveLength(0);
    await flush();
    const status = findClass(view.bar, "vprivacy-status")[0];
    expect(status.textContent).toContain("已设置 PIN");
    expect(status.textContent).toContain("已锁定");
    expect(view.entry.getAttribute("role")).toBe("switch");
    expect(view.entry.getAttribute("aria-checked")).toBe("false");
    expect(view.entry.textContent).toContain("隐私");
    expect(view.entry.textContent).not.toContain("内容与隐私");
    expect(view.dialog).toBeNull();
    expect(view.zone.hidden).toBe(true);
    expect(api).toHaveBeenCalledWith("/api/privacy", expect.objectContaining({
      redirectOn401: false,
      signal: expect.any(AbortSignal),
    }));
    expect(harness.doc.hidden).toBe(false);
  });

  it("opens an accessible six-digit PIN dialog, validates input and returns focus on cancel", async () => {
    const api = baseApi();
    const {view, harness} = createPrivateView(api as any);
    await flush();
    view.entry.dispatchEvent(new Event("click"));
    const dialog = view.dialog!;
    expect(dialog.tagName).toBe("DIALOG");
    expect(dialog.open).toBe(true);
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const titleId = dialog.getAttribute("aria-labelledby");
    const hintId = dialog.getAttribute("aria-describedby");
    expect(titleId).toBeTruthy();
    expect(hintId).toBeTruthy();
    expect(dialog.querySelector("#" + titleId!)?.textContent).toContain("开启隐私模式");
    expect(dialog.querySelector("#" + hintId!)?.textContent).toContain("不会保存到浏览器存储");
    const pin = findAll(dialog, node => node.getAttribute("class")?.includes("vprivacy-pin"))[0];
    expect(pin).toBeTruthy();
    expect(pin.getAttribute("inputmode")).toBe("numeric");
    expect(pin.getAttribute("maxlength")).toBe("6");
    expect(pin.getAttribute("autocomplete")).toBe("off");
    expect(pin.getAttribute("type")).toBe("text");
    expect(pin.getAttribute("name")).toBeNull();
    expect(pin.focused).toBe(true);
    expect(pin.closest("form")!.getAttribute("novalidate")).toBe("");

    pin.value = "12ab";
    pin.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush();
    expect(api.mock.calls.some(([, init]) => init?.body?.action === "unlock")).toBe(false);
    expect(pin.getAttribute("aria-invalid")).toBe("true");
    expect(pin.value).toBe("");
    const error = findClass(dialog, "vprivacy-error")[0];
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("六位数字 PIN");
    expect(pin.focused).toBe(true);

    dialog.dispatchEvent(new Event("cancel", {cancelable: true}));
    await flush();
    expect(dialog.open).toBe(false);
    expect(view.dialog).toBeNull();
    expect(view.entry.focused).toBe(true);
    expect(harness.storage.values.size).toBe(0);
  });

  it("explains the admin setup path when no privacy PIN exists", async () => {
    const api = vi.fn(async (path: string) => {
      if (path === "/api/privacy") return {pinSet: false, unlocked: false, idleMinutes: 15};
      throw new Error("unexpected request " + path);
    });
    const {view} = createPrivateView(api as any);
    await flush();
    expect(view.entry.getAttribute("aria-checked")).toBe("false");
    expect(view.entry.getAttribute("aria-busy")).toBeNull();
    view.entry.dispatchEvent(new Event("click"));
    expect(view.dialog?.open).toBe(true);
    expect(view.dialog?.textContent).toContain("尚未设置隐私 PIN");
    expect(view.dialog?.textContent).toContain("来源管理 → 点播源 → 内容与隐私");
    expect(findAll(view.dialog!, node => node.getAttribute("type") === "password")).toHaveLength(0);
    findButton(view.dialog!, "知道了")!.dispatchEvent(new Event("click"));
    expect(view.dialog).toBeNull();
    expect(view.entry.focused).toBe(true);
  });

  it("unlocks with a six-digit PIN and keeps private browsing single-source and isolated", async () => {
    const api = baseApi();
    const {view, normalList, normalSearch} = createPrivateView(api as any);
    await flush();
    view.entry.dispatchEvent(new Event("click"));
    expect(view.dialog?.open).toBe(true);
    expect(view.entry.getAttribute("aria-checked")).toBe("false");
    const pin = findAll(view.dialog!, node => node.getAttribute("class")?.includes("vprivacy-pin"))[0];
    pin.value = "123456";
    pin.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush();

    expect(view.dialog).toBeNull();
    expect(view.entry.getAttribute("aria-checked")).toBe("true");
    expect(api).toHaveBeenCalledWith("/api/privacy", expect.objectContaining({
      method: "POST", body: {action: "unlock", pin: "123456"}, redirectOn401: false,
    }));
    expect(view.zone.hidden).toBe(false);
    expect(normalList.hidden).toBe(true);
    expect(normalSearch.hidden).toBe(true);
    expect(normalList.textContent).toBe("普通点播列表");
    expect(api).toHaveBeenCalledWith("/api/vod/sources?private=1", expect.objectContaining({
      signal: expect.any(AbortSignal),
    }));

    const sourceSelect = findAll(view.zone, node => node.getAttribute("aria-label") === "选择隐私片源")[0];
    expect(sourceSelect.textContent).toContain("隐私来源一");
    expect(sourceSelect.textContent).toContain("隐私来源二");
    sourceSelect.value = "s1";
    sourceSelect.dispatchEvent(new Event("change"));
    await flush();

    const categorySelect = findAll(view.zone, node =>
      node.getAttribute("aria-label") === "选择当前隐私片源分类")[0];
    categorySelect.value = "cat1";
    categorySelect.dispatchEvent(new Event("change"));
    await flush();

    const privateSearch = findAll(view.zone, node => node.getAttribute("aria-label") === "在隐私片源内搜索片名")[0];
    privateSearch.value = "隐私";
    privateSearch.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush();

    const card = findAll(view.zone, node => node.classList.contains("vprivate-card"))[0];
    card.dispatchEvent(new Event("click"));
    await flush();
    expect(view.zone.textContent).toContain("隐私影片");
    expect(view.zone.textContent).toContain("第1集");
    expect(findClass(view.zone, "vtmdb")).toHaveLength(0);

    const privateCalls = api.mock.calls.filter(([path]) => String(path).includes("private=1"));
    expect(privateCalls.length).toBeGreaterThanOrEqual(5);
    for (const [path, init] of privateCalls) {
      const url = new URL(String(path), "https://mytv.test");
      expect(url.searchParams.get("private")).toBe("1");
      if (url.pathname === "/api/vod") expect(url.searchParams.get("source")).toBe("s1");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(privateCalls.at(-1)?.[1]?.signal.aborted).toBe(false);
    const vodCalls = api.mock.calls.map(([path]) => String(path)).filter(path => path.startsWith("/api/vod"));
    expect(vodCalls.some(path => path.startsWith("/api/vod?private=1") && !path.includes("source=s1"))).toBe(false);
    expect(api.mock.calls.some(([path]) => String(path).includes("relatedTo") ||
      String(path).includes("/api/vod/meta"))).toBe(false);
  });

  it("私有卡片与详情只使用服务端签发的同源令牌图片，锁定后移除 img 并清空 src", async () => {
    const cardProxy = "/api/vod/image/private?token=card-payload.signature";
    const detailProxy = "/api/vod/image/private?token=detail-payload.signature";
    const api = baseApi({
      privateList: {
        categories: [{id: "cat1", name: "隐私分类"}],
        list: [{id: "s1-1", name: "隐私影片", year: 2026, type: "电影", pic: cardProxy}],
        more: false,
      },
      privateDetailPic: detailProxy,
    });
    const {view} = createPrivateView(api as any);
    await flush();
    view.entry.dispatchEvent(new Event("click"));
    const pin = findAll(view.dialog!, node => node.getAttribute("class")?.includes("vprivacy-pin"))[0];
    pin.value = "123456";
    pin.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush();
    const select = findAll(view.zone, node => node.getAttribute("aria-label") === "选择隐私片源")[0];
    select.value = "s1";
    select.dispatchEvent(new Event("change"));
    await flush();

    const card = findAll(view.zone, node => node.classList.contains("vprivate-card"))[0];
    const cardImg = findAll(card, node => node.tagName === "IMG")[0];
    expect(cardImg).toBeTruthy();
    const cardSrc = cardImg.getAttribute("src") || "";
    expect(cardSrc).toBe(cardProxy);
    expect(cardSrc.startsWith("https://")).toBe(false);
    const cardUrl = new URL(cardSrc, "https://mytv.test");
    expect([...cardUrl.searchParams.keys()]).toEqual(["token"]);
    expect(cardUrl.searchParams.get("token")).toBe("card-payload.signature");
    expect(cardUrl.searchParams.has("url")).toBe(false);

    card.dispatchEvent(new Event("click"));
    await flush();
    const detailImg = findAll(view.zone, node => node.tagName === "IMG")[0];
    expect(detailImg).toBeTruthy();
    const detailSrc = detailImg.getAttribute("src") || "";
    expect(detailSrc).toBe(detailProxy);
    expect(detailSrc.startsWith("https://")).toBe(false);
    const detailUrl = new URL(detailSrc, "https://mytv.test");
    expect([...detailUrl.searchParams.keys()]).toEqual(["token"]);
    expect(detailUrl.searchParams.get("token")).toBe("detail-payload.signature");
    for (const img of findAll(view.zone, node => node.tagName === "IMG")) {
      expect(String(img.getAttribute("src") || "").startsWith("https://")).toBe(false);
    }

    view.entry.dispatchEvent(new Event("click"));
    await flush();
    expect(view.entry.getAttribute("aria-checked")).toBe("false");
    expect(view.zone.children).toHaveLength(0);
    expect(cardImg.getAttribute("src")).toBeNull();
    expect(detailImg.getAttribute("src")).toBeNull();
    expect(cardImg.removedAttributes).toContain("src");
    expect(detailImg.removedAttributes).toContain("src");
    expect(findAll(view.zone, node => node.tagName === "IMG")).toHaveLength(0);
  });

  it("前端不自行拼装裸 url 图片代理，旧的第三方 HTTPS 海报不会进入 DOM", async () => {
    const rawPoster = "https://third.example/raw-poster.jpg";
    const api = baseApi({
      privateList: {
        categories: [{id: "cat1", name: "隐私分类"}],
        list: [{id: "s1-1", name: "隐私影片", year: 2026, type: "电影", pic: rawPoster}],
        more: false,
      },
      privateDetailPic: rawPoster,
    });
    const {view} = createPrivateView(api as any);
    await flush();
    view.entry.dispatchEvent(new Event("click"));
    const pin = findAll(view.dialog!, node => node.getAttribute("class")?.includes("vprivacy-pin"))[0];
    pin.value = "123456";
    pin.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush();
    const select = findAll(view.zone, node => node.getAttribute("aria-label") === "选择隐私片源")[0];
    select.value = "s1";
    select.dispatchEvent(new Event("change"));
    await flush();

    expect(findAll(view.zone, node => node.tagName === "IMG")).toHaveLength(0);
    expect(view.zone.textContent).not.toContain("third.example");
    const card = findAll(view.zone, node => node.classList.contains("vprivate-card"))[0];
    expect(findAll(card, node => node.tagName === "IMG")).toHaveLength(0);
    card.dispatchEvent(new Event("click"));
    await flush();
    expect(findAll(view.zone, node => node.tagName === "IMG")).toHaveLength(0);
    expect(view.zone.textContent).not.toContain("third.example");
  });

  it("真实 createRemote 仅阻止私密/锁定私密视频，未进入私密视图的普通 /vod 视频仍可控", async () => {
    const harness = createMediaHarness();
    const doc = harness.doc;
    const win = harness.win;
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("location", {pathname: "/vod"});
    try {
      const api = baseApi();
      const ctx = await openUnlockedDetail(api as any, harness);
      doc.documentElement.append(ctx.root);
      findButton(ctx.view.zone, "第1集")!.dispatchEvent(new Event("click"));
      await flush();
      const privateVideo = findAll(ctx.view.zone, node => node.tagName === "VIDEO")[0];
      expect(privateVideo).toBeTruthy();
      expect(privateVideo.isConnected).toBe(true);
      expect(privateVideo.getAttribute("data-remote-blocked")).toBe("1");
      expect(ctx.root.dataset.mytvRemoteGate).toBe("blocked");
      privateVideo.volume = 0.5;
      privateVideo.currentTime = 10;
      const before = {
        paused: privateVideo.paused,
        playCount: privateVideo.playCount,
        volume: privateVideo.volume,
        muted: privateVideo.muted,
        currentTime: privateVideo.currentTime,
      };

      let sent = false;
      const remoteApi = vi.fn(async (path: string, init?: Record<string, any>) => {
        expect(path).toBe("/api/remote");
        const action = init?.body?.action;
        if (action === "open") return {token: "host-token", code: "123456"};
        if (action === "poll") {
          if (!sent) {
            sent = true;
            return {
              paired: true,
              events: ["play", "pause", "volumeUp", "volumeDown", "forward", "back"]
                .map((action, index) => ({seq: index + 1, action})),
            };
          }
          return {paired: true, events: []};
        }
        return {ok: true};
      });
      const remote = createRemote(fakeH, remoteApi, vi.fn(), vi.fn());
      try {
        remote.open();
        await flush();
        findButton(doc.body, "在这台电脑上生成配对码")!.dispatchEvent(new Event("click"));
        await flush(20);
        expect(sent).toBe(true);
        expect(privateVideo.paused).toBe(before.paused);
        expect(privateVideo.playCount).toBe(before.playCount);
        expect(privateVideo.volume).toBe(before.volume);
        expect(privateVideo.muted).toBe(before.muted);
        expect(privateVideo.currentTime).toBe(before.currentTime);
      } finally {
        remote.dispose();
      }

      // Locking clears the private DOM and removes the whole-page gate. A
      // normal /vod player must remain controllable with a PIN configured and
      // locked; the removed private video itself is no longer connected/usable.
      ctx.view.entry.dispatchEvent(new Event("click"));
      await flush();
      expect(ctx.root.dataset.mytvRemoteGate).toBeUndefined();
      expect(ctx.view.zone.children).toHaveLength(0);
      expect(privateVideo.isConnected).toBe(false);
      expect(privateVideo.getAttribute("src")).toBeNull();

      const ordinaryVideo = doc.createElement("video");
      ordinaryVideo.setAttribute("id", "video-player");
      ordinaryVideo.markConnected();
      ordinaryVideo.volume = 0.5;
      ordinaryVideo.currentTime = 10;
      doc.body.append(ordinaryVideo);
      let sentOrdinary = false;
      const ordinaryApi = vi.fn(async (_path: string, init?: Record<string, any>) => {
        const action = init?.body?.action;
        if (action === "open") return {token: "host-normal", code: "111222"};
        if (action === "poll") {
          if (!sentOrdinary) {
            sentOrdinary = true;
            return {
              paired: true,
              events: [
                {seq: 1, action: "play"},
                {seq: 2, action: "volumeUp"},
                {seq: 3, action: "forward"},
              ],
            };
          }
          return {paired: true, events: []};
        }
        return {ok: true};
      });
      const ordinaryRemote = createRemote(fakeH, ordinaryApi, vi.fn(), vi.fn());
      try {
        ordinaryRemote.open();
        await flush();
        findButton(doc.body, "在这台电脑上生成配对码")!.dispatchEvent(new Event("click"));
        await flush(20);
        expect(sentOrdinary).toBe(true);
        expect(ordinaryVideo.playCount).toBe(1);
        expect(ordinaryVideo.paused).toBe(false);
        expect(ordinaryVideo.volume).toBeCloseTo(0.6, 5);
        expect(ordinaryVideo.currentTime).toBe(25);
      } finally {
        ordinaryRemote.dispose();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows a PIN error without redirecting or logging out when unlock returns 401", async () => {
    let unauthorizedLogouts = 0;
    const api = vi.fn(async (path: string, init?: Record<string, any>) => {
      if (path === "/api/privacy" && !init?.method) {
        return {pinSet: true, unlocked: false, idleMinutes: 15};
      }
      if (path === "/api/privacy" && init?.body?.action === "unlock") {
        if (init.redirectOn401 !== false) unauthorizedLogouts += 1;
        throw Object.assign(new Error("PIN 不正确"), {status: 401});
      }
      throw new Error("unexpected request " + path);
    });
    const {view} = createPrivateView(api as any);
    await flush();
    view.entry.dispatchEvent(new Event("click"));
    const dialog = view.dialog!;
    const pin = findAll(dialog, node => node.getAttribute("class")?.includes("vprivacy-pin"))[0];
    pin.value = "000000";
    pin.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush();

    expect(unauthorizedLogouts).toBe(0);
    expect(api).toHaveBeenCalledWith("/api/privacy", expect.objectContaining({
      method: "POST", body: {action: "unlock", pin: "000000"}, redirectOn401: false,
    }));
    expect(view.zone.hidden).toBe(true);
    expect(view.isUnlocked()).toBe(false);
    expect(privacyModule.getPrivacySnapshot().unlocked).toBe(false);
    expect(view.dialog).toBe(dialog);
    const error = findClass(dialog, "vprivacy-error")[0];
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("PIN 不正确");
    expect(pin.disabled).toBe(false);
    expect(pin.getAttribute("aria-invalid")).toBe("true");
    expect(findButton(dialog, "解锁")).toBeTruthy();
  });

  it("locks immediately by destroying HLS, clearing src and removing the restricted DOM", async () => {
    const harness = createMediaHarness();
    const api = baseApi();
    const {view, normalList} = await openUnlockedDetail(api as any, harness);
    const playButton = findButton(view.zone, "第1集")!;
    playButton.dispatchEvent(new Event("click"));
    await flush();

    expect(api).toHaveBeenCalledWith("/api/play", expect.objectContaining({
      method: "POST",
      body: {private: true, channelId: "vod:s1-1", lineIndex: 0},
    }));
    expect(harness.FakeHls.instances).toHaveLength(1);
    const hls = harness.FakeHls.instances[0];
    expect(hls.url).toBe("/p/protected-top-token");
    const video = findAll(view.zone, node => node.tagName === "VIDEO")[0];
    expect(video).toBeTruthy();
    expect(harness.enhancePlayerImpl).toHaveBeenCalledWith(video, expect.objectContaining({
      live: false,
      getHls: expect.any(Function),
    }));
    const requestSignals = api.mock.calls
      .filter(([path]) => String(path).includes("private=1") || path === "/api/play")
      .map(([, init]) => init?.signal)
      .filter(Boolean);
    expect(requestSignals.length).toBeGreaterThan(0);

    view.entry.dispatchEvent(new Event("click"));
    await flush();

    expect(hls.destroy).toHaveBeenCalledTimes(1);
    expect(harness.dispose).toHaveBeenCalledTimes(1);
    expect(video.pauseCount).toBeGreaterThanOrEqual(1);
    expect(video.removedAttributes).toContain("src");
    expect(video.loadCount).toBeGreaterThanOrEqual(1);
    expect(video.removed).toBe(true);
    expect(view.zone.hidden).toBe(true);
    expect(view.zone.children).toHaveLength(0);
    expect(view.isActive()).toBe(false);
    expect(view.isUnlocked()).toBe(false);
    expect(view.entry.getAttribute("aria-checked")).toBe("false");
    expect(view.getState().unlocked).toBe(false);
    expect(normalList.hidden).toBe(false);
    expect(api).toHaveBeenCalledWith("/api/privacy", expect.objectContaining({
      method: "POST", body: {action: "lock"}, keepalive: false, redirectOn401: false,
    }));
    expect(api).toHaveBeenCalledWith("/api/play/stop", expect.objectContaining({
      method: "POST", body: {leaseId: "lease-1"},
    }));
    for (const signal of requestSignals) expect(signal.aborted).toBe(true);
  });

  it("treats a fatal 403 from private HLS playback as a lock event", async () => {
    const harness = createMediaHarness();
    const api = baseApi();
    const {view} = await openUnlockedDetail(api as any, harness);
    findButton(view.zone, "第1集")!.dispatchEvent(new Event("click"));
    await flush();
    const hls = harness.FakeHls.instances[0];
    const video = findAll(view.zone, node => node.tagName === "VIDEO")[0];
    expect(hls).toBeTruthy();

    hls.emit("hlsError", {fatal: true, response: {code: 403}});
    await flush();

    expect(view.isActive()).toBe(false);
    expect(view.isUnlocked()).toBe(false);
    expect(view.zone.hidden).toBe(true);
    expect(view.zone.children).toHaveLength(0);
    expect(hls.destroy).toHaveBeenCalledTimes(1);
    expect(harness.dispose).toHaveBeenCalledTimes(1);
    expect(video.removed).toBe(true);
  });

  it("aborts and ignores a stale private response that arrives after locking", async () => {
    let resolveSources!: (value: Record<string, unknown>) => void;
    const pendingSources = new Promise<Record<string, unknown>>(resolve => { resolveSources = resolve; });
    const api = baseApi();
    const original = api.getMockImplementation()!;
    api.mockImplementation(async (path: string, init?: Record<string, any>) => {
      if (path === "/api/vod/sources?private=1") return pendingSources;
      return original(path, init);
    });
    const {view} = createPrivateView(api as any);
    await flush();
    view.entry.dispatchEvent(new Event("click"));
    const pin = findAll(view.dialog!, node => node.getAttribute("class")?.includes("vprivacy-pin"))[0];
    pin.value = "654321";
    pin.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush();

    const sourceCall = api.mock.calls.find(([path]) => path === "/api/vod/sources?private=1");
    const signal = sourceCall?.[1]?.signal as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(view.isActive()).toBe(true);

    view.lock({notify: false, broadcast: true, reason: "manual"});
    expect(signal.aborted).toBe(true);
    expect(view.zone.hidden).toBe(true);
    resolveSources({sources: [{id: "late", name: "迟到来源"}]});
    await flush(20);

    expect(view.zone.hidden).toBe(true);
    expect(view.zone.children).toHaveLength(0);
    expect(view.zone.textContent).not.toContain("迟到来源");
    expect(findAll(view.zone, node => node.getAttribute("aria-label") === "选择隐私片源")).toHaveLength(0);
  });

  it("ignores a late unlock response after a visibility lock", async () => {
    let resolveUnlock!: (value: Record<string, unknown>) => void;
    const pendingUnlock = new Promise<Record<string, unknown>>(resolve => { resolveUnlock = resolve; });
    const api = vi.fn(async (path: string, init?: Record<string, any>) => {
      if (path === "/api/privacy" && !init?.method) return {pinSet: true, unlocked: false, idleMinutes: 15};
      if (path === "/api/privacy" && init?.body?.action === "unlock") return pendingUnlock;
      if (path === "/api/privacy" && init?.body?.action === "lock") return {ok: true};
      throw new Error("unexpected request " + path);
    });
    const {view, harness} = createPrivateView(api as any);
    await flush();
    view.entry.dispatchEvent(new Event("click"));
    const pin = findAll(view.dialog!, node => node.getAttribute("class")?.includes("vprivacy-pin"))[0];
    pin.value = "123456";
    pin.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    const unlockCall = api.mock.calls.find(([, init]) => init?.body?.action === "unlock");
    const signal = unlockCall?.[1]?.signal as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);

    harness.doc.hidden = true;
    harness.doc.visibilityState = "hidden";
    harness.doc.dispatchEvent(new Event("visibilitychange"));
    expect(signal.aborted).toBe(true);
    resolveUnlock({pinSet: true, unlocked: true, idleMinutes: 15, expiresAt: Date.now() + 900000});
    await flush(20);

    expect(view.zone.hidden).toBe(true);
    expect(view.zone.children).toHaveLength(0);
    expect(view.isUnlocked()).toBe(false);
    expect(view.getState().unlocked).toBe(false);
    expect(privacyModule.getPrivacySnapshot().unlocked).toBe(false);
    expect(view.dialog).toBeNull();
  });

  it("locks and clears DOM when a restricted request returns 403", async () => {
    const api = baseApi();
    const original = api.getMockImplementation()!;
    api.mockImplementation(async (path: string, init?: Record<string, any>) => {
      if (String(path).startsWith("/api/vod?private=1&source=s1")) {
        throw Object.assign(new Error("forbidden"), {status: 403});
      }
      return original(path, init);
    });
    const {view, normalList} = createPrivateView(api as any);
    await flush();
    view.entry.dispatchEvent(new Event("click"));
    const pin = findAll(view.dialog!, node => node.getAttribute("class")?.includes("vprivacy-pin"))[0];
    pin.value = "123456";
    pin.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush();
    const select = findAll(view.zone, node => node.getAttribute("aria-label") === "选择隐私片源")[0];
    select.value = "s1";
    select.dispatchEvent(new Event("change"));
    await flush(20);

    expect(view.zone.hidden).toBe(true);
    expect(view.zone.children).toHaveLength(0);
    expect(view.isActive()).toBe(false);
    expect(view.isUnlocked()).toBe(false);
    expect(normalList.hidden).toBe(false);
  });

  it("broadcasts only non-sensitive lock events and obeys locks from other tabs", async () => {
    class FakeBroadcastChannel {
      static instances: FakeBroadcastChannel[] = [];
      listeners: Array<(event: {data: unknown}) => void> = [];
      postMessage = vi.fn();
      close = vi.fn();
      constructor(public name: string) { FakeBroadcastChannel.instances.push(this); }
      addEventListener(type: string, listener: (event: {data: unknown}) => void) {
        if (type === "message") this.listeners.push(listener);
      }
      removeEventListener(type: string, listener: (event: {data: unknown}) => void) {
        if (type === "message") this.listeners = this.listeners.filter(item => item !== listener);
      }
      emit(data: unknown) {
        for (const listener of this.listeners) listener({data});
      }
    }
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const api = vi.fn(async (path: string, init?: Record<string, any>) => {
      if (path === "/api/privacy" && !init?.method) {
        return {pinSet: true, unlocked: true, idleMinutes: 15, expiresAt: Date.now() + 900000};
      }
      if (path === "/api/privacy" && init?.body?.action === "lock") return {ok: true};
      if (path === "/api/vod/sources?private=1") return {sources: [{id: "s1", name: "来源一", rating: "adult", privateEnabled: true}]};
      if (path === "/api/play/stop") return {ok: true};
      throw new Error("unexpected request " + path);
    });
    const {view, harness} = createPrivateView(api as any, createMediaHarness(), FakeBroadcastChannel);
    await flush();
    view.enter();
    await flush();
    expect(view.isActive()).toBe(true);

    view.lock({notify: true, broadcast: true, reason: "manual"});
    await flush();
    const channel = FakeBroadcastChannel.instances[0];
    expect(channel.name).toBe("mytv-privacy-v1");
    const posted = channel.postMessage.mock.calls[0][0];
    expect(Object.keys(posted).sort()).toEqual(["at", "id", "type"]);
    expect(posted.type).toBe("lock");
    expect(JSON.stringify(posted)).not.toMatch(/pin|password/i);
    expect(harness.storage.values.size).toBe(0);

    await view.refresh();
    view.enter();
    await flush();
    channel.emit({type: "lock", at: Date.now(), id: "other-tab"});
    expect(view.isActive()).toBe(false);
    expect(view.entry.getAttribute("aria-checked")).toBe("false");
    expect(view.zone.hidden).toBe(true);
    expect(view.zone.children).toHaveLength(0);

    await view.refresh();
    view.enter();
    await flush();
    const storageLock = Object.assign(new Event("storage"), {
      key: "mytv.privacy.events.v1",
      newValue: JSON.stringify({type: "lock", at: Date.now(), id: "storage-tab"}),
    });
    harness.win.dispatchEvent(storageLock);
    expect(view.isActive()).toBe(false);
    expect(view.zone.children).toHaveLength(0);
  });

  it("uses a 15 minute default idle window and locks on visibility change without retrying", async () => {
    const harness = createMediaHarness();
    const now = 1_800_000_000_000;
    const api = vi.fn(async (path: string, init?: Record<string, any>) => {
      if (path === "/api/privacy" && !init?.method) return {pinSet: true, unlocked: true, idleMinutes: 15};
      if (path === "/api/privacy" && init?.method === "POST" && init.body.action === "touch") {
        return {pinSet: true, unlocked: true, idleMinutes: 15, expiresAt: now + 15 * 60 * 1000};
      }
      if (path === "/api/privacy" && init?.method === "POST" && init.body.action === "lock") return {ok: true};
      if (path === "/api/vod/sources?private=1") return {sources: [{id: "s1", name: "来源一", rating: "adult", privateEnabled: true}]};
      if (path === "/api/play/stop") return {ok: true};
      throw new Error("unexpected request " + path);
    });
    const {view, harness: media} = createPrivateView(api as any, harness);
    vi.spyOn(Date, "now").mockReturnValue(now);
    await flush();
    const state = view.getState();
    expect(state.idleMinutes).toBe(15);
    expect(state.expiresAt).toBe(now + 15 * 60 * 1000);
    expect(formatPrivacyRemaining(15 * 60 * 1000)).toBe("15:00");
    expect(normalizePrivacyStatus({unlocked: true}, now).idleMinutes).toBe(15);

    view.enter();
    await flush();
    expect(view.isActive()).toBe(true);
    media.doc.hidden = true;
    media.doc.visibilityState = "hidden";
    media.doc.dispatchEvent(new Event("visibilitychange"));
    await flush();

    expect(view.isActive()).toBe(false);
    expect(view.zone.hidden).toBe(true);
    expect(view.zone.children).toHaveLength(0);
    expect(api).toHaveBeenCalledWith("/api/privacy", expect.objectContaining({
      method: "POST", body: {action: "lock"}, keepalive: true, redirectOn401: false,
    }));
    const lockWrites = [...media.storage.values.entries()];
    expect(lockWrites).toEqual([]);
    const lockCalls = api.mock.calls.filter(([path, init]) =>
      path === "/api/privacy" && init?.method === "POST" && init?.body?.action === "lock");
    expect(lockCalls).toHaveLength(1);
    expect(JSON.stringify(lockCalls)).not.toContain("123456");
  });

  it("automatically locks and clears timers when the default idle expiry is reached", async () => {
    vi.useFakeTimers();
    const now = 1_800_000_000_000;
    vi.setSystemTime(now);
    const api = vi.fn(async (path: string, init?: Record<string, any>) => {
      if (path === "/api/privacy" && !init?.method) return {pinSet: true, unlocked: true, idleMinutes: 15};
      if (path === "/api/vod/sources?private=1") return {sources: [{id: "s1", name: "来源一", rating: "adult", privateEnabled: true}]};
      if (path === "/api/play/stop") return {ok: true};
      throw new Error("unexpected request " + path);
    });
    const {view} = createPrivateView(api as any);
    await flush();
    expect(view.getState().expiresAt).toBe(now + 15 * 60 * 1000);
    view.enter();
    await flush();
    expect(view.isActive()).toBe(true);

    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    await flush();

    expect(view.isUnlocked()).toBe(false);
    expect(view.isActive()).toBe(false);
    expect(view.entry.getAttribute("aria-checked")).toBe("false");
    expect(view.zone.hidden).toBe(true);
    expect(view.zone.children).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends a throttled touch on valid user activity and extends the idle expiry", async () => {
    vi.useFakeTimers();
    const now = 1_800_000_000_000;
    vi.setSystemTime(now);
    const touchCalls: Array<Record<string, unknown>> = [];
    const api = vi.fn(async (path: string, init?: Record<string, any>) => {
      if (path === "/api/privacy" && !init?.method) {
        return {pinSet: true, unlocked: true, idleMinutes: 15, expiresAt: now + 15 * 60 * 1000};
      }
      if (path === "/api/privacy" && init?.body?.action === "touch") {
        touchCalls.push(init.body);
        return {pinSet: true, unlocked: true, expiresAt: Date.now() + 15 * 60 * 1000};
      }
      if (path === "/api/vod/sources?private=1") return {sources: [{id: "s1", name: "来源一", rating: "adult", privateEnabled: true}]};
      if (path === "/api/play/stop") return {ok: true};
      throw new Error("unexpected request " + path);
    });
    const {root, view} = createPrivateView(api as any);
    await flush();
    view.enter();
    await flush();

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    root.dispatchEvent(new Event("pointerdown"));
    await flush();
    expect(touchCalls).toEqual([{action: "touch"}]);
    expect(api).toHaveBeenCalledWith("/api/privacy", expect.objectContaining({
      method: "POST", body: {action: "touch"}, redirectOn401: false,
    }));
    for (const [, init] of api.mock.calls.filter(([path]) => path === "/api/privacy")) {
      expect(init?.redirectOn401).toBe(false);
    }
    expect(view.getState().expiresAt).toBe(now + 25 * 60 * 1000);

    root.dispatchEvent(new Event("pointerdown"));
    await flush();
    expect(touchCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(14 * 60 * 1000);
    await flush();
    expect(view.isActive()).toBe(true);
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    await flush();
    expect(view.isActive()).toBe(false);
  });

  it("keeps normal VOD requests free of the private query parameter", async () => {
    const doc = new FakeDocument();
    const storage = createStorage();
    const win = new FakeWindow(doc, storage);
    const api = vi.fn(async (path: string) => {
      if (path === "/api/preferences") return {live: {}, vod: {}};
      if (path === "/api/privacy") return {pinSet: true, unlocked: false, idleMinutes: 15};
      if (path === "/api/vod/sources") return {sources: []};
      if (path.startsWith("/api/vod?")) return {list: [], categories: [], more: false};
      throw new Error("unexpected request " + path);
    });
    const sync = {
      list: vi.fn(() => []),
      put: vi.fn(),
      remove: vi.fn(),
      subscribe: vi.fn(() => () => {}),
      flush: vi.fn(async () => {}),
      importLegacy: vi.fn(),
    };
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("localStorage", storage);
    const root = new FakeNode("main");
    root.markConnected();
    root.ownerDocument = doc;
    const cleanup = mountVod(root, fakeH, api, "user-1", sync);
    await flush(30);

    const requests = api.mock.calls.map(([path]) => String(path));
    expect(requests).toContain("/api/privacy");
    expect(requests).toContain("/api/vod/sources");
    expect(requests.some(path => path === "/api/vod/sources?private=1")).toBe(false);
    expect(requests.filter(path => path.startsWith("/api/vod?")).length).toBeGreaterThan(0);
    for (const path of requests) {
      if (path.startsWith("/api/privacy")) continue;
      if (path.startsWith("/api/vod")) expect(path).not.toContain("private=");
    }
    const zones = findClass(root, "vprivate");
    expect(zones).toHaveLength(1);
    expect(zones[0].hidden).toBe(true);
    expect(zones[0].children).toHaveLength(0);
    const nav = findClass(root, "vtabs")[0];
    expect(nav).toBeTruthy();
    const privacySwitch = findClass(nav, "vprivacy-switch")[0];
    const favoritesTab = findButton(nav, "收藏")!;
    const historyTab = findButton(nav, "历史")!;
    expect(privacySwitch.parentNode).toBe(nav);
    const directChildren = nav.children.filter((child): child is FakeNode => typeof child !== "string");
    expect(directChildren.indexOf(privacySwitch)).toBeGreaterThanOrEqual(0);
    expect(directChildren.indexOf(privacySwitch)).toBeLessThan(directChildren.indexOf(favoritesTab));
    expect(directChildren.indexOf(favoritesTab)).toBeLessThan(directChildren.indexOf(historyTab));
    expect(findClass(nav, "vprivacy-entry")[0]?.getAttribute("role")).toBe("switch");
    expect(findClass(root, "vprivacy-panel")).toHaveLength(0);
    expect(sync.put).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({private: true}));
    cleanup();
  });

  it("keeps the compact switch in the tab row to enter and immediately lock the private zone", async () => {
    const doc = new FakeDocument();
    const storage = createStorage();
    const win = new FakeWindow(doc, storage);
    const privateApi = baseApi();
    const api = vi.fn(async (path: string, init?: Record<string, any>) => {
      if (path === "/api/preferences") return {live: {}, vod: {}};
      if (path === "/api/vod/sources") return {sources: []};
      if (path.startsWith("/api/vod?")) return {list: [], categories: [], more: false};
      return privateApi(path, init);
    });
    const sync = {
      list: vi.fn(() => []),
      put: vi.fn(),
      remove: vi.fn(),
      subscribe: vi.fn(() => () => {}),
      flush: vi.fn(async () => {}),
      importLegacy: vi.fn(),
    };
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("localStorage", storage);
    const root = new FakeNode("main");
    root.markConnected();
    root.ownerDocument = doc;
    const cleanup = mountVod(root, fakeH, api, "user-1", sync);
    await flush(30);

    const nav = findClass(root, "vtabs")[0];
    const entry = findClass(nav, "vprivacy-entry")[0];
    expect(entry.getAttribute("role")).toBe("switch");
    expect(entry.getAttribute("aria-checked")).toBe("false");
    expect(findButton(nav, "收藏")).toBeTruthy();
    expect(findButton(nav, "历史")).toBeTruthy();

    entry.dispatchEvent(new Event("click"));
    const dialog = findClass(root, "vprivacy-dialog")[0];
    expect(dialog?.open).toBe(true);
    const pin = findAll(dialog, node => node.getAttribute("class")?.includes("vprivacy-pin"))[0];
    pin.value = "123456";
    pin.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush(30);

    expect(findClass(root, "vprivacy-dialog")).toHaveLength(0);
    expect(entry.getAttribute("aria-checked")).toBe("true");
    expect(nav.classList.contains("is-private")).toBe(true);
    expect(findButton(nav, "收藏")).toBeUndefined();
    expect(findButton(nav, "历史")).toBeUndefined();
    expect(findClass(root, "vprivate")[0].hidden).toBe(false);
    for (const value of storage.values.values()) expect(value).not.toContain("123456");

    entry.dispatchEvent(new Event("click"));
    await flush(30);
    expect(entry.getAttribute("aria-checked")).toBe("false");
    expect(nav.classList.contains("is-private")).toBe(false);
    expect(findButton(nav, "收藏")).toBeTruthy();
    expect(findButton(nav, "历史")).toBeTruthy();
    expect(findClass(root, "vprivate")[0].hidden).toBe(true);
    expect(findClass(root, "vprivate")[0].children).toHaveLength(0);
    cleanup();
  });

  it("lets an admin set or reset the PIN and toggles private sources only after unlock", async () => {
    const nodes: Record<string, FakeNode> = {
      "vod-source-list": new FakeNode("div"),
      "vod-source-refresh": new FakeNode("button"),
      "vod-source-feedback": new FakeNode("p"),
    };
    const host = new FakeNode("div");
    host.append(nodes["vod-source-list"]);
    const root = new FakeNode("section");
    root.markConnected();
    root.append(host);
    const querySelector = (selector: string) => selector.startsWith("#") ? nodes[selector.slice(1)] || null : null;
    Object.defineProperty(root, "querySelector", {value: querySelector});

    let sources = [
      {id: "s1", name: "成人来源", url: "https://a.example/api.php/provide/vod/", mediaHost: "a.example", rating: "adult", enabled: false, privateEnabled: false},
      {id: "s2", name: "混合来源", url: "https://b.example/api.php/provide/vod/", mediaHost: "b.example", rating: "mixed", enabled: false, privateEnabled: true},
      {id: "s3", name: "未分级来源", url: "https://c.example/api.php/provide/vod/", mediaHost: "c.example", rating: "unknown", enabled: false, privateEnabled: false},
    ];
    const setupBodies: Array<Record<string, unknown>> = [];
    const unlockBodies: Array<Record<string, unknown>> = [];
    const patches: Array<{id: string; body: Record<string, unknown>}> = [];
    let unauthorizedLogouts = 0;
    const api = vi.fn(async (path: string, init?: Record<string, any>) => {
      if (path === "/api/admin/vod-sources" && !init) return {sources};
      if (path === "/api/privacy" && init?.body?.action === "setup") {
        setupBodies.push(init.body);
        return {ok: true};
      }
      if (path === "/api/privacy" && init?.body?.action === "unlock") {
        unlockBodies.push(init.body);
        if (init.body.pin !== "246810") {
          if (init.redirectOn401 !== false) unauthorizedLogouts += 1;
          throw Object.assign(new Error("PIN 不正确"), {status: 401});
        }
        return {pinSet: true, unlocked: true, idleMinutes: 15, expiresAt: Date.now() + 900000};
      }
      if (path.startsWith("/api/admin/vod-sources/") && init?.method === "PATCH") {
        const id = path.split("/").pop()!;
        patches.push({id, body: init.body});
        const current = sources.find(source => source.id === id)!;
        const next = {...current, ...init.body};
        if (next.rating !== "adult" && next.rating !== "mixed") next.privateEnabled = false;
        sources = sources.map(source => source.id === id ? next : source);
        return {source: next};
      }
      throw new Error("unexpected request " + path);
    });

    const cleanup = mountVodSources(root as any, {h: fakeH, apiRequest: api});
    await flush();
    const panel = findClass(host, "vod-privacy-admin")[0];
    expect(panel).toBeTruthy();
    const password = findAll(panel, node => node.getAttribute("aria-label") === "当前登录密码")[0];
    const pin = findAll(panel, node => node.getAttribute("aria-label") === "六位隐私 PIN")[0];
    const idle = findAll(panel, node => node.getAttribute("aria-label") === "空闲自动上锁时长")[0];
    expect(idle.value).toBe("15");
    password.value = "current-login-password";
    pin.value = "246810";
    password.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush();
    expect(setupBodies).toEqual([{action: "setup", password: "current-login-password", pin: "246810", idleMinutes: 15}]);
    expect(api).toHaveBeenCalledWith("/api/privacy", expect.objectContaining({
      method: "POST",
      body: {action: "setup", password: "current-login-password", pin: "246810", idleMinutes: 15},
      redirectOn401: false,
    }));
    expect(password.value).toBe("");
    expect(pin.value).toBe("");

    const adminPin = findAll(panel, node => node.getAttribute("aria-label") === "验证管理员隐私 PIN")[0];
    adminPin.value = "000000";
    adminPin.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush();
    expect(unauthorizedLogouts).toBe(0);
    expect(api).toHaveBeenCalledWith("/api/privacy", expect.objectContaining({
      method: "POST", body: {action: "unlock", pin: "000000"}, redirectOn401: false,
    }));
    expect(findAll(host, node => node.classList.contains("vod-privacy-admin-status"))[0].textContent)
      .toContain("PIN 不正确");
    expect(adminPin.value).toBe("");
    expect(findButton(host, "解锁隐私管理")!.disabled).toBe(false);

    adminPin.value = "246810";
    adminPin.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush();
    expect(unlockBodies).toEqual([
      {action: "unlock", pin: "000000"},
      {action: "unlock", pin: "246810"},
    ]);
    expect(api).toHaveBeenCalledWith("/api/privacy", expect.objectContaining({
      method: "POST", body: {action: "unlock", pin: "246810"}, redirectOn401: false,
    }));
    expect(adminPin.value).toBe("");
    expect(findAll(host, node => node.classList.contains("vod-privacy-admin-status"))[0].textContent)
      .toContain("已解锁隐私管理");

    const sourceCard = (id: string) => findAll(nodes["vod-source-list"], node =>
      node.getAttribute("data-source-id") === id)[0];
    const enablePrivate = findButton(sourceCard("s1"), "启用隐私专区");
    expect(enablePrivate).toBeTruthy();
    enablePrivate!.dispatchEvent(new Event("click"));
    await flush();
    expect(patches[0]).toEqual({id: "s1", body: {privateEnabled: true}});
    expect(sourceCard("s1").textContent).toContain("隐私专区已开启");
    expect(findButton(sourceCard("s3"), "启用隐私专区")).toBeUndefined();
    expect(sourceCard("s3").textContent).toContain("未分级不可启用");

    const rating = findAll(sourceCard("s1"), node => node.tagName === "SELECT")[0];
    rating.value = "general";
    rating.dispatchEvent(new Event("change"));
    await flush();
    expect(patches[1]).toEqual({id: "s1", body: {rating: "general"}});
    expect(findAll(sourceCard("s1"), node => node.tagName === "BUTTON" &&
      /隐私专区|需 PIN/.test(node.textContent))).toHaveLength(0);
    expect(findButton(sourceCard("s1"), "启用")).toBeTruthy();
    for (const [, init] of api.mock.calls.filter(([path]) => path === "/api/privacy")) {
      expect(init?.redirectOn401).toBe(false);
    }
    cleanup?.();
  });

  it("uses only DOM creation and text nodes in the privacy implementation", () => {
    for (const file of [
      "public/assets/vod.js",
      "public/assets/source-inspector.js",
    ]) {
      const source = readFileSync(file, "utf8");
      expect(source).not.toMatch(/innerHTML|insertAdjacentHTML/);
    }
    const sourceInspector = readFileSync("public/assets/source-inspector.js", "utf8");
    expect(sourceInspector).not.toMatch(/private-vod(?:\.js)?/);
    const importBlock = sourceInspector.match(/import\s*\{([\s\S]*?)\}\s*from\s*['"]\.\/vod\.js['"]/);
    expect(importBlock).toBeTruthy();
    const importedNames = (importBlock?.[1] || "").split(",").map(name => name.trim()).filter(Boolean);
    expect(importedNames.length).toBeGreaterThan(0);
    const vodSource = readFileSync("public/assets/vod.js", "utf8");
    const exportedNames = new Set(
      [...vodSource.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var)\s+([A-Za-z_$][\w$]*)/g)]
        .map(match => match[1]),
    );
    for (const name of importedNames) expect(exportedNames.has(name)).toBe(true);
  });
});

function createVodHistoryHarness(api: ReturnType<typeof vi.fn>, options: {catalog?: Record<string, any>} = {}) {
  const doc = new FakeDocument();
  const storage = createStorage();
  const win = new FakeWindow(doc, storage);
  win.scrollTo = vi.fn((_x: number, y: number) => { win.scrollY = Number(y) || 0; });
  const history = new FakeHistory(win);
  win.history = history;
  const sync = {
    list: vi.fn(() => []),
    put: vi.fn(),
    remove: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    flush: vi.fn(async () => {}),
    importLegacy: vi.fn(),
  };
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("localStorage", storage);
  const root = new FakeNode("main");
  root.markConnected();
  root.ownerDocument = doc;
  const catalog = options.catalog || {};
  const cleanup = mountVod(root, fakeH as any, api as any, "user-1", sync as any, catalog);
  return {doc, storage, win, history, root, sync, catalog, cleanup};
}

function listCards() {
  return [
    {id: "iq-1", name: "第一部", year: "2024", type: "电影", genres: ["动作"], rating: 8.1, source: "iq", options: [{id: "iq-1", source: "爱奇资源"}]},
    {id: "iq-2", name: "第二部", year: "2023", type: "电视剧", genres: ["剧情"], rating: 7.2, source: "iq", options: [{id: "iq-2", source: "爱奇资源"}]},
    {id: "iq-3", name: "第三部", year: "2024", type: "电影", genres: ["剧情"], rating: 9.0, source: "iq", options: [{id: "iq-3", source: "爱奇资源"}]},
  ];
}

function detailPayload(id: string) {
  const all = [...listCards(), {id: "iq-4", name: "第四部", year: "2024", type: "电影", genres: ["科幻"], rating: 8.8, source: "iq", options: [{id: "iq-4", source: "爱奇资源"}]}];
  const found = all.find(item => item.id === id) || all[0];
  return {...found, desc: "用于导航测试的影片简介", episodes: ["第1集", "第2集"]};
}

function createVodNavigationApi() {
  let grants = 0;
  let requests: Array<{path: string; init?: Record<string, any>}> = [];
  const api = vi.fn(async (path: string, init?: Record<string, any>) => {
    requests.push({path, init});
    const url = new URL(path, "https://mytv.test");
    if (url.pathname === "/api/preferences") return {live: {}, vod: {}};
    if (url.pathname === "/api/privacy") return {pinSet: true, unlocked: false, idleMinutes: 15};
    if (url.pathname === "/api/vod/sources") return {sources: [{id: "iq", name: "爱奇资源", builtin: true}]};
    if (url.pathname === "/api/play/stop") return {ok: true};
    if (url.pathname === "/api/play" && init?.method === "POST") {
      grants += 1;
      return {leaseId: `lease-${grants}`, url: `/p/media-${grants}`, lineIndex: Number(init.body?.lineIndex) || 0};
    }
    if (url.pathname === "/api/vod/meta") return {enabled: false};
    if (url.pathname === "/api/vod") {
      if (url.searchParams.has("relatedTo")) return {list: []};
      const id = url.searchParams.get("id");
      if (id) return detailPayload(id);
      const page = Number(url.searchParams.get("page") || "1");
      const cat = url.searchParams.get("cat");
      const source = url.searchParams.get("source");
      if (cat !== null || source) {
        if (page === 2) {
          return {list: [{id: "iq-4", name: "第四部", year: "2024", type: "电影", genres: ["科幻"], rating: 8.8, source: "iq", options: [{id: "iq-4", source: "爱奇资源"}]}], categories: [], more: false};
        }
        return {list: listCards(), categories: [], more: true};
      }
    }
    throw new Error("unexpected request " + path);
  });
  return {api, requests, get grants() { return grants; }};
}

describe("VOD step navigation", () => {
  it("普通筛选分页 → 详情 → 播放逐层往返，并恢复焦点、滚动与选集", async () => {
    const navApi = createVodNavigationApi();
    const harness = createVodHistoryHarness(navApi.api);
    const {doc, win, history, root} = harness;
    await flush(40);

    const more = findButton(root, "更多 ›");
    expect(more).toBeTruthy();
    win.scrollY = 420;
    doc.activeElement = more!;
    more!.dispatchEvent(new Event("click"));
    await flush(40);
    expect(history.entries.length).toBeGreaterThanOrEqual(2);
    expect(findClass(root, "vcard").map(node => node.textContent)).toHaveLength(3);

    const typeSelect = findAll(root, node => node.tagName === "SELECT" && node.getAttribute("aria-label") === "全部类型")[0];
    expect(typeSelect).toBeTruthy();
    doc.activeElement = typeSelect;
    typeSelect.value = "电影";
    typeSelect.dispatchEvent(new Event("change"));
    await flush(10);
    expect(findClass(root, "vcard").some(node => node.textContent.includes("第二部"))).toBe(false);
    expect(findClass(root, "vcard")).toHaveLength(2);

    const next = findButton(root, "下一页 ›");
    expect(next).toBeTruthy();
    win.scrollY = 120;
    doc.activeElement = next!;
    next!.dispatchEvent(new Event("click"));
    await flush(40);
    expect(findClass(root, "vpager")[0].textContent).toContain("第 2 页");
    expect(findClass(root, "vcard").some(node => node.textContent.includes("第四部"))).toBe(true);

    const card = findClass(root, "vcard").find(node => node.textContent.includes("第四部"));
    expect(card).toBeTruthy();
    win.scrollY = 280;
    doc.activeElement = card!;
    card!.dispatchEvent(new Event("click"));
    await flush(60);
    expect(findClass(root, "vintro")).toHaveLength(1);
    expect(findButton(root, "第1集")).toBeTruthy();
    expect(findClass(root, "vstage")[0].hidden).toBe(true);

    findClass(root, "vback")[0].dispatchEvent(new Event("click"));
    await flush(60);
    expect(win.history.index).toBe(3);
    expect(findClass(root, "vpager")[0].textContent).toContain("第 2 页");
    win.history.forward();
    await flush(60);
    expect(win.history.index).toBe(4);
    expect(findClass(root, "vintro")).toHaveLength(1);

    doc.activeElement = findButton(root, "第1集")!;
    findButton(root, "第1集")!.dispatchEvent(new Event("click"));
    await flush(30);
    expect(navApi.grants).toBe(1);
    expect(findClass(root, "vstage")[0].hidden).toBe(false);
    expect(win.history.index).toBe(5);

    win.history.back();
    await flush(60);
    expect(win.history.index).toBe(4);
    expect(findClass(root, "vintro")).toHaveLength(1);
    expect(findClass(root, "vstage")[0].hidden).toBe(true);
    expect(navApi.grants).toBe(1);

    win.history.back();
    await flush(60);
    expect(win.history.index).toBe(3);
    expect(findClass(root, "vpager")[0].textContent).toContain("第 2 页");
    expect(win.scrollTo).toHaveBeenCalledWith(0, 280);

    win.history.back();
    await flush(60);
    expect(win.history.index).toBe(2);
    const restoredType = findAll(root, node => node.tagName === "SELECT" && node.getAttribute("aria-label") === "全部类型")[0];
    expect(findAll(restoredType, node => node.tagName === "OPTION" && node.selected).map(node => node.value)).toContain("电影");
    expect(findClass(root, "vcard").some(node => node.textContent.includes("第二部"))).toBe(false);
    expect(win.scrollTo).toHaveBeenCalledWith(0, 120);
    expect(findButton(root, "下一页 ›")?.focused).toBe(true);

    win.history.forward();
    await flush(60);
    expect(findClass(root, "vpager")[0].textContent).toContain("第 2 页");

    win.history.forward();
    await flush(60);
    expect(findClass(root, "vintro")).toHaveLength(1);

    win.history.forward();
    await flush(60);
    expect(findClass(root, "vstage")[0].hidden).toBe(false);
    expect(navApi.grants).toBe(2);
    const playCalls = navApi.requests.filter(call => call.path === "/api/play" && call.init?.method === "POST");
    expect(playCalls).toHaveLength(2);
    expect(playCalls[1].init?.body?.leaseId).not.toBe("lease-1");
    expect(navApi.requests.some(call => call.path === "/api/play/stop" && call.init?.body?.leaseId === "lease-1")).toBe(true);
    expect(findAll(root, node => node.dataset.vodEpisode === "0")[0].classList.contains("selected")).toBe(true);

    const episode2 = findButton(root, "第2集")!;
    episode2.dispatchEvent(new Event("click"));
    await flush(30);
    expect(win.history.index).toBe(5);
    expect(history.entries).toHaveLength(6);
    expect(findAll(root, node => node.dataset.vodEpisode === "1")[0].classList.contains("selected")).toBe(true);

    win.history.back();
    await flush(60);
    expect(win.history.index).toBe(4);
    win.history.forward();
    await flush(60);
    expect(win.history.index).toBe(5);
    expect(findAll(root, node => node.dataset.vodEpisode === "1")[0].classList.contains("selected")).toBe(true);
    expect(navApi.grants).toBe(4);

    harness.cleanup();
  });

  it("来源 A → B 后退恢复 A 的分类、搜索、滚动与选择器；全部片源是独立入口", async () => {
    const requests: string[] = [];
    const api = vi.fn(async (path: string, init?: Record<string, any>) => {
      requests.push(path);
      const url = new URL(path, "https://mytv.test");
      if (url.pathname === "/api/preferences") return {live: {}, vod: {}};
      if (url.pathname === "/api/privacy") return {pinSet: true, unlocked: false, idleMinutes: 15};
      if (url.pathname === "/api/vod/sources") {
        return {sources: [
          {id: "iq", name: "爱奇资源", builtin: true},
          {id: "yt", name: "优选资源", builtin: false},
        ]};
      }
      if (url.pathname === "/api/play/stop") return {ok: true};
      if (url.pathname === "/api/vod/meta") return {enabled: false};
      if (url.pathname === "/api/vod") {
        if (url.searchParams.has("relatedTo")) return {list: []};
        const id = url.searchParams.get("id");
        if (id) return detailPayload(id);
        const source = url.searchParams.get("source");
        if (source) {
          return {
            categories: [{id: "movie", name: "电影"}],
            list: [{id: `${source}-1`, name: `${source} 影片`, year: "2024", type: "电影", source, options: [{id: `${source}-1`, source: source === "iq" ? "爱奇资源" : "优选资源"}]}],
            more: false,
          };
        }
        return {list: listCards(), categories: [], more: false};
      }
      throw new Error("unexpected request " + path);
    });
    const harness = createVodHistoryHarness(api);
    const {win, history, root} = harness;
    await flush(40);

    const sourceSelect = findAll(root, node => node.tagName === "SELECT" && node.getAttribute("aria-label") === "选择点播片源")[0];
    expect(sourceSelect).toBeTruthy();
    sourceSelect.value = "iq";
    sourceSelect.dispatchEvent(new Event("change"));
    await flush(40);
    expect(history.index).toBe(1);

    const categorySelect = findAll(root, node => node.tagName === "SELECT" && node.getAttribute("aria-label") === "选择片源分类")[0];
    categorySelect.value = "movie";
    categorySelect.dispatchEvent(new Event("change"));
    await flush(30);
    expect(history.index).toBe(2);
    const categoryAfterChange = findAll(root, node => node.tagName === "SELECT" && node.getAttribute("aria-label") === "选择片源分类")[0];
    expect(findAll(categoryAfterChange, node => node.tagName === "OPTION" && node.selected).map(node => node.value)).toContain("movie");

    sourceSelect.value = "yt";
    sourceSelect.dispatchEvent(new Event("change"));
    await flush(40);
    expect(history.index).toBe(3);
    expect(sourceSelect.value).toBe("yt");
    expect(requests.some(path => path.startsWith("/api/vod?source=yt&"))).toBe(true);

    win.history.back();
    await flush(50);
    expect(history.index).toBe(2);
    expect(sourceSelect.value).toBe("iq");
    const restoredCategory = findAll(root, node => node.tagName === "SELECT" && node.getAttribute("aria-label") === "选择片源分类")[0];
    expect(findAll(restoredCategory, node => node.tagName === "OPTION" && node.selected).map(node => node.value)).toContain("movie");

    win.history.forward();
    await flush(50);
    expect(history.index).toBe(3);
    expect(sourceSelect.value).toBe("yt");
    win.history.back();
    await flush(50);

    const search = findAll(root, node => node.tagName === "INPUT" && node.getAttribute("aria-label") === "搜索片名")[0];
    const beforeTyping = history.index;
    search.value = "尚未提交";
    search.dispatchEvent(new Event("input"));
    expect(history.index).toBe(beforeTyping);
    search.value = "iq 影片";
    search.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush(40);
    expect(history.index).toBe(3);
    expect(findAll(root, node => node.tagName === "SELECT" && node.getAttribute("aria-label") === "选择片源分类")).toHaveLength(0);
    win.scrollY = 210;

    sourceSelect.value = "yt";
    sourceSelect.dispatchEvent(new Event("change"));
    await flush(40);
    expect(history.index).toBe(4);
    expect(sourceSelect.value).toBe("yt");
    expect(requests.some(path => path.startsWith("/api/vod?source=yt&") && path.includes("q=iq+"))).toBe(true);

    win.history.back();
    await flush(50);
    expect(history.index).toBe(3);
    expect(sourceSelect.value).toBe("iq");
    expect(search.value).toBe("iq 影片");
    expect(requests.filter(path => path.startsWith("/api/vod?source=iq&")).at(-1)).toContain("q=iq+%E5%BD%B1%E7%89%87");
    expect(win.scrollTo).toHaveBeenCalledWith(0, 210);

    win.history.forward();
    await flush(50);
    expect(history.index).toBe(4);
    expect(sourceSelect.value).toBe("yt");
    win.history.back();
    await flush(50);

    search.value = "";
    search.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush(40);
    expect(history.index).toBe(4);
    const categoryAfterRestore = findAll(root, node => node.tagName === "SELECT" && node.getAttribute("aria-label") === "选择片源分类")[0];
    expect(findAll(categoryAfterRestore, node => node.tagName === "OPTION" && node.selected).map(node => node.value)).toContain("movie");

    const allSources = findButton(root, "全部来源");
    expect(allSources).toBeTruthy();
    allSources!.dispatchEvent(new Event("click"));
    await flush(50);
    expect(history.index).toBe(5);
    expect(sourceSelect.value).toBe("");
    expect(findButton(root, "全部来源")).toBeUndefined();

    win.history.back();
    await flush(50);
    expect(history.index).toBe(4);
    expect(sourceSelect.value).toBe("iq");
    harness.cleanup();
  });

  it("插件 A → B → 返回 A 逐层恢复，beforeStep/afterStep 记录内部步骤且快照不进入 history.state", async () => {
    const pluginStates = new Map<string, Record<string, any>>();
    let selectedPlugin = "";
    const restoredSnapshots: any[] = [];
    const catalog: Record<string, any> = {
      choose: vi.fn((id: string) => {
        selectedPlugin = id;
        if (id && !pluginStates.has(id)) pluginStates.set(id, {pluginId: id, query: "", page: 1, detailId: "", episode: ""});
      }),
      update: vi.fn(),
      capturePlugin: vi.fn(() => selectedPlugin ? {...(pluginStates.get(selectedPlugin) || {})} : null),
      restorePlugin: vi.fn(async (snapshot: any) => {
        restoredSnapshots.push(snapshot);
        selectedPlugin = snapshot?.pluginId || "";
        if (snapshot?.pluginId) pluginStates.set(snapshot.pluginId, {...snapshot});
      }),
    };
    const api = vi.fn(async (path: string) => {
      const url = new URL(path, "https://mytv.test");
      if (url.pathname === "/api/preferences") return {live: {}, vod: {}};
      if (url.pathname === "/api/privacy") return {pinSet: true, unlocked: false, idleMinutes: 15};
      if (url.pathname === "/api/vod/sources") return {sources: []};
      if (url.pathname === "/api/vod") return {list: listCards(), categories: [], more: false};
      if (url.pathname === "/api/play/stop") return {ok: true};
      throw new Error("unexpected request " + path);
    });
    const harness = createVodHistoryHarness(api, {catalog});
    const {win, history, root} = harness;
    await flush(40);
    const nativeSource = findAll(root, node => node.tagName === "SELECT" && node.getAttribute("aria-label") === "选择点播片源")[0];
    catalog.setPlugins([
      {id: "alpha", name: "插件 A", pluginId: "alpha.source", version: "1.0"},
      {id: "beta", name: "插件 B", pluginId: "beta.source", version: "1.0"},
    ]);

    const pluginAButton = findAll(root, node => node.tagName === "BUTTON" && node.textContent.trim() === "插件 A")[0];
    expect(pluginAButton).toBeTruthy();
    pluginAButton.dispatchEvent(new Event("click"));
    await flush(10);
    expect(history.index).toBe(1);
    expect(catalog.choose).toHaveBeenLastCalledWith("alpha");
    expect(catalog.active).toBe(true);

    expect(catalog.beforeStep()).toBe(true);
    pluginStates.set("alpha", {pluginId: "alpha", query: "科幻", page: 2, detailId: "", episode: ""});
    expect(catalog.afterStep()).toBe(true);
    expect(history.index).toBe(2);

    expect(catalog.beforeStep()).toBe(true);
    pluginStates.set("alpha", {pluginId: "alpha", query: "科幻", page: 2, detailId: "film-a", episode: ""});
    expect(catalog.afterStep()).toBe(true);
    expect(history.index).toBe(3);

    const pluginBButton = findAll(root, node => node.tagName === "BUTTON" && node.textContent.trim() === "插件 B")[0];
    expect(pluginBButton).toBeTruthy();
    pluginBButton.dispatchEvent(new Event("click"));
    await flush(10);
    expect(history.index).toBe(4);
    expect(catalog.choose).toHaveBeenLastCalledWith("beta");

    expect(catalog.beforeStep()).toBe(true);
    pluginStates.set("beta", {pluginId: "beta", query: "纪录片", page: 1, detailId: "film-b", episode: "e2"});
    expect(catalog.afterStep()).toBe(true);
    expect(history.index).toBe(5);

    win.history.back();
    await flush(20);
    expect(history.index).toBe(4);
    expect(restoredSnapshots.at(-1)).toEqual({pluginId: "beta", query: "", page: 1, detailId: "", episode: ""});

    win.history.back();
    await flush(20);
    expect(history.index).toBe(3);
    expect(restoredSnapshots.at(-1)).toEqual({pluginId: "alpha", query: "科幻", page: 2, detailId: "film-a", episode: ""});
    expect(catalog.choose).toHaveBeenCalledTimes(2);
    expect(catalog.restorePlugin).toHaveBeenCalledTimes(2);
    expect(findAll(root, node => node.tagName === "BUTTON" && node.textContent === "插件 A ▾").length).toBeGreaterThan(0);
    expect(nativeSource.value).toBe("hpp:alpha");
    expect(findButton(root, "全部来源")).toBeTruthy();

    for (const entry of history.entries.slice(1)) {
      const serialized = JSON.stringify(entry.state);
      expect(serialized).not.toContain("film-a");
      expect(serialized).not.toContain("科幻");
      expect(serialized).not.toContain("film-b");
    }

    win.history.forward();
    await flush(20);
    expect(restoredSnapshots.at(-1)).toEqual({pluginId: "beta", query: "", page: 1, detailId: "", episode: ""});
    harness.cleanup();
  });

  it("弹层先由返回关闭；进入隐私或锁定后 reset，旧历史前进后退不能恢复隐私内容", async () => {
    const privateApi = baseApi();
    const api = vi.fn(async (path: string, init?: Record<string, any>) => {
      const url = new URL(path, "https://mytv.test");
      if (url.pathname === "/api/preferences") return {live: {}, vod: {}};
      if (url.pathname === "/api/vod/sources" && !url.searchParams.has("private")) return {sources: [{id: "iq", name: "爱奇资源", builtin: true}]};
      if (url.pathname === "/api/vod/meta") return {enabled: false};
      if (url.pathname === "/api/vod" && !url.searchParams.has("private")) {
        if (url.searchParams.has("relatedTo")) return {list: []};
        const id = url.searchParams.get("id");
        if (id) return detailPayload(id);
        return {list: listCards(), categories: [], more: false};
      }
      return privateApi(path, init);
    });
    const harness = createVodHistoryHarness(api);
    const {doc, win, history, root} = harness;
    await flush(50);

    const card = findClass(root, "vcard").find(node => node.textContent.includes("第一部"));
    expect(card).toBeTruthy();
    card!.dispatchEvent(new Event("click"));
    await flush(60);
    expect(findButton(root, "第1集")).toBeTruthy();
    findButton(root, "第1集")!.dispatchEvent(new Event("click"));
    await flush(30);
    expect(history.index).toBe(2);
    expect(findClass(root, "vstage")[0].hidden).toBe(false);

    const privacyEntry = findClass(root, "vprivacy-entry")[0];
    expect(privacyEntry).toBeTruthy();
    privacyEntry.dispatchEvent(new Event("click"));
    await flush();
    expect(findClass(root, "vprivacy-dialog")[0]?.open).toBe(true);

    const beforeOverlayBack = history.index;
    win.history.back();
    await flush();
    expect(history.index).toBe(beforeOverlayBack);
    expect(findClass(root, "vprivacy-dialog")).toHaveLength(0);
    expect(findClass(root, "vstage")[0].hidden).toBe(false);

    privacyEntry.dispatchEvent(new Event("click"));
    await flush();
    const dialog = findClass(root, "vprivacy-dialog")[0];
    const pin = findAll(dialog, node => node.getAttribute("class")?.includes("vprivacy-pin"))[0];
    pin.value = "123456";
    pin.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush(60);
    expect(findClass(root, "vprivate")[0].hidden).toBe(false);
    expect(findClass(root, "vprivacy-dialog")).toHaveLength(0);

    win.history.back();
    await flush(30);
    expect(findClass(root, "vprivate")[0].hidden).toBe(false);
    expect(findClass(root, "vbody")[0].hidden).toBe(true);
    win.history.forward();
    await flush(30);
    expect(findClass(root, "vprivate")[0].hidden).toBe(false);
    expect(findClass(root, "vbody")[0].hidden).toBe(true);

    findClass(root, "vprivacy-entry")[0].dispatchEvent(new Event("click"));
    await flush(80);
    expect(findClass(root, "vprivate")[0].hidden).toBe(true);
    expect(findClass(root, "vbody")[0].hidden).toBe(false);
    expect(findAll(root, node => node.textContent.includes("隐私影片"))).toHaveLength(0);

    win.history.back();
    await flush(30);
    expect(findAll(root, node => node.textContent.includes("隐私影片"))).toHaveLength(0);
    win.history.forward();
    await flush(30);
    expect(findAll(root, node => node.textContent.includes("隐私影片"))).toHaveLength(0);

    for (const entry of history.entries) {
      expect(Object.keys((entry.state as any) || {})).toEqual(entry.state ? ["__mytvStep"] : []);
    }
    const serialized = JSON.stringify(history.entries);
    expect(serialized).not.toContain("123456");
    expect(serialized).not.toContain("隐私影片");
    expect(serialized).not.toContain("protected-top-token");
    harness.cleanup();
  });
 });

describe("VOD ordinary playback resilience", () => {
  type PlaybackRequest = {path: string; init?: Record<string, any>};
  let fixtureSeq = 0;

  function createPlaybackApi(playHandler?: (init: Record<string, any> | undefined, index: number) => any) {
    const requests: PlaybackRequest[] = [];
    const stops: string[] = [];
    let grants = 0;
    const card = {
      id: "iq-1", name: `点播播放测试 ${++fixtureSeq}`, year: "2024", type: "电影", genres: ["动作"], rating: 8.1, source: "iq",
      options: [{id: "iq-1", source: "爱奇资源"}, {id: "yt-1", source: "优选资源"}],
    };
    const api = vi.fn(async (path: string, init?: Record<string, any>) => {
      requests.push({path, init});
      const url = new URL(path, "https://mytv.test");
      if (url.pathname === "/api/preferences") return {live: {}, vod: {}};
      if (url.pathname === "/api/privacy") return {pinSet: true, unlocked: false, idleMinutes: 15};
      if (url.pathname === "/api/vod/sources") {
        return {sources: [{id: "iq", name: "爱奇资源", builtin: true}, {id: "yt", name: "优选资源", builtin: false}]};
      }
      if (url.pathname === "/api/play/stop") {
        if (init?.body?.leaseId) stops.push(String(init.body.leaseId));
        return {ok: true};
      }
      if (url.pathname === "/api/play" && init?.method === "POST") {
        grants += 1;
        if (playHandler) return playHandler(init, grants);
        return {leaseId: `lease-${grants}`, url: `/p/media-${grants}`, lineIndex: Number(init?.body?.lineIndex) || 0};
      }
      if (url.pathname === "/api/vod/meta") return {enabled: false};
      if (url.pathname === "/api/vod") {
        if (url.searchParams.has("relatedTo")) return {list: []};
        const id = url.searchParams.get("id");
        if (id) {
          const isYt = id.startsWith("yt-");
          return {...card, id, source: isYt ? "yt" : "iq", desc: "普通点播播放测试", episodes: ["第1集", "第2集"]};
        }
        return {list: [card], categories: [], more: false};
      }
      throw new Error("unexpected request " + path);
    });
    return {api, requests, stops, get grants() { return grants; }};
  }

  async function openOrdinaryPlayback(harness: ReturnType<typeof createVodHistoryHarness>, episode = "第1集") {
    await flush(60);
    const card = findClass(harness.root, "vcard")[0];
    expect(card).toBeTruthy();
    card.dispatchEvent(new Event("click"));
    await flush(80);
    const episodeButton = findButton(harness.root, episode);
    expect(episodeButton).toBeTruthy();
    episodeButton!.dispatchEvent(new Event("click"));
    await flush(30);
    const video = findAll(harness.root, node => node.tagName === "VIDEO")[0];
    expect(video).toBeTruthy();
    return video;
  }

  function mediaEvent(video: FakeNode, name: string, arg?: unknown) {
    const handler = (video as any)[`on${name}`];
    if (typeof handler === "function") handler(arg);
  }

  function playCalls(requests: PlaybackRequest[]) {
    return requests.filter(request => request.path === "/api/play" && request.init?.method === "POST");
  }

  function createFakeHlsClass() {
    return class FakeHls extends EventTarget {
      static instances: FakeHls[] = [];
      static Events = {ERROR: "hlsError", MANIFEST_PARSED: "hlsManifestParsed", FRAG_LOADED:"hlsFragLoaded"};
      static isSupported() { return true; }
      handlers = new Map<string, Array<(event: unknown, data: any) => void>>();
      destroy = vi.fn();
      attachMedia = vi.fn();
      loadSource = vi.fn((url: string) => { this.url = url; });
      url = "";
      constructor(public config: Record<string, unknown>) {
        super();
        FakeHls.instances.push(this);
      }
      on(event: string, handler: (event: unknown, data: any) => void) {
        const list = this.handlers.get(event) || [];
        list.push(handler);
        this.handlers.set(event, list);
      }
      emit(event: string, data?: unknown) {
        for (const handler of this.handlers.get(event) || []) handler({}, data);
      }
    };
  }

  it("同集失败显示显式重试并保留进度，不自动跨源且重试只申请一次授权", async () => {
    const playback = createPlaybackApi();
    const harness = createVodHistoryHarness(playback.api);
    const video = await openOrdinaryPlayback(harness);
    expect(playback.grants).toBe(1);
    expect((video as any).src).toBe("/p/media-1");

    video.duration = 120;
    video.readyState = 4;
    video.currentTime = 37;
    mediaEvent(video, "loadedmetadata");
    mediaEvent(video, "playing");
    const indexAtPlay = harness.history.index;
    const vodRequestsBefore = playback.requests.filter(request => request.path.startsWith("/api/vod")).length;

    mediaEvent(video, "error");
    await flush(20);
    expect(playback.grants).toBe(1);
    expect(playback.stops).toContain("lease-1");
    expect(playback.requests.filter(request => request.path.startsWith("/api/vod"))).toHaveLength(vodRequestsBefore);
    expect(harness.history.index).toBe(indexAtPlay);
    const retry = findButton(harness.root, "重试本集");
    expect(retry).toBeTruthy();
    expect(retry!.hidden).toBe(false);
    const status = findClass(harness.root, "vnote").find(node => node.textContent.includes("重试本集"));
    expect(status?.textContent).toContain("37");

    video.currentTime = 0;
    retry!.dispatchEvent(new Event("click"));
    retry!.dispatchEvent(new Event("click"));
    await flush(30);
    expect(playback.grants).toBe(2);
    const calls = playCalls(playback.requests);
    expect(calls).toHaveLength(2);
    expect(calls[1].init?.body).toMatchObject({channelId: "vod:iq-1", lineIndex: 0});
    expect(playback.requests.some(request => request.path.startsWith("/api/vod?") && request.path.includes("source="))).toBe(false);
    mediaEvent(video, "loadedmetadata");
    expect(video.currentTime).toBe(37);
    expect(findButton(harness.root, "重试本集")?.hidden).toBe(true);
    harness.cleanup();
  });

  it("同一集播放授权在途时忽略重复点击，重试也只发出一次授权申请", async () => {
    const deferred: Array<(value: any) => void> = [];
    const playback = createPlaybackApi(() => new Promise(resolve => { deferred.push(resolve); }));
    const harness = createVodHistoryHarness(playback.api);
    await flush(60);
    findClass(harness.root, "vcard")[0].dispatchEvent(new Event("click"));
    await flush(80);
    const indexBefore = harness.history.index;
    const episode = findButton(harness.root, "第1集")!;
    episode.dispatchEvent(new Event("click"));
    episode.dispatchEvent(new Event("click"));
    await flush(10);
    expect(playCalls(playback.requests)).toHaveLength(1);
    expect(harness.history.index).toBe(indexBefore + 1);
    deferred[0]({leaseId: "lease-1", url: "/p/media-1", lineIndex: 0});
    await flush(20);
    expect(playback.grants).toBe(1);
    episode.dispatchEvent(new Event("click"));
    await flush(10);
    expect(playback.grants).toBe(1);

    const video = findAll(harness.root, node => node.tagName === "VIDEO")[0];
    video.readyState = 4;
    mediaEvent(video, "playing");
    episode.dispatchEvent(new Event("click"));
    await flush(10);
    expect(playback.grants).toBe(1);
    mediaEvent(video, "error");
    await flush(10);
    const retry = findButton(harness.root, "重试本集")!;
    retry.dispatchEvent(new Event("click"));
    retry.dispatchEvent(new Event("click"));
    await flush(10);
    expect(playback.grants).toBe(2);
    expect(playCalls(playback.requests)).toHaveLength(2);
    deferred[1]({leaseId: "lease-2", url: "/p/media-2", lineIndex: 0});
    await flush(10);
    harness.cleanup();
  });

  it("首次清单 503 仅重试一次，复用同一授权，失败提示不带原始地址", async () => {
    vi.useFakeTimers();
    const FakeHls = createFakeHlsClass();
    const playback = createPlaybackApi();
    const harness = createVodHistoryHarness(playback.api);
    harness.win.Hls = FakeHls;
    const video = await openOrdinaryPlayback(harness);
    video.currentTime = 96;
    mediaEvent(video, "timeupdate");
    const inst = FakeHls.instances[0];
    const fail = () => inst.emit("hlsError", {type:"networkError",details:"manifestLoadError",
      fatal:true,response:{code:503,url:"https://private.invalid/signed"}});
    fail(); fail();
    vi.advanceTimersByTime(801);
    expect(inst.loadSource).toHaveBeenCalledTimes(2);
    expect(playback.grants).toBe(1);
    expect(playback.stops).toHaveLength(0);
    fail();
    await flush(20);
    expect(playback.stops).toEqual(["lease-1"]);
    expect(harness.root.textContent).toContain("HTTP 503");
    expect(harness.root.textContent).toContain("01:36");
    expect(harness.root.textContent).not.toContain("private.invalid");
    harness.cleanup();
  });

  it("限流不自动重试，离开页面取消已排队的清单重试", async () => {
    vi.useFakeTimers();
    for (const code of [429,502]) {
      const FakeHls = createFakeHlsClass();
      const playback = createPlaybackApi();
      const harness = createVodHistoryHarness(playback.api);
      harness.win.Hls = FakeHls;
      await openOrdinaryPlayback(harness);
      const inst = FakeHls.instances[0];
      inst.emit("hlsError",{type:"networkError",details:"manifestLoadError",fatal:true,response:{code}});
      if(code===429)expect(harness.root.textContent).toContain("HTTP 429");
      harness.cleanup();
      vi.advanceTimersByTime(2000);
      expect(inst.loadSource).toHaveBeenCalledTimes(1);
    }
  });

  it("慢清单和分片仍在推进时保留播放，起播上报不阻塞播放", async () => {
    vi.useFakeTimers();
    const FakeHls = createFakeHlsClass();
    const playback = createPlaybackApi();
    const reportVodStart = vi.fn(() => new Promise<void>(() => {}));
    const harness = createVodHistoryHarness(playback.api, {catalog:{reportVodStart}});
    harness.win.Hls = FakeHls;
    const video = await openOrdinaryPlayback(harness);
    vi.advanceTimersByTime(10000);
    FakeHls.instances[0].emit("hlsManifestParsed");
    vi.advanceTimersByTime(9500);
    expect(playback.stops).toHaveLength(0);
    FakeHls.instances[0].emit("hlsFragLoaded",{frag:{type:"main"}});
    vi.advanceTimersByTime(3000);
    expect(reportVodStart).not.toHaveBeenCalled();
    video.readyState = 4;
    mediaEvent(video,"playing");
    mediaEvent(video,"playing");
    vi.advanceTimersByTime(32000);
    expect(reportVodStart).toHaveBeenCalledTimes(1);
    expect(playback.stops).toHaveLength(0);
    harness.cleanup();
  });

  it("重复分片事件不能无限延长起播，保留 58:36 续播位置", async () => {
    vi.useFakeTimers();
    const FakeHls = createFakeHlsClass();
    const playback = createPlaybackApi();
    const harness = createVodHistoryHarness(playback.api);
    harness.win.Hls = FakeHls;
    const video = await openOrdinaryPlayback(harness);
    video.currentTime = 3516;
    mediaEvent(video,"timeupdate");
    for(let n=0;n<3;n++){
      vi.advanceTimersByTime(9000);
      FakeHls.instances[0].emit("hlsFragLoaded",{frag:{type:"main"}});
    }
    expect(playback.stops).toHaveLength(0);
    vi.advanceTimersByTime(3001);
    await flush(20);
    expect(playback.stops).toEqual(["lease-1"]);
    expect(harness.root.textContent).toContain("58:36");
    expect(harness.root.textContent).toContain("分片");
    harness.cleanup();
  });

  it("HLS 清单迟迟不返回也会触发首帧超时并保留同源重试", async () => {
    vi.useFakeTimers();
    const FakeHls = createFakeHlsClass();
    const playback = createPlaybackApi();
    const harness = createVodHistoryHarness(playback.api);
    harness.win.Hls = FakeHls;
    await openOrdinaryPlayback(harness);
    expect(FakeHls.instances).toHaveLength(1);
    expect(playback.grants).toBe(1);
    expect(FakeHls.instances[0].loadSource).toHaveBeenCalledWith("/p/media-1");

    vi.advanceTimersByTime(18001);
    await flush(20);
    const retry = findButton(harness.root, "重试本集")!;
    expect(retry.hidden).toBe(false);
    expect(playback.stops).toEqual(["lease-1"]);
    expect(playback.grants).toBe(1);
    expect(findClass(harness.root, "vnote").find(node => node.textContent.includes("首帧加载超时"))?.textContent).toContain("重试本集");

    retry.dispatchEvent(new Event("click"));
    await flush(20);
    expect(playback.grants).toBe(2);
    expect(FakeHls.instances).toHaveLength(2);
    expect(FakeHls.instances[1].loadSource).toHaveBeenCalledWith("/p/media-2");
    const calls = playCalls(playback.requests);
    expect(calls).toHaveLength(2);
    expect(calls[1].init?.body).toMatchObject({channelId: "vod:iq-1", lineIndex: 0});
    harness.cleanup();
  });

  it("授权后重复点击不重启，已有续播时间但没有 playing 仍会超时", async () => {
    vi.useFakeTimers();
    const playback = createPlaybackApi();
    const harness = createVodHistoryHarness(playback.api);
    const video = await openOrdinaryPlayback(harness);
    video.readyState = 2;
    video.currentTime = 26;
    mediaEvent(video, "loadedmetadata");
    findButton(harness.root, "第1集")!.dispatchEvent(new Event("click"));
    await flush(10);
    expect(playback.grants).toBe(1);
    vi.advanceTimersByTime(18001);
    await flush(20);
    expect(findButton(harness.root, "重试本集")!.hidden).toBe(false);
    expect(playback.stops).toEqual(["lease-1"]);
    harness.cleanup();
  });

  it("暂停会清理首帧计时器，恢复播放后首帧超时可显式重试且保持同源同集", async () => {
    vi.useFakeTimers();
    const playback = createPlaybackApi();
    const harness = createVodHistoryHarness(playback.api);
    const video = await openOrdinaryPlayback(harness);
    expect(playback.grants).toBe(1);

    video.paused = true;
    mediaEvent(video, "pause");
    vi.advanceTimersByTime(18001);
    await flush(10);
    expect(findButton(harness.root, "重试本集")!.hidden).toBe(true);
    expect(playback.stops).toHaveLength(0);

    video.paused = false;
    mediaEvent(video, "play");
    vi.advanceTimersByTime(18001);
    await flush(20);
    const retry = findButton(harness.root, "重试本集")!;
    expect(retry.hidden).toBe(false);
    expect(playback.stops).toEqual(["lease-1"]);
    expect(playback.grants).toBe(1);
    expect(findClass(harness.root, "vnote").find(node => node.textContent.includes("首帧加载超时"))?.textContent).toContain("重试本集");

    retry.dispatchEvent(new Event("click"));
    await flush(20);
    expect(playback.grants).toBe(2);
    const calls = playCalls(playback.requests);
    expect(calls).toHaveLength(2);
    expect(calls[1].init?.body).toMatchObject({channelId: "vod:iq-1", lineIndex: 0});
    harness.cleanup();
  });

  it("默认自动换源开启；播放中长时间卡顿先同源断点重连，快速再次卡顿才提示重试", async () => {
    vi.useFakeTimers();
    const playback = createPlaybackApi();
    const harness = createVodHistoryHarness(playback.api);
    const video = await openOrdinaryPlayback(harness);
    const auto = findAll(harness.root, node => node.getAttribute("aria-label") === "自动换源")[0];
    expect(auto.checked).toBe(true);
    video.duration = 120;
    video.readyState = 4;
    video.currentTime = 24;
    mediaEvent(video, "loadedmetadata");
    mediaEvent(video, "playing");

    video.readyState = 2;
    mediaEvent(video, "waiting");
    vi.advanceTimersByTime(15001);
    await flush(20);
    expect(playback.grants).toBe(2);
    expect(playback.stops).toEqual(["lease-1"]);
    expect(findButton(harness.root, "重试本集")!.hidden).toBe(true);

    video.currentTime = 0;
    mediaEvent(video, "loadedmetadata");
    expect(video.currentTime).toBe(24);

    video.readyState = 4;
    video.currentTime = 59;
    mediaEvent(video, "playing");
    video.readyState = 2;
    mediaEvent(video, "waiting");
    vi.advanceTimersByTime(15001);
    await flush(20);
    expect(playback.grants).toBe(2);
    expect(findButton(harness.root, "重试本集")!.hidden).toBe(false);
    expect(findClass(harness.root, "vnote").find(node => node.textContent.includes("卡顿"))?.textContent).toContain("59");
    harness.cleanup();
  });

  it("暂停会清理播放中卡顿计时，不会误触发换源或重连", async () => {
    vi.useFakeTimers();
    const playback = createPlaybackApi();
    const harness = createVodHistoryHarness(playback.api);
    const video = await openOrdinaryPlayback(harness);
    video.duration = 120;
    video.readyState = 4;
    video.currentTime = 59;
    mediaEvent(video, "loadedmetadata");
    mediaEvent(video, "playing");
    video.readyState = 2;
    mediaEvent(video, "waiting");
    vi.advanceTimersByTime(5000);
    video.paused = true;
    mediaEvent(video, "pause");
    vi.advanceTimersByTime(15001);
    await flush(20);
    expect(playback.grants).toBe(1);
    expect(findButton(harness.root, "重试本集")!.hidden).toBe(true);
    harness.cleanup();
  });

  it("详情页按后台线路健康度排序并默认选择最健康的片源，来源与插件收拢在播放器面板", async () => {
    const playback = createPlaybackApi();
    const api = vi.fn(async (path: string, init?: Record<string, any>) => {
      if (path === "/api/v1/sources") {
        return {
          version: 1,
          sources: [
            { id: "iq", name: "爱奇资源", kind: "vod", builtin: true, health: { score: 35, attempts: 10, wins: 4, avgFirstFrameMs: 1800 } },
            { id: "yt", name: "优选资源", kind: "vod", builtin: false, health: { score: 86, attempts: 10, wins: 9, avgFirstFrameMs: 600 } },
          ],
        };
      }
      return playback.api(path, init);
    });
    const harness = createVodHistoryHarness(api);
    await flush(80);
    findClass(harness.root, "vcard")[0].dispatchEvent(new Event("click"));
    await flush(80);
    expect(findClass(harness.root, "vrecovery")).toHaveLength(1);
    expect(findClass(harness.root, "vsubs")).toHaveLength(0);
    const panel = findClass(harness.root, "vsource-list")[0];
    expect(panel.textContent).toContain("健康度 86/100");
    expect(panel.textContent).toContain("健康度 35/100");

    findButton(harness.root, "第1集")!.dispatchEvent(new Event("click"));
    await flush(40);
    const calls = playCalls(playback.requests);
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.body?.channelId).toBe("vod:yt-1");
    harness.cleanup();
  });

  it("HLS 403 仅同源续租一次，第二次失败转为显式重试而不自动跨源", async () => {
    const FakeHls = createFakeHlsClass();
    const playback = createPlaybackApi();
    const harness = createVodHistoryHarness(playback.api);
    harness.win.Hls = FakeHls;
    const video = await openOrdinaryPlayback(harness);
    expect(FakeHls.instances).toHaveLength(1);
    video.duration = 120;
    video.currentTime = 18;
    mediaEvent(video, "loadedmetadata");

    FakeHls.instances[0].emit("hlsError", {fatal: true, response: {code: 403}});
    FakeHls.instances[0].emit("hlsError", {fatal: true, response: {code: 403}});
    await flush(30);
    expect(playback.grants).toBe(2);
    expect(FakeHls.instances).toHaveLength(2);
    expect(FakeHls.instances[1].config.startPosition).toBe(18);
    const calls = playCalls(playback.requests);
    expect(calls).toHaveLength(2);
    expect(calls.every(call => call.init?.body?.channelId === "vod:iq-1" && call.init?.body?.lineIndex === 0)).toBe(true);

    const vodRequestsBefore = playback.requests.filter(request => request.path.startsWith("/api/vod")).length;
    FakeHls.instances[1].emit("hlsError", {fatal: true, response: {code: 403}});
    await flush(20);
    expect(playback.grants).toBe(2);
    expect(playback.stops).toContain("lease-2");
    expect(playback.requests.filter(request => request.path.startsWith("/api/vod"))).toHaveLength(vodRequestsBefore);
    const retry = findButton(harness.root, "重试本集")!;
    expect(retry.hidden).toBe(false);

    retry.dispatchEvent(new Event("click"));
    await flush(20);
    expect(playback.grants).toBe(3);
    const retried = playCalls(playback.requests);
    expect(retried).toHaveLength(3);
    expect(retried[2].init?.body).toMatchObject({channelId: "vod:iq-1", lineIndex: 0});
    harness.cleanup();
  });

  it("显式切源会清理旧播放计时器与授权，离开时清理当前播放", async () => {
    vi.useFakeTimers();
    const playback = createPlaybackApi();
    const harness = createVodHistoryHarness(playback.api);
    const video = await openOrdinaryPlayback(harness);
    video.duration = 120;
    video.readyState = 4;
    video.currentTime = 30;
    mediaEvent(video, "loadedmetadata");
    mediaEvent(video, "playing");
    video.readyState = 2;
    mediaEvent(video, "waiting");

    findButton(harness.root, "优选资源")!.dispatchEvent(new Event("click"));
    await flush(80);
    expect(playback.stops).toContain("lease-1");
    expect(playback.grants).toBe(2);
    const calls = playCalls(playback.requests);
    expect(calls[1].init?.body).toMatchObject({channelId: "vod:yt-1", lineIndex: 0});
    const nextVideo = findAll(harness.root, node => node.tagName === "VIDEO")[0];
    nextVideo.readyState = 4;
    mediaEvent(nextVideo, "loadedmetadata");
    mediaEvent(nextVideo, "playing");
    vi.advanceTimersByTime(16001);
    await flush(20);
    expect(findButton(harness.root, "重试本集")!.hidden).toBe(true);
    expect(playback.grants).toBe(2);

    nextVideo.readyState = 2;
    mediaEvent(nextVideo, "waiting");
    harness.cleanup();
    await flush(10);
    expect(playback.stops).toContain("lease-2");
    const stopsAfterCleanup = playback.stops.length;
    vi.advanceTimersByTime(16001);
    await flush(10);
    expect(playback.stops).toHaveLength(stopsAfterCleanup);
    expect(playback.grants).toBe(2);
  });

  it("切源时旧授权晚到会释放旧租约，不会接入新来源", async () => {
    const deferred: Array<(value: any) => void> = [];
    const playback = createPlaybackApi(() => new Promise(resolve => { deferred.push(resolve); }));
    const harness = createVodHistoryHarness(playback.api);
    await flush(60);
    findClass(harness.root, "vcard")[0].dispatchEvent(new Event("click"));
    await flush(80);
    findButton(harness.root, "第1集")!.dispatchEvent(new Event("click"));
    await flush(10);
    expect(playCalls(playback.requests)).toHaveLength(1);

    findButton(harness.root, "优选资源")!.dispatchEvent(new Event("click"));
    await flush(80);
    const calls = playCalls(playback.requests);
    expect(calls).toHaveLength(2);
    expect(calls[1].init?.body).toMatchObject({channelId: "vod:yt-1", lineIndex: 0});

    deferred[1]({leaseId: "lease-yt", url: "/p/media-yt", lineIndex: 0});
    await flush(20);
    const video = findAll(harness.root, node => node.tagName === "VIDEO")[0] as any;
    expect(video.src).toBe("/p/media-yt");
    deferred[0]({leaseId: "lease-iq", url: "/p/media-iq", lineIndex: 0});
    await flush(20);
    expect(video.src).toBe("/p/media-yt");
    expect(playback.stops).toContain("lease-iq");
    expect(playback.grants).toBe(2);
    harness.cleanup();
  });
});

describe("0.9.1.3 private independent space UI", () => {
  type SpaceRecord = Record<string, any>;
  type SpaceState = {
    settings: {historySync: boolean; progressSync: boolean; searchSync: boolean; metadataOptIn: boolean};
    items: {favorite: SpaceRecord[]; history: SpaceRecord[]; progress: SpaceRecord[]; search: SpaceRecord[]};
    limits: Record<string, number>;
  };

  function createSpaceState(overrides: Partial<SpaceState["settings"]> = {}): SpaceState {
    return {
      settings: {historySync: false, progressSync: false, searchSync: false, metadataOptIn: false, ...overrides},
      items: {favorite: [], history: [], progress: [], search: []},
      limits: {favorite: 200, history: 200, progress: 500, search: 50},
    };
  }

  function createSpaceApi(
    initial = createSpaceState(),
    options: {onLock?: () => void} = {},
  ) {
    const space = initial;
    const calls = {space: [] as Array<Record<string, any>>, meta: [] as Array<Record<string, any>>, play: [] as Array<Record<string, any>>};
    let clock = 1_800_000_000_000;
    const snapshot = () => JSON.parse(JSON.stringify(space));
    const api = vi.fn(async (path: string, init?: Record<string, any>) => {
      if (path === "/api/privacy" && (!init?.method || init.method === "GET")) {
        return {pinSet: true, unlocked: true, idleMinutes: 15, expiresAt: Date.now() + 900000};
      }
      if (path === "/api/privacy" && init?.method === "POST") {
        if (init.body.action === "touch") {
          return {pinSet: true, unlocked: true, idleMinutes: 15, expiresAt: Date.now() + 900000};
        }
        if (init.body.action === "lock") {
          options.onLock?.();
          return {ok: true};
        }
        if (init.body.action === "unlock") {
          return {pinSet: true, unlocked: true, idleMinutes: 15, expiresAt: Date.now() + 900000};
        }
      }
      if (path === "/api/vod/sources?private=1") {
        return {sources: [{id: "s1", name: "隐私来源一", rating: "adult", privateEnabled: true}]};
      }
      if (path.startsWith("/api/vod?private=1&source=s1&id=s1-1")) {
        return {
          id: "s1-1", sourceId: "s1", name: "隐私影片", year: 2026, type: "电影",
          desc: "仅当前来源可见", episodes: ["第1集", "第2集"],
        };
      }
      if (path.startsWith("/api/vod?private=1&source=s1")) {
        return {
          categories: [{id: "cat1", name: "隐私分类"}],
          list: [{id: "s1-1", name: "隐私影片", year: 2026, type: "电影"}],
          more: false,
        };
      }
      if (path === "/api/privacy/space" && (!init?.method || init.method === "GET")) {
        return snapshot();
      }
      if (path === "/api/privacy/space" && init?.method === "POST") {
        const body = init.body;
        calls.space.push(body);
        if (body.action === "updateSettings") {
          for (const [key, value] of Object.entries(body.settings || {})) {
            (space.settings as any)[key] = Boolean(value);
            if (value === false && (key === "historySync" || key === "progressSync" || key === "searchSync")) {
              const kind = key === "historySync" ? "history" : key === "progressSync" ? "progress" : "search";
              (space.items as any)[kind] = [];
            }
          }
          return snapshot();
        }
        if (body.action === "favorite") {
          clock += 1000;
          const item = {
            ...body.item,
            sourceName: "隐私来源一",
            itemId: body.item.sourceId + ":" + body.item.id,
            addedAt: clock,
            updatedAt: clock,
          };
          space.items.favorite = space.items.favorite.filter(row => row.itemId !== item.itemId);
          space.items.favorite.unshift(item);
          return {ok: true, item};
        }
        if (body.action === "recordHistory") {
          clock += 1000;
          const item = {
            ...body.item,
            sourceName: "隐私来源一",
            itemId: body.item.sourceId + ":" + body.item.id,
            watchedAt: clock,
            updatedAt: clock,
          };
          space.items.history = space.items.history.filter(row => row.itemId !== item.itemId);
          space.items.history.unshift(item);
          return {ok: true, item};
        }
        if (body.action === "recordProgress") {
          clock += 1000;
          const item = {
            ...body.item,
            sourceName: "隐私来源一",
            itemId: body.item.sourceId + ":" + body.item.id + ":" + body.item.episodeIndex,
            updatedAt: clock,
          };
          space.items.progress = space.items.progress.filter(row => row.itemId !== item.itemId);
          space.items.progress.unshift(item);
          return {ok: true, item};
        }
        if (body.action === "recordSearch") {
          clock += 1000;
          const item = {
            sourceId: body.sourceId,
            sourceName: "隐私来源一",
            query: body.query,
            itemId: body.sourceId + ":query:" + body.query,
            updatedAt: clock,
          };
          space.items.search = space.items.search.filter(row => row.itemId !== item.itemId);
          space.items.search.unshift(item);
          return {ok: true, item};
        }
        if (body.action === "remove") {
          const list = (space.items as any)[body.kind] as SpaceRecord[];
          const before = list.length;
          (space.items as any)[body.kind] = list.filter(row => row.itemId !== body.itemId);
          return {ok: true, removed: (space.items as any)[body.kind].length < before};
        }
        if (body.action === "clear") {
          if (body.scope === "all") {
            space.settings = {historySync: false, progressSync: false, searchSync: false, metadataOptIn: false};
            space.items = {favorite: [], history: [], progress: [], search: []};
          } else {
            (space.items as any)[body.scope] = [];
          }
          return snapshot();
        }
      }
      if (path === "/api/privacy/space/meta" && init?.method === "POST") {
        calls.meta.push(init.body);
        if (!space.settings.metadataOptIn) return {enabled: false, matched: false};
        return {
          enabled: true, matched: true,
          meta: {
            title: "第三方影片资料", originalTitle: "Third Party",
            overview: "第三方简介", genres: ["剧情"],
            cast: [{name: "演员甲", character: "角色乙"}],
          },
        };
      }
      if (path === "/api/play" && init?.method === "POST") {
        calls.play.push(init.body);
        return {leaseId: "lease-space", url: "/p/protected-space-token", lineIndex: init.body.lineIndex};
      }
      if (path === "/api/play/stop") return {ok: true};
      throw new Error("unexpected request " + path);
    });
    return {api, space, calls};
  }

  async function enterSpace(api: ReturnType<typeof vi.fn>, harness = createMediaHarness()) {
    const ctx = createPrivateView(api as any, harness);
    await flush();
    expect(ctx.view.enter()).toBe(true);
    await flush();
    return ctx;
  }

  async function selectSourceAndOpenDetail(view: any) {
    const select = findAll(view.zone, node => node.getAttribute("aria-label") === "选择隐私片源")[0];
    select.value = "s1";
    select.dispatchEvent(new Event("change"));
    await flush();
    const card = findAll(view.zone, node => node.classList.contains("vprivate-card"))[0];
    card.dispatchEvent(new Event("click"));
    await flush();
    return findAll(view.zone, node => node.tagName === "VIDEO")[0];
  }

  it("renders opt-out defaults, saves explicit settings, toggles incognito and performs authorized cleanup", async () => {
    const {api, space, calls} = createSpaceApi();
    const {view} = await enterSpace(api as any);
    expect(findButton(view.zone, "浏览")).toBeTruthy();
    expect(findButton(view.zone, "收藏")).toBeTruthy();
    expect(findButton(view.zone, "记录")).toBeTruthy();
    expect(findButton(view.zone, "设置")).toBeTruthy();
    expect(findButton(view.zone, "无痕")).toBeTruthy();
    expect(view.zone.textContent).toContain("同步默认关闭");

    findButton(view.zone, "设置")!.dispatchEvent(new Event("click"));
    await flush();
    const inputs = findAll(view.zone, node => node.tagName === "INPUT" &&
      ["历史记录跨端同步", "播放进度跨端同步", "搜索记录跨端同步", "第三方影片资料（TMDB）"]
        .includes(node.getAttribute("aria-label") || ""));
    expect(inputs).toHaveLength(4);
    expect(inputs.every(input => (input as any).checked === false)).toBe(true);

    const history = inputs.find(input => input.getAttribute("aria-label") === "历史记录跨端同步")! as any;
    history.checked = true;
    history.dispatchEvent(new Event("change"));
    await flush();
    expect(calls.space[calls.space.length - 1]).toEqual({
      action: "updateSettings",
      settings: {historySync: true},
    });
    expect(space.settings.historySync).toBe(true);
    expect(view.zone.textContent).toContain("跨端同步已按选项开启");

    const metadata = inputs.find(input => input.getAttribute("aria-label") === "第三方影片资料（TMDB）")! as any;
    metadata.checked = true;
    metadata.dispatchEvent(new Event("change"));
    await flush();
    expect(space.settings.metadataOptIn).toBe(true);

    let incognitoButton = findClass(view.zone, "vprivate-incognito-btn")[0];
    incognitoButton.dispatchEvent(new Event("click"));
    incognitoButton = findClass(view.zone, "vprivate-incognito-btn")[0];
    expect(incognitoButton.getAttribute("aria-pressed")).toBe("true");
    expect(incognitoButton.textContent).toContain("无痕：开");
    expect(view.zone.textContent).toContain("无痕模式已开启");

    // FakeWindow has no confirm(); the explicit cleanup action proceeds without touching ordinary data.
    findButton(view.zone, "清除全部隐私记录")!.dispatchEvent(new Event("click"));
    await flush();
    expect(calls.space[calls.space.length - 1]).toEqual({action: "clear", scope: "all"});
    expect(space.settings).toEqual({historySync: false, progressSync: false, searchSync: false, metadataOptIn: false});
    expect(findButton(view.zone, "清除全部隐私记录")).toBeTruthy();
  });

  it("supports deliberate favorite toggling, synced list display, and suppresses writes during incognito", async () => {
    const {api, space, calls} = createSpaceApi();
    const {view, harness} = await enterSpace(api as any);
    await selectSourceAndOpenDetail(view);
    const favorite = findButton(view.zone, "☆ 收藏")!;
    favorite.dispatchEvent(new Event("click"));
    await flush();
    const favoriteCalls = calls.space.filter(body => body.action === "favorite");
    expect(favoriteCalls).toHaveLength(1);
    expect(favoriteCalls[0].item).toMatchObject({
      id: "s1-1", sourceId: "s1", name: "隐私影片", year: "2026", type: "电影",
    });
    expect(space.items.favorite).toHaveLength(1);
    expect(findButton(view.zone, "★ 已收藏")).toBeTruthy();

    findButton(view.zone, "收藏")!.dispatchEvent(new Event("click"));
    await flush();
    expect(view.zone.textContent).toContain("隐私影片");
    expect(view.zone.textContent).toContain("隐私来源一");

    // Open the saved favorite, enable incognito, and confirm no write is dispatched.
    const savedCard = findAll(view.zone, node => node.classList.contains("vprivate-favorite-card"))[0];
    savedCard.dispatchEvent(new Event("click"));
    await flush(20);
    const incognitoButton = findClass(view.zone, "vprivate-incognito-btn")[0];
    incognitoButton.dispatchEvent(new Event("click"));
    const before = calls.space.length;
    findButton(view.zone, "★ 已收藏")!.dispatchEvent(new Event("click"));
    await flush();
    expect(calls.space).toHaveLength(before);
    expect(view.zone.textContent).toContain("无痕模式已开启");
    expect(harness.storage.values.size).toBe(0);
  });

  it("records optional history/progress/search only when opted in, and lock clears media, DOM and system media session", async () => {
    const {api, space, calls} = createSpaceApi(createSpaceState({
      historySync: true, progressSync: true, searchSync: true,
    }));
    const harness = createMediaHarness();
    const mediaSession = {
      metadata: {title: "private secret"},
      playbackState: "playing",
      setActionHandler: vi.fn(),
    };
    (harness.win as any).navigator = {mediaSession};
    const {view} = await enterSpace(api as any, harness);
    await flush();

    const sourceSelect = findAll(view.zone, node => node.getAttribute("aria-label") === "选择隐私片源")[0];
    sourceSelect.value = "s1";
    sourceSelect.dispatchEvent(new Event("change"));
    await flush();
    const input = findAll(view.zone, node => node.getAttribute("aria-label") === "在隐私片源内搜索片名")[0];
    input.value = "隐私查询";
    input.closest("form")!.dispatchEvent(new Event("submit", {cancelable: true}));
    await flush();
    expect(calls.space.some(body => body.action === "recordSearch" &&
      body.sourceId === "s1" && body.query === "隐私查询")).toBe(true);

    const video = await selectSourceAndOpenDetail(view) as any;
    await flush();
    expect(harness.enhancePlayerImpl.mock.calls.at(-1)?.[1]).toMatchObject({mediaSession: false});
    expect(video.getAttribute("data-vod-id")).toBeNull();
    expect(video.getAttribute("data-remote-blocked")).toBe("1");
    expect(video.disableRemotePlayback).toBe(true);
    expect(video.disablePictureInPicture).toBe(true);
    findButton(view.zone, "第1集")!.dispatchEvent(new Event("click"));
    await flush(20);
    expect(calls.space.some(body => body.action === "recordHistory" &&
      body.item.id === "s1-1" && body.item.episodeIndex === 0 && body.item.episodeLabel === "第1集")).toBe(true);

    video.duration = 100;
    video.currentTime = 42;
    video.dispatchEvent(new Event("playing"));
    video.dispatchEvent(new Event("timeupdate"));
    await flush(20);
    expect(calls.space.some(body => body.action === "recordProgress" &&
      body.item.time === 42 && body.item.episodeIndex === 0)).toBe(true);
    expect(mediaSession.metadata).toBeNull();
    expect(mediaSession.playbackState).toBe("none");
    expect(mediaSession.setActionHandler).toHaveBeenCalledWith("play", null);

    const beforeIncognitoWrites = calls.space.length;
    findClass(view.zone, "vprivate-incognito-btn")[0].dispatchEvent(new Event("click"));
    video.currentTime = 51;
    video.dispatchEvent(new Event("timeupdate"));
    await flush(10);
    expect(calls.space).toHaveLength(beforeIncognitoWrites);

    view.entry.dispatchEvent(new Event("click"));
    await flush();
    expect(view.zone.children).toHaveLength(0);
    expect(view.zone.hidden).toBe(true);
    expect(view.isActive()).toBe(false);
    expect(video.getAttribute("src")).toBeNull();
    expect(mediaSession.metadata).toBeNull();
    expect(harness.storage.values.size).toBe(0);
    expect(space.items.history).toHaveLength(1);
    expect(space.items.progress).toHaveLength(1);
  });

  it("sends the final private progress save before back navigation rotates the request context", async () => {
    const {api, calls} = createSpaceApi(createSpaceState({progressSync: true}));
    const {view} = await enterSpace(api as any);
    await flush();
    const video = await selectSourceAndOpenDetail(view) as any;
    await flush(20);
    findButton(view.zone, "第1集")!.dispatchEvent(new Event("click"));
    await flush(30);
    video.duration = 200;
    video.currentTime = 88;
    const before = calls.space.filter(body => body.action === "recordProgress").length;
    findButton(view.zone, "‹ 返回当前片源列表")!.dispatchEvent(new Event("click"));
    await flush(40);
    const progressCalls = calls.space.filter(body => body.action === "recordProgress");
    expect(progressCalls.length).toBeGreaterThan(before);
    expect(progressCalls.at(-1)?.item).toMatchObject({id: "s1-1", episodeIndex: 0, time: 88});
  });

  it("keeps system Media Session empty for private-marked playback across visibility updates", async () => {
    const doc = new FakeDocument();
    const win = new FakeWindow(doc, createStorage());
    const intro = doc.createElement("div");
    intro.className = "vintro";
    const info = doc.createElement("div");
    info.className = "vinfo";
    const heading = doc.createElement("h1");
    heading.textContent = "绝密影片";
    info.append(heading);
    const poster = doc.createElement("div");
    poster.className = "vposter";
    const img = doc.createElement("img");
    (img as any).src = "/api/vod/image/private?token=private-poster-token";
    poster.append(img);
    intro.append(info, poster);
    const video = doc.createElement("video") as any;
    video.style = {filter: "", objectFit: ""};
    video.dataset.privateMedia = "1";
    video.paused = false;
    video.ended = false;
    video.volume = 1;
    video.muted = false;
    video.readyState = 1;
    video.seekable = {length: 1, start: () => 0, end: () => 100};
    video.buffered = {length: 0};
    intro.append(video);
    doc.body.append(intro);

    const created: Array<Record<string, unknown>> = [];
    class FakeMediaMetadata {
      constructor(value: Record<string, unknown>) { created.push(value); }
    }
    const mediaSession = {
      metadata: null as unknown,
      playbackState: "none",
      setActionHandler: vi.fn(),
    };
    const navigatorStub = {mediaSession, wakeLock: null};
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", win);
    vi.stubGlobal("localStorage", win.localStorage);
    vi.stubGlobal("navigator", navigatorStub);
    vi.stubGlobal("MediaMetadata", FakeMediaMetadata);

    const dispose = enhancePlayer(video, {live: false, getHls: () => null, timerState: {}});
    try {
      video.dispatchEvent(new Event("loadedmetadata"));
      video.dispatchEvent(new Event("playing"));
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
      doc.visibilityState = "visible";
      doc.dispatchEvent(new Event("visibilitychange"));
      expect(mediaSession.metadata).toBeNull();
      expect(mediaSession.playbackState).toBe("none");
      expect(mediaSession.setActionHandler).not.toHaveBeenCalled();
      expect(created).toHaveLength(0);
    } finally {
      dispose();
    }
  });

  it("keeps third-party metadata off by default and renders only opted-in text with no third-party images", async () => {
    const off = createSpaceApi();
    const {view: offView} = await enterSpace(off.api as any);
    await selectSourceAndOpenDetail(offView);
    await flush(20);
    expect(off.calls.meta).toHaveLength(0);
    expect(findClass(offView.zone, "vprivate-thirdparty")[0].hidden).toBe(true);

    try { offView.destroy(); } catch { /* ignore cleanup */ }
    const on = createSpaceApi(createSpaceState({metadataOptIn: true}));
    const {view: onView} = await enterSpace(on.api as any);
    await selectSourceAndOpenDetail(onView);
    await flush(20);
    expect(on.calls.meta).toHaveLength(1);
    expect(on.calls.meta[0]).toEqual({sourceId: "s1", filmId: "s1-1"});
    const panel = findClass(onView.zone, "vprivate-thirdparty")[0];
    expect(panel.hidden).toBe(false);
    expect(panel.textContent).toContain("第三方影片资料");
    expect(panel.textContent).toContain("演员甲");
    expect(findAll(panel, node => node.tagName === "IMG")).toHaveLength(0);
    expect(findAll(panel, node => node.tagName === "A")).toHaveLength(0);
  });
});

it("loads private HGhub immediately after unlock and clears its catalog on lock", async () => {
  const base = baseApi();
  const api = vi.fn(async (path: string, init: any) => {
    if (path === "/api/vod/sources?private=1") return {sources:[]};
    if (path === "/api/hghub/providers") return {providers:[{
      id:"example", name:"独立测试源",
      methods:["home.getSections","catalog.getCategories","media.getDetail","media.resolvePlayback"],
    }]};
    if (path === "/api/hghub/home") return {items:[{id:"media_handle_123456",title:"隐私 Hub 影片"}]};
    if (path === "/api/hghub/categories") return {items:[]};
    if (path === "/api/hghub/detail") return {
      id:"media_handle_123456",title:"隐私 Hub 影片",
      playlists:[{id:"playlist_handle_123456",episodes:[{id:"episode_handle_123456",label:"第 1 集"}]}],
    };
    if (path === "/api/hghub/resolve") return {
      mode:"direct",format:"progressive",url:"https://media.example/private.mp4",
    };
    return base(path, init);
  });
  const {view, normalList, normalSearch} = createPrivateView(api as any);
  await flush();
  view.entry.dispatchEvent(new Event("click"));
  const pin = findAll(view.dialog!, node => node.getAttribute("class")?.includes("vprivacy-pin"))[0];
  pin.value = "123456";
  pin.closest("form")!.dispatchEvent(new Event("submit", {cancelable:true}));
  await flush();
  expect(api).toHaveBeenCalledWith("/api/hghub/providers",expect.objectContaining({body:{space:"private"}}));
  expect(view.zone.textContent).toContain("独立测试源");
  expect(findClass(view.zone, "vprivate-source")[0].hidden).toBe(true);
  expect(view.zone.textContent).not.toContain("暂无可用隐私片源");
  expect(findButton(view.zone, "加载 HGhub 隐私来源")).toBeUndefined();
  await flush(30);
  const privateHubPanel = findClass(view.zone, "hghub-panel")[0];
  const hubItem = findAll(privateHubPanel, node => node.getAttribute("data-hghub-action") === "detail")[0];
  const detailEvent = new Event("click");
  Object.defineProperty(detailEvent, "target", {value:hubItem});
  privateHubPanel.dispatchEvent(detailEvent);
  await flush();
  expect(api.mock.calls.map(([path]) => path)).toContain("/api/hghub/detail");
  expect(view.zone.textContent).toContain("隐私 Hub 影片");
  const hubPlayer = findClass(privateHubPanel, "hghub-player")[0];
  const hubDetail = findClass(privateHubPanel, "hghub-detail")[0];
  expect(hubDetail.hidden).toBe(false);
  hubPlayer.hidden = false;
  expect(hubPlayer.hidden).toBe(false);
  expect(view.handleHubBack()).toBe(true);
  expect(hubPlayer.hidden).toBe(true);
  expect(hubDetail.hidden).toBe(false);
  expect(view.handleHubBack()).toBe(true);
  expect(hubDetail.hidden).toBe(true);
  view.lock({notify:false,broadcast:false,reason:"manual"});
  expect(view.zone.textContent + normalList.textContent + normalSearch.textContent).not.toContain("独立测试源");
  expect(view.handleHubBack()).toBe(false);
  view.destroy();
});

it("shows ordinary HGhub favorites in favorites and tracking views and reopens by provider key", async () => {
  let rows = [{
    key: "c".repeat(64), provider: "ordinary.source", title: "HGhub 追剧测试",
    tracking: false, updatedAt: Date.now(), available: true, episodeCount: 8,
  }];
  const base = createVodNavigationApi();
  const api = vi.fn(async (path: string, init?: Record<string, any>) => {
    if (path === "/api/hghub/library") {
      if (init?.body?.action === "list") return {items: rows};
      if (init?.body?.action === "track") {
        rows = rows.map(row => row.key === init.body.key ? {...row, tracking: init.body.tracking} : row);
      } else if (init?.body?.action === "remove") {
        rows = rows.filter(row => row.key !== init.body.key);
      }
      return {items: rows};
    }
    return base.api(path, init);
  });
  const openOrder: string[] = [];
  const catalog: Record<string, any> = {
    showHub: vi.fn((visible: boolean) => openOrder.push(visible ? "show" : "hide")),
    stopHub: vi.fn(),
  };
  const harness = createVodHistoryHarness(api, {catalog});
  const {win} = harness;
  catalog.setHubProviders([{id: "ordinary.source", name: "常规 HGhub"}], vi.fn());
  let failReopen = true;
  catalog.hgReopen = vi.fn(async () => {
    openOrder.push("reopen");
    if (failReopen) {
      failReopen = false;
      throw new Error("offline");
    }
    return {id: "fresh-detail-handle"};
  });
  await flush(40);
  expect(typeof catalog.hgActions).toBe("function");

  findButton(harness.root, "收藏")!.dispatchEvent(new Event("click"));
  await flush(20);
  expect(harness.root.textContent).toContain("HGhub 收藏 · 1");
  expect(harness.root.textContent).toContain("HGhub 追剧测试");
  expect(harness.root.textContent).not.toContain("ordinary.source");
  const favoriteCard = findClass(harness.root, "hg-library-card")[0];
  expect(favoriteCard).toBeTruthy();
  win.scrollY = 276;
  findAll(favoriteCard, node => node.tagName === "BUTTON" && node.dataset.hgLibraryKey === "c".repeat(64))[0]!
    .dispatchEvent(new Event("click"));
  await flush(10);
  let sourceTrigger = findAll(harness.root, node => node.tagName === "BUTTON" && node.className === "vod-picker-select")[0];
  expect(sourceTrigger.textContent).toContain("全部来源");
  expect(findClass(harness.root, "vbody")[0].hidden).toBe(false);
  expect(win.scrollTo).toHaveBeenCalledWith(0, 276);
  expect(openOrder.slice(-3)).toEqual(["show", "reopen", "hide"]);

  findAll(favoriteCard, node => node.tagName === "BUTTON" && node.dataset.hgLibraryKey === "c".repeat(64))[0]!
    .dispatchEvent(new Event("click"));
  await flush(10);
  sourceTrigger = findAll(harness.root, node => node.tagName === "BUTTON" && node.className === "vod-picker-select")[0];
  expect(sourceTrigger.textContent).toContain("常规 HGhub");
  expect(catalog.showHub).toHaveBeenCalledWith(true);
  expect(findClass(harness.root, "vbody")[0].hidden).toBe(true);
  expect(findClass(harness.root, "vtabs")[0].hidden).toBe(false);
  expect(openOrder.slice(-2)).toEqual(["show", "reopen"]);
  expect(catalog.returnToLibrary()).toBe(true);
  expect(sourceTrigger.textContent).toContain("全部来源");
  expect(findClass(harness.root, "vbody")[0].hidden).toBe(false);
  expect(openOrder.at(-1)).toBe("hide");
  expect(catalog.hgReopen).toHaveBeenCalledWith("ordinary.source", "c".repeat(64));

  findAll(favoriteCard, node => node.tagName === "BUTTON" && node.dataset.hgLibraryKey === "c".repeat(64))[0]!
    .dispatchEvent(new Event("click"));
  await flush(10);
  sourceTrigger = findAll(harness.root, node => node.tagName === "BUTTON" && node.className === "vod-picker-select")[0];
  sourceTrigger.dispatchEvent(new Event("click"));
  const pickerMenu = findClass(harness.root, "source-menu")[0];
  findAll(pickerMenu, node => node.tagName === "BUTTON" && node.textContent === "爱奇资源")[0]!
    .dispatchEvent(new Event("click"));
  await flush(20);
  expect(sourceTrigger.textContent).toContain("爱奇资源");
  expect(catalog.stopHub).toHaveBeenCalled();
  sourceTrigger.dispatchEvent(new Event("click"));
  const pickerSearch = findClass(harness.root, "vod-picker-search")[0];
  pickerSearch.value = "常规 HGhub";
  pickerSearch.dispatchEvent(new Event("input"));
  expect(pickerMenu.textContent).toContain("常规 HGhub");
  sourceTrigger.dispatchEvent(new Event("click"));
  findButton(harness.root, "全部来源")!.dispatchEvent(new Event("click"));
  await flush(20);
  findButton(harness.root, "收藏")!.dispatchEvent(new Event("click"));
  await flush(20);

  rows = rows.map(row => ({...row, available: false}));
  findButton(harness.root, "刷新 HGhub")!.dispatchEvent(new Event("click"));
  await flush(20);
  const refreshedCard = findClass(harness.root, "hg-library-card")[0];
  const unavailableOpen = findAll(refreshedCard, node => node.tagName === "BUTTON" && node.dataset.hgLibraryKey === "c".repeat(64))[0]!;
  expect(unavailableOpen.disabled).toBe(true);
  unavailableOpen.dispatchEvent(new Event("click"));
  expect(catalog.hgReopen).toHaveBeenCalledTimes(3);

  findButton(refreshedCard, "加入追剧")!.dispatchEvent(new Event("click"));
  await flush(20);
  expect(api).toHaveBeenCalledWith("/api/hghub/library", expect.objectContaining({
    body: {action: "track", key: "c".repeat(64), tracking: true},
  }));
  findButton(harness.root, "追剧")!.dispatchEvent(new Event("click"));
  await flush(20);
  expect(harness.root.textContent).toContain("HGhub 追剧 · 1");
  expect(harness.root.textContent).toContain("HGhub 追剧测试");
  expect(harness.sync.put).not.toHaveBeenCalledWith("vodFav", expect.anything());

  harness.cleanup();
  expect(catalog.hgActions).toBeUndefined();
  expect(catalog.stopVodForHub).toBeUndefined();
  expect(catalog.returnToLibrary).toBeUndefined();
});

it("aborts the HGhub list request and releases catalog hooks when VOD unmounts", async () => {
  const base = createVodNavigationApi();
  let resolveLibrary: ((value: {items: any[]}) => void) | undefined;
  let librarySignal: AbortSignal | undefined;
  const api = vi.fn((path: string, init?: Record<string, any>) => {
    if (path === "/api/hghub/library") {
      librarySignal = init?.signal;
      return new Promise<{items: any[]}>(resolve => { resolveLibrary = resolve; });
    }
    return base.api(path, init);
  });
  const catalog: Record<string, any> = {};
  const harness = createVodHistoryHarness(api as any, {catalog});
  await flush(10);
  expect(librarySignal).toBeTruthy();
  expect(catalog.hgActions).toBeTypeOf("function");
  expect(catalog.stopVodForHub).toBeTypeOf("function");

  harness.cleanup();
  expect(librarySignal?.aborted).toBe(true);
  expect(catalog.hgActions).toBeUndefined();
  expect(catalog.stopVodForHub).toBeUndefined();
  resolveLibrary?.({items: []});
  await flush(10);
});
