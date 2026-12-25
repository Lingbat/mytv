import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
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

describe("music resolver service", () => {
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
