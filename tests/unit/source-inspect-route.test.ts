import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import { safeFetchText } from "../../src/worker/lib/safe-fetch";
import { sourcesRoutes } from "../../src/worker/routes/sources";

const path = "/api/admin/sources/inspect";
const remote = { inputKind: "url", remoteUrl: "https://1.1.1.1/index.json" };

const ascii = (value: string): Uint8Array => new TextEncoder().encode(value);

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function jpegWithTail(config: string): Uint8Array<ArrayBuffer> {
  const image = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const encoded = Buffer.from(config, "utf8").toString("base64");
  return concat(image, ascii(" \n**"), ascii(encoded));
}

function dohResponse(url: URL): Response {
  return Response.json({
    Status: 0,
    Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.216.34" }] : [],
  });
}

function run(body: unknown, { role = "admin", method = "POST", csrf = "test-csrf" } = {}) {
  // Only the session query is allowed: no default-source setup or other storage.
  const env = {
    DB: {
      prepare(sql: string) {
        expect(sql).toMatch(/^SELECT[\s\S]*FROM sessions s JOIN users u/);
        return { bind: () => ({ first: async () => ({
          role, user_id: "tester", csrf_token: "test-csrf", disabled: 0, expires_at: Date.now() + 60_000,
        }) }) };
      },
    },
  } as unknown as Env;
  const request = new Request("https://mytv.example" + path, {
    method,
    headers: {
      cookie: role ? "mytv_session=fixture" : "",
      "x-csrf-token": csrf,
      "content-type": "application/json",
    },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
  return sourcesRoutes(request, env, path);
}

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected fetch"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/admin/sources/inspect", () => {
  it("enforces the HTTP method, administrator session and CSRF before any upstream work", async () => {
    await expect(run(remote, { method: "GET" })).rejects.toMatchObject({ status: 405 });
    await expect(run(remote, { role: "" })).rejects.toMatchObject({ code: "unauthorized" });
    await expect(run(remote, { role: "user" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(run(remote, { csrf: "" })).rejects.toMatchObject({ code: "csrf_failed" });
    await expect(run(remote, { csrf: "wrong" })).rejects.toMatchObject({ code: "csrf_failed" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads pasted manifest metadata without resolving local relative paths or trusting a supplied base", async () => {
    const text = JSON.stringify({ plugins: [{ id: "sample", version: "1.4.5", url: "sample.js" }] });
    const response = await run({ ...remote, inputKind: "text", text });
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(await response?.json()).toMatchObject({
      format: "hpp",
      entries: [{ kind: "unsupported", url: "", reason: expect.stringMatching(/插件版本 1\.4\.5.*未执行插件.*相对路径/) }],
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("recognizes direct JSON and explicit XML CMS endpoints without DNS, API search or playback probes", async () => {
    const url = "https://cms.example/api.php/provide/vod/?ac=detail";
    const canonical = "https://cms.example/api.php/provide/vod/";
    const xmlUrl = url.split("?")[0] + "at/xml/";
    const response = await run({ ...remote, remoteUrl: url });
    expect(await response?.json()).toMatchObject({ format: "cms", entries: [{ kind: "cms", url: canonical }] });
    const xmlResponse = await run({ ...remote, remoteUrl: xmlUrl });
    expect(await xmlResponse?.json()).toMatchObject({
      format: "cms",
      entries: [{ kind: "cms", url: xmlUrl, reason: expect.stringContaining("XML") }],
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("resolves against the final HTTPS URL without fetching children or executing plugins", async () => {
    const finalUrl = "https://8.8.8.8/release/list.json";
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.redirect(finalUrl))
      .mockResolvedValueOnce(Response.json({
        urls: [{ name: "child", url: "./sub/catalog.json" }],
        plugins: [{ name: "sample", url: "./sample.js", version: "2.1.0" }],
      }));
    const response = await run(remote);
    expect(await response?.json()).toMatchObject({
      entries: [
        { kind: "subscription", url: "https://8.8.8.8/release/sub/catalog.json" },
        { kind: "hpp", url: "https://8.8.8.8/release/sample.js", reason: expect.stringContaining("插件版本 2.1.0") },
      ],
    });
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([remote.remoteUrl, finalUrl]);
    for (const [, init] of vi.mocked(fetch).mock.calls) {
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).has("cookie")).toBe(false);
    }
  });

  it("reads a public HTTP config with an IDN host and no file suffix", async () => {
    const input = "http://中文.example/config";
    const normalized = new URL(input).href;
    vi.mocked(fetch).mockImplementation(async (request: RequestInfo | URL) => {
      const url = new URL(String(request));
      if (url.hostname === "cloudflare-dns.com") {
        return Response.json({
          Status: 0,
          Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.216.34" }] : [],
        });
      }
      if (url.href === normalized) {
        return Response.json({
          name: "HTTP 配置",
          urls: [{ name: "子仓", url: "./sub/config" }],
        });
      }
      throw new Error("unexpected fetch " + url.href);
    });
    const response = await run({ ...remote, remoteUrl: input });
    expect(await response?.json()).toMatchObject({
      format: "multi",
      name: "HTTP 配置",
      entries: [{ kind: "subscription", name: "子仓", url: "http://xn--fiq228c.example/sub/config" }],
    });
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toContain(normalized);
  });

  it("reads a fixed preset through safeFetchBytes and returns preset metadata", async () => {
    const presetUrl = new URL("http://www.饭太硬.net/tv").href;
    const config = `// 饭太硬路由夹具\n${JSON.stringify({
      name: "饭太硬路由夹具",
      sites: [{ name: "站点", type: 1, api: "https://1.1.1.1/provide/vod/" }],
    })}`;
    vi.mocked(fetch).mockImplementation(async (request: RequestInfo | URL) => {
      const url = new URL(String(request));
      if (url.hostname === "cloudflare-dns.com") return dohResponse(url);
      if (url.href === presetUrl) {
        return new Response(jpegWithTail(config), {
          status: 200,
          headers: { "content-type": "image/x-ms-bmp" },
        });
      }
      throw new Error("unexpected fetch " + url.href);
    });
    const response = await run({ inputKind: "preset", presetKey: "fantaiying" });
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(await response?.json()).toMatchObject({
      format: "tvbox",
      name: "饭太硬路由夹具",
      preset: {
        key: "fantaiying",
        group: "饭太硬",
        name: "饭太硬",
        parser: "image-tail-base64-jsonc",
      },
      entries: [{ kind: "cms", name: "站点" }],
    });
    const targetCalls = vi.mocked(fetch).mock.calls
      .map(([input]) => String(input))
      .filter((url) => !url.startsWith("https://cloudflare-dns.com/"));
    expect(targetCalls).toEqual([presetUrl]);
  });

  it("reads the FatCat HTTP portal, follows its HTTPS redirect and lists entries without recursion", async () => {
    const httpPortal = new URL("http://肥猫.net/").href;
    const httpsPortal = new URL("https://肥猫.net/").href;
    const html = [
      "<html><body>",
      '<button class="card-copy" data-copy="https://cfg.example/main.json"><h3>肥猫主用</h3></button>',
      '<button class="card-copy" data-copy="https://cfg.example/backup.gif"><h3>肥猫备用</h3></button>',
      '<button class="card-copy" data-copy="http://127.0.0.1/ignored"><h3>其他品牌</h3></button>',
      "</body></html>",
    ].join("");
    vi.mocked(fetch).mockImplementation(async (request: RequestInfo | URL) => {
      const url = new URL(String(request));
      if (url.hostname === "cloudflare-dns.com") return dohResponse(url);
      if (url.href === httpPortal) return Response.redirect(httpsPortal, 302);
      if (url.href === httpsPortal) {
        return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      }
      throw new Error("unexpected fetch " + url.href);
    });
    const response = await run({ inputKind: "preset", presetKey: "feimao" });
    expect(await response?.json()).toMatchObject({
      format: "multi",
      name: "肥猫",
      preset: { key: "feimao", group: "肥猫", name: "肥猫", parser: "html-portal" },
      warnings: [expect.stringContaining("未自动递归")],
      entries: [
        { kind: "subscription", name: "肥猫主用", url: "https://cfg.example/main.json" },
        { kind: "subscription", name: "肥猫备用", url: "https://cfg.example/backup.gif" },
      ],
    });
    const targetCalls = vi.mocked(fetch).mock.calls
      .map(([input]) => String(input))
      .filter((url) => !url.startsWith("https://cloudflare-dns.com/"));
    expect(targetCalls).toEqual([httpPortal, httpsPortal]);
  });

  it("rejects missing or unknown preset keys before any fetch", async () => {
    await expect(run({ inputKind: "preset", presetKey: "missing" }))
      .rejects.toMatchObject({ status: 400, code: "invalid_preset_key" });
    await expect(run({ inputKind: "preset" }))
      .rejects.toMatchObject({ status: 400, code: "invalid_preset_key" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("recognizes a FatCat HTML portal returned by an ordinary URL and lists entries without recursion", async () => {
    const remoteUrl = "http://1.1.1.1/fatcat-alias";
    const html = [
      "<html><body>",
      '<button class="card-copy" data-copy="https://cfg.example/main-one.json"><h3>肥猫主用一</h3></button>',
      '<button class="card-copy" data-copy="https://cfg.example/main-two.json"><h3>肥猫主用二</h3></button>',
      '<button class="card-copy" data-copy="https://cfg.example/backup.gif"><h3>肥猫备用</h3></button>',
      '<button class="card-copy" data-copy="http://127.0.0.1/ignored"><h3>小盒子</h3></button>',
      "</body></html>",
    ].join("");
    vi.mocked(fetch).mockImplementation(async (request: RequestInfo | URL) => {
      if (String(request) === remoteUrl) {
        return new Response(html, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      throw new Error("unexpected fetch " + String(request));
    });
    const response = await run({ ...remote, remoteUrl });
    expect(await response?.json()).toMatchObject({
      format: "multi",
      name: "肥猫",
      warnings: [expect.stringContaining("未自动递归")],
      entries: [
        { kind: "subscription", name: "肥猫主用一", url: "https://cfg.example/main-one.json" },
        { kind: "subscription", name: "肥猫主用二", url: "https://cfg.example/main-two.json" },
        { kind: "subscription", name: "肥猫备用", url: "https://cfg.example/backup.gif" },
      ],
    });
    expect(vi.mocked(fetch).mock.calls.map(([input]) => String(input))).toEqual([remoteUrl]);
  });

  it("matches an https fixed host+path but fetches the requested https URL with the preset parser", async () => {
    const requested = "https://xhztv.top/4k.json";
    const text = [
      "// 4K 顶部注释",
      "{",
      '  // 注释里的孤立引号 " 不应影响后续字符串修复',
      '  "name": "HTTPS 4K",',
      '  "sites": [',
      '    {"name": "4K站点", "type": 1, "api": "https://1.1.1.1/provide/vod/", "ext": "第一行',
      '第二行"}',
      "  ]",
      "}",
    ].join("\n");
    vi.mocked(fetch).mockImplementation(async (request: RequestInfo | URL) => {
      const url = new URL(String(request));
      if (url.hostname === "cloudflare-dns.com") return dohResponse(url);
      if (url.href === requested) {
        return new Response(text, { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error("unexpected fetch " + url.href);
    });
    const response = await run({ ...remote, remoteUrl: requested });
    expect(await response?.json()).toMatchObject({
      format: "tvbox",
      name: "HTTPS 4K",
      preset: { key: "xiaohezi-4k", group: "小盒子", parser: "jsonc-loose-newlines" },
      entries: [{ kind: "cms", name: "4K站点" }],
    });
    const targetCalls = vi.mocked(fetch).mock.calls
      .map(([input]) => String(input))
      .filter((url) => !url.startsWith("https://cloudflare-dns.com/"));
    expect(targetCalls).toEqual([requested]);
    expect(targetCalls).not.toContain("http://xhztv.top/4k.json");
  });

  it("loads an HTTP child config returned by a multi-repo parent", async () => {
    const parent = "http://1.1.1.1/release/config";
    const child = "http://8.8.8.8/release/sub/config";
    vi.mocked(fetch).mockImplementation(async (request: RequestInfo | URL) => {
      const href = String(request);
      if (href === parent) return Response.json({ urls: [{ name: "child", url: child }] });
      if (href === child) {
        return Response.json({ sites: [{ name: "site", type: 1, api: "https://cms.example/api.php/provide/vod/" }] });
      }
      throw new Error("unexpected fetch " + href);
    });
    const parentResponse = await run({ ...remote, remoteUrl: parent });
    expect(await parentResponse?.json()).toMatchObject({
      entries: [{ kind: "subscription", name: "child", url: child }],
    });
    const childResponse = await run({ ...remote, remoteUrl: child });
    expect(await childResponse?.json()).toMatchObject({
      format: "tvbox",
      entries: [{ kind: "cms", name: "site" }],
    });
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([parent, child]);
  });

  it("converts a GitHub blob plugin page to Raw and returns read-only metadata", async () => {
    const blob = "https://github.com/leizhicheng00000/hghub-multi-source/blob/main/plugins/porna91.js";
    const raw = "https://raw.githubusercontent.com/leizhicheng00000/hghub-multi-source/main/plugins/porna91.js";
    const plugin = "export const meta = { id: 'porna91', name: '91Porna', version: '1.0.2', mature: true };";
    vi.mocked(fetch).mockImplementation(async input => {
      const url = String(input);
      if (url.startsWith("https://cloudflare-dns.com/")) return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
      return new Response(plugin, { status: 200, headers: { "content-type": "text/javascript" } });
    });
    const response = await run({ ...remote, remoteUrl: blob });
    expect(await response?.json()).toMatchObject({
      format: "hpp", singlePlugin: true, name: "91Porna", rawUrl: raw,
      entries: [{ kind: "hpp", id: "porna91", mature: true, url: raw, reason: expect.stringContaining("1.0.2") }],
      warnings: [expect.stringContaining("Raw")],
    });
    const requested = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(requested).toContain(raw);
    expect(requested).not.toContain(blob);
  });

  it("rejects incorrect payload types, restricted addresses and HTTP MacCMS endpoints", async () => {
    for (const input of [
      { inputKind: "upload", text: "unused" },
      { inputKind: "text", text: 4 },
      { inputKind: "url" },
      { ...remote, remoteUrl: "http://127.0.0.1/list" },
      { ...remote, remoteUrl: "https://127.0.0.1/list" },
    ]) await expect(run(input)).rejects.toMatchObject({ status: 400 });
    await expect(run({ ...remote, remoteUrl: "http://cms.example/api.php/provide/vod/" }))
      .rejects.toMatchObject({ status: 422, code: "invalid_subscription" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("applies the same byte limit to pasted and downloaded documents", async () => {
    const oversized = "x".repeat(1024 * 1024 + 1);
    await expect(run({ inputKind: "text", text: oversized })).rejects.toMatchObject({ status: 413 });
    vi.mocked(fetch).mockResolvedValueOnce(new Response(oversized));
    await expect(run(remote)).rejects.toMatchObject({ status: 413 });
  });
});

describe("subscription config HTTP policy", () => {
  it("revalidates every redirect hop and rejects a private IP before fetching it", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.redirect("http://8.8.8.8/first"))
      .mockResolvedValueOnce(Response.redirect("http://127.0.0.1/private"));
    await expect(run({ ...remote, remoteUrl: "http://1.1.1.1/config" }))
      .rejects.toMatchObject({ status: 400, code: "unsafe_source_url" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps HTTP available for the existing live playlist importer", async () => {
    const url = "http://1.1.1.1/list.txt";
    vi.mocked(fetch).mockResolvedValueOnce(new Response("content"));
    await expect(safeFetchText(url, { httpsOnly: true })).rejects.toMatchObject({ code: "unsafe_source_url" });
    await expect(safeFetchText(url)).resolves.toMatchObject({ finalUrl: url, text: "content" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("GitHub HPP preview", () => {
  const page = "https://github.com/example/media/blob/main/plugins/";
  const raw = "https://raw.githubusercontent.com/example/media/main/plugins/";
  it("converts the file page, drops page parameters, then resolves the index without reading child scripts", async () => {
    const calls: string[] = [];
    vi.mocked(fetch).mockImplementation(async input => {
      const url = String(input);
      if (url.startsWith("https://cloudflare-dns.com/")) return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
      calls.push(url);
      return Response.json([{ id: "demo", name: "Demo", file: "demo.js", enabled: false, mature: true }]);
    });
    const response = await run({ ...remote, remoteUrl: page + "_index.json?plain=1#L8" });
    expect(calls).toEqual([raw + "_index.json"]);
    expect(await response?.json()).toMatchObject({
      format: "hpp", rawUrl: raw + "_index.json",
      entries: [{ id: "demo", kind: "hpp", url: raw + "demo.js", enabled: false, mature: true }],
    });
  });
  it("explains repository links and rejects credentials before any request", async () => {
    await expect(run({ ...remote, remoteUrl: "https://github.com/example/media/tree/main" })).rejects.toThrow(/具体文件/);
    await expect(run({ ...remote, remoteUrl: page.replace("github.com", "user@github.com") })).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("TVBox JS Spider 静态能力路由", () => {
  it("只读取管理员提交的单个自有样本文档，返回阻塞能力而不执行脚本", async () => {
    const marker = "__ROUTE_TVBOX_SAMPLE_EXECUTED__";
    const store = globalThis as unknown as Record<string, unknown>;
    delete store[marker];
    const sample = [
      "var rule = {",
      "  title: '路由自有样本',",
      "  host: 'https://cms.example',",
      "  url: '/api.php/provide/vod/?ac=list&token=private',",
      "  一级: 'body a&&Text&&href',",
      "};",
      `globalThis.${marker} = true;`,
    ].join("\n");
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(sample, { status: 200, headers: { "content-type": "text/javascript" } }),
    );
    try {
      const response = await run({
        inputKind: "url",
        remoteUrl: "https://1.1.1.1/spider.js",
      });
      const data = await response?.json() as {
        entries: Array<{
          kind: string;
          url: string;
          manualConfirmation?: boolean;
          capability: { runtime: string; supported: boolean; host: string; blocker: string };
        }>;
      };
      expect(data).toMatchObject({
        format: "tvbox",
        name: "TVBox JS Spider",
        warnings: [expect.stringContaining("手动确认")],
      });
      const serialized = JSON.stringify(data);
      expect(serialized).not.toContain("private");
      expect(serialized).not.toContain("sample.invalid");
      expect(data.entries[0]).toMatchObject({
        kind: "unsupported",
        name: "路由自有样本",
        url: "",
        capability: { runtime: "tvbox-js", supported: false, host: "external" },
      });
      expect(data.entries[0].capability.blocker).toContain("HPP 1");
      expect(data.entries[1]).toMatchObject({
        kind: "cms",
        url: "https://cms.example/api.php/provide/vod/",
        manualConfirmation: true,
        capability: { runtime: "maccms", supported: true, host: "mytv" },
      });
      expect(data.entries[1].manualConfirmation).toBe(true);
      expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url)))
        .toEqual(["https://1.1.1.1/spider.js"]);
      expect(store[marker]).toBeUndefined();
    } finally {
      delete store[marker];
    }
  });
});
