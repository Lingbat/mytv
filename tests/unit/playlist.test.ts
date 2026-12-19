import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  inferLineKind,
  parsePlaylist,
} from "../../src/worker/lib/playlist";

describe("live playlist parser", () => {
  it("parses the bundled default source without losing channels or lines", () => {
    const text = readFileSync(
      new URL("../../src/data/default-source.m3u", import.meta.url),
      "utf8",
    );
    const parsed = parsePlaylist(text, "default-source.m3u");
    expect(parsed.format).toBe("m3u");
    expect(parsed.channels).toHaveLength(431);
    expect(parsed.urlCount).toBe(578);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.channels.some((c) => c.title === "CCTV-1 综合")).toBe(true);
  });

  it("merges duplicate M3U blocks and carries VLC request headers", () => {
    const parsed = parsePlaylist(
      [
        "#EXTM3U",
        '#EXTINF:-1 tvg-name="Test One" tvg-logo="https://logo.example/a.png" group-title="News",Test One',
        "#EXTVLCOPT:http-user-agent=MyAgent/1",
        "#EXTVLCOPT:http-referrer=https://ref.example/",
        "https://stream.example/one.m3u8",
        '#EXTINF:-1 tvg-name="Test One" group-title="News",Test One Duplicate',
        "https://stream.example/two.m3u8",
        "",
      ].join("\r\n"),
    );
    expect(parsed.format).toBe("m3u");
    expect(parsed.channels).toHaveLength(1);
    expect(parsed.channels[0].lines).toHaveLength(2);
    expect(parsed.channels[0].logo).toBe("https://logo.example/a.png");
    expect(parsed.channels[0].lines[0].headers).toMatchObject({
      "User-Agent": "MyAgent/1",
      Referer: "https://ref.example/",
    });
  });

  it("parses TXT groups and rejects obvious non-playlist content", () => {
    const parsed = parsePlaylist(
      ["央视,#genre#", "CCTV-1,http://stream.example/1.m3u8", "broken-line", "", "卫视,#genre#", "湖南卫视,http://stream.example/2.m3u8"].join("\n"),
    );
    expect(parsed.format).toBe("txt");
    expect(parsed.channels).toHaveLength(2);
    expect(parsed.channels.map((c) => c.groupName)).toEqual(["央视", "卫视"]);
    expect(parsed.warnings.length).toBeGreaterThan(0);

    expect(() => parsePlaylist("<html><body>This domain is for sale</body></html>")).toThrow();
    expect(() => parsePlaylist("")).toThrow();
    expect(() => parsePlaylist("\u0000\u0001\u0002binary")).toThrow();
  });

  it("infers URL kinds without network access", () => {
    expect(inferLineKind("https://x.example/live.m3u8?token=1")).toBe("hls");
    expect(inferLineKind("https://x.example/video.mp4")).toBe("progressive");
    expect(inferLineKind("https://x.example/live/stream")).toBe("unknown");
  });
});
