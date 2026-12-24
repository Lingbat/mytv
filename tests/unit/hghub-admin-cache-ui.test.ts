import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountHgHubAdmin }: any = await import(pathToFileURL(resolve("public/assets/hghub-admin.js")).href);

class Node extends EventTarget {
  tagName: string; children: Array<Node | string> = []; attrs = new Map<string, string>(); dataset: Record<string, string> = {};
  hidden = false; disabled = false; checked = false; value = ""; files: any[] = []; parent: Node | null = null; private text = "";
  constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
  setAttribute(key: string, value: unknown) { this.attrs.set(key, String(value)); }
  getAttribute(key: string) { return this.attrs.get(key) ?? null; }
  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) if (item != null && item !== false) {
      const child = item instanceof Node ? item : String(item);
      if (child instanceof Node) child.parent = this;
      this.children.push(child);
    }
  }
  replaceChildren(...items: unknown[]) { this.children = []; this.text = ""; this.append(...items); }
  contains(target: unknown): boolean { return target === this || this.children.some(child => child instanceof Node && child.contains(target)); }
  closest(selector: string): Node | null {
    let node: Node | null = this;
    while (node) { if (selector === "[data-hghub-admin-action]" && node.attrs.has("data-hghub-admin-action")) return node; node = node.parent; }
    return null;
  }
  get textContent() { return this.children.length ? this.children.map(child => child instanceof Node ? child.textContent : child).join("") : this.text; }
  set textContent(value: unknown) { this.children = []; this.text = String(value ?? ""); }
  fire(type: string, target: Node = this) { const event = new Event(type, { bubbles: true }); Object.defineProperty(event, "target", { value: target }); this.dispatchEvent(event); }
}

function h(tag: string, attrs?: Record<string, any> | null, ...kids: unknown[]) {
  const node = new Node(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === "hidden") node.hidden = Boolean(value);
    else if (key === "disabled") node.disabled = Boolean(value);
    else if (key === "checked") node.checked = Boolean(value);
    else if (key === "value") node.value = String(value);
    else if (key === "dataset") node.dataset = value;
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...kids); return node;
}
function all(root: Node, predicate: (node: Node) => boolean) {
  const result: Node[] = [];
  const walk = (node: Node) => { if (predicate(node)) result.push(node); for (const child of node.children) if (child instanceof Node) walk(child); };
  walk(root); return result;
}
function action(root: Node, name: string) { return all(root, node => node.getAttribute("data-hghub-admin-action") === name)[0]; }
function field(root: Node, name: string) { return all(root, node => node.getAttribute("data-hghub-admin-field") === name)[0]; }
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

afterEach(() => vi.restoreAllMocks());

describe("HGhub 普通缓存管理面板", () => {
  it("手动取统计、确认清理和保存配置，并在私密目录中隐藏且阻止缓存请求", async () => {
    const root = new Node("div");
    const confirm = vi.fn(() => true);
    (root as any).ownerDocument = { defaultView: { confirm } };
    const stats = { enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, hits: 10, misses: 3, entries: 5, bytes: 2048, memoryBytes: 1024, refreshes: 2, coalesced: 1 };
    const calls: Array<{ path: string; body: any }> = [];
    const api = vi.fn(async (path: string, options: any) => {
      const body = options.body; calls.push({ path, body });
      if (body.action === "list") return { plugins: [{ id: "ordinary.source", name: "普通来源", enabled: true, grade: "normal", revision: "r1" }] };
      if (["cacheStats", "cacheClear", "cacheConfig"].includes(body.action)) return stats;
      return { ok: true };
    });
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api });
    try {
      await settle();
      const panel = root.children[0] as Node;
      expect(calls.map(call => call.body.action)).toEqual(["list"]);
      expect(action(root, "cache-stats")).toBeTruthy();

      panel.fire("click", action(root, "cache-stats")!); await settle();
      expect(calls.at(-1)).toMatchObject({ path: "/api/admin/hghub", body: { action: "cacheStats" } });
      expect(root.textContent).toContain("命中10");
      expect(root.textContent).toContain("元数据命中率76.9%");
      expect(root.textContent).toContain("磁盘占用2 KB（2048 B）");
      expect(field(root, "cache-disk")?.value).toBe("512");
      expect(all(root, node => node.getAttribute("data-hghub-admin-role") === "cache-retention-settings")[0].hidden).toBe(true);

      panel.fire("click", action(root, "cache-clear-expired")!); await settle();
      expect(calls.at(-1)?.body).toEqual({ action: "cacheClear", expired: true });
      panel.fire("click", action(root, "cache-clear-all")!); await settle();
      expect(calls.at(-1)?.body).toEqual({ action: "cacheClear" });
      const callsBeforeMissingPlugin = calls.length;
      panel.fire("click", action(root, "cache-clear-plugin")!); await settle();
      expect(calls).toHaveLength(callsBeforeMissingPlugin);
      field(root, "cache-plugin")!.value = "ordinary.source";
      panel.fire("click", action(root, "cache-clear-plugin")!); await settle();
      expect(calls.at(-1)?.body).toEqual({ action: "cacheClear", id: "ordinary.source" });

      field(root, "cache-enabled")!.checked = false;
      field(root, "cache-disk")!.value = "1024";
      field(root, "cache-memory")!.value = "32";
      field(root, "cache-cover-hours")!.value = "48";
      panel.fire("click", action(root, "cache-save")!); await settle();
      expect(calls.at(-1)?.body).toEqual({ action: "cacheConfig", enabled: false, diskMB: 1024, memoryMB: 32, coverHours: 48 });
      expect(confirm).toHaveBeenCalledTimes(4);

      confirm.mockReturnValueOnce(false);
      const callsBeforeCancelledClear = calls.length;
      panel.fire("click", action(root, "cache-clear-all")!); await settle();
      expect(calls).toHaveLength(callsBeforeCancelledClear);
      expect(confirm).toHaveBeenCalledTimes(5);

      panel.fire("click", action(root, "private")!); await settle();
      expect(all(root, node => node.getAttribute("data-hghub-admin-role") === "cache-panel")[0].hidden).toBe(true);
      const callsBeforeHiddenAction = calls.length;
      panel.fire("click", action(root, "cache-stats")!); await settle();
      expect(calls).toHaveLength(callsBeforeHiddenAction);
      panel.fire("click", action(root, "normal")!); await settle();
      expect(all(root, node => node.getAttribute("data-hghub-admin-role") === "cache-panel")[0].hidden).toBe(false);
    } finally { cleanup(); }
  });

  it("receives new default durations, shows adjustable fields, and submits their edited values", async () => {
    const root = new Node("div");
    (root as any).ownerDocument = { defaultView: { confirm: () => true } };
    const currentStats = { enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, hits: 10, misses: 3, entries: 5, bytes: 2048, memoryBytes: 1024, refreshes: 2, coalesced: 1, searchHours: 6, homeHours: 3, detailMinutes: 30 };
    const calls: Array<{ body: any }> = [];
    const api = vi.fn(async (_path: string, options: any) => {
      calls.push({ body: options.body });
      if (options.body.action === "list") return { plugins: [] };
      return currentStats;
    });
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api });
    try {
      await settle();
      const panel = root.children[0] as Node;
      panel.fire("click", action(root, "cache-stats")!); await settle();
      expect(all(root, node => node.getAttribute("data-hghub-admin-role") === "cache-retention-settings")[0].hidden).toBe(false);
      expect(field(root, "cache-search-hours")?.value).toBe("6");
      expect(field(root, "cache-home-hours")?.value).toBe("3");
      expect(field(root, "cache-detail-minutes")?.value).toBe("30");

      field(root, "cache-home-hours")!.value = "8";
      field(root, "cache-detail-minutes")!.value = "120";
      field(root, "cache-search-hours")!.value = "25";
      const callsBeforeInvalidRetention = calls.length;
      panel.fire("click", action(root, "cache-save")!); await settle();
      expect(calls).toHaveLength(callsBeforeInvalidRetention);
      field(root, "cache-search-hours")!.value = "12";
      panel.fire("click", action(root, "cache-save")!); await settle();
      expect(calls.at(-1)?.body).toEqual({ action: "cacheConfig", enabled: true, diskMB: 512, memoryMB: 16, coverHours: 72, searchHours: 12, homeHours: 8, detailMinutes: 120 });
    } finally { cleanup(); }
  });

  it("shows the cache controls in a compact responsive layout", () => {
    const styles = readFileSync("public/assets/hghub-admin.css", "utf8");
    expect(styles).toContain(".hghub-admin-cache-settings");
    expect(styles).toContain(".hghub-admin-cache-retention");
    expect(styles).toMatch(/@media \(max-width:\s*700px\)[\s\S]*\.hghub-cache-metrics\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  });
});
