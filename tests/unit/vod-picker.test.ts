import { describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { createVodPicker, createCategoryPicker } = await import(
  pathToFileURL(resolve("public/assets/vod-picker.js")).href
);

class FakeNode extends EventTarget {
  tagName: string;
  children: Array<FakeNode | string> = [];
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  className = "";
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
    if (name === "value") this.value = text;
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
      this.children.push(item instanceof FakeNode ? item : String(item));
    }
  }

  replaceChildren(...items: unknown[]) {
    this.children = [];
    this.text = "";
    this.append(...items);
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

function firstByTag(root: FakeNode, tag: string): FakeNode {
  const found = findAll(root, node => node.tagName === tag)[0];
  if (!found) throw new Error(`missing ${tag}`);
  return found;
}

function optionValues(root: FakeNode): string[] {
  return findAll(root, node => node.tagName === "OPTION").map(node => node.value);
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((ok, bad) => {
    resolve = ok;
    reject = bad;
  });
  return { promise, resolve, reject };
}

describe("独立片源选择器", () => {
  it("同步返回控件，默认全部片源，并按内置与自定义分组安全显示名称", async () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const api = vi.fn(async () => ({
      sources: [
        { id: "iq", name: "爱奇资源", builtin: true },
        { id: "custom", name: hostile, builtin: false },
        { id: "iq", name: "重复项", builtin: false },
        { id: "", name: "保留 ID", builtin: false },
        { id: "no-flag", name: "未标内置", builtin: undefined },
        null,
      ],
    }));
    const onChange = vi.fn();
    const picker = createVodPicker(fakeH, api, onChange);
    const select = firstByTag(picker.element, "SELECT");
    const retry = findAll(picker.element, node => node.className === "vod-picker-retry")[0];

    expect(api).toHaveBeenCalledWith("/api/vod/sources");
    expect(picker.element.dataset.state).toBe("loading");
    expect(select.value).toBe("");
    expect(select.children[0]).toBeInstanceOf(FakeNode);
    expect(firstByTag(picker.element, "OPTION").textContent).toBe("全部片源");
    expect(onChange).not.toHaveBeenCalled();

    await settle();

    expect(picker.element.dataset.state).toBe("ready");
    const groups = findAll(picker.element, node => node.tagName === "OPTGROUP");
    expect(groups.map(group => group.attributes.get("label"))).toEqual(["内置片源", "自定义片源"]);
    expect(optionValues(groups[0])).toEqual(["iq"]);
    expect(optionValues(groups[1])).toEqual(["custom", "no-flag"]);
    expect(firstByTag(groups[1], "OPTION").textContent).toBe(hostile);
    expect(findAll(picker.element, node => node.tagName === "IMG" || node.tagName === "SCRIPT")).toEqual([]);
    expect(retry?.hidden).toBe(true);
    const status = findAll(picker.element, node => node.className.startsWith("vod-picker-status"))[0];
    expect(status.hidden).toBe(true);
  });

  it("用户选择时回调 ID，reset 静默恢复全部片源", async () => {
    const api = vi.fn(async () => ({
      sources: [
        { id: "iq", name: "爱奇资源", builtin: true },
        { id: "custom", name: "自建源", builtin: false },
      ],
    }));
    const onChange = vi.fn();
    const picker = createVodPicker(fakeH, api, onChange);
    const select = firstByTag(picker.element, "SELECT");
    await settle();

    select.value = "custom";
    select.dispatchEvent(new Event("change"));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith("custom");

    picker.reset();
    expect(select.value).toBe("");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(findAll(select, node => node.tagName === "OPTION" && node.selected).map(node => node.value))
      .toEqual([""]);

    select.value = "iq";
    select.dispatchEvent(new Event("change"));
    expect(onChange).toHaveBeenLastCalledWith("iq");
  });

  it("请求失败时保留全部片源与既有功能，并可点击重试恢复", async () => {
    const api = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({
        sources: [{ id: "iq", name: "爱奇资源", builtin: true }],
      });
    const picker = createVodPicker(fakeH, api, vi.fn());
    const select = firstByTag(picker.element, "SELECT");
    const retry = findAll(picker.element, node => node.className === "vod-picker-retry")[0];
    const status = findAll(picker.element, node => node.className.startsWith("vod-picker-status"))[0];

    await settle();

    expect(api).toHaveBeenCalledTimes(1);
    expect(picker.element.dataset.state).toBe("error");
    expect(select.disabled).toBe(false);
    expect(select.value).toBe("");
    expect(optionValues(select)).toEqual([""]);
    expect(retry.hidden).toBe(false);
    expect(retry.disabled).toBe(false);
    expect(status.hidden).toBe(false);
    expect(status.attributes.get("role")).toBe("alert");
    expect(status.textContent).toContain("仍可使用全部片源");

    retry.dispatchEvent(new Event("click"));
    expect(picker.element.dataset.state).toBe("loading");
    await settle();

    expect(api).toHaveBeenCalledTimes(2);
    expect(picker.element.dataset.state).toBe("ready");
    expect(retry.hidden).toBe(true);
    expect(status.hidden).toBe(true);
    expect(optionValues(firstByTag(picker.element, "OPTGROUP"))).toEqual(["iq"]);
  });

  it("响应结构异常时进入可重试错误态，不抛出未处理异常", async () => {
    const api = vi.fn(async () => ({ sources: "bad" }));
    const picker = createVodPicker(fakeH, api, vi.fn());
    const retry = findAll(picker.element, node => node.className === "vod-picker-retry")[0];
    await settle();
    expect(picker.element.dataset.state).toBe("error");
    expect(retry.hidden).toBe(false);
  });

  it("destroy 后忽略迟到的成功响应、失败和用户操作", async () => {
    const pending = deferred<{ sources: Array<{ id: string; name: string; builtin: boolean }> }>();
    const api = vi.fn(() => pending.promise);
    const onChange = vi.fn();
    const picker = createVodPicker(fakeH, api, onChange);
    const select = firstByTag(picker.element, "SELECT");
    const status = findAll(picker.element, node => node.className.startsWith("vod-picker-status"))[0];

    picker.destroy();
    expect(select.disabled).toBe(true);
    expect(picker.element.dataset.state).toBe("destroyed");
    expect(status.hidden).toBe(true);

    pending.resolve({ sources: [{ id: "iq", name: "迟到片源", builtin: true }] });
    await settle();

    expect(optionValues(select)).toEqual([""]);
    expect(select.disabled).toBe(true);
    expect(picker.element.dataset.state).toBe("destroyed");
    select.value = "iq";
    select.dispatchEvent(new Event("change"));
    picker.reset();
    expect(onChange).not.toHaveBeenCalled();
    expect(optionValues(select)).toEqual([""]);
  });

  it("restoreSelection 静默恢复普通片源、插件占位与全部片源，不触发 onChange", async () => {
    const api = vi.fn(async () => ({
      sources: [
        { id: "iq", name: "爱奇资源", builtin: true },
        { id: "custom", name: "自建源", builtin: false },
      ],
    }));
    const onChange = vi.fn();
    const picker = createVodPicker(fakeH, api, onChange);
    const select = firstByTag(picker.element, "SELECT");
    await settle();

    expect(picker.restoreSelection("custom")).toBe(true);
    expect(select.value).toBe("custom");
    expect(onChange).not.toHaveBeenCalled();

    expect(picker.restoreSelection("missing")).toBe(false);
    expect(select.value).toBe("custom");

    expect(picker.restoreSelection("hpp:demo")).toBe(true);
    expect(select.value).toBe("hpp:demo");
    expect(onChange).not.toHaveBeenCalled();

    expect(picker.restoreSelection("")).toBe(true);
    expect(select.value).toBe("");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("片源尚未加载时先记住合法选中项，加载完成后再恢复", async () => {
    const pending = deferred<{ sources: Array<{ id: string; name: string; builtin: boolean }> }>();
    const picker = createVodPicker(fakeH, vi.fn(() => pending.promise), vi.fn());
    const select = firstByTag(picker.element, "SELECT");

    expect(picker.restoreSelection("iq")).toBe(true);
    pending.resolve({ sources: [{ id: "iq", name: "爱奇资源", builtin: true }] });
    await settle();

    expect(select.value).toBe("iq");
    picker.destroy();
  });

  it("无 options 时保持旧结构，并允许 restoreSelection 识别 @favorites", async () => {
    const picker = createVodPicker(fakeH, vi.fn(async () => ({
      sources: [{ id: "iq", name: "爱奇资源", builtin: true }],
    })), vi.fn());
    const select = firstByTag(picker.element, "SELECT");
    await settle();

    expect(picker.restoreSelection("@favorites")).toBe(true);
    expect(select.value).toBe("@favorites");
    picker.reset();
    expect(optionValues(select)).toEqual(["", "iq"]);
    picker.destroy();
  });

  it("restoreSelection 在 destroy 后不生效", async () => {
    const picker = createVodPicker(fakeH, vi.fn(async () => ({ sources: [] })), vi.fn());
    await settle();
    picker.destroy();
    expect(picker.restoreSelection("hpp:demo")).toBe(false);
  });
});

describe("原生分组分类选择器", () => {
  it("分类为空时显示仅搜索提示，不显示无效下拉框", () => {
    const onChange = vi.fn();
    const element = createCategoryPicker(fakeH, [], "", onChange);
    expect(element.tagName).toBe("DIV");
    expect(element.className).toContain("is-empty");
    expect(element.textContent).toContain("搜索");
    expect(findAll(element, node => node.tagName === "SELECT")).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("用 optgroup 保留父子关系、顺序和所有可选分类，初始值不触发回调", () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const categories = [
      { id: "movie", name: "电影", parentId: "" },
      { id: "action", name: "动作", parentId: "movie" },
      { id: "comedy", name: "喜剧", parentId: "movie" },
      { id: "classic", name: "经典动作", parentId: "action" },
      { id: "tv", name: "电视剧", parentId: "" },
      { id: "orphan", name: hostile, parentId: "missing" },
      { id: "self", name: "自引用", parentId: "self" },
      { id: "", name: "无效 ID", parentId: "" },
      { id: "movie", name: "重复分类", parentId: "" },
    ];
    const onChange = vi.fn();
    const root = createCategoryPicker(fakeH, categories, "action", onChange);
    const select = firstByTag(root, "SELECT");
    const groups = findAll(select, node => node.tagName === "OPTGROUP");
    const topLevelValues = select.children
      .filter((child): child is FakeNode => child instanceof FakeNode && child.tagName === "OPTION")
      .map(child => child.value);

    expect(select.value).toBe("action");
    expect(groups).toHaveLength(1);
    expect(groups[0].attributes.get("label")).toBe("电影");
    const groupedOptions = findAll(groups[0], node => node.tagName === "OPTION");
    expect(groupedOptions.map(option => option.value)).toEqual(["movie", "action", "classic", "comedy"]);
    expect(groupedOptions.map(option => option.textContent)).toEqual(["电影", "动作", "　经典动作", "喜剧"]);
    expect(groupedOptions.map(option => option.dataset.depth)).toEqual(["0", "1", "2", "1"]);
    expect(groupedOptions[2].dataset.parentId).toBe("action");
    expect(topLevelValues).toEqual([ "", "tv", "orphan", "self" ]);
    expect(firstByTag(groups[0], "OPTION").selected).toBe(false);
    expect(groupedOptions[1].selected).toBe(true);
    expect(findAll(root, node => node.tagName === "IMG" || node.tagName === "SCRIPT")).toEqual([]);
    expect(findAll(root, node => node.tagName === "OPTION" && node.value === "orphan")[0]?.textContent).toBe(hostile);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("选择时只返回有效 ID，非法值回到全部分类", () => {
    const onChange = vi.fn();
    const root = createCategoryPicker(fakeH, [
      { id: "movie", name: "电影", parentId: "" },
      { id: "action", name: "动作", parentId: "movie" },
    ], "not-found", onChange);
    const select = firstByTag(root, "SELECT");

    expect(select.value).toBe("");
    expect(onChange).not.toHaveBeenCalled();

    select.value = "action";
    select.dispatchEvent(new Event("change"));
    expect(onChange).toHaveBeenLastCalledWith("action");

    select.value = "not-found";
    select.dispatchEvent(new Event("change"));
    expect(select.value).toBe("");
    expect(onChange).toHaveBeenLastCalledWith("");
  });

  it("缺失父级或循环父子关系不会丢分类或陷入死循环", () => {
    const root = createCategoryPicker(fakeH, [
      { id: "a", name: "A", parentId: "b" },
      { id: "b", name: "B", parentId: "a" },
      { id: "loose", name: "独立项", parentId: "gone" },
    ], "", vi.fn());
    const select = firstByTag(root, "SELECT");
    const ids = findAll(select, node => node.tagName === "OPTION").map(option => option.value);
    expect(ids).toHaveLength(new Set(ids).size);
    expect(new Set(ids)).toEqual(new Set(["", "a", "b", "loose"]));
  });
});
