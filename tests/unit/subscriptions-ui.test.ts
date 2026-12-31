import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountSubscriptions } = await import(
  pathToFileURL(resolve("public/assets/subscriptions.js")).href
);
const { mountSourceInspector } = await import(
  pathToFileURL(resolve("public/assets/source-inspector.js")).href
);

class FakeNode extends EventTarget {
  tagName: string;
  children: Array<FakeNode | string> = [];
  parentNode: FakeNode | null = null;
  attributes = new Map<string, string>();
  className = "";
  dataset: Record<string, string> = {};
  hidden = false;
  disabled = false;
  checked = false;
  value = "";
  isConnected = true;
  focused = false;
  scrolled = false;
  private text = "";

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }

  setAttribute(name: string, value: unknown) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) {
      if (item === null || item === undefined || item === false) continue;
      if (typeof item === "object") {
        const node = item as FakeNode;
        if (node.parentNode) node.parentNode.removeChild(node);
        node.parentNode = this;
        this.children.push(node);
      } else {
        this.children.push(String(item));
      }
    }
  }

  replaceChildren(...items: unknown[]) {
    for (const child of this.children) {
      if (typeof child !== "string") child.parentNode = null;
    }
    this.children = [];
    this.text = "";
    this.append(...items);
  }

  removeChild(child: FakeNode | string) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    if (typeof child !== "string") child.parentNode = null;
    return child;
  }

  insertBefore(node: FakeNode, reference: FakeNode | null) {
    if (node.parentNode) node.parentNode.removeChild(node);
    const index = reference ? this.children.indexOf(reference) : -1;
    node.parentNode = this;
    if (index >= 0) this.children.splice(index, 0, node);
    else this.children.push(node);
    return node;
  }

  insertAdjacentElement(position: string, node: FakeNode) {
    if (position !== "afterend" || !this.parentNode) return null;
    if (node.parentNode) node.parentNode.removeChild(node);
    const index = this.parentNode.children.indexOf(this);
    node.parentNode = this.parentNode;
    this.parentNode.children.splice(index + 1, 0, node);
    return node;
  }

  querySelector(selector: string) {
    if (!selector.startsWith("#")) return null;
    const id = selector.slice(1);
    return findAll(this, node => node.getAttribute("id") === id)[0] || null;
  }

  focus() {
    this.focused = true;
  }

  scrollIntoView() {
    this.scrolled = true;
  }

  get textContent(): string {
    if (this.children.length) {
      return this.children.map(child => typeof child === "string" ? child : child.textContent).join("");
    }
    return this.text;
  }

  set textContent(value: unknown) {
    for (const child of this.children) {
      if (typeof child !== "string") child.parentNode = null;
    }
    this.children = [];
    this.text = String(value ?? "");
  }
}

function fakeH(tag: string, attrs?: Record<string, unknown> | null, ...children: unknown[]) {
  const node = new FakeNode(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = String(value);
    else if (key === "text") node.textContent = String(value);
    else if (key === "dataset") node.dataset = value as Record<string, string>;
    else if (key === "on") {
      for (const [event, handler] of Object.entries(value as Record<string, EventListener>)) {
        node.addEventListener(event, handler);
      }
    } else if (key === "value") {
      node.value = String(value);
      node.setAttribute("value", value);
    } else if (key === "checked") {
      node.checked = Boolean(value);
      if (value) node.setAttribute("checked", "");
    } else if (key === "disabled") {
      node.disabled = Boolean(value);
      if (value) node.setAttribute("disabled", "");
    } else if (key === "hidden") {
      node.hidden = Boolean(value);
      if (value) node.setAttribute("hidden", "");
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
    for (const child of node.children) {
      if (typeof child !== "string") walk(child);
    }
  };
  walk(root);
  return matches;
}

function findById(root: FakeNode, id: string) {
  return findAll(root, node => node.getAttribute("id") === id)[0];
}

function buttonByText(root: FakeNode, text: string) {
  return findAll(root, node => node.tagName === "BUTTON" && node.textContent === text)[0];
}

function itemById(root: FakeNode, id: string) {
  return findAll(root, node =>
    node.tagName === "ARTICLE" && node.getAttribute("data-subscription-id") === id)[0];
}

function checkboxesIn(root: FakeNode) {
  return findAll(root, node =>
    node.tagName === "INPUT" && node.getAttribute("type") === "checkbox");
}

async function settle() {
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
}

function makeSummary(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub_1",
    name: "常用仓库",
    version: 2,
    count: 7,
    format: "tvbox",
    remote: true,
    updatedAt: 1760000002000,
    ...overrides,
  };
}

function makeInspection(overrides: Record<string, unknown> = {}) {
  return {
    format: "tvbox",
    name: "示例订阅",
    entries: [
      {
        kind: "cms",
        name: "点播甲",
        url: "https://cms.example/api.php/provide/vod/",
        reason: "MacCMS JSON 候选，尚未验证搜索和播放",
      },
      {
        kind: "hpp",
        name: "插件乙",
        url: "https://raw.example/plugins/b.js",
        id: "plugin-b",
        reason: "插件版本 1.2.3，仅识别 HPP 清单，未执行插件",
        enabled: false,
        mature: false,
      },
      {
        kind: "live",
        name: "直播丙",
        url: "https://live.example/list.m3u",
        reason: "直播列表候选，需预览频道",
      },
      {
        kind: "cms",
        name: "点播丁",
        url: "https://d.example/api.php/provide/vod/",
        reason: "MacCMS JSON 候选，尚未验证搜索和播放",
      },
      {
        kind: "cms",
        name: "点播戊",
        url: "https://e.example/api.php/provide/vod/",
        reason: "MacCMS JSON 候选，尚未验证搜索和播放",
      },
      {
        kind: "hpp",
        name: "插件己",
        url: "https://raw.example/plugins/f.js",
        id: "plugin-f",
        reason: "插件版本 2.0.0，仅识别 HPP 清单，未执行插件",
      },
      {
        kind: "cms",
        name: "点播庚",
        url: "https://g.example/api.php/provide/vod/",
        reason: "MacCMS JSON 候选，尚未验证搜索和播放",
      },
    ],
    warnings: ["已忽略 1 个重复地址"],
    ...overrides,
  };
}

function makeDetail(overrides: Record<string, unknown> = {}) {
  const version = typeof overrides.version === "number" ? overrides.version : 2;
  return {
    name: "示例订阅",
    version,
    expectedVersion: version,
    versions: [
      { version, createdAt: 1760000002000 },
      { version: 1, createdAt: 1760000001000 },
    ].filter((item, index, list) => item.version >= 1 && list.findIndex(other => other.version === item.version) === index),
    inspection: makeInspection(),
    ...overrides,
  };
}

function createUi(apiRequest: ReturnType<typeof vi.fn>, extra: Record<string, unknown> = {}) {
  const root = new FakeNode("div");
  const panel = new FakeNode("section");
  panel.setAttribute("id", "inspect-panel");
  const input = new FakeNode("textarea");
  input.setAttribute("id", "inspect-input");
  root.append(panel, input);
  mountSubscriptions(root, { h: fakeH, apiRequest, ...extra });
  const card = () => findById(root, "subscription-panel");
  return { root, panel, input, card };
}

function apiRouter(handlers: Record<string, (options?: any) => any>) {
  return vi.fn(async (path: string, options?: { method?: string; body?: unknown; redirectOn401?: unknown }) => {
    const method = String((options && options.method) || "GET").toUpperCase();
    const key = method + " " + path;
    const handler = handlers[key];
    if (!handler) throw new Error("unexpected request: " + key);
    return handler(options);
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("saved subscription UI", () => {
  it("degrades on old templates and creates/reuses one card directly after the inspector", async () => {
    const noRequest = vi.fn();
    expect(() => mountSubscriptions(
      { isConnected: true, querySelector: () => null },
      { h: fakeH, apiRequest: noRequest },
    )).not.toThrow();
    expect(noRequest).not.toHaveBeenCalled();

    const missingInput = new FakeNode("div");
    const legacyPanel = new FakeNode("section");
    legacyPanel.setAttribute("id", "inspect-panel");
    missingInput.append(legacyPanel);
    mountSubscriptions(missingInput, { h: fakeH, apiRequest: noRequest });
    expect(noRequest).not.toHaveBeenCalled();
    expect(findById(missingInput, "subscription-panel")).toBeUndefined();

    const hostileName = '<img src=x onerror="alert(1)">';
    const apiRequest = vi.fn().mockResolvedValue({ subscriptions: [makeSummary({ name: hostileName })] });
    const ui = createUi(apiRequest);
    await settle();

    expect(apiRequest).toHaveBeenCalledWith("/api/admin/subscriptions");
    expect(apiRequest.mock.calls[0]).toHaveLength(1);
    const firstCard = ui.card();
    expect(firstCard).toBeTruthy();
    expect(ui.root.children[0]).toBe(ui.panel);
    expect(ui.root.children[1]).toBe(firstCard);
    expect(firstCard!.textContent).toContain(hostileName);
    expect(firstCard!.textContent).toContain("展开快照");
    expect(findAll(firstCard!, node => node.tagName === "IMG" || node.tagName === "SCRIPT")).toEqual([]);

    mountSubscriptions(ui.root, { h: fakeH, apiRequest });
    await settle();
    expect(findAll(ui.root, node => node.getAttribute("id") === "subscription-panel")).toHaveLength(1);
    expect(ui.root.children[1]).toBe(firstCard);
    expect(apiRequest).toHaveBeenCalledTimes(2);
  });

  it("renders fixed presets from the list response and hides them for old responses", async () => {
    const legacyApi = vi.fn().mockResolvedValue({ subscriptions: [] });
    const legacy = createUi(legacyApi);
    await settle();
    const legacySection = findById(legacy.card()!, "subscription-presets")!;
    expect(legacySection.hidden).toBe(true);
    expect(findAll(legacySection, node => node.tagName === "BUTTON")).toHaveLength(0);
    expect(legacy.card()!.textContent).not.toContain("固定订阅入口");
    expect(legacyApi).toHaveBeenCalledTimes(1);

    const presets = [
      { key: "fan-tai-ying", group: "饭太硬", name: "饭太硬 · 主仓", description: "读取饭太硬固定配置" },
      { key: "xiaohezi-4k", group: "小盒子", name: "小盒子 · 4K", description: "读取 4K 固定入口" },
      { key: "xiaohezi-multi", group: "小盒子", name: "小盒子 · 多仓", description: "读取多仓固定入口" },
    ];
    const listingApi = vi.fn().mockResolvedValue({ subscriptions: [], presets });
    const ui = createUi(listingApi);
    await settle();

    expect(listingApi).toHaveBeenCalledTimes(1);
    const section = findById(ui.card()!, "subscription-presets")!;
    expect(section.hidden).toBe(false);
    const buttons = findAll(section, node => node.tagName === "BUTTON");
    expect(buttons.map(button => button.textContent)).toEqual(presets.map(preset => preset.name));
    expect(buttons[0].getAttribute("title")).toBe(presets[0].description);
    expect(buttons[1].getAttribute("title")).toBe(presets[1].description);
    expect(section.textContent).toContain("饭太硬");
    expect(section.textContent).toContain("小盒子");
    expect(section.textContent).toContain("读取 4K 固定入口");
  });

  it("connects fixed presets, upserts summaries and expands their snapshots", async () => {
    const presets = [
      { key: "fan-tai-ying", group: "饭太硬", name: "饭太硬 · 主仓", description: "读取固定入口" },
      { key: "xiaohezi-4k", group: "小盒子", name: "小盒子 · 4K", description: "读取 4K 入口" },
    ];
    const existingXiao = makeSummary({ id: "sub_xiao", name: "小盒子 · 4K", version: 1, format: "multi" });
    const fanSummary = makeSummary({ id: "sub_fan", name: "饭太硬 · 主仓", version: 1, format: "tvbox", remote: true });
    const xiaoSummary = makeSummary({ id: "sub_xiao", name: "小盒子 · 4K", version: 2, format: "multi", remote: true });
    const fanDetail = makeDetail({
      name: "饭太硬 · 主仓",
      version: 1,
      versions: [{ version: 1, createdAt: 1760000001000 }],
      inspection: makeInspection({
        name: "饭太硬 · 主仓",
        preset: { key: "fan-tai-ying", group: "饭太硬", name: "饭太硬 · 主仓", parser: "tvbox" },
        entries: [{ kind: "cms", name: "饭太硬点播", url: "https://cms.example/fan", reason: "只读解析" }],
      }),
    });
    const xiaoDetail = makeDetail({
      name: "小盒子 · 4K",
      version: 2,
      versions: [
        { version: 2, createdAt: 1760000002000 },
        { version: 1, createdAt: 1760000001000 },
      ],
      inspection: makeInspection({
        name: "小盒子 · 4K",
        preset: { key: "xiaohezi-4k", group: "小盒子", name: "小盒子 · 4K", parser: "tvbox" },
        entries: [{ kind: "cms", name: "小盒子点播", url: "https://cms.example/xiao", reason: "只读解析" }],
      }),
    });
    const posts: unknown[] = [];
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [existingXiao], presets }),
      "POST /api/admin/subscriptions": options => {
        posts.push(options?.body);
        return { subscription: options.body.presetKey === "fan-tai-ying" ? fanSummary : xiaoSummary };
      },
      "GET /api/admin/subscriptions/sub_fan": () => fanDetail,
      "GET /api/admin/subscriptions/sub_xiao": () => xiaoDetail,
    });
    const ui = createUi(apiRequest);
    await settle();
    const section = () => findById(ui.card()!, "subscription-presets")!;

    buttonByText(section(), "饭太硬 · 主仓")!.dispatchEvent(new Event("click"));
    await settle();
    expect(posts[0]).toEqual({
      name: "饭太硬 · 主仓",
      inputKind: "preset",
      presetKey: "fan-tai-ying",
      idempotencyKey: "preset:fan-tai-ying",
    });
    expect(apiRequest).toHaveBeenCalledWith("/api/admin/subscriptions", {
      method: "POST",
      body: {
        name: "饭太硬 · 主仓",
        inputKind: "preset",
        presetKey: "fan-tai-ying",
        idempotencyKey: "preset:fan-tai-ying",
      },
    });
    expect(itemById(ui.card()!, "sub_fan")!.textContent).toContain("饭太硬点播");
    expect(ui.card()!.textContent).toContain("固定入口 · 饭太硬 · 主仓");

    buttonByText(section(), "小盒子 · 4K")!.dispatchEvent(new Event("click"));
    await settle();
    expect(posts[1]).toEqual({
      name: "小盒子 · 4K",
      inputKind: "preset",
      presetKey: "xiaohezi-4k",
      idempotencyKey: "preset:xiaohezi-4k",
    });
    expect(apiRequest).toHaveBeenCalledWith("/api/admin/subscriptions", {
      method: "POST",
      body: {
        name: "小盒子 · 4K",
        inputKind: "preset",
        presetKey: "xiaohezi-4k",
        idempotencyKey: "preset:xiaohezi-4k",
      },
    });
    expect(findAll(ui.card()!, node =>
      node.tagName === "ARTICLE" && node.getAttribute("data-subscription-id") === "sub_xiao")).toHaveLength(1);
    expect(itemById(ui.card()!, "sub_xiao")!.textContent).toContain("v2");
    expect(ui.card()!.textContent).toContain("小盒子点播");
    expect(ui.card()!.textContent).toContain("固定入口 · 小盒子 · 4K");
  });

  it("shows fixed-entry errors, restores buttons and ignores concurrent clicks", async () => {
    let rejectPost!: (error: Error) => void;
    const pending = new Promise((_, reject) => { rejectPost = reject; });
    const existing = makeSummary({ id: "sub_keep", name: "保留的快照" });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({
        subscriptions: [existing],
        presets: [{ key: "fan-tai-ying", group: "饭太硬", name: "饭太硬 · 主仓", description: "固定入口" }],
      }),
      "POST /api/admin/subscriptions": () => pending,
    });
    const ui = createUi(apiRequest);
    await settle();
    const section = findById(ui.card()!, "subscription-presets")!;
    const first = buttonByText(section, "饭太硬 · 主仓")!;
    first.dispatchEvent(new Event("click"));
    expect(first.textContent).toBe("接入中…");
    expect(first.disabled).toBe(true);
    const busy = buttonByText(section, "接入中…")!;
    expect(busy).toBeTruthy();
    expect(findAll(section, node => node.tagName === "BUTTON").every(button => button.disabled)).toBe(true);
    first.dispatchEvent(new Event("click"));
    busy.dispatchEvent(new Event("click"));
    await settle();
    const postCalls = apiRequest.mock.calls.filter(([, options]) => options?.method === "POST");
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0][1]).toEqual({
      method: "POST",
      body: {
        name: "饭太硬 · 主仓",
        inputKind: "preset",
        presetKey: "fan-tai-ying",
        idempotencyKey: "preset:fan-tai-ying",
      },
    });

    rejectPost(new Error("服务暂不可用"));
    await settle();
    const error = findById(ui.card()!, "subscription-error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("接入固定入口失败：服务暂不可用");
    expect(buttonByText(section, "饭太硬 · 主仓")!.disabled).toBe(false);
    expect(ui.card()!.textContent).toContain("保留的快照");
    expect(itemById(ui.card()!, "fan-tai-ying")).toBeUndefined();
  });

  it("reports malformed preset responses without replacing the existing list", async () => {
    const existing = makeSummary({ id: "sub_keep", name: "已有快照" });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({
        subscriptions: [existing],
        presets: [{ key: "fan-tai-ying", group: "饭太硬", name: "饭太硬 · 主仓", description: "固定入口" }],
      }),
      "POST /api/admin/subscriptions": () => ({
        subscription: makeSummary({ id: "sub_empty_name", name: "" }),
      }),
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(findById(ui.card()!, "subscription-presets")!, "饭太硬 · 主仓")!
      .dispatchEvent(new Event("click"));
    await settle();
    const error = findById(ui.card()!, "subscription-error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("接入固定入口失败：");
    expect(error.textContent).toContain("名称");
    expect(ui.card()!.textContent).toContain("已有快照");
    expect(itemById(ui.card()!, "sub_empty_name")).toBeUndefined();
    expect(buttonByText(findById(ui.card()!, "subscription-presets")!, "饭太硬 · 主仓")!.disabled).toBe(false);
  });

  it("shows the fixed-entry badge from saved inspection.preset", async () => {
    const summary = makeSummary({ id: "sub_preset_badge", format: "multi" });
    const detail = makeDetail({
      inspection: makeInspection({
        preset: {
          key: "xiaohezi-4k", group: "小盒子", name: "小盒子 · 4K", parser: "tvbox", ignored: "不应显示",
        },
        entries: [{ kind: "cms", name: "固定入口条目", url: "https://cms.example/preset", reason: "固定入口解析" }],
      }),
    });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [summary] }),
      "GET /api/admin/subscriptions/sub_preset_badge": () => detail,
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    expect(ui.card()!.textContent).toContain("固定入口 · 小盒子 · 4K");
    expect(ui.card()!.textContent).toContain("固定入口条目");
    expect(ui.card()!.textContent).not.toContain("不应显示");
  });

  it("mountSourceInspector mounts the manager and passes root, renderer and fill callbacks", async () => {
    const root = new FakeNode("div");
    const ids = Object.fromEntries([
      "inspect-panel", "inspect-form", "inspect-input", "inspect-submit", "inspect-back", "inspect-error", "inspect-result",
    ].map(id => [id, new FakeNode(id === "inspect-input" ? "textarea" : id === "inspect-form" ? "form" : "section")]));
    for (const [id, node] of Object.entries(ids)) {
      node.setAttribute("id", id);
      root.append(node);
    }
    const inspection = makeInspection({
      entries: [
        { kind: "subscription", name: "内层", url: "http://child.example/config", reason: "子订阅" },
        { kind: "cms", name: "接线点播", url: "https://cms.example/provide/vod/at/xml/", reason: "MacCMS XML 候选" },
        { kind: "live", name: "接线路由", url: "https://live.example/list.m3u", reason: "直播列表候选" },
      ],
      warnings: [],
    });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({
        subscriptions: [makeSummary({ id: "sub_wire", version: 1, format: "tvbox" })],
      }),
      "POST /api/admin/sources/inspect": () => inspection,
      "GET /api/admin/subscriptions/sub_wire": () => makeDetail({
        name: "接线订阅", version: 1, versions: [{ version: 1, createdAt: 1760000001000 }], inspection,
      }),
    });
    const fillLive = vi.fn(() => "");
    mountSourceInspector(root, { h: fakeH, apiRequest, fillLive });
    await settle();

    expect(apiRequest).toHaveBeenCalledWith("/api/admin/subscriptions");
    const card = () => findById(root, "subscription-panel")!;
    expect(card()).toBeTruthy();
    expect(root.children.indexOf(card())).toBe(root.children.indexOf(ids["inspect-panel"]) + 1);

    buttonByText(card(), "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    expect(buttonByText(card(), "填入点播表单")).toBeUndefined();
    buttonByText(card(), "填入直播表单")!.dispatchEvent(new Event("click"));
    await settle();
    expect(fillLive).toHaveBeenCalledWith({
      name: "接线路由", url: "https://live.example/list.m3u", text: "",
    });
    const child = buttonByText(card(), "分析此仓")!;
    ids["inspect-input"].value = "draft";
    child.dispatchEvent(new Event("click"));
    expect(ids["inspect-input"].value).toBe("draft");
    expect(ids["inspect-error"].textContent).toContain("尚未分析");
    ids["inspect-input"].value = "";
    child.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenCalledWith("/api/admin/sources/inspect", {
      method: "POST", body: {inputKind: "url", remoteUrl: "http://child.example/config"},
    });
    expect(ids["inspect-input"].value).toBe("http://child.example/config");
  });

  it("shows 分析此仓 for an HTTP child config stored in a saved snapshot", async () => {
    const inspection = makeInspection({
      entries: [{ kind: "subscription", name: "HTTP 子仓", url: "http://child.example/config", reason: "子订阅" }],
    });
    const summary = makeSummary({ id: "sub_http_child", format: "multi" });
    const detail = makeDetail({ inspection });
    const inspectSaved = vi.fn();
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [summary] }),
      "GET /api/admin/subscriptions/sub_http_child": () => detail,
    });
    const ui = createUi(apiRequest, { inspectSaved });
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    const child = buttonByText(ui.card()!, "分析此仓")!;
    expect(child).toBeTruthy();
    child.dispatchEvent(new Event("click"));
    expect(inspectSaved).toHaveBeenCalledWith("http://child.example/config");
  });

  it("saves named URL or text snapshots with the backend payload and validates locally", async () => {
    const remoteSummary = makeSummary({
      id: "sub_url", name: "远程仓", version: 1, count: 4, format: "multi", remote: true,
    });
    const textSummary = makeSummary({
      id: "sub_text", name: "文本仓", version: 1, count: 1, format: "txt", remote: false,
    });
    const httpSummary = makeSummary({
      id: "sub_http", name: "HTTP远程仓", version: 1, count: 1, format: "multi", remote: true,
    });
    const apiRequest = vi.fn()
      .mockResolvedValueOnce({ subscriptions: [] })
      .mockResolvedValueOnce({ subscription: remoteSummary })
      .mockResolvedValueOnce({ subscription: textSummary })
      .mockResolvedValueOnce({ subscription: httpSummary });
    const ui = createUi(apiRequest);
    await settle();

    const nameInput = findById(ui.card()!, "subscription-name")!;
    const saveButton = buttonByText(ui.card()!, "保存当前订阅")!;
    ui.input.value = "  https://repo.example/list.json  ";
    nameInput.value = "远程仓";
    saveButton.dispatchEvent(new Event("click"));
    await settle();

    expect(apiRequest).toHaveBeenNthCalledWith(2, "/api/admin/subscriptions", {
      method: "POST",
      body: {
        name: "远程仓",
        inputKind: "url",
        remoteUrl: "https://repo.example/list.json",
        idempotencyKey: expect.stringMatching(/^[a-z0-9-]{16,64}$/),
      },
    });
    expect(ui.card()!.textContent).toContain("远程仓");
    expect(ui.card()!.textContent).toContain("v1");
    expect(ui.input.value).toBe("  https://repo.example/list.json  ");

    ui.input.value = "https://repo.example/other.json";
    nameInput.value = "   ";
    saveButton.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenCalledTimes(2);
    const error = findById(ui.card()!, "subscription-error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("订阅名称");

    const text = "新闻,#genre#\n早报,https://tv.example/news.m3u8";
    nameInput.value = "文本仓";
    ui.input.value = "  " + text + "  ";
    saveButton.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenNthCalledWith(3, "/api/admin/subscriptions", {
      method: "POST",
      body: {
        name: "文本仓",
        inputKind: "text",
        text,
        idempotencyKey: expect.stringMatching(/^[a-z0-9-]{16,64}$/),
      },
    });
    expect(ui.card()!.textContent).toContain("文本仓");

    nameInput.value = "HTTP远程仓";
    ui.input.value = "http://repo.example/list.json";
    saveButton.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenNthCalledWith(4, "/api/admin/subscriptions", {
      method: "POST",
      body: {
        name: "HTTP远程仓",
        inputKind: "url",
        remoteUrl: "http://repo.example/list.json",
        idempotencyKey: expect.stringMatching(/^[a-z0-9-]{16,64}$/),
      },
    });
    expect(ui.card()!.textContent).toContain("HTTP远程仓");

    nameInput.value = "超限内容";
    ui.input.value = "影".repeat(350000);
    saveButton.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenCalledTimes(4);
    expect(error.textContent).toContain("1 MiB");
  });

  it("expands snapshots, limits checks to 1–5 CMS/HPP entries and sends exact indices", async () => {
    const summary = makeSummary();
    const detail = makeDetail();
    let checkCount = 0;
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [summary] }),
      "GET /api/admin/subscriptions/sub_1": () => detail,
      "POST /api/admin/subscriptions/sub_1/check": options => {
        checkCount += 1;
        if (checkCount === 1) {
          expect(options.body).toEqual({ indices: [0, 1], keyword: "流浪地球" });
          return {
            results: [
              { name: "点播甲", status: "ok", message: "搜索与详情接口通过；尚未验证媒体主机与播放" },
              { name: "插件乙", status: "warning", message: "插件版本由 1.2.3 变为 1.2.4；未执行插件" },
            ],
          };
        }
        if (checkCount === 2) throw new Error("检测服务暂时不可用");
        expect(options.body).toEqual({ indices: [1], keyword: "" });
        return {
          results: [{ name: "插件乙", status: "ok", message: "只读静态检查通过；未执行插件" }],
        };
      },
    });
    const ui = createUi(apiRequest);
    await settle();

    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenCalledWith("/api/admin/subscriptions/sub_1");
    expect(apiRequest.mock.calls[1]).toHaveLength(1);
    expect(ui.card()!.textContent).toContain("快照 v2");
    expect(ui.card()!.textContent).toContain("依赖说明：MacCMS");
    expect(ui.card()!.textContent).toContain("依赖说明：HGhub");
    expect(ui.card()!.textContent).toContain("依赖说明：M3U/TXT");
    expect(ui.card()!.textContent).toContain("回滚到 v1");
    expect(ui.card()!.textContent).toContain("已忽略 1 个重复地址");

    const boxes = checkboxesIn(ui.card()!);
    expect(boxes.map(box => box.getAttribute("data-entry-index"))).toEqual(["0", "1", "3", "4", "5", "6"]);
    for (const box of boxes.slice(0, 5)) {
      box.checked = true;
      box.dispatchEvent(new Event("change"));
    }
    const sixth = boxes[5];
    expect(sixth.disabled).toBe(true);
    sixth.checked = true;
    sixth.dispatchEvent(new Event("change"));
    expect(sixth.checked).toBe(false);
    const error = findById(ui.card()!, "subscription-error")!;
    expect(error.textContent).toContain("最多勾选 5");

    for (const box of boxes.slice(2, 5)) {
      box.checked = false;
      box.dispatchEvent(new Event("change"));
    }
    const keyword = findById(ui.card()!, "subscription-check-keyword")!;
    keyword.value = "流浪地球";
    keyword.dispatchEvent(new Event("input"));
    const checkButton = findById(ui.card()!, "subscription-check-submit")!;
    checkButton.dispatchEvent(new Event("click"));
    await settle();

    expect(apiRequest).toHaveBeenCalledWith("/api/admin/subscriptions/sub_1/check", {
      method: "POST",
      body: { indices: [0, 1], keyword: "流浪地球" },
    });
    const results = findById(ui.card()!, "subscription-check-results")!;
    expect(results.hidden).toBe(false);
    expect(results.textContent).toContain("通过");
    expect(results.textContent).toContain("需注意");
    expect(results.textContent).toContain("搜索与详情接口通过");
    expect(results.textContent).toContain("插件版本由 1.2.3 变为 1.2.4");
    expect(findAll(results, node => node.tagName === "IMG" || node.tagName === "SCRIPT")).toEqual([]);

    keyword.value = "";
    keyword.dispatchEvent(new Event("input"));
    const callsBefore = apiRequest.mock.calls.length;
    checkButton.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest.mock.calls.length).toBe(callsBefore);
    expect(error.textContent).toContain("影片关键词");

    boxes[0].checked = false;
    boxes[0].dispatchEvent(new Event("change"));
    checkButton.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenCalledWith("/api/admin/subscriptions/sub_1/check", {
      method: "POST",
      body: { indices: [1], keyword: "" },
    });
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("检测失败：检测服务暂时不可用");
    expect(ui.card()!.textContent).toContain("快照 v2");
    expect(findById(ui.card()!, "subscription-check-submit")!.textContent).toBe("检测选中条目");

    findById(ui.card()!, "subscription-check-submit")!.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenCalledWith("/api/admin/subscriptions/sub_1/check", {
      method: "POST",
      body: { indices: [1], keyword: "" },
    });
    expect(findById(ui.card()!, "subscription-check-results")!.textContent).toContain("只读静态检查通过");
  });

  it("refreshes with expectedVersion, reloads retained history and rolls back", async () => {
    const original = makeSummary({ version: 2 });
    const refreshed = makeSummary({ version: 3, count: 1, updatedAt: 1760000003000 });
    const rolledBack = makeSummary({ version: 4, count: 1, updatedAt: 1760000004000 });
    const refreshedInspection = makeInspection({
      warnings: [],
      entries: [{
        kind: "cms",
        name: "刷新后的条目",
        url: "https://fresh.example/api.php/provide/vod/",
        reason: "MacCMS JSON 候选，尚未验证搜索和播放",
      }],
    });
    let currentDetail = makeDetail();
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [original] }),
      "GET /api/admin/subscriptions/sub_1": () => currentDetail,
      "POST /api/admin/subscriptions/sub_1/refresh": options => {
        expect(options.body).toEqual({ expectedVersion: 2 });
        currentDetail = makeDetail({
          version: 3,
          expectedVersion: 3,
          versions: [
            { version: 3, createdAt: 1760000003000 },
            { version: 2, createdAt: 1760000002000 },
            { version: 1, createdAt: 1760000001000 },
          ],
          inspection: refreshedInspection,
        });
        return { subscription: refreshed, inspection: refreshedInspection };
      },
      "POST /api/admin/subscriptions/sub_1/rollback": options => {
        expect(options.body).toEqual({ version: 1, expectedVersion: 3 });
        return { subscription: rolledBack };
      },
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();

    buttonByText(ui.card()!, "手动刷新")!.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenNthCalledWith(3, "/api/admin/subscriptions/sub_1/refresh", {
      method: "POST",
      body: { expectedVersion: 2 },
    });
    expect(apiRequest).toHaveBeenNthCalledWith(4, "/api/admin/subscriptions/sub_1");
    expect(ui.card()!.textContent).toContain("快照 v3");
    expect(ui.card()!.textContent).toContain("刷新后的条目");
    expect(ui.card()!.textContent).toContain("已手动刷新");

    buttonByText(ui.card()!, "回滚到 v1")!.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenNthCalledWith(5, "/api/admin/subscriptions/sub_1/rollback", {
      method: "POST",
      body: { version: 1, expectedVersion: 3 },
    });
    expect(apiRequest).toHaveBeenCalledTimes(5);
    expect(ui.card()!.textContent).toContain("回滚到 v1，并生成新版本 v4");
    expect(buttonByText(ui.card()!, "展开快照")).toBeTruthy();
    expect(findById(ui.card()!, "subscription-check-keyword")).toBeUndefined();
  });
  it("requires confirmation before deletion, keeps data on failure and removes only on success", async () => {
    const first = makeSummary({ id: "sub_1", name: "待删订阅" });
    const second = makeSummary({ id: "sub_2", name: "保留订阅" });
    let deleteFails = true;
    const apiRequest = vi.fn(async (path: string, options?: { method?: string }) => {
      if (path === "/api/admin/subscriptions" && !options) {
        return { subscriptions: [first, second] };
      }
      if (path === "/api/admin/subscriptions/sub_1" && options && options.method === "DELETE") {
        if (deleteFails) throw new Error("服务拒绝删除");
        return { ok: true };
      }
      throw new Error("unexpected request: " + path);
    });
    const ui = createUi(apiRequest);
    await settle();

    const confirm = vi.fn((_message: string) => false);
    vi.stubGlobal("confirm", confirm);
    let target = itemById(ui.card()!, "sub_1")!;
    buttonByText(target, "删除")!.dispatchEvent(new Event("click"));
    await settle();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toContain("待删订阅");
    expect(confirm.mock.calls[0][0]).toContain("不可恢复");
    expect(apiRequest).toHaveBeenCalledTimes(1);

    confirm.mockReturnValue(true);
    target = itemById(ui.card()!, "sub_1")!;
    buttonByText(target, "删除")!.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenNthCalledWith(2, "/api/admin/subscriptions/sub_1", { method: "DELETE" });
    const error = findById(ui.card()!, "subscription-error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("删除订阅失败：服务拒绝删除");
    expect(itemById(ui.card()!, "sub_1")).toBeTruthy();
    expect(itemById(ui.card()!, "sub_2")).toBeTruthy();

    deleteFails = false;
    target = itemById(ui.card()!, "sub_1")!;
    buttonByText(target, "删除")!.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenNthCalledWith(3, "/api/admin/subscriptions/sub_1", { method: "DELETE" });
    expect(itemById(ui.card()!, "sub_1")).toBeUndefined();
    expect(itemById(ui.card()!, "sub_2")).toBeTruthy();
    expect(ui.card()!.textContent).toContain("已删除订阅");
  });

  it("fills saved live/HPP entries and keeps CMS snapshots read-only", async () => {
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [makeSummary()] }),
      "GET /api/admin/subscriptions/sub_1": () => makeDetail(),
    });
    const fillLive = vi.fn(() => "");
    const fillPlugin = vi.fn(() => "");
    const ui = createUi(apiRequest, { fillLive, fillPlugin });
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();

    expect(buttonByText(ui.card()!, "填入点播表单")).toBeUndefined();

    buttonByText(ui.card()!, "填入直播表单")!.dispatchEvent(new Event("click"));
    await settle();
    expect(fillLive).toHaveBeenCalledWith({
      name: "直播丙",
      url: "https://live.example/list.m3u",
      text: "",
    });

    buttonByText(ui.card()!, "填入插件表单")!.dispatchEvent(new Event("click"));
    await settle();
    expect(fillPlugin).toHaveBeenCalledWith({
      name: "插件乙",
      url: "https://raw.example/plugins/b.js",
      id: "plugin-b",
      version: "1.2.3",
    });

    const rawText = "#EXTM3U\n#EXTINF:-1,早报\nhttps://tv.example/news.m3u8";
    const liveInspection = makeInspection({
      format: "m3u",
      entries: [{ kind: "live", name: "M3U 直播列表", url: "", reason: "1 个频道，1 条线路" }],
      warnings: [],
    });
    const secondApi = apiRouter({
      "GET /api/admin/subscriptions": () => ({
        subscriptions: [makeSummary({ id: "sub_2", version: 1, name: "文本直播", format: "m3u", count: 1 })],
      }),
      "GET /api/admin/subscriptions/sub_2": () => makeDetail({
        name: "文本直播", version: 1, versions: [{ version: 1, createdAt: 1760000001000 }],
        inspection: liveInspection,
      }),
    });
    const secondLive = vi.fn(() => "");
    const second = createUi(secondApi, { fillLive: secondLive });
    second.input.value = rawText;
    await settle();
    buttonByText(second.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    expect(buttonByText(second.card()!, "填入插件表单")).toBeUndefined();
    buttonByText(second.card()!, "填入直播表单")!.dispatchEvent(new Event("click"));
    await settle();
    expect(secondLive).toHaveBeenCalledWith({ name: "M3U 直播列表", url: "", text: rawText });
  });

  it("shows visible errors without destroying the existing interface", async () => {
    const listApi = vi.fn()
      .mockRejectedValueOnce(new Error("数据库不可用"))
      .mockResolvedValueOnce({ subscriptions: [makeSummary({ name: "恢复后的订阅" })] });
    const listUi = createUi(listApi);
    await settle();
    const listError = findById(listUi.card()!, "subscription-error")!;
    expect(listError.hidden).toBe(false);
    expect(listError.textContent).toContain("加载订阅列表失败：数据库不可用");
    expect(listUi.root.children).toContain(listUi.panel);
    expect(listUi.root.children).toContain(listUi.input);
    buttonByText(listUi.card()!, "重试加载")!.dispatchEvent(new Event("click"));
    await settle();
    expect(listUi.card()!.textContent).toContain("恢复后的订阅");
    expect(findById(listUi.card()!, "subscription-error")!.hidden).toBe(true);

    const localSummary = makeSummary({ id: "sub_local", name: "本地快照", remote: false });
    const detailApi = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [localSummary] }),
      "GET /api/admin/subscriptions/sub_local": () => { throw new Error("快照文件损坏"); },
    });
    const detailUi = createUi(detailApi);
    await settle();
    const localRefresh = buttonByText(itemById(detailUi.card()!, "sub_local")!, "手动刷新")!;
    expect(localRefresh.disabled).toBe(true);
    localRefresh.dispatchEvent(new Event("click"));
    await settle();
    expect(detailApi).toHaveBeenCalledTimes(1);
    expect(findById(detailUi.card()!, "subscription-error")!.textContent).toContain("仅远程 URL");

    buttonByText(detailUi.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    const detailError = findById(detailUi.card()!, "subscription-error")!;
    expect(detailError.hidden).toBe(false);
    expect(detailError.textContent).toContain("读取订阅快照失败：快照文件损坏");
    expect(itemById(detailUi.card()!, "sub_local")!.textContent).toContain("本地快照");
    expect(buttonByText(detailUi.card()!, "展开快照")).toBeTruthy();
  });

  it("loads additional subscription pages through the cursor and hides the button at the end", async () => {
    const first = makeSummary({ id: "sub_page_1", name: "分页一" });
    const second = makeSummary({ id: "sub_page_2", name: "分页二" });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({
        subscriptions: [first], nextCursor: "cursor-page-2",
      }),
      "GET /api/admin/subscriptions?limit=25&cursor=cursor-page-2": () => ({
        subscriptions: [second],
      }),
    });
    const ui = createUi(apiRequest);
    await settle();
    const more = findById(ui.card()!, "subscription-load-more")!;
    expect(more.hidden).toBe(false);
    expect(ui.card()!.textContent).toContain("分页一");

    more.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenNthCalledWith(
      2,
      "/api/admin/subscriptions?limit=25&cursor=cursor-page-2",
    );
    expect(ui.card()!.textContent).toContain("分页二");
    expect(findById(ui.card()!, "subscription-load-more")!.hidden).toBe(true);
  });

  it("reuses the same idempotency key when the same save is retried after failure", async () => {
    const created = makeSummary({ id: "sub_retry", name: "重试成功" });
    const bodies: Array<Record<string, unknown>> = [];
    let attempts = 0;
    const apiRequest = vi.fn(async (_path: string, options?: { method?: string; body?: unknown }) => {
      if (!options) return { subscriptions: [] };
      if (options.method === "POST") {
        bodies.push(options.body as Record<string, unknown>);
        attempts += 1;
        if (attempts === 1) throw new Error("网络中断");
        return { subscription: created };
      }
      throw new Error("unexpected request");
    });
    const ui = createUi(apiRequest);
    await settle();
    ui.input.value = "https://repo.example/retry.json";
    findById(ui.card()!, "subscription-name")!.value = "重试快照";
    buttonByText(ui.card()!, "保存当前订阅")!.dispatchEvent(new Event("click"));
    await settle();
    expect(findById(ui.card()!, "subscription-error")!.hidden).toBe(false);
    buttonByText(ui.card()!, "保存当前订阅")!.dispatchEvent(new Event("click"));
    await settle();
    expect(bodies).toHaveLength(2);
    expect(bodies[0].idempotencyKey).toEqual(expect.any(String));
    expect(bodies[1].idempotencyKey).toBe(bodies[0].idempotencyKey);
    expect(ui.card()!.textContent).toContain("重试成功");
  });

  it("invalidates an in-flight detail response when a list refresh removes the row", async () => {
    const summary = makeSummary({ id: "sub_race", name: "竞态快照", remote: true });
    let resolveDetail!: (value: unknown) => void;
    const detailPromise = new Promise(resolve => { resolveDetail = resolve; });
    let listCalls = 0;
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/admin/subscriptions") {
        listCalls += 1;
        return { subscriptions: listCalls === 1 ? [summary] : [] };
      }
      if (path === "/api/admin/subscriptions/sub_race") return detailPromise;
      throw new Error("unexpected request: " + path);
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    // Actions that could mutate or rely on the half-loaded detail are disabled.
    expect(buttonByText(itemById(ui.card()!, "sub_race")!, "手动刷新")!.disabled).toBe(true);

    buttonByText(ui.card()!, "刷新列表")!.dispatchEvent(new Event("click"));
    await settle();
    expect(ui.card()!.textContent).toContain("还没有保存的订阅");
    resolveDetail(makeDetail({ name: "过期详情", version: 2 }));
    await settle();
    expect(ui.card()!.textContent).not.toContain("过期详情");
    expect(findById(ui.card()!, "subscription-check-keyword")).toBeUndefined();
  });

  it("ignores a detail response that is older than a newer list summary", async () => {
    const oldSummary = makeSummary({ id: "sub_ver_race", version: 2, name: "旧摘要" });
    const newSummary = makeSummary({ id: "sub_ver_race", version: 3, name: "新摘要" });
    let resolveDetail!: (value: unknown) => void;
    const detailPromise = new Promise(resolve => { resolveDetail = resolve; });
    let listCalls = 0;
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/admin/subscriptions") {
        listCalls += 1;
        return { subscriptions: [listCalls === 1 ? oldSummary : newSummary] };
      }
      if (path === "/api/admin/subscriptions/sub_ver_race") return detailPromise;
      throw new Error("unexpected request: " + path);
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    buttonByText(ui.card()!, "刷新列表")!.dispatchEvent(new Event("click"));
    await settle();
    expect(ui.card()!.textContent).toContain("新摘要");
    resolveDetail(makeDetail({ name: "过期 v2 详情", version: 2 }));
    await settle();
    expect(ui.card()!.textContent).not.toContain("过期 v2 详情");
    expect(findById(ui.card()!, "subscription-check-keyword")).toBeUndefined();
  });

  it("reloads the server's exact ten-version window after refresh instead of appending stale rows", async () => {
    const original = makeSummary({ version: 11 });
    const refreshed = makeSummary({ version: 12, count: 1, updatedAt: 1760000012000 });
    const versions11 = Array.from({ length: 10 }, (_, index) => ({
      version: 11 - index,
      createdAt: 1760000000000 + (11 - index),
    }));
    const versions12 = Array.from({ length: 10 }, (_, index) => ({
      version: 12 - index,
      createdAt: 1760000000000 + (12 - index),
    }));
    let currentDetail = makeDetail({ version: 11, versions: versions11 });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [original] }),
      "GET /api/admin/subscriptions/sub_1": () => currentDetail,
      "POST /api/admin/subscriptions/sub_1/refresh": () => {
        currentDetail = makeDetail({ version: 12, versions: versions12 });
        return { subscription: refreshed, inspection: currentDetail.inspection };
      },
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    expect(ui.card()!.textContent).toContain("回滚到 v2");

    buttonByText(ui.card()!, "手动刷新")!.dispatchEvent(new Event("click"));
    await settle();
    expect(ui.card()!.textContent).toContain("快照 v12");
    expect(ui.card()!.textContent).toContain("回滚到 v3");
    expect(ui.card()!.textContent).not.toContain("回滚到 v2");
    expect(apiRequest).toHaveBeenNthCalledWith(4, "/api/admin/subscriptions/sub_1");
  });

  it("labels unsupported entries that require an external runner explicitly", async () => {
    const summary = makeSummary();
    const detail = makeDetail({
      inspection: makeInspection({
        entries: [{
          kind: "unsupported",
          name: "Type 4 站点",
          url: "",
          reason: "需要外部运行器：type: 4 声明为远程 Spider/站点类型，仅做静态识别",
        }],
      }),
    });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [summary] }),
      "GET /api/admin/subscriptions/sub_1": () => detail,
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    const chips = findAll(ui.card()!, node => node.className.split(/\s+/).includes("chip"));
    expect(chips.some(node => node.textContent === "需要外部运行器")).toBe(true);
  });

  it("does not offer fill for legacy/non-contract CMS URLs in saved snapshots", async () => {
    const summary = makeSummary();
    const detail = makeDetail({
      inspection: makeInspection({
        entries: [
          {
            kind: "cms",
            name: "非默认端口旧快照",
            url: "https://cms.example:8443/api.php/provide/vod/at/xml/",
            reason: "MacCMS XML 候选，尚未验证搜索和播放",
          },
          {
            kind: "cms",
            name: "带查询旧快照",
            url: "https://cms.example/api.php/provide/vod/?at=xml&ac=list",
            reason: "MacCMS XML 候选，尚未验证搜索和播放",
          },
        ],
      }),
    });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [summary] }),
      "GET /api/admin/subscriptions/sub_1": () => detail,
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    expect(buttonByText(ui.card()!, "填入点播表单")).toBeUndefined();
    expect(ui.card()!.textContent).toContain("带查询旧快照");
  });

  it("keeps DOM rendering text-only and matches the subscription route contract", () => {
    const source = readFileSync("public/assets/subscriptions.js", "utf8");
    const routes = readFileSync("src/worker/routes/subscriptions.ts", "utf8");
    expect(source).not.toMatch(/innerHTML|insertAdjacentHTML/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toContain("redirectOn401");

    expect(routes).toContain('const PREFIX = "/api/admin/subscriptions"');
    expect(routes).toContain("const page = await listSubscriptions(env, {");
    expect(routes).toContain("subscriptions: page.subscriptions,");
    expect(routes).toContain("return json({ subscription }, 201);");
    expect(routes).toContain("return json(detail);");
    expect(routes).toContain("return json({ ok: true });");
    expect(routes).toContain(
      [
        "return json({",
        "    subscription: result.summary,",
        "    inspection: result.inspection,",
        "    sources: result.sources,",
        "  });",
      ].join("\n"),
    );
    expect(routes).toContain("return json({ subscription });");
    expect(routes).toContain("return json({ results });");
  });

  it("shows import controls only for HTTPS CMS entries and submits the exact import payload", async () => {
    const summary = makeSummary({ id: "sub_import", name: "待导入订阅", count: 4 });
    const detail = makeDetail({
      name: "待导入订阅",
      inspection: makeInspection({
        entries: [
          { kind: "live", name: "直播入口", url: "https://live.example/list.m3u", reason: "直播列表候选" },
          {
            kind: "cms",
            name: "可导入点播",
            url: "https://cms.example/api.php/provide/vod/",
            reason: "MacCMS JSON 候选",
          },
          {
            kind: "cms",
            name: "HTTP 点播",
            url: "http://cms.example/api.php/provide/vod/",
            reason: "MacCMS JSON 候选",
          },
          { kind: "hpp", name: "插件入口", url: "https://raw.example/plugin.js", reason: "HPP 清单" },
        ],
        warnings: [],
      }),
    });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [summary] }),
      "GET /api/admin/subscriptions/sub_import": () => detail,
      "POST /api/admin/vod-sources/import": () => ({
        source: {
          id: "vod_1",
          name: "可导入点播",
          mediaHost: "cdn.example",
          mediaHosts: ["cdn.example", "cdn2.example"],
          rating: "general",
          enabled: true,
          privateEnabled: false,
          playbackMode: "strict-direct",
        },
      }),
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();

    const importButtons = findAll(ui.card()!, node =>
      node.tagName === "BUTTON" && node.textContent === "导入为点播源");
    expect(importButtons).toHaveLength(1);
    expect(findAll(ui.card()!, node =>
      node.tagName === "INPUT" && node.getAttribute("data-import-media-host") === "true")).toHaveLength(0);
    expect(ui.card()!.textContent).not.toContain("最多填写 4 个媒体域名");
    const importResult = findAll(ui.card()!, node =>
      node.getAttribute("data-import-result") === "true")[0];
    expect(importResult).toBeTruthy();
    expect(importResult.hidden).toBe(true);

    importButtons[0].dispatchEvent(new Event("click"));
    await settle();
    const importCalls = () => apiRequest.mock.calls.filter(([path]) => path === "/api/admin/vod-sources/import");
    expect(importCalls()).toHaveLength(1);
    expect(importCalls()[0]).toEqual([
      "/api/admin/vod-sources/import",
      {
        method: "POST",
        body: {
          subscriptionId: "sub_import",
          entryIndex: 1,
          name: "可导入点播",
        },
      },
    ]);
    expect(importResult.hidden).toBe(false);
    expect(importResult.textContent).toBe("已导入点播源“可导入点播”，媒体主机：cdn.example、cdn2.example。请刷新点播页后选择该来源（浏览器直连）。");
    const notice = findById(ui.card()!, "subscription-feedback")!;
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe("已导入点播源‘可导入点播’，可在点播页来源中选择（浏览器直连）；当前已打开页面需刷新后才能使用新增直连媒体白名单。");
    expect(findById(ui.card()!, "subscription-error")!.hidden).toBe(true);
    expect(itemById(ui.card()!, "sub_import")).toBeTruthy();
  });

  it("shows vod-source import failures inline and in the error area without clearing the list", async () => {
    const summary = makeSummary({ id: "sub_import_fail", name: "导入失败订阅", count: 1 });
    const detail = makeDetail({
      name: "导入失败订阅",
      inspection: makeInspection({
        entries: [{
          kind: "cms",
          name: "重复点播",
          url: "https://cms.example/api.php/provide/vod/",
          reason: "MacCMS JSON 候选",
        }],
        warnings: [],
      }),
    });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [summary] }),
      "GET /api/admin/subscriptions/sub_import_fail": () => detail,
      "POST /api/admin/vod-sources/import": () => { throw new Error("来源已存在"); },
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    buttonByText(ui.card()!, "导入为点播源")!.dispatchEvent(new Event("click"));
    await settle();

    const inlineResult = findAll(ui.card()!, node =>
      node.getAttribute("data-import-result") === "true")[0];
    expect(inlineResult.hidden).toBe(false);
    expect(inlineResult.textContent).toContain("导入点播源失败：来源已存在");
    const error = findById(ui.card()!, "subscription-error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("导入点播源失败：来源已存在");
    expect(findById(ui.card()!, "subscription-feedback")!.hidden).toBe(true);
    expect(itemById(ui.card()!, "sub_import_fail")).toBeTruthy();
    expect(buttonByText(ui.card()!, "导入为点播源")!.disabled).toBe(false);
  });

  it.each([
    ["非数组", "cdn.example"],
    ["包含非字符串元素", ["cdn.example", 42]],
  ])("treats malformed mediaHosts (%s) as an import response error", async (_label, mediaHosts) => {
    const summary = makeSummary({ id: "sub_import_bad_response", name: "异常响应订阅", count: 1 });
    const detail = makeDetail({
      name: "异常响应订阅",
      inspection: makeInspection({
        entries: [{
          kind: "cms",
          name: "异常响应点播",
          url: "https://cms.example/api.php/provide/vod/",
          reason: "MacCMS JSON 候选",
        }],
        warnings: [],
      }),
    });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [summary] }),
      "GET /api/admin/subscriptions/sub_import_bad_response": () => detail,
      "POST /api/admin/vod-sources/import": () => ({
        source: {
          id: "vod_bad",
          name: "异常响应点播",
          mediaHosts,
        },
      }),
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    buttonByText(ui.card()!, "导入为点播源")!.dispatchEvent(new Event("click"));
    await settle();

    const inlineResult = findAll(ui.card()!, node =>
      node.getAttribute("data-import-result") === "true")[0];
    expect(inlineResult.hidden).toBe(false);
    expect(inlineResult.textContent).toBe("导入点播源失败：导入结果响应格式不正确。");
    const error = findById(ui.card()!, "subscription-error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe("导入点播源失败：导入结果响应格式不正确。");
    expect(itemById(ui.card()!, "sub_import_bad_response")).toBeTruthy();
    expect(buttonByText(ui.card()!, "导入为点播源")!.disabled).toBe(false);
  });

  it("prevents duplicate vod-source import requests while one is pending", async () => {
    const summary = makeSummary({ id: "sub_import_busy", name: "导入中订阅", count: 1 });
    const detail = makeDetail({
      name: "导入中订阅",
      inspection: makeInspection({
        entries: [{
          kind: "cms",
          name: "导入中条目",
          url: "https://cms.example/api.php/provide/vod/",
          reason: "MacCMS JSON 候选",
        }],
        warnings: [],
      }),
    });
    let resolveImport!: (value: unknown) => void;
    const pendingImport = new Promise(resolve => { resolveImport = resolve; });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [summary] }),
      "GET /api/admin/subscriptions/sub_import_busy": () => detail,
      "POST /api/admin/vod-sources/import": () => pendingImport,
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    const importResult = findAll(ui.card()!, node =>
      node.getAttribute("data-import-result") === "true")[0];
    const importButton = buttonByText(ui.card()!, "导入为点播源")!;
    importButton.dispatchEvent(new Event("click"));
    importButton.dispatchEvent(new Event("click"));
    await settle();

    const importCalls = () => apiRequest.mock.calls.filter(([path]) => path === "/api/admin/vod-sources/import");
    expect(importCalls()).toHaveLength(1);
    expect(importCalls()[0]).toEqual([
      "/api/admin/vod-sources/import",
      {
        method: "POST",
        body: {
          subscriptionId: "sub_import_busy",
          entryIndex: 0,
          name: "导入中条目",
        },
      },
    ]);
    expect(importButton.disabled).toBe(true);
    expect(importButton.textContent).toBe("导入中…");
    expect(importResult.hidden).toBe(false);
    expect(importResult.textContent).toBe("正在解析媒体主机并导入…");

    resolveImport({
      source: {
        id: "vod_2",
        name: "导入中条目",
        rating: "general",
        enabled: true,
        privateEnabled: false,
        playbackMode: "strict-direct",
      },
    });
    await settle();
    expect(importButton.disabled).toBe(false);
    expect(importButton.textContent).toBe("导入为点播源");
    expect(importResult.textContent).toBe("已导入点播源“导入中条目”。请刷新点播页后选择该来源（浏览器直连）。");
    expect(findById(ui.card()!, "subscription-feedback")!.textContent).toContain("浏览器直连");
    expect(findById(ui.card()!, "subscription-feedback")!.textContent).toContain("刷新后才能使用新增直连媒体白名单");
  });
});

describe("订阅快照中的 TVBox 能力与阻塞提示", () => {
  it("展示 TVBox JS Spider / Type 4 能力，禁止勾选检测或填入，并保留只读边界", async () => {
    const summary = makeSummary({ count: 3 });
    const detail = makeDetail({
      inspection: makeInspection({
        entries: [
          {
            kind: "cms",
            name: "可检测 CMS",
            url: "https://cms.example/api.php/provide/vod/",
            reason: "MacCMS JSON 候选，尚未验证搜索和播放",
            capability: { runtime: "maccms", label: "MacCMS", supported: true, host: "mytv" },
          },
          {
            kind: "unsupported",
            name: "JS Spider 站",
            url: "",
            reason: "需要外部运行器：csp_ 是 Spider 入口标识，顶层 spider 指向 JavaScript 文件",
            capability: {
              runtime: "tvbox-js",
              label: "TVBox JS Spider",
              supported: false,
              host: "external",
              blocker: "当前 MyTV 宿主仅提供 HPP 1 隔离 Worker，未提供 TVBox JS Spider 的 rule、req、pdfh 等宿主接口。",
            },
          },
          {
            kind: "unsupported",
            name: "Type 4 站",
            url: "",
            reason: "需要外部运行器：type: 4 声明为远程 Spider/站点类型",
            capability: {
              runtime: "tvbox-type4",
              label: "TVBox Type 4",
              supported: false,
              host: "external",
              blocker: "当前 MyTV 宿主未实现 TVBox Type 4 远程 Spider 协议。",
            },
          },
        ],
        warnings: [],
      }),
    });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [summary] }),
      "GET /api/admin/subscriptions/sub_1": () => detail,
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();

    const text = ui.card()!.textContent;
    expect(text).toContain("TVBox JS Spider");
    expect(text).toContain("TVBox Type 4");
    expect(text).toContain("当前宿主不可运行");
    expect(text).toContain("另有 2 个条目运行受阻");
    expect(text).toContain("不执行外部代码");
    expect(text).toContain("HPP 1 隔离 Worker");
    expect(text).toContain("需要兼容的 JS 规则宿主");
    expect(text).toContain("需适配 Type 4 协议");
    expect(checkboxesIn(ui.card()!).map(box => box.getAttribute("data-entry-index"))).toEqual(["0"]);
    expect(buttonByText(ui.card()!, "填入点播表单")).toBeUndefined();
    expect(buttonByText(ui.card()!, "填入插件表单")).toBeUndefined();
    expect(buttonByText(ui.card()!, "填入直播表单")).toBeUndefined();
    const chips = findAll(ui.card()!, node => node.className.split(/\s+/).includes("chip"));
    expect(chips.filter(node => node.textContent === "需要外部运行器")).toHaveLength(2);
  });
});

describe("Type 4 MacCMS 与 JS rule 静态 CMS 手动检测", () => {
  it("两类候选可手动选择检测，展开快照或点击填入不会自动执行检测", async () => {
    const summary = makeSummary({ count: 3 });
    let checkCalls = 0;
    const detail = makeDetail({
      inspection: makeInspection({
        entries: [
          {
            kind: "cms",
            name: "Type 4 MacCMS",
            url: "https://cms.example/api.php/provide/vod/",
            reason: "Type 4 声明的 MacCMS JSON 候选，已按现有接口规则校验，尚未验证搜索和播放",
            capability: { runtime: "maccms", label: "MacCMS", supported: true, host: "mytv" },
          },
          {
            kind: "cms",
            name: "静态 CMS 候选 1",
            url: "https://static.example/api.php/provide/vod/",
            reason: "TVBox JS rule 静态声明的 MacCMS JSON 地址，未执行脚本；须手动确认后再检测",
            capability: { runtime: "maccms", label: "MacCMS", supported: true, host: "mytv" },
            manualConfirmation: true,
          },
          {
            kind: "unsupported",
            name: "JS Spider 站",
            url: "",
            reason: "需要外部运行器：csp_ 是 Spider 入口标识",
            capability: {
              runtime: "tvbox-js",
              label: "TVBox JS Spider",
              supported: false,
              host: "external",
              blocker: "当前 MyTV 的隔离代码宿主只支持 HPP 1 单文件插件。",
            },
          },
        ],
        warnings: [],
      }),
    });
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [summary] }),
      "GET /api/admin/subscriptions/sub_1": () => detail,
      "POST /api/admin/subscriptions/sub_1/check": options => {
        checkCalls += 1;
        expect(options.body).toEqual({ indices: [1], keyword: "手动样本" });
        return {
          results: [{
            name: "静态 CMS 候选 1",
            status: "warning",
            verificationLevel: "L6", message: "手动确认后已检测；未执行脚本",
          }],
        };
      },
    });
    const ui = createUi(apiRequest);
    await settle();
    buttonByText(ui.card()!, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    expect(checkCalls).toBe(0);
    expect(ui.card()!.textContent).toContain("Type 4 声明的 MacCMS JSON 候选");
    expect(ui.card()!.textContent).toContain("需手动确认检测");
    expect(ui.card()!.textContent).toContain("TVBox JS rule 静态提取的 MacCMS 候选");
    expect(checkboxesIn(ui.card()!).map(box => box.getAttribute("data-entry-index"))).toEqual(["0", "1"]);

    const manualBox = checkboxesIn(ui.card()!).find(box => box.getAttribute("data-entry-index") === "1")!;
    manualBox.checked = true;
    manualBox.dispatchEvent(new Event("change"));
    const keyword = findById(ui.card()!, "subscription-check-keyword")!;
    keyword.value = "手动样本";
    keyword.dispatchEvent(new Event("input"));
    findById(ui.card()!, "subscription-check-submit")!.dispatchEvent(new Event("click"));
    await settle();

    expect(checkCalls).toBe(1);
    expect(findById(ui.card()!, "subscription-check-results")!.textContent).toContain("L6 已提取候选地址");
    expect(findById(ui.card()!, "subscription-check-results")!.textContent).toContain("手动确认后已检测");
  });
});
