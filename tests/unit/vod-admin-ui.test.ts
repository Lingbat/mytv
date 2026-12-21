import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { fillVodCandidate, mountVodSources, mountSourceInspector } = await import(
  pathToFileURL(resolve("public/assets/source-inspector.js")).href
);

class FakeNode extends EventTarget {
  tagName: string;
  children: Array<FakeNode | string> = [];
  attributes = new Map<string, string>();
  className = "";
  dataset: Record<string, string> = {};
  hidden = false;
  disabled = false;
  inert = false;
  value = "";
  focused = false;
  scrolled = false;
  private text = "";

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }

  setAttribute(name: string, value: unknown) {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  append(...items: unknown[]) {
    for (const item of items) {
      if (item === null || item === undefined || item === false) continue;
      if (Array.isArray(item)) this.append(...item);
      else this.children.push(typeof item === "object" ? item as FakeNode : String(item));
    }
  }

  replaceChildren(...items: unknown[]) {
    this.children = [];
    this.text = "";
    this.append(...items);
  }

  focus() {
    this.focused = true;
  }

  scrollIntoView() {
    this.scrolled = true;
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
    else if (key === "dataset") node.dataset = value as Record<string, string>;
    else if (key === "value") {
      node.value = String(value);
      node.setAttribute("value", value);
    } else if (key === "disabled") {
      node.disabled = Boolean(value);
      node.setAttribute("disabled", "");
    } else if (key === "hidden") {
      node.hidden = Boolean(value);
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
    for (const child of node.children) if (typeof child !== "string") walk(child);
  };
  walk(root);
  return matches;
}

function buttonByText(root: FakeNode, text: string): FakeNode | undefined {
  return findAll(root, node => node.tagName === "BUTTON" && node.textContent === text)[0];
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
}

function createVodUi(apiRequest: ReturnType<typeof vi.fn>) {
  const nodes: Record<string, FakeNode> = {
    "vod-source-form": new FakeNode("form"),
    "vod-source-name": new FakeNode("input"),
    "vod-source-url": new FakeNode("input"),
    "vod-source-media-host": new FakeNode("input"),
    "vod-source-keyword": new FakeNode("input"),
    "vod-source-rating": new FakeNode("select"),
    "vod-source-check": new FakeNode("button"),
    "vod-source-save": new FakeNode("button"),
    "vod-source-error": new FakeNode("p"),
    "vod-source-check-result": new FakeNode("section"),
    "vod-source-list": new FakeNode("div"),
    "vod-source-refresh": new FakeNode("button"),
    "vod-source-feedback": new FakeNode("p"),
    "vod-source-hint": new FakeNode("span"),
  };
  nodes["vod-source-rating"].value = "unknown";
  nodes["vod-source-save"].disabled = true;
  nodes["vod-source-error"].hidden = true;
  nodes["vod-source-check-result"].hidden = true;
  nodes["vod-source-feedback"].hidden = true;
  const root = {
    isConnected: true,
    querySelector: (selector: string) => nodes[selector.replace(/^#/, "")] || null,
  };
  mountVodSources(root, { h: fakeH, apiRequest });
  return { root, nodes };
}

describe("动态点播源管理界面", () => {
  it("加载列表并以文本显示名称，受限分级显示需 PIN，旧模板可安全降级", async () => {
    const apiRequest = vi.fn(async (path: string, options?: { method?: string }) => {
      if (path === "/api/admin/vod-sources" && !options) {
        return {
          sources: [
            {
              id: "xa", name: '<img src=x onerror="alert(1)">', url: "https://a.example/api.php/provide/vod/",
              mediaHost: "cdn.a.example", rating: "general", enabled: false,
            },
            {
              id: "xb", name: "受限片库", url: "https://b.example/api.php/provide/vod/",
              mediaHost: "cdn.b.example", rating: "adult", enabled: false,
            },
          ],
        };
      }
      throw new Error("unexpected request " + path);
    });
    const ui = createVodUi(apiRequest);
    await settle();

    expect(apiRequest).toHaveBeenCalledWith("/api/admin/vod-sources");
    expect(ui.nodes["vod-source-list"].textContent).toContain('<img src=x onerror="alert(1)">');
    expect(ui.nodes["vod-source-list"].textContent).toContain("受限片库");
    expect(findAll(ui.nodes["vod-source-list"], node =>
      node.tagName === "IMG" || node.tagName === "SCRIPT")).toEqual([]);
    const enable = buttonByText(ui.nodes["vod-source-list"], "启用");
    expect(enable?.disabled).toBe(false);
    const pin = buttonByText(ui.nodes["vod-source-list"], "需 PIN");
    expect(pin?.disabled).toBe(true);
    expect(pin?.attributes.get("title")).toContain("PIN");

    for (const id of ["vod-source-name", "vod-source-url", "vod-source-media-host", "vod-source-keyword", "vod-source-rating"]) {
      expect(ui.nodes[id]).toBeTruthy();
    }
    expect(() => mountSourceInspector({ querySelector: () => null }, { apiRequest: vi.fn() }))
      .not.toThrow();
    expect(readFileSync("public/index.html", "utf8")).toContain('id="vod-admin-panel"');
    expect(readFileSync("public/assets/source-inspector.js", "utf8"))
      .not.toMatch(/innerHTML|insertAdjacentHTML/);
  });

  it("CMS 候选填入只带名称和接口，清空旧主机与关键词且不自动授权", async () => {
    const apiRequest = vi.fn(async (path: string, options?: { method?: string }) => {
      if (path === "/api/admin/vod-sources" && !options) return { sources: [] };
      throw new Error("unexpected request " + path);
    });
    const ui = createVodUi(apiRequest);
    await settle();
    ui.nodes["vod-source-name"].value = "旧内容";
    ui.nodes["vod-source-media-host"].value = "old.example";
    ui.nodes["vod-source-keyword"].value = "旧关键词";
    ui.nodes["vod-source-rating"].value = "general";

    expect(fillVodCandidate(ui.root, {
      name: "候选点播源",
      url: "https://cms.example/api.php/provide/vod/",
    })).toBe("");
    expect(ui.nodes["vod-source-name"].value).toBe("候选点播源");
    expect(ui.nodes["vod-source-url"].value).toBe("https://cms.example/api.php/provide/vod/");
    expect(ui.nodes["vod-source-media-host"].value).toBe("");
    expect(ui.nodes["vod-source-keyword"].value).toBe("");
    expect(ui.nodes["vod-source-rating"].value).toBe("unknown");
    expect(ui.nodes["vod-source-save"].disabled).toBe(true);
    expect(apiRequest).toHaveBeenCalledTimes(1);
  });

  it("建议主机必须手动采用并重新检测，保存后清空并刷新列表", async () => {
    const saved = {
      id: "xa", name: "备用点播源", url: "https://cms.example/api.php/provide/vod/",
      mediaHost: "cdn.example", rating: "unknown", enabled: false,
    };
    let stored: typeof saved[] = [];
    const checkBodies: Array<Record<string, unknown>> = [];
    const saveBodies: Array<Record<string, unknown>> = [];
    const apiRequest = vi.fn(async (path: string, options?: { method?: string; body?: Record<string, unknown> }) => {
      if (path === "/api/admin/vod-sources" && !options) return { sources: stored };
      if (path === "/api/admin/vod-sources/check") {
        checkBodies.push(options!.body!);
        if (!options!.body!.mediaHost) {
          return {
            suggestedHost: "cdn.example",
            steps: [
              { name: "MacCMS 搜索", ok: true, message: "ok" },
              { name: "影片详情", ok: true, message: "ok" },
              { name: "播放地址", ok: true, message: "ok" },
              { name: "HLS 清单", ok: false, message: "请确认建议媒体主机" },
              { name: "首分片", ok: false, message: "未执行" },
            ],
          };
        }
        return {
          steps: [
            { name: "MacCMS 搜索", ok: true, message: "ok" },
            { name: "影片详情", ok: true, message: "ok" },
            { name: "播放地址", ok: true, message: "ok" },
            { name: "HLS 清单", ok: true, message: "ok" },
            { name: "首分片", ok: true, message: "MPEG-TS" },
          ],
        };
      }
      if (path === "/api/admin/vod-sources" && options?.method === "POST") {
        saveBodies.push(options.body!);
        stored = [saved];
        return { source: saved };
      }
      throw new Error("unexpected request " + path);
    });
    const ui = createVodUi(apiRequest);
    await settle();

    const form = ui.nodes["vod-source-form"];
    ui.nodes["vod-source-name"].value = "  备用点播源  ";
    ui.nodes["vod-source-url"].value = "https://cms.example/api.php/provide/vod/";
    ui.nodes["vod-source-keyword"].value = "流浪地球";
    form.dispatchEvent(new Event("input"));
    ui.nodes["vod-source-check"].dispatchEvent(new Event("click"));
    await settle();

    expect(checkBodies[0]).toEqual({
      url: "https://cms.example/api.php/provide/vod/",
      keyword: "流浪地球",
    });
    expect(ui.nodes["vod-source-save"].disabled).toBe(true);
    const adopt = buttonByText(ui.nodes["vod-source-check-result"], "采用建议主机并重新检测");
    expect(adopt).toBeTruthy();
    adopt!.dispatchEvent(new Event("click"));
    await settle();

    expect(ui.nodes["vod-source-media-host"].value).toBe("cdn.example");
    expect(checkBodies[1]).toEqual({
      url: "https://cms.example/api.php/provide/vod/",
      keyword: "流浪地球",
      mediaHost: "cdn.example",
    });
    expect(ui.nodes["vod-source-save"].disabled).toBe(false);
    form.dispatchEvent(new Event("submit"));
    await settle();

    expect(saveBodies).toEqual([{
      name: "备用点播源",
      url: "https://cms.example/api.php/provide/vod/",
      mediaHost: "cdn.example",
      rating: "unknown",
    }]);
    expect(ui.nodes["vod-source-name"].value).toBe("");
    expect(ui.nodes["vod-source-media-host"].value).toBe("");
    expect(ui.nodes["vod-source-feedback"].textContent).toContain("默认停用");
    expect(ui.nodes["vod-source-list"].textContent).toContain("备用点播源");
  });

  it("忽略输入变更后才返回的旧检测结果，并允许重新检测", async () => {
    let reject!: (reason: Error) => void;
    const pending = new Promise((_, fail) => { reject = fail; });
    const apiRequest = vi.fn((path: string) => {
      if (path === "/api/admin/vod-sources") return Promise.resolve({ sources: [] });
      return pending;
    });
    const ui = createVodUi(apiRequest);
    await settle();

    ui.nodes["vod-source-url"].value = "https://cms.example/api.php/provide/vod/";
    ui.nodes["vod-source-keyword"].value = "测试";
    ui.nodes["vod-source-form"].dispatchEvent(new Event("input"));
    ui.nodes["vod-source-check"].dispatchEvent(new Event("click"));
    expect(ui.nodes["vod-source-check"].textContent).toBe("检测中…");

    ui.nodes["vod-source-keyword"].value = "新的关键词";
    ui.nodes["vod-source-form"].dispatchEvent(new Event("input"));
    reject(new Error("old response"));
    await pending.catch(() => undefined);
    await settle();

    expect(ui.nodes["vod-source-error"].hidden).toBe(true);
    expect(ui.nodes["vod-source-check-result"].hidden).toBe(true);
    expect(ui.nodes["vod-source-save"].disabled).toBe(true);
    expect(ui.nodes["vod-source-check"].disabled).toBe(false);
  });
});
