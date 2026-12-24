import { describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { createHghubLibraryClient, mountHghubLibraryActions, normalizeHghubLibraryItems }: any = await import(
  pathToFileURL(resolve("public/assets/hghub-library.js")).href,
);

const key = "a".repeat(64);
const item = {
  key,
  provider: "ordinary.source",
  title: "示例剧集",
  tracking: false,
  updatedAt: 1770000000000,
  available: true,
  episodeCount: 12,
};

class TestNode extends EventTarget {
  children: Array<TestNode | string> = [];
  attributes = new Map<string, string>();
  disabled = false;
  private value = "";

  constructor(public tagName: string) { super(); }
  append(...children: unknown[]) {
    for (const child of children.flat(Infinity)) if (child !== null && child !== undefined && child !== false) {
      this.children.push(child instanceof TestNode ? child : String(child));
    }
  }
  replaceChildren(...children: unknown[]) { this.children = []; this.value = ""; this.append(...children); }
  setAttribute(name: string, value: unknown) { this.attributes.set(name, String(value)); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  get textContent() { return this.children.length ? this.children.map(child => child instanceof TestNode ? child.textContent : child).join("") : this.value; }
  set textContent(value: unknown) { this.children = []; this.value = String(value ?? ""); }
  click() { this.dispatchEvent(new Event("click")); }
}

function h(tag: string, attrs?: Record<string, any> | null, ...children: unknown[]) {
  const node = new TestNode(tag);
  for (const [name, value] of Object.entries(attrs || {})) {
    if (name === "disabled") node.disabled = Boolean(value);
    else if (name === "on") for (const [event, listener] of Object.entries(value || {})) node.addEventListener(event, listener as EventListener);
    else if (value !== false && value !== null && value !== undefined) node.setAttribute(name, value === true ? "" : value);
  }
  node.append(...children);
  return node;
}

function childNode(root: TestNode, index: number): TestNode {
  const child = root.children[index];
  if (!(child instanceof TestNode)) throw new Error("expected element child");
  return child;
}

async function settle() { for (let index = 0; index < 8; index += 1) await Promise.resolve(); }

describe("HGhub 收藏协议客户端", () => {
  it("以精确 action body 调用 list、save、track、remove 和 reopen", async () => {
    const calls: Array<[string, unknown]> = [];
    const api = vi.fn(async (path: string, init: any) => {
      calls.push([path, init.body]);
      if (path.endsWith("reopen")) return {id: "short_handle_123456", provider: item.provider, title: item.title};
      return {items: [item]};
    });
    const client = createHghubLibraryClient(api);

    await client.list();
    await client.save(item.provider, "detail_handle_123456", false);
    await client.track(key, true);
    await client.remove(key);
    await client.reopen(key);

    expect(calls).toEqual([
      ["/api/hghub/library", {action: "list"}],
      ["/api/hghub/library", {action: "save", provider: item.provider, id: "detail_handle_123456", tracking: false}],
      ["/api/hghub/library", {action: "track", key, tracking: true}],
      ["/api/hghub/library", {action: "remove", key}],
      ["/api/hghub/reopen", {key}],
    ]);
  });

  it("严格校验 64 位 key、毫秒时间和非负集数", () => {
    expect(normalizeHghubLibraryItems({items: [item]})).toEqual([item]);
    for (const invalid of [
      {...item, key: "A".repeat(64)},
      {...item, updatedAt: "1770000000000"},
      {...item, episodeCount: -1},
      {...item, episodeCount: 1.2},
      {...item, tracking: 1},
    ]) {
      expect(() => normalizeHghubLibraryItems({items: [invalid]})).toThrow();
    }
    expect(() => normalizeHghubLibraryItems({items: [item, item]})).toThrow();
  });

  it("拒绝不完整的详情句柄或无效的收藏标识", async () => {
    const api = vi.fn(async () => ({id: "", provider: item.provider}));
    const client = createHghubLibraryClient(api);
    await expect(client.reopen(key)).rejects.toThrow();
    expect(() => client.remove("abc")).toThrow();
    expect(api).toHaveBeenCalledTimes(1);
  });
});

describe("HGhub 详情收藏操作", () => {
  it("添加收藏、切换追剧并在卸载后停止响应", async () => {
    let saved: any[] = [];
    const api = vi.fn(async (_path: string, init: any) => {
      const action = init.body.action;
      if (action === "list") return {items: saved};
      if (action === "save") saved = [{...item, tracking: init.body.tracking}];
      else if (action === "track") saved = saved.map(row => row.key === init.body.key ? {...row, tracking: init.body.tracking} : row);
      else if (action === "remove") saved = saved.filter(row => row.key !== init.body.key);
      return {items: saved};
    });
    const client = createHghubLibraryClient(api);
    const root = new TestNode("div");
    const onItems = vi.fn();
    const cleanup = mountHghubLibraryActions(root, {
      provider: item.provider,
      media: {id: "detail_handle_123456", title: item.title},
      client,
      h,
      onItems,
    });
    await settle();
    expect(root.textContent).toContain("☆ 收藏");

    const favorite = childNode(root, 0);
    favorite.click();
    await settle();
    expect(root.textContent).toContain("取消收藏");
    expect(root.textContent).toContain("＋ 追剧");

    const follow = childNode(root, 1);
    follow.click();
    await settle();
    expect(root.textContent).toContain("✓ 已追剧");
    expect(onItems).toHaveBeenCalledTimes(3);

    cleanup();
    favorite.click();
    expect(api).toHaveBeenCalledTimes(3);
  });

  it("优先使用 detail.libraryKey，并避免同名多记录误匹配", async () => {
    const duplicate = {...item, key: "b".repeat(64)};
    const api = vi.fn(async (_path: string, init: any) => init.body.action === "list"
      ? {items: [item, duplicate]}
      : {items: [item, duplicate]});
    const client = createHghubLibraryClient(api);
    await client.list();
    const root = new TestNode("div");
    const cleanup = mountHghubLibraryActions(root, {
      provider: item.provider,
      media: {id: "detail_handle_123456", title: item.title, libraryKey: duplicate.key},
      client,
      h,
    });
    await settle();
    expect(childNode(root, 0).textContent).toBe("取消收藏");
    expect(childNode(root, 1).textContent).toBe("＋ 追剧");
    cleanup();

    const ambiguousRoot = new TestNode("div");
    const ambiguousCleanup = mountHghubLibraryActions(ambiguousRoot, {
      provider: item.provider,
      media: {id: "detail_handle_123456", title: item.title},
      client,
      h,
    });
    await settle();
    expect(childNode(ambiguousRoot, 0).textContent).toBe("☆ 收藏");
    ambiguousCleanup();
  });
});
