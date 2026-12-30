import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "esbuild";
import { EGRESS_OBSERVATION_SCOPE } from "../../src/worker/lib/pilot-telemetry";

const ROOT = process.cwd();
const WINDOW = "w-0123456789ab";

async function bundleInMemory(entry: string): Promise<string> {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: [resolve(ROOT, entry)],
    bundle: true,
    write: false,
    external: ["cloudflare:sockets"],
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
    target: "es2022",
    minify: false,
    legalComments: "none",
    logLevel: "silent",
  });
  expect(result.outputFiles).toHaveLength(1);
  return result.outputFiles[0].text;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("G9 egress collection build boundary", () => {
  it("keeps collection logic out of the normal Worker bundle while including it in the isolated pilot bundle", async () => {
    const normal = await bundleInMemory("src/worker/index.ts");
    expect(normal).not.toContain("mytv.egress.v1");
    expect(normal).not.toContain("MYTV_EGRESS_WINDOW");
    expect(normal).not.toContain("createProxyEgressObserver");
    expect(normal).not.toContain("createEgressObserver");
    expect(normal).not.toContain("createEgressEvent");
    expect(normal).not.toContain("attachWorkerControlSelfTestTelemetry");
    expect(normal).not.toContain("wrapObservedResponseBody");
    expect(normal).not.toContain("EGRESS_OBSERVATION_SCOPE");

    const pilot = await bundleInMemory("src/worker/index-pilot.ts");
    expect(pilot).toContain("mytv.egress.v1");
    expect(pilot).toContain("MYTV_EGRESS_WINDOW");
    expect(pilot).toContain("attachWorkerControlSelfTestTelemetry");
  });

  it("records the narrow observation scope and does not claim safe-fetch or radio-health coverage", () => {
    expect(EGRESS_OBSERVATION_SCOPE).toEqual({
      workerMedia: ["proxy.requestMedia.http", "proxy.fetchMedia.socket", "proxy.fetchHppMedia.http"],
      workerControlSelfTestOnly: ["/api/v2"],
      workerNotCovered: ["safe-fetch", "hpp-net-doh", "radio-health", "d1", "assets", "other-worker-routes"],
      bytesMeaning: "observed-response-body-bytes-only-not-total-network-egress",
    });

    // Normal Worker graph must not import the collector, directly or indirectly.
    for (const file of [
      "src/worker/index.ts",
      "src/worker/routes/proxy.ts",
      "src/worker/lib/ip-media.ts",
    ]) {
      const text = readFileSync(resolve(ROOT, file), "utf8");
      expect(text, file).not.toMatch(/pilot-telemetry/);
      expect(text, file).not.toContain("MYTV_EGRESS_WINDOW");
      expect(text, file).not.toContain("mytv.egress.v1");
    }

    // Explicitly out-of-scope modules must stay free of collection logic.
    for (const file of [
      "src/worker/lib/safe-fetch.ts",
      "src/worker/lib/radio-health.ts",
      "src/worker/lib/hpp-net.ts",
    ]) {
      const text = readFileSync(resolve(ROOT, file), "utf8");
      expect(text, file).not.toContain("pilot-telemetry");
      expect(text, file).not.toContain("MYTV_EGRESS_WINDOW");
      expect(text, file).not.toContain("mytv.egress.v1");
    }
  });

  it("keeps the normal Worker silent and old /p behavior compatible even with the window variable present", async () => {
    const { default: normalWorker } = await import("../../src/worker/index");
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(String(args[0]));
    });

    const withWindow = {
      DB: {},
      MYTV_EGRESS_WINDOW: WINDOW,
    } as unknown as Parameters<typeof normalWorker.fetch>[1];
    const withoutWindow = { DB: {} } as unknown as Parameters<typeof normalWorker.fetch>[1];

    const legacyA = await normalWorker.fetch(new Request("https://mytv.test/p/"), withWindow);
    const legacyB = await normalWorker.fetch(new Request("https://mytv.test/p/"), withoutWindow);
    expect(legacyA.status).toBe(404);
    expect(legacyB.status).toBe(404);
    expect(await legacyA.json()).toEqual(await legacyB.json());
    expect((await normalWorker.fetch(
      new Request("https://mytv.test/api/v2/playback/plans", {
        method: "POST",
        headers: { origin: "https://mytv.test", "content-type": "application/json" },
        body: "{}",
      }),
      withWindow,
    )).status).toBe(404);
    expect(logs).toEqual([]);
  });
});
