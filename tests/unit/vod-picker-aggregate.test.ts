import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { createVodPicker } = await import(pathToFileURL(resolve("public/assets/vod-picker.js")).href);
const {
  aggregateStorageKey,
  saveAggregateSettings,
  selectAggregateSources,
} = await import(pathToFileURL(resolve("public/assets/aggregate-settings.js")).href);

type Rect = { left: number; right: number; top: number; bottom: number; width: number; height: number };

class FakeNode extends EventTarget {
  tagName: string;
  children: Array<FakeNode | string> = [];
  parentNode: FakeNode | null = null;
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  className = "";
  hidden = false;
  disabled = false;
  checked = false;
  selected = false;
  value = "";
  rect: Rect = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
  private text = "";

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }

  setAttribute(name: string, value: unknown) {
    const next = String(value);
    this.attributes.set(name, next);
    if (name === "class") this.className = next;
    if (name === "value") this.value = next;
    if (name === "hidden") this.hidden = true;
    if (name === "disabled") this.disabled = true;
    if (name === "checked") this.checked = true;
    if (name === "selected") this.selected = true;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === "hidden") this.hidden = false;
    if (name === "disabled") this.disabled = false;
    if (name === "checked") this.checked = false;
    if (name === "selected") this.selected = false;
  }

  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) {
      if (item === null || item === undefined || item === false) continue;
      if (item instanceof FakeNode) {
        if (item.parentNode) {
          const oldIndex = item.parentNode.children.indexOf(item);
          if (oldIndex >= 0) item.parentNode.children.splice(oldIndex, 1);
        }
        item.parentNode = this;
        this.children.push(item);
      } else {
        this.children.push(String(item));
      }
    }
  }

  replaceChildren(...items: unknown[]) {
    for (const child of this.children) if (child instanceof FakeNode) child.parentNode = null;
    this.children = [];
    this.text = "";
    this.append(...items);
  }

  replaceWith(...items: unknown[]) {
    const parent = this.parentNode;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index < 0) return;
    const replacement = items.flat(Infinity)
      .filter(item => item !== null && item !== undefined && item !== false)
      .map(item => {
        if (item instanceof FakeNode) item.parentNode = parent;
        return item instanceof FakeNode ? item : String(item);
      });
    this.parentNode = null;
    parent.children.splice(index, 1, ...replacement);
  }

  contains(node: FakeNode | null): boolean {
    let current: FakeNode | null = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }

  focus() {}

  getBoundingClientRect(): Rect {
    return this.rect;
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
}

function fakeH(tag: string, attrs?: Record<string, unknown> | null, ...children: unknown[]) {
  const node = new FakeNode(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = String(value);
    else if (key === "text") node.textContent = String(value);
    else if (key === "dataset") {
      for (const [dataKey, dataValue] of Object.entries(value as Record<string, unknown>)) {
        if (dataValue !== null && dataValue !== undefined) node.dataset[dataKey] = String(dataValue);
      }
    } else if (key === "value") {
      node.value = String(value);
      node.setAttribute("value", value);
    } else if (key === "hidden") {
      node.hidden = Boolean(value);
      if (value) node.setAttribute("hidden", "");
    } else if (key === "disabled") {
      node.disabled = Boolean(value);
      if (value) node.setAttribute("disabled", "");
    } else if (key === "checked") {
      node.checked = Boolean(value);
      if (value) node.setAttribute("checked", "");
    } else if (key === "selected") {
      node.selected = Boolean(value);
      if (value) node.setAttribute("selected", "");
    } else if (key === "on") {
      for (const [event, handler] of Object.entries(value as Record<string, EventListener>)) {
        node.addEventListener(event, handler);
      }
    } else if (value === true) {
      node.setAttribute(key, "");
    } else {
      node.setAttribute(key, String(value));
    }
  }
  node.append(...children);
  return node;
}

class MemoryStorage {
  private rows = new Map<string, string>();
  get length() { return this.rows.size; }
  key(index: number) { return [...this.rows.keys()][index] ?? null; }
  getItem(key: string) { return this.rows.has(key) ? this.rows.get(key)! : null; }
  setItem(key: string, value: unknown) { this.rows.set(key, String(value)); }
  removeItem(key: string) { this.rows.delete(key); }
  clear() { this.rows.clear(); }
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const matches: FakeNode[] = [];
  const walk = (node: FakeNode) => {
    if (predicate(node)) matches.push(node);
    for (const child of node.children) if (child instanceof FakeNode) walk(child);
  };
  walk(root);
  return matches;
}

function firstByTag(root: FakeNode, tag: string): FakeNode {
  const found = findAll(root, node => node.tagName === tag)[0];
  if (!found) throw new Error(`missing ${tag}`);
  return found;
}

function oneByClass(root: FakeNode, className: string): FakeNode {
  const found = findAll(root, node => node.className.split(/\s+/).includes(className))[0];
  if (!found) throw new Error(`missing .${className}`);
  return found;
}

function buttonByText(root: FakeNode, text: string): FakeNode | undefined {
  return findAll(root, node => node.tagName === "BUTTON" && node.textContent.trim() === text)[0];
}

function fieldInput(root: FakeNode, sourceId: string, field: string): FakeNode {
  const found = findAll(root, node =>
    node.tagName === "INPUT" && node.dataset.aggregateSource === sourceId && node.dataset.aggregateField === field
  )[0];
  if (!found) throw new Error(`missing input ${sourceId}/${field}`);
  return found;
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
}

const api = vi.fn(async () => ({
  sources: [
    { id: "iq", name: "爱奇资源", builtin: true },
    { id: "custom", name: "自建源", builtin: false },
  ],
}));

const pluginList = [{
  id: "install-1",
  name: "演示插件",
  pluginId: "demo.general",
  version: "1.2.3",
  apiHost: "api.example",
  mediaHost: "media.example",
}];

const aggregateSources = [
  { id: "iq", kind: "vod", name: "爱奇资源" },
  { id: "custom", kind: "vod", name: "自建源" },
  {
    id: "hpp:install-1",
    kind: "hpp",
    name: "演示插件",
    pluginId: "demo.general",
    version: "1.2.3",
    apiHost: "api.example",
    mediaHost: "media.example",
  },
];

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: new MemoryStorage(),
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "localStorage");
  Reflect.deleteProperty(globalThis, "window");
});

describe("VOD 聚合搜索范围选择器", () => {
  it("传入 uid 后提供全部来源、我的常用来源和管理入口，并支持 restoreSelection", async () => {
    const onChange = vi.fn();
    const picker = createVodPicker(fakeH, api, onChange, { uid: "u-picker" });
    const select = firstByTag(picker.element, "SELECT");
    await settle();

    expect(findAll(select, node => node.tagName === "OPTION").map(node => [node.value, node.textContent])).toEqual([
      ["", "全部来源"],
      ["@favorites", "我的常用来源"],
      ["iq", "爱奇资源"],
      ["custom", "自建源"],
    ]);
    expect(buttonByText(picker.element, "管理搜索范围")).toBeTruthy();

    picker.setPlugins(pluginList);
    const menu = oneByClass(picker.element, "source-menu");
    expect(buttonByText(menu, "全部来源")).toBeTruthy();
    expect(buttonByText(menu, "我的常用来源")).toBeTruthy();
    expect(buttonByText(menu, "爱奇资源")).toBeTruthy();
    expect(buttonByText(menu, "演示插件")).toBeTruthy();

    expect(picker.restoreSelection("@favorites")).toBe(true);
    expect(select.value).toBe("@favorites");
    expect(oneByClass(picker.element, "vod-picker-select").textContent).toBe("我的常用来源 ▾");
    expect(onChange).not.toHaveBeenCalled();
    picker.destroy();
  });

  it("未传 options 时保持既有全部片源、无管理入口和单源 ID 行为", async () => {
    const picker = createVodPicker(fakeH, api, vi.fn());
    const select = firstByTag(picker.element, "SELECT");
    await settle();
    expect(firstByTag(select, "OPTION").textContent).toBe("全部片源");
    expect(buttonByText(picker.element, "管理搜索范围")).toBeUndefined();
    expect(findAll(select, node => node.tagName === "OPTION").map(node => node.value)).toEqual(["", "iq", "custom"]);
    picker.destroy();
  });

  it("在浮层中编辑后必须点击保存，常用与参与独立、优先级可改，并触发清除旧查询回调", async () => {
    const onSettingsChange = vi.fn();
    const picker = createVodPicker(fakeH, api, vi.fn(), { uid: "u-save", onSettingsChange });
    await settle();
    picker.setPlugins(pluginList);

    buttonByText(picker.element, "管理搜索范围")!.dispatchEvent(new Event("click"));
    const panel = oneByClass(picker.element, "vod-aggregate-settings");
    expect(panel.hidden).toBe(false);
    expect(panel.textContent).toContain("第三方插件将收到搜索词");
    expect(panel.textContent).toContain("需点击保存确认");
    expect(panel.textContent).toContain("插件 ID：demo.general");

    const iqFavorite = fieldInput(panel, "iq", "favorite");
    const iqAggregate = fieldInput(panel, "iq", "aggregateEnabled");
    const pluginFavorite = fieldInput(panel, "hpp:install-1", "favorite");
    const pluginAggregate = fieldInput(panel, "hpp:install-1", "aggregateEnabled");
    const pluginConsent = fieldInput(panel, "hpp:install-1", "consent");
    expect(iqAggregate.checked).toBe(true);
    expect(iqFavorite.checked).toBe(false);
    expect(pluginAggregate.checked).toBe(false);
    expect(pluginConsent.checked).toBe(false);

    iqFavorite.checked = true;
    iqFavorite.dispatchEvent(new Event("change"));
    iqAggregate.checked = false;
    iqAggregate.dispatchEvent(new Event("change"));
    pluginFavorite.checked = true;
    pluginFavorite.dispatchEvent(new Event("change"));
    pluginConsent.checked = true;
    pluginConsent.dispatchEvent(new Event("change"));
    pluginAggregate.checked = true;
    pluginAggregate.dispatchEvent(new Event("change"));
    const iqPriority = fieldInput(panel, "iq", "priority");
    const pluginPriority = fieldInput(panel, "hpp:install-1", "priority");
    iqPriority.value = "5";
    iqPriority.dispatchEvent(new Event("input"));
    pluginPriority.value = "12";
    pluginPriority.dispatchEvent(new Event("input"));

    // No write happens before the explicit save button is clicked.
    expect(globalThis.localStorage.getItem(aggregateStorageKey("u-save"))).toBeNull();
    expect(onSettingsChange).not.toHaveBeenCalled();

    buttonByText(panel, "保存")!.dispatchEvent(new Event("click"));
    expect(onSettingsChange).toHaveBeenCalledTimes(1);
    expect(panel.hidden).toBe(true);
    expect(globalThis.localStorage.getItem(aggregateStorageKey("u-save"))).not.toBeNull();
    expect(selectAggregateSources("u-save", aggregateSources, "").map((row: any) => row.id)).toEqual([
      "hpp:install-1",
      "custom",
    ]);
    expect(selectAggregateSources("u-save", aggregateSources, "@favorites").map((row: any) => row.id)).toEqual([
      "hpp:install-1",
      "iq",
    ]);
    picker.destroy();
  });

  it("取消编辑不写入配置也不触发回调，返回操作可关闭设置浮层", async () => {
    const onSettingsChange = vi.fn();
    const picker = createVodPicker(fakeH, api, vi.fn(), { uid: "u-cancel", onSettingsChange });
    await settle();
    picker.setPlugins(pluginList);

    buttonByText(picker.element, "管理搜索范围")!.dispatchEvent(new Event("click"));
    const panel = oneByClass(picker.element, "vod-aggregate-settings");
    const iqAggregate = fieldInput(panel, "iq", "aggregateEnabled");
    iqAggregate.checked = false;
    iqAggregate.dispatchEvent(new Event("change"));
    buttonByText(panel, "取消")!.dispatchEvent(new Event("click"));

    expect(panel.hidden).toBe(true);
    expect(onSettingsChange).not.toHaveBeenCalled();
    expect(globalThis.localStorage.getItem(aggregateStorageKey("u-cancel"))).toBeNull();

    buttonByText(picker.element, "管理搜索范围")!.dispatchEvent(new Event("click"));
    expect(fieldInput(panel, "iq", "aggregateEnabled").checked).toBe(true);
    expect(picker.closeOverlay()).toBe(true);
    expect(panel.hidden).toBe(true);
    picker.destroy();
  });

  it("跨标签撤销配置会触发 onSettingsChange，HPP 版本变化会撤销旧授权并要求重新确认", async () => {
    const win = new EventTarget();
    Reflect.set(globalThis, "window", win);
    const onSettingsChange = vi.fn();
    const picker = createVodPicker(fakeH, api, vi.fn(), { uid: "u-revoke", onSettingsChange });
    await settle();
    picker.setPlugins(pluginList);

    saveAggregateSettings("u-revoke", {
      version: 1,
      sources: {
        "hpp:install-1": {
          favorite: true,
          aggregateEnabled: true,
          priority: 1,
          consent: { version: "1.2.3", apiHost: "api.example", mediaHost: "media.example" },
        },
      },
    });
    expect(onSettingsChange).toHaveBeenCalledTimes(1);
    expect(selectAggregateSources("u-revoke", aggregateSources, "").map((row: any) => row.id)).toEqual([
      "hpp:install-1",
      "iq",
      "custom",
    ]);

    picker.setPlugins([{ ...pluginList[0], version: "2.0.0" }]);
    expect(onSettingsChange).toHaveBeenCalledTimes(2); // 首次保存、版本变更撤销
    expect(selectAggregateSources("u-revoke", [{ ...aggregateSources[2], version: "2.0.0" }], "")).toEqual([]);
    buttonByText(picker.element, "管理搜索范围")!.dispatchEvent(new Event("click"));
    const panel = oneByClass(picker.element, "vod-aggregate-settings");
    expect(panel.textContent).toContain("原授权已失效");
    expect(fieldInput(panel, "hpp:install-1", "consent").checked).toBe(false);
    picker.closeOverlay();

    globalThis.localStorage.removeItem(aggregateStorageKey("u-revoke"));
    const event = new Event("storage");
    Object.defineProperty(event, "key", { value: aggregateStorageKey("u-revoke"), configurable: true });
    Object.defineProperty(event, "newValue", { value: null, configurable: true });
    win.dispatchEvent(event);
    expect(onSettingsChange).toHaveBeenCalledTimes(3);
    picker.destroy();
  });
});
