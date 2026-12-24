import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hghubRoutes } from "../../src/worker/routes/hghub";
import type { Env } from "../../src/worker/env";

const { mountHgHubPanel }: any = await import(new URL("../../public/assets/hghub-panel.js", import.meta.url).href);
const session = vi.hoisted(() => ({
  requireAuth: vi.fn(async () => ({ user: { id: "catalog-user", role: "user" } })),
  requireCsrf: vi.fn(async () => {}),
}));
vi.mock("../../src/worker/lib/session", () => session);

class PanelNode extends EventTarget {
  tagName: string;
  children: Array<PanelNode | string> = [];
  attrs = new Map<string, string>();
  hidden = false;
  open = false;
  value = "";
  text = "";
  parent: PanelNode | null = null;

  constructor(tag: string) { super(); this.tagName = tag.toUpperCase(); }
  setAttribute(key: string, value: unknown) { this.attrs.set(key, String(value)); }
  getAttribute(key: string) { return this.attrs.get(key) ?? null; }
  removeAttribute(key: string) { this.attrs.delete(key); }
  append(...items: unknown[]) {
    for (const item of items.flat(Infinity)) if (item != null && item !== false) {
      const node = item instanceof PanelNode ? item : String(item);
      if (node instanceof PanelNode) node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...items: unknown[]) { this.children = []; this.text = ""; this.append(...items); }
  get textContent() { return this.children.length ? this.children.map(item => typeof item === "string" ? item : item.textContent).join("") : this.text; }
  set textContent(value: unknown) { this.children = []; this.text = String(value ?? ""); }
  contains(target: unknown): boolean { return target === this || this.children.some(item => item instanceof PanelNode && item.contains(target)); }
  closest(selector: string): PanelNode | null {
    let node: PanelNode | null = this;
    while (node) { if (selector === "[data-hghub-action]" && node.attrs.has("data-hghub-action")) return node; node = node.parent; }
    return null;
  }
  querySelector(selector: string): PanelNode | null { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector: string): PanelNode[] {
    const found: PanelNode[] = [];
    const walk = (node: PanelNode) => { for (const child of node.children) if (child instanceof PanelNode) { if (child.attrs.get("data-hghub-role") === selector) found.push(child); walk(child); } };
    walk(this); return found;
  }
  fire(type: string, target: PanelNode = this) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "target", { value: target });
    this.dispatchEvent(event);
  }
}

function h(tag: string, attrs?: Record<string, any> | null, ...children: unknown[]) {
  const node = new PanelNode(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === "hidden") node.hidden = Boolean(value);
    else if (key === "open") node.open = Boolean(value);
    else if (key === "value") node.value = String(value);
    else if (value !== false && value !== null && value !== undefined) node.setAttribute(key, value);
  }
  node.append(...children); return node;
}

function byAction(root: PanelNode, action: string): PanelNode[] {
  const found: PanelNode[] = [];
  const walk = (node: PanelNode) => {
    if (node.attrs.get("data-hghub-action") === action) found.push(node);
    for (const child of node.children) if (child instanceof PanelNode) walk(child);
  };
  walk(root); return found;
}

async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

function between(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

const MEDIA_ID = "media_handle_123456";
const refreshProviders = [
  { id: "normal.one", name: "来源甲" },
  { id: "normal.two", name: "来源乙" },
];

beforeEach(() => {
  session.requireAuth.mockClear();
  session.requireCsrf.mockClear();
});

describe("HGhub 0.13.2 metadata refresh", () => {
  it("only marks source refresh and explicit detail refresh in the panel", async () => {
    const root = new PanelNode("div");
    const calls: Array<{ path: string; body: unknown; headers: unknown }> = [];
    const api = vi.fn(async (path: string, options: any = {}) => {
      calls.push({ path, body: options.body, headers: options.headers });
      if (path.endsWith("providers")) return { providers: refreshProviders };
      if (path.endsWith("categories")) return { items: [] };
      if (path.endsWith("home")) return { items: [{ id: MEDIA_ID, title: "影片" }] };
      if (path.endsWith("detail")) return { id: MEDIA_ID, title: "影片详情", playlists: [] };
      return {};
    });
    const cleanup = mountHgHubPanel(root, { h, apiRequest: api });
    await settle();
    const panel = root.children[0] as PanelNode;
    panel.open = true; panel.fire("toggle", panel); await settle();

    const initialCatalog = calls.filter(call => /\/(?:home|categories)$/.test(call.path));
    expect(initialCatalog).toHaveLength(2);
    expect(initialCatalog.every(call => call.headers === undefined)).toBe(true);

    calls.length = 0;
    panel.fire("click", byAction(root, "refresh")[0]); await settle();
    expect(calls.find(call => call.path.endsWith("providers"))?.headers).toBeUndefined();
    const refreshedCatalog = calls.filter(call => /\/(?:home|categories)$/.test(call.path));
    expect(refreshedCatalog).toHaveLength(2);
    expect(refreshedCatalog.map(call => call.headers)).toEqual([
      { "X-MyTV-Refresh": "1" }, { "X-MyTV-Refresh": "1" },
    ]);
    expect(refreshedCatalog.every(call => JSON.stringify(call.body) === JSON.stringify({ provider: "normal.one" }))).toBe(true);

    calls.length = 0;
    const providerSelect = byAction(root, "provider")[0];
    providerSelect.value = "normal.two"; panel.fire("change", providerSelect); await settle();
    expect(calls.filter(call => /\/(?:home|categories)$/.test(call.path)).every(call => call.headers === undefined)).toBe(true);

    panel.fire("click", byAction(root, "detail")[0]); await settle();
    expect(calls.find(call => call.path.endsWith("detail"))?.headers).toBeUndefined();
    panel.fire("click", byAction(root, "refresh-detail")[0]); await settle();
    expect(calls.filter(call => call.path.endsWith("detail")).at(-1)?.headers).toEqual({ "X-MyTV-Refresh": "1" });
    cleanup();
  });

  it("app apiRequest forwards only the exact refresh header to catalog POST routes", async () => {
    const appSource = readFileSync(resolve("public/assets/app.js"), "utf8");
    const block = between(appSource, "function abortedRequestError(signal) {", "function handleUnauthorized() {");
    const captured: Array<{ path: string; init: any }> = [];
    const fetch = vi.fn(async (path: string, init: any) => {
      captured.push({ path, init });
      return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => ({}) };
    });
    class ApiError extends Error {
      status: number; code: string; details: unknown;
      constructor(status: number, code: string, message: string, details?: unknown) { super(message); this.status = status; this.code = code; this.details = details; }
    }
    const context: any = {
      PUBLIC_AUTH_PATHS: new Set(["/api/auth/login", "/api/auth/setup"]),
      authState: { user: { id: "member" }, csrfToken: "csrf-fixture" },
      STATUS_FALLBACK: {}, ApiError, handleUnauthorized: vi.fn(), fetch, Headers,
      DOMException, AbortController,
    };
    runInNewContext(`${block}\nthis.__apiRequest = apiRequest;`, context, { filename: "app-apiRequest-refresh.js" });

    for (const operation of ["home", "categories", "detail"]) {
      await context.__apiRequest(`/api/hghub/${operation}`, {
        method: "POST", body: { provider: "demo" }, headers: { "X-MyTV-Refresh": "1", "X-Unrelated": "drop" },
      });
    }
    await context.__apiRequest("/api/hghub/search", {
      method: "POST", body: { provider: "demo", query: "term" }, headers: { "X-MyTV-Refresh": "1" },
    });
    await context.__apiRequest("/api/hghub/home", {
      method: "POST", body: { provider: "demo" }, headers: { "X-MyTV-Refresh": "true" },
    });

    expect(captured.slice(0, 3).map(call => call.init.headers["X-MyTV-Refresh"]))
      .toEqual(["1", "1", "1"]);
    expect(captured.slice(0, 3).every(call => call.init.headers["X-Unrelated"] === undefined)).toBe(true);
    expect(captured.slice(3).every(call => call.init.headers["X-MyTV-Refresh"] === undefined)).toBe(true);
    expect(captured[0].init.headers["X-CSRF-Token"]).toBe("csrf-fixture");
    expect(JSON.parse(captured[0].init.body)).toEqual({ provider: "demo" });
  });

  it("Worker route forwards the marker only for home, categories, and detail over the bridge", async () => {
    const responseFor = (path: string) => {
      if (path.endsWith("/detail")) return { id: MEDIA_ID, title: "影片详情", playlists: [] };
      if (path.endsWith("/search")) return { items: [] };
      return { items: [] };
    };
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      return Response.json(responseFor(String(input)));
    });
    const env = { HGHUB_BRIDGE: { fetch } } as unknown as Env;
    const calls = [
      ["home", { provider: "demo" }],
      ["categories", { provider: "demo" }],
      ["detail", { provider: "demo", id: MEDIA_ID }],
    ] as const;
    for (const [operation, body] of calls) {
      const path = `/api/hghub/${operation}`;
      const request = new Request(`https://mytv.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": "csrf-fixture", "x-mytv-refresh": "1" },
        body: JSON.stringify(body),
      });
      await hghubRoutes(request, env, path);
      const sent = fetch.mock.calls.at(-1)?.[1] as RequestInit;
      const headers = new Headers(sent.headers);
      expect(headers.get("x-mytv-refresh")).toBe("1");
      expect(JSON.parse(String(sent.body))).toEqual(body);
    }

    const searchPath = "/api/hghub/search";
    await hghubRoutes(new Request(`https://mytv.test${searchPath}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": "csrf-fixture", "x-mytv-refresh": "1" },
      body: JSON.stringify({ provider: "demo", query: "term" }),
    }), env, searchPath);
    expect(new Headers(fetch.mock.calls.at(-1)?.[1]?.headers).has("x-mytv-refresh")).toBe(false);

    const homePath = "/api/hghub/home";
    await hghubRoutes(new Request(`https://mytv.test${homePath}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": "csrf-fixture", "x-mytv-refresh": "true" },
      body: JSON.stringify({ provider: "demo" }),
    }), env, homePath);
    expect(new Headers(fetch.mock.calls.at(-1)?.[1]?.headers).has("x-mytv-refresh")).toBe(false);
  });
});
