import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { createVodPicker } = await import(
  pathToFileURL(resolve("public/assets/vod-picker.js")).href
);

type Rect = { left: number; right: number; top: number; bottom: number; width: number; height: number };

let activeElement: FakeNode | null = null;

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
  selected = false;
  focused = false;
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
    if (name === "selected") this.selected = true;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === "hidden") this.hidden = false;
    if (name === "disabled") this.disabled = false;
    if (name === "selected") this.selected = false;
  }

  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) {
      if (item === null || item === undefined || item === false) continue;
      if (item instanceof FakeNode) {
        item.parentNode = this;
        this.children.push(item);
      } else {
        this.children.push(String(item));
      }
    }
  }

  replaceChildren(...items: unknown[]) {
    for (const child of this.children) {
      if (child instanceof FakeNode) child.parentNode = null;
    }
    this.children = [];
    this.text = "";
    this.append(...items);
  }

  replaceWith(...items: unknown[]) {
    const parent = this.parentNode;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index < 0) return;
    const replacement = items.flat(Infinity).filter(item =>
      item !== null && item !== undefined && item !== false
    ).map(item => item instanceof FakeNode ? item : String(item));
    for (const item of replacement) if (item instanceof FakeNode) item.parentNode = parent;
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

  focus() {
    activeElement = this;
    this.focused = true;
    let current: FakeNode | null = this;
    while (current) {
      current.dispatchEvent(new Event("focusin"));
      current = current.parentNode;
    }
  }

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
      for (const [dk, dv] of Object.entries(value as Record<string, unknown>)) {
        node.dataset[dk] = String(dv ?? "");
      }
    } else if (key === "value") {
      node.value = String(value);
      node.setAttribute("value", value);
    } else if (key === "hidden") {
      node.hidden = Boolean(value);
      node.setAttribute("hidden", "");
    } else if (key === "disabled") {
      node.disabled = Boolean(value);
      node.setAttribute("disabled", "");
    } else if (key === "selected") {
      node.selected = Boolean(value);
      node.setAttribute("selected", "");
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

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const matches: FakeNode[] = [];
  const walk = (node: FakeNode) => {
    if (predicate(node)) matches.push(node);
    for (const child of node.children) if (child instanceof FakeNode) walk(child);
  };
  walk(root);
  return matches;
}

function hasClass(node: FakeNode, className: string): boolean {
  return node.className.split(/\s+/).includes(className);
}

function byClass(root: FakeNode, className: string): FakeNode[] {
  return findAll(root, node => hasClass(node, className));
}

function oneByClass(root: FakeNode, className: string): FakeNode {
  const found = byClass(root, className)[0];
  if (!found) throw new Error(`missing .${className}`);
  return found;
}

function optionNodes(menu: FakeNode): FakeNode[] {
  return byClass(menu, "source-option");
}

function optionByText(menu: FakeNode, name: string): FakeNode {
  const found = optionNodes(menu).find(option => {
    const button = option.children.find((child): child is FakeNode =>
      child instanceof FakeNode && child.tagName === "BUTTON"
    );
    return button?.textContent === name;
  });
  if (!found) throw new Error(`missing option ${name}`);
  return found;
}

function chooseButton(option: FakeNode): FakeNode {
  const button = option.children.find((child): child is FakeNode =>
    child instanceof FakeNode && child.tagName === "BUTTON"
  );
  if (!button) throw new Error("missing choose button");
  return button;
}

function infoButton(option: FakeNode): FakeNode {
  return oneByClass(option, "source-info-trigger");
}

function eventWith(name: string, props: Record<string, unknown> = {}): Event {
  const event = new Event(name, { bubbles: false, cancelable: true });
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(event, key, { value, configurable: true });
  }
  return event;
}

function dispatchOn(node: EventTarget, event: Event, target?: EventTarget) {
  if (target) Object.defineProperty(event, "target", { value: target, configurable: true });
  node.dispatchEvent(event);
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
}

const sourceFixtures = [
  {
    id: "iq",
    name: "爱奇资源",
    builtin: true,
    adapter: "maccms",
    capabilities: { search: true, categories: "discover", filters: "page" },
  },
  {
    id: "custom",
    name: "自建源",
    builtin: false,
    adapter: "maccms",
    capabilities: { search: true },
  },
];

const pluginFixtures = [
  {
    id: "p1",
    name: "演示插件",
    pluginId: "demo.general",
    version: "1.2.3",
    apiHost: "api.example",
    mediaHost: "media.example",
    enabled: true,
  },
];

async function setup(options: {
  sources?: unknown[];
  plugins?: unknown[];
  retry?: () => void;
} = {}) {
  const api = vi.fn(async () => ({ sources: options.sources ?? sourceFixtures }));
  const onChange = vi.fn();
  const picker = createVodPicker(fakeH, api, onChange);
  await settle();
  picker.setPlugins(options.plugins ?? pluginFixtures, options.retry);
  const menu = oneByClass(picker.element, "source-menu");
  const popover = oneByClass(picker.element, "source-info-popover");
  const trigger = oneByClass(picker.element, "vod-picker-select");
  const currentInfo = oneByClass(picker.element, "vod-source-info-current");
  return { api, onChange, picker, menu, popover, trigger, currentInfo };
}

afterEach(() => {
  activeElement = null;
  Reflect.deleteProperty(globalThis, "document");
});

describe("VOD 片源信息浮层", () => {
  it("普通源与插件展示真实元数据，浮层独立于选项行且不挤布局", async () => {
    const { picker, menu, popover, trigger, currentInfo } = await setup();
    const field = oneByClass(picker.element, "vod-picker-field");

    expect(popover.parentNode).toBe(field);
    expect(popover.hidden).toBe(true);
    expect(popover.attributes.get("role")).toBe("tooltip");
    expect(popover.attributes.get("id")).toMatch(/^vod-source-info-/);
    expect(menu.contains(popover)).toBe(false);
    expect(currentInfo.attributes.get("aria-controls")).toBe(popover.attributes.get("id"));

    for (const option of optionNodes(menu)) {
      expect(option.children.filter(child => child instanceof FakeNode)).toHaveLength(2);
      expect(findAll(option, node => ["DL", "DT", "DD"].includes(node.tagName))).toEqual([]);
    }
    expect(menu.textContent).not.toContain("maccms");
    expect(menu.textContent).not.toContain("api.example");

    const sourceOption = optionByText(menu, "爱奇资源");
    sourceOption.dispatchEvent(new Event("mouseenter"));
    expect(popover.hidden).toBe(false);
    expect(popover.textContent).toContain("爱奇资源");
    expect(popover.textContent).toContain("内置片源 · iq");
    expect(popover.textContent).toContain("适配器");
    expect(popover.textContent).toContain("maccms");
    expect(popover.textContent).toContain("search=true · categories=discover · filters=page");
    expect(popover.textContent).not.toMatch(/undefined|null/);

    sourceOption.dispatchEvent(new Event("mouseleave"));
    expect(popover.hidden).toBe(true);

    const pluginOption = optionByText(menu, "演示插件");
    pluginOption.dispatchEvent(new Event("mouseenter"));
    expect(popover.hidden).toBe(false);
    expect(popover.textContent).toContain("演示插件");
    expect(popover.textContent).toContain("HPP 1 · 普通 · 已启用");
    expect(popover.textContent).toContain("插件 ID");
    expect(popover.textContent).toContain("demo.general");
    expect(popover.textContent).toContain("1.2.3");
    expect(popover.textContent).toContain("API 主机");
    expect(popover.textContent).toContain("api.example");
    expect(popover.textContent).toContain("媒体主机");
    expect(popover.textContent).toContain("media.example");
    expect(popover.textContent).not.toContain("undefined");
  });

  it("当前来源旁有独立信息入口，点击固定后失焦不移除，Esc 或外部点击关闭", async () => {
    const doc = new EventTarget();
    Object.defineProperty(doc, "documentElement", {
      value: { clientWidth: 1024, clientHeight: 768 },
    });
    Reflect.set(globalThis, "document", doc);

    const { picker, menu, popover, trigger, currentInfo, onChange } = await setup();
    const field = oneByClass(picker.element, "vod-picker-field");
    const nodes = field.children.filter((child): child is FakeNode => child instanceof FakeNode);
    expect(nodes.indexOf(currentInfo)).toBe(nodes.indexOf(trigger) + 1);
    expect(currentInfo.attributes.get("aria-label")).toBe("当前片源 全部片源 的信息");

    currentInfo.dispatchEvent(new Event("click"));
    expect(popover.hidden).toBe(false);
    expect(popover.textContent).toContain("全部片源");
    expect(popover.textContent).toContain("聚合普通片源，不调用插件");
    expect(currentInfo.attributes.get("aria-expanded")).toBe("true");

    trigger.dispatchEvent(new Event("click"));
    expect(menu.hidden).toBe(false);
    chooseButton(optionByText(menu, "爱奇资源")).dispatchEvent(new Event("click"));
    expect(menu.hidden).toBe(true);
    expect(trigger.textContent).toBe("爱奇资源 ▾");
    expect(currentInfo.attributes.get("aria-label")).toBe("当前片源 爱奇资源 的信息");
    expect(onChange).toHaveBeenLastCalledWith("iq");

    currentInfo.dispatchEvent(new Event("click"));
    expect(popover.hidden).toBe(false);
    expect(popover.textContent).toContain("适配器");
    expect(popover.textContent).toContain("maccms");
    dispatchOn(currentInfo, eventWith("focusout", { relatedTarget: null }));
    currentInfo.dispatchEvent(new Event("mouseleave"));
    expect(popover.hidden).toBe(false);

    dispatchOn(picker.element, eventWith("keydown", { key: "Escape", target: currentInfo }), currentInfo);
    expect(popover.hidden).toBe(true);
    expect(currentInfo.attributes.get("aria-expanded")).toBe("false");

    trigger.dispatchEvent(new Event("click"));
    expect(menu.hidden).toBe(false);
    const pluginOption = optionByText(menu, "演示插件");
    pluginOption.dispatchEvent(new Event("mouseenter"));
    infoButton(pluginOption).dispatchEvent(new Event("click"));
    expect(popover.hidden).toBe(false);
    expect(menu.hidden).toBe(false);
    expect(popover.textContent).toContain("API 主机");
    expect(popover.textContent).toContain("api.example");

    doc.dispatchEvent(new Event("pointerdown"));
    expect(popover.hidden).toBe(true);
    expect(menu.hidden).toBe(true);
    expect(trigger.attributes.get("aria-expanded")).toBe("false");
  });

  it("悬停和聚焦只作临时预览，移出或失焦收起；点击信息按钮才固定", async () => {
    const doc = new EventTarget();
    Reflect.set(globalThis, "document", doc);
    const { menu, popover } = await setup();
    const option = optionByText(menu, "自建源");

    option.dispatchEvent(new Event("mouseenter"));
    expect(popover.hidden).toBe(false);
    expect(popover.textContent).toContain("自定义片源 · custom");
    option.dispatchEvent(new Event("mouseleave"));
    expect(popover.hidden).toBe(true);

    option.dispatchEvent(new Event("focusin"));
    expect(popover.hidden).toBe(false);
    dispatchOn(option, eventWith("focusout", { relatedTarget: null }));
    expect(popover.hidden).toBe(true);

    const info = infoButton(option);
    info.dispatchEvent(new Event("click"));
    expect(popover.hidden).toBe(false);
    option.dispatchEvent(new Event("mouseleave"));
    dispatchOn(option, eventWith("focusout", { relatedTarget: null }));
    option.dispatchEvent(new Event("mouseleave"));
    expect(popover.hidden).toBe(false);

    info.dispatchEvent(new Event("click"));
    expect(popover.hidden).toBe(true);
  });

  it("键盘上下移动预览、循环聚焦，Esc 收起浮层和菜单并返回来源按钮", async () => {
    const { picker, menu, popover, trigger } = await setup();
    trigger.focus();
    dispatchOn(picker.element, eventWith("keydown", { key: "ArrowDown", target: trigger }), trigger);
    expect(menu.hidden).toBe(false);
    const buttons = optionNodes(menu).map(chooseButton);
    expect(activeElement).toBe(buttons[0]);
    expect(popover.hidden).toBe(false);
    expect(popover.textContent).toContain("全部片源");

    dispatchOn(picker.element, eventWith("keydown", { key: "ArrowDown", target: buttons[0] }), buttons[0]);
    expect(activeElement).toBe(buttons[1]);
    expect(popover.textContent).toContain("爱奇资源");

    dispatchOn(picker.element, eventWith("keydown", { key: "ArrowDown", target: buttons[1] }), buttons[1]);
    expect(activeElement).toBe(buttons[2]);
    expect(popover.textContent).toContain("自建源");

    dispatchOn(picker.element, eventWith("keydown", { key: "ArrowUp", target: buttons[2] }), buttons[2]);
    expect(activeElement).toBe(buttons[1]);
    expect(popover.textContent).toContain("爱奇资源");

    dispatchOn(picker.element, eventWith("keydown", { key: "Escape", target: buttons[1] }), buttons[1]);
    expect(popover.hidden).toBe(true);
    expect(menu.hidden).toBe(true);
    expect(activeElement).toBe(trigger);
    expect(trigger.attributes.get("aria-expanded")).toBe("false");
  });

  it("只展示接口非空字段，恶意文本作为纯文本渲染", async () => {
    const hostile = '<img src=x onerror="window.__hppExecuted=true">';
    const { menu, popover, picker } = await setup({
      sources: [{
        id: "custom",
        name: hostile,
        builtin: false,
        capabilities: { search: false, categories: "discover", filters: { hidden: true }, evil: hostile },
      }],
      plugins: [
        { id: "bare", name: "最小插件" },
        { id: "hostile", name: hostile, pluginId: hostile, version: "1.0", apiHost: hostile },
      ],
      retry: vi.fn(),
    });

    const bare = optionByText(menu, "最小插件");
    bare.dispatchEvent(new Event("mouseenter"));
    expect(popover.textContent).toContain("最小插件");
    expect(popover.textContent).toContain("HPP 1 · 普通 · 已启用");
    expect(popover.textContent).not.toContain("undefined");
    expect(popover.textContent).not.toContain("null");
    expect(popover.textContent).not.toContain("插件 ID");
    expect(popover.textContent).not.toContain("版本");
    expect(popover.textContent).not.toContain("API 主机");
    expect(popover.textContent).not.toContain("媒体主机");

    const source = optionByText(menu, hostile);
    source.dispatchEvent(new Event("mouseenter"));
    expect(popover.textContent).toContain("search=false · categories=discover");
    expect(popover.textContent).not.toContain("filters");
    expect(popover.textContent).not.toContain("evil");

    const plugin = optionNodes(menu)[optionNodes(menu).length - 1];
    plugin.dispatchEvent(new Event("mouseenter"));
    expect(popover.textContent).toContain(hostile);
    expect(findAll(picker.element, node => node.tagName === "IMG" || node.tagName === "SCRIPT")).toEqual([]);
    expect((globalThis as any).__hppExecuted).toBeUndefined();
  });

  it("当前接口保持 setPlugins 与失败重试入口可用", async () => {
    const retry = vi.fn();
    const { menu, picker } = await setup({ plugins: [], retry });
    expect(typeof picker.setPlugins).toBe("function");
    expect(typeof picker.reset).toBe("function");
    expect(typeof picker.destroy).toBe("function");
    const retryButton = menu.children.find((child): child is FakeNode =>
      child instanceof FakeNode && hasClass(child, "vod-picker-retry")
    );
    expect(retryButton?.textContent).toBe("插件列表加载失败，重试");
    retryButton?.dispatchEvent(new Event("click"));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("样式将浮层固定定位并移除会撑开选项行的行内信息规则", () => {
    const css = readFileSync("public/assets/hpp-center.css", "utf8");
    expect(css).toMatch(/\.source-info-popover\s*\{[^}]*position:fixed/s);
    expect(css).not.toContain(".source-option:is(:hover,:focus-within) .source-info { display:block }");
    expect(css).not.toMatch(/\.source-info\s*\{[^}]*grid-column/s);
  });
});
