import type { Env } from "../env";
import { sha256Hex } from "./crypto";
import { stableRadioStationId, stableRadioStreamId } from "./radio-store";

/**
 * 0.14.0 built-in radio catalog.
 *
 * Only stations from the first real-source run that decoded continuously for
 * the full 30-second sample are seeded. Upstream URLs stay server-side and are
 * only resolved into short-lived playback tokens. The source can be disabled
 * or replaced later without touching live/VOD tables.
 */

const SOURCE_ID = "builtin:radio-browser:0.14.0";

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

async function embeddedVersion(): Promise<{ id: string; sha256: string }> {
  const encoded = JSON.stringify({
    sourceId: SOURCE_ID,
    stations: STATIONS.map(({ sourceItemId, url, ...publicFields }) => ({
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

/**
 * Idempotently seed the embedded post-sampling source. Once a source has an
 * active version, later requests never overwrite it; admin enable/disable and
 * future version switches remain authoritative.
 */
export async function ensureBuiltinRadio(env: Env): Promise<void> {
  const existing = await env.DB.prepare(
    "SELECT active_version_id FROM radio_sources WHERE id = ? LIMIT 1",
  )
    .bind(SOURCE_ID)
    .first<{ active_version_id: string | null }>();
  if (existing && existing.active_version_id) return;

  const now = Date.now();
  const version = await embeddedVersion();
  const stationCount = STATIONS.length;
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT OR IGNORE INTO radio_sources
         (id, name, adapter, input_kind, remote_url, enabled, priority,
          active_version_id, created_by, created_at, updated_at, last_status, last_error)
       VALUES (?, ?, 'builtin', 'builtin', NULL, 1, 10, NULL, NULL, ?, ?, 'untested', NULL)`,
    ).bind(SOURCE_ID, "首轮抽样电台", now, now),
    env.DB.prepare(
      `INSERT OR IGNORE INTO radio_versions
         (id, source_id, format, sha256, station_count, stream_count, created_at, created_by)
       VALUES (?, ?, 'builtin-json', ?, ?, ?, ?, NULL)`,
    ).bind(version.id, SOURCE_ID, version.sha256, stationCount, stationCount, now),
  ];

  for (const [channelIndex, station] of STATIONS.entries()) {
    const stationId = stableRadioStationId(SOURCE_ID, station.sourceItemId);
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
    ).bind(version.id, now, SOURCE_ID, version.id),
  );
  await env.DB.batch(statements);
}
