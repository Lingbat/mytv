import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountHgHubAdmin }: any = await import(pathToFileURL(resolve("public/assets/hghub-admin.js")).href);

class Node extends EventTarget {
  tagName: string; children: Array<Node | string> = []; attrs = new Map<string, string>(); dataset: Record<string, string> = {}; hidden = false; disabled = false; checked = false; value = ""; files: any[] = []; parent: Node | null = null; private text = "";
  constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
  setAttribute(k: string, v: unknown) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  append(...items: unknown[]) { for (const item of items.flat(Infinity)) if (item != null && item !== false) { const child = item instanceof Node ? item : String(item); if (child instanceof Node) child.parent = this; this.children.push(child); } }
  replaceChildren(...items: unknown[]) { this.children = []; this.text = ""; this.append(...items); }
  contains(target: unknown): boolean { return target === this || this.children.some(child => child instanceof Node && child.contains(target)); }
  closest(selector: string): Node | null { let node: Node | null = this; while (node) { if (selector === "[data-hghub-admin-action]" && node.attrs.has("data-hghub-admin-action")) return node; node = node.parent; } return null; }
  get textContent() { return this.children.length ? this.children.map(child => child instanceof Node ? child.textContent : child).join("") : this.text; }
  set textContent(value: unknown) { this.children = []; this.text = String(value ?? ""); }
  fire(type: string, target: Node = this) { const event = new Event(type, { bubbles: true }); Object.defineProperty(event, "target", { value: target }); this.dispatchEvent(event); }
}
function h(tag: string, attrs?: Record<string, any> | null, ...kids: unknown[]) { const node = new Node(tag); for (const [key, value] of Object.entries(attrs || {})) { if (key === "hidden") node.hidden = Boolean(value); else if (key === "disabled") node.disabled = Boolean(value); else if (key === "checked") node.checked = Boolean(value); else if (key === "value") node.value = String(value); else if (key === "dataset") node.dataset = value; else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value); } node.append(...kids); return node; }
function all(root: Node, predicate: (node: Node) => boolean) { const result: Node[] = []; const walk = (node: Node) => { if (predicate(node)) result.push(node); for (const child of node.children) if (child instanceof Node) walk(child); }; walk(root); return result; }
function action(root: Node, name: string) { return all(root, node => node.getAttribute("data-hghub-admin-action") === name); }
function field(root: Node, name: string) { return all(root, node => node.getAttribute("data-hghub-admin-field") === name)[0]; }
async function settle() { for (let i = 0; i < 6; i++) await Promise.resolve(); }

afterEach(() => vi.restoreAllMocks());

describe("HGhub 管理页", () => {
  it("uses one combined plugin card and expands technical details on demand", async () => {
    const root = new Node("div"); (root as any).ownerDocument = { defaultView: { confirm: () => true } };
    const api = vi.fn(async (_path: string, options: any) => options.body.action === "list" ? {
      plugins: [
        { id: "p", name: "Plugin", version: "2.0", enabled: true, grade: "normal", revision: "r1", methods: ["catalog.list", "search.search"], capabilities: [], repositories: ["https://repo.example/index.json"], mediaHosts: ["media.example.com"], segmentHosts: ["chunk.example.com"], duplicateIdSources: ["repo-two"], digest: "a".repeat(64), canRollback: true },
        { id: "q", name: "Other", version: "1.0", enabled: false, grade: "normal", revision: "r2", methods: [], mediaHosts: [], canRollback: false },
      ],
    } : { ok: true });
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api }); await settle();

    expect(all(root, node => node.getAttribute("class") === "hghub-admin-plugin-card")).toHaveLength(2);
    expect(all(root, node => node.tagName === "TABLE")).toHaveLength(0);
    const panel = root.children[0] as Node;
    const manage = action(root, "manage").find(node => node.getAttribute("data-id") === "p")!;
    panel.fire("click", manage);
    const details = all(root, node => node.getAttribute("data-hghub-admin-detail-id") === "p")[0];
    expect(details.hidden).toBe(false);
    expect(details.textContent).toContain("仓库：https://repo.example/index.json");
    expect(details.textContent).toContain("重复 ID 来源：repo-two");
    expect(details.textContent).toContain("摘要：" + "a".repeat(64));
    cleanup();
  });

  it("uses stacked plugin cards on narrow screens without a wide table", () => {
    const styles = readFileSync("public/assets/hghub-admin.css", "utf8");
    expect(styles).toContain(".hghub-admin-plugin-card");
    expect(styles).toMatch(/@media \(max-width:\s*700px\)[\s\S]*\.hghub-admin-plugin-row\{grid-template-columns:minmax\(0,1fr\)/);
    expect(styles).not.toContain(".hghub-admin-table");
  });

  it("统一使用 POST JSON，支持预览、人工审核安装和精确媒体域名", async () => {
    const root = new Node("div"); (root as any).ownerDocument = { defaultView: { confirm: () => true } }; const calls: any[] = [];
    const api = vi.fn(async (path: string, options: any) => { calls.push([path, options]); if (options.body.action === "list") return { plugins: [] }; if (options.body.action === "preview") return { id: "demo", name: "Demo", version: "1.0.0", mature: false, sha256: "sha" }; return { ok: true }; });
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api }); await settle();
    expect(calls[0][0]).toBe("/api/admin/hghub"); expect(calls[0][1].method).toBe("POST"); expect(calls[0][1].body).toEqual({ action: "list" });
    const panel = root.children[0] as Node; const file = field(root, "file")!; file.files = [{ name: "demo.js", text: async () => "export default {}" }]; panel.fire("change", file); panel.fire("click", action(root, "preview")[0]); await settle();
    expect(calls.at(-1)[1].body).toEqual({ action: "preview", code: "export default {}" });
    field(root, "review").checked = true; field(root, "media-hosts").value = "media.example.com\ncdn.example.com"; panel.fire("input", field(root, "media-hosts"));
    expect(action(root, "install")[0].disabled).toBe(false);
    panel.fire("click", action(root, "install")[0]); await settle();
    expect(calls.at(-2)[1].body).toMatchObject({ action: "install", id: "demo", code: "export default {}", sha256: "sha", rating: "normal", mediaHosts: ["media.example.com", "cdn.example.com"], revision: "" });
    cleanup(); expect(root.children).toHaveLength(0);
  });
  it("私密目录主动切换并为每个操作增加 space，切回时销毁私密草稿", async () => {
    const root = new Node("div"); (root as any).ownerDocument = { defaultView: { confirm: () => true } }; const bodies: any[] = [];
    const api = vi.fn(async (path: string, options: any) => {
      bodies.push([path, options.body]);
      if (path === "/api/privacy") return { unlocked: true, pinSet: true, expiresAt: Date.now() + 60000 };
      return { plugins: [{ id: "p", name: "P", version: "1", enabled: true, private: true, revision: "r1", methods: [], mediaHosts: [], canRollback: true }] };
    });
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api }); await settle();
    const panel = root.children[0] as Node; panel.fire("click", action(root, "private")[0]); await settle();
    expect(bodies.at(-1)).toEqual(["/api/admin/hghub", { action: "list" }]);
    expect(field(root, "pin").parent?.hidden).toBe(false);
    field(root, "pin").value = "123456"; panel.fire("click", action(root, "unlock")[0]); await settle();
    expect(bodies.at(-1)).toEqual(["/api/admin/hghub", { action: "list", space: "private" }]);
    expect(field(root, "rating").value).toBe("adult"); expect(field(root, "rating").disabled).toBe(true);
    panel.fire("click", action(root, "normal")[0]); await settle();
    expect(bodies).toContainEqual(["/api/privacy", { action: "lock" }]);
    expect(bodies.at(-1)).toEqual(["/api/admin/hghub", { action: "list" }]); cleanup();
  });
});
