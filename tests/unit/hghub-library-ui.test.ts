import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountHgHubAdmin }: any = await import(pathToFileURL(resolve("public/assets/hghub-admin.js")).href);

class Node extends EventTarget {
  children: Array<Node | string> = []; attrs = new Map<string, string>(); dataset: Record<string, string> = {}; value = ""; hidden = false; disabled = false; checked = false; files: any[] = []; parent: Node | null = null; private text = "";
  constructor(public tagName: string) { super(); this.tagName = tagName.toUpperCase(); }
  setAttribute(key: string, value: unknown) { this.attrs.set(key, String(value)); }
  getAttribute(key: string) { return this.attrs.get(key) ?? null; }
  append(...items: unknown[]) { for (const item of items.flat(Infinity)) if (item != null && item !== false) { const child = item instanceof Node ? item : String(item); if (child instanceof Node) child.parent = this; this.children.push(child); } }
  replaceChildren(...items: unknown[]) { this.children = []; this.text = ""; this.append(...items); }
  contains(target: unknown): boolean { return target === this || this.children.some(child => child instanceof Node && child.contains(target)); }
  closest(selector: string): Node | null { let node: Node | null = this; while (node) { if (selector === "[data-hghub-admin-action]" && node.attrs.has("data-hghub-admin-action")) return node; node = node.parent; } return null; }
  get textContent() { return this.children.length ? this.children.map(child => child instanceof Node ? child.textContent : child).join("") : this.text; }
  set textContent(value: unknown) { this.children = []; this.text = String(value ?? ""); }
  fire(type: string, target: Node = this) { const event = new Event(type, { bubbles: true }); Object.defineProperty(event, "target", { value: target }); this.dispatchEvent(event); }
}
function h(tag: string, attrs?: Record<string, any> | null, ...children: unknown[]) { const node = new Node(tag); for (const [key, value] of Object.entries(attrs || {})) { if (key === "hidden") node.hidden = Boolean(value); else if (key === "disabled") node.disabled = Boolean(value); else if (key === "checked") node.checked = Boolean(value); else if (key === "value") node.value = String(value); else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value); } node.append(...children); return node; }
function all(root: Node, predicate: (node: Node) => boolean) { const result: Node[] = []; const walk = (node: Node) => { if (predicate(node)) result.push(node); for (const child of node.children) if (child instanceof Node) walk(child); }; walk(root); return result; }
function action(root: Node, name: string) { return all(root, node => node.getAttribute("data-hghub-admin-action") === name); }
function field(root: Node, name: string) { return all(root, node => node.getAttribute("data-hghub-admin-field") === name)[0]; }
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

afterEach(() => vi.restoreAllMocks());

describe("HGhub 插件目录管理扩展", () => {
  it("展示扩展元数据并支持关键词、仓库、分级和状态筛选", async () => {
    const root = new Node("div"); (root as any).ownerDocument = { defaultView: { confirm: () => true } };
    const api = vi.fn(async (_path: string, options: any) => options.body.action === "list" ? { plugins: [
      { id: "instance-a", sourceId: "real-a.source", name: "Alpha", version: "2.0", enabled: true, grade: "normal", repositories: ["repo-a"], capabilities: ["search"], pending: true, digest: "a".repeat(64), duplicateIdSources: ["old-a"] },
      { id: "instance-b", sourceId: "real-b.source", name: "Beta", version: "1.0", enabled: false, grade: "normal", repositories: ["repo-b"], capabilities: ["browse"] },
      { id: "hidden", name: "未分级", enabled: false, grade: "missing" },
    ] } : { ok: true });
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api }); await settle();
    expect(root.textContent).toContain("真实 ID real-a.source"); expect(root.textContent).toContain("重复 ID 来源 old-a"); expect(root.textContent).toContain("首次启用待验证"); expect(root.textContent).toContain("SHA-256");
    field(root, "search").value = "beta"; (root.children[0] as Node).fire("input", field(root, "search"));
    expect(root.textContent).toContain("Beta"); expect(root.textContent).not.toContain("Alpha");
    field(root, "search").value = ""; field(root, "repository").value = "repo-a"; (root.children[0] as Node).fire("input", field(root, "repository"));
    expect(root.textContent).toContain("Alpha"); expect(root.textContent).not.toContain("Beta");
    cleanup();
  });

  it("候选域名只带入草稿，保存时发送 permissions 且允许空入口域名", async () => {
    const root = new Node("div"); (root as any).ownerDocument = { defaultView: { confirm: () => true } }; const bodies: any[] = [];
    const api = vi.fn(async (_path: string, options: any) => { bodies.push(options.body); return options.body.action === "list" ? { plugins: [{ id: "p", name: "P", grade: "normal", revision: "r1", candidates: ["media.example.com"], mediaHosts: ["old.example.com"], enabled: false }] } : { ok: true }; });
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api }); await settle();
    (root.children[0] as Node).fire("click", action(root, "manage")[0]);
    const detail = all(root, node => node.getAttribute("data-hghub-admin-detail-id") === "p")[0]; expect(detail.hidden).toBe(false);
    const panel = root.children[0] as Node; panel.fire("click", action(root, "adopt-candidates")[0]);
    const media = all(root, node => node.getAttribute("data-hghub-permissions-field") === "media")[0]; expect(media.value).toBe("media.example.com");
    media.value = ""; panel.fire("click", action(root, "permissions")[0]); await settle();
    expect(bodies).toContainEqual({ action: "permissions", id: "p", revision: "r1", mediaHosts: [] });
    cleanup();
  });

  it("以紧凑表格展示版本和健康摘要，并把分片候选与入口候选分开", async () => {
    const root = new Node("div"); (root as any).ownerDocument = { defaultView: { confirm: () => true } };
    const api = vi.fn(async (_path: string, options: any) => options.body.action === "list" ? { plugins: [{ id: "p", name: "P", version: "3.1", enabled: true, grade: "normal", candidates: ["media.example.com"], segmentCandidates: ["cdn.example.com"] }] } : { ok: true });
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api }); await settle();
    expect(root.textContent).toContain("插件/版本"); expect(root.textContent).toContain("域名待核对数");
    expect(action(root, "adopt-candidates")).toHaveLength(1); expect(action(root, "adopt-segment-candidates")).toHaveLength(1);
    cleanup();
  });
});
