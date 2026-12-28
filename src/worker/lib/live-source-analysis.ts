import type { Env } from "../env";
import type { ChannelLine, ParsedPlaylist } from "../types";
import { sha256Hex } from "./crypto";
import { extraLiveLines } from "./extra-live";
import { sanitizeUpstreamHeaders } from "./upstream";

type LiveLineKind = "hls" | "progressive" | "unknown";

const CCTV_CHANNEL_NAMES = [
  "",
  "综合",
  "财经",
  "综艺",
  "国际中文",
  "体育",
  "电影",
  "国防军事",
  "电视剧",
  "纪录",
  "科教",
  "戏曲",
  "社会与法",
  "新闻",
  "少儿",
  "音乐",
  "奥林匹克",
  "农业农村",
] as const;

const HIGH_DUPLICATION_RATE = 0.8;
const MAX_DUPLICATE_CHANNELS = 8;

export interface LiveChannelMergeInput {
  id?: unknown;
  group?: unknown;
  groupName?: unknown;
  title?: unknown;
  name?: unknown;
}

/**
 * Keep this in lockstep with `keyFor` in public/assets/live-merge.js.
 * Parsed channels carry `groupName`; public catalog DTOs carry `group`, so
 * both spellings are accepted without changing the merge rules.
 */
export function liveChannelMergeKey(channel: LiveChannelMergeInput): string {
  const title = String(channel.title || channel.name || "")
    .normalize("NFKC")
    .trim()
    .toUpperCase();
  const compact = title.replace(/[\s_·-]/g, "");
  const cctv = /^CCTV(1[0-7]|[1-9])(.*)$/.exec(compact);
  if (cctv && ["", CCTV_CHANNEL_NAMES[Number(cctv[1])]].includes(cctv[2])) {
    return `cctv:${cctv[1]}`;
  }
  if (/^CCTV5\+(体育赛事)?$/.test(compact)) return "cctv:5+";
  if (/^[\u4e00-\u9fff]{2,6}卫视$/.test(compact)) return `sat:${compact}`;

  const group = channel.group !== undefined ? channel.group : channel.groupName;
  return title ? JSON.stringify([group, title]) : `id:${channel.id}`;
}

function normalizeLineUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    // Fragments are never sent upstream. An empty trailing "?" also represents
    // the same request as no query at all.
    parsed.hash = "";
    if (parsed.search === "" && parsed.href.endsWith("?")) parsed.search = "";
    return parsed.href;
  } catch {
    return trimmed;
  }
}

function normalizeLineKind(value: unknown): LiveLineKind {
  return value === "hls" || value === "progressive" ? value : "unknown";
}

function normalizedLineHeaders(value: unknown): Array<[string, string]> {
  const safe = sanitizeUpstreamHeaders(value);
  return Object.keys(safe)
    .sort()
    .map((name) => [name, safe[name]]);
}

/**
 * Stable opaque 128-bit fingerprint of one playback line. The canonical input
 * contains the normalized URL, sorted allowlisted request headers and kind;
 * raw URLs and headers never leave this function.
 */
export async function liveLineFingerprint(
  line: unknown,
  headers?: unknown,
  kind?: unknown,
): Promise<string> {
  let rawUrl: unknown;
  let rawHeaders: unknown;
  let rawKind: unknown;
  if (typeof line === "string") {
    rawUrl = line;
    rawHeaders = headers;
    rawKind = kind;
  } else if (line && typeof line === "object" && !Array.isArray(line)) {
    const candidate = line as Partial<ChannelLine>;
    rawUrl = candidate.url;
    rawHeaders = candidate.headers;
    rawKind = candidate.kind;
  }
  const canonical = JSON.stringify([
    normalizeLineUrl(rawUrl),
    normalizedLineHeaders(rawHeaders),
    normalizeLineKind(rawKind),
  ]);
  return (await sha256Hex(`mytv:live-line-key:v1\n${canonical}`)).slice(0, 32);
}

interface ActiveLiveRow {
  source_id: string;
  source_name: string;
  enabled: number;
  priority: number;
  is_default: number;
  last_status: string;
  last_error: string | null;
  active_version_id: string;
  channel_id: string | null;
  group_name: string | null;
  channel_name: string | null;
  title: string | null;
  lines_json: string | null;
}

interface ActiveLiveSource {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  isDefault: boolean;
  lastStatus: string;
  lastError: string | null;
}

interface AnalyzedStoredChannel {
  sourceId: string;
  mergeKey: string;
  groupName: string;
  title: string;
  lineKeys: string[];
}

interface ActiveLiveCatalog {
  sources: ActiveLiveSource[];
  channelsBySource: Map<string, AnalyzedStoredChannel[]>;
}

function parseStoredLines(linesJson: string | null): unknown[] {
  if (!linesJson) return [];
  try {
    const parsed: unknown = JSON.parse(linesJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function analyzeStoredChannel(row: ActiveLiveRow): Promise<AnalyzedStoredChannel | null> {
  if (!row.channel_id) return null;
  const channelName = row.channel_name ?? "";
  const lines: unknown[] = [
    ...parseStoredLines(row.lines_json),
    ...extraLiveLines(row.active_version_id, channelName),
  ];
  const lineKeys = await Promise.all(lines.map((line) => liveLineFingerprint(line)));
  const groupName = row.group_name ?? "";
  const title = row.title ?? channelName;
  return {
    sourceId: row.source_id,
    mergeKey: liveChannelMergeKey({
      id: row.channel_id,
      group: groupName,
      title,
      name: channelName,
    }),
    groupName,
    title,
    lineKeys,
  };
}

async function loadActiveLiveCatalog(
  env: Env,
  excludeSourceId?: string,
  options: { enabledOnly?: boolean } = {},
): Promise<ActiveLiveCatalog> {
  const params: unknown[] = [];
  let exclusion = "";
  if (excludeSourceId) {
    exclusion = " AND s.id <> ?";
    params.push(excludeSourceId);
  }
  const enabledFilter = options.enabledOnly === false ? "" : " AND s.enabled = 1";
  const sql = `SELECT
      s.id AS source_id, s.name AS source_name, s.enabled, s.priority, s.is_default,
      s.last_status, s.last_error, s.active_version_id,
      sc.id AS channel_id, sc.group_name, sc.name AS channel_name, sc.title, sc.lines_json
    FROM sources s
    JOIN source_versions sv ON sv.id = s.active_version_id AND sv.source_id = s.id
    LEFT JOIN source_channels sc ON sc.version_id = sv.id
    WHERE s.type = 'live'${enabledFilter}${exclusion}
    ORDER BY s.is_default DESC, s.priority ASC, s.created_at ASC, s.id ASC, sc.channel_index ASC`;
  const statement = env.DB.prepare(sql);
  const result = await (params.length > 0 ? statement.bind(...params) : statement).all<ActiveLiveRow>();
  const rows = result.results ?? [];

  const sourceMap = new Map<string, ActiveLiveSource>();
  for (const row of rows) {
    if (!sourceMap.has(row.source_id)) {
      sourceMap.set(row.source_id, {
        id: row.source_id,
        name: row.source_name,
        enabled: row.enabled === 1,
        priority: row.priority,
        isDefault: row.is_default === 1,
        lastStatus: row.last_status,
        lastError: row.last_error,
      });
    }
  }
  const channelsBySource = new Map<string, AnalyzedStoredChannel[]>();
  for (const sourceId of sourceMap.keys()) channelsBySource.set(sourceId, []);
  const analyzed = await Promise.all(rows.map(analyzeStoredChannel));
  for (const channel of analyzed) {
    if (channel) channelsBySource.get(channel.sourceId)?.push(channel);
  }
  return { sources: [...sourceMap.values()], channelsBySource };
}

function clampRate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.max(0, Math.min(1, numerator / denominator));
}

export interface AnalyzeLivePlaylistOptions {
  excludeSourceId?: string;
}

export interface DuplicateChannelSummary {
  groupName: string;
  title: string;
  lineCount: number;
  uniqueLineCount: number;
  existingUniqueLineCount: number;
}

export interface LivePlaylistAnalysis {
  baselineSourceCount: number;
  channelCount: number;
  urlCount: number;
  uniqueUrlCount: number;
  matchedChannelCount: number;
  newChannelCount: number;
  internalDuplicateUrlCount: number;
  existingDuplicateUrlCount: number;
  newUniqueUrlCount: number;
  resourceDuplicateRate: number;
  highDuplication: boolean;
  duplicateChannels: DuplicateChannelSummary[];
}

export async function analyzeLivePlaylist(
  env: Env,
  parsed: ParsedPlaylist,
  options: AnalyzeLivePlaylistOptions = {},
): Promise<LivePlaylistAnalysis> {
  const baseline = await loadActiveLiveCatalog(env, options.excludeSourceId);
  const baselineChannelKeys = new Set<string>();
  const baselineLineKeys = new Set<string>();
  for (const channels of baseline.channelsBySource.values()) {
    for (const channel of channels) {
      baselineChannelKeys.add(channel.mergeKey);
      for (const lineKey of channel.lineKeys) baselineLineKeys.add(lineKey);
    }
  }

  const parsedChannels = Array.isArray(parsed.channels) ? parsed.channels : [];
  const channelStats = await Promise.all(
    parsedChannels.map(async (channel) => {
      const lines = Array.isArray(channel.lines) ? channel.lines : [];
      const lineKeys = await Promise.all(lines.map((line) => liveLineFingerprint(line)));
      const uniqueLineKeys = new Set(lineKeys);
      let existingUniqueLineCount = 0;
      for (const lineKey of uniqueLineKeys) {
        if (baselineLineKeys.has(lineKey)) existingUniqueLineCount += 1;
      }
      const mergeKey = liveChannelMergeKey({
        group: channel.groupName,
        title: channel.title,
        name: channel.name,
      });
      return {
        mergeKey,
        groupName: channel.groupName,
        title: channel.title || channel.name,
        lineCount: lines.length,
        lineKeys,
        uniqueLineCount: uniqueLineKeys.size,
        existingUniqueLineCount,
      };
    }),
  );

  const allIncomingLineKeys = new Set<string>();
  const incomingChannelKeys = new Set<string>();
  const incomingLineOccurrences = new Map<string, number>();
  let urlCount = 0;
  for (const channel of channelStats) {
    urlCount += channel.lineCount;
    incomingChannelKeys.add(channel.mergeKey);
    for (const lineKey of channel.lineKeys) {
      allIncomingLineKeys.add(lineKey);
      incomingLineOccurrences.set(lineKey, (incomingLineOccurrences.get(lineKey) ?? 0) + 1);
    }
  }
  const uniqueUrlCount = allIncomingLineKeys.size;
  const internalDuplicateUrlCount = Math.max(0, urlCount - uniqueUrlCount);
  let existingDuplicateUrlCount = 0;
  for (const lineKey of allIncomingLineKeys) {
    if (baselineLineKeys.has(lineKey)) existingDuplicateUrlCount += 1;
  }
  const newUniqueUrlCount = Math.max(0, uniqueUrlCount - existingDuplicateUrlCount);

  let matchedChannelCount = 0;
  for (const mergeKey of incomingChannelKeys) {
    if (baselineChannelKeys.has(mergeKey)) matchedChannelCount += 1;
  }
  const newChannelCount = Math.max(0, incomingChannelKeys.size - matchedChannelCount);
  // Every raw line that does not become a new unique resource (internal or
  // existing duplicate) counts toward the incoming source's duplication rate.
  const resourceDuplicateRate = clampRate(internalDuplicateUrlCount + existingDuplicateUrlCount, urlCount);

  const duplicateChannels = channelStats
    .filter(
      (channel) =>
        baselineChannelKeys.has(channel.mergeKey) ||
        channel.existingUniqueLineCount > 0 ||
        channel.lineCount > channel.uniqueLineCount ||
        channel.lineKeys.some((lineKey) => (incomingLineOccurrences.get(lineKey) ?? 0) > 1),
    )
    .slice(0, MAX_DUPLICATE_CHANNELS)
    .map((channel) => ({
      groupName: channel.groupName,
      title: channel.title,
      lineCount: channel.lineCount,
      uniqueLineCount: channel.uniqueLineCount,
      existingUniqueLineCount: channel.existingUniqueLineCount,
    }));

  return {
    baselineSourceCount: baseline.sources.length,
    channelCount: parsedChannels.length,
    urlCount,
    uniqueUrlCount,
    matchedChannelCount,
    newChannelCount,
    internalDuplicateUrlCount,
    existingDuplicateUrlCount,
    newUniqueUrlCount,
    resourceDuplicateRate,
    highDuplication: urlCount > 0 && resourceDuplicateRate >= HIGH_DUPLICATION_RATE,
    duplicateChannels,
  };
}

export interface LiveSourceContribution {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  isDefault: boolean;
  channelCount: number;
  urlCount: number;
  uniqueUrlCount: number;
  uniqueChannelCount: number;
  uniqueLineCount: number;
  duplicateRate: number;
  lastStatus: string;
  lastError: string | null;
}

export interface LiveSourceContributions {
  summary: {
    sourceCount: number;
    enabledSourceCount: number;
    channelCount: number;
    rawLineCount: number;
    uniqueLineCount: number;
    duplicateLineCount: number;
  };
  sources: LiveSourceContribution[];
}

interface ContributionAccumulator {
  source: ActiveLiveSource;
  channelCount: number;
  urlCount: number;
  uniqueUrlKeys: Set<string>;
  uniqueChannelKeys: Set<string>;
}

function addSourceReference(map: Map<string, Set<string>>, key: string, sourceId: string): void {
  let sources = map.get(key);
  if (!sources) {
    sources = new Set<string>();
    map.set(key, sources);
  }
  sources.add(sourceId);
}

export function redactSourceError(value: string | null): string | null {
  if (!value) return value;
  const cleaned = value
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[地址已隐藏]")
    .replace(/(["']?[a-z0-9_-]*(?:authorization|cookie|token|password|secret|api[_-]?key|signature)[a-z0-9_-]*["']?)\s*[:=]\s*[^\r\n，；]+/gi, "[敏感信息已隐藏]")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 240);
  return cleaned || null;
}

export async function getLiveSourceContributions(env: Env): Promise<LiveSourceContributions> {
  // The table lists every live source that has an active version, including
  // disabled rows. Exclusivity is measured against the currently enabled
  // catalog: for an enabled row it means "only this source serves the key";
  // for a disabled row it means "this key would be new if the source were
  // enabled". This keeps the numbers aligned with analyzeLivePlaylist().
  const catalog = await loadActiveLiveCatalog(env, undefined, { enabledOnly: false });
  const accumulators = new Map<string, ContributionAccumulator>();
  for (const source of catalog.sources) {
    accumulators.set(source.id, {
      source,
      channelCount: 0,
      urlCount: 0,
      uniqueUrlKeys: new Set<string>(),
      uniqueChannelKeys: new Set<string>(),
    });
  }

  const channelSources = new Map<string, Set<string>>();
  const lineSources = new Map<string, Set<string>>();
  for (const [sourceId, channels] of catalog.channelsBySource) {
    const accumulator = accumulators.get(sourceId);
    if (!accumulator) continue;
    for (const channel of channels) {
      accumulator.channelCount += 1;
      accumulator.uniqueChannelKeys.add(channel.mergeKey);
      if (accumulator.source.enabled) {
        addSourceReference(channelSources, channel.mergeKey, sourceId);
      }
      for (const lineKey of channel.lineKeys) {
        accumulator.urlCount += 1;
        accumulator.uniqueUrlKeys.add(lineKey);
        if (accumulator.source.enabled) {
          addSourceReference(lineSources, lineKey, sourceId);
        }
      }
    }
  }

  let enabledSourceCount = 0;
  let rawLineCount = 0;
  const enabledLineKeys = new Set<string>();
  const sources: LiveSourceContribution[] = [];
  for (const accumulator of accumulators.values()) {
    if (accumulator.source.enabled) {
      enabledSourceCount += 1;
      rawLineCount += accumulator.urlCount;
      for (const lineKey of accumulator.uniqueUrlKeys) enabledLineKeys.add(lineKey);
    }

    let uniqueChannelCount = 0;
    for (const channelKey of accumulator.uniqueChannelKeys) {
      const references = channelSources.get(channelKey)?.size ?? 0;
      if (accumulator.source.enabled ? references === 1 : references === 0) {
        uniqueChannelCount += 1;
      }
    }
    let uniqueLineCount = 0;
    for (const lineKey of accumulator.uniqueUrlKeys) {
      const references = lineSources.get(lineKey)?.size ?? 0;
      if (accumulator.source.enabled ? references === 1 : references === 0) {
        uniqueLineCount += 1;
      }
    }
    sources.push({
      id: accumulator.source.id,
      name: accumulator.source.name,
      enabled: accumulator.source.enabled,
      priority: accumulator.source.priority,
      isDefault: accumulator.source.isDefault,
      channelCount: accumulator.channelCount,
      urlCount: accumulator.urlCount,
      uniqueUrlCount: accumulator.uniqueUrlKeys.size,
      uniqueChannelCount,
      uniqueLineCount,
      // Share of raw lines that are not incremental to the enabled catalog,
      // including internal repeats and overlaps with any other enabled source.
      duplicateRate: clampRate(accumulator.urlCount - uniqueLineCount, accumulator.urlCount),
      lastStatus: accumulator.source.lastStatus,
      lastError: redactSourceError(accumulator.source.lastError),
    });
  }

  return {
    summary: {
      sourceCount: accumulators.size,
      enabledSourceCount,
      channelCount: channelSources.size,
      rawLineCount,
      uniqueLineCount: enabledLineKeys.size,
      duplicateLineCount: Math.max(0, rawLineCount - enabledLineKeys.size),
    },
    sources,
  };
}
