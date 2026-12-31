import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { normalizeDirectGrant } = await import(
  pathToFileURL(resolve("public/assets/direct-media.js")).href
);

describe("normalizeDirectGrant", () => {
  it("accepts direct HTTPS HLS and progressive grants", () => {
    expect(normalizeDirectGrant({
      mode: "direct",
      url: "https://cdn.example/live/master.m3u8",
      kind: "hls",
      format: "hls",
    })).toEqual({
      url: "https://cdn.example/live/master.m3u8",
      kind: "hls",
    });

    expect(normalizeDirectGrant({
      mode: "direct",
      url: "https://cdn.example:443/video/movie.mp4",
      kind: "progressive",
      format: "progressive",
    })).toEqual({
      url: "https://cdn.example/video/movie.mp4",
      kind: "progressive",
    });

    expect(normalizeDirectGrant({
      mode: "direct",
      url: "https://media.example/only-kind.m3u8",
      kind: "hls",
    })).toEqual({
      url: "https://media.example/only-kind.m3u8",
      kind: "hls",
    });
    expect(normalizeDirectGrant({
      mode: "direct",
      url: "https://media.example/only-format.mp4",
      format: "progressive",
    })).toEqual({
      url: "https://media.example/only-format.mp4",
      kind: "progressive",
    });
  });

  it("rejects non-HTTPS, credentials, non-default ports, missing mode and unknown kinds", () => {
    const valid = {
      mode: "direct",
      url: "https://cdn.example/live/master.m3u8",
      kind: "hls",
      format: "hls",
    };
    const cases: unknown[] = [
      null,
      undefined,
      [],
      { ...valid, mode: "proxy" },
      { ...valid, url: "http://cdn.example/live/master.m3u8" },
      { ...valid, url: "//cdn.example/live/master.m3u8" },
      { ...valid, url: "/p/proxy-media" },
      { ...valid, url: "https://user@cdn.example/live/master.m3u8" },
      { ...valid, url: "https://user:pass@cdn.example/live/master.m3u8" },
      { ...valid, url: "https://cdn.example:8443/live/master.m3u8" },
      { ...valid, url: "not a url" },
      { ...valid, url: "" },
      { ...valid, kind: "dash", format: "dash" },
      { ...valid, kind: "dash", format: "hls" },
      { ...valid, kind: "hls", format: "progressive" },
      { mode: "direct", url: "https://cdn.example/live/master.m3u8" },
      { ...valid, kind: undefined, format: undefined },
      { ...valid, kind: null },
      { ...valid, format: "unknown" },
    ];
    for (const grant of cases) {
      expect(normalizeDirectGrant(grant)).toBeNull();
    }
  });
});
