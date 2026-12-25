import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
// @ts-expect-error Browser-native ES module outside the Worker TS build.
import * as sourceConfigSync from "../../public/assets/source-config-sync.js";
const {
  extractSourceConfigPackage,
  mountSourceConfigSync,
  normalizeSourceConfigPreview,
  parseSourceConfigPackage,
}: any = sourceConfigSync;

const read = (path: string) => readFileSync(resolve(path), "utf8");
const app = read("public/assets/app.js");
const index = read("public/index.html");
const sw = read("public/sw.js");
const moduleSource = read("public/assets/source-config-sync.js");

class FakeElement {
  tagName: string;
  children: any[] = [];
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  hidden = false;
  disabled = false;
  checked = false;
  value = "";
  files: any[] = [];
  textContent = "";
  id = "";
  parentNode: FakeElement | null = null;
  listeners = new Map<string, Array<(event: any) => void>>();

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  setAttribute(name: string, value: unknown) {
    this.attrs.set(name, String(value));
    if (name === "id") this.id = String(value);
  }

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }

  append(...items: any[]) {
    for (const item of items.flat(Infinity)) {
      if (item === null || item === undefined || item === false) continue;
      if (item instanceof FakeElement) {
        if (item.parentNode) item.parentNode.children = item.parentNode.children.filter(child => child !== item);
        item.parentNode = this;
        this.children.push(item);
      } else {
        this.children.push(String(item));
      }
    }
  }

  replaceChildren(...items: any[]) {
    for (const child of this.children) {
      if (child instanceof FakeElement) child.parentNode = null;
    }
    this.children = [];
    this.append(...items);
  }

  addEventListener(type: string, listener: (event: any) => void) {
    const list = this.listeners.get(type) || [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  async dispatch(type: string, init: Record<string, any> = {}) {
    if (type === "click" && this.disabled) return;
    const event = {
      type,
      target: this,
      preventDefault() {},
      ...init,
    };
    for (const listener of [...(this.listeners.get(type) || [])]) {
      await listener(event);
    }
  }

  async click() {
    await this.dispatch("click");
  }
}

function h(tag: string, attrs?: Record<string, any> | null, ...children: any[]) {
  const node = new FakeElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "hidden") node.hidden = Boolean(value);
    else if (key === "disabled") node.disabled = Boolean(value);
    else if (key === "checked") node.checked = Boolean(value);
    else if (key === "value") node.value = String(value);
    else if (key === "id") node.id = String(value);
    else if (key === "data-testid") node.dataset.testid = String(value);
    else if (key.startsWith("data-")) node.dataset[key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

function walk(root: FakeElement, visit: (node: FakeElement) => void) {
  visit(root);
  for (const child of root.children) {
    if (child instanceof FakeElement) walk(child, visit);
  }
}

function textOf(node: FakeElement): string {
  if (node.children.length) {
    return node.children.map(child => child instanceof FakeElement ? textOf(child) : String(child)).join("");
  }
  return node.textContent;
}

function find(root: FakeElement, predicate: (node: FakeElement) => boolean): FakeElement | null {
  const matches: FakeElement[] = [];
  walk(root, node => {
    if (matches.length === 0 && predicate(node)) matches.push(node);
  });
  return matches[0] ?? null;
}

const pack = {
  format: "mytv-source-config",
  version: 1,
  exportedAt: "2026-12-25T00:00:00.000Z",
  items: [{
    type: "live",
    name: "测试直播源",
    inputKind: "text",
    format: "m3u",
    content: "#EXTVLCOPT:http-user-agent=secret",
    remoteUrl: "https://secret.example/list.m3u",
  }],
};

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("A/B source config sync package", () => {
  it("validates the portable package shape and rejects unsupported versions", () => {
    const parsed = parseSourceConfigPackage(JSON.stringify(pack));
    expect(parsed.format).toBe("mytv-source-config");
    expect(parsed.items).toHaveLength(1);
    expect(() => parseSourceConfigPackage("{}")).toThrow();
    expect(() => parseSourceConfigPackage(JSON.stringify({ ...pack, version: 2 }))).toThrow();
    expect(extractSourceConfigPackage({ pack })).toEqual(pack);
    expect(extractSourceConfigPackage({ config: pack })).toEqual(pack);
    expect(extractSourceConfigPackage({ items: [] })).toBeNull();
  });

  it("normalizes previews without exposing URLs from names, warnings, or errors", () => {
    const preview = normalizeSourceConfigPreview({
      summary: { create: 1, update: 1, unchanged: 0, conflict: 1 },
      warnings: ["上游 https://secret.example/a 不可用"],
      items: [
        {
          action: "create",
          type: "live",
          name: "来源 https://secret.example/name",
          format: "m3u",
          contentSha256: "abcdef1234567890abcdef",
          channelCount: 12,
          urlCount: 18,
          message: "远程 https://secret.example/message",
        },
        { action: "update", type: "radio", name: "电台源", stationCount: 4, streamCount: 6, versionSha256: "1234567890" },
        { action: "conflict", type: "radio", name: "冲突源", reason: "existing_name_ambiguous", warnings: ["headers: secret"] },
      ],
    });
    expect(preview.summary).toEqual({ create: 1, update: 1, unchanged: 0, conflict: 1 });
    expect(preview.items).toHaveLength(3);
    expect(preview.items[0].actionLabel).toBe("新建");
    expect(preview.items[0].scale).toContain("12 个频道");
    expect(preview.items[0].digest).toBe("abcdef123456…");
    expect(JSON.stringify(preview)).not.toContain("https://");
    expect(JSON.stringify(preview)).not.toContain("secret.example");
  });

  it("mounts the admin sync card, previews, requires confirmation, and imports the same pack", async () => {
    const requests: Array<{ path: string; options: any }> = [];
    const previewResponse = {
      summary: { create: 1, update: 0, unchanged: 0, conflict: 0 },
      items: [{ action: "create", type: "live", name: "测试直播源", format: "m3u", channelCount: 2, urlCount: 2 }],
      warnings: [],
    };
    const importResponse = {
      summary: { created: 1, updated: 0, unchanged: 0, failed: 0 },
      items: [{ action: "created", type: "live", name: "测试直播源", format: "m3u", channelCount: 2, urlCount: 2 }],
      warnings: [],
    };
    const apiRequest = vi.fn(async (path: string, options: any) => {
      requests.push({ path, options });
      if (path.endsWith("/preview")) return previewResponse;
      if (path.endsWith("/import")) return importResponse;
      return { pack };
    });
    const root = new FakeElement("section");
    const cleanup = mountSourceConfigSync(root, { h, apiRequest });
    try {
      const text = find(root, node => node.id === "source-config-sync-text")!;
      text.value = JSON.stringify(pack);
      const previewButton = find(root, node => node.dataset.sourceSyncAction === "preview")!;
      await previewButton.click();
      await flush();
      expect(apiRequest).toHaveBeenCalledWith("/api/admin/source-config/preview", {
        method: "POST",
        body: { package: pack },
      });
      const confirm = find(root, node => node.id === "source-config-sync-confirm")!;
      const importButton = find(root, node => node.dataset.sourceSyncAction === "import")!;
      expect(importButton.disabled).toBe(true);
      confirm.checked = true;
      await confirm.dispatch("change");
      expect(importButton.disabled).toBe(false);
      await importButton.click();
      await flush();
      expect(apiRequest).toHaveBeenCalledWith("/api/admin/source-config/import", {
        method: "POST",
        body: { package: pack, confirm: true },
      });
      const previewRoot = find(root, node => node.dataset.sourceSyncPreview === "true")!;
      const texts: string[] = [];
      walk(previewRoot, node => { if (node.textContent) texts.push(node.textContent); });
      expect(texts.join(" ")).not.toContain("secret.example");
    } finally {
      cleanup();
    }
  });

  it("mounts a radio-only sync scope, rejects mixed packages, and uses the radio export filter", async () => {
    const requests: Array<{ path: string; options: any }> = [];
    const previewResponse = {
      summary: { create: 1, update: 0, unchanged: 0, conflict: 0 },
      items: [{ action: "create", type: "radio", name: "电台配置源", format: "m3u", stationCount: 2, streamCount: 3 }],
    };
    const apiRequest = vi.fn(async (path: string, options: any) => {
      requests.push({ path, options });
      if (path.includes("/export")) {
        return {
          format: "mytv-source-config",
          version: 1,
          exportedAt: "2026-12-25T00:00:00.000Z",
          items: [{ type: "radio", name: "电台配置源" }],
        };
      }
      if (path.endsWith("/preview")) return previewResponse;
      return { summary: { create: 0, update: 0, unchanged: 0, conflict: 0 }, items: [] };
    });
    const root = new FakeElement("section");
    let anchor: any = null;
    vi.stubGlobal("document", {
      createElement: () => {
        anchor = { href: "", download: "", rel: "", click() {}, remove() {} };
        return anchor;
      },
      body: { append() {} },
    });
    vi.stubGlobal("URL", {
      createObjectURL: () => "blob:radio-config",
      revokeObjectURL: () => {},
    });
    const cleanup = mountSourceConfigSync(root, { h, apiRequest, scope: "radio" });
    try {
      const card = find(root, node => node.dataset.sourceSyncScope === "radio")!;
      expect(card).toBeTruthy();
      expect(textOf(find(card, node => node.id === "source-config-sync-title")!))
        .toBe("电台 A/B 配置同步");

      const text = find(root, node => node.id === "source-config-sync-text")!;
      text.value = JSON.stringify(pack);
      await find(root, node => node.dataset.sourceSyncAction === "preview")!.click();
      await flush();
      expect(apiRequest).not.toHaveBeenCalled();
      expect(find(root, node => (node.getAttribute("class") || "").includes("source-sync-feedback"))!.textContent)
        .toContain("仅支持电台");

      const radioItem = { ...pack.items[0], type: "radio", name: "电台配置源" };
      text.value = JSON.stringify({ ...pack, items: [radioItem] });
      await find(root, node => node.dataset.sourceSyncAction === "preview")!.click();
      await flush();
      expect(apiRequest).toHaveBeenCalledWith("/api/admin/source-config/preview", {
        method: "POST",
        body: { package: { ...pack, items: [radioItem] } },
      });

      await find(root, node => node.dataset.sourceSyncAction === "export")!.click();
      await flush();
      expect(requests.some(item => item.path === "/api/admin/source-config/export?type=radio")).toBe(true);
      expect(anchor.download).toContain("mytv-radio-config-");
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("wires the card into the admin sources tab and the PWA shell", () => {
    expect(app).toContain("import {mountSourceConfigSync} from './source-config-sync.js';");
    expect(app).toContain("mountSourceConfigSync(syncRoot");
    expect(index).toContain('id="source-config-sync"');
    expect(index).toContain('href="/assets/source-config-sync.css"');
    expect(sw).toContain("'/assets/source-config-sync.js'");
    expect(sw).toContain("'/assets/source-config-sync.css'");
    expect(moduleSource).toContain("/api/admin/source-config/export");
    expect(moduleSource).toContain("/api/admin/source-config/preview");
    expect(moduleSource).toContain("/api/admin/source-config/import");
    expect(moduleSource).not.toMatch(/\bitem\.remoteUrl\b(?!Included)/);
    expect(moduleSource).not.toMatch(/\bitem\.content\b(?!Sha256)/);
    expect(moduleSource).not.toContain("item.headers");
  });
});
