import { describe, expect, it } from "vitest";
import { rewriteHlsPlaylist } from "../../src/worker/lib/hls";

describe("HLS playlist rewriting", () => {
  it("rewrites every URI-bearing tag and resource line against the final base URL", async () => {
    const source = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Original",URI="audio/index.m3u8"',
      '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,URI="https://upstream.example/iframe.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000',
      "variants/720/index.m3u8",
      '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/key.bin"',
      '#EXT-X-MAP:URI="init.mp4"',
      "#EXTINF:4.0,",
      "segments/0001.ts",
      "",
    ].join("\r\n");
    const seen: string[] = [];
    const out = await rewriteHlsPlaylist(
      "\uFEFF" + source,
      "https://cdn.example/final/path/master.m3u8",
      (resolved) => {
        seen.push(resolved);
        return `/p/child-${seen.length}`;
      },
    );
    expect(out.startsWith("\uFEFF#EXTM3U")).toBe(true);
    expect(out).toContain('URI="/p/child-');
    expect(out).toContain('/p/child-');
    expect(out).not.toContain("upstream.example");
    expect(out).not.toContain("keys.example");
    expect(seen).toContain("https://cdn.example/final/path/audio/index.m3u8");
    expect(seen).toContain("https://cdn.example/final/path/segments/0001.ts");
    expect(seen).toContain("https://upstream.example/iframe.m3u8");
    expect(seen).toContain("https://keys.example/key.bin");
    expect(out).toContain("\r\n");
    expect(seen).toHaveLength(6);
  });

  it("keeps non-http attributes and ignores comments", async () => {
    const input = [
      "#EXTM3U",
      "# a comment with URI=\"https://should-not-be-changed.example/\"",
      '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AA=="',
      "#EXTINF:6.0,",
      "segment.ts",
      "",
    ].join("\n");
    const out = await rewriteHlsPlaylist(input, "https://cdn.example/a/b.m3u8", async (url) => `/p/${encodeURIComponent(url)}`);
    expect(out).toContain("https://should-not-be-changed.example/");
    expect(out).toContain('URI="data:text/plain;base64,AA=="');
    expect(out).toContain("/p/https%3A%2F%2Fcdn.example%2Fa%2Fsegment.ts");
  });
});
