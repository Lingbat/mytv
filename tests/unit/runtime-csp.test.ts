import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  RUNTIME_CSP_BASELINE,
  RUNTIME_CSP_MAX_ORIGINS,
  normalizeRuntimeCspOrigin,
  withRuntimeStrictDirectCsp,
} from "../../src/worker/lib/runtime-csp";

function cspTokens(policy: string, directive: string): string[] {
  const rule = policy
    .split(";")
    .map(value => value.trim())
    .find(value => value.split(/\s+/)[0]?.toLowerCase() === directive);
  expect(rule).toBeDefined();
  return rule!.split(/\s+/).slice(1);
}

function otherDirectives(policy: string): string[] {
  return policy
    .split(";")
    .map(value => value.trim())
    .filter(Boolean)
    .filter(rule => !/^(?:media-src|connect-src)(?:\s|$)/i.test(rule));
}

describe("runtime strict-direct CSP", () => {
  it("uses the same baseline as public/_headers and injects exact HTTPS origins into both directives", () => {
    const headers = readFileSync("public/_headers", "utf8");
    const baselineLine = headers.split(/\r?\n/)
      .find(line => /^\s*Content-Security-Policy:/i.test(line));
    expect(baselineLine).toBeDefined();
    expect(RUNTIME_CSP_BASELINE).toBe(baselineLine!.slice(baselineLine!.indexOf(":") + 1).trim());

    const buildTime = RUNTIME_CSP_BASELINE
      .replace("media-src 'self' blob:;", "media-src 'self' blob: https://build.example;")
      .replace("connect-src 'self';", "connect-src 'self' https://build.example;");
    const updated = withRuntimeStrictDirectCsp(buildTime, [
      "CDN.Example",
      "cdn.example",
      "media.example",
    ]);

    expect(cspTokens(updated, "media-src")).toEqual([
      "'self'", "blob:", "https://build.example", "https://cdn.example", "https://media.example",
    ]);
    expect(cspTokens(updated, "connect-src")).toEqual([
      "'self'", "https://build.example", "https://cdn.example", "https://media.example",
    ]);
    expect(otherDirectives(updated)).toEqual(otherDirectives(buildTime));
    expect(updated).not.toContain("https://*");
  });

  it("rejects wildcard, malformed, private and injected host values", () => {
    const invalid: unknown[] = [
      "*.example.com",
      "https://cdn.example",
      "cdn.example/path",
      "cdn.example:443",
      "127.0.0.1",
      "localhost",
      "cdn.example; script-src *",
      "cdn.example\nX-Test: yes",
      "cdn.example,other.example",
      "cdn.example\r",
      "user@cdn.example",
      "",
      null,
      undefined,
    ];
    for (const host of invalid) {
      expect(normalizeRuntimeCspOrigin(host)).toBeNull();
      expect(withRuntimeStrictDirectCsp(RUNTIME_CSP_BASELINE, [host])).toBe(RUNTIME_CSP_BASELINE);
    }
  });

  it("caps runtime origins at 80 (20 sources × 4 hosts) and deduplicates exact hosts", () => {
    const hosts = Array.from({ length: 85 }, (_, index) => `cdn${index}.example`);
    const updated = withRuntimeStrictDirectCsp(RUNTIME_CSP_BASELINE, hosts);
    const mediaOrigins = cspTokens(updated, "media-src").filter(token => token.startsWith("https://"));
    expect(RUNTIME_CSP_MAX_ORIGINS).toBe(80);
    expect(mediaOrigins).toHaveLength(80);
    expect(mediaOrigins[0]).toBe("https://cdn0.example");
    expect(mediaOrigins[79]).toBe("https://cdn79.example");
    expect(mediaOrigins).not.toContain("https://cdn80.example");

    const deduped = withRuntimeStrictDirectCsp(RUNTIME_CSP_BASELINE, [
      "cdn.example",
      "CDN.EXAMPLE",
      "cdn.example",
    ]);
    expect(cspTokens(deduped, "media-src").filter(token => token.toLowerCase() === "https://cdn.example"))
      .toEqual(["https://cdn.example"]);
  });

  it("creates a safe baseline when CSP is missing and adds missing directives without dropping existing ones", () => {
    const generated = withRuntimeStrictDirectCsp(null, ["cdn.example"]);
    expect(cspTokens(generated, "media-src")).toEqual(["'self'", "blob:", "https://cdn.example"]);
    expect(cspTokens(generated, "connect-src")).toEqual(["'self'", "https://cdn.example"]);
    expect(otherDirectives(generated)).toEqual(otherDirectives(RUNTIME_CSP_BASELINE));
    expect(withRuntimeStrictDirectCsp(undefined, [])).toBe(RUNTIME_CSP_BASELINE);

    const custom = withRuntimeStrictDirectCsp("default-src 'none'; img-src 'self'", ["cdn.example"]);
    expect(custom).toContain("default-src 'none'");
    expect(custom).toContain("img-src 'self'");
    expect(cspTokens(custom, "media-src")).toEqual(["'self'", "blob:", "https://cdn.example"]);
    expect(cspTokens(custom, "connect-src")).toEqual(["'self'", "https://cdn.example"]);
  });
});
