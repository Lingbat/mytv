import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { mountVodSources } = await import(
  pathToFileURL(resolve("public/assets/source-inspector.js")).href
);

class FakeNode extends EventTarget {
  tagName: string;
  children: Array<FakeNode | string> = [];
  attributes = new Map<string, string>();
  className = "";
  dataset: Record<string, string> = {};
  disabled = false;
  value = "";
  hidden = false;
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
    for (const item of items.flat(Infinity)) {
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
    else if (key === "value") node.value = String(value);
    else if (key === "disabled") node.disabled = Boolean(value);
    else if (key === "hidden") node.hidden = Boolean(value);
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

function buttonByText(root: FakeNode, text: string): FakeNode | undefined {
  return findAll(root, node => node.tagName === "BUTTON" && node.textContent === text)[0];
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
}

function createVodUi(apiRequest: ReturnType<typeof vi.fn>) {
  const nodes: Record<string, FakeNode> = {
    "vod-source-list": new FakeNode("div"),
    "vod-source-refresh": new FakeNode("button"),
    "vod-source-feedback": new FakeNode("p"),
  };
  nodes["vod-source-feedback"].hidden = true;
  const root = {
    isConnected: true,
    querySelector: (selector: string) => nodes[selector.replace(/^#/, "")] || null,
  };
  mountVodSources(root, { h: fakeH, apiRequest });
  return { root, nodes };
}

describe("existing dynamic VOD source management", () => {
  it("loads existing entries as text and retains enable and PIN-gated controls without form anchors", async () => {
    const apiRequest = vi.fn(async (path: string) => {
      if (path === "/api/admin/vod-sources") {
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
    expect(buttonByText(ui.nodes["vod-source-list"], "启用")?.disabled).toBe(false);
    const pin = buttonByText(ui.nodes["vod-source-list"], "需 PIN");
    expect(pin?.disabled).toBe(true);
    expect(pin?.getAttribute("title")).toContain("PIN");

    ui.nodes["vod-source-refresh"].dispatchEvent(new Event("click"));
    await settle();
    expect(apiRequest).toHaveBeenCalledTimes(2);
  });

  it("updates an existing source state and rating through PATCH", async () => {
    let source = {
      id: "xa", name: "备用点播源", url: "https://a.example/api.php/provide/vod/",
      mediaHost: "cdn.a.example", rating: "general", enabled: false,
    };
    const patches: Array<{ path: string; body: Record<string, unknown> }> = [];
    const apiRequest = vi.fn(async (path: string, options?: { method?: string; body?: Record<string, unknown> }) => {
      if (path === "/api/admin/vod-sources" && !options) return { sources: [source] };
      if (path === "/api/admin/vod-sources/xa" && options?.method === "PATCH") {
        patches.push({ path, body: options.body || {} });
        source = {...source, ...options.body};
        return { source };
      }
      throw new Error("unexpected request " + path);
    });
    const ui = createVodUi(apiRequest);
    await settle();

    buttonByText(ui.nodes["vod-source-list"], "启用")!.dispatchEvent(new Event("click"));
    await settle();
    expect(patches[0]).toEqual({ path: "/api/admin/vod-sources/xa", body: { enabled: true } });
    expect(ui.nodes["vod-source-list"].textContent).toContain("已启用");

    const rating = findAll(ui.nodes["vod-source-list"], node => node.tagName === "SELECT")[0];
    rating.value = "mixed";
    rating.dispatchEvent(new Event("change"));
    await settle();
    expect(patches[1]).toEqual({ path: "/api/admin/vod-sources/xa", body: { rating: "mixed" } });
    expect(ui.nodes["vod-source-list"].textContent).toContain("混合分级");
  });

  it("removes the obsolete production create/check markup and leaves inventory APIs intact", () => {
    const html = readFileSync("public/index.html", "utf8");
    const styles = readFileSync("public/assets/styles.css", "utf8");
    const source = readFileSync("public/assets/source-inspector.js", "utf8");
    expect(html).not.toContain("vod-source-form");
    expect(html).not.toContain("vod-source-check-result");
    expect(styles).not.toContain("#vod-source-form");
    expect(styles).not.toContain(".vod-check-steps");
    expect(source).not.toContain("/api/admin/vod-sources/check");
    expect(source).not.toContain("fillVod");
    expect(source).toContain("/api/admin/vod-sources");
    expect(source).toContain("method: 'PATCH'");
  });
});
