import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
// @ts-expect-error JavaScript validation helper has no generated TypeScript declaration.
import { validateHghubDomains } from "../../scripts/check-hghub-domains.mjs";

const configFile = fileURLToPath(new URL("../../scripts/hghub-domains.json", import.meta.url));

describe("HGhub unified media domain config", () => {
  it("validates the reviewed 14-host beta set and Pianku roots", async () => {
    const config = JSON.parse(await readFile(configFile, "utf8"));
    expect(validateHghubDomains(config).betaCspHosts).toHaveLength(14);
    expect(config.privateMediaHosts["private-09"]).toEqual(["2612.v155p.com"]);
    expect(Object.values(config.ecsMediaHosts).flat()).not.toContain("2612.v155p.com");
    expect(config.ecsMediaHosts["jisu.source"]).toEqual(["svip.tyghyj.com"]);
    expect(config.ecsMediaHosts["girigiri.source"]).toEqual(["akua.girigirilove.com"]);
    expect(config.ecsMediaHosts["pianku.source"]).toHaveLength(5);
    expect(config.ecsMediaHosts["pianku.source"]).toEqual(expect.arrayContaining([
      "v11.wsyzym3u8.com",
      "v13.wsyzym3u8.com",
      "v14.wsyzym3u8.com",
      "v15.wsyzym3u8.com",
      "jimaoys96.com",
    ]));
  });

  it("rejects wildcards, duplicates, and ECS hosts outside the B allowlist", () => {
    const base = {
      version: 1,
      betaCspHosts: ["media.example.com", "cdn.example.com"],
      ecsMediaHosts: { "pianku.source": ["media.example.com"] },
    };
    expect(() => validateHghubDomains({ ...base, betaCspHosts: ["*.example.com"] })).toThrow();
    expect(() => validateHghubDomains({ ...base, betaCspHosts: Array(14).fill("media.example.com") })).toThrow();
    expect(() => validateHghubDomains({
      ...base,
      betaCspHosts: [
        "media.example.com", "cdn.example.com", "v11.wsyzym3u8.com", "v13.wsyzym3u8.com",
        "v14.wsyzym3u8.com", "v15.wsyzym3u8.com", "jimaoys96.com", "a.example.com",
        "b.example.com", "c.example.com", "d.example.com", "e.example.com", "f.example.com", "g.example.com",
      ],
      ecsMediaHosts: { "pianku.source": ["media.example.com", "outside.example.com"] },
    })).toThrow(/missing from betaCspHosts/);
  });
});
