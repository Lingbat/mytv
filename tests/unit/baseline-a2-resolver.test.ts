/**
 * A2 ECS 媒体出站基线（L0 现状反例测试）。
 *
 * 目的：把 0.17.0-A2 测量到的 Resolver 当前出站行为固定下来，供 strict-direct
 * 迁移对照。这些用例描述的是**现状**（L0 基线），不代表满足 strict-direct；
 * strict-direct 迁移后，标注 cloud-probe 的用例应改为断言云端拒绝探测。
 * 详见 docs/architecture/baseline/A2-ecs-media-egress.md（矩阵 E01–E09）。
 *
 * 全部使用注入 fetchImpl / 本地内存记录，不访问真实网络。
 */
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const { createResolverService, createRequestHandler }: any = await import(
  pathToFileURL(resolve("services/lx-resolver/server.mjs")).href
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

function lxScript(handlerBody: string) {
  return `/*!
 * @name 合成 LX 音源
 * @description unit-test
 * @version v1.0.0
 * @author unit-test
 */
const { EVENT_NAMES, request, on, send } = globalThis.lx;
on(EVENT_NAMES.request, async ({ source, action, info }) => {
${handlerBody}
});
send(EVENT_NAMES.inited, { status: true, openDevTools: false, sources: ` + `{
    kw: { name: '示例', type: 'music', actions: ['musicUrl', 'search', 'lyric'], qualitys: ['128k', '320k'], defaultQuality: '128k' }
  }` + ` });
`;
}

function musicFreeScript(handlerBody: string, platform = "demo") {
  return `
module.exports = {
  platform: "${platform}",
  supportedSearchType: ["music"],
${handlerBody}
};
`;
}

async function makeState(entries: Array<any>) {
  const dir = await mkdtemp(resolve(tmpdir(), "mytv-baseline-a2-"));
  tempDirs.push(dir);
  await mkdir(resolve(dir, "scripts"), { recursive: true });
  const registry = { version: 1, scripts: [] as any[] };
  for (const entry of entries) {
    const file = entry.file || `${entry.id}.js`;
    const source = String(entry.source || "");
    await writeFile(resolve(dir, "scripts", file), source, "utf8");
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

type RecordedRequest = { url: string; method: string; headers: Record<string, string> };

const PUBLIC_DNS = () => [{ address: "93.184.216.34", family: 4 }];

describe("L0 baseline A2 resolver", () => {
  // 对应矩阵 E01（server.mjs:2510 verify 默认 true → server.mjs:561 probeStream，
  // server.mjs:588 发送 Range: bytes=0-4095）。
  it("resolve default verify issues media probe GET with Range (cloud-probe)", async () => {
    const requests: RecordedRequest[] = [];
    const script = lxScript(`
      return 'https://cdn.example.com/sample.mp3';
    `);
    const stateDir = await makeState([{
      id: "lx-demo", name: "LX 示例", version: "1.0.0", protocol: "lx", platform: "kw",
      allowHosts: ["cdn.example.com"], source: script,
    }]);
    const { handler } = await makeService(stateDir, {
      dnsLookup: PUBLIC_DNS,
      fetchImpl: async (input: string | URL, init: any = {}) => {
        requests.push({ url: String(input), method: init.method || "GET", headers: init.headers || {} });
        return audioResponse();
      },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-demo", musicInfo: { songmid: "demo-1" } },
    });
    expect(response.status).toBe(200);
    expect(response.body?.ok).toBe(true);
    // L0 现状：默认 verify=true 时，云端对直链执行一次 Range 采样 GET。
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe("GET");
    expect(requests[0].url).toBe("https://cdn.example.com/sample.mp3");
    expect(requests[0].headers.Range).toBe("bytes=0-4095");
  });

  // 对应矩阵 E02（server.mjs:2510、2515 verify=false 不进入 probeStream）。
  it("resolve verify=false does not probe media", async () => {
    const script = lxScript(`
      return 'https://cdn.example.com/sample.mp3';
    `);
    const stateDir = await makeState([{
      id: "lx-demo", name: "LX 示例", version: "1.0.0", protocol: "lx", platform: "kw",
      allowHosts: ["cdn.example.com"], source: script,
    }]);
    const { handler } = await makeService(stateDir, {
      dnsLookup: PUBLIC_DNS,
      fetchImpl: async () => {
        throw new Error("L0 baseline: verify=false must not issue any probe request");
      },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/resolve",
      headers: auth(),
      body: { protocol: "lx", platform: "kw", scriptId: "lx-demo", verify: false, musicInfo: { songmid: "demo-1" } },
    });
    expect(response.status).toBe(200);
    expect(response.body?.ok).toBe(true);
  });

  // 对应矩阵 E03 渐进式分支（server.mjs:2570 audio-info → server.mjs:882
  // probeAudioSource → server.mjs:888 Range: bytes=0-131071）。
  it("audio-info progressive issues 128KiB sample GET with Range (cloud-probe)", async () => {
    const requests: RecordedRequest[] = [];
    const source = musicFreeScript(`
  async getMediaSource(info, quality) {
    return { url: "https://cdn.example.com/sample.mp3", kind: "progressive" };
  },
`);
    const stateDir = await makeState([{
      id: "mf-demo", name: "MusicFree 示例", version: "1.0.0", protocol: "musicfree", platform: "demo",
      allowHosts: ["cdn.example.com"], source,
    }]);
    const { handler } = await makeService(stateDir, {
      dnsLookup: PUBLIC_DNS,
      fetchImpl: async (input: string | URL, init: any = {}) => {
        requests.push({ url: String(input), method: init.method || "GET", headers: init.headers || {} });
        return audioResponse(206, "ID3".repeat(64));
      },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "musicfree", platform: "demo", scriptId: "mf-demo", musicInfo: { id: "mf-1" } },
    });
    expect(response.status).toBe(200);
    expect(response.body?.ok).toBe(true);
    // L0 现状：audio-info 先无校验解析（getMediaSource 不出网），随后对直链
    // 发送一次 128 KiB 样本 GET。
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe("GET");
    expect(requests[0].headers.Range).toBe("bytes=0-131071");
    expect(requests[0].headers["Accept-Encoding"]).toBe("identity");
  });

  // 对应矩阵 E03 HLS 分支（server.mjs:820 fetchHlsManifest / server.mjs:898）。
  it("audio-info hls issues manifest GETs without media-byte relay (cloud-probe)", async () => {
    const requests: RecordedRequest[] = [];
    const source = musicFreeScript(`
  async getMediaSource(info, quality) {
    return { url: "https://cdn.example.com/audio.m3u8", kind: "hls" };
  },
`);
    const stateDir = await makeState([{
      id: "mf-demo", name: "MusicFree 示例", version: "1.0.0", protocol: "musicfree", platform: "demo",
      allowHosts: ["cdn.example.com"], source,
    }]);
    const playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg-1.ts\n#EXT-X-ENDLIST\n";
    const { handler } = await makeService(stateDir, {
      dnsLookup: PUBLIC_DNS,
      fetchImpl: async (input: string | URL, init: any = {}) => {
        requests.push({ url: String(input), method: init.method || "GET", headers: init.headers || {} });
        return new Response(playlist, {
          status: 200,
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      },
    });
    const response = await runRequest(handler, {
      method: "POST",
      url: "/audio-info",
      headers: auth(),
      body: { protocol: "musicfree", platform: "demo", scriptId: "mf-demo", musicInfo: { id: "mf-1" } },
    });
    expect(response.status).toBe(200);
    expect(response.body?.ok).toBe(true);
    expect(response.body?.kind).toBe("hls");
    // L0 现状：HLS 分支读取媒体清单（≤256 KiB），但不中继清单或分片字节。
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe("GET");
    expect(requests[0].headers.Range).toBeUndefined();
    expect(requests[0].headers["Accept-Encoding"]).toBe("identity");
  });

  // 对应矩阵 E05（search/lyric 走沙箱元数据请求；server.mjs:2647、2928）。
  it("search and lyric issue metadata-only sandbox requests without Range (metadata-ok)", async () => {
    const requests: RecordedRequest[] = [];
    const source = musicFreeScript(`
  supportedSearchType: ["music"],
  async search(keyword, page, type) {
    const { data } = await axios.get("https://catalog.example.com/search", { params: { keyword, page, type } });
    return data;
  },
  async getLyric(musicInfo) {
    const { data } = await axios.get("https://catalog.example.com/lyric", { params: { id: musicInfo.id } });
    return data;
  },
`);
    const stateDir = await makeState([{
      id: "mf-demo", name: "MusicFree 示例", version: "1.0.0", protocol: "musicfree", platform: "demo",
      allowHosts: ["catalog.example.com"], source,
    }]);
    const { handler } = await makeService(stateDir, {
      fetchImpl: async (input: string | URL, init: any = {}) => {
        requests.push({ url: String(input), method: init.method || "GET", headers: init.headers || {} });
        const url = new URL(String(input));
        if (url.pathname === "/search") {
          return jsonResponse({ data: { list: [{ id: "m-1", title: "示例" }] }, isEnd: true });
        }
        if (url.pathname === "/lyric") {
          return jsonResponse({ lyric: "[00:00.00]fixture" });
        }
        throw new Error("unexpected test request");
      },
    });
    const searchResponse = await runRequest(handler, {
      method: "POST",
      url: "/search",
      headers: auth(),
      body: { protocol: "musicfree", platform: "demo", keyword: "晴天", page: 1, type: "music" },
    });
    expect(searchResponse.status).toBe(200);
    expect(searchResponse.body?.ok).toBe(true);
    expect(searchResponse.body?.items?.length).toBeGreaterThan(0);

    const lyricResponse = await runRequest(handler, {
      method: "POST",
      url: "/lyric",
      headers: auth(),
      body: { protocol: "musicfree", platform: "demo", musicInfo: { id: "m-1" } },
    });
    expect(lyricResponse.status).toBe(200);
    expect(lyricResponse.body?.ok).toBe(true);

    // L0 现状：目录/歌词均为沙箱元数据请求，无媒体采样头。
    expect(requests.length).toBe(2);
    for (const request of requests) {
      expect(request.method).toBe("GET");
      expect(request.headers.Range).toBeUndefined();
      expect(new URL(request.url).hostname).toBe("catalog.example.com");
    }
  });
});
