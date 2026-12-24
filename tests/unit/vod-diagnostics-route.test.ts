import { describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";

const checkVod = vi.hoisted(() => vi.fn());
vi.mock("../../src/worker/lib/vod-check", () => ({ checkVod }));

import worker from "../../src/worker/index";

describe("retired standalone VOD diagnostics route", () => {
  it("rejects the legacy POST at Worker dispatch without invoking checkVod", async () => {
    checkVod.mockReset();
    const response = await worker.fetch(new Request(
      "https://mytv.test/api/admin/vod-sources/check",
      {
        method: "POST",
        headers: {
          cookie: "mytv_session=old-admin-session",
          "x-csrf-token": "old-csrf",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          url: "https://cms.example/api.php/provide/vod/",
          keyword: "测试影片",
        }),
      },
    ), {} as Env);

    expect(response.status).toBe(405);
    expect(checkVod).not.toHaveBeenCalled();
  });
});
