import { describe, expect, it } from "vitest";
import v8 from "node:v8";
import vm from "node:vm";
import { readHppRuntimeMeta } from "../../src/worker/lib/hpp-meta";
import {
  HPP_HTTP_ALLOWED_REQUEST_HEADERS,
  HppRuntimeError,
  probeHpp,
  runHpp,
  type HppHttpHandler,
  type HppHttpRequest,
} from "../../src/hpp/runtime-core";

/** Force GC inside test workers without requiring a special Node CLI flag. */
function forceGc(): () => void {
  v8.setFlagsFromString("--expose_gc");
  const gc = vm.runInNewContext("gc") as (() => void) | undefined;
  if (typeof gc !== "function") throw new Error("unable to expose gc for heap measurement");
  return gc;
}

const META = `export const meta = { id: "demo", name: "Demo", version: "1.2.3", protocol: 1 };`;

function pluginWith(factoryBody: string, meta = META): string {
  return `${meta}\nexport default function (hg) { ${factoryBody} }`;
}

function searchPlugin(returnExpression: string): string {
  return pluginWith(`return { search: { search() { return ${returnExpression}; } } };`);
}

function asyncSearchPlugin(handler: string, meta = META): string {
  return `${meta}\nexport default function (hg) { return { search: { async search(params, ctx) { ${handler} } } }; }`;
}

describe("browser HPP QuickJS runtime", () => {
  it("loads a real minimal HPP module and runs probe, search, detail, and resolvePlayback", async () => {
    const source = `${META}
export default function (hg) {
  return {
    search: {
      async search({ query, cursor, limit }, ctx) {
        const res = await hg.http.fetch({
          url: "https://api.example.test/search?q=" + encodeURIComponent(query),
          headers: { Accept: "application/json" },
          responseType: "json",
          signal: ctx.signal,
        });
        return {
          items: [{
            id: "media-" + res.data.id,
            title: res.data.title,
            type: "series",
            cover: "https://img.example.test/cover.jpg",
            tags: ["剧集", "测试"],
          }],
          next: cursor || limit === 1 ? null : "page-2",
          total: 1,
        };
      },
    },
    media: {
      async getDetail({ id }) {
        return {
          id,
          title: "详情 " + id,
          playlists: [{ id: "main", label: "正片", episodes: [{ id: "ep-1", index: 1, title: "第一集" }] }],
        };
      },
      async resolvePlayback({ mediaId, episodeId, serverId }) {
        return {
          streams: [{
            url: "https://cdn.example.test/" + mediaId + "/" + episodeId + "/" + (serverId || "default") + ".m3u8",
            format: "hls",
            label: "1080P",
          }],
          servers: [{ id: "default", label: "默认" }],
          subtitles: [{ url: "https://cdn.example.test/sub.vtt", format: "vtt", language: "zh" }],
        };
      },
    },
  };
}`;

    const probe = await probeHpp(source);
    expect(probe).toEqual({
      meta: { id: "demo", name: "Demo", version: "1.2.3", protocol: 1 },
      capabilities: {
        search: { search: true },
        media: { getDetail: true, resolvePlayback: true },
      },
    });

    const requests: HppHttpRequest[] = [];
    const http: HppHttpHandler = async request => {
      requests.push(request);
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: 7, title: "搜索命中" }),
      };
    };

    const search = await runHpp(source, "search.search", { query: "太空 歌剧", limit: 10 }, http);
    expect(search).toEqual({
      items: [{
        id: "media-7",
        title: "搜索命中",
        type: "series",
        cover: "https://img.example.test/cover.jpg",
        tags: ["剧集", "测试"],
      }],
      next: "page-2",
      total: 1,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: "https://api.example.test/search?q=%E5%A4%AA%E7%A9%BA%20%E6%AD%8C%E5%89%A7",
      method: "GET",
      headers: { accept: "application/json" },
      responseType: "json",
    });

    await expect(runHpp(source, "media.getDetail", { id: "m-7" })).resolves.toEqual({
      id: "m-7",
      title: "详情 m-7",
      playlists: [{ id: "main", label: "正片", episodes: [{ id: "ep-1", index: 1, title: "第一集" }] }],
    });

    await expect(runHpp(source, "media.resolvePlayback", {
      mediaId: "m-7",
      episodeId: "ep-1",
      serverId: "line-b",
    })).resolves.toEqual({
      streams: [{
        kind: "media",
        url: "https://cdn.example.test/m-7/ep-1/line-b.m3u8",
        format: "hls",
        label: "1080P",
      }],
      servers: [{ id: "default", label: "默认" }],
      subtitles: [{ url: "https://cdn.example.test/sub.vtt", format: "vtt", language: "zh" }],
    });
  });

  it("admits and runs an ordinary static-constant arrow-factory sample through HTML, PluginError and HTTP hints", async () => {
    const source = `export const meta = {
  id: "anime1.source",
  name: "Anime1",
  version: "1.1.0",
  protocol: 1,
  kind: "source",
  description: "reviewed static compatibility fixture",
  mature: false,
  linkDomains: ["api.example.test"],
  timeouts: { read: 25, playback: 30 },
};
const BASE = "https://api.example.test";
const POST_RE = /\\/item\\/(\\d+)/;
const TABS = ["latest"];
export default async hg => {
  const origin = hg.endpoint && hg.endpoint.current ? hg.endpoint.current.url : BASE;
  const fail = (code, message) => { throw new hg.PluginError(code, message); };
  const fetchPage = async (path, ctx) => {
    const res = await hg.http.fetch({
      url: origin + path,
      responseType: "text",
      timeoutMs: 15000,
      retry: 1,
      maxBytes: 4096,
      cache: { ttlSec: 120, staleIfErrorSec: 600 },
      signal: ctx && ctx.signal,
    });
    if (!res.ok) fail("UPSTREAM_ERROR", "HTTP " + res.status);
    hg.log.warn("fetched", path);
    return hg.html.parse(String(res.data));
  };
  return {
    search: {
      async search(params, ctx) {
        const doc = await fetchPage("/search?q=" + encodeURIComponent(params.query), ctx);
        const items = [];
        for (const article of doc.select("article")) {
          const head = article.first("h2.entry-title") || article.first("h1.entry-title");
          const link = article.select("a[href]").find(a => String(a.attr("href")).match(POST_RE));
          const title = String(head && head.text()).trim();
          const match = link && String(link.attr("href")).match(POST_RE);
          if (title && match) items.push({ id: match[1], title, type: "series" });
        }
        return { items, next: null, total: TABS.length };
      },
    },
    media: {
      async getDetail(params, ctx) {
        const doc = await fetchPage("/detail/" + params.id, ctx);
        const title = doc.first("h1.title").text();
        const episodes = doc.select("ul.episodes li a").map((node, i) => ({
          id: String(node.attr("data-id")),
          index: i + 1,
          label: node.text(),
        }));
        if (!episodes.length) fail("CONTENT_LOCKED", "no episodes");
        return { id: params.id, title, type: "series", playlists: [{ id: "main", label: "集數", episodes }] };
      },
      async resolvePlayback(params, ctx) {
        const doc = await fetchPage("/play/" + params.episodeId, ctx);
        const holder = doc.first("[data-apireq]");
        if (!holder) fail("CONTENT_LOCKED", "no ticket");
        const href = String(holder.attr("data-apireq"));
        return { streams: [{ url: BASE + "/media/" + encodeURIComponent(href) + ".mp4", kind: "media", format: "progressive", label: "MP4" }] };
      },
    },
  };
};`;
    expect(readHppRuntimeMeta(source)).toMatchObject({
      id: "anime1.source",
      version: "1.1.0",
      mature: false,
    });

    const requests: HppHttpRequest[] = [];
    const http: HppHttpHandler = async request => {
      requests.push(request);
      if (request.url.startsWith("https://api.example.test/search")) {
        return {
          status: 200,
          headers: { "content-type": "text/html" },
          body: `<html><body><script>globalThis.__hppScriptRan = true;</script><article><h2 class="entry-title">  测试 &amp; 动漫 </h2><a href="https://anime1.me/item/42">详情</a></article></body></html>`,
        };
      }
      if (request.url === "https://api.example.test/detail/42") {
        return {
          status: 200,
          body: `<h1 class="title">测试 &amp; 动漫</h1><ul class="episodes"><li><a data-id="ep-1" href="/play/ep-1">第 1 集</a></li><li><a data-id="ep-2" href="/play/ep-2">第 2 集</a></li></ul>`,
        };
      }
      if (request.url === "https://api.example.test/play/ep-1") {
        return { status: 200, body: `<div data-apireq="ticket%2F1"></div>` };
      }
      throw new Error("unexpected test URL: " + request.url);
    };

    await expect(runHpp(source, "probe")).resolves.toMatchObject({
      meta: { id: "anime1.source", mature: false, kind: "source" },
      capabilities: {
        search: { search: true },
        media: { getDetail: true, resolvePlayback: true },
      },
    });
    await expect(runHpp(source, "search.search", { query: "测试" }, http)).resolves.toEqual({
      items: [{ id: "42", title: "测试 & 动漫", type: "series" }],
      next: null,
      total: 1,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: "https://api.example.test/search?q=%E6%B5%8B%E8%AF%95",
      method: "GET",
      responseType: "text",
      timeoutMs: 5000,
      maxResponseBytes: 4096,
    });
    expect(Object.keys(requests[0].headers)).toEqual([]);

    await expect(runHpp(source, "media.getDetail", { id: "42" }, http)).resolves.toEqual({
      id: "42",
      title: "测试 & 动漫",
      type: "series",
      playlists: [{
        id: "main",
        label: "集數",
        episodes: [
          { id: "ep-1", index: 1, label: "第 1 集" },
          { id: "ep-2", index: 2, label: "第 2 集" },
        ],
      }],
    });
    await expect(runHpp(source, "media.resolvePlayback", { mediaId: "42", episodeId: "ep-1" }, http)).resolves.toEqual({
      streams: [{
        kind: "media",
        url: "https://api.example.test/media/ticket%252F1.mp4",
        format: "progressive",
        label: "MP4",
      }],
    });
    expect(requests).toHaveLength(3);
  });

  it("provides bounded read-only HTML queries without executing scripts", async () => {
    const source = `${META}
export default hg => ({
      search: {
        async search() {
          const html = '<div id="root" class="a b"><section class="item"><a href="/1" data-x="a&amp;b" title="T">One <span>Two</span></a></section><section class="item"><a href="/2">Three</a></section><p>Hello <br> World</p><script>globalThis.__hppScriptRan = true;</script></div>';
          const doc = hg.html.parse(html);
          const first = doc.first("a");
          const block = hg.html.parse("<p>a<div>b</div>c</p><ul><li>1<li>2<li>3<li>4</ul>");
          return {
            items: [
              { id: "block", title: [block.first("p").text(), block.select("p div").length, block.select("li:nth-child(2)").map(n=>n.text()).join(""), block.select("li:nth-child(odd)").length].join("|") },
              { id: "selectors", title: [doc.select("#root .item > a").length, doc.select("a[data-x^=a]").length, doc.select(".item, p").length].join(",") },
              { id: "text", title: [first.attr("data-x"), first.text(), first.parent().tag, first.parent().children().length, doc.first("p").ownText()].join("|") },
              { id: "attrs", title: Object.keys(first.attrs()).sort().join(",") },
              { id: "script", title: [doc.select("script").length, doc.first("script").text(), typeof globalThis.__hppScriptRan].join(",") },
            ],
            next: null,
          };
        },
      },
    });`;
    await expect(runHpp(source, "search.search", { query: "x" })).resolves.toEqual({
      items: [
        { id: "block", title: "a|0|2|2" },
        { id: "selectors", title: "2,1,3" },
        { id: "text", title: "a&b|One Two|section|1|Hello World" },
        { id: "attrs", title: "data-x,href,title" },
        { id: "script", title: "1,,undefined" },
      ],
      next: null,
    });

    const invalidSelector = `${META}
export default hg => ({
      search: {
        search() {
          const doc = hg.html.parse("<a href=\\"/1\\">x</a>");
          doc.select("a[");
          return { items: [] };
        },
      },
    });`;
    await expect(runHpp(invalidSelector, "search.search", { query: "x" }))
      .rejects.toMatchObject({ code: "hpp_plugin_error", message: expect.stringContaining("INVALID_ARGUMENT") });
  });

  it("provides bounded UTF-8, Base64, and hex codecs inside QuickJS", async () => {
    const text = "中文 café e\u0301 日本語 한국어 العربية 🚀";
    const wrappedBase64 = Buffer.from("你好，HPP", "utf8").toString("base64").replace(/=+$/, "");
    const wrapped = `${wrappedBase64.slice(0, 4)}\n ${wrappedBase64.slice(4)}`;
    const expectedBase64 = Buffer.from(text, "utf8").toString("base64");
    const expectedHex = Buffer.from(text, "utf8").toString("hex");
    const source = asyncSearchPlugin(`
      const text = ${JSON.stringify(text)};
      const bytes = hg.codec.utf8Encode(text);
      const encoded = hg.codec.base64Encode(bytes);
      const hex = hg.codec.hexEncode(bytes);
      const wrapped = hg.codec.base64Decode(${JSON.stringify(wrapped)});
      const unpadded = hg.codec.base64Decode("5L2g5aW9");
      const slice = new Uint8Array([120, 0xe4, 0xbd, 0xa0, 0xe5, 0xa5, 0xbd, 121]).subarray(1, 7);
      const okBuffer = hg.codec.utf8Encode("ok").buffer;
      return {
        items: [
          { id: "encoded", title: encoded + "|" + hex },
          {
            id: "roundtrip",
            title: hg.codec.utf8Decode(bytes) + "|" + hg.codec.utf8Decode(hg.codec.base64Decode(encoded)) + "|" + hg.codec.utf8Decode(hg.codec.hexDecode(hex.toUpperCase()))
          },
          { id: "unpadded", title: hg.codec.utf8Decode(wrapped) + "|" + hg.codec.utf8Decode(unpadded) },
          { id: "views", title: hg.codec.utf8Decode(slice) + "|" + hg.codec.base64Encode(okBuffer) + "|" + hg.codec.hexEncode(new Uint8Array([0, 15, 16, 255])) },
          { id: "bytes", title: Array.from(hg.codec.base64Decode("AAEC/w==")).join(",") + "|" + hg.codec.utf8Decode(bytes.subarray(0, 3)) },
          {
            id: "empty",
            title: [
              hg.codec.utf8Encode("").length === 0,
              hg.codec.utf8Decode(new Uint8Array(0)) === "",
              hg.codec.base64Encode(new Uint8Array(0)) === "",
              hg.codec.base64Decode("").length === 0,
              hg.codec.hexEncode(new Uint8Array(0)) === "",
              hg.codec.hexDecode("").length === 0
            ].join(",")
          },
          { id: "surrogate", title: hg.codec.hexEncode(hg.codec.utf8Encode("\\ud800")) },
          { id: "frozen", title: [Object.isFrozen(hg.codec), Object.keys(hg.codec).sort().join(","), typeof hg.codec.utf8Encode].join("|") }
        ]
      };
    `);
    await expect(runHpp(source, "search.search", { query: "x" })).resolves.toEqual({
      items: [
        { id: "encoded", title: `${expectedBase64}|${expectedHex}` },
        { id: "roundtrip", title: `${text}|${text}|${text}` },
        { id: "unpadded", title: "你好，HPP|你好" },
        { id: "views", title: "你好|b2s=|000f10ff" },
        { id: "bytes", title: "0,1,2,255|中" },
        { id: "empty", title: "true,true,true,true,true,true" },
        { id: "surrogate", title: "efbfbd" },
        { id: "frozen", title: "true|base64Decode,base64Encode,hexDecode,hexEncode,utf8Decode,utf8Encode|function" },
      ],
    });
  });

  it("reports codec argument and encoding failures as catchable PluginErrors", async () => {
    const source = asyncSearchPlugin(`
      function capture(fn) {
        try {
          fn();
          return "ok";
        } catch (error) {
          return error && error.name === "PluginError" ? error.code : "unexpected";
        }
      }
      const results = [
        capture(() => hg.codec.utf8Encode(123)),
        capture(() => hg.codec.utf8Decode("abc")),
        capture(() => hg.codec.utf8Decode(new Uint8Array([0xff]))),
        capture(() => hg.codec.utf8Decode(new Uint8Array([0xc0, 0x80]))),
        capture(() => hg.codec.utf8Decode(new Uint8Array([0xed, 0xa0, 0x80]))),
        capture(() => hg.codec.utf8Decode(new Uint8Array([0xf4, 0x90, 0x80, 0x80]))),
        capture(() => hg.codec.utf8Decode(new Uint8Array([0xe2, 0x82]))),
        capture(() => hg.codec.base64Decode(12)),
        capture(() => hg.codec.base64Decode("A")),
        capture(() => hg.codec.base64Decode("AA=A")),
        capture(() => hg.codec.base64Decode("A===")),
        capture(() => hg.codec.base64Decode("****")),
        capture(() => hg.codec.hexDecode(12)),
        capture(() => hg.codec.hexDecode("abc")),
        capture(() => hg.codec.hexDecode("0g")),
        capture(() => hg.codec.base64Encode("text")),
        capture(() => hg.codec.hexEncode([1, 2])),
        capture(() => hg.codec.base64Decode("AA==AA=="))
      ];
      return {
        items: results.map((value, index) => ({ id: "err-" + index, title: value })).concat([
          { id: "after", title: hg.codec.utf8Decode(hg.codec.base64Decode("T0s=")) }
        ])
      };
    `);
    const result = await runHpp(source, "search.search", { query: "x" });
    const items = (result as { items: Array<{ id: string; title: string }> }).items;
    expect(items.slice(0, -1).map((item) => item.title)).toEqual(Array(18).fill("INVALID_ARGUMENT"));
    expect(items[items.length - 1]).toEqual({ id: "after", title: "OK" });

    const uncaught = asyncSearchPlugin(`
      hg.codec.hexDecode("zz");
      return { items: [] };
    `);
    await expect(runHpp(uncaught, "search.search", { query: "x" }))
      .rejects.toMatchObject({ code: "hpp_plugin_error", message: expect.stringContaining("INVALID_ARGUMENT") });
  });

  it("enforces maxCodecBytes before allocation and keeps exact-boundary operations usable", async () => {
    const source = asyncSearchPlugin(`
      function capture(fn) {
        try {
          fn();
          return "ok";
        } catch (error) {
          return error && error.name === "PluginError" ? error.code : "unexpected";
        }
      }
      const exact = hg.codec.utf8Encode("12345678");
      return {
        items: [
          { id: "exact", title: hg.codec.utf8Decode(exact) + "|" + hg.codec.hexEncode(exact) },
          { id: "utf8-encode", title: capture(() => hg.codec.utf8Encode("123456789")) },
          { id: "utf8-encode-bytes", title: capture(() => hg.codec.utf8Encode("ééééé")) },
          { id: "utf8-decode", title: capture(() => hg.codec.utf8Decode(new Uint8Array(9))) },
          { id: "base64-encode", title: capture(() => hg.codec.base64Encode(new Uint8Array(9))) },
          { id: "base64-decode", title: capture(() => hg.codec.base64Decode("MTIzNDU2Nzg5")) },
          { id: "hex-encode", title: capture(() => hg.codec.hexEncode(new Uint8Array(9))) },
          { id: "hex-decode", title: capture(() => hg.codec.hexDecode("313233343536373839")) }
        ]
      };
    `);
    await expect(runHpp(source, "search.search", { query: "x" }, undefined, { limits: { maxCodecBytes: 8 } }))
      .resolves.toEqual({
        items: [
          { id: "exact", title: "12345678|3132333435363738" },
          { id: "utf8-encode", title: "LIMIT_EXCEEDED" },
          { id: "utf8-encode-bytes", title: "LIMIT_EXCEEDED" },
          { id: "utf8-decode", title: "LIMIT_EXCEEDED" },
          { id: "base64-encode", title: "LIMIT_EXCEEDED" },
          { id: "base64-decode", title: "LIMIT_EXCEEDED" },
          { id: "hex-encode", title: "LIMIT_EXCEEDED" },
          { id: "hex-decode", title: "LIMIT_EXCEEDED" },
        ],
      });
  });

  it("maps PluginError codes, keeps endpoint reads read-only, and validates compatible HTTP hints", async () => {
    const pluginError = `${META}
export default hg => ({
      search: { search() { throw new hg.PluginError("CONTENT_LOCKED", "暂不可播放"); } },
    });`;
    await expect(runHpp(pluginError, "search.search", { query: "x" }))
      .rejects.toMatchObject({ code: "hpp_plugin_error", message: "CONTENT_LOCKED: 暂不可播放" });

    const endpointRead = `${META}
export default hg => ({
      search: {
        search() {
          if (hg.endpoint.current !== null) throw new hg.PluginError("INTERNAL", "unexpected endpoint");
          if (typeof hg.endpoint.url !== "function") throw new hg.PluginError("INTERNAL", "missing endpoint.url");
          return { items: [{ id: "ok", title: "read-only" }] };
        },
      },
    });`;
    await expect(runHpp(endpointRead, "search.search", { query: "x" }))
      .resolves.toMatchObject({ items: [{ id: "ok", title: "read-only" }] });

    const endpointUnsupported = `${META}
export default hg => ({
      search: { search() { hg.endpoint.url("/x"); return { items: [] }; } },
    });`;
    await expect(runHpp(endpointUnsupported, "search.search", { query: "x" }))
      .rejects.toMatchObject({ code: "hpp_plugin_error", message: expect.stringContaining("UNSUPPORTED") });

    const narrowed = asyncSearchPlugin(`
      await hg.http.fetch({ url: "https://api.example.test/small", responseType: "text", maxBytes: 64, retry: 2, cache: { ttlSec: 60 } });
      return { items: [] };
    `);
    await expect(runHpp(narrowed, "search.search", { query: "x" }, async () => ({ status: 200, body: "x".repeat(65) })))
      .rejects.toMatchObject({ code: "hpp_http_response_too_large" });

    let calls = 0;
    const acceptedHints = asyncSearchPlugin(`
      await hg.http.fetch({ url: "https://api.example.test/ok", responseType: "text", retry: 2, cache: { ttlSec: 60, staleIfErrorSec: 120 } });
      return { items: [] };
    `);
    await expect(runHpp(acceptedHints, "search.search", { query: "x" }, async () => {
      calls += 1;
      return { status: 200, body: "ok" };
    })).resolves.toEqual({ items: [] });
    expect(calls).toBe(1);

    for (const hint of ['retry: 3', 'cache: "bad"', 'maxBytes: 0', 'maxBytes: 99999999']) {
      const invalidHint = asyncSearchPlugin(
        `await hg.http.fetch({ url: "https://api.example.test/hint", responseType: "text", ${hint} }); return { items: [] };`,
      );
      await expect(runHpp(invalidHint, "search.search", { query: "x" }, async () => ({ status: 200, body: "ok" })))
        .rejects.toMatchObject({ code: expect.stringMatching(/^hpp_http_(?:invalid_request|option_not_allowed)$/) });
    }
  });

  it("rejects invalid meta, module exports, factories, imports, and top-level await", async () => {
    const badCases: Array<[string, string]> = [
      [`export const meta = { id: "Upper", name: "x", version: "1.0.0", protocol: 1 }; export default function(){ return {}; }`, "hpp_invalid_meta"],
      [`export const meta = { id: "demo", name: "x", version: "1.2", protocol: 1 }; export default function(){ return {}; }`, "hpp_invalid_meta"],
      [`export const meta = { id: "demo", name: "x", version: "01.2.3", protocol: 1 }; export default function(){ return {}; }`, "hpp_invalid_meta"],
      [`export const meta = { id: "demo", name: "x", version: "1.0.0", protocol: 2 }; export default function(){ return {}; }`, "hpp_invalid_meta"],
      [`export const meta = { id: "demo", name: "x", version: "1.0.0", protocol: 1, fn: function(){} }; export default function(){ return {}; }`, "hpp_invalid_meta"],
      [`export const meta = { id: "demo", name: "x", version: "1.0.0", protocol: 1 }; export default { execute() {} };`, "hpp_invalid_module"],
      [`export const meta = { id: "demo", name: "x", version: "1.0.0", protocol: 1 }; export const extra = 1; export default function(){ return {}; }`, "hpp_invalid_module"],
      [`import x from "https://evil.example/x.js"; export const meta = { id: "demo", name: "x", version: "1.0.0", protocol: 1 }; export default function(){ return {}; }`, "hpp_invalid_module"],
      [`export const meta = { id: "demo", name: "x", version: "1.0.0", protocol: 1 }; export default function(){ return {}; } await Promise.resolve();`, "hpp_invalid_module"],
    ];
    for (const [source, code] of badCases) {
      await expect(runHpp(source, "probe")).rejects.toMatchObject({ code });
    }
  });

  it("strictly validates returned page, detail, and playback shapes", async () => {
    await expect(runHpp(searchPlugin(`{ items: "not-an-array" }`), "search.search", { query: "x" }))
      .rejects.toMatchObject({ code: "hpp_invalid_result" });
    await expect(runHpp(searchPlugin(`{ items: [{ id: "m1" }] }`), "search.search", { query: "x" }))
      .rejects.toMatchObject({ code: "hpp_invalid_result" });
    await expect(runHpp(searchPlugin(`{ items: [{ id: "m1", title: "ok", score: 11 }] }`), "search.search", { query: "x" }))
      .rejects.toMatchObject({ code: "hpp_invalid_result" });

    await expect(runHpp(pluginWith(`return { media: { getDetail() { return { id: "m1", title: "No playlists", playlists: [] }; } } };`), "media.getDetail", { id: "m1" }))
      .rejects.toMatchObject({ code: "hpp_invalid_result" });
    await expect(runHpp(pluginWith(`return { media: { resolvePlayback() { return { streams: [] }; } } };`), "media.resolvePlayback", { mediaId: "m1", episodeId: "e1" }))
      .rejects.toMatchObject({ code: "hpp_invalid_result" });
    await expect(runHpp(pluginWith(`return { media: { resolvePlayback() { return { streams: [{ url: "javascript:alert(1)", format: "hls" }] }; } } };`), "media.resolvePlayback", { mediaId: "m1", episodeId: "e1" }))
      .rejects.toMatchObject({ code: "hpp_invalid_result" });

    await expect(runHpp(searchPlugin(`{ items: [] }`), "search.search", { query: "x", limit: 0 }))
      .rejects.toMatchObject({ code: "hpp_invalid_params" });
  });

  it("truncates display text and discards excess list entries as required by the content model", async () => {
    const manyTags = Array.from({ length: 25 }, (_, index) => JSON.stringify(`tag-${index}`)).join(",");
    const source = searchPlugin(`{ items: [{ id: "m1", title: "T".repeat(220), tags: [${manyTags}], type: "unknown-type" }] }`);
    const result = await runHpp(source, "search.search", { query: "x" });
    expect(result).toMatchObject({
      items: [{
        id: "m1",
        title: "T".repeat(200),
        type: "other",
      }],
    });
    const items = (result as { items: Array<{ tags: string[] }> }).items;
    expect(items[0].tags).toHaveLength(20);
    expect(items[0].tags[19]).toBe("tag-19");
  });

  it("interrupts infinite loops, rejects pending promises, and enforces memory and stack limits", async () => {
    const loopPlugin = pluginWith(`return { search: { search() { while (true) {} } } };`);
    const started = Date.now();
    await expect(runHpp(loopPlugin, "search.search", { query: "x" }, undefined, { limits: { maxRunTimeMs: 40 } }))
      .rejects.toMatchObject({ code: "hpp_timeout" });
    expect(Date.now() - started).toBeLessThan(1500);

    const hungPromise = pluginWith(`return { search: { async search() { await new Promise(() => {}); } } };`);
    await expect(runHpp(hungPromise, "search.search", { query: "x" }, undefined, { limits: { maxRunTimeMs: 40 } }))
      .rejects.toMatchObject({ code: "hpp_timeout" });

    const memoryPlugin = pluginWith(`return { search: { search() { new ArrayBuffer(8 * 1024 * 1024); return { items: [] }; } } };`);
    await expect(runHpp(memoryPlugin, "search.search", { query: "x" }, undefined, {
      limits: { memoryLimitBytes: 1024 * 1024, maxRunTimeMs: 2000 },
    })).rejects.toMatchObject({ code: "hpp_memory_limit" });

    const stackPlugin = pluginWith(`return { search: { search() { function recurse(n) { return recurse(n + 1); } recurse(0); } } };`);
    await expect(runHpp(stackPlugin, "search.search", { query: "x" }, undefined, {
      limits: { maxStackSizeBytes: 64 * 1024, maxRunTimeMs: 2000 },
    })).rejects.toMatchObject({ code: "hpp_stack_limit" });

    // The shared QuickJS WASM module must remain reusable after interrupted runtimes.
    await expect(runHpp(searchPlugin(`{ items: [{ id: "ok", title: "still works" }] }`), "search.search", { query: "x" }))
      .resolves.toMatchObject({ items: [{ id: "ok", title: "still works" }] });
  });

  it("enforces plugin code size and plugin return-size limits", async () => {
    const tooLarge = META + `export default function(){return {};}` + " ".repeat(2 * 1024 * 1024);
    await expect(runHpp(tooLarge, "probe")).rejects.toMatchObject({ code: "hpp_plugin_too_large" });

    const hugeReturn = searchPlugin(`{ items: [{ id: "m1", title: "x".repeat(3000) }] }`);
    await expect(runHpp(hugeReturn, "search.search", { query: "x" }, undefined, { limits: { maxOutputBytes: 512 } }))
      .rejects.toMatchObject({ code: "hpp_output_limit" });
  });

  it("enforces HTTPS/allowInsecureHttp and the HTTP method/header allowlists", async () => {
    let calls = 0;
    const http: HppHttpHandler = async () => {
      calls += 1;
      return { status: 200, body: JSON.stringify({ ok: true }), headers: { "content-type": "application/json" } };
    };

    const httpsOnly = asyncSearchPlugin(`await hg.http.fetch({ url: "http://api.example.test/search", responseType: "json" }); return { items: [] };`);
    await expect(runHpp(httpsOnly, "search.search", { query: "x" }, http))
      .rejects.toMatchObject({ code: "hpp_http_insecure_url" });
    expect(calls).toBe(0);

    const allowInsecure = asyncSearchPlugin(
      `const res = await hg.http.fetch({ url: "http://api.example.test/search", responseType: "json" }); return { items: [{ id: "1", title: String(res.data.ok) }] };`,
      `export const meta = { id: "demo", name: "Demo", version: "1.2.3", protocol: 1, allowInsecureHttp: true };`,
    );
    await expect(runHpp(allowInsecure, "search.search", { query: "x" }, http))
      .resolves.toEqual({ items: [{ id: "1", title: "true" }] });
    expect(calls).toBe(1);

    calls = 0;
    const forbiddenMethod = asyncSearchPlugin(`await hg.http.fetch({ url: "https://api.example.test/x", method: "DELETE" }); return { items: [] };`);
    await expect(runHpp(forbiddenMethod, "search.search", { query: "x" }, http))
      .rejects.toMatchObject({ code: "hpp_http_method_not_allowed" });
    expect(calls).toBe(0);

    for (const header of [
      "Cookie",
      "Authorization",
      "Proxy-Authorization",
      "X-Api-Key",
      "Origin",
      "Referer",
      "User-Agent",
      "X-Requested-With",
      "Cache-Control",
    ]) {
      const forbiddenHeader = asyncSearchPlugin(
        `await hg.http.fetch({ url: "https://api.example.test/x", headers: { ${JSON.stringify(header)}: "secret" } }); return { items: [] };`,
      );
      await expect(runHpp(forbiddenHeader, "search.search", { query: "x" }, http))
        .rejects.toMatchObject({ code: "hpp_http_header_not_allowed" });
    }
    expect(HPP_HTTP_ALLOWED_REQUEST_HEADERS).toEqual(["accept", "content-type"]);

    for (const method of ["GET", "HEAD"]) {
      const bodyWithGet = asyncSearchPlugin(
        `await hg.http.fetch({ url: "https://api.example.test/x", method: ${JSON.stringify(method)}, body: "nope" }); return { items: [] };`,
      );
      await expect(runHpp(bodyWithGet, "search.search", { query: "x" }, http))
        .rejects.toMatchObject({ code: "hpp_http_body_not_allowed" });
    }
    expect(calls).toBe(0);
  });

  it("passes only allowlisted request headers and strips sensitive response headers", async () => {
    const captured: HppHttpRequest[] = [];
    const http: HppHttpHandler = async request => {
      captured.push(request);
      return {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Set-Cookie": "session=secret",
          Cookie: "session=secret",
          Authorization: "Bearer secret",
          "X-Secret": "secret",
        },
        body: JSON.stringify({ answer: 42 }),
      };
    };
    const source = asyncSearchPlugin(`
      const res = await hg.http.fetch({
        url: "https://api.example.test/x",
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ q: "hello" }),
        responseType: "json",
      });
      return { items: [{ id: String(res.data.answer), title: Object.keys(res.headers).sort().join(",") }] };
    `);
    const result = await runHpp(source, "search.search", { query: "hello" }, http);
    expect(result).toEqual({ items: [{ id: "42", title: "content-type" }] });
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ q: "hello" }),
    });
    expect(Object.keys(captured[0].headers)).toEqual(["accept", "content-type"]);
  });

  it("enforces HTTP response size, request-body size, latency timeout, and request-count budget", async () => {
    const oversize = asyncSearchPlugin(`await hg.http.fetch({ url: "https://api.example.test/x", responseType: "text" }); return { items: [] };`);
    await expect(runHpp(oversize, "search.search", { query: "x" }, async () => ({ status: 200, body: "x".repeat(1000) }), {
      limits: { maxHttpResponseBytes: 512, maxRunTimeMs: 2000 },
    })).rejects.toMatchObject({ code: "hpp_http_response_too_large" });

    let requestCalls = 0;
    const requestTooLarge = asyncSearchPlugin(`
      await hg.http.fetch({ url: "https://api.example.test/x", method: "POST", body: "x".repeat(1000) });
      return { items: [] };
    `);
    await expect(runHpp(requestTooLarge, "search.search", { query: "x" }, async () => {
      requestCalls += 1;
      return { status: 200, body: "" };
    }, { limits: { maxHttpRequestBytes: 512, maxRunTimeMs: 2000 } })).rejects.toMatchObject({ code: "hpp_http_request_too_large" });
    expect(requestCalls).toBe(0);

    let signalAborted = false;
    const slowHttp: HppHttpHandler = (_request, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        signalAborted = true;
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    });
    const slowPlugin = asyncSearchPlugin(`
      await hg.http.fetch({ url: "https://api.example.test/slow", responseType: "text", timeoutMs: 20 });
      return { items: [] };
    `);
    const started = Date.now();
    await expect(runHpp(slowPlugin, "search.search", { query: "x" }, slowHttp, {
      limits: { maxHttpTimeoutMs: 30, maxRunTimeMs: 1000 },
    })).rejects.toMatchObject({ code: "hpp_http_timeout" });
    expect(signalAborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(800);

    let budgetCalls = 0;
    const budgetPlugin = asyncSearchPlugin(`
      for (let i = 0; i < 5; i++) {
        await hg.http.fetch({ url: "https://api.example.test/" + i, responseType: "text" });
      }
      return { items: [] };
    `);
    await expect(runHpp(budgetPlugin, "search.search", { query: "x" }, async () => {
      budgetCalls += 1;
      return { status: 200, body: "ok" };
    }, { limits: { maxHttpRequests: 2, maxRunTimeMs: 2000 } })).rejects.toMatchObject({ code: "hpp_http_budget_exceeded" });
    expect(budgetCalls).toBe(2);
  });

  it("supports a real Response object from the host HTTP callback and accepts only status 200", async () => {
    const source = asyncSearchPlugin(`
      const res = await hg.http.fetch({ url: "https://api.example.test/response", responseType: "json" });
      return { items: [{ id: String(res.status), title: res.data.title }] };
    `);
    const http: HppHttpHandler = async () => new Response(JSON.stringify({ title: "from Response" }), {
      status: 200,
      headers: { "content-type": "application/json", "set-cookie": "secret=1" },
    });
    await expect(runHpp(source, "search.search", { query: "x" }, http)).resolves.toEqual({
      items: [{ id: "200", title: "from Response" }],
    });

    for (const status of [201, 204, 301, 302, 404, 500]) {
      const rejecting = async () => new Response(null, { status });
      await expect(runHpp(source, "search.search", { query: "x" }, rejecting))
        .rejects.toMatchObject({ code: "hpp_http_status_not_allowed" });
    }

    const objectStatus: HppHttpHandler = async () => ({ status: 404, body: "{}" });
    await expect(runHpp(source, "search.search", { query: "x" }, objectStatus))
      .rejects.toMatchObject({ code: "hpp_http_status_not_allowed" });
  });

  it("returns binary responses as real ArrayBuffer bytes and rejects invalid JSON", async () => {
    const binarySource = asyncSearchPlugin(`
      const res = await hg.http.fetch({ url: "https://api.example.test/bin", responseType: "arrayBuffer" });
      const bytes = new Uint8Array(res.data);
      return { items: [{ id: String(bytes.length), title: bytes[0] + "," + bytes[1] + "," + bytes[2] + "," + bytes[3] }] };
    `);
    const binaryHttp: HppHttpHandler = async () => ({
      status: 200,
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array([7, 8, 9, 10]),
    });
    await expect(runHpp(binarySource, "search.search", { query: "x" }, binaryHttp)).resolves.toEqual({
      items: [{ id: "4", title: "7,8,9,10" }],
    });

    const invalidJson = asyncSearchPlugin(`
      await hg.http.fetch({ url: "https://api.example.test/bad-json", responseType: "json" });
      return { items: [] };
    `);
    await expect(runHpp(invalidJson, "search.search", { query: "x" }, async () => ({
      status: 200,
      body: "{not json",
    }))).rejects.toMatchObject({ code: "hpp_http_invalid_json" });
  });

  it("returns typed runtime errors rather than leaking guest exception internals", async () => {
    const throwing = pluginWith(`return { search: { search() { throw new Error("boom"); } } };`);
    let caught: unknown;
    try {
      await runHpp(throwing, "search.search", { query: "x" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HppRuntimeError);
    expect(caught).toMatchObject({ code: "hpp_execution_error" });
    expect((caught as Error).message).toContain("boom");
  });

  it("disposes HTTP response handles per response instead of accumulating them until run end", async () => {
    const arrayText = JSON.stringify(Array.from({ length: 80_000 }, (_, index) => index));
    // Warm up QuickJS/WASM and the HTTP response path once so heap samples are
    // not dominated by one-time initialization.
    const warmup = asyncSearchPlugin(`
      const res = await hg.http.fetch({ url: "https://api.example.test/warm", responseType: "json" });
      return { items: [], total: res.data.length };
    `);
    await runHpp(warmup, "search.search", { query: "x" }, async () => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: arrayText,
    }));
    const gc = forceGc();
    const samples: number[] = [];
    const http: HppHttpHandler = async () => {
      gc();
      samples.push(process.memoryUsage().heapUsed);
      return { status: 200, headers: { "content-type": "application/json" }, body: arrayText };
    };
    const loop = asyncSearchPlugin(`
      const lengths = [];
      for (let i = 0; i < 6; i++) {
        const res = await hg.http.fetch({ url: "https://api.example.test/arr/" + i, responseType: "json" });
        lengths.push(res.data.length);
      }
      return { items: [], total: lengths.reduce((a, b) => a + b, 0) };
    `);
    const result = await runHpp(loop, "search.search", { query: "x" }, http, {
      limits: { maxRunHttpResponseNodes: 500_000, maxRunHttpResponseBytes: 16 * 1024 * 1024, maxRunTimeMs: 8000 },
    });
    expect(result).toEqual({ items: [], total: 480_000 });
    expect(samples).toHaveLength(6);
    // Retaining six 80k-node responses until run end would keep ~480k handle
    // wrappers (~30+ MiB) alive. With per-response scopes the post-GC heap stays
    // flat across responses instead of growing linearly with each response.
    const growthMiB = (samples[samples.length - 1] - samples[1]) / (1024 * 1024);
    expect(growthMiB).toBeLessThan(6);
  });

  it("enforces cumulative response node and byte budgets and terminates even when the plugin catches the error", async () => {
    const arrayText = JSON.stringify(Array.from({ length: 80_000 }, (_, index) => index));
    let calls = 0;
    const http: HppHttpHandler = async () => {
      calls += 1;
      return { status: 200, headers: { "content-type": "application/json" }, body: arrayText };
    };
    const loop = asyncSearchPlugin(`
      for (let i = 0; i < 12; i++) {
        await hg.http.fetch({ url: "https://api.example.test/arr/" + i, responseType: "json" });
      }
      return { items: [] };
    `);
    await expect(runHpp(loop, "search.search", { query: "x" }, http))
      .rejects.toMatchObject({ code: "hpp_response_budget_exceeded" });
    expect(calls).toBe(3);

    calls = 0;
    const swallowing = asyncSearchPlugin(`
      for (let i = 0; i < 12; i++) {
        try {
          await hg.http.fetch({ url: "https://api.example.test/arr/" + i, responseType: "json" });
        } catch (error) {
          // A caught budget error must not let the plugin finish normally.
        }
      }
      return { items: [] };
    `);
    await expect(runHpp(swallowing, "search.search", { query: "x" }, http))
      .rejects.toMatchObject({ code: "hpp_response_budget_exceeded" });
    expect(calls).toBe(3);

    const big = "x".repeat(1024 * 1024);
    let byteCalls = 0;
    const byteLoop = asyncSearchPlugin(`
      for (let i = 0; i < 6; i++) {
        await hg.http.fetch({ url: "https://api.example.test/big/" + i, responseType: "text" });
      }
      return { items: [] };
    `);
    await expect(runHpp(byteLoop, "search.search", { query: "x" }, async () => {
      byteCalls += 1;
      return { status: 200, body: big };
    }, {
      limits: { maxRunHttpResponseBytes: 2 * 1024 * 1024, maxHttpResponseBytes: 2 * 1024 * 1024, maxRunTimeMs: 8000 },
    })).rejects.toMatchObject({ code: "hpp_response_budget_exceeded" });
    expect(byteCalls).toBe(3);
  });
});
