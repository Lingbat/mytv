import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

type OptionValue = string | number | boolean;
type OptionOverrides = Record<string, OptionValue> | undefined;
type ReadOptions = (uid: unknown, plugin: unknown) => OptionOverrides;
type RenderOptions = (input: {
  h: unknown;
  uid: unknown;
  plugin: unknown;
  settings: unknown;
  onApply?: (value: OptionOverrides, context: { reason: string; uid: string; plugin: Record<string, unknown> }) => unknown;
}) => FakeNode | null;

const optionsUrl = pathToFileURL(resolve("public/assets/hpp-options.js")).href;
const optionsModule = await import(/* @vite-ignore */ optionsUrl);
const readOptions = optionsModule.readOptions as ReadOptions;
const renderOptions = optionsModule.renderOptions as RenderOptions;

class MemoryStorage {
  private rows = new Map<string, string>();

  get length() {
    return this.rows.size;
  }

  key(index: number) {
    return [...this.rows.keys()][index] ?? null;
  }

  getItem(key: string) {
    return this.rows.has(key) ? this.rows.get(key)! : null;
  }

  setItem(key: string, value: unknown) {
    this.rows.set(key, String(value));
  }

  removeItem(key: string) {
    this.rows.delete(key);
  }

  clear() {
    this.rows.clear();
  }
}

class FakeNode {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: Array<FakeNode | string> = [];
  private readonly listeners = new Map<string, Set<(event: any) => void>>();
  private explicitText: string | null = null;
  className = "";
  dataset: Record<string, string> = {};
  hidden = false;
  value = "";
  checked = false;
  focused = false;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get textContent(): string {
    if (this.explicitText !== null) return this.explicitText;
    return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }

  set textContent(value: string) {
    this.explicitText = String(value);
    this.children.length = 0;
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
    if (name === "class") this.className = String(value);
    if (name === "hidden") this.hidden = true;
    if (name === "value") this.value = String(value);
    if (name === "checked") this.checked = true;
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
    if (name === "hidden") this.hidden = false;
  }

  addEventListener(type: string, listener: (event: any) => void) {
    let listeners = this.listeners.get(type);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(type, listeners);
    }
    listeners.add(listener);
  }

  dispatchEvent(event: any): boolean {
    const normalized = typeof event === "string" ? { type: event } : event;
    if (!normalized.target) normalized.target = this;
    const listeners = this.listeners.get(normalized.type);
    if (listeners) {
      for (const listener of [...listeners]) listener(normalized);
    }
    return true;
  }

  focus() {
    this.focused = true;
  }

  append(...nodes: any[]) {
    for (const node of nodes.flat(Infinity)) {
      if (node === null || node === undefined || node === false) continue;
      this.children.push(typeof node === "string" ? node : node as FakeNode);
    }
  }
}

function fakeH(tag: string, attrs?: Record<string, any> | null, ...children: any[]): FakeNode {
  const node = new FakeNode(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === "class") {
        node.className = String(value);
        node.setAttribute("class", String(value));
      } else if (key === "text") {
        node.textContent = String(value);
      } else if (key === "dataset") {
        for (const [dataKey, dataValue] of Object.entries(value)) {
          if (dataValue !== null && dataValue !== undefined) node.dataset[dataKey] = String(dataValue);
        }
      } else if (key === "on") {
        for (const [eventName, handler] of Object.entries(value)) {
          if (typeof handler === "function") node.addEventListener(eventName, handler as (event: any) => void);
        }
      } else if (key === "value") {
        node.setAttribute("value", String(value));
        node.value = String(value);
      } else if (key === "checked") {
        node.checked = Boolean(value);
        if (value === true) node.setAttribute("checked", "");
      } else if (value === true) {
        node.setAttribute(key, "");
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }
  node.append(...children);
  return node;
}

function walk(root: FakeNode, visit: (node: FakeNode) => void) {
  visit(root);
  for (const child of root.children) {
    if (typeof child !== "string") walk(child, visit);
  }
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const found: FakeNode[] = [];
  walk(root, (node) => {
    if (predicate(node)) found.push(node);
  });
  return found;
}

function findOne(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode {
  const found = findAll(root, predicate);
  if (!found.length) throw new Error("expected fake DOM node was not rendered");
  return found[0];
}

function inputFor(root: FakeNode, key: string): FakeNode {
  return findOne(root, (node) =>
    node.tagName === "INPUT" || node.tagName === "SELECT"
      ? node.getAttribute("data-hpp-option-input") === key
      : false);
}

function buttonFor(root: FakeNode, action: string): FakeNode {
  return findOne(root, (node) =>
    node.tagName === "BUTTON" && node.getAttribute("data-hpp-option-action") === action);
}

function fieldFor(root: FakeNode, key: string): FakeNode {
  return findOne(root, (node) =>
    node.tagName === "DIV" && node.getAttribute("data-hpp-option") === key);
}

function fieldErrorFor(root: FakeNode, key: string): FakeNode {
  return findOne(fieldFor(root, key), (node) =>
    node.tagName === "P" && node.getAttribute("role") === "alert");
}

function statusFor(root: FakeNode): FakeNode {
  return findOne(root, (node) => node.getAttribute("data-hpp-option-status") !== null);
}

function setText(root: FakeNode, key: string, value: string) {
  const node = inputFor(root, key);
  node.value = value;
  node.dispatchEvent({ type: "input" });
}

function setSelect(root: FakeNode, key: string, value: string) {
  const node = inputFor(root, key);
  node.value = value;
  node.dispatchEvent({ type: "change" });
}

function setSwitch(root: FakeNode, key: string, value: boolean) {
  const node = inputFor(root, key);
  node.checked = value;
  node.dispatchEvent({ type: "change" });
}

function click(root: FakeNode, action: string) {
  const button = buttonFor(root, action);
  button.dispatchEvent({ type: "click", target: button });
}

function allStoredText(storage: MemoryStorage): string {
  const rows: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key !== null) rows.push(key + "=" + (storage.getItem(key) ?? ""));
  }
  return rows.join("\n");
}

function installStorage(storage: MemoryStorage) {
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
  return storage;
}

const plugin = Object.freeze({
  id: "11111111-2222-4333-8444-555555555555",
  version: "1.2.3",
  apiHost: "api.example.com",
  mediaHost: "media.example.com",
});

const settings = [
  { key: "enabled", type: "switch", label: "启用改写", default: false },
  {
    key: "mode",
    type: "select",
    label: "画质模式",
    default: "hd",
    options: [
      { value: "hd", label: "高清" },
      { value: "sd", label: "标清" },
    ],
  },
  { key: "limit", type: "number", label: "每次数量", default: 8, min: 1, max: 20 },
  {
    key: "region",
    type: "text",
    label: "地区偏好",
    description: "用于筛选地区，不会上传到其他服务。",
    placeholder: "例如 cn",
    default: "cn",
  },
];

let storage: MemoryStorage;

beforeEach(() => {
  storage = installStorage(new MemoryStorage());
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "localStorage");
});

describe("HPP 本地设置控件", () => {
  it("渲染 details 和 switch/select/number/text 控件，不生成密码框", () => {
    const root = renderOptions({ h: fakeH, uid: "u-render", plugin, settings });
    expect(root).not.toBeNull();
    expect(root!.tagName).toBe("DETAILS");
    expect(root!.className).toContain("hpp-options");
    expect(root!.getAttribute("data-hpp-option-count")).toBe("4");

    const summary = findOne(root!, (node) => node.tagName === "SUMMARY");
    expect(summary.textContent).toContain("插件设置");
    expect(summary.textContent).toContain("4 项");

    const toggle = inputFor(root!, "enabled");
    expect(toggle.tagName).toBe("INPUT");
    expect(toggle.getAttribute("type")).toBe("checkbox");
    expect(toggle.checked).toBe(false);

    const select = inputFor(root!, "mode");
    expect(select.tagName).toBe("SELECT");
    expect(select.value).toBe("hd");
    const optionNodes = findAll(select, (node) => node.tagName === "OPTION");
    expect(optionNodes.map((node) => node.getAttribute("value"))).toEqual(["hd", "sd"]);
    expect(optionNodes.map((node) => node.textContent)).toEqual(["高清", "标清"]);

    const number = inputFor(root!, "limit");
    expect(number.tagName).toBe("INPUT");
    expect(number.getAttribute("type")).toBe("number");
    expect(number.getAttribute("min")).toBe("1");
    expect(number.getAttribute("max")).toBe("20");
    expect(number.getAttribute("step")).toBe("any");
    expect(number.getAttribute("inputmode")).toBe("decimal");
    expect(number.value).toBe("8");

    const text = inputFor(root!, "region");
    expect(text.tagName).toBe("INPUT");
    expect(text.getAttribute("type")).toBe("text");
    expect(text.getAttribute("maxlength")).toBe("4096");
    expect(text.getAttribute("autocomplete")).toBe("off");
    expect(text.getAttribute("spellcheck")).toBe("false");
    expect(text.getAttribute("placeholder")).toBe("例如 cn");
    expect(text.value).toBe("cn");
    expect(text.getAttribute("aria-describedby")).toContain("-description-3");

    const labels = findAll(root!, (node) => node.tagName === "LABEL");
    expect(labels).toHaveLength(4);
    for (const label of labels) {
      const target = label.getAttribute("for");
      const control = findOne(root!, (node) => node.getAttribute("id") === target);
      expect(label.textContent.length).toBeGreaterThan(0);
      expect(["INPUT", "SELECT"]).toContain(control.tagName);
    }

    expect(findAll(root!, (node) => node.tagName === "INPUT" && node.getAttribute("type") === "password")).toEqual([]);
  });

  it("保存覆盖值并按账号、安装、版本和主机隔离，重新渲染可恢复", () => {
    const onApply = vi.fn();
    const root = renderOptions({ h: fakeH, uid: "u-save", plugin, settings, onApply });
    expect(root).not.toBeNull();

    setSwitch(root!, "enabled", true);
    setSelect(root!, "mode", "sd");
    setText(root!, "limit", "12.5");
    setText(root!, "region", "sg");
    click(root!, "save");

    const expected = { enabled: true, mode: "sd", limit: 12.5, region: "sg" };
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply.mock.calls[0][0]).toEqual(expected);
    expect(onApply.mock.calls[0][1]).toMatchObject({ reason: "save", uid: "u-save" });
    expect(onApply.mock.calls[0][1].plugin).toEqual({
      id: plugin.id,
      version: plugin.version,
      apiHost: plugin.apiHost,
      mediaHost: plugin.mediaHost,
    });

    const saved = readOptions("u-save", plugin);
    expect(saved).toEqual(expected);
    expect(Object.isFrozen(saved)).toBe(true);

    const values = storage.length === 1 ? JSON.parse(storage.getItem(storage.key(0)!)!) : null;
    expect(values).toEqual(expected);
    expect(storage.length).toBe(1);

    const renderedAgain = renderOptions({ h: fakeH, uid: "u-save", plugin, settings });
    expect(inputFor(renderedAgain!, "enabled").checked).toBe(true);
    expect(inputFor(renderedAgain!, "mode").value).toBe("sd");
    expect(inputFor(renderedAgain!, "limit").value).toBe("12.5");
    expect(inputFor(renderedAgain!, "region").value).toBe("sg");

    expect(readOptions("other-user", plugin)).toBeUndefined();
    expect(readOptions("u-save", { ...plugin, id: "other-install" })).toBeUndefined();
    expect(readOptions("u-save", { ...plugin, version: "1.2.4" })).toBeUndefined();
    expect(readOptions("u-save", { ...plugin, apiHost: "api2.example.com" })).toBeUndefined();
    expect(readOptions("u-save", { ...plugin, mediaHost: "media2.example.com" })).toBeUndefined();
    expect(readOptions("u-save", { ...plugin, apiHost: "API.EXAMPLE.COM.", mediaHost: "MEDIA.EXAMPLE.COM." }))
      .toEqual(expected);

    setText(renderedAgain!, "limit", "8");
    click(renderedAgain!, "save");
    expect(readOptions("u-save", plugin)).toEqual({ enabled: true, mode: "sd", region: "sg" });
  });

  it("校验数字类型与范围，失败时不保存也不覆盖旧值", () => {
    const onApply = vi.fn();
    const root = renderOptions({ h: fakeH, uid: "u-validate", plugin, settings: [settings[2]], onApply });
    expect(root).not.toBeNull();

    setText(root!, "limit", "12");
    click(root!, "save");
    expect(readOptions("u-validate", plugin)).toEqual({ limit: 12 });
    expect(onApply).toHaveBeenCalledTimes(1);

    for (const [bad, message] of [
      ["0", "不小于 1"],
      ["21", "不大于 20"],
      ["abc", "有效数字"],
      ["", "有效数字"],
      ["1e309", "有效数字"],
    ]) {
      setText(root!, "limit", bad);
      click(root!, "save");
      expect(onApply).toHaveBeenCalledTimes(1);
      expect(readOptions("u-validate", plugin)).toEqual({ limit: 12 });
      expect(fieldErrorFor(root!, "limit").hidden).toBe(false);
      expect(fieldErrorFor(root!, "limit").textContent).toContain(message);
      expect(inputFor(root!, "limit").getAttribute("aria-invalid")).toBe("true");
    }

    setText(root!, "limit", "20");
    expect(fieldErrorFor(root!, "limit").hidden).toBe(true);
    expect(fieldErrorFor(root!, "limit").textContent).toBe("");
    expect(inputFor(root!, "limit").getAttribute("aria-invalid")).toBeNull();
    click(root!, "save");
    expect(onApply).toHaveBeenCalledTimes(2);
    expect(readOptions("u-validate", plugin)).toEqual({ limit: 20 });
  });

  it("校验 select/text 合法值、长度、控制字符和选项范围", () => {
    const root = renderOptions({ h: fakeH, uid: "u-text-rules", plugin, settings: [settings[1], settings[3]] });
    expect(root).not.toBeNull();

    setSelect(root!, "mode", "unknown");
    click(root!, "save");
    expect(fieldErrorFor(root!, "mode").textContent).toContain("有效选项");
    expect(readOptions("u-text-rules", plugin)).toBeUndefined();

    setSelect(root!, "mode", "sd");
    setText(root!, "region", "a\nb");
    click(root!, "save");
    expect(fieldErrorFor(root!, "region").textContent).toContain("控制字符");

    setText(root!, "region", "a".repeat(4097));
    click(root!, "save");
    expect(fieldErrorFor(root!, "region").textContent).toContain("超过允许长度");

    setText(root!, "region", "汉".repeat(3000));
    click(root!, "save");
    expect(fieldErrorFor(root!, "region").textContent).toContain("超过允许长度");

    setText(root!, "region", "旅行");
    click(root!, "save");
    expect(readOptions("u-text-rules", plugin)).toEqual({ mode: "sd", region: "旅行" });
  });

  it("忽略 password、敏感键与敏感标签，只渲染安全的声明", () => {
    const passwordOnly = renderOptions({
      h: fakeH,
      uid: "u-pw",
      plugin,
      settings: [{ key: "password", type: "password", label: "登录密码", default: "secret" }],
    });
    expect(passwordOnly).toBeNull();

    const mixed = renderOptions({
      h: fakeH,
      uid: "u-mixed",
      plugin,
      settings: [
        { key: "password", type: "password", label: "密码", default: "x" },
        { key: "apiKey", type: "text", label: "Key", default: "" },
        { key: "session_id", type: "text", label: "会话", default: "" },
        { key: "accessKey", type: "text", label: "Access", default: "" },
        { key: "hint", type: "text", label: "访问令牌", default: "" },
        { key: "cookieNote", type: "text", label: "说明", placeholder: "输入 Cookie", default: "" },
        { key: "description", type: "text", label: "说明", description: "包含 password 字段", default: "" },
        { key: "region", type: "text", label: "地区", default: "cn" },
      ],
    });
    expect(mixed).not.toBeNull();
    expect(findAll(mixed!, (node) =>
      node.tagName === "INPUT" || node.tagName === "SELECT")).toHaveLength(1);
    expect(inputFor(mixed!, "region")).toBeTruthy();
    expect(findAll(mixed!, (node) => node.getAttribute("data-hpp-option") === "apiKey")).toEqual([]);
    expect(findAll(mixed!, (node) => node.getAttribute("type") === "password")).toEqual([]);
    expect(readOptions("u-mixed", plugin)).toBeUndefined();
  });

  it("拒绝保存 Bearer、密码、JWT、私钥、sk 前缀和 URL 查询凭据", () => {
    const onApply = vi.fn();
    const root = renderOptions({
      h: fakeH,
      uid: "u-sensitive",
      plugin,
      settings: [
        { key: "region", type: "text", label: "地区", default: "" },
      ],
      onApply,
    });
    expect(root).not.toBeNull();

    const secrets = [
      "Bearer abcdefgh12345678",
      "Bearer abc",
      "password=hunter2",
      "密码：hunter2",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk",
      "-----BEGIN PRIVATE KEY-----abc",
      "sk-12345678",
      "ghp_12345678901234567890",
      "AKIA1234567890ABCDEF",
      "https://example.com/callback?token=topsecret",
      "https://example.com/callback?api_key=topsecret",
      "https://example.com/callback#access_token=topsecret",
      "https://user:pass@example.com/callback",
      '{"token":"topsecret"}',
      "token: topsecret",
      "Authorization: Basic dXNlcjpwYXNz",
    ];

    for (const secret of secrets) {
      setText(root!, "region", secret);
      click(root!, "save");
      expect(onApply).not.toHaveBeenCalled();
      expect(readOptions("u-sensitive", plugin)).toBeUndefined();
      expect(fieldErrorFor(root!, "region").textContent).toContain("凭据");
      expect(allStoredText(storage)).not.toContain(secret);
    }

    const safe = "https://example.com/watch?v=1&page=2";
    setText(root!, "region", safe);
    click(root!, "save");
    expect(onApply).toHaveBeenCalledWith({ region: safe }, expect.objectContaining({ reason: "save" }));
    expect(readOptions("u-sensitive", plugin)).toEqual({ region: safe });

    const tampered = JSON.stringify({
      region: "ok",
      apiToken: "leak",
      note: "Bearer abcdefgh12345678",
      count: 2,
      nested: { value: 1 },
    });
    const key = storage.key(0)!;
    storage.setItem(key, tampered);
    expect(readOptions("u-sensitive", plugin)).toEqual({ region: "ok", count: 2 });
  });

  it("非法声明被跳过，重复键只保留第一个，没有有效设置时返回 null", () => {
    expect(renderOptions({ h: fakeH, uid: "u-invalid", plugin, settings: [] })).toBeNull();
    expect(renderOptions({ h: fakeH, uid: "u-invalid", plugin, settings: null })).toBeNull();
    expect(renderOptions({
      h: fakeH,
      uid: "u-invalid",
      plugin,
      settings: [{ key: "bad", type: "number", label: "坏范围", min: 10, max: 2 }],
    })).toBeNull();
    expect(renderOptions({
      h: fakeH,
      uid: "u-invalid",
      plugin,
      settings: [{ key: "empty", type: "select", label: "空选项", options: [] }],
    })).toBeNull();
    expect(renderOptions({
      h: fakeH,
      uid: "u-invalid",
      plugin,
      settings: [{ key: "custom", type: "textarea", label: "不支持" }],
    })).toBeNull();

    const duplicate = renderOptions({
      h: fakeH,
      uid: "u-duplicate",
      plugin,
      settings: [
        { key: "mode", type: "text", label: "第一个", default: "a" },
        { key: "mode", type: "text", label: "第二个", default: "b" },
      ],
    });
    expect(duplicate).not.toBeNull();
    expect(findAll(duplicate!, (node) => node.getAttribute("data-hpp-option-input") === "mode")).toHaveLength(1);
    expect(findOne(duplicate!, (node) => node.tagName === "LABEL").textContent).toBe("第一个");

    const clamped = renderOptions({
      h: fakeH,
      uid: "u-defaults",
      plugin,
      settings: [
        { key: "clamped", type: "number", label: "夹紧", min: 5, max: 10, default: 99 },
        { key: "fromMin", type: "number", label: "最小", min: 3, max: 9 },
        { key: "firstOption", type: "select", label: "首项", options: [{ value: "a", label: "A" }] },
        { key: "blockedDefault", type: "text", label: "文本", default: "Bearer abcdefgh12345678" },
      ],
    });
    expect(clamped).not.toBeNull();
    expect(inputFor(clamped!, "clamped").value).toBe("10");
    expect(inputFor(clamped!, "fromMin").value).toBe("3");
    expect(inputFor(clamped!, "firstOption").value).toBe("a");
    expect(inputFor(clamped!, "blockedDefault").value).toBe("");
  });

  it("恢复默认会清理存储、重置控件并调用 onApply(undefined)", () => {
    const onApply = vi.fn();
    const root = renderOptions({ h: fakeH, uid: "u-reset", plugin, settings, onApply });
    expect(root).not.toBeNull();

    setSwitch(root!, "enabled", true);
    setSelect(root!, "mode", "sd");
    setText(root!, "limit", "15");
    setText(root!, "region", "jp");
    click(root!, "save");
    expect(readOptions("u-reset", plugin)).toEqual({ enabled: true, mode: "sd", limit: 15, region: "jp" });

    click(root!, "reset");
    expect(readOptions("u-reset", plugin)).toBeUndefined();
    expect(inputFor(root!, "enabled").checked).toBe(false);
    expect(inputFor(root!, "mode").value).toBe("hd");
    expect(inputFor(root!, "limit").value).toBe("8");
    expect(inputFor(root!, "region").value).toBe("cn");
    expect(statusFor(root!).textContent).toContain("恢复默认");
    expect(onApply).toHaveBeenCalledTimes(2);
    expect(onApply.mock.calls[1][0]).toBeUndefined();
    expect(onApply.mock.calls[1][1]).toMatchObject({ reason: "reset", uid: "u-reset" });
    expect(storage.length).toBe(0);

    click(root!, "save");
    expect(readOptions("u-reset", plugin)).toBeUndefined();
    expect(onApply).toHaveBeenCalledTimes(3);
    expect(onApply.mock.calls[2][0]).toBeUndefined();
    expect(onApply.mock.calls[2][1]).toMatchObject({ reason: "save" });
    expect(storage.length).toBe(0);
  });

  it("onApply 同步抛错或异步拒绝不会回滚已保存设置，也不会向调用方抛错", async () => {
    const throwing = vi.fn(() => {
      throw new Error("reload failed");
    });
    const root = renderOptions({
      h: fakeH,
      uid: "u-callback-sync",
      plugin,
      settings: [settings[0]],
      onApply: throwing,
    });
    expect(root).not.toBeNull();
    setSwitch(root!, "enabled", true);
    expect(() => click(root!, "save")).not.toThrow();
    expect(readOptions("u-callback-sync", plugin)).toEqual({ enabled: true });
    expect(statusFor(root!).textContent).toContain("重新加载失败");

    const rejecting = vi.fn(async () => {
      throw new Error("reload failed asynchronously");
    });
    const asyncRoot = renderOptions({
      h: fakeH,
      uid: "u-callback-async",
      plugin,
      settings: [settings[0]],
      onApply: rejecting,
    });
    expect(asyncRoot).not.toBeNull();
    setSwitch(asyncRoot!, "enabled", true);
    click(asyncRoot!, "save");
    await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    expect(readOptions("u-callback-async", plugin)).toEqual({ enabled: true });
    expect(statusFor(asyncRoot!).textContent).toContain("重新加载失败");
  });

  it("无效输入、无效插件与停用/成人/私密来源返回 null，不泄露或跨源读取", () => {
    expect(renderOptions({ h: null, uid: "u-guard", plugin, settings })).toBeNull();
    expect(renderOptions({ h: fakeH, uid: "", plugin, settings })).toBeNull();
    expect(renderOptions({ h: fakeH, uid: "   ", plugin, settings })).toBeNull();
    expect(renderOptions({ h: fakeH, uid: "bad\0uid", plugin, settings })).toBeNull();
    expect(renderOptions({ h: fakeH, uid: "u-guard", plugin: null, settings })).toBeNull();
    expect(renderOptions({ h: fakeH, uid: "u-guard", plugin: { ...plugin, id: "bad id" }, settings })).toBeNull();
    expect(renderOptions({ h: fakeH, uid: "u-guard", plugin: { ...plugin, version: "" }, settings })).toBeNull();
    expect(renderOptions({ h: fakeH, uid: "u-guard", plugin: { ...plugin, apiHost: "https://api.example.com" }, settings })).toBeNull();
    expect(renderOptions({ h: fakeH, uid: "u-guard", plugin: { ...plugin, mediaHost: "media.example.com/path" }, settings })).toBeNull();
    expect(renderOptions({ h: fakeH, uid: "u-guard", plugin: { ...plugin, enabled: false }, settings })).toBeNull();
    expect(renderOptions({ h: fakeH, uid: "u-guard", plugin: { ...plugin, mature: true }, settings })).toBeNull();
    expect(renderOptions({ h: fakeH, uid: "u-guard", plugin: { ...plugin, private: true }, settings })).toBeNull();
    expect(renderOptions({ h: fakeH, uid: "u-guard", plugin: { ...plugin, kind: "vod" }, settings })).toBeNull();
    expect(readOptions("", plugin)).toBeUndefined();
    expect(readOptions("u-guard", { ...plugin, enabled: false })).toBeUndefined();
    expect(readOptions("u-guard", { ...plugin, mature: true })).toBeUndefined();

    const root = renderOptions({ h: fakeH, uid: "u-corrupt", plugin, settings: [settings[0]] });
    setSwitch(root!, "enabled", true);
    click(root!, "save");
    const key = storage.key(0)!;
    storage.setItem(key, "not-json");
    expect(readOptions("u-corrupt", plugin)).toBeUndefined();
    storage.setItem(key, "[]");
    expect(readOptions("u-corrupt", plugin)).toBeUndefined();
    storage.setItem(key, "{}");
    expect(readOptions("u-corrupt", plugin)).toBeUndefined();
  });

  it("浏览器存储被阻止时仅退回当前页面内存，仍按身份隔离并支持恢复默认", () => {
    const blocked = {
      get length() { return 0; },
      key: () => null,
      getItem() { throw new Error("blocked"); },
      setItem() { throw new Error("blocked"); },
      removeItem() { throw new Error("blocked"); },
      clear() { throw new Error("blocked"); },
    };
    Object.defineProperty(globalThis, "localStorage", {
      value: blocked,
      configurable: true,
      writable: true,
    });

    const onApply = vi.fn();
    const root = renderOptions({
      h: fakeH,
      uid: "u-memory-only",
      plugin: { ...plugin, id: "memory-install" },
      settings: [settings[0]],
      onApply,
    });
    expect(root).not.toBeNull();
    setSwitch(root!, "enabled", true);
    click(root!, "save");
    expect(readOptions("u-memory-only", { ...plugin, id: "memory-install" })).toEqual({ enabled: true });
    expect(readOptions("u-other", { ...plugin, id: "memory-install" })).toBeUndefined();

    click(root!, "reset");
    expect(readOptions("u-memory-only", { ...plugin, id: "memory-install" })).toBeUndefined();
    expect(onApply).toHaveBeenLastCalledWith(undefined, expect.objectContaining({ reason: "reset" }));
  });
});
