import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";

const PUBLIC_DIR = resolve(process.cwd(), "public");
const SW_PATH = resolve(PUBLIC_DIR, "sw.js");
const ORIGIN = "https://mytv.test";
const { version } = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
const SHELL_CACHE = `mytv-shell-v${version}-r39`;

interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}

interface ManifestShortcut {
  name: string;
  url: string;
  icons?: ManifestIcon[];
}

interface Manifest {
  id?: string;
  name?: string;
  short_name?: string;
  description?: string;
  lang?: string;
  start_url?: string;
  scope?: string;
  display?: string;
  theme_color?: string;
  background_color?: string;
  categories?: string[];
  icons?: ManifestIcon[];
  shortcuts?: ManifestShortcut[];
}

function readPublic(relativePath: string): string {
  return readFileSync(resolve(PUBLIC_DIR, relativePath), "utf8");
}

function publicFileExists(urlPath: string): boolean {
  return existsSync(resolve(PUBLIC_DIR, urlPath.replace(/^\/+/, "")));
}

function pngSize(bytes: Buffer): { width: number; height: number; bitDepth: number; colorType: number } {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(bytes.subarray(0, 8).equals(signature), "PNG 签名").toBe(true);
  expect(bytes.subarray(12, 16).toString("ascii"), "首个数据块应为 IHDR").toBe("IHDR");
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    bitDepth: bytes[24],
    colorType: bytes[25],
  };
}

function shellAssetsFromSource(source: string): string[] {
  const match = /const SHELL_ASSETS\s*=\s*\[([\s\S]*?)\];/.exec(source);
  expect(match, "sw.js 应包含 SHELL_ASSETS 数组").toBeTruthy();
  return [...match![1].matchAll(/'([^']+)'/g)].map((item) => item[1]);
}

const manifest = JSON.parse(readPublic("site.webmanifest")) as Manifest;
const swSource = readPublic("sw.js");
const shellAssets = shellAssetsFromSource(swSource);

/* ============================ manifest / icons ============================ */

describe("MyTV PWA manifest", () => {
  it("describes a live + VOD installable app scoped to /", () => {
    expect(manifest.name).toContain("MyTV");
    expect(manifest.name).toMatch(/影音|影视|直播/);
    expect(manifest.description).toMatch(/直播/);
    expect(manifest.description).toMatch(/点播|影片/);
    expect(manifest.short_name).toBe("MyTV");
    expect(manifest.id).toBe("/");
    expect(manifest.lang).toBe("zh-CN");
    expect(manifest.start_url).toBe("/live");
    expect(manifest.scope).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(Array.isArray(manifest.categories)).toBe(true);
    expect(manifest.categories!.length).toBeGreaterThan(0);

    const shortcutUrls = (manifest.shortcuts ?? []).map((shortcut) => shortcut.url);
    expect(shortcutUrls).toContain("/live");
    expect(shortcutUrls).toContain("/vod");
  });

  it("declares PNG icons whose real PNG dimensions match the manifest", () => {
    const icons = manifest.icons ?? [];
    const pngIcons = icons.filter((icon) => icon.type === "image/png");
    expect(pngIcons.length).toBeGreaterThanOrEqual(2);

    const standard = pngIcons.filter((icon) => (icon.purpose ?? "any").includes("any"));
    expect(standard.map((icon) => icon.sizes)).toEqual(
      expect.arrayContaining(["192x192", "512x512"]),
    );

    for (const icon of icons) {
      expect(icon.src.startsWith("/"), icon.src).toBe(true);
      expect(/\s/.test(icon.src), icon.src).toBe(false);
      expect(publicFileExists(icon.src), `图标应存在：${icon.src}`).toBe(true);
    }

    for (const icon of pngIcons) {
      const declared = icon.sizes.split("x").map(Number);
      expect(declared).toHaveLength(2);
      const size = pngSize(readFileSync(resolve(PUBLIC_DIR, icon.src.slice(1))));
      expect(size.width, icon.src).toBe(declared[0]);
      expect(size.height, icon.src).toBe(declared[1]);
      expect(size.bitDepth, icon.src).toBe(8);
    }

    const maskable = pngIcons.find((icon) => (icon.purpose ?? "").includes("maskable"));
    expect(maskable, "应提供 maskable 图标").toBeTruthy();
    const maskableSize = pngSize(readFileSync(resolve(PUBLIC_DIR, maskable!.src.slice(1))));
    expect(maskableSize.width).toBe(512);
    expect(maskableSize.height).toBe(512);
    // maskable 图标需要不透明底：IHDR colorType 2 (RGB) 或 6 (RGBA，alpha 全 255)。
    expect([2, 6]).toContain(maskableSize.colorType);

    for (const shortcut of manifest.shortcuts ?? []) {
      for (const icon of shortcut.icons ?? []) {
        expect(publicFileExists(icon.src), icon.src).toBe(true);
      }
    }
  });

  it("does not reference external origins from the manifest", () => {
    expect(JSON.stringify(manifest)).not.toMatch(/https?:\/\//i);
  });
});

/* ======================== static app shell inventory ======================== */

describe("MyTV service worker shell inventory", () => {
  it("precaches every current static JS/CSS asset, the shell, manifest and icons", () => {
    const required = [
      "/index.html",
      "/site.webmanifest",
      "/favicon.svg",
      "/icons/icon-192.png",
      "/icons/icon-512.png",
      "/icons/icon-maskable-512.png",
      "/assets/styles.css",
      "/assets/vod.css",
      "/assets/epg.css",
      "/assets/player.css",
      "/assets/remote.css",
      "/assets/vendor/hls.min.js",
      "/assets/app.js",
      "/assets/pwa.js",
      "/assets/player.js",
      "/assets/epg.js",
      "/assets/remote.js",
      "/assets/sync.js",
      "/assets/health.js",
      "/assets/vod.js",
    ];
    for (const asset of required) expect(shellAssets, asset).toContain(asset);

    // 当前 public/assets 下所有 JS/CSS 都必须在预缓存清单里。
    const files = readdirSync(resolve(PUBLIC_DIR, "assets"), { recursive: true }) as string[];
    const jsAndCss = files
      .filter((file) => /\.(?:js|css)$/i.test(file))
      .map((file) => "/assets/" + file.replace(/\\/g, "/"));
    expect(jsAndCss.length).toBeGreaterThan(10);
    for (const asset of jsAndCss) expect(shellAssets, asset).toContain(asset);
  });

  it("only references local files that actually exist and uses a versioned cache", () => {
    expect(shellAssets.length).toBeGreaterThanOrEqual(20);
    expect(shellAssets).toContain("/assets/catalog-cache.js");
    expect(new Set(shellAssets).size).toBe(shellAssets.length);
    for (const asset of shellAssets) {
      expect(asset.startsWith("/"), asset).toBe(true);
      expect(asset.startsWith("//"), asset).toBe(false);
      expect(publicFileExists(asset), `预缓存文件应存在：${asset}`).toBe(true);
    }
    expect(swSource).toContain("mytv-shell-");
    expect(swSource).toMatch(/SHELL_CACHE\s*=/);
    expect(swSource).toContain(`const PWA_VERSION = '${version}'`);
    expect(swSource).not.toMatch(/https?:\/\//);
  });

  it("registers the worker with a private-API-safe client and no inline scripts", () => {
    const pwaSource = readPublic("assets/pwa.js");
    const appSource = readPublic("assets/app.js");
    const indexHtml = readPublic("index.html");
    const head = indexHtml.slice(0, indexHtml.indexOf("</head>"));

    expect(appSource).toMatch(/import\s*\{\s*initPwa\s*\}\s*from\s*['"]\.\/pwa\.js['"]/);
    expect(appSource).toMatch(/initPwa\(\);/);
    expect(pwaSource).toContain("isSecureContext");
    expect(pwaSource).toMatch(/register\(SW_URL,\s*\{\s*scope:\s*SW_SCOPE\s*\}\)/);
    expect(pwaSource).toContain("'/sw.js'");
    expect(pwaSource).toContain("beforeinstallprompt");
    expect(pwaSource).toContain("appinstalled");
    expect(pwaSource).toContain("SKIP_WAITING");

    expect(head).toContain('rel="manifest"');
    expect(head).toMatch(/name="apple-mobile-web-app-capable" content="yes"/);
    expect(head).toMatch(/name="apple-mobile-web-app-title" content="MyTV"/);
    expect(head).toMatch(/rel="apple-touch-icon"[^>]*href="\/icons\/icon-192\.png"/);
    expect(head).toMatch(/name="theme-color"/);

    // 没有 inline script；CSP 仍只允许同源脚本。
    expect(indexHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(readPublic("_headers")).toMatch(/\/sw\.js\s*\n\s+Cache-Control:.*no-cache/);
  });
});

/* ===================== service worker behaviour (sandbox) ===================== */

interface Harness {
  events: Record<string, Array<(event: any) => void>>;
  stores: Map<string, Map<string, Response>>;
  calls: { skipWaiting: number; claim: number };
  setHandler(handler: (request: any) => Response | Promise<Response>): void;
}

function createWorker(initialHandler?: (request: any) => Response | Promise<Response>): Harness {
  let handler =
    initialHandler ??
    ((request: any) => {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/index.html") {
        return new Response("<html>offline shell</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response("asset:" + pathname, {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    });

  const events: Record<string, Array<(event: any) => void>> = {};
  const stores = new Map<string, Map<string, Response>>();
  const calls = { skipWaiting: 0, claim: 0 };

  const caches = {
    async open(name: string) {
      let store = stores.get(name);
      if (!store) {
        store = new Map<string, Response>();
        stores.set(name, store);
      }
      const current = store;
      return {
        async addAll(requests: any[]) {
          const staged: Array<[string, Response]> = [];
          for (const request of requests) {
            const url = new URL(typeof request === "string" ? request : request.url, ORIGIN).href;
            const response = await handler(request);
            if (!response.ok) throw new TypeError("Failed to fetch");
            staged.push([url, response]);
          }
          for (const [url, response] of staged) current.set(url, response);
        },
        async match(key: any) {
          const url = new URL(typeof key === "string" ? key : key.url, ORIGIN).href;
          const response = current.get(url);
          return response ? response.clone() : undefined;
        },
        async put(key: any, response: Response) {
          current.set(new URL(typeof key === "string" ? key : key.url, ORIGIN).href, response);
        },
        async keys() {
          return [...current.keys()].map((url) => new Request(url));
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
    skipWaiting: async () => {
      calls.skipWaiting += 1;
    },
    clients: {
      claim: async () => {
        calls.claim += 1;
      },
    },
  };
  selfObject.self = selfObject;

  const context: any = {
    self: selfObject,
    caches,
    fetch: (request: any) => Promise.resolve().then(() => handler(request)),
    URL,
    Request,
    Response,
    Headers,
    console,
    setTimeout,
    clearTimeout,
  };
  context.globalThis = context;
  runInNewContext(swSource, context, { filename: "public/sw.js" });

  return {
    events,
    stores,
    calls,
    setHandler(next) {
      handler = next;
    },
  };
}

function request(
  path: string,
  init: { method?: string; mode?: string; headers?: Record<string, string> } = {},
): any {
  return {
    url: new URL(path, ORIGIN).href,
    method: init.method ?? "GET",
    mode: init.mode ?? "cors",
    headers: new Headers(init.headers ?? {}),
  };
}

async function runLifecycle(worker: Harness, type: "install" | "activate"): Promise<void> {
  const waits: Promise<unknown>[] = [];
  for (const listener of worker.events[type] ?? []) {
    listener({
      waitUntil(promise: Promise<unknown>) {
        waits.push(Promise.resolve(promise));
      },
    });
  }
  expect(waits.length, type + " 应调度 waitUntil").toBeGreaterThan(0);
  await Promise.all(waits);
}

async function sendMessage(worker: Harness, data: unknown): Promise<void> {
  const waits: Promise<unknown>[] = [];
  for (const listener of worker.events.message ?? []) {
    listener({
      data,
      waitUntil(promise: Promise<unknown>) {
        waits.push(Promise.resolve(promise));
      },
    });
  }
  await Promise.all(waits);
}

async function dispatchFetch(
  worker: Harness,
  input: any,
): Promise<{
  handled: boolean;
  response?: Response;
  background: PromiseSettledResult<unknown>[];
}> {
  const state: { responded?: Promise<Response> } = {};
  const waits: Promise<unknown>[] = [];
  const event = {
    request: input,
    respondWith(promise: Promise<Response>) {
      state.responded = Promise.resolve(promise);
    },
    waitUntil(promise: Promise<unknown>) {
      waits.push(Promise.resolve(promise));
    },
  };
  for (const listener of worker.events.fetch ?? []) listener(event);
  const pending = (state as { responded?: Promise<Response> }).responded;
  if (!pending) return { handled: false, background: [] };
  const response = await pending;
  const background = await Promise.allSettled(waits);
  return { handled: true, response, background };
}

describe("MyTV service worker caching policy", () => {
  it("precaches the static shell on install", async () => {
    const worker = createWorker();
    await runLifecycle(worker, "install");
    const store = worker.stores.get(SHELL_CACHE);
    expect(store).toBeTruthy();
    expect(store!.size).toBe(shellAssets.length);
    expect(store!.has(ORIGIN + "/assets/app.js")).toBe(true);
    expect(store!.has(ORIGIN + "/index.html")).toBe(true);
  });

  it("never handles API, playback, cross-origin, authenticated or non-GET requests", async () => {
    const worker = createWorker();
    await runLifecycle(worker, "install");

    const blocked = [
      request("/api/me"),
      request("/api/sync?uid=abc"),
      request("/api/anything.js"),
      request("/p/" + encodeURIComponent("https://upstream.example/a.m3u8")),
      request("/p/media/segment-1.ts"),
      request("/api/me", { mode: "navigate" }),
      request("https://cdn.example/assets/app.js"),
      request("/assets/app.js", { method: "POST" }),
      request("/assets/app.js", { headers: { authorization: "Bearer token" } }),
      request("/admin"),
      request("/assets/app.js", { headers: { range: "bytes=0-10" } }),
    ];
    for (const item of blocked) {
      const result = await dispatchFetch(worker, item);
      expect(result.handled, `${item.method} ${item.url}`).toBe(false);
    }

    // 即便这些请求正常返回了 200 JSON，也不会进入任何缓存。
    worker.setHandler(
      () =>
        new Response(JSON.stringify({ secret: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    for (const item of blocked.slice(0, 4)) await dispatchFetch(worker, item);
    const cachedUrls = [...worker.stores.get(SHELL_CACHE)!.keys()];
    expect(cachedUrls.some((url) => url.includes("/api/"))).toBe(false);
    expect(cachedUrls.some((url) => url.includes("/p/"))).toBe(false);
  });

  it("uses network-first navigation and falls back to the cached index.html offline", async () => {
    let offline = false;
    const worker = createWorker((req: any) => {
      if (offline) throw new TypeError("offline");
      const pathname = new URL(req.url).pathname;
      if (req.mode === "navigate") {
        return new Response("<html>network:" + pathname + "</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (pathname === "/index.html") {
        return new Response("<html>offline shell</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response("asset:" + pathname, { status: 200 });
    });
    await runLifecycle(worker, "install");

    const online = await dispatchFetch(worker, request("/live", { mode: "navigate" }));
    expect(online.handled).toBe(true);
    expect(await online.response!.text()).toBe("<html>network:/live</html>");

    offline = true;
    const fallback = await dispatchFetch(worker, request("/vod?x=1", { mode: "navigate" }));
    expect(fallback.handled).toBe(true);
    expect(await fallback.response!.text()).toBe("<html>offline shell</html>");

    const staticFallback = await dispatchFetch(worker, request("/assets/vod.js"));
    expect(staticFallback.handled).toBe(true);
    expect(await staticFallback.response!.text()).toBe("asset:/assets/vod.js");
  });

  it("never stores error, private or cookie responses", async () => {
    const worker = createWorker((req: any) => {
      const pathname = new URL(req.url).pathname;
      if (pathname === "/assets/missing.js") return new Response("missing", { status: 404 });
      if (pathname === "/assets/private.js") {
        return new Response("private", {
          status: 200,
          headers: { "cache-control": "private, max-age=0" },
        });
      }
      if (pathname === "/assets/cookie.js") {
        return new Response("cookie", {
          status: 200,
          headers: { "set-cookie": "session=abc; HttpOnly" },
        });
      }
      if (pathname === "/assets/no-store.js") {
        return new Response("no-store", {
          status: 200,
          headers: { "cache-control": "no-store" },
        });
      }
      return new Response("asset:" + pathname, { status: 200 });
    });
    await runLifecycle(worker, "install");
    const store = worker.stores.get(SHELL_CACHE)!;

    for (const path of [
      "/assets/missing.js",
      "/assets/private.js",
      "/assets/cookie.js",
      "/assets/no-store.js",
    ]) {
      const result = await dispatchFetch(worker, request(path));
      expect(result.handled).toBe(true);
      expect(store.has(ORIGIN + path), path).toBe(false);
    }
  });

  it("caches good same-origin static responses on miss and serves them later", async () => {
    let offline = false;
    const worker = createWorker((req: any) => {
      if (offline) throw new TypeError("offline");
      const pathname = new URL(req.url).pathname;
      return new Response("network:" + pathname, { status: 200 });
    });
    await runLifecycle(worker, "install");
    // 预缓存不包含的 /assets/ 静态文件：首次走网络并回填。
    const first = await dispatchFetch(worker, request("/assets/extra.js"));
    expect(await first.response!.text()).toBe("network:/assets/extra.js");
    expect(worker.stores.get(SHELL_CACHE)!.has(ORIGIN + "/assets/extra.js")).toBe(true);

    offline = true;
    const second = await dispatchFetch(worker, request("/assets/extra.js"));
    expect(await second.response!.text()).toBe("network:/assets/extra.js");

    // 白名单外的同源路径不会被 SW 接管。
    const outside = await dispatchFetch(worker, request("/robots.txt"));
    expect(outside.handled).toBe(false);
  });

  it("activates with clients.claim, removes only old MyTV caches, and waits for SKIP_WAITING", async () => {
    const worker = createWorker();
    await runLifecycle(worker, "install");
    worker.stores.set("mytv-shell-v2.1.0", new Map());
    worker.stores.set("mytv-shell-v2.7.0", new Map());
    worker.stores.set("mytv-shell-v0.7.0", new Map());
    worker.stores.set("unrelated-cache", new Map());
    await runLifecycle(worker, "activate");
    expect(worker.stores.has("mytv-shell-v2.1.0")).toBe(false);
    expect(worker.stores.has("mytv-shell-v2.7.0")).toBe(false);
    expect(worker.stores.has("mytv-shell-v0.7.0")).toBe(false);
    expect(worker.stores.has(SHELL_CACHE)).toBe(true);
    expect(worker.stores.has("unrelated-cache")).toBe(true);
    expect(worker.calls.claim).toBe(1);
    expect(worker.calls.skipWaiting).toBe(0);

    await sendMessage(worker, { type: "SKIP_WAITING" });
    expect(worker.calls.skipWaiting).toBe(1);
    await sendMessage(worker, "SKIP_WAITING");
    expect(worker.calls.skipWaiting).toBe(2);
    await sendMessage(worker, { type: "something-else" });
    expect(worker.calls.skipWaiting).toBe(2);
  });
});
