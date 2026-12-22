/*
 * Unified film library for ordinary VOD providers and general HPP plugins.
 *
 * A library record is keyed by a trusted content identity (TMDB/IMDb id) when
 * one is available; otherwise it stays scoped to its provider/plugin item.
 * Provider/plugin ids live only in source refs, so uninstalling a plugin never
 * removes the favourite. Users can explicitly bind another source later.
 */

export const LIBRARY_SCHEMA = 2;
export const LIBRARY_KINDS = Object.freeze({
  favorite: 'vodFav',
  history: 'vodHistory',
  group: 'vodGroup',
  search: 'vodSearch',
  line: 'vodLine',
  rate: 'vodRate',
  skip: 'vodSkip',
});

const MAX_SOURCES = 16;
const MAX_HISTORY = 60;
const CANONICAL_ID = /^(?:tmdb:(?:movie|tv):\d+|imdb:tt\d{7,10}|src:(?:vod|hpp):[^:]+:.+|legacy:.+)$/;
const TMDB_ID = /^(?:movie|tv)$/;
const IMDB_ID = /^tt\d{7,10}$/;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 240) => {
  if (value === null || value === undefined) return '';
  const clean = String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max).trim() : clean;
};
const short = (value) => text(value, 40);
const number = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};
const nonNegativeInt = (value) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};
const positiveInt = (value) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
};
const minPositive = (...values) => {
  const nums = values.map(Number).filter((n) => Number.isFinite(n) && n > 0);
  return nums.length ? Math.min(...nums) : undefined;
};
const ratingValue = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= 10 ? Math.round(n * 10) / 10 : undefined;
};
const encodePart = (value, max = 240) => encodeURIComponent(text(value, max)).slice(0, max * 3);
const compactTitle = (value) => typeof value === 'string'
  ? value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  : '';
const cleanLabels = (value, limit, max) => {
  const rows = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[、,，/|;；]+/) : [];
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const label = text(row, max);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    out.push(label);
    if (out.length >= limit) break;
  }
  return out;
};

export function mediaKindOf(value) {
  const raw = typeof value === 'string'
    ? value
    : text(value?.mediaKind ?? value?.mediaType ?? value?.kind ?? value?.type, 40);
  const s = raw.normalize('NFKC').toLowerCase().trim();
  if (!s) return '';
  if (/综艺|variety|^show$/.test(s)) return 'show';
  if (/动漫|动画|anime/.test(s)) return 'anime';
  if (/纪录|记录|documentary|^doc$/.test(s)) return 'doc';
  if (/^short$/.test(s)) return 'short';
  if (/^live$/.test(s)) return 'live';
  if (/电影|movie|片$/.test(s)) return 'movie';
  if (/电视剧|连续剧|剧集|series|^tv$|剧$|^国产|^港剧|^韩剧|^欧美|^台剧|^日剧|^网剧/.test(s)) return 'tv';
  return '';
}

export function yearOfValue(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1000 && value <= 2999) return String(value);
  const raw = text(value, 20);
  const match = /^(\d{4})/.exec(raw);
  return match ? match[1] : '';
}

export function normalizeExternalIds(value) {
  const raw = isObject(value) ? value : {};
  const nested = isObject(raw.externalIds) ? raw.externalIds : (isObject(raw.external_ids) ? raw.external_ids : {});
  const tmdbRaw = raw.tmdbId ?? raw.tmdb_id ?? nested.tmdbId ?? nested.tmdb_id;
  const tmdbNumber = positiveInt(tmdbRaw);
  let tmdbType = [raw.tmdbType, raw.tmdb_type, raw.mediaType, raw.media_type, nested.tmdbType, nested.mediaType]
    .map((entry) => short(entry).toLowerCase())
    .find((entry) => TMDB_ID.test(entry)) || '';
  if (tmdbNumber && !tmdbType) {
    const kind = mediaKindOf(raw);
    if (kind === 'movie') tmdbType = 'movie';
    else if (['tv', 'anime', 'show', 'doc'].includes(kind)) tmdbType = 'tv';
  }
  const imdbRaw = text(raw.imdbId ?? raw.imdb_id ?? nested.imdbId ?? nested.imdb_id, 20);
  const imdbId = IMDB_ID.test(imdbRaw) ? imdbRaw : '';
  const out = {};
  if (tmdbNumber && tmdbType) {
    out.tmdbId = tmdbNumber;
    out.tmdbType = tmdbType;
  }
  if (imdbId) out.imdbId = imdbId;
  return out;
}

function normalizeRatingEntry(value, source, { authorized = false } = {}) {
  if (!isObject(value)) return null;
  const rating = ratingValue(value.value ?? value.rating ?? value.score);
  if (!rating) return null;
  if (authorized && value.authorized !== true) return null;
  const label = short(value.label ?? value.source ?? source) || source;
  return { source, label, value: rating, ...(authorized ? { authorized: true } : {}) };
}

export function normalizeRatings(value) {
  const raw = isObject(value) ? value : {};
  const out = {};
  const input = isObject(raw.ratings) ? raw.ratings : {};
  const providerInput = input.provider ?? input;
  const providerRaw = raw.rating ?? raw.score;
  const provider = ratingValue(providerInput?.value ?? providerInput?.rating ?? providerRaw);
  if (provider) {
    out.provider = {
      source: 'provider',
      label: short(raw.ratingSource ?? providerInput?.label ?? providerInput?.source) || '片源评分',
      value: provider,
    };
  }
  const tmdb = normalizeRatingEntry(input.tmdb, 'tmdb');
  if (tmdb) out.tmdb = { ...tmdb, label: short(tmdb.label) || 'TMDB' };
  const authorized = normalizeRatingEntry(input.authorized, 'authorized', { authorized: true });
  if (authorized) out.authorized = { ...authorized, label: short(authorized.label) || '授权评分' };
  return out;
}

export function primaryRating(ratings) {
  const r = normalizeRatings({ ratings });
  if (r.authorized?.value) return r.authorized;
  if (r.tmdb?.value) return r.tmdb;
  if (r.provider?.value) return r.provider;
  return null;
}

export function normalizeSourceRef(value, kindHint = '') {
  if (!isObject(value)) return null;
  const typeRaw = text(value.sourceType ?? value.kind ?? kindHint, 12).toLowerCase();
  if (typeRaw === 'hpp') {
    const sourceId = text(value.sourceId ?? value.pluginInstallId, 128);
    const itemId = text(value.itemId ?? value.detailId ?? value.mediaId, 240);
    if (!sourceId || !itemId) return null;
    const ref = {
      sourceType: 'hpp',
      sourceId,
      itemId,
      ...(text(value.pluginId, 80) ? { pluginId: text(value.pluginId, 80) } : {}),
      ...(text(value.sourceName, 120) ? { sourceName: text(value.sourceName, 120) } : {}),
    };
    return ref;
  }
  if (typeRaw === 'vod' || typeRaw === '') {
    const playId = text(value.playId ?? value.itemId ?? value.id, 240);
    if (!playId) return null;
    const rawSourceId = text(value.sourceId, 16).toLowerCase();
    const inferred = /^([a-z]{2})-\d{1,10}$/i.exec(playId)?.[1]?.toLowerCase() || '';
    const sourceId = /^[a-z]{2}$/.test(rawSourceId) ? rawSourceId : inferred;
    if (!sourceId) return null;
    return {
      sourceType: 'vod',
      sourceId,
      playId,
      ...(text(value.sourceName ?? value.source ?? value.label, 120) ? { sourceName: text(value.sourceName ?? value.source ?? value.label, 120) } : {}),
    };
  }
  return null;
}

export function hppSourceRef(plugin, itemId) {
  if (!isObject(plugin)) return null;
  return normalizeSourceRef({
    sourceType: 'hpp',
    sourceId: plugin.id,
    pluginId: plugin.pluginId,
    sourceName: plugin.name,
    itemId,
  }, 'hpp');
}

export function vodSourceRef(option) {
  if (!isObject(option)) return null;
  return normalizeSourceRef({
    sourceType: 'vod',
    sourceId: option.sourceId,
    sourceName: option.source ?? option.sourceName,
    playId: option.playId ?? option.id ?? option.itemId,
  }, 'vod');
}

export function sourceRefKey(ref) {
  if (!ref) return '';
  return ref.sourceType === 'hpp'
    ? 'hpp:' + ref.sourceId + ':' + ref.itemId
    : 'vod:' + ref.sourceId + ':' + (ref.playId || ref.itemId || '');
}

export function collectSourceRefs(value, extraRef = null) {
  const out = [];
  const seen = new Set();
  const add = (raw, hint = '') => {
    const ref = normalizeSourceRef(raw, hint);
    if (!ref) return;
    const key = sourceRefKey(ref);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(ref);
  };
  const raw = isObject(value) ? value : {};
  add(extraRef);
  if (Array.isArray(raw.sources)) for (const ref of raw.sources) add(ref);
  if (Array.isArray(raw.options)) for (const option of raw.options) add(option, 'vod');
  if (isObject(raw.source)) add(raw.source);
  if (isObject(raw.sourceRef)) add(raw.sourceRef);
  const topSourceType = text(raw.sourceType ?? raw.kind, 12).toLowerCase();
  if (topSourceType === 'hpp') {
    add({ ...raw, sourceType: 'hpp' }, 'hpp');
  } else if (topSourceType === 'vod' || raw.sourceId || raw.playId) {
    add({ ...raw, sourceType: 'vod' }, 'vod');
  } else if (/^[a-z]{2}-\d{1,10}$/i.test(text(raw.id, 240))) {
    add({ sourceType: 'vod', sourceId: raw.sourceId, sourceName: raw.source, playId: raw.id }, 'vod');
  }
  return out.slice(0, 16);
}

export function workIdFor(value, extraSource = null) {
  const raw = typeof value === 'string' ? { name: value } : (isObject(value) ? value : {});
  const external = normalizeExternalIds(raw);
  // Only trusted external identifiers can unify two sources automatically.
  // Title/year/type are display metadata, never an automatic merge key.
  if (external.tmdbId && external.tmdbType) return `tmdb:${external.tmdbType}:${external.tmdbId}`;
  if (external.imdbId) return `imdb:${external.imdbId}`;
  const explicit = text(raw.workId ?? raw.canonicalId, 512);
  if (CANONICAL_ID.test(explicit)) return explicit;
  const id = text(raw.id, 512);
  if (CANONICAL_ID.test(id)) return id;
  const refs = collectSourceRefs(raw, extraSource);
  // Without a trusted external id, use the lexicographically smallest source
  // reference so the same source set produces the same key regardless of the
  // per-device option ordering.
  let ref = refs[0] || null;
  let refKey = ref ? sourceRefKey(ref) : '';
  for (const candidate of refs.slice(1)) {
    const key = sourceRefKey(candidate);
    if (key < refKey) {
      ref = candidate;
      refKey = key;
    }
  }
  if (ref) {
    if (ref.sourceType === 'hpp') return `src:hpp:${encodePart(ref.sourceId, 96)}:${encodePart(ref.itemId, 180)}`;
    return `src:vod:${ref.sourceId}:${encodePart(ref.playId, 240)}`;
  }
  if (id) return `legacy:${encodePart(id, 400)}`;
  return '';
}

function imageUrl(value) {
  if (isObject(value)) return imageUrl(value.url);
  const raw = text(value, 1200);
  if (!raw || raw.length > 1000) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

export function makeWork(value, extraSource = null) {
  const raw = isObject(value) ? value : {};
  const sources = collectSourceRefs(raw, extraSource);
  const externalIds = normalizeExternalIds(raw);
  const ratings = normalizeRatings(raw);
  const name = text(raw.name ?? raw.title ?? raw.videoName, 180);
  const year = yearOfValue(raw.year ?? raw.releaseDate);
  const type = text(raw.type ?? raw.mediaType ?? raw.mediaKind, 40);
  const kind = mediaKindOf(raw);
  const pic = imageUrl(raw.pic ?? raw.poster ?? raw.cover ?? raw.backdrop);
  const count = positiveInt(raw.count ?? raw.episodeCount ?? raw.totalEpisodes);
  const updated = nonNegativeInt(raw.updated ?? raw.updatedAt);
  const status = text(raw.status, 40);
  const note = text(raw.note, 80);
  const genres = cleanLabels(raw.genres ?? raw.tags, 6, 30);
  const actors = cleanLabels(raw.actors ?? raw.cast, 6, 30);
  const workId = workIdFor({ ...raw, name, year, type, externalIds }, sources[0] || extraSource);
  const out = {
    workId,
    name,
    year,
    type,
    mediaKind: kind,
    pic,
    externalIds,
    ratings,
    sources,
    lastSource: normalizeSourceRef(raw.lastSource) || sources[0] || null,
  };
  if (count !== undefined) out.count = count;
  if (updated !== undefined) out.updated = updated;
  if (status) out.status = status;
  if (note) out.note = note;
  if (genres.length) out.genres = genres;
  if (actors.length) out.actors = actors;
  return out;
}

function sourceIdentityKeys(value) {
  const keys = new Set();
  const refs = collectSourceRefs(value);
  for (const ref of refs) keys.add(sourceRefKey(ref));
  const id = text(value?.id, 240);
  if (id && !CANONICAL_ID.test(id) && !refs.length) keys.add('raw:' + id);
  return keys;
}

export function sameWork(left, right) {
  if (!isObject(left) || !isObject(right)) return false;
  const leftId = workIdFor(left, collectSourceRefs(left)[0]);
  const rightId = workIdFor(right, collectSourceRefs(right)[0]);
  if (leftId && rightId && leftId === rightId) return true;
  const leftKeys = [leftId, workIdFor(left), text(left.workId, 512), text(left.canonicalId, 512)]
    .filter((k) => k && CANONICAL_ID.test(k));
  const rightKeys = [rightId, workIdFor(right), text(right.workId, 512), text(right.canonicalId, 512)]
    .filter((k) => k && CANONICAL_ID.test(k));
  if (leftKeys.some((key) => rightKeys.includes(key))) return true;
  const le = normalizeExternalIds(left);
  const re = normalizeExternalIds(right);
  if (le.tmdbId && le.tmdbType && re.tmdbId && re.tmdbType) {
    if (le.tmdbId !== re.tmdbId || le.tmdbType !== re.tmdbType) return false;
    return true;
  }
  if (le.imdbId && re.imdbId) {
    if (le.imdbId !== re.imdbId) return false;
    return true;
  }
  const lRefs = sourceIdentityKeys(left);
  const rRefs = sourceIdentityKeys(right);
  if ([...lRefs].some((key) => rRefs.has(key))) return true;
  // Different sources stay separate until a trusted external id or an explicit
  // bindSource() choice connects them.
  return false;
}

/**
 * Explicit binding is allowed only for distinct records that describe the same
 * film: exact normalized title, same known year, compatible media kind, and no
 * conflicting trusted external id. The UI uses this before showing a bind
 * action; bindSource() enforces the same rule.
 */
export function canBindSource(left, right) {
  if (!isObject(left) || !isObject(right)) return false;
  if (sameWork(left, right)) return false;
  const leftName = compactTitle(text(left.name ?? left.title ?? left.videoName, 180));
  const rightName = compactTitle(text(right.name ?? right.title ?? right.videoName, 180));
  if (!leftName || leftName !== rightName) return false;
  const leftYear = yearOfValue(left.year ?? left.releaseDate);
  const rightYear = yearOfValue(right.year ?? right.releaseDate);
  if (!leftYear || leftYear !== rightYear) return false;
  const leftKind = mediaKindOf(left);
  const rightKind = mediaKindOf(right);
  if (leftKind || rightKind) {
    if (!leftKind || !rightKind || leftKind !== rightKind) return false;
  }
  const leftExternal = normalizeExternalIds(left);
  const rightExternal = normalizeExternalIds(right);
  if (leftExternal.tmdbId && leftExternal.tmdbType && rightExternal.tmdbId && rightExternal.tmdbType &&
      (leftExternal.tmdbId !== rightExternal.tmdbId || leftExternal.tmdbType !== rightExternal.tmdbType)) {
    return false;
  }
  if (leftExternal.imdbId && rightExternal.imdbId && leftExternal.imdbId !== rightExternal.imdbId) {
    return false;
  }
  return true;
}

export function normalizeEpisodeInfo(value) {
  const raw = isObject(value) ? value : {};
  const out = {};
  const season = nonNegativeInt(raw.season ?? raw.seasonNumber ?? raw.season_number);
  if (season !== undefined) out.season = season;
  const episodeNumber = positiveInt(raw.episodeNumber ?? raw.episode_number ?? raw.episode ?? raw.number);
  if (episodeNumber !== undefined) out.episodeNumber = episodeNumber;
  const index = nonNegativeInt(raw.index ?? raw.episodeIndex ?? raw.ep);
  if (index !== undefined) out.index = index;
  const episodeId = text(raw.episodeId ?? raw.episode_id ?? raw.id, 240);
  if (episodeId) out.episodeId = episodeId;
  const label = text(raw.label ?? raw.name ?? raw.title ?? raw.episodeName, 160);
  if (label) out.label = label;
  return out;
}

export function episodeMatchScore(history, episode) {
  const h = normalizeEpisodeInfo(history);
  const e = normalizeEpisodeInfo(episode);
  if (h.season !== undefined && e.season !== undefined && h.season !== e.season) return -1;
  if (h.episodeNumber !== undefined && e.episodeNumber !== undefined) {
    return h.episodeNumber === e.episodeNumber ? 50 : -1;
  }
  if (h.episodeId && e.episodeId) return h.episodeId === e.episodeId ? 45 : -1;
  const hl = compactTitle(h.label || '');
  const el = compactTitle(e.label || '');
  if (hl && el) return hl === el ? 30 : -1;
  if (h.index !== undefined && e.index !== undefined) return h.index === e.index ? 10 : -1;
  return -1;
}

export function findResumeEpisode(lines, history) {
  if (!Array.isArray(lines) || !isObject(history)) return null;
  let best = null;
  lines.forEach((line, lineIndex) => {
    const episodes = Array.isArray(line?.episodes) ? line.episodes : [];
    episodes.forEach((episode, episodeIndex) => {
      const score = episodeMatchScore(history, episode);
      if (score > 0 && (!best || score > best.score)) best = { lineIndex, episodeIndex, score };
    });
  });
  return best ? { lineIndex: best.lineIndex, episodeIndex: best.episodeIndex } : null;
}

function normalizeGroups(value) {
  const rows = Array.isArray(value) ? value : [];
  const seen = new Set();
  const out = [];
  for (const raw of rows) {
    const name = text(raw, 24);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= 20) break;
  }
  return out.length ? out : [''];
}

function mergeExternalIds(left, right) {
  const a = normalizeExternalIds(left);
  const b = normalizeExternalIds(right);
  const out = {};
  if (b.tmdbId && b.tmdbType) {
    out.tmdbId = b.tmdbId;
    out.tmdbType = b.tmdbType;
  } else if (a.tmdbId && a.tmdbType) {
    out.tmdbId = a.tmdbId;
    out.tmdbType = a.tmdbType;
  }
  if (b.imdbId || a.imdbId) out.imdbId = b.imdbId || a.imdbId;
  return out;
}

function mergeRatings(left, right) {
  const a = normalizeRatings({ ratings: left });
  const b = normalizeRatings({ ratings: right });
  const out = {};
  if (b.authorized) out.authorized = b.authorized;
  else if (a.authorized) out.authorized = a.authorized;
  if (b.tmdb) out.tmdb = b.tmdb;
  else if (a.tmdb) out.tmdb = a.tmdb;
  if (b.provider) out.provider = b.provider;
  else if (a.provider) out.provider = a.provider;
  return out;
}

function mergeSources(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    const rows = Array.isArray(list) ? list : [];
    for (const raw of rows) {
      const ref = normalizeSourceRef(raw);
      if (!ref) continue;
      const key = sourceRefKey(ref);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(ref);
      if (out.length >= MAX_SOURCES) return out;
    }
  }
  return out;
}

function vodOptions(sources) {
  const seen = new Set();
  const out = [];
  for (const ref of Array.isArray(sources) ? sources : []) {
    if (!ref || ref.sourceType !== 'vod') continue;
    const id = ref.playId || ref.itemId || '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, source: ref.sourceName || ref.sourceId || '片源', sourceId: ref.sourceId || '' });
  }
  return out;
}

function withVodCompatibility(view) {
  const options = vodOptions(view.sources);
  view.options = options;
  view.playId = options[0]?.id || '';
  view.sourceId = options[0]?.sourceId || '';
  // History records keep the source ref object in `source`; favourites use a
  // display string for the old VOD card markup.
  if (typeof view.source !== 'object' || !view.source) view.source = options[0]?.source || '';
  view.lastSource = normalizeSourceRef(view.lastSource) || view.sources[0] || null;
  return view;
}

function favoriteViewFromRecord(record) {
  if (!isObject(record)) return null;
  const sources = collectSourceRefs(record);
  const work = makeWork(record, sources[0]);
  const workId = CANONICAL_ID.test(text(record.workId, 512)) ? text(record.workId, 512)
    : record.schema === LIBRARY_SCHEMA && CANONICAL_ID.test(text(record.id, 512)) ? text(record.id, 512)
      : work.workId;
  if (!workId || !work.name) return null;
  const view = {
    ...work,
    id: workId,
    workId,
    schema: record.schema === LIBRARY_SCHEMA ? LIBRARY_SCHEMA : 1,
    syncKey: text(record.id, 512),
    syncKeys: text(record.id, 512) ? [text(record.id, 512)] : [],
    groups: normalizeGroups(record.groups),
    added: Math.max(0, number(record.added ?? record.createdAt)),
    updated: Math.max(0, number(record.updated ?? record.updatedAt)),
    count: Math.max(work.count || 0, positiveInt(record.count) || 0),
    fresh: Boolean(record.fresh),
    sources,
    externalIds: mergeExternalIds(work.externalIds, record.externalIds),
    ratings: mergeRatings(work.ratings, record.ratings),
  };
  if (typeof record.tracking === 'boolean') view.tracking = record.tracking;
  if (record.status || work.status) view.status = record.status || work.status;
  if (record.note || work.note) view.note = record.note || work.note;
  const rating = primaryRating(view.ratings);
  if (rating) {
    view.rating = rating.value;
    view.ratingSource = rating.label;
  }
  return withVodCompatibility(view);
}

function historyViewFromRecord(record) {
  if (!isObject(record)) return null;
  const sources = collectSourceRefs(record);
  const source = normalizeSourceRef(record.source) || normalizeSourceRef(record.lastSource) || sources[0] || null;
  const work = makeWork(record, source);
  const workId = CANONICAL_ID.test(text(record.workId, 512)) ? text(record.workId, 512)
    : record.schema === LIBRARY_SCHEMA && CANONICAL_ID.test(text(record.id, 512)) ? text(record.id, 512)
      : work.workId;
  if (!workId || !work.name) return null;
  const time = Number(record.time);
  const duration = Number(record.duration);
  const label = text(record.label, 160);
  if (!label || !Number.isFinite(time) || !Number.isFinite(duration)) return null;
  if (duration <= 0 || time < 0) return null;
  const view = {
    ...work,
    id: workId,
    workId,
    schema: record.schema === LIBRARY_SCHEMA ? LIBRARY_SCHEMA : 1,
    syncKey: text(record.id, 512),
    syncKeys: text(record.id, 512) ? [text(record.id, 512)] : [],
    label,
    ep: nonNegativeInt(record.ep) ?? 0,
    time,
    duration,
    completed: Boolean(record.completed),
    at: Math.max(0, number(record.at ?? record.updatedAt)),
    sources,
    source,
    externalIds: mergeExternalIds(work.externalIds, record.externalIds),
    ratings: mergeRatings(work.ratings, record.ratings),
  };
  if (record.season !== undefined) view.season = nonNegativeInt(record.season);
  if (record.episodeNumber !== undefined) view.episodeNumber = positiveInt(record.episodeNumber);
  if (record.episodeId) view.episodeId = text(record.episodeId, 240);
  if (record.index !== undefined) view.index = nonNegativeInt(record.index);
  const rating = primaryRating(view.ratings);
  if (rating) {
    view.rating = rating.value;
    view.ratingSource = rating.label;
  }
  return withVodCompatibility(view);
}

function workIdRank(value) {
  const id = text(value, 512);
  if (id.startsWith('tmdb:')) return 0;
  if (id.startsWith('imdb:')) return 1;
  if (id.startsWith('src:')) return 2;
  if (id.startsWith('legacy:')) return 3;
  return 4;
}

function preferredWorkId(left, right) {
  const a = text(left, 512);
  const b = text(right, 512);
  if (!a) return b;
  if (!b) return a;
  const rankA = workIdRank(a);
  const rankB = workIdRank(b);
  if (rankA !== rankB) return rankA < rankB ? a : b;
  return a <= b ? a : b;
}

function mergeFavoriteViews(left, right) {
  const out = { ...left };
  out.syncKeys = [...new Set([...(left.syncKeys || []), ...(right.syncKeys || [])])];
  out.groups = normalizeGroups([...(left.groups || []), ...(right.groups || [])]);
  const positiveAdded = [left.added, right.added].filter((n) => n > 0);
  out.added = positiveAdded.length ? Math.min(...positiveAdded) : 0;
  out.updated = Math.max(left.updated || 0, right.updated || 0);
  out.count = Math.max(left.count || 0, right.count || 0);
  out.fresh = Boolean(left.fresh || right.fresh);
  out.sources = mergeSources(left.sources, right.sources);
  out.externalIds = mergeExternalIds(right.externalIds, left.externalIds);
  out.ratings = mergeRatings(right.ratings, left.ratings);
  if (!out.pic && right.pic) out.pic = right.pic;
  if (!out.year && right.year) out.year = right.year;
  if (!out.type && right.type) out.type = right.type;
  if (!out.note && right.note) out.note = right.note;
  if (!out.status && right.status) out.status = right.status;
  if (!out.genres?.length && right.genres?.length) out.genres = right.genres;
  if (!out.actors?.length && right.actors?.length) out.actors = right.actors;
  if (left.tracking === undefined && typeof right.tracking === 'boolean') out.tracking = right.tracking;
  out.workId = preferredWorkId(left.workId, right.workId);
  out.id = out.workId;
  return withVodCompatibility(out);
}

function mergeHistoryViews(latest, older) {
  const out = { ...latest };
  out.syncKeys = [...new Set([...(latest.syncKeys || []), ...(older.syncKeys || [])])];
  const sources = mergeSources(latest.sources, older.sources);
  out.sources = sources;
  out.lastSource = latest.lastSource || older.lastSource || sources[0] || null;
  out.source = normalizeSourceRef(latest.source) || normalizeSourceRef(older.source) || sources[0] || null;
  out.externalIds = mergeExternalIds(older.externalIds, latest.externalIds);
  out.ratings = mergeRatings(older.ratings, latest.ratings);
  if (!out.pic && older.pic) out.pic = older.pic;
  if (!out.year && older.year) out.year = older.year;
  if (!out.type && older.type) out.type = older.type;
  if (!out.genres?.length && older.genres?.length) out.genres = older.genres;
  if (!out.actors?.length && older.actors?.length) out.actors = older.actors;
  out.workId = preferredWorkId(latest.workId, older.workId);
  out.id = out.workId;
  return withVodCompatibility(out);
}

function favoriteStorage(work, sources, options = {}) {
  const record = {
    id: work.workId,
    schema: LIBRARY_SCHEMA,
    workId: work.workId,
    name: work.name,
    sources: sources.slice(0, MAX_SOURCES),
  };
  if (work.year) record.year = work.year;
  if (work.type) record.type = work.type;
  if (work.pic) record.pic = work.pic;
  const groups = normalizeGroups(options.groups);
  if (groups.length) record.groups = groups;
  if (Number.isFinite(options.added) && options.added > 0) record.added = Math.round(options.added);
  if (Number.isFinite(options.updated) && options.updated > 0) record.updated = Math.round(options.updated);
  if (Number.isFinite(options.count) && options.count > 0) record.count = Math.round(options.count);
  if (typeof options.tracking === 'boolean') record.tracking = options.tracking;
  if (options.fresh === true) record.fresh = true;
  if (work.status) record.status = work.status;
  if (work.note) record.note = work.note;
  if (work.genres?.length) record.genres = work.genres.slice(0, 6);
  if (work.actors?.length) record.actors = work.actors.slice(0, 6);
  const externalIds = normalizeExternalIds(work.externalIds);
  if (Object.keys(externalIds).length) record.externalIds = externalIds;
  const ratings = normalizeRatings({ ratings: work.ratings });
  if (Object.keys(ratings).length) record.ratings = ratings;
  if (normalizeSourceRef(options.lastSource)) record.lastSource = normalizeSourceRef(options.lastSource);
  return record;
}

function historyStorage(work, source, sources, episode, options = {}) {
  const ep = normalizeEpisodeInfo(episode);
  const record = {
    id: work.workId,
    schema: LIBRARY_SCHEMA,
    workId: work.workId,
    name: work.name,
    label: ep.label || text(options.label, 160) || '正片',
    ep: ep.index !== undefined ? ep.index : (ep.episodeNumber !== undefined ? ep.episodeNumber - 1 : nonNegativeInt(options.ep) ?? 0),
    time: options.completed ? 0 : Math.max(0, number(options.time)),
    duration: Math.max(0, number(options.duration)),
    completed: Boolean(options.completed),
    at: Math.max(0, Math.round(number(options.at ?? Date.now()))),
    sources: sources.slice(0, MAX_SOURCES),
  };
  if (work.year) record.year = work.year;
  if (work.type) record.type = work.type;
  if (work.pic) record.pic = work.pic;
  if (work.genres?.length) record.genres = work.genres.slice(0, 6);
  if (work.actors?.length) record.actors = work.actors.slice(0, 6);
  if (source) record.source = source;
  if (normalizeSourceRef(options.lastSource || source)) record.lastSource = normalizeSourceRef(options.lastSource || source);
  if (ep.season !== undefined) record.season = ep.season;
  if (ep.episodeNumber !== undefined) record.episodeNumber = ep.episodeNumber;
  if (ep.episodeId) record.episodeId = ep.episodeId;
  if (ep.index !== undefined) record.index = ep.index;
  const externalIds = normalizeExternalIds(work.externalIds);
  if (Object.keys(externalIds).length) record.externalIds = externalIds;
  const ratings = normalizeRatings({ ratings: work.ratings });
  if (Object.keys(ratings).length) record.ratings = ratings;
  return record;
}

export function applyTmdbMetadata(workValue, meta) {
  const work = makeWork(workValue, collectSourceRefs(workValue)[0]);
  if (!isObject(meta)) return work;
  const tmdbId = positiveInt(meta.tmdbId ?? meta.id);
  const tmdbType = TMDB_ID.test(text(meta.mediaType, 10)) ? text(meta.mediaType, 10) : '';
  if (!tmdbId || !tmdbType) return work;
  const year = work.year || yearOfValue(meta.releaseDate ?? meta.year);
  const externalIds = mergeExternalIds(work.externalIds, { tmdbId, tmdbType, imdbId: meta.imdbId });
  const ratings = mergeRatings(work.ratings, meta.rating ? { tmdb: { source: 'tmdb', label: 'TMDB', value: meta.rating } } : {});
  return makeWork({
    ...work,
    name: work.name || text(meta.title, 180),
    year,
    externalIds,
    ratings,
    pic: work.pic || imageUrl(meta.poster),
    lastSource: work.lastSource,
  }, work.sources[0] || null);
}

export function createVodLibrary(options = {}) {
  const sync = options.sync;
  if (!sync || typeof sync.list !== 'function' || typeof sync.put !== 'function' || typeof sync.remove !== 'function') {
    throw new Error('片库需要账号同步接口');
  }
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const stamp = () => {
    const n = Number(now());
    return Number.isFinite(n) && n > 0 ? n : Date.now();
  };
  const rawList = (kind) => {
    try { return sync.list(kind).filter(isObject); } catch { return []; }
  };

  function favorites() {
    const rows = [];
    for (const raw of rawList(LIBRARY_KINDS.favorite)) {
      const view = favoriteViewFromRecord(raw);
      if (!view) continue;
      const index = rows.findIndex((row) => sameWork(row, view));
      if (index < 0) rows.push(view);
      else rows[index] = mergeFavoriteViews(rows[index], view);
    }
    return rows.sort((a, b) => (b.added || 0) - (a.added || 0) || a.name.localeCompare(b.name, 'zh'));
  }

  function history() {
    const rows = [];
    for (const raw of rawList(LIBRARY_KINDS.history)) {
      const view = historyViewFromRecord(raw);
      if (!view) continue;
      const index = rows.findIndex((row) => sameWork(row, view));
      if (index < 0) {
        rows.push(view);
        continue;
      }
      const current = rows[index];
      const latest = (view.at || 0) > (current.at || 0) ? view : current;
      const older = latest === view ? current : view;
      rows[index] = mergeHistoryViews(latest, older);
    }
    return rows.sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, MAX_HISTORY);
  }

  function findFavorite(value) {
    if (!isObject(value)) return null;
    const id = workIdFor(value, collectSourceRefs(value)[0]);
    const all = favorites();
    return all.find((row) => row.workId === id) || all.find((row) => sameWork(row, value)) || null;
  }

  function findHistory(value) {
    if (!isObject(value)) return null;
    const id = workIdFor(value, collectSourceRefs(value)[0]);
    const all = history();
    return all.find((row) => row.workId === id) || all.find((row) => sameWork(row, value)) || null;
  }

  function removeKeys(kind, keys, keep = '') {
    for (const key of new Set((keys || []).filter(Boolean))) {
      if (key === keep) continue;
      try { sync.remove(kind, key); } catch { /* offline queue keeps the existing write */ }
    }
  }

  function saveFavorite(value, patch = {}) {
    if (!isObject(value)) return false;
    const input = isObject(patch) ? patch : {};
    const existing = findFavorite(value);
    const providedSources = mergeSources(
      collectSourceRefs(value),
      collectSourceRefs({ options: input.options, sources: input.sources, source: input.source, sourceRef: input.sourceRef }),
      existing?.sources || [],
    );
    const source = normalizeSourceRef(input.source) || normalizeSourceRef(input.sourceRef) || providedSources[0] || existing?.lastSource || null;
    const mergedValue = {
      ...value,
      ...input,
      ...(existing ? { workId: existing.workId } : {}),
      externalIds: mergeExternalIds(existing?.externalIds || {}, value.externalIds || {}),
      ratings: mergeRatings(existing?.ratings || {}, value.ratings || {}),
    };
    let work = makeWork(mergedValue, source || providedSources[0] || null);
    if (existing) {
      work = {
        ...work,
        name: work.name || existing.name,
        year: work.year || existing.year,
        type: work.type || existing.type,
        mediaKind: work.mediaKind || existing.mediaKind,
        pic: work.pic || existing.pic,
        ...(work.status || existing.status ? { status: work.status || existing.status } : {}),
        ...(work.note || existing.note ? { note: work.note || existing.note } : {}),
        ...(work.genres?.length || existing.genres?.length
          ? { genres: work.genres?.length ? work.genres : existing.genres }
          : {}),
        ...(work.actors?.length || existing.actors?.length
          ? { actors: work.actors?.length ? work.actors : existing.actors }
          : {}),
      };
    }
    if (!work.workId || !work.name) return false;
    // Only trusted external ids may replace an existing record's identity.
    // A source switch without one keeps the existing source-isolated key; the
    // new provider ref is still stored in sources for an explicit/manual bind.
    const trustedExternal = mergeExternalIds(existing?.externalIds, mergeExternalIds(value.externalIds, input.externalIds));
    if (trustedExternal.tmdbId && trustedExternal.tmdbType) {
      work = { ...work, workId: `tmdb:${trustedExternal.tmdbType}:${trustedExternal.tmdbId}`, externalIds: trustedExternal };
    } else if (trustedExternal.imdbId) {
      work = { ...work, workId: `imdb:${trustedExternal.imdbId}`, externalIds: trustedExternal };
    } else if (existing?.workId) {
      work = { ...work, workId: existing.workId };
    }
    const sources = mergeSources(providedSources, work.sources, existing?.sources || []);
    if (!sources.length) return false;
    const addedValue = minPositive(existing?.added, input.added, value.added) || stamp();
    const tracking = Object.prototype.hasOwnProperty.call(input, 'tracking')
      ? Boolean(input.tracking)
      : typeof value.tracking === 'boolean'
        ? value.tracking
        : typeof existing?.tracking === 'boolean'
          ? existing.tracking
          : undefined;
    const groups = input.groups !== undefined ? normalizeGroups(input.groups)
      : value.groups !== undefined ? normalizeGroups(value.groups)
        : existing?.groups || [''];
    const record = favoriteStorage({
      ...work,
      externalIds: mergeExternalIds(existing?.externalIds, work.externalIds),
      ratings: mergeRatings(existing?.ratings, work.ratings),
      count: Math.max(existing?.count || 0, positiveInt(input.count ?? value.count) || 0),
      updated: Math.max(existing?.updated || 0, nonNegativeInt(input.updated ?? value.updated) || 0),
      status: work.status || existing?.status || '',
      note: work.note || existing?.note || '',
    }, sources, {
      groups,
      added: addedValue,
      updated: Math.max(existing?.updated || 0, number(input.updated ?? value.updated)),
      count: Math.max(existing?.count || 0, positiveInt(input.count ?? value.count) || 0),
      tracking,
      fresh: input.fresh ?? value.fresh ?? existing?.fresh,
      lastSource: normalizeSourceRef(input.lastSource) || normalizeSourceRef(value.lastSource) || source || sources[0],
    });
    let stored = false;
    try { stored = sync.put(LIBRARY_KINDS.favorite, record) !== false; } catch { stored = false; }
    if (!stored) return false;
    removeKeys(LIBRARY_KINDS.favorite, existing?.syncKeys || [], work.workId);
    return findFavorite(record) || favoriteViewFromRecord(record);
  }

  function removeFavorite(value) {
    if (!isObject(value)) return false;
    const target = makeWork(value, collectSourceRefs(value)[0]);
    const keys = new Set(value.syncKeys || []);
    for (const raw of rawList(LIBRARY_KINDS.favorite)) {
      const view = favoriteViewFromRecord(raw);
      if (view && (view.workId === target.workId || view.workId === value.workId || sameWork(view, value))) keys.add(raw.id);
    }
    if (!keys.size && value.workId) keys.add(value.workId);
    let changed = false;
    for (const key of keys) {
      if (!key) continue;
      try { sync.remove(LIBRARY_KINDS.favorite, key); changed = true; } catch {}
    }
    return changed;
  }

  function setTracking(value, tracking, source = null) {
    if (!isObject(value)) return false;
    const existing = findFavorite(value);
    if (existing) return saveFavorite(existing, { tracking: Boolean(tracking), source });
    return saveFavorite(value, { tracking: Boolean(tracking), groups: [''], added: stamp(), source });
  }

  function recordHistory(params = {}) {
    const input = isObject(params) ? params : {};
    const workInput = isObject(input.work) ? input.work : input;
    const providedSources = mergeSources(
      input.source ? [normalizeSourceRef(input.source)] : [],
      collectSourceRefs({ options: input.options }),
      collectSourceRefs(workInput),
      input.options ? [vodSourceRef(input.options[0])] : [],
    );
    const source = normalizeSourceRef(input.source) || normalizeSourceRef(input.sourceRef) || providedSources[0] || null;
    const existing = findHistory(workInput);
    const initialFavorite = findFavorite(workInput);
    let work = makeWork({
      ...workInput,
      externalIds: mergeExternalIds(existing?.externalIds || initialFavorite?.externalIds, workInput.externalIds),
      ratings: mergeRatings(existing?.ratings || initialFavorite?.ratings, workInput.ratings),
    }, source);
    if (!work.workId || !work.name) return false;
    const hasTrustedExternal = Boolean((work.externalIds.tmdbId && work.externalIds.tmdbType) || work.externalIds.imdbId);
    if (!hasTrustedExternal && (existing || initialFavorite)) {
      work = { ...work, workId: (existing || initialFavorite).workId };
    }
    const favorite = findFavorite(work) || initialFavorite;
    const sources = mergeSources(providedSources, work.sources, existing?.sources || [], favorite?.sources || []);
    const episode = normalizeEpisodeInfo(input.episode);
    const duration = number(input.duration, existing?.duration || 0);
    if (!Number.isFinite(duration) || duration <= 0) return false;
    if (!episode.label && !existing?.label) return false;
    const record = historyStorage(work, source, sources, episode, {
      label: input.label ?? episode.label ?? existing?.label,
      ep: input.ep ?? existing?.ep,
      time: input.time,
      duration,
      completed: input.completed,
      at: input.at ?? stamp(),
      lastSource: source,
    });
    let stored = false;
    try { stored = sync.put(LIBRARY_KINDS.history, record) !== false; } catch { stored = false; }
    if (!stored) return false;
    removeKeys(LIBRARY_KINDS.history, existing?.syncKeys || [], work.workId);
    pruneHistory(MAX_HISTORY);
    if (favorite) {
      const already = favorite.sources.some((ref) => sourceRefKey(ref) === sourceRefKey(source));
      if (!already) saveFavorite(favorite, { source });
    }
    return findHistory(record) || historyViewFromRecord(record);
  }

  function recordPlayback(context, progress = {}) {
    if (!isObject(context) || !isObject(context.work)) return false;
    return recordHistory({
      work: context.work,
      source: context.source,
      episode: context.episodeInfo || {},
      time: progress.time,
      duration: progress.duration,
      completed: progress.completed,
      at: progress.at ?? stamp(),
    });
  }

  function pruneHistory(max = MAX_HISTORY) {
    const keep = Math.max(1, positiveInt(max) || MAX_HISTORY);
    const grouped = [];
    for (const raw of rawList(LIBRARY_KINDS.history)) {
      const view = historyViewFromRecord(raw);
      if (!view) continue;
      const entry = grouped.find((row) => sameWork(row.view, view));
      if (!entry) {
        grouped.push({ view, keys: [raw.id] });
        continue;
      }
      entry.keys.push(raw.id);
      const latest = (view.at || 0) > (entry.view.at || 0) ? view : entry.view;
      const older = latest === view ? entry.view : view;
      entry.view = mergeHistoryViews(latest, older);
    }
    const rows = grouped.sort((a, b) => (b.view.at || 0) - (a.view.at || 0));
    for (const row of rows.slice(keep)) removeKeys(LIBRARY_KINDS.history, row.keys);
    for (const row of rows.slice(0, keep)) {
      if (row.keys.length <= 1) continue;
      const view = row.view;
      const source = normalizeSourceRef(view.source) || normalizeSourceRef(view.lastSource) || view.sources[0] || null;
      const record = historyStorage(view, source, view.sources, {
        season: view.season,
        episodeNumber: view.episodeNumber,
        episodeId: view.episodeId,
        index: view.index,
        label: view.label,
      }, {
        label: view.label,
        ep: view.ep,
        time: view.time,
        duration: view.duration,
        completed: view.completed,
        at: view.at,
        lastSource: normalizeSourceRef(view.lastSource) || source,
      });
      let stored = false;
      try { stored = sync.put(LIBRARY_KINDS.history, record) !== false; } catch { stored = false; }
      if (stored) removeKeys(LIBRARY_KINDS.history, row.keys, view.workId);
    }
    return rows.length;
  }

  function removeHistory(value) {
    if (!isObject(value)) return false;
    const target = makeWork(value, collectSourceRefs(value)[0]);
    const keys = new Set(value.syncKeys || []);
    for (const raw of rawList(LIBRARY_KINDS.history)) {
      const view = historyViewFromRecord(raw);
      if (view && (view.workId === target.workId || view.workId === value.workId || sameWork(view, value))) keys.add(raw.id);
    }
    let changed = false;
    for (const key of keys) {
      if (!key) continue;
      try { sync.remove(LIBRARY_KINDS.history, key); changed = true; } catch {}
    }
    return changed;
  }

  function clearHistory() {
    let changed = false;
    for (const raw of rawList(LIBRARY_KINDS.history)) {
      try { sync.remove(LIBRARY_KINDS.history, raw.id); changed = true; } catch {}
    }
    return changed;
  }

  function suggestBindTargets(value) {
    if (!isObject(value)) return [];
    const rows = [...favorites(), ...history()];
    const seen = new Set();
    const out = [];
    for (const row of rows) {
      if (!canBindSource(row, value)) continue;
      if (seen.has(row.workId)) continue;
      seen.add(row.workId);
      out.push(row);
      if (out.length >= 3) break;
    }
    return out;
  }

  function bindSource(targetValue, sourceValue, sourceRef = null) {
    const targetFav = findFavorite(targetValue);
    const targetHist = findHistory(targetValue);
    const targetBase = targetFav || targetHist || makeWork(targetValue, collectSourceRefs(targetValue)[0]);
    const explicitRef = normalizeSourceRef(sourceRef);
    const source = makeWork(sourceValue, explicitRef || collectSourceRefs(sourceValue)[0]);
    if (!targetBase?.workId || !source.workId) return false;
    if (!canBindSource(targetBase, source)) return false;
    const sourceFav = findFavorite(source);
    const sourceHist = findHistory(source);
    const newRefs = mergeSources(
      explicitRef ? [explicitRef] : [],
      collectSourceRefs(sourceValue),
      source.sources,
    );
    if (!newRefs.length) return false;
    const sources = mergeSources(newRefs, targetBase.sources, sourceFav?.sources || [], sourceHist?.sources || []);
    const targetId = targetBase.workId;
    const merged = {
      ...targetBase,
      workId: targetId,
      name: targetBase.name || source.name,
      year: targetBase.year || source.year,
      type: targetBase.type || source.type,
      mediaKind: targetBase.mediaKind || source.mediaKind,
      pic: targetBase.pic || source.pic,
      genres: targetBase.genres?.length ? targetBase.genres : source.genres,
      actors: targetBase.actors?.length ? targetBase.actors : source.actors,
      externalIds: mergeExternalIds(targetBase.externalIds, source.externalIds),
      ratings: mergeRatings(targetBase.ratings, source.ratings),
      sources,
      lastSource: newRefs[0],
    };
    const favoriteSeed = targetFav && sourceFav && targetFav.workId !== sourceFav.workId
      ? mergeFavoriteViews(targetFav, sourceFav)
      : targetFav || sourceFav;
    if (favoriteSeed) {
      const favoriteSources = mergeSources(sources, favoriteSeed.sources);
      const favoriteCount = Math.max(
        targetFav?.count || 0,
        sourceFav?.count || 0,
        source.count || 0,
        merged.count || 0,
      );
      const favoriteUpdated = Math.max(
        targetFav?.updated || 0,
        sourceFav?.updated || 0,
        source.updated || 0,
        merged.updated || 0,
      );
      const favoriteTracking = typeof targetFav?.tracking === 'boolean'
        ? targetFav.tracking
        : favoriteSeed.tracking;
      const record = favoriteStorage({
        ...favoriteSeed,
        ...merged,
        workId: targetId,
        name: targetBase.name || favoriteSeed.name || source.name,
        year: targetBase.year || favoriteSeed.year || source.year,
        type: targetBase.type || favoriteSeed.type || source.type,
        mediaKind: targetBase.mediaKind || favoriteSeed.mediaKind || source.mediaKind,
        pic: targetBase.pic || favoriteSeed.pic || source.pic,
        genres: targetBase.genres?.length
          ? targetBase.genres
          : favoriteSeed.genres?.length ? favoriteSeed.genres : source.genres,
        actors: targetBase.actors?.length
          ? targetBase.actors
          : favoriteSeed.actors?.length ? favoriteSeed.actors : source.actors,
        externalIds: mergeExternalIds(favoriteSeed.externalIds, merged.externalIds),
        ratings: mergeRatings(favoriteSeed.ratings, merged.ratings),
        count: favoriteCount,
        updated: favoriteUpdated,
        sources: favoriteSources,
      }, favoriteSources, {
        groups: favoriteSeed.groups,
        tracking: favoriteTracking,
        added: minPositive(targetFav?.added, sourceFav?.added, favoriteSeed.added),
        updated: favoriteUpdated,
        count: favoriteCount,
        fresh: Boolean(favoriteSeed.fresh),
        lastSource: newRefs[0],
      });
      let stored = false;
      try { stored = sync.put(LIBRARY_KINDS.favorite, record) !== false; } catch { stored = false; }
      if (!stored) return false;
      if (targetFav) removeKeys(LIBRARY_KINDS.favorite, targetFav.syncKeys, targetId);
      if (sourceFav) removeKeys(LIBRARY_KINDS.favorite, sourceFav.syncKeys, targetId);
    }
    if (targetHist || sourceHist) {
      let base = targetHist || sourceHist;
      if (sourceHist && targetHist && (sourceHist.at || 0) > (targetHist.at || 0)) base = sourceHist;
      const historySources = mergeSources(sources, sourceHist?.sources || [], targetHist?.sources || []);
      const historyWork = {
        ...merged,
        ...base,
        workId: targetId,
        name: base.name || merged.name,
        year: base.year || merged.year,
        type: base.type || merged.type,
        pic: base.pic || merged.pic,
        genres: base.genres?.length ? base.genres : merged.genres,
        actors: base.actors?.length ? base.actors : merged.actors,
        externalIds: mergeExternalIds(base.externalIds, merged.externalIds),
        ratings: mergeRatings(base.ratings, merged.ratings),
        sources: historySources,
      };
      const record = historyStorage(historyWork, newRefs[0], historySources, {
        season: base.season,
        episodeNumber: base.episodeNumber,
        episodeId: base.episodeId,
        index: base.index,
        label: base.label,
      }, {
        label: base.label,
        ep: base.ep,
        time: base.time,
        duration: base.duration,
        completed: base.completed,
        at: base.at || stamp(),
        lastSource: newRefs[0],
      });
      let stored = false;
      try { stored = sync.put(LIBRARY_KINDS.history, record) !== false; } catch { stored = false; }
      if (!stored) return false;
      if (targetHist) removeKeys(LIBRARY_KINDS.history, targetHist.syncKeys, targetId);
      if (sourceHist) removeKeys(LIBRARY_KINDS.history, sourceHist.syncKeys, targetId);
    }
    return findFavorite({ ...merged, sources }) || findHistory({ ...merged, sources }) || merged;
  }

  function applyMetadata(value, meta) {
    const before = findFavorite(value);
    const beforeHistory = findHistory(value);
    const next = applyTmdbMetadata(value, meta);
    if (!next.workId) return value;

    if (before) {
      const peerFav = favorites().find((row) => row.workId === next.workId && row.workId !== before.workId) || null;
      const mergedFav = peerFav ? mergeFavoriteViews(peerFav, before) : before;
      const favoriteSources = mergeSources(peerFav?.sources || [], before.sources, next.sources);
      const favoriteExternal = mergeExternalIds(mergedFav.externalIds, next.externalIds);
      const favoriteRatings = mergeRatings(mergedFav.ratings, next.ratings);
      const favoriteCount = Math.max(before.count || 0, peerFav?.count || 0, mergedFav.count || 0);
      const favoriteUpdated = Math.max(
        before.updated || 0,
        peerFav?.updated || 0,
        mergedFav.updated || 0,
        next.updated || 0,
      );
      const favoriteAdded = minPositive(before.added, peerFav?.added, mergedFav.added);
      const updated = saveFavorite({
        ...mergedFav,
        ...next,
        workId: next.workId,
        name: next.name || mergedFav.name,
        year: next.year || mergedFav.year,
        type: next.type || mergedFav.type,
        mediaKind: next.mediaKind || mergedFav.mediaKind,
        pic: next.pic || mergedFav.pic,
        genres: next.genres?.length ? next.genres : mergedFav.genres,
        actors: next.actors?.length ? next.actors : mergedFav.actors,
        status: next.status || mergedFav.status || '',
        note: next.note || mergedFav.note || '',
        externalIds: favoriteExternal,
        ratings: favoriteRatings,
        sources: favoriteSources,
        count: favoriteCount,
        updated: favoriteUpdated,
        fresh: false,
      }, {
        groups: mergedFav.groups,
        tracking: mergedFav.tracking,
        added: favoriteAdded,
        updated: favoriteUpdated,
        count: favoriteCount,
        fresh: false,
        lastSource: peerFav?.lastSource || before.lastSource || next.lastSource || favoriteSources[0] || null,
      });
      if (updated) {
        removeKeys(LIBRARY_KINDS.favorite, before.syncKeys, updated.workId);
        if (peerFav) removeKeys(LIBRARY_KINDS.favorite, peerFav.syncKeys, updated.workId);
      }
    }

    if (beforeHistory) {
      const peerHist = history().find((row) => row.workId === next.workId && row.workId !== beforeHistory.workId) || null;
      const candidates = [peerHist, beforeHistory].filter(Boolean);
      let base = candidates[0];
      for (const candidate of candidates.slice(1)) {
        if ((candidate.at || 0) > (base.at || 0)) base = candidate;
      }
      const older = candidates.find((candidate) => candidate !== base) || null;
      const mergedHist = older ? mergeHistoryViews(base, older) : base;
      const historySources = mergeSources(peerHist?.sources || [], beforeHistory.sources, next.sources);
      const historyExternal = mergeExternalIds(mergedHist.externalIds, next.externalIds);
      const historyRatings = mergeRatings(mergedHist.ratings, next.ratings);
      const historyWork = {
        ...next,
        workId: next.workId,
        name: mergedHist.name || next.name,
        year: mergedHist.year || next.year,
        type: mergedHist.type || next.type,
        pic: mergedHist.pic || next.pic,
        genres: mergedHist.genres?.length ? mergedHist.genres : next.genres,
        actors: mergedHist.actors?.length ? mergedHist.actors : next.actors,
        externalIds: historyExternal,
        ratings: historyRatings,
      };
      const record = historyStorage(
        historyWork,
        base.source || next.lastSource || historySources[0] || null,
        historySources,
        {
          season: base.season,
          episodeNumber: base.episodeNumber,
          episodeId: base.episodeId,
          index: base.index,
          label: base.label,
        },
        {
          label: base.label,
          ep: base.ep,
          time: base.time,
          duration: base.duration,
          completed: base.completed,
          at: base.at || stamp(),
          lastSource: mergedHist.lastSource || base.lastSource || base.source || next.lastSource || historySources[0] || null,
        },
      );
      let stored = false;
      try { stored = sync.put(LIBRARY_KINDS.history, record) !== false; } catch { stored = false; }
      if (stored) {
        removeKeys(LIBRARY_KINDS.history, beforeHistory.syncKeys, next.workId);
        if (peerHist) removeKeys(LIBRARY_KINDS.history, peerHist.syncKeys, next.workId);
      }
    }
    return next;
  }

  return {
    kinds: LIBRARY_KINDS,
    favorites,
    history,
    findFavorite,
    findHistory,
    saveFavorite,
    removeFavorite,
    setTracking,
    suggestBindTargets,
    bindSource,
    recordHistory,
    recordPlayback,
    removeHistory,
    clearHistory,
    pruneHistory,
    applyMetadata,
    makeWork,
    sameWork,
    canBindSource,
  };
}

export function isHppOnlyLibraryValue(value) {
  if (!isObject(value) || value.schema !== LIBRARY_SCHEMA) return false;
  if (Object.prototype.hasOwnProperty.call(value, 'playId') ||
      Object.prototype.hasOwnProperty.call(value, 'sourceId') ||
      Object.prototype.hasOwnProperty.call(value, 'options')) return false;
  const isHppRef = (ref) => isObject(ref) && ref.sourceType === 'hpp' &&
    typeof ref.sourceId === 'string' && !Object.prototype.hasOwnProperty.call(ref, 'playId') &&
    !Object.prototype.hasOwnProperty.call(ref, 'options');
  if (value.source !== undefined && !isHppRef(value.source)) return false;
  if (value.lastSource !== undefined && !isHppRef(value.lastSource)) return false;
  if (!Array.isArray(value.sources) || !value.sources.length) return false;
  return value.sources.every(isHppRef);
}
