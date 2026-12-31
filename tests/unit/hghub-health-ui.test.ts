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
  it("把线路解析标为未实播，并逐项确认入口与分片候选后再保存", async () => {
    const confirm = vi.fn((_message: string) => true);
    const root = new Node("div"); (root as any).ownerDocument = { defaultView: { confirm } };
    const calls: any[] = [];
    const api = vi.fn(async (path: string, options: any) => {
      calls.push([path, options]);
      if (options.body.action === "list") return { plugins: [{
        id: "p", revision: "r1", name: "P", enabled: true, grade: "normal",
        mediaHosts: ["old-entry.example.com"], segmentHosts: [],
        candidates: ["media.example.com", "other.example.com"], segmentCandidates: ["cdn.example.com"],
      }] };
      if (path === "/api/admin/hghub/health") return {
        stage: "ready", code: "ok", elapsedMs: 321, items: 4, playlists: 2,
        steps: [{ stage: "home", ms: 30 }, { stage: "resolve", ms: 210 }], candidates: ["health.example.com"],
      };
      return { ok: true };
    });
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api }); await settle();
    const panel = root.children[0] as Node;
    expect(all(root, node => node.getAttribute("class") === "hghub-admin-plugin-card")).toHaveLength(1);
    panel.fire("click", action(root, "health")[0]); await settle();
    const health = calls.find(call => call[0] === "/api/admin/hghub/health");
    expect(health?.[1]).toMatchObject({ method: "POST", body: { id: "p", revision: "r1" } });
    expect(health?.[1].headers).toBeUndefined();
    expect(root.textContent).toContain("线路解析完成 · 未实播");
    expect(root.textContent).not.toMatch(/播放成功|已播放|播放通过/);

    panel.fire("click", action(root, "manage")[0]);
    const entryChecks = all(root, node => node.getAttribute("data-hghub-candidate-kind") === "entry");
    const segmentChecks = all(root, node => node.getAttribute("data-hghub-candidate-kind") === "segment");
    expect(entryChecks.map(node => node.getAttribute("data-hghub-candidate-host"))).toEqual([
      "media.example.com", "other.example.com", "health.example.com",
    ]);
    expect(segmentChecks.map(node => node.getAttribute("data-hghub-candidate-host"))).toEqual(["cdn.example.com"]);
    entryChecks[0].checked = true;
    segmentChecks[0].checked = true;
    panel.fire("change", entryChecks[0]);
    panel.fire("change", segmentChecks[0]);
    panel.fire("click", action(root, "merge-candidates")[0]);
    const media = all(root, node => node.getAttribute("data-hghub-permissions-field") === "media")[0];
    const segment = all(root, node => node.getAttribute("data-hghub-permissions-field") === "segment")[0];
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toContain("1 个入口、1 个分片");
    expect(confirm.mock.calls[0][0]).toContain("不会保存或授权");
    expect(media.value).toBe("old-entry.example.com\nmedia.example.com");
    expect(segment.value).toBe("cdn.example.com");

    panel.fire("click", action(root, "permissions")[0]); await settle();
    const permissionCall = calls.find(call => call[1].body.action === "permissions");
    expect(permissionCall?.[1].body).toEqual({
      action: "permissions", id: "p", revision: "r1",
      mediaHosts: ["old-entry.example.com", "media.example.com"], segmentHosts: ["cdn.example.com"],
    });
    expect(confirm).toHaveBeenCalledTimes(2);
    cleanup();
  });

  it("labels directory checks separately from line resolution and never claims playback", async () => {
    const root = new Node("div"); (root as any).ownerDocument = { defaultView: { confirm: () => true } };
    const api = vi.fn(async (_path: string, options: any) => options.body.action === "list"
      ? { plugins: [
        { id: "dir", revision: "r1", name: "Directory", enabled: true, grade: "normal" },
        { id: "parse", revision: "r1", name: "Parse", enabled: true, grade: "normal" },
      ] }
      : options.body.id === "dir"
        ? { stage: "detail", code: "ok", elapsedMs: 20, items: 3, playlists: 1, steps: [{ stage: "detail", ms: 20 }], candidates: [] }
        : { stage: "resolve", code: "ok", elapsedMs: 30, items: 1, playlists: 1, steps: [{ stage: "resolve", ms: 30 }], candidates: [] });
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api }); await settle();
    const panel = root.children[0] as Node;
    panel.fire("click", action(root, "health-all")[0]); await settle();
    expect(root.textContent).toContain("目录检测完成 · 未实播");
    expect(root.textContent).toContain("线路解析完成 · 未实播");
    expect(root.textContent).not.toMatch(/播放成功|已播放|播放通过/);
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

  it("失败卡片显示一句具体处理建议，保留未实播、阶段与现有标签", async () => {
    const root = new Node("div"); (root as any).ownerDocument = { defaultView: { confirm: () => true } };
    let response: Promise<unknown> | null = null;
    let release!: (value: unknown) => void;
    const api = vi.fn(async (path: string, options: any) => {
      if (options.body.action === "list") return { plugins: [{ id: "p", revision: "r1", name: "P", enabled: true, grade: "normal", mediaHosts: ["media.example.com"] }] };
      if (path === "/api/admin/hghub/health") return response;
      return { ok: true };
    });
    const advice = () => all(root, node => node.getAttribute("data-hghub-health-advice") === "1");
    const card = () => all(root, node => node.getAttribute("class") === "hghub-admin-plugin-card")[0];
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api }); await settle();
    expect(card().textContent).toContain("未检测");
    expect(advice()).toHaveLength(0);

    response = new Promise(resolve => { release = resolve; });
    (root.children[0] as Node).fire("click", action(root, "health")[0]); await settle();
    expect(card().textContent).toContain("检测中 · 未实播");
    expect(advice()).toHaveLength(0);

    release({ stage: "home", code: "timeout", elapsedMs: 9, items: 0, playlists: 0, steps: [], candidates: [] });
    await settle();
    expect(card().textContent).toContain("目录检测 · 超时 · 未实播");
    expect(card().textContent).toContain("首页");
    expect(all(card(), node => node.getAttribute("data-health-code") === "timeout")).toHaveLength(1);
    expect(advice()).toHaveLength(1);
    expect(advice()[0].textContent).toContain("稍后重试");

    response = Promise.resolve({ stage: "detail", code: "host_not_allowed", elapsedMs: 5, items: 0, playlists: 0, steps: [], candidates: [] });
    (root.children[0] as Node).fire("click", action(root, "health")[0]); await settle();
    expect(card().textContent).toContain("目录检测 · 主机未允许 · 未实播");
    expect(advice()).toHaveLength(1);
    expect(advice()[0].textContent).toContain("核对");
    expect(advice()[0].textContent).toContain("现有精确域名权限");
    expect(advice()[0].textContent).not.toMatch(/直接放行|允许主机|补充|补全|添加/);

    response = Promise.resolve({ stage: "ready", code: "ok", elapsedMs: 12, items: 1, playlists: 1, steps: [{ stage: "resolve", ms: 12 }], candidates: [] });
    (root.children[0] as Node).fire("click", action(root, "health")[0]); await settle();
    expect(card().textContent).toContain("线路解析完成 · 未实播");
    expect(advice()).toHaveLength(0);
    cleanup();
  });

  it("请求失败按实际接口错误码给出建议，不误报首页或来源失败，未知不透出原文或原code", async () => {
    const root = new Node("div"); (root as any).ownerDocument = { defaultView: { confirm: () => true } };
    let rejection: any = null;
    const api = vi.fn(async (path: string, options: any) => {
      if (options.body.action === "list") return { plugins: [{ id: "p", revision: "r1", name: "P", enabled: true, grade: "normal", mediaHosts: ["media.example.com"] }] };
      if (path === "/api/admin/hghub/health") throw rejection;
      return { ok: true };
    });
    const advice = () => all(root, node => node.getAttribute("data-hghub-health-advice") === "1");
    const card = () => all(root, node => node.getAttribute("class") === "hghub-admin-plugin-card")[0];
    const cleanup = mountHgHubAdmin(root, { h, apiRequest: api }); await settle();
    const panel = root.children[0] as Node;

    for (const [code, expected] of [["network_error", "网络"], ["hghub_health_unavailable", "不可用"], ["hghub_health_invalid_response", "异常"]] as const) {
      rejection = Object.assign(new Error("RAW_UPSTREAM_MESSAGE"), { status: code === "network_error" ? 0 : 502, code });
      panel.fire("click", action(root, "health")[0]); await settle();
      expect(card().textContent).toContain("检测请求失败 · 未实播");
      expect(card().textContent).not.toContain("首页");
      expect(card().textContent).not.toContain("来源失败");
      expect(card().textContent).not.toContain("RAW_UPSTREAM_MESSAGE");
      expect(all(card(), node => node.getAttribute("data-health-code") === "request_failed")).toHaveLength(1);
      expect(advice()).toHaveLength(1);
      expect(advice()[0].textContent).toContain(expected);
    }

    rejection = Object.assign(new Error("RAW_SECRET_MESSAGE"), { status: 500, code: "raw_unknown_code_123" });
    panel.fire("click", action(root, "health")[0]); await settle();
    expect(advice()).toHaveLength(1);
    expect(advice()[0].textContent).toContain("稍后重试");
    expect(root.textContent).not.toContain("raw_unknown_code_123");
    expect(root.textContent).not.toContain("RAW_SECRET_MESSAGE");
    const attrs = all(root, () => true).flatMap(node => [...node.attrs.values()]).join(" ");
    expect(attrs).not.toContain("raw_unknown_code_123");
    expect(attrs).not.toContain("RAW_SECRET_MESSAGE");

    rejection = Object.assign(new Error("raw-nohome-message"), { status: 502, code: "no_home" });
    panel.fire("click", action(root, "health")[0]); await settle();
    expect(card().textContent).toContain("检测请求失败 · 未实播");
    expect(card().textContent).not.toContain("无首页");
    expect(card().textContent).not.toContain("来源失败");
    expect(card().textContent).not.toContain("raw-nohome-message");
    expect(advice()).toHaveLength(1);
    expect(advice()[0].textContent).toContain("稍后重试");
    expect(all(card(), node => node.getAttribute("data-health-code") === "request_failed")).toHaveLength(1);
    cleanup();
  });
});

it("syncs candidates only while the ordinary plugin list is visible and idle", async () => {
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

it("preserves a same-revision draft but clears draft and candidate checks after revision changes", async () => {
  vi.useFakeTimers();
  const root = new Node("div");
  const doc = {defaultView:{},visibilityState:"visible"};
  (root as any).ownerDocument = doc;
  let listCalls = 0;
  let releasePoll!: (value: unknown) => void;
  let releaseRevisionPoll!: (value: unknown) => void;
  const pollResponse = new Promise(resolve => { releasePoll = resolve; });
  const revisionPollResponse = new Promise(resolve => { releaseRevisionPoll = resolve; });
  const plugin = (revision: string, mediaHosts: string[], candidates: string[]) => ({
    id: "p", name: "Test", grade: "normal", enabled: true, revision,
    mediaHosts, segmentHosts: [], candidates,
  });
  const api = vi.fn(async (_path: string, options: any) => {
    if (options.body.action !== "list") return { ok: true };
    listCalls++;
    if (listCalls === 1) return { plugins: [plugin("r1", ["old.example.org"], ["old-candidate.example.org"])] };
    if (listCalls === 2) return pollResponse;
    if (listCalls === 3) return revisionPollResponse;
    return { plugins: [plugin("r2", ["fresh.example.org"], ["fresh-candidate.example.org"])] };
  });
  const cleanup = mountHgHubAdmin(root, { h, apiRequest: api });
  try {
    await settle();
    await vi.advanceTimersByTimeAsync(60000);
    await settle();
    expect(listCalls).toBe(2);

    const panel = root.children[0] as Node;
    panel.fire("click", action(root, "manage")[0]);
    const media = all(root, node => node.getAttribute("data-hghub-permissions-field") === "media")[0];
    const oldCandidate = all(root, node => node.getAttribute("data-hghub-candidate-kind") === "entry")[0];
    oldCandidate.checked = true;
    panel.fire("change", oldCandidate);
    media.value = "manual.example.org";
    panel.fire("input", media);

    releasePoll({ plugins: [plugin("r1", ["poll.example.org"], ["poll-candidate.example.org"])] });
    await settle();
    expect(media.value).toBe("manual.example.org");
    expect(oldCandidate.checked).toBe(true);

    panel.fire("click", action(root, "manage")[0]);
    await settle();
    await vi.advanceTimersByTimeAsync(60000);
    await settle();
    expect(listCalls).toBe(3);
    panel.fire("click", action(root, "manage")[0]);
    const revisionMedia = all(root, node => node.getAttribute("data-hghub-permissions-field") === "media")[0];
    expect(revisionMedia.value).toBe("manual.example.org");

    releaseRevisionPoll({ plugins: [plugin("r2", ["fresh.example.org"], ["fresh-candidate.example.org"])] });
    await settle();
    panel.fire("click", action(root, "manage")[0]);
    const refreshedMedia = all(root, node => node.getAttribute("data-hghub-permissions-field") === "media")[0];
    expect(refreshedMedia.value).toBe("fresh.example.org");
    expect(all(root, node => node.getAttribute("data-hghub-candidate-host") === "old-candidate.example.org")).toHaveLength(0);
    const freshCandidate = all(root, node => node.getAttribute("data-hghub-candidate-kind") === "entry")[0];
    expect(freshCandidate.getAttribute("data-hghub-candidate-host")).toBe("fresh-candidate.example.org");
    expect(freshCandidate.checked).toBe(false);
  } finally {cleanup(); vi.useRealTimers();}
});
