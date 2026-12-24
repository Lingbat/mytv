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
async function settle() { for (let i = 0; i < 10; i++) await Promise.resolve(); }

afterEach(() => vi.restoreAllMocks());

describe("HGhub 健康检测管理", () => {
  it("对单个已启用来源发送 Bridge 健康协议，并过滤完整 URL 候选", async () => {
    const root = new Node("div"); (root as any).ownerDocument = { defaultView: { confirm: () => true } };
    const calls: any[] = [];
    const api = vi.fn(async (path: string, options: any) => {
      calls.push([path, options]);
      if (options.body.action === "list") return { plugins: [{ id: "p", revision: "r1", name: "P", enabled: true, grade: "normal" }] };
      return { stage: "ready", code: "ok", elapsedMs: 321, items: 4, playlists: 2, steps: [{ stage: "home", ms: 30 }], candidates: ["media.example.com", "https://private.example/secret", "cdn.example.com/path"] };
    });
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api }); await settle();
    (root.children[0] as Node).fire("click", action(root, "health")[0]); await settle();
    const health = calls.find(call => call[0] === "/api/admin/hghub/health");
    expect(health?.[1]).toMatchObject({ method: "POST", body: { id: "p", revision: "r1" } });
    expect(health?.[1].headers).toBeUndefined();
    expect(root.textContent).toContain("已解析，未验证播放");
    (root.children[0] as Node).fire("click", action(root, "adopt-candidates")[0]);
    const media = all(root, node => node.getAttribute("data-hghub-permissions-field") === "media")[0];
    expect(media.value).toBe("media.example.com");
    cleanup();
  });

  it("批量检测只遍历筛选范围内已启用来源", async () => {
    const root = new Node("div"); (root as any).ownerDocument = { defaultView: { confirm: () => true } };
    const calls: any[] = [];
    const api = vi.fn(async (path: string, options: any) => { calls.push([path, options]); return options.body.action === "list" ? { plugins: [{ id: "on", enabled: true, grade: "normal" }, { id: "also-on", enabled: true, grade: "normal" }, { id: "off", enabled: false, grade: "normal" }] } : { stage: "home", code: "timeout", elapsedMs: 9, items: 0, playlists: 0, steps: [], candidates: [] }; });
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api }); await settle();
    (root.children[0] as Node).fire("click", action(root, "health-all")[0]); await settle();
    const healthCalls = calls.filter(call => call[0] === "/api/admin/hghub/health");
    expect(healthCalls.map(call => call[1].body.id)).toEqual(["on", "also-on"]);
    cleanup();
  });
});

it("syncs candidates only while the ordinary table is visible and idle", async () => {
  vi.useFakeTimers();
  const root = new Node("div");
  const doc = {defaultView:{},visibilityState:"visible"};
  (root as any).ownerDocument = doc;
  const api = vi.fn(async () => ({plugins:[{id:"p",name:"Test",grade:"normal",enabled:true,revision:"r1",mediaHosts:["m.example.org"]}]}));
  const cleanup = mountHgHubAdmin(root, {h,apiRequest:api});
  try {
    await settle(); expect(api).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60000); expect(api).toHaveBeenCalledTimes(2);
    doc.visibilityState="hidden";
    await vi.advanceTimersByTimeAsync(60000); expect(api).toHaveBeenCalledTimes(2);
    doc.visibilityState="visible";
    (root.children[0] as Node).fire("click",action(root,"manage")[0]);
    await vi.advanceTimersByTimeAsync(60000); expect(api).toHaveBeenCalledTimes(2);
    expect(action(root,"disable")).toHaveLength(1); expect(action(root,"remove")).toHaveLength(1);
  } finally {cleanup(); vi.useRealTimers();}
});
