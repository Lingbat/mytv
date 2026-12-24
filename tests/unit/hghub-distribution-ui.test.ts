import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountDistribution }: any = await import(pathToFileURL(resolve("public/assets/hghub-distribution.js")).href);

class Node extends EventTarget {
  tagName: string; children: Array<Node | string> = []; attrs = new Map<string, string>(); hidden = false; disabled = false; value = ""; parent: Node | null = null; private text = "";
  constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
  setAttribute(key: string, value: unknown) { this.attrs.set(key, String(value)); }
  getAttribute(key: string) { return this.attrs.get(key) ?? null; }
  append(...items: unknown[]) { for (const item of items.flat(Infinity)) if (item != null && item !== false) { const child = item instanceof Node ? item : String(item); if (child instanceof Node) child.parent = this; this.children.push(child); } }
  replaceChildren(...items: unknown[]) { this.children = []; this.text = ""; this.append(...items); }
  contains(target: unknown): boolean { return target === this || this.children.some(child => child instanceof Node && child.contains(target)); }
  get textContent() { return this.children.length ? this.children.map(child => child instanceof Node ? child.textContent : child).join("") : this.text; }
  set textContent(value: unknown) { this.children = []; this.text = String(value ?? ""); }
  fire(type: string, target: Node = this) { const event = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(event, "target", { value: target }); this.dispatchEvent(event); }
}

function h(tag: string, attrs?: Record<string, any> | null, ...children: unknown[]) {
  const node = new Node(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === "hidden") node.hidden = Boolean(value);
    else if (key === "disabled") node.disabled = Boolean(value);
    else if (key === "value") node.value = String(value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children);
  return node;
}

function byAction(root: Node, action: string): Node[] {
  const found: Node[] = [];
  const walk = (node: Node) => {
    if (node.attrs.get("data-hghub-distribution-action") === action) found.push(node);
    for (const child of node.children) if (child instanceof Node) walk(child);
  };
  walk(root);
  return found;
}

function byField(root: Node, field: string): Node | undefined {
  const walk = (node: Node): Node | undefined => {
    if (node.attrs.get("data-hghub-distribution-field") === field) return node;
    for (const child of node.children) if (child instanceof Node) {
      const found = walk(child);
      if (found) return found;
    }
    return undefined;
  };
  return walk(root);
}

async function settle() {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
}

afterEach(() => vi.restoreAllMocks());

describe("HGhub distribution UI", () => {
  it("rejects query strings and non-default ports before calling the API", async () => {
    for (const address of [
      "https://example.com/plugin.js?token=secret",
      "https://example.com:8443/plugin.js",
      "http://example.com/plugin.js",
    ]) {
      const root = new Node("div");
      const api = vi.fn();
      const onError = vi.fn();
      const cleanup = mountDistribution(root, { h, apiRequest: api, onError });
      const input = byField(root, "url")!;
      input.value = address;
      byAction(root, "form")[0].fire("submit");
      await settle();
      expect(api).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it("checks a single file and sends code to review without rendering source", async () => {
    const root = new Node("div");
    const onCode = vi.fn();
    const onError = vi.fn();
    const api = vi.fn(async () => ({ code: "export default secret" }));
    const cleanup = mountDistribution(root, { h, apiRequest: api, onCode, onError });
    const origin = "https://example.com/plugin.js";
    byField(root, "url")!.value = origin;
    byAction(root, "form")[0].fire("submit");
    await settle();
    expect(api).toHaveBeenCalledWith("/api/admin/hghub/distribution", expect.objectContaining({
      body: { url: origin },
    }));
    expect(onCode).toHaveBeenCalledWith({
      code: "export default secret", origin, expectedId: undefined, expectedVersion: undefined,
    });
    expect(root.textContent).not.toContain("export default secret");
    expect(onError).not.toHaveBeenCalled();
    cleanup();
    expect(root.children).toHaveLength(0);
  });

  it("shows subscription version differences, supports quick selection, and fetches only after an explicit click", async () => {
    const root = new Node("div");
    const onCode = vi.fn();
    const calls: any[] = [];
    const api = vi.fn(async (_path: string, options: any) => {
      calls.push(options);
      if (calls.length === 1) return { plugins: [
        { id: "same.source", name: "Same", version: "1.0.0", url: "https://example.com/same.js" },
        { id: "new.source", name: "New", version: "2.0.0", url: "https://example.com/new.js" },
      ] };
      return { code: "new plugin code" };
    });
    const cleanup = mountDistribution(root, {
      h,
      apiRequest: api,
      plugins: [
        { id: "same.source", version: "1.0.0", origin: "https://example.com/catalog.json" },
        { id: "new.source", version: "1.0.0", origin: "https://example.com/old.js" },
      ],
      onCode,
    });
    const installed = byField(root, "installed")!;
    installed.value = "https://example.com/catalog.json";
    installed.fire("change", installed);
    expect(byField(root, "url")!.value).toBe("https://example.com/catalog.json");
    byAction(root, "form")[0].fire("submit");
    await settle();
    expect(calls).toHaveLength(1);
    expect(onCode).not.toHaveBeenCalled();
    expect(root.textContent).toContain("当前版本");
    expect(root.textContent).toContain("版本差异，当前 v1.0.0");

    const remote = byField(root, "plugin")!;
    remote.value = "1";
    byAction(root, "fetch")[0].fire("click");
    await settle();
    expect(calls[1].body).toEqual({ url: "https://example.com/new.js" });
    expect(onCode).toHaveBeenCalledWith({
      code: "new plugin code",
      origin: "https://example.com/catalog.json",
      expectedId: "new.source",
      expectedVersion: "2.0.0",
    });
    cleanup();
  });

  it("adds private scope to every request and aborts an in-flight request on cleanup", async () => {
    const root = new Node("div");
    const onError = vi.fn();
    let signal: AbortSignal | undefined;
    const api = vi.fn((_path: string, options: any) => {
      signal = options.signal;
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    });
    const cleanup = mountDistribution(root, {
      h,
      apiRequest: api,
      privateSpace: true,
      plugins: [{ id: "installed.source", version: "1.0.0", origin: "https://example.com/catalog.json" }],
      onError,
    });
    byField(root, "url")!.value = "https://example.com/catalog.json";
    byAction(root, "form")[0].fire("submit");
    await settle();
    expect(api.mock.calls[0][1].body).toEqual({ url: "https://example.com/catalog.json", space: "private" });
    cleanup();
    expect(signal?.aborted).toBe(true);
    expect(root.children).toHaveLength(0);
    await settle();
    expect(onError).not.toHaveBeenCalled();
  });
});
