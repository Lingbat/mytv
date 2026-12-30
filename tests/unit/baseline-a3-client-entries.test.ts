/**
 * A3 基线反例：L0 现状基线 / strict-direct 迁移后应改为直连或拒绝。
 *
 * 固定各浏览器入口的当前网络形态：
 * - HGhub 面板 direct 模式把来源 HTTPS 地址直接交给 <video>（终端直连），拒绝 /p/。
 * - playback-baseline / player / audio-session 自身不发起网络请求；
 *   audio-session 的媒体地址来自 app.js resolveStream（POST /api/play）。
 * - 主文档 CSP（public/_headers）当前仅允许同源 connect-src / media-src。
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountHgHubPanel }: any = await import(pathToFileURL(resolve("public/assets/hghub-panel.js")).href);
const playbackBaselineSource = readFileSync(resolve(process.cwd(), "public/assets/playback-baseline.js"), "utf8");
const playerSource = readFileSync(resolve(process.cwd(), "public/assets/player.js"), "utf8");
const audioSessionSource = readFileSync(resolve(process.cwd(), "public/assets/audio-session.js"), "utf8");
const appSource = readFileSync(resolve(process.cwd(), "public/assets/app.js"), "utf8");
const remoteSource = readFileSync(resolve(process.cwd(), "public/assets/remote.js"), "utf8");
const vodSource = readFileSync(resolve(process.cwd(), "public/assets/vod.js"), "utf8");
const vodRecoverySource = readFileSync(resolve(process.cwd(), "public/assets/vod-recovery.js"), "utf8");
const headersSource = readFileSync(resolve(process.cwd(), "public/_headers"), "utf8");
const indexHtml = readFileSync(resolve(process.cwd(), "public/index.html"), "utf8");

class Node extends EventTarget {
  tagName: string; children: Array<Node | string> = []; attrs = new Map<string, string>(); hidden = false; open = false; value = ""; text = ""; parent: Node | null = null; currentTime = 0; error: { code: number } | null = null; src = '';
  constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
  setAttribute(k: string, v: unknown) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  append(...items: unknown[]) { for (const item of items.flat(Infinity)) if (item != null && item !== false) { const n = item instanceof Node ? item : String(item); if (n instanceof Node) n.parent = this; this.children.push(n); } }
  replaceChildren(...items: unknown[]) { this.children = []; this.text = ""; this.append(...items); }
  get textContent() { return this.children.length ? this.children.map(x => typeof x === "string" ? x : x.textContent).join("") : this.text; }
  set textContent(v: unknown) { this.children = []; this.text = String(v ?? ""); }
  contains(n: unknown): boolean { return n === this || this.children.some(x => x instanceof Node && x.contains(n)); }
  closest(selector: string): Node | null { let n: Node | null = this; while (n) { if (selector === "[data-hghub-action]" && n.attrs.has("data-hghub-action")) return n; n = n.parent; } return null; }
  querySelector(selector: string): Node | null { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector: string): Node[] { const out: Node[] = []; const walk = (n: Node) => { for (const x of n.children) if (x instanceof Node) { if (selector === "video" && x.tagName === "VIDEO") out.push(x); walk(x); } }; walk(this); return out; }
  fire(type: string, target: Node = this) { const e = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(e, "target", { value: target }); this.dispatchEvent(e); }
  pause() {} load() {} play() { return Promise.resolve(); } canPlayType() { return "probably"; }
}
function h(tag: string, attrs?: Record<string, any> | null, ...kids: unknown[]) { const n = new Node(tag); for (const [k, v] of Object.entries(attrs || {})) { if (k === "hidden") n.hidden = Boolean(v); else if (k === "open") n.open = Boolean(v); else if (k === "value") n.value = String(v); else if (v !== false && v != null) n.setAttribute(k, v === true ? "" : v); } n.append(...kids); return n; }
function byAction(root: Node, action: string): Node[] { const found: Node[] = []; const walk = (n: Node) => { if (n.attrs.get("data-hghub-action") === action) found.push(n); for (const x of n.children) if (x instanceof Node) walk(x); }; walk(root); return found; }
async function settle() { for (let i = 0; i < 5; i++) await Promise.resolve(); }

afterEach(() => vi.unstubAllGlobals());

describe("L0 现状基线 / strict-direct 迁移后应改为直连或拒绝：HGhub direct 播放面板", () => {
  it("resolve 返回 mode:direct 的来源 HTTPS 地址时直接交给 <video>.src，不请求同源 /p/", async () => {
    const root = new Node("div");
    const api = vi.fn(async (path: string) => {
      if (path.endsWith("providers")) return { providers: [{ id: "direct.one", name: "来源甲" }] };
      if (path.endsWith("categories")) return { items: [{ id: "category_handle_123456", title: "电影" }] };
      if (path.endsWith("home")) return { items: [{ id: "media_handle_123456", title: "示例影片" }] };
      if (path.endsWith("detail")) return { id: "media_handle_123456", title: "示例影片", playlists: [{ id: "playlist_handle_123456", label: "正片", episodes: [{ id: "episode_handle_123456", label: "" }] }] };
      return { mode: "direct", format: "progressive", url: "https://media.example/video.mp4" };
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api });
    try {
      await settle();
      const panel = root.children[0] as Node; panel.open = true; panel.fire("toggle", panel); await settle();
      panel.fire("click", byAction(root, "detail")[0]); await settle();
      panel.fire("click", byAction(root, "episode")[0]); await settle();
      const video = root.querySelector("video")!;
      expect(video.src).toBe("https://media.example/video.mp4");
      expect(String(video.src).includes("/p/")).toBe(false);
    } finally { cleanup(); await settle(); }
  });

  it("拒绝把同源 /p/ 交给 direct 播放器：仅支持 HTTPS 直连地址", async () => {
    const root = new Node("div");
    const api = vi.fn(async (path: string) => {
      if (path.endsWith("providers")) return { providers: [{ id: "direct.one", name: "来源甲" }] };
      if (path.endsWith("categories")) return { items: [{ id: "category_handle_123456", title: "电影" }] };
      if (path.endsWith("home")) return { items: [{ id: "media_handle_123456", title: "示例影片" }] };
      if (path.endsWith("detail")) return { id: "media_handle_123456", title: "示例影片", playlists: [{ id: "playlist_handle_123456", label: "正片", episodes: [{ id: "episode_handle_123456", label: "" }] }] };
      return { mode: "direct", format: "progressive", url: "/p/fixture-token" };
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api });
    try {
      await settle();
      const panel = root.children[0] as Node; panel.open = true; panel.fire("toggle", panel); await settle();
      panel.fire("click", byAction(root, "detail")[0]); await settle();
      panel.fire("click", byAction(root, "episode")[0]); await settle();
      expect(root.textContent).toContain("仅支持 HTTPS 直连地址");
      expect(root.querySelector("video")).toBeNull();
    } finally { cleanup(); await settle(); }
  });
});

describe("L0 现状基线 / strict-direct 迁移后应改为直连或拒绝：无网络与控制面入口", () => {
  it("playback-baseline.js 与 player.js 自身不发起网络请求", () => {
    for (const source of [playbackBaselineSource, playerSource]) {
      expect(source).not.toMatch(/\bfetch\s*\(/);
      expect(source).not.toMatch(/XMLHttpRequest/);
      expect(source).not.toMatch(/\/api\//);
      expect(source).not.toMatch(/\/p\//);
    }
  });

  it("audio-session.js 自身不发请求；媒体地址来自 app.js resolveStream 的 POST /api/play", () => {
    expect(audioSessionSource).not.toMatch(/\bfetch\s*\(/);
    expect(audioSessionSource).not.toMatch(/\/api\//);
    // app.js 的 resolveStream 是 audio-session 的唯一媒体来源接线（A1 行）。
    expect(appSource).toMatch(/resolveStream:\s*\(item[^)]*\)\s*=>\s*apiRequest\('\/api\/play'/);
    expect(appSource).toMatch(/releaseLease:\s*\(leaseId[^)]*\)\s*=>\s*apiRequest\('\/api\/play\/stop'/);
    expect(appSource).toMatch(/renewLease:\s*leaseId\s*=>\s*apiRequest\('\/api\/play\/renew'/);
  });

  it("remote.js 只请求控制面 /api/，不包含媒体请求或 /p/", () => {
    expect(remoteSource).toContain("api('/api/remote'");
    expect(remoteSource).not.toMatch(/\bfetch\s*\(/);
    expect(remoteSource).not.toMatch(/\.src\s*=/);
    expect(remoteSource).not.toContain("/p/");
  });

  it("vod.js 固定私密播放 grant 必须是 /p/（P5 行证据），vod-recovery 探测使用 strict 预取（P6 行证据）", () => {
    expect(vodSource).toContain("if (!url.startsWith('/p/'))");
    expect(vodRecoverySource).toContain("prefetchNextEpisode");
    expect(vodRecoverySource).toMatch(/strict:\s*true/);
  });

  it("主文档 CSP 连接与媒体均为同源；index.html 经同源加载 hls.js 且无内联脚本", () => {
    expect(headersSource).toMatch(/connect-src 'self'/);
    expect(headersSource).toMatch(/media-src 'self' blob:/);
    expect(indexHtml).toContain('src="/assets/vendor/hls.min.js"');
    expect(indexHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
  });
});
