import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { inspectionInput, mountSourceInspector } = await import(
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
  scrollTop = 0;
  value = "";
  private text = "";

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }

  setAttribute(name: string, value: unknown) {
    this.attributes.set(name, String(value));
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

  get textContent(): string {
    if (this.children.length) {
      return this.children.map(child => typeof child === "string" ? child : child.textContent).join("");
    }
    return this.text;
  }

  set textContent(value: string) {
    this.children = [];
    this.text = String(value);
  }
}

function fakeH(tag: string, attrs?: Record<string, unknown> | null, ...children: unknown[]) {
  const node = new FakeNode(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = String(value);
    else if (key === "text") node.textContent = String(value);
    else if (key === "dataset") node.dataset = value as Record<string, string>;
    else if (key === "on") {
      for (const [event, handler] of Object.entries(value as Record<string, EventListener>)) {
        node.addEventListener(event, handler);
      }
    } else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, String(value));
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

function createInspector(
  apiRequest: ReturnType<typeof vi.fn>,
  fillLive = vi.fn(() => ""),
) {
  const fields: Record<string, FakeNode> = {
    form: new FakeNode("form"),
    input: new FakeNode("textarea"),
    submit: new FakeNode("button"),
    back: new FakeNode("button"),
    error: new FakeNode("p"),
    result: new FakeNode("div"),
    panel: new FakeNode("section"),
  };
  fields.result.hidden = true;
  fields.error.hidden = true;
  fields.back.hidden = true;
  const root = {
    isConnected: true,
    querySelector: (selector: string) => fields[selector.slice("#inspect-".length)] || null,
  };
  mountSourceInspector(root, { h: fakeH, apiRequest, fillLive });
  return {
    root,
    form: fields.form,
    input: fields.input,
    submit: fields.submit,
    back: fields.back,
    error: fields.error,
    result: fields.result,
    panel: fields.panel,
  };
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0));
}

describe("admin source inspector", () => {
  it("distinguishes a single remote address from pasted text and enforces limits", () => {
    const text = "新闻,#genre#\n早报,https://tv.example/news.m3u8";
    const url = "https://tv.example/dir/list.json";
    expect(inspectionInput("  " + url + "\n")).toEqual({ inputKind: "url", remoteUrl: url });
    expect(inspectionInput("http://tv.example/list.json")).toEqual({
      inputKind: "url", remoteUrl: "http://tv.example/list.json",
    });
    expect(inspectionInput("http://中文.example/config")).toEqual({
      inputKind: "url", remoteUrl: "http://中文.example/config",
    });
    expect(inspectionInput(text)).toEqual({ inputKind: "text", text });
    expect(() => inspectionInput("影".repeat(350000))).toThrow(/1 MiB/);
  });

  it("leaves older live-source templates usable without the new panel", () => {
    const apiRequest = vi.fn();
    expect(() => mountSourceInspector({ querySelector: () => null }, { apiRequest })).not.toThrow();
    expect(apiRequest).not.toHaveBeenCalled();
    const html = readFileSync("public/index.html", "utf8");
    expect(html).toMatch(/id="inspect-panel" hidden/);
    expect(html).toContain("GitHub blob / raw");
    expect(html).toContain("公开 HTTP/HTTPS 读取订阅配置");
    expect(html).toContain("固定订阅入口只读取配置、不执行插件脚本");
    expect(html).toContain("HTTP 媒体仍不支持");
    expect(html).toContain("HTTP 媒体、HTTP MacCMS 点播接口和插件仍不支持");
    expect(html).toContain("plugins/_index.json");
    expect(html).toContain("单个 HGhub JS");
    expect(html).toContain("不安装或保存插件");
    expect(readFileSync("public/assets/source-inspector.js", "utf8"))
      .toContain("HTTP 媒体、HTTP MacCMS 点播接口、插件和脚本仍不支持");
    expect(html).not.toContain("vod-source-form");
    expect(readFileSync("public/assets/app.js", "utf8")).toContain("import('./source-inspector.js')");
    expect(readFileSync("public/assets/source-inspector.js", "utf8")).not.toMatch(/innerHTML|insertAdjacentHTML/);
    expect(readFileSync("public/assets/source-inspector.js", "utf8")).not.toContain("fillVod");
  });

  it("ignores a late response after the administrator edits the input", async () => {
    const form = new EventTarget();
    const input = Object.assign(new EventTarget(), { value: "https://tv.example/list.json" });
    const result = { hidden: true, replaceChildren: vi.fn() };
    const error = { hidden: true, textContent: "" };
    const fields: Record<string, object> = {
      form, input, submit: {}, result, error, panel: {}, back: new EventTarget(),
    };
    const root = { isConnected: true, querySelector: (id: string) => fields[id.slice("#inspect-".length)] };
    let reject!: (reason: Error) => void;
    const pending = new Promise((_, fail) => { reject = fail; });
    const apiRequest = vi.fn(() => pending);
    mountSourceInspector(root, { apiRequest });
    form.dispatchEvent(new Event("submit"));
    expect(apiRequest).toHaveBeenCalledWith("/api/admin/sources/inspect", {
      method: "POST", body: { inputKind: "url", remoteUrl: input.value },
    });
    input.dispatchEvent(new Event("input"));
    reject(new Error("old request"));
    await pending.catch(() => undefined);
    expect(error.hidden).toBe(true);
    expect(result.hidden).toBe(true);
  });

  it("shows HGhub flags as text and opens a listed plugin only for read-only inspection", async () => {
    const indexPath = "https://raw.githubusercontent.com/example/hghub/main/plugins/_index.json";
    const pluginUrl = "https://raw.githubusercontent.com/example/hghub/main/plugins/porna91.js";
    const hostileName = '<img src=x onerror="alert(1)">';
    const apiRequest = vi.fn()
      .mockResolvedValueOnce({
        format: "hpp",
        name: "示例插件索引",
        entries: [
          {
            kind: "hpp", id: "porna91", name: hostileName, url: pluginUrl,
            reason: "插件版本 1.0.2，仅识别 HPP 插件声明，未执行插件",
            mature: true, enabled: false,
          },
          { kind: "hpp", id: "missing", name: "无地址条目", url: "", reason: "缺少直接地址" },
        ],
        warnings: ["已忽略 1 个重复地址"],
      })
      .mockResolvedValueOnce({
        format: "hpp",
        name: "91Porna",
        entries: [{
          kind: "hpp", id: "porna91", name: "91Porna", url: "",
          reason: "插件版本 1.0.2，仅识别 HPP 插件声明，未执行插件",
          mature: true, enabled: false,
        }],
        warnings: [],
      });
    const ui = createInspector(apiRequest);
    ui.input.value = indexPath;
    ui.form.dispatchEvent(new Event("submit"));
    await settle();

    expect(apiRequest).toHaveBeenNthCalledWith(1, "/api/admin/sources/inspect", {
      method: "POST", body: { inputKind: "url", remoteUrl: indexPath },
    });
    expect(ui.result.textContent).toContain("成人标记");
    expect(ui.result.textContent).toContain("仓库已停用");
    expect(ui.result.textContent).toContain("插件版本 1.0.2");
    expect(ui.result.textContent).toContain("只读预览：不执行插件脚本，不安装或保存");
    expect(findAll(ui.result, node => node.tagName === "STRONG").map(node => node.textContent))
      .toContain(hostileName);
    expect(findAll(ui.result, node => node.tagName === "IMG" || node.tagName === "SCRIPT")).toEqual([]);

    const pluginButtons = findAll(ui.result, node =>
      node.tagName === "BUTTON" && node.textContent === "查看插件");
    expect(pluginButtons).toHaveLength(1);
    pluginButtons[0].dispatchEvent(new Event("click"));
    await settle();

    expect(apiRequest).toHaveBeenNthCalledWith(2, "/api/admin/sources/inspect", {
      method: "POST", body: { inputKind: "url", remoteUrl: pluginUrl },
    });
    expect(ui.input.value).toBe(pluginUrl);
    expect(ui.result.textContent).toContain("91Porna");
    expect(findAll(ui.result, node =>
      node.tagName === "BUTTON" && node.textContent === "查看插件")).toHaveLength(0);
    expect(ui.back.hidden).toBe(false);

    ui.back.dispatchEvent(new Event("click"));
    expect(ui.input.value).toBe(indexPath);
    expect(ui.result.textContent).toContain("示例插件索引");
  });

  it("shows a fixed-entry badge for preset previews without creating script nodes", async () => {
    const hostilePresetName = '<img src=x onerror="alert(1)">';
    const apiRequest = vi.fn().mockResolvedValue({
      format: "tvbox",
      name: "固定入口预览",
      preset: {
        key: "xiaohezi-4k",
        group: "小盒子",
        name: hostilePresetName,
        parser: "tvbox",
        ignored: "<script>alert(2)</script>",
      },
      entries: [{
        kind: "cms",
        name: "固定入口点播",
        url: "https://cms.example/preset",
        reason: "固定入口只读解析，未执行脚本",
      }],
      warnings: [],
    });
    const ui = createInspector(apiRequest);
    ui.input.value = "https://presets.example/list.json";
    ui.form.dispatchEvent(new Event("submit"));
    await settle();

    expect(apiRequest).toHaveBeenCalledTimes(1);
    expect(ui.result.textContent).toContain("固定入口 · " + hostilePresetName);
    expect(ui.result.textContent).toContain("固定入口点播");
    expect(ui.result.textContent).toContain("只读预览：不执行插件脚本，不安装或保存");
    expect(ui.result.textContent).not.toContain("<script>alert(2)</script>");
    expect(findAll(ui.result, node =>
      node.tagName === "IMG" || node.tagName === "SCRIPT")).toEqual([]);
  });

  it("fills a live form with the converted Raw URL instead of a GitHub blob page", async () => {
    const blobUrl = "https://github.com/example/hghub/blob/main/live/list.m3u";
    const rawUrl = "https://raw.githubusercontent.com/example/hghub/main/live/list.m3u";
    const fillLive = vi.fn(() => "");
    const apiRequest = vi.fn().mockResolvedValue({
      format: "m3u", rawUrl, name: "M3U 直播列表", warnings: ["已将 GitHub 文件页面转换为 Raw 原文地址"],
      entries: [{ kind: "live", name: "M3U 直播列表", url: rawUrl, reason: "2 个频道，2 条线路，尚未验证播放" }],
    });
    const ui = createInspector(apiRequest, fillLive);
    ui.input.value = blobUrl;
    ui.form.dispatchEvent(new Event("submit"));
    await settle();

    const fillButton = findAll(ui.result, node =>
      node.tagName === "BUTTON" && node.textContent === "填入直播表单")[0];
    expect(fillButton).toBeTruthy();
    fillButton.dispatchEvent(new Event("click"));
    expect(fillLive).toHaveBeenCalledWith({ name: "M3U 直播列表", url: rawUrl, text: "" });
  });

  it("labels Type 4 / external-runner dependencies explicitly in the preview", async () => {
    const apiRequest = vi.fn().mockResolvedValue({
      format: "tvbox",
      name: "外部运行器依赖",
      entries: [{
        kind: "unsupported",
        name: "Type 4 站点",
        url: "",
        reason: "需要外部运行器：type: 4 声明为远程 Spider/站点类型；仅做静态识别",
      }],
      warnings: [],
    });
    const ui = createInspector(apiRequest);
    ui.input.value = JSON.stringify({ sites: [{ type: 4, api: "https://cms.example/provide/vod/" }] });
    ui.form.dispatchEvent(new Event("submit"));
    await settle();
    const chips = findAll(ui.result, node => node.className.split(/\s+/).includes("chip"));
    expect(chips.map(node => node.textContent)).toContain("需要外部运行器");
    expect(findAll(ui.result, node =>
      node.tagName === "BUTTON" && node.textContent === "填入点播表单")).toHaveLength(0);
  });

  it("does not add a self-loop button when a single GitHub plugin resolves to its raw URL", async () => {
    const blobUrl = "https://github.com/example/hghub/blob/main/plugins/porna91.js";
    const rawUrl = "https://raw.githubusercontent.com/example/hghub/main/plugins/porna91.js";
    const apiRequest = vi.fn().mockResolvedValue({
      format: "hpp",
      singlePlugin: true,
      name: "91Porna",
      entries: [{
        kind: "hpp", id: "porna91", name: "91Porna", url: rawUrl,
        reason: "插件版本 1.0.2，仅识别 HPP 插件声明，未执行插件",
        mature: true, enabled: false,
      }],
      warnings: [],
    });
    const ui = createInspector(apiRequest);
    ui.input.value = blobUrl;
    ui.form.dispatchEvent(new Event("submit"));
    await settle();

    expect(apiRequest).toHaveBeenCalledTimes(1);
    expect(ui.result.textContent).toContain("91Porna");
    expect(findAll(ui.result, node =>
      node.tagName === "BUTTON" && node.textContent === "查看插件")).toHaveLength(0);
    expect(ui.back.hidden).toBe(true);
  });
});

describe("TVBox JS Spider 与 Type 4 管理页能力提示", () => {
  it("展示 TVBox JS / Type 4 能力标签与阻塞原因，不提供填入或执行入口", async () => {
    const apiRequest = vi.fn().mockResolvedValue({
      format: "tvbox",
      name: "TVBox 能力样本",
      entries: [
        {
          kind: "unsupported",
          name: "JS 引用站",
          url: "",
          reason: "需要外部运行器：csp_ 是 Spider 入口标识，顶层 spider 指向 JavaScript 文件",
          capability: {
            runtime: "tvbox-js",
            label: "TVBox JS Spider",
            supported: false,
            host: "external",
            blocker: "当前 MyTV 的隔离代码宿主只支持 HPP 1 单文件插件，未提供 TVBox JS Spider 的 rule、req、pdfh 等宿主接口，不能直接运行该 Spider。",
          },
        },
        {
          kind: "unsupported",
          name: "Type 4 站点",
          url: "",
          reason: "需要外部运行器：type: 4 声明为远程 Spider/站点类型",
          capability: {
            runtime: "tvbox-type4",
            label: "TVBox Type 4",
            supported: false,
            host: "external",
            blocker: "当前 MyTV 宿主未实现 TVBox Type 4 远程 Spider 协议，也没有 TVBox JS Spider 宿主接口，不能运行该入口。",
          },
        },
      ],
      warnings: ["单个 TVBox JS Spider 仅展示静态能力与阻塞原因，主页面不会执行外部代码"],
    });
    const ui = createInspector(apiRequest);
    ui.input.value = JSON.stringify({ sites: [{ type: 4, api: "csp_SelfSample" }] });
    ui.form.dispatchEvent(new Event("submit"));
    await settle();

    expect(ui.result.textContent).toContain("TVBox JS Spider");
    expect(ui.result.textContent).toContain("TVBox Type 4");
    expect(ui.result.textContent).toContain("当前宿主不可运行");
    expect(ui.result.textContent).toContain("需要兼容的 JS 规则宿主");
    expect(ui.result.textContent).toContain("需适配 Type 4 协议");
    expect(ui.result.textContent).toContain("HPP 1 单文件插件");
    expect(ui.result.textContent).toContain("主页面不会执行外部代码");
    expect(findAll(ui.result, node => node.className.split(/\s+/).includes("chip"))
      .map(node => node.textContent)).toContain("需要外部运行器");
    expect(findAll(ui.result, node =>
      node.tagName === "BUTTON"
      && ["填入点播表单", "填入直播表单", "填入插件表单"].includes(node.textContent))).toEqual([]);
    expect(findAll(ui.result, node => node.tagName === "SCRIPT" || node.tagName === "IMG")).toEqual([]);

    const inspectorSource = readFileSync("public/assets/source-inspector.js", "utf8");
    const subscriptionsSource = readFileSync("public/assets/subscriptions.js", "utf8");
    for (const source of [inspectorSource, subscriptionsSource]) {
      expect(source).not.toMatch(/\beval\s*\(|new\s+Function\s*\(|\bimport\s*\(/);
    }
  });

  it("renders static CMS declarations without a form-fill action", async () => {
    const cmsUrl = "https://cms.example/api.php/provide/vod/";
    const apiRequest = vi.fn().mockResolvedValue({
      format: "tvbox",
      name: "TVBox JS Spider",
      verificationLevel: "L2",
      entries: [
        {
          kind: "unsupported",
          name: "自有 JS Spider",
          url: "",
          reason: "需要外部运行器：已静态识别为 TVBox JS Spider 的 rule 声明",
          capability: {
            runtime: "tvbox-js",
            label: "TVBox JS Spider",
            supported: false,
            host: "external",
            blocker: "当前 MyTV 的隔离代码宿主只支持 HPP 1 单文件插件。",
          },
        },
        { kind: "unsupported", name: "未知格式", reason: "格式错误" },
        {
          kind: "unsupported", name: "模拟依赖",
          url: "https://spider.example.invalid/download/jar?token=dashboard-url-secret",
          capability: {
            runtime: "tvbox-jar", label: "JAR", supported: false, host: "external",
            blocker: 'JVM 宿主缺失，"access_token": "dashboard-blocker-secret"',
          },
          ext: "private-fixture",
        },
        {
          kind: "cms",
          name: "静态 CMS 候选 1",
          url: cmsUrl,
          reason: "TVBox JS rule 静态声明的 MacCMS JSON 地址，未执行脚本；须手动确认后再检测",
          capability: { runtime: "maccms", label: "MacCMS", supported: true, host: "mytv" },
          manualConfirmation: true,
        },
      ],
      warnings: [
        "静态提取到 1 个 MacCMS 候选；主页面不会执行外部代码",
        "无法读取 https://spider.example.invalid/path-to-hide?token=dashboard-warning-secret",
      ],
    });
    const ui = createInspector(apiRequest);
    ui.input.value = "var rule = { host: 'https://cms.example', url: '/api.php/provide/vod/' };";
    ui.form.dispatchEvent(new Event("submit"));
    await settle();

    expect(apiRequest).toHaveBeenCalledTimes(1);
    expect(ui.result.textContent).toContain("静态 CMS 候选 1");
    expect(ui.result.textContent).toContain("识别不代表可播");
    expect(ui.result.textContent).toContain("JAR 的 JVM 或 Android 依赖");
    expect(ui.result.textContent).toContain("确认格式或索取标准接口");
    expect(ui.result.textContent).toContain("静态提取候选");
    expect(ui.result.textContent).toContain("MacCMS 候选仅展示识别结果");
    expect(findAll(ui.result, node =>
      node.tagName === "BUTTON" && node.textContent === "填入点播表单")).toHaveLength(0);
    expect(ui.result.textContent).toContain("待核验候选 1");
    expect(ui.result.textContent).toContain("L2 配置已解析");
    expect(ui.result.textContent).toContain("HTTP 可达都不代表可播放");
    expect(ui.result.textContent).toContain("JS 1、JAR 1");
    expect(ui.result.textContent).toContain("JVM 宿主缺失");
    expect(ui.result.textContent).toContain("待核验");
    expect(ui.result.textContent).not.toMatch(/private-fixture|dashboard-\w+-secret|path-to-hide/);
    const filter = (label: string) => findAll(ui.result, node =>
      node.tagName === "BUTTON" && node.textContent === label)[0].dispatchEvent(new Event("click"));
    filter("需要外部运行器 2");
    expect(ui.result.textContent).toContain("模拟依赖");
    expect(ui.result.textContent).not.toContain("未知格式");
    filter("其他不支持 1");
    expect(ui.result.textContent).toContain("未知格式");
    expect(ui.result.textContent).not.toContain("模拟依赖");
    expect(apiRequest).toHaveBeenCalledTimes(1);
  });
});
