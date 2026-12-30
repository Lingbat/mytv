/**
 * 0.17.2 D4 音乐纯元数据与旧 Resolver 网络隔离实证（无真实网络）。
 *
 * 覆盖两类边界：
 * 1. scripts/direct-pilot/music-metadata.mjs 只做本地合成纯元数据查询，导入与执行
 *    均不触达 fetch、Socket、DNS、子进程或任何 Resolver 模块/接口。
 * 2. 旧 Resolver 的媒体探测仅存在于其显式请求路径，且只使用注入的 fetchImpl；
 *    创建旧 Resolver 或执行纯元数据查询不会触发它，也不触碰全局 fetch。
 *
 * 所有域名均为保留 .example 示例域名，所有网络出口由内存桩或注入函数替代。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const execFileAsync = promisify(execFile);

const MUSIC_METADATA_PATH = resolve("scripts/direct-pilot/music-metadata.mjs");
const MUSIC_METADATA_URL = pathToFileURL(MUSIC_METADATA_PATH).href;
const RESOLVER_SERVER_PATH = resolve("services/lx-resolver/server.mjs");
const TOKEN = "unit-test-token-0123456789abcdef";

const musicMetadata: any = await import(MUSIC_METADATA_URL);
const { createResolverService, createRequestHandler }: any = await import(
  pathToFileURL(RESOLVER_SERVER_PATH).href
);

const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const CLEAN_ROOM_SCRIPT = String.raw`
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const traps = [];
const trap = (label) => (...args) => {
  traps.push(label);
  throw new Error("network trap triggered: " + label);
};
const patch = (moduleName, keys) => {
  let mod;
  try {
    mod = require(moduleName);
  } catch {
    return;
  }
  for (const key of keys) {
    if (typeof mod[key] === "function") {
      mod[key] = trap(moduleName + "." + key);
    }
  }
};
patch("node:http", ["request", "get"]);
patch("node:https", ["request", "get"]);
patch("node:http2", ["connect"]);
patch("node:net", ["connect", "createConnection"]);
patch("node:tls", ["connect"]);
patch("node:dns", ["lookup", "resolve", "resolve4", "resolve6"]);
patch("node:dns/promises", ["lookup", "resolve", "resolve4", "resolve6"]);
patch("node:child_process", [
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]);
try {
  const { syncBuiltinESMExports } = require("node:module");
  if (typeof syncBuiltinESMExports === "function") syncBuiltinESMExports();
} catch {}
globalThis.fetch = trap("globalThis.fetch");
globalThis.WebSocket = class {
  constructor() {
    traps.push("globalThis.WebSocket");
    throw new Error("network trap triggered: globalThis.WebSocket");
  }
};
globalThis.XMLHttpRequest = class {
  constructor() {
    traps.push("globalThis.XMLHttpRequest");
    throw new Error("network trap triggered: globalThis.XMLHttpRequest");
  }
};

const mod = await import(process.env.TARGET_MODULE_URL);
const envConfig = mod.musicMetadataConfigFromEnv({ MYTV_PILOT_MUSIC_METADATA: "1" });
const enabled = mod.createMusicMetadataPilot({ enabled: true });
const lookedUpIds = mod.SYNTHETIC_MUSIC_CATALOG.map((track) => enabled.lookup({ trackId: track.id }).id);
let disabledCode = null;
try {
  mod.createMusicMetadataPilot().lookup({ trackId: mod.SYNTHETIC_MUSIC_CATALOG[0].id });
} catch (error) {
  disabledCode = error && typeof error.code === "string" ? error.code : "unknown";
}
let invalidCode = null;
try {
  enabled.lookup({ trackId: "https://example.test/music/track" });
} catch (error) {
  invalidCode = error && typeof error.code === "string" ? error.code : "unknown";
}
console.log(JSON.stringify({
  traps,
  envConfig,
  lookedUpIds,
  disabledCode,
  invalidCode,
}));
`;

async function makeMusicFreeState(): Promise<string> {
  const dir = await mkdtemp(resolve(tmpdir(), "mytv-pilot-music-isolation-"));
  tempDirs.push(dir);
  await mkdir(resolve(dir, "scripts"), { recursive: true });
  const source = `module.exports = {
  platform: "demo",
  supportedSearchType: ["music"],
  async getMediaSource(info, quality) {
    return { url: "https://media.aa.example/sample.mp3", kind: "progressive" };
  },
  async search(keyword, page, type) {
    return { data: [] };
  }
};
`;
  await writeFile(resolve(dir, "scripts", "mf-demo.js"), source, "utf8");
  const registry = {
    version: 1,
    scripts: [
      {
        id: "mf-demo",
        name: "合成 MusicFree 隔离样例",
        protocol: "musicfree",
        platform: "demo",
        file: "mf-demo.js",
        version: "1.0.0",
        enabled: true,
        priority: 100,
        allowHosts: ["media.aa.example"],
        sha256: createHash("sha256").update(source).digest("hex"),
      },
    ],
  };
  await writeFile(resolve(dir, "registry.json"), JSON.stringify(registry), "utf8");
  return dir;
}

async function makeResolverHandler(
  stateDir: string,
  fetchImpl: (input: string | URL, init?: any) => Promise<Response>,
): Promise<any> {
  const service = await createResolverService({
    stateDir,
    fetchImpl,
    logger: { info() {}, warn() {}, error() {}, log() {} },
    hostLimits: { initTimeoutMs: 1000, callTimeoutMs: 1000, requestTimeoutMs: 500 },
    verifyTimeoutMs: 300,
    verifyBytes: 4096,
    // Explicit null avoids DNS resolution; the probe still goes only through fetchImpl.
    dnsLookup: null,
  });
  return createRequestHandler(service, { token: TOKEN, logger: { info() {}, warn() {}, error() {}, log() {} } });
}

async function runRequest(
  handler: any,
  request: { method?: string; url: string; headers?: Record<string, string>; body?: unknown },
): Promise<{ status: number; body: any }> {
  const headers = Object.fromEntries(
    Object.entries(request.headers || {}).map(([key, value]) => [key.toLowerCase(), value]),
  );
  const rawBody = request.body === undefined
    ? ""
    : (typeof request.body === "string" ? request.body : JSON.stringify(request.body));
  const req: any = Readable.from(rawBody ? [Buffer.from(rawBody, "utf8")] : []);
  req.method = request.method || "GET";
  req.url = request.url;
  req.headers = headers;
  const res: any = {
    headersSent: false,
    statusCode: 0,
    responseHeaders: {},
    rawBody: "",
    writeHead(status: number, responseHeaders: Record<string, string>) {
      this.headersSent = true;
      this.statusCode = status;
      this.responseHeaders = responseHeaders;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) this.rawBody += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    },
  };
  await handler(req, res);
  return {
    status: res.statusCode,
    body: res.rawBody ? JSON.parse(res.rawBody) : null,
  };
}

describe("pilot music pure metadata and old Resolver isolation", () => {
  it("imports and exercises the pure metadata module with every network surface trapped", async () => {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", CLEAN_ROOM_SCRIPT],
      {
        env: {
          ...process.env,
          TARGET_MODULE_URL: MUSIC_METADATA_URL,
          NODE_NO_WARNINGS: "1",
        },
        timeout: 15000,
        maxBuffer: 1024 * 1024,
      },
    );
    expect(stderr).not.toMatch(/network trap triggered/i);
    const result = JSON.parse(stdout);
    expect(result.traps).toEqual([]);
    expect(result.envConfig).toEqual({ enabled: true });
    expect(result.lookedUpIds).toEqual(
      musicMetadata.SYNTHETIC_MUSIC_CATALOG.map((track: any) => track.id),
    );
    expect(result.disabledCode).toBe("music_metadata_disabled");
    expect(result.invalidCode).toBe("invalid_music_metadata_request");
  });

  it("keeps pure metadata lookups free of global fetch, sockets, and private Resolver config reads", () => {
    const fetchMock = vi.fn(() => Promise.reject(new Error("network forbidden")));
    const socketMock = vi.fn(() => {
      throw new Error("network forbidden");
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", socketMock);
    vi.stubGlobal("XMLHttpRequest", socketMock);

    let privateGetterCalls = 0;
    const envWithSentinels: Record<string, unknown> = {
      [musicMetadata.MUSIC_METADATA_ENABLED_ENV]: "1",
    };
    Object.defineProperty(envWithSentinels, "LX_RESOLVER_TOKEN", {
      enumerable: true,
      get() {
        privateGetterCalls += 1;
        return "must-not-read-token";
      },
    });
    Object.defineProperty(envWithSentinels, "LX_RESOLVER_URL", {
      enumerable: true,
      get() {
        privateGetterCalls += 1;
        return "https://resolver.invalid.example";
      },
    });

    const config = musicMetadata.musicMetadataConfigFromEnv(envWithSentinels);
    expect(config).toEqual({ enabled: true });
    const pilot = musicMetadata.createMusicMetadataPilot(config);
    for (const track of musicMetadata.SYNTHETIC_MUSIC_CATALOG) {
      expect(pilot.lookup({ trackId: track.id })).toMatchObject({ id: track.id });
    }
    expect(() => pilot.lookup({ trackId: "https://example.test/music/track" })).toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(socketMock).not.toHaveBeenCalled();
    expect(privateGetterCalls).toBe(0);

    const exportedNames = Object.keys(musicMetadata).sort();
    expect(exportedNames).toEqual([
      "MUSIC_METADATA_ENABLED_ENV",
      "MUSIC_METADATA_SCHEMA",
      "MUSIC_METADATA_TRACK_FIELDS",
      "MusicMetadataError",
      "SYNTHETIC_MUSIC_CATALOG",
      "createMusicMetadataPilot",
      "musicMetadataConfigFromEnv",
      "stableMusicTrackId",
    ]);
    for (const forbidden of [
      "resolve",
      "resolveMusicPlayback",
      "audioInfo",
      "probe",
      "executePlugin",
      "postResolver",
      "fetch",
    ]) {
      expect(exportedNames).not.toContain(forbidden);
    }
  });

  it("has a source-level capability boundary with no network, dynamic code, or Resolver references", () => {
    const source = readFileSync(MUSIC_METADATA_PATH, "utf8");
    expect(source.match(/^import\s.+$/gm) ?? []).toEqual([
      'import { createHash } from "node:crypto";',
    ]);
    expect(source.match(/process\.[A-Za-z_]+/g) ?? []).toEqual(["process.env"]);
    expect(source).not.toMatch(/\bimport\s*\(/);
    expect(source).not.toMatch(/\brequire\s*\(/);
    expect(source).not.toMatch(/\beval\s*\(/);
    expect(source).not.toMatch(/new\s+Function\b/);

    for (const forbidden of [
      "fetch",
      "XMLHttpRequest",
      "WebSocket",
      "node:http",
      "node:https",
      "node:http2",
      "node:net",
      "node:tls",
      "node:dns",
      "node:child_process",
      "undici",
      "createResolverService",
      "createRequestHandler",
      "services/lx-resolver",
      "lx-resolver",
      "lx-host",
      "musicfree-host",
      "audio-probe",
      "server.mjs",
      "postResolver",
      "/resolve",
      "/audio-info",
      "probeStream",
      "probeAudioSource",
      "real_browser",
      "headers",
      "scriptId",
      "musicInfo",
      "plugins",
    ]) {
      expect(source).not.toContain(forbidden);
    }
  });

  it("keeps old Resolver probing confined to its explicit route and injected fetch", async () => {
    const resolverFetches: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const globalFetch = vi.fn(() => Promise.reject(new Error("global fetch forbidden")));
    vi.stubGlobal("fetch", globalFetch);

    const stateDir = await makeMusicFreeState();
    const handler = await makeResolverHandler(stateDir, async (input, init = {}) => {
      resolverFetches.push({
        url: String(input),
        method: init.method || "GET",
        headers: init.headers || {},
      });
      return new Response("ID3" + "x".repeat(64), {
        status: 206,
        headers: { "content-type": "audio/mpeg" },
      });
    });

    // Creating the old Resolver and executing pure metadata lookups must not
    // trigger the injected Resolver fetch or the global fetch stub.
    expect(resolverFetches).toHaveLength(0);
    const pilot = musicMetadata.createMusicMetadataPilot({ enabled: true });
    for (const track of musicMetadata.SYNTHETIC_MUSIC_CATALOG) {
      expect(pilot.lookup({ trackId: track.id }).id).toBe(track.id);
    }
    expect(resolverFetches).toHaveLength(0);
    expect(globalFetch).not.toHaveBeenCalled();

    // Only an explicit old Resolver /resolve call enters its probe path, and
    // even that uses the injected fetchImpl, never the global fetch.
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: {
        protocol: "musicfree",
        platform: "demo",
        scriptId: "mf-demo",
        musicInfo: { id: "synthetic-1" },
      },
    });
    expect(response.status).toBe(200);
    expect(response.body?.ok).toBe(true);
    expect(resolverFetches.length).toBeLessThanOrEqual(1);
    for (const probe of resolverFetches) {
      expect(probe.url).toBe("https://media.aa.example/sample.mp3");
      expect(probe.method).toBe("GET");
      if (probe.headers.Range !== undefined) {
        expect(probe.headers.Range).toBe("bytes=0-4095");
      }
    }
    expect(globalFetch).not.toHaveBeenCalled();

    // Pure metadata remains unaffected after the old Resolver path ran and
    // never adds any Resolver fetch call of its own.
    const resolverFetchCountAfterExplicitRoute = resolverFetches.length;
    const secondTrack = musicMetadata.SYNTHETIC_MUSIC_CATALOG[1];
    expect(pilot.lookup({ trackId: secondTrack.id }).id).toBe(secondTrack.id);
    expect(resolverFetches).toHaveLength(resolverFetchCountAfterExplicitRoute);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("keeps pure metadata free of the old Resolver entrypoints", () => {
    const resolverSource = readFileSync(RESOLVER_SERVER_PATH, "utf8");
    expect(resolverSource).toMatch(/"\/resolve"\s*:/);
    expect(resolverSource).toMatch(/"\/audio-info"\s*:/);

    const metadataSource = readFileSync(MUSIC_METADATA_PATH, "utf8");
    for (const token of [
      "services/lx-resolver",
      "createResolverService",
      "createRequestHandler",
      "/resolve",
      "/audio-info",
      "probeStream",
      "probeAudioSource",
      "lx-host",
      "musicfree-host",
      "audio-probe",
      "server.mjs",
    ]) {
      expect(metadataSource).not.toContain(token);
    }
  });
});
