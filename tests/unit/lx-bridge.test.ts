import { describe, expect, it, vi } from "vitest";
// @ts-expect-error Deployment template is plain ESM and intentionally has no declaration file.
import { handleRequest } from "../../deploy/lx-bridge/src/index.mjs";

const TOKEN = `test-token-${"a".repeat(40)}`;

interface BridgeEnv {
  LX_TOKEN?: string;
  LX_VPC?: {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response;
  };
}

function jsonResponse(body: unknown, status = 200, contentType = "application/json; charset=utf-8"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": contentType },
  });
}

function envWith(
  upstream: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response,
): BridgeEnv {
  return {
    LX_TOKEN: TOKEN,
    LX_VPC: { fetch: vi.fn(upstream) },
  };
}

function request(
  path: string,
  init: {
    method?: string;
    body?: string;
    headers?: Record<string, string>;
    host?: string;
  } = {},
): Request {
  const host = init.host || "lx-resolver.internal";
  const headers = new Headers(init.headers || {});
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  if (!headers.has("x-mytv-user")) headers.set("x-mytv-user", "user-1");
  return new Request(`https://${host}${path}`, {
    method: init.method || "GET",
    headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}

function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return request(path, {
    method: "POST",
    body: JSON.stringify(body),
    headers,
  });
}

describe("LX Bridge Worker template", () => {
  it("maps GET /v1/health and /v1/scripts to ECS paths with the Worker secret", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const env = envWith((input, init) => {
      calls.push({ url: String(input), init });
      const upstream = new URL(String(input)).pathname;
      return jsonResponse(upstream === "/health"
        ? { ok: true, service: "mytv-lx-resolver", scripts: 2 }
        : { ok: true, scripts: [] });
    });

    const health = await handleRequest(request("/v1/health"), env);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, service: "mytv-lx-resolver" });
    expect(health.headers.get("cache-control")).toBe("no-store");

    const scripts = await handleRequest(request("/v1/scripts"), env);
    expect(scripts.status).toBe(200);
    expect(await scripts.json()).toEqual({ ok: true, scripts: [] });

    expect(calls.map((call) => call.url)).toEqual([
      "http://localhost:17895/health",
      "http://localhost:17895/scripts",
    ]);
    for (const call of calls) {
      const headers = new Headers(call.init?.headers);
      expect(call.init?.method).toBe("GET");
      expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(headers.get("x-mytv-user")).toBe("user-1");
      expect(headers.get("cookie")).toBeNull();
    }
  });

  it("maps POST /v1/* to ECS JSON paths and replaces untrusted credentials", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const env = envWith(async (input, init) => {
      seen.push({ url: String(input), init });
      return jsonResponse({ ok: true, echoed: JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) });
    });

    for (const [ingress, upstream, payload] of [
      ["/v1/search", "/search", { protocol: "lx", platform: "kw", keyword: "晴天", page: 1 }],
      ["/v1/entity", "/entity", { protocol: "musicfree", platform: "qishui", entityType: "sheet", entityId: "sheet-1", page: 1, musicInfo: { sheetId: "sheet-1" } }],
      ["/v1/audio-info", "/audio-info", { protocol: "musicfree", platform: "qishui", quality: "320k", musicInfo: { songId: "1" } }],
      ["/v1/resolve", "/resolve", { protocol: "musicfree", platform: "qishui", musicInfo: { id: "1" } }],
      ["/v1/lyric", "/lyric", { protocol: "lx", platform: "kw", musicInfo: { id: "1" } }],
      ["/v1/top-lists", "/top-lists", { protocol: "musicfree", platform: "tx" }],
      ["/v1/top-list-detail", "/top-list-detail", { protocol: "musicfree", platform: "tx", musicInfo: { id: "chart-1" } }],
      ["/v1/recommend-tags", "/recommend-tags", { protocol: "musicfree", platform: "tx" }],
      ["/v1/recommend-sheets", "/recommend-sheets", { protocol: "musicfree", platform: "tx", tag: { id: "hot", title: "热门" }, page: 1 }],
      ["/v1/hot-search", "/hot-search", { protocol: "musicfree", platform: "tx" }],
    ] as const) {
      const response = await handleRequest(post(ingress, payload, {
        authorization: "Bearer attacker-token",
        cookie: "session=private-cookie",
      }), env);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, echoed: payload });
      const last = seen.at(-1)!;
      expect(last.url).toBe(`http://localhost:17895${upstream}`);
      expect(last.init?.method).toBe("POST");
      const headers = new Headers(last.init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(headers.get("x-mytv-user")).toBe("user-1");
      expect(headers.get("cookie")).toBeNull();
      expect(headers.get("content-type")).toBe("application/json");
      expect(last.init?.redirect).toBe("manual");
      expect(last.init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("enforces the private ingress host, path whitelist, methods, and no query strings", async () => {
    const fetchMock = vi.fn();
    const env: BridgeEnv = { LX_TOKEN: TOKEN, LX_VPC: { fetch: fetchMock } };

    expect((await handleRequest(request("/v1/health", { host: "evil.internal" }), env)).status).toBe(404);
    expect((await handleRequest(request("/search", { method: "POST", body: "{}" }), env)).status).toBe(404);
    expect((await handleRequest(request("/v1/search?q=secret", { method: "POST", body: "{}" }), env)).status).toBe(404);
    expect((await handleRequest(request("/v1/health", { method: "POST", body: "{}" }), env)).status).toBe(405);
    expect((await handleRequest(request("/v1/entity"), env)).status).toBe(405);
    expect((await handleRequest(request("/v1/audio-info"), env)).status).toBe(405);
    expect((await handleRequest(request("/v1/top-lists"), env)).status).toBe(405);
    expect((await handleRequest(request("/v1/hot-search"), env)).status).toBe(405);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires x-mytv-user and rejects invalid JSON, compression, and oversized requests", async () => {
    const fetchMock = vi.fn();
    const env: BridgeEnv = { LX_TOKEN: TOKEN, LX_VPC: { fetch: fetchMock } };

    const missingUser = new Request("https://lx-resolver.internal/v1/health");
    expect((await handleRequest(missingUser, env)).status).toBe(401);

    const badUser = new Request("https://lx-resolver.internal/v1/health", {
      headers: { "x-mytv-user": "bad/user" },
    });
    expect((await handleRequest(badUser, env)).status).toBe(401);

    const wrongType = await handleRequest(request("/v1/search", {
      method: "POST",
      body: "{}",
      headers: { "content-type": "text/plain" },
    }), env);
    expect(wrongType.status).toBe(400);

    const nonObject = await handleRequest(request("/v1/search", { method: "POST", body: "[]" }), env);
    expect(nonObject.status).toBe(400);

    const compressed = await handleRequest(request("/v1/search", {
      method: "POST",
      body: "{}",
      headers: { "content-encoding": "gzip" },
    }), env);
    expect(compressed.status).toBe(400);

    const tooLarge = await handleRequest(post("/v1/search", { keyword: "x".repeat(1024 * 1024) }), env);
    expect(tooLarge.status).toBe(413);
    const discoveryTooLarge = await handleRequest(post("/v1/top-list-detail", {
      protocol: "musicfree",
      platform: "tx",
      musicInfo: { blob: "x".repeat(1024 * 1024) },
    }), env);
    expect(discoveryTooLarge.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed when the Worker secret or VPC binding is missing", async () => {
    expect((await handleRequest(request("/v1/health"), {})).status).toBe(503);
    expect((await handleRequest(request("/v1/health"), { LX_TOKEN: "short", LX_VPC: { fetch: vi.fn() } })).status).toBe(503);
    expect((await handleRequest(request("/v1/health"), { LX_TOKEN: TOKEN })).status).toBe(503);
  });

  it("maps timeout, binding failures, redirects, and upstream auth failures safely", async () => {
    const timeout = await handleRequest(request("/v1/health"), envWith(() => {
      throw Object.assign(new Error("private timeout detail"), { name: "TimeoutError" });
    }));
    expect(timeout.status).toBe(504);
    expect(await timeout.json()).toMatchObject({ ok: false, code: "timeout" });

    const failure = await handleRequest(request("/v1/health"), envWith(() => {
      throw new Error(`binding failure with ${TOKEN}`);
    }));
    expect(failure.status).toBe(502);
    expect(await failure.text()).not.toContain(TOKEN);

    const redirect = await handleRequest(request("/v1/health"), envWith(() => new Response(null, {
      status: 302,
      headers: { location: "https://example.invalid/private" },
    })));
    expect(redirect.status).toBe(502);
    expect(redirect.headers.get("location")).toBeNull();

    const upstreamAuth = await handleRequest(request("/v1/health"), envWith(() => jsonResponse(
      { ok: false, code: "unauthorized", message: "private upstream detail" },
      401,
    )));
    expect(upstreamAuth.status).toBe(502);
    expect(await upstreamAuth.text()).not.toContain("private upstream detail");

    const upstreamTimeout = await handleRequest(request("/v1/health"), envWith(() => jsonResponse(
      { ok: false, code: "timeout" },
      504,
    )));
    expect(upstreamTimeout.status).toBe(504);
    expect(await upstreamTimeout.json()).toMatchObject({ ok: false, code: "timeout" });

    const upstreamResolveFailed = await handleRequest(request("/v1/search", {
      method: "POST",
      body: "{}",
    }), envWith(() => jsonResponse(
      { ok: false, code: "resolve_failed", message: "所有音源解析失败" },
      502,
    )));
    expect(upstreamResolveFailed.status).toBe(502);
    expect(await upstreamResolveFailed.json()).toMatchObject({ ok: false, code: "resolve_failed" });
  });

  it("preserves safe 4xx JSON and caps or rejects invalid upstream responses", async () => {
    const noSource = await handleRequest(request("/v1/search", { method: "POST", body: "{}" }), envWith(() => jsonResponse(
      { ok: false, code: "no_source", message: "未找到匹配的已启用脚本" },
      404,
    )));
    expect(noSource.status).toBe(404);
    expect(await noSource.json()).toMatchObject({ ok: false, code: "no_source" });

    const nonJson = await handleRequest(request("/v1/health"), envWith(() => jsonResponse(
      { ok: true },
      200,
      "text/html",
    )));
    expect(nonJson.status).toBe(502);
    expect(await nonJson.json()).toMatchObject({ ok: false, code: "upstream_invalid_response" });

    const declaredTooLarge = await handleRequest(request("/v1/health"), envWith(() => new Response(
      JSON.stringify({ ok: true }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-length": String(4 * 1024 * 1024 + 1),
        },
      },
    )));
    expect(declaredTooLarge.status).toBe(502);
    expect(await declaredTooLarge.json()).toMatchObject({ ok: false, code: "upstream_response_too_large" });

    const streamedTooLarge = await handleRequest(request("/v1/health"), envWith(() => new Response(
      JSON.stringify({ ok: true, data: "x".repeat(4 * 1024 * 1024) }),
      { status: 200, headers: { "content-type": "application/json" } },
    )));
    expect(streamedTooLarge.status).toBe(502);
    expect(await streamedTooLarge.json()).toMatchObject({ ok: false, code: "upstream_response_too_large" });
  });
});
