import { describe, expect, it } from "vitest";
// @ts-expect-error JavaScript build helper has no generated TypeScript declaration.
import { withHghubMediaHosts, withBetaMediaHosts } from "../../scripts/hghub-csp.mjs";

const BASE = "/*\n  Content-Security-Policy: default-src 'self'; media-src 'self' blob:; connect-src 'self'; object-src 'none'\n*/\n";

describe("HGhub media CSP", () => {
  it("preserves the same-origin policy for empty or absent configuration", () => {
    expect(withHghubMediaHosts(BASE, "")).toBe(BASE);
    expect(withHghubMediaHosts(BASE, "   ")).toBe(BASE);
    expect(withHghubMediaHosts(BASE)).toBe(BASE);
  });

  it("adds only exact HTTPS domain origins and deduplicates case-insensitively", () => {
    const result = withHghubMediaHosts(BASE, "Media.Example.com, cdn.example.net,media.example.com");
    expect(result).toContain("media-src 'self' blob: https://media.example.com https://cdn.example.net;");
    expect(result).toContain("connect-src 'self' https://media.example.com https://cdn.example.net;");
    expect(result.match(/https:\/\/media\.example\.com/g)).toHaveLength(2);
  });

  it.each([
    "*.example.com",
    "https://media.example.com",
    "media.example.com:443",
    "127.0.0.1",
    "media.example.com; script-src 'unsafe-inline'",
    "media.example.com\nContent-Security-Policy: default-src *",
    "media.local",
    "media.internal",
    "media.example.com,,cdn.example.net",
  ])("rejects unsafe host configuration %s", (hosts) => {
    expect(() => withHghubMediaHosts(BASE, hosts)).toThrow();
  });

  it("rejects an unexpected source rule and excessive CSP line length", () => {
    expect(() => withHghubMediaHosts("Content-Security-Policy: default-src 'self'", "media.example.com")).toThrow(/Unexpected media policy/);
    const hosts = Array.from({ length: 20 }, (_, index) => `${"a".repeat(60)}${index}.example.com`).join(",");
    expect(() => withHghubMediaHosts(BASE, hosts)).toThrow(/too long/);
    const oversizedLine = `Content-Security-Policy: ${"x".repeat(4090)}; ${"media-src 'self' blob:; connect-src 'self';"}`;
    expect(() => withHghubMediaHosts(oversizedLine, "media.example.com")).toThrow(/line is too long/);
  });
});

it("pins both beta directives without a dashboard variable", () => {
  const result = withBetaMediaHosts(BASE);
  for (const host of "akua.girigirilove.com,omts.tc.qq.com,svip.tyghyj.com,v11.wsyzym3u8.com,v13.wsyzym3u8.com,v14.wsyzym3u8.com,v5.wsyzyts.vip,v13.wsyzyts.vip,v14.wsyzyts.vip,v15.wsyzym3u8.com,v15.wsyzyts.vip,jimaoys96.com,vod.ffzy-plays50.com".split(",")) {
    expect(result.split("https://" + host)).toHaveLength(3);
  }
  expect(result).not.toContain("https://*");
  expect(() => withBetaMediaHosts(BASE + BASE)).toThrow();
  expect(() => withBetaMediaHosts(BASE.replace("media-src", "missing"))).toThrow();
});
