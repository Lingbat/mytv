import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HppRuntimeError, probeHpp, runHpp, type HppHttpRequest } from "../../src/hpp/runtime-core";
import { readHppMeta, readHppRuntimeMeta } from "../../src/worker/lib/hpp-meta";
import { validateHppInstallInput } from "../../src/worker/lib/hpp-store";

const source = readFileSync(new URL("../../public/plugins/open-films.js", import.meta.url), "utf8");
const OFFICIAL_MEDIA_HOST = "video.blender.org";

type MediaItem = {
  id: string;
  title: string;
  type?: string;
  cover?: string;
  tags?: string[];
  year?: number;
  durationSec?: number;
  description?: string;
  playlists?: Array<{
    id: string;
    label?: string;
    episodes: Array<{
      id: string;
      index: number;
      title?: string;
      label?: string;
      durationSec?: number;
      thumbnail?: string;
    }>;
  }>;
};

type SearchPage = { items: MediaItem[]; next: string | null; total: number };
type Playback = {
  streams: Array<{
    kind?: string;
    url: string;
    format?: string;
    label?: string;
    height?: number;
    serverId?: string;
  }>;
  servers?: Array<{ id: string; label?: string }>;
  durationSec?: number;
};

function recordingHttp() {
  const calls: HppHttpRequest[] = [];
  const handler = async (request: HppHttpRequest) => {
    calls.push(request);
    throw new Error(`unexpected HTTP request: ${request.url}`);
  };
  return { calls, handler };
}

async function search(query: string, options: { cursor?: string; limit?: number } = {}): Promise<SearchPage> {
  const { calls, handler } = recordingHttp();
  const result = await runHpp(source, "search.search", { query, ...options }, handler) as SearchPage;
  expect(calls).toHaveLength(0);
  return result;
}

describe("open-films HPP 1 plugin", () => {
  it("passes install-time meta parsing and validates the official media host", () => {
    expect(readHppMeta(source)).toMatchObject({
      id: "open-films",
      name: "Blender 开放电影",
      version: "1.0.1",
      mature: false,
    });
    expect(readHppRuntimeMeta(source)).toEqual({
      id: "open-films",
      name: "Blender 开放电影",
      version: "1.0.1",
      protocol: 1,
      mature: false,
    });
    const validated = validateHppInstallInput({
      code: source,
      apiHost: "",
      mediaHost: OFFICIAL_MEDIA_HOST,
      confirmedGeneral: true,
    });
    expect(validated).toMatchObject({
      meta: {
        id: "open-films",
        name: "Blender 开放电影",
        version: "1.0.1",
        protocol: 1,
        mature: false,
      },
      apiHost: "",
      mediaHost: OFFICIAL_MEDIA_HOST,
    });
    expect(validated.code).toBe(source);
    expect(new TextEncoder().encode(source).byteLength).toBeLessThanOrEqual(256 * 1024);
  });

  it("probes the static plugin without making any network request", async () => {
    const { calls, handler } = recordingHttp();
    const probe = await probeHpp(source, handler);
    expect(probe.meta).toMatchObject({
      id: "open-films",
      name: "Blender 开放电影",
      version: "1.0.1",
      protocol: 1,
      mature: false,
      kind: "source",
      homepage: "https://video.blender.org/",
      linkDomains: [OFFICIAL_MEDIA_HOST],
      features: ["catalog.home", "catalog.emptyQuery", "catalog.pagination"],
    });
    expect(probe.capabilities).toEqual({
      search: { search: true },
      media: { getDetail: true, resolvePlayback: true },
    });
    expect(calls).toHaveLength(0);
  });

  it("supports Chinese and English search plus cursor pagination", async () => {
    const all = await search("", { limit: 100 });
    expect(all.total).toBeGreaterThanOrEqual(2);
    expect(all.items).toHaveLength(all.total);
    expect(all.next).toBeNull();

    for (const query of ["大雄兔", "兔子", "Big Buck Bunny", "  BIG   bunny  ", "BBB"]) {
      expect((await search(query)).items.map(item => item.id)).toContain("big-buck-bunny");
    }
    for (const query of ["辛特尔", "龙", "SINTEL", "durian"]) {
      expect((await search(query)).items.map(item => item.id)).toContain("sintel");
    }
    for (const query of ["钢铁之泪", "机器人", "tears of steel", "VFX"]) {
      expect((await search(query)).items.map(item => item.id)).toContain("tears-of-steel");
    }
    for (const query of ["宇宙洗衣店", "绵羊", "cosmos laundromat", "gooseberry"]) {
      expect((await search(query)).items.map(item => item.id)).toContain("cosmos-laundromat");
    }
    expect((await search("Blender Foundation")).total).toBe(all.total);
    expect(await search("绝不存在-xyz-404")).toEqual({ items: [], next: null, total: 0 });

    const first = await search("", { limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.next).toBe("2");
    expect(first.total).toBe(all.total);
    const second = await search("", { cursor: first.next as string, limit: 2 });
    expect(second.items).toHaveLength(2);
    expect(second.next).toBeNull();
    expect(new Set([...first.items, ...second.items].map(item => item.id)).size).toBe(all.total);
  });

  it("returns bilingual details and resolves every selected episode to the same official HTTPS MP4 host", async () => {
    const { calls, handler } = recordingHttp();
    const all = await search("", { limit: 100 });
    expect(all.items.length).toBeGreaterThanOrEqual(2);

    const resolvedUrls: string[] = [];
    const episodeIds: string[] = [];

    for (const item of all.items) {
      const detail = await runHpp(source, "media.getDetail", { id: item.id }, handler) as MediaItem;
      expect(detail.id).toBe(item.id);
      expect(detail.title).toContain(" / ");
      expect(detail.type).toBe("short");
      expect(detail.cover).toMatch(/^https:\/\/video\.blender\.org\//);
      expect(detail.description).toContain("CC BY 3.0");
      expect(detail.description).toContain("https://creativecommons.org/licenses/by/3.0/");
      expect(detail.description).toContain("Blender Foundation");
      expect(detail.description).toContain("官方许可说明：https://");
      expect(detail.description).toContain("官方媒体页：https://video.blender.org/");
      expect(detail.playlists).toHaveLength(1);

      const playlist = detail.playlists![0];
      expect(playlist.id).toBe("official-720p");
      expect(playlist.episodes).toHaveLength(1);
      const episode = playlist.episodes[0];
      expect(episode.index).toBe(1);
      expect(episode.id).toContain(item.id);
      expect(episode.durationSec).toBe(detail.durationSec);
      episodeIds.push(episode.id);

      const playback = await runHpp(source, "media.resolvePlayback", {
        mediaId: detail.id,
        playlistId: playlist.id,
        episodeId: episode.id,
      }, handler) as Playback;
      expect(playback.streams).toHaveLength(1);
      expect(playback.servers).toEqual([{ id: "blender-video", label: "Blender 官方媒体" }]);

      const stream = playback.streams[0];
      expect(stream).toMatchObject({ kind: "media", format: "progressive", height: 720 });
      const mediaUrl = new URL(stream.url);
      expect(mediaUrl.protocol).toBe("https:");
      expect(mediaUrl.hostname).toBe(OFFICIAL_MEDIA_HOST);
      expect(mediaUrl.pathname.endsWith(".mp4")).toBe(true);
      resolvedUrls.push(stream.url);
    }

    expect(resolvedUrls.length).toBeGreaterThanOrEqual(2);
    expect(new Set(resolvedUrls).size).toBe(resolvedUrls.length);
    expect(calls).toHaveLength(0);

    await expect(runHpp(source, "media.resolvePlayback", {
      mediaId: all.items[0].id,
      episodeId: episodeIds[1],
    }, handler)).rejects.toBeInstanceOf(HppRuntimeError);
    await expect(runHpp(source, "media.getDetail", { id: "not-a-film" }, handler)).rejects.toThrow(/open_films_media_not_found/);
    expect(calls).toHaveLength(0);
  });

  it("keeps the static source free of third-party execution and media downloads", () => {
    expect(source).not.toContain("hg.http.fetch");
    expect(source).not.toMatch(/\b(?:eval|Function)\s*\(/);
    expect(source).not.toMatch(/<\s*script/i);
    expect(source).not.toContain("XMLHttpRequest");
    expect(source).not.toContain("WebSocket");
    expect(source).toContain("CC BY 3.0");
    expect(source).toContain("Blender Foundation");
  });
});
