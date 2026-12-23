import { describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({
  requireAuth: vi.fn(async () => ({ user: { id: "user-1" }, session: { csrf_token: "csrf" } })),
  requireCsrf: vi.fn(async () => {}),
}));
vi.mock("../../src/worker/lib/session", () => session);

import { hghubRoutes } from "../../src/worker/routes/hghub";
import type { Env } from "../../src/worker/env";

const resolveBody = {
  provider: "demo",
  mediaId: "media_handle_123456",
  playlistId: "playlist_handle_123456",
  episodeId: "episode_handle_123456",
};

function request() {
  return new Request("https://mytv.example/api/hghub/resolve", {
    method: "POST",
    headers: {
      cookie: "mytv_session=test",
      "x-csrf-token": "csrf",
      "content-type": "application/json",
    },
    body: JSON.stringify(resolveBody),
  });
}

function bridgeWith(response: Response) {
  return {
    HGHUB_BRIDGE: { fetch: vi.fn(async () => response) },
  } as unknown as Env;
}

describe("HGhub bridge resolve reasons", () => {
  it.each([
    ["host_not_allowed", "hghub_host_not_allowed", "视频地址的域名未获允许，无法直连播放"],
    ["dns_failed", "hghub_dns_failed", "视频域名解析失败，请稍后重试或切换线路"],
    ["unsafe_address", "hghub_unsafe_address", "视频地址指向受限网络，已拒绝播放"],
    ["unsupported", "hghub_unsupported", "该资源暂不支持直连，请切换来源"],
  ])("maps %s to a fixed public error", async (upstreamCode, code, message) => {
    const response = new Response(JSON.stringify({
      error: { code: upstreamCode, message: "sensitive upstream diagnostic" },
    }), { status: 422 });
    await expect(hghubRoutes(request(), bridgeWith(response), "/api/hghub/resolve"))
      .rejects.toMatchObject({ status: 422, code, message });
  });

  it.each(["legacy_failure", "constructor", "toString", "__proto__"])(
    "keeps unknown or inherited mapping key %s on the legacy fallback",
    async (upstreamCode) => {
      const response = new Response(JSON.stringify({
        error: { code: upstreamCode, message: "sensitive upstream diagnostic" },
      }), { status: 422 });
      await expect(hghubRoutes(request(), bridgeWith(response), "/api/hghub/resolve"))
        .rejects.toMatchObject({
          status: 422,
          code: "hghub_unsupported",
          message: "该资源暂不支持直连，请切换来源",
        });
    },
  );

  it.each([
    [400, 400, "hghub_expired"],
    [429, 429, "hghub_busy"],
  ])("cancels the %i upstream body before returning its fixed error", async (upstreamStatus, status, code) => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const response = new Response(body, { status: upstreamStatus });

    await expect(hghubRoutes(request(), bridgeWith(response), "/api/hghub/resolve"))
      .rejects.toMatchObject({ status, code });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("rejects oversized 422 JSON without reflecting any upstream text", async () => {
    const response = new Response(JSON.stringify({
      error: { code: "host_not_allowed", diagnostic: "x".repeat(256 * 1024) },
    }), { status: 422 });
    await expect(hghubRoutes(request(), bridgeWith(response), "/api/hghub/resolve"))
      .rejects.toMatchObject({
        status: 502,
        code: "hghub_invalid_response",
        message: "HGhub 服务返回的数据无效",
      });
  });
});
