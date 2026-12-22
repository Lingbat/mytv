import type { Env } from "../env";

/**
 * Server-side TMDB v3 client used only by /api/vod/meta.
 *
 * - TMDB_READ_ACCESS_TOKEN (v4 Bearer) wins; TMDB_API_KEY (v3 query) is a fallback.
 * - Nothing here logs or returns the credentials, request URLs or raw upstream
 *   error bodies. Callers only see a generic TmdbUnavailableError.
 * - Search/detail work is cached in-process (bounded TTL + capacity). Cached
 *   values are sanitised DTOs, never tokens or raw responses.
 * - External links are constructed here from validated fields only: images must
 *   be TMDB image paths and trailers must have an 11-character YouTube key.
 */

export type TmdbMediaType = "movie" | "tv";
export type TmdbSearchHint = TmdbMediaType | "any";

export interface TmdbCastMember {
  name: string;
  character: string;
  profile: string;
}

export interface TmdbSimilar {
  tmdbId: number;
  mediaType: TmdbMediaType;
  title: string;
  originalTitle: string;
  year: string;
  poster: string;
  overview: string;
  rating: number | null;
}

export interface TmdbTrailer {
  name: string;
  url: string;
}

export interface TmdbMeta {
  tmdbId: number;
  /** Optional IMDb id copied from TMDB external_ids; never an IMDb rating. */
  imdbId?: string;
  mediaType: TmdbMediaType;
  title: string;
  originalTitle: string;
  overview: string;
  tagline: string;
  rating: number | null;
  voteCount: number;
  genres: string[];
  runtime: number | null;
  seasons: number | null;
  episodes: number | null;
  releaseDate: string;
  originalLanguage: string;
  countries: string[];
  poster: string;
  backdrop: string;
  cast: TmdbCastMember[];
  directors: string[];
  writers: string[];
  trailer: TmdbTrailer | null;
  similar: TmdbSimilar[];
}

export interface TmdbFilm {
  name: string;
  year?: string;
  type?: string;
}

export interface TmdbDeps {
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

export interface TmdbPersonKnownFor {
  title: string;
  year: string;
  mediaType: TmdbMediaType;
}

export interface TmdbPersonSearchResult {
  tmdbId: number;
  name: string;
  originalName: string;
  profile: string;
  knownForDepartment: string;
  popularity: number;
  knownFor: TmdbPersonKnownFor[];
}

export interface TmdbPersonCredit {
  tmdbId: number;
  mediaType: TmdbMediaType;
  title: string;
  originalTitle: string;
  year: string;
  releaseDate: string;
  poster: string;
  rating: number | null;
  voteCount: number;
  character: string;
  popularity: number;
  creditId: string;
}

export interface TmdbPersonDetails {
  tmdbId: number;
  name: string;
  originalName: string;
  profile: string;
  biography: string;
  birthday: string;
  placeOfBirth: string;
  knownForDepartment: string;
  credits: TmdbPersonCredit[];
}

/** Upstream failure wrapper. The message is deliberately generic. */
export class TmdbUnavailableError extends Error {
  constructor() {
    super("tmdb unavailable");
    this.name = "TmdbUnavailableError";
  }
}

/** Internal "no such person" signal: a 404 on a person id is a miss, not an outage. */
class TmdbMissingError extends Error {
  constructor() {
    super("tmdb missing");
    this.name = "TmdbMissingError";
  }
}

export type TmdbImageSize = "w185" | "w300" | "w500" | "w780" | "w1280";

const API_BASE = "https://api.themoviedb.org/3";
const IMAGE_BASE = "https://image.tmdb.org/t/p";
const SEARCH_TTL = 24 * 60 * 60 * 1000;
const DETAIL_TTL = 12 * 60 * 60 * 1000;
const LOOKUP_TTL = 12 * 60 * 60 * 1000;
const MISS_TTL = 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 7000;
const MAX_SEARCH = 200;
const MAX_DETAILS = 200;
const MAX_LOOKUPS = 200;
const PERSON_SEARCH_TTL = 24 * 60 * 60 * 1000;
const PERSON_DETAIL_TTL = 12 * 60 * 60 * 1000;
const MAX_PERSON_SEARCHES = 100;
const MAX_PERSON_DETAILS = 200;
const PERSON_SEARCH_MAX = 6;
const PERSON_KNOWN_FOR_MAX = 6;
const PERSON_CREDITS_MAX = 40;

type Raw = Record<string, unknown>;

interface Candidate {
  id: number;
  mediaType: TmdbMediaType;
  title: string;
  originalTitle: string;
  overview: string;
  releaseDate: string;
  year: string;
  posterPath: unknown;
  popularity: number;
  rating: number | null;
  voteCount: number;
}

interface CacheEntry<T> {
  value: T;
  expires: number;
}

const searches = new Map<string, CacheEntry<Candidate[]>>();
const details = new Map<string, CacheEntry<TmdbMeta>>();
const lookups = new Map<string, CacheEntry<TmdbMeta | null>>();
const personSearches = new Map<string, CacheEntry<TmdbPersonSearchResult[]>>();
const personDetails = new Map<string, CacheEntry<TmdbPersonDetails | null>>();
const pending = new Map<string, Promise<unknown>>();

/** Drop all in-process caches (used by tests and after a credential change). */
export function clearTmdbCache(): void {
  searches.clear();
  details.clear();
  lookups.clear();
  personSearches.clear();
  personDetails.clear();
  pending.clear();
}

/** Bounded-cache introspection for tests; does not expose any data. */
export function tmdbCacheStats(): {
  searches: number;
  details: number;
  lookups: number;
  personSearches: number;
  personDetails: number;
} {
  return {
    searches: searches.size,
    details: details.size,
    lookups: lookups.size,
    personSearches: personSearches.size,
    personDetails: personDetails.size,
  };
}

export function tmdbEnabled(
  env: Pick<Env, "TMDB_READ_ACCESS_TOKEN" | "TMDB_API_KEY">,
): boolean {
  return Boolean(trim(env.TMDB_READ_ACCESS_TOKEN) || trim(env.TMDB_API_KEY));
}

function trim(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function rawObject(value: unknown): Raw {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Raw)
    : {};
}

function rawArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Plain text from upstream: no control characters, collapsed whitespace, bounded. */
export function tmdbText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/<[^>]*>/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * Normalise a title for matching: NFKC, lower-case, then keep only letters and
 * digits. Handles full-width punctuation, spaces and "：" vs ":" differences.
 */
export function normalizeTitle(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

export function yearOf(value: unknown): string {
  if (typeof value !== "string") return "";
  const match = /^(\d{4})/.exec(value.trim());
  return match ? match[1] : "";
}

/**
 * Provider types are coarse ("电影", "电视剧", "动漫", "喜剧片", ...). Use them
 * as a preference when ranking movie vs TV candidates. "any" means both types
 * are equally acceptable.
 */
export function mediaHint(type: unknown): TmdbSearchHint {
  const text = typeof type === "string" ? type.normalize("NFKC").trim() : "";
  if (!text) return "any";
  if (/^(?:movie|short)$/i.test(text)) return "movie";
  if (/^(?:tv|series|anime|variety|documentary|doc|show)$/i.test(text)) return "tv";
  if (/纪录|记录|综艺/.test(text)) return "tv";
  if (/电影|剧场版/.test(text)) return "movie";
  if (/动漫|动画/.test(text)) return "tv";
  if (/片$/.test(text)) return "movie";
  if (/剧/.test(text)) return "tv";
  return "any";
}

/** Build an official TMDB image URL. Anything else is rejected. */
export function tmdbImage(path: unknown, size: TmdbImageSize): string {
  if (typeof path !== "string") return "";
  const clean = path.trim();
  if (!/^\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:jpe?g|png|webp)$/i.test(clean)) return "";
  switch (size) {
    case "w185":
    case "w300":
    case "w500":
    case "w780":
    case "w1280":
      return `${IMAGE_BASE}/${size}${clean}`;
    default:
      return "";
  }
}

function ratingOf(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 10) return null;
  return Math.round(n * 10) / 10;
}

function countOf(value: unknown): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function uniqueNames(values: unknown[], limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const name = tmdbText(value, 80);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= limit) break;
  }
  return out;
}

/** Dice coefficient over character bigrams (used only as a weak title signal). */
export function titleSimilarity(left: string, right: string): number {
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.length < 2 || right.length < 2) return 0;
  const bigrams = new Map<string, number>();
  for (let i = 0; i < left.length - 1; i++) {
    const gram = left.slice(i, i + 2);
    bigrams.set(gram, (bigrams.get(gram) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < right.length - 1; i++) {
    const gram = right.slice(i, i + 2);
    const count = bigrams.get(gram) ?? 0;
    if (count > 0) {
      overlap++;
      bigrams.set(gram, count - 1);
    }
  }
  return (2 * overlap) / (left.length + right.length - 2);
}

function titleScore(query: string, candidate: Pick<Candidate, "title" | "originalTitle">): number {
  const q = normalizeTitle(query);
  if (!q) return 0;
  let best = 0;
  for (const raw of [candidate.title, candidate.originalTitle]) {
    const name = normalizeTitle(raw);
    if (!name) continue;
    if (name === q) return 100;
    if (q.length >= 2 && name.length >= 2 && (name.includes(q) || q.includes(name))) {
      best = Math.max(best, 72 - Math.min(24, Math.abs(name.length - q.length) * 4));
    } else {
      best = Math.max(best, Math.round(titleSimilarity(q, name) * 60));
    }
  }
  return best;
}

/**
 * Score a search candidate. Returns null when the candidate is not acceptable:
 * a weak title, or a release year more than two years away. A same-title remake
 * is disambiguated by year; movie vs TV by the provider type hint.
 */
export function scoreTmdbCandidate(
  query: string,
  year: string,
  hint: TmdbSearchHint,
  candidate: Pick<
    Candidate,
    "title" | "originalTitle" | "year" | "mediaType" | "popularity" | "voteCount"
  >,
): number | null {
  const title = titleScore(query, candidate);
  if (title < 25) return null;
  const wantedYear = /^\d{4}$/.test(year) ? Number(year) : 0;
  const candidateYear = /^\d{4}$/.test(candidate.year) ? Number(candidate.year) : 0;
  let yearScore = 0;
  if (wantedYear && candidateYear) {
    const delta = Math.abs(wantedYear - candidateYear);
    if (delta > 2) return null;
    yearScore = delta === 0 ? 30 : delta === 1 ? 18 : 6;
  }
  // Only an exact title may match without a near year; fuzzy/substring titles
  // (e.g. a sequel sharing a prefix) need release-year support.
  if (title < 90 && yearScore < 18) return null;
  if (hint !== "any" && hint !== candidate.mediaType) return null;
  const typeScore = hint === "any" ? 0 : 15;
  const popularity = Math.max(0, Number(candidate.popularity) || 0);
  const popularityScore = Math.min(4, Math.log10(popularity + 1));
  const votes = Math.max(0, Number(candidate.voteCount) || 0);
  const voteScore = Math.min(2, Math.log10(votes + 1) / 2);
  return title + yearScore + typeScore + popularityScore + voteScore;
}

function candidateFrom(value: unknown, mediaType: TmdbMediaType): Candidate | null {
  const raw = rawObject(value);
  const id = Number(raw.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const movie = mediaType === "movie";
  const title = tmdbText(movie ? raw.title : raw.name, 160);
  const originalTitle = tmdbText(movie ? raw.original_title : raw.original_name, 160);
  if (!title && !originalTitle) return null;
  const releaseDate = movie ? raw.release_date : raw.first_air_date;
  return {
    id,
    mediaType,
    title: title || originalTitle,
    originalTitle: originalTitle || title,
    overview: tmdbText(raw.overview, 1200),
    releaseDate: typeof releaseDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(releaseDate)
      ? releaseDate
      : "",
    year: yearOf(typeof releaseDate === "string" ? releaseDate : undefined),
    posterPath: raw.poster_path,
    popularity: Number(raw.popularity) || 0,
    rating: ratingOf(raw.vote_average),
    voteCount: countOf(raw.vote_count),
  };
}

function cacheGet<T>(cache: Map<string, CacheEntry<T>>, key: string, now: number): T | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expires <= now) {
    cache.delete(key);
    return undefined;
  }
  // Refresh recency so eviction drops the least recently used entry.
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

function cacheSet<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  value: T,
  expires: number,
  max: number,
): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { value, expires });
  while (cache.size > max) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function cached<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  ttl: number,
  max: number,
  now: () => number,
  load: () => Promise<T>,
): Promise<T> {
  const hit = cacheGet(cache, key, now());
  if (hit !== undefined || cache.has(key)) return hit as T;
  const running = pending.get(key);
  if (running) return running as Promise<T>;
  const promise = (async () => {
    const value = await load();
    cacheSet(cache, key, value, now() + ttl, max);
    return value;
  })();
  pending.set(key, promise);
  try {
    return await promise;
  } finally {
    pending.delete(key);
  }
}

async function tmdbRequest(
  path: string,
  params: Record<string, string>,
  env: Pick<Env, "TMDB_READ_ACCESS_TOKEN" | "TMDB_API_KEY">,
  deps: TmdbDeps,
  options: { notFound?: "missing" } = {},
): Promise<Raw> {
  const token = trim(env.TMDB_READ_ACCESS_TOKEN);
  const key = trim(env.TMDB_API_KEY);
  if (!token && !key) throw new TmdbUnavailableError();

  let url: URL;
  try {
    url = new URL(API_BASE + path);
  } catch {
    throw new TmdbUnavailableError();
  }
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  else url.searchParams.set("api_key", key);

  const fetchImpl = deps.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    Math.max(1, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  );
  try {
    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        method: "GET",
        headers,
        signal: controller.signal,
        // Workers fetch only accepts "follow" or "manual"; a redirect is
        // never followed for this API call and is rejected below.
        redirect: "manual",
      });
    } catch {
      throw new TmdbUnavailableError();
    }
    if (response.status === 404 && options.notFound === "missing") {
      throw new TmdbMissingError();
    }
    if (response.status >= 300 && response.status < 400) {
      throw new TmdbUnavailableError();
    }
    if (!response.ok) {
      throw new TmdbUnavailableError();
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new TmdbUnavailableError();
    }
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      throw new TmdbUnavailableError();
    }
    return data as Raw;
  } finally {
    clearTimeout(timer);
  }
}

async function searchTmdb(
  mediaType: TmdbMediaType,
  query: string,
  env: Pick<Env, "TMDB_READ_ACCESS_TOKEN" | "TMDB_API_KEY">,
  deps: TmdbDeps,
  now: () => number,
): Promise<Candidate[]> {
  const normalized = normalizeTitle(query);
  if (!normalized) return [];
  const key = `search:${mediaType}:${normalized}`;
  return cached(searches, key, SEARCH_TTL, MAX_SEARCH, now, async () => {
    const data = await tmdbRequest(
      `/search/${mediaType}`,
      { query, language: "zh-CN", include_adult: "false", page: "1" },
      env,
      deps,
    );
    return rawArray(data.results)
      .slice(0, 20)
      .map((item) => candidateFrom(item, mediaType))
      .filter((item): item is Candidate => item !== null);
  });
}

function pickTrailer(videos: unknown): TmdbTrailer | null {
  const rank = (video: Raw): number => {
    const type = tmdbText(video.type, 20);
    const official = video.official === true ? 0 : 1;
    const language = tmdbText(video.iso_639_1, 8).toLowerCase();
    const lang = language === "zh" ? 0 : language === "en" ? 1 : 2;
    const kind = type === "Trailer" ? 0 : type === "Teaser" ? 1 : 9;
    return kind * 100 + official * 10 + lang;
  };
  const candidates: { video: Raw; key: string }[] = [];
  for (const item of rawArray(videos)) {
    const video = rawObject(item);
    if (tmdbText(video.site, 20).toLowerCase() !== "youtube") continue;
    const type = tmdbText(video.type, 20);
    if (type !== "Trailer" && type !== "Teaser") continue;
    const key = tmdbText(video.key, 20);
    if (!/^[A-Za-z0-9_-]{11}$/.test(key)) continue;
    candidates.push({ video, key });
  }
  if (!candidates.length) return null;
  candidates.sort((left, right) => rank(left.video) - rank(right.video));
  const chosen = candidates[0];
  return {
    name: tmdbText(chosen.video.name, 120) || "预告片",
    url: `https://www.youtube.com/watch?v=${chosen.key}`,
  };
}

function similarFrom(raw: Raw, mediaType: TmdbMediaType, selfId: number): TmdbSimilar[] {
  const out: TmdbSimilar[] = [];
  const seen = new Set<string>();
  for (const group of ["recommendations", "similar"]) {
    for (const item of rawArray(rawObject(raw[group]).results)) {
      if (out.length >= 8) return out;
      const entry = rawObject(item);
      const typeText = tmdbText(entry.media_type, 8);
      const type: TmdbMediaType | "" =
        typeText === "movie" || typeText === "tv" ? typeText : typeText === "" ? mediaType : "";
      if (!type) continue;
      const id = Number(entry.id);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      if (type === mediaType && id === selfId) continue;
      const dedupe = `${type}:${id}`;
      if (seen.has(dedupe)) continue;
      const movie = type === "movie";
      const title = tmdbText(movie ? entry.title : entry.name, 160);
      const originalTitle = tmdbText(movie ? entry.original_title : entry.original_name, 160);
      if (!title && !originalTitle) continue;
      const date = movie ? entry.release_date : entry.first_air_date;
      seen.add(dedupe);
      out.push({
        tmdbId: id,
        mediaType: type,
        title: title || originalTitle,
        originalTitle: originalTitle || title,
        year: yearOf(typeof date === "string" ? date : undefined),
        poster: tmdbImage(entry.poster_path, "w500"),
        overview: tmdbText(entry.overview, 240),
        rating: ratingOf(entry.vote_average),
      });
    }
  }
  return out;
}

/**
 * Turn a TMDB detail response into the safe DTO sent to the browser. Only
 * fields listed in TmdbMeta are copied; everything else is dropped.
 */
export function normalizeTmdbDetail(
  value: unknown,
  mediaType: TmdbMediaType,
  fallbackId?: number,
): TmdbMeta {
  const raw = rawObject(value);
  const movie = mediaType === "movie";
  const id = Number(raw.id);
  const tmdbId = Number.isSafeInteger(id) && id > 0 ? id : fallbackId && fallbackId > 0 ? fallbackId : 0;
  const title = tmdbText(movie ? raw.title : raw.name, 200);
  const originalTitle = tmdbText(movie ? raw.original_title : raw.original_name, 200);
  const release = movie ? raw.release_date : raw.first_air_date;
  const releaseDate = typeof release === "string" && /^\d{4}-\d{2}-\d{2}$/.test(release)
    ? release
    : "";
  const credits = rawObject(raw.credits);
  const crew = rawArray(credits.crew).map(rawObject);
  const createdBy = rawArray(raw.created_by).map((entry) => tmdbText(rawObject(entry).name, 80));
  const crewDirectors = crew
    .filter((member) => tmdbText(member.job, 40) === "Director")
    .map((member) => tmdbText(member.name, 80));
  const directors = uniqueNames(
    movie || crewDirectors.length ? crewDirectors : createdBy,
    6,
  );
  const writerJobs = new Set(["Writer", "Screenplay", "Story", "Teleplay", "Author", "Novel"]);
  const writers = uniqueNames(
    [
      ...crew
        .filter((member) => writerJobs.has(tmdbText(member.job, 40)))
        .map((member) => tmdbText(member.name, 80)),
      ...(mediaType === "tv" ? createdBy : []),
    ],
    6,
  );
  const cast: TmdbCastMember[] = [];
  for (const member of rawArray(credits.cast).map(rawObject).slice(0, 12)) {
    const name = tmdbText(member.name, 80);
    if (!name) continue;
    cast.push({
      name,
      character: tmdbText(member.character, 100),
      profile: tmdbImage(member.profile_path, "w185"),
    });
  }
  const genres = uniqueNames(
    rawArray(raw.genres).map((genre) => tmdbText(rawObject(genre).name, 40)),
    10,
  );
  const countryValues = rawArray(raw.production_countries)
    .map((country) => tmdbText(rawObject(country).name, 60))
    .filter(Boolean);
  const countries = uniqueNames(
    countryValues.length ? countryValues : rawArray(raw.origin_country),
    6,
  );
  const language = tmdbText(raw.original_language, 12);
  const runtime = movie ? countOf(raw.runtime) : 0;
  const seasons = movie ? 0 : countOf(raw.number_of_seasons);
  const episodes = movie ? 0 : countOf(raw.number_of_episodes);
  const externalIds = rawObject(raw.external_ids);
  const imdbRaw = tmdbText(externalIds.imdb_id ?? raw.imdb_id, 20);
  const imdbId = /^tt\d{7,10}$/.test(imdbRaw) ? imdbRaw : "";

  return {
    tmdbId,
    ...(imdbId ? { imdbId } : {}),
    mediaType,
    title: title || originalTitle,
    originalTitle: originalTitle || title,
    overview: tmdbText(raw.overview, 1600),
    tagline: tmdbText(raw.tagline, 200),
    rating: ratingOf(raw.vote_average),
    voteCount: countOf(raw.vote_count),
    genres,
    runtime: runtime || null,
    seasons: seasons || null,
    episodes: episodes || null,
    releaseDate,
    originalLanguage: /^[a-z]{2}(?:-[A-Za-z]{2,4})?$/.test(language) ? language : "",
    countries,
    poster: tmdbImage(raw.poster_path, "w500"),
    backdrop: tmdbImage(raw.backdrop_path, "w1280"),
    cast,
    directors,
    writers,
    trailer: pickTrailer(rawObject(raw.videos).results),
    similar: similarFrom(raw, mediaType, tmdbId),
  };
}

async function detailTmdb(
  mediaType: TmdbMediaType,
  id: number,
  env: Pick<Env, "TMDB_READ_ACCESS_TOKEN" | "TMDB_API_KEY">,
  deps: TmdbDeps,
  now: () => number,
): Promise<TmdbMeta> {
  const key = `detail:${mediaType}:${id}`;
  return cached(details, key, DETAIL_TTL, MAX_DETAILS, now, async () => {
    const data = await tmdbRequest(
      `/${mediaType}/${id}`,
      {
        language: "zh-CN",
        append_to_response: "credits,videos,recommendations,similar,external_ids",
      },
      env,
      deps,
    );
    return normalizeTmdbDetail(data, mediaType, id);
  });
}

/**
 * Search both movie and TV (the provider type only biases ranking) and fetch
 * details for the best candidate. Returns null when nothing matches. Throws
 * TmdbUnavailableError for transport/upstream failures.
 */
export async function tmdbLookup(
  film: TmdbFilm,
  env: Pick<Env, "TMDB_READ_ACCESS_TOKEN" | "TMDB_API_KEY">,
  deps: TmdbDeps = {},
): Promise<TmdbMeta | null> {
  if (!tmdbEnabled(env)) return null;
  const query = tmdbText(film.name, 100);
  if (!query) return null;
  const year = /^\d{4}$/.test(film.year ?? "") ? film.year! : "";
  const hint = mediaHint(film.type);
  const now = deps.now ?? Date.now;
  const key = `lookup:${hint}:${year}:${normalizeTitle(query)}`;
  const hit = cacheGet(lookups, key, now());
  if (hit !== undefined || lookups.has(key)) return hit ?? null;
  const running = pending.get(key);
  if (running) return running as Promise<TmdbMeta | null>;
  const promise = (async () => {
    const [movies, shows] = await Promise.all([
      searchTmdb("movie", query, env, deps, now),
      searchTmdb("tv", query, env, deps, now),
    ]);
    let best: { candidate: Candidate; score: number } | null = null;
    for (const candidate of [...movies, ...shows]) {
      const score = scoreTmdbCandidate(query, year, hint, candidate);
      if (score === null) continue;
      if (!best || score > best.score) best = { candidate, score };
    }
    if (!best) return null;
    return detailTmdb(best.candidate.mediaType, best.candidate.id, env, deps, now);
  })();
  pending.set(key, promise);
  try {
    const result = await promise;
    cacheSet(lookups, key, result, now() + (result ? LOOKUP_TTL : MISS_TTL), MAX_LOOKUPS);
    return result;
  } finally {
    pending.delete(key);
  }
}

async function searchTmdbNoStore(
  mediaType: TmdbMediaType,
  query: string,
  env: Pick<Env, "TMDB_READ_ACCESS_TOKEN" | "TMDB_API_KEY">,
  deps: TmdbDeps,
): Promise<Candidate[]> {
  const data = await tmdbRequest(
    `/search/${mediaType}`,
    { query, language: "zh-CN", include_adult: "false", page: "1" },
    env,
    deps,
  );
  return rawArray(data.results)
    .slice(0, 20)
    .map((item) => candidateFrom(item, mediaType))
    .filter((item): item is Candidate => item !== null);
}

async function detailTmdbNoStore(
  mediaType: TmdbMediaType,
  id: number,
  env: Pick<Env, "TMDB_READ_ACCESS_TOKEN" | "TMDB_API_KEY">,
  deps: TmdbDeps,
): Promise<TmdbMeta> {
  const data = await tmdbRequest(
    `/${mediaType}/${id}`,
    {
      language: "zh-CN",
      append_to_response: "credits,videos,recommendations,similar",
    },
    env,
    deps,
  );
  return normalizeTmdbDetail(data, mediaType, id);
}

/**
 * Cache-free TMDB lookup for privacy-space metadata opt-in.
 *
 * It deliberately neither reads nor writes `searches`, `details`, `lookups` or
 * `pending`. Keeping private film titles out of those shared in-process maps
 * prevents a later ordinary request from observing cached private lookups and
 * avoids a private result entering shared cache. Callers must handle the same
 * `TmdbUnavailableError` and null-match contract as `tmdbLookup`.
 */
export async function tmdbLookupNoStore(
  film: TmdbFilm,
  env: Pick<Env, "TMDB_READ_ACCESS_TOKEN" | "TMDB_API_KEY">,
  deps: TmdbDeps = {},
): Promise<TmdbMeta | null> {
  if (!tmdbEnabled(env)) return null;
  const query = tmdbText(film.name, 100);
  if (!query) return null;
  const year = /^\d{4}$/.test(film.year ?? "") ? film.year! : "";
  const hint = mediaHint(film.type);
  const [movies, shows] = await Promise.all([
    searchTmdbNoStore("movie", query, env, deps),
    searchTmdbNoStore("tv", query, env, deps),
  ]);
  let best: { candidate: Candidate; score: number } | null = null;
  for (const candidate of [...movies, ...shows]) {
    const score = scoreTmdbCandidate(query, year, hint, candidate);
    if (score === null) continue;
    if (!best || score > best.score) best = { candidate, score };
  }
  if (!best) return null;
  return detailTmdbNoStore(best.candidate.mediaType, best.candidate.id, env, deps);
}

function popularityOf(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Math.min(n, 1e9) * 1000) / 1000;
}

function validId(value: unknown): number {
  const n = Number(value);
  // TMDB person ids are decimal numbers of at most 10 digits (same bound as
  // the route). This also keeps the interpolated /person/{id} path numeric.
  return Number.isSafeInteger(n) && n > 0 && n <= 9_999_999_999 ? n : 0;
}

/**
 * Normalise one /search/person candidate. Only fields listed in
 * TmdbPersonSearchResult are copied; the profile photo must be a strict TMDB
 * filename and is always served from the official image host.
 */
export function normalizeTmdbPersonSummary(value: unknown): TmdbPersonSearchResult | null {
  const raw = rawObject(value);
  const tmdbId = validId(raw.id);
  if (!tmdbId) return null;
  const name = tmdbText(raw.name, 80);
  const originalName = tmdbText(raw.original_name, 80);
  if (!name && !originalName) return null;
  const knownFor: TmdbPersonKnownFor[] = [];
  const seen = new Set<string>();
  for (const item of rawArray(raw.known_for)) {
    if (knownFor.length >= PERSON_KNOWN_FOR_MAX) break;
    const entry = rawObject(item);
    const mediaType = tmdbText(entry.media_type, 8);
    if (mediaType !== "movie" && mediaType !== "tv") continue;
    const id = validId(entry.id);
    if (!id) continue;
    const dedupe = `${mediaType}:${id}`;
    if (seen.has(dedupe)) continue;
    const movie = mediaType === "movie";
    const title = tmdbText(movie ? entry.title : entry.name, 160);
    if (!title) continue;
    const date = movie ? entry.release_date : entry.first_air_date;
    seen.add(dedupe);
    knownFor.push({
      title,
      year: yearOf(typeof date === "string" ? date : undefined),
      mediaType,
    });
  }
  return {
    tmdbId,
    name: name || originalName,
    originalName: originalName || name,
    profile: tmdbImage(raw.profile_path, "w185"),
    knownForDepartment: tmdbText(raw.known_for_department, 40),
    popularity: popularityOf(raw.popularity),
    knownFor,
  };
}

function personCreditFrom(value: unknown): TmdbPersonCredit | null {
  const raw = rawObject(value);
  const mediaType = tmdbText(raw.media_type, 8);
  if (mediaType !== "movie" && mediaType !== "tv") return null;
  const tmdbId = validId(raw.id);
  if (!tmdbId) return null;
  const movie = mediaType === "movie";
  const title = tmdbText(movie ? raw.title : raw.name, 200);
  const originalTitle = tmdbText(movie ? raw.original_title : raw.original_name, 200);
  if (!title && !originalTitle) return null;
  const date = movie ? raw.release_date : raw.first_air_date;
  const releaseDate =
    typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date.trim()) ? date.trim() : "";
  const year = yearOf(releaseDate);
  // "有效 title/年份": a work without a usable release year is not shown, so
  // the UI never offers an undated/placeholder credit as a searchable film.
  if (!year) return null;
  const creditRaw = tmdbText(raw.credit_id, 80);
  const creditId = /^[A-Za-z0-9_-]{1,80}$/.test(creditRaw) ? creditRaw : "";
  return {
    tmdbId,
    mediaType,
    title: title || originalTitle,
    originalTitle: originalTitle || title,
    year,
    releaseDate,
    poster: tmdbImage(raw.poster_path, "w500"),
    rating: ratingOf(raw.vote_average),
    voteCount: countOf(raw.vote_count),
    character: tmdbText(raw.character, 120),
    popularity: popularityOf(raw.popularity),
    creditId,
  };
}

function comparePersonCredits(left: TmdbPersonCredit, right: TmdbPersonCredit): number {
  if (left.popularity !== right.popularity) return right.popularity - left.popularity;
  if (left.year !== right.year) return left.year < right.year ? 1 : -1;
  if (left.title !== right.title) return left.title < right.title ? -1 : 1;
  if (left.mediaType !== right.mediaType) return left.mediaType < right.mediaType ? -1 : 1;
  return left.tmdbId - right.tmdbId;
}

/**
 * Normalise /person/{id}?append_to_response=combined_credits into the safe DTO.
 * Credits come from combined_credits.cast only, are de-duplicated by
 * media_type+id, ordered by popularity (then newest year), and capped at 40.
 * Returns null when the payload has no usable identity.
 */
export function normalizeTmdbPersonDetails(
  value: unknown,
  fallbackId?: number,
): TmdbPersonDetails | null {
  const raw = rawObject(value);
  const tmdbId = validId(raw.id) || validId(fallbackId);
  if (!tmdbId) return null;
  const name = tmdbText(raw.name, 80);
  const originalName = tmdbText(raw.original_name, 80);
  if (!name && !originalName) return null;
  const birthdayText = tmdbText(raw.birthday, 10);
  const birthday = /^\d{4}-\d{2}-\d{2}$/.test(birthdayText) ? birthdayText : "";
  const credits: TmdbPersonCredit[] = [];
  const seen = new Set<string>();
  for (const item of rawArray(rawObject(raw.combined_credits).cast)) {
    const credit = personCreditFrom(item);
    if (!credit) continue;
    const dedupe = `${credit.mediaType}:${credit.tmdbId}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    credits.push(credit);
  }
  credits.sort(comparePersonCredits);
  return {
    tmdbId,
    name: name || originalName,
    originalName: originalName || name,
    profile: tmdbImage(raw.profile_path, "w500"),
    biography: tmdbText(raw.biography, 2000),
    birthday,
    placeOfBirth: tmdbText(raw.place_of_birth, 160),
    knownForDepartment: tmdbText(raw.known_for_department, 40),
    credits: credits.slice(0, PERSON_CREDITS_MAX),
  };
}

/**
 * GET /search/person (zh-CN, adults excluded, first page) -> at most 6 safe
 * candidates. No credentials/blank query returns [] without a network call.
 * Transport/upstream failures throw TmdbUnavailableError.
 */
export async function tmdbPersonSearch(
  query: string,
  env: Pick<Env, "TMDB_READ_ACCESS_TOKEN" | "TMDB_API_KEY">,
  deps: TmdbDeps = {},
): Promise<TmdbPersonSearchResult[]> {
  if (!tmdbEnabled(env)) return [];
  const text = tmdbText(query, 50);
  const normalized = normalizeTitle(text);
  if (!normalized) return [];
  const now = deps.now ?? Date.now;
  const key = `person-search:${normalized}`;
  return cached(personSearches, key, PERSON_SEARCH_TTL, MAX_PERSON_SEARCHES, now, async () => {
    const data = await tmdbRequest(
      "/search/person",
      { query: text, language: "zh-CN", include_adult: "false", page: "1" },
      env,
      deps,
    );
    const out: TmdbPersonSearchResult[] = [];
    const seen = new Set<number>();
    for (const item of rawArray(data.results)) {
      if (out.length >= PERSON_SEARCH_MAX) break;
      const person = normalizeTmdbPersonSummary(item);
      if (!person || seen.has(person.tmdbId)) continue;
      seen.add(person.tmdbId);
      out.push(person);
    }
    return out;
  });
}

/**
 * GET /person/{id}?append_to_response=combined_credits -> safe person DTO.
 * Returns null when TMDB has no such person (404), when the id is invalid or
 * when TMDB is not configured. Every other upstream/transport problem throws
 * TmdbUnavailableError.
 */
export async function tmdbPersonDetails(
  tmdbId: number,
  env: Pick<Env, "TMDB_READ_ACCESS_TOKEN" | "TMDB_API_KEY">,
  deps: TmdbDeps = {},
): Promise<TmdbPersonDetails | null> {
  const id = validId(tmdbId);
  if (!id) return null;
  if (!tmdbEnabled(env)) return null;
  const now = deps.now ?? Date.now;
  const key = `person-detail:${id}`;
  return cached(personDetails, key, PERSON_DETAIL_TTL, MAX_PERSON_DETAILS, now, async () => {
    let data: Raw | null;
    try {
      data = await tmdbRequest(
        `/person/${id}`,
        { language: "zh-CN", append_to_response: "combined_credits" },
        env,
        deps,
        { notFound: "missing" },
      );
    } catch (error) {
      if (error instanceof TmdbMissingError) return null;
      throw error;
    }
    if (data === null) return null;
    // A 200 response without a usable person (unexpected shape) is treated as
    // "not matched" like a 404, never as an outage with leaked details.
    return normalizeTmdbPersonDetails(data, id);
  });
}
