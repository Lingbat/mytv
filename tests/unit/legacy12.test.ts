import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountSubscriptions } = await import(
  pathToFileURL(resolve("public/assets/subscriptions.js")).href
);

class FakeNode extends EventTarget {
  children: Array<FakeNode | string> = [];
  parentNode: FakeNode | null = null;
  attributes = new Map<string, string>();
  className = "";
  value = "";
  text = "";
  hidden = false;
  disabled = false;
  checked = false;
  inert = false;
  isConnected = true;

  constructor(readonly tagName: string) {
    super();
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
        const child = item as FakeNode;
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.children.push(child);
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
    if (index < 0) this.children.push(node);
    else this.children.splice(index, 0, node);
    return node;
  }

  querySelector(selector: string): FakeNode | null {
    const matches = (node: FakeNode) => selector.startsWith("#")
      ? node.getAttribute("id") === selector.slice(1)
      : selector === ".section-sub" && node.className.split(/\s+/).includes("section-sub");
    const visit = (node: FakeNode): FakeNode | null => {
      if (matches(node)) return node;
      for (const child of node.children) {
        if (typeof child !== "string") {
          const found = visit(child);
          if (found) return found;
        }
      }
      return null;
    };
    return visit(this);
  }

  focus() {}
  scrollIntoView() {}

  get textContent(): string {
    if (this.children.length) {
      return this.children.map(child => typeof child === "string" ? child : child.textContent).join("");
    }
    return this.text;
  }

  set textContent(value: unknown) {
    this.replaceChildren();
    this.text = String(value ?? "");
  }
}

function fakeH(tag: string, attrs?: Record<string, unknown> | null, ...children: unknown[]) {
  const node = new FakeNode(tag.toUpperCase());
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = String(value);
    else if (key === "text") node.textContent = value;
    else if (key === "on") {
      for (const [event, handler] of Object.entries(value as Record<string, EventListener>)) {
        node.addEventListener(event, handler);
      }
    } else if (key === "value") node.value = String(value);
    else if (key === "hidden") node.hidden = Boolean(value);
    else if (key === "disabled") node.disabled = Boolean(value);
    else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, String(value));
  }
  node.append(...children);
  return node;
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const found: FakeNode[] = [];
  const visit = (node: FakeNode) => {
    if (predicate(node)) found.push(node);
    for (const child of node.children) if (typeof child !== "string") visit(child);
  };
  visit(root);
  return found;
}

function byId(root: FakeNode, id: string) {
  return root.querySelector("#" + id);
}

function button(root: FakeNode, label: string) {
  return findAll(root, node => node.tagName === "BUTTON" && node.textContent === label)[0];
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
}

function apiRouter(handlers: Record<string, (options?: any) => unknown>) {
  return vi.fn(async (path: string, options?: { method?: string; body?: unknown }) => {
    const method = String(options?.method || "GET").toUpperCase();
    const handler = handlers[method + " " + path];
    if (!handler) throw new Error("unexpected request: " + method + " " + path);
    return handler(options);
  });
}

function makeInspection(entries: unknown[]) {
  return { format: "multi", name: "管理台快照", entries, warnings: [] };
}

function makeSummary() {
  return {
    id: "saved_1", name: "存量订阅", version: 1, count: 4,
    format: "multi", remote: true, updatedAt: 1760000001000,
  };
}

function makeDetail() {
  return {
    name: "存量订阅", version: 1, expectedVersion: 1,
    versions: [{ version: 1, createdAt: 1760000001000 }],
    inspection: makeInspection([
      { kind: "cms", name: "旧点播候选", url: "https://cms.example/api.php/provide/vod/", reason: "MacCMS JSON 候选" },
      { kind: "live", name: "直播源", url: "https://live.example/list.m3u", reason: "直播列表候选" },
      { kind: "hpp", id: "plugin_one", name: "HPP 插件", url: "https://plugins.example/one.js", reason: "插件版本 1.0.0" },
      { kind: "subscription", name: "子订阅", url: "https://child.example/list.json", reason: "子订阅" },
    ]),
  };
}

describe("0.12.4 admin legacy MacCMS cleanup", () => {
  it("removes the creation and check flow while keeping existing inventory management wired", () => {
    const sourceInspector = readFileSync("public/assets/source-inspector.js", "utf8");
    const html = readFileSync("public/index.html", "utf8");
    const styles = readFileSync("public/assets/styles.css", "utf8");
    expect(html).not.toContain("vod-source-form");
    expect(html).not.toContain("vod-source-check-result");
    expect(styles).not.toContain("#vod-source-form");
    expect(sourceInspector).not.toContain("/api/admin/vod-sources/check");
    expect(sourceInspector).not.toContain("fillVod");
    expect(sourceInspector).toMatch(/mountVodSources\(root,\s*\{\s*h,\s*apiRequest\b/);
    expect(sourceInspector).toContain("apiRequest('/api/admin/vod-sources')");
    expect(sourceInspector).toContain("updateSource(source");
  });

  it("keeps source inspection read-only for CMS and retains live, HPP and nested-subscription actions", () => {
    const sourceInspector = readFileSync("public/assets/source-inspector.js", "utf8");
    expect(sourceInspector).not.toContain("action('填入点播表单'");
    expect(sourceInspector).toContain("action('填入直播表单'");
    expect(sourceInspector).toContain("action('填入插件表单'");
    expect(sourceInspector).toContain("action('分析此仓'");
    expect(sourceInspector).toContain("MacCMS 候选仅展示识别结果");
  });

  it("removes the saved CMS-to-create action and preserves saved live/HPP/child actions", async () => {
    const root = new FakeNode("DIV");
    const panel = new FakeNode("SECTION");
    panel.setAttribute("id", "inspect-panel");
    const input = new FakeNode("TEXTAREA");
    input.setAttribute("id", "inspect-input");
    root.append(panel, input);
    const apiRequest = apiRouter({
      "GET /api/admin/subscriptions": () => ({ subscriptions: [makeSummary()] }),
      "GET /api/admin/subscriptions/saved_1": () => makeDetail(),
      "POST /api/admin/sources/inspect": () => makeInspection([]),
    });
    const fillLive = vi.fn(() => "");
    const fillPlugin = vi.fn(() => "");
    const inspectSaved = vi.fn();
    mountSubscriptions(root, { h: fakeH, apiRequest, fillLive, fillPlugin, inspectSaved });
    await settle();

    button(root, "展开快照")!.dispatchEvent(new Event("click"));
    await settle();
    expect(button(root, "填入点播表单")).toBeUndefined();
    expect(button(root, "填入直播表单")).toBeTruthy();
    expect(button(root, "填入插件表单")).toBeTruthy();
    button(root, "分析此仓")!.dispatchEvent(new Event("click"));
    expect(inspectSaved).toHaveBeenCalledWith("https://child.example/list.json");
  });
});
