import { createCipheriv, createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const {
  createLxHost,
  parseLxScriptMeta,
  isHostAllowed,
  isPrivateHostname,
  LX_HOST_VERSION,
}: any = await import(pathToFileURL(resolve("services/lx-resolver/lx-host.mjs")).href);

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sourceScript(handlerBody: string, sources = `{
    kw: { name: '酷我', type: 'music', actions: ['musicUrl', 'search'], qualitys: ['128k', '320k'], defaultQuality: '128k' },
    tx: { name: 'QQ', type: 'music', actions: ['musicUrl'], qualitys: ['320k'] },
    qs: { name: '汽水', type: 'music', actions: ['musicUrl', 'search', 'lyric'], qualitys: ['128k'], defaultQuality: '128k' },
  }`) {
  return `/*!
 * @name 测试音源
 * @description 合成协议用例
 * @version v1.2.3
 * @author unit-test
 * @homepage https://example.test/
 */
const { EVENT_NAMES, request, on, send, utils, env, version } = globalThis.lx;
on(EVENT_NAMES.request, async ({ source, action, info }) => {
${handlerBody}
});
send(EVENT_NAMES.inited, { status: true, openDevTools: false, sources: ${sources} });
`;
}

describe("LX host sandbox", () => {
  it("parses LX header metadata and computes a stable sha256", () => {
    const script = sourceScript(`return 'https://cdn.example.test/a.mp3';`);
    const meta = parseLxScriptMeta(script, "unit.js");
    expect(meta.name).toBe("测试音源");
    expect(meta.description).toBe("合成协议用例");
    expect(meta.version).toBe("v1.2.3");
    expect(meta.author).toBe("unit-test");
    expect(meta.homepage).toBe("https://example.test/");
    expect(meta.filename).toBe("unit.js");
    expect(meta.sha256).toBe(createHash("sha256").update(script).digest("hex"));
    expect(meta.bytes).toBe(Buffer.byteLength(script, "utf8"));
  });

  it("loads a source in QuickJS and resolves musicUrl through the callback request bridge", async () => {
    const script = sourceScript(`
  if (action === 'musicUrl') {
    const resp = await new Promise((resolve, reject) => {
      request('https://api.example.test/url?id=' + encodeURIComponent(info.musicInfo.songmid) + '&q=' + info.type, { method: 'GET', timeout: 5000 }, (err, resp) => err ? reject(err) : resolve(resp));
    });
    if (resp.statusCode !== 200 || !resp.body || !resp.body.url) throw new Error('bad upstream');
    return resp.body.url;
  }
  if (action === 'search') {
    return [{ name: info.keyword, singer: 's', meta: { picture: 'https://img.example.test/a.jpg' } }, { name: 'b' }];
  }
  throw new Error('unsupported action');
`);
    const calls: string[] = [];
    const host = await createLxHost({
      script,
      filename: "unit.js",
      allowHosts: ["api.example.test"],
      fetchImpl: async (url: string) => {
        calls.push(url);
        return jsonResponse({ url: "https://cdn.example.test/a.mp3" });
      },
    });
    try {
      expect(LX_HOST_VERSION).toBe("2.0.0");
      expect(host.meta.name).toBe("测试音源");
      expect(host.sources.kw.actions).toEqual(["musicUrl", "search"]);
      expect(host.sources.kw.qualitys).toEqual(["128k", "320k"]);
      expect(host.sources.tx.actions).toEqual(["musicUrl"]);
      expect(host.sources.qs.actions).toEqual(["musicUrl", "search", "lyric"]);
      expect(host.sources.mg).toBeUndefined();

      const url = await host.call("musicUrl", {
        source: "kw",
        info: { type: "320k", musicInfo: { songmid: "MUSIC_1" } },
      });
      expect(url).toBe("https://cdn.example.test/a.mp3");
      expect(calls).toEqual(["https://api.example.test/url?id=MUSIC_1&q=320k"]);
      expect(host.requestLog[0]).toMatchObject({ host: "api.example.test", path: "/url", method: "GET", status: 200 });

      const results = await host.call("search", { source: "kw", info: { keyword: "晴天" } });
      expect(results).toHaveLength(2);
      expect(results[0]).toEqual({ name: "晴天", singer: "s", meta: { picture: "https://img.example.test/a.jpg" } });
    } finally {
      host.dispose();
    }
  });

  it("blocks hosts outside the allowlist, private addresses and non-http schemes", async () => {
    expect(isPrivateHostname("127.0.0.1")).toBe(true);
    expect(isPrivateHostname("10.1.2.3")).toBe(true);
    expect(isPrivateHostname("192.168.1.8")).toBe(true);
    expect(isPrivateHostname("169.254.169.254")).toBe(true);
    expect(isPrivateHostname("::1")).toBe(true);
    expect(isPrivateHostname("api.example.test")).toBe(false);
    expect(isHostAllowed("api.example.test", ["*.example.test"])).toBe(true);
    expect(isHostAllowed("api.example.test", ["other.test"])).toBe(false);
    expect(isHostAllowed("127.0.0.1", ["127.0.0.1"])).toBe(false);

    let fetched = 0;
    const makeHost = (url: string) => createLxHost({
      script: sourceScript(`
  const resp = await new Promise((resolve, reject) => {
    request(${JSON.stringify(url)}, { method: 'GET' }, (err, resp) => err ? reject(err) : resolve(resp));
  });
  return resp.body.url;
`),
      allowHosts: ["api.example.test"],
      fetchImpl: async () => {
        fetched += 1;
        return jsonResponse({ url: "https://cdn.example.test/a.mp3" });
      },
    });

    const blocked = await makeHost("https://evil.example.test/url");
    try {
      await expect(blocked.call("musicUrl", { source: "kw", info: { type: "128k", musicInfo: {} } }))
        .rejects.toMatchObject({ code: "guest_error" });
      expect(blocked.logs.concat([{ text: "" }]).length).toBeGreaterThan(0);
    } finally {
      blocked.dispose();
    }

    const scheme = await makeHost("file:///etc/passwd");
    try {
      await expect(scheme.call("musicUrl", { source: "kw", info: { type: "128k", musicInfo: {} } }))
        .rejects.toMatchObject({ code: "guest_error" });
    } finally {
      scheme.dispose();
    }
    expect(fetched).toBe(0);
  });

  it("rejects invalid musicUrl responses and unsupported source/action errors", async () => {
    const host = await createLxHost({
      script: sourceScript(`
  if (action === 'musicUrl' && info.musicInfo.mode === 'ftp') return 'ftp://cdn.example.test/a.mp3';
  if (action === 'musicUrl' && info.musicInfo.mode === 'long') return 'https://cdn.example.test/' + 'a'.repeat(2100) + '.mp3';
  if (action === 'musicUrl' && info.musicInfo.mode === 'throw') throw new Error('上游拒绝');
  return 'https://cdn.example.test/ok.mp3';
`),
      fetchImpl: async () => jsonResponse({}),
    });
    try {
      await expect(host.call("musicUrl", { source: "kw", info: { type: "128k", musicInfo: { mode: "ftp" } } }))
        .rejects.toMatchObject({ code: "invalid_url" });
      await expect(host.call("musicUrl", { source: "kw", info: { type: "128k", musicInfo: { mode: "long" } } }))
        .rejects.toMatchObject({ code: "invalid_url" });
      await expect(host.call("musicUrl", { source: "kw", info: { type: "128k", musicInfo: { mode: "throw" } } }))
        .rejects.toMatchObject({ code: "guest_error", message: "上游拒绝" });
      expect(await host.call("musicUrl", { source: "kw", info: { type: "128k", musicInfo: {} } }))
        .toBe("https://cdn.example.test/ok.mp3");
    } finally {
      host.dispose();
    }
  });

  it("surfaces script load failures and init timeouts and cleans up", async () => {
    await expect(createLxHost({
      script: "throw new Error('boom at load');",
      fetchImpl: async () => jsonResponse({}),
    })).rejects.toMatchObject({ code: "script_error" });

    const timeoutHost = await createLxHost({
      script: "const { send } = globalThis.lx; setTimeout(() => send('inited', { status: true, sources: {} }), 5000);",
      limits: { initTimeoutMs: 120 },
      fetchImpl: async () => jsonResponse({}),
    }).catch((error: any) => error);
    expect(timeoutHost).toMatchObject({ code: "init_timeout" });
  });

  it("implements lx.utils crypto/buffer/zlib helpers compatibly", async () => {
    const script = sourceScript(`
  if (action !== 'search') return '';
  const md5 = utils.crypto.md5('abc');
  const key = 'e82ckenh8dichen8';
  const encrypted = utils.crypto.aesEncrypt('hello', 'aes-128-ecb', key, '');
  const hex = utils.buffer.bufToString(encrypted, 'hex').toUpperCase();
  const b64 = utils.buffer.bufToString(utils.buffer.from('hello', 'utf-8'), 'base64');
  const decoded = utils.buffer.bufToString(utils.buffer.from(b64, 'base64'), 'utf-8');
  const random = utils.crypto.randomBytes(8).toString('hex');
  const deflated = await utils.zlib.deflate('hello zlib');
  const inflated = utils.buffer.bufToString(await utils.zlib.inflate(deflated), 'utf-8');
  return JSON.stringify({ md5, hex, b64, decoded, random, inflated });
`);
    const host = await createLxHost({ script, fetchImpl: async () => jsonResponse({}) });
    try {
      const result = JSON.parse(await host.call("search", { source: "kw", info: { keyword: "utils" } }));
      const cipher = createCipheriv("aes-128-ecb", Buffer.from("e82ckenh8dichen8"), null);
      const expectedHex = Buffer.concat([cipher.update("hello"), cipher.final()]).toString("hex").toUpperCase();
      expect(result.md5).toBe("900150983cd24fb0d6963f7d28e17f72");
      expect(result.hex).toBe(expectedHex);
      expect(result.b64).toBe("aGVsbG8=");
      expect(result.decoded).toBe("hello");
      expect(result.random).toMatch(/^[0-9a-f]{16}$/);
      expect(result.inflated).toBe("hello zlib");
    } finally {
      host.dispose();
    }
  });

  it("supports guest timers and rejects calls after dispose", async () => {
    const host = await createLxHost({
      script: sourceScript(`
  return await new Promise((resolve) => setTimeout(() => resolve('https://cdn.example.test/timer.mp3'), 15));
`),
      fetchImpl: async () => jsonResponse({}),
    });
    expect(await host.call("musicUrl", { source: "kw", info: { type: "128k", musicInfo: {} } }))
      .toBe("https://cdn.example.test/timer.mp3");
    host.dispose();
    await expect(host.call("musicUrl", { source: "kw", info: { type: "128k", musicInfo: {} } }))
      .rejects.toMatchObject({ code: "disposed" });
  });
});
