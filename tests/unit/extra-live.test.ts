import { describe, expect, it } from "vitest";
import { DEFAULT_SOURCE_M3U } from "../../src/data/default-source";
import { extraLiveLines } from "../../src/worker/lib/extra-live";
import { parsePlaylist } from "../../src/worker/lib/playlist";

describe("live playback fallback sources", () => {
  it("leaves non-default versions and unknown channels unchanged", () => {
    expect(extraLiveLines("user-upload", "CGTN")).toEqual([]);
    expect(extraLiveLines("ver_default_v1", "__proto__")).toEqual([]);
  });

  it("supplies unique HTTPS lines for existing channels", () => {
    const { channels } = parsePlaylist(DEFAULT_SOURCE_M3U, "default-source.m3u");
    const urls = new Set<string>();
    for (const channel of channels) {
      const extra = extraLiveLines("ver_default_v1", channel.name);
      const seen = new Set(channel.lines.map(l => l.url.replace(/\?$/, "")));
      for (const line of extra) {
        expect(line.kind).toBe("hls");
        expect(line.url).toMatch(/^https:\/\/[^/?]+\/.+\.m3u8$/);
        expect(seen.has(line.url)).toBe(false);
        seen.add(line.url);
        urls.add(line.url);
      }
    }
    expect(urls.size).toBe(49);
  });
});
