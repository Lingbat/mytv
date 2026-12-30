/**
 * MyTV Resolver 脱敏出站采集离线单测。
 *
 * 全部使用注入 fetchImpl / dnsLookup 与内存 logger，不访问真实网络、
 * 不读取真实插件、凭据或媒体。
 */
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const {
  createResolverService,
  createRequestHandler,
}: any = await import(pathToFileURL(resolve("services/lx-resolver/server.mjs")).href);
const {
  createLxHost,
}: any = await import(pathToFileURL(resolve("services/lx-resolver/lx-host.mjs")).href);
const {
  createMusicFreeHost,
}: any = await import(pathToFileURL(resolve("services/lx-resolver/musicfree-host.mjs")).href);
const {
  EGRESS_SCHEMA,
  EGRESS_WINDOW_RE,
  createEgressByteMeter,
  createEgressEvent,
  createEgressObserver,
  markEgressBytesUnknown,
  noteEgressReadFailure,
  readEgressByteMeter,
  readEgressWindow,
  recordEgressBytes,
}: any = await import(pathToFileURL(resolve("services/lx-resolver/egress-observer.mjs")).href);

const TOKEN = "unit-test-token-egress-0123456789";
const WINDOW = "w-0123456789ab";
const PUBLIC_DNS = async () => [{ address: "93.184.216.34", family: 4 }];
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function parseLines(lines: string[]) {
  return lines.map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

function egressLines(lines: string[]) {
  return lines.filter((line) => {
    try { return JSON.parse(line)?.schema === EGRESS_SCHEMA; } catch { return false; }
  });
}

function egressEvents(lines: string[]) {
  return egressLines(lines).map((line) => JSON.parse(line));
}

function assertExactEventShape(event: any, window = WINDOW) {
  expect(Object.keys(event)).toEqual(["schema", "window", "layer", "kind", "requests", "bytes", "blocked"]);
  expect(event.schema).toBe("mytv.egress.v1");
  expect(event.window).toBe(window);
  expect(EGRESS_WINDOW_RE.test(event.window)).toBe(true);
  expect(event.layer).toBe("resolver");
  expect(["media", "control", "unknown"]).toContain(event.kind);
  expect(Number.isSafeInteger(event.requests) && event.requests >= 0).toBe(true);
  expect(Number.isSafeInteger(event.blocked) && event.blocked >= 0).toBe(true);
  expect(event.bytes === null || (Number.isSafeInteger(event.bytes) && event.bytes >= 0)).toBe(true);
}

function assertNoSensitiveLine(line: string) {
  expect(line).not.toMatch(/example\.test|Bearer|Range|token|secret|song|user/i);
  expect(line).not.toContain("\n");
}

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function bytesResponse(bytes: Uint8Array | string, status = 200, headers: Record<string, string> = {}) {
  const body = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return new Response(body as any, { status, headers });
}

function failingStreamResponse(
  chunks: Uint8Array[],
  headers: Record<string, string> = { "content-type": "audio/mpeg" },
  status = 206,
) {
  let index = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index]);
        index += 1;
        return;
      }
      controller.error(new Error("synthetic stream failure"));
    },
  });
  return new Response(body as any, { status, headers });
}

function immediateReadFailureResponse(headers: Record<string, string> = { "content-type": "application/json" }) {
  return {
    status: 200,
    headers: new Headers(headers),
    body: {
      getReader() {
        return {
          async read() {
            throw new Error("synthetic immediate read failure");
          },
          async cancel() {},
        };
      },
    },
  };
}

function arrayBufferFailureResponse(headers: Record<string, string> = { "content-type": "application/json" }) {
  return {
    status: 200,
    headers: new Headers(headers),
    body: null,
    async arrayBuffer() {
      throw new Error("synthetic arrayBuffer failure");
    },
  };
}

function lxScript(handlerBody: string) {
  return `/*!
 * @name 合成 LX 出站测试音源
 * @description offline-synthetic
 * @version v1.0.0
 * @author unit-test
 */
const { EVENT_NAMES, request, on, send } = globalThis.lx;
on(EVENT_NAMES.request, async ({ source, action, info }) => {
${handlerBody}
});
send(EVENT_NAMES.inited, { status: true, openDevTools: false, sources: {
  kw: { name: '示例', type: 'music', actions: ['musicUrl', 'search', 'lyric'], qualitys: ['128k', '320k'], defaultQuality: '128k' }
} });
`;
}

async function makeState(entries: Array<any>) {
  const dir = await mkdtemp(resolve(tmpdir(), "mytv-egress-"));
  tempDirs.push(dir);
  await mkdir(resolve(dir, "scripts"), { recursive: true });
  const registry = { version: 1, scripts: [] as any[] };
  for (const entry of entries) {
    const file = entry.file || `${entry.id}.js`;
    const source = String(entry.source || "");
    await writeFile(resolve(dir, "scripts", file), source, "utf8");
    registry.scripts.push({
      id: entry.id,
      name: entry.name || entry.id,
      protocol: entry.protocol,
      platform: entry.platform,
      file,
      version: entry.version || "1.0.0",
      enabled: entry.enabled ?? true,
      priority: entry.priority ?? 100,
      allowHosts: entry.allowHosts ?? [],
      sha256: createHash("sha256").update(source).digest("hex"),
    });
  }
  await writeFile(resolve(dir, "registry.json"), JSON.stringify(registry), "utf8");
  return dir;
}

async function makeService(stateDir: string, options: any = {}) {
  const lines: string[] = [];
  const logger = options.logger || {
    info: (line: string) => lines.push(line),
    warn: (line: string) => lines.push(line),
    error: (line: string) => lines.push(line),
    log: (line: string) => lines.push(line),
  };
  const service = await createResolverService({
    stateDir,
    env: options.env === undefined ? {} : options.env,
    fetchImpl: options.fetchImpl || (async () => jsonResponse({})),
    dnsLookup: options.dnsLookup === undefined ? PUBLIC_DNS : options.dnsLookup,
    logger,
    now: options.now,
    hostLimits: {
      initTimeoutMs: 1_000,
      callTimeoutMs: 1_000,
      requestTimeoutMs: 500,
      ...(options.hostLimits || {}),
    },
    verifyTimeoutMs: options.verifyTimeoutMs ?? 300,
    verifyBytes: options.verifyBytes ?? 4096,
    maxRedirects: options.maxRedirects ?? 3,
  });
  const handler = createRequestHandler(service, { token: TOKEN, logger });
  return { service, handler, lines, logger };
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
    responseHeaders: {} as Record<string, string>,
    rawBody: "",
    writeHead(status: number, responseHeaders: Record<string, string>) {
      this.statusCode = status;
      this.responseHeaders = responseHeaders;
      this.headersSent = true;
    },
    end(chunk: any) {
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

describe("egress observer contract", () => {
  it("emits only the exact seven-field single-line JSON for a valid window", () => {
    expect(EGRESS_WINDOW_RE.test("w-0123456789ab")).toBe(true);
    expect(readEgressWindow({ MYTV_EGRESS_WINDOW: WINDOW })).toBe(WINDOW);
    const lines: string[] = [];
    const observer = createEgressObserver({
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      write: (line: string) => lines.push(line),
    });
    expect(observer.enabled).toBe(true);
    expect(observer.emit({ kind: "media", requests: 1, bytes: 37, blocked: 0 })).toBe(true);
    expect(observer.emit({ kind: "not-a-kind", requests: 2, bytes: undefined, blocked: 1 })).toBe(true);
    expect(observer.block("control")).toBe(true);

    const events = parseLines(lines);
    expect(events).toHaveLength(3);
    assertExactEventShape(events[0]);
    expect(events[0]).toEqual({
      schema: "mytv.egress.v1",
      window: WINDOW,
      layer: "resolver",
      kind: "media",
      requests: 1,
      bytes: 37,
      blocked: 0,
    });
    assertExactEventShape(events[1]);
    expect(events[1]).toMatchObject({ kind: "unknown", requests: 2, bytes: null, blocked: 1 });
    assertExactEventShape(events[2]);
    expect(events[2]).toMatchObject({ kind: "control", requests: 0, bytes: 0, blocked: 1 });
    expect(lines.every((line) => !line.includes("\n"))).toBe(true);
  });

  it("stays disabled by default and for any invalid window value", () => {
    const invalid = [
      undefined,
      null,
      "",
      "w-0123456789a",
      "w-0123456789abc",
      "w-0123456789AB",
      "w-0123456789ag",
      " w-0123456789ab",
      "w-0123456789ab ",
      "x-0123456789ab",
    ];
    for (const value of invalid) {
      const lines: string[] = [];
      const env = value === undefined ? {} : { MYTV_EGRESS_WINDOW: value };
      const observer = createEgressObserver({ env, write: (line: string) => lines.push(line) });
      expect(observer.enabled).toBe(false);
      expect(observer.emit({ kind: "media", requests: 1, bytes: 0, blocked: 0 })).toBe(false);
      expect(observer.block("media")).toBe(false);
      expect(lines).toEqual([]);
    }
    expect(createEgressEvent({ window: "bad", layer: "resolver", kind: "media" })).toBeNull();
    expect(createEgressEvent({ window: WINDOW, layer: "bad", kind: "media" })).toBeNull();
  });

  it("does not expose partial bytes as complete and reports unknown instead of zero", () => {
    const partial = createEgressByteMeter();
    recordEgressBytes(partial, 3);
    noteEgressReadFailure(partial);
    expect(partial.bytes).toBe(3);
    expect(readEgressByteMeter(partial)).toBeNull();

    const noProgress = createEgressByteMeter();
    noteEgressReadFailure(noProgress);
    expect(readEgressByteMeter(noProgress)).toBeNull();

    const unknown = createEgressByteMeter();
    markEgressBytesUnknown(unknown);
    recordEgressBytes(unknown, 5);
    expect(readEgressByteMeter(unknown)).toBeNull();
  });
});

describe("resolver media egress observation", () => {
  it("is silent by default and preserves the original resolve probe behavior", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript("if (action === 'musicUrl') return 'https://cdn.example.test/stream.mp3?token=secret'; throw new Error('unsupported');"),
    }]);
    let fetchCalls = 0;
    const { handler, lines } = await makeService(stateDir, {
      fetchImpl: async () => {
        fetchCalls += 1;
        return bytesResponse("first-bytes", 206, { "content-type": "audio/mpeg" });
      },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-main", musicInfo: { id: "m1" } },
    });
    expect(response.status).toBe(200);
    expect(response.body?.ok).toBe(true);
    expect(fetchCalls).toBe(1);
    expect(egressLines(lines)).toEqual([]);
  });

  it("marks probeStream redirect observations incomplete with bytes null and no leakage", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test", "edge.example.test"],
      source: lxScript("if (action === 'musicUrl') return 'https://cdn.example.test/entry.mp3?token=secret'; throw new Error('unsupported');"),
    }]);
    const calls: string[] = [];
    const { handler, lines } = await makeService(stateDir, {
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      fetchImpl: async (input: string) => {
        calls.push(String(input));
        if (String(input).startsWith("https://cdn.example.test/entry.mp3")) {
          return new Response("redirect-body-is-not-read", {
            status: 302,
            headers: { location: "https://edge.example.test/final.mp3?token=secret" },
          });
        }
        if (String(input).startsWith("https://edge.example.test/final.mp3")) {
          return bytesResponse("0123456789", 206, { "content-type": "audio/mpeg" });
        }
        throw new Error("unexpected fetch");
      },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-main", musicInfo: { id: "m1", title: "secret-user-song" } },
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    const rawLines = egressLines(lines);
    expect(rawLines).toHaveLength(1);
    assertNoSensitiveLine(rawLines[0]);
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({
      layer: "resolver",
      kind: "media",
      requests: 2,
      bytes: null,
      blocked: 0,
    });
  });

  it("records media blocks before egress separately from sent requests", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript("if (action === 'musicUrl') return 'https://cdn.example.test/entry.mp3'; throw new Error('unsupported');"),
    }]);
    const { handler, lines } = await makeService(stateDir, {
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      fetchImpl: async () => new Response("redirect", {
        status: 302,
        headers: { location: "https://blocked.example.test/secret.mp3" },
      }),
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-main", quality: "128k", musicInfo: { id: "m1" } },
    });
    expect(response.status).toBe(502);
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "media", requests: 1, bytes: null, blocked: 1 });
    assertNoSensitiveLine(egressLines(lines)[0]);
  });

  it("records DNS blocks as zero requests with blocked=1", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript("if (action === 'musicUrl') return 'https://cdn.example.test/stream.mp3'; throw new Error('unsupported');"),
    }]);
    let fetchCalls = 0;
    const { handler, lines } = await makeService(stateDir, {
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      dnsLookup: async () => [{ address: "10.0.0.8", family: 4 }],
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("must not fetch private target");
      },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-main", quality: "128k", musicInfo: { id: "m1" } },
    });
    expect(response.status).toBe(502);
    expect(fetchCalls).toBe(0);
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "media", requests: 0, bytes: 0, blocked: 1 });
  });

  it("records a rejected non-allowlisted media source as a media block", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript("if (action === 'musicUrl') return 'https://blocked.example.test/stream.mp3'; throw new Error('unsupported');"),
    }]);
    let fetchCalls = 0;
    const { handler, lines } = await makeService(stateDir, {
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("must not fetch");
      },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-main", quality: "128k", musicInfo: { id: "m1" } },
    });
    expect(response.status).toBe(502);
    expect(fetchCalls).toBe(0);
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "media", requests: 0, bytes: 0, blocked: 1 });
  });

  it("reads audio-info progressive samples with actual byte counts", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript("if (action === 'musicUrl') return 'https://cdn.example.test/sample.mp3?token=secret'; throw new Error('unsupported');"),
    }]);
    const payload = new Uint8Array(200).fill(0x61);
    const calls: any[] = [];
    const { handler, lines } = await makeService(stateDir, {
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      fetchImpl: async (url: string, init: any = {}) => {
        calls.push({ url, headers: init.headers || {} });
        return bytesResponse(payload, 206, {
          "content-type": "audio/mpeg",
          "content-range": "bytes 0-199/1000",
          "content-length": "200",
        });
      },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-main", musicInfo: { id: "m1", title: "secret-song" } },
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.Range).toBe("bytes=0-131071");
    const rawLines = egressLines(lines);
    expect(rawLines).toHaveLength(1);
    assertNoSensitiveLine(rawLines[0]);
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "media", requests: 1, bytes: 200, blocked: 0 });
  });

  it("records every audio-info HLS manifest read once without double counting", async () => {
    const master = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"\nmedia.m3u8\n`;
    const media = `#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:5,\nseg.ts\n#EXT-X-ENDLIST\n`;
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript("if (action === 'musicUrl') return 'https://cdn.example.test/master.m3u8'; throw new Error('unsupported');"),
    }]);
    const calls: string[] = [];
    const { handler, lines } = await makeService(stateDir, {
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      fetchImpl: async (url: string) => {
        calls.push(String(url));
        if (String(url).endsWith("/master.m3u8")) {
          return bytesResponse(master, 200, { "content-type": "application/vnd.apple.mpegurl" });
        }
        if (String(url).endsWith("/media.m3u8")) {
          return bytesResponse(media, 200, { "content-type": "application/vnd.apple.mpegurl" });
        }
        throw new Error("unexpected fetch");
      },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-main", musicInfo: { id: "m1" } },
    });
    expect(response.status).toBe(200);
    expect(response.body?.kind).toBe("hls");
    expect(calls).toHaveLength(2);
    const events = egressEvents(lines);
    expect(events).toHaveLength(2);
    for (const event of events) assertExactEventShape(event);
    expect(events).toEqual([
      expect.objectContaining({ kind: "media", requests: 1, bytes: Buffer.byteLength(master), blocked: 0 }),
      expect.objectContaining({ kind: "media", requests: 1, bytes: Buffer.byteLength(media), blocked: 0 }),
    ]);
  });

  it("marks probeStream bytes null when the response stream fails after partial reading", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript("if (action === 'musicUrl') return 'https://cdn.example.test/stream.mp3'; throw new Error('unsupported');"),
    }]);
    const { handler, lines } = await makeService(stateDir, {
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      fetchImpl: async () => failingStreamResponse([
        new Uint8Array([1, 2, 3]),
        new Uint8Array([4, 5]),
      ]),
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-main", quality: "128k", musicInfo: { id: "m1" } },
    });
    expect(response.status).toBe(502);
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "media", requests: 1, bytes: null, blocked: 0 });
  });

  it("marks probeStream bytes unknown when the body read fails without observable progress", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript("if (action === 'musicUrl') return 'https://cdn.example.test/stream.mp3'; throw new Error('unsupported');"),
    }]);
    const { handler, lines } = await makeService(stateDir, {
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      fetchImpl: async () => arrayBufferFailureResponse({ "content-type": "audio/mpeg" }),
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-main", quality: "128k", musicInfo: { id: "m1" } },
    });
    expect(response.status).toBe(502);
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "media", requests: 1, bytes: null, blocked: 0 });
  });

  it("marks probeStream bytes null when it stops at the byte limit before completion", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript("if (action === 'musicUrl') return 'https://cdn.example.test/stream.mp3'; throw new Error('unsupported');"),
    }]);
    const { handler, lines } = await makeService(stateDir, {
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      verifyBytes: 4,
      fetchImpl: async () => bytesResponse(new Uint8Array(10).fill(1), 206, { "content-type": "audio/mpeg" }),
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-main", quality: "128k", musicInfo: { id: "m1" } },
    });
    expect(response.status).toBe(200);
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "media", requests: 1, bytes: null, blocked: 0 });
  });

  it("marks audio-info redirect observations incomplete with bytes null", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test", "edge.example.test"],
      source: lxScript("if (action === 'musicUrl') return 'https://cdn.example.test/start.mp3'; throw new Error('unsupported');"),
    }]);
    const calls: string[] = [];
    const { handler, lines } = await makeService(stateDir, {
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      fetchImpl: async (url: string) => {
        calls.push(String(url));
        if (String(url).endsWith("/start.mp3")) {
          return new Response("redirect-body", {
            status: 302,
            headers: { location: "https://edge.example.test/final.mp3" },
          });
        }
        if (String(url).endsWith("/final.mp3")) {
          return bytesResponse("audio-data", 200, { "content-type": "audio/mpeg" });
        }
        throw new Error("unexpected fetch");
      },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-main", quality: "128k", musicInfo: { id: "m1" } },
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "media", requests: 2, bytes: null, blocked: 0 });
  });

  it("marks audio-info bytes null when the response stream fails after partial reading", async () => {
    const stateDir = await makeState([{
      id: "lx-main",
      protocol: "lx",
      platform: "kw",
      allowHosts: ["cdn.example.test"],
      source: lxScript("if (action === 'musicUrl') return 'https://cdn.example.test/sample.mp3'; throw new Error('unsupported');"),
    }]);
    const { handler, lines } = await makeService(stateDir, {
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      fetchImpl: async () => failingStreamResponse([
        new Uint8Array([1, 2, 3, 4]),
        new Uint8Array([5, 6, 7, 8, 9, 10]),
      ], { "content-type": "audio/mpeg" }, 200),
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-main", quality: "128k", musicInfo: { id: "m1" } },
    });
    expect(response.status).toBe(502);
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "media", requests: 1, bytes: null, blocked: 0 });
  });
});

describe("host proxy egress observation", () => {
  it("classifies LX host proxy control/media/unknown responses and counts bytes once", async () => {
    const lines: string[] = [];
    const script = lxScript(`
  if (action !== 'search') throw new Error('unsupported');
  const call = (url) => new Promise((resolve, reject) => {
    request(url, { method: 'GET', headers: { 'X-Secret': 'header-secret' } }, (err, response) => err ? reject(err) : resolve(response));
  });
  await call('https://api.example.test/control');
  await call('https://cdn.example.test/audio.mp3?token=secret');
  await call('https://files.example.test/blob');
  return { data: [], isEnd: true };
`);
    const fetchImpl = async (url: string) => {
      if (String(url).includes("api.example.test/control")) return jsonResponse({ ok: true });
      if (String(url).includes("cdn.example.test/audio.mp3")) {
        return bytesResponse("audio-bytes", 200, { "content-type": "audio/mpeg" });
      }
      if (String(url).includes("files.example.test/blob")) {
        return bytesResponse("blob", 200, { "content-type": "application/octet-stream" });
      }
      throw new Error("unexpected fetch");
    };
    const host = await createLxHost({
      script,
      allowHosts: ["api.example.test", "cdn.example.test", "files.example.test"],
      fetchImpl,
      dnsLookup: PUBLIC_DNS,
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      egressWrite: (line: string) => lines.push(line),
    });
    try {
      const result = await host.call("search", { source: "kw", info: { keyword: "secret-query" } });
      expect(result).toBeTruthy();
    } finally {
      host.dispose();
    }
    const rawLines = egressLines(lines);
    expect(rawLines).toHaveLength(3);
    for (const line of rawLines) assertNoSensitiveLine(line);
    const events = egressEvents(lines);
    expect(events.map((event) => event.kind)).toEqual(["control", "media", "unknown"]);
    for (const event of events) {
      assertExactEventShape(event);
      expect(event.requests).toBe(1);
      expect(event.blocked).toBe(0);
    }
    expect(events[0].bytes).toBe(Buffer.byteLength(JSON.stringify({ ok: true })));
    expect(events[1].bytes).toBe(Buffer.byteLength("audio-bytes"));
    expect(events[2].bytes).toBe(Buffer.byteLength("blob"));
  });

  it("keeps ambiguous LX text responses as unknown while recognizing a safe HLS header", async () => {
    const lines: string[] = [];
    const script = lxScript(`
  if (action !== 'search') throw new Error('unsupported');
  const call = (url) => new Promise((resolve, reject) => {
    request(url, { method: 'GET' }, (err, response) => err ? reject(err) : resolve(response));
  });
  await call('https://api.example.test/plain');
  await call('https://cdn.example.test/opaque');
  await call('https://api.example.test/html');
  return { data: [], isEnd: true };
`);
    const plainBody = '{"looks":"like-json"}';
    const hlsBody = "#EXTM3U\n#EXT-X-ENDLIST\n";
    const htmlBody = "<html>not-control</html>";
    const fetchImpl = async (url: string) => {
      if (String(url).endsWith("/plain")) {
        return bytesResponse(plainBody, 200, { "content-type": "text/plain; charset=utf-8" });
      }
      if (String(url).endsWith("/opaque")) {
        return bytesResponse(hlsBody, 200, { "content-type": "text/plain" });
      }
      if (String(url).endsWith("/html")) {
        return bytesResponse(htmlBody, 200, { "content-type": "text/html" });
      }
      throw new Error("unexpected fetch");
    };
    const host = await createLxHost({
      script,
      allowHosts: ["api.example.test", "cdn.example.test"],
      fetchImpl,
      dnsLookup: PUBLIC_DNS,
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      egressWrite: (line: string) => lines.push(line),
    });
    try {
      await host.call("search", { source: "kw", info: {} });
    } finally {
      host.dispose();
    }
    const events = egressEvents(lines);
    expect(events).toHaveLength(3);
    for (const event of events) assertExactEventShape(event);
    expect(events.map((event) => event.kind)).toEqual(["unknown", "media", "unknown"]);
    expect(events.map((event) => event.bytes)).toEqual([
      Buffer.byteLength(plainBody),
      Buffer.byteLength(hlsBody),
      Buffer.byteLength(htmlBody),
    ]);
  });

  it("marks an LX host redirect chain incomplete with bytes null and both requests", async () => {
    const lines: string[] = [];
    const script = lxScript(`
  if (action !== 'search') throw new Error('unsupported');
  await new Promise((resolve, reject) => {
    request('https://api.example.test/redirect', { method: 'GET' }, (err) => err ? reject(err) : resolve());
  });
  return { data: [], isEnd: true };
`);
    const fetchImpl = async (url: string) => {
      if (String(url).endsWith("/redirect")) {
        return new Response("ignored", { status: 302, headers: { location: "https://api.example.test/v2/search" } });
      }
      if (String(url).endsWith("/v2/search")) return jsonResponse({ ok: true });
      throw new Error("unexpected fetch");
    };
    const host = await createLxHost({
      script,
      allowHosts: ["api.example.test"],
      fetchImpl,
      dnsLookup: PUBLIC_DNS,
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      egressWrite: (line: string) => lines.push(line),
    });
    try {
      await host.call("search", { source: "kw", info: {} });
    } finally {
      host.dispose();
    }
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({
      kind: "control",
      requests: 2,
      bytes: null,
      blocked: 0,
    });
  });

  it("records a blocked LX host media request before egress", async () => {
    const lines: string[] = [];
    let fetchCalls = 0;
    const script = lxScript(`
  if (action !== 'search') throw new Error('unsupported');
  await new Promise((resolve, reject) => {
    request('https://blocked.example.test/secret.mp3?token=secret', { method: 'GET' }, (err) => err ? reject(err) : resolve());
  });
  return { data: [], isEnd: true };
`);
    const host = await createLxHost({
      script,
      allowHosts: ["api.example.test"],
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("must not fetch");
      },
      dnsLookup: PUBLIC_DNS,
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      egressWrite: (line: string) => lines.push(line),
    });
    try {
      await expect(host.call("search", { source: "kw", info: {} })).rejects.toBeTruthy();
    } finally {
      host.dispose();
    }
    expect(fetchCalls).toBe(0);
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "media", requests: 0, bytes: 0, blocked: 1 });
    assertNoSensitiveLine(egressLines(lines)[0]);
  });

  it("marks LX host bytes null when the response stream fails after partial reading", async () => {
    const lines: string[] = [];
    const script = lxScript(`
  if (action !== 'search') throw new Error('unsupported');
  await new Promise((resolve, reject) => {
    request('https://api.example.test/search', { method: 'GET' }, (err) => err ? reject(err) : resolve());
  });
  return { data: [], isEnd: true };
`);
    const host = await createLxHost({
      script,
      allowHosts: ["api.example.test"],
      fetchImpl: async () => failingStreamResponse([
        new Uint8Array([1, 2, 3]),
        new Uint8Array([4, 5, 6, 7]),
      ], { "content-type": "application/json" }, 200),
      dnsLookup: PUBLIC_DNS,
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      egressWrite: (line: string) => lines.push(line),
    });
    try {
      await expect(host.call("search", { source: "kw", info: {} })).rejects.toBeTruthy();
    } finally {
      host.dispose();
    }
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "control", requests: 1, bytes: null, blocked: 0 });
  });

  it("marks LX host bytes null when the response size limit trips", async () => {
    const lines: string[] = [];
    const script = lxScript(`
  if (action !== 'search') throw new Error('unsupported');
  await new Promise((resolve, reject) => {
    request('https://api.example.test/search', { method: 'GET' }, (err) => err ? reject(err) : resolve());
  });
  return { data: [], isEnd: true };
`);
    const host = await createLxHost({
      script,
      allowHosts: ["api.example.test"],
      limits: { maxResponseBytes: 8, initTimeoutMs: 1_000, callTimeoutMs: 1_000, requestTimeoutMs: 500 },
      fetchImpl: async () => failingStreamResponse([
        new Uint8Array([1, 2, 3, 4, 5]),
        new Uint8Array([6, 7, 8, 9, 10, 11]),
      ], { "content-type": "application/json" }, 200),
      dnsLookup: PUBLIC_DNS,
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      egressWrite: (line: string) => lines.push(line),
    });
    try {
      await expect(host.call("search", { source: "kw", info: {} })).rejects.toBeTruthy();
    } finally {
      host.dispose();
    }
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "control", requests: 1, bytes: null, blocked: 0 });
  });

  it("marks LX host bytes unknown when streaming fails without observable progress", async () => {
    const lines: string[] = [];
    const script = lxScript(`
  if (action !== 'search') throw new Error('unsupported');
  await new Promise((resolve, reject) => {
    request('https://api.example.test/search', { method: 'GET' }, (err) => err ? reject(err) : resolve());
  });
  return { data: [], isEnd: true };
`);
    const host = await createLxHost({
      script,
      allowHosts: ["api.example.test"],
      fetchImpl: async () => immediateReadFailureResponse(),
      dnsLookup: PUBLIC_DNS,
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      egressWrite: (line: string) => lines.push(line),
    });
    try {
      await expect(host.call("search", { source: "kw", info: {} })).rejects.toBeTruthy();
    } finally {
      host.dispose();
    }
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "control", requests: 1, bytes: null, blocked: 0 });
  });

  it("marks MusicFree host bytes null when the response stream fails after partial reading", async () => {
    const lines: string[] = [];
    const script = `
const axios = require("axios");
module.exports = {
  platform: "demo",
  supportedSearchType: ["music"],
  async search(keyword) {
    const response = await axios.get("https://api.example.test/search", { params: { keyword: keyword } });
    return response.data;
  }
};
`;
    const host = await createMusicFreeHost({
      script,
      filename: "demo.js",
      allowHosts: ["api.example.test"],
      fetchImpl: async () => failingStreamResponse([
        new Uint8Array([1, 2, 3, 4]),
        new Uint8Array([5, 6, 7, 8, 9]),
      ], { "content-type": "application/json" }, 200),
      dnsLookup: PUBLIC_DNS,
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      egressWrite: (line: string) => lines.push(line),
    });
    try {
      await expect(host.call("search", ["secret", 1, "music"])).rejects.toBeTruthy();
    } finally {
      host.dispose();
    }
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "control", requests: 1, bytes: null, blocked: 0 });
  });

  it("marks MusicFree host bytes null when the response size limit trips", async () => {
    const lines: string[] = [];
    const script = `
const axios = require("axios");
module.exports = {
  platform: "demo",
  supportedSearchType: ["music"],
  async search(keyword) {
    const response = await axios.get("https://api.example.test/search", { params: { keyword: keyword } });
    return response.data;
  }
};
`;
    const host = await createMusicFreeHost({
      script,
      filename: "demo.js",
      allowHosts: ["api.example.test"],
      limits: { maxResponseBytes: 8, initTimeoutMs: 1_000, callTimeoutMs: 1_000, requestTimeoutMs: 500 },
      fetchImpl: async () => failingStreamResponse([
        new Uint8Array([1, 2, 3, 4, 5]),
        new Uint8Array([6, 7, 8, 9, 10, 11]),
      ], { "content-type": "application/json" }, 200),
      dnsLookup: PUBLIC_DNS,
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      egressWrite: (line: string) => lines.push(line),
    });
    try {
      await expect(host.call("search", ["secret", 1, "music"])).rejects.toBeTruthy();
    } finally {
      host.dispose();
    }
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "control", requests: 1, bytes: null, blocked: 0 });
  });

  it("marks MusicFree host bytes unknown when arrayBuffer fails", async () => {
    const lines: string[] = [];
    const script = `
const axios = require("axios");
module.exports = {
  platform: "demo",
  supportedSearchType: ["music"],
  async search(keyword) {
    const response = await axios.get("https://api.example.test/search", { params: { keyword: keyword } });
    return response.data;
  }
};
`;
    const host = await createMusicFreeHost({
      script,
      filename: "demo.js",
      allowHosts: ["api.example.test"],
      fetchImpl: async () => arrayBufferFailureResponse(),
      dnsLookup: PUBLIC_DNS,
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      egressWrite: (line: string) => lines.push(line),
    });
    try {
      await expect(host.call("search", ["secret", 1, "music"])).rejects.toBeTruthy();
    } finally {
      host.dispose();
    }
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "control", requests: 1, bytes: null, blocked: 0 });
  });

  it("keeps ambiguous MusicFree text responses unknown and recognizes a safe HLS header", async () => {
    const lines: string[] = [];
    const script = `
const axios = require("axios");
module.exports = {
  platform: "demo",
  supportedSearchType: ["music"],
  async search(keyword) {
    const plain = await axios.get("https://api.example.test/plain");
    const hls = await axios.get("https://cdn.example.test/opaque");
    return { plain: plain.data, hls: hls.data };
  }
};
`;
    const plainBody = "plain text that must stay unknown";
    const hlsBody = "#EXTM3U\n#EXT-X-ENDLIST\n";
    const host = await createMusicFreeHost({
      script,
      filename: "demo.js",
      allowHosts: ["api.example.test", "cdn.example.test"],
      fetchImpl: async (url: string) => {
        if (String(url).endsWith("/plain")) {
          return bytesResponse(plainBody, 200, { "content-type": "text/plain" });
        }
        if (String(url).endsWith("/opaque")) {
          return bytesResponse(hlsBody, 200, { "content-type": "text/plain" });
        }
        throw new Error("unexpected fetch");
      },
      dnsLookup: PUBLIC_DNS,
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      egressWrite: (line: string) => lines.push(line),
    });
    try {
      const result = await host.call("search", ["secret", 1, "music"]);
      expect(result).toBeTruthy();
    } finally {
      host.dispose();
    }
    const events = egressEvents(lines);
    expect(events).toHaveLength(2);
    for (const event of events) assertExactEventShape(event);
    expect(events.map((event) => event.kind)).toEqual(["unknown", "media"]);
    expect(events.map((event) => event.bytes)).toEqual([
      Buffer.byteLength(plainBody),
      Buffer.byteLength(hlsBody),
    ]);
  });

  it("marks a MusicFree redirect chain incomplete with bytes null", async () => {
    const lines: string[] = [];
    const script = `
const axios = require("axios");
module.exports = {
  platform: "demo",
  supportedSearchType: ["music"],
  async search(keyword) {
    const response = await axios.get("https://api.example.test/redirect");
    return response.data;
  }
};
`;
    const host = await createMusicFreeHost({
      script,
      filename: "demo.js",
      allowHosts: ["api.example.test"],
      fetchImpl: async (url: string) => {
        if (String(url).endsWith("/redirect")) {
          return new Response("ignored", {
            status: 302,
            headers: { location: "https://api.example.test/v2/search" },
          });
        }
        if (String(url).endsWith("/v2/search")) return jsonResponse({ ok: true });
        throw new Error("unexpected fetch");
      },
      dnsLookup: PUBLIC_DNS,
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      egressWrite: (line: string) => lines.push(line),
    });
    try {
      const result = await host.call("search", ["secret", 1, "music"]);
      expect(result).toBeTruthy();
    } finally {
      host.dispose();
    }
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({ kind: "control", requests: 2, bytes: null, blocked: 0 });
  });

  it("covers MusicFree axios host proxy without duplicate events", async () => {
    const lines: string[] = [];
    const script = `
const axios = require("axios");
module.exports = {
  platform: "demo",
  supportedSearchType: ["music"],
  async search(keyword) {
    const response = await axios.get("https://api.example.test/search", { params: { keyword: keyword } });
    return response.data;
  }
};
`;
    const payload = { data: [{ id: "m1", title: "secret-song" }], isEnd: true };
    const host = await createMusicFreeHost({
      script,
      filename: "demo.js",
      allowHosts: ["api.example.test"],
      fetchImpl: async () => jsonResponse(payload),
      dnsLookup: PUBLIC_DNS,
      env: { MYTV_EGRESS_WINDOW: WINDOW },
      egressWrite: (line: string) => lines.push(line),
    });
    try {
      const result = await host.call("search", ["secret-query", 1, "music"]);
      expect(result.data).toHaveLength(1);
    } finally {
      host.dispose();
    }
    const rawLines = egressLines(lines);
    expect(rawLines).toHaveLength(1);
    assertNoSensitiveLine(rawLines[0]);
    const events = egressEvents(lines);
    expect(events).toHaveLength(1);
    assertExactEventShape(events[0]);
    expect(events[0]).toMatchObject({
      kind: "control",
      requests: 1,
      bytes: Buffer.byteLength(JSON.stringify(payload)),
      blocked: 0,
    });
  });

  it("uses process.env MYTV_EGRESS_WINDOW when no env override is supplied", async () => {
    const previous = process.env.MYTV_EGRESS_WINDOW;
    process.env.MYTV_EGRESS_WINDOW = WINDOW;
    try {
      const stateDir = await makeState([{
        id: "lx-main",
        protocol: "lx",
        platform: "kw",
        allowHosts: ["cdn.example.test"],
        source: lxScript("if (action === 'musicUrl') return 'https://cdn.example.test/stream.mp3'; throw new Error('unsupported');"),
      }]);
      const lines: string[] = [];
      const logger = {
        info: (line: string) => lines.push(line),
        warn: (line: string) => lines.push(line),
        error: (line: string) => lines.push(line),
        log: (line: string) => lines.push(line),
      };
      const service = await createResolverService({
        stateDir,
        fetchImpl: async () => bytesResponse("abc", 206, { "content-type": "audio/mpeg" }),
        dnsLookup: PUBLIC_DNS,
        logger,
        hostLimits: { initTimeoutMs: 1_000, callTimeoutMs: 1_000, requestTimeoutMs: 500 },
        verifyTimeoutMs: 300,
      });
      try {
        const handler = createRequestHandler(service, { token: TOKEN, logger });
        const response = await runRequest(handler, {
          method: "POST",
          url: "/resolve",
          headers: auth(),
          body: { protocol: "lx", platform: "kw", scriptId: "lx-main", musicInfo: { id: "m1" } },
        });
        expect(response.status).toBe(200);
        const events = egressEvents(lines);
        expect(events).toHaveLength(1);
        assertExactEventShape(events[0]);
        expect(events[0]).toMatchObject({ kind: "media", requests: 1, bytes: 3, blocked: 0 });
      } finally {
        service.close();
      }
    } finally {
      if (previous === undefined) delete process.env.MYTV_EGRESS_WINDOW;
      else process.env.MYTV_EGRESS_WINDOW = previous;
    }
  });
});
