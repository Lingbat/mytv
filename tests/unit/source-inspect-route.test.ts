import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import { safeFetchText } from "../../src/worker/lib/safe-fetch";
import { sourcesRoutes } from "../../src/worker/routes/sources";

const path = "/api/admin/sources/inspect";
const remote = { inputKind: "url", remoteUrl: "https://1.1.1.1/index.json" };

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

  it("rejects incorrect payload types, non-HTTPS URLs and restricted addresses", async () => {
    for (const input of [
      { inputKind: "upload", text: "unused" },
      { inputKind: "text", text: 4 },
      { inputKind: "url" },
      { ...remote, remoteUrl: "http://repo.example/index.json" },
      { ...remote, remoteUrl: "https://127.0.0.1/list" },
    ]) await expect(run(input)).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("applies the same byte limit to pasted and downloaded documents", async () => {
    const oversized = "x".repeat(1024 * 1024 + 1);
    await expect(run({ inputKind: "text", text: oversized })).rejects.toMatchObject({ status: 413 });
    vi.mocked(fetch).mockResolvedValueOnce(new Response(oversized));
    await expect(run(remote)).rejects.toMatchObject({ status: 413 });
  });
});

describe("safeFetchText HTTPS policy", () => {
  it.each(["http://repo.example/list.json", "https://192.168.1.1/list.json"])(
    "rejects a later redirect to %s before resolving or fetching it", async location => {
      vi.mocked(fetch)
        .mockResolvedValueOnce(Response.redirect("https://8.8.8.8/first"))
        .mockResolvedValueOnce(Response.redirect(location));
      await expect(run(remote)).rejects.toMatchObject({ code: "unsafe_source_url" });
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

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
