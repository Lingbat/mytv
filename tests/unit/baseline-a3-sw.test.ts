/**
 * A3 基线反例：L0 现状基线 / strict-direct 迁移后应改为直连或拒绝。
 *
 * 固定 Service Worker 现状：/api/、/p/、/p/media/ 等私有路径完全不拦截、
 * 不缓存；仅同源应用壳资源进入运行时缓存。依据 docs/architecture/contracts.md §6。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";

const ORIGIN = "https://mytv.test";
const SW_SOURCE = readFileSync(resolve(process.cwd(), "public/sw.js"), "utf8");

type Handler = (request: any) => Response | Promise<Response>;

function createWorker(initialHandler?: Handler) {
  let handler: Handler = initialHandler ?? ((request) => new Response("asset:" + new URL(request.url).pathname, {
    status: 200,
    headers: { "content-type": "text/plain" },
  }));
  const events: Record<string, Array<(event: any) => void>> = {};
  const stores = new Map<string, Map<string, Response>>();

  const cachesObject = {
    async open(name: string) {
      let store = stores.get(name);
      if (!store) {
        store = new Map<string, Response>();
        stores.set(name, store);
      }
      return {
        async addAll(requests: any[]) {
          for (const request of requests) {
            const url = new URL(typeof request === "string" ? request : request.url, ORIGIN).href;
            const response = await handler(request);
            if (!response.ok) throw new TypeError("Failed to fetch");
            store!.set(url, response);
          }
        },
        async match(key: any) {
          const url = new URL(typeof key === "string" ? key : key.url, ORIGIN).href;
          const response = store!.get(url);
          return response ? response.clone() : undefined;
        },
        async put(key: any, response: Response) {
          store!.set(new URL(typeof key === "string" ? key : key.url, ORIGIN).href, response);
        },
        async keys() {
          return [...store!.keys()].map((url) => new Request(url));
        },
      };
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name: string) {
      return stores.delete(name);
    },
  };

  const selfObject: any = {
    location: { origin: ORIGIN, href: ORIGIN + "/sw.js" },
    addEventListener(type: string, fn: (event: any) => void) {
      (events[type] ||= []).push(fn);
    },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  selfObject.self = selfObject;

  const context: any = {
    self: selfObject,
    caches: cachesObject,
    fetch: (request: any) => Promise.resolve().then(() => handler(request)),
    URL, Request, Response, Headers, console, setTimeout, clearTimeout,
  };
  context.globalThis = context;
  runInNewContext(SW_SOURCE, context, { filename: "public/sw.js" });
  return { events, stores, setHandler(next: Handler) { handler = next; } };
}

function request(path: string, init: { method?: string; mode?: string; headers?: Record<string, string> } = {}): any {
  return {
    url: new URL(path, ORIGIN).href,
    method: init.method ?? "GET",
    mode: init.mode ?? "cors",
    headers: new Headers(init.headers ?? {}),
  };
}

async function runLifecycle(worker: ReturnType<typeof createWorker>, type: "install" | "activate") {
  const waits: Promise<unknown>[] = [];
  for (const listener of worker.events[type] ?? []) {
    listener({ waitUntil(promise: Promise<unknown>) { waits.push(Promise.resolve(promise)); } });
  }
  await Promise.all(waits);
}

async function dispatchFetch(worker: ReturnType<typeof createWorker>, input: any) {
  const state: { responded?: Promise<Response> } = {};
  for (const listener of worker.events.fetch ?? []) {
    listener({
      request: input,
      respondWith(promise: Promise<Response>) { state.responded = Promise.resolve(promise); },
      waitUntil() {},
    });
  }
  if (!state.responded) return { handled: false as const, response: undefined };
  return { handled: true as const, response: await state.responded };
}

describe("L0 现状基线 / strict-direct 迁移后应改为直连或拒绝：Service Worker 缓存边界", () => {
  it("/api/、/p/、/p/media/、跨源、带认证、非 GET 与 Range 请求全部绕过，不被拦截或缓存", async () => {
    const worker = createWorker();
    await runLifecycle(worker, "install");
    const bypass = [
      request("/api/me"),
      request("/api/sync?uid=fixture"),
      request("/p/" + encodeURIComponent("https://upstream.example/a.m3u8")),
      request("/p/media/seg-1.ts"),
      request("https://cdn.example/assets/app.js"),
      request("/assets/app.js", { headers: { authorization: "Bearer fixture" } }),
      request("/assets/app.js", { method: "POST" }),
      request("/assets/app.js", { headers: { range: "bytes=0-99" } }),
      request("/api/me", { mode: "navigate" }),
    ];
    for (const req of bypass) {
      const result = await dispatchFetch(worker, req);
      expect(result.handled, `${req.url} ${req.method} 应绕过 SW`).toBe(false);
    }
  });

  it("应用壳同源静态资源被缓存，媒体之外的策略与契约一致", async () => {
    const worker = createWorker();
    await runLifecycle(worker, "install");
    const first = await dispatchFetch(worker, request("/assets/app.js"));
    expect(first.handled).toBe(true);
    const store = [...worker.stores.values()].find((s) => s.size > 0);
    expect([...store!.keys()].some((key) => key.endsWith("/assets/app.js"))).toBe(true);
    // 预缓存壳在 install 阶段完成，/index.html 应在缓存内。
    expect([...store!.keys()].some((key) => key.endsWith("/index.html"))).toBe(true);
    const shell = await dispatchFetch(worker, request("/index.html", { mode: "navigate" }));
    expect(shell.handled).toBe(true);
    expect((await shell.response!.text()).length).toBeGreaterThan(0);
  });

  it("no-store / 非 200 响应不进入运行时缓存（契约 §6）", async () => {
    const fixture = "/assets/baseline-fixture-not-in-shell.js";
    const worker = createWorker((req) => {
      const pathname = new URL(req.url).pathname;
      if (pathname === fixture) {
        return new Response("body", { status: 200, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
      }
      return new Response("asset:" + pathname, { status: 200, headers: { "content-type": "text/plain" } });
    });
    await runLifecycle(worker, "install");
    const result = await dispatchFetch(worker, request(fixture));
    expect(result.handled).toBe(true);
    expect([...worker.stores.values()].some((s) => [...s.keys()].some((key) => key.endsWith(fixture)))).toBe(false);
    // 非 200 同样不缓存：临时切换 handler 后重新请求。
    worker.setHandler(() => new Response("boom", { status: 503 }));
    const failed = await dispatchFetch(worker, request(fixture));
    expect(failed.handled).toBe(true);
    expect([...worker.stores.values()].some((s) => [...s.keys()].some((key) => key.endsWith(fixture)))).toBe(false);
  });

  it("源码固定 isPrivatePath 覆盖 /api、/p、/p/media（文档 A3 §2 证据）", () => {
    expect(SW_SOURCE).toMatch(/pathname\.startsWith\('\/api\/'\)/);
    expect(SW_SOURCE).toMatch(/pathname\.startsWith\('\/p\/'\)/);
    expect(SW_SOURCE).toMatch(/pathname\.startsWith\('\/p\/media\/'\)/);
    expect(SW_SOURCE).toMatch(/pathname\.startsWith\('\/assets\/'\)/);
  });
});
