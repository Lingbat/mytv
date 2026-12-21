import { describe, expect, it } from "vitest";
import { M3U8Parser } from "hls.js";
import { guessHlsKindHint, looksLikeHlsPlaylist, rewriteHlsPlaylist } from "../../src/worker/lib/hls";

const BASE = "https://cdn.example/final/path/master.m3u8";

function rewriteWithMap(text: string, base = BASE) {
  const seen: Array<{ url: string; hint: string }> = [];
  const result = rewriteHlsPlaylist(text, base, (resolved, hint) => {
    seen.push({ url: resolved, hint });
    return `/p/child-${seen.length}`;
  });
  return { result, seen };
}

describe("HLS playlist rewriting", () => {
  it("rewrites every URI-bearing tag and resource line against the final base URL", async () => {
    const source = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Original",URI="audio/index.m3u8"',
      '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,URI="https://upstream.example/iframe.m3u8"',
      "#EXT-X-STREAM-INF:BANDWIDTH=800000",
      "variants/720/index.m3u8",
      '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/key.bin"',
      '#EXT-X-MAP:URI="init.mp4"',
      "#EXTINF:4.0,",
      "segments/0001.ts",
      "",
    ].join("\r\n");
    const seen: string[] = [];
    const out = await rewriteHlsPlaylist("\uFEFF" + source, BASE, (resolved) => {
      seen.push(resolved);
      return `/p/child-${seen.length}`;
    });
    expect(out.startsWith("\uFEFF#EXTM3U")).toBe(true);
    expect(out).toContain('URI="/p/child-');
    expect(out).not.toContain("upstream.example");
    expect(out).not.toContain("keys.example");
    expect(seen).toContain("https://cdn.example/final/path/audio/index.m3u8");
    expect(seen).toContain("https://cdn.example/final/path/segments/0001.ts");
    expect(seen).toContain("https://upstream.example/iframe.m3u8");
    expect(seen).toContain("https://keys.example/key.bin");
    expect(out).toContain("\r\n");
    expect(seen).toHaveLength(6);
  });

  it("fails closed on every hls.js-compatible inline tag position and real M3U8Parser sees no external URI", async () => {
    const rawSteering = [
      "#EXTM3U",
      "#x#EXT-X-CONTENT-STEERING:SERVER-URI=https://evil.example/steer",
      "#EXT-X-STREAM-INF:BANDWIDTH=100000",
      "variant.m3u8",
      "",
    ].join("\n");
    // Prove the parser differential exists in real hls.js before exercising the fix.
    expect(M3U8Parser.parseMasterPlaylist(rawSteering, BASE).contentSteering?.uri)
      .toBe("https://evil.example/steer");

    const inlineTags = [
      "#x#EXT-X-CONTENT-STEERING:SERVER-URI=https://evil.example/steer",
      "leading text #EXT-X-CONTENT-STEERING:SERVER-URI=https://evil.example/steer",
      "  #EXT-X-CONTENT-STEERING:SERVER-URI=https://evil.example/steer",
      '#x#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",URI="https://evil.example/a.m3u8"',
      'junk#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,URI="https://evil.example/i.m3u8"',
      '#x#EXT-X-KEY:METHOD=AES-128,URI="https://evil.example/key.bin"',
      '#EXT-X-DATERANGE:ID="x",X-ASSET-URI="https://safe.example/x.m3u8",#EXT-X-CONTENT-STEERING:SERVER-URI=https://evil.example/steer',
      "https://cdn.example/seg.ts?next=#EXT-X-CONTENT-STEERING:SERVER-URI=https://evil.example/steer",
      "#x#EXT-X-ENDLIST",
    ];
    for (const inline of inlineTags) {
      const playlist = [
        "#EXTM3U",
        inline,
        "#EXT-X-STREAM-INF:BANDWIDTH=100000",
        "variant.m3u8",
        "",
      ].join("\n");
      await expect(rewriteHlsPlaylist(playlist, BASE, async () => "/p/child"), inline)
        .rejects.toThrow("misplaced_hls_tag");
    }

    const safeSource = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",URI="https://audio.example/a.m3u8"',
      '#EXT-X-CONTENT-STEERING:SERVER-URI="https://steer.example/steer.json"',
      "#EXT-X-STREAM-INF:BANDWIDTH=100000",
      "variant.m3u8",
      "",
    ].join("\n");
    let child = 0;
    const safeOut = await rewriteHlsPlaylist(safeSource, BASE, async () => `/p/child-${++child}`);
    const parsedMaster = M3U8Parser.parseMasterPlaylist(safeOut, "https://mytv.invalid/");
    expect(parsedMaster.contentSteering?.uri).toBe("https://mytv.invalid/p/child-2");
    expect(parsedMaster.contentSteering?.uri).not.toContain("steer.example");
    const parsedMedia = M3U8Parser.parseMasterPlaylistMedia(safeOut, "https://mytv.invalid/", parsedMaster);
    expect(parsedMedia.AUDIO?.[0]?.url).toBe("https://mytv.invalid/p/child-1");
    expect(parsedMedia.AUDIO?.[0]?.url).not.toContain("audio.example");
    expect(parsedMaster.levels[0]?.url).toBe("https://mytv.invalid/p/child-3");
  });

  it("rewrites quoted and unquoted hls.js URI attributes, including SERVER-URI and X-ASSET-*", async () => {
    const input = [
      "#EXTM3U",
      "#EXT-X-KEY:METHOD=AES-128,URI=https://keys.example/k1.bin,IV=0x00000000000000000000000000000001",
      '#EXT-X-MAP:URI="https://cdn.example/init.mp4",BYTERANGE="720@0"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English, Stereo",URI=https://cdn.example/en.m3u8',
      '#EXT-X-CONTENT-STEERING:SERVER-URI="https://steer.example/v1/pathway"',
      "#EXT-X-CONTENT-STEERING:SERVER-URI=https://steer2.example/v2/pathway",
      '#EXT-X-DATERANGE:ID="ad1",CLASS="com.example.ad",START-DATE="2024-01-01T00:00:00Z",X-ASSET-URI="https://ads.example/spot.m3u8",X-ASSET-LIST=https://ads2.example/list.json',
      "#EXT-X-DATERANGE:ID=ad2,X-ASSET-LIST=https://ads3.example/list2.json?token=a=b&x=1",
      "#EXT-X-SESSION-DATA:DATA-ID=com.example.title,URI=https://meta.example/data.json",
      "#EXT-X-CUSTOM:X-FOO-URL=https://custom.example/a.txt,X-BAR-URI=https://custom2.example/b.txt,LANGUAGE=en",
      "#EXT-X-STREAM-INF:BANDWIDTH=800000,AUDIO=\"audio\"",
      "variant.m3u8?k=v=1",
      "#EXTINF:6.0,",
      "//proto-relative.example/seg.ts",
      "#EXTINF:6.0,",
      "../up/seg.ts",
      "",
    ].join("\n");

    const { result, seen } = rewriteWithMap(input);
    const out = await result;

    for (const host of [
      "keys.example",
      "steer.example",
      "steer2.example",
      "ads.example",
      "ads2.example",
      "ads3.example",
      "meta.example",
      "custom.example",
      "custom2.example",
      "proto-relative.example",
    ]) {
      expect(out, host).not.toContain(host);
    }
    expect(out).not.toMatch(/https?:\/\//i);
    expect(out).not.toMatch(/(^|[\s,="(])\/\//m);

    expect(seen).toEqual(expect.arrayContaining([
      expect.objectContaining({ url: "https://keys.example/k1.bin" }),
      expect.objectContaining({ url: "https://cdn.example/init.mp4" }),
      expect.objectContaining({ url: "https://cdn.example/en.m3u8" }),
      expect.objectContaining({ url: "https://steer.example/v1/pathway" }),
      expect.objectContaining({ url: "https://steer2.example/v2/pathway" }),
      expect.objectContaining({ url: "https://ads.example/spot.m3u8" }),
      expect.objectContaining({ url: "https://ads2.example/list.json" }),
      expect.objectContaining({ url: "https://ads3.example/list2.json?token=a=b&x=1" }),
      expect.objectContaining({ url: "https://meta.example/data.json" }),
      expect.objectContaining({ url: "https://custom.example/a.txt" }),
      expect.objectContaining({ url: "https://custom2.example/b.txt" }),
      expect.objectContaining({ url: "https://cdn.example/final/path/variant.m3u8?k=v=1" }),
      expect.objectContaining({ url: "https://proto-relative.example/seg.ts" }),
      expect.objectContaining({ url: "https://cdn.example/final/up/seg.ts" }),
    ]));
    // Attribute lists remain intact around the rewritten URIs.
    expect(out).toContain("METHOD=AES-128,URI=/p/child-1,IV=0x00000000000000000000000000000001");
    expect(out).toContain('BYTERANGE="720@0"');
    expect(out).toContain('NAME="English, Stereo"');
    expect(out).toContain("X-ASSET-LIST=/p/");
    expect(out).toContain("LANGUAGE=en");
    expect(out.match(/^#EXT-X-CONTENT-STEERING:SERVER-URI=/gm)).toHaveLength(2);
  });

  it("leaves quoted inline data URIs intact and rejects unsafe non-http schemes", async () => {
    const input = [
      "#EXTM3U",
      '# a comment with URI="https://should-not-be-changed.example/"',
      '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AA=="',
      '#EXT-X-DATERANGE:ID="d",X-ASSET-URI="data:text/plain,hello"',
      "#EXTINF:6.0,",
      "segment.ts",
      "",
    ].join("\n");
    const out = await rewriteHlsPlaylist(input, "https://cdn.example/a/b.m3u8", async (url) => `/p/${encodeURIComponent(url)}`);
    expect(out).toContain("# a comment with URI=\"https://should-not-be-changed.example/\"");
    expect(out).toContain('URI="data:text/plain;base64,AA=="');
    expect(out).toContain('X-ASSET-URI="data:text/plain,hello"');
    expect(out).toContain("/p/https%3A%2F%2Fcdn.example%2Fa%2Fsegment.ts");

    await expect(rewriteHlsPlaylist(
      "#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://key-id\"\n#EXTINF:6,\nseg.ts\n",
      BASE,
      async () => "/p/child",
    )).rejects.toThrow();
  });

  it("rejects the whole playlist when a child URL is not same-origin or cannot be produced", async () => {
    const input = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=https://keys.example/k.bin\n#EXTINF:6,\nseg.ts\n";
    for (const bad of [
      "https://evil.example/p/child",
      "//evil.example/p/child",
      "/\\evil.example/p/child",
      "javascript:alert(1)",
      "relative/child",
      "",
      "/p/with space",
      "/p/with\\backslash",
    ]) {
      await expect(
        rewriteHlsPlaylist(input, BASE, async () => bad),
        JSON.stringify(bad),
      ).rejects.toThrow();
    }

    await expect(rewriteHlsPlaylist(input, BASE, async () => {
      throw new Error("child token failure");
    })).rejects.toThrow("child token failure");

    await expect(rewriteHlsPlaylist(
      "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"keys/{$token}.bin\"\n#EXTINF:6,\nseg.ts\n",
      BASE,
      async () => "/p/child",
    )).rejects.toThrow("unsupported_hls_uri");
  });

  it("fails closed on ambiguous or malformed attribute lists instead of passing through external URIs", async () => {
    const malformed = [
      // Unterminated quote.
      '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://evil.example/k.bin\n#EXTINF:6,\nseg.ts\n',
      // Junk after the closing quote would be parsed differently by hls.js.
      '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://safe.example/k.bin"junk\n#EXTINF:6,\nseg.ts\n',
      // Attribute without "=" is not a valid HLS attribute list.
      '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=https://evil.example/k.bin,bareword\n#EXTINF:6,\nseg.ts\n',
      // Comma inside an unquoted value would be split differently by hls.js.
      '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=https://evil.example/k,b.in\n#EXTINF:6,\nseg.ts\n',
    ];
    for (const playlist of malformed) {
      await expect(
        rewriteHlsPlaylist(playlist, BASE, async () => "/p/child"),
        playlist,
      ).rejects.toThrow();
    }
  });

  it("rejects invalid base URLs and non-string input", async () => {
    await expect(rewriteHlsPlaylist("#EXTM3U\n", "ftp://cdn.example/master.m3u8", async () => "/p/x"))
      .rejects.toThrow("invalid_hls_base_url");
    await expect(rewriteHlsPlaylist("#EXTM3U\n", "not a url", async () => "/p/x"))
      .rejects.toThrow("invalid_hls_base_url");
    await expect(rewriteHlsPlaylist(42 as unknown as string, BASE, async () => "/p/x"))
      .rejects.toThrow("invalid_hls_text");
  });

  it("reports kind hints, detects playlists, and preserves blank lines and line endings", async () => {
    expect(guessHlsKindHint("https://cdn.example/live/index.m3u8")).toBe("hls");
    expect(guessHlsKindHint("https://cdn.example/video/seg026.ts")).toBe("progressive");
    expect(guessHlsKindHint("https://cdn.example/key")).toBe("unknown");
    expect(looksLikeHlsPlaylist("\uFEFF  #EXTM3U\n#EXTINF:1,\n")).toBe(true);
    expect(looksLikeHlsPlaylist("#EXTINF:1,\n")).toBe(false);

    const input = "#EXTM3U\r\n\r\n#EXT-X-KEY:METHOD=AES-128,URI=k.bin\r\n#EXTINF:1,\r\nseg.ts\r\n";
    const out = await rewriteHlsPlaylist(input, BASE, async () => "/p/child");
    expect(out).toBe("#EXTM3U\r\n\r\n#EXT-X-KEY:METHOD=AES-128,URI=/p/child\r\n#EXTINF:1,\r\n/p/child\r\n");

    const seenHints: string[] = [];
    await rewriteHlsPlaylist(input, BASE, async (_url, hint) => {
      seenHints.push(hint);
      return "/p/child";
    });
    expect(seenHints).toEqual(["unknown", "progressive"]);
  });
});
