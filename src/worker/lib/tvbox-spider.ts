import {
  ProviderSearchUnavailableError,
  createProviderSearchDescriptor,
  runProviderSearch,
  type ProviderSearchConfiguration,
  type ProviderSearchContract,
  type ProviderSearchInput,
} from "./provider-search";
import { validateSourceUrl } from "./safe-fetch";

export type TvboxSearchable = 0 | 1 | 2;

export interface TvboxProviderConfig {
  readonly id: string;
  readonly name: string;
  readonly searchable: TvboxSearchable;
}

/** Audited host surface. It never accepts code, credentials or network policy here. */
export interface TvboxSpider {
  search(keyword: string, page: number): Promise<unknown>;
  detail(id: string | number): Promise<unknown>;
  play(flag: string, id: string): Promise<unknown>;
}

export interface TvboxSearchItem {
  readonly id: string;
  readonly name: string;
  readonly sourceId: string;
  readonly source: string;
}

export interface TvboxSearchResult {
  readonly list: readonly TvboxSearchItem[];
  readonly more: boolean;
}

export interface TvboxEpisode {
  readonly id: string;
  readonly label: string;
}

export interface TvboxLine {
  readonly label: string;
  readonly episodes: readonly TvboxEpisode[];
}

export interface TvboxDetail {
  readonly id: string;
  readonly name: string;
  readonly lines: readonly TvboxLine[];
}

export type TvboxPlayStatus = "needs_parser" | "unsupported" | "direct_candidate";

export interface TvboxPlayDecision {
  readonly status: TvboxPlayStatus;
}

export interface TvboxProvider extends ProviderSearchContract<TvboxSearchResult> {
  detail(id: string): Promise<TvboxDetail>;
  play(episodeId: string): Promise<TvboxPlayDecision>;
}

export type TvboxAdapterErrorCode =
  | "tvbox_invalid_config"
  | "tvbox_invalid_request"
  | "tvbox_invalid_reference"
  | "tvbox_cross_source"
  | "tvbox_invalid_response"
  | "tvbox_limit_exceeded"
  | "tvbox_spider_error";

export class TvboxAdapterError extends Error {
  constructor(readonly code: TvboxAdapterErrorCode, message: string) {
    super(message);
    this.name = "TvboxAdapterError";
  }
}

export const TVBOX_LIMITS = Object.freeze({
  responseChars: 512 * 1024,
  detailTextChars: 128 * 1024,
  searchItems: 50,
  storedItems: 500,
  lines: 32,
  episodesPerLine: 200,
  storedEpisodes: 6_400,
  nameChars: 160,
  labelChars: 120,
  rawIdChars: 512,
  rawTargetChars: 4_096,
  flagChars: 128,
  keywordChars: 256,
  configChars: 128,
});

interface StoredItem {
  readonly rawId: string | number;
  readonly name: string;
}

interface StoredEpisode {
  readonly flag: string;
  readonly target: string;
}

const UNSAFE_TEXT_PATTERNS = [
  /:\/\//,
  /\bwww\./i,
  /(?:^|[\s("'`])\/\/[a-z0-9.-]+\.[a-z]{2,}/i,
  /(?:^|[\s("'`])(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\/\S*/i,
  /\b(?:[a-z0-9-]+\.)+(?:com|net|org|edu|gov|io|co|cn|tv|me|info|app|dev|test|invalid)\b/i,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/,
  /\b(?:javascript|data|file):/i,
  /\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{8,}/i,
  /(?:^|\s)(?:token|access_token|authorization)\s+[a-z0-9._~+/=-]{8,}/i,
  /\beyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\b/i,
  /(?:^|[?&;,\s])(?:token|access_token|auth|authorization|sign|signature|sig|api[_-]?key|secret|password|passwd|expires)=[^\s&]+/i,
  /(?:^|\s)(?:token|access_token|authorization|signature|api[_-]?key|secret|password|passwd)\s*[:=]\s*\S+/i,
  /\b[a-f0-9]{32,}\b/i,
];

const REFERENCE_PATTERN = /^tvbox:([0-9a-f-]{36}):([ie]):([0-9a-z]+)$/;

function fail(code: TvboxAdapterErrorCode, message: string): never {
  throw new TvboxAdapterError(code, message);
}

function invalidResponse(): never {
  return fail("tvbox_invalid_response", "TVBox 响应无效");
}

function safeText(value: unknown, maxChars: number): string {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return "";
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!normalized || UNSAFE_TEXT_PATTERNS.some((pattern) => pattern.test(normalized))) return "";
  return normalized.slice(0, maxChars);
}

function requiredConfigText(value: unknown): string {
  const text = safeText(value, TVBOX_LIMITS.configChars);
  if (!text || (typeof value === "string" && value.length > TVBOX_LIMITS.configChars)) {
    fail("tvbox_invalid_config", "TVBox 来源配置无效");
  }
  return text;
}

function rawVodId(value: unknown): string | number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  if (!value.trim() || value.length > TVBOX_LIMITS.rawIdChars) return null;
  return value;
}

function parsePayload(value: unknown): Record<string, unknown> | readonly unknown[] {
  let parsed: unknown = value;
  if (typeof parsed === "string") {
    if (parsed.length > TVBOX_LIMITS.responseChars) {
      fail("tvbox_limit_exceeded", "TVBox 数据超出限制");
    }
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return invalidResponse();
    }
  }
  if (!parsed || typeof parsed !== "object") return invalidResponse();
  return parsed as Record<string, unknown> | readonly unknown[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function optionalInteger(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

function remember<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (!map.has(key) && map.size >= limit) {
    const oldest = map.keys().next().value as K | undefined;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function optionalFlag(value: unknown): 0 | 1 | undefined {
  if (value === undefined) return undefined;
  if (value === 0 || value === 1) return value;
  return invalidResponse();
}

function needsHeaders(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) return Object.keys(parsed).length > 0;
      } catch {
        return true;
      }
    }
    return true;
  }
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function hasNonEmptyPlayUrl(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

function isDirectHttpsTarget(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = validateSourceUrl(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function payloadRows(payload: Record<string, unknown> | readonly unknown[]): readonly unknown[] {
  if (Array.isArray(payload)) return payload;
  if (isRecord(payload) && Array.isArray(payload.list)) return payload.list;
  return invalidResponse();
}

export function createTvboxProvider(
  config: TvboxProviderConfig,
  spider: TvboxSpider,
): TvboxProvider {
  if (!config || !spider || typeof spider.search !== "function" || typeof spider.detail !== "function" || typeof spider.play !== "function") {
    fail("tvbox_invalid_config", "TVBox 来源配置无效");
  }
  const sourceId = requiredConfigText(config.id);
  const sourceName = requiredConfigText(config.name);
  if (config.searchable !== 0 && config.searchable !== 1 && config.searchable !== 2) {
    fail("tvbox_invalid_config", "TVBox 来源配置无效");
  }

  const configuration: ProviderSearchConfiguration = config.searchable === 0 ? "unconfigured" : "configured";
  const descriptor = createProviderSearchDescriptor(sourceId, "tvbox-spider", "tvbox-spider-v1");
  const namespace = crypto.randomUUID();
  let itemSequence = 0;
  let episodeSequence = 0;
  const items = new Map<string, StoredItem>();
  const episodes = new Map<string, StoredEpisode>();

  const makeReference = (kind: "i" | "e", sequence: number) =>
    `tvbox:${namespace}:${kind}:${sequence.toString(36)}`;

  const parseReference = (value: unknown, kind: "i" | "e"): string => {
    if (typeof value !== "string") return fail("tvbox_invalid_reference", "引用无效");
    const match = REFERENCE_PATTERN.exec(value);
    if (!match || match[2] !== kind) return fail("tvbox_invalid_reference", "引用无效");
    if (match[1] !== namespace) return fail("tvbox_cross_source", "引用不属于当前来源");
    return value;
  };

  const invokeSpider = async (call: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await call();
    } catch {
      return fail("tvbox_spider_error", "TVBox Spider 调用失败");
    }
  };

  const search = async (input: ProviderSearchInput): Promise<TvboxSearchResult> => {
    if (!input || typeof input.keyword !== "string" || !input.keyword.trim()
      || input.keyword.length > TVBOX_LIMITS.keywordChars
      || !Number.isSafeInteger(input.page) || input.page < 1 || input.page > 10_000) {
      return fail("tvbox_invalid_request", "TVBox 请求无效");
    }
    const payload = parsePayload(await invokeSpider(() => spider.search(input.keyword, input.page)));
    const rawRows = payloadRows(payload);
    const rows = rawRows.slice(0, TVBOX_LIMITS.searchItems);
    const list: TvboxSearchItem[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const id = rawVodId(row.vod_id);
      if (id === null) continue;
      const name = safeText(row.vod_name, TVBOX_LIMITS.nameChars) || "未命名";
      const reference = makeReference("i", ++itemSequence);
      remember(items, reference, { rawId: id, name }, TVBOX_LIMITS.storedItems);
      list.push({ id: reference, name, sourceId, source: sourceName });
    }

    let more = false;
    if (isRecord(payload)) {
      if (typeof payload.more === "boolean") more = payload.more;
      else if (typeof payload.hasMore === "boolean") more = payload.hasMore;
      else {
        const pageCount = optionalInteger(payload.pagecount);
        const total = optionalInteger(payload.total);
        const limit = optionalInteger(payload.limit);
        if (pageCount !== undefined) more = pageCount > input.page;
        else if (total !== undefined && limit !== undefined && limit > 0) more = total > input.page * limit;
        else if (limit !== undefined && limit > 0) more = rawRows.length >= limit;
      }
    }
    return { list, more };
  };

  const searchContract: ProviderSearchContract<TvboxSearchResult> = {
    descriptor,
    configuration,
    search,
  };

  const detail = async (inputId: string): Promise<TvboxDetail> => {
    const reference = parseReference(inputId, "i");
    const storedItem = items.get(reference);
    if (!storedItem) return fail("tvbox_invalid_reference", "引用无效");

    const payload = parsePayload(await invokeSpider(() => spider.detail(storedItem.rawId)));
    const expected = String(storedItem.rawId);
    let film: Record<string, unknown> | null = null;
    if (isRecord(payload) && !Array.isArray(payload.list)
      && ("vod_play_from" in payload || "vod_play_url" in payload)) {
      if (payload.vod_id !== undefined && payload.vod_id !== null && String(payload.vod_id) !== expected) {
        return invalidResponse();
      }
      film = payload;
    } else {
      const rows = payloadRows(payload).slice(0, TVBOX_LIMITS.searchItems);
      for (const row of rows) {
        if (!isRecord(row)) continue;
        if (row.vod_id !== undefined && row.vod_id !== null && String(row.vod_id) === expected) {
          film = row;
          break;
        }
      }
      if (!film && rows.length === 1 && isRecord(rows[0]) && (rows[0].vod_id === undefined || rows[0].vod_id === null)) {
        film = rows[0];
      }
    }
    if (!film) return invalidResponse();

    const fromRaw = typeof film.vod_play_from === "string" ? film.vod_play_from : "";
    const urlRaw = typeof film.vod_play_url === "string" ? film.vod_play_url : "";
    if (fromRaw.length > TVBOX_LIMITS.detailTextChars || urlRaw.length > TVBOX_LIMITS.detailTextChars) {
      fail("tvbox_limit_exceeded", "TVBox 数据超出限制");
    }
    const fromParts = fromRaw ? fromRaw.split("$$$").slice(0, TVBOX_LIMITS.lines) : [];
    const urlParts = urlRaw ? urlRaw.split("$$$").slice(0, TVBOX_LIMITS.lines) : [];
    const lineCount = Math.min(TVBOX_LIMITS.lines, Math.max(fromParts.length, urlParts.length));
    const lines: TvboxLine[] = [];
    const pendingEpisodes: Array<[string, StoredEpisode]> = [];

    outer: for (let lineIndex = 0; lineIndex < lineCount; lineIndex += 1) {
      const flagRaw = (fromParts[lineIndex] ?? "").trim();
      if (flagRaw.length > TVBOX_LIMITS.flagChars) fail("tvbox_limit_exceeded", "TVBox 数据超出限制");
      const lineText = urlParts[lineIndex] ?? "";
      if (lineText.length > TVBOX_LIMITS.detailTextChars) fail("tvbox_limit_exceeded", "TVBox 数据超出限制");
      const episodeRows = lineText ? lineText.split("#").slice(0, TVBOX_LIMITS.episodesPerLine) : [];
      const lineLabel = safeText(flagRaw, TVBOX_LIMITS.labelChars) || `线路${lineIndex + 1}`;
      const lineEpisodes: TvboxEpisode[] = [];

      for (let episodeIndex = 0; episodeIndex < episodeRows.length; episodeIndex += 1) {
        if (pendingEpisodes.length >= TVBOX_LIMITS.storedEpisodes) break outer;
        const segment = episodeRows[episodeIndex].trim();
        if (!segment) continue;
        const separator = segment.indexOf("$");
        const labelRaw = separator >= 0 ? segment.slice(0, separator) : "";
        const target = (separator >= 0 ? segment.slice(separator + 1) : segment).trim();
        if (!target || target.length > TVBOX_LIMITS.rawTargetChars) continue;
        const label = safeText(labelRaw, TVBOX_LIMITS.labelChars) || `第${episodeIndex + 1}集`;
        const episodeId = makeReference("e", ++episodeSequence);
        pendingEpisodes.push([episodeId, { flag: flagRaw, target }]);
        lineEpisodes.push({ id: episodeId, label });
      }

      if (lineEpisodes.length > 0) lines.push({ label: lineLabel, episodes: lineEpisodes });
    }

    while (episodes.size + pendingEpisodes.length > TVBOX_LIMITS.storedEpisodes) {
      const oldest = episodes.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      episodes.delete(oldest);
    }
    for (const [episodeId, storedEpisode] of pendingEpisodes) episodes.set(episodeId, storedEpisode);

    return {
      id: reference,
      name: safeText(film.vod_name, TVBOX_LIMITS.nameChars) || storedItem.name,
      lines,
    };
  };

  const play = async (episodeId: string): Promise<TvboxPlayDecision> => {
    const reference = parseReference(episodeId, "e");
    const storedEpisode = episodes.get(reference);
    if (!storedEpisode) return fail("tvbox_invalid_reference", "引用无效");

    const payload = parsePayload(await invokeSpider(() => spider.play(storedEpisode.flag, storedEpisode.target)));
    if (!isRecord(payload)) return invalidResponse();
    const parse = optionalFlag(payload.parse);
    const jx = optionalFlag(payload.jx);

    if (parse === 1 || jx === 1) return { status: "needs_parser" };
    if (parse !== 0) return { status: "unsupported" };
    if (hasNonEmptyPlayUrl(payload.playUrl)) return { status: "unsupported" };
    if (needsHeaders(payload.header) || needsHeaders(payload.headers)) return { status: "unsupported" };
    return { status: isDirectHttpsTarget(payload.url) ? "direct_candidate" : "unsupported" };
  };

  return {
    descriptor,
    configuration,
    search: (input) => runProviderSearch(searchContract, input),
    detail,
    play,
  };
}

export { ProviderSearchUnavailableError };
