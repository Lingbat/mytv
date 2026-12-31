import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";

vi.mock("../../src/worker/routes/direct-pilot", () => ({
  directPilotRoutes: vi.fn(),
}));

// @ts-expect-error JavaScript build helper has no generated TypeScript declaration.
import { buildPages, parseBuildArgs, resolvePilotMediaOrigins, withDirectPilotCacheIsolation, withDirectPilotMediaOrigins, withDirectPilotServiceWorker, withTuxiaobeiDocument, withTuxiaobeiMediaOrigin } from "../../scripts/build-pages.mjs";
// @ts-expect-error JavaScript build helper has no generated TypeScript declaration.
import { withBetaMediaHosts } from "../../scripts/hghub-csp.mjs";
import type { Env } from "../../src/worker/env";
import { HttpError } from "../../src/worker/lib/http";
import {
  PILOT_REAL_LIVE_PINS,
  resolvePilotRealLiveEntry,
} from "../../src/worker/lib/pilot-real-live";
import pilotWorker from "../../src/worker/index-pilot";
import { directPilotRoutes } from "../../src/worker/routes/direct-pilot";

const ROOT = process.cwd();
const PUBLIC_APP = readFileSync(resolve(ROOT, "public/assets/app.js"), "utf8");
const PUBLIC_SW = readFileSync(resolve(ROOT, "public/sw.js"), "utf8");
const PUBLIC_HEADERS = readFileSync(resolve(ROOT, "public/_headers"), "utf8");
const PUBLIC_HTML = readFileSync(resolve(ROOT, "public/index.html"), "utf8");
const TUXIAOBEI_MEDIA_ORIGIN = "https://resource-cdn.tuxiaobei.com";
const TUXIAOBEI_PROBE = "TUXIAOBEI_ISOLATED_ENTRY_PROBE";
const TUXIAOBEI_API_PATH = "/api/vod/tuxiaobei";
const APP_BOOTSTRAP =
  "import {installDirectPilot} from './direct-pilot.js'; installDirectPilot({getAuth:()=>authState,Hls:window.Hls});\n";

async function responseJson(response: Response): Promise<any> {
  return response.json();
}

function cspTokens(headers: string, directive: string): string[] {
  const line = headers
    .split(/\r?\n/)
    .find((value) => /^\s*Content-Security-Policy:/i.test(value));
  expect(line).toBeDefined();
  const policy = line!.slice(line!.indexOf(":") + 1);
  const rule = policy
    .split(";")
    .map((value) => value.trim())
    .find((value) => value.split(/\s+/)[0] === directive);
  expect(rule).toBeDefined();
  return rule!.split(/\s+/).slice(1);
}

function cspDirectives(headers: string): string[] {
  const line = headers
    .split(/\r?\n/)
    .find((value) => /^\s*Content-Security-Policy:/i.test(value));
  expect(line).toBeDefined();
  return line!.slice(line!.indexOf(":") + 1).split(";").map((value) => value.trim()).filter(Boolean);
}

function createBuildFixture(options: { probeTuxiaobei?: boolean } = {}) {
  const tempRoot = mkdtempSync(join(tmpdir(), "mytv-direct-build-test-"));
  try {
    const linkType = process.platform === "win32" ? "junction" : "dir";
    for (const name of ["scripts", "node_modules"]) {
      symlinkSync(resolve(ROOT, name), join(tempRoot, name), linkType);
    }
    if (options.probeTuxiaobei) {
      cpSync(resolve(ROOT, "src"), join(tempRoot, "src"), { recursive: true, dereference: true });
      const probe = `\nif (__MYTV_TUXIAOBEI__) { console.log("${TUXIAOBEI_PROBE}"); }\n`;
      appendFileSync(join(tempRoot, "src", "worker", "index.ts"), probe);
      appendFileSync(join(tempRoot, "src", "worker", "index-pilot.ts"), probe);
    } else {
      symlinkSync(resolve(ROOT, "src"), join(tempRoot, "src"), linkType);
    }
    cpSync(resolve(ROOT, "public"), join(tempRoot, "public"), {
      recursive: true,
      dereference: true,
    });
    return tempRoot;
  } catch (error) {
    rmSync(tempRoot, { recursive: true, force: true });
    throw error;
  }
}

describe("direct pilot build flags and CSP", () => {
  it("requires beta for the isolated pilot output and rejects unknown flags", () => {
    expect(parseBuildArgs([])).toEqual({ beta: false, directPilot: false });
    expect(parseBuildArgs(["--beta"])).toEqual({ beta: true, directPilot: false });
    expect(parseBuildArgs(["--beta", "--direct-pilot"])).toEqual({
      beta: true,
      directPilot: true,
    });
    expect(() => parseBuildArgs(["--direct-pilot"])).toThrow(/requires --beta/);
    expect(() => parseBuildArgs(["--beta", "--unknown"])).toThrow(/Unknown build option/);
  });

  it("adds exact canonical HTTPS origins to media-src and connect-src only", () => {
    const updated = withDirectPilotMediaOrigins(PUBLIC_HEADERS, [
      "https://media-a.example",
      "https://media-b.example:8443",
      "https://media-a.example",
    ]);
    const media = cspTokens(updated, "media-src");
    const connect = cspTokens(updated, "connect-src");
    for (const directive of [media, connect]) {
      expect(directive.filter((token) => token === "https://media-a.example")).toHaveLength(1);
      expect(directive.filter((token) => token === "https://media-b.example:8443")).toHaveLength(1);
    }
    expect(updated).toContain("object-src 'none'");
    expect(updated).toContain("frame-ancestors 'none'");
    expect(updated).not.toContain("https://*");

    for (const invalid of [
      "http://media-a.example",
      "https://media-a.example/path",
      "https://*.example",
      "https://media-a.example; script-src *",
      "https://user@media-a.example",
    ]) {
      expect(() => withDirectPilotMediaOrigins(PUBLIC_HEADERS, [invalid])).toThrow();
    }
    expect(() => withDirectPilotMediaOrigins(PUBLIC_HEADERS, [])).toThrow();
    expect(() =>
      withDirectPilotMediaOrigins(
        PUBLIC_HEADERS.replace("Content-Security-Policy:", "X-Security-Policy:"),
        ["https://media-a.example"],
      ),
    ).toThrow();
  });

  it("appends only the exact Tuxiaobei origin to normal beta media-src", () => {
    const betaHeaders = withBetaMediaHosts(PUBLIC_HEADERS);
    const updated = withTuxiaobeiMediaOrigin(betaHeaders);
    const betaDirectives = cspDirectives(betaHeaders);
    const updatedDirectives = cspDirectives(updated);
    expect(updatedDirectives.filter((directive) => !directive.startsWith("media-src "))).toEqual(
      betaDirectives.filter((directive) => !directive.startsWith("media-src ")),
    );
    expect(cspTokens(updated, "media-src")).toEqual([
      ...cspTokens(betaHeaders, "media-src"),
      TUXIAOBEI_MEDIA_ORIGIN,
    ]);
    expect(cspTokens(updated, "connect-src")).toEqual(cspTokens(betaHeaders, "connect-src"));
    expect(cspTokens(updated, "connect-src")).not.toContain(TUXIAOBEI_MEDIA_ORIGIN);
    expect(updated.split(TUXIAOBEI_MEDIA_ORIGIN)).toHaveLength(2);
    expect(withTuxiaobeiMediaOrigin(updated)).toBe(updated);
    expect(() => withTuxiaobeiMediaOrigin(betaHeaders.replace("media-src", "missing"))).toThrow(/media-src/);
    expect(() =>
      withTuxiaobeiMediaOrigin(betaHeaders.replace("Content-Security-Policy:", "X-Policy:")),
    ).toThrow(/beta CSP/);
  });

  it("marks only the built index.html root for normal beta", () => {
    const updated = withTuxiaobeiDocument(PUBLIC_HTML);
    expect(updated).toBe(
      PUBLIC_HTML.replace('<html lang="zh-CN">', '<html lang="zh-CN" data-tuxiaobei="1">'),
    );
    expect(updated.match(/data-tuxiaobei="1"/g)).toHaveLength(1);
    expect(() => withTuxiaobeiDocument(updated)).toThrow(/existing tuxiaobei marker/);
    expect(() => withTuxiaobeiDocument("<!doctype html><body></body>")).toThrow(/html root/);
    expect(() => withTuxiaobeiDocument("<html><html></html>")).toThrow(/html root/);
  });

  it("adds no-store only for the two pilot-modified scripts", () => {
    const isolated = withDirectPilotCacheIsolation(PUBLIC_HEADERS);
    expect(isolated).toMatch(/\/assets\/app\.js\n  Cache-Control: no-store/);
    expect(isolated).toMatch(/\/assets\/direct-pilot\.js\n  Cache-Control: no-store/);
    expect(isolated.match(/\/assets\/app\.js/g)).toHaveLength(1);
    expect(isolated.match(/\/assets\/direct-pilot\.js/g)).toHaveLength(1);
    expect(() => withDirectPilotCacheIsolation(isolated)).toThrow(/existing direct pilot/);
  });

  it("derives the pilot CSP origins from the existing pin table", async () => {
    const expected = new Set<string>();
    for (const pin of PILOT_REAL_LIVE_PINS) {
      const resolved = await resolvePilotRealLiveEntry(pin.itemId);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) expected.add(resolved.entry.mediaOrigin);
    }
    const actual = await resolvePilotMediaOrigins(ROOT);
    expect(new Set(actual)).toEqual(expected);
    expect(actual.every((origin: string) => origin.startsWith("https://"))).toBe(true);
  });
});

const SW_ORIGIN = "https://mytv.test";

type SwHandler = (request: any) => Response | Promise<Response>;

function createSwWorker(source: string, initialStores?: Map<string, Map<string, Response>>) {
  let handler: SwHandler = (request) =>
    new Response("asset:" + new URL(request.url).pathname, {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
  const events: Record<string, Array<(event: any) => void>> = {};
  const stores = initialStores ?? new Map<string, Map<string, Response>>();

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
            const url = new URL(typeof request === "string" ? request : request.url, SW_ORIGIN).href;
            const response = await handler(request);
            if (!response.ok) throw new TypeError("Failed to fetch");
            store!.set(url, response);
          }
        },
        async match(key: any) {
          const url = new URL(typeof key === "string" ? key : key.url, SW_ORIGIN).href;
          const response = store!.get(url);
          return response ? response.clone() : undefined;
        },
        async put(key: any, response: Response) {
          store!.set(new URL(typeof key === "string" ? key : key.url, SW_ORIGIN).href, response);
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
    location: { origin: SW_ORIGIN, href: SW_ORIGIN + "/sw.js" },
    addEventListener(type: string, listener: (event: any) => void) {
      (events[type] ||= []).push(listener);
    },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  selfObject.self = selfObject;
  const context: any = {
    self: selfObject,
    caches: cachesObject,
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
  runInNewContext(source, context, { filename: "sw.js" });
  return {
    events,
    stores,
    setHandler(next: SwHandler) {
      handler = next;
    },
  };
}

async function runSwLifecycle(
  worker: ReturnType<typeof createSwWorker>,
  type: "install" | "activate",
) {
  const waits: Promise<unknown>[] = [];
  for (const listener of worker.events[type] ?? []) {
    listener({
      waitUntil(promise: Promise<unknown>) {
        waits.push(Promise.resolve(promise));
      },
    });
  }
  await Promise.all(waits);
}

async function dispatchSwFetch(worker: ReturnType<typeof createSwWorker>, request: any) {
  const state: { responded?: Promise<Response> } = {};
  const waits: Promise<unknown>[] = [];
  for (const listener of worker.events.fetch ?? []) {
    listener({
      request,
      respondWith(promise: Promise<Response>) {
        state.responded = Promise.resolve(promise);
      },
      waitUntil(promise: Promise<unknown>) {
        waits.push(Promise.resolve(promise));
      },
    });
  }
  if (!state.responded) {
    await Promise.all(waits);
    return { handled: false as const, response: undefined };
  }
  const response = await state.responded;
  await Promise.all(waits);
  return { handled: true as const, response };
}

function swRequest(
  pathname: string,
  init: { method?: string; mode?: string; headers?: Record<string, string> } = {},
) {
  return {
    url: new URL(pathname, SW_ORIGIN).href,
    method: init.method ?? "GET",
    mode: init.mode ?? "cors",
    headers: new Headers(init.headers ?? {}),
  };
}

describe("direct pilot Service Worker cache isolation", () => {
  it("isolates pilot caches, lets normal activation clean them, and bypasses sensitive APIs", async () => {
    const pilotSource = withDirectPilotServiceWorker(PUBLIC_SW, "revision-a");
    expect(pilotSource).not.toBe(PUBLIC_SW);
    expect(pilotSource).toContain("const CACHE_PREFIX = 'mytv-shell-pilot-';");
    expect(pilotSource).toContain("'-revision-a';");
    expect(pilotSource).toContain("'/assets/direct-pilot.js'");
    expect(withDirectPilotServiceWorker(PUBLIC_SW, "revision-b")).not.toBe(pilotSource);
    expect(readFileSync(resolve(ROOT, "public/sw.js"), "utf8")).toBe(PUBLIC_SW);

    const normal = createSwWorker(PUBLIC_SW);
    await runSwLifecycle(normal, "install");
    const normalCaches = [...normal.stores.keys()];
    expect(normalCaches).toHaveLength(1);
    expect(normalCaches[0].startsWith("mytv-shell-")).toBe(true);
    expect(normalCaches[0].startsWith("mytv-shell-pilot-")).toBe(false);

    const pilot = createSwWorker(pilotSource, normal.stores);
    await runSwLifecycle(pilot, "install");
    const pilotCaches = [...pilot.stores.keys()].filter((name) =>
      name.startsWith("mytv-shell-pilot-"),
    );
    expect(pilotCaches).toHaveLength(1);
    expect([...pilot.stores.keys()].some((name) => name === normalCaches[0])).toBe(true);

    const pilotStore = pilot.stores.get(pilotCaches[0])!;
    expect(pilotStore.has(SW_ORIGIN + "/assets/direct-pilot.js")).toBe(true);

    const before = new Set(pilotStore.keys());
    for (const request of [
      swRequest("/api/admin/pilot-config"),
      swRequest("/api/admin/pilot-matrix", { mode: "navigate" }),
      swRequest("/api/v2/playback/plans"),
      swRequest("/api/v2/playback/leases/renew", { method: "POST" }),
      swRequest("/api/v2/playback/leases/stop", { method: "POST" }),
    ]) {
      const result = await dispatchSwFetch(pilot, request);
      expect(result.handled).toBe(false);
    }
    expect(new Set(pilotStore.keys())).toEqual(before);

    pilot.stores.set("mytv-shell-pilot-vold", new Map());
    await runSwLifecycle(pilot, "activate");
    expect(pilot.stores.has(normalCaches[0])).toBe(true);
    expect(pilot.stores.has(pilotCaches[0])).toBe(true);
    expect(pilot.stores.has("mytv-shell-pilot-vold")).toBe(false);

    // Rolling back to the untouched normal Service Worker removes pilot caches.
    await runSwLifecycle(normal, "activate");
    expect(normal.stores.has(normalCaches[0])).toBe(true);
    expect(normal.stores.has(pilotCaches[0])).toBe(false);
  });

  it("keeps pilot-modified scripts out of an already-active normal SW cache", async () => {
    const normal = createSwWorker(PUBLIC_SW);
    await runSwLifecycle(normal, "install");
    const cacheName = [...normal.stores.keys()][0];
    const cache = normal.stores.get(cacheName)!;
    const appKey = SW_ORIGIN + "/assets/app.js";
    const directKey = SW_ORIGIN + "/assets/direct-pilot.js";
    const originalApp = await cache.get(appKey)!.clone().text();

    normal.setHandler(async (request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/assets/app.js" || pathname === "/assets/direct-pilot.js") {
        return new Response("pilot" + pathname, {
          status: 200,
          headers: {
            "content-type": "text/javascript",
            "cache-control": "no-store",
          },
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    const normalApp = await dispatchSwFetch(normal, swRequest("/assets/app.js"));
    expect(normalApp.handled).toBe(true);
    expect(await normalApp.response!.text()).toBe(originalApp);
    expect(await cache.get(appKey)!.clone().text()).toBe(originalApp);

    const pilotDirect = await dispatchSwFetch(normal, swRequest("/assets/direct-pilot.js"));
    expect(pilotDirect.handled).toBe(true);
    expect(await pilotDirect.response!.text()).toBe("pilot/assets/direct-pilot.js");
    expect(cache.has(directKey)).toBe(false);
  });
});

describe("direct pilot build outputs", () => {
  it("applies beta-only Tuxiaobei markers and isolates formal and pilot artifacts", async () => {
    const fixtureRoot = createBuildFixture({ probeTuxiaobei: true });
    try {
      await expect(
        buildPages({ rootDir: fixtureRoot, beta: false, directPilot: true, env: {} }),
      ).rejects.toThrow(/requires --beta/);

      const formalDir = (await buildPages({
        rootDir: fixtureRoot,
        beta: false,
        directPilot: false,
        env: {},
      })) as string;
      expect(formalDir).toBe(join(fixtureRoot, "dist", "pages"));
      expect(existsSync(join(fixtureRoot, "dist", "pages-pilot"))).toBe(false);
      expect(readFileSync(resolve(formalDir, "assets/app.js"), "utf8")).toBe(PUBLIC_APP);
      expect(readFileSync(resolve(formalDir, "sw.js"), "utf8")).toBe(PUBLIC_SW);
      expect(readFileSync(resolve(formalDir, "_headers"), "utf8")).toBe(PUBLIC_HEADERS);
      expect(readFileSync(resolve(formalDir, "index.html"), "utf8")).toBe(PUBLIC_HTML);
      const formalWorker = readFileSync(resolve(formalDir, "_worker.js"), "utf8");
      expect(formalWorker).not.toContain(TUXIAOBEI_PROBE);
      expect(formalWorker).not.toContain("__MYTV_TUXIAOBEI__");
      expect(formalWorker).not.toContain(TUXIAOBEI_API_PATH);
      expect(existsSync(resolve(formalDir, "assets/direct-pilot.js"))).toBe(false);

      const normalDir = (await buildPages({
        rootDir: fixtureRoot,
        beta: true,
        directPilot: false,
        env: {},
      })) as string;
      expect(normalDir).toBe(join(fixtureRoot, "dist", "pages"));
      expect(existsSync(join(fixtureRoot, "dist", "pages-pilot"))).toBe(false);
      expect(readFileSync(resolve(normalDir, "assets/app.js"), "utf8")).toBe(PUBLIC_APP);
      expect(readFileSync(resolve(normalDir, "sw.js"), "utf8")).toBe(PUBLIC_SW);
      const betaHeaders = withBetaMediaHosts(PUBLIC_HEADERS);
      const normalHeaders = readFileSync(resolve(normalDir, "_headers"), "utf8");
      expect(normalHeaders).toBe(withTuxiaobeiMediaOrigin(betaHeaders));
      expect(cspTokens(normalHeaders, "media-src").filter((token) => token === TUXIAOBEI_MEDIA_ORIGIN)).toHaveLength(1);
      expect(cspTokens(normalHeaders, "connect-src")).toEqual(cspTokens(betaHeaders, "connect-src"));
      expect(cspTokens(normalHeaders, "connect-src")).not.toContain(TUXIAOBEI_MEDIA_ORIGIN);
      expect(normalHeaders.split(TUXIAOBEI_MEDIA_ORIGIN)).toHaveLength(2);
      expect(readFileSync(resolve(normalDir, "index.html"), "utf8")).toBe(
        withTuxiaobeiDocument(PUBLIC_HTML),
      );
      expect(existsSync(resolve(normalDir, "assets/direct-pilot.js"))).toBe(false);
      const normalWorker = readFileSync(resolve(normalDir, "_worker.js"), "utf8");
      expect(normalWorker).toContain(TUXIAOBEI_PROBE);
      expect(normalWorker).not.toContain("__MYTV_TUXIAOBEI__");
      expect(normalWorker).toContain(TUXIAOBEI_API_PATH);
      for (const marker of [
        "/api/admin/pilot-config",
        "/api/admin/pilot-matrix",
        "/api/v2/playback/plans",
        "/api/v2/playback/leases/renew",
        "/api/v2/playback/leases/stop",
      ]) {
        expect(normalWorker).not.toContain(marker);
      }

      const pilotDir = (await buildPages({
        rootDir: fixtureRoot,
        beta: true,
        directPilot: true,
        env: {},
      })) as string;
      expect(pilotDir).toBe(join(fixtureRoot, "dist", "pages-pilot"));
      expect(readFileSync(resolve(normalDir, "assets/app.js"), "utf8")).toBe(PUBLIC_APP);
      expect(readFileSync(resolve(normalDir, "sw.js"), "utf8")).toBe(PUBLIC_SW);
      const expectedApp = `${PUBLIC_APP}${PUBLIC_APP.endsWith("\n") ? "" : "\n"}${APP_BOOTSTRAP}`;
      expect(readFileSync(resolve(pilotDir, "assets/app.js"), "utf8")).toBe(expectedApp);
      const client = readFileSync(resolve(pilotDir, "assets/direct-pilot.js"), "utf8");
      expect(client.length).toBeGreaterThan(0);
      expect(client).toContain("installDirectPilot");
      const revision = createHash("sha256")
        .update(expectedApp)
        .update("\0")
        .update(client)
        .digest("hex")
        .slice(0, 16);
      const pilotSw = readFileSync(resolve(pilotDir, "sw.js"), "utf8");
      expect(pilotSw).toBe(withDirectPilotServiceWorker(PUBLIC_SW, revision));
      const pilotWorker = readFileSync(resolve(pilotDir, "_worker.js"), "utf8");
      expect(pilotWorker).not.toContain(TUXIAOBEI_PROBE);
      expect(pilotWorker).not.toContain("__MYTV_TUXIAOBEI__");
      expect(pilotWorker).not.toContain(TUXIAOBEI_API_PATH);
      for (const marker of [
        "/api/admin/pilot-config",
        "/api/admin/pilot-matrix",
        "/api/v2/playback/plans",
        "/api/v2/playback/leases/renew",
        "/api/v2/playback/leases/stop",
      ]) {
        expect(pilotWorker).toContain(marker);
      }

      const headers = readFileSync(resolve(pilotDir, "_headers"), "utf8");
      expect(readFileSync(resolve(pilotDir, "index.html"), "utf8")).toBe(PUBLIC_HTML);
      expect(headers).not.toContain(TUXIAOBEI_MEDIA_ORIGIN);
      expect(headers).toMatch(/\/assets\/app\.js\n  Cache-Control: no-store/);
      expect(headers).toMatch(/\/assets\/direct-pilot\.js\n  Cache-Control: no-store/);
      const pilotOrigins = await resolvePilotMediaOrigins(ROOT);
      const media = cspTokens(headers, "media-src");
      const connect = cspTokens(headers, "connect-src");
      for (const origin of pilotOrigins) {
        expect(media.filter((token) => token === origin)).toHaveLength(1);
        expect(connect.filter((token) => token === origin)).toHaveLength(1);
      }
      for (const token of [...media, ...connect]) {
        if (token.startsWith("'") || token === "blob:") continue;
        expect(token).toMatch(/^https:\/\//);
        expect(token).not.toContain("*");
      }

      expect(readFileSync(resolve(fixtureRoot, "public/assets/app.js"), "utf8")).toBe(PUBLIC_APP);
      expect(readFileSync(resolve(fixtureRoot, "public/sw.js"), "utf8")).toBe(PUBLIC_SW);
      expect(readFileSync(resolve(fixtureRoot, "public/_headers"), "utf8")).toBe(PUBLIC_HEADERS);
      expect(readFileSync(resolve(fixtureRoot, "public/index.html"), "utf8")).toBe(PUBLIC_HTML);
      expect(readFileSync(resolve(ROOT, "public/assets/app.js"), "utf8")).toBe(PUBLIC_APP);
      expect(readFileSync(resolve(ROOT, "public/sw.js"), "utf8")).toBe(PUBLIC_SW);
      expect(readFileSync(resolve(ROOT, "public/_headers"), "utf8")).toBe(PUBLIC_HEADERS);
      expect(readFileSync(resolve(ROOT, "public/index.html"), "utf8")).toBe(PUBLIC_HTML);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }, 30_000);
});

const mockDirectPilotRoutes = vi.mocked(directPilotRoutes);

function testEnv(assetsFetch = vi.fn(async () => new Response("original-asset"))) {
  const env = {
    DB: {},
    ASSETS: { fetch: assetsFetch },
  } as unknown as Env;
  return { env, assetsFetch };
}

describe("direct pilot Worker wrapper", () => {
  beforeEach(() => {
    mockDirectPilotRoutes.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["GET", "/api/admin/pilot-config"],
    ["GET", "/api/admin/pilot-matrix"],
    ["POST", "/api/v2/playback/plans"],
    ["POST", "/api/v2/playback/leases/renew"],
    ["POST", "/api/v2/playback/leases/stop"],
  ])("routes exact %s %s to the pilot handler", async (method, pathname) => {
    mockDirectPilotRoutes.mockResolvedValue(new Response("pilot", { status: 200 }));
    const { env } = testEnv();
    const request = new Request("https://mytv.test" + pathname, {
      method,
      headers:
        method === "POST"
          ? { origin: "https://mytv.test", "content-type": "application/json" }
          : undefined,
      body: method === "POST" ? "{}" : undefined,
    });
    const response = await pilotWorker.fetch(request, env);
    expect(response.status).toBe(200);
    expect(mockDirectPilotRoutes).toHaveBeenCalledTimes(1);
    expect(mockDirectPilotRoutes).toHaveBeenCalledWith(request, env, pathname);
  });

  it("falls through to the original Worker for non-exact and unmatched paths", async () => {
    const { env, assetsFetch } = testEnv();
    mockDirectPilotRoutes.mockResolvedValue(null);
    const asset = await pilotWorker.fetch(
      new Request("https://mytv.test/assets/app.js"),
      env,
    );
    expect(await asset.text()).toBe("original-asset");
    expect(assetsFetch).toHaveBeenCalledTimes(1);
    expect(mockDirectPilotRoutes).not.toHaveBeenCalled();

    const trailing = await pilotWorker.fetch(
      new Request("https://mytv.test/api/admin/pilot-config/"),
      env,
    );
    expect(trailing.status).toBe(404);
    const trailingBody = await responseJson(trailing);
    expect(trailingBody.error.code).toBe("not_found");
    expect(trailingBody).not.toHaveProperty("version");
    expect(mockDirectPilotRoutes).not.toHaveBeenCalled();

    const legacy = await pilotWorker.fetch(
      new Request("https://mytv.test/api/not-a-pilot-route"),
      env,
    );
    expect(legacy.status).toBe(404);
    const legacyBody = await responseJson(legacy);
    expect(legacyBody.error.code).toBe("not_found");
    expect(legacyBody).not.toHaveProperty("version");
    expect(mockDirectPilotRoutes).not.toHaveBeenCalled();

    const unmatched = await pilotWorker.fetch(
      new Request("https://mytv.test/api/v2/playback/plans", {
        method: "POST",
        headers: { origin: "https://mytv.test", "content-type": "application/json" },
        body: "{}",
      }),
      env,
    );
    expect(unmatched.status).toBe(404);
    expect(unmatched.headers.get("cache-control")).toBe("no-store");
    expect(await responseJson(unmatched)).toEqual({
      version: 2,
      error: { code: "not_found", message: "接口不存在" },
    });
    expect(mockDirectPilotRoutes).toHaveBeenCalledTimes(1);
  });

  it("normalizes outer cross-site and thrown errors without leaking raw exceptions", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = testEnv();
    const crossSite = await pilotWorker.fetch(
      new Request("https://mytv.test/api/v2/playback/plans", {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: "{}",
      }),
      env,
    );
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers.get("cache-control")).toBe("no-store");
    expect(await responseJson(crossSite)).toEqual({
      version: 2,
      error: { code: "csrf_invalid", message: "请求来源不被允许" },
    });
    expect(mockDirectPilotRoutes).not.toHaveBeenCalled();

    const post = () =>
      new Request("https://mytv.test/api/v2/playback/plans", {
        method: "POST",
        headers: { origin: "https://mytv.test", "content-type": "application/json" },
        body: "{}",
      });

    mockDirectPilotRoutes.mockRejectedValueOnce(new HttpError(500, "internal_error", "RAW_HTTP_ERROR"));
    const handledHttpError = await pilotWorker.fetch(post(), env);
    expect(handledHttpError.status).toBe(500);
    expect(handledHttpError.headers.get("cache-control")).toBe("no-store");
    const handledHttpBody = await responseJson(handledHttpError);
    expect(handledHttpBody).toEqual({
      version: 2,
      error: { code: "internal_error", message: "服务器内部错误" },
    });
    expect(JSON.stringify(handledHttpBody)).not.toContain("RAW_HTTP_ERROR");

    mockDirectPilotRoutes.mockRejectedValueOnce(new Error("RAW_EXCEPTION_STACK"));
    const handledException = await pilotWorker.fetch(post(), env);
    expect(handledException.status).toBe(500);
    const handledExceptionBody = await responseJson(handledException);
    expect(handledExceptionBody).toEqual({
      version: 2,
      error: { code: "internal_error", message: "服务器内部错误" },
    });
    expect(JSON.stringify(handledExceptionBody)).not.toContain("RAW_EXCEPTION_STACK");
    expect(consoleError).toHaveBeenCalled();
  });

  it.each([
    [401, "unauthorized", "请先登录", "auth_required"],
    [403, "forbidden", "需要管理员权限", "provider_disabled"],
    [403, "csrf_failed", "CSRF 校验失败，请刷新页面后重试", "csrf_invalid"],
    [403, "bad_origin", "请求来源不被允许", "csrf_invalid"],
  ])(
    "normalizes versionless %i %s errors returned by directPilotRoutes",
    async (status, rawCode, message, expectedCode) => {
      mockDirectPilotRoutes.mockResolvedValue(
        new Response(JSON.stringify({ error: { code: rawCode, message } }), {
          status,
          headers: {
            "content-type": "application/json",
            "cache-control": "private, max-age=60",
            "x-preserved": "yes",
          },
        }),
      );
      const { env } = testEnv();
      const response = await pilotWorker.fetch(
        new Request("https://mytv.test/api/v2/playback/leases/renew", {
          method: "POST",
          headers: { origin: "https://mytv.test", "content-type": "application/json" },
          body: "{}",
        }),
        env,
      );
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-preserved")).toBe("yes");
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(await responseJson(response)).toEqual({
        version: 2,
        error: { code: expectedCode, message },
      });
    },
  );

  it("preserves existing v2 errors, admin GET errors and old entries", async () => {
    const existingBody = {
      version: 2,
      error: { code: "lease_invalid", message: "租约已失效", requestId: "req-safe" },
    };
    mockDirectPilotRoutes.mockResolvedValueOnce(
      new Response(JSON.stringify(existingBody), {
        status: 403,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-existing": "kept",
        },
      }),
    );
    const { env } = testEnv();
    const existing = await pilotWorker.fetch(
      new Request("https://mytv.test/api/v2/playback/leases/stop", {
        method: "POST",
        headers: { origin: "https://mytv.test", "content-type": "application/json" },
        body: "{}",
      }),
      env,
    );
    expect(existing.status).toBe(403);
    expect(existing.headers.get("cache-control")).toBe("no-store");
    expect(existing.headers.get("x-existing")).toBe("kept");
    expect(await responseJson(existing)).toEqual(existingBody);

    const adminBody = { error: { code: "forbidden", message: "需要管理员权限" } };
    mockDirectPilotRoutes.mockResolvedValueOnce(
      new Response(JSON.stringify(adminBody), {
        status: 403,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      }),
    );
    const admin = await pilotWorker.fetch(
      new Request("https://mytv.test/api/admin/pilot-config"),
      env,
    );
    expect(admin.status).toBe(403);
    expect(await responseJson(admin)).toEqual(adminBody);
  });
});
