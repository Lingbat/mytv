import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// @ts-expect-error Browser-native ES module outside the Worker TS build.
import { installDirectPilot } from "../../src/client/direct-pilot.js";
// @ts-ignore Browser-native ES module outside the Worker TS build.
import { PILOT_CONFIG_ENDPOINT, directFailureMessage, parsePilotAuth, parsePilotConfig } from "../../src/client/direct-pilot-state.js";

const CSRF = "direct-pilot-admin-csrf";
const ITEM_ID = "cgtn";
const MEDIA_ORIGIN = "https://media.example";
const URL_SHA = "a".repeat(64);
const LIVE_CONFIG = Object.freeze({
  adminMatrix: false,
  live: Object.freeze({ itemId: ITEM_ID, mediaOrigin: MEDIA_ORIGIN, urlSha256: URL_SHA }),
});
const ADMIN_AUTH = Object.freeze({
  user: { id: "admin-1", role: "admin" },
  csrfToken: CSRF,
  expiresAt: null,
});

class FakeEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  propagationStopped = false;
  immediateStopped = false;
  target: any = null;
  currentTarget: any = null;
  key?: string;

  constructor(type: string, options: Record<string, any> = {}) {
    this.type = type;
    this.bubbles = options.bubbles !== false;
    this.cancelable = options.cancelable !== false;
    Object.assign(this, options);
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
  stopImmediatePropagation() {
    this.propagationStopped = true;
    this.immediateStopped = true;
  }
}

class FakeTarget {
  _listeners = new Map<string, Array<{ fn: Function; capture: boolean }>>();

  addEventListener(type: string, fn: Function, options: any = {}) {
    const capture = typeof options === "boolean" ? options : Boolean(options && options.capture);
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type)!.push({ fn, capture });
  }
  removeEventListener(type: string, fn: Function, options: any = {}) {
    const capture = typeof options === "boolean" ? options : Boolean(options && options.capture);
    const list = this._listeners.get(type);
    if (!list) return;
    const index = list.findIndex((entry) => entry.fn === fn && entry.capture === capture);
    if (index >= 0) list.splice(index, 1);
  }
  listenerCount(type: string) { return (this._listeners.get(type) || []).length; }
  _dispatchLocal(event: any, phase: "capture" | "bubble") {
    const list = this._listeners.get(event.type);
    if (!list) return;
    for (const entry of [...list]) {
      if (event.immediateStopped) break;
      if (phase === "capture" && !entry.capture) continue;
      if (phase === "bubble" && entry.capture) continue;
      event.currentTarget = this;
      entry.fn.call(this, event);
    }
  }
}

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = [];
  callback: Function;
  target: any = null;
  disconnected = false;

  constructor(callback: Function) {
    this.callback = callback;
    FakeMutationObserver.instances.push(this);
  }
  observe(target: any) { this.target = target; }
  disconnect() {
    this.disconnected = true;
    const index = FakeMutationObserver.instances.indexOf(this);
    if (index >= 0) FakeMutationObserver.instances.splice(index, 1);
  }
}

function matchesSelector(node: any, selector: string): boolean {
  if (!node || typeof node.getAttribute !== "function") return false;
  const text = selector.trim();
  if (/\s|,/.test(text)) return false;
  const match = /^([a-zA-Z][a-zA-Z0-9_-]*)?(?:#([a-zA-Z0-9_-]+))?(?:\.([a-zA-Z0-9_-]+))?(?:\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\])?$/.exec(text);
  if (!match) return false;
  const [, tag, id, cls, attr, dq, sq, bare] = match;
  if (tag && node.tagName.toLowerCase() !== tag.toLowerCase()) return false;
  if (id && node.getAttribute("id") !== id) return false;
  if (cls) {
    const classes = (node.getAttribute("class") || "").split(/\s+/).filter(Boolean);
    if (!classes.includes(cls)) return false;
  }
  if (attr) {
    if (node.getAttribute(attr) === null) return false;
    const expected = dq ?? sq ?? bare;
    if (expected !== undefined && node.getAttribute(attr) !== expected) return false;
  }
  return Boolean(tag || id || cls || attr);
}

class FakeText {
  ownerDocument: FakeDocument;
  parentNode: FakeElement | null = null;
  textContent: string;

  constructor(ownerDocument: FakeDocument, text: string) {
    this.ownerDocument = ownerDocument;
    this.textContent = text;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
}

class FakeElement extends FakeTarget {
  ownerDocument: FakeDocument;
  tagName: string;
  _attrs = new Map<string, string>();
  attributes: Array<{ name: string; value: string }> = [];
  children: Array<FakeElement | FakeText> = [];
  parentNode: any = null;
  dataset: Record<string, string> = {};
  hidden = false;
  disabled = false;
  checked = false;
  value = "";
  paused = true;
  ended = false;
  readyState = 0;
  currentSrc = "";
  src = "";
  srcObject: any = null;
  open = false;
  isContentEditable = false;
  style: Record<string, string> = {};
  _text = "";
  classNameValue = "";

  constructor(ownerDocument: FakeDocument, tagName: string) {
    super();
    this.ownerDocument = ownerDocument;
    this.tagName = String(tagName).toUpperCase();
  }
  get id() { return this.getAttribute("id") || ""; }
  set id(value: string) { this.setAttribute("id", value); }
  get className() { return this.getAttribute("class") || ""; }
  set className(value: string) {
    this.classNameValue = String(value);
    this.setAttribute("class", value);
  }
  get parentElement(): any { return this.parentNode instanceof FakeElement ? this.parentNode : null; }
  get isConnected() {
    let node: any = this;
    while (node) {
      if (node === this.ownerDocument) return true;
      node = node.parentNode || null;
    }
    return false;
  }
  get firstChild() { return this.children[0] || null; }
  get textContent(): string {
    if (this.children.length) return this.children.map((child) => child.textContent).join("");
    return this._text;
  }
  set textContent(value: string) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = String(value ?? "");
  }
  setAttribute(name: string, value: unknown) {
    const text = String(value);
    this._attrs.set(name, text);
    const existing = this.attributes.find((attr) => attr.name === name);
    if (existing) existing.value = text;
    else this.attributes.push({ name, value: text });
    if (name === "hidden") this.hidden = true;
    if (name === "disabled") this.disabled = true;
  }
  getAttribute(name: string) { return this._attrs.has(name) ? this._attrs.get(name)! : null; }
  hasAttribute(name: string) { return this._attrs.has(name); }
  removeAttribute(name: string) {
    this._attrs.delete(name);
    this.attributes = this.attributes.filter((attr) => attr.name !== name);
    if (name === "hidden") this.hidden = false;
    if (name === "disabled") this.disabled = false;
  }
  getAttributeNames() { return [...this._attrs.keys()]; }
  append(...nodes: any[]) {
    for (const raw of nodes) {
      if (raw === null || raw === undefined || raw === false) continue;
      const node = raw instanceof FakeElement || raw instanceof FakeText
        ? raw
        : new FakeText(this.ownerDocument, String(raw));
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.children.push(node);
    }
    this.ownerDocument._notify();
  }
  appendChild(node: any) { this.append(node); return node; }
  insertBefore(node: any, reference: any) {
    if (!node) return node;
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    const index = reference ? this.children.indexOf(reference) : -1;
    if (index < 0) this.children.push(node);
    else this.children.splice(index, 0, node);
    this.ownerDocument._notify();
    return node;
  }
  removeChild(node: any) {
    const index = this.children.indexOf(node);
    if (index >= 0) this.children.splice(index, 1);
    node.parentNode = null;
    this.ownerDocument._notify();
    return node;
  }
  replaceChild(newNode: any, oldNode: any) {
    const index = this.children.indexOf(oldNode);
    if (index < 0) return oldNode;
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    oldNode.parentNode = null;
    newNode.parentNode = this;
    this.children.splice(index, 1, newNode);
    this.ownerDocument._notify();
    return oldNode;
  }
  replaceChildren(...nodes: any[]) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = "";
    for (const raw of nodes) {
      if (!raw) continue;
      const node = raw instanceof FakeElement || raw instanceof FakeText
        ? raw
        : new FakeText(this.ownerDocument, String(raw));
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.children.push(node);
    }
    this.ownerDocument._notify();
  }
  replaceWith(...nodes: any[]) {
    const parent = this.parentNode;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index < 0) return;
    const inserted = nodes.filter(Boolean);
    for (const node of inserted) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = parent;
    }
    this.parentNode = null;
    parent.children.splice(index, 1, ...inserted);
    this.ownerDocument._notify();
  }
  after(...nodes: any[]) {
    const parent = this.parentNode;
    if (!parent) return;
    let index = parent.children.indexOf(this);
    if (index < 0) return;
    index += 1;
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = parent;
      parent.children.splice(index, 0, node);
      index += 1;
    }
    this.ownerDocument._notify();
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(node: any) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode || null;
    }
    return false;
  }
  closest(selector: string) {
    let current: any = this;
    while (current) {
      if (matchesSelector(current, selector)) return current;
      current = current.parentNode || null;
    }
    return null;
  }
  querySelectorAll(selector: string) {
    const found: any[] = [];
    const visit = (node: any) => {
      for (const child of node.children || []) {
        if (matchesSelector(child, selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] || null; }
  dispatchEvent(event: any) {
    event.target = this;
    const path: any[] = [];
    let node: any = this;
    while (node) {
      path.push(node);
      node = node.parentNode || null;
    }
    for (let index = path.length - 1; index >= 0; index -= 1) {
      const current = path[index];
      if (typeof current._dispatchLocal === "function") current._dispatchLocal(event, "capture");
      if (event.propagationStopped) return !event.defaultPrevented;
    }
    this._dispatchLocal(event, "bubble");
    if (event.propagationStopped) return !event.defaultPrevented;
    for (let index = 1; index < path.length; index += 1) {
      const current = path[index];
      if (typeof current._dispatchLocal === "function") current._dispatchLocal(event, "bubble");
      if (event.propagationStopped) break;
    }
    return !event.defaultPrevented;
  }
  click() { this.dispatchEvent(new FakeEvent("click", { bubbles: true })); }
  focus() {}
  showModal() { this.open = true; this.setAttribute("open", ""); }
  close() { this.open = false; this.removeAttribute("open"); }
  pause() { this.paused = true; }
  play() { this.paused = false; return Promise.resolve(); }
  load() {}
  canPlayType() { return "probably"; }
}

class FakeWindow extends FakeTarget {
  document: FakeDocument;
  navigator = { onLine: true };
  MutationObserver = FakeMutationObserver;
  fetch?: Function;

  constructor(doc: FakeDocument) {
    super();
    this.document = doc;
  }
  dispatchEvent(event: any) {
    event.target = this;
    this._dispatchLocal(event, "capture");
    if (!event.propagationStopped) this._dispatchLocal(event, "bubble");
    return !event.defaultPrevented;
  }
}

class FakeDocument extends FakeTarget {
  body: FakeElement;
  defaultView: FakeWindow | null = null;
  parentNode: any = null;
  _notifyScheduled = false;

  constructor() {
    super();
    this.body = new FakeElement(this, "body");
    this.body.parentNode = this;
  }
  get isConnected() { return true; }
  createElement(tagName: string) { return new FakeElement(this, tagName); }
  createTextNode(text: string) { return new FakeText(this, String(text)); }
  getElementById(id: string) {
    const visit = (node: any): any => {
      if (node.getAttribute && node.getAttribute("id") === id) return node;
      for (const child of node.children || []) {
        const found = visit(child);
        if (found) return found;
      }
      return null;
    };
    return visit(this.body);
  }
  querySelectorAll(selector: string) {
    const found: any[] = [];
    const visit = (node: any) => {
      for (const child of node.children || []) {
        if (matchesSelector(child, selector)) found.push(child);
        visit(child);
      }
    };
    visit(this.body);
    return found;
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] || null; }
  _notify() {
    if (this._notifyScheduled) return;
    this._notifyScheduled = true;
    queueMicrotask(() => {
      this._notifyScheduled = false;
      for (const observer of [...FakeMutationObserver.instances]) {
        if (!observer.disconnected && observer.target) {
          observer.callback([{ type: "childList", target: observer.target }], observer);
        }
      }
    });
  }
}

function createEnvironment() {
  FakeMutationObserver.instances = [];
  const doc = new FakeDocument();
  const win = new FakeWindow(doc);
  doc.defaultView = win;
  doc.parentNode = win;
  return { doc, win };
}

function buildAdminPage(doc: FakeDocument) {
  const main = doc.createElement("main");
  main.setAttribute("class", "page admin-page");
  const layout = doc.createElement("div");
  layout.setAttribute("class", "admin-layout");
  const nav = doc.createElement("nav");
  nav.setAttribute("class", "admin-nav");
  const panel = doc.createElement("section");
  panel.setAttribute("id", "admin-panel");
  panel.setAttribute("class", "admin-content");
  layout.append(nav, panel);
  main.append(layout);
  doc.body.replaceChildren(main);
  return { main, layout, nav, panel };
}

function buildLivePage(doc: FakeDocument) {
  const main = doc.createElement("main");
  main.setAttribute("id", "main-content");
  const list = doc.createElement("div");
  list.setAttribute("id", "channel-list");
  const channelButton = doc.createElement("button");
  channelButton.setAttribute("data-action", "play-channel");
  channelButton.textContent = "普通频道";
  list.append(channelButton);
  const panel = doc.createElement("section");
  panel.setAttribute("id", "player-panel");
  const eyebrow = doc.createElement("p");
  eyebrow.setAttribute("id", "now-playing-eyebrow");
  eyebrow.textContent = "等待播放";
  const title = doc.createElement("h2");
  title.setAttribute("id", "now-playing-title");
  title.textContent = "选择一个频道开始观看";
  const meta = doc.createElement("p");
  meta.setAttribute("id", "now-playing-meta");
  meta.textContent = "普通播放提示";
  const line = doc.createElement("span");
  line.setAttribute("id", "now-playing-line");
  line.textContent = "未开始";
  const shell = doc.createElement("div");
  shell.setAttribute("class", "video-shell");
  const video = doc.createElement("video");
  video.setAttribute("id", "video-player");
  video.setAttribute("data-testid", "video-player");
  video.setAttribute("controls", "");
  video.setAttribute("playsinline", "");
  video.setAttribute("preload", "metadata");
  const empty = doc.createElement("div");
  empty.setAttribute("id", "player-empty");
  empty.hidden = false;
  shell.append(video, empty);
  const controls = doc.createElement("div");
  controls.setAttribute("class", "player-controls");
  const controlIds = ["player-play", "player-mute", "player-volume", "player-fullscreen"];
  for (const id of controlIds) {
    const control = doc.createElement(id === "player-volume" ? "input" : "button");
    control.setAttribute("id", id);
    controls.append(control);
  }
  const mpPanel = doc.createElement("div");
  mpPanel.setAttribute("class", "mp-panel");
  const tune = doc.createElement("div");
  tune.setAttribute("class", "live-tune");
  const dvr = doc.createElement("div");
  dvr.setAttribute("class", "live-dvr");
  const statusRow = doc.createElement("div");
  statusRow.setAttribute("id", "player-status-row");
  statusRow.dataset.state = "idle";
  const status = doc.createElement("p");
  status.setAttribute("id", "player-status");
  status.textContent = "点击频道开始播放";
  statusRow.append(status);
  const hint = doc.createElement("p");
  hint.setAttribute("class", "player-hint");
  hint.textContent = "普通播放提示";
  panel.append(eyebrow, title, meta, line, shell, controls, mpPanel, tune, dvr, statusRow, hint);
  main.append(list, panel);
  doc.body.replaceChildren(main);
  return { main, list, channelButton, panel, shell, video, empty, controls, mpPanel, tune, dvr, statusRow, status, hint };
}

async function flush() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn(async () => body),
  };
}

function makeFetch(config: unknown = LIVE_CONFIG, options: { status?: number } = {}) {
  const calls: Array<{ url: string; init: any }> = [];
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    calls.push({ url, init });
    if (url === PILOT_CONFIG_ENDPOINT) return jsonResponse(config, options.status ?? 200);
    throw new Error(`unexpected fetch: ${url}`);
  });
  return { calls, fetchImpl };
}

function makePlayer(options: { play?: Function; stop?: Function } = {}) {
  const calls: any[] = [];
  const player = {
    play: vi.fn(async (itemId: string) => {
      calls.push(["play", itemId]);
      if (options.play) return options.play(itemId);
    }),
    stop: vi.fn(async (stopOptions?: any) => {
      calls.push(["stop", stopOptions]);
      return options.stop ? options.stop(stopOptions) : { released: true };
    }),
    seek: vi.fn(),
  };
  return { player, calls };
}

afterEach(() => {
  FakeMutationObserver.instances = [];
  vi.restoreAllMocks();
});

describe("direct-pilot pure contract helpers", () => {
  it("accepts only an unexpired admin session with CSRF and validates config strictly", () => {
    const auth = parsePilotAuth(ADMIN_AUTH, { now: 100 });
    expect(auth).toEqual({
      key: `admin-1\u0000admin\u0000${CSRF}\u0000`,
      userId: "admin-1",
      csrf: CSRF,
    });
    expect(parsePilotAuth({ ...ADMIN_AUTH, user: { id: "u", role: "user" } })).toBeNull();
    expect(parsePilotAuth({ ...ADMIN_AUTH, csrfToken: "" })).toBeNull();
    expect(parsePilotAuth({ ...ADMIN_AUTH, expiresAt: 99 }, { now: 100_000 })).toBeNull();
    expect(parsePilotConfig(LIVE_CONFIG)).toEqual(LIVE_CONFIG);
    expect(parsePilotConfig({ adminMatrix: true, live: null })).toEqual({ adminMatrix: true, live: null });
    expect(parsePilotConfig({ adminMatrix: true, live: { ...LIVE_CONFIG.live, extra: true } })).toBeNull();
    expect(parsePilotConfig({ adminMatrix: false, live: { ...LIVE_CONFIG.live, mediaOrigin: "https://media.example/" } })).toBeNull();
    expect(parsePilotConfig({ adminMatrix: false, live: { ...LIVE_CONFIG.live, itemId: "unknown" } })).toBeNull();
    expect(parsePilotConfig({ adminMatrix: false, live: { ...LIVE_CONFIG.live, urlSha256: "A".repeat(64) } })).toBeNull();
    expect(directFailureMessage({ code: "renew_failed", phase: "renew" }, { afterStart: true }))
      .toContain("不会自动回退代理");
  });
});

describe("formal direct-pilot client", () => {
  it("never reads pilot-config without an authenticated admin session and treats 404 as closed", async () => {
    const { doc, win } = createEnvironment();
    buildLivePage(doc);
    let auth: any = { user: null, csrfToken: null };
    const fetchImpl = vi.fn(async () => jsonResponse({ adminMatrix: true, live: null }));
    const cleanup = installDirectPilot({ document: doc, window: win, getAuth: () => auth, fetchImpl, Hls: function Hls() {} });
    await flush();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(doc.getElementById("direct-pilot-controls")).toBeNull();
    expect(doc.getElementById("pilot-matrix-open")).toBeNull();

    auth = { user: { id: "u1", role: "user" }, csrfToken: "user-csrf" };
    win.dispatchEvent(new FakeEvent("popstate"));
    await flush();
    expect(fetchImpl).not.toHaveBeenCalled();

    auth = ADMIN_AUTH;
    const closed = makeFetch({ adminMatrix: false, live: null }, { status: 404 });
    await cleanup();
    const cleanupClosed = installDirectPilot({
      document: doc,
      window: win,
      getAuth: () => auth,
      fetchImpl: closed.fetchImpl,
      Hls: function Hls() {},
    });
    await flush();
    expect(closed.calls.map((call) => call.url)).toEqual([PILOT_CONFIG_ENDPOINT]);
    expect(doc.getElementById("direct-pilot-controls")).toBeNull();
    expect(doc.getElementById("pilot-matrix-open")).toBeNull();
    await cleanupClosed();
  });

  it("mounts admin matrix only for adminMatrix=true and live UI only for live config, reading config once", async () => {
    const { doc, win } = createEnvironment();
    buildAdminPage(doc);
    const matrixOnly = makeFetch({ adminMatrix: true, live: null });
    const cleanupMatrix = installDirectPilot({
      document: doc,
      window: win,
      getAuth: () => ADMIN_AUTH,
      fetchImpl: matrixOnly.fetchImpl,
      Hls: function Hls() {},
    });
    await flush();
    expect(matrixOnly.calls).toHaveLength(1);
    expect(matrixOnly.calls[0].init).toMatchObject({
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { Accept: "application/json" },
    });
    expect(doc.getElementById("pilot-matrix-open")).not.toBeNull();
    expect(doc.getElementById("direct-pilot-controls")).toBeNull();
    expect(matrixOnly.calls.some((call) => call.url === "/api/admin/pilot-matrix")).toBe(false);
    await cleanupMatrix();
    expect(doc.getElementById("pilot-matrix-open")).toBeNull();
    expect(doc.getElementById("pilot-matrix-dialog")).toBeNull();

    const livePage = createEnvironment();
    buildLivePage(livePage.doc);
    const liveOnly = makeFetch({ adminMatrix: false, live: LIVE_CONFIG.live });
    const cleanupLive = installDirectPilot({
      document: livePage.doc,
      window: livePage.win,
      getAuth: () => ADMIN_AUTH,
      fetchImpl: liveOnly.fetchImpl,
      Hls: function Hls() {},
    });
    await flush();
    expect(liveOnly.calls).toHaveLength(1);
    expect(livePage.doc.getElementById("direct-pilot-controls")).not.toBeNull();
    expect(livePage.doc.getElementById("pilot-matrix-open")).toBeNull();
    expect(livePage.doc.getElementById("pilot-live-1")).toBeNull();
    expect(livePage.doc.getElementById("pilot-live-2")).toBeNull();
    await cleanupLive();
  });

  it("requires explicit IP-exposure consent before creating a real-mode player and isolates the original player", async () => {
    const { doc, win } = createEnvironment();
    const page = buildLivePage(doc);
    const { calls: fetchCalls, fetchImpl } = makeFetch();
    const { player, calls } = makePlayer();
    const createPlayer = vi.fn((_options: any) => player);
    const Hls = function Hls() {};
    let legacyClicks = 0;
    let legacyKeys = 0;
    let remoteEvents = 0;
    page.channelButton.addEventListener("click", () => { legacyClicks += 1; });
    win.addEventListener("keydown", () => { legacyKeys += 1; });
    win.addEventListener("mytv:remote", () => { remoteEvents += 1; });

    const cleanup = installDirectPilot({
      document: doc,
      window: win,
      getAuth: () => ADMIN_AUTH,
      fetchImpl,
      Hls,
      createPlayer,
    });
    await flush();
    expect(fetchCalls.map((call) => call.url)).toEqual([PILOT_CONFIG_ENDPOINT]);
    expect(createPlayer).not.toHaveBeenCalled();
    const consent = doc.getElementById("direct-pilot-consent") as any;
    const start = doc.getElementById("direct-pilot-start") as any;
    expect(consent.checked).toBe(false);
    expect(start.disabled).toBe(true);

    start.dispatchEvent(new FakeEvent("click"));
    await flush();
    expect(createPlayer).not.toHaveBeenCalled();
    expect(fetchCalls).toHaveLength(1);

    consent.checked = true;
    consent.dispatchEvent(new FakeEvent("change"));
    expect(start.disabled).toBe(false);
    start.dispatchEvent(new FakeEvent("click"));
    await flush();

    expect(createPlayer).toHaveBeenCalledTimes(1);
    const options = createPlayer.mock.calls[0]![0];
    expect(options.element).not.toBe(page.video);
    expect(options.element.getAttribute("id")).toBe("video-player");
    expect(options.element.getAttribute("controls")).toBe("");
    expect(options).toMatchObject({
      csrf: CSRF,
      mediaOrigin: MEDIA_ORIGIN,
      Hls,
      enabledChannels: ["live"],
      realLive: { itemId: ITEM_ID, urlSha256: URL_SHA },
    });
    expect(typeof options.onFailure).toBe("function");
    expect(doc.getElementById("video-player")).toBe(options.element);
    expect(doc.getElementById("player-play").disabled).toBe(true);
    expect(doc.getElementById("player-empty").hidden).toBe(true);
    expect(doc.getElementById("player-status-row").hidden).toBe(true);
    expect(page.controls.hidden).toBe(true);
    expect(page.mpPanel.hidden).toBe(true);
    expect(page.tune.hidden).toBe(true);
    expect(calls).toEqual([["stop", undefined], ["play", ITEM_ID]]);
    expect(doc.getElementById("direct-pilot-status").textContent).toContain("直连播放中");
    expect(fetchCalls.some((call) => call.url.startsWith("/api/v2/") || call.url.startsWith("/p/"))).toBe(false);

    page.channelButton.dispatchEvent(new FakeEvent("click", { bubbles: true }));
    win.dispatchEvent(new FakeEvent("keydown", { key: "q" }));
    win.dispatchEvent(new FakeEvent("mytv:remote", { detail: { action: "next" } }));
    expect(legacyClicks).toBe(0);
    expect(legacyKeys).toBe(0);
    expect(remoteEvents).toBe(0);

    calls.length = 0;
    doc.getElementById("direct-pilot-stop").dispatchEvent(new FakeEvent("click"));
    await flush();
    expect(calls).toEqual([["stop", { reportRelease: true }]]);
    expect(doc.getElementById("video-player")).toBe(page.video);
    expect(page.video.isConnected).toBe(true);
    expect(page.controls.hidden).toBe(false);
    expect(page.mpPanel.hidden).toBe(false);
    expect(page.tune.hidden).toBe(false);
    expect(doc.getElementById("player-play").disabled).toBe(false);
    expect(doc.getElementById("player-empty").hidden).toBe(false);
    expect(doc.getElementById("now-playing-title").textContent).toBe("选择一个频道开始观看");
    expect(doc.getElementById("direct-pilot-status").textContent).toContain("已确认释放租约");
    expect(consent.checked).toBe(false);
    expect(doc.getElementById("direct-pilot-start").disabled).toBe(true);
    await cleanup();
  });

  it("refuses to enter direct mode while the original player still holds media or is playing", async () => {
    const { doc, win } = createEnvironment();
    const page = buildLivePage(doc);
    page.video.src = "https://legacy.example/live.m3u8";
    const { fetchImpl } = makeFetch();
    const createPlayer = vi.fn();
    const cleanup = installDirectPilot({
      document: doc,
      window: win,
      getAuth: () => ADMIN_AUTH,
      fetchImpl,
      Hls: function Hls() {},
      createPlayer,
    });
    await flush();
    const consent = doc.getElementById("direct-pilot-consent") as any;
    consent.checked = true;
    consent.dispatchEvent(new FakeEvent("change"));
    doc.getElementById("direct-pilot-start").dispatchEvent(new FakeEvent("click"));
    await flush();
    expect(createPlayer).not.toHaveBeenCalled();
    expect(doc.getElementById("direct-pilot-status").textContent).toContain("原播放器仍在播放或持有媒体源");
    expect(doc.getElementById("video-player")).toBe(page.video);
    await cleanup();
  });

  it("keeps strict isolation on failure, supports manual retry, and reports unconfirmed lease release", async () => {
    const { doc, win } = createEnvironment();
    const page = buildLivePage(doc);
    const { fetchImpl } = makeFetch();
    let failOnce = true;
    const { player, calls } = makePlayer({
      play: async () => {
        if (failOnce) {
          failOnce = false;
          const error: any = new Error("media down");
          error.code = "media_unreachable";
          error.phase = "media";
          throw error;
        }
      },
      stop: () => ({ released: false }),
    });
    const cleanup = installDirectPilot({
      document: doc,
      window: win,
      getAuth: () => ADMIN_AUTH,
      fetchImpl,
      Hls: function Hls() {},
      createPlayer: () => player,
    });
    await flush();
    const consent = doc.getElementById("direct-pilot-consent") as any;
    consent.checked = true;
    consent.dispatchEvent(new FakeEvent("change"));
    doc.getElementById("direct-pilot-start").dispatchEvent(new FakeEvent("click"));
    await flush();

    expect(doc.getElementById("video-player")).not.toBe(page.video);
    expect(doc.getElementById("direct-pilot-status").textContent).toMatch(/直连播放失败.*不会自动回退代理/);
    expect((doc.getElementById("direct-pilot-retry") as any).disabled).toBe(false);

    calls.length = 0;
    doc.getElementById("direct-pilot-retry").dispatchEvent(new FakeEvent("click"));
    await flush();
    expect(calls).toEqual([["stop", undefined], ["play", ITEM_ID]]);
    expect(doc.getElementById("direct-pilot-status").textContent).toContain("直连播放中");

    calls.length = 0;
    doc.getElementById("direct-pilot-stop").dispatchEvent(new FakeEvent("click"));
    await flush();
    expect(calls).toEqual([["stop", { reportRelease: true }]]);
    expect(doc.getElementById("direct-pilot-status").textContent).toContain("服务端未确认释放租约");
    expect(doc.getElementById("video-player")).toBe(page.video);
    await cleanup();
  });

  it("handles async renew/lease failure without proxy fallback or leaving the old player restored", async () => {
    const { doc, win } = createEnvironment();
    const page = buildLivePage(doc);
    const { fetchImpl } = makeFetch();
    const { player, calls } = makePlayer();
    let playerOptions: any = null;
    const cleanup = installDirectPilot({
      document: doc,
      window: win,
      getAuth: () => ADMIN_AUTH,
      fetchImpl,
      Hls: function Hls() {},
      createPlayer: (options: any) => { playerOptions = options; return player; },
    });
    await flush();
    const consent = doc.getElementById("direct-pilot-consent") as any;
    consent.checked = true;
    consent.dispatchEvent(new FakeEvent("change"));
    doc.getElementById("direct-pilot-start").dispatchEvent(new FakeEvent("click"));
    await flush();
    expect(playerOptions).not.toBeNull();

    playerOptions.onFailure({ code: "renew_failed", phase: "renew" });
    expect(doc.getElementById("direct-pilot-status").textContent).toMatch(/直连播放已停止.*续租失败.*不会自动回退代理/);
    expect(doc.getElementById("video-player")).not.toBe(page.video);
    expect((doc.getElementById("direct-pilot-retry") as any).disabled).toBe(false);

    calls.length = 0;
    doc.getElementById("direct-pilot-retry").dispatchEvent(new FakeEvent("click"));
    await flush();
    expect(calls).toEqual([["stop", undefined], ["play", ITEM_ID]]);
    await cleanup();
  });

  it("cleans up on offline, never auto-replays online, and retries only after fresh consent", async () => {
    const { doc, win } = createEnvironment();
    const page = buildLivePage(doc);
    const { fetchImpl } = makeFetch();
    const { player, calls } = makePlayer();
    const cleanup = installDirectPilot({
      document: doc,
      window: win,
      getAuth: () => ADMIN_AUTH,
      fetchImpl,
      Hls: function Hls() {},
      createPlayer: () => player,
    });
    await flush();
    const consent = doc.getElementById("direct-pilot-consent") as any;
    consent.checked = true;
    consent.dispatchEvent(new FakeEvent("change"));
    doc.getElementById("direct-pilot-start").dispatchEvent(new FakeEvent("click"));
    await flush();
    expect(calls.some((entry) => entry[0] === "play")).toBe(true);

    calls.length = 0;
    win.dispatchEvent(new FakeEvent("offline"));
    await flush();
    expect(calls).toEqual([["stop", { reportRelease: true }]]);
    expect(doc.getElementById("video-player")).toBe(page.video);
    expect(doc.getElementById("direct-pilot-status").textContent).toContain("不会自动重连");
    expect((doc.getElementById("direct-pilot-retry") as any).disabled).toBe(true);

    calls.length = 0;
    win.dispatchEvent(new FakeEvent("online"));
    await flush();
    expect(calls).toEqual([]);
    expect(doc.getElementById("direct-pilot-status").textContent).toContain("手动重试");

    const freshConsent = doc.getElementById("direct-pilot-consent") as any;
    freshConsent.checked = true;
    freshConsent.dispatchEvent(new FakeEvent("change"));
    const retry = doc.getElementById("direct-pilot-retry") as any;
    expect(retry.disabled).toBe(false);
    retry.dispatchEvent(new FakeEvent("click"));
    await flush();
    expect(calls.filter((entry) => entry[0] === "play")).toHaveLength(1);
    await cleanup();
  });

  it("stops and clears UI/config on logout or account switch, then refetches only for the new admin session", async () => {
    const { doc, win } = createEnvironment();
    const page = buildLivePage(doc);
    const requests: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      requests.push(url);
      return jsonResponse(LIVE_CONFIG);
    });
    const { player, calls } = makePlayer();
    let auth: any = ADMIN_AUTH;
    const cleanup = installDirectPilot({
      document: doc,
      window: win,
      getAuth: () => auth,
      fetchImpl,
      Hls: function Hls() {},
      createPlayer: () => player,
    });
    await flush();
    const consent = doc.getElementById("direct-pilot-consent") as any;
    consent.checked = true;
    consent.dispatchEvent(new FakeEvent("change"));
    doc.getElementById("direct-pilot-start").dispatchEvent(new FakeEvent("click"));
    await flush();

    calls.length = 0;
    auth = { user: null, csrfToken: null };
    win.dispatchEvent(new FakeEvent("popstate"));
    await flush();
    expect(calls).toEqual([["stop", { reportRelease: true }]]);
    expect(doc.getElementById("direct-pilot-controls")).toBeNull();
    expect(doc.getElementById("video-player")).toBe(page.video);
    expect(requests).toHaveLength(1);

    const main = doc.createElement("main");
    doc.body.replaceChildren(main);
    await flush();
    buildLivePage(doc);
    await flush();
    expect(doc.getElementById("direct-pilot-controls")).toBeNull();

    auth = { user: { id: "admin-2", role: "admin" }, csrfToken: "csrf-2", expiresAt: null };
    win.dispatchEvent(new FakeEvent("popstate"));
    await flush();
    expect(requests).toHaveLength(2);
    expect(doc.getElementById("direct-pilot-controls")).not.toBeNull();
    expect((doc.getElementById("direct-pilot-consent") as any).checked).toBe(false);
    expect((doc.getElementById("direct-pilot-start") as any).disabled).toBe(true);
    await cleanup();
  });

  it("cleans up SPA routes and pagehide, removes listeners, and never embeds synthetic controls", async () => {
    const { doc, win } = createEnvironment();
    const page = buildLivePage(doc);
    const { fetchImpl } = makeFetch();
    const { player, calls } = makePlayer();
    const cleanup = installDirectPilot({
      document: doc,
      window: win,
      getAuth: () => ADMIN_AUTH,
      fetchImpl,
      Hls: function Hls() {},
      createPlayer: () => player,
    });
    await flush();
    const consent = doc.getElementById("direct-pilot-consent") as any;
    consent.checked = true;
    consent.dispatchEvent(new FakeEvent("change"));
    doc.getElementById("direct-pilot-start").dispatchEvent(new FakeEvent("click"));
    await flush();

    calls.length = 0;
    win.dispatchEvent(new FakeEvent("pagehide"));
    await flush();
    expect(calls).toEqual([["stop", { reportRelease: true }]]);
    expect(doc.getElementById("direct-pilot-controls")).toBeNull();
    expect(doc.getElementById("video-player")).toBe(page.video);

    calls.length = 0;
    win.dispatchEvent(new FakeEvent("pageshow"));
    await flush();
    expect(doc.getElementById("direct-pilot-controls")).not.toBeNull();
    expect(calls).toEqual([]);

    await cleanup();
    expect(win.listenerCount("offline")).toBe(0);
    expect(win.listenerCount("online")).toBe(0);
    expect(win.listenerCount("pagehide")).toBe(0);
    expect(win.listenerCount("pageshow")).toBe(0);
    expect(FakeMutationObserver.instances).toHaveLength(0);

    const source = readFileSync(resolve("src/client/direct-pilot.js"), "utf8");
    expect(source).not.toMatch(/pilot-live-[12]|['"]live-[12]['"]|app-live\.js|合成/);
    expect(source).toContain("from '../../scripts/direct-pilot/app-matrix.js'");
    expect(source).toContain("from '../../scripts/direct-pilot/player.js'");
  });
});
