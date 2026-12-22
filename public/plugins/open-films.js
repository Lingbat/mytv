/*
 * MyTV HPP 1 · Blender 开放电影目录
 *
 * 许可与署名来源（2026-12-22 核对）：
 * - Big Buck Bunny (c) copyright 2008, Blender Foundation / www.bigbuckbunny.org
 *   https://peach.blender.org/about/ — Creative Commons Attribution 3.0
 * - Sintel, Durian Open Movie Project, Blender Foundation
 *   https://durian.blender.org/about/ — Creative Commons Attribution 3.0
 * - Tears of Steel, Mango Open Movie Project, (CC) Blender Foundation
 *   https://mango.blender.org/about/ — Creative Commons Attribution 3.0
 * - Cosmos Laundromat: First Cycle, (CC) Blender Foundation | gooseberry.blender.org
 *   https://gooseberry.blender.org/about/ — Creative Commons Attribution 3.0
 *
 * 所有 720p MP4 直链与封面均由 Blender Foundation 的官方视频主机
 * https://video.blender.org 提供。本插件只保存静态目录，不执行第三方脚本，
 * 不缓存或转载完整影片。
 */
export const meta = {
  id: "open-films",
  name: "Blender 开放电影",
  version: "1.0.1",
  protocol: 1,
  mature: false,
  kind: "source",
  description: "Blender Foundation 开放许可短片目录；媒体直链来自官方 video.blender.org，保留 CC BY 3.0 来源与署名说明。",
  homepage: "https://video.blender.org/",
  linkDomains: ["video.blender.org"],
  features: ["catalog.home", "catalog.emptyQuery", "catalog.pagination"],
};

export default function openFilms(hg) {
  const OFFICIAL_MEDIA_HOST = "video.blender.org";

  // 静态片单：每部影片均为 Blender Foundation 公开发布的开放电影短片。
  const FILMS = [
    {
      id: "big-buck-bunny",
      titleZh: "大雄兔",
      titleEn: "Big Buck Bunny",
      year: 2008,
      durationSec: 634,
      width: 1280,
      height: 720,
      fps: 60,
      fileSizeBytes: 153020278,
      episodeId: "big-buck-bunny-720p",
      cover: "https://video.blender.org/lazy-static/thumbnails/6402b77c-b61f-4a06-96ca-c8420a2becf4.jpg",
      videoUrl: "https://video.blender.org/object-storage/web_videos/6402b77c-b61f-4a06-96ca-c8420a2becf4-720.mp4",
      sourcePage: "https://video.blender.org/videos/watch/6402b77c-b61f-4a06-96ca-c8420a2becf4",
      license: "CC BY 3.0",
      licenseUrl: "https://creativecommons.org/licenses/by/3.0/",
      licenseSource: "https://peach.blender.org/about/",
      attribution: "(c) copyright 2008, Blender Foundation / www.bigbuckbunny.org；整片放映请保留完整片尾演职员表。",
      synopsisZh: "一只温和的大兔子在森林里遭到三只爱恶作剧的啮齿动物欺负后，决定用自己的智慧回敬它们。这是 Blender Foundation 的经典开放动画短片。",
      synopsisEn: "A gentle giant rabbit turns the tables on three bullying rodents in Blender Foundation's 2008 open animated short.",
      tags: ["Blender", "开放电影", "动画", "喜剧", "CC BY 3.0"],
      aliases: ["大雄兔", "大兔子", "Big Buck Bunny", "Peach", "BBB"],
      keywords: ["兔子", "森林", "搞笑", "open movie", "Blender Foundation"],
    },
    {
      id: "sintel",
      titleZh: "辛特尔",
      titleEn: "Sintel",
      year: 2010,
      durationSec: 888,
      width: 1688,
      height: 720,
      fps: 24,
      fileSizeBytes: 199888486,
      episodeId: "sintel-720p",
      cover: "https://video.blender.org/lazy-static/thumbnails/0eb052d0-fd51-43e6-aa33-ecdbf77a5d40.jpg",
      videoUrl: "https://video.blender.org/object-storage/web_videos/0eb052d0-fd51-43e6-aa33-ecdbf77a5d40-720.mp4",
      sourcePage: "https://video.blender.org/videos/watch/0eb052d0-fd51-43e6-aa33-ecdbf77a5d40",
      license: "CC BY 3.0",
      licenseUrl: "https://creativecommons.org/licenses/by/3.0/",
      licenseSource: "https://durian.blender.org/about/",
      attribution: "Blender Foundation（Durian Open Movie Project）；请保留片尾演职员表。",
      synopsisZh: "少女辛特尔踏上寻找小龙的旅程，穿越严酷世界并直面成长与失去。这是 Blender Foundation 的第三部开放电影。",
      synopsisEn: "A lone young woman named Sintel searches for her lost dragon companion across a harsh world in Blender Foundation's third open movie.",
      tags: ["Blender", "开放电影", "动画", "奇幻", "CC BY 3.0"],
      aliases: ["辛特尔", "辛特", "Sintel", "Durian"],
      keywords: ["龙", "冒险", "奇幻", "open movie", "Blender Foundation"],
    },
    {
      id: "tears-of-steel",
      titleZh: "钢铁之泪",
      titleEn: "Tears of Steel",
      year: 2012,
      durationSec: 734,
      width: 1728,
      height: 720,
      fps: 24,
      fileSizeBytes: 225159290,
      episodeId: "tears-of-steel-720p",
      cover: "https://video.blender.org/lazy-static/thumbnails/8533ea43-4271-4a57-9694-e9d0b35e1aa1.jpg",
      videoUrl: "https://video.blender.org/object-storage/web_videos/8533ea43-4271-4a57-9694-e9d0b35e1aa1-720.mp4",
      sourcePage: "https://video.blender.org/videos/watch/8533ea43-4271-4a57-9694-e9d0b35e1aa1",
      license: "CC BY 3.0",
      licenseUrl: "https://creativecommons.org/licenses/by/3.0/",
      licenseSource: "https://mango.blender.org/about/",
      attribution: "(CC) Blender Foundation - tearsofsteel.org；请保留片尾演职员表。",
      synopsisZh: "一组科学家和演员在阿姆斯特丹利用记忆重建技术对抗失控机器人。影片为验证开放视觉特效制作流程而拍摄。",
      synopsisEn: "A team in Amsterdam uses memory reconstruction to confront rogue robots in Blender Foundation's live-action VFX open movie.",
      tags: ["Blender", "开放电影", "科幻", "视觉特效", "CC BY 3.0"],
      aliases: ["钢铁之泪", "钢之泪", "Tears of Steel", "Mango", "ToS"],
      keywords: ["机器人", "阿姆斯特丹", "VFX", "open movie", "Blender Foundation"],
    },
    {
      id: "cosmos-laundromat",
      titleZh: "宇宙洗衣店：第一循环",
      titleEn: "Cosmos Laundromat: First Cycle",
      year: 2015,
      durationSec: 730,
      width: 1718,
      height: 720,
      fps: 24,
      fileSizeBytes: 201297066,
      episodeId: "cosmos-laundromat-720p",
      cover: "https://video.blender.org/lazy-static/thumbnails/f507dfdc-e73e-45a4-9778-d758cbe1ce96.jpg",
      videoUrl: "https://video.blender.org/object-storage/web_videos/f507dfdc-e73e-45a4-9778-d758cbe1ce96-720.mp4",
      sourcePage: "https://video.blender.org/videos/watch/f507dfdc-e73e-45a4-9778-d758cbe1ce96",
      license: "CC BY 3.0",
      licenseUrl: "https://creativecommons.org/licenses/by/3.0/",
      licenseSource: "https://gooseberry.blender.org/about/",
      attribution: "(CC) Blender Foundation | gooseberry.blender.org",
      synopsisZh: "一只厌倦生活的绵羊弗兰克遇见神秘少女塔拉，被卷入一段关于选择、生命与冒险的奇想旅程。这是 Gooseberry 开放电影项目的首段故事。",
      synopsisEn: "A weary sheep named Franck meets the mysterious Tara and is pulled into a surreal journey in the first cycle of Blender's Gooseberry open movie.",
      tags: ["Blender", "开放电影", "动画", "奇幻", "CC BY 3.0"],
      aliases: ["宇宙洗衣店", "宇宙洗衣房", "Cosmos Laundromat", "First Cycle", "Gooseberry"],
      keywords: ["绵羊", "冒险", "奇幻", "open movie", "Blender Foundation"],
    },
  ];

  function findFilm(id) {
    for (let index = 0; index < FILMS.length; index += 1) {
      if (FILMS[index].id === id) return FILMS[index];
    }
    return null;
  }

  function normalizeText(value) {
    let text = String(value === undefined || value === null ? "" : value).toLowerCase();
    if (typeof text.normalize === "function") text = text.normalize("NFKC");
    return text.replace(/\s+/g, " ").trim();
  }

  function searchableText(film) {
    return normalizeText([
      film.titleZh,
      film.titleEn,
      film.year,
      film.license,
      film.attribution,
      film.synopsisZh,
      film.synopsisEn,
      film.tags.join(" "),
      film.aliases.join(" "),
      film.keywords.join(" "),
    ].join(" "));
  }

  function matchesQuery(film, query) {
    const normalized = normalizeText(query);
    if (!normalized) return true;
    const tokens = normalized.split(" ");
    const haystack = searchableText(film);
    for (let index = 0; index < tokens.length; index += 1) {
      if (haystack.indexOf(tokens[index]) < 0) return false;
    }
    return true;
  }

  function makeMediaItem(film) {
    return {
      id: film.id,
      title: film.titleZh + " / " + film.titleEn,
      type: "short",
      cover: film.cover,
      tags: film.tags.slice(),
      year: film.year,
      durationSec: film.durationSec,
      status: "finished",
      episodeCount: 1,
      totalEpisodes: 1,
      entryEpisodeId: film.episodeId,
      author: {
        id: "blender-foundation",
        name: "Blender Foundation",
        description: film.license + "；" + film.attribution,
      },
    };
  }

  function makeDescription(film) {
    return [
      film.titleZh + " / " + film.titleEn + "（" + film.year + "）",
      "中文简介：" + film.synopsisZh,
      "English: " + film.synopsisEn,
      "来源与许可：" + film.license + "（" + film.licenseUrl + "）。署名：" + film.attribution,
      "官方许可说明：" + film.licenseSource,
      "官方媒体页：" + film.sourcePage,
      "播放媒体：720p MP4（" + film.width + "×" + film.height + "，" + film.fps + "fps），由官方主机 " + OFFICIAL_MEDIA_HOST + " 托管；本插件不转载或缓存影片文件。",
    ].join("\n\n");
  }

  return {
    search: {
      async search(params) {
        const query = params && typeof params.query === "string" ? params.query : "";
        const cursor = params ? params.cursor : undefined;
        const limit = params ? params.limit : undefined;
        const matched = [];
        for (let index = 0; index < FILMS.length; index += 1) {
          if (matchesQuery(FILMS[index], query)) matched.push(FILMS[index]);
        }

        let offset = 0;
        if (typeof cursor === "string" && cursor.length > 0) {
          const parsed = Number(cursor);
          if (Number.isInteger(parsed) && parsed >= 0) offset = parsed;
        }
        let pageSize = 20;
        if (typeof limit === "number" && Number.isFinite(limit) && limit >= 1) {
          pageSize = Math.min(100, Math.floor(limit));
        }
        const page = matched.slice(offset, offset + pageSize);
        const items = [];
        for (let index = 0; index < page.length; index += 1) items.push(makeMediaItem(page[index]));
        const nextOffset = offset + page.length;
        return {
          items,
          next: nextOffset < matched.length ? String(nextOffset) : null,
          total: matched.length,
        };
      },
    },
    media: {
      async getDetail(params) {
        const id = params ? params.id : "";
        const film = findFilm(id);
        if (!film) throw new Error("open_films_media_not_found: " + id);
        const item = makeMediaItem(film);
        item.description = makeDescription(film);
        item.playlists = [
          {
            id: "official-720p",
            label: "官方媒体 · 720p",
            kind: "main",
            episodes: [
              {
                id: film.episodeId,
                index: 1,
                episodeNumber: 1,
                title: film.titleZh + " / " + film.titleEn,
                label: "正片 · 720p MP4",
                durationSec: film.durationSec,
                thumbnail: film.cover,
              },
            ],
          },
        ];
        return item;
      },
      async resolvePlayback(params) {
        const mediaId = params ? params.mediaId : "";
        const episodeId = params ? params.episodeId : "";
        const playlistId = params ? params.playlistId : undefined;
        const serverId = params ? params.serverId : undefined;
        const film = findFilm(mediaId);
        if (!film) throw new Error("open_films_media_not_found: " + mediaId);
        if (episodeId !== film.episodeId) throw new Error("open_films_episode_not_found: " + episodeId);
        if (playlistId !== undefined && playlistId !== null && playlistId !== "official-720p") {
          throw new Error("open_films_playlist_not_found: " + playlistId);
        }
        if (serverId !== undefined && serverId !== null && serverId !== "blender-video") {
          throw new Error("open_films_server_not_found: " + serverId);
        }
        return {
          streams: [
            {
              kind: "media",
              url: film.videoUrl,
              format: "progressive",
              label: film.height + "p MP4 · Blender Video",
              height: film.height,
              serverId: "blender-video",
            },
          ],
          servers: [{ id: "blender-video", label: "Blender 官方媒体" }],
          durationSec: film.durationSec,
        };
      },
    },
  };
}
