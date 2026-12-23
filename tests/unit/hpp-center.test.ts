import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountHppAdmin, mountHppCatalog, searchHppSource }: any = await import(
  pathToFileURL(resolve("public/assets/hpp-center.js")).href
);
const { createVodLibrary, hppSourceRef }: any = await import(
  pathToFileURL(resolve("public/assets/vod-library.js")).href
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

  remove() {
    this.attributes.set("data-removed", "true");
    this.hidden = true;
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

class AdapterFakeWorker {
  static instances: AdapterFakeWorker[] = [];
  static handler: ((message: any, worker: AdapterFakeWorker) => unknown) | null = null;
  static PENDING = Symbol("pending");
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  terminated = false;
  messages: any[] = [];

  constructor(public url: string, public options?: unknown) {
    AdapterFakeWorker.instances.push(this);
  }

  postMessage(message: any): void {
    this.messages.push(message);
    if (this.terminated) throw new Error("AdapterFakeWorker: postMessage after terminate");
    if (!message || message.type !== "runHpp" || !AdapterFakeWorker.handler) return;
    let handled: unknown;
    try {
      handled = AdapterFakeWorker.handler(message, this);
    } catch (error) {
      this.emitResult(message.id, false, error);
      return;
    }
    if (handled === AdapterFakeWorker.PENDING) return;
    if (handled && typeof (handled as PromiseLike<unknown>).then === "function") {
      Promise.resolve(handled).then(
        (result) => this.emitResult(message.id, true, result),
        (error) => this.emitResult(message.id, false, error),
      );
    } else {
      this.emitResult(message.id, true, handled);
    }
  }

  emitResult(id: number, ok: boolean, value: unknown): void {
    Promise.resolve().then(() => {
      if (this.terminated) return;
      if (ok) {
        this.onmessage?.({ data: { type: "hpp-result", id, ok: true, result: value } });
      } else {
        const error = value as any;
        this.onmessage?.({
          data: {
            type: "hpp-result",
            id,
            ok: false,
            error: {
              code: error?.code || "hpp_test_error",
              message: String(error?.message || error || "test error"),
            },
          },
        });
      }
    });
  }

  terminate(): void {
    this.terminated = true;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  AdapterFakeWorker.instances = [];
  AdapterFakeWorker.handler = null;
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

  it("拒绝超限预览，并允许成人声明仅隔离入库", async () => {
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
    expect(root.textContent).toContain("管理员可隔离入库，但插件保持停用且不会运行");
    const confirm = byField(root, "confirmed-general");
    confirm.checked = true;
    confirm.dispatchEvent(new Event("change"));
    expect(oneByAction(root, "install").disabled).toBe(false);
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

  it("修改本地分级后立即同步停用状态和列表标签", async () => {
    const plugin={...adminPlugin({id:"p1",enabled:true}),reviewedRating:"general",revision:1};
    const apiRequest=vi.fn(async(path:string, options?:any)=>{
      if(path==="/api/admin/hpp")return {plugins:[plugin]};
      if(!options)return {plugin};
      expect(options.body).toEqual({action:"rating",revision:1,reviewedRating:"mixed"});
      return {plugin:{...plugin,enabled:false,reviewedRating:"mixed",revision:2}};
    });
    const root=createRoot();
    mountHppAdmin(root,{h:fakeH,apiRequest});
    await settle();
    oneByAction(root,"configure").dispatchEvent(new Event("click"));
    await settle(8);
    const field=byField(root,"config-rating");
    field.value="mixed";
    field.dispatchEvent(new Event("change"));
    oneByAction(root,"configure-save").dispatchEvent(new Event("click"));
    await settle(8);
    expect(byRole(root,"admin-list").textContent).toContain("MyTV 本地分级：混合");
    expect(oneByAction(root,"toggle").disabled).toBe(true);
  });

  it("配置按钮读取详情，对比原始与生效值，清空显示名恢复原名且不改动主机和启用状态", async () => {
    let detail: any = {
      ...adminPlugin({ id: "p1", name: "自定义显示名", enabled: true, apiHost: "api.old.example", mediaHost: "media.old.example" }),
      originalName: "原始插件名",
      displayName: "自定义显示名",
      revision: 4,
    };
    let listed = [{ ...detail }];
    const configureBodies: any[] = [];
    const apiRequest = vi.fn(async (path: string, options?: any) => {
      if (path === "/api/admin/hpp" && !options) return { plugins: listed };
      if (path === "/api/admin/hpp/p1" && !options) return { plugin: detail };
      if (path === "/api/admin/hpp/p1" && options?.method === "PATCH" && options.body?.action === "configure") {
        configureBodies.push(options.body);
        detail = {
          ...detail,
          name: options.body.displayName || detail.originalName,
          apiHost: options.body.apiHost,
          mediaHost: options.body.mediaHost,
          revision: detail.revision + 1,
        };
        delete detail.displayName;
        listed = [{ ...detail }];
        return { plugin: detail };
      }
      throw new Error("unexpected " + path + " " + JSON.stringify(options));
    });
    const root = createRoot();
    mountHppAdmin(root, { h: fakeH, apiRequest });
    await settle();

    const configure = oneByAction(root, "configure");
    expect(configure.getAttribute("aria-expanded")).toBe("false");
    configure.dispatchEvent(new Event("click"));
    await settle(8);

    expect(apiRequest).toHaveBeenCalledWith("/api/admin/hpp/p1");
    expect(byRole(root, "config-compare").textContent).toContain("原始名称原始插件名");
    expect(byRole(root, "config-compare").textContent).toContain("当前生效名称自定义显示名");
    expect(byRole(root, "config-compare").textContent).toContain("api.old.example");
    const displayName = byField(root, "config-display-name");
    expect(displayName.value).toBe("自定义显示名");
    expect(displayName.focused).toBe(true);
    expect(byField(root, "config-api-host").value).toBe("api.old.example");
    expect(byField(root, "config-media-host").value).toBe("media.old.example");

    oneByAction(root, "configure-reset-name").dispatchEvent(new Event("click"));
    expect(displayName.value).toBe("");
    expect(byRole(root, "config-name-preview").textContent).toContain("原始插件名");
    const save = oneByAction(root, "configure-save");
    expect(save.disabled).toBe(false);
    save.dispatchEvent(new Event("click"));
    await settle(8);

    expect(configureBodies).toEqual([{
      action: "configure",
      revision: 4,
      displayName: "",
      apiHost: "api.old.example",
      mediaHost: "media.old.example",
      confirmedHosts: false,
    }]);
    expect(configureBodies[0]).not.toHaveProperty("id");
    expect(configureBodies[0]).not.toHaveProperty("code");
    expect(configureBodies[0]).not.toHaveProperty("protocol");
    expect(configureBodies[0]).not.toHaveProperty("version");
    expect(configureBodies[0]).not.toHaveProperty("enabled");
    expect(byRole(root, "admin-list").textContent).toContain("原始插件名");
    expect(byRole(root, "admin-list").textContent).not.toContain("自定义显示名");
    expect(byRole(root, "config-feedback").textContent).toContain("已保存");
    expect(oneByAction(root, "configure-save").disabled).toBe(true);
  });

  it("主机变更必须先停用并显式确认，保存保持停用且修改主机会重置确认", async () => {
    let listed = [adminPlugin({ enabled: true, apiHost: "api.old.example", mediaHost: "media.old.example" })];
    let detail: any = {
      ...listed[0],
      originalName: "演示插件",
      displayName: "",
      revision: 2,
    };
    const configureBodies: any[] = [];
    const apiRequest = vi.fn(async (path: string, options?: any) => {
      if (path === "/api/admin/hpp" && !options) return { plugins: listed };
      if (path === "/api/admin/hpp/p1" && !options) return { plugin: detail };
      if (path === "/api/admin/hpp/p1" && options?.method === "PATCH" && typeof options.body?.enabled === "boolean") {
        detail = { ...detail, enabled: options.body.enabled, revision: detail.revision + 1 };
        listed = [{ ...detail }];
        return { plugin: listed[0] };
      }
      if (path === "/api/admin/hpp/p1" && options?.method === "PATCH" && options.body?.action === "configure") {
        configureBodies.push(options.body);
        detail = {
          ...detail,
          apiHost: options.body.apiHost,
          mediaHost: options.body.mediaHost,
          enabled: false,
          revision: detail.revision + 1,
        };
        listed = [{ ...detail }];
        return { plugin: detail };
      }
      throw new Error("unexpected " + path + " " + JSON.stringify(options));
    });
    const root = createRoot();
    mountHppAdmin(root, { h: fakeH, apiRequest });
    await settle();

    oneByAction(root, "configure").dispatchEvent(new Event("click"));
    await settle(8);

    const apiHost = byField(root, "config-api-host");
    const mediaHost = byField(root, "config-media-host");
    apiHost.value = "api.new.example";
    apiHost.dispatchEvent(new Event("input"));
    expect(byRole(root, "config-host-notice").hidden).toBe(false);
    expect(byRole(root, "config-host-notice").textContent).toContain("先停用");
    expect(byRole(root, "config-confirm-row").hidden).toBe(false);
    const confirm = byField(root, "config-confirmed-hosts");
    expect(confirm.disabled).toBe(true);
    expect(oneByAction(root, "configure-save").disabled).toBe(true);
    oneByAction(root, "configure-save").dispatchEvent(new Event("click"));
    await settle();
    expect(configureBodies).toHaveLength(0);
    expect(byRole(root, "config-error").textContent).toContain("先停用");

    oneByAction(root, "configure-cancel").dispatchEvent(new Event("click"));
    oneByAction(root, "toggle").dispatchEvent(new Event("click"));
    await settle(8);
    expect(byRole(root, "admin-list").textContent).toContain("已停用");
    expect(byRole(root, "admin-list").textContent).not.toContain("已启用");

    oneByAction(root, "configure").dispatchEvent(new Event("click"));
    await settle(8);
    const apiHost2 = byField(root, "config-api-host");
    const mediaHost2 = byField(root, "config-media-host");
    apiHost2.value = "api.new.example";
    apiHost2.dispatchEvent(new Event("input"));
    mediaHost2.value = "media.new.example";
    mediaHost2.dispatchEvent(new Event("input"));
    const confirm2 = byField(root, "config-confirmed-hosts");
    expect(confirm2.disabled).toBe(false);
    expect(oneByAction(root, "configure-save").disabled).toBe(true);
    confirm2.checked = true;
    confirm2.dispatchEvent(new Event("change"));
    expect(oneByAction(root, "configure-save").disabled).toBe(false);
    mediaHost2.value = "media.newer.example";
    mediaHost2.dispatchEvent(new Event("input"));
    expect(confirm2.checked).toBe(false);
    expect(oneByAction(root, "configure-save").disabled).toBe(true);
    mediaHost2.value = "media.new.example";
    mediaHost2.dispatchEvent(new Event("input"));
    confirm2.checked = true;
    confirm2.dispatchEvent(new Event("change"));
    oneByAction(root, "configure-save").dispatchEvent(new Event("click"));
    await settle(8);

    expect(configureBodies).toEqual([{
      action: "configure",
      revision: 3,
      displayName: "",
      apiHost: "api.new.example",
      mediaHost: "media.new.example",
      confirmedHosts: true,
    }]);
    expect(configureBodies[0]).not.toHaveProperty("enabled");
    expect(byRole(root, "config-feedback").textContent).toContain("保持停用");
    expect(byRole(root, "admin-list").textContent).toContain("已停用");

    const apiHostAfterSave = byField(root, "config-api-host");
    apiHostAfterSave.value = "https://bad.example/path";
    apiHostAfterSave.dispatchEvent(new Event("input"));
    const confirmAfterSave = byField(root, "config-confirmed-hosts");
    confirmAfterSave.checked = true;
    confirmAfterSave.dispatchEvent(new Event("change"));
    oneByAction(root, "configure-save").dispatchEvent(new Event("click"));
    await settle();
    expect(byRole(root, "config-error").textContent).toContain("不含协议、路径、端口或通配符");
    expect(configureBodies).toHaveLength(1);
  });

  it("配置请求防串源与重复提交，保存冲突保留草稿，Esc 关闭并恢复焦点", async () => {
    const first = deferred<any>();
    const second = deferred<any>();
    const saveGate = deferred<any>();
    const listed = [
      adminPlugin({ id: "p1", name: "插件甲", enabled: false }),
      adminPlugin({ id: "p2", name: "插件乙", enabled: false, apiHost: "api.p2.example" }),
    ];
    const apiRequest = vi.fn(async (path: string, options?: any) => {
      if (path === "/api/admin/hpp" && !options) return { plugins: listed };
      if (path === "/api/admin/hpp/p1" && !options) return first.promise;
      if (path === "/api/admin/hpp/p2" && !options) return second.promise;
      if (path === "/api/admin/hpp/p2" && options?.method === "PATCH") return saveGate.promise;
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    mountHppAdmin(root, { h: fakeH, apiRequest });
    await settle();

    const configureButton = (id: string) => findAll(root, (node) =>
      node.getAttribute("data-hpp-action") === "configure" && node.getAttribute("data-plugin-id") === id
    )[0];
    const p1Button = configureButton("p1");
    p1Button.dispatchEvent(new Event("click"));
    p1Button.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest.mock.calls.filter(([path, opts]) => path === "/api/admin/hpp/p1" && !opts)).toHaveLength(1);

    const escapeLoading = new Event("keydown");
    Object.defineProperty(escapeLoading, "key", { value: "Escape" });
    byRole(root, "config-panel").dispatchEvent(escapeLoading);
    await settle();
    expect(byAction(root, "configure")).toHaveLength(2);

    configureButton("p2").dispatchEvent(new Event("click"));
    await settle();
    first.resolve({
      plugin: {
        ...listed[0],
        originalName: "甲原名",
        revision: 1,
      },
    });
    await settle();
    expect(root.textContent).not.toContain("配置“插件甲”");
    second.resolve({
      plugin: {
        ...listed[1],
        originalName: "乙原名",
        displayName: "",
        revision: 7,
      },
    });
    await settle(8);
    expect(root.textContent).toContain("配置“插件乙”");
    expect(root.textContent).not.toContain("配置“插件甲”");

    const displayName = byField(root, "config-display-name");
    displayName.value = "乙新名";
    displayName.dispatchEvent(new Event("input"));
    const save = oneByAction(root, "configure-save");
    save.dispatchEvent(new Event("click"));
    save.dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest.mock.calls.filter(([path, opts]) => path === "/api/admin/hpp/p2" && opts?.method === "PATCH")).toHaveLength(1);
    saveGate.reject({ status: 409, message: "修订号已变化" });
    await settle(8);
    expect(byRole(root, "config-error").textContent).toContain("修订号已变化");
    expect(byRole(root, "config-error").textContent).toContain("重新打开设置");
    expect(byField(root, "config-display-name").value).toBe("乙新名");
    expect(byField(root, "config-display-name").disabled).toBe(false);

    const escapePanel = new Event("keydown");
    Object.defineProperty(escapePanel, "key", { value: "Escape" });
    byRole(root, "config-panel").dispatchEvent(escapePanel);
    await settle();
    expect(() => byRole(root, "config-panel")).toThrow();
    expect(configureButton("p2").focused).toBe(true);
  });

  it("配置详情加载失败显示错误并可重新加载", async () => {
    let detailFails = true;
    const plugin = adminPlugin({ id: "p1", name: "演示插件", enabled: false });
    const detail = { ...plugin, originalName: "演示插件", displayName: "", revision: 3 };
    const apiRequest = vi.fn(async (path: string, options?: any) => {
      if (path === "/api/admin/hpp" && !options) return { plugins: [plugin] };
      if (path === "/api/admin/hpp/p1" && !options) {
        if (detailFails) throw new Error("配置详情暂不可用");
        return { plugin: detail };
      }
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    mountHppAdmin(root, { h: fakeH, apiRequest });
    await settle();
    oneByAction(root, "configure").dispatchEvent(new Event("click"));
    await settle();
    expect(byRole(root, "config-error").textContent).toContain("配置详情暂不可用");
    detailFails = false;
    oneByAction(root, "configure-retry").dispatchEvent(new Event("click"));
    await settle(8);
    expect(byField(root, "config-display-name")).toBeTruthy();
    expect(apiRequest.mock.calls.filter(([path, opts]) => path === "/api/admin/hpp/p1" && !opts)).toHaveLength(2);
  });

  it("配置面板样式支持键盘焦点与窄屏堆叠", () => {
    const css = readFileSync("public/assets/hpp-center.css", "utf8");
    const marker = css.indexOf("/* ------------------------- HPP plugin configuration");
    expect(marker).toBeGreaterThanOrEqual(0);
    const configCss = css.slice(marker);
    expect(configCss).toMatch(/\.hpp-admin-config:focus-visible\s*\{[^}]*outline:/s);
    expect(configCss).toContain("@media (max-width: 760px)");
    expect(configCss).toContain("@media (max-width: 520px)");
    expect(configCss).toContain(".hpp-config-compare {\n    grid-template-columns: 1fr;");
    expect(configCss).toContain(".hpp-admin-config .hpp-config-host-grid {\n    grid-template-columns: 1fr;");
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
    const streamButtons = byAction(root, "stream");
    expect(streamButtons).toHaveLength(1);
    expect(streamButtons[0].textContent).toContain("1080P");
    streamButtons[0].dispatchEvent(new Event("click"));
    await settle(8);
    expect(onPlay).toHaveBeenCalledTimes(2);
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
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(onPlay.mock.calls[0][0]).toMatchObject({ format: "hls", label: "1080P" });
    oneByAction(root, "stream").dispatchEvent(new Event("click"));
    await settle(8);
    expect(onPlay).toHaveBeenCalledTimes(2);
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

  it("目录型插件自动加载首页与海报署名，空查询恢复全部片单；仅搜索插件给出输入引导", async () => {
    const blenderItems = [
      {
        id: "bbb",
        title: "大雄兔 / Big Buck Bunny",
        type: "short",
        cover: "https://video.blender.org/lazy-static/thumbnails/bbb.jpg",
        year: 2008,
        tags: ["Blender", "CC BY 3.0"],
        author: { id: "bf", name: "Blender Foundation", description: "CC BY 3.0；保留完整片尾署名。" },
      },
      {
        id: "sintel",
        title: "辛特尔 / Sintel",
        type: "short",
        cover: "https://video.blender.org/lazy-static/thumbnails/sintel.jpg",
        year: 2010,
        tags: ["Blender", "CC BY 3.0"],
        author: { id: "bf", name: "Blender Foundation", description: "CC BY 3.0；保留完整片尾署名。" },
      },
      {
        id: "tos",
        title: "钢铁之泪 / Tears of Steel",
        type: "short",
        cover: "https://video.blender.org/lazy-static/thumbnails/tos.jpg",
        year: 2012,
        tags: ["Blender", "CC BY 3.0"],
        author: { id: "bf", name: "Blender Foundation", description: "CC BY 3.0；保留完整片尾署名。" },
      },
      {
        id: "cosmos",
        title: "宇宙洗衣店 / Cosmos Laundromat",
        type: "short",
        cover: "https://video.blender.org/lazy-static/thumbnails/cosmos.jpg",
        year: 2015,
        tags: ["Blender", "CC BY 3.0"],
        author: { id: "bf", name: "Blender Foundation", description: "CC BY 3.0；保留完整片尾署名。" },
      },
    ];
    const catalogClient = makeClient({
      probe: vi.fn(async () => ({
        meta: {
          id: "open-films",
          name: "Blender 开放电影",
          version: "1.0.1",
          protocol: 1,
          features: ["catalog.home", "catalog.emptyQuery", "catalog.pagination"],
        },
        capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
      })),
      search: vi.fn(async (_code: string, params: any) => ({
        items: params.query ? blenderItems.filter((item) => item.title.includes(params.query)) : blenderItems,
        next: null,
        total: params.query ? blenderItems.filter((item) => item.title.includes(params.query)).length : blenderItems.length,
      })),
    });
    const code = "export const meta = { id: 'open-films', name: 'Blender', version: '1.0.1' };";
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: "films", pluginId: "open-films", name: "Blender 开放电影", version: "1.0.1", apiHost: "", mediaHost: "video.blender.org" })] };
      if (path === "/api/hpp/films") return { code };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    const cleanup = mountHppCatalog(root, { h: fakeH, apiRequest, createClient: async () => catalogClient });
    await settle();
    oneByAction(root, "select-plugin").dispatchEvent(new Event("click"));
    await settle(12);

    expect(catalogClient.search).toHaveBeenCalledWith(
      code,
      { query: "", limit: 20 },
      { signal: expect.any(AbortSignal) },
    );
    const results = byRole(root, "results");
    expect(results.textContent).toContain("大雄兔");
    expect(results.textContent).toContain("辛特尔");
    expect(results.textContent).toContain("钢铁之泪");
    expect(results.textContent).toContain("宇宙洗衣店");
    expect(results.textContent).toContain("CC BY 3.0");
    expect(results.textContent).toContain("Blender Foundation");
    const posters = findAll(root, (node) => node.tagName === "IMG");
    expect(posters).toHaveLength(4);
    expect(posters.every((node) => (node.getAttribute("src") || "").startsWith("https://video.blender.org/"))).toBe(true);

    const searchInput = byField(root, "search");
    searchInput.value = "Bunny";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();
    expect(catalogClient.search).toHaveBeenLastCalledWith(
      code,
      { query: "Bunny", limit: 20 },
      { signal: expect.any(AbortSignal) },
    );
    expect(byRole(root, "results").textContent).toContain("大雄兔");
    expect(byRole(root, "results").textContent).not.toContain("辛特尔");

    searchInput.value = "";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();
    expect(catalogClient.search).toHaveBeenLastCalledWith(
      code,
      { query: "", limit: 20 },
      { signal: expect.any(AbortSignal) },
    );
    expect(byRole(root, "results").textContent).toContain("辛特尔");
    expect(byRole(root, "results").textContent).toContain("钢铁之泪");
    cleanup();

    const searchOnly = makeClient({
      probe: vi.fn(async () => ({
        meta: { id: "search-only", name: "仅搜索插件", version: "1.0.0", protocol: 1 },
        capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
      })),
      search: vi.fn(async () => ({ items: [{ id: "one", title: "影片" }], next: null })),
    });
    const root2 = createRoot();
    const cleanup2 = mountHppCatalog(root2, { h: fakeH, apiRequest, createClient: async () => searchOnly });
    await settle();
    oneByAction(root2, "select-plugin").dispatchEvent(new Event("click"));
    await settle(12);
    expect(searchOnly.search).not.toHaveBeenCalled();
    expect(byRole(root2, "workspace-status").textContent).toContain("仅声明关键词搜索");
    const searchInput2 = byField(root2, "search");
    searchInput2.value = "";
    oneByAction(root2, "search").dispatchEvent(new Event("click"));
    await settle();
    expect(searchOnly.search).not.toHaveBeenCalled();
    expect(byRole(root2, "search-status").textContent).toContain("请输入搜索关键词");
    searchInput2.value = "星球";
    oneByAction(root2, "search").dispatchEvent(new Event("click"));
    await settle();
    expect(searchOnly.search).toHaveBeenCalledTimes(1);
    expect(byRole(root2, "results").textContent).toContain("影片");
    cleanup2();
  });

  it("多集默认线路点集即播，支持切线、清晰度切换与失败重试，并停止旧播放", async () => {
    let failNextPlay = false;
    const onPlay = vi.fn(async (_stream: any, _context: any) => {
      if (failNextPlay) {
        failNextPlay = false;
        throw new Error("代理返回 403");
      }
    });
    const resolvePlayback = vi.fn(async (_code: string, params: any) => {
      if (params.playlistId === "line-b") {
        return {
          streams: [{ url: "https://media.example/b-720.mp4", format: "progressive", label: "720P", height: 720 }],
        };
      }
      return {
        streams: [
          { url: "https://media.example/a-1080.m3u8?token=secret", format: "hls", label: "1080P", height: 1080 },
          { url: "https://media.example/a-720.m3u8?token=secret", format: "hls", label: "720P", height: 720 },
        ],
      };
    });
    const client = makeClient({
      probe: vi.fn(async () => ({
        meta: { id: "series", name: "剧集插件", version: "1.0.0", protocol: 1 },
        capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
      })),
      search: vi.fn(async () => ({ items: [{ id: "m1", title: "连续剧" }], next: null })),
      getDetail: vi.fn(async () => ({
        id: "m1",
        title: "连续剧详情",
        playlists: [
          {
            id: "line-a",
            label: "默认线路",
            episodes: [
              { id: "a1", index: 1, title: "第 1 集" },
              { id: "a2", index: 2, title: "第 2 集" },
            ],
          },
          {
            id: "line-b",
            label: "备用线路",
            episodes: [
              { id: "b1", index: 1, title: "第 1 集" },
              { id: "b2", index: 2, title: "第 2 集" },
            ],
          },
        ],
      })),
      resolvePlayback,
    });
    const code = "export const meta = { id: 'series', name: '剧集插件', version: '1.0.0' };";
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: "series-install", name: "剧集插件" })] };
      if (path === "/api/hpp/series-install") return { code };
      throw new Error("unexpected " + path);
    });
    const onSessionReset = vi.fn();
    const root = createRoot();
    const cleanup = mountHppCatalog(root, {
      h: fakeH,
      apiRequest,
      onPlay,
      onSessionReset,
      createClient: async () => client,
    });
    await settle();
    oneByAction(root, "select-plugin").dispatchEvent(new Event("click"));
    await settle(12);

    const searchInput = byField(root, "search");
    searchInput.value = "剧";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();
    oneByAction(root, "detail").dispatchEvent(new Event("click"));
    await settle(8);
    expect(byAction(root, "episode")).toHaveLength(2);
    expect(byAction(root, "episode")[0].textContent).toBe("第 1 集");

    byAction(root, "episode")[0].dispatchEvent(new Event("click"));
    await settle(12);
    expect(resolvePlayback).toHaveBeenLastCalledWith(
      code,
      { mediaId: "m1", episodeId: "a1", playlistId: "line-a" },
      { signal: expect.any(AbortSignal) },
    );
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(onPlay.mock.calls[0][0]).toMatchObject({ label: "1080P", height: 1080 });
    const firstContext = onPlay.mock.calls[0][1];
    expect(firstContext.streams).toHaveLength(2);
    expect(firstContext.lines).toHaveLength(2);
    expect(firstContext.streamIndex).toBe(0);
    const firstStreamButtons = byAction(root, "stream");
    expect(firstStreamButtons).toHaveLength(2);
    expect(firstStreamButtons[0].className).toContain("is-selected");

    await firstContext.onSelectStream(1, 37.25);
    await settle(8);
    expect(onPlay).toHaveBeenCalledTimes(2);
    expect(onPlay.mock.calls[1][0]).toMatchObject({ label: "720P", height: 720 });
    expect(onPlay.mock.calls[1][1]).toMatchObject({ streamIndex: 1, resumeTime: 37.25 });
    expect(byAction(root, "stream")[1].className).toContain("is-selected");
    const secondContext = onPlay.mock.calls[1][1];
    expect(await firstContext.onSelectLine(1, 73.5)).toBe(false);
    expect(onPlay).toHaveBeenCalledTimes(2);

    await secondContext.onSelectLine(1, 73.5);
    await settle(12);
    expect(resolvePlayback).toHaveBeenLastCalledWith(
      code,
      { mediaId: "m1", episodeId: "b1", playlistId: "line-b" },
      { signal: expect.any(AbortSignal) },
    );
    expect(onPlay).toHaveBeenCalledTimes(3);
    expect(onPlay.mock.calls[2][1]).toMatchObject({
      lineIndex: 1,
      lineName: "备用线路",
      episodeIndex: 0,
      resumeTime: 73.5,
    });

    failNextPlay = true;
    oneByAction(root, "retry").dispatchEvent(new Event("click"));
    await settle(12);
    expect(resolvePlayback).toHaveBeenCalledTimes(3);
    expect(byRole(root, "play-error").textContent).toContain("代理返回 403");
    expect(byRole(root, "play-error").textContent).not.toContain("media.example");

    oneByAction(root, "retry").dispatchEvent(new Event("click"));
    await settle(12);
    expect(resolvePlayback).toHaveBeenCalledTimes(4);
    expect(onPlay).toHaveBeenCalledTimes(5);
    expect(byRole(root, "play-error").textContent).toBe("");
    expect(onSessionReset.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(root.textContent).not.toContain("media.example");
    expect(root.textContent).not.toContain("token=secret");
    cleanup();
    expect(client.dispose).toHaveBeenCalled();
  });

  it("播放器上下文精确保留进度，旧回调立即失效且只提交一次新的播放", async () => {
    const onPlay = vi.fn(async (_stream: any, _context: any) => undefined);
    const resolvePlayback = vi.fn(async (_code: string, params: any) => {
      if (params.playlistId === "line-b") {
        return {
          streams: [{
            url: "https://media.example/b-" + params.episodeId + ".mp4?token=secret",
            format: "progressive",
            label: "720P",
            height: 720,
          }],
        };
      }
      return {
        streams: [
          { url: "https://media.example/a-1080.m3u8?token=secret", format: "hls", label: "1080P", height: 1080 },
          { url: "https://media.example/a-720.m3u8?token=secret", format: "hls", label: "720P", height: 720 },
        ],
      };
    });
    const client = makeClient({
      probe: vi.fn(async () => ({
        meta: { id: "precision", name: "进度插件", version: "1.0.0", protocol: 1 },
        capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
      })),
      search: vi.fn(async () => ({ items: [{ id: "m1", title: "进度剧" }], next: null })),
      getDetail: vi.fn(async () => ({
        id: "m1",
        title: "进度剧详情",
        playlists: [
          {
            id: "line-a",
            label: "主线路",
            episodes: [
              { id: "a1", index: 1, title: "第 1 集" },
              { id: "a2", index: 2, title: "第 2 集" },
            ],
          },
          {
            id: "line-b",
            label: "备用线路",
            episodes: [
              { id: "b2", index: 2, title: "第 2 集" },
              { id: "b1", index: 0, episodeNumber: 1, title: "第 1 集" },
            ],
          },
        ],
      })),
      resolvePlayback,
    });
    const code = "export const meta = { id: 'precision', name: '进度插件', version: '1.0.0' };";
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: "precision-install", name: "进度插件" })] };
      if (path === "/api/hpp/precision-install") return { code };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    const cleanup = mountHppCatalog(root, {
      h: fakeH,
      apiRequest,
      onPlay,
      createClient: async () => client,
    });
    await settle();
    oneByAction(root, "select-plugin").dispatchEvent(new Event("click"));
    await settle(12);
    const searchInput = byField(root, "search");
    searchInput.value = "进度";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();
    oneByAction(root, "detail").dispatchEvent(new Event("click"));
    await settle(8);
    byAction(root, "episode")[0].dispatchEvent(new Event("click"));
    await settle(12);

    expect(onPlay).toHaveBeenCalledTimes(1);
    const firstContext = onPlay.mock.calls[0][1];
    expect(firstContext.resumeTime).toBe(0);

    await firstContext.onSelectStream(1, 37.25);
    await settle(8);
    expect(onPlay).toHaveBeenCalledTimes(2);
    const secondContext = onPlay.mock.calls[1][1];
    expect(secondContext).toMatchObject({
      streamIndex: 1,
      episodeIndex: 0,
      lineIndex: 0,
      resumeTime: 37.25,
    });
    expect(await firstContext.onSelectStream(0, 12)).toBe(false);
    expect(await firstContext.onSelectLine(1, 12)).toBe(false);
    expect(await firstContext.onRetry(12)).toBe(false);
    expect(onPlay).toHaveBeenCalledTimes(2);

    await secondContext.onSelectLine(1, 73.125);
    await settle(12);
    expect(resolvePlayback).toHaveBeenLastCalledWith(
      code,
      { mediaId: "m1", episodeId: "b1", playlistId: "line-b" },
      { signal: expect.any(AbortSignal) },
    );
    expect(onPlay).toHaveBeenCalledTimes(3);
    const thirdContext = onPlay.mock.calls[2][1];
    expect(thirdContext).toMatchObject({
      lineIndex: 1,
      episodeIndex: 1,
      episode: "b1",
      resumeTime: 73.125,
      streamIndex: 0,
    });
    expect(await secondContext.onEnded()).toBe(false);
    expect(onPlay).toHaveBeenCalledTimes(3);

    const resolvesBeforeRetry = resolvePlayback.mock.calls.length;
    await thirdContext.onRetry(52.75);
    await settle(12);
    expect(resolvePlayback).toHaveBeenCalledTimes(resolvesBeforeRetry + 1);
    expect(onPlay).toHaveBeenCalledTimes(4);
    const fourthContext = onPlay.mock.calls[3][1];
    expect(fourthContext).toMatchObject({
      lineIndex: 1,
      episodeIndex: 1,
      resumeTime: 52.75,
      streamIndex: 0,
    });
    expect(await thirdContext.onRetry(80)).toBe(false);
    expect(await thirdContext.onSelectStream(0, 80)).toBe(false);
    expect(onPlay).toHaveBeenCalledTimes(4);
    cleanup();
    expect(client.dispose).toHaveBeenCalled();
  });

  it("自然结束仅续播一次并继续下一集，末集停止", async () => {
    const onPlay = vi.fn(async (_stream: any, _context: any) => undefined);
    const resolvePlayback = vi.fn(async (_code: string, params: any) => ({
      streams: [{
        url: "https://media.example/" + params.episodeId + ".mp4?token=secret",
        format: "progressive",
        label: "1080P",
        height: 1080,
      }],
    }));
    const client = makeClient({
      probe: vi.fn(async () => ({
        meta: { id: "continue", name: "连播插件", version: "1.0.0", protocol: 1 },
        capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
      })),
      search: vi.fn(async () => ({ items: [{ id: "m1", title: "连播剧" }], next: null })),
      getDetail: vi.fn(async () => ({
        id: "m1",
        title: "连播剧详情",
        playlists: [{
          id: "line-a",
          label: "主线路",
          episodes: [
            { id: "a1", index: 1, title: "第 1 集" },
            { id: "a2", index: 2, title: "第 2 集" },
          ],
        }],
      })),
      resolvePlayback,
    });
    const code = "export const meta = { id: 'continue', name: '连播插件', version: '1.0.0' };";
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: "continue-install", name: "连播插件" })] };
      if (path === "/api/hpp/continue-install") return { code };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    const cleanup = mountHppCatalog(root, {
      h: fakeH,
      apiRequest,
      onPlay,
      createClient: async () => client,
    });
    await settle();
    oneByAction(root, "select-plugin").dispatchEvent(new Event("click"));
    await settle(12);
    const searchInput = byField(root, "search");
    searchInput.value = "连播";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();
    oneByAction(root, "detail").dispatchEvent(new Event("click"));
    await settle(8);
    byAction(root, "episode")[0].dispatchEvent(new Event("click"));
    await settle(12);

    expect(onPlay).toHaveBeenCalledTimes(1);
    const firstContext = onPlay.mock.calls[0][1];
    const continued = firstContext.onEnded();
    const duplicate = firstContext.onEnded();
    expect(await duplicate).toBe(false);
    expect(await continued).toBe(true);
    await settle(12);
    expect(onPlay).toHaveBeenCalledTimes(2);
    expect(resolvePlayback).toHaveBeenLastCalledWith(
      code,
      { mediaId: "m1", episodeId: "a2", playlistId: "line-a" },
      { signal: expect.any(AbortSignal) },
    );
    const secondContext = onPlay.mock.calls[1][1];
    expect(secondContext).toMatchObject({ episodeIndex: 1, episodeName: "第 2 集", resumeTime: 0 });
    expect(await firstContext.onEnded()).toBe(false);
    expect(onPlay).toHaveBeenCalledTimes(2);

    const resolvesAtLastEpisode = resolvePlayback.mock.calls.length;
    expect(await secondContext.onEnded()).toBe(false);
    await settle(8);
    expect(resolvePlayback).toHaveBeenCalledTimes(resolvesAtLastEpisode);
    expect(onPlay).toHaveBeenCalledTimes(2);
    cleanup();
    expect(client.dispose).toHaveBeenCalled();
  });

  it("切线无法匹配同集时提示手动选择，禁止按数组位置错集", async () => {
    const onPlay = vi.fn(async (_stream: any, _context: any) => undefined);
    const resolvePlayback = vi.fn(async (_code: string, params: any) => ({
      streams: [{
        url: "https://media.example/" + params.episodeId + ".mp4?token=secret",
        format: "progressive",
        label: "1080P",
        height: 1080,
      }],
    }));
    const client = makeClient({
      probe: vi.fn(async () => ({
        meta: { id: "nomatch", name: "错集防护插件", version: "1.0.0", protocol: 1 },
        capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
      })),
      search: vi.fn(async () => ({ items: [{ id: "m1", title: "错集防护剧" }], next: null })),
      getDetail: vi.fn(async () => ({
        id: "m1",
        title: "错集防护详情",
        playlists: [
          {
            id: "line-a",
            label: "主线路",
            episodes: [
              { id: "a1", index: 1, title: "第 1 集" },
              { id: "a2", index: 2, title: "第 2 集" },
            ],
          },
          {
            id: "line-b",
            label: "花絮线路",
            episodes: [
              { id: "c1", index: 1, title: "幕后花絮" },
              { id: "c2", index: 2, title: "导演访谈" },
            ],
          },
        ],
      })),
      resolvePlayback,
    });
    const code = "export const meta = { id: 'nomatch', name: '错集防护插件', version: '1.0.0' };";
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: "nomatch-install", name: "错集防护插件" })] };
      if (path === "/api/hpp/nomatch-install") return { code };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    const cleanup = mountHppCatalog(root, {
      h: fakeH,
      apiRequest,
      onPlay,
      createClient: async () => client,
    });
    await settle();
    oneByAction(root, "select-plugin").dispatchEvent(new Event("click"));
    await settle(12);
    const searchInput = byField(root, "search");
    searchInput.value = "错集";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();
    oneByAction(root, "detail").dispatchEvent(new Event("click"));
    await settle(8);
    byAction(root, "episode")[0].dispatchEvent(new Event("click"));
    await settle(12);

    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(resolvePlayback).toHaveBeenCalledTimes(1);
    const firstContext = onPlay.mock.calls[0][1];
    expect(await firstContext.onSelectLine(1, 45.5)).toBe(false);
    await settle(8);
    expect(resolvePlayback).toHaveBeenCalledTimes(1);
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(byRole(root, "detail-status").textContent).toContain("手动选择分集");
    expect(byAction(root, "line")[1].className).toContain("is-selected");
    expect(byAction(root, "episode").map((node) => node.textContent)).toEqual(["幕后花絮", "导演访谈"]);
    expect(root.textContent).not.toContain("media.example");
    expect(await firstContext.onSelectStream(0, 10)).toBe(false);

    byAction(root, "episode")[1].dispatchEvent(new Event("click"));
    await settle(8);
    expect(resolvePlayback).toHaveBeenLastCalledWith(
      code,
      { mediaId: "m1", episodeId: "c2", playlistId: "line-b" },
      { signal: expect.any(AbortSignal) },
    );
    expect(onPlay).toHaveBeenCalledTimes(1);
    oneByAction(root, "stream").dispatchEvent(new Event("click"));
    await settle(12);
    expect(onPlay).toHaveBeenCalledTimes(2);
    expect(onPlay.mock.calls[1][1]).toMatchObject({
      lineIndex: 1,
      episodeIndex: 1,
      episodeName: "导演访谈",
      resumeTime: 0,
    });
    cleanup();
    expect(client.dispose).toHaveBeenCalled();
  });

  it("导航桥接：安全快照与恢复会重新解析授权，恢复期间不触发步骤钩子", async () => {
    const code = "export const meta = { id: 'bridge', name: '桥接插件', version: '1.0.0' };";
    const probe = vi.fn(async () => ({
      meta: {
        id: "bridge",
        name: "桥接插件",
        version: "1.0.0",
        protocol: 1,
        features: ["catalog.home", "catalog.emptyQuery", "catalog.pagination"],
      },
      capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
    }));
    const detail = {
      id: "m1",
      title: "影片详情",
      description: "桥接恢复用简介",
      playlists: [{ id: "main", label: "正片", episodes: [{ id: "e1", index: 1, title: "第 1 集" }] }],
    };
    const client1 = makeClient({
      probe,
      search: vi.fn(async () => ({ items: [{ id: "m1", title: "桥接影片" }], next: null })),
      getDetail: vi.fn(async () => detail),
      resolvePlayback: vi.fn(async () => ({
        streams: [{
          url: "https://media.example/private.m3u8?token=secret-token",
          format: "hls",
          label: "1080P",
          height: 1080,
          headers: { Authorization: "Bearer should-not-leak" },
        }],
      })),
    });
    const onPlay1 = vi.fn(async () => undefined);
    const apiRequest1 = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: "bridge-install", name: "桥接插件" })] };
      if (path === "/api/hpp/bridge-install") return { code };
      throw new Error("unexpected " + path);
    });
    const bridge1: any = {
      active: true,
      setPlugins: vi.fn(),
      beforeStep: vi.fn(),
      afterStep: vi.fn(),
    };
    const root1 = createRoot();
    const cleanup1 = mountHppCatalog(root1, {
      h: fakeH,
      apiRequest: apiRequest1,
      onPlay: onPlay1,
      createClient: async () => client1,
      catalog: bridge1,
    });
    await settle(8);
    expect(bridge1.setPlugins).toHaveBeenCalled();

    await bridge1.choose("bridge-install");
    await settle(8);
    expect(client1.search).toHaveBeenCalledWith(
      code,
      { query: "", limit: 20 },
      { signal: expect.any(AbortSignal) },
    );
    expect(bridge1.beforeStep).toHaveBeenCalledTimes(1);
    expect(bridge1.afterStep).toHaveBeenCalledTimes(1);

    await bridge1.search("Bunny");
    await settle(4);
    expect(bridge1.beforeStep).toHaveBeenCalledTimes(2);
    expect(bridge1.afterStep).toHaveBeenCalledTimes(2);
    oneByAction(root1, "detail").dispatchEvent(new Event("click"));
    await settle(8);
    expect(bridge1.beforeStep).toHaveBeenCalledTimes(3);
    expect(bridge1.afterStep).toHaveBeenCalledTimes(3);
    oneByAction(root1, "episode").dispatchEvent(new Event("click"));
    await settle(12);
    expect(onPlay1).toHaveBeenCalledTimes(1);
    expect(bridge1.beforeStep).toHaveBeenCalledTimes(4);
    expect(bridge1.afterStep).toHaveBeenCalledTimes(4);

    const snapshot = bridge1.capturePlugin();
    expect(snapshot).toEqual({
      v: 1,
      kind: "hpp",
      pluginId: "bridge-install",
      searched: true,
      query: "Bunny",
      page: 1,
      detailId: "m1",
      lineIndex: 0,
      episodeIndex: 0,
      view: "playback",
      streamIndex: 0,
    });
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("secret-token");
    expect(serialized).not.toContain("Authorization");
    expect(serialized).not.toContain("headers");
    expect(serialized).not.toContain("lease");
    cleanup1();

    const client2 = makeClient({
      probe,
      search: vi.fn(async () => ({ items: [{ id: "m1", title: "桥接影片" }], next: null })),
      getDetail: vi.fn(async () => detail),
      resolvePlayback: vi.fn(async () => ({
        streams: [{
          url: "https://media2.example/fresh.m3u8?token=fresh-token",
          format: "hls",
          label: "1080P",
          height: 1080,
        }],
      })),
    });
    const onPlay2 = vi.fn(async (_stream: any, _context: any) => undefined);
    const apiRequest2 = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: "bridge-install", name: "桥接插件" })] };
      if (path === "/api/hpp/bridge-install") return { code };
      throw new Error("unexpected " + path);
    });
    const bridge2: any = {
      active: true,
      setPlugins: vi.fn(),
      beforeStep: vi.fn(),
      afterStep: vi.fn(),
    };
    const root2 = createRoot();
    const cleanup2 = mountHppCatalog(root2, {
      h: fakeH,
      apiRequest: apiRequest2,
      onPlay: onPlay2,
      createClient: async () => client2,
      catalog: bridge2,
    });
    await settle(8);
    const restored = await bridge2.restorePlugin(snapshot);
    await settle(12);
    expect(restored).toBe(true);
    expect(bridge2.beforeStep).not.toHaveBeenCalled();
    expect(bridge2.afterStep).not.toHaveBeenCalled();
    expect(client2.search).toHaveBeenCalledWith(
      code,
      { query: "Bunny", limit: 20 },
      { signal: expect.any(AbortSignal) },
    );
    expect(client2.getDetail).toHaveBeenCalledWith(code, { id: "m1" }, { signal: expect.any(AbortSignal) });
    expect(client2.resolvePlayback).toHaveBeenCalledWith(
      code,
      { mediaId: "m1", episodeId: "e1", playlistId: "main" },
      { signal: expect.any(AbortSignal) },
    );
    expect(onPlay2).toHaveBeenCalledTimes(1);
    expect(onPlay2.mock.calls[0][0].url).toContain("media2.example/fresh.m3u8");
    expect(onPlay2.mock.calls[0][0].url).not.toContain("media.example/private");
    expect(byRole(root2, "detail").textContent).toContain("影片详情");
    expect(root2.textContent).not.toContain("media2.example");
    expect(root2.textContent).not.toContain("fresh-token");
    const restoredSnapshot = bridge2.capturePlugin();
    expect(JSON.stringify(restoredSnapshot)).not.toContain("fresh-token");
    expect(JSON.stringify(restoredSnapshot)).not.toContain("https://");

    await bridge2.search("Other");
    await settle(4);
    expect(bridge2.beforeStep).toHaveBeenCalledTimes(1);
    expect(bridge2.afterStep).toHaveBeenCalledTimes(1);
    cleanup2();
  });

  it("导航桥接恢复搜索分页时会重放游标，且不把游标或请求写入快照", async () => {
    const code = "export const meta = { id: 'paged', name: '分页插件', version: '1.0.0' };";
    const probe = vi.fn(async () => ({
      meta: {
        id: "paged",
        name: "分页插件",
        version: "1.0.0",
        protocol: 1,
        features: ["catalog.home", "catalog.emptyQuery", "catalog.pagination"],
      },
      capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
    }));
    const search = vi.fn(async (_code: string, params: any) => {
      if (params.query === "") return { items: [{ id: "home", title: "首页影片" }], next: null };
      if (params.cursor === "c2") return { items: [{ id: "m3", title: "影片三" }], next: null };
      return {
        items: [{ id: "m1", title: "影片一" }, { id: "m2", title: "影片二" }],
        next: "c2",
      };
    });
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: "paged-install", name: "分页插件" })] };
      if (path === "/api/hpp/paged-install") return { code };
      throw new Error("unexpected " + path);
    });
    const bridge1: any = { active: true, setPlugins: vi.fn(), beforeStep: vi.fn(), afterStep: vi.fn() };
    const root1 = createRoot();
    const cleanup1 = mountHppCatalog(root1, {
      h: fakeH,
      apiRequest,
      createClient: async () => makeClient({ probe, search, getDetail: vi.fn(), resolvePlayback: vi.fn() }),
      catalog: bridge1,
    });
    await settle(8);
    await bridge1.choose("paged-install");
    await settle(4);
    await bridge1.search("剧");
    await settle(4);
    expect(byRole(root1, "results").textContent).toContain("影片一");
    oneByAction(root1, "next-page").dispatchEvent(new Event("click"));
    await settle(4);
    expect(byRole(root1, "results").textContent).toContain("影片三");
    expect(byRole(root1, "page-status").textContent).toBe("第 2 页");
    const snapshot = bridge1.capturePlugin();
    expect(snapshot).toEqual({
      v: 1,
      kind: "hpp",
      pluginId: "paged-install",
      searched: true,
      query: "剧",
      page: 2,
      view: "list",
    });
    expect(JSON.stringify(snapshot)).not.toContain("c2");
    cleanup1();

    const search2 = vi.fn(search.getMockImplementation());
    const bridge2: any = { active: true, setPlugins: vi.fn(), beforeStep: vi.fn(), afterStep: vi.fn() };
    const root2 = createRoot();
    const cleanup2 = mountHppCatalog(root2, {
      h: fakeH,
      apiRequest,
      createClient: async () => makeClient({ probe, search: search2, getDetail: vi.fn(), resolvePlayback: vi.fn() }),
      catalog: bridge2,
    });
    await settle(8);
    expect(await bridge2.restorePlugin(snapshot)).toBe(true);
    await settle(4);
    expect(bridge2.beforeStep).not.toHaveBeenCalled();
    expect(bridge2.afterStep).not.toHaveBeenCalled();
    expect(search2).toHaveBeenNthCalledWith(
      1,
      code,
      { query: "剧", limit: 20 },
      { signal: expect.any(AbortSignal) },
    );
    expect(search2).toHaveBeenNthCalledWith(
      2,
      code,
      { query: "剧", limit: 20, cursor: "c2" },
      { signal: expect.any(AbortSignal) },
    );
    expect(byRole(root2, "page-status").textContent).toBe("第 2 页");
    expect(byRole(root2, "results").textContent).toContain("影片三");
    expect(bridge2.capturePlugin()).toMatchObject({ page: 2, query: "剧", view: "list" });
    cleanup2();
  });

  it("海报仅允许安装声明的精确媒体主机或 API 主机，拒绝其他 HTTPS 主机、子域、凭据和端口", async () => {
    const images = [
      { id: "media-ok", title: "媒体主机海报", cover: "https://media.example/poster-a.jpg" },
      { id: "api-ok", title: "API 主机海报", cover: "https://api.example/poster-b.png" },
      { id: "evil", title: "恶意主机海报", cover: "https://evil.example/poster.jpg" },
      { id: "sub", title: "子域海报", cover: "https://img.media.example/poster.jpg" },
      { id: "port", title: "非标准端口海报", cover: "https://media.example:8443/poster.jpg" },
      { id: "creds", title: "带凭据海报", cover: "https://user:pass@media.example/poster.jpg" },
      { id: "suffix", title: "后缀伪造海报", cover: "https://media.example.evil.test/poster.jpg" },
      { id: "insecure", title: "HTTP 海报", cover: "http://media.example/poster.jpg" },
    ];
    const client = makeClient({
      probe: vi.fn(async () => ({
        meta: {
          id: "host.plugin",
          name: "主机校验插件",
          version: "1.0.0",
          protocol: 1,
          features: ["catalog.home", "catalog.emptyQuery"],
        },
        capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
      })),
      search: vi.fn(async () => ({ items: images, next: null })),
      getDetail: vi.fn(async () => ({
        id: "evil",
        title: "恶意详情海报",
        cover: "https://evil.example/detail.jpg",
        playlists: [{ id: "main", label: "正片", episodes: [{ id: "e1", index: 1, title: "第 1 集" }] }],
      })),
    });
    const code = "export const meta = { id: 'host.plugin', name: '主机校验插件', version: '1.0.0' };";
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") {
        return {
          plugins: [catalogPlugin({
            id: "host-install",
            pluginId: "host.plugin",
            name: "主机校验插件",
            mediaHost: "media.example",
            apiHost: "api.example",
          })],
        };
      }
      if (path === "/api/hpp/host-install") return { code };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    const cleanup = mountHppCatalog(root, { h: fakeH, apiRequest, createClient: async () => client });
    await settle(8);
    oneByAction(root, "select-plugin").dispatchEvent(new Event("click"));
    await settle(12);

    expect(byRole(root, "results").textContent).toContain("媒体主机海报");
    expect(byRole(root, "results").textContent).toContain("恶意主机海报");
    const posters = findAll(root, (node) => node.tagName === "IMG");
    expect(posters).toHaveLength(2);
    expect(posters.map((node) => node.getAttribute("src"))).toEqual([
      "https://media.example/poster-a.jpg",
      "https://api.example/poster-b.png",
    ]);

    const evilDetailButton = findAll(root, (node) =>
      node.tagName === "BUTTON" && node.getAttribute("data-hpp-action") === "detail"
      && (node.getAttribute("aria-label") || "").includes("恶意主机海报"))[0];
    expect(evilDetailButton).toBeTruthy();
    evilDetailButton!.dispatchEvent(new Event("click"));
    await settle(8);
    expect(byRole(root, "detail").textContent).toContain("恶意详情海报");
    const detailImages = findAll(byRole(root, "detail"), (node) => node.tagName === "IMG");
    expect(detailImages).toEqual([]);
    const allSources = findAll(root, (node) => node.tagName === "IMG")
      .map((node) => node.getAttribute("src") || "");
    expect(allSources.every((src) => src.startsWith("https://media.example/") || src.startsWith("https://api.example/"))).toBe(true);
    cleanup();

    const emptyHostClient = makeClient({
      probe: vi.fn(async () => ({
        meta: { id: "empty.host", name: "无主机插件", version: "1.0.0", protocol: 1, features: ["catalog.home"] },
        capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
      })),
      search: vi.fn(async () => ({ items: [{ id: "x", title: "无声明主机海报", cover: "https://media.example/x.jpg" }], next: null })),
    });
    const emptyHostApi = vi.fn(async (path: string) => {
      if (path === "/api/hpp") {
        return {
          plugins: [catalogPlugin({
            id: "empty-host-install",
            pluginId: "empty.host",
            name: "无主机插件",
            mediaHost: "",
            apiHost: "",
          })],
        };
      }
      if (path === "/api/hpp/empty-host-install") return { code: "export const meta = { id: 'empty.host', name: '无主机插件', version: '1.0.0' };" };
      throw new Error("unexpected " + path);
    });
    const root2 = createRoot();
    const cleanup2 = mountHppCatalog(root2, { h: fakeH, apiRequest: emptyHostApi, createClient: async () => emptyHostClient });
    await settle(8);
    oneByAction(root2, "select-plugin").dispatchEvent(new Event("click"));
    await settle(12);
    expect(findAll(root2, (node) => node.tagName === "IMG")).toEqual([]);
    cleanup2();
  });

  it("兼容旧版未声明 features 的 open-films，但必须精确匹配 ID 与官方媒体主机", async () => {
    const legacyItem = {
      id: "bbb",
      title: "大雄兔 / Big Buck Bunny",
      type: "short",
      cover: "https://video.blender.org/lazy-static/thumbnails/bbb.jpg",
      tags: ["Blender", "CC BY 3.0"],
      author: { id: "bf", name: "Blender Foundation", description: "CC BY 3.0；保留署名。" },
    };
    const legacyClient = makeClient({
      probe: vi.fn(async () => ({
        meta: { id: "open-films", name: "Blender 开放电影", version: "1.0.0", protocol: 1 },
        capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
      })),
      search: vi.fn(async () => ({ items: [legacyItem], next: null })),
    });
    const legacyCode = "export const meta = { id: 'open-films', name: 'Blender 开放电影', version: '1.0.0' };";
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") {
        return {
          plugins: [catalogPlugin({
            id: "legacy-open-films",
            pluginId: "open-films",
            name: "Blender 开放电影",
            version: "1.0.0",
            apiHost: "",
            mediaHost: "video.blender.org",
          })],
        };
      }
      if (path === "/api/hpp/legacy-open-films") return { code: legacyCode };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    const cleanup = mountHppCatalog(root, { h: fakeH, apiRequest, createClient: async () => legacyClient });
    await settle(8);
    oneByAction(root, "select-plugin").dispatchEvent(new Event("click"));
    await settle(12);
    expect(legacyClient.search).toHaveBeenCalledWith(
      legacyCode,
      { query: "", limit: 20 },
      { signal: expect.any(AbortSignal) },
    );
    expect(byRole(root, "results").textContent).toContain("大雄兔");
    const images = findAll(root, (node) => node.tagName === "IMG");
    expect(images).toHaveLength(1);
    expect(images[0].getAttribute("src")).toBe("https://video.blender.org/lazy-static/thumbnails/bbb.jpg");
    cleanup();

    const mismatchClient = makeClient({
      probe: vi.fn(async () => ({
        meta: { id: "open-films", name: "Blender 开放电影", version: "1.0.0", protocol: 1 },
        capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
      })),
      search: vi.fn(async () => ({ items: [legacyItem], next: null })),
    });
    const mismatchApi = vi.fn(async (path: string) => {
      if (path === "/api/hpp") {
        return {
          plugins: [catalogPlugin({
            id: "mismatch-open-films",
            pluginId: "open-films",
            name: "Blender 开放电影",
            version: "1.0.0",
            apiHost: "",
            mediaHost: "cdn.example",
          })],
        };
      }
      if (path === "/api/hpp/mismatch-open-films") return { code: legacyCode };
      throw new Error("unexpected " + path);
    });
    const root2 = createRoot();
    const cleanup2 = mountHppCatalog(root2, { h: fakeH, apiRequest: mismatchApi, createClient: async () => mismatchClient });
    await settle(8);
    oneByAction(root2, "select-plugin").dispatchEvent(new Event("click"));
    await settle(12);
    expect(mismatchClient.search).not.toHaveBeenCalled();
    expect(byRole(root2, "workspace-status").textContent).toContain("仅声明关键词搜索");
    const searchInput = byField(root2, "search");
    searchInput.value = "Bunny";
    oneByAction(root2, "search").dispatchEvent(new Event("click"));
    await settle();
    expect(mismatchClient.search).toHaveBeenCalledTimes(1);
    expect(findAll(root2, (node) => node.tagName === "IMG")).toEqual([]);
    cleanup2();
  });

  it("详情收藏、追剧、TMDB/IMDb 标识与播放上下文接通统一片库", async () => {
    const rows = new Map<string, any>();
    const sync = {
      list(kind: string) {
        return [...rows.values()].filter((row) => row.kind === kind).map((row) => structuredClone(row.value));
      },
      put(kind: string, value: any) {
        rows.set(`${kind}/${value.id}`, { kind, value: structuredClone(value) });
        return true;
      },
      remove(kind: string, id: string) { rows.delete(`${kind}/${id}`); },
    };
    const library = createVodLibrary({ sync, now: () => 5000 });
    const code = "export const meta = { id: 'demo', name: 'Demo', version: '1' };";
    const client = makeClient({
      search: vi.fn(async () => ({ items: [{ id: "m1", title: "收藏影片", year: 2026, type: "movie" }], next: null })),
      getDetail: vi.fn(async () => ({
        id: "m1",
        title: "收藏影片",
        year: 2026,
        type: "movie",
        score: 8.4,
        playlists: [{
          id: "line-a",
          label: "线路甲",
          episodes: [{ id: "e1", index: 1, episodeNumber: 1, title: "第 1 集" }],
        }],
      })),
      resolvePlayback: vi.fn(async () => ({
        streams: [{ format: "hls", label: "1080P", url: "https://media.example/v.m3u8" }],
      })),
    });
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: "on", name: "演示插件" })] };
      if (path === "/api/hpp/on") return { code };
      if (path.startsWith("/api/vod/meta/hpp")) {
        return {
          enabled: true,
          matched: true,
          meta: {
            tmdbId: 55,
            mediaType: "movie",
            title: "收藏影片",
            rating: 7.6,
            imdbId: "tt1234567",
          },
        };
      }
      throw new Error("unexpected " + path);
    });
    const onPlay = vi.fn(async (_stream: any, _context: any) => undefined);
    const root = createRoot();
    const cleanup = mountHppCatalog(root, {
      h: fakeH,
      apiRequest,
      createClient: async () => client,
      library,
      onPlay,
    });
    await settle();
    oneByAction(root, "select-plugin").dispatchEvent(new Event("click"));
    await settle(8);
    const searchInput = byField(root, "search");
    searchInput.value = "收藏";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();
    oneByAction(root, "detail").dispatchEvent(new Event("click"));
    await settle(12);

    expect(root.textContent).toContain("★ 8.4 片源评分");
    expect(root.textContent).toContain("TMDB 评分 7.6");
    expect(root.textContent).toContain("IMDb 条目");
    expect(root.textContent).not.toContain("IMDb 评分");

    oneByAction(root, "favorite").dispatchEvent(new Event("click"));
    await settle();
    const favorite = library.favorites()[0];
    expect(favorite.workId).toBe("tmdb:movie:55");
    expect(favorite.externalIds).toMatchObject({ tmdbId: 55, imdbId: "tt1234567" });
    expect(favorite.sources[0]).toMatchObject({ sourceType: "hpp", sourceId: "on", itemId: "m1" });

    oneByAction(root, "follow").dispatchEvent(new Event("click"));
    await settle();
    expect(library.findFavorite(favorite)?.tracking).toBe(true);

    oneByAction(root, "episode").dispatchEvent(new Event("click"));
    await settle(8);
    // 0.9.1.1 默认线路且单集单流时，点击分集即一键播放；同时携带 0.9.1.2 片库上下文。
    expect(onPlay).toHaveBeenCalledTimes(1);
    const context = onPlay.mock.calls[0]?.[1] as any;
    expect(context).toBeTruthy();
    expect(context.work.workId).toBe("tmdb:movie:55");
    expect(context.source).toMatchObject({ sourceType: "hpp", sourceId: "on", itemId: "m1" });
    expect(context.episodeInfo).toMatchObject({ index: 0, episodeNumber: 1, label: "第 1 集" });
    expect(context.resumeTime).toBe(0);

    expect(library.recordPlayback(context, { time: 90, duration: 1200, completed: false })).toBeTruthy();
    oneByAction(root, "episode").dispatchEvent(new Event("click"));
    await settle(8);
    expect(byAction(root, "resume")).toHaveLength(1);
    expect(oneByAction(root, "resume").textContent).toBe("继续观看");
    expect(onPlay).toHaveBeenCalledTimes(2);
    expect((onPlay.mock.calls.at(-1)?.[1] as any)?.resumeTime).toBe(90);

    cleanup();
  });

  it("卸载保留收藏，重新选源预填搜索并在详情显式绑定", async () => {
    const rows = new Map<string, any>();
    const sync = {
      list(kind: string) {
        return [...rows.values()].filter((row) => row.kind === kind).map((row) => structuredClone(row.value));
      },
      put(kind: string, value: any) {
        rows.set(`${kind}/${value.id}`, { kind, value: structuredClone(value) });
        return true;
      },
      remove(kind: string, id: string) { rows.delete(`${kind}/${id}`); },
    };
    const library = createVodLibrary({ sync, now: () => 6000 });
    const oldRef = hppSourceRef({ id: "gone", pluginId: "old.plugin", name: "旧插件" }, "m1");
    const oldWork = library.makeWork({ id: "m1", name: "保留影片", year: 2024, type: "movie" }, oldRef);
    library.saveFavorite(oldWork, { source: oldRef, groups: ["保留"] });

    const code = "export const meta = { id: 'demo', name: 'Demo', version: '1' };";
    const client = makeClient({
      search: vi.fn(async () => ({ items: [{ id: "m9", title: "保留影片", year: 2024, type: "movie" }], next: null })),
      getDetail: vi.fn(async () => ({
        id: "m9",
        title: "保留影片",
        year: 2024,
        type: "movie",
        playlists: [{ id: "new-line", label: "新线路", episodes: [{ id: "e9", index: 1, title: "正片" }] }],
      })),
    });
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: "newp", name: "新插件" })] };
      if (path === "/api/hpp/newp") return { code };
      if (path.startsWith("/api/vod/meta/hpp")) return { enabled: true, matched: false };
      throw new Error("unexpected " + path);
    });
    const bridge: any = { active: true, setPlugins() {} };
    const root = createRoot();
    const cleanup = mountHppCatalog(root, {
      h: fakeH,
      apiRequest,
      createClient: async () => client,
      library,
      catalog: bridge,
    });
    await settle();

    expect(await bridge.openRecord(library.favorites()[0], { pluginId: "gone" })).toBe(false);
    expect(root.textContent).toContain("已卸载或停用");
    expect(library.favorites()).toHaveLength(1);

    await bridge.choose("newp");
    await settle(8);
    expect(byField(root, "search").value).toBe("保留影片");
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();
    oneByAction(root, "detail").dispatchEvent(new Event("click"));
    await settle(8);
    expect(byAction(root, "bind")).toHaveLength(1);
    oneByAction(root, "bind").dispatchEvent(new Event("click"));
    await settle();

    expect(library.favorites()).toHaveLength(1);
    const rebound = library.findFavorite({ sources: [{ sourceType: "hpp", sourceId: "newp", itemId: "m9" }] });
    expect(rebound?.workId).toBe(oldWork.workId);
    expect(rebound?.groups).toContain("保留");
    expect(rebound?.sources.some((ref: any) => ref.sourceId === "newp")).toBe(true);
    cleanup();
  });

  it("列表结果复用普通片源卡片并由整卡进入详情，详情海报与署名保持原样", async () => {
    const client = makeClient({
      search: vi.fn(async () => ({
        items: [
          {
            id: "m1",
            title: "影片一",
            year: 2026,
            type: "movie",
            cover: "https://media.example/poster-a.jpg",
            author: { name: "作者甲", description: "CC BY 4.0" },
          },
          {
            id: "m2",
            title: "影片二",
            year: 2025,
            type: "series",
          },
        ],
        next: null,
      })),
      getDetail: vi.fn(async () => ({
        id: "m1",
        title: "影片一",
        cover: "https://media.example/poster-a.jpg",
        description: "保留的简介",
        author: { name: "作者甲", description: "完整署名" },
        playlists: [{ id: "main", label: "正片", episodes: [{ id: "e1", index: 1, title: "正片" }] }],
      })),
    });
    const code = "export const meta = { id: 'demo', name: 'Demo', version: '1' };";
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: "cardp", name: "卡片插件" })] };
      if (path === "/api/hpp/cardp") return { code };
      throw new Error("unexpected " + path);
    });
    const root = createRoot();
    const cleanup = mountHppCatalog(root, { h: fakeH, apiRequest, createClient: async () => client });
    await settle();
    oneByAction(root, "select-plugin").dispatchEvent(new Event("click"));
    await settle(8);
    const searchInput = byField(root, "search");
    searchInput.value = "影片";
    oneByAction(root, "search").dispatchEvent(new Event("click"));
    await settle();

    const results = byRole(root, "results");
    expect(results.className.split(/\s+/)).toEqual(expect.arrayContaining(["vgrid", "hpp-results"]));
    const cards = findAll(results, (node) => node.tagName === "BUTTON");
    expect(cards).toHaveLength(2);
    expect(results.textContent).not.toContain("查看详情");

    for (const card of cards) {
      expect(card.className.split(/\s+/)).toEqual(expect.arrayContaining(["vcard", "hpp-result-item"]));
      expect(card.getAttribute("data-hpp-action")).toBe("detail");
      expect(findAll(card, (node) => node.tagName === "BUTTON")).toEqual([card]);
      expect(findAll(card, (node) => node.className.split(/\s+/).includes("vposter"))).toHaveLength(1);
      expect(findAll(card, (node) => node.tagName === "STRONG")).toHaveLength(1);
      expect(findAll(card, (node) => node.className.split(/\s+/).includes("vhint"))).toHaveLength(1);
    }

    const first = cards[0];
    expect(first.getAttribute("aria-label")).toBe("查看详情：影片一");
    expect(first.getAttribute("data-hpp-result-id")).toBe("m1");
    expect(findAll(first, (node) => node.tagName === "STRONG")[0].textContent).toBe("影片一");
    const hint = findAll(first, (node) => node.className.split(/\s+/).includes("vhint"))[0].textContent;
    expect(hint).toContain("2026");
    expect(hint).toContain("作者甲");
    expect(hint).toContain("CC BY 4.0");

    first.dispatchEvent(new Event("click"));
    await settle(8);
    expect(client.getDetail).toHaveBeenCalledWith(
      code,
      { id: "m1" },
      { signal: expect.any(AbortSignal) },
    );

    const detail = byRole(root, "detail");
    const detailPoster = findAll(detail, (node) => node.className.split(/\s+/).includes("hpp-poster"))[0];
    expect(detailPoster).toBeTruthy();
    expect(detailPoster.className.split(/\s+/)).not.toContain("vposter");
    const creditBox = findAll(detail, (node) => node.className.split(/\s+/).includes("hpp-credit-box"))[0];
    expect(creditBox).toBeTruthy();
    expect(creditBox.textContent).toContain("作者甲");
    expect(creditBox.textContent).toContain("完整署名");
    cleanup();
  });
});

describe("HPP 0.9.4 跨源适配器", () => {
  const installId = "3f1c2a9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b";
  const code = "export const meta = { id: 'demo.adapter', name: '适配器插件', version: '1.0.0', protocol: 1, mature: false };";
  const adapterSource = {
    id: "hpp:" + installId,
    kind: "hpp",
    name: "适配器插件",
    pluginId: "demo.adapter",
    version: "1.0.0",
    apiHost: "stale.example",
    mediaHost: "stale.example",
    aggregateEnabled: true,
  };

  function stubAdapterGlobals() {
    vi.stubGlobal("Worker", AdapterFakeWorker);
    vi.stubGlobal("location", {
      href: "https://mytv.invalid/app",
      origin: "https://mytv.invalid",
    });
  }

  function adapterApiRequest(pluginOverrides: Record<string, unknown> = {}) {
    return vi.fn(async (path: string) => {
      if (path === "/api/hpp") {
        return {
          plugins: [catalogPlugin({
            id: installId,
            pluginId: "demo.adapter",
            name: "当前插件",
            version: "1.0.0",
            apiHost: "api.example",
            mediaHost: "media.example",
            enabled: true,
            ...pluginOverrides,
          })],
        };
      }
      if (path === "/api/hpp/" + installId) return { code };
      throw new Error("unexpected " + path);
    });
  }

  it("拒绝未显式许可、成人或未启用的来源，并在读代码前拦截停用项", async () => {
    const unusedApi = vi.fn();
    await expect(searchHppSource({ ...adapterSource, aggregateEnabled: false }, {
      query: "电影", apiRequest: unusedApi,
    })).rejects.toMatchObject({ code: "hpp_aggregate_not_allowed" });
    await expect(searchHppSource({ ...adapterSource, aggregateEnabled: undefined }, {
      query: "电影", apiRequest: unusedApi,
    })).rejects.toMatchObject({ code: "hpp_aggregate_not_allowed" });
    await expect(searchHppSource({ ...adapterSource, kind: "vod" }, {
      query: "电影", apiRequest: unusedApi,
    })).rejects.toMatchObject({ code: "hpp_source_invalid" });
    await expect(searchHppSource({ ...adapterSource, id: installId }, {
      query: "电影", apiRequest: unusedApi,
    })).rejects.toMatchObject({ code: "hpp_source_invalid" });
    await expect(searchHppSource({ ...adapterSource, mature: true }, {
      query: "电影", apiRequest: unusedApi,
    })).rejects.toMatchObject({ code: "hpp_source_not_general" });
    expect(unusedApi).not.toHaveBeenCalled();

    const apiRequest = adapterApiRequest({ enabled: false });
    await expect(searchHppSource(adapterSource, { query: "电影", apiRequest }))
      .rejects.toMatchObject({ code: "hpp_source_disabled" });
    expect(apiRequest.mock.calls.map((call: any[]) => call[0])).toEqual(["/api/hpp"]);

    const missingApi = adapterApiRequest({ id: "other-install" });
    await expect(searchHppSource(adapterSource, { query: "电影", apiRequest: missingApi }))
      .rejects.toMatchObject({ code: "hpp_source_disabled" });
    expect(missingApi.mock.calls.map((call: any[]) => call[0])).toEqual(["/api/hpp"]);
  });

  it("按当前启用元数据授权封面并返回统一列表，空查询遵循显式能力且不缓存关键词", async () => {
    stubAdapterGlobals();
    const apiRequest = adapterApiRequest();
    const searchCalls: any[] = [];
    AdapterFakeWorker.handler = (message: any) => {
      if (message.method === "probe") {
        return {
          meta: { id: "demo.adapter", name: "当前插件", version: "1.0.0", protocol: 1, mature: false },
          capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
        };
      }
      if (message.method === "search.search") {
        searchCalls.push(message.params);
        return {
          items: [
            {
              id: "m1",
              title: "影片一",
              year: 2024,
              type: "movie",
              tags: ["剧情", "悬疑"],
              cover: "https://media.example/poster-a.jpg",
              description: "列表简介",
              author: { name: "作者甲", description: "CC BY 4.0" },
            },
            { id: "m2", title: "API 主机海报", year: 2025, type: "series", cover: "https://api.example/poster-b.jpg" },
            { id: "m3", title: "伪造来源主机", cover: "https://stale.example/poster-c.jpg" },
            { id: "m4", title: "子域海报", cover: "https://img.media.example/poster-d.jpg" },
            { id: "m5", title: "端口海报", cover: "https://media.example:8443/poster-e.jpg" },
          ],
          next: "cursor-2",
          total: 7,
        };
      }
      throw new Error("unexpected method " + message.method);
    };

    const result = await searchHppSource(adapterSource, { query: "  电影  ", page: 1, apiRequest });
    expect(searchCalls[0]).toEqual({ query: "电影", limit: 20 });
    expect(result.more).toBe(true);
    expect(result.list).toHaveLength(5);
    expect(result.list[0]).toMatchObject({
      id: "m1",
      name: "影片一",
      pic: "https://media.example/poster-a.jpg",
      year: "2024",
      type: "movie",
      note: "2024 · movie · 剧情 · 悬疑",
      tags: ["剧情", "悬疑"],
      credit: "作者甲 · CC BY 4.0",
      description: "列表简介",
    });
    expect(result.list[0]).not.toHaveProperty("raw");
    expect(result.list[1].pic).toBe("https://api.example/poster-b.jpg");
    expect(result.list[2].pic).toBe("");
    expect(result.list[3].pic).toBe("");
    expect(result.list[4].pic).toBe("");
    expect(apiRequest.mock.calls.map((call: any[]) => call[0])).toEqual(["/api/hpp", "/api/hpp/" + installId]);
    await settle();
    expect(AdapterFakeWorker.instances.every((worker) => worker.terminated)).toBe(true);

    // 同一关键词再次调用仍会重新读取并执行，不做任何关键词结果缓存。
    await searchHppSource(adapterSource, { query: "电影", page: 1, apiRequest });
    expect(searchCalls).toHaveLength(2);
    expect(AdapterFakeWorker.instances).toHaveLength(4);

    const searchOnlyApi = adapterApiRequest();
    const searchOnlyCalls: any[] = [];
    AdapterFakeWorker.handler = (message: any) => {
      if (message.method === "probe") {
        return {
          meta: { id: "demo.adapter", name: "仅搜索", version: "1.0.0", protocol: 1, mature: false },
          capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
        };
      }
      searchOnlyCalls.push(message.params);
      return { items: [], next: null };
    };
    await expect(searchHppSource(adapterSource, { query: "", page: 1, apiRequest: searchOnlyApi }))
      .rejects.toMatchObject({ code: "hpp_source_query_required" });
    expect(searchOnlyCalls).toHaveLength(0);
  });

  it("按游标重放分页并限制上限，缺失或循环游标不会静默复用", async () => {
    stubAdapterGlobals();
    const apiRequest = adapterApiRequest();
    const searchCalls: any[] = [];
    AdapterFakeWorker.handler = (message: any) => {
      if (message.method === "probe") {
        return {
          meta: { id: "demo.adapter", name: "分页", version: "1.0.0", protocol: 1, mature: false },
          capabilities: { search: { search: true } },
        };
      }
      searchCalls.push(message.params);
      if (message.params.cursor === "c2") {
        return { items: [{ id: "p2", title: "第二页", year: 2024, type: "movie" }], next: null, total: 2 };
      }
      return { items: [{ id: "p1", title: "第一页", year: 2024, type: "movie" }], next: "c2", total: 2 };
    };
    const second = await searchHppSource(adapterSource, { query: "分页", page: 2, apiRequest });
    expect(searchCalls).toEqual([
      { query: "分页", limit: 20 },
      { query: "分页", limit: 20, cursor: "c2" },
    ]);
    expect(second.list.map((item: any) => item.id)).toEqual(["p2"]);
    expect(second.more).toBe(false);

    const limitedApi = vi.fn();
    await expect(searchHppSource(adapterSource, { query: "分页", page: 41, apiRequest: limitedApi }))
      .rejects.toMatchObject({ code: "hpp_source_page_limit" });
    expect(limitedApi).not.toHaveBeenCalled();

    const noMoreCalls: any[] = [];
    AdapterFakeWorker.handler = (message: any) => {
      if (message.method === "probe") {
        return {
          meta: { id: "demo.adapter", name: "末端", version: "1.0.0", protocol: 1, mature: false },
          capabilities: { search: { search: true } },
        };
      }
      noMoreCalls.push(message.params);
      return { items: [{ id: "only", title: "唯一页" }], next: null };
    };
    const beyond = await searchHppSource(adapterSource, { query: "末端", page: 2, apiRequest });
    expect(noMoreCalls).toEqual([{ query: "末端", limit: 20 }]);
    expect(beyond).toEqual({ list: [], more: false });

    AdapterFakeWorker.handler = (message: any) => {
      if (message.method === "probe") {
        return {
          meta: { id: "demo.adapter", name: "循环", version: "1.0.0", protocol: 1, mature: false },
          capabilities: { search: { search: true } },
        };
      }
      return { items: [], next: "same-cursor" };
    };
    await expect(searchHppSource(adapterSource, { query: "循环", page: 3, apiRequest }))
      .rejects.toMatchObject({ code: "hpp_source_cursor_cycle" });
  });

  it("取消搜索会拒绝并释放隔离 Worker", async () => {
    stubAdapterGlobals();
    const apiRequest = adapterApiRequest();
    const controller = new AbortController();
    let startedResolve: (() => void) | null = null;
    const started = new Promise<void>((resolve) => { startedResolve = resolve; });
    AdapterFakeWorker.handler = (message: any) => {
      if (message.method === "probe") {
        return {
          meta: { id: "demo.adapter", name: "取消", version: "1.0.0", protocol: 1, mature: false },
          capabilities: { search: { search: true } },
        };
      }
      startedResolve?.();
      return AdapterFakeWorker.PENDING;
    };
    const pending = searchHppSource(adapterSource, {
      query: "取消", page: 1, apiRequest, signal: controller.signal,
    });
    await started;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(AdapterFakeWorker.instances.length).toBeGreaterThanOrEqual(2);
    expect(AdapterFakeWorker.instances.every((worker) => worker.terminated)).toBe(true);
  });
});

describe("HPP 聚合结果打开与历史恢复", () => {
  it("直接选插件打开详情，不额外搜索、不触发历史步骤，并可由快照恢复且失败可见", async () => {
    const installId = "agg-install";
    const code = "export const meta = { id: 'demo.agg', name: '聚合插件', version: '1.0.0' };";
    const probe = vi.fn(async () => ({
      meta: {
        id: "demo.agg", name: "聚合插件", version: "1.0.0", protocol: 1,
        features: ["catalog.home", "catalog.emptyQuery"],
      },
      capabilities: { search: { search: true }, media: { getDetail: true, resolvePlayback: true } },
    }));
    const detail = {
      id: "m1",
      title: "聚合影片详情",
      description: "直接打开",
      playlists: [{ id: "main", label: "正片", episodes: [{ id: "e1", index: 1, title: "正片" }] }],
    };
    const client1 = makeClient({
      probe,
      search: vi.fn(async () => ({ items: [{ id: "should-not-search", title: "不应出现" }], next: null })),
      getDetail: vi.fn(async () => detail),
    });
    const apiRequest1 = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: installId, name: "聚合插件" })] };
      if (path === "/api/hpp/" + installId) return { code };
      if (path.startsWith("/api/vod/meta/hpp")) return { enabled: false };
      throw new Error("unexpected " + path);
    });
    const bridge1: any = {
      active: true,
      setPlugins: vi.fn(),
      beforeStep: vi.fn(),
      afterStep: vi.fn(),
      refreshStep: vi.fn(),
    };
    const root1 = createRoot();
    const cleanup1 = mountHppCatalog(root1, {
      h: fakeH,
      apiRequest: apiRequest1,
      createClient: async () => client1,
      catalog: bridge1,
    });
    await settle(8);

    expect(await bridge1.openAggregateResult({
      pluginId: installId, itemId: "m1", name: "聚合影片", query: "大片", page: 2,
    })).toBe(true);
    await settle(4);
    expect(client1.search).not.toHaveBeenCalled();
    expect(client1.getDetail).toHaveBeenCalledWith(code, { id: "m1" }, { signal: expect.any(AbortSignal) });
    expect(bridge1.beforeStep).not.toHaveBeenCalled();
    expect(bridge1.afterStep).not.toHaveBeenCalled();
    expect(bridge1.refreshStep).not.toHaveBeenCalled();
    expect(byRole(root1, "detail").textContent).toContain("聚合影片详情");

    const snapshot = bridge1.capturePlugin();
    expect(snapshot).toMatchObject({
      v: 1,
      kind: "hpp",
      pluginId: installId,
      searched: false,
      query: "大片",
      page: 2,
      detailId: "m1",
      view: "detail",
    });
    expect(JSON.stringify(snapshot)).not.toContain("https://");
    cleanup1();

    const client2 = makeClient({
      probe,
      search: vi.fn(async () => ({ items: [], next: null })),
      getDetail: vi.fn(async (_code: string, params: any) => {
        if (params.id === "missing") throw new Error("详情不可用");
        return detail;
      }),
    });
    const apiRequest2 = vi.fn(async (path: string) => {
      if (path === "/api/hpp") return { plugins: [catalogPlugin({ id: installId, name: "聚合插件" })] };
      if (path === "/api/hpp/" + installId) return { code };
      if (path.startsWith("/api/vod/meta/hpp")) return { enabled: false };
      throw new Error("unexpected " + path);
    });
    const bridge2: any = {
      active: true,
      setPlugins: vi.fn(),
      beforeStep: vi.fn(),
      afterStep: vi.fn(),
      refreshStep: vi.fn(),
    };
    const root2 = createRoot();
    const cleanup2 = mountHppCatalog(root2, {
      h: fakeH,
      apiRequest: apiRequest2,
      createClient: async () => client2,
      catalog: bridge2,
    });
    await settle(8);

    expect(await bridge2.restorePlugin(snapshot)).toBe(true);
    await settle(8);
    expect(client2.search).not.toHaveBeenCalled();
    expect(client2.getDetail).toHaveBeenCalledWith(code, { id: "m1" }, { signal: expect.any(AbortSignal) });
    expect(bridge2.beforeStep).not.toHaveBeenCalled();
    expect(bridge2.afterStep).not.toHaveBeenCalled();
    expect(byRole(root2, "detail").textContent).toContain("聚合影片详情");
    expect(bridge2.capturePlugin()).toMatchObject({ query: "大片", page: 2, detailId: "m1", view: "detail" });

    expect(await bridge2.openAggregateResult({
      pluginId: "hpp:" + installId, itemId: "m1", name: "坏前缀",
    })).toBe(false);
    expect(root2.textContent).toContain("不能带 hpp: 前缀");

    expect(await bridge2.openAggregateResult({
      pluginId: "00000000-0000-4000-8000-000000000000", itemId: "m1", name: "卸载插件",
    })).toBe(false);
    expect(root2.textContent).toContain("未启用或不存在");

    expect(await bridge2.openAggregateResult({
      pluginId: installId, itemId: "missing", name: "坏条目",
    })).toBe(false);
    expect(root2.textContent).toContain("详情不可用");
    cleanup2();
  });
});

it("管理员预览更新会对比版本和别名，必须重新勾选确认，提交不修改主机", async () => {
  const root=createRoot();
  const installed=adminPlugin({originalName:"原名",name:"自选片单",revision:4});
  const meta={id:"demo.general",name:"新版片名",version:"1.3.0",protocol:1,mature:false};
  const code="export const meta="+JSON.stringify(meta)+"; export default function(){return {}}";
  const apiRequest=vi.fn(async(path:string,options?:any)=>{
    if(path==="/api/admin/hpp")return {plugins:[installed]};
    if(path==="/api/admin/hpp/p1")return {plugin:installed};
    if(path.endsWith("/preview"))return {code,compatibility:{admitted:true,meta,reason:"静态校验通过",warnings:["可能使用受限请求头"]}};
    if(path.endsWith("/upgrade"))return {plugin:{...installed,version:meta.version}};
    throw new Error("unexpected");
  });
  const cleanup=mountHppAdmin(root,{h:fakeH,apiRequest});
  await settle();
  byField(root,"url").value="https://example.com/next.js";
  byField(root,"confirmed-general").checked=true;
  oneByAction(root,"preview").dispatchEvent(new Event("click"));
  await settle(12);
  expect(root.textContent).toContain("1.2.3 → 预览版本 1.3.0");
  expect(root.textContent).toContain("更新后显示：自选片单");
  expect(root.textContent).toContain("可能使用受限请求头");
  expect(byField(root,"media-host").disabled).toBe(true);
  expect(oneByAction(root,"install").disabled).toBe(true);
  byField(root,"confirmed-general").checked=true;
  byField(root,"confirmed-general").dispatchEvent(new Event("change"));
  oneByAction(root,"install").dispatchEvent(new Event("click"));
  await settle();
  expect(apiRequest).toHaveBeenCalledWith("/api/admin/hpp/p1/upgrade",{
    method:"POST",body:{revision:4,confirmedGeneral:true,code},
  });
  cleanup();
});

it("管理员预览显示分阶段兼容诊断与修复建议，诊断文本按纯文本渲染", async () => {
  const meta = { id: "demo.stage", name: "阶段诊断", version: "1.0.0", protocol: 1, mature: false };
  const code = "export const meta=" + JSON.stringify(meta) + "; export default function(){return {}}";
  const diagnostics = [
    { stage: "module", label: "模块", status: "passed", summary: "严格静态模块检查通过", suggestion: "保持无顶层副作用" },
    { stage: "rating", label: "分级", status: "attention", summary: "未分级，等待人工复核", suggestion: "核实来源、实际内容和使用授权" },
    { stage: "host", label: "宿主依赖", status: "attention", summary: "可能使用 hg.storage", suggestion: "<img src=x onerror=\"window.__hppDiagExecuted=true\">仅作临时存储" },
    { stage: "network", label: "网络限制", status: "attention", summary: "可能传入 Referer", suggestion: "移除受限请求头，不扩大网络授权" },
    { stage: "playback", label: "实际播放（未验证）", status: "unverified", summary: "未访问真实上游，未验证播放", suggestion: "授权后单独完成播放验收" },
  ];
  const apiRequest = vi.fn(async (path: string) => {
    if (path === "/api/admin/hpp") return { plugins: [] };
    if (path === "/api/admin/hpp/preview") return {
      code,
      compatibility: {
        admitted: false, reviewRequired: true, meta,
        reason: "未分级。确认来源、实际内容和使用授权后才能按普通内容安装。",
        warnings: ["旧版警告保持显示"],
        diagnostics,
      },
    };
    throw new Error("unexpected " + path);
  });
  const root = createRoot();
  const cleanup = mountHppAdmin(root, { h: fakeH, apiRequest });
  await settle();
  byField(root, "url").value = "https://example.com/staged.js";
  oneByAction(root, "preview").dispatchEvent(new Event("click"));
  await settle(8);

  const section = byRole(root, "compatibility-diagnostics");
  expect(section.textContent).toContain("分阶段兼容诊断");
  const rows = findAll(section, (node) => node.getAttribute("data-hpp-stage") !== null);
  expect(rows.map((node) => node.getAttribute("data-hpp-stage"))).toEqual(["module", "rating", "host", "network", "playback"]);
  expect(rows.map((node) => node.getAttribute("data-hpp-status"))).toEqual(["passed", "attention", "attention", "attention", "unverified"]);
  expect(root.textContent).toContain("通过 · 严格静态模块检查通过");
  expect(root.textContent).toContain("修复建议：移除受限请求头，不扩大网络授权");
  expect(root.textContent).toContain("未验证 · 未访问真实上游，未验证播放");
  expect(root.textContent).toContain("后续建议：授权后单独完成播放验收");
  expect(root.textContent).toContain("旧版警告保持显示");
  expect(findAll(root, (node) => node.tagName === "IMG" || node.tagName === "SCRIPT")).toEqual([]);
  expect((globalThis as any).__hppDiagExecuted).toBeUndefined();
  cleanup();
});
