import type { Env } from "../env";
import { sha256Hex } from "./crypto";
import { stableRadioStationId, stableRadioStreamId } from "./radio-store";

/**
 * Built-in radio catalogs.
 *
 * Only stations that completed a real 30-second sustained audio sample are
 * seeded. Upstream URLs stay server-side and are resolved into short-lived
 * playback tokens. Built-in sources are read-only in the admin UI and can be
 * disabled without touching live/VOD tables.
 *
 * 0.14.4 music catalogs acknowledge:
 * - RadioDroid (AGPL-3.0) / radio-browser.info public radio directory
 * - jiexiang-radio presets (MIT) for curated qtfm / hacks.tools candidates
 * - hacks.tools FM directory and fanmingming/live logo references
 * Only public station metadata and stream addresses are reused; no third-party
 * application code or HLS runtime is embedded from these projects.
 */

const SOURCE_ID = "builtin:radio-browser:0.14.0";
const MUSIC_CN_SOURCE_ID = "builtin:radio-music-cn:0.14.4";
const MUSIC_GLOBAL_SOURCE_ID = "builtin:radio-music-global:0.14.4";

interface BuiltinStation {
  sourceItemId: string;
  title: string;
  countryCode: string;
  countryName: string;
  region: string;
  city: string;
  languages: string[];
  genres: string[];
  homepage: string;
  artwork: string;
  codec: string;
  bitrateKbps: number | null;
  protocol: "hls" | "progressive";
  url: string;
}

const STATIONS: BuiltinStation[] = [
  {
    sourceItemId: "ab9c3a36-0f56-4238-beb2-c7527793ca10",
    title: "怀集音乐之声",
    countryCode: "CN",
    countryName: "中国",
    region: "中国大陆",
    city: "",
    languages: ["中文"],
    genres: ["音乐"],
    homepage: "http://www.hj0758.cn/",
    artwork: "http://www.hj0758.cn/favicon.ico",
    codec: "AAC",
    bitrateKbps: null,
    protocol: "hls",
    url: "https://ls-hw.qtfm.cn/live/4804/64k.m3u8?format=aac",
  },
  {
    sourceItemId: "f3bc042d-938c-4e63-97c9-9e4ce8ed20b4",
    title: "中广新闻网",
    countryCode: "TW",
    countryName: "台湾",
    region: "台湾",
    city: "",
    languages: ["中文"],
    genres: ["新闻"],
    homepage: "https://www.bcc.com.tw/",
    artwork: "https://www.bcc.com.tw/images/lg1.jpg",
    codec: "AAC",
    bitrateKbps: null,
    protocol: "progressive",
    url: "https://n03.rcs.revma.com/78fm9wyy2tzuv",
  },
  {
    sourceItemId: "c96c5fd7-87f3-46fb-9a92-1500fabafc24",
    title: "中广流行网",
    countryCode: "TW",
    countryName: "台湾",
    region: "台湾",
    city: "",
    languages: ["中文"],
    genres: ["音乐"],
    homepage: "https://www.bcc.com.tw/",
    artwork: "https://www.bcc.com.tw/images/lg2.jpg",
    codec: "AAC",
    bitrateKbps: null,
    protocol: "progressive",
    url: "https://n03.rcs.revma.com/aw9uqyxy2tzuv",
  },
  {
    sourceItemId: "7ba4c184-fc2b-11e9-bbf2-52543be04c81",
    title: "NPR 24 Hour Program Stream",
    countryCode: "US",
    countryName: "美国",
    region: "海外",
    city: "",
    languages: ["英语"],
    genres: ["新闻", "谈话", "公共广播"],
    homepage: "https://www.npr.org/2016/04/05/472557877/npr-program-stream",
    artwork: "https://static-assets.npr.org/static/images/favicon/favicon-96x96.png",
    codec: "MP3",
    bitrateKbps: 96,
    protocol: "progressive",
    url: "http://npr-ice.streamguys1.com/live.mp3",
  },
  {
    sourceItemId: "9617a958-0601-11e8-ae97-52543be04c81",
    title: "Radio Paradise Main Mix",
    countryCode: "US",
    countryName: "美国",
    region: "海外",
    city: "",
    languages: ["英语"],
    genres: ["音乐", "精选"],
    homepage: "https://radioparadise.com/",
    artwork: "https://radioparadise.com/apple-touch-icon.png",
    codec: "AAC",
    bitrateKbps: 320,
    protocol: "progressive",
    url: "http://stream-uk1.radioparadise.com/aac-320",
  },
  {
    sourceItemId: "cae35448-1285-4f12-b3e0-2f4fdde00002",
    title: "BBC Radio 5 Live",
    countryCode: "GB",
    countryName: "英国",
    region: "海外",
    city: "",
    languages: ["英语"],
    genres: ["新闻", "体育", "谈话"],
    homepage: "https://www.bbc.co.uk/5live",
    artwork: "https://cdn-radiotime-logos.tunein.com/s24943q.png",
    codec: "AAC",
    bitrateKbps: null,
    protocol: "hls",
    url: "http://as-hls-ww-live.akamaized.net/pool_89021708/live/ww/bbc_radio_five_live/bbc_radio_five_live.isml/bbc_radio_five_live-audio%3d128000.norewind.m3u8",
  },
];

const MUSIC_CN_STATIONS: BuiltinStation[] = [
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d7001",
    title: "北京音乐广播",
    countryCode: "CN",
    countryName: "中国",
    region: "北京",
    city: "",
    languages: ["中文"],
    genres: ["音乐", "流行"],
    homepage: "",
    artwork: "",
    codec: "MP3",
    bitrateKbps: 64,
    protocol: "progressive",
    url: "https://lhttp.qtfm.cn/live/332/64k.mp3",
  },
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d7002",
    title: "CRI HIT FM (广州)",
    countryCode: "CN",
    countryName: "中国",
    region: "广东",
    city: "",
    languages: ["中文", "英语"],
    genres: ["音乐", "流行"],
    homepage: "",
    artwork: "",
    codec: "AAC",
    bitrateKbps: null,
    protocol: "hls",
    url: "https://satellitepull.cnr.cn/live/wxhitfm/playlist.m3u8",
  },
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d7003",
    title: "山东音乐广播",
    countryCode: "CN",
    countryName: "中国",
    region: "山东",
    city: "",
    languages: ["中文"],
    genres: ["音乐"],
    homepage: "",
    artwork: "",
    codec: "AAC",
    bitrateKbps: null,
    protocol: "hls",
    url: "https://satellitepull.cnr.cn/live/wxsdyygb/playlist.m3u8",
  },
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d7004",
    title: "山东经典音乐广播",
    countryCode: "CN",
    countryName: "中国",
    region: "山东",
    city: "",
    languages: ["中文"],
    genres: ["音乐", "经典"],
    homepage: "",
    artwork: "",
    codec: "AAC",
    bitrateKbps: null,
    protocol: "hls",
    url: "https://satellitepull.cnr.cn/live/wxsdshxxgb/playlist.m3u8",
  },
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d7005",
    title: "云南音乐广播",
    countryCode: "CN",
    countryName: "中国",
    region: "云南",
    city: "",
    languages: ["中文"],
    genres: ["音乐"],
    homepage: "",
    artwork: "",
    codec: "AAC",
    bitrateKbps: null,
    protocol: "hls",
    url: "https://satellitepull.cnr.cn/live/wxynyygb/playlist.m3u8",
  },
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d7006",
    title: "内蒙古音乐之声",
    countryCode: "CN",
    countryName: "中国",
    region: "内蒙古",
    city: "",
    languages: ["中文"],
    genres: ["音乐"],
    homepage: "",
    artwork: "",
    codec: "AAC",
    bitrateKbps: null,
    protocol: "hls",
    url: "https://satellitepull.cnr.cn/live/wx32nmgyygb/playlist.m3u8",
  },
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d7007",
    title: "安徽音乐广播",
    countryCode: "CN",
    countryName: "中国",
    region: "安徽",
    city: "",
    languages: ["中文"],
    genres: ["音乐"],
    homepage: "",
    artwork: "",
    codec: "AAC",
    bitrateKbps: null,
    protocol: "hls",
    url: "https://satellitepull.cnr.cn/live/wxahyygb/playlist.m3u8",
  },
];

const MUSIC_GLOBAL_STATIONS: BuiltinStation[] = [
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d8001",
    title: "Radio Meuh",
    countryCode: "FR",
    countryName: "法国",
    region: "海外",
    city: "",
    languages: ["法语"],
    genres: ["电子", "放克", "音乐"],
    homepage: "http://www.radiomeuh.com/",
    artwork: "",
    codec: "MP3",
    bitrateKbps: 128,
    protocol: "progressive",
    url: "http://radiomeuh.ice.infomaniak.ch/radiomeuh-128.mp3",
  },
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d8002",
    title: "EuroDance 90 radio",
    countryCode: "FR",
    countryName: "法国",
    region: "海外",
    city: "",
    languages: ["法语"],
    genres: ["舞曲", "电子", "90年代"],
    homepage: "https://eurodance90.fr/",
    artwork: "https://eurodance90.fr/favicon.ico",
    codec: "MP3",
    bitrateKbps: 128,
    protocol: "progressive",
    url: "https://stream-eurodance90.fr/radio/8000/128.mp3",
  },
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d8003",
    title: "Classic Vinyl HD",
    countryCode: "US",
    countryName: "美国",
    region: "海外",
    city: "",
    languages: ["英语"],
    genres: ["经典", "老歌", "爵士"],
    homepage: "https://walmradio.com/classic",
    artwork: "https://icecast.walmradio.com:8443/classic.jpg",
    codec: "MP3",
    bitrateKbps: 320,
    protocol: "progressive",
    url: "https://icecast.walmradio.com:8443/classic",
  },
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d8004",
    title: "Ambient Modern",
    countryCode: "US",
    countryName: "美国",
    region: "海外",
    city: "",
    languages: ["英语"],
    genres: ["氛围", "放松"],
    homepage: "https://ambientmodern.com/",
    artwork: "https://ambientmodern.com/wp-content/uploads/2020/05/cropped-ambient-modern-3000-180x180.png",
    codec: "MP3",
    bitrateKbps: 256,
    protocol: "progressive",
    url: "http://radio.stereoscenic.com/mod-h",
  },
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d8005",
    title: "CAPITAL UK",
    countryCode: "GB",
    countryName: "英国",
    region: "海外",
    city: "",
    languages: ["英语"],
    genres: ["流行", "音乐"],
    homepage: "https://www.capitalfm.com/",
    artwork: "https://cdn-profiles.tunein.com/s241396/images/logod.jpg",
    codec: "AAC",
    bitrateKbps: 48,
    protocol: "progressive",
    url: "https://media-ssl.musicradio.com/CapitalUK",
  },
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d8006",
    title: "Bridge Radio 华语 HITS",
    countryCode: "HK",
    countryName: "中国香港",
    region: "香港",
    city: "",
    languages: ["中文", "粤语", "英语"],
    genres: ["流行", "华语"],
    homepage: "https://new.brg-radio.com/",
    artwork: "https://new.brg-radio.com/wp-content/uploads/2022/10/cropped-65-1.png",
    codec: "MP3",
    bitrateKbps: 320,
    protocol: "progressive",
    url: "https://das-edge11-live365-dal03.cdnstream.com/a57743",
  },
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d8007",
    title: "Radio ICRT",
    countryCode: "TW",
    countryName: "中国台湾",
    region: "台湾",
    city: "",
    languages: ["英语", "中文"],
    genres: ["流行", "音乐"],
    homepage: "https://www.icrt.com.tw/",
    artwork: "https://cdn-radiotime-logos.tunein.com/s7198q.jpg",
    codec: "AAC",
    bitrateKbps: null,
    protocol: "progressive",
    url: "https://n27a-eu.rcs.revma.com/nkdfurztxp3vv",
  },
  {
    sourceItemId: "669e8f46-5a39-4f5e-8f4a-0f1a4f0d8008",
    title: "台北健康電台",
    countryCode: "TW",
    countryName: "中国台湾",
    region: "台湾",
    city: "",
    languages: ["中文"],
    genres: ["音乐", "资讯"],
    homepage: "http://www.cityfm.tw/",
    artwork: "",
    codec: "MP3",
    bitrateKbps: 128,
    protocol: "progressive",
    url: "http://fm901.cityfm.tw:8080/901.mp3",
  },
];

async function embeddedVersion(
  sourceId: string,
  stations: BuiltinStation[],
): Promise<{ id: string; sha256: string }> {
  const encoded = JSON.stringify({
    sourceId,
    stations: stations.map(({ sourceItemId, url, ...publicFields }) => ({
      sourceItemId,
      ...publicFields,
      // Hash the source config without Persisting the raw upstream URL in D1
      // beyond the server-side stream row.
      url,
    })),
  });
  const sha256 = await sha256Hex(encoded);
  return { id: `rv_${sha256.slice(0, 24)}`, sha256 };
}

interface BuiltinSourceSpec {
  sourceId: string;
  name: string;
  priority: number;
  stations: BuiltinStation[];
}

async function seedBuiltinSource(env: Env, spec: BuiltinSourceSpec): Promise<void> {
  const existing = await env.DB.prepare(
    "SELECT active_version_id FROM radio_sources WHERE id = ? LIMIT 1",
  )
    .bind(spec.sourceId)
    .first<{ active_version_id: string | null }>();
  if (existing && existing.active_version_id) return;

  const now = Date.now();
  const version = await embeddedVersion(spec.sourceId, spec.stations);
  const stationCount = spec.stations.length;
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT OR IGNORE INTO radio_sources
         (id, name, adapter, input_kind, remote_url, enabled, priority,
          active_version_id, created_by, created_at, updated_at, last_status, last_error)
       VALUES (?, ?, 'builtin', 'builtin', NULL, 1, ?, NULL, NULL, ?, ?, 'untested', NULL)`,
    ).bind(spec.sourceId, spec.name, spec.priority, now, now),
    env.DB.prepare(
      `INSERT OR IGNORE INTO radio_versions
         (id, source_id, format, sha256, station_count, stream_count, created_at, created_by)
       VALUES (?, ?, 'builtin-json', ?, ?, ?, ?, NULL)`,
    ).bind(version.id, spec.sourceId, version.sha256, stationCount, stationCount, now),
  ];

  for (const [channelIndex, station] of spec.stations.entries()) {
    const stationId = stableRadioStationId(spec.sourceId, station.sourceItemId);
    const streamId = stableRadioStreamId(stationId, station.url);
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO radio_stations
           (version_id, station_id, source_item_id, channel_index, title,
            country_code, country_name, region, city, languages_json, genres_json,
            frequency, homepage, artwork, description, is_live)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, '', 1)`,
      ).bind(
        version.id,
        stationId,
        station.sourceItemId,
        channelIndex,
        station.title,
        station.countryCode,
        station.countryName,
        station.region,
        station.city,
        JSON.stringify(station.languages),
        JSON.stringify(station.genres),
        station.homepage,
        station.artwork,
      ),
      env.DB.prepare(
        `INSERT OR IGNORE INTO radio_streams
           (version_id, station_id, stream_id, line_index, url, headers_json,
            codec, bitrate_kbps, protocol, enabled)
         VALUES (?, ?, ?, 0, ?, '{}', ?, ?, ?, 1)`,
      ).bind(
        version.id,
        stationId,
        streamId,
        station.url,
        station.codec,
        station.bitrateKbps,
        station.protocol,
      ),
    );
  }

  statements.push(
    env.DB.prepare(
      `UPDATE radio_sources
          SET active_version_id = ?, last_status = 'ok', last_error = NULL, updated_at = ?
        WHERE id = ? AND (active_version_id IS NULL OR active_version_id = ?)`,
    ).bind(version.id, now, spec.sourceId, version.id),
  );
  await env.DB.batch(statements);
}

/** Seed the original 0.14.0 first-run sample source (kept stable). */
export async function ensureBuiltinRadio(env: Env): Promise<void> {
  await seedBuiltinSource(env, {
    sourceId: SOURCE_ID,
    name: "首轮抽样电台",
    priority: 10,
    stations: STATIONS,
  });
}

/** Seed the verified 0.14.4 music catalogs without overwriting admin state. */
export async function ensureBuiltinMusicRadio(env: Env): Promise<void> {
  await seedBuiltinSource(env, {
    sourceId: MUSIC_CN_SOURCE_ID,
    name: "国内音乐广播",
    priority: 20,
    stations: MUSIC_CN_STATIONS,
  });
  await seedBuiltinSource(env, {
    sourceId: MUSIC_GLOBAL_SOURCE_ID,
    name: "RadioDroid 音乐台",
    priority: 30,
    stations: MUSIC_GLOBAL_STATIONS,
  });
}
