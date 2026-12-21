import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountHppAdmin, mountHppCatalog }: any = await import(
  pathToFileURL(resolve("public/assets/hpp-center.js")).href
);

class FakeNode extends EventTarget {
  tagName: string;
  children: Array<FakeNode | string> = [];
  attributes = new Map<string, string>();
  className = "";
  dataset: Record<string, string> = {};
  hidden = false;
  disabled = false;
  checked = false;
  open = false;
  value = "";
  focused = false;
  scrolled = false;
  ownerDocument: { defaultView?: { confirm?: (message: string) => boolean } } = {};
  private text = "";

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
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

  contains(target: unknown): boolean {
    if (target === this) return true;
    for (const child of this.children) {
      if (typeof child !== "string" && child.contains(target)) return true;
    }
    return false;
  }

  get textContent(): string {
    if (this.children.length) {
      return this.children.map((child) => typeof child === "string" ? child : child.textContent).join("");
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
    } else if (key === "checked") {
      node.checked = Boolean(value);
      if (value) node.setAttribute("checked", "");
    } else if (key === "disabled") {
      node.disabled = Boolean(value);
      if (value) node.setAttribute("disabled", "");
    } else if (key === "hidden") {
      node.hidden = Boolean(value);
      if (value) node.setAttribute("hidden", "");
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

function createRoot(confirm?: (message: string) => boolean) {
  const root = new FakeNode("div");
  (root as any).isConnected = true;
  root.ownerDocument = { defaultView: confirm ? { confirm } : {} };
  return root;
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const matches: FakeNode[] = [];
  const walk = (node: FakeNode) => {
    if (predicate(node)) matches.push(node);
    for (const child of node.children) {
      if (typeof child !== "string") walk(child);
    }
  };
  walk(root);
  return matches;
}

function byAction(root: FakeNode, action: string): FakeNode[] {
  return findAll(root, (node) => node.getAttribute("data-hpp-action") === action);
}

function oneByAction(root: FakeNode, action: string): FakeNode {
  const found = byAction(root, action);
  expect(found, `action ${action}`).toHaveLength(1);
  return found[0];
}

function byField(root: FakeNode, field: string): FakeNode {
  const found = findAll(root, (node) => node.getAttribute("data-hpp-field") === field);
  expect(found, `field ${field}`).toHaveLength(1);
  return found[0];
}

function byRole(root: FakeNode, role: string): FakeNode {
  const found = findAll(root, (node) => node.getAttribute("data-hpp-role") === role);
  expect(found, `role ${role}`).toHaveLength(1);
  return found[0];
}

function buttonWithText(root: FakeNode, text: string): FakeNode | undefined {
  return findAll(root, (node) => node.tagName === "BUTTON" && node.textContent === text)[0];
}

function buttonContaining(root: FakeNode, text: string): FakeNode | undefined {
  return findAll(root, (node) => node.tagName === "BUTTON" && node.textContent.includes(text))[0];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function settle(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function adminPlugin(overrides: Record<string, unknown> = {}) {
  return {
    id: "p1",
    pluginId: "demo.general",
    name: "演示插件",
    version: "1.2.3",
    enabled: false,
    apiHost: "",
    mediaHost: "media.example",
    ...overrides,
  };
}

function catalogPlugin(overrides: Record<string, unknown> = {}) {
  return {
    id: "p1",
    pluginId: "demo.general",
    name: "演示插件",
    version: "1.2.3",
    apiHost: "api.example",
    mediaHost: "media.example",
    enabled: true,
    ...overrides,
  };
}

function makeClient(overrides: Record<string, unknown> = {}) {
  const client = {
    runHpp: vi.fn(),
    probe: vi.fn(async (_code: string) => ({
      meta: { id: "demo.general", name: "演示元信息", version: "1.2.3", protocol: 1, mature: false },
      capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
    })),
    search: vi.fn(async (_code: string, params: any) => ({
      items: params.cursor === "cursor-2"
        ? [{ id: "m3", title: "影片三", type: "movie" }]
        : [
            { id: "m1", title: "影片一", year: 2026, type: "series", tags: ["剧集"] },
            { id: "m2", title: "影片二", type: "movie" },
          ],
      next: params.cursor === "cursor-2" ? null : "cursor-2",
      total: 3,
    })),
    getDetail: vi.fn(async (_code: string, params: any) => ({
      id: params.id,
      title: "影片详情",
      description: "只通过文本展示的简介",
      playlists: [
        {
          id: "line-a",
          label: "线路甲",
          episodes: [
            { id: "e1", index: 1, title: "第 1 集" },
            { id: "e2", index: 2, title: "第 2 集" },
          ],
        },
        { id: "line-b", label: "线路乙", episodes: [{ id: "e3", index: 1, title: "第 1 集" }] },
      ],
    })),
    resolvePlayback: vi.fn(async (_code: string, _params: any) => ({
      streams: [
        {
          kind: "media",
          format: "hls",
          label: "1080P",
          height: 1080,
          url: "https://media.example/video.m3u8?token=secret-token",
          headers: { Authorization: "Bearer should-not-be-displayed", Referer: "https://media.example/" },
        },
      ],
      servers: [{ id: "default", label: "默认" }],
    })),
    dispose: vi.fn(),
    terminate: vi.fn(),
    ...overrides,
  };
  return client;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("HPP 管理界面", () => {
  it("预览仅静态读取 meta，必须勾选普通非成人确认后才提交完整 payload", async () => {
    const code = `// leading comment with export const meta = { id: 'fake' }
export const meta = {
  id: 'demo-general', name: '<img src=x onerror="window.__hppExecuted=true">',
  version: '1.2.3', protocol: 1, kind: 'source', mature: false,
};
window.__hppExecuted = true;`;
    const apiRequest = vi.fn(async (path: string, options?: any) => {
      if (path === "/api/admin/hpp" && !options) {
        return { plugins: [adminPlugin({ enabled: true })] };
      }
      if (path === "/api/admin/hpp/preview") {
        return { code };
      }
      if (path === "/api/admin/hpp" && options?.method === "POST") {
        return { ok: true };
      }
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    const cleanup = mountHppAdmin(root, { h: fakeH, apiRequest });
    await settle();

    expect(apiRequest).toHaveBeenCalledWith("/api/admin/hpp");
    expect(root.textContent).toContain("256 KiB");
    expect(root.textContent).toContain("不含协议、路径、端口或通配符");
    const urlInput = byField(root, "url");
    urlInput.value = "https://raw.githubusercontent.com/example/repo/main/plugins/demo.js";
    oneByAction(root, "preview").dispatchEvent(new Event("click"));
    await settle();

    expect(apiRequest).toHaveBeenCalledWith("/api/admin/hpp/preview", {
      method: "POST",
      body: { url: "https://raw.githubusercontent.com/example/repo/main/plugins/demo.js" },
    });
    expect((globalThis as any).__hppExecuted).toBeUndefined();
    expect(root.textContent).toContain("demo-general");
    expect(root.textContent).toContain("1.2.3");
    expect(root.textContent).toContain('<img src=x onerror="window.__hppExecuted=true">');
    expect(findAll(root, (node) => node.tagName === "IMG" || node.tagName === "SCRIPT")).toEqual([]);

    const installForm = oneByAction(root, "install-form");
    const confirm = byField(root, "confirmed-general");
    const installBtn = oneByAction(root, "install");
    expect(confirm.checked).toBe(false);
    expect(installBtn.disabled).toBe(true);
    installForm.dispatchEvent(new Event("submit"));
    await settle();
    expect(apiRequest.mock.calls.filter(([, opts]) => opts?.method === "POST" && opts?.body?.code)).toHaveLength(0);

    confirm.checked = true;
    confirm.dispatchEvent(new Event("change"));
    expect(installBtn.disabled).toBe(false);

    const apiHost = byField(root, "api-host");
    const mediaHost = byField(root, "media-host");
    apiHost.value = "https://api.example/path";
    mediaHost.value = "media.example";
    installForm.dispatchEvent(new Event("submit"));
    await settle();
    expect(byRole(root, "install-error").textContent).toContain("不含协议、路径、端口或通配符");
    expect(apiRequest.mock.calls.filter(([, opts]) => opts?.method === "POST" && opts?.body?.code)).toHaveLength(0);

    apiHost.value = "";
    mediaHost.value = "";
    oneByAction(root, "install").dispatchEvent(new Event("click"));
    await settle();
    expect(byRole(root, "install-error").textContent).toContain("媒体主机不能为空");
    expect(apiRequest.mock.calls.filter(([, opts]) => opts?.method === "POST" && opts?.body?.code)).toHaveLength(0);

    mediaHost.value = "media.example";
    oneByAction(root, "install").dispatchEvent(new Event("click"));
    await settle();

    const installCall = apiRequest.mock.calls.find(([path, opts]) => path === "/api/admin/hpp" && opts?.method === "POST" && opts?.body?.code);
    expect(installCall?.[1]).toEqual({
      method: "POST",
      body: { code, apiHost: "", mediaHost: "media.example", confirmedGeneral: true },
    });
    expect(apiRequest.mock.calls.filter(([path, opts]) => path === "/api/admin/hpp" && !opts).length).toBeGreaterThanOrEqual(2);
    expect(byRole(root, "admin-feedback").textContent).toContain("已安装");
    expect(byRole(root, "preview-error").hidden).toBe(true);
    cleanup();
  });

  it("拒绝超过 256 KiB 的预览代码和成人标记，不执行且不开放安装", async () => {
    const apiRequest = vi.fn(async (path: string, options?: any) => {
      if (path === "/api/admin/hpp" && !options) return { plugins: [] };
      if (path === "/api/admin/hpp/preview" && options?.body?.url.includes("large")) {
        return { code: "x".repeat(256 * 1024 + 1) };
      }
      if (path === "/api/admin/hpp/preview") {
        return { code: "export const meta = { id: 'adult', name: 'Adult', version: '1', mature: true };" };
      }
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    mountHppAdmin(root, { h: fakeH, apiRequest });
    await settle();

    const urlInput = byField(root, "url");
    urlInput.value = "https://example.com/large.js";
    urlInput.dispatchEvent(new Event("input"));
    oneByAction(root, "preview-form").dispatchEvent(new Event("submit"));
    await settle();
    expect(byRole(root, "preview-error").textContent).toContain("256 KiB");
    expect(oneByAction(root, "install-form").hidden).toBe(true);
    expect(oneByAction(root, "install").disabled).toBe(true);

    urlInput.value = "https://example.com/adult.js";
    urlInput.dispatchEvent(new Event("input"));
    oneByAction(root, "preview-form").dispatchEvent(new Event("submit"));
    await settle();
    expect(root.textContent).toContain("成人协议，禁止安装");
    const confirm = byField(root, "confirmed-general");
    confirm.checked = true;
    confirm.dispatchEvent(new Event("change"));
    expect(oneByAction(root, "install").disabled).toBe(true);
  });

  it("启停与二次确认卸载后重新拉取，动作期间防重复提交", async () => {
    const confirm = vi.fn(() => true);
    let listed = [adminPlugin({ enabled: false })];
    const patchGate = deferred<{ ok: true }>();
    const patchBodies: unknown[] = [];
    let deleteCount = 0;
    const apiRequest = vi.fn(async (path: string, options?: any) => {
      if (path === "/api/admin/hpp" && !options) return { plugins: listed };
      if (path === "/api/admin/hpp/p1" && options?.method === "PATCH") {
        patchBodies.push(options.body);
        await patchGate.promise;
        listed = [adminPlugin({ enabled: true })];
        return { ok: true };
      }
      if (path === "/api/admin/hpp/p1" && options?.method === "DELETE") {
        deleteCount += 1;
        listed = [];
        return null;
      }
      throw new Error("unexpected " + path);
    });
    const root = createRoot(confirm);
    mountHppAdmin(root, { h: fakeH, apiRequest });
    await settle();

    const toggle = oneByAction(root, "toggle");
    expect(toggle.textContent).toBe("启用");
    toggle.dispatchEvent(new Event("click"));
    toggle.dispatchEvent(new Event("click"));
    await settle();
    expect(patchBodies).toEqual([{ enabled: true }]);
    expect(toggle.disabled).toBe(true);
    patchGate.resolve({ ok: true });
    await settle(8);

    expect(apiRequest.mock.calls.filter(([path, opts]) => path === "/api/admin/hpp" && !opts).length).toBe(2);
    expect(byRole(root, "admin-feedback").textContent).toContain("已启用");
    expect(byAction(root, "toggle")[0].textContent).toBe("停用");

    confirm.mockReturnValueOnce(false);
    oneByAction(root, "delete").dispatchEvent(new Event("click"));
    await settle();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("确认卸载"));
    expect(deleteCount).toBe(0);
    expect(byRole(root, "admin-list").textContent).toContain("演示插件");

    oneByAction(root, "delete").dispatchEvent(new Event("click"));
    await settle(8);
    expect(deleteCount).toBe(1);
    expect(apiRequest).toHaveBeenCalledWith("/api/admin/hpp/p1", { method: "DELETE" });
    expect(apiRequest.mock.calls.filter(([path, opts]) => path === "/api/admin/hpp" && !opts).length).toBe(3);
    expect(byRole(root, "admin-feedback").textContent).toContain("已卸载");
    expect(byRole(root, "admin-list").textContent).toContain("尚未安装");
  });

  it("静态 meta 扫描忽略注释、字符串、模板与正则中的伪声明，也不执行动态字段", async () => {
    const fake = "export const meta = { id: 'fake', name: 'Fake', version: '9', mature: true };";
    const source = [
      `// ${fake}`,
      `/* ${fake} */`,
      `const text = ${JSON.stringify(fake)};`,
      "const tpl = `outer ${`inner " + fake.replaceAll('`', '') + "`}`;",
      "const pattern = /export const meta = \\{ id: 'fake' \\}/g;",
      "if (ready) /export const meta = \\{ id: 'fake' \\}/.test(value);",
      "export const meta = { id: 'real', name: '真实插件', version: '2.0.0', nested: buildMeta(), mature: false };",
      "globalThis.__hppExecuted = true;",
    ].join("\n");
    const apiRequest = vi.fn(async (path: string, options?: any) => {
      if (path === "/api/admin/hpp" && !options) return { plugins: [] };
      if (path === "/api/admin/hpp/preview") return { code: source };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    mountHppAdmin(root, { h: fakeH, apiRequest });
    await settle();
    byField(root, "url").value = "https://example.com/real.js";
    oneByAction(root, "preview").dispatchEvent(new Event("click"));
    await settle();
    expect(root.textContent).toContain("real");
    expect(root.textContent).toContain("真实插件");
    expect(root.textContent).toContain("2.0.0");
    expect(root.textContent).not.toContain("Fake");
    expect((globalThis as any).__hppExecuted).toBeUndefined();
  });

  it("刷新列表失败时显示错误并保留当前列表", async () => {
    let fail = false;
    const apiRequest = vi.fn(async (path: string) => {
      if (path !== "/api/admin/hpp") throw new Error("unexpected");
      if (fail) throw new Error("列表暂时不可用");
      return { plugins: [adminPlugin({ id: "keep", name: "保留的插件", enabled: true })] };
    });
    const root = createRoot();
    mountHppAdmin(root, { h: fakeH, apiRequest });
    await settle();
    fail = true;
    oneByAction(root, "admin-refresh").dispatchEvent(new Event("click"));
    await settle();
    expect(byRole(root, "list-error").textContent).toContain("列表暂时不可用");
    expect(byRole(root, "list-error").hidden).toBe(false);
    expect(byRole(root, "admin-list").textContent).toContain("保留的插件");
    expect(byAction(root, "toggle")).toHaveLength(1);
  });
});

describe("HPP 用户插件中心", () => {
  it("只列已启用插件，并完成 probe、搜索、分页、详情、播放解析与显式 onPlay", async () => {
    const client = makeClient();
    const onPlay = vi.fn(async (_stream: any, _context: any) => undefined);
    const createClient = vi.fn(async (_config: any) => client);
    const code = "export const meta = { id: 'demo', name: 'Demo', version: '1' };";
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") {
        return {
          plugins: [
            catalogPlugin({ id: "on", pluginId: "meta.on", name: "启用插件", enabled: true, apiHost: "api.example" }),
            catalogPlugin({ id: "off", name: "停用插件", enabled: false }),
            catalogPlugin({ id: "zero", name: "数值停用", enabled: 0 }),
            catalogPlugin({ id: "legacy", pluginId: "meta.legacy", name: "旧接口启用插件" }),
          ],
        };
      }
      if (path === "/api/hpp/on") return { code };
      if (path === "/api/hpp/legacy") return { code: "export const meta = { id: 'legacy', name: 'Legacy', version: '1' };" };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    const cleanup = mountHppCatalog(root, { h: fakeH, apiRequest, onPlay, createClient });
    await settle();

    const listText = byRole(root, "plugin-list").textContent;
    expect(listText).toContain("启用插件");
    expect(listText).toContain("旧接口启用插件");
    expect(listText).not.toContain("停用插件");
    expect(listText).not.toContain("数值停用");

    const selectButtons = findAll(root, (node) =>
      node.tagName === "BUTTON" && node.getAttribute("data-hpp-action") === "select-plugin");
    selectButtons[0].dispatchEvent(new Event("click"));
    await settle(8);

    expect(apiRequest).toHaveBeenCalledWith("/api/hpp/on", { signal: expect.any(AbortSignal) });
    expect(createClient).toHaveBeenCalledTimes(1);
    const config = createClient.mock.calls[0][0];
    expect(config.workerUrl).toBe("/assets/hpp-worker.js");
    expect(config.pluginId).toBe("on");
    expect(config.pluginId).not.toBe("meta.on");
    expect(config.apiRequest).toBe(apiRequest);
    expect(config.allowedApiHost).toBe("api.example");
    expect(config.http).toBeUndefined();
    expect(config.fetch).toBeUndefined();
    expect(client.probe).toHaveBeenCalledWith(code, { signal: expect.any(AbortSignal) });
    expect(root.textContent).toContain("演示元信息");
    expect(root.textContent).toContain("隔离客户端已就绪");
    expect(root.textContent).toContain("不会回退到宿主页面执行");

    const searchInput = byField(root, "search");
    searchInput.value = "星球";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();
    expect(client.search).toHaveBeenNthCalledWith(
      1,
      code,
      { query: "星球", limit: 20 },
      { signal: expect.any(AbortSignal) },
    );
    expect(byRole(root, "results").textContent).toContain("影片一");
    expect(byRole(root, "results").textContent).toContain("影片二");

    oneByAction(root, "next-page").dispatchEvent(new Event("click"));
    await settle();
    expect(client.search).toHaveBeenNthCalledWith(
      2,
      code,
      { query: "星球", limit: 20, cursor: "cursor-2" },
      { signal: expect.any(AbortSignal) },
    );
    expect(byRole(root, "results").textContent).toContain("影片三");
    expect(byRole(root, "page-status").textContent).toBe("第 2 页");
    expect(oneByAction(root, "next-page").disabled).toBe(true);

    expect(oneByAction(root, "detail").disabled).toBe(false);
    oneByAction(root, "detail").dispatchEvent(new Event("click"));
    await settle();
    expect(client.getDetail).toHaveBeenCalledWith(
      code,
      { id: "m3" },
      { signal: expect.any(AbortSignal) },
    );
    expect(byRole(root, "detail").textContent).toContain("影片详情");
    const lineButtons = byAction(root, "line");
    expect(lineButtons).toHaveLength(2);
    expect(lineButtons[0].textContent).toContain("线路甲");
    expect(lineButtons[1].textContent).toContain("线路乙");

    lineButtons[1].dispatchEvent(new Event("click"));
    await settle();
    const episodes = byAction(root, "episode");
    expect(episodes).toHaveLength(1);
    expect(episodes[0].textContent).toBe("第 1 集");
    episodes[0].dispatchEvent(new Event("click"));
    await settle(8);

    expect(client.resolvePlayback).toHaveBeenCalledWith(
      code,
      { mediaId: "m3", episodeId: "e3", playlistId: "line-b" },
      { signal: expect.any(AbortSignal) },
    );
    expect(onPlay).not.toHaveBeenCalled();
    const streamButtons = byAction(root, "stream");
    expect(streamButtons).toHaveLength(1);
    expect(streamButtons[0].textContent).toContain("1080P");

    streamButtons[0].dispatchEvent(new Event("click"));
    await settle(8);
    expect(onPlay).toHaveBeenCalledTimes(1);
    const [stream, context] = onPlay.mock.calls[0];
    expect(stream).toMatchObject({ format: "hls", label: "1080P", height: 1080 });
    expect(context).toMatchObject({
      detailId: "m3",
      title: "影片详情",
      lineName: "线路乙",
      lineIndex: 1,
      episode: "e3",
      episodeName: "第 1 集",
      episodeIndex: 0,
    });
    expect(context.plugin).toMatchObject({ id: "on", name: "启用插件" });
    const safeText = byRole(root, "safe-details").textContent;
    expect(safeText).toContain("HLS");
    expect(safeText).not.toContain("media.example");
    expect(safeText).not.toContain("video.m3u8");
    expect(safeText).not.toContain("secret-token");
    expect(safeText).not.toContain("Bearer");
    expect(byRole(root, "stream-list").textContent).not.toContain("Authorization");

    cleanup();
    expect(client.dispose).toHaveBeenCalled();
  });

  it("适配实际无状态 HPP 客户端：code 入参、游标分页、getDetail 与 resolvePlayback", async () => {
    const code = "export const meta = { id: 'demo', name: 'Demo', version: '1.2.3' };";
    const onPlay = vi.fn(async (_stream: any, _context: any) => undefined);
    const stateless = {
      runHpp: vi.fn(),
      probe: vi.fn(async (_code: string) => ({
        meta: { id: "demo", name: "真实运行器", version: "1.2.3", protocol: 1 },
        capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
      })),
      search: vi.fn(async (_code: string, params: any) => {
        if (!params.cursor) {
          return {
            items: [{ id: "m1", title: "第一部", type: "series", tags: ["剧集", "测试"] }],
            next: "cursor-2",
            total: 2,
          };
        }
        return {
          items: [{ id: "m2", title: "第二部", type: "movie" }],
          next: null,
          total: 2,
        };
      }),
      getDetail: vi.fn(async (_code: string, params: any) => ({
        id: params.id,
        title: "真实详情",
        playlists: [{ id: "main", label: "正片", episodes: [{ id: "ep-1", index: 1, title: "第一集" }] }],
      })),
      resolvePlayback: vi.fn(async (_code: string, params: any) => ({
        streams: [{ url: "https://cdn.example.test/" + params.mediaId + "/" + params.episodeId + ".m3u8", format: "hls", label: "1080P" }],
        servers: [{ id: "default", label: "默认" }],
      })),
      dispose: vi.fn(),
      terminate: vi.fn(),
    };
    const createClient = vi.fn(async (_config: any) => stateless);
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: "real", name: "真实插件" })] };
      if (path === "/api/hpp/real") return { code };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    const cleanup = mountHppCatalog(root, { h: fakeH, apiRequest, onPlay, createClient });
    await settle();
    oneByAction(root, "select-plugin").dispatchEvent(new Event("click"));
    await settle(8);

    expect(stateless.probe).toHaveBeenCalledWith(code, { signal: expect.any(AbortSignal) });
    expect(root.textContent).toContain("真实运行器");
    expect(root.textContent).toContain("版本 1.2.3");

    const searchInput = byField(root, "search");
    searchInput.value = "太空";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();
    expect(stateless.search).toHaveBeenNthCalledWith(1, code, { query: "太空", limit: 20 }, { signal: expect.any(AbortSignal) });
    expect(byRole(root, "results").textContent).toContain("第一部");
    expect(byRole(root, "results").textContent).toContain("剧集 · 测试");

    oneByAction(root, "next-page").dispatchEvent(new Event("click"));
    await settle();
    expect(stateless.search).toHaveBeenNthCalledWith(2, code, { query: "太空", limit: 20, cursor: "cursor-2" }, { signal: expect.any(AbortSignal) });
    expect(byRole(root, "results").textContent).toContain("第二部");

    expect(oneByAction(root, "detail").disabled).toBe(false);
    oneByAction(root, "detail").dispatchEvent(new Event("click"));
    await settle();
    expect(stateless.getDetail).toHaveBeenCalledWith(code, { id: "m2" }, { signal: expect.any(AbortSignal) });
    const line = oneByAction(root, "line");
    expect(line.textContent).toContain("正片");
    const episode = oneByAction(root, "episode");
    expect(episode.textContent).toBe("第一集");
    expect(episode.disabled).toBe(false);
    episode.dispatchEvent(new Event("click"));
    await settle(8);
    expect(stateless.resolvePlayback).toHaveBeenCalledWith(code, {
      mediaId: "m2",
      episodeId: "ep-1",
      playlistId: "main",
    }, { signal: expect.any(AbortSignal) });
    expect(onPlay).not.toHaveBeenCalled();
    oneByAction(root, "stream").dispatchEvent(new Event("click"));
    await settle(8);
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(onPlay.mock.calls[0][0]).toMatchObject({ format: "hls", label: "1080P" });
    cleanup();
    expect(stateless.dispose).toHaveBeenCalled();
  });

  it("createClient 只接收安装 UUID、后端 apiHost 和现有同源 apiRequest；空 host 原样传递", async () => {
    let captured: any = null;
    const createClient = vi.fn(async (config: any) => {
      captured = config;
      return makeClient();
    });
    const code = "export const meta = { id: 'meta.id', name: 'P', version: '1.0.0' };";
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") {
        return {
          plugins: [catalogPlugin({
            id: "3f1c2a9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b",
            pluginId: "meta.id",
            apiHost: "api.example",
          })],
        };
      }
      if (path === "/api/hpp/3f1c2a9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b") return { code };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    const cleanup = mountHppCatalog(root, { h: fakeH, apiRequest, createClient });
    await settle();
    oneByAction(root, "select-plugin").dispatchEvent(new Event("click"));
    await settle(8);

    expect(captured).toBeTruthy();
    expect(captured.workerUrl).toBe("/assets/hpp-worker.js");
    expect(captured.pluginId).toBe("3f1c2a9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b");
    expect(captured.pluginId).not.toBe("meta.id");
    expect(captured.allowedApiHost).toBe("api.example");
    expect(captured.apiRequest).toBe(apiRequest);
    expect(captured.http).toBeUndefined();
    expect(captured.fetch).toBeUndefined();
    expect(captured.transport).toBeUndefined();
    cleanup();

    captured = null;
    const emptyHostRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") {
        return { plugins: [catalogPlugin({ id: "empty-host", pluginId: "meta.empty", apiHost: "" })] };
      }
      if (path === "/api/hpp/empty-host") return { code };
      throw new Error("unexpected " + path);
    });
    const root2 = createRoot();
    const cleanup2 = mountHppCatalog(root2, {
      h: fakeH,
      apiRequest: emptyHostRequest,
      createClient,
    });
    await settle();
    oneByAction(root2, "select-plugin").dispatchEvent(new Event("click"));
    await settle(8);
    expect(captured.allowedApiHost).toBe("");
    cleanup2();
  });

  it("切换插件、关闭面板与清理都会 dispose 客户端、中止旧请求并忽略过期响应", async () => {
    const staleSearch = deferred<any>();
    const onSessionReset = vi.fn();
    const clientB = makeClient({
      search: vi.fn(() => staleSearch.promise),
      dispose: vi.fn(),
    });
    const clientA = makeClient({ dispose: vi.fn() });
    const clients = [clientB, clientA];
    const createClient = vi.fn(async () => clients.shift());
    const pendingCodeA = deferred<{ code: string }>();
    let codeAReady = false;
    const codeA = "export const meta = { id: 'a', name: 'A', version: '1' };";
    const codeB = "export const meta = { id: 'b', name: 'B', version: '1' };";
    const apiRequest = vi.fn(async (path: string, _options?: any) => {
      if (path === "/api/hpp") {
        return { plugins: [catalogPlugin({ id: "a", name: "插件 A" }), catalogPlugin({ id: "b", name: "插件 B" })] };
      }
      if (path === "/api/hpp/a") return codeAReady ? { code: codeA } : pendingCodeA.promise;
      if (path === "/api/hpp/b") return { code: codeB };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    const cleanup = mountHppCatalog(root, { h: fakeH, apiRequest, createClient, onSessionReset });
    await settle();

    const select = () => findAll(root, (node) => node.getAttribute("data-hpp-action") === "select-plugin");
    select()[0].dispatchEvent(new Event("click"));
    select()[1].dispatchEvent(new Event("click"));
    await settle(8);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(clientB.probe).toHaveBeenCalledWith(codeB, { signal: expect.any(AbortSignal) });
    expect(byRole(root, "workspace").textContent).toContain("插件 B");
    const codeASignal = apiRequest.mock.calls.find(([path]) => path === "/api/hpp/a")?.[1]?.signal;
    expect(codeASignal?.aborted).toBe(true);
    expect(onSessionReset).toHaveBeenCalled();

    codeAReady = true;
    pendingCodeA.resolve({ code: codeA });
    await settle(8);
    expect(clientA.probe).not.toHaveBeenCalled();
    expect(clientB.probe).toHaveBeenCalledTimes(1);
    expect(byRole(root, "workspace").textContent).toContain("插件 B");

    const searchInput = byField(root, "search");
    searchInput.value = "查询";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();
    expect(clientB.search).toHaveBeenCalledTimes(1);

    select()[0].dispatchEvent(new Event("click"));
    await settle(8);
    expect(clientB.dispose).toHaveBeenCalledTimes(1);
    expect(clientA.probe).toHaveBeenCalledWith(codeA, { signal: expect.any(AbortSignal) });

    staleSearch.resolve({ list: [{ id: "stale", name: "过期结果" }], page: 1, hasMore: false });
    await settle();
    expect(byRole(root, "results").textContent).not.toContain("过期结果");

    const details = findAll(root, (node) => node.tagName === "DETAILS")[0];
    details.open = false;
    details.dispatchEvent(new Event("toggle"));
    await settle();
    expect(clientA.dispose).toHaveBeenCalledTimes(1);

    cleanup();
  });

  it("搜索失败时显示错误并保留当前结果；刷新列表失败时保留插件列表", async () => {
    let failRefresh = false;
    let failSearch = false;
    const client = makeClient({
      search: vi.fn(async () => {
        if (failSearch) throw new Error("搜索服务暂时不可用");
        return { list: [{ id: "keep", name: "保留的结果" }], page: 1, hasMore: false };
      }),
    });
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") {
        if (failRefresh) throw new Error("目录刷新失败");
        return { plugins: [catalogPlugin()] };
      }
      if (path === "/api/hpp/p1") return { code: "export const meta = { id: 'p1', name: 'P', version: '1' };" };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    mountHppCatalog(root, { h: fakeH, apiRequest, createClient: async () => client });
    await settle();
    oneByAction(root, "select-plugin").dispatchEvent(new Event("click"));
    await settle(8);
    const searchInput = byField(root, "search");
    searchInput.value = "保留";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();
    expect(byRole(root, "results").textContent).toContain("保留的结果");

    failSearch = true;
    searchInput.value = "再次";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();
    expect(byRole(root, "search-error").textContent).toContain("搜索服务暂时不可用");
    expect(byRole(root, "results").textContent).toContain("保留的结果");

    failRefresh = true;
    oneByAction(root, "catalog-refresh").dispatchEvent(new Event("click"));
    await settle();
    expect(byRole(root, "catalog-error").textContent).toContain("目录刷新失败");
    expect(byRole(root, "plugin-list").textContent).toContain("演示插件");
  });

  it("用户字符串始终作为文本渲染，用户代码不进入宿主 DOM 或脚本执行", async () => {
    const hostileName = '<img src=x onerror="window.__hppExecuted=true">';
    const hostileCode = `export const meta = { id: 'x', name: '${hostileName}', version: '1' };
window.__hppExecuted = true;
</script><script>window.__hppExecuted = true</script>`;
    const client = makeClient({
      probe: vi.fn(async () => ({
        meta: { name: "<script>window.__hppExecuted=true</script>" },
        capabilities: { search: { search: true }, media: { getDetail: false, resolvePlayback: false } },
      })),
      search: vi.fn(async () => ({
        items: [{ id: "x1", title: "<iframe srcdoc='<script>window.__hppExecuted=true</script>'>" }],
        next: null,
      })),
    });
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: "x", name: hostileName })] };
      if (path === "/api/hpp/x") return { code: hostileCode };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    mountHppCatalog(root, { h: fakeH, apiRequest, createClient: async () => client });
    await settle();
    oneByAction(root, "select-plugin").dispatchEvent(new Event("click"));
    await settle(8);
    const searchInput = byField(root, "search");
    searchInput.value = "x";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();

    expect(root.textContent).toContain(hostileName);
    expect(root.textContent).toContain("<iframe srcdoc='<script>window.__hppExecuted=true</script>'>");
    expect(root.textContent).not.toContain("window.__hppExecuted = true;");
    expect(root.textContent).not.toContain("</script><script>");
    expect(findAll(root, (node) => ["SCRIPT", "IMG", "IFRAME"].includes(node.tagName))).toEqual([]);
    expect((globalThis as any).__hppExecuted).toBeUndefined();

    const source = readFileSync("public/assets/hpp-center.js", "utf8");
    expect(source).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|\beval\s*\(|new\s+Function\b/);
    expect(source).not.toMatch(/createElement\s*\(\s*['"]script['"]/i);
    expect(source).toContain("const HPP_CLIENT_URL = '/assets/hpp-client.js'");
    expect(source).toMatch(/import\([^)]*HPP_CLIENT_URL/);
    expect(source).not.toMatch(/console\.(?:log|debug|info|warn|error)/);

    const indexHtml = readFileSync("public/index.html", "utf8");
    const appSource = readFileSync("public/assets/app.js", "utf8");
    const swSource = readFileSync("public/sw.js", "utf8");
    expect(indexHtml).toContain('href="/assets/hpp-center.css"');
    expect(indexHtml).toContain('id="hpp-admin-panel"');
    expect(appSource).toContain("import('./hpp-center.js')");
    expect(appSource).toContain("mountHppCatalog");
    expect(appSource).toContain("mountHppAdmin");
    expect(swSource).toContain("'/assets/hpp-center.js'");
    expect(swSource).toContain("'/assets/hpp-center.css'");
  });
});
