import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/worker/env";
import pilotWorker from "../../src/worker/index-pilot";

const WINDOW = "w-0123456789ab";

let lines: string[] = [];

function events(): any[] {
  return lines.map((line) => JSON.parse(line));
}

afterEach(() => {
  vi.restoreAllMocks();
  lines = [];
});

describe("pilot Worker legacy /p observer injection", () => {
  it("routes /p with an optional observer through proxyRoutes without mutating env", async () => {
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      expect(args).toHaveLength(1);
      lines.push(String(args[0]));
    });
    const rawEnv = {
      MYTV_EGRESS_WINDOW: WINDOW,
      DB: {},
    };
    const env = rawEnv as unknown as Env;
    const response = await pilotWorker.fetch(
      new Request("https://mytv.test/p/"),
      env,
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json() as any;
    expect(body).toMatchObject({ error: { code: "not_found" } });
    expect(body).not.toHaveProperty("version");
    expect(rawEnv.MYTV_EGRESS_WINDOW).toBe(WINDOW);
    expect(Object.keys(rawEnv).sort()).toEqual(["DB", "MYTV_EGRESS_WINDOW"]);

    const parsed = events();
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual({
      schema: "mytv.egress.v1",
      window: WINDOW,
      layer: "worker",
      kind: "media",
      requests: 0,
      bytes: 0,
      blocked: 1,
    });
  });

  it("stays silent and preserves the existing 404 contract when no window is configured", async () => {
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(String(args[0]));
    });
    const env = { DB: {} } as unknown as Env;
    const response = await pilotWorker.fetch(
      new Request("https://mytv.test/p/"),
      env,
    );
    expect(response.status).toBe(404);
    const body = await response.json() as any;
    expect(body).toMatchObject({ error: { code: "not_found" } });
    expect(lines).toEqual([]);
  });
});
