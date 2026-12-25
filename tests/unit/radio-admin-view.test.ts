import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountRadioAdmin }: any = await import(
  pathToFileURL(resolve("public/assets/radio-admin.js")).href
);

class FakeNode extends EventTarget {
  tagName: string;
  children: Array<FakeNode | string> = [];
  parentNode: FakeNode | null = null;
  attrs = new Map<string, string>();
  className = "";
  hidden = false;
  disabled = false;
  checked = false;
  value = "";
  addListenerCalls = 0;
  removeListenerCalls = 0;
  focused = false;
  private text = "";

  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }

  setAttribute(name: string, value: unknown) {
    this.attrs.set(String(name), String(value));
  }

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
  }

  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) {
      if (item === null || item === undefined || item === false) continue;
      if (item instanceof FakeNode) {
        if (item.parentNode) {
          const index = item.parentNode.children.indexOf(item);
          if (index >= 0) item.parentNode.children.splice(index, 1);
        }
        item.parentNode = this;
        this.children.push(item);
      } else {
        this.children.push(String(item));
      }
    }
  }

  replaceChildren(...items: unknown[]) {
    for (const child of this.children) {
      if (child instanceof FakeNode) child.parentNode = null;
    }
    this.children = [];
    this.text = "";
    this.append(...items);
  }

  focus() {
    this.focused = true;
  }

  override addEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    this.addListenerCalls += 1;
    super.addEventListener(type, callback, options);
  }

  override removeEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) {
    this.removeListenerCalls += 1;
    super.removeEventListener(type, callback, options);
  }

  fire(type: string, target: FakeNode = this) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "target", { value: target, configurable: true });
    this.dispatchEvent(event);
    return event;
  }

  get textContent(): string {
    if (this.children.length) {
      return this.children.map(child => typeof child === "string" ? child : child.textContent).join("");
    }
    return this.text;
  }

  set textContent(value: unknown) {
    for (const child of this.children) {
      if (child instanceof FakeNode) child.parentNode = null;
    }
    this.children = [];
    this.text = String(value ?? "");
  }
}

function fakeH(tag: string, attrs?: Record<string, unknown> | null, ...children: unknown[]) {
  const node = new FakeNode(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") {
      node.className = String(value);
      node.setAttribute("class", value);
    } else if (key === "value") {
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
    for (const child of node.children) {
      if (child instanceof FakeNode) walk(child);
    }
  };
  walk(root);
  return matches;
}

function byAttr(root: FakeNode, name: string, value?: string): FakeNode[] {
  return findAll(root, node => {
    const actual = node.getAttribute(name);
    return value === undefined ? actual !== null : actual === value;
  });
}

function byAction(root: FakeNode, action: string): FakeNode[] {
  return byAttr(root, "data-radio-admin-action", action);
}

function byField(root: FakeNode, field: string): FakeNode {
  return byAttr(root, "data-radio-admin-field", field)[0];
}

function bySource(root: FakeNode, id: string): FakeNode {
  return byAttr(root, "data-radio-admin-source-id", id)
    .find(node => node.tagName === "ARTICLE")!;
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
}

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => vi.restoreAllMocks());

describe("radio admin view", () => {
  it("loads sources, renders safe metadata and controls, and hides refresh for built-ins", async () => {
    const root = new FakeNode("div");
    const calls: Array<{ path: string; options: any }> = [];
    const api = vi.fn(async (path: string, options: any) => {
      calls.push({ path, options });
      if (path !== "/api/admin/radio/sources") throw new Error("unexpected path " + path);
      return {
        sources: [
          {
            id: "src_builtin",
            name: '内置电台 <img src=x onerror="alert(1)">',
            adapter: "builtin",
            inputKind: "builtin",
            enabled: true,
            priority: 10,
            activeVersionId: "rv_builtin",
            versionCount: 2,
            stationCount: 6,
            lastStatus: "ok",
            lastError: "",
            updatedAt: 1700000000000,
            builtin: true,
            canRefresh: true,
          },
          {
            id: "src_url",
            name: "远程来源",
            adapter: "m3u",
            inputKind: "url",
            enabled: false,
            priority: 20,
            activeVersionId: "rv_url",
            versionCount: 1,
            stationCount: 3,
            lastStatus: "error",
            lastError: "最近一次拉取失败",
            updatedAt: 1700000000001,
            builtin: false,
            canRefresh: true,
          },
          {
            id: "src_text",
            name: "文本来源",
            adapter: "txt",
            inputKind: "text",
            enabled: true,
            priority: 30,
            activeVersionId: null,
            versionCount: 0,
            stationCount: 0,
            lastStatus: "untested",
            lastError: null,
            updatedAt: 1700000000002,
            builtin: false,
            canRefresh: false,
          },
        ],
      };
    });

    const cleanup = mountRadioAdmin(root, { h: fakeH, apiRequest: api });
    expect(typeof cleanup).toBe("function");
    await settle();

    expect(calls[0].path).toBe("/api/admin/radio/sources");
    expect(calls[0].options.signal).toBeTruthy();
    const text = root.textContent;
    expect(text).toContain("验证后才切换版本");
    expect(text).toContain("不会混入直播列表");
    expect(text).toContain("不展示上游地址");
    expect(text).toContain("内置电台 <img src=x onerror=\"alert(1)\">");
    expect(text).toContain("内置");
    expect(text).toContain("URL");
    expect(text).toContain("text");
    expect(text).toContain("台数");
    expect(text).toContain("版本数");
    expect(text).toContain("成功");
    expect(text).toContain("失败");
    expect(text).toContain("未刷新");
    expect(findAll(root, node => ["IMG", "SCRIPT"].includes(node.tagName))).toHaveLength(0);

    const builtin = bySource(root, "src_builtin");
    const remote = bySource(root, "src_url");
    const textual = bySource(root, "src_text");
    expect(byAction(builtin, "refresh")).toHaveLength(0);
    expect(byAction(remote, "refresh")).toHaveLength(1);
    expect(byAction(textual, "refresh")).toHaveLength(0);

    const builtinToggle = byAttr(builtin, "role", "switch")[0];
    const remoteToggle = byAttr(remote, "role", "switch")[0];
    expect(builtinToggle.checked).toBe(true);
    expect(remoteToggle.checked).toBe(false);
    expect(builtinToggle.getAttribute("aria-label")).toContain("内置电台");
    expect(byAction(root, "preview")[0].tagName).toBe("BUTTON");
    expect(byAction(root, "create")[0].tagName).toBe("BUTTON");
    expect(byAction(root, "reload")[0].tagName).toBe("BUTTON");

    expect(byField(root, "name")).toBeTruthy();
    expect(byField(root, "inputKind").value).toBe("text");
    expect(byField(root, "priority").value).toBe("100");
    expect(byField(root, "enabled").checked).toBe(true);
    expect(byAttr(root, "data-radio-admin-role", "text-field")[0].hidden).toBe(false);
    expect(byAttr(root, "data-radio-admin-role", "url-field")[0].hidden).toBe(true);

    cleanup();
    expect(root.children).toHaveLength(0);
  });

  it("previews text and URL input with redacted stats, warnings and sample rows", async () => {
    const root = new FakeNode("div");
    const calls: Array<{ path: string; options: any }> = [];
    let previewFailure: Error | null = null;
    const api = vi.fn(async (path: string, options: any) => {
      calls.push({ path, options });
      if (path === "/api/admin/radio/sources") return { sources: [] };
      if (path === "/api/admin/radio/preview") {
        if (previewFailure) throw previewFailure;
        if (options.body.inputKind === "url") {
          return {
            format: "txt",
            stationCount: 2,
            streamCount: 4,
            duplicateCount: 0,
            warnings: [],
            sample: [{ title: "远程样例", streamCount: 2 }],
          };
        }
        return {
          format: "m3u8",
          stationCount: 3,
          streamCount: 5,
          duplicateCount: 1,
          warnings: ["已忽略 https://upstream.example/private/secret.m3u"],
          sample: [{
            title: "样例台 https://upstream.example/live/stream",
            streamCount: 2,
            url: "https://upstream.example/live/stream",
          }],
        };
      }
      throw new Error("unexpected path " + path);
    });

    const cleanup = mountRadioAdmin(root, { h: fakeH, apiRequest: api });
    await settle();
    const panel = root.children[0] as FakeNode;
    const name = byField(root, "name");
    const kind = byField(root, "inputKind");
    const textInput = byField(root, "text");
    const urlInput = byField(root, "remoteUrl");

    name.value = "我的来源";
    kind.value = "text";
    textInput.value = "#EXTM3U\n#EXTINF:-1,台一";
    panel.fire("click", byAction(root, "preview")[0]);
    await settle();

    expect(calls[1].path).toBe("/api/admin/radio/preview");
    expect(calls[1].options.method).toBe("POST");
    expect(calls[1].options.body).toEqual({
      inputKind: "text",
      text: "#EXTM3U\n#EXTINF:-1,台一",
      name: "我的来源",
    });
    const preview = byAttr(root, "data-radio-admin-role", "preview")[0];
    expect(preview.hidden).toBe(false);
    expect(preview.textContent).toContain("脱敏预览结果");
    expect(preview.textContent).toContain("格式M3U");
    expect(preview.textContent).toContain("台数3");
    expect(preview.textContent).toContain("线路数5");
    expect(preview.textContent).toContain("重复数1");
    expect(preview.textContent).toContain("警告（1）");
    expect(preview.textContent).toContain("样例行数1");
    expect(preview.textContent).toContain("地址");
    expect(root.textContent).not.toContain("https://");
    expect(root.textContent).not.toContain("upstream.example");
    expect(root.textContent).not.toContain("secret.m3u");

    kind.value = "url";
    panel.fire("change", kind);
    expect(byAttr(root, "data-radio-admin-role", "url-field")[0].hidden).toBe(false);
    expect(byAttr(root, "data-radio-admin-role", "text-field")[0].hidden).toBe(true);
    urlInput.value = "https://source.example/list.m3u";
    panel.fire("click", byAction(root, "preview")[0]);
    await settle();

    expect(calls[2].options.body).toEqual({
      inputKind: "url",
      remoteUrl: "https://source.example/list.m3u",
      name: "我的来源",
    });
    expect(preview.textContent).toContain("格式TXT");
    expect(preview.textContent).toContain("台数2");
    expect(preview.textContent).toContain("线路数4");
    expect(root.textContent).not.toContain("source.example");
    expect(root.textContent).not.toContain("list.m3u");

    previewFailure = new Error("预览失败：https://source.example/private/secret.m3u?token=abc 返回 502");
    panel.fire("click", byAction(root, "preview")[0]);
    await settle();
    expect(preview.hidden).toBe(true);
    expect(root.textContent).toContain("预览失败");
    expect(root.textContent).toContain("地址");
    expect(root.textContent).not.toContain("https://");
    expect(root.textContent).not.toContain("source.example");
    expect(root.textContent).not.toContain("token=abc");

    cleanup();
  });

  it("creates a URL source with the exact contract, resets the form, and reloads the list", async () => {
    const root = new FakeNode("div");
    const calls: Array<{ path: string; options: any }> = [];
    let created = false;
    const api = vi.fn(async (path: string, options: any = {}) => {
      calls.push({ path, options });
      if (path === "/api/admin/radio/sources" && (!options.method || options.method === "GET")) {
        return {
          sources: created ? [{
            id: "src_new",
            name: "导入来源",
            adapter: "m3u",
            inputKind: "url",
            enabled: false,
            priority: 25,
            activeVersionId: "rv_new",
            versionCount: 1,
            stationCount: 4,
            lastStatus: "ok",
            lastError: "",
            updatedAt: 1700000000000,
            builtin: false,
            canRefresh: true,
          }] : [],
        };
      }
      if (path === "/api/admin/radio/sources" && options.method === "POST") {
        created = true;
        return { source: { id: "src_new" } };
      }
      throw new Error("unexpected path " + path);
    });

    const cleanup = mountRadioAdmin(root, { h: fakeH, apiRequest: api });
    await settle();
    const panel = root.children[0] as FakeNode;
    byField(root, "name").value = "导入来源";
    byField(root, "inputKind").value = "url";
    byField(root, "remoteUrl").value = "https://upstream.example/private/list.m3u";
    byField(root, "priority").value = "25";
    byField(root, "enabled").checked = false;

    panel.fire("click", byAction(root, "create")[0]);
    await settle();

    const post = calls.find(call => call.options.method === "POST");
    expect(post?.path).toBe("/api/admin/radio/sources");
    expect(post?.options.body).toEqual({
      name: "导入来源",
      inputKind: "url",
      remoteUrl: "https://upstream.example/private/list.m3u",
      enabled: false,
      priority: 25,
    });
    expect(calls.filter(call => call.path === "/api/admin/radio/sources" && (!call.options.method || call.options.method === "GET"))).toHaveLength(2);
    expect(root.textContent).toContain("导入来源");
    expect(root.textContent).toContain("已导入来源“导入来源”");
    expect(root.textContent).toContain("URL");
    expect(root.textContent).toContain("台数4");
    expect(root.textContent).not.toContain("https://");
    expect(root.textContent).not.toContain("upstream.example");

    expect(byField(root, "name").value).toBe("");
    expect(byField(root, "inputKind").value).toBe("text");
    expect(byField(root, "remoteUrl").value).toBe("");
    expect(byField(root, "priority").value).toBe("100");
    expect(byField(root, "enabled").checked).toBe(true);
    expect(byAttr(root, "data-radio-admin-role", "url-field")[0].hidden).toBe(true);
    expect(byAttr(root, "data-radio-admin-role", "text-field")[0].hidden).toBe(false);
    expect(byAttr(root, "data-radio-admin-role", "preview")[0].hidden).toBe(true);

    cleanup();
  });

  it("patches enable and disable state and refreshes the list after each change", async () => {
    const root = new FakeNode("div");
    let enabled = true;
    const calls: Array<{ path: string; options: any }> = [];
    const api = vi.fn(async (path: string, options: any = {}) => {
      calls.push({ path, options });
      if (path === "/api/admin/radio/sources" && (!options.method || options.method === "GET")) {
        return {
          sources: [{
            id: "src_toggle",
            name: "可切换来源",
            adapter: "txt",
            inputKind: "text",
            enabled,
            priority: 50,
            activeVersionId: "rv_toggle",
            versionCount: 1,
            stationCount: 2,
            lastStatus: "ok",
            lastError: null,
            updatedAt: 1700000000000,
            builtin: false,
            canRefresh: false,
          }],
        };
      }
      if (path === "/api/admin/radio/sources/src_toggle" && options.method === "PATCH") {
        enabled = Boolean(options.body.enabled);
        return { source: { id: "src_toggle", enabled } };
      }
      throw new Error("unexpected path " + path);
    });

    const cleanup = mountRadioAdmin(root, { h: fakeH, apiRequest: api });
    await settle();
    const panel = root.children[0] as FakeNode;

    let toggle = byAttr(bySource(root, "src_toggle"), "role", "switch")[0];
    expect(toggle.checked).toBe(true);
    toggle.checked = false;
    panel.fire("change", toggle);
    await settle();

    expect(calls[1].path).toBe("/api/admin/radio/sources/src_toggle");
    expect(calls[1].options.method).toBe("PATCH");
    expect(calls[1].options.body).toEqual({ enabled: false });
    expect(calls[2].path).toBe("/api/admin/radio/sources");
    expect(root.textContent).toContain("已停用来源“可切换来源”");
    let card = bySource(root, "src_toggle");
    expect(card.textContent).toContain("已停用");
    toggle = byAttr(card, "role", "switch")[0];
    expect(toggle.checked).toBe(false);

    toggle.checked = true;
    panel.fire("change", toggle);
    await settle();

    const lastPatch = calls.filter(call => call.options.method === "PATCH").at(-1);
    expect(lastPatch?.options.body).toEqual({ enabled: true });
    expect(root.textContent).toContain("已启用来源“可切换来源”");
    card = bySource(root, "src_toggle");
    expect(card.textContent).toContain("已启用");
    expect(byAttr(card, "role", "switch")[0].checked).toBe(true);

    cleanup();
  });

  it("refreshes only refreshable sources and reloads after success", async () => {
    const root = new FakeNode("div");
    let refreshed = false;
    const calls: Array<{ path: string; options: any }> = [];
    const api = vi.fn(async (path: string, options: any = {}) => {
      calls.push({ path, options });
      if (path === "/api/admin/radio/sources" && (!options.method || options.method === "GET")) {
        return {
          sources: [
            {
              id: "src_builtin",
              name: "内置种子",
              adapter: "builtin",
              inputKind: "builtin",
              enabled: true,
              priority: 10,
              activeVersionId: "rv_builtin",
              versionCount: 1,
              stationCount: 6,
              lastStatus: "ok",
              lastError: null,
              updatedAt: 1700000000000,
              builtin: true,
              canRefresh: true,
            },
            {
              id: "src_url",
              name: "可刷新来源",
              adapter: "url",
              inputKind: "url",
              enabled: true,
              priority: 20,
              activeVersionId: refreshed ? "rv_2" : "rv_1",
              versionCount: refreshed ? 2 : 1,
              stationCount: refreshed ? 5 : 2,
              lastStatus: "ok",
              lastError: null,
              updatedAt: 1700000000000,
              builtin: false,
              canRefresh: true,
            },
          ],
        };
      }
      if (path === "/api/admin/radio/sources/src_url/refresh" && options.method === "POST") {
        refreshed = true;
        return { ok: true };
      }
      throw new Error("unexpected path " + path);
    });

    const cleanup = mountRadioAdmin(root, { h: fakeH, apiRequest: api });
    await settle();
    const panel = root.children[0] as FakeNode;
    expect(byAction(bySource(root, "src_builtin"), "refresh")).toHaveLength(0);

    const refreshButton = byAction(bySource(root, "src_url"), "refresh")[0];
    expect(refreshButton).toBeTruthy();
    panel.fire("click", refreshButton);
    await settle();

    const refreshCall = calls.find(call => call.path === "/api/admin/radio/sources/src_url/refresh");
    expect(refreshCall?.options.method).toBe("POST");
    expect("body" in (refreshCall?.options || {})).toBe(false);
    expect(calls.filter(call => call.path === "/api/admin/radio/sources" && (!call.options.method || call.options.method === "GET"))).toHaveLength(2);
    expect(root.textContent).toContain("已刷新");
    expect(root.textContent).toContain("新版本已通过验证并生效");
    const updated = bySource(root, "src_url");
    expect(updated.textContent).toContain("台数5");
    expect(updated.textContent).toContain("版本数2");

    cleanup();
  });

  it("keeps the rendered list when refresh or list reload fails, and redacts URLs", async () => {
    const root = new FakeNode("div");
    let failReload = false;
    const calls: Array<{ path: string; options: any }> = [];
    const api = vi.fn(async (path: string, options: any = {}) => {
      calls.push({ path, options });
      if (path === "/api/admin/radio/sources" && (!options.method || options.method === "GET")) {
        if (failReload) throw new Error("列表刷新失败：https://secret.example/private/sources.json?token=xyz");
        return {
          sources: [{
            id: "src_keep",
            name: "保留来源",
            adapter: "url",
            inputKind: "url",
            enabled: true,
            priority: 20,
            activeVersionId: "rv_keep",
            versionCount: 1,
            stationCount: 3,
            lastStatus: "ok",
            lastError: null,
            updatedAt: 1700000000000,
            builtin: false,
            canRefresh: true,
          }],
        };
      }
      if (path === "/api/admin/radio/sources/src_keep/refresh" && options.method === "POST") {
        throw new Error("刷新失败：读取 https://upstream.example/private/list.m3u?token=abc 超时");
      }
      throw new Error("unexpected path " + path);
    });

    const cleanup = mountRadioAdmin(root, { h: fakeH, apiRequest: api });
    await settle();
    const panel = root.children[0] as FakeNode;
    const list = byAttr(root, "data-radio-admin-role", "list")[0];
    const oldCard = list.children[0] as FakeNode;
    expect(oldCard.textContent).toContain("保留来源");
    expect(oldCard.textContent).toContain("台数3");

    panel.fire("click", byAction(bySource(root, "src_keep"), "refresh")[0]);
    await settle();
    expect(list.children[0]).toBe(oldCard);
    expect(list.textContent).toContain("保留来源");
    expect(list.textContent).toContain("台数3");
    expect(root.textContent).toContain("刷新来源失败");
    expect(root.textContent).toContain("地址");
    expect(root.textContent).not.toContain("https://");
    expect(root.textContent).not.toContain("upstream.example");
    expect(root.textContent).not.toContain("token=abc");

    failReload = true;
    panel.fire("click", byAction(root, "reload")[0]);
    await settle();
    expect(list.children[0]).toBe(oldCard);
    expect(list.textContent).toContain("保留来源");
    expect(root.textContent).toContain("刷新列表失败");
    expect(root.textContent).not.toContain("https://");
    expect(root.textContent).not.toContain("secret.example");
    expect(root.textContent).not.toContain("token=xyz");

    expect(calls.filter(call => call.path === "/api/admin/radio/sources" && (!call.options.method || call.options.method === "GET"))).toHaveLength(2);
    cleanup();
  });

  it("aborts requests on cleanup and never writes DOM after destroy", async () => {
    const root = new FakeNode("div");
    const pendingList = deferred<any>();
    let listSignal: AbortSignal | undefined;
    const api = vi.fn((_path: string, options: any) => {
      listSignal = options?.signal;
      return pendingList.promise;
    });
    const cleanup = mountRadioAdmin(root, { h: fakeH, apiRequest: api });
    expect(root.children).toHaveLength(1);
    expect(typeof cleanup).toBe("function");
    cleanup();
    expect(listSignal?.aborted).toBe(true);
    expect(root.children).toHaveLength(0);

    pendingList.resolve({ sources: [{ id: "late", name: "迟到来源", inputKind: "text", enabled: true, builtin: false, canRefresh: false }] });
    await settle();
    expect(root.children).toHaveLength(0);
    expect(root.textContent).toBe("");
    cleanup();
    expect(root.children).toHaveLength(0);

    const secondRoot = new FakeNode("div");
    const pendingPreview = deferred<any>();
    let previewSignal: AbortSignal | undefined;
    const previewApi = vi.fn((path: string, options: any) => {
      if (path === "/api/admin/radio/sources") {
        return Promise.resolve({
          sources: [{
            id: "src_live",
            name: "正常来源",
            adapter: "text",
            inputKind: "text",
            enabled: true,
            priority: 10,
            versionCount: 1,
            stationCount: 1,
            lastStatus: "ok",
            builtin: false,
            canRefresh: false,
          }],
        });
      }
      previewSignal = options?.signal;
      return pendingPreview.promise;
    });
    const secondCleanup = mountRadioAdmin(secondRoot, { h: fakeH, apiRequest: previewApi });
    await settle();
    const secondPanel = secondRoot.children[0] as FakeNode;
    byField(secondRoot, "text").value = "#EXTM3U";
    secondPanel.fire("click", byAction(secondRoot, "preview")[0]);
    await settle();
    expect(previewSignal).toBeTruthy();
    secondCleanup();
    expect(previewSignal?.aborted).toBe(true);
    pendingPreview.resolve({ format: "m3u", stationCount: 1, streamCount: 1, duplicateCount: 0, warnings: [], sample: [] });
    await settle();
    expect(secondRoot.children).toHaveLength(0);
    expect(secondRoot.textContent).toBe("");
  });

  it("exposes radio edit/content/delete actions, protects builtins, and mounts radio-scoped A/B sync", async () => {
    const root = new FakeNode("div");
    const calls: Array<{ path: string; options: any }> = [];
    let list = [
      {
        id: "builtin:radio-browser:0.14.0",
        name: "内置电台",
        adapter: "builtin",
        inputKind: "builtin",
        enabled: true,
        priority: 10,
        versionCount: 1,
        stationCount: 2,
        streamCount: 2,
        lastStatus: "ok",
        lastError: null,
        builtin: true,
        canRefresh: false,
      },
      {
        id: "src_text",
        name: "文本电台",
        adapter: "m3u",
        inputKind: "text",
        enabled: true,
        priority: 20,
        versionCount: 1,
        stationCount: 2,
        streamCount: 3,
        lastStatus: "ok",
        lastError: null,
        builtin: false,
        canRefresh: false,
      },
      {
        id: "src_url",
        name: "远程电台",
        adapter: "m3u",
        inputKind: "url",
        enabled: true,
        priority: 30,
        versionCount: 1,
        stationCount: 1,
        streamCount: 1,
        lastStatus: "ok",
        lastError: null,
        builtin: false,
        canRefresh: true,
      },
    ];
    const api = vi.fn(async (path: string, options: any = {}) => {
      calls.push({ path, options });
      if (path === "/api/admin/radio/sources" && (!options.method || options.method === "GET")) {
        return { sources: list.map(item => ({ ...item })) };
      }
      if (path === "/api/admin/radio/sources/src_text" && options.method === "PATCH") {
        list = list.map(item => item.id === "src_text" ? { ...item, ...options.body } : item);
        return { source: list.find(item => item.id === "src_text") };
      }
      if (path === "/api/admin/radio/preview" && options.method === "POST") {
        return {
          format: "m3u",
          stationCount: 1,
          streamCount: 1,
          duplicateCount: 0,
          warnings: [],
          sample: [{ title: "新版台", groupName: "新闻", streamCount: 1 }],
        };
      }
      if (path === "/api/admin/radio/sources/src_text/content" && options.method === "POST") {
        list = list.map(item => item.id === "src_text"
          ? { ...item, versionCount: 2, stationCount: 1, streamCount: 1 }
          : item);
        return { source: list.find(item => item.id === "src_text") };
      }
      if (path === "/api/admin/radio/sources/src_text" && options.method === "DELETE") {
        const source = list.find(item => item.id === "src_text");
        list = list.filter(item => item.id !== "src_text");
        return { deleted: true, source };
      }
      if (path === "/api/admin/radio/sources/src_url/url" && options.method === "POST") {
        list = list.map(item => item.id === "src_url" ? { ...item, versionCount: 2 } : item);
        return { source: list.find(item => item.id === "src_url") };
      }
      throw new Error("unexpected path " + path);
    });

    const cleanup = mountRadioAdmin(root, { h: fakeH, apiRequest: api });
    try {
      await settle();
      expect(byAttr(root, "data-source-sync-scope", "radio")).toHaveLength(1);
      const builtinCard = bySource(root, "builtin:radio-browser:0.14.0");
      expect(byAction(builtinCard, "edit")).toHaveLength(1);
      expect(byAction(builtinCard, "delete")).toHaveLength(0);
      expect(byAction(builtinCard, "content")).toHaveLength(0);
      const textCard = bySource(root, "src_text");
      expect(byAction(textCard, "edit")).toHaveLength(1);
      expect(byAction(textCard, "content")).toHaveLength(1);
      expect(byAction(textCard, "delete")).toHaveLength(1);
      const urlCard = bySource(root, "src_url");
      expect(byAction(urlCard, "refresh")).toHaveLength(1);
      expect(byAction(urlCard, "content")).toHaveLength(0);
      expect(byAction(urlCard, "url")).toHaveLength(1);
      expect(byAction(urlCard, "delete")).toHaveLength(1);

      const panel = root.children[0] as FakeNode;
      panel.fire("click", byAction(textCard, "edit")[0]);
      const editDialog = findAll(root, node => node.getAttribute("id") === "radio-edit-dialog")[0];
      expect(editDialog.getAttribute("open")).toBe("");
      byAttr(editDialog, "data-radio-admin-edit-field", "name")[0].value = "改名电台";
      byAttr(editDialog, "data-radio-admin-edit-field", "priority")[0].value = "77";
      byAttr(editDialog, "data-radio-admin-edit-field", "enabled")[0].checked = false;
      const editForm = byAttr(editDialog, "data-radio-admin-role", "edit-form")[0];
      editForm.fire("submit");
      await settle();
      const patchCall = calls.find(call => call.path === "/api/admin/radio/sources/src_text" && call.options.method === "PATCH");
      expect(patchCall?.options.body).toEqual({ name: "改名电台", priority: 77, enabled: false });
      expect(root.textContent).toContain("已更新来源");

      const updatedTextCard = bySource(root, "src_text");
      panel.fire("click", byAction(updatedTextCard, "content")[0]);
      const contentDialog = findAll(root, node => node.getAttribute("id") === "radio-content-dialog")[0];
      const contentField = byAttr(contentDialog, "data-radio-admin-edit-field", "content")[0];
      contentField.value = "#EXTM3U\n#EXTINF:-1,新版台\nhttps://stream.example/new.m3u8";
      panel.fire("click", byAction(contentDialog, "content-preview")[0]);
      await settle();
      expect(calls.some(call => call.path === "/api/admin/radio/preview" && call.options.method === "POST")).toBe(true);
      expect(contentDialog.textContent).toContain("新版台");
      const contentForm = byAttr(contentDialog, "data-radio-admin-role", "content-form")[0];
      contentForm.fire("submit");
      await settle();
      expect(calls.some(call => call.path.endsWith("/src_text/content") && call.options.method === "POST")).toBe(true);
      expect(root.textContent).toContain("保存新版本");

      const deletableCard = bySource(root, "src_text");
      panel.fire("click", byAction(deletableCard, "delete")[0]);
      const deleteDialog = findAll(root, node => node.getAttribute("id") === "radio-delete-dialog")[0];
      expect(deleteDialog.textContent).toContain("改名电台");
      panel.fire("click", byAction(deleteDialog, "delete-confirm")[0]);
      await settle();
      expect(calls.some(call => call.path === "/api/admin/radio/sources/src_text" && call.options.method === "DELETE")).toBe(true);
      expect(root.textContent).toContain("已删除来源");
      expect(bySource(root, "src_text")).toBeUndefined();

      const urlCardAfterDelete = bySource(root, "src_url");
      panel.fire("click", byAction(urlCardAfterDelete, "url")[0]);
      const urlDialog = findAll(root, node => node.getAttribute("id") === "radio-url-dialog")[0];
      expect(urlDialog.textContent).toContain("远程电台");
      byAttr(urlDialog, "data-radio-admin-edit-field", "remoteUrl")[0].value = "https://93.184.216.34/new.m3u";
      panel.fire("click", byAction(urlDialog, "url-confirm")[0]);
      await settle();
      const urlCall = calls.find(call => call.path === "/api/admin/radio/sources/src_url/url");
      expect(urlCall?.options).toMatchObject({
        method: "POST",
        body: { remoteUrl: "https://93.184.216.34/new.m3u" },
      });
      expect(root.textContent).toContain("远程地址并生成新版本");
    } finally {
      cleanup();
    }
  });

  it("keeps styles scoped and responsive and avoids HTML-string rendering", () => {
    const source = readFileSync(resolve("public/assets/radio-admin.js"), "utf8");
    const css = readFileSync(resolve("public/assets/radio-admin.css"), "utf8");
    expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.createElement/);
    expect(css).toContain(".radio-admin");
    expect(css).toMatch(/@media \(max-width:\s*700px\)/);
    expect(css).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(css).not.toMatch(/(^|\n)\s*(body|html|:root)\b/);
  });
});
