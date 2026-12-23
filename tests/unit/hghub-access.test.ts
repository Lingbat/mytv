import { beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({
  requireAuth: vi.fn(async () => ({ user: { id: "access-user" }, session: { csrf_token: "csrf" } })),
  requireCsrf: vi.fn(async () => {}),
}));
vi.mock("../../src/worker/lib/session", () => session);

import { hghubRoutes } from "../../src/worker/routes/hghub";
import type { Env } from "../../src/worker/env";

const baseEnv = {
  HGHUB_URL: "https://service.example",
  HGHUB_TOKEN: "gateway-bearer-token",
} as Env;

function request(extraHeaders: Record<string, string> = {}): Request {
  return new Request("https://mytv.test/api/hghub/providers", {
    method: "POST",
    headers: {
      cookie: "mytv_session=user-session",
      "content-type": "application/json",
      "x-csrf-token": "csrf",
      ...extraHeaders,
    },
    body: "{}",
  });
}

function okProviders(): Response {
  return new Response(JSON.stringify({ providers: [] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  session.requireAuth.mockClear();
  session.requireCsrf.mockClear();
});

describe("HGhub Cloudflare Access service token", () => {
  it("forwards the paired service token and only gateway-owned headers", async () => {
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      const headers = new Headers(init?.headers);
      expect(headers.get("cf-access-client-id")).toBe("service-client-id");
      expect(headers.get("cf-access-client-secret")).toBe("service-client-secret");
      expect(headers.get("authorization")).toBe("Bearer gateway-bearer-token");
      expect(headers.get("x-mytv-user")).toBe("access-user");
      expect([...headers.keys()].sort()).toEqual([
        "accept",
        "authorization",
        "cf-access-client-id",
        "cf-access-client-secret",
        "content-type",
        "x-mytv-user",
      ]);
      return okProviders();
    });
    const response = await hghubRoutes(request({
      "cf-access-client-id": "attacker-id",
      "cf-access-client-secret": "attacker-secret",
      authorization: "Bearer attacker-token",
      "x-mytv-user": "attacker-user",
      "x-forwarded-for": "192.0.2.1",
    }), {
      ...baseEnv,
      HGHUB_ACCESS_CLIENT_ID: "service-client-id",
      HGHUB_ACCESS_CLIENT_SECRET: "service-client-secret",
    }, "/api/hghub/providers", fetcher);
    expect(response?.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    { HGHUB_ACCESS_CLIENT_ID: "", HGHUB_ACCESS_CLIENT_SECRET: "  " },
    { HGHUB_ACCESS_CLIENT_ID: "only-id" },
    { HGHUB_ACCESS_CLIENT_SECRET: "only-secret" },
    { HGHUB_ACCESS_CLIENT_ID: "   ", HGHUB_ACCESS_CLIENT_SECRET: "only-secret" },
  ])("fails closed when Access credentials are not configured as a nonempty pair", async (partial) => {
    const fetcher = vi.fn();
    await expect(hghubRoutes(request(), { ...baseEnv, ...partial } as Env,
      "/api/hghub/providers", fetcher)).rejects.toMatchObject({ status: 503 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not follow redirects and fails closed on Access rejection", async () => {
    const redirect = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      return new Response(null, { status: 302, headers: { location: "https://attacker.example/collect" } });
    });
    await expect(hghubRoutes(request(), {
      ...baseEnv,
      HGHUB_ACCESS_CLIENT_ID: "service-client-id",
      HGHUB_ACCESS_CLIENT_SECRET: "service-client-secret",
    }, "/api/hghub/providers", redirect)).rejects.toMatchObject({ status: 502 });
    expect(redirect).toHaveBeenCalledTimes(1);

    const denied = vi.fn(async () => new Response("Access denied", { status: 403 }));
    await expect(hghubRoutes(request(), {
      ...baseEnv,
      HGHUB_ACCESS_CLIENT_ID: "service-client-id",
      HGHUB_ACCESS_CLIENT_SECRET: "service-client-secret",
    }, "/api/hghub/providers", denied)).rejects.toMatchObject({ status: 502 });
    expect(denied).toHaveBeenCalledTimes(1);
  });
});
