import { beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({
  requireAuth: vi.fn(async () => ({ user: { id: "binding-user" }, session: { csrf_token: "csrf" } })),
  requireCsrf: vi.fn(async () => {}),
}));
vi.mock("../../src/worker/lib/session", () => session);

import { hghubRoutes } from "../../src/worker/routes/hghub";
import type { Env } from "../../src/worker/env";

function request(): Request {
  return new Request("https://mytv.test/api/hghub/providers", {
    method: "POST",
    headers: { cookie: "mytv_session=session", "x-csrf-token": "csrf", "content-type": "application/json" },
    body: "{}",
  });
}

function providersResponse(status = 200): Response {
  return new Response(JSON.stringify({ providers: [] }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  session.requireAuth.mockReset();
  session.requireAuth.mockResolvedValue({ user: { id: "binding-user" }, session: { csrf_token: "csrf" } });
  session.requireCsrf.mockReset();
  session.requireCsrf.mockResolvedValue();
});

describe("HGhub Service Binding", () => {
  it("prefers the binding, needs no Pages credentials, and sends only the binding contract", async () => {
    const binding = {
      fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe("https://hghub.internal/v1/providers");
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("manual");
        expect(JSON.parse(String(init?.body))).toEqual({});
        const headers = new Headers(init?.headers);
        expect([...headers.keys()].sort()).toEqual(["accept", "content-type", "x-mytv-catalog", "x-mytv-user"]);
        expect(headers.get("x-mytv-user")).toBe("binding-user");
        return providersResponse();
      }),
    } as unknown as Fetcher;
    const legacyFetch = vi.fn();
    const response = await hghubRoutes(request(), { HGHUB_BRIDGE: binding } as Env,
      "/api/hghub/providers", legacyFetch);
    expect(response?.status).toBe(200);
    expect(binding.fetch).toHaveBeenCalledTimes(1);
    expect(legacyFetch).not.toHaveBeenCalled();
  });

  it("keeps the legacy HTTPS path when no binding is configured", async () => {
    const legacyFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://legacy.example/v1/providers");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer legacy-token");
      return providersResponse();
    });
    const response = await hghubRoutes(request(), {
      HGHUB_URL: "https://legacy.example",
      HGHUB_TOKEN: "legacy-token",
    } as Env, "/api/hghub/providers", legacyFetch);
    expect(response?.status).toBe(200);
    expect(legacyFetch).toHaveBeenCalledTimes(1);
  });

  it("fails closed on binding exceptions and error responses without legacy fallback", async () => {
    const fallback = vi.fn();
    const thrownBinding = { fetch: vi.fn(async () => { throw new Error("binding unavailable"); }) } as unknown as Fetcher;
    const thrownEnv = { HGHUB_BRIDGE: thrownBinding, HGHUB_URL: "https://legacy.example", HGHUB_TOKEN: "legacy-token" } as Env;
    await expect(hghubRoutes(request(), thrownEnv, "/api/hghub/providers", fallback))
      .rejects.toMatchObject({ status: 502 });
    expect(fallback).not.toHaveBeenCalled();

    const rejectedBinding = { fetch: vi.fn(async () => providersResponse(503)) } as unknown as Fetcher;
    const rejectedEnv = { HGHUB_BRIDGE: rejectedBinding, HGHUB_URL: "https://legacy.example", HGHUB_TOKEN: "legacy-token" } as Env;
    await expect(hghubRoutes(request(), rejectedEnv, "/api/hghub/providers", fallback))
      .rejects.toMatchObject({ status: 502 });
    expect(fallback).not.toHaveBeenCalled();
  });

  it("enforces session authentication and CSRF before invoking the binding", async () => {
    const binding = { fetch: vi.fn(async () => providersResponse()) } as unknown as Fetcher;
    const env = { HGHUB_BRIDGE: binding } as Env;
    session.requireAuth.mockRejectedValueOnce(new Error("unauthorized"));
    await expect(hghubRoutes(request(), env, "/api/hghub/providers")).rejects.toThrow("unauthorized");
    expect(binding.fetch).not.toHaveBeenCalled();

    session.requireCsrf.mockRejectedValueOnce(new Error("csrf failed"));
    await expect(hghubRoutes(request(), env, "/api/hghub/providers")).rejects.toThrow("csrf failed");
    expect(binding.fetch).not.toHaveBeenCalled();
  });
});
