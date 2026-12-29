import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { deflateRawSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

const {
  createResolverService,
  createRequestHandler,
  RESOLVER_SERVICE_NAME,
  RESOLVER_VERSION,
  URL_CACHE_TTL_MS,
  NEGATIVE_CACHE_TTL_MS,
}: any = await import(pathToFileURL(resolve("services/lx-resolver/server.mjs")).href);
const {
  createMusicFreeHost,
  MUSICFREE_LIMITS,
}: any = await import(pathToFileURL(resolve("services/lx-resolver/musicfree-host.mjs")).href);
const {
  isPrivateHostname,
  isHostAllowed,
}: any = await import(pathToFileURL(resolve("services/lx-resolver/lx-host.mjs")).href);
const { activeLyricIndex, alignLyricLines, parseLrc }: any = await import(
  pathToFileURL(resolve("public/assets/music-lyrics.js")).href
);

const TOKEN = "unit-test-token-0123456789abcdef";
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function audioResponse(status = 206, bytes = "abc") {
  return new Response(bytes, {
    status,
    headers: { "content-type": "audio/mpeg" },
  });
}

const KRC_XOR_KEY = Buffer.from([
  0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47,
  0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69,
]);

function makeKrcBytes(plainText: string) {
  const compressed = deflateRawSync(Buffer.from(plainText, "utf8"));
  const wire = Buffer.alloc(6 + compressed.length);
  wire.write("krc1", 0, "ascii");
  wire[4] = 0;
  wire[5] = 0;
  for (let i = 0; i < compressed.length; i += 1) {
    wire[6 + i] = compressed[i] ^ KRC_XOR_KEY[(6 + i) % KRC_XOR_KEY.length];
  }
  return wire;
}

function gzipBase64(text: string) {
  return gzipSync(Buffer.from(text, "utf8")).toString("base64");
}

function lxScript(handlerBody: string, sources = `{
    kw: { name: '酷我', type: 'music', actions: ['musicUrl', 'search', 'lyric'], qualitys: ['320k', '128k'], defaultQuality: '128k' }
  }`) {
  return `/*!
 * @name 合成 LX 音源
 * @description unit-test
 * @version 1.2.3
 * @author unit-test
 */
const { EVENT_NAMES, request, on, send } = globalThis.lx;
on(EVENT_NAMES.request, async ({ source, action, info }) => {
${handlerBody}
});
send(EVENT_NAMES.inited, { status: true, openDevTools: false, sources: ${sources} });
`;
}

async function makeState(entries: Array<any>) {
  const dir = await mkdtemp(resolve(tmpdir(), "mytv-music-resolver-"));
  tempDirs.push(dir);
  await mkdir(resolve(dir, "scripts"), { recursive: true });
  const registry = { version: 1, scripts: [] as any[] };
  for (const entry of entries) {
    const file = entry.file || `${entry.id}.js`;
    const source = String(entry.source || "");
    if (entry.writeFile !== false) {
      await writeFile(resolve(dir, "scripts", file), source, "utf8");
    }
    registry.scripts.push({
      id: entry.id,
      name: entry.name,
      protocol: entry.protocol,
      platform: entry.platform,
      file,
      version: entry.version,
      enabled: entry.enabled ?? true,
      priority: entry.priority ?? 100,
      allowHosts: entry.allowHosts ?? [],
      ...(entry.config ? { config: entry.config } : {}),
      sha256: entry.sha256 || createHash("sha256").update(source).digest("hex"),
    });
  }
  await writeFile(resolve(dir, "registry.json"), JSON.stringify(registry), "utf8");
  return dir;
}

async function makeService(stateDir: string, options: any = {}) {
  const logs: string[] = [];
  const logger = {
    info: (line: string) => logs.push(line),
    warn: (line: string) => logs.push(line),
    error: (line: string) => logs.push(line),
    log: (line: string) => logs.push(line),
  };
  const service = await createResolverService({
    stateDir,
    fetchImpl: options.fetchImpl || (async () => jsonResponse({})),
    now: options.now,
    logger,
    hostLimits: {
      initTimeoutMs: 1_000,
      callTimeoutMs: 1_000,
      requestTimeoutMs: 500,
      ...(options.hostLimits || {}),
    },
    verifyTimeoutMs: options.verifyTimeoutMs ?? 300,
    verifyBytes: options.verifyBytes ?? 4096,
    urlCacheTtlMs: options.urlCacheTtlMs,
    negativeCacheTtlMs: options.negativeCacheTtlMs,
    dnsLookup: options.dnsLookup,
  });
  const handler = createRequestHandler(service, { token: TOKEN, logger });
  return { service, handler, logs, logger };
}

async function runRequest(
  handler: any,
  request: { method?: string; url: string; headers?: Record<string, string>; body?: unknown },
) {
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
    headers: res.responseHeaders,
    body: res.rawBody ? JSON.parse(res.rawBody) : null,
  };
}

function auth() {
  return { authorization: `Bearer ${TOKEN}` };
}

function headerValue(headers: any, name: string) {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (String(key).toLowerCase() === target) return String(value);
  }
  return "";
}

async function makeMiguService(
  searchRows: (keyword: string) => unknown[],
  options: { now?: () => number; artists?: unknown[]; canListen?: (params: URLSearchParams) => boolean } = {},
) {
  const source = `
const axios = require("axios");
module.exports = {
  platform: "migu",
  supportedSearchType: ["music"],
  async search(keyword, page, type) {
    return (await axios.get("https://catalog.example.test/search", { params: { keyword, page, type } })).data;
  },
  async getArtistWorks() {
    return (await axios.get("https://catalog.example.test/artist")).data;
  },
  async getMediaSource(info, quality) {
    const { data } = await axios.get("https://catalog.example.test/can-listen", { params: {
      id: info.id, copyrightId: info.copyrightId, primaryKey: info.primaryKey, quality,
    } });
    return data.allowed ? { url: "https://cdn.example.test/sample.mp3" } : null;
  },
};
`;
  const stateDir = await makeState([{
    id: "mf-migu", name: "合成咪咕", version: "1.0.0", protocol: "musicfree", platform: "mg",
    allowHosts: ["catalog.example.test", "cdn.example.test"], source,
  }]);
  const calls: URL[] = [];
  const fixture = await makeService(stateDir, {
    now: options.now,
    fetchImpl: async (input: string) => {
      const url = new URL(input);
      calls.push(url);
      switch (url.pathname) {
        case "/search": return jsonResponse({ data: searchRows(url.searchParams.get("keyword") || ""), isEnd: true });
        case "/artist": return jsonResponse({ data: options.artists ?? [], isEnd: true });
        case "/can-listen": return jsonResponse({ allowed: options.canListen?.(url.searchParams) ?? true });
        case "/sample.mp3": return audioResponse();
        default: throw new Error("unexpected test request");
      }
    },
  });
  const request = (url: string, body: Record<string, unknown>) => runRequest(fixture.handler, {
    method: "POST", url, headers: auth(), body: { protocol: "musicfree", platform: "mg", scriptId: "mf-migu", ...body },
  });
  return { request, calls };
}

describe("music resolver service", () => {
  it("repairs only selected sparse artist tracks, retaining the plugin can-listen check", async () => {
    const artists = Array.from({ length: 48 }, (_, index) => ({
      id: `track-${index}`, contentId: `content-${index}`, title: `Fixture ${index}`, artist: "Fixture Artist",
    }));
    const { request, calls } = await makeMiguService((keyword) => {
      const artistTrack = artists.find((track) => track.title === keyword)!;
      return [
        { id: "other-edition", title: keyword, copyrightId: "different-rights" },
        {
          ...artistTrack,
          primaryKey: `pk-${artistTrack.id}`,
          _src: { migu: { copyrightId: `rights-${artistTrack.id}` } },
        },
      ];
    }, {
      artists,
      canListen: (params) => params.get("id") !== "track-5"
        && params.get("copyrightId") === `rights-${params.get("id")}`
        && params.get("primaryKey") === `pk-${params.get("id")}`,
    });
    const page = await request("/entity", { entityType: "artist", entityId: "fixture-artist" });
    expect(page.status).toBe(200);
    expect(page.body.items).toHaveLength(48);
    expect(page.body.items[0].meta).not.toHaveProperty("copyrightId");
    expect(calls.map((call) => call.pathname)).toEqual(["/artist"]);

    const selected = [0, 17, 47];
    for (const index of selected) {
      const response = await request("/resolve", { musicInfo: page.body.items[index].meta });
      expect(response.status).toBe(200);
    }
    const denied = await request("/resolve", { musicInfo: page.body.items[5].meta });
    expect(denied.status).toBe(502);
    expect(calls.filter((call) => call.pathname === "/search").map((call) => call.searchParams.get("keyword")))
      .toEqual([...selected, 5].map((index) => artists[index].title));
    expect(calls.filter((call) => call.pathname === "/can-listen" && call.searchParams.get("id") === "track-5").length)
      .toBeGreaterThan(0);
    expect(calls.filter((call) => call.pathname === "/sample.mp3")).toHaveLength(selected.length);
  });

  it("keeps complete and copyright-only records on the existing resolve path", async () => {
    const { request, calls } = await makeMiguService(() => [], {
      canListen: (params) => params.get("copyrightId") === "fixture-rights",
    });
    for (const musicInfo of [
      { id: "search-track", copyrightId: "fixture-rights", primaryKey: "fixture-key" },
      { id: "album-track", copyrightId: "fixture-rights" },
      { id: "sheet-track", _src: { migu: { copyrightId: "fixture-rights" } } },
    ]) {
      expect((await request("/resolve", { musicInfo, verify: false })).status).toBe(200);
    }
    expect(calls.map((call) => call.pathname)).toEqual(Array(3).fill("/can-listen"));
    expect(calls.map((call) => call.searchParams.get("primaryKey"))).toEqual(["fixture-key", null, null]);
  });

  it.each([
    [[{ contentId: "fixture-id", copyrightId: "wrong-namespace" }]],
    [[{ id: "fixture-id", songId: "other-song", copyrightId: "conflicting-identity" }]],
    [[{ id: "fixture-id", copyrightId: "right-one" }, { id: "fixture-id", copyrightId: "right-two" }]],
    [[{ id: "fixture-id", copyrightId: "right-one", _src: { migu: { copyrightId: "right-two" } } }]],
    [[{ id: "fixture-id", copyrightId: "right-one", primaryKey: "other-key" }]],
    [[{ id: "fixture-id", meta: { id: "other-track", copyrightId: "other-rights" } }]],
    [[{ id: "fixture-id", copyrightId: Number.MAX_SAFE_INTEGER + 1 }]],
  ])("rejects mismatched or conflicting copyright metadata (%j)", async (rows) => {
    const { request, calls } = await makeMiguService(() => rows);
    const response = await request("/resolve", {
      musicInfo: { id: "fixture-id", songId: "fixture-song", title: "Fixture", primaryKey: "stored-key" },
    });
    expect(response.status).toBe(502);
    expect(calls.map((call) => call.pathname)).toEqual(["/search"]);
  });

  it("shares bounded lookups across quality and retries old records after a metadata miss", async () => {
    const track = { id: "legacy-id", title: "Legacy Fixture", artist: "Fixture Artist" };
    let available = false;
    let currentTime = 1_000;
    const { request, calls } = await makeMiguService((keyword) => (
      available && keyword === "Legacy Fixture Fixture Artist"
        ? [{ ...track, copyrightId: "legacy-rights", primaryKey: "legacy-key" }]
        : [{ id: "lookalike-track", title: track.title, copyrightId: "lookalike-rights" }]
    ), { now: () => currentTime });
    const resolve = (quality: string, musicInfo = track) => request("/resolve", { musicInfo, quality, verify: false });
    const metadataCalls = () => calls.filter((call) => call.pathname === "/search");

    const misses = await Promise.all([resolve("standard"), resolve("high")]);
    expect(misses.map((result) => result.status)).toEqual([502, 502]);
    expect(metadataCalls()).toHaveLength(2);
    available = true;
    currentTime += NEGATIVE_CACHE_TTL_MS - 1;
    expect((await resolve("low")).status).toBe(502);
    expect(metadataCalls()).toHaveLength(2);
    const rich = { ...track, copyrightId: "legacy-rights" };
    expect((await resolve("standard", rich)).status).toBe(200);
    expect(metadataCalls()).toHaveLength(2);
    currentTime += 1;
    expect((await resolve("low")).status).toBe(200);
    expect(metadataCalls()).toHaveLength(4);
    expect((await resolve("high")).status).toBe(200);
    expect(metadataCalls()).toHaveLength(4);
  });

  it("serves /health without auth and protects /scripts with Bearer auth", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      version: "1.2.3",
      allowHosts: ["cdn.example.test"],
      config: { privateKey: "do-not-leak-this-config" },
      source: lxScript(`return 'https://cdn.example.test/a.mp3';`),
    }]);
    const { handler } = await makeService(stateDir);
    const health = await runRequest(handler, { url: "/health" });
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({
      ok: true,
      service: RESOLVER_SERVICE_NAME,
      version: RESOLVER_VERSION,
      scripts: 1,
    });
    expect(typeof health.body.uptimeMs).toBe("number");

    const noAuth = await runRequest(handler, { url: "/scripts" });
    expect(noAuth.status).toBe(401);
    expect(noAuth.body).toMatchObject({ ok: false, code: "unauthorized" });

    const wrongAuth = await runRequest(handler, { url: "/scripts", headers: { authorization: "Bearer wrong" } });
    expect(wrongAuth.status).toBe(401);

    const scripts = await runRequest(handler, { url: "/scripts", headers: auth() });
    expect(scripts.status).toBe(200);
    expect(scripts.body.ok).toBe(true);
    const entry = scripts.body.scripts[0];
    expect(entry).toMatchObject({
      id: "lx-main",
      name: "合成 LX 音源",
      protocol: "lx",
      platform: "kw",
      version: "1.2.3",
      enabled: true,
      priority: 100,
      allowHosts: ["cdn.example.test"],
    });
    expect(entry.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(entry.config).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("do-not-leak-this-config");
  });

  it("resolves an LX source, verifies with Range 0-4095 and redacts direct URLs from logs", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["api.example.test", "cdn.example.test"],
      source: lxScript(`
  if (action === 'musicUrl') {
    const resp = await new Promise((resolve, reject) => {
      request('https://api.example.test/resolve?api_key=secret-query', {
        method: 'GET',
        headers: { 'X-Test': '1' }
      }, (err, response) => err ? reject(err) : resolve(response));
    });
    return resp.body.url;
  }
  throw new Error('unsupported');
`),
    }]);
    const calls: any[] = [];
    const fetchImpl = async (url: string, init: any = {}) => {
      calls.push({ url, method: init.method || "GET", headers: init.headers || {}, body: init.body });
      if (url.startsWith("https://api.example.test/resolve")) {
        return jsonResponse({ url: "https://cdn.example.test/stream.mp3?token=topsecret" });
      }
      if (url.startsWith("https://cdn.example.test/")) return audioResponse(206, "first-bytes");
      throw new Error("unexpected fetch");
    };
    const { handler, logs } = await makeService(stateDir, { fetchImpl });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", quality: "128k", musicInfo: { id: "m1" } },
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      ok: true,
      protocol: "lx",
      platform: "kw",
      scriptId: "lx-main",
      quality: "128k",
      url: "https://cdn.example.test/stream.mp3?token=topsecret",
      kind: "progressive",
    });
    expect(response.body.headers).toBeTruthy();
    expect(headerValue(response.body.headers, "user-agent")).toContain("Mozilla/5.0");
    expect(calls.some((call) => call.url === "https://api.example.test/resolve?api_key=secret-query")).toBe(true);
    const verifyCall = calls.find((call) => call.url.startsWith("https://cdn.example.test/"));
    expect(verifyCall).toBeTruthy();
    expect(headerValue(verifyCall.headers, "range")).toBe("bytes=0-4095");

    const joinedLogs = logs.join("\n");
    expect(joinedLogs).not.toContain("topsecret");
    expect(joinedLogs).not.toContain("secret-query");
    expect(joinedLogs).not.toContain("stream.mp3?");
  });

  it("detects extensionless HLS manifests and progressive MIME from verified bytes", async () => {
    const stateDir = await makeState([{
      id: "lx-media-kind",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript(`
  if (action === 'musicUrl') {
    return info.musicInfo.mode === 'hls'
      ? 'https://cdn.example.test/live?id=1'
      : 'https://cdn.example.test/audio?id=2';
  }
  throw new Error('unsupported');
`),
    }]);
    const manifest = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nseg.ts\n#EXT-X-ENDLIST\n";
    const mp3 = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      Buffer.alloc(32),
    ]);
    const { handler } = await makeService(stateDir, {
      fetchImpl: async (url: string) => {
        if (url.includes("id=1")) {
          return new Response(manifest, {
            status: 206,
            headers: { "content-type": "application/octet-stream" },
          });
        }
        return new Response(mp3, {
          status: 206,
          headers: { "content-type": "application/octet-stream" },
        });
      },
    });
    const resolveMode = (mode: string) => runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", quality: "128k", musicInfo: { id: mode, mode } },
    });

    const hls = await resolveMode("hls");
    expect(hls.status).toBe(200);
    expect(hls.body).toMatchObject({ kind: "hls", mime: "application/vnd.apple.mpegurl" });

    const progressive = await resolveMode("mp3");
    expect(progressive.status).toBe(200);
    expect(progressive.body).toMatchObject({
      kind: "progressive",
      mime: "audio/mpeg",
      codec: "mp3",
    });
  });

  it("falls back from 320k to 128k and caches a successful resolution for 10 minutes", async () => {
    let clock = 1_000_000_000;
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript(`
  if (action === 'musicUrl') {
    if (info.type === '320k') throw new Error('320k unavailable');
    return 'https://cdn.example.test/' + info.type + '.mp3';
  }
  throw new Error('unsupported');
`),
    }]);
    let verifyCalls = 0;
    const fetchImpl = async (url: string) => {
      if (url.startsWith("https://cdn.example.test/")) {
        verifyCalls += 1;
        return audioResponse(206);
      }
      throw new Error("unexpected fetch");
    };
    const { handler } = await makeService(stateDir, { fetchImpl, now: () => clock });
    const body = { protocol: "lx", platform: "kw", quality: "320k", musicInfo: { id: "m2" } };
    const first = await runRequest(handler, { method: "POST", url: "/resolve", headers: auth(), body });
    expect(first.status).toBe(200);
    expect(first.body.quality).toBe("128k");
    expect(verifyCalls).toBe(1);

    const second = await runRequest(handler, { method: "POST", url: "/resolve", headers: auth(), body });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ quality: "128k", cached: true, ms: 0 });
    expect(verifyCalls).toBe(1);

    clock += URL_CACHE_TTL_MS + 1;
    const third = await runRequest(handler, { method: "POST", url: "/resolve", headers: auth(), body });
    expect(third.status).toBe(200);
    expect(third.body.cached).toBeUndefined();
    expect(verifyCalls).toBe(2);

    const scripts = await runRequest(handler, { url: "/scripts", headers: auth() });
    expect(scripts.body.scripts[0].health.success).toBe(2);
    expect(scripts.body.scripts[0].health.lastStatus).toBe(206);
  });

  it("rejects private/lookalike hosts and disallowed redirect targets", async () => {
    expect(isPrivateHostname("localhost.")).toBe(true);
    expect(isPrivateHostname("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateHostname("::ffff:7f00:1")).toBe(true);
    expect(isPrivateHostname("metadata.google.internal")).toBe(true);
    expect(isPrivateHostname("8.8.8.8")).toBe(false);
    expect(isHostAllowed("127.0.0.1", [])).toBe(false);

    const stateDir = await makeState([{
      id: "lx-redirect",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["api.example.test"],
      source: lxScript(`
  if (action === 'musicUrl') {
    const resp = await new Promise((resolve, reject) => {
      request('https://api.example.test/redirect', {}, (err, response) => err ? reject(err) : resolve(response));
    });
    return resp.body.url;
  }
  throw new Error('unsupported');
`),
    }]);
    let fetchCalls = 0;
    const fetchImpl = async (url: string) => {
      fetchCalls += 1;
      if (url.startsWith("https://api.example.test/redirect")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      }
      return audioResponse(206);
    };
    const { handler } = await makeService(stateDir, { fetchImpl });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", quality: "128k", musicInfo: { id: "redirect" } },
    });
    expect(response.status).toBe(502);
    expect(fetchCalls).toBe(1);
  });

  it("rejects hostnames that resolve to private DNS addresses", async () => {
    const stateDir = await makeState([{
      id: "lx-dns",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["api.example.test"],
      source: lxScript(`
  if (action === 'musicUrl') {
    await new Promise((resolve, reject) => {
      request('https://api.example.test/api', {}, (err, response) => err ? reject(err) : resolve(response));
    });
    return 'https://cdn.example.test/never.mp3';
  }
  throw new Error('unsupported');
`),
    }]);
    let fetchCalls = 0;
    const { handler } = await makeService(stateDir, {
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse({ ok: true });
      },
      dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", quality: "128k", musicInfo: { id: "dns" } },
    });
    expect(response.status).toBe(502);
    expect(fetchCalls).toBe(0);
  });

  it("rejects upstream and returned media hosts outside allowHosts", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript(`
  if (action === 'musicUrl') {
    if (info.musicInfo.mode === 'upstream') {
      await new Promise((resolve, reject) => {
        request('https://blocked.example.test/api', {}, (err) => err ? reject(err) : resolve());
      });
      return 'https://cdn.example.test/never.mp3';
    }
    return 'https://blocked.example.test/media.mp3?token=secret';
  }
  throw new Error('unsupported');
`),
    }]);
    let fetchCalls = 0;
    const fetchImpl = async () => {
      fetchCalls += 1;
      return audioResponse(206);
    };
    const { handler, logs } = await makeService(stateDir, { fetchImpl });
    const media = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", quality: "128k", musicInfo: { mode: "url" } },
    });
    expect(media.status).toBe(502);
    expect(media.body).toMatchObject({ ok: false, code: "resolve_failed" });

    const upstream = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", quality: "128k", musicInfo: { mode: "upstream" } },
    });
    expect(upstream.status).toBe(502);
    expect(upstream.body).toMatchObject({ ok: false, code: "resolve_failed" });
    expect(fetchCalls).toBe(0);
    expect(logs.join("\n")).not.toContain("token=secret");
  });

  it("maps a never-settling script call to a 504 timeout", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript(`return await new Promise(() => {});`),
    }]);
    const { handler } = await makeService(stateDir, {
      hostLimits: { callTimeoutMs: 120, initTimeoutMs: 500, requestTimeoutMs: 200 },
    });
    const startedAt = Date.now();
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", quality: "128k", musicInfo: { id: "hang" } },
    });
    expect(response.status).toBe(504);
    expect(response.body).toMatchObject({ ok: false, code: "timeout" });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("serves failures from the 30-second negative cache without re-running the script", async () => {
    let clock = 2_000_000_000;
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["api.example.test"],
      source: lxScript(`
  if (action === 'musicUrl') {
    await new Promise((resolve, reject) => {
      request('https://api.example.test/fail', {}, (err) => err ? reject(err) : resolve());
    });
    return 'https://blocked.example.test/media.mp3';
  }
  throw new Error('unsupported');
`),
    }]);
    let apiCalls = 0;
    const fetchImpl = async (url: string) => {
      if (url.startsWith("https://api.example.test/fail")) {
        apiCalls += 1;
        return jsonResponse({ ok: true });
      }
      throw new Error("unexpected fetch");
    };
    const { handler } = await makeService(stateDir, { fetchImpl, now: () => clock });
    const body = { protocol: "lx", platform: "kw", quality: "128k", musicInfo: { id: "negative" } };
    const first = await runRequest(handler, { method: "POST", url: "/resolve", headers: auth(), body });
    expect(first.status).toBe(502);
    expect(first.body).toMatchObject({ ok: false, code: "resolve_failed" });
    expect(apiCalls).toBe(1);

    const second = await runRequest(handler, { method: "POST", url: "/resolve", headers: auth(), body });
    expect(second.status).toBe(502);
    expect(apiCalls).toBe(1);

    clock += NEGATIVE_CACHE_TTL_MS + 1;
    const third = await runRequest(handler, { method: "POST", url: "/resolve", headers: auth(), body });
    expect(third.status).toBe(502);
    expect(apiCalls).toBe(2);
  });

  it("normalizes MusicFree/LX search results, returns lyrics and serves MusicFree resolve", async () => {
    const stateDir = await makeState([
      {
        id: "lx-main",
        protocol: "lx",
        platform: "kw",
        allowHosts: ["cdn.example.test"],
        source: lxScript(`
  if (action === 'search') {
    return [{ songmid: 'lx-1', name: info.keyword, singer: 'LX 歌手', albumName: 'LX 专辑', img: 'https://cdn.example.test/lx.jpg', interval: '04:29' }];
  }
  if (action === 'musicUrl') return 'https://cdn.example.test/lx.mp3';
  throw new Error('unsupported');
`, `{ kw: { name: '酷我', type: 'music', actions: ['musicUrl', 'search'], qualitys: ['320k', '128k'], defaultQuality: '128k' } }`),
      },
      {
        id: "mf-demo",
        protocol: "musicfree",
        platform: "demo",
        allowHosts: ["api.example.test", "cdn.example.test"],
        source: `
const axios = require("axios");
module.exports = {
  platform: "demo",
  version: "2.0.0",
  async search(keyword, page, type) {
    const response = await axios.get("https://api.example.test/mf-search", { params: { q: keyword, page, type } });
    return { isEnd: false, data: response.data.items };
  },
  async getMediaSource(item, quality) {
    const response = await axios.get("https://api.example.test/mf-url", { params: { id: item.id, quality } });
    return { url: response.data.url };
  },
  async getLyric() {
    return { lyric: "[00:00.00]hello", tlyric: "[00:00.00]你好" };
  }
};
`,
      },
    ]);
    const fetchImpl = async (url: string) => {
      if (url.startsWith("https://api.example.test/mf-search")) {
        return jsonResponse({
          items: [{
            id: "mf-1",
            title: "晴天",
            artist: "周杰伦",
            album: "叶惠美",
            artwork: "https://cdn.example.test/cover.jpg",
            duration: 269,
            extra: { codec: "flac" },
          }],
        });
      }
      if (url.startsWith("https://api.example.test/mf-url")) {
        return jsonResponse({ url: "https://cdn.example.test/mf.mp3" });
      }
      if (url.startsWith("https://cdn.example.test/")) return audioResponse(206);
      throw new Error("unexpected fetch");
    };
    const { handler } = await makeService(stateDir, { fetchImpl });

    const mfSearch = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "musicfree", platform: "demo", keyword: "晴天", page: 1, type: "music" },
    });
    expect(mfSearch.status).toBe(200);
    expect(mfSearch.body.ok).toBe(true);
    expect(mfSearch.body.hasMore).toBe(true);
    expect(mfSearch.body.items[0]).toMatchObject({
      protocol: "musicfree",
      platform: "demo",
      scriptId: "mf-demo",
      platformId: "mf-1",
      title: "晴天",
      artist: "周杰伦",
      album: "叶惠美",
      artwork: "https://cdn.example.test/cover.jpg",
      durationMs: 269000,
    });
    expect(mfSearch.body.items[0].meta).toMatchObject({ id: "mf-1", extra: { codec: "flac" } });

    const lxSearch = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", keyword: "晴天" },
    });
    expect(lxSearch.status).toBe(200);
    expect(lxSearch.body.hasMore).toBe(false);
    expect(lxSearch.body.items[0]).toMatchObject({
      protocol: "lx",
      platform: "kw",
      scriptId: "lx-main",
      platformId: "lx-1",
      title: "晴天",
      artist: "LX 歌手",
      album: "LX 专辑",
      artwork: "https://cdn.example.test/lx.jpg",
      durationMs: 269000,
      qualities: ["320k", "128k"],
    });

    const mfResolve = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "musicfree", platform: "demo", quality: "high", musicInfo: { id: "mf-1" } },
    });
    expect(mfResolve.status).toBe(200);
    expect(mfResolve.body).toMatchObject({
      ok: true,
      protocol: "musicfree",
      platform: "demo",
      scriptId: "mf-demo",
      quality: "high",
      url: "https://cdn.example.test/mf.mp3",
      kind: "progressive",
    });

    const lyric = await runRequest(handler, {
      method: "POST",
      url: "/lyric",
      headers: auth(),
      body: { protocol: "musicfree", platform: "demo", musicInfo: { id: "mf-1" } },
    });
    expect(lyric.status).toBe(200);
    expect(lyric.body).toEqual({ ok: true, lyric: "[00:00.00]hello", tlyric: "[00:00.00]你好" });

    const unsupported = await runRequest(handler, {
      method: "POST",
      url: "/lyric",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { id: "lx-1" } },
    });
    expect(unsupported.status).toBe(200);
    expect(unsupported.body).toEqual({ ok: false, code: "not_supported" });
  });

  it("preserves standard LRC timestamps, translations and multi-timestamp lines for timeline alignment", async () => {
    const lyricText = [
      "[ti:父亲写的散文诗]",
      "[00:01.00]第一句",
      "[00:03.50][00:09.25]副歌重复",
      "[00:06.00]第三句",
    ].join("\n");
    const translationText = "[00:01.20]First line\n[00:03.50]Chorus\n[00:06.00]Third line";
    const stateDir = await makeState([{
      id: "mf-lrc",
      protocol: "musicfree",
      platform: "lrc",
      allowHosts: [],
      source: `
module.exports = {
  platform: "lrc",
  async getLyric() {
    return { lyric: ${JSON.stringify(lyricText)}, tlyric: ${JSON.stringify(translationText)} };
  }
};
`,
    }]);
    const { handler } = await makeService(stateDir);
    const response = await runRequest(handler, {
      method: "POST",
      url: "/lyric",
      headers: auth(),
      body: { protocol: "musicfree", platform: "lrc", musicInfo: { id: "lrc-1" } },
    });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, lyric: lyricText, tlyric: translationText });

    const lines = parseLrc(response.body.lyric);
    expect(lines).toEqual([
      { time: 1, text: "第一句" },
      { time: 3.5, text: "副歌重复" },
      { time: 6, text: "第三句" },
      { time: 9.25, text: "副歌重复" },
    ]);
    const aligned = alignLyricLines(lines, parseLrc(response.body.tlyric));
    expect(aligned[0].translation).toBe("First line");
    expect(aligned[1].translation).toBe("Chorus");
    expect(activeLyricIndex(aligned, 0.99)).toBe(-1);
    expect(activeLyricIndex(aligned, 3.5)).toBe(1);
    expect(activeLyricIndex(aligned, 9.3)).toBe(3);
  });

  it("decodes compressed KRC, ArrayBuffer/typed-array results and Latin-1 garbled strings into LRC", async () => {
    const krcText = [
      "[id:$00000000]",
      "[ti:父亲写的散文诗]",
      "[0,1200]<0,200,0>父亲<200,300,0>写的<500,200,0>散文诗",
      "[1200,900]<0,300,0>许飞",
    ].join("\n");
    const krcBytes = makeKrcBytes(krcText);
    const krcBase64 = krcBytes.toString("base64");
    const expectedLrc = "[00:00.000]父亲写的散文诗\n[00:01.200]许飞";
    const stateDir = await makeState([{
      id: "mf-krc",
      protocol: "musicfree",
      platform: "krc",
      allowHosts: ["api.example.test"],
      source: `
const axios = require("axios");
module.exports = {
  platform: "krc",
  async getLyric(item) {
    if (item.mode === "buffer") {
      const response = await axios.get("https://api.example.test/krc.bin", { responseType: "arraybuffer" });
      return { lyric: response.data, translation: "[00:00.00]父亲写的散文诗" };
    }
    if (item.mode === "rawtext") {
      const response = await axios.get("https://api.example.test/krc.bin");
      return { lyric: response.data };
    }
    if (item.mode === "arraybuffer") {
      const bytes = Buffer.from(${JSON.stringify(krcBase64)}, "base64");
      return { lyric: new Uint8Array(bytes).buffer };
    }
    const bytes = Buffer.from(${JSON.stringify(krcBase64)}, "base64");
    return { rawLrc: bytes.toString("latin1") };
  }
};
`,
    }]);
    const { handler } = await makeService(stateDir, {
      fetchImpl: async (url: string) => {
        if (url === "https://api.example.test/krc.bin") {
          return new Response(krcBytes, {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        }
        throw new Error("unexpected fetch");
      },
    });
    const runLyric = (mode: string) => runRequest(handler, {
      method: "POST",
      url: "/lyric",
      headers: auth(),
      body: { protocol: "musicfree", platform: "krc", musicInfo: { id: "krc-1", mode } },
    });

    const binary = await runLyric("buffer");
    expect(binary.status).toBe(200);
    expect(binary.body).toEqual({
      ok: true,
      lyric: expectedLrc,
      tlyric: "[00:00.00]父亲写的散文诗",
    });
    expect(binary.body.lyric).not.toContain("\ufffd");

    const arrayBuffer = await runLyric("arraybuffer");
    expect(arrayBuffer.status).toBe(200);
    expect(arrayBuffer.body).toEqual({ ok: true, lyric: expectedLrc });

    const latin1 = await runLyric("latin1");
    expect(latin1.status).toBe(200);
    expect(latin1.body).toEqual({ ok: true, lyric: expectedLrc });
    expect(latin1.body.lyric).not.toContain("\ufffd");

    const rawText = await runLyric("rawtext");
    expect(rawText.status).toBe(200);
    expect(rawText.body).toEqual({ ok: true, lyric: expectedLrc });
    expect(parseLrc(latin1.body.lyric)).toEqual([
      { time: 0, text: "父亲写的散文诗" },
      { time: 1.2, text: "许飞" },
    ]);
  });

  it("decodes Base64 gzip QRC XML and GBK lyric responses without mojibake", async () => {
    const qrcContent = [
      "[ti:QRC歌曲]",
      "[ar:测试歌手]",
      "[0,1500]第一句(0,300)(300,200)",
      "[1500,2000]第二句(0,400)",
    ].join("\n");
    const qrcXml = `<QrcInfos><LyricInfo><Lyric_1 LyricType="1" LyricContent="${qrcContent
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/\n/g, "&#10;")}"/></LyricInfo></QrcInfos>`;
    const qrcBase64 = gzipBase64(qrcXml);
    const gbkText = Buffer.concat([
      Buffer.from("[00:02.00]", "ascii"),
      Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb8, 0xe8, 0xb4, 0xca]),
    ]);
    const stateDir = await makeState([{
      id: "mf-qrc-gbk",
      protocol: "musicfree",
      platform: "mixed",
      allowHosts: ["api.example.test"],
      source: `
const axios = require("axios");
module.exports = {
  platform: "mixed",
  async getLyric(item) {
    if (item.mode === "qrc") return { lrc: ${JSON.stringify(qrcBase64)} };
    const withCharset = await axios.get("https://api.example.test/gbk");
    const withoutCharset = await axios.get("https://api.example.test/gbk-no-header");
    return { lyric: withCharset.data, tlyric: withoutCharset.data };
  }
};
`,
    }]);
    const { handler } = await makeService(stateDir, {
      fetchImpl: async (url: string) => {
        if (url === "https://api.example.test/gbk") {
          return new Response(gbkText, {
            status: 200,
            headers: { "content-type": "text/plain; charset=gbk" },
          });
        }
        if (url === "https://api.example.test/gbk-no-header") {
          return new Response(gbkText, {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        }
        throw new Error("unexpected fetch");
      },
    });
    const qrc = await runRequest(handler, {
      method: "POST",
      url: "/lyric",
      headers: auth(),
      body: { protocol: "musicfree", platform: "mixed", musicInfo: { id: "qrc-1", mode: "qrc" } },
    });
    expect(qrc.status).toBe(200);
    expect(qrc.body).toEqual({ ok: true, lyric: "[00:00.000]第一句\n[00:01.500]第二句" });

    const gbk = await runRequest(handler, {
      method: "POST",
      url: "/lyric",
      headers: auth(),
      body: { protocol: "musicfree", platform: "mixed", musicInfo: { id: "gbk-1", mode: "gbk" } },
    });
    expect(gbk.status).toBe(200);
    expect(gbk.body).toEqual({
      ok: true,
      lyric: "[00:02.00]中文歌词",
      tlyric: "[00:02.00]中文歌词",
    });
  });

  it("treats scriptId as a preference and falls back to a healthy matching script", async () => {
    const stateDir = await makeState([
      {
        id: "lx-preferred",
        protocol: "lx",
        platform: "kw",
        allowHosts: ["cdn.example.test"],
        priority: 300,
        source: lxScript(`throw new Error('preferred unavailable');`),
      },
      {
        id: "lx-backup",
        protocol: "lx",
        platform: "kw",
        allowHosts: ["cdn.example.test"],
        priority: 100,
        source: lxScript(`if (action === 'musicUrl') return 'https://cdn.example.test/backup.mp3'; throw new Error('unsupported');`),
      },
    ]);
    const { handler } = await makeService(stateDir, {
      fetchImpl: async (url: string) => {
        if (url.startsWith("https://cdn.example.test/")) return audioResponse(206);
        throw new Error("unexpected fetch");
      },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: {
        protocol: "lx",
        platform: "kw",
        scriptId: "lx-preferred",
        quality: "128k",
        musicInfo: { id: "m-fallback" },
      },
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, scriptId: "lx-backup" });
  });

  it("aggregates enabled MusicFree plugins when an aggregate search has no platform", async () => {
    const musicFree = (platform: string, title: string) => `
module.exports = {
  platform: ${JSON.stringify(platform)},
  async search(keyword, page, type) {
    return { isEnd: true, data: [{ id: ${JSON.stringify(platform + "-1")}, title: ${JSON.stringify(title)}, artist: "歌手" }] };
  },
  async getMediaSource() { return { url: "https://cdn.example.test/track.mp3" }; }
};
`;
    const stateDir = await makeState([
      {
        id: "mf-a",
        protocol: "musicfree",
        platform: "a",
        allowHosts: ["cdn.example.test"],
        priority: 200,
        source: musicFree("a", "A 曲目"),
      },
      {
        id: "mf-b",
        protocol: "musicfree",
        platform: "b",
        allowHosts: ["cdn.example.test"],
        priority: 100,
        source: musicFree("b", "B 曲目"),
      },
    ]);
    const { handler } = await makeService(stateDir, {
      fetchImpl: async () => { throw new Error("unexpected fetch"); },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "musicfree", keyword: "测试", page: 1, type: "music" },
    });
    expect(response.status).toBe(200);
    expect(response.body.items.map((item: any) => item.platform).sort()).toEqual(["a", "b"]);
    expect(response.body.items.map((item: any) => item.scriptId).sort()).toEqual(["mf-a", "mf-b"]);
  });

  it("searches MusicFree albums/artists/sheets and serves entity details with paging and capabilities", async () => {
    const secretConfig = "do-not-leak-musicfree-config";
    const entityPlugin = `
const axios = require("axios");
module.exports = {
  platform: "demo",
  version: "3.1.0",
  author: "unit-test",
  supportedSearchType: ["music", "album", "artist", "sheet"],
  supportedQualities: ["standard", "high", "super"],
  defaultSearchType: "music",
  async search(keyword, page, type) {
    if (type === "music") {
      return { isEnd: true, data: [{ id: "m-1", title: keyword, artist: "歌手" }] };
    }
    if (type === "album") {
      return { isEnd: false, data: [{ id: "al-1", title: "专辑一", artist: "歌手", artwork: "https://cdn.example.test/al.jpg", description: "专辑简介", trackCount: 12 }] };
    }
    if (type === "artist") {
      return { isEnd: true, data: [{ id: "ar-1", name: "歌手一", avatar: "https://cdn.example.test/ar.jpg", description: "歌手简介", musicCount: 30 }] };
    }
    if (type === "sheet") {
      return { isEnd: true, data: [{ id: "sh-1", title: "歌单一", artwork: "https://cdn.example.test/sh.jpg", description: "歌单简介", songCount: 8 }] };
    }
    return { isEnd: true, data: [] };
  },
  async getAlbumInfo(albumItem, page) {
    if (!albumItem || albumItem.id !== "al-1" || albumItem.fromMeta !== "yes") {
      return { isEnd: true, musicList: [] };
    }
    const response = await axios.get("https://api.example.test/album", { params: { id: albumItem.id, page } });
    return { isEnd: page >= 2, musicList: response.data.items };
  },
  async getArtistWorks(artistItem, page, type) {
    const response = await axios.get("https://api.example.test/artist", { params: { id: artistItem.id, page, type } });
    return { isEnd: false, data: response.data.items };
  },
  async getMusicSheetInfo(sheetItem, page) {
    const response = await axios.get("https://api.example.test/sheet", { params: { id: sheetItem.id, page } });
    return { isEnd: false, musicList: response.data.items };
  },
  async getPlaylistInfo() {
    throw new Error("getPlaylistInfo should not run when getMusicSheetInfo exists");
  },
  async getMediaSource() {
    return { url: "https://cdn.example.test/track.mp3" };
  }
};
`;
    const playlistPlugin = `
const axios = require("axios");
module.exports = {
  platform: "pl",
  version: "1.0.0",
  supportedSearchType: ["music", "sheet"],
  supportedQualities: "high",
  async search() { return { isEnd: true, data: [] }; },
  async getPlaylistInfo(playlistItem, page) {
    const response = await axios.get("https://api.example.test/playlist", { params: { id: playlistItem.id, page } });
    return { isEnd: true, list: response.data.items };
  },
  async getMediaSource() { return { url: "https://cdn.example.test/track.mp3" }; }
};
`;
    const stateDir = await makeState([
      {
        id: "mf-entities",
        protocol: "musicfree",
        platform: "demo",
        name: "合成实体插件",
        version: "3.1.0",
        priority: 200,
        allowHosts: ["api.example.test", "cdn.example.test"],
        config: { secret: secretConfig },
        source: entityPlugin,
      },
      {
        id: "mf-playlist",
        protocol: "musicfree",
        platform: "pl",
        version: "1.0.0",
        priority: 100,
        allowHosts: ["api.example.test", "cdn.example.test"],
        config: { token: "playlist-secret" },
        source: playlistPlugin,
      },
    ]);
    const calls: string[] = [];
    const fetchImpl = async (url: string) => {
      calls.push(url);
      if (url.startsWith("https://api.example.test/album")) {
        const page = new URL(url).searchParams.get("page");
        return jsonResponse({
          items: page === "2"
            ? [{ id: "al-track-3", title: "曲目三", artist: "歌手", album: "专辑一", duration: 180 }]
            : [
              { id: "al-track-1", title: "曲目一", artist: "歌手", album: "专辑一", duration: 201, extra: { codec: "flac" }, rawOnly: "kept" },
              { id: "al-track-2", title: "曲目二", artist: "歌手", album: "专辑一", interval: "03:20" },
            ],
        });
      }
      if (url.startsWith("https://api.example.test/artist")) {
        return jsonResponse({
          items: Array.from({ length: 55 }, (_, index) => ({
            id: "ar-track-" + (index + 1),
            title: "作品 " + (index + 1),
            artist: "歌手一",
            duration: 100 + index,
          })),
        });
      }
      if (url.startsWith("https://api.example.test/sheet")) {
        return jsonResponse({
          items: [
            { id: "sh-track-1", title: "歌单曲目一", artist: "歌手甲", duration: 210, meta: { source: "sheet" } },
            { id: "sh-track-2", title: "歌单曲目二", artist: "歌手乙", duration: 220 },
          ],
        });
      }
      if (url.startsWith("https://api.example.test/playlist")) {
        return jsonResponse({
          items: [{ id: "pl-track-1", title: "播放列表曲目", artist: "歌手丙", duration: 190 }],
        });
      }
      throw new Error("unexpected fetch: " + url);
    };
    const { handler } = await makeService(stateDir, { fetchImpl });

    const scriptsRes = await runRequest(handler, { url: "/scripts", headers: auth() });
    expect(scriptsRes.status).toBe(200);
    const entitiesEntry = scriptsRes.body.scripts.find((item: any) => item.id === "mf-entities");
    expect(entitiesEntry).toMatchObject({
      id: "mf-entities",
      name: "合成实体插件",
      protocol: "musicfree",
      platform: "demo",
      version: "3.1.0",
      enabled: true,
      priority: 200,
      allowHosts: ["api.example.test", "cdn.example.test"],
      supportedSearchType: ["music", "album", "artist", "sheet"],
      supportedQualities: ["standard", "high", "super"],
      defaultSearchType: "music",
      health: { success: 0, failure: 0 },
    });
    expect(entitiesEntry.actions).toEqual(expect.arrayContaining([
      "search",
      "getMediaSource",
      "getAlbumInfo",
      "getArtistWorks",
      "getMusicSheetInfo",
      "getPlaylistInfo",
    ]));
    expect(entitiesEntry).not.toHaveProperty("config");
    expect(entitiesEntry.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(scriptsRes.body.scripts)).not.toContain(secretConfig);
    const playlistEntry = scriptsRes.body.scripts.find((item: any) => item.id === "mf-playlist");
    expect(playlistEntry.actions).toEqual(expect.arrayContaining(["search", "getPlaylistInfo"]));
    expect(playlistEntry.actions).not.toContain("getMusicSheetInfo");
    expect(playlistEntry.supportedSearchType).toEqual(["music", "sheet"]);
    expect(playlistEntry.supportedQualities).toEqual(["high"]);
    expect(playlistEntry.defaultSearchType).toBeUndefined();
    expect(JSON.stringify(scriptsRes.body.scripts)).not.toContain("playlist-secret");

    const albumSearch = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "musicfree", platform: "demo", keyword: "专辑", page: 1, type: "album" },
    });
    expect(albumSearch.status).toBe(200);
    expect(albumSearch.body.ok).toBe(true);
    expect(albumSearch.body.hasMore).toBe(true);
    expect(albumSearch.body.items).toHaveLength(1);
    expect(albumSearch.body.items[0]).toMatchObject({
      protocol: "musicfree",
      platform: "demo",
      entityType: "album",
      scriptId: "mf-entities",
      platformId: "al-1",
      title: "专辑一",
      artist: "歌手",
      artwork: "https://cdn.example.test/al.jpg",
      description: "专辑简介",
      trackCount: 12,
    });
    expect(albumSearch.body.items[0].meta).toMatchObject({ id: "al-1", title: "专辑一", artist: "歌手" });
    expect(albumSearch.body.items[0].durationMs).toBeUndefined();

    const artistSearch = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "musicfree", platform: "demo", keyword: "歌手", page: 1, type: "artist" },
    });
    expect(artistSearch.status).toBe(200);
    expect(artistSearch.body.items[0]).toMatchObject({
      entityType: "artist",
      platformId: "ar-1",
      title: "歌手一",
      artwork: "https://cdn.example.test/ar.jpg",
      description: "歌手简介",
      trackCount: 30,
    });

    const sheetSearch = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "musicfree", platform: "demo", keyword: "歌单", page: 1, type: "sheet" },
    });
    expect(sheetSearch.status).toBe(200);
    expect(sheetSearch.body.items[0]).toMatchObject({
      entityType: "sheet",
      platformId: "sh-1",
      title: "歌单一",
      artwork: "https://cdn.example.test/sh.jpg",
      description: "歌单简介",
      trackCount: 8,
    });

    // playlist 别名归一为 sheet 后透传给插件 search(keyword, page, "sheet")。
    const playlistAliasSearch = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "musicfree", platform: "demo", keyword: "歌单", page: 1, type: "playlist" },
    });
    expect(playlistAliasSearch.status).toBe(200);
    expect(playlistAliasSearch.body.items[0]).toMatchObject({
      entityType: "sheet",
      platformId: "sh-1",
      title: "歌单一",
    });

    const musicSearch = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "musicfree", platform: "demo", keyword: "晴天", page: 1, type: "music" },
    });
    expect(musicSearch.status).toBe(200);
    expect(musicSearch.body.items[0]).toMatchObject({
      protocol: "musicfree",
      platform: "demo",
      scriptId: "mf-entities",
      platformId: "m-1",
      title: "晴天",
      artist: "歌手",
    });
    expect(musicSearch.body.items[0].entityType).toBeUndefined();

    calls.length = 0;
    const albumDetail = await runRequest(handler, {
      method: "POST",
      url: "/entity",
      headers: auth(),
      body: {
        protocol: "musicfree",
        platform: "demo",
        entityType: "album",
        entityId: "al-1",
        page: 1,
        musicInfo: { id: "al-1", title: "专辑一", fromMeta: "yes" },
      },
    });
    expect(albumDetail.status).toBe(200);
    expect(albumDetail.body).toMatchObject({
      ok: true,
      protocol: "musicfree",
      platform: "demo",
      entityType: "album",
      entityId: "al-1",
      hasMore: true,
    });
    expect(albumDetail.body.items).toHaveLength(2);
    expect(albumDetail.body.items[0]).toMatchObject({
      protocol: "musicfree",
      platform: "demo",
      scriptId: "mf-entities",
      platformId: "al-track-1",
      title: "曲目一",
      artist: "歌手",
      album: "专辑一",
      durationMs: 201000,
    });
    expect(albumDetail.body.items[0].meta).toMatchObject({
      id: "al-track-1",
      title: "曲目一",
      extra: { codec: "flac" },
      rawOnly: "kept",
    });
    expect(albumDetail.body.items[1].durationMs).toBe(200000);
    const albumCall = calls.find((url) => url.startsWith("https://api.example.test/album"));
    expect(albumCall).toBeTruthy();
    expect(new URL(String(albumCall)).searchParams.get("page")).toBe("1");

    calls.length = 0;
    const albumPage2 = await runRequest(handler, {
      method: "POST",
      url: "/entity",
      headers: auth(),
      body: {
        protocol: "musicfree",
        platform: "demo",
        entityType: "album",
        entityId: "al-1",
        page: 2,
        musicInfo: { id: "al-1", title: "专辑一", fromMeta: "yes" },
      },
    });
    expect(albumPage2.status).toBe(200);
    expect(albumPage2.body.hasMore).toBe(false);
    expect(albumPage2.body.items).toHaveLength(1);
    expect(albumPage2.body.items[0]).toMatchObject({ platformId: "al-track-3", title: "曲目三", durationMs: 180000 });
    const albumCallPage2 = calls.find((url) => url.startsWith("https://api.example.test/album"));
    expect(new URL(String(albumCallPage2)).searchParams.get("page")).toBe("2");

    calls.length = 0;
    const artistDetail = await runRequest(handler, {
      method: "POST",
      url: "/entity",
      headers: auth(),
      body: { protocol: "musicfree", platform: "demo", entityType: "artist", entityId: "ar-1", page: 1 },
    });
    expect(artistDetail.status).toBe(200);
    expect(artistDetail.body.ok).toBe(true);
    expect(artistDetail.body.items).toHaveLength(50);
    expect(artistDetail.body.hasMore).toBe(true);
    expect(artistDetail.body.items[0]).toMatchObject({
      platformId: "ar-track-1",
      title: "作品 1",
      artist: "歌手一",
      durationMs: 100000,
    });
    const artistCall = calls.find((url) => url.startsWith("https://api.example.test/artist"));
    expect(artistCall).toBeTruthy();
    const artistUrl = new URL(String(artistCall));
    expect(artistUrl.searchParams.get("id")).toBe("ar-1");
    expect(artistUrl.searchParams.get("type")).toBe("music");
    expect(artistUrl.searchParams.get("page")).toBe("1");

    calls.length = 0;
    const sheetDetail = await runRequest(handler, {
      method: "POST",
      url: "/entity",
      headers: auth(),
      body: {
        protocol: "musicfree",
        platform: "demo",
        entityType: "playlist",
        entityId: "sh-1",
        page: 1,
        musicInfo: { id: "sh-1", title: "歌单一" },
      },
    });
    expect(sheetDetail.status).toBe(200);
    expect(sheetDetail.body).toMatchObject({ ok: true, entityType: "sheet", entityId: "sh-1", hasMore: true });
    expect(sheetDetail.body.items).toHaveLength(2);
    expect(sheetDetail.body.items[0]).toMatchObject({
      platformId: "sh-track-1",
      title: "歌单曲目一",
      artist: "歌手甲",
      durationMs: 210000,
    });
    expect(sheetDetail.body.items[0].meta).toMatchObject({ id: "sh-track-1", meta: { source: "sheet" }, source: "sheet" });
    expect(calls.some((url) => url.startsWith("https://api.example.test/sheet"))).toBe(true);

    calls.length = 0;
    const playlistFallback = await runRequest(handler, {
      method: "POST",
      url: "/entity",
      headers: auth(),
      body: { protocol: "musicfree", platform: "pl", entityType: "sheet", entityId: "pl-1", page: 1 },
    });
    expect(playlistFallback.status).toBe(200);
    expect(playlistFallback.body).toMatchObject({
      ok: true,
      platform: "pl",
      entityType: "sheet",
      entityId: "pl-1",
      hasMore: false,
    });
    expect(playlistFallback.body.items).toHaveLength(1);
    expect(playlistFallback.body.items[0]).toMatchObject({ platformId: "pl-track-1", title: "播放列表曲目" });
    expect(calls.some((url) => url.startsWith("https://api.example.test/playlist"))).toBe(true);

    const unsupportedSearch = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "musicfree", platform: "pl", keyword: "x", page: 1, type: "artist" },
    });
    expect(unsupportedSearch.status).toBe(404);
    expect(unsupportedSearch.body).toMatchObject({ ok: false, code: "no_source" });
  });

  it("returns not_supported or no_source when MusicFree plugins lack entity capability", async () => {
    const stateDir = await makeState([{
      id: "mf-no-detail",
      protocol: "musicfree",
      platform: "nodetail",
      allowHosts: ["cdn.example.test"],
      source: `
module.exports = {
  platform: "nodetail",
  version: "1.0.0",
  supportedSearchType: ["music", "album"],
  async search(keyword, page, type) {
    return { isEnd: true, data: [{ id: "no-1", title: keyword, artist: "歌手" }] };
  },
  async getMediaSource() { return { url: "https://cdn.example.test/t.mp3" }; }
};
`,
    }]);
    const { handler } = await makeService(stateDir, {
      fetchImpl: async () => { throw new Error("unexpected fetch"); },
    });

    const unauth = await runRequest(handler, { method: "POST", url: "/entity", body: {} });
    expect(unauth.status).toBe(401);
    const wrongMethod = await runRequest(handler, { url: "/entity", headers: auth() });
    expect(wrongMethod.status).toBe(405);
    const invalid = await runRequest(handler, {
      method: "POST",
      url: "/entity",
      headers: auth(),
      body: { protocol: "musicfree", platform: "nodetail", entityType: "music", entityId: "x" },
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({ ok: false, code: "invalid_request" });

    const detail = await runRequest(handler, {
      method: "POST",
      url: "/entity",
      headers: auth(),
      body: { protocol: "musicfree", platform: "nodetail", entityType: "album", entityId: "al-1" },
    });
    expect(detail.status).toBe(200);
    expect(detail.body).toEqual({ ok: false, code: "not_supported" });

    const sheet = await runRequest(handler, {
      method: "POST",
      url: "/entity",
      headers: auth(),
      body: { protocol: "musicfree", platform: "nodetail", entityType: "playlist", entityId: "sh-1" },
    });
    expect(sheet.status).toBe(200);
    expect(sheet.body).toEqual({ ok: false, code: "not_supported" });

    const lxEntity = await runRequest(handler, {
      method: "POST",
      url: "/entity",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", entityType: "album", entityId: "al-1" },
    });
    expect(lxEntity.status).toBe(200);
    expect(lxEntity.body).toEqual({ ok: false, code: "not_supported" });

    const missingScript = await runRequest(handler, {
      method: "POST",
      url: "/entity",
      headers: auth(),
      body: { protocol: "musicfree", platform: "missing", entityType: "album", entityId: "al-1" },
    });
    expect(missingScript.status).toBe(404);
    expect(missingScript.body).toMatchObject({ ok: false, code: "no_source" });

    const artistSearch = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "musicfree", platform: "nodetail", keyword: "x", page: 1, type: "artist" },
    });
    expect(artistSearch.status).toBe(404);
    expect(artistSearch.body).toMatchObject({ ok: false, code: "no_source" });

    const supportedMusic = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "musicfree", platform: "nodetail", keyword: "x", page: 1, type: "music" },
    });
    expect(supportedMusic.status).toBe(200);
    expect(supportedMusic.body.items[0]).toMatchObject({ platformId: "no-1", title: "x" });
  });

  it("aggregates MusicFree entity searches without a platform, dedupes and keeps playlist alias", async () => {
    const albumPlugin = (platform: string, title: string) => `
module.exports = {
  platform: ${JSON.stringify(platform)},
  version: "1.0.0",
  supportedSearchType: ["music", "album", "sheet"],
  async search(keyword, page, type) {
    if (type === "album") {
      return { isEnd: false, data: [
        { id: "same-id", title: ${JSON.stringify(title)} },
        { id: "same-id", title: ${JSON.stringify(title)} },
        { id: "extra-id", title: ${JSON.stringify(title)} + " 2" }
      ] };
    }
    if (type === "sheet") {
      return { isEnd: true, data: [{ id: "sheet-1", title: ${JSON.stringify(title)} + " 歌单" }] };
    }
    return { isEnd: true, data: [] };
  },
  async getMediaSource() { return { url: "https://cdn.example.test/t.mp3" }; }
};
`;
    const stateDir = await makeState([
      {
        id: "mf-x",
        protocol: "musicfree",
        platform: "x",
        priority: 200,
        allowHosts: ["cdn.example.test"],
        source: albumPlugin("x", "X 专辑"),
      },
      {
        id: "mf-y",
        protocol: "musicfree",
        platform: "y",
        priority: 100,
        allowHosts: ["cdn.example.test"],
        source: albumPlugin("y", "Y 专辑"),
      },
    ]);
    const { handler } = await makeService(stateDir);

    const albums = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "musicfree", keyword: "专辑", page: 1, type: "album" },
    });
    expect(albums.status).toBe(200);
    expect(albums.body.ok).toBe(true);
    expect(albums.body.hasMore).toBe(true);
    expect(albums.body.items).toHaveLength(4);
    expect(albums.body.items.every((item: any) => item.entityType === "album")).toBe(true);
    const keys = albums.body.items.map((item: any) => `${item.platform}:${item.platformId}`).sort();
    expect(keys).toEqual(["x:extra-id", "x:same-id", "y:extra-id", "y:same-id"]);
    expect(albums.body.items.map((item: any) => item.platform).sort()).toEqual(["x", "x", "y", "y"]);
    expect(albums.body.items.map((item: any) => item.scriptId).sort()).toEqual(["mf-x", "mf-x", "mf-y", "mf-y"]);

    const playlists = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "musicfree", keyword: "歌单", page: 1, type: "playlist" },
    });
    expect(playlists.status).toBe(200);
    expect(playlists.body.items).toHaveLength(2);
    expect(playlists.body.items.every((item: any) => item.entityType === "sheet")).toBe(true);
    expect(playlists.body.items.map((item: any) => item.title).sort()).toEqual(["X 专辑 歌单", "Y 专辑 歌单"]);
  });

  it("normalizes common entity detail shapes and maps script failures without leaking secrets", async () => {
    const shapesPlugin = `
module.exports = {
  platform: "shapes",
  version: "1.0.0",
  supportedSearchType: ["music", "album"],
  async getAlbumInfo(albumItem, page) {
    const items = [{ id: "shape-" + albumItem.shape, title: "形状曲目", artist: "歌手" }];
    if (albumItem.shape === "array") return items;
    if (albumItem.shape === "data") return { isEnd: true, data: items };
    if (albumItem.shape === "data-list") return { isEnd: true, data: { list: items } };
    if (albumItem.shape === "data-songs") return { isEnd: true, data: { songs: items } };
    if (albumItem.shape === "data-items") return { isEnd: true, data: { items: items } };
    if (albumItem.shape === "musicList") return { isEnd: true, musicList: items };
    if (albumItem.shape === "list") return { isEnd: true, list: items };
    if (albumItem.shape === "songs") return { isEnd: true, songs: items };
    if (albumItem.shape === "tracks") return { isEnd: true, tracks: items };
    return { isEnd: true, musicList: [] };
  }
};
`;
    const failPlugin = `
module.exports = {
  platform: "fail",
  version: "1.0.0",
  supportedSearchType: ["music", "album"],
  async getAlbumInfo() {
    const error = new Error("upstream https://api.example.test/leak?token=top-secret-token failed");
    error.code = "upstream_unreachable";
    throw error;
  }
};
`;
    const stateDir = await makeState([
      {
        id: "mf-shapes",
        protocol: "musicfree",
        platform: "shapes",
        allowHosts: ["cdn.example.test"],
        source: shapesPlugin,
      },
      {
        id: "mf-fail",
        protocol: "musicfree",
        platform: "fail",
        allowHosts: ["cdn.example.test"],
        config: { token: "config-secret-value" },
        source: failPlugin,
      },
    ]);
    const { handler, logs } = await makeService(stateDir, {
      fetchImpl: async () => { throw new Error("unexpected fetch"); },
    });

    const shapes = ["array", "data", "data-list", "data-songs", "data-items", "musicList", "list", "songs", "tracks"];
    for (const shape of shapes) {
      const response = await runRequest(handler, {
        method: "POST",
        url: "/entity",
        headers: auth(),
        body: {
          protocol: "musicfree",
          platform: "shapes",
          entityType: "album",
          entityId: "album-1",
          page: 1,
          musicInfo: { id: "album-1", shape },
        },
      });
      expect(response.status).toBe(200);
      expect(response.body.ok).toBe(true);
      expect(response.body.hasMore).toBe(false);
      expect(response.body.items).toHaveLength(1);
      expect(response.body.items[0]).toMatchObject({
        platformId: "shape-" + shape,
        title: "形状曲目",
        artist: "歌手",
      });
    }

    const failed = await runRequest(handler, {
      method: "POST",
      url: "/entity",
      headers: auth(),
      body: { protocol: "musicfree", platform: "fail", entityType: "album", entityId: "al-1", page: 1 },
    });
    expect(failed.status).toBe(502);
    expect(failed.body).toMatchObject({ ok: false, code: "upstream_unreachable" });
    const failedText = JSON.stringify(failed.body);
    expect(failedText).not.toContain("top-secret-token");
    expect(failedText).not.toContain("token=");
    expect(logs.join("\n")).not.toContain("top-secret-token");
    expect(logs.join("\n")).not.toContain("config-secret-value");
  });

  it("exposes only the five discovery actions in MusicFree capability metadata", async () => {
    const plugin = `
module.exports = {
  platform: "discover",
  async search() { return { isEnd: true, data: [] }; },
  async getTopLists() { return []; },
  async getTopListDetail() { return { isEnd: true, musicList: [] }; },
  async getRecommendSheetTags() { return { pinned: [], data: [] }; },
  async getRecommendSheetsByTag() { return { isEnd: true, data: [] }; },
  async getHotSearch() { return []; },
  async getDailyRecommendations() { return []; },
  async getPersonalRadar() { return []; }
};
`;
    const stateDir = await makeState([{
      id: "mf-discover",
      protocol: "musicfree",
      platform: "discover",
      allowHosts: [],
      source: plugin,
    }]);
    const { handler } = await makeService(stateDir);
    const scriptsRes = await runRequest(handler, { url: "/scripts", headers: auth() });
    expect(scriptsRes.status).toBe(200);
    const entry = scriptsRes.body.scripts.find((item: any) => item.id === "mf-discover");
    expect(entry.actions).toEqual([
      "search",
      "getTopLists",
      "getTopListDetail",
      "getRecommendSheetTags",
      "getRecommendSheetsByTag",
      "getHotSearch",
    ]);
    expect(entry.actions).not.toContain("getDailyRecommendations");
    expect(entry.actions).not.toContain("getPersonalRadar");
  });

  it("aggregates top lists with grouping, caps each platform at 80 charts and isolates failures", async () => {
    const kwPlugin = `
const kwCharts = (prefix, count) => Array.from({ length: count }, (_, index) => ({
  id: prefix + (index + 1),
  title: prefix + " 榜单 " + (index + 1),
  cover: "https://cdn.example.test/" + prefix + "-" + (index + 1) + ".jpg",
  description: "每日更新",
  songCount: 50 + index,
}));
module.exports = {
  platform: "kuwo-display",
  async getTopLists() {
    return [
      { title: "热门榜", data: kwCharts("hot", 50) },
      { title: "分类榜", data: kwCharts("cat", 35) },
    ];
  },
  async getTopListDetail(topListItem) {
    return { isEnd: true, musicList: [{ id: "track-" + topListItem.id, title: "榜单曲目", artist: "歌手" }] };
  }
};
`;
    const txFailPlugin = `
module.exports = {
  platform: "tx",
  async getTopLists() {
    const error = new Error("upstream https://api.example.test/leak?token=discover-secret-token failed");
    error.code = "upstream_unreachable";
    throw error;
  }
};
`;
    const stateDir = await makeState([
      {
        id: "mf-kw-top",
        protocol: "musicfree",
        platform: "kw",
        priority: 200,
        allowHosts: ["cdn.example.test"],
        source: kwPlugin,
      },
      {
        id: "mf-tx-top",
        protocol: "musicfree",
        platform: "tx",
        priority: 100,
        allowHosts: ["api.example.test"],
        config: { token: "discover-config-secret" },
        source: txFailPlugin,
      },
    ]);
    const { handler, logs } = await makeService(stateDir);

    const unauthorized = await runRequest(handler, {
      method: "POST",
      url: "/top-lists",
      body: { protocol: "musicfree" },
    });
    expect(unauthorized.status).toBe(401);

    const wrongMethod = await runRequest(handler, { method: "GET", url: "/top-lists", headers: auth() });
    expect(wrongMethod.status).toBe(405);

    const aggregate = await runRequest(handler, {
      method: "POST",
      url: "/top-lists",
      headers: auth(),
      body: { protocol: "musicfree" },
    });
    expect(aggregate.status).toBe(200);
    expect(aggregate.body.ok).toBe(true);
    expect(aggregate.body.platforms).toHaveLength(1);
    expect(aggregate.body.platforms[0].platform).toBe("kw");
    const groups = aggregate.body.platforms[0].groups;
    expect(groups.map((group: any) => group.title)).toEqual(["热门榜", "分类榜"]);
    const charts = groups.flatMap((group: any) => group.charts);
    expect(charts).toHaveLength(80);
    expect(charts[0]).toMatchObject({
      protocol: "musicfree",
      platform: "kw",
      scriptId: "mf-kw-top",
      platformId: "hot1",
      groupTitle: "热门榜",
      title: "hot 榜单 1",
      description: "每日更新",
      artwork: "https://cdn.example.test/hot-1.jpg",
      trackCount: 50,
    });
    expect(Object.keys(charts[0]).sort()).toEqual([
      "artwork",
      "description",
      "groupTitle",
      "meta",
      "platform",
      "platformId",
      "protocol",
      "scriptId",
      "title",
      "trackCount",
    ]);
    expect(charts[0].meta).toMatchObject({ id: "hot1", title: "hot 榜单 1", songCount: 50 });
    expect(aggregate.body.failures).toEqual([{ platform: "tx", code: "upstream_unreachable" }]);
    const aggregateText = JSON.stringify(aggregate.body);
    expect(aggregateText).not.toContain("discover-secret-token");
    expect(aggregateText).not.toContain("discover-config-secret");
    expect(aggregateText).not.toContain("token=");
    expect(logs.join("\n")).not.toContain("discover-secret-token");
    expect(logs.join("\n")).not.toContain("discover-config-secret");

    const single = await runRequest(handler, {
      method: "POST",
      url: "/top-lists",
      headers: auth(),
      body: { protocol: "musicfree", platform: "kw" },
    });
    expect(single.status).toBe(200);
    expect(single.body.platforms).toHaveLength(1);
    expect(single.body.failures).toEqual([]);

    // Plugin platform fields are display names (for example kuwo/qq); the
    // resolver must expose registry codes so subsequent detail calls select
    // the same candidate platform.
    const detailByRegistryCode = await runRequest(handler, {
      method: "POST",
      url: "/top-list-detail",
      headers: auth(),
      body: { protocol: "musicfree", platform: "kw", musicInfo: { id: "hot1" } },
    });
    expect(detailByRegistryCode.status).toBe(200);
    expect(detailByRegistryCode.body.ok).toBe(true);
    expect(detailByRegistryCode.body.items).toHaveLength(1);
    expect(detailByRegistryCode.body.items[0]).toMatchObject({
      platform: "kw",
      platformId: "track-hot1",
      title: "榜单曲目",
    });

    const failedSingle = await runRequest(handler, {
      method: "POST",
      url: "/top-lists",
      headers: auth(),
      body: { protocol: "musicfree", platform: "tx" },
    });
    expect(failedSingle.status).toBe(200);
    expect(failedSingle.body).toEqual({
      ok: true,
      platforms: [],
      failures: [{ platform: "tx", code: "upstream_unreachable" }],
    });

    const lx = await runRequest(handler, {
      method: "POST",
      url: "/top-lists",
      headers: auth(),
      body: { protocol: "lx", platform: "kw" },
    });
    expect(lx.status).toBe(200);
    expect(lx.body).toEqual({ ok: false, code: "not_supported" });

    const badProtocol = await runRequest(handler, {
      method: "POST",
      url: "/top-lists",
      headers: auth(),
      body: { protocol: "other" },
    });
    expect(badProtocol.status).toBe(400);
    expect(badProtocol.body).toMatchObject({ ok: false, code: "invalid_request" });

    const missingPlatform = await runRequest(handler, {
      method: "POST",
      url: "/top-lists",
      headers: auth(),
      body: { protocol: "musicfree", platform: "missing" },
    });
    expect(missingPlatform.status).toBe(404);
    expect(missingPlatform.body).toMatchObject({ ok: false, code: "no_source" });

    const tooLongPlatform = await runRequest(handler, {
      method: "POST",
      url: "/top-lists",
      headers: auth(),
      body: { protocol: "musicfree", platform: "x".repeat(65) },
    });
    expect(tooLongPlatform.status).toBe(400);

    const badScriptId = await runRequest(handler, {
      method: "POST",
      url: "/top-lists",
      headers: auth(),
      body: { protocol: "musicfree", scriptId: 123 },
    });
    expect(badScriptId.status).toBe(400);
  });

  it("normalizes top list detail musicList shapes, truncates at 100 tracks and validates musicInfo", async () => {
    const plugin = `
module.exports = {
  platform: "tx",
  async getTopListDetail(topListItem) {
    if (!topListItem || topListItem.id !== "chart-1") {
      return { isEnd: true, musicList: [] };
    }
    if (topListItem.mode === "wide") {
      const musicList = [];
      for (let i = 1; i <= 120; i += 1) {
        musicList.push({
          id: "tr-" + i,
          title: "曲目 " + i,
          artist: "歌手甲",
          album: { name: "专辑甲" },
          artwork: "https://cdn.example.test/cover.jpg",
          duration: 200 + i,
          qualities: ["high", "standard"],
          extra: { codec: "flac" },
        });
      }
      return {
        isEnd: false,
        topListItem: { id: "chart-1", title: "飙升榜", cover: "https://cdn.example.test/top.jpg" },
        musicList,
      };
    }
    return {
      isEnd: true,
      cover: "https://cdn.example.test/other.jpg",
      title: "热歌榜",
      musicList: [
        { id: "one-1", title: "单曲一", artist: "歌手乙", duration: 180, meta: { origin: "detail" } },
        { id: "one-2", title: "单曲二", artist: "歌手丙", interval: "03:20" },
      ],
    };
  }
};
`;
    const stateDir = await makeState([{
      id: "mf-chart-detail",
      protocol: "musicfree",
      platform: "tx",
      allowHosts: ["cdn.example.test"],
      source: plugin,
    }]);
    const { handler } = await makeService(stateDir);

    const wide = await runRequest(handler, {
      method: "POST",
      url: "/top-list-detail",
      headers: auth(),
      body: {
        protocol: "musicfree",
        platform: "tx",
        musicInfo: { id: "chart-1", title: "飙升榜", mode: "wide" },
      },
    });
    expect(wide.status).toBe(200);
    expect(wide.body.ok).toBe(true);
    expect(wide.body.truncated).toBe(true);
    expect(wide.body.hasMore).toBe(true);
    expect(wide.body.items).toHaveLength(100);
    expect(wide.body.items[0]).toMatchObject({
      protocol: "musicfree",
      platform: "tx",
      scriptId: "mf-chart-detail",
      platformId: "tr-1",
      title: "曲目 1",
      artist: "歌手甲",
      album: "专辑甲",
      artwork: "https://cdn.example.test/cover.jpg",
      durationMs: 201000,
      qualities: ["high", "standard"],
    });
    expect(wide.body.items[0].meta).toMatchObject({ id: "tr-1", extra: { codec: "flac" } });
    expect(wide.body.items[99].platformId).toBe("tr-100");

    const objectShape = await runRequest(handler, {
      method: "POST",
      url: "/top-list-detail",
      headers: auth(),
      body: {
        protocol: "musicfree",
        platform: "tx",
        musicInfo: { id: "chart-1", title: "热歌榜", mode: "object" },
      },
    });
    expect(objectShape.status).toBe(200);
    expect(objectShape.body.ok).toBe(true);
    expect(objectShape.body.truncated).toBe(false);
    expect(objectShape.body.hasMore).toBe(false);
    expect(objectShape.body.items).toHaveLength(2);
    expect(objectShape.body.items[0]).toMatchObject({
      platformId: "one-1",
      title: "单曲一",
      artist: "歌手乙",
      durationMs: 180000,
    });
    expect(objectShape.body.items[0].meta).toMatchObject({ id: "one-1", origin: "detail" });
    expect(objectShape.body.items[1]).toMatchObject({ platformId: "one-2", durationMs: 200000 });

    const inferred = await runRequest(handler, {
      method: "POST",
      url: "/top-list-detail",
      headers: auth(),
      body: {
        protocol: "musicfree",
        scriptId: "mf-chart-detail",
        musicInfo: { id: "chart-1", mode: "object" },
      },
    });
    expect(inferred.status).toBe(200);
    expect(inferred.body.items).toHaveLength(2);

    const missingMusicInfo = await runRequest(handler, {
      method: "POST",
      url: "/top-list-detail",
      headers: auth(),
      body: { protocol: "musicfree", platform: "tx" },
    });
    expect(missingMusicInfo.status).toBe(400);
    expect(missingMusicInfo.body).toMatchObject({ ok: false, code: "invalid_request" });

    const arrayMusicInfo = await runRequest(handler, {
      method: "POST",
      url: "/top-list-detail",
      headers: auth(),
      body: { protocol: "musicfree", platform: "tx", musicInfo: [] },
    });
    expect(arrayMusicInfo.status).toBe(400);

    const missingPlatform = await runRequest(handler, {
      method: "POST",
      url: "/top-list-detail",
      headers: auth(),
      body: { protocol: "musicfree", musicInfo: { id: "chart-1" } },
    });
    expect(missingPlatform.status).toBe(400);

    const oversized = await runRequest(handler, {
      method: "POST",
      url: "/top-list-detail",
      headers: auth(),
      body: {
        protocol: "musicfree",
        platform: "tx",
        musicInfo: { id: "chart-1", blob: "x".repeat(70 * 1024) },
      },
    });
    expect(oversized.status).toBe(400);

    const lx = await runRequest(handler, {
      method: "POST",
      url: "/top-list-detail",
      headers: auth(),
      body: { protocol: "lx" },
    });
    expect(lx.status).toBe(200);
    expect(lx.body).toEqual({ ok: false, code: "not_supported" });
  });

  it("merges pinned and grouped recommend tags and backfills qishui pinned-only tags into a group", async () => {
    const txPlugin = `
module.exports = {
  platform: "tx",
  async getRecommendSheetTags() {
    return {
      pinned: [
        { id: "p1", title: "精选", url: "https://secret.example.test/tag", token: "tag-secret-token" },
        { id: "p2", name: "华语" },
      ],
      data: [
        { title: "风格", data: [
          { id: "t1", title: "流行" },
          { id: "p1", title: "精选" },
        ] },
        { title: "场景", data: [
          { id: "t2", title: "夜晚" },
          { id: "t2", title: "夜晚" },
        ] },
        { title: "空分组", data: [] },
      ],
    };
  }
};
`;
    const qishuiPlugin = `
module.exports = {
  platform: "qishui",
  async getRecommendSheetTags() {
    return {
      pinned: [
        { id: "q1", title: "热歌" },
        { id: "q2", title: "新歌" },
      ],
      data: [],
    };
  }
};
`;
    const stateDir = await makeState([
      {
        id: "mf-tx-tags",
        protocol: "musicfree",
        platform: "tx",
        priority: 200,
        allowHosts: ["secret.example.test"],
        source: txPlugin,
      },
      {
        id: "mf-qishui-tags",
        protocol: "musicfree",
        platform: "qishui",
        priority: 100,
        allowHosts: [],
        source: qishuiPlugin,
      },
    ]);
    const { handler } = await makeService(stateDir);

    const aggregate = await runRequest(handler, {
      method: "POST",
      url: "/recommend-tags",
      headers: auth(),
      body: { protocol: "musicfree" },
    });
    expect(aggregate.status).toBe(200);
    expect(aggregate.body.ok).toBe(true);
    expect(aggregate.body.failures).toEqual([]);
    expect(aggregate.body.platforms.map((item: any) => item.platform)).toEqual(["tx", "qishui"]);
    const txGroups = aggregate.body.platforms[0].groups;
    expect(txGroups).toEqual([
      {
        title: "推荐",
        tags: [
          { id: "p1", title: "精选", pinned: true },
          { id: "p2", title: "华语", pinned: true },
        ],
      },
      {
        title: "风格",
        tags: [
          { id: "t1", title: "流行", pinned: false },
          { id: "p1", title: "精选", pinned: true },
        ],
      },
      {
        title: "场景",
        tags: [{ id: "t2", title: "夜晚", pinned: false }],
      },
    ]);
    expect(Object.keys(txGroups[0].tags[0]).sort()).toEqual(["id", "pinned", "title"]);
    expect(aggregate.body.platforms[1].groups).toEqual([
      {
        title: "推荐",
        tags: [
          { id: "q1", title: "热歌", pinned: true },
          { id: "q2", title: "新歌", pinned: true },
        ],
      },
    ]);
    const tagsText = JSON.stringify(aggregate.body);
    expect(tagsText).not.toContain("tag-secret-token");
    expect(tagsText).not.toContain("secret.example.test");

    const qishui = await runRequest(handler, {
      method: "POST",
      url: "/recommend-tags",
      headers: auth(),
      body: { protocol: "musicfree", platform: "qishui" },
    });
    expect(qishui.status).toBe(200);
    expect(qishui.body.platforms).toHaveLength(1);
    expect(qishui.body.platforms[0].platform).toBe("qishui");

    const lx = await runRequest(handler, {
      method: "POST",
      url: "/recommend-tags",
      headers: auth(),
      body: { protocol: "lx" },
    });
    expect(lx.status).toBe(200);
    expect(lx.body).toEqual({ ok: false, code: "not_supported" });

    const badPlatform = await runRequest(handler, {
      method: "POST",
      url: "/recommend-tags",
      headers: auth(),
      body: { protocol: "musicfree", platform: 42 },
    });
    expect(badPlatform.status).toBe(400);
  });

  it("pages recommend sheets by isEnd, caps each page at 30 entities and validates tag/page", async () => {
    const plugin = `
module.exports = {
  platform: "tx",
  async getRecommendSheetsByTag(tag, page) {
    const count = page === 1 ? 35 : 5;
    const items = [];
    for (let i = 1; i <= count; i += 1) {
      items.push({
        id: tag.id + "-p" + page + "-" + i,
        title: tag.title + " 歌单 " + i,
        cover: "https://cdn.example.test/sheet-" + i + ".jpg",
        description: "推荐歌单",
        songCount: 10 + i,
        creator: "编辑",
        url: "https://secret.example.test/sheet",
        token: "sheet-secret-token",
      });
    }
    return { data: items, isEnd: page >= 2 };
  }
};
`;
    const stateDir = await makeState([{
      id: "mf-sheets",
      protocol: "musicfree",
      platform: "tx",
      allowHosts: ["cdn.example.test"],
      source: plugin,
    }]);
    const { handler } = await makeService(stateDir);

    const page1 = await runRequest(handler, {
      method: "POST",
      url: "/recommend-sheets",
      headers: auth(),
      body: { protocol: "musicfree", platform: "tx", tag: { id: "hot", title: "热门" }, page: 1 },
    });
    expect(page1.status).toBe(200);
    expect(page1.body.ok).toBe(true);
    expect(page1.body.hasMore).toBe(true);
    expect(page1.body.items).toHaveLength(30);
    expect(page1.body.items[0]).toMatchObject({
      protocol: "musicfree",
      platform: "tx",
      entityType: "sheet",
      scriptId: "mf-sheets",
      platformId: "hot-p1-1",
      title: "热门 歌单 1",
      artist: "编辑",
      artwork: "https://cdn.example.test/sheet-1.jpg",
      description: "推荐歌单",
      trackCount: 11,
    });

    const page2 = await runRequest(handler, {
      method: "POST",
      url: "/recommend-sheets",
      headers: auth(),
      body: { protocol: "musicfree", platform: "tx", tag: { id: "hot", title: "热门" }, page: 2 },
    });
    expect(page2.status).toBe(200);
    expect(page2.body.hasMore).toBe(false);
    expect(page2.body.items).toHaveLength(5);
    expect(page2.body.items[0].platformId).toBe("hot-p2-1");

    const titleOnlyTag = await runRequest(handler, {
      method: "POST",
      url: "/recommend-sheets",
      headers: auth(),
      body: { protocol: "musicfree", platform: "tx", tag: { title: "华语" }, page: 2 },
    });
    expect(titleOnlyTag.status).toBe(200);
    expect(titleOnlyTag.body.items[0].title).toBe("华语 歌单 1");

    const missingTag = await runRequest(handler, {
      method: "POST",
      url: "/recommend-sheets",
      headers: auth(),
      body: { protocol: "musicfree", platform: "tx", page: 1 },
    });
    expect(missingTag.status).toBe(400);
    expect(missingTag.body).toMatchObject({ ok: false, code: "invalid_request" });

    const stringTag = await runRequest(handler, {
      method: "POST",
      url: "/recommend-sheets",
      headers: auth(),
      body: { protocol: "musicfree", platform: "tx", tag: "热门", page: 1 },
    });
    expect(stringTag.status).toBe(400);

    const emptyTag = await runRequest(handler, {
      method: "POST",
      url: "/recommend-sheets",
      headers: auth(),
      body: { protocol: "musicfree", platform: "tx", tag: {}, page: 1 },
    });
    expect(emptyTag.status).toBe(400);

    const longTag = await runRequest(handler, {
      method: "POST",
      url: "/recommend-sheets",
      headers: auth(),
      body: { protocol: "musicfree", platform: "tx", tag: { id: "x".repeat(257) }, page: 1 },
    });
    expect(longTag.status).toBe(400);

    const badPage = await runRequest(handler, {
      method: "POST",
      url: "/recommend-sheets",
      headers: auth(),
      body: { protocol: "musicfree", platform: "tx", tag: { id: "hot" }, page: 0 },
    });
    expect(badPage.status).toBe(400);

    const fractionalPage = await runRequest(handler, {
      method: "POST",
      url: "/recommend-sheets",
      headers: auth(),
      body: { protocol: "musicfree", platform: "tx", tag: { id: "hot" }, page: 1.5 },
    });
    expect(fractionalPage.status).toBe(400);

    const missingPlatform = await runRequest(handler, {
      method: "POST",
      url: "/recommend-sheets",
      headers: auth(),
      body: { protocol: "musicfree", tag: { id: "hot" }, page: 1 },
    });
    expect(missingPlatform.status).toBe(400);

    const lx = await runRequest(handler, {
      method: "POST",
      url: "/recommend-sheets",
      headers: auth(),
      body: { protocol: "lx" },
    });
    expect(lx.status).toBe(200);
    expect(lx.body).toEqual({ ok: false, code: "not_supported" });

    const missingPlatformSource = await runRequest(handler, {
      method: "POST",
      url: "/recommend-sheets",
      headers: auth(),
      body: { protocol: "musicfree", platform: "missing", tag: { id: "hot" }, page: 1 },
    });
    expect(missingPlatformSource.status).toBe(404);
  });

  it("normalizes string and object hot searches, dedupes, caps at 50 words and 80 chars, and isolates failures", async () => {
    const txPlugin = `
module.exports = {
  platform: "tx",
  async getHotSearch() {
    const words = ["长".repeat(100), "周杰伦", "周杰伦", "   ", ""];
    for (let i = 0; i < 60; i += 1) words.push("热词" + i);
    return words;
  }
};
`;
    const kwPlugin = `
module.exports = {
  platform: "kw",
  async getHotSearch() {
    return [
      { word: "陈奕迅" },
      { keyword: "邓紫棋" },
      { title: "薛之谦" },
      { name: "陈奕迅" },
      { hotWord: " 王菲 " },
      "周杰伦",
    ];
  }
};
`;
    const badPlugin = `
module.exports = {
  platform: "bad",
  async getHotSearch() {
    const error = new Error("upstream https://api.example.test/leak?token=hot-secret-token failed");
    error.code = "upstream_unreachable";
    throw error;
  }
};
`;
    const stateDir = await makeState([
      {
        id: "mf-bad-hot",
        protocol: "musicfree",
        platform: "bad",
        priority: 300,
        allowHosts: ["api.example.test"],
        config: { token: "hot-config-secret" },
        source: badPlugin,
      },
      {
        id: "mf-kw-hot",
        protocol: "musicfree",
        platform: "kw",
        priority: 200,
        allowHosts: [],
        source: kwPlugin,
      },
      {
        id: "mf-tx-hot",
        protocol: "musicfree",
        platform: "tx",
        priority: 100,
        allowHosts: [],
        source: txPlugin,
      },
    ]);
    const { handler, logs } = await makeService(stateDir);

    const aggregate = await runRequest(handler, {
      method: "POST",
      url: "/hot-search",
      headers: auth(),
      body: { protocol: "musicfree" },
    });
    expect(aggregate.status).toBe(200);
    expect(aggregate.body.ok).toBe(true);
    expect(aggregate.body.platforms.map((item: any) => item.platform)).toEqual(["kw", "tx"]);
    const kw = aggregate.body.platforms.find((item: any) => item.platform === "kw");
    expect(kw.words).toEqual(["陈奕迅", "邓紫棋", "薛之谦", "王菲", "周杰伦"]);
    const tx = aggregate.body.platforms.find((item: any) => item.platform === "tx");
    expect(tx.words).toHaveLength(50);
    expect(tx.words[0]).toBe("长".repeat(80));
    expect(tx.words[1]).toBe("周杰伦");
    expect(new Set(tx.words).size).toBe(tx.words.length);
    expect(aggregate.body.failures).toEqual([{ platform: "bad", code: "upstream_unreachable" }]);
    const aggregateText = JSON.stringify(aggregate.body);
    expect(aggregateText).not.toContain("hot-secret-token");
    expect(aggregateText).not.toContain("hot-config-secret");
    expect(aggregateText).not.toContain("token=");
    expect(logs.join("\n")).not.toContain("hot-secret-token");
    expect(logs.join("\n")).not.toContain("hot-config-secret");

    const single = await runRequest(handler, {
      method: "POST",
      url: "/hot-search",
      headers: auth(),
      body: { protocol: "musicfree", platform: "kw" },
    });
    expect(single.status).toBe(200);
    expect(single.body.platforms).toHaveLength(1);
    expect(single.body.failures).toEqual([]);

    const lx = await runRequest(handler, {
      method: "POST",
      url: "/hot-search",
      headers: auth(),
      body: { protocol: "lx" },
    });
    expect(lx.status).toBe(200);
    expect(lx.body).toEqual({ ok: false, code: "not_supported" });

    const badPlatform = await runRequest(handler, {
      method: "POST",
      url: "/hot-search",
      headers: auth(),
      body: { protocol: "musicfree", platform: ["kw"] },
    });
    expect(badPlatform.status).toBe(400);
  });
});

describe("resolver audio info", () => {
  function binaryResponse(bytes: Uint8Array, status = 200, headers: Record<string, string> = {}) {
    return new Response(bytes as any, { status, headers });
  }

  function makeMp3Sample() {
    const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]);
    const frame = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
    return Buffer.concat([id3, Buffer.alloc(16, 0), frame, Buffer.alloc(256, 0xaa)]);
  }

  function makeFlacSample(totalSamples = 144000) {
    const streamInfo = Buffer.alloc(34);
    const packed = (48000n << 44n) | (1n << 41n) | (23n << 36n) | BigInt(totalSamples);
    streamInfo.writeBigUInt64BE(packed, 10);
    return Buffer.concat([Buffer.from("fLaC", "ascii"), Buffer.from([0x80, 0, 0, 34]), streamInfo]);
  }

  function riffChunk(id: string, payload: Buffer) {
    const header = Buffer.alloc(8);
    header.write(id, 0, 4, "ascii");
    header.writeUInt32LE(payload.length, 4);
    return Buffer.concat([header, payload]);
  }

  function makeWavSample() {
    const fmt = Buffer.alloc(16);
    fmt.writeUInt16LE(1, 0);
    fmt.writeUInt16LE(2, 2);
    fmt.writeUInt32LE(48000, 4);
    fmt.writeUInt32LE(192000, 8);
    fmt.writeUInt16LE(4, 12);
    fmt.writeUInt16LE(16, 14);
    const body = Buffer.concat([Buffer.from("WAVE", "ascii"), riffChunk("fmt ", fmt), riffChunk("data", Buffer.alloc(64))]);
    const header = Buffer.alloc(8);
    header.write("RIFF", 0, 4, "ascii");
    header.writeUInt32LE(body.length, 4);
    return Buffer.concat([header, body]);
  }

  function makeAdtsSample() {
    const sample = Buffer.alloc(64);
    sample[0] = 0xff;
    sample[1] = 0xf1;
    sample[2] = 0x50;
    sample[3] = 0x80;
    sample[4] = 0x08;
    sample[5] = 0x1f;
    sample[6] = 0xfc;
    return sample;
  }

  function makeOpusSample() {
    const opusHead = Buffer.alloc(19);
    opusHead.write("OpusHead", 0, "ascii");
    opusHead[8] = 1;
    opusHead[9] = 2;
    opusHead.writeUInt16LE(312, 10);
    opusHead.writeUInt32LE(48000, 12);
    const page = Buffer.alloc(28 + opusHead.length);
    page.write("OggS", 0, "ascii");
    page[5] = 2;
    page[26] = 1;
    page[27] = opusHead.length;
    opusHead.copy(page, 28);
    return page;
  }

  function mp4Box(type: string, payload: Buffer) {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + payload.length, 0);
    header.write(type, 4, 4, "ascii");
    return Buffer.concat([header, payload]);
  }

  function mp4Descriptor(tag: number, payload: Buffer) {
    return Buffer.concat([Buffer.from([tag, payload.length]), payload]);
  }

  function makeMp4Sample() {
    const ftyp = mp4Box("ftyp", Buffer.concat([Buffer.from("M4A ", "ascii"), Buffer.alloc(4), Buffer.from("M4A isom", "ascii")]));
    const mvhdPayload = Buffer.alloc(100);
    mvhdPayload.writeUInt32BE(1000, 12);
    mvhdPayload.writeUInt32BE(5000, 16);
    const mvhd = mp4Box("mvhd", mvhdPayload);
    const hdlrPayload = Buffer.alloc(24);
    hdlrPayload.write("soun", 8, 4, "ascii");
    const hdlr = mp4Box("hdlr", hdlrPayload);
    const audioSpecificConfig = Buffer.from([0x12, 0x10]);
    const decoderSpecificInfo = mp4Descriptor(0x05, audioSpecificConfig);
    const decoderConfigPayload = Buffer.alloc(13);
    decoderConfigPayload[0] = 0x40;
    decoderConfigPayload[1] = 0x15;
    decoderConfigPayload.writeUInt32BE(320000, 5);
    decoderConfigPayload.writeUInt32BE(192000, 9);
    const decoderConfig = mp4Descriptor(0x04, Buffer.concat([decoderConfigPayload, decoderSpecificInfo]));
    const esPayload = Buffer.alloc(3);
    esPayload.writeUInt16BE(1, 0);
    const esDescriptor = mp4Descriptor(0x03, Buffer.concat([esPayload, decoderConfig]));
    const esds = mp4Box("esds", Buffer.concat([Buffer.alloc(4), esDescriptor]));
    const entry = Buffer.alloc(36 + esds.length);
    entry.writeUInt32BE(entry.length, 0);
    entry.write("mp4a", 4, 4, "ascii");
    entry.writeUInt16BE(1, 14);
    entry.writeUInt16BE(2, 24);
    entry.writeUInt16BE(16, 26);
    entry.writeUInt32BE(44100 * 65536, 32);
    esds.copy(entry, 36);
    const stsdHeader = Buffer.alloc(8);
    stsdHeader.writeUInt32BE(1, 4);
    const stsd = mp4Box("stsd", Buffer.concat([stsdHeader, entry]));
    const stbl = mp4Box("stbl", stsd);
    const minf = mp4Box("minf", stbl);
    const mdia = mp4Box("mdia", Buffer.concat([hdlr, minf]));
    const trak = mp4Box("trak", mdia);
    const moov = mp4Box("moov", Buffer.concat([mvhd, trak]));
    return Buffer.concat([ftyp, moov, mp4Box("mdat", Buffer.alloc(64))]);
  }

  function makeAudioScript() {
    return lxScript(`
  if (action === 'musicUrl') {
    const mode = info.musicInfo.mode || 'song.mp3';
    return 'https://cdn.example.test/' + mode + '?token=upstream-secret';
  }
  throw new Error('unsupported');
`);
  }

  it("enforces auth, POST-only routing, request validation and the JSON body limit", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: makeAudioScript(),
    }]);
    let fetchCalls = 0;
    const { handler } = await makeService(stateDir, {
      fetchImpl: async () => {
        fetchCalls += 1;
        return binaryResponse(makeMp3Sample(), 200, { "content-type": "audio/mpeg" });
      },
    });

    const noAuth = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      body: { protocol: "lx", platform: "kw", musicInfo: {} },
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.body).toMatchObject({ ok: false, code: "unauthorized" });

    const wrongMethod = await runRequest(handler, { method: "GET", url: "/audio-info", headers: auth() });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.body).toMatchObject({ ok: false, code: "method_not_allowed" });

    const missingMusicInfo = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw" },
    });
    expect(missingMusicInfo.status).toBe(400);
    expect(missingMusicInfo.body).toMatchObject({ ok: false, code: "invalid_request" });

    const badMusicInfo = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: [] },
    });
    expect(badMusicInfo.status).toBe(400);

    const badQuality = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", quality: 128, musicInfo: {} },
    });
    expect(badQuality.status).toBe(400);

    const oversized = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: JSON.stringify({
        protocol: "lx",
        platform: "kw",
        musicInfo: { blob: "x".repeat(300 * 1024) },
      }),
    });
    expect(oversized.status).toBe(413);
    expect(oversized.body).toMatchObject({ ok: false, code: "invalid_request" });
    expect(fetchCalls).toBe(0);
  });

  it("probes MP3 after ID3v2, bounds the Range sample and returns no upstream secrets", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: makeAudioScript(),
    }]);
    const calls: any[] = [];
    const mp3 = makeMp3Sample();
    const { handler, logs } = await makeService(stateDir, {
      fetchImpl: async (url: string, init: any = {}) => {
        calls.push({ url, headers: init.headers || {} });
        return binaryResponse(mp3, 206, {
          "content-type": "audio/mpeg; charset=binary",
          "content-range": "bytes 0-285/1048576",
          "content-length": String(mp3.length),
        });
      },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: {
        protocol: "lx",
        platform: "kw",
        scriptId: "lx-main",
        quality: "128k",
        musicInfo: { id: "secret-music-info", mode: "song.mp3", title: "不泄露" },
      },
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      ok: true,
      protocol: "lx",
      platform: "kw",
      quality: "128k",
      kind: "progressive",
      mime: "audio/mpeg",
      codec: "mp3",
      bitrateKbps: 128,
      sampleRateHz: 44100,
      bitDepth: null,
      channels: 2,
      fileSizeBytes: 1048576,
      durationMs: null,
      probeSource: "mp3",
    });
    expect(Object.keys(response.body).sort()).toEqual([
      "bitDepth", "bitrateKbps", "channels", "codec", "durationMs", "fileSizeBytes",
      "kind", "mime", "ok", "platform", "probeSource", "protocol", "quality", "sampleRateHz",
    ]);
    expect(calls).toHaveLength(1);
    expect(headerValue(calls[0].headers, "range")).toBe("bytes=0-131071");
    expect(headerValue(calls[0].headers, "accept-encoding")).toBe("identity");
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain("upstream-secret");
    expect(serialized).not.toContain("cdn.example.test");
    expect(serialized).not.toContain("secret-music-info");
    expect(serialized).not.toContain("lx-main");
    expect(logs.join("\n")).not.toContain("upstream-secret");
  });

  it("parses FLAC, WAV and OGG Opus metadata and marks estimated bitrate sources", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: makeAudioScript(),
    }]);
    const fixtures: Record<string, Response> = {
      "track.flac": binaryResponse(makeFlacSample(), 206, {
        "content-type": "audio/flac",
        "content-range": "bytes 0-45/300000",
      }),
      "track.wav": binaryResponse(makeWavSample(), 200, {
        "content-type": "audio/x-wav",
        "content-length": "600000",
      }),
      "track.ogg": binaryResponse(makeOpusSample(), 206, {
        "content-type": "audio/ogg",
        "content-range": "bytes 0-46/200000",
      }),
      "track.aac": binaryResponse(makeAdtsSample(), 206, {
        "content-type": "audio/aac",
        "content-range": "bytes 0-63/100000",
      }),
    };
    const { handler } = await makeService(stateDir, {
      fetchImpl: async (url: string) => fixtures[new URL(url).pathname.slice(1)],
    });

    const flac = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "track.flac" } },
    });
    expect(flac.status).toBe(200);
    expect(flac.body).toMatchObject({
      mime: "audio/flac",
      codec: "flac",
      bitrateKbps: 800,
      sampleRateHz: 48000,
      bitDepth: 24,
      channels: 2,
      fileSizeBytes: 300000,
      durationMs: 3000,
      probeSource: "flac+estimated",
    });

    const wav = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "track.wav" } },
    });
    expect(wav.status).toBe(200);
    expect(wav.body).toMatchObject({
      mime: "audio/wav",
      codec: "pcm",
      bitrateKbps: 1536,
      sampleRateHz: 48000,
      bitDepth: 16,
      channels: 2,
      fileSizeBytes: 600000,
      durationMs: null,
      probeSource: "wav",
    });

    const ogg = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: {
        protocol: "lx",
        platform: "kw",
        musicInfo: { mode: "track.ogg", durationMs: 20000 },
      },
    });
    expect(ogg.status).toBe(200);
    expect(ogg.body).toMatchObject({
      mime: "audio/ogg",
      codec: "opus",
      bitrateKbps: 80,
      sampleRateHz: 48000,
      bitDepth: null,
      channels: 2,
      fileSizeBytes: 200000,
      durationMs: 20000,
      probeSource: "ogg+estimated",
    });

    const adts = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "track.aac" } },
    });
    expect(adts.status).toBe(200);
    expect(adts.body).toMatchObject({
      mime: "audio/aac",
      codec: "aac",
      bitrateKbps: null,
      sampleRateHz: 44100,
      bitDepth: null,
      channels: 2,
      fileSizeBytes: 100000,
      durationMs: null,
      probeSource: "adts",
    });
  });

  it("parses MP4 faststart metadata and keeps a moov-less 128 KiB sample best-effort", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: makeAudioScript(),
    }]);
    const mp4 = makeMp4Sample();
    const ftyp = mp4.subarray(0, 32);
    const mdat = mp4Box("mdat", Buffer.alloc(512));
    const calls: any[] = [];
    const { handler } = await makeService(stateDir, {
      fetchImpl: async (url: string, init: any = {}) => {
        calls.push({ url, headers: init.headers || {} });
        if (url.includes("faststart.mp4")) {
          return binaryResponse(mp4, 206, {
            "content-type": "audio/mp4",
            "content-range": `bytes 0-${mp4.length - 1}/500000`,
          });
        }
        return binaryResponse(Buffer.concat([ftyp, mdat]), 206, {
          "content-type": "audio/mp4",
          "content-range": "bytes 0-551/10000000",
        });
      },
    });

    const faststart = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "faststart.mp4" } },
    });
    expect(faststart.status).toBe(200);
    expect(faststart.body).toMatchObject({
      kind: "progressive",
      mime: "audio/mp4",
      codec: "aac",
      bitrateKbps: 192,
      sampleRateHz: 44100,
      bitDepth: null,
      channels: 2,
      fileSizeBytes: 500000,
      durationMs: 5000,
      probeSource: "mp4",
    });

    const withoutMoov = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "truncated.mp4" } },
    });
    expect(withoutMoov.status).toBe(200);
    expect(withoutMoov.body).toMatchObject({
      kind: "progressive",
      mime: "audio/mp4",
      codec: "",
      bitrateKbps: null,
      sampleRateHz: null,
      bitDepth: null,
      channels: null,
      fileSizeBytes: 10000000,
      durationMs: null,
      probeSource: "mp4",
    });
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(headerValue(call.headers, "range")).toBe("bytes=0-131071");
    }
  });

  it("selects the highest HLS variant, handles media playlists and never invents live duration", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: makeAudioScript(),
    }]);
    const master = [
      "#EXTM3U",
      "#EXT-X-STREAM-INF:BANDWIDTH=128000,AVERAGE-BANDWIDTH=96000,CODECS=\"mp4a.40.2\"",
      "low/index.m3u8",
      "#EXT-X-STREAM-INF:BANDWIDTH=320000,AVERAGE-BANDWIDTH=256000,CODECS=\"mp4a.40.2\"",
      "high/index.m3u8",
    ].join("\n");
    const vodMedia = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:10",
      "#EXTINF:5.5,",
      "seg1.ts",
      "#EXTINF:4.5,",
      "seg2.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");
    const liveMedia = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:10",
      "#EXTINF:6.0,",
      "live.ts",
    ].join("\n");
    const calls: any[] = [];
    const { handler } = await makeService(stateDir, {
      fetchImpl: async (url: string, init: any = {}) => {
        calls.push({ url, headers: init.headers || {} });
        const pathname = new URL(url).pathname;
        if (pathname.endsWith("/master.m3u8")) {
          return binaryResponse(Buffer.from(master, "utf8"), 200, { "content-type": "application/vnd.apple.mpegurl" });
        }
        if (pathname.endsWith("/high/index.m3u8")) {
          return binaryResponse(Buffer.from(vodMedia, "utf8"), 200, { "content-type": "application/vnd.apple.mpegurl" });
        }
        if (pathname.endsWith("/live.m3u8")) {
          return binaryResponse(Buffer.from(liveMedia, "utf8"), 200, { "content-type": "application/vnd.apple.mpegurl" });
        }
        if (pathname.endsWith("/stream.mp3")) {
          return binaryResponse(Buffer.from(vodMedia, "utf8"), 200, { "content-type": "audio/mpegurl" });
        }
        throw new Error("unexpected fetch");
      },
    });

    const mastered = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "master.m3u8" } },
    });
    expect(mastered.status).toBe(200);
    expect(mastered.body).toMatchObject({
      kind: "hls",
      mime: "application/vnd.apple.mpegurl",
      codec: "mp4a.40.2",
      bitrateKbps: 256,
      sampleRateHz: null,
      bitDepth: null,
      channels: null,
      fileSizeBytes: null,
      durationMs: 10000,
      probeSource: "hls-master",
    });
    expect(calls.some((call) => call.url.endsWith("/high/index.m3u8"))).toBe(true);
    expect(calls.some((call) => call.url.endsWith("/low/index.m3u8"))).toBe(false);
    expect(calls.filter((call) => call.url.includes("m3u8")).every((call) => headerValue(call.headers, "range") === "")).toBe(true);

    const live = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "live.m3u8" } },
    });
    expect(live.status).toBe(200);
    expect(live.body).toMatchObject({
      kind: "hls",
      mime: "application/vnd.apple.mpegurl",
      codec: "",
      bitrateKbps: null,
      fileSizeBytes: null,
      durationMs: null,
      probeSource: "hls-media",
    });

    const beforeContentTypeProbe = calls.length;
    const byContentType = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "stream.mp3" } },
    });
    expect(byContentType.status).toBe(200);
    expect(byContentType.body).toMatchObject({
      kind: "hls",
      mime: "application/vnd.apple.mpegurl",
      durationMs: 10000,
      probeSource: "hls-media",
    });
    expect(calls.length - beforeContentTypeProbe).toBe(1);
  });

  it("caps progressive reads at 128 KiB and rejects compression or oversized HLS manifests", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: makeAudioScript(),
    }]);
    const mp3 = makeMp3Sample();
    let pulledBytes = 0;
    let cancelled = false;
    const { handler } = await makeService(stateDir, {
      fetchImpl: async (url: string) => {
        if (url.includes("huge.mp3")) {
          let first = true;
          return {
            status: 200,
            headers: {
              get(name: string) {
                const headers: Record<string, string> = {
                  "content-type": "audio/mpeg",
                  "content-length": "1048576",
                };
                return headers[name.toLowerCase()] || null;
              },
            },
            body: {
              getReader() {
                return {
                  async read() {
                    if (pulledBytes >= 1024 * 1024) return { done: true, value: undefined };
                    const chunk = new Uint8Array(16 * 1024);
                    if (first) {
                      chunk.set(mp3.subarray(0, Math.min(mp3.length, chunk.length)));
                      first = false;
                    }
                    pulledBytes += chunk.length;
                    return { done: false, value: chunk };
                  },
                  async cancel() {
                    cancelled = true;
                  },
                };
              },
            },
          } as any;
        }
        if (url.includes("compressed.mp3")) {
          return binaryResponse(mp3, 200, {
            "content-type": "audio/mpeg",
            "content-encoding": "gzip",
          });
        }
        if (url.includes("oversized.m3u8")) {
          return binaryResponse(Buffer.from("#EXTM3U\n", "utf8"), 200, {
            "content-type": "application/vnd.apple.mpegurl",
            "content-length": "300000",
          });
        }
        throw new Error("unexpected fetch");
      },
    });

    const capped = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "huge.mp3" } },
    });
    expect(capped.status).toBe(200);
    expect(capped.body).toMatchObject({
      mime: "audio/mpeg",
      codec: "mp3",
      bitrateKbps: 128,
      fileSizeBytes: 1048576,
      probeSource: "mp3",
    });
    expect(pulledBytes).toBeLessThanOrEqual(128 * 1024);
    expect(cancelled).toBe(true);

    const compressed = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "compressed.mp3" } },
    });
    expect(compressed.status).toBe(502);
    expect(compressed.body).toMatchObject({ ok: false, code: "resolve_failed" });
    expect(compressed.body.message).toContain("压缩编码");

    const oversizedManifest = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "oversized.m3u8" } },
    });
    expect(oversizedManifest.status).toBe(502);
    expect(oversizedManifest.body).toMatchObject({ ok: false, code: "resolve_failed" });
    expect(oversizedManifest.body.message).toContain("大小上限");
  });

  it("revalidates redirects and DNS, rejects unsafe targets, and maps probe timeouts", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test", "edge.example.test"],
      source: makeAudioScript(),
    }]);
    const dnsHosts: string[] = [];
    const calls: any[] = [];
    const mp3 = makeMp3Sample();
    let mode = "redirect.mp3";
    const { handler } = await makeService(stateDir, {
      verifyTimeoutMs: 120,
      dnsLookup: async (hostname: string) => {
        dnsHosts.push(hostname);
        return [{ address: "93.184.216.34", family: 4 }];
      },
      fetchImpl: async (url: string, init: any = {}) => {
        calls.push({ url, headers: init.headers || {} });
        if (mode === "timeout.mp3") {
          return await new Promise((_, reject) => {
            init.signal.addEventListener("abort", () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            });
          });
        }
        if (url.startsWith("https://cdn.example.test/redirect.mp3")) {
          return new Response(null, { status: 302, headers: { location: "https://edge.example.test/final.mp3" } });
        }
        if (url.startsWith("https://edge.example.test/final.mp3")) {
          return binaryResponse(mp3, 206, {
            "content-type": "audio/mpeg",
            "content-range": "bytes 0-285/500000",
          });
        }
        if (url.startsWith("https://cdn.example.test/private-redirect.mp3")) {
          return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
        }
        if (url.startsWith("https://cdn.example.test/blocked-redirect.mp3")) {
          return new Response(null, { status: 302, headers: { location: "https://evil.example.test/a.mp3" } });
        }
        throw new Error("unexpected fetch");
      },
    });

    const redirected = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "redirect.mp3" } },
    });
    expect(redirected.status).toBe(200);
    expect(redirected.body).toMatchObject({ ok: true, mime: "audio/mpeg", fileSizeBytes: 500000 });
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => headerValue(call.headers, "range") === "bytes=0-131071")).toBe(true);
    expect(dnsHosts).toEqual(["cdn.example.test", "edge.example.test"]);

    mode = "private-redirect.mp3";
    calls.length = 0;
    const privateRedirect = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "private-redirect.mp3" } },
    });
    expect(privateRedirect.status).toBe(502);
    expect(privateRedirect.body).toMatchObject({ ok: false, code: "resolve_failed" });
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(privateRedirect.body)).not.toContain("169.254.169.254");
    expect(JSON.stringify(privateRedirect.body)).not.toContain("/latest/meta-data/");

    mode = "blocked-redirect.mp3";
    calls.length = 0;
    const blockedRedirect = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "blocked-redirect.mp3" } },
    });
    expect(blockedRedirect.status).toBe(502);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(blockedRedirect.body)).not.toContain("evil.example.test");

    mode = "timeout.mp3";
    calls.length = 0;
    const timedOut = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "timeout.mp3" } },
    });
    expect(timedOut.status).toBe(504);
    expect(timedOut.body).toMatchObject({ ok: false, code: "timeout" });

    const dnsDir = await makeState([{
      id: "lx-dns",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: makeAudioScript(),
    }]);
    let dnsFetches = 0;
    const dnsService = await makeService(dnsDir, {
      dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
      fetchImpl: async () => {
        dnsFetches += 1;
        return binaryResponse(mp3, 206, { "content-type": "audio/mpeg" });
      },
    });
    const privateDns = await runRequest(dnsService.handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "dns.mp3" } },
    });
    expect(privateDns.status).toBe(502);
    expect(privateDns.body).toMatchObject({ ok: false, code: "resolve_failed" });
    expect(JSON.stringify(privateDns.body)).not.toContain("cdn.example.test");
    expect(dnsFetches).toBe(0);

    const blockedDir = await makeState([{
      id: "lx-blocked",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript(`return 'https://blocked.example.test/media.mp3';`),
    }]);
    let blockedFetches = 0;
    const blockedService = await makeService(blockedDir, {
      fetchImpl: async () => {
        blockedFetches += 1;
        return binaryResponse(mp3, 206, { "content-type": "audio/mpeg" });
      },
    });
    const blockedSource = await runRequest(blockedService.handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", musicInfo: { mode: "blocked.mp3" } },
    });
    expect(blockedSource.status).toBe(502);
    expect(blockedSource.body).toMatchObject({ ok: false, code: "resolve_failed" });
    expect(JSON.stringify(blockedSource.body)).not.toContain("blocked.example.test");
    expect(blockedFetches).toBe(0);
  });
});

describe("MusicFree QuickJS host", () => {
  it("implements CommonJS module.exports plus axios, Buffer and process shims", async () => {
    const script = `
const axios = require("axios");
const { Buffer } = require("buffer");
const process = require("process");

module.exports = {
  platform: "demo",
  version: "3.0.0",
  async search(keyword, page, type) {
    const response = await axios.get("https://api.example.test/search", {
      params: { q: keyword, page, type },
      headers: { "X-Test": "yes" }
    });
    const encoded = Buffer.from("hello").toString("base64");
    const joined = Buffer.concat([Buffer.from("a"), Buffer.from("b")]).toString("utf-8");
    return {
      isEnd: false,
      data: [{
        id: response.data.id,
        title: response.data.title,
        encoded,
        joined,
        platform: process.platform
      }]
    };
  },
  async getMediaSource(item, quality) {
    const response = await axios.post("https://api.example.test/url", { id: item.id, quality }, {
      headers: { "Content-Type": "application/json" }
    });
    return { url: response.data.url, headers: { Referer: "https://api.example.test/" } };
  },
  async getLyric() { return { lyric: "[00:00.00]lyric" }; },
  getCover() { return "https://cdn.example.test/cover.jpg"; }
};
`;
    const calls: any[] = [];
    const fetchImpl = async (url: string, init: any = {}) => {
      calls.push({ url, method: init.method || "GET", headers: init.headers || {}, body: init.body });
      if (url.startsWith("https://api.example.test/search")) {
        return jsonResponse({ id: "m1", title: "Song" });
      }
      if (url.startsWith("https://api.example.test/url")) {
        return jsonResponse({ url: "https://cdn.example.test/stream.mp3" });
      }
      throw new Error("unexpected fetch");
    };
    const host = await createMusicFreeHost({
      script,
      filename: "demo.js",
      allowHosts: ["api.example.test", "cdn.example.test"],
      fetchImpl,
    });
    try {
      expect(host.actions).toEqual(expect.arrayContaining(["search", "getMediaSource", "getLyric", "getCover"]));
      expect(host.platform).toBe("demo");
      expect(host.version).toBe("3.0.0");

      const search = await host.call("search", ["晴天", 2, "music"]);
      expect(search.isEnd).toBe(false);
      expect(search.data[0]).toMatchObject({
        id: "m1",
        title: "Song",
        encoded: "aGVsbG8=",
        joined: "ab",
        platform: "linux",
      });
      const searchCall = calls.find((call) => call.url.startsWith("https://api.example.test/search"));
      expect(searchCall).toBeTruthy();
      const searchUrl = new URL(searchCall.url);
      expect(searchUrl.searchParams.get("q")).toBe("晴天");
      expect(searchUrl.searchParams.get("page")).toBe("2");
      expect(searchUrl.searchParams.get("type")).toBe("music");
      expect(headerValue(searchCall.headers, "x-test")).toBe("yes");
      expect(host.requestLog[0]).toMatchObject({ host: "api.example.test", path: "/search" });

      const source = await host.call("getMediaSource", [{ id: "m1" }, "super"]);
      expect(source).toEqual({
        url: "https://cdn.example.test/stream.mp3",
        headers: { Referer: "https://api.example.test/" },
        kind: "progressive",
      });
      const sourceCall = calls.find((call) => call.url === "https://api.example.test/url");
      expect(sourceCall).toBeTruthy();
      expect(sourceCall.method).toBe("POST");
      expect(JSON.parse(String(sourceCall.body))).toEqual({ id: "m1", quality: "super" });

      expect(await host.call("getLyric", [{ id: "m1" }])).toEqual({ lyric: "[00:00.00]lyric" });
      expect(await host.call("getCover", [{ id: "m1" }])).toBe("https://cdn.example.test/cover.jpg");
    } finally {
      host.dispose();
    }
  });

  it("provides TextDecoder with gb18030/utf-8/utf-16 support to MusicFree plugins", async () => {
    const script = `
module.exports = {
  platform: "kw",
  getLyric() {
    return {
      rawLrc: [
        new TextDecoder("gb18030").decode(new Uint8Array([0xb8, 0xb8, 0xc7, 0xd7])),
        new TextDecoder("utf-8").decode(new Uint8Array([0xe4, 0xb8, 0xad])),
        new TextDecoder("utf-16le").decode(new Uint8Array([0x2d, 0x4e]))
      ].join("|")
    };
  }
};
`;
    const host = await createMusicFreeHost({
      script,
      filename: "decoder.js",
      allowHosts: [],
      fetchImpl: async () => jsonResponse({}),
    });
    try {
      expect(await host.call("getLyric", [{}])).toEqual({ rawLrc: "父亲|中|中" });
    } finally {
      host.dispose();
    }

    const stateDir = await makeState([{
      id: "mf-gb18030-lyric",
      protocol: "musicfree",
      platform: "kw",
      allowHosts: [],
      source: `
module.exports = {
  platform: "kw",
  getLyric() {
    return { rawLrc: "[00:00.000]<378,-378>" + new TextDecoder("gb18030").decode(new Uint8Array([0xb8, 0xb8, 0xc7, 0xd7])) + "<810,54>" };
  }
};
`,
    }]);
    const { handler } = await makeService(stateDir);
    const response = await runRequest(handler, {
      method: "POST",
      url: "/lyric",
      headers: auth(),
      body: { protocol: "musicfree", platform: "kw", musicInfo: { id: "kw-gbk-1" } },
    });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, lyric: "[00:00.000]父亲" });
  });

  it("honors MusicFree HLS type hints and keeps Buffer UTF-8/UTF-16 decoding bounded", async () => {
    const script = `
module.exports = {
  platform: "edge",
  getMediaSource(item) {
    return item.mode === "hls"
      ? { url: "https://cdn.example.test/live?id=1", type: "application/vnd.apple.mpegurl" }
      : { url: "https://cdn.example.test/audio.mp3" };
  },
  getLyric() {
    return {
      malformed: Buffer.from([0xc4, 0xe7]).toString("utf8"),
      utf16: Buffer.from([0x2d, 0x4e, 0x87, 0x65]).toString("utf16le"),
      encoded: Buffer.from("hello").toString("base64")
    };
  }
};
`;
    const host = await createMusicFreeHost({
      script,
      filename: "edge.js",
      allowHosts: ["cdn.example.test"],
      fetchImpl: async () => jsonResponse({}),
    });
    try {
      expect(await host.call("getMediaSource", [{ mode: "hls" }, "high"])).toMatchObject({ kind: "hls" });
      expect(await host.call("getMediaSource", [{ mode: "mp3" }, "high"])).toMatchObject({ kind: "progressive" });
      const lyric = await host.call("getLyric", [{}]);
      expect(lyric.utf16).toBe("中文");
      expect(lyric.encoded).toBe("aGVsbG8=");
      expect(lyric.malformed).toContain("\ufffd");
      expect(lyric.malformed).not.toContain("\u0000");
    } finally {
      host.dispose();
    }
  });

  it("supports the CommonJS exports alias and a getCover-only plugin", async () => {
    const script = `
exports.platform = "alias";
exports.getCover = () => "https://cdn.example.test/alias.jpg";
`;
    const host = await createMusicFreeHost({
      script,
      filename: "alias.js",
      allowHosts: ["cdn.example.test"],
      fetchImpl: async () => jsonResponse({}),
    });
    try {
      expect(host.platform).toBe("alias");
      expect(host.actions).toEqual(["getCover"]);
      expect(await host.call("getCover", [{}])).toBe("https://cdn.example.test/alias.jpg");
    } finally {
      host.dispose();
    }
  });

  it("enforces script size limits and disposes pending timers/promises cleanly", async () => {
    const fetchImpl = async () => jsonResponse({});
    await expect(createMusicFreeHost({
      script: "x".repeat(MUSICFREE_LIMITS.scriptBytes + 1),
      fetchImpl,
    })).rejects.toMatchObject({ code: "script_too_large" });

    const script = `
module.exports = {
  platform: "demo",
  search() {
    setTimeout(() => console.log("timer-fired"), 20);
    return new Promise(() => {});
  },
  getCover() { return "https://cdn.example.test/c.jpg"; }
};
`;
    for (let index = 0; index < 3; index += 1) {
      const host = await createMusicFreeHost({
        script,
        filename: "dispose.js",
        allowHosts: ["cdn.example.test"],
        fetchImpl,
        limits: { callTimeoutMs: 500, initTimeoutMs: 500 },
      });
      const pending = host.call("search", ["x", 1, "music"]);
      await new Promise((resolveWait) => setTimeout(resolveWait, 5));
      host.dispose();
      await expect(pending).rejects.toMatchObject({ code: "disposed" });
      await new Promise((resolveWait) => setTimeout(resolveWait, 30));
      expect(host.logs.some((entry: any) => String(entry.text).includes("timer-fired"))).toBe(false);
      expect(host.disposed).toBe(true);
      await expect(host.call("getCover", [{}])).rejects.toMatchObject({ code: "disposed" });
    }
  });

  it("exposes search/quality capabilities and detail actions in host meta", async () => {
    const script = `
module.exports = {
  platform: "cap",
  version: "1.2.0",
  supportedSearchType: ["music", "album", "artist", "sheet"],
  supportedQualities: ["standard", "high"],
  defaultSearchType: "album",
  async search() { return { isEnd: true, data: [] }; },
  getAlbumInfo() { return { isEnd: true, musicList: [] }; },
  getArtistWorks() { return { isEnd: true, data: [] }; },
  getMusicSheetInfo() { return { isEnd: true, musicList: [] }; },
  getPlaylistInfo() { return { isEnd: true, list: [] }; }
};
`;
    const host = await createMusicFreeHost({
      script,
      filename: "cap.js",
      fetchImpl: async () => jsonResponse({}),
    });
    try {
      expect(host.actions).toEqual([
        "search",
        "getAlbumInfo",
        "getArtistWorks",
        "getMusicSheetInfo",
        "getPlaylistInfo",
      ]);
      expect(host.supportedSearchType).toEqual(["music", "album", "artist", "sheet"]);
      expect(host.supportedQualities).toEqual(["standard", "high"]);
      expect(host.defaultSearchType).toBe("album");
      expect(host.meta).toMatchObject({
        platform: "cap",
        version: "1.2.0",
        supportedSearchType: ["music", "album", "artist", "sheet"],
        supportedQualities: ["standard", "high"],
        defaultSearchType: "album",
        actions: ["search", "getAlbumInfo", "getArtistWorks", "getMusicSheetInfo", "getPlaylistInfo"],
      });
    } finally {
      host.dispose();
    }

    const compatScript = `
module.exports = {
  platform: "compat",
  supportedSearchType: "music",
  supportedQuality: "high",
  getCover() { return "https://cdn.example.test/c.jpg"; }
};
`;
    const compatHost = await createMusicFreeHost({
      script: compatScript,
      filename: "compat.js",
      fetchImpl: async () => jsonResponse({}),
    });
    try {
      expect(compatHost.actions).toEqual(["getCover"]);
      expect(compatHost.supportedSearchType).toEqual(["music"]);
      expect(compatHost.supportedQualities).toEqual(["high"]);
      expect(compatHost.defaultSearchType).toBe("");
      expect(compatHost.meta).toMatchObject({ supportedSearchType: ["music"], supportedQualities: ["high"] });
      expect(compatHost.meta).not.toHaveProperty("defaultSearchType");
      expect(compatHost.has("getAlbumInfo")).toBe(false);
      await expect(compatHost.call("getAlbumInfo", [{}])).rejects.toThrow(/Action not supported/);
    } finally {
      compatHost.dispose();
    }

    const aliasScript = `
module.exports = {
  platform: "alias",
  supportedSearchType: ["music", "playlist", 42, "  "],
  supportedQualities: ["high", "HIGH", ""],
  defaultSearchType: "playlist",
  getMusicSheetInfo() { return { isEnd: true, musicList: [] }; }
};
`;
    const aliasHost = await createMusicFreeHost({
      script: aliasScript,
      filename: "alias.js",
      fetchImpl: async () => jsonResponse({}),
    });
    try {
      expect(aliasHost.supportedSearchType).toEqual(["music", "sheet"]);
      expect(aliasHost.supportedQualities).toEqual(["high"]);
      expect(aliasHost.defaultSearchType).toBe("sheet");
      expect(aliasHost.meta).toMatchObject({
        supportedSearchType: ["music", "sheet"],
        supportedQualities: ["high"],
        defaultSearchType: "sheet",
      });
    } finally {
      aliasHost.dispose();
    }
  });

  it("whitelists the five discovery actions and keeps account-only actions out of host meta", async () => {
    const script = `
module.exports = {
  platform: "discover",
  getTopLists() { return []; },
  getTopListDetail() { return { isEnd: true, musicList: [] }; },
  getRecommendSheetTags() { return { pinned: [], data: [] }; },
  getRecommendSheetsByTag() { return { isEnd: true, data: [] }; },
  getHotSearch() { return []; },
  getDailyRecommendations() { return []; },
  getPersonalRadar() { return []; }
};
`;
    const host = await createMusicFreeHost({
      script,
      filename: "discover.js",
      fetchImpl: async () => jsonResponse({}),
    });
    try {
      const discoveryActions = [
        "getTopLists",
        "getTopListDetail",
        "getRecommendSheetTags",
        "getRecommendSheetsByTag",
        "getHotSearch",
      ];
      expect(host.actions).toEqual(discoveryActions);
      expect(host.meta.actions).toEqual(discoveryActions);
      for (const action of discoveryActions) {
        expect(host.has(action)).toBe(true);
      }
      expect(host.has("getDailyRecommendations")).toBe(false);
      expect(host.has("getPersonalRadar")).toBe(false);
      await expect(host.call("getTopLists", [])).resolves.toEqual([]);
      await expect(host.call("getHotSearch", [])).resolves.toEqual([]);
    } finally {
      host.dispose();
    }
  });
});

describe("resolver registry validation", () => {
  it("rejects sha256 mismatch, path traversal and symlinked scripts", async () => {
    const validSource = lxScript(`return 'https://cdn.example.test/a.mp3';`);

    const mismatchDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: validSource,
      sha256: "0".repeat(64),
    }]);
    await expect(createResolverService({ stateDir: mismatchDir, fetchImpl: async () => audioResponse(206) }))
      .rejects.toMatchObject({ code: "registry_invalid" });

    const traversalDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: validSource,
      file: "../outside.js",
      writeFile: false,
    }]);
    await expect(createResolverService({ stateDir: traversalDir, fetchImpl: async () => audioResponse(206) }))
      .rejects.toMatchObject({ code: "registry_invalid" });

    const symlinkDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: validSource,
      file: "real.js",
    }]);
    await symlink("real.js", resolve(symlinkDir, "scripts", "link.js"));
    const registryPath = resolve(symlinkDir, "registry.json");
    const registry = JSON.parse(await (await import("node:fs/promises")).readFile(registryPath, "utf8"));
    registry.scripts[0].file = "link.js";
    await writeFile(registryPath, JSON.stringify(registry), "utf8");
    await expect(createResolverService({ stateDir: symlinkDir, fetchImpl: async () => audioResponse(206) }))
      .rejects.toMatchObject({ code: "registry_invalid" });
  });
});
