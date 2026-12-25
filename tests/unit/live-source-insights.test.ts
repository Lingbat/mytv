import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const {
  renderIncrementalAnalysis,
  mountSourceContributions,
}: any = await import(
  pathToFileURL(resolve("public/assets/live-source-insights.js")).href
);

class FakeNode extends EventTarget {
  tagName: string;
  children: Array<FakeNode | string> = [];
  parentNode: FakeNode | null = null;
  attrs = new Map<string, string>();
  className = "";
  hidden = false;
  disabled = false;
  addListenerCalls = 0;
  removeListenerCalls = 0;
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
    if (name === "hidden") this.hidden = false;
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
      return this.children
        .map(child => typeof child === "string" ? child : child.textContent)
        .join("");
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
    } else if (key === "hidden") {
      node.hidden = Boolean(value);
      if (value) node.setAttribute("hidden", "");
    } else if (key === "disabled") {
      node.disabled = Boolean(value);
      if (value) node.setAttribute("disabled", "");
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

function metric(root: FakeNode, key: string): FakeNode {
  return byAttr(root, "data-live-source-insights-metric", key)[0];
}

function metricValue(root: FakeNode, key: string): string {
  const node = metric(root, key);
  const dd = node.children
    .filter((child): child is FakeNode => child instanceof FakeNode)
    .find(child => child.tagName === "DD");
  return dd ? dd.textContent : node.textContent;
}

function summaryItem(root: FakeNode, key: string): FakeNode {
  return byAttr(root, "data-source-contributions-summary", key)[0];
}

function sourceRow(root: FakeNode, id: string): FakeNode {
  return byAttr(root, "data-source-contributions-source-id", id)[0];
}

function sourceField(root: FakeNode, id: string, field: string): string {
  return byAttr(sourceRow(root, id), "data-source-contributions-field", field)[0].textContent;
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

describe("live source insights", () => {
  it("renders incremental metrics, percentage, high-duplication warning and at most 8 duplicate channels", () => {
    const analysis = {
      baselineSourceCount: 5,
      channelCount: 318,
      urlCount: 422,
      uniqueUrlCount: 417,
      matchedChannelCount: 312,
      newChannelCount: 6,
      internalDuplicateUrlCount: 5,
      existingDuplicateUrlCount: 393,
      newUniqueUrlCount: 24,
      resourceDuplicateRate: 0.25,
      highDuplication: true,
      url: "http://upstream.example/private.m3u?token=hidden",
      headers: { Authorization: "Bearer header-secret" },
      duplicateChannels: Array.from({ length: 10 }, (_, index) => ({
        groupName: "分组" + (index + 1),
        title: index === 0
          ? "频道一 https://secret.example/live/stream?token=abc"
          : "频道" + (index + 1),
        lineCount: 3,
        uniqueLineCount: 2,
        existingUniqueLineCount: 1,
      })),
    };

    const view = renderIncrementalAnalysis(fakeH, analysis);
    expect(view).toBeInstanceOf(FakeNode);
    expect(view.className).toBe("live-source-insights");
    expect(metricValue(view, "baselineSourceCount")).toBe("基线来源：5");
    expect(metricValue(view, "original")).toBe("318 / 422");
    expect(metricValue(view, "matchedChannelCount")).toBe("312");
    expect(metricValue(view, "newChannelCount")).toBe("6");
    expect(metricValue(view, "internalDuplicateUrlCount")).toBe("5");
    expect(metricValue(view, "existingDuplicateUrlCount")).toBe("393");
    expect(metricValue(view, "newUniqueUrlCount")).toBe("24");
    expect(metricValue(view, "resourceDuplicateRate")).toBe("25%");

    expect(view.textContent).toContain("原始频道/线路");
    expect(view.textContent).toContain("匹配频道");
    expect(view.textContent).toContain("实际新增频道");
    expect(view.textContent).toContain("内部重复地址");
    expect(view.textContent).toContain("与现有来源重复地址");
    expect(view.textContent).toContain("实际新增独立地址");
    expect(view.textContent).toContain("重复率");
    expect(view.textContent).toContain("高重复警告");
    expect(view.textContent).toContain("重复率偏高");

    const warning = byAttr(view, "data-live-source-insights-role", "warning")[0];
    expect(warning.getAttribute("role")).toBe("alert");

    const duplicateItems = byAttr(view, "data-live-source-insights-role", "duplicate-channel");
    expect(duplicateItems).toHaveLength(8);
    expect(view.textContent).toContain("分组8");
    expect(view.textContent).not.toContain("分组9");
    expect(view.textContent).not.toContain("频道10");
    expect(view.textContent).toContain("仅展示前 8 项");
    expect(view.textContent).not.toContain("https://");
    expect(view.textContent).not.toContain("secret.example");
    expect(view.textContent).not.toContain("token=abc");
    expect(view.textContent).not.toContain("upstream.example");
    expect(view.textContent).not.toContain("Bearer");
    expect(view.textContent).not.toContain("header-secret");
    expect(findAll(view, node => ["IMG", "SCRIPT"].includes(node.tagName))).toHaveLength(0);
  });

  it("formats rates as percentages and preserves missing fields as dashes instead of zero", () => {
    const partial = renderIncrementalAnalysis(fakeH, {
      channelCount: 3,
      resourceDuplicateRate: 12.5,
      highDuplication: false,
      duplicateChannels: [],
    });
    expect(metricValue(partial, "original")).toBe("3 / —");
    expect(metricValue(partial, "matchedChannelCount")).toBe("—");
    expect(metricValue(partial, "newChannelCount")).toBe("—");
    expect(metricValue(partial, "resourceDuplicateRate")).toBe("12.5%");
    expect(byAttr(partial, "data-live-source-insights-role", "warning")).toHaveLength(0);
    expect(partial.textContent).toContain("无重复频道样例。");

    const zeroRate = renderIncrementalAnalysis(fakeH, { resourceDuplicateRate: 0 });
    expect(metricValue(zeroRate, "resourceDuplicateRate")).toBe("0%");
    const fullRate = renderIncrementalAnalysis(fakeH, { resourceDuplicateRate: 1 });
    expect(metricValue(fullRate, "resourceDuplicateRate")).toBe("100%");

    const missing = renderIncrementalAnalysis(fakeH, {});
    expect(metricValue(missing, "baselineSourceCount")).toBe("基线来源：—");
    expect(metricValue(missing, "original")).toBe("— / —");
    expect(metricValue(missing, "matchedChannelCount")).toBe("—");
    expect(metricValue(missing, "newChannelCount")).toBe("—");
    expect(metricValue(missing, "internalDuplicateUrlCount")).toBe("—");
    expect(metricValue(missing, "existingDuplicateUrlCount")).toBe("—");
    expect(metricValue(missing, "newUniqueUrlCount")).toBe("—");
    expect(metricValue(missing, "resourceDuplicateRate")).toBe("—");
    expect(byAttr(missing, "data-live-source-insights-role", "warning")).toHaveLength(0);
    expect(byAttr(missing, "data-live-source-insights-role", "duplicate-empty")[0].textContent).toBe("—");
  });

  it("loads and renders source contribution summary and rows with safe text", async () => {
    const root = new FakeNode("div");
    const calls: Array<{ path: string; options: any }> = [];
    const api = vi.fn(async (path: string, options: any) => {
      calls.push({ path, options });
      if (path !== "/api/admin/sources/contributions") throw new Error("unexpected path " + path);
      return {
        summary: {
          sourceCount: 3,
          enabledSourceCount: 2,
          channelCount: 11,
          rawLineCount: 20,
          uniqueLineCount: 15,
          duplicateLineCount: 5,
        },
        sources: [
          {
            id: "src_primary",
            name: '主来源 <img src=x onerror="alert(1)">',
            enabled: true,
            priority: 10,
            isDefault: true,
            channelCount: 7,
            urlCount: 12,
            uniqueUrlCount: 10,
            uniqueChannelCount: 5,
            uniqueLineCount: 4,
            duplicateRate: 0.25,
            lastStatus: "ok",
            lastError: null,
          },
          {
            id: "src_backup",
            name: "备用来源 https://secret.example/list.m3u?token=abc",
            enabled: false,
            priority: 20,
            isDefault: false,
            channelCount: 4,
            urlCount: 8,
            uniqueUrlCount: 6,
            uniqueChannelCount: 2,
            uniqueLineCount: 1,
            duplicateRate: 37.5,
            lastStatus: "error",
            lastError: "读取 https://secret.example/private?token=xyz 超时",
          },
          {
            id: "src_missing",
            name: "缺数据来源",
          },
        ],
      };
    });

    const cleanup = mountSourceContributions(root, { h: fakeH, apiRequest: api });
    expect(root.children).toHaveLength(1);
    expect((root.children[0] as FakeNode).className).toBe("source-contributions");
    await settle();

    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/api/admin/sources/contributions");
    expect(calls[0].options.method).toBe("GET");
    expect(calls[0].options.signal).toBeTruthy();

    expect(summaryItem(root, "sourceCount").textContent).toContain("来源总数3");
    expect(summaryItem(root, "enabledSourceCount").textContent).toContain("启用来源2");
    expect(summaryItem(root, "channelCount").textContent).toContain("启用频道11");
    expect(summaryItem(root, "rawLineCount").textContent).toContain("原始线路20");
    expect(summaryItem(root, "uniqueLineCount").textContent).toContain("独立线路15");
    expect(summaryItem(root, "duplicateLineCount").textContent).toContain("重复线路5");

    const headers = findAll(root, node => node.tagName === "TH").map(node => node.textContent);
    expect(headers).toEqual(["名称", "启停", "原始频道", "原始线路", "独有频道", "独有地址", "重复率"]);
    expect(byAttr(root, "data-source-contributions-role", "rows")[0].children).toHaveLength(3);

    expect(sourceField(root, "src_primary", "name")).toContain("主来源");
    expect(sourceField(root, "src_primary", "enabled")).toBe("已启用");
    expect(sourceField(root, "src_primary", "channelCount")).toBe("7");
    expect(sourceField(root, "src_primary", "urlCount")).toBe("12");
    expect(sourceField(root, "src_primary", "uniqueChannelCount")).toBe("5");
    expect(sourceField(root, "src_primary", "uniqueLineCount")).toBe("4");
    expect(sourceField(root, "src_primary", "duplicateRate")).toBe("25%");

    expect(sourceField(root, "src_backup", "name")).toContain("备用来源");
    expect(sourceField(root, "src_backup", "enabled")).toBe("已停用");
    expect(sourceField(root, "src_backup", "duplicateRate")).toBe("37.5%");

    expect(sourceField(root, "src_missing", "enabled")).toBe("—");
    expect(sourceField(root, "src_missing", "channelCount")).toBe("—");
    expect(sourceField(root, "src_missing", "urlCount")).toBe("—");
    expect(sourceField(root, "src_missing", "uniqueChannelCount")).toBe("—");
    expect(sourceField(root, "src_missing", "uniqueLineCount")).toBe("—");
    expect(sourceField(root, "src_missing", "duplicateRate")).toBe("—");

    expect(byAttr(root, "data-source-contributions-action", "refresh")).toHaveLength(1);
    expect(root.textContent).toContain("汇总与独有度比较当前启用来源");
    expect(root.textContent).not.toContain("https://");
    expect(root.textContent).not.toContain("secret.example");
    expect(root.textContent).not.toContain("token=abc");
    expect(root.textContent).not.toContain("token=xyz");
    expect(findAll(root, node => ["IMG", "SCRIPT"].includes(node.tagName))).toHaveLength(0);
    cleanup();
  });

  it("shows empty, loading and redacted initial error states", async () => {
    const emptyRoot = new FakeNode("div");
    let emptyResolve!: (value: any) => void;
    const emptyPending = new Promise<any>(resolve => { emptyResolve = resolve; });
    const emptyCleanup = mountSourceContributions(emptyRoot, {
      h: fakeH,
      apiRequest: vi.fn(() => emptyPending),
    });
    expect(byAttr(emptyRoot, "data-source-contributions-role", "state")[0].textContent).toContain("正在加载来源贡献");
    expect(byAttr(emptyRoot, "data-source-contributions-role", "summary")[0].hidden).toBe(true);
    expect(byAttr(emptyRoot, "data-source-contributions-role", "table")[0].hidden).toBe(true);
    emptyResolve({
      summary: { sourceCount: 0, channelCount: 0, rawLineCount: 0, uniqueLineCount: 0, duplicateLineCount: 0 },
      sources: [],
    });
    await settle();
    expect(summaryItem(emptyRoot, "sourceCount").textContent).toContain("来源总数0");
    expect(byAttr(emptyRoot, "data-source-contributions-role", "state")[0].textContent).toBe("暂无直播来源贡献数据。");
    expect(byAttr(emptyRoot, "data-source-contributions-role", "table")[0].hidden).toBe(true);
    emptyCleanup();

    const errorRoot = new FakeNode("div");
    const errorCleanup = mountSourceContributions(errorRoot, {
      h: fakeH,
      apiRequest: vi.fn(async () => {
        throw new Error("加载失败：https://secret.example/private/sources.json?token=abc");
      }),
    });
    await settle();
    const state = byAttr(errorRoot, "data-source-contributions-role", "state")[0];
    expect(state.getAttribute("role")).toBe("alert");
    expect(state.textContent).toContain("加载来源贡献失败");
    expect(state.textContent).toContain("地址");
    expect(errorRoot.textContent).not.toContain("https://");
    expect(errorRoot.textContent).not.toContain("secret.example");
    expect(errorRoot.textContent).not.toContain("token=abc");
    expect(byAttr(errorRoot, "data-source-contributions-role", "summary")[0].hidden).toBe(true);
    expect(byAttr(errorRoot, "data-source-contributions-role", "table")[0].hidden).toBe(true);
    errorCleanup();
  });

  it("keeps old data when refresh fails, redacts the error, and replaces data after a later success", async () => {
    const root = new FakeNode("div");
    let fail = true;
    let version = 1;
    const calls: Array<{ path: string; options: any }> = [];
    const api = vi.fn(async (path: string, options: any) => {
      calls.push({ path, options });
      if (fail) throw new Error('刷新失败：GET https://secret.example/api?token=xyz {"access_token":"json-secret"} 超时');
      return {
        summary: {
          sourceCount: 1,
          channelCount: version === 1 ? 2 : 9,
          rawLineCount: version === 1 ? 3 : 12,
          uniqueLineCount: version === 1 ? 2 : 8,
          duplicateLineCount: version === 1 ? 1 : 4,
        },
        sources: [{
          id: "src_keep",
          name: version === 1 ? "保留来源" : "更新来源",
          enabled: true,
          channelCount: version === 1 ? 2 : 9,
          urlCount: version === 1 ? 3 : 12,
          uniqueChannelCount: version === 1 ? 2 : 7,
          uniqueLineCount: version === 1 ? 2 : 8,
          duplicateRate: version === 1 ? 0.3333 : 0.25,
        }],
      };
    });
    fail = false;

    const cleanup = mountSourceContributions(root, { h: fakeH, apiRequest: api });
    await settle();
    const oldRow = sourceRow(root, "src_keep");
    const oldSummary = summaryItem(root, "sourceCount");
    expect(sourceField(root, "src_keep", "name")).toBe("保留来源");
    expect(sourceField(root, "src_keep", "duplicateRate")).toBe("33.33%");

    fail = true;
    const refreshButton = byAttr(root, "data-source-contributions-action", "refresh")[0];
    refreshButton.fire("click");
    expect(refreshButton.disabled).toBe(true);
    await settle();

    expect(sourceRow(root, "src_keep")).toBe(oldRow);
    expect(summaryItem(root, "sourceCount")).toBe(oldSummary);
    expect(root.textContent).toContain("保留来源");
    expect(sourceField(root, "src_keep", "urlCount")).toBe("3");
    expect(refreshButton.disabled).toBe(false);
    const feedback = byAttr(root, "data-source-contributions-role", "feedback")[0];
    expect(feedback.textContent).toContain("刷新来源贡献失败");
    expect(feedback.textContent).toContain("当前数据保持不变");
    expect(feedback.textContent).toContain("地址");
    expect(root.textContent).not.toContain("https://");
    expect(root.textContent).not.toContain("secret.example");
    expect(root.textContent).not.toContain("token=xyz");
    expect(root.textContent).not.toContain("json-secret");
    expect(root.textContent).not.toContain("access_token");

    fail = false;
    version = 2;
    refreshButton.fire("click");
    await settle();
    expect(root.textContent).toContain("更新来源");
    expect(root.textContent).not.toContain("保留来源");
    expect(sourceField(root, "src_keep", "urlCount")).toBe("12");
    expect(sourceField(root, "src_keep", "duplicateRate")).toBe("25%");
    expect(byAttr(root, "data-source-contributions-role", "feedback")[0].textContent).toBe("来源贡献已更新。");
    expect(calls).toHaveLength(3);
    cleanup();
  });

  it("aborts in-flight requests on cleanup and never updates DOM after destroy", async () => {
    const root = new FakeNode("div");
    const pendingInitial = deferred<any>();
    const signals: AbortSignal[] = [];
    const api = vi.fn((_path: string, options: any) => {
      signals.push(options.signal);
      return pendingInitial.promise;
    });
    const cleanup = mountSourceContributions(root, { h: fakeH, apiRequest: api });
    const refreshButton = byAttr(root, "data-source-contributions-action", "refresh")[0];
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    expect(refreshButton.addListenerCalls).toBe(1);

    cleanup();
    expect(signals[0].aborted).toBe(true);
    expect(refreshButton.removeListenerCalls).toBe(1);
    expect(root.children).toHaveLength(0);
    expect(root.textContent).toBe("");

    pendingInitial.resolve({
      summary: { sourceCount: 1, channelCount: 1, rawLineCount: 1, uniqueLineCount: 1, duplicateLineCount: 0 },
      sources: [{ id: "late", name: "迟到来源", enabled: true }],
    });
    await settle();
    expect(root.children).toHaveLength(0);
    expect(root.textContent).toBe("");
    refreshButton.fire("click");
    expect(api).toHaveBeenCalledTimes(1);
    cleanup();
    expect(root.children).toHaveLength(0);

    const secondRoot = new FakeNode("div");
    const pendingRefresh = deferred<any>();
    const refreshSignals: AbortSignal[] = [];
    let count = 0;
    const secondApi = vi.fn((_path: string, options: any) => {
      count += 1;
      if (count === 1) {
        return Promise.resolve({
          summary: { sourceCount: 1, channelCount: 1, rawLineCount: 1, uniqueLineCount: 1, duplicateLineCount: 0 },
          sources: [{ id: "src_live", name: "正常来源", enabled: true }],
        });
      }
      refreshSignals.push(options.signal);
      return pendingRefresh.promise;
    });
    const secondCleanup = mountSourceContributions(secondRoot, { h: fakeH, apiRequest: secondApi });
    await settle();
    const secondRefresh = byAttr(secondRoot, "data-source-contributions-action", "refresh")[0];
    secondRefresh.fire("click");
    expect(refreshSignals).toHaveLength(1);
    expect(refreshSignals[0].aborted).toBe(false);

    secondCleanup();
    expect(refreshSignals[0].aborted).toBe(true);
    expect(secondRoot.children).toHaveLength(0);
    pendingRefresh.resolve({
      summary: { sourceCount: 1, channelCount: 9, rawLineCount: 9, uniqueLineCount: 9, duplicateLineCount: 0 },
      sources: [{ id: "src_live", name: "迟到更新", enabled: true }],
    });
    await settle();
    expect(secondRoot.children).toHaveLength(0);
    expect(secondRoot.textContent).toBe("");
  });

  it("keeps CSS scoped/responsive and avoids HTML-string DOM APIs or local storage", () => {
    const source = readFileSync(resolve("public/assets/live-source-insights.js"), "utf8");
    const css = readFileSync(resolve("public/assets/live-source-insights.css"), "utf8");
    expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.createElement/);
    expect(source).not.toContain("localStorage");
    expect(css).toContain(".live-source-insights");
    expect(css).toContain(".source-contributions");
    expect(css).toMatch(/@media \(max-width:\s*700px\)/);
    expect(css).toMatch(/@media \(max-width:\s*700px\)[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(css).not.toMatch(/(^|\n)\s*(body|html|:root)\b/);
  });
});
