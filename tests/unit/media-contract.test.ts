import { describe, expect, it } from "vitest";
import { projectPlaybackPlan, type PlaybackPlan } from "../../src/worker/lib/media-contract";
import { inspectSource, normalizeSourceCapability } from "../../src/worker/lib/source-inspect";

describe("source verification and capabilities", () => {
  it("reports the parsed configuration at L2 without advancing its candidate URLs", () => {
    const url = "https://catalog.example/api.php/provide/vod/";
    const config = inspectSource(JSON.stringify({
      sites: [{ name: "CMS", type: 1, api: url }, { name: "Spider", type: 3, api: "csp_Test" }],
      urls: [{ name: "子订阅", url: "https://catalog.example/child.json" }],
    }));
    expect(config.verificationLevel).toBe("L2");
    expect(config.entries).toMatchObject([
      { kind: "subscription", capability: { operations: ["inspect"] } },
      { kind: "cms", capability: { operations: ["inspect", "browse", "search", "detail", "play"] } },
      { kind: "unsupported", capability: { supported: false, operations: [] } },
    ]);
    expect(config.entries.every(entry => !("verificationLevel" in entry))).toBe(true);
    expect(inspectSource(url).verificationLevel).toBeUndefined();
    expect(inspectSource("#EXTM3U\n#EXTINF:-1,测试频道\nhttps://example.invalid/channel.m3u8").verificationLevel).toBe("L2");
  });

  it("derives operations from the host for both old snapshots and blocked runtimes", () => {
    const original = { runtime: "live", host: "mytv", supported: true, label: "M3U/TXT 直播" };
    expect(normalizeSourceCapability(original)).toEqual({
      ...original, operations: ["inspect", "browse", "play"],
    });
    const tampered = {
      runtime: "tvbox-jar", host: "external", supported: false, label: "TVBox JAR", blocker: "无运行器",
      operations: ["play"],
    };
    expect(normalizeSourceCapability(tampered)).toEqual({ ...tampered, operations: [] });
  });
});

describe("PlaybackPlan response projection", () => {
  const selection = {
    versionId: "server-version",
    channelIndex: 4,
    lineIndex: 2,
    lineCount: 3,
    resource: {
      url: "https://media.example/playlist.m3u8?key=upstream-key",
      headers: { Referer: "https://media.example/" },
      kind: "hls" as const,
    },
  };
  const signed = { token: "signed-media-token", expiresAt: 456 };
  const response = {
    leaseId: "lease-id", lineCount: 3, kind: "hls", url: "/p/signed-media-token",
    expiresAt: 456, leaseExpiresAt: 123,
  };

  it.each([
    [{ provider: "live" }, { lineIndex: 2 }],
    [{ provider: "maccms", grantId: "server-grant" }, { lineIndex: 2 }],
    [{ provider: "radio", streamId: "station-stream" }, { lineIndex: 2, streamId: "station-stream" }],
    [{ provider: "music", streamId: "song-stream" }, { streamId: "song-stream" }],
    [
      { provider: "music", streamId: "song-stream", mime: "audio/aac", codec: "aac" },
      { streamId: "song-stream", mime: "audio/aac", codec: "aac" },
    ],
  ] as const)("projects %o to its established public response", (provider, fields) => {
    const plan: PlaybackPlan = { ...selection, ...provider };
    expect(projectPlaybackPlan(plan, "lease-id", signed, 123)).toEqual({ ...response, ...fields });
  });
});
