import { describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { createVodPicker } = await import(
  pathToFileURL(resolve("public/assets/vod-picker.js")).href
);

class FakeNode extends EventTarget {
  tagName: string;
  children: Array<FakeNode | string> = [];
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  className = "";
  parentNode: FakeNode | null = null;
  hidden = false;
  disabled = false;
  selected = false;
  value = "";
  private text = "";

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }

  setAttribute(name: string, value: unknown) {
    const text = String(value);
    this.attributes.set(name, text);
    if (name === "class") this.className = text;
    if (name === "hidden") this.hidden = true;
    if (name === "disabled") this.disabled = true;
    if (name === "selected") this.selected = true;
    if (name === "value") this.value = text;
  }

  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) {
      if (item === null || item === undefined || item === false) continue;
      if (item instanceof FakeNode) item.parentNode = this;
      this.children.push(item instanceof FakeNode ? item : String(item));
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
    for (const item of items) if (item instanceof FakeNode) item.parentNode = parent;
    parent.children.splice(index, 1, ...items.map(item => item instanceof FakeNode ? item : String(item)));
    this.parentNode = null;
  }

  contains(node: FakeNode | null): boolean {
    for (let current = node; current; current = current.parentNode) {
      if (current === this) return true;
    }
    return false;
  }

  focus() {}

  get textContent(): string {
    return this.children.length
      ? this.children.map(child => typeof child === "string" ? child : child.textContent).join("")
      : this.text;
  }

  set textContent(value: unknown) {
    this.replaceChildren();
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
    } else if (key === "hidden") node.hidden = Boolean(value);
    else if (key === "disabled") node.disabled = Boolean(value);
    else if (key === "selected") node.selected = Boolean(value);
    else if (key === "value") node.value = String(value);
    else if (key === "on") {
      for (const [event, handler] of Object.entries(value as Record<string, EventListener>)) {
        node.addEventListener(event, handler);
      }
    } else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const matches: FakeNode[] = [];
  const visit = (node: FakeNode) => {
    if (predicate(node)) matches.push(node);
    for (const child of node.children) if (child instanceof FakeNode) visit(child);
  };
  visit(root);
  return matches;
}

function one(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode {
  const result = findAll(root, predicate)[0];
  if (!result) throw new Error("Expected matching node");
  return result;
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
}

describe("0.12 unified source selector", () => {
  it("searches ordinary, HPP, and HGhub sources and preserves each selection route", async () => {
    const ordinarySelect = vi.fn();
    const hubSelect = vi.fn();
    const picker = createVodPicker(fakeH, vi.fn(async () => ({
      sources: [{id: "iq", name: "爱奇资源", builtin: true}],
    })), ordinarySelect);
    await settle();
    picker.setPlugins([{id: "film-plugin", name: "影库插件"}]);
    picker.setHubProviders([
      {id: "adult.provider", name: "成人 HGhub"},
      {id: "drama.provider", name: "剧集 HGhub"},
    ], hubSelect);

    const trigger = one(picker.element, node => node.tagName === "BUTTON" && node.className === "vod-picker-select");
    const search = one(picker.element, node => node.className === "vod-picker-search");
    const menu = one(picker.element, node => node.className === "source-menu");
    const scope = one(picker.element, node => node.className === "vod-picker-scope");
    expect(scope.textContent).toContain("普通来源聚合");

    trigger.dispatchEvent(new Event("click"));
    expect(search.hidden).toBe(false);
    search.value = "HGhub";
    search.dispatchEvent(new Event("input"));
    expect(menu.textContent).toContain("成人 HGhub");
    expect(menu.textContent).toContain("剧集 HGhub");
    expect(menu.textContent).not.toContain("影库插件");
    expect(menu.textContent).not.toContain("爱奇资源");

    search.value = "影库插件";
    search.dispatchEvent(new Event("input"));
    expect(menu.textContent).toContain("影库插件");
    expect(menu.textContent).not.toContain("成人 HGhub");
    one(menu, node => node.tagName === "BUTTON" && node.textContent === "影库插件")
      .dispatchEvent(new Event("click"));
    expect(ordinarySelect).toHaveBeenLastCalledWith("hpp:film-plugin");
    expect(scope.textContent).toContain("HPP 插件");

    trigger.dispatchEvent(new Event("click"));
    search.value = "成人 HGhub";
    search.dispatchEvent(new Event("input"));
    one(menu, node => node.tagName === "BUTTON" && node.textContent === "成人 HGhub")
      .dispatchEvent(new Event("click"));
    expect(hubSelect).toHaveBeenCalledWith("adult.provider");
    expect(ordinarySelect).toHaveBeenCalledTimes(1);
    expect(scope.textContent).toContain("HGhub 来源");
    expect(search.hidden).toBe(true);
    expect(menu.textContent).toContain("爱奇资源");
    expect(menu.textContent).toContain("影库插件");
    expect(menu.textContent).toContain("剧集 HGhub");

    expect(picker.restoreSelection("iq")).toBe(true);
    expect(scope.textContent).toContain("单一普通片源");
    expect(trigger.textContent).toContain("爱奇资源");
    picker.destroy();
  });

  it("clears private HGhub entries and returns the selector to ordinary aggregation", async () => {
    const picker = createVodPicker(fakeH, vi.fn(async () => ({
      sources: [{id: "iq", name: "爱奇资源", builtin: true}],
    })), vi.fn());
    await settle();
    picker.setHubProviders([{id: "private.provider", name: "隐私插件"}], vi.fn());
    expect(picker.restoreSelection("hub:private.provider")).toBe(true);
    const scope = one(picker.element, node => node.className === "vod-picker-scope");
    expect(scope.textContent).toContain("HGhub 来源");

    picker.setHubProviders([], null);
    expect(scope.textContent).toContain("普通来源聚合");
    expect(picker.restoreSelection("hub:private.provider")).toBe(false);
    expect(findAll(picker.element, node => node.textContent === "隐私插件")).toEqual([]);
    picker.destroy();
  });
});
