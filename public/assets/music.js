// Music browser view (0.15.5): multi-type search, entity detail, audio-info,
// recommendations, playlists, favorites, collections and session-cached lyrics.
// Playback, leases, queues and account sync remain owned by the global
// AudioSession / AudioLibrary / AudioDock; this module only renders and calls
// them. No playback URL, token or account secret is ever written to storage.

import { activeLyricIndex, alignLyricLines, parseLrc } from './music-lyrics.js';
import { normalizeCollectionName } from './music-collections.js';

const TABS = Object.freeze(['home', 'search', 'playlists', 'favorites', 'collections', 'recent']);
const TAB_LABELS = Object.freeze({
  home: '首页',
  search: '搜索',
  playlists: '歌单',
  favorites: '收藏',
  collections: '收藏夹',
  recent: '最近',
});
const SEARCH_LIMIT = 20;
const HOME_ITEM_LIMIT = 6;
const PLATFORM_OPTIONS = Object.freeze([
  Object.freeze({ value: '', label: '全部平台' }),
  Object.freeze({ value: 'kw', label: '酷我' }),
  Object.freeze({ value: 'kg', label: '酷狗' }),
  Object.freeze({ value: 'tx', label: 'QQ 音乐' }),
  Object.freeze({ value: 'wy', label: '网易云' }),
  Object.freeze({ value: 'mg', label: '咪咕' }),
  Object.freeze({ value: 'qishui', label: '汽水音乐' }),
]);
const PLATFORM_VALUES = new Set(PLATFORM_OPTIONS.map(option => option.value));
const SEARCH_TYPES = Object.freeze(['music', 'artist', 'album', 'playlist']);
const SEARCH_TYPE_LABELS = Object.freeze({
  music: '歌曲',
  artist: '歌手',
  album: '专辑',
  playlist: '歌单',
});
const ENTITY_TYPE_LABELS = Object.freeze({
  artist: '歌手',
  album: '专辑',
  playlist: '歌单',
});
const SONG_SORT_OPTIONS = Object.freeze([
  Object.freeze({ value: 'relevance', label: '相关度' }),
  Object.freeze({ value: 'duration_asc', label: '时长升序' }),
  Object.freeze({ value: 'duration_desc', label: '时长降序' }),
  Object.freeze({ value: 'quality_desc', label: '音质优先' }),
]);
const ENTITY_SORT_OPTIONS = Object.freeze([
  Object.freeze({ value: 'name', label: '名称' }),
  Object.freeze({ value: 'track_count_desc', label: '曲目数降序' }),
]);
const SONG_SORT_VALUES = new Set(SONG_SORT_OPTIONS.map(option => option.value));
const ENTITY_SORT_VALUES = new Set(ENTITY_SORT_OPTIONS.map(option => option.value));
const PLATFORM_LABELS = Object.freeze({
  kw: '酷我',
  kg: '酷狗',
  tx: 'QQ 音乐',
  wy: '网易云',
  mg: '咪咕',
  qishui: '汽水',
  qs: '汽水',
  local: '本地',
  musicfree: 'MusicFree',
});
const MUSIC_CAPABILITIES = Object.freeze({
  seekable: true,
  hasLyrics: false,
  hasQualityOptions: true,
  hasAlternativeStreams: false,
});
const RESOLVER_UNAVAILABLE_COPY = '音乐解析服务暂不可用，请稍后重试。';
const LYRICS_ERROR_FALLBACK = '歌词加载失败，请稍后重试。';
const LYRIC_PANEL_ID = 'music-lyrics-panel';
const RECOMMENDATIONS_LIMIT = 6;
const AUDIO_INFO_DIALOG_ID = 'music-audio-info-panel';
const AUDIO_QUALITY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  if (typeof value === 'string') return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function lyricText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .slice(0, 200000);
}

function normalizeLyricPayload(value) {
  const raw = isObject(value) ? value : {};
  const lyric = lyricText(raw.lyric);
  const tlyric = lyricText(raw.tlyric);
  return {
    lyric,
    tlyric,
    available: raw.available !== false && Boolean(lyric.trim() || tlyric.trim()),
  };
}

function finiteNumber(value) {
  const number = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(number) ? number : null;
}

function safeArtworkUrl(value) {
  const raw = cleanText(value);
  if (!raw) return '';
  if (raw.startsWith('//')) return '';
  if (/^(?:javascript|data|vbscript|file|blob):/i.test(raw)) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw)) return '';
  return raw;
}

function firstGlyph(value) {
  const chars = Array.from(cleanText(value) || '音');
  return chars[0] || '音';
}

export function formatMusicDuration(durationMs) {
  const ms = finiteNumber(durationMs);
  if (ms === null || ms <= 0) return '--:--';
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes + ':' + String(seconds).padStart(2, '0');
}

function platformLabel(platform) {
  const key = cleanText(platform).toLowerCase();
  if (!key) return '';
  return PLATFORM_LABELS[key] || cleanText(platform).toUpperCase();
}

function formatDate(value) {
  const number = finiteNumber(value);
  if (number !== null && number > 0) {
    try {
      const date = new Date(number);
      if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
    } catch { /* fall through to string handling */ }
  }
  const raw = cleanText(value);
  return /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : '';
}

function qualityList(value) {
  const raw = Array.isArray(value) ? value : [];
  const out = [];
  for (const item of raw) {
    const label = cleanText(item);
    if (!label || label.toLowerCase() === 'auto') continue;
    if (!/^[a-z0-9._+-]{1,24}$/i.test(label)) continue;
    if (out.includes(label)) continue;
    out.push(label);
  }
  return out;
}

function trackQualities(track) {
  const listed = qualityList(track && track.qualities);
  if (listed.length) return listed;
  if (track && Array.isArray(track.streams)) {
    return qualityList(track.streams.map(stream => (isObject(stream) ? stream.id : stream)));
  }
  return [];
}

function buildStreams(qualities) {
  const streams = [{
    id: 'auto',
    codec: '',
    bitrateKbps: null,
    protocol: 'progressive',
    hls: false,
  }];
  for (const quality of qualities) {
    if (streams.some(stream => stream.id === quality)) continue;
    const match = /^(\d{2,3})k$/i.exec(quality);
    streams.push({
      id: quality,
      codec: '',
      bitrateKbps: match ? Number(match[1]) : null,
      protocol: 'progressive',
      hls: false,
    });
  }
  return streams;
}

/**
 * Convert a search/playlist track or a saved AudioItem back into the public
 * music AudioItem contract (4.3). URLs are never carried as streams.
 */
export function buildMusicItem(track) {
  if (!isObject(track)) return null;
  const id = cleanText(track.id);
  const title = cleanText(track.title);
  if (!id || !title) return null;
  const platform = cleanText(track.platform).toLowerCase();
  const protocol = cleanText(track.protocol).toLowerCase();
  const trackId = cleanText(track.trackId ?? track.platformId ?? track.sourceItemId);
  const durationMs = finiteNumber(track.durationMs);
  const durationSeconds = finiteNumber(track.duration);
  const seconds = durationMs !== null && durationMs >= 0
    ? Math.round(durationMs / 1000)
    : Math.max(0, Math.round(durationSeconds ?? 0));
  const sourceId = cleanText(track.sourceId)
    || (platform ? 'music:' + platform : (protocol ? 'music:' + protocol : 'music'));
  return {
    id,
    type: 'music',
    title,
    artist: cleanText(track.artist),
    album: cleanText(track.album),
    artwork: safeArtworkUrl(track.artwork),
    duration: seconds,
    sourceId,
    sourceItemId: trackId,
    isLive: false,
    capabilities: { ...MUSIC_CAPABILITIES },
    streams: buildStreams(trackQualities(track)),
  };
}

function normalizeTrack(raw) {
  if (!isObject(raw)) return null;
  const id = cleanText(raw.id);
  const title = cleanText(raw.title);
  if (!id || !title) return null;
  let platform = cleanText(raw.platform).toLowerCase();
  let protocol = cleanText(raw.protocol).toLowerCase();
  const sourceId = cleanText(raw.sourceId);
  if (!platform && sourceId.toLowerCase().startsWith('music:')) platform = sourceId.slice(6).toLowerCase();
  if (!protocol && platform) protocol = 'lx';
  const durationMsValue = finiteNumber(raw.durationMs);
  const durationValue = finiteNumber(raw.duration);
  const durationMs = durationMsValue !== null && durationMsValue >= 0
    ? durationMsValue
    : (durationValue !== null && durationValue >= 0 ? durationValue * 1000 : 0);
  return {
    id,
    title,
    artist: cleanText(raw.artist),
    album: cleanText(raw.album),
    artwork: safeArtworkUrl(raw.artwork),
    durationMs,
    platform,
    protocol,
    trackId: cleanText(raw.trackId ?? raw.platformId ?? raw.sourceItemId),
    qualities: trackQualities(raw),
  };
}

function safeAudioInfoText(value, maxLength = 120) {
  return cleanText(value)
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function normalizeRecommendationsPayload(value) {
  const raw = isObject(value) ? value : {};
  const normalizeList = input => (Array.isArray(input) ? input : [])
    .map(normalizeTrack)
    .filter(Boolean)
    .slice(0, HOME_ITEM_LIMIT);
  return {
    forYou: normalizeList(raw.forYou),
    discover: normalizeList(raw.discover),
    personalized: raw.personalized === true,
  };
}

function normalizeAudioInfo(raw) {
  if (!isObject(raw)) return null;
  const kindValue = cleanText(raw.kind).toLowerCase();
  const kind = kindValue === 'hls' ? 'hls' : (kindValue === 'progressive' ? 'progressive' : '');
  const bitrate = finiteNumber(raw.bitrateKbps);
  const sampleRate = finiteNumber(raw.sampleRateHz);
  const bitDepth = finiteNumber(raw.bitDepth);
  const channels = finiteNumber(raw.channels);
  const rawFileSize = finiteNumber(raw.fileSizeBytes);
  const duration = finiteNumber(raw.durationMs);
  return {
    trackId: cleanText(raw.trackId).slice(0, 160),
    quality: cleanText(raw.quality).slice(0, 64),
    kind,
    mime: safeAudioInfoText(raw.mime, 100),
    codec: safeAudioInfoText(raw.codec, 80),
    bitrateKbps: bitrate !== null && bitrate >= 0 ? bitrate : null,
    sampleRateHz: sampleRate !== null && sampleRate > 0 ? sampleRate : null,
    bitDepth: bitDepth !== null && bitDepth > 0 ? bitDepth : null,
    channels: channels !== null && channels > 0 ? channels : null,
    fileSizeBytes: kind === 'hls' ? null : (rawFileSize !== null && rawFileSize >= 0 ? rawFileSize : null),
    durationMs: duration !== null && duration >= 0 ? duration : null,
    probeSource: safeAudioInfoText(raw.probeSource, 80),
    cached: raw.cached === true,
  };
}

function validAudioQuality(value) {
  if (typeof value !== 'string') return '';
  const quality = value.trim();
  if (!quality || !AUDIO_QUALITY_PATTERN.test(quality)) return '';
  return quality;
}

function formatAudioQuality(value) {
  const quality = cleanText(value);
  if (!quality) return '未知';
  return quality.toLowerCase() === 'auto' ? '自动' : quality;
}

function formatAudioBitrate(data) {
  const value = finiteNumber(data && data.bitrateKbps);
  if (value === null || value < 0) return '未知';
  const numeric = Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, '');
  const estimated = cleanText(data && data.probeSource).toLowerCase().includes('estimated');
  return numeric + ' kbps' + (estimated ? '（估算）' : '');
}

function formatAudioSampleRate(value) {
  const number = finiteNumber(value);
  if (number === null || number <= 0) return '未知';
  return Math.round(number) + ' Hz';
}

function formatAudioBitDepth(value) {
  const number = finiteNumber(value);
  if (number === null || number <= 0) return '未知';
  return number + ' bit';
}

function formatAudioChannels(value) {
  const number = finiteNumber(value);
  if (number === null || number <= 0) return '未知';
  if (number === 1) return '1 声道（单声道）';
  if (number === 2) return '2 声道（立体声）';
  return number + ' 声道';
}

function formatAudioFileSize(data) {
  if (data && data.kind === 'hls') return 'HLS 不提供文件大小';
  const bytes = finiteNumber(data && data.fileSizeBytes);
  if (bytes === null || bytes < 0) return '未知';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const numeric = unitIndex === 0
    ? String(Math.round(value))
    : value.toFixed(value >= 100 ? 0 : (value >= 10 ? 1 : 2));
  return numeric + ' ' + units[unitIndex];
}

function audioInfoFormatLabel(data) {
  const mime = cleanText(data && data.mime).toLowerCase();
  const codec = cleanText(data && data.codec).toLowerCase();
  if (data && data.kind === 'hls') return codec ? 'HLS / ' + codec.toUpperCase() : 'HLS';
  if (mime.includes('mpeg') || codec === 'mp3' || codec.includes('mp3')) return 'MP3';
  if (mime.includes('flac') || codec.includes('flac')) return 'FLAC';
  if (mime.includes('wav') || codec.includes('pcm')) return 'WAV';
  if (mime.includes('aac') || codec === 'aac') return 'AAC';
  if (codec) return codec.toUpperCase();
  return '未知';
}

function audioInfoKindLabel(kind) {
  if (kind === 'hls') return 'HLS 自适应流';
  if (kind === 'progressive') return '渐进式';
  return '未知';
}

function formatAudioDuration(value) {
  const duration = finiteNumber(value);
  if (duration === null || duration <= 0) return '未知';
  return formatMusicDuration(duration);
}

function audioInfoErrorMessage(error) {
  const status = Number(error && error.status);
  const code = cleanText(error && error.code).toLowerCase();
  if (code === 'music_track_not_found') return '未找到该曲目，可能已被移除。';
  if (code === 'music_source_not_found') return '未找到可用的播放源，可能已失效或当前平台暂不可用。';
  if (code === 'invalid_music_quality') return '当前音质参数无效，请重试或切换音质。';
  if (status === 503 || code === 'music_resolver_unavailable' || isResolverUnavailable(error)) return RESOLVER_UNAVAILABLE_COPY;
  if (status === 504) return '音乐解析服务响应超时，请稍后重试。';
  return musicErrorMessage(error, '音频信息获取失败，请稍后重试。');
}

function normalizePlaylist(raw) {
  if (!isObject(raw)) return null;
  const id = cleanText(raw.id);
  const title = cleanText(raw.title);
  if (!id || !title) return null;
  const count = finiteNumber(raw.trackCount);
  return {
    id,
    title,
    description: cleanText(raw.description).slice(0, 200),
    cover: safeArtworkUrl(raw.cover),
    trackCount: count !== null && count >= 0 ? Math.floor(count) : null,
    updatedAt: formatDate(raw.updatedAt),
  };
}

function normalizeEntityType(value) {
  const raw = cleanText(value).toLowerCase();
  if (raw === 'sheet') return 'playlist';
  return raw === 'artist' || raw === 'album' || raw === 'playlist' ? raw : '';
}

function entityDescription(value) {
  return cleanText(value)
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function normalizeEntity(raw, fallbackType = 'playlist') {
  if (!isObject(raw)) return null;
  const id = cleanText(raw.id);
  const title = cleanText(raw.title ?? raw.name);
  if (!id || !title) return null;
  const entityType = normalizeEntityType(raw.entityType ?? raw.type)
    || normalizeEntityType(fallbackType)
    || 'playlist';
  const count = finiteNumber(raw.trackCount);
  return {
    id,
    entityType,
    protocol: cleanText(raw.protocol).toLowerCase(),
    platform: cleanText(raw.platform).toLowerCase(),
    trackId: cleanText(raw.trackId ?? raw.platformId),
    title,
    artist: cleanText(raw.artist ?? raw.creator ?? raw.author ?? raw.singer),
    artwork: safeArtworkUrl(raw.artwork ?? raw.cover),
    description: entityDescription(raw.description ?? raw.desc ?? raw.intro),
    trackCount: count !== null && count >= 0 ? Math.floor(count) : null,
  };
}

function sortOptionsForSearchType(type) {
  return type === 'music' ? SONG_SORT_OPTIONS : ENTITY_SORT_OPTIONS;
}

function defaultSortForSearchType(type) {
  return type === 'music' ? 'relevance' : 'name';
}

function isValidSortForSearchType(type, sort) {
  return type === 'music' ? SONG_SORT_VALUES.has(sort) : ENTITY_SORT_VALUES.has(sort);
}

function compareLocalizedText(left, right) {
  const a = cleanText(left);
  const b = cleanText(right);
  if (a === b) return 0;
  try {
    const compared = a.localeCompare(b, 'zh-CN', { sensitivity: 'base', numeric: true });
    if (compared !== 0) return compared;
  } catch { /* fall back to deterministic code-unit ordering */ }
  return a < b ? -1 : 1;
}

function highestQualityScore(track) {
  let best = -1;
  for (const label of trackQualities(track)) {
    const quality = label.toLowerCase();
    let score = 0;
    const match = /^(\d{2,4})(?:k|kbps)?$/.exec(quality);
    if (match) score = Number(match[1]);
    else if (quality.includes('master')) score = 4000;
    else if (quality.includes('hires') || quality.includes('hi-res') || quality.includes('24bit')) score = 3000;
    else if (quality.includes('lossless') || quality.includes('flac') || quality === 'sq') score = 1000;
    else if (quality.includes('aac')) score = 256;
    if (score > best) best = score;
  }
  return best;
}

function durationSortValue(track) {
  const duration = finiteNumber(track && track.durationMs);
  return duration !== null && duration > 0 ? duration : null;
}

function entityCountSortValue(entity) {
  const count = finiteNumber(entity && entity.trackCount);
  return count !== null && count >= 0 ? count : null;
}

function sortSearchItems(items, type, sort) {
  const indexed = (Array.isArray(items) ? items : []).map((item, index) => ({ item, index }));
  indexed.sort((left, right) => {
    let compared = 0;
    if (type === 'music') {
      if (sort === 'duration_asc' || sort === 'duration_desc') {
        const a = durationSortValue(left.item);
        const b = durationSortValue(right.item);
        if (a === null && b !== null) compared = 1;
        else if (a !== null && b === null) compared = -1;
        else if (a !== null && b !== null) {
          compared = sort === 'duration_asc' ? a - b : b - a;
        }
      } else if (sort === 'quality_desc') {
        compared = highestQualityScore(right.item) - highestQualityScore(left.item);
      }
    } else if (sort === 'track_count_desc') {
      const a = entityCountSortValue(left.item);
      const b = entityCountSortValue(right.item);
      if (a === null && b !== null) compared = 1;
      else if (a !== null && b === null) compared = -1;
      else if (a !== null && b !== null) compared = b - a;
    } else if (sort === 'name') {
      compared = compareLocalizedText(left.item.title, right.item.title);
    }
    return compared || left.index - right.index;
  });
  return indexed.map(entry => entry.item);
}

function normalizeSnapshot(value) {
  if (!isObject(value)) return null;
  const limitText = (input, max = 200) => (typeof input === 'string' ? input.slice(0, max) : '');
  const tab = TABS.includes(value.tab) ? value.tab : 'home';
  const platform = typeof value.platform === 'string' && PLATFORM_VALUES.has(value.platform) ? value.platform : '';
  const rawSearchType = cleanText(value.searchType ?? value.type).toLowerCase();
  const searchType = SEARCH_TYPES.includes(rawSearchType) ? rawSearchType : 'music';
  const rawSort = cleanText(value.sort);
  const sort = isValidSortForSearchType(searchType, rawSort)
    ? rawSort
    : defaultSortForSearchType(searchType);
  const entityId = tab === 'search' ? limitText(value.entityId, 128) : '';
  return {
    v: 1,
    tab,
    query: limitText(value.query),
    platform,
    searchType,
    sort,
    entityId,
    entityType: entityId ? normalizeEntityType(value.entityType) : '',
    playlistId: tab === 'playlists' ? limitText(value.playlistId, 160) : '',
    collectionId: tab === 'collections' ? limitText(value.collectionId, 160) : '',
  };
}

function extractCurrentId(value) {
  const snapshot = isObject(value) ? value : {};
  const current = snapshot.current;
  if (typeof current === 'string') return cleanText(current);
  if (isObject(current)) {
    const direct = cleanText(current.id);
    if (direct) return direct;
    if (isObject(current.item)) {
      const nested = cleanText(current.item.id);
      if (nested) return nested;
    }
    const itemId = cleanText(current.itemId);
    if (itemId) return itemId;
  }
  return cleanText(snapshot.currentId);
}

function isResolverUnavailable(error) {
  if (!error || typeof error !== 'object') return false;
  if (Number(error.status) === 503) return true;
  const code = cleanText(error.code).toLowerCase();
  if (code === 'music_resolver_unavailable' || code === 'resolver_unavailable') return true;
  const message = cleanText(error.message).toLowerCase();
  return message.includes('解析服务') && (message.includes('不可用') || message.includes('unavailable'));
}

function musicErrorMessage(error, fallback) {
  if (isResolverUnavailable(error)) return RESOLVER_UNAVAILABLE_COPY;
  const message = cleanText(error && error.message);
  if (message && message.length <= 160 && !/https?:\/\//i.test(message)) return message;
  return fallback;
}

function setClassFlag(node, name, active) {
  if (!node) return;
  const current = String(node.className || '').split(/\s+/).filter(Boolean);
  const next = new Set(current);
  if (active) next.add(name);
  else next.delete(name);
  node.className = [...next].join(' ');
}

export function mountMusic(root, h, api, session, options = {}) {
  if (typeof h !== 'function') throw new TypeError('mountMusic requires an h helper');
  if (!root || typeof root.replaceChildren !== 'function') throw new TypeError('mountMusic requires a root element');

  const refs = {};
  const initial = normalizeSnapshot(options.initial);
  const state = {
    tab: initial?.tab || 'home',
    query: initial?.query || '',
    platform: initial?.platform || '',
    searchType: initial?.searchType || 'music',
    sort: initial?.sort || 'relevance',
    entityId: initial?.entityId || '',
    entityType: initial?.entityType || '',
    playlistId: initial?.playlistId || '',
    collectionId: initial?.collectionId || '',
  };

  const library = options.library && typeof options.library === 'object' ? options.library : null;
  const canFavorite = Boolean(library && library.available !== false && typeof library.toggleFavorite === 'function');
  const collections = options.collections && typeof options.collections === 'object' ? options.collections : null;

  let destroyed = false;
  let mounted = false;
  let unsubscribeSession = null;
  let libraryUnsubscribe = null;
  let playingId = '';
  let currentMusic = null;
  let currentTime = 0;
  let playbackStatus = 'idle';
  let noticeTimer = 0;
  const lyricsCache = new Map();
  const lyricsState = {
    open: false,
    trackId: '',
    loading: false,
    error: '',
    lines: [],
    rows: [],
    activeIndex: -2,
    seq: 0,
    controller: null,
  };
  const audioInfoState = {
    open: false,
    track: null,
    trigger: null,
    quality: 'auto',
    loading: false,
    loaded: false,
    error: '',
    errorCode: '',
    data: null,
    seq: 0,
    controller: null,
  };
  const recommendations = {
    loading: false,
    loaded: false,
    error: '',
    forYou: [],
    discover: [],
    personalized: false,
  };
  let latestSessionState = null;

  let favorites = [];
  let recents = [];
  let favoriteIds = new Set();

  const collectionState = {
    loading: false,
    loaded: false,
    items: [],
    error: '',
    activeId: state.collectionId || '',
    detailLoading: false,
    detailLoaded: false,
    detail: null,
    tracks: [],
    detailError: '',
    renamingId: '',
    renameValue: '',
    confirmDeleteId: '',
  };
  const collectionDialog = {
    open: false,
    trackId: '',
    track: null,
    trigger: null,
  };

  const search = {
    page: 1,
    items: [],
    total: null,
    hasMore: false,
    loading: false,
    loaded: false,
    error: '',
    moreError: '',
    emptyReason: '',
  };
  const entityDetail = {
    id: '',
    entity: null,
    tracks: [],
    page: 0,
    hasMore: false,
    loading: false,
    loadingMore: false,
    loaded: false,
    error: '',
    errorCode: '',
    moreError: '',
  };
  const playlists = {
    loading: false,
    loaded: false,
    items: [],
    error: '',
  };
  const playlistDetail = {
    id: '',
    loading: false,
    loaded: false,
    playlist: null,
    tracks: [],
    error: '',
  };
  let searchSeq = 0;
  let searchController = null;
  let entitySeq = 0;
  let entityController = null;
  let playlistsSeq = 0;
  let playlistsPending = null;
  let playlistSeq = 0;
  let recommendationsSeq = 0;
  let recommendationsController = null;
  let recommendationsPending = null;
  let collectionListSeq = 0;
  let collectionDetailSeq = 0;
  let collectionUnsubscribe = null;
  let collectionMutationDepth = 0;

  const trackRecords = new Map();
  const favoriteButtons = new Map();
  const tabButtons = new Map();
  const listenerOffs = new Set();

  function bind(target, type, handler) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler);
    listenerOffs.add(() => {
      try { target.removeEventListener(type, handler); } catch { /* ignore detached nodes */ }
    });
  }

  function registerRecord(map, id, record) {
    const existing = map.get(id);
    if (existing) existing.push(record);
    else map.set(id, [record]);
  }

  function clearNotice() {
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = 0;
    }
    if (refs.notice) {
      refs.notice.hidden = true;
      refs.notice.textContent = '';
    }
  }

  function showNotice(message) {
    if (!refs.notice) return;
    refs.notice.textContent = cleanText(message) || '操作失败，请稍后重试。';
    refs.notice.hidden = false;
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(clearNotice, 5000);
  }

  function playbackErrorMessage(error) {
    if (isResolverUnavailable(error)) return RESOLVER_UNAVAILABLE_COPY;
    const message = cleanText(error && error.message);
    if (message && message.length <= 160 && !/https?:\/\//i.test(message)) return message;
    return '无法播放这首歌曲，请稍后重试。';
  }

  function readLibrary() {
    if (!library) {
      favorites = [];
      recents = [];
      favoriteIds = new Set();
      return false;
    }
    let rawFavorites = [];
    let rawRecents = [];
    try { rawFavorites = library.getFavorites?.() || []; } catch { rawFavorites = []; }
    try { rawRecents = library.getRecent?.() || []; } catch { rawRecents = []; }
    favorites = (Array.isArray(rawFavorites) ? rawFavorites : []).map(normalizeTrack).filter(Boolean);
    recents = (Array.isArray(rawRecents) ? rawRecents : []).map(normalizeTrack).filter(Boolean);
    favoriteIds = new Set(favorites.map(track => track.id));
    return true;
  }

  function isFavorite(id) {
    if (favoriteIds.has(id)) return true;
    try {
      return Boolean(library && typeof library.isFavorite === 'function' && library.isFavorite(id));
    } catch {
      return false;
    }
  }

  function updateFavoriteButtons() {
    for (const [id, records] of favoriteButtons) {
      for (const record of records) {
        const button = record.button;
        if (!button) continue;
        const favorite = isFavorite(id);
        button.textContent = favorite ? '★' : '☆';
        button.setAttribute('aria-pressed', favorite ? 'true' : 'false');
        button.setAttribute('aria-label', (favorite ? '取消收藏 ' : '收藏 ') + record.track.title);
        setClassFlag(button, 'is-active', favorite);
      }
    }
  }

  function statusBadgeLabel() {
    if (playbackStatus === 'playing') return '播放中';
    if (playbackStatus === 'paused') return '已暂停';
    if (playbackStatus === 'buffering' || playbackStatus === 'reconnecting') return '缓冲中';
    if (playbackStatus === 'error') return '播放出错';
    return '';
  }

  function updatePlayingVisual() {
    for (const [id, records] of trackRecords) {
      for (const record of records) {
        const current = Boolean(playingId) && id === playingId;
        const active = current && (playbackStatus === 'playing' || playbackStatus === 'buffering' || playbackStatus === 'reconnecting');
        setClassFlag(record.row, 'is-current', current);
        setClassFlag(record.row, 'is-playing', active);
        if (current) record.row.setAttribute('aria-current', 'true');
        else record.row.removeAttribute('aria-current');
        const badge = current ? statusBadgeLabel() : '';
        if (record.badge) {
          record.badge.textContent = badge;
          record.badge.hidden = !badge;
        }
        if (record.playButton) {
          record.playButton.setAttribute('aria-label', (active ? '暂停 ' : '播放 ') + record.track.title);
        }
      }
    }
  }

  function currentSessionItem(snapshot) {
    if (!isObject(snapshot) || !isObject(snapshot.current)) return null;
    return isObject(snapshot.current.item) ? snapshot.current.item : snapshot.current;
  }

  function currentLyricsTrackId() {
    return cleanText(currentMusic && currentMusic.id);
  }

  function updateLyricsHeader() {
    if (!refs.lyricsSubtitle) return;
    const music = currentMusic;
    refs.lyricsSubtitle.textContent = music
      ? [cleanText(music.title), cleanText(music.artist)].filter(Boolean).join(' · ')
      : '';
  }

  function cancelLyricsRequest() {
    if (!lyricsState.controller) return;
    try { lyricsState.controller.abort(); } catch { /* ignore abort failures */ }
    lyricsState.controller = null;
  }

  function resetLyricsLines() {
    lyricsState.lines = [];
    lyricsState.rows = [];
    lyricsState.activeIndex = -2;
  }

  function updateLyricHighlight({ scroll = true } = {}) {
    if (!lyricsState.rows.length) return;
    const activeIndex = activeLyricIndex(lyricsState.lines, currentTime);
    if (activeIndex === lyricsState.activeIndex) return;
    lyricsState.activeIndex = activeIndex;
    for (const row of lyricsState.rows) {
      const active = row.index === activeIndex;
      setClassFlag(row.node, 'is-active', active);
      if (active) {
        row.node.setAttribute('aria-current', 'true');
        if (scroll && typeof row.node.scrollIntoView === 'function') {
          try {
            row.node.scrollIntoView({ block: 'center', behavior: 'smooth' });
          } catch {
            try { row.node.scrollIntoView(); } catch { /* scrolling is optional */ }
          }
        }
      } else {
        row.node.removeAttribute('aria-current');
      }
    }
  }

  function renderLyricsLoading() {
    if (!refs.lyricsBody) return;
    resetLyricsLines();
    refs.lyricsBody.replaceChildren(h('div', {
      class: 'music-lyrics-state music-lyrics-loading',
      role: 'status',
      'aria-live': 'polite',
    },
      h('span', { class: 'music-spinner', 'aria-hidden': 'true' }),
      h('span', {}, '正在加载歌词…'),
    ));
  }

  function renderLyricsEmpty() {
    if (!refs.lyricsBody) return;
    resetLyricsLines();
    refs.lyricsBody.replaceChildren(h('div', {
      class: 'music-lyrics-state music-lyrics-empty',
      role: 'status',
    },
      h('span', { class: 'music-lyrics-state-glyph', 'aria-hidden': 'true' }, '♪'),
      h('div', { class: 'music-lyrics-state-copy' },
        h('strong', {}, '暂无歌词'),
        h('p', {}, '这首歌暂时没有可显示的歌词。'),
      ),
    ));
  }

  function renderLyricsError(message) {
    if (!refs.lyricsBody) return;
    resetLyricsLines();
    const retry = h('button', {
      type: 'button',
      class: 'music-button music-lyrics-retry',
      'data-music-action': 'retry-lyrics',
    }, '重试');
    bind(retry, 'click', () => { void loadLyricsForCurrent({ force: true }); });
    refs.lyricsBody.replaceChildren(h('div', {
      class: 'music-lyrics-state music-lyrics-error',
      role: 'alert',
    },
      h('span', { class: 'music-lyrics-state-glyph', 'aria-hidden': 'true' }, '!'),
      h('div', { class: 'music-lyrics-state-copy' },
        h('strong', {}, '歌词加载失败'),
        h('p', {}, message || LYRICS_ERROR_FALLBACK),
        retry,
      ),
    ));
  }

  function renderLyricsLines(lines) {
    if (!refs.lyricsBody) return;
    lyricsState.lines = lines;
    lyricsState.rows = [];
    lyricsState.activeIndex = -2;
    const list = h('ol', { class: 'music-lyric-list', 'aria-label': '歌词' });
    lines.forEach((line, index) => {
      const item = h('li', {
        class: 'music-lyric-line',
        'data-music-lyric-line': String(index),
      },
        h('p', { class: 'music-lyric-text' }, line.text || ''),
        line.translation ? h('p', { class: 'music-lyric-translation' }, line.translation) : null,
      );
      lyricsState.rows.push({ index, node: item });
      list.append(item);
    });
    refs.lyricsBody.replaceChildren(list);
    updateLyricHighlight({ scroll: true });
  }

  function showLyricsPayload(payload) {
    if (!lyricsState.open) return;
    updateLyricsHeader();
    if (!payload || !payload.available) {
      renderLyricsEmpty();
      return;
    }
    const original = parseLrc(payload.lyric);
    const translated = parseLrc(payload.tlyric);
    const lines = original.length
      ? alignLyricLines(original, translated)
      : translated.map(line => ({ time: line.time, text: line.text, translation: '' }));
    if (!lines.length) {
      renderLyricsEmpty();
      return;
    }
    renderLyricsLines(lines);
  }

  async function loadLyricsForCurrent({ force = false } = {}) {
    if (destroyed || !lyricsState.open) return;
    const trackId = currentLyricsTrackId();
    updateLyricsHeader();
    const seq = ++lyricsState.seq;
    cancelLyricsRequest();
    if (!trackId) {
      lyricsState.loading = false;
      lyricsState.error = '';
      renderLyricsError('无法识别当前歌曲，暂时无法加载歌词。');
      return;
    }
    const cached = !force ? lyricsCache.get(trackId) : null;
    if (cached) {
      lyricsState.loading = false;
      lyricsState.error = '';
      showLyricsPayload(cached);
      return;
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    lyricsState.controller = controller;
    lyricsState.loading = true;
    lyricsState.error = '';
    renderLyricsLoading();
    let payload;
    try {
      payload = await api(
        '/api/music/lyric/' + encodeURIComponent(trackId),
        controller ? { signal: controller.signal } : undefined,
      );
    } catch (error) {
      if (destroyed || seq !== lyricsState.seq) return;
      lyricsState.loading = false;
      if (lyricsState.controller === controller) lyricsState.controller = null;
      if (error && error.name === 'AbortError') return;
      const message = isResolverUnavailable(error)
        ? RESOLVER_UNAVAILABLE_COPY
        : musicErrorMessage(error, LYRICS_ERROR_FALLBACK);
      lyricsState.error = message;
      renderLyricsError(message);
      return;
    }
    if (destroyed || seq !== lyricsState.seq) return;
    lyricsState.loading = false;
    if (lyricsState.controller === controller) lyricsState.controller = null;
    const normalized = normalizeLyricPayload(payload);
    lyricsCache.set(trackId, normalized);
    showLyricsPayload(normalized);
  }

  function openLyrics() {
    if (destroyed || !currentMusic) return;
    lyricsState.open = true;
    lyricsState.trackId = currentLyricsTrackId();
    if (refs.lyricsPanel) {
      refs.lyricsPanel.hidden = false;
      refs.lyricsPanel.removeAttribute('hidden');
    }
    if (refs.lyricsButton) refs.lyricsButton.setAttribute('aria-expanded', 'true');
    updateLyricsHeader();
    void loadLyricsForCurrent();
  }

  function closeLyrics({ restoreFocus = true } = {}) {
    lyricsState.seq += 1;
    cancelLyricsRequest();
    lyricsState.open = false;
    lyricsState.loading = false;
    lyricsState.error = '';
    resetLyricsLines();
    if (refs.lyricsBody) refs.lyricsBody.replaceChildren();
    if (refs.lyricsPanel) {
      refs.lyricsPanel.hidden = true;
      refs.lyricsPanel.setAttribute('hidden', '');
    }
    if (refs.lyricsButton) refs.lyricsButton.setAttribute('aria-expanded', 'false');
    if (restoreFocus && currentMusic && refs.lyricsButton) refs.lyricsButton.focus?.();
  }

  function toggleLyrics() {
    if (lyricsState.open) closeLyrics({ restoreFocus: true });
    else openLyrics();
  }

  function updateLyricsEntry() {
    if (!refs.lyricsButton) return;
    const visible = Boolean(currentMusic);
    refs.lyricsButton.hidden = !visible;
    if (visible) refs.lyricsButton.removeAttribute('hidden');
    else refs.lyricsButton.setAttribute('hidden', '');
    refs.lyricsButton.setAttribute('aria-expanded', lyricsState.open && visible ? 'true' : 'false');
  }

  function onLyricsKeyDown(event) {
    if (!event || event.key !== 'Escape') return;
    if (collectionDialog.open) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      closeCollectionDialog({ restoreFocus: true });
      return;
    }
    if (audioInfoState.open) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      closeAudioInfo({ restoreFocus: true });
      return;
    }
    if (!lyricsState.open) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    closeLyrics({ restoreFocus: true });
  }

  function streamIdFromSessionState(snapshot) {
    if (!isObject(snapshot)) return '';
    const current = isObject(snapshot.current) ? snapshot.current : null;
    const stream = isObject(snapshot.stream) ? snapshot.stream : null;
    const candidates = [
      snapshot.streamId,
      snapshot.currentStreamId,
      snapshot.selectedStreamId,
      stream && stream.id,
      current && current.streamId,
      current && current.currentStreamId,
      current && current.selectedStreamId,
      current && current.activeStreamId,
      current && isObject(current.stream) ? current.stream.id : '',
    ];
    for (const candidate of candidates) {
      const quality = validAudioQuality(candidate);
      if (quality) return quality;
    }
    return '';
  }

  function currentAudioInfoQuality() {
    let snapshot = latestSessionState;
    try {
      if (session && typeof session.getState === 'function') snapshot = session.getState();
    } catch { /* keep the last observed session state */ }
    return streamIdFromSessionState(snapshot) || 'auto';
  }

  function readSessionState(hint) {
    let next = hint;
    if (!(isObject(hint) && ('current' in hint || 'status' in hint))) {
      try { next = session && typeof session.getState === 'function' ? session.getState() : null; } catch { next = null; }
    }
    if (!isObject(next)) return;
    latestSessionState = next;
    const previousStatus = playbackStatus;
    const previousTrackId = currentMusic ? currentMusic.id : '';
    const previousMusicKey = currentMusic
      ? [currentMusic.id, currentMusic.title, currentMusic.artist, currentMusic.album, currentMusic.artwork].join('\u0001')
      : '';
    const rawCurrent = currentSessionItem(next);
    const nextMusic = rawCurrent && cleanText(rawCurrent.type).toLowerCase() === 'music'
      ? normalizeTrack(rawCurrent)
      : null;
    const nextMusicKey = nextMusic
      ? [nextMusic.id, nextMusic.title, nextMusic.artist, nextMusic.album, nextMusic.artwork].join('\u0001')
      : '';
    currentMusic = nextMusic;
    const nextTrackId = nextMusic ? nextMusic.id : '';
    if (mounted && audioInfoState.open && previousTrackId !== nextTrackId) {
      closeAudioInfo({ restoreFocus: false });
    }
    playingId = extractCurrentId(next);
    playbackStatus = typeof next.status === 'string' ? next.status : 'idle';
    const nextTime = finiteNumber(next.currentTime);
    currentTime = nextTime !== null && nextTime >= 0 ? nextTime : 0;
    const homeNeedsRender = mounted && state.tab === 'home'
      && (previousStatus !== playbackStatus || previousMusicKey !== nextMusicKey);
    updatePlayingVisual();
    updateLyricsEntry();
    const nextLyricsTrackId = currentLyricsTrackId();
    if (nextLyricsTrackId !== lyricsState.trackId) {
      lyricsState.trackId = nextLyricsTrackId;
      if (lyricsState.open) {
        if (nextLyricsTrackId) void loadLyricsForCurrent();
        else closeLyrics({ restoreFocus: false });
      }
    }
    updateLyricHighlight({ scroll: true });
    if (homeNeedsRender) renderActivePanel();
  }

  function invokeSession(result) {
    if (result && typeof result.catch === 'function') {
      result.catch(error => {
        if (!destroyed) showNotice(playbackErrorMessage(error));
      });
    }
  }

  function recordRecent(track) {
    if (!library || typeof library.recordRecent !== 'function') return;
    try {
      const item = buildMusicItem(track);
      if (!item) return;
      const result = library.recordRecent(item);
      if (result && typeof result.catch === 'function') result.catch(() => {});
      readLibrary();
      updateFavoriteButtons();
      if (state.tab === 'recent' || state.tab === 'home') renderActivePanel();
    } catch { /* recent history is best effort */ }
  }

  function playTrack(track, list) {
    if (destroyed || !track) return;
    clearNotice();
    const same = Boolean(playingId) && playingId === track.id;
    if (same && session) {
      if (playbackStatus === 'playing' || playbackStatus === 'buffering' || playbackStatus === 'reconnecting') {
        invokeSession(session.pause?.());
        return;
      }
      if (typeof session.play === 'function' &&
          (playbackStatus === 'paused' || playbackStatus === 'idle' || playbackStatus === 'error')) {
        invokeSession(session.play());
        recordRecent(track);
        return;
      }
    }
    const queue = Array.isArray(list) && list.length ? list : [track];
    const items = queue.map(buildMusicItem).filter(Boolean);
    if (!items.length) return;
    const target = Math.max(0, items.findIndex(item => item.id === track.id));
    if (session && typeof session.setQueue === 'function') {
      invokeSession(session.setQueue(items, target, { autoplay: true }));
    } else if (session && typeof session.playItem === 'function') {
      invokeSession(session.playItem(items[target], { autoplay: true }));
    }
    recordRecent(track);
  }

  function toggleFavorite(track) {
    if (!canFavorite || destroyed || !track) return;
    try {
      const item = buildMusicItem(track);
      if (!item) return;
      const result = library.toggleFavorite(item);
      if (result && typeof result.catch === 'function') {
        result.catch(() => { if (!destroyed) showNotice('收藏保存失败，请稍后重试。'); });
      }
      readLibrary();
      updateFavoriteButtons();
      if (state.tab === 'favorites' || state.tab === 'home') renderActivePanel();
    } catch {
      showNotice('收藏保存失败，请稍后重试。');
    }
  }

  function cancelAudioInfoRequest() {
    if (!audioInfoState.controller) return;
    try { audioInfoState.controller.abort(); } catch { /* ignore abort failures */ }
    audioInfoState.controller = null;
  }

  function clearAudioInfoState() {
    audioInfoState.open = false;
    audioInfoState.track = null;
    audioInfoState.trigger = null;
    audioInfoState.quality = 'auto';
    audioInfoState.loading = false;
    audioInfoState.loaded = false;
    audioInfoState.error = '';
    audioInfoState.errorCode = '';
    audioInfoState.data = null;
  }

  function closeAudioInfo({ restoreFocus = true } = {}) {
    if (!audioInfoState.open) return;
    audioInfoState.seq += 1;
    cancelAudioInfoRequest();
    const trigger = audioInfoState.trigger;
    if (trigger && typeof trigger.setAttribute === 'function') {
      trigger.setAttribute('aria-expanded', 'false');
    }
    clearAudioInfoState();
    if (refs.audioInfoDialog) {
      refs.audioInfoDialog.hidden = true;
      refs.audioInfoDialog.setAttribute('hidden', '');
    }
    if (refs.audioInfoBody) refs.audioInfoBody.replaceChildren();
    if (refs.audioInfoPanel) refs.audioInfoPanel.setAttribute('data-music-audio-info-state', 'closed');
    if (restoreFocus && trigger && typeof trigger.focus === 'function') trigger.focus();
  }

  function renderAudioInfoBasic(track) {
    const data = audioInfoState.data;
    const quality = data && data.quality ? data.quality : audioInfoState.quality;
    return h('div', { class: 'music-audio-info-track' },
      renderArtwork(track, 'music-audio-info-cover'),
      h('div', { class: 'music-audio-info-track-copy' },
        h('strong', { class: 'music-audio-info-title' }, track.title || '未命名歌曲'),
        h('span', { class: 'music-audio-info-meta' }, '歌手：' + (track.artist || '未知歌手')),
        h('span', { class: 'music-audio-info-meta' }, '专辑：' + (track.album || '未知专辑')),
        h('div', { class: 'music-audio-info-tags' },
          h('span', { class: 'music-platform-tag' }, '平台：' + (platformLabel(track.platform) || '未知平台')),
          h('span', { class: 'music-audio-info-quality' }, '当前音质：' + formatAudioQuality(quality)),
        ),
      ),
    );
  }

  function audioInfoField(label, value, key, estimated = false) {
    const attrs = {
      class: 'music-audio-info-field',
      'data-music-audio-info-field': key,
    };
    if (estimated) attrs['data-music-audio-info-estimated'] = 'true';
    return h('div', attrs,
      h('dt', {}, label),
      h('dd', {}, value),
    );
  }

  function renderAudioInfoDetails(data) {
    const estimated = cleanText(data.probeSource).toLowerCase().includes('estimated');
    return h('dl', { class: 'music-audio-info-grid', 'data-music-audio-info-grid': '' },
      audioInfoField('格式', audioInfoFormatLabel(data), 'format'),
      audioInfoField('MIME', safeAudioInfoText(data.mime) || '未知', 'mime'),
      audioInfoField('编码', safeAudioInfoText(data.codec) || '未知', 'codec'),
      audioInfoField('码率', formatAudioBitrate(data), 'bitrate', estimated),
      audioInfoField('采样率', formatAudioSampleRate(data.sampleRateHz), 'sample-rate'),
      audioInfoField('位深', formatAudioBitDepth(data.bitDepth), 'bit-depth'),
      audioInfoField('声道', formatAudioChannels(data.channels), 'channels'),
      audioInfoField('文件大小', formatAudioFileSize(data), 'file-size'),
      audioInfoField('播放类型', audioInfoKindLabel(data.kind), 'kind'),
      audioInfoField('时长', formatAudioDuration(data.durationMs), 'duration'),
      audioInfoField('探测来源', safeAudioInfoText(data.probeSource) || '未知', 'probe-source'),
    );
  }

  function renderAudioInfoError() {
    const code = audioInfoState.errorCode;
    const title = code === 'music_source_not_found'
      ? '未找到可用播放源'
      : code === 'music_track_not_found'
        ? '曲目不存在'
        : code === 'empty'
          ? '暂无音频信息'
          : '音频信息加载失败';
    const retry = h('button', {
      type: 'button',
      class: 'music-button music-audio-info-retry',
      'data-music-action': 'retry-audio-info',
    }, '重试');
    bind(retry, 'click', () => {
      if (destroyed || !audioInfoState.open || !audioInfoState.track) return;
      audioInfoState.quality = currentAudioInfoQuality();
      void loadAudioInfo();
    });
    return h('div', {
      class: 'music-state music-error music-audio-info-error',
      role: 'alert',
      'data-music-audio-info-error': '',
    },
      h('span', { class: 'music-state-glyph', 'aria-hidden': 'true' }, '!'),
      h('div', { class: 'music-state-copy' },
        h('strong', {}, title),
        h('p', {}, audioInfoState.error || '音频信息获取失败，请稍后重试。'),
        retry,
      ),
    );
  }

  function renderAudioInfoDialog({ focus = false } = {}) {
    if (!refs.audioInfoDialog || !refs.audioInfoBody) return;
    if (!audioInfoState.open || !audioInfoState.track) {
      refs.audioInfoDialog.hidden = true;
      refs.audioInfoDialog.setAttribute('hidden', '');
      refs.audioInfoBody.replaceChildren();
      if (refs.audioInfoPanel) refs.audioInfoPanel.setAttribute('data-music-audio-info-state', 'closed');
      return;
    }
    const nodes = [renderAudioInfoBasic(audioInfoState.track)];
    let stateName = 'loading';
    if (audioInfoState.loading) {
      nodes.push(renderLoadingBlock('正在获取音频信息…'));
    } else if (audioInfoState.error) {
      stateName = audioInfoState.errorCode === 'music_source_not_found' || audioInfoState.errorCode === 'music_track_not_found' || audioInfoState.errorCode === 'empty'
        ? 'empty'
        : 'error';
      nodes.push(renderAudioInfoError());
    } else if (audioInfoState.data) {
      stateName = 'ready';
      nodes.push(renderAudioInfoDetails(audioInfoState.data));
    } else {
      stateName = 'empty';
      nodes.push(renderEmptyBlock('暂无音频信息', '当前曲目还没有可展示的音频探测结果。', 'ℹ'));
    }
    refs.audioInfoBody.replaceChildren(...nodes);
    refs.audioInfoDialog.hidden = false;
    refs.audioInfoDialog.removeAttribute('hidden');
    if (refs.audioInfoPanel) refs.audioInfoPanel.setAttribute('data-music-audio-info-state', stateName);
    if (focus && refs.audioInfoClose && typeof refs.audioInfoClose.focus === 'function') {
      refs.audioInfoClose.focus();
    }
  }

  async function loadAudioInfo() {
    const track = audioInfoState.track;
    if (destroyed || !audioInfoState.open || !track) return;
    const seq = ++audioInfoState.seq;
    cancelAudioInfoRequest();
    const trackId = cleanText(track.id);
    audioInfoState.loading = true;
    audioInfoState.loaded = false;
    audioInfoState.error = '';
    audioInfoState.errorCode = '';
    audioInfoState.data = null;
    renderAudioInfoDialog();
    if (!trackId) {
      audioInfoState.loading = false;
      audioInfoState.loaded = true;
      audioInfoState.error = '无法识别这首歌曲，暂时不能获取音频信息。';
      audioInfoState.errorCode = 'music_track_not_found';
      renderAudioInfoDialog();
      return;
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    audioInfoState.controller = controller;
    const quality = validAudioQuality(audioInfoState.quality) || 'auto';
    const requestPath = '/api/music/audio-info/'
      + encodeURIComponent(trackId)
      + '?quality='
      + encodeURIComponent(quality);
    let payload;
    try {
      payload = await api(requestPath, controller ? { signal: controller.signal } : undefined);
    } catch (error) {
      if (destroyed || seq !== audioInfoState.seq || !audioInfoState.open) return;
      if (audioInfoState.controller === controller) audioInfoState.controller = null;
      if (error && error.name === 'AbortError') return;
      audioInfoState.loading = false;
      audioInfoState.loaded = true;
      audioInfoState.errorCode = cleanText(error && error.code).toLowerCase();
      audioInfoState.error = audioInfoErrorMessage(error);
      renderAudioInfoDialog();
      return;
    }
    if (destroyed || seq !== audioInfoState.seq || !audioInfoState.open) return;
    if (audioInfoState.controller === controller) audioInfoState.controller = null;
    audioInfoState.loading = false;
    audioInfoState.loaded = true;
    const data = normalizeAudioInfo(payload);
    if (!data) {
      audioInfoState.errorCode = 'empty';
      audioInfoState.error = '未获取到可用的音频信息，请稍后重试。';
      audioInfoState.data = null;
      renderAudioInfoDialog();
      return;
    }
    audioInfoState.error = '';
    audioInfoState.errorCode = '';
    audioInfoState.data = data;
    renderAudioInfoDialog();
  }

  function openAudioInfo(track, trigger) {
    if (destroyed || !track) return;
    if (audioInfoState.open && audioInfoState.trigger && audioInfoState.trigger !== trigger) {
      audioInfoState.trigger.setAttribute('aria-expanded', 'false');
    }
    audioInfoState.seq += 1;
    cancelAudioInfoRequest();
    audioInfoState.open = true;
    audioInfoState.track = {
      id: cleanText(track.id),
      title: cleanText(track.title) || '未命名歌曲',
      artist: cleanText(track.artist),
      album: cleanText(track.album),
      artwork: safeArtworkUrl(track.artwork),
      platform: cleanText(track.platform),
    };
    audioInfoState.trigger = trigger || null;
    audioInfoState.quality = currentAudioInfoQuality();
    audioInfoState.loading = true;
    audioInfoState.loaded = false;
    audioInfoState.error = '';
    audioInfoState.errorCode = '';
    audioInfoState.data = null;
    if (trigger && typeof trigger.setAttribute === 'function') {
      trigger.setAttribute('aria-expanded', 'true');
    }
    renderAudioInfoDialog({ focus: true });
    void loadAudioInfo();
  }

  function renderArtwork(track, className) {
    const url = safeArtworkUrl(track.artwork);
    if (url) {
      const img = h('img', {
        class: className,
        src: url,
        alt: '',
        loading: 'lazy',
        decoding: 'async',
        referrerpolicy: 'no-referrer',
      });
      if (typeof img.addEventListener === 'function') {
        img.addEventListener('error', () => {
          if (typeof img.replaceWith === 'function') {
            img.replaceWith(h('span', {
              class: className + ' music-art-placeholder',
              'aria-hidden': 'true',
            }, firstGlyph(track.title)));
          }
        });
      }
      return img;
    }
    return h('span', { class: className + ' music-art-placeholder', 'aria-hidden': 'true' }, firstGlyph(track.title));
  }

  function renderTrackList(tracks, options = {}) {
    const list = h('ol', { class: 'music-track-list' });
    const rows = [];
    const collectionId = options && typeof options.collectionId === 'string' ? options.collectionId : '';
    const collectionAddEnabled = collectionsCanAdd();
    for (const track of tracks) {
      const current = Boolean(playingId) && track.id === playingId;
      const active = current && (playbackStatus === 'playing' || playbackStatus === 'buffering' || playbackStatus === 'reconnecting');
      const favorite = isFavorite(track.id);
      const badge = h('span', { class: 'music-track-state', 'data-music-state': '' }, '');
      badge.hidden = !current || !statusBadgeLabel();
      const playButton = h('button', {
        type: 'button',
        class: 'music-track-main',
        'data-music-track': track.id,
        'aria-current': current ? 'true' : null,
        'aria-label': (active ? '暂停 ' : '播放 ') + track.title,
      },
        renderArtwork(track, 'music-track-art'),
        h('span', { class: 'music-track-copy' },
          h('span', { class: 'music-track-title' }, track.title),
          h('span', { class: 'music-track-meta' },
            track.artist || '未知歌手',
            track.album ? ' · ' + track.album : '',
          ),
        ),
        h('span', { class: 'music-track-side' },
          track.platform ? h('span', { class: 'music-platform-tag' }, platformLabel(track.platform)) : null,
          h('span', { class: 'music-track-duration' }, formatMusicDuration(track.durationMs)),
          badge,
        ),
      );
      bind(playButton, 'click', () => playTrack(track, tracks));
      const favButton = h('button', {
        type: 'button',
        class: 'music-fav' + (favorite ? ' is-active' : ''),
        'data-music-favorite': track.id,
        'aria-pressed': favorite ? 'true' : 'false',
        'aria-label': (favorite ? '取消收藏 ' : '收藏 ') + track.title,
        title: canFavorite ? '' : '登录并开启同步后可收藏',
      }, favorite ? '★' : '☆');
      if (!canFavorite) favButton.disabled = true;
      bind(favButton, 'click', () => toggleFavorite(track));

      const collectionButton = h('button', {
        type: 'button',
        class: 'music-collection-add',
        'data-music-collection-add': track.id,
        'aria-haspopup': 'dialog',
        'aria-expanded': 'false',
        'aria-label': '加入收藏夹：' + track.title,
        title: collectionAddEnabled ? '加入收藏夹' : '登录并开启同步后可加入收藏夹',
      }, '＋');
      if (!collectionAddEnabled) collectionButton.disabled = true;
      bind(collectionButton, 'click', () => openCollectionDialog(track, collectionButton));

      const audioInfoButton = h('button', {
        type: 'button',
        class: 'music-audio-info-trigger',
        'data-music-action': 'audio-info',
        'data-music-audio-info': track.id,
        'aria-haspopup': 'dialog',
        'aria-controls': AUDIO_INFO_DIALOG_ID,
        'aria-expanded': 'false',
        'aria-label': '查看音频信息：' + track.title,
        title: '音频信息',
      }, 'ⓘ');
      bind(audioInfoButton, 'click', () => openAudioInfo(track, audioInfoButton));

      const actionButtons = [favButton, collectionButton, audioInfoButton];
      if (collectionId) {
        const removeButton = h('button', {
          type: 'button',
          class: 'music-collection-remove',
          'data-music-collection-remove': track.id,
          'aria-label': '移出收藏夹：' + track.title,
          title: '移出当前收藏夹',
        }, '−');
        bind(removeButton, 'click', () => { void removeTrackFromCollection(track.id); });
        actionButtons.push(removeButton);
      }
      const row = h('li', {
        class: 'music-track' + (current ? ' is-current' : '') + (active ? ' is-playing' : ''),
        'data-music-id': track.id,
      }, playButton, h('div', { class: 'music-track-actions' }, ...actionButtons));
      if (current) row.setAttribute('aria-current', 'true');
      rows.push(row);
      registerRecord(trackRecords, track.id, { row, playButton, badge, track });
      registerRecord(favoriteButtons, track.id, { button: favButton, track });
    }
    list.append(...rows);
    return list;
  }

  function renderLoadingBlock(message) {
    return h('div', { class: 'music-state music-loading', role: 'status', 'aria-live': 'polite' },
      h('span', { class: 'music-spinner', 'aria-hidden': 'true' }),
      h('span', {}, message),
    );
  }

  function renderEmptyBlock(title, hint, glyph) {
    return h('div', { class: 'music-empty' },
      h('span', { class: 'music-empty-glyph', 'aria-hidden': 'true' }, glyph || '♪'),
      h('div', { class: 'music-empty-copy' },
        h('strong', {}, title),
        h('p', {}, hint),
      ),
    );
  }

  function renderErrorBlock(message, title, actionLabel, action, handler) {
    let button = null;
    if (actionLabel) {
      button = h('button', {
        type: 'button',
        class: 'music-button',
        'data-music-action': action,
      }, actionLabel);
      if (typeof handler === 'function') bind(button, 'click', handler);
    }
    return h('div', { class: 'music-state music-error', role: 'alert' },
      h('span', { class: 'music-state-glyph', 'aria-hidden': 'true' }, '!'),
      h('div', { class: 'music-state-copy' },
        h('strong', {}, title),
        h('p', {}, message || '请稍后重试。'),
        button,
      ),
    );
  }

  function searchTypeLabel(type) {
    return SEARCH_TYPE_LABELS[SEARCH_TYPES.includes(type) ? type : 'music'];
  }

  function entityTypeLabel(type) {
    return ENTITY_TYPE_LABELS[normalizeEntityType(type)] || '音乐';
  }

  function entityCreatorLabel(entity) {
    const creator = cleanText(entity && entity.artist);
    if (creator) return creator;
    const type = normalizeEntityType(entity && entity.entityType);
    if (type === 'artist') return '歌手';
    if (type === 'playlist') return '未知创建者';
    return '未知歌手';
  }

  function entityTrackCountLabel(entity, loadedTracks) {
    const count = finiteNumber(entity && entity.trackCount);
    if (count !== null && count > 0) return Math.floor(count) + ' 首';
    if (Array.isArray(loadedTracks) && loadedTracks.length) return loadedTracks.length + ' 首';
    if (count === 0) return '0 首';
    return '曲目数未知';
  }

  function renderSearchNotice(title, hint, glyph) {
    const retry = h('button', {
      type: 'button',
      class: 'music-button music-search-retry',
      'data-music-action': 'retry-search',
    }, '重新搜索');
    bind(retry, 'click', () => { void runSearch({ reset: true }); });
    return h('div', { class: 'music-empty music-search-empty', 'data-music-search-empty': '' },
      h('span', { class: 'music-empty-glyph', 'aria-hidden': 'true' }, glyph || '∅'),
      h('div', { class: 'music-empty-copy' },
        h('strong', {}, title),
        h('p', {}, hint),
        retry,
      ),
    );
  }

  function renderEntityList(items) {
    const grid = h('ul', { class: 'music-entity-grid', 'data-music-entity-list': '' });
    for (const entity of items) {
      const label = entityTypeLabel(entity.entityType);
      const count = entityTrackCountLabel(entity);
      const card = h('button', {
        type: 'button',
        class: 'music-entity-card',
        'data-music-entity': entity.id,
        'data-music-entity-type': entity.entityType,
        'aria-label': '查看' + label + ' ' + entity.title + '，' + count,
      },
        renderArtwork(entity, 'music-entity-cover'),
        h('span', { class: 'music-entity-copy' },
          h('span', { class: 'music-entity-kicker' },
            h('span', { class: 'music-entity-kind' }, label),
            entity.platform ? h('span', { class: 'music-platform-tag' }, platformLabel(entity.platform)) : null,
          ),
          h('strong', { class: 'music-entity-title' }, entity.title),
          h('span', { class: 'music-entity-artist' }, entityCreatorLabel(entity)),
          entity.description ? h('span', { class: 'music-entity-desc' }, entity.description) : null,
          h('span', { class: 'music-entity-meta' },
            h('span', {}, count),
            h('span', { class: 'music-entity-enter' }, '查看详情 →'),
          ),
        ),
      );
      bind(card, 'click', () => {
        void openEntity(entity.id, { known: entity, entityType: entity.entityType });
      });
      grid.append(h('li', { class: 'music-entity-item' }, card));
    }
    return grid;
  }

  function renderEntityNotice(title, hint, glyph, actionLabel, action, handler) {
    const actionButton = h('button', {
      type: 'button',
      class: 'music-button',
      'data-music-action': action,
    }, actionLabel);
    bind(actionButton, 'click', handler);
    return h('div', { class: 'music-empty music-entity-notice', 'data-music-entity-notice': '' },
      h('span', { class: 'music-empty-glyph', 'aria-hidden': 'true' }, glyph || '∅'),
      h('div', { class: 'music-empty-copy' },
        h('strong', {}, title),
        h('p', {}, hint),
        actionButton,
      ),
    );
  }

  function renderEntityDetail() {
    const id = state.entityId;
    const entity = entityDetail.entity;
    const type = normalizeEntityType((entity && entity.entityType) || state.entityType);
    const label = type ? entityTypeLabel(type) : '音乐实体';
    const back = h('button', {
      type: 'button',
      class: 'music-button music-back-button',
      'data-music-action': 'entity-back',
    }, '← 返回搜索');
    bind(back, 'click', closeEntityDetail);
    const nodes = [h('div', { class: 'music-entity-detail-head' }, back)];
    const detailChildren = [];
    const detailNode = () => h('div', {
      class: 'music-entity-detail',
      'data-music-entity-detail': id,
      'data-music-entity-detail-type': type,
    }, ...detailChildren);
    if (entity) {
      const playAll = h('button', {
        type: 'button',
        class: 'music-button music-entity-play-all',
        'data-music-action': 'play-entity-all',
        disabled: entityDetail.loading || entityDetail.loadingMore || !entityDetail.tracks.length,
      }, '播放全部');
      bind(playAll, 'click', () => {
        if (!entityDetail.tracks.length) return;
        playTrack(entityDetail.tracks[0], entityDetail.tracks);
      });
      detailChildren.push(
        h('div', { class: 'music-entity-banner' },
          renderArtwork(entity, 'music-entity-banner-cover'),
          h('div', { class: 'music-entity-banner-copy' },
            h('span', { class: 'music-entity-type-badge' }, label),
            h('h2', { class: 'music-section-title' }, entity.title),
            entity.artist ? h('p', { class: 'music-entity-artist' }, entity.artist) : null,
            entity.description ? h('p', { class: 'music-entity-desc' }, entity.description) : null,
            h('span', { class: 'music-entity-meta' },
              h('span', { class: 'music-entity-count' }, entityTrackCountLabel(entity, entityDetail.tracks)),
              entity.platform ? h('span', { class: 'music-platform-tag' }, platformLabel(entity.platform)) : null,
            ),
          ),
          h('div', { class: 'music-entity-banner-actions' }, playAll),
        ),
      );
    }

    if (entityDetail.error) {
      detailChildren.push(renderErrorBlock(entityDetail.error, '详情加载失败', '重试', 'retry-entity', () => {
        if (state.entityId) void openEntity(state.entityId, { entityType: state.entityType });
      }));
      return [...nodes, detailNode()];
    }
    if (entityDetail.errorCode === 'music_entity_not_supported') {
      detailChildren.push(renderEntityNotice(
        '当前平台暂不支持该类型',
        '当前平台暂未提供' + label + '详情能力，可返回搜索切换其他平台或类型。',
        '∅',
        '重试',
        'retry-entity',
        () => { if (state.entityId) void openEntity(state.entityId, { entityType: state.entityType }); },
      ));
      return [...nodes, detailNode()];
    }
    if (entityDetail.errorCode === 'music_entity_not_found') {
      detailChildren.push(renderEntityNotice(
        '未找到该' + label,
        '该实体可能已下架或不可用，请返回搜索后重试。',
        '∅',
        '重试',
        'retry-entity',
        () => { if (state.entityId) void openEntity(state.entityId, { entityType: state.entityType }); },
      ));
      return [...nodes, detailNode()];
    }
    if (!entityDetail.loaded) {
      detailChildren.push(renderLoadingBlock('正在加载' + label + '详情…'));
      return [...nodes, detailNode()];
    }
    if (!entityDetail.tracks.length) {
      detailChildren.push(renderEntityNotice(
        '该' + label + '暂无可播放曲目',
        '可以返回搜索，或切换平台后重新加载。',
        '♫',
        '重新加载',
        'retry-entity',
        () => { if (state.entityId) void openEntity(state.entityId, { entityType: state.entityType }); },
      ));
      return [...nodes, detailNode()];
    }
    detailChildren.push(renderTrackList(entityDetail.tracks));
    if (entityDetail.moreError) {
      detailChildren.push(renderErrorBlock(entityDetail.moreError, '加载更多失败', '重试', 'retry-entity-more', () => {
        void loadMoreEntity();
      }));
    }
    if (entityDetail.hasMore && !entityDetail.moreError) {
      const more = h('button', {
        type: 'button',
        class: 'music-button',
        'data-music-action': 'load-more-entity',
        disabled: entityDetail.loadingMore,
      }, entityDetail.loadingMore ? '加载中…' : '加载更多曲目');
      bind(more, 'click', () => { void loadMoreEntity(); });
      detailChildren.push(h('div', { class: 'music-more' }, more));
    }
    return [...nodes, detailNode()];
  }

  function renderSearchPanel() {
    if (state.entityId) return renderEntityDetail();
    const type = state.searchType;
    const label = searchTypeLabel(type);
    if (search.error) {
      return [renderErrorBlock(search.error, '搜索失败', '重试', 'retry-search', () => { void runSearch({ reset: true }); })];
    }
    if (search.loading && !search.items.length) {
      return [renderLoadingBlock(type === 'music' ? '正在搜索歌曲…' : '正在搜索' + label + '…')];
    }
    if (!search.loaded) {
      if (type === 'music') {
        return [renderEmptyBlock('搜索全站曲库', '输入歌名、歌手或专辑后按回车；点击歌曲即可交给全局播放条播放。', '♪')];
      }
      return [renderEmptyBlock(
        '搜索' + label,
        '输入关键词后按回车；点击结果卡片可查看详情和播放曲目。',
        type === 'artist' ? '♙' : (type === 'album' ? '◎' : '♫'),
      )];
    }
    if (!search.items.length) {
      if (search.emptyReason === 'unsupported') {
        return [renderSearchNotice(
          '当前平台暂不支持该类型',
          '当前平台暂未提供' + label + '搜索能力，可切换其他类型或其他平台后重试。',
          '∅',
        )];
      }
      if (search.emptyReason === 'not_found') {
        return [renderSearchNotice('没有找到相关' + label, '该结果可能已下架或不可用，换个关键词或平台再试。', '∅')];
      }
      return [renderSearchNotice('没有找到相关' + label, '换个关键词，或切换平台后再试。', '∅')];
    }
    const summary = [];
    const unit = type === 'music' ? '首' : '个';
    summary.push(search.total !== null ? `共 ${search.total} ${unit}` : `已加载 ${search.items.length} ${unit}`);
    if (search.loading) summary.push('正在加载…');
    const sortedItems = sortSearchItems(search.items, type, state.sort);
    const nodes = [
      h('div', { class: 'music-section-head' },
        h('div', { class: 'music-section-heading' },
          h('h2', { class: 'music-section-title' }, '搜索结果'),
          h('span', { class: 'music-search-type-tag' }, label),
        ),
        h('span', { class: 'music-result-summary' }, summary.join(' · ')),
      ),
      type === 'music' ? renderTrackList(sortedItems) : renderEntityList(sortedItems),
    ];
    if (search.moreError) {
      nodes.push(renderErrorBlock(search.moreError, '加载更多失败', '重试', 'retry-search-more', () => {
        void loadMoreSearch();
      }));
    }
    if (search.hasMore && !search.moreError) {
      const moreButton = h('button', {
        type: 'button',
        class: 'music-button',
        'data-music-action': 'load-more-search',
        disabled: search.loading,
      }, search.loading ? '加载中…' : '加载更多');
      bind(moreButton, 'click', () => { void loadMoreSearch(); });
      nodes.push(h('div', { class: 'music-more' }, moreButton));
    }
    return nodes;
  }

  function playlistMeta(playlist) {
    const bits = [];
    if (playlist.trackCount !== null && playlist.trackCount !== undefined) bits.push(playlist.trackCount + ' 首');
    if (playlist.updatedAt) bits.push('更新于 ' + playlist.updatedAt);
    return bits.length ? bits.join(' · ') : '共享歌单';
  }

  function renderPlaylistGrid(items) {
    const grid = h('ul', { class: 'music-playlist-grid' });
    for (const playlist of items) {
      const card = h('button', {
        type: 'button',
        class: 'music-playlist-card',
        'data-music-playlist': playlist.id,
      },
        playlist.cover
          ? h('img', {
            class: 'music-playlist-cover',
            src: playlist.cover,
            alt: '',
            loading: 'lazy',
            decoding: 'async',
            referrerpolicy: 'no-referrer',
          })
          : h('span', { class: 'music-playlist-cover music-art-placeholder', 'aria-hidden': 'true' }, '♫'),
        h('span', { class: 'music-playlist-copy' },
          h('strong', { class: 'music-playlist-title' }, playlist.title),
          playlist.description ? h('span', { class: 'music-playlist-desc' }, playlist.description) : null,
          h('span', { class: 'music-playlist-meta' }, playlistMeta(playlist)),
        ),
      );
      bind(card, 'click', () => { void openPlaylist(playlist.id); });
      grid.append(h('li', { class: 'music-playlist-item' }, card));
    }
    return grid;
  }

  function renderHomeSection(kind, title, summary, content) {
    return h('section', {
      class: 'music-home-section',
      'data-music-home-section': kind,
      'aria-labelledby': 'music-home-' + kind,
    },
      h('div', { class: 'music-section-head' },
        h('h3', { class: 'music-section-title', id: 'music-home-' + kind }, title),
        summary ? h('span', { class: 'music-result-summary' }, summary) : null,
      ),
      content,
    );
  }

  function renderHomeWelcome() {
    const searchButton = h('button', {
      type: 'button',
      class: 'music-button music-home-search-action',
      'data-music-action': 'home-search',
    }, '搜索音乐');
    bind(searchButton, 'click', () => {
      activateTab('search');
      refs.searchInput?.focus?.();
    });
    return h('div', { class: 'music-home-welcome', 'data-music-home-welcome': '' },
      h('span', { class: 'music-home-welcome-glyph', 'aria-hidden': 'true' }, '♫'),
      h('div', { class: 'music-home-welcome-copy' },
        h('h3', {}, '欢迎来到 MyTV 音乐'),
        h('p', {}, '搜索喜欢的歌曲，播放并收藏后，这里会展示最近收听和我的收藏；共享歌单也会出现在首页。'),
      ),
      searchButton,
    );
  }

  function cancelRecommendationsRequest() {
    if (!recommendationsController) return;
    try { recommendationsController.abort(); } catch { /* ignore abort failures */ }
    recommendationsController = null;
  }

  function loadRecommendations(force = false) {
    if (recommendations.loading && recommendationsPending && !force) return recommendationsPending;
    if (recommendations.loaded && !force) return Promise.resolve();
    const seq = ++recommendationsSeq;
    if (recommendationsController) {
      try { recommendationsController.abort(); } catch { /* ignore abort failures */ }
      recommendationsController = null;
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    recommendationsController = controller;
    recommendations.loading = true;
    recommendations.error = '';
    if (state.tab === 'home') renderActivePanel();
    const pending = (async () => {
      let payload;
      try {
        payload = await api(
          '/api/music/recommendations?limit=' + RECOMMENDATIONS_LIMIT,
          controller ? { signal: controller.signal } : undefined,
        );
      } catch (error) {
        if (destroyed || seq !== recommendationsSeq) return;
        if (recommendationsController === controller) recommendationsController = null;
        recommendationsPending = null;
        recommendations.loading = false;
        recommendations.loaded = true;
        if (error && error.name === 'AbortError') {
          if (state.tab === 'home') renderActivePanel();
          return;
        }
        recommendations.error = musicErrorMessage(error, '音乐推荐加载失败，请稍后重试。');
        if (state.tab === 'home') renderActivePanel();
        return;
      }
      if (destroyed || seq !== recommendationsSeq) return;
      if (recommendationsController === controller) recommendationsController = null;
      recommendationsPending = null;
      const normalized = normalizeRecommendationsPayload(payload);
      recommendations.forYou = normalized.forYou;
      recommendations.discover = normalized.discover;
      recommendations.personalized = normalized.personalized;
      recommendations.loading = false;
      recommendations.loaded = true;
      recommendations.error = '';
      if (state.tab === 'home') renderActivePanel();
    })();
    recommendationsPending = pending;
    return pending;
  }

  function renderRecommendationsError() {
    const retry = h('button', {
      type: 'button',
      class: 'music-button music-recommendations-retry',
      'data-music-action': 'retry-recommendations',
    }, '重试');
    bind(retry, 'click', () => { void loadRecommendations(true); });
    return h('div', {
      class: 'music-recommendations-error',
      role: 'alert',
      'data-music-recommendations-error': '',
    },
      h('span', { class: 'music-recommendations-error-glyph', 'aria-hidden': 'true' }, '!'),
      h('span', { class: 'music-recommendations-error-copy' }, '推荐加载失败：' + (recommendations.error || '请稍后重试。')),
      retry,
    );
  }

  function renderHomePanel() {
    const nodes = [
      h('div', { class: 'music-home-intro' },
        h('div', { class: 'music-home-intro-copy' },
          h('span', { class: 'music-eyebrow' }, 'YOUR MUSIC'),
          h('h2', { id: 'music-home-title' }, '音乐首页'),
          h('p', {}, '继续收听、快速回到收藏，或从共享歌单发现下一首。'),
        ),
      ),
    ];
    let hasData = false;

    if (recommendations.personalized && recommendations.forYou.length) {
      hasData = true;
      const summary = recommendations.forYou.length + ' 首';
      nodes.push(renderHomeSection('for-you', '为你推荐', summary, renderTrackList(recommendations.forYou)));
    }

    if (recommendations.discover.length) {
      hasData = true;
      const summary = recommendations.discover.length + ' 首';
      nodes.push(renderHomeSection('discover', '曲库新发现', summary, renderTrackList(recommendations.discover)));
    }

    if (recommendations.error) {
      nodes.push(renderRecommendationsError());
    }

    if (currentMusic) {
      hasData = true;
      const summary = playbackStatus === 'playing'
        ? '正在播放'
        : playbackStatus === 'paused'
          ? '已暂停'
          : playbackStatus === 'buffering' || playbackStatus === 'reconnecting'
            ? '缓冲中'
            : '';
      nodes.push(renderHomeSection('continue', '继续播放', summary, renderTrackList([currentMusic])));
    }

    if (recents.length) {
      hasData = true;
      const shown = recents.slice(0, HOME_ITEM_LIMIT);
      const summary = recents.length > HOME_ITEM_LIMIT ? '最近 ' + shown.length + ' 首' : recents.length + ' 首';
      nodes.push(renderHomeSection('recent', '最近收听', summary, renderTrackList(shown)));
    }

    if (favorites.length) {
      hasData = true;
      const shown = favorites.slice(0, HOME_ITEM_LIMIT);
      const summary = favorites.length > HOME_ITEM_LIMIT ? '最近 ' + shown.length + ' 首' : favorites.length + ' 首';
      nodes.push(renderHomeSection('favorites', '我的收藏', summary, renderTrackList(shown)));
    }

    if (playlists.items.length) {
      hasData = true;
      const shown = playlists.items.slice(0, HOME_ITEM_LIMIT);
      const summary = playlists.items.length > HOME_ITEM_LIMIT ? '显示 ' + shown.length + ' 个' : playlists.items.length + ' 个歌单';
      nodes.push(renderHomeSection('playlists', '共享歌单', summary, renderPlaylistGrid(shown)));
    }

    if (!hasData) {
      if ((!playlists.loaded || playlists.loading) && !playlists.error) {
        nodes.push(renderLoadingBlock('正在加载音乐首页…'));
      } else {
        if (playlists.error) {
          nodes.push(renderErrorBlock(playlists.error, '共享歌单加载失败', '重试', 'retry-playlists', () => {
            void loadPlaylists(true);
          }));
        }
        nodes.push(renderHomeWelcome());
      }
    } else if (playlists.error) {
      nodes.push(renderErrorBlock(playlists.error, '共享歌单加载失败', '重试', 'retry-playlists', () => {
        void loadPlaylists(true);
      }));
    }

    return [h('div', { class: 'music-home', 'data-music-home': '' }, ...nodes)];
  }

  function renderPlaylistsPanel() {
    if (state.playlistId && (playlistDetail.id || playlistDetail.loading || playlistDetail.loaded || playlistDetail.error)) {
      return renderPlaylistDetail();
    }
    if (playlists.error) {
      return [renderErrorBlock(playlists.error, '共享歌单加载失败', '重试', 'retry-playlists', () => { void loadPlaylists(true); })];
    }
    if (playlists.loading || !playlists.loaded) {
      return [renderLoadingBlock('正在加载共享歌单…')];
    }
    if (!playlists.items.length) {
      return [renderEmptyBlock('暂无共享歌单', '共享歌单上线后会展示在这里，敬请期待。', '♫')];
    }
    return [
      h('div', { class: 'music-section-head' },
        h('h2', { class: 'music-section-title' }, '共享歌单'),
        h('span', { class: 'music-result-summary' }, playlists.items.length + ' 个歌单'),
      ),
      renderPlaylistGrid(playlists.items),
    ];
  }

  function renderPlaylistDetail() {
    const detail = playlistDetail.playlist;
    const backButton = h('button', {
      type: 'button',
      class: 'music-button music-back-button',
      'data-music-action': 'playlist-back',
    }, '← 返回歌单');
    bind(backButton, 'click', closePlaylist);
    const nodes = [h('div', { class: 'music-playlist-detail-head' }, backButton)];
    if (detail) {
      nodes.push(h('div', { class: 'music-playlist-banner' },
        detail.cover
          ? h('img', {
            class: 'music-playlist-banner-cover',
            src: detail.cover,
            alt: '',
            loading: 'lazy',
            decoding: 'async',
            referrerpolicy: 'no-referrer',
          })
          : h('span', { class: 'music-playlist-banner-cover music-art-placeholder', 'aria-hidden': 'true' }, '♫'),
        h('div', { class: 'music-playlist-banner-copy' },
          h('h2', { class: 'music-section-title' }, detail.title),
          detail.description ? h('p', { class: 'music-playlist-desc' }, detail.description) : null,
          h('span', { class: 'music-playlist-meta' }, playlistMeta(detail)),
        ),
      ));
    }
    if (playlistDetail.error) {
      nodes.push(renderErrorBlock(playlistDetail.error, '歌单加载失败', '重试', 'retry-playlist', () => {
        void openPlaylist(state.playlistId);
      }));
      return nodes;
    }
    if (playlistDetail.loading) {
      nodes.push(renderLoadingBlock(detail ? '正在加载歌单曲目…' : '正在加载歌单…'));
      return nodes;
    }
    if (!playlistDetail.tracks.length) {
      nodes.push(renderEmptyBlock('这个歌单还没有歌曲', '管理员添加曲目后会显示在这里。', '♫'));
      return nodes;
    }
    nodes.push(renderTrackList(playlistDetail.tracks));
    return nodes;
  }

  function renderLibraryPanel(kind) {
    const tracks = kind === 'favorites' ? favorites : recents;
    const heading = kind === 'favorites' ? '收藏' : '最近播放';
    if (!tracks.length) {
      return [kind === 'favorites'
        ? renderEmptyBlock('还没有收藏歌曲', canFavorite ? '点击歌曲右侧的 ☆ 即可收藏，并随账号同步。' : '登录并开启同步后可收藏歌曲。', '☆')
        : renderEmptyBlock('还没有最近播放', '播放过的歌曲会记录在这里，并随账号同步。', '◷')];
    }
    return [
      h('div', { class: 'music-section-head' },
        h('h2', { class: 'music-section-title' }, heading),
        h('span', { class: 'music-result-summary' }, tracks.length + ' 首'),
      ),
      renderTrackList(tracks),
    ];
  }

  function collectionsReady() {
    return Boolean(collections && collections.available !== false);
  }

  function collectionsCanAdd() {
    return Boolean(collectionsReady() && typeof collections.addTrack === 'function');
  }

  function normalizeCollectionSummaries(rows) {
    const source = Array.isArray(rows) ? rows : [];
    return source
      .filter(isObject)
      .map(row => {
        const count = finiteNumber(row.trackCount);
        const updated = finiteNumber(row.updatedAt);
        return {
          id: cleanText(row.id),
          name: cleanText(row.name).slice(0, 60),
          trackCount: count !== null && count >= 0 ? Math.floor(count) : 0,
          updatedAt: updated !== null && updated >= 0 ? Math.floor(updated) : 0,
        };
      })
      .filter(row => row.id && row.name)
      .sort((a, b) => {
        if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
        return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
      });
  }

  function readCollectionSummariesSync() {
    if (!collectionsReady() || typeof collections.list !== 'function') {
      collectionState.items = [];
      return;
    }
    try {
      collectionState.items = normalizeCollectionSummaries(collections.list());
    } catch {
      collectionState.items = [];
    }
  }

  function clearCollectionSelection() {
    collectionDetailSeq += 1;
    state.collectionId = '';
    collectionState.activeId = '';
    collectionState.detailLoading = false;
    collectionState.detailLoaded = false;
    collectionState.detail = null;
    collectionState.tracks = [];
    collectionState.detailError = '';
    collectionState.renamingId = '';
    collectionState.renameValue = '';
    collectionState.confirmDeleteId = '';
  }

  async function invokeCollectionMutation(fn) {
    if (typeof fn !== 'function') return false;
    collectionMutationDepth += 1;
    try {
      return await fn();
    } catch {
      return false;
    } finally {
      collectionMutationDepth -= 1;
    }
  }

  function collectionExists(id) {
    if (!collectionsReady() || typeof collections.get !== 'function') return true;
    try {
      const detail = collections.get(id);
      if (detail && typeof detail.then === 'function') return true;
      return Boolean(detail);
    } catch {
      return true;
    }
  }

  async function refreshCollectionsView() {
    readCollectionSummariesSync();
    if (collectionDialog.open) renderCollectionDialog();
    if (state.tab !== 'collections') return;
    if (collectionState.activeId) {
      if (!collectionExists(collectionState.activeId)) {
        clearCollectionSelection();
        renderActivePanel();
        return;
      }
      await openCollection(collectionState.activeId, { quiet: true });
      return;
    }
    renderActivePanel();
  }

  async function loadCollections({ showLoading = true } = {}) {
    collectionListSeq += 1;
    const seq = collectionListSeq;
    if (!collectionsReady() || typeof collections.list !== 'function') {
      collectionState.loading = false;
      collectionState.loaded = true;
      collectionState.items = [];
      collectionState.error = '';
      if (state.tab === 'collections') renderActivePanel();
      return;
    }
    if (showLoading) {
      collectionState.loading = true;
      collectionState.error = '';
      if (state.tab === 'collections') renderActivePanel();
    }
    try {
      let rows = collections.list();
      if (rows && typeof rows.then === 'function') rows = await rows;
      if (destroyed || seq !== collectionListSeq) return;
      collectionState.items = normalizeCollectionSummaries(rows);
      collectionState.loading = false;
      collectionState.loaded = true;
      collectionState.error = '';
    } catch (error) {
      if (destroyed || seq !== collectionListSeq) return;
      collectionState.loading = false;
      collectionState.loaded = true;
      collectionState.error = musicErrorMessage(error, '收藏夹加载失败，请稍后重试。');
    }
    if (state.tab === 'collections') renderActivePanel();
  }

  async function openCollection(id, { quiet = false } = {}) {
    const collectionId = cleanText(id).slice(0, 160);
    if (!collectionId || destroyed) return;
    if (state.tab !== 'collections') {
      state.tab = 'collections';
      updateTabs();
    }
    state.collectionId = collectionId;
    collectionState.activeId = collectionId;
    collectionState.confirmDeleteId = '';
    if (!quiet) {
      collectionState.detailLoading = true;
      collectionState.detailLoaded = false;
      collectionState.detailError = '';
      collectionState.tracks = [];
      collectionState.renamingId = '';
      if (!collectionState.detail || collectionState.detail.id !== collectionId) {
        collectionState.detail = null;
      }
      renderActivePanel();
    }
    collectionDetailSeq += 1;
    const seq = collectionDetailSeq;
    if (!collectionsReady() || typeof collections.get !== 'function') {
      collectionState.detailLoading = false;
      collectionState.detailLoaded = true;
      collectionState.detail = null;
      collectionState.tracks = [];
      collectionState.detailError = '收藏夹暂不可用。';
      renderActivePanel();
      return;
    }
    let rawDetail;
    try {
      rawDetail = collections.get(collectionId);
      if (rawDetail && typeof rawDetail.then === 'function') rawDetail = await rawDetail;
    } catch (error) {
      if (destroyed || seq !== collectionDetailSeq) return;
      collectionState.detailLoading = false;
      collectionState.detailLoaded = true;
      collectionState.detailError = musicErrorMessage(error, '收藏夹加载失败，请稍后重试。');
      renderActivePanel();
      return;
    }
    if (destroyed || seq !== collectionDetailSeq) return;
    if (!rawDetail) {
      collectionState.detailLoading = false;
      collectionState.detailLoaded = true;
      collectionState.detail = null;
      collectionState.tracks = [];
      collectionState.detailError = '收藏夹不存在或已被删除。';
      renderActivePanel();
      return;
    }
    const trackIds = Array.isArray(rawDetail.trackIds)
      ? rawDetail.trackIds.filter(trackId => typeof trackId === 'string')
      : [];
    collectionState.detail = {
      id: cleanText(rawDetail.id) || collectionId,
      name: cleanText(rawDetail.name).slice(0, 60) || '收藏夹',
      trackIds,
      updatedAt: finiteNumber(rawDetail.updatedAt) ?? 0,
    };
    let rawTracks = [];
    if (trackIds.length && typeof collections.resolveTracks === 'function') {
      try {
        const resolved = await collections.resolveTracks(trackIds);
        if (destroyed || seq !== collectionDetailSeq) return;
        rawTracks = Array.isArray(resolved) ? resolved : [];
      } catch (error) {
        if (destroyed || seq !== collectionDetailSeq) return;
        collectionState.tracks = [];
        collectionState.detailLoading = false;
        collectionState.detailLoaded = true;
        collectionState.detailError = musicErrorMessage(error, '收藏夹曲目加载失败，请稍后重试。');
        renderActivePanel();
        return;
      }
    }
    if (destroyed || seq !== collectionDetailSeq) return;
    collectionState.tracks = rawTracks.map(normalizeTrack).filter(Boolean);
    collectionState.detailLoading = false;
    collectionState.detailLoaded = true;
    collectionState.detailError = '';
    renderActivePanel();
  }

  function closeCollection() {
    clearCollectionSelection();
    readCollectionSummariesSync();
    renderActivePanel();
  }

  async function createCollection(rawName, { notify = true } = {}) {
    if (!collectionsReady() || typeof collections.create !== 'function') {
      showNotice('登录并开启同步后可使用个人收藏夹。');
      return null;
    }
    const name = normalizeCollectionName(rawName);
    if (!name) {
      showNotice('收藏夹名称需为 1–60 个字符，且不能包含控制字符。');
      return null;
    }
    const created = await invokeCollectionMutation(() => collections.create(name));
    if (!created || typeof created !== 'object' || !cleanText(created.id)) {
      showNotice('收藏夹创建失败，请稍后重试。');
      return null;
    }
    if (notify) showNotice('已创建收藏夹“' + (cleanText(created.name) || name) + '”');
    readCollectionSummariesSync();
    if (collectionDialog.open) renderCollectionDialog();
    if (state.tab === 'collections' && !collectionState.activeId) renderActivePanel();
    return created;
  }

  async function renameCollection(id, rawName) {
    if (!collectionsReady() || typeof collections.rename !== 'function') {
      showNotice('登录并开启同步后可使用个人收藏夹。');
      return false;
    }
    const name = normalizeCollectionName(rawName);
    if (!name) {
      showNotice('收藏夹名称需为 1–60 个字符，且不能包含控制字符。');
      return false;
    }
    const ok = await invokeCollectionMutation(() => collections.rename(id, name));
    if (!ok) {
      showNotice('重命名收藏夹失败，请稍后重试。');
      return false;
    }
    collectionState.renamingId = '';
    collectionState.renameValue = '';
    showNotice('已重命名收藏夹');
    await refreshCollectionsView();
    return true;
  }

  async function deleteCollection(id) {
    if (!collectionsReady() || typeof collections.remove !== 'function') {
      showNotice('登录并开启同步后可使用个人收藏夹。');
      return false;
    }
    const ok = await invokeCollectionMutation(() => collections.remove(id));
    if (!ok) {
      showNotice('删除收藏夹失败，请稍后重试。');
      return false;
    }
    collectionState.confirmDeleteId = '';
    const wasActive = collectionState.activeId === id;
    if (wasActive) clearCollectionSelection();
    showNotice('已删除收藏夹');
    if (wasActive) {
      readCollectionSummariesSync();
      renderActivePanel();
    } else {
      await refreshCollectionsView();
    }
    return true;
  }

  async function removeTrackFromCollection(trackId) {
    const collectionId = collectionState.activeId;
    if (!collectionId || !collectionsReady() || typeof collections.removeTrack !== 'function') {
      showNotice('登录并开启同步后可使用个人收藏夹。');
      return false;
    }
    const ok = await invokeCollectionMutation(() => collections.removeTrack(collectionId, trackId));
    if (!ok) {
      showNotice('移出收藏夹失败，请稍后重试。');
      return false;
    }
    showNotice('已移出收藏夹');
    await refreshCollectionsView();
    return true;
  }

  function setCollectionTriggerExpanded(trigger, expanded) {
    if (!trigger || typeof trigger.setAttribute !== 'function') return;
    trigger.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  }

  function openCollectionDialog(track, trigger) {
    if (!track || destroyed) return;
    if (!collectionsCanAdd() || !collectionsReady()) {
      showNotice('登录并开启同步后可使用个人收藏夹。');
      return;
    }
    if (collectionDialog.open && collectionDialog.trigger && collectionDialog.trigger !== trigger) {
      setCollectionTriggerExpanded(collectionDialog.trigger, false);
    }
    collectionDialog.open = true;
    collectionDialog.trackId = cleanText(track.id);
    collectionDialog.track = {
      id: cleanText(track.id),
      title: cleanText(track.title) || '未命名歌曲',
      artist: cleanText(track.artist),
    };
    collectionDialog.trigger = trigger || null;
    setCollectionTriggerExpanded(trigger, true);
    readCollectionSummariesSync();
    renderCollectionDialog({ focus: true });
  }

  function closeCollectionDialog({ restoreFocus = true } = {}) {
    if (!collectionDialog.open) return;
    collectionDialog.open = false;
    const trigger = collectionDialog.trigger;
    setCollectionTriggerExpanded(trigger, false);
    collectionDialog.trigger = null;
    collectionDialog.track = null;
    collectionDialog.trackId = '';
    if (refs.collectionDialog) {
      refs.collectionDialog.hidden = true;
      refs.collectionDialog.setAttribute('hidden', '');
      refs.collectionDialog.replaceChildren();
    }
    if (restoreFocus && trigger && typeof trigger.focus === 'function') trigger.focus();
  }

  function renderCollectionDialog({ focus = false } = {}) {
    if (!refs.collectionDialog) return;
    if (!collectionDialog.open || !collectionDialog.track) {
      refs.collectionDialog.hidden = true;
      refs.collectionDialog.setAttribute('hidden', '');
      refs.collectionDialog.replaceChildren();
      return;
    }
    const track = collectionDialog.track;
    let focusTarget = null;
    const choices = h('ul', { class: 'music-collection-choices', 'data-music-collection-choices': '' });
    for (const item of collectionState.items) {
      const choice = h('button', {
        type: 'button',
        class: 'music-collection-choice',
        'data-music-collection-choice': item.id,
        'aria-label': '加入收藏夹 ' + item.name,
      },
        h('span', { class: 'music-collection-choice-name' }, item.name),
        h('span', { class: 'music-collection-choice-count' }, item.trackCount + ' 首'),
      );
      bind(choice, 'click', () => { void chooseCollectionForTrack(item); });
      if (!focusTarget) focusTarget = choice;
      choices.append(h('li', { class: 'music-collection-choice-item' }, choice));
    }
    if (!collectionState.items.length) {
      choices.append(h('li', { class: 'music-collection-choice-empty' }, '还没有收藏夹，可在下方直接新建。'));
    }
    const nameInput = h('input', {
      type: 'text',
      class: 'music-collection-dialog-input',
      'data-music-collection-dialog-name': '',
      placeholder: '新收藏夹名称（1–60 字符）',
      'aria-label': '新收藏夹名称',
      maxlength: '60',
      autocomplete: 'off',
    });
    const createButton = h('button', {
      type: 'submit',
      class: 'music-button music-collection-dialog-submit',
      'data-music-collection-dialog-create': '',
    }, '新建并加入');
    const form = h('form', {
      class: 'music-collection-dialog-create',
      'data-music-collection-dialog-form': '',
    }, nameInput, createButton);
    bind(form, 'submit', event => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      void createCollectionAndAdd(track, nameInput.value);
    });
    if (!focusTarget) focusTarget = nameInput;
    const closeButton = h('button', {
      type: 'button',
      class: 'music-collection-dialog-close',
      'data-music-collection-dialog-close': '',
      'aria-label': '关闭收藏夹选择',
      title: '关闭',
    }, '×');
    bind(closeButton, 'click', () => closeCollectionDialog({ restoreFocus: true }));
    const dialog = h('div', {
      class: 'music-collection-dialog',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'music-collection-dialog-title',
      'data-music-collection-dialog-panel': '',
    },
      h('div', { class: 'music-collection-dialog-head' },
        h('div', { class: 'music-collection-dialog-heading' },
          h('span', { class: 'music-eyebrow' }, 'COLLECTIONS'),
          h('h2', { id: 'music-collection-dialog-title' }, '加入收藏夹'),
          h('p', { class: 'music-collection-dialog-track' },
            track.title + (track.artist ? ' · ' + track.artist : ''),
          ),
        ),
        closeButton,
      ),
      choices,
      form,
    );
    refs.collectionDialog.replaceChildren(dialog);
    refs.collectionDialog.hidden = false;
    refs.collectionDialog.removeAttribute('hidden');
    if (focus && focusTarget && typeof focusTarget.focus === 'function') focusTarget.focus();
  }

  async function chooseCollectionForTrack(item) {
    const track = collectionDialog.track;
    if (!track || !item) return;
    if (!collectionsReady() || typeof collections.addTrack !== 'function') {
      showNotice('登录并开启同步后可使用个人收藏夹。');
      return;
    }
    const ok = await invokeCollectionMutation(() => collections.addTrack(item.id, track.id));
    if (!ok) {
      showNotice('加入收藏夹失败，请稍后重试。');
      return;
    }
    closeCollectionDialog({ restoreFocus: true });
    showNotice('已加入收藏夹“' + item.name + '”');
    await refreshCollectionsView();
  }

  async function createCollectionAndAdd(track, rawName) {
    if (!track) return;
    const name = normalizeCollectionName(rawName);
    if (!name) {
      showNotice('收藏夹名称需为 1–60 个字符，且不能包含控制字符。');
      return;
    }
    if (!collectionsReady() || typeof collections.create !== 'function' || typeof collections.addTrack !== 'function') {
      showNotice('登录并开启同步后可使用个人收藏夹。');
      return;
    }
    const created = await createCollection(name, { notify: false });
    if (!created || !cleanText(created.id)) return;
    const ok = await invokeCollectionMutation(() => collections.addTrack(created.id, track.id));
    if (!ok) {
      showNotice('收藏夹已创建，但加入歌曲失败，请稍后重试。');
      await refreshCollectionsView();
      return;
    }
    closeCollectionDialog({ restoreFocus: true });
    showNotice('已加入收藏夹“' + (cleanText(created.name) || name) + '”');
    await refreshCollectionsView();
  }

  function collectionMetaLabel(item) {
    const bits = [item.trackCount + ' 首'];
    const date = formatDate(item.updatedAt);
    if (date) bits.push('更新于 ' + date);
    return bits.join(' · ');
  }

  function collectionRenameForm(id, currentName, className) {
    const input = h('input', {
      type: 'text',
      class: 'music-collection-rename-input',
      'data-music-collection-rename-input': id,
      'aria-label': '收藏夹名称',
      maxlength: '60',
      autocomplete: 'off',
      value: collectionState.renameValue || currentName,
    });
    bind(input, 'input', () => { collectionState.renameValue = input.value; });
    const save = h('button', {
      type: 'submit',
      class: 'music-button music-collection-rename-save',
      'data-music-collection-rename-save': id,
    }, '保存');
    const cancel = h('button', {
      type: 'button',
      class: 'music-button music-collection-rename-cancel',
      'data-music-collection-rename-cancel': id,
    }, '取消');
    bind(cancel, 'click', () => {
      collectionState.renamingId = '';
      collectionState.renameValue = '';
      renderActivePanel();
    });
    const form = h('form', {
      class: 'music-collection-rename-form' + (className ? ' ' + className : ''),
      'data-music-collection-rename-form': id,
    }, input, save, cancel);
    bind(form, 'submit', event => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      void renameCollection(id, input.value);
    });
    return form;
  }

  function collectionDeleteConfirm(id, name, className) {
    const confirm = h('button', {
      type: 'button',
      class: 'music-button music-collection-delete-confirm',
      'data-music-collection-delete-confirm': id,
    }, '确认删除');
    bind(confirm, 'click', () => { void deleteCollection(id); });
    const cancel = h('button', {
      type: 'button',
      class: 'music-button music-collection-delete-cancel',
      'data-music-collection-delete-cancel': id,
    }, '取消');
    bind(cancel, 'click', () => {
      collectionState.confirmDeleteId = '';
      renderActivePanel();
    });
    return h('div', { class: 'music-collection-confirm' + (className ? ' ' + className : '') },
      h('span', { class: 'music-collection-confirm-copy' }, '确定删除收藏夹“' + name + '”？'),
      confirm,
      cancel,
    );
  }

  function renderCollectionCard(item) {
    const card = h('li', { class: 'music-collection-card', 'data-music-collection-id': item.id });
    if (collectionState.renamingId === item.id) {
      card.append(collectionRenameForm(item.id, item.name, 'music-collection-card-rename'));
      return card;
    }
    if (collectionState.confirmDeleteId === item.id) {
      card.append(collectionDeleteConfirm(item.id, item.name, 'music-collection-card-confirm'));
      return card;
    }
    const open = h('button', {
      type: 'button',
      class: 'music-collection-open',
      'data-music-collection-open': item.id,
      'aria-label': '打开收藏夹 ' + item.name,
    },
      h('span', { class: 'music-collection-open-glyph', 'aria-hidden': 'true' }, '♫'),
      h('span', { class: 'music-collection-open-copy' },
        h('strong', { class: 'music-collection-title' }, item.name),
        h('span', { class: 'music-collection-meta' }, collectionMetaLabel(item)),
      ),
    );
    bind(open, 'click', () => { void openCollection(item.id); });
    const rename = h('button', {
      type: 'button',
      class: 'music-button music-collection-rename',
      'data-music-collection-rename': item.id,
    }, '重命名');
    bind(rename, 'click', () => {
      collectionState.renamingId = item.id;
      collectionState.renameValue = item.name;
      collectionState.confirmDeleteId = '';
      renderActivePanel();
    });
    const remove = h('button', {
      type: 'button',
      class: 'music-button music-collection-delete',
      'data-music-collection-delete': item.id,
    }, '删除');
    bind(remove, 'click', () => {
      collectionState.confirmDeleteId = item.id;
      collectionState.renamingId = '';
      renderActivePanel();
    });
    card.append(open, h('div', { class: 'music-collection-card-actions' }, rename, remove));
    return card;
  }

  function renderCollectionsPanel() {
    if (!collectionsReady() || typeof collections.list !== 'function') {
      return [renderEmptyBlock(
        '个人收藏夹不可用',
        '登录并开启同步后可创建多个收藏夹；收藏夹仅保存曲目标识并随账号同步。',
        '♫',
      )];
    }
    if (collectionState.activeId) return renderCollectionDetail();
    const nameInput = h('input', {
      type: 'text',
      class: 'music-collection-name-input',
      'data-music-collection-name-input': '',
      placeholder: '新收藏夹名称（1–60 字符）',
      'aria-label': '新收藏夹名称',
      maxlength: '60',
      autocomplete: 'off',
    });
    const createButton = h('button', {
      type: 'submit',
      class: 'music-button music-collection-create-button',
      'data-music-collection-create': '',
    }, '新建收藏夹');
    const form = h('form', {
      class: 'music-collection-create-form',
      'data-music-collection-create-form': '',
    }, nameInput, createButton);
    bind(form, 'submit', event => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      const raw = nameInput.value;
      void createCollection(raw).then(created => {
        if (created && !destroyed) nameInput.value = '';
      });
    });
    const nodes = [
      h('div', { class: 'music-collections-head' },
        h('div', { class: 'music-section-head' },
          h('h2', { class: 'music-section-title' }, '收藏夹'),
          h('span', { class: 'music-result-summary' }, collectionState.items.length + ' 个收藏夹'),
        ),
        form,
      ),
    ];
    if (collectionState.error) {
      nodes.push(renderErrorBlock(collectionState.error, '收藏夹加载失败', '重试', 'retry-collections', () => {
        void loadCollections();
      }));
      return nodes;
    }
    if (!collectionState.loaded || collectionState.loading) {
      nodes.push(renderLoadingBlock('正在加载收藏夹…'));
      return nodes;
    }
    if (!collectionState.items.length) {
      nodes.push(renderEmptyBlock('还没有收藏夹', '创建收藏夹后，可在任意曲目右侧点击“加入收藏夹”保存歌曲。', '♫'));
      return nodes;
    }
    const grid = h('ul', { class: 'music-collection-grid', 'data-music-collections-list': '' });
    for (const item of collectionState.items) grid.append(renderCollectionCard(item));
    nodes.push(grid);
    return nodes;
  }

  function renderCollectionDetail() {
    const detail = collectionState.detail;
    const back = h('button', {
      type: 'button',
      class: 'music-button music-back-button',
      'data-music-action': 'collection-back',
    }, '← 返回收藏夹');
    bind(back, 'click', closeCollection);
    const nodes = [h('div', { class: 'music-collection-detail-head' }, back)];
    if (detail) {
      const headerChildren = [];
      if (collectionState.renamingId === detail.id) {
        headerChildren.push(collectionRenameForm(detail.id, detail.name, 'music-collection-detail-rename'));
      } else {
        const playAll = h('button', {
          type: 'button',
          class: 'music-button music-collection-play-all',
          'data-music-action': 'play-collection',
          disabled: !collectionState.tracks.length,
        }, '播放全部');
        bind(playAll, 'click', () => {
          const tracks = collectionState.tracks;
          if (!tracks.length) return;
          playTrack(tracks[0], tracks);
        });
        const rename = h('button', {
          type: 'button',
          class: 'music-button',
          'data-music-collection-rename': detail.id,
        }, '重命名');
        bind(rename, 'click', () => {
          collectionState.renamingId = detail.id;
          collectionState.renameValue = detail.name;
          collectionState.confirmDeleteId = '';
          renderActivePanel();
        });
        const remove = h('button', {
          type: 'button',
          class: 'music-button music-collection-delete',
          'data-music-collection-delete': detail.id,
        }, '删除');
        bind(remove, 'click', () => {
          collectionState.confirmDeleteId = detail.id;
          collectionState.renamingId = '';
          renderActivePanel();
        });
        headerChildren.push(
          h('div', { class: 'music-collection-detail-copy' },
            h('h2', { class: 'music-section-title' }, detail.name),
            h('span', { class: 'music-result-summary' }, collectionState.tracks.length + ' 首'),
          ),
          h('div', { class: 'music-collection-detail-actions' }, playAll, rename, remove),
        );
      }
      nodes.push(h('section', {
        class: 'music-collection-detail',
        'data-music-collection-detail': detail.id,
      }, ...headerChildren));
      if (collectionState.confirmDeleteId === detail.id) {
        nodes.push(collectionDeleteConfirm(detail.id, detail.name, 'music-collection-detail-confirm'));
      }
    }
    if (collectionState.detailError) {
      nodes.push(renderErrorBlock(collectionState.detailError, '收藏夹加载失败', '重试', 'retry-collection', () => {
        void openCollection(collectionState.activeId);
      }));
      return nodes;
    }
    if (collectionState.detailLoading || !detail) {
      nodes.push(renderLoadingBlock('正在加载收藏夹…'));
      return nodes;
    }
    if (!collectionState.tracks.length) {
      nodes.push(renderEmptyBlock('这个收藏夹还没有歌曲', '在任意曲目右侧点击“加入收藏夹”即可添加。', '♫'));
      return nodes;
    }
    nodes.push(renderTrackList(collectionState.tracks, { collectionId: detail.id }));
    return nodes;
  }

  function renderActivePanel() {
    if (!refs.panel) return;
    trackRecords.clear();
    favoriteButtons.clear();
    let nodes;
    if (state.tab === 'home') nodes = renderHomePanel();
    else if (state.tab === 'playlists') nodes = renderPlaylistsPanel();
    else if (state.tab === 'favorites') nodes = renderLibraryPanel('favorites');
    else if (state.tab === 'collections') nodes = renderCollectionsPanel();
    else if (state.tab === 'recent') nodes = renderLibraryPanel('recent');
    else nodes = renderSearchPanel();
    refs.panel.replaceChildren(...nodes);
    updatePlayingVisual();
  }

  function updateTabs() {
    for (const [tab, button] of tabButtons) {
      const active = tab === state.tab;
      setClassFlag(button, 'is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
      button.setAttribute('tabindex', active ? '0' : '-1');
    }
    if (refs.panel) refs.panel.setAttribute('aria-labelledby', 'music-tab-' + state.tab);
  }

  function updateSearchClear() {
    if (!refs.searchClear) return;
    refs.searchClear.hidden = !cleanText(refs.searchInput && refs.searchInput.value);
  }

  function updateSearchTypeControls() {
    for (const [type, button] of (refs.searchTypeButtons || new Map())) {
      const active = type === state.searchType;
      setClassFlag(button, 'is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    if (refs.sortSelect) {
      const options = sortOptionsForSearchType(state.searchType);
      refs.sortSelect.replaceChildren(...options.map(option => h('option', { value: option.value }, option.label)));
      refs.sortSelect.value = state.sort;
      refs.sortSelect.setAttribute('aria-label', searchTypeLabel(state.searchType) + '结果排序');
    }
  }

  function clearSearchState() {
    searchSeq += 1;
    if (searchController) {
      try { searchController.abort(); } catch { /* ignore abort failures */ }
      searchController = null;
    }
    search.page = 1;
    search.items = [];
    search.total = null;
    search.hasMore = false;
    search.loading = false;
    search.loaded = false;
    search.error = '';
    search.moreError = '';
    search.emptyReason = '';
  }

  function setSearchType(type) {
    const next = SEARCH_TYPES.includes(type) ? type : 'music';
    if (state.searchType === next) return;
    if (refs.searchInput) state.query = cleanText(refs.searchInput.value).slice(0, 200);
    state.searchType = next;
    if (!isValidSortForSearchType(next, state.sort)) state.sort = defaultSortForSearchType(next);
    if (state.entityId || entityDetail.id) {
      state.entityId = '';
      state.entityType = '';
      clearEntityDetail();
    }
    clearSearchState();
    updateSearchTypeControls();
    renderActivePanel();
    if (cleanText(state.query)) void runSearch({ reset: true });
  }

  function onSearchTypeKeyDown(event, currentType) {
    const key = event && event.key;
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'Home' && key !== 'End') return;
    const index = SEARCH_TYPES.indexOf(currentType);
    if (index < 0) return;
    let nextIndex = index;
    if (key === 'ArrowLeft' || key === 'ArrowUp') nextIndex = (index - 1 + SEARCH_TYPES.length) % SEARCH_TYPES.length;
    else if (key === 'ArrowRight' || key === 'ArrowDown') nextIndex = (index + 1) % SEARCH_TYPES.length;
    else if (key === 'Home') nextIndex = 0;
    else if (key === 'End') nextIndex = SEARCH_TYPES.length - 1;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const nextType = SEARCH_TYPES[nextIndex];
    setSearchType(nextType);
    refs.searchTypeButtons?.get(nextType)?.focus?.();
  }

  async function runSearch({ reset = false, page = 0 } = {}) {
    const query = cleanText(state.query);
    const requestType = state.searchType;
    if (!query) {
      searchSeq += 1;
      if (searchController) {
        try { searchController.abort(); } catch { /* ignore abort failures */ }
        searchController = null;
      }
      search.items = [];
      search.total = null;
      search.hasMore = false;
      search.loaded = false;
      search.loading = false;
      search.error = '';
      search.moreError = '';
      search.emptyReason = '';
      search.page = 1;
      renderActivePanel();
      return;
    }
    const requestPage = reset ? 1 : (Number.isInteger(page) && page > 0 ? page : Math.max(1, search.page));
    const seq = ++searchSeq;
    if (searchController) {
      try { searchController.abort(); } catch { /* ignore aborts */ }
      searchController = null;
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    searchController = controller;
    if (reset) {
      search.items = [];
      search.total = null;
      search.hasMore = false;
      search.loaded = false;
      search.page = 1;
      search.moreError = '';
      search.emptyReason = '';
    }
    search.loading = true;
    search.error = '';
    search.moreError = '';
    renderActivePanel();
    const params = new URLSearchParams();
    params.set('q', query);
    params.set('type', requestType);
    params.set('page', String(requestPage));
    params.set('limit', String(SEARCH_LIMIT));
    if (state.platform) params.set('platform', state.platform);
    let payload;
    try {
      payload = await api('/api/music/search?' + params.toString(), controller ? { signal: controller.signal } : undefined);
    } catch (error) {
      if (destroyed || seq !== searchSeq || requestType !== state.searchType || query !== cleanText(state.query)) return;
      search.loading = false;
      if (searchController === controller) searchController = null;
      if (error && error.name === 'AbortError') return;
      const status = Number(error && error.status);
      const code = cleanText(error && error.code).toLowerCase();
      if (requestPage <= 1 && requestType !== 'music' && status === 404
          && (code === 'music_entity_not_supported' || code === 'music_entity_not_found')) {
        search.items = [];
        search.total = 0;
        search.hasMore = false;
        search.loaded = true;
        search.error = '';
        search.moreError = '';
        search.emptyReason = code === 'music_entity_not_supported' ? 'unsupported' : 'not_found';
        renderActivePanel();
        return;
      }
      const message = musicErrorMessage(error, requestPage > 1 ? '加载更多失败，请稍后重试。' : '搜索失败，请稍后重试。');
      if (requestPage > 1) {
        search.moreError = message;
      } else {
        search.error = message;
        search.loaded = true;
        search.emptyReason = '';
      }
      renderActivePanel();
      return;
    }
    if (destroyed || seq !== searchSeq || requestType !== state.searchType || query !== cleanText(state.query)) return;
    search.loading = false;
    if (searchController === controller) searchController = null;
    const rawItems = Array.isArray(payload && payload.items) ? payload.items : [];
    const items = requestType === 'music'
      ? rawItems.map(normalizeTrack).filter(Boolean)
      : rawItems.map(item => normalizeEntity(item, requestType)).filter(Boolean);
    const uniqueItems = [];
    const pageSeen = new Set();
    for (const item of items) {
      if (pageSeen.has(item.id)) continue;
      pageSeen.add(item.id);
      uniqueItems.push(item);
    }
    if (requestPage <= 1) {
      search.items = uniqueItems;
    } else {
      const seen = new Set(search.items.map(item => item.id));
      search.items = search.items.concat(uniqueItems.filter(item => !seen.has(item.id)));
    }
    search.page = requestPage;
    search.hasMore = payload?.hasMore === true;
    const total = finiteNumber(payload?.total);
    search.total = total !== null && total >= 0 ? total : null;
    search.loaded = true;
    search.error = '';
    search.moreError = '';
    search.emptyReason = search.items.length ? '' : 'empty';
    renderActivePanel();
  }

  function loadMoreSearch() {
    if (search.loading || !search.hasMore) return Promise.resolve();
    return runSearch({ page: search.page + 1 });
  }

  function findSearchEntity(id) {
    if (state.searchType === 'music') return null;
    const found = search.items.find(item => item && item.id === id);
    return isObject(found) ? found : null;
  }

  function cancelEntityRequest() {
    if (!entityController) return;
    try { entityController.abort(); } catch { /* ignore abort failures */ }
    entityController = null;
  }

  function clearEntityDetail() {
    entitySeq += 1;
    cancelEntityRequest();
    entityDetail.id = '';
    entityDetail.entity = null;
    entityDetail.tracks = [];
    entityDetail.page = 0;
    entityDetail.hasMore = false;
    entityDetail.loading = false;
    entityDetail.loadingMore = false;
    entityDetail.loaded = false;
    entityDetail.error = '';
    entityDetail.errorCode = '';
    entityDetail.moreError = '';
  }

  async function openEntity(id, options = {}) {
    const entityId = cleanText(id);
    if (!entityId || destroyed) return;
    if (collectionDialog.open) closeCollectionDialog({ restoreFocus: false });
    const optionsEntity = isObject(options.known) ? normalizeEntity(options.known, options.entityType) : null;
    const known = optionsEntity
      || (entityDetail.id === entityId ? entityDetail.entity : null)
      || findSearchEntity(entityId);
    state.tab = 'search';
    state.entityId = entityId;
    const nextType = normalizeEntityType(options.entityType)
      || normalizeEntityType(known && known.entityType)
      || normalizeEntityType(state.entityType);
    if (nextType) state.entityType = nextType;
    updateTabs();
    await loadEntityPage(1, { append: false, known });
  }

  async function loadEntityPage(pageNumber, { append = false, known = null } = {}) {
    if (destroyed || !state.entityId) return;
    const id = state.entityId;
    const requestPage = append ? Math.max(1, Math.floor(Number(pageNumber) || 1)) : 1;
    const seq = ++entitySeq;
    cancelEntityRequest();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    entityController = controller;
    if (append) {
      entityDetail.loadingMore = true;
      entityDetail.moreError = '';
    } else {
      const previousEntity = entityDetail.id === id ? entityDetail.entity : null;
      entityDetail.id = id;
      entityDetail.loading = true;
      entityDetail.loadingMore = false;
      entityDetail.loaded = false;
      entityDetail.error = '';
      entityDetail.errorCode = '';
      entityDetail.moreError = '';
      entityDetail.tracks = [];
      entityDetail.page = 0;
      entityDetail.hasMore = false;
      entityDetail.entity = isObject(known)
        ? normalizeEntity(known, state.entityType)
        : previousEntity;
    }
    renderActivePanel();
    let payload;
    try {
      payload = await api(
        '/api/music/entity/' + encodeURIComponent(id) + '?page=' + requestPage,
        controller ? { signal: controller.signal } : undefined,
      );
    } catch (error) {
      if (destroyed || seq !== entitySeq || state.entityId !== id) return;
      if (entityController === controller) entityController = null;
      if (error && error.name === 'AbortError') return;
      if (append) {
        entityDetail.loadingMore = false;
        entityDetail.moreError = musicErrorMessage(error, '加载更多失败，请稍后重试。');
        renderActivePanel();
        return;
      }
      entityDetail.loading = false;
      entityDetail.loaded = true;
      const status = Number(error && error.status);
      const code = cleanText(error && error.code).toLowerCase();
      entityDetail.errorCode = code;
      if (status === 404 && (code === 'music_entity_not_supported' || code === 'music_entity_not_found')) {
        entityDetail.error = '';
      } else {
        entityDetail.error = musicErrorMessage(error, '详情加载失败，请稍后重试。');
      }
      renderActivePanel();
      return;
    }
    if (destroyed || seq !== entitySeq || state.entityId !== id) return;
    if (entityController === controller) entityController = null;
    if (append) entityDetail.loadingMore = false;
    else entityDetail.loading = false;
    const normalizedEntity = normalizeEntity(payload && payload.entity, state.entityType || 'playlist');
    if (normalizedEntity) {
      entityDetail.entity = normalizedEntity;
      state.entityType = normalizedEntity.entityType;
    } else if (!entityDetail.entity && isObject(known)) {
      entityDetail.entity = normalizeEntity(known, state.entityType);
    }
    if (!entityDetail.entity && !append) {
      entityDetail.loaded = true;
      entityDetail.error = '未找到该音乐实体。';
      renderActivePanel();
      return;
    }
    const rawTracks = Array.isArray(payload && payload.tracks) ? payload.tracks : [];
    const tracks = rawTracks.map(normalizeTrack).filter(Boolean);
    const seen = new Set(append ? entityDetail.tracks.map(track => track.id) : []);
    const uniqueTracks = [];
    for (const track of tracks) {
      if (seen.has(track.id)) continue;
      seen.add(track.id);
      uniqueTracks.push(track);
    }
    entityDetail.tracks = append ? entityDetail.tracks.concat(uniqueTracks) : uniqueTracks;
    entityDetail.page = requestPage;
    entityDetail.hasMore = payload?.hasMore === true;
    entityDetail.loaded = true;
    entityDetail.error = '';
    entityDetail.errorCode = '';
    entityDetail.moreError = '';
    renderActivePanel();
  }

  function loadMoreEntity() {
    if (entityDetail.loading || entityDetail.loadingMore || !entityDetail.hasMore || !state.entityId) return Promise.resolve();
    return loadEntityPage(entityDetail.page + 1, { append: true });
  }

  function closeEntityDetail() {
    entitySeq += 1;
    cancelEntityRequest();
    state.entityId = '';
    state.entityType = '';
    clearEntityDetail();
    renderActivePanel();
    refs.searchInput?.focus?.();
  }

  function loadPlaylists(force = false) {
    if (playlists.loading && playlistsPending) return playlistsPending;
    if (playlists.loaded && !force) return Promise.resolve();
    const seq = ++playlistsSeq;
    playlists.loading = true;
    playlists.error = '';
    renderActivePanel();
    playlistsPending = (async () => {
      let payload;
      try {
        payload = await api('/api/music/playlists');
      } catch (error) {
        if (destroyed || seq !== playlistsSeq) return;
        playlists.loading = false;
        playlistsPending = null;
        playlists.loaded = true;
        if (error && error.name === 'AbortError') return;
        const status = Number(error && error.status);
        // 404 / 503 mean the shared-playlist backend or resolver is not ready
        // yet: degrade to the empty placeholder instead of blocking the page.
        if (status === 404 || status === 503 || isResolverUnavailable(error)) {
          playlists.items = [];
          playlists.error = '';
        } else {
          playlists.error = musicErrorMessage(error, '共享歌单加载失败，请稍后重试。');
        }
        renderActivePanel();
        return;
      }
      if (destroyed || seq !== playlistsSeq) return;
      playlists.loading = false;
      playlistsPending = null;
      playlists.loaded = true;
      const raw = Array.isArray(payload && payload.playlists) ? payload.playlists : [];
      playlists.items = raw.map(normalizePlaylist).filter(Boolean);
      playlists.error = '';
      renderActivePanel();
    })();
    return playlistsPending;
  }

  async function openPlaylist(id) {
    const playlistId = cleanText(id);
    if (!playlistId) return;
    if (state.tab !== 'playlists') {
      state.tab = 'playlists';
      updateTabs();
    }
    state.playlistId = playlistId;
    playlistDetail.id = playlistId;
    playlistDetail.loading = true;
    playlistDetail.loaded = false;
    playlistDetail.error = '';
    playlistDetail.tracks = [];
    const known = playlists.items.find(item => item.id === playlistId);
    playlistDetail.playlist = known || (playlistDetail.playlist && playlistDetail.playlist.id === playlistId ? playlistDetail.playlist : null);
    const seq = ++playlistSeq;
    renderActivePanel();
    let payload;
    try {
      payload = await api('/api/music/playlists/' + encodeURIComponent(playlistId));
    } catch (error) {
      if (destroyed || seq !== playlistSeq) return;
      playlistDetail.loading = false;
      playlistDetail.loaded = true;
      if (error && error.name === 'AbortError') return;
      playlistDetail.error = musicErrorMessage(error, '歌单加载失败，请稍后重试。');
      renderActivePanel();
      return;
    }
    if (destroyed || seq !== playlistSeq) return;
    playlistDetail.loading = false;
    const raw = isObject(payload && payload.playlist) ? payload.playlist : null;
    if (!raw) {
      playlistDetail.loaded = true;
      playlistDetail.error = '歌单不存在或已被删除。';
      renderActivePanel();
      return;
    }
    playlistDetail.playlist = normalizePlaylist(raw) || playlistDetail.playlist || {
      id: playlistId,
      title: '歌单',
      description: '',
      cover: '',
      trackCount: null,
      updatedAt: '',
    };
    playlistDetail.tracks = (Array.isArray(raw.tracks) ? raw.tracks : []).map(normalizeTrack).filter(Boolean);
    playlistDetail.loaded = true;
    playlistDetail.error = '';
    renderActivePanel();
  }

  function closePlaylist() {
    playlistSeq += 1;
    state.playlistId = '';
    playlistDetail.id = '';
    playlistDetail.loading = false;
    playlistDetail.loaded = false;
    playlistDetail.error = '';
    playlistDetail.playlist = null;
    playlistDetail.tracks = [];
    renderActivePanel();
  }

  function activateTab(tab) {
    const next = TABS.includes(tab) ? tab : 'home';
    if (state.tab === next) return;
    if (collectionDialog.open) closeCollectionDialog({ restoreFocus: false });
    state.tab = next;
    if (next !== 'playlists') state.playlistId = '';
    if (next !== 'collections' && (state.collectionId || collectionState.activeId)) {
      clearCollectionSelection();
    }
    updateTabs();
    if (next === 'home') {
      readLibrary();
      renderActivePanel();
      if (!playlists.loaded && !playlists.loading) void loadPlaylists();
      if (!recommendations.loaded && !recommendations.loading) void loadRecommendations();
      return;
    }
    if (next === 'playlists') {
      renderActivePanel();
      if (!playlists.loaded && !playlists.loading) void loadPlaylists();
      else if (state.playlistId && !playlistDetail.loaded && !playlistDetail.loading) void openPlaylist(state.playlistId);
      return;
    }
    if (next === 'collections') {
      if (!collectionState.loaded && !collectionState.loading) {
        void loadCollections();
        return;
      }
      if (collectionState.activeId && !collectionState.detailLoaded && !collectionState.detailLoading) {
        void openCollection(collectionState.activeId);
        return;
      }
      renderActivePanel();
      return;
    }
    if (next === 'favorites' || next === 'recent') {
      readLibrary();
      renderActivePanel();
      return;
    }
    renderActivePanel();
    if (state.entityId) {
      if (!entityDetail.loaded && !entityDetail.loading) void openEntity(state.entityId, { entityType: state.entityType });
      return;
    }
    if (cleanText(state.query) && !search.loaded && !search.loading) void runSearch({ reset: true });
  }

  function onSubmitSearch(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (collectionDialog.open) closeCollectionDialog({ restoreFocus: false });
    state.query = cleanText(refs.searchInput && refs.searchInput.value).slice(0, 200);
    const platform = cleanText(refs.platformSelect && refs.platformSelect.value);
    state.platform = PLATFORM_VALUES.has(platform) ? platform : '';
    const sort = cleanText(refs.sortSelect && refs.sortSelect.value);
    if (isValidSortForSearchType(state.searchType, sort)) state.sort = sort;
    state.tab = 'search';
    state.playlistId = '';
    if (state.entityId || entityDetail.id) {
      state.entityId = '';
      state.entityType = '';
      clearEntityDetail();
    }
    if (state.collectionId || collectionState.activeId) clearCollectionSelection();
    updateSearchClear();
    updateTabs();
    void runSearch({ reset: true });
  }

  function clearSearch() {
    state.query = '';
    if (refs.searchInput) refs.searchInput.value = '';
    if (state.entityId || entityDetail.id) {
      state.entityId = '';
      state.entityType = '';
      clearEntityDetail();
    }
    clearSearchState();
    updateSearchClear();
    renderActivePanel();
    refs.searchInput?.focus?.();
  }

  function onTabKeyDown(event) {
    const key = event && event.key;
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'Home' && key !== 'End') return;
    const index = TABS.indexOf(state.tab);
    if (index < 0) return;
    let next = index;
    if (key === 'ArrowLeft' || key === 'ArrowUp') next = (index - 1 + TABS.length) % TABS.length;
    else if (key === 'ArrowRight' || key === 'ArrowDown') next = (index + 1) % TABS.length;
    else if (key === 'Home') next = 0;
    else if (key === 'End') next = TABS.length - 1;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    activateTab(TABS[next]);
    tabButtons.get(TABS[next])?.focus?.();
  }

  function capture() {
    return {
      v: 1,
      tab: state.tab,
      query: state.query.slice(0, 200),
      platform: state.platform,
      searchType: state.searchType,
      sort: state.sort,
      entityId: state.tab === 'search' ? state.entityId : '',
      entityType: state.tab === 'search' ? state.entityType : '',
      playlistId: state.playlistId,
      collectionId: state.collectionId,
    };
  }

  async function restore(snapshot) {
    if (destroyed) return;
    const next = normalizeSnapshot(snapshot);
    if (!next) return;
    if (collectionDialog.open) closeCollectionDialog({ restoreFocus: false });
    state.tab = next.tab;
    state.query = next.query;
    state.platform = next.platform;
    state.searchType = next.searchType;
    state.sort = next.sort;
    state.entityId = next.entityId;
    state.entityType = next.entityType;
    state.playlistId = next.playlistId;
    state.collectionId = next.collectionId;
    if (state.tab !== 'search') {
      state.entityId = '';
      state.entityType = '';
      clearEntityDetail();
    } else if (!state.entityId) {
      clearEntityDetail();
    }
    if (state.tab !== 'collections') {
      if (collectionState.activeId || collectionState.detail) clearCollectionSelection();
      else state.collectionId = '';
    } else if (!state.collectionId) {
      collectionDetailSeq += 1;
      collectionState.activeId = '';
      collectionState.detail = null;
      collectionState.detailLoading = false;
      collectionState.detailLoaded = false;
      collectionState.detailError = '';
      collectionState.tracks = [];
      collectionState.renamingId = '';
      collectionState.confirmDeleteId = '';
    } else {
      collectionState.activeId = state.collectionId;
    }
    if (refs.searchInput) refs.searchInput.value = state.query;
    if (refs.platformSelect) refs.platformSelect.value = state.platform;
    updateSearchTypeControls();
    updateSearchClear();
    updateTabs();
    if (state.tab === 'home') {
      readLibrary();
      renderActivePanel();
      if (!recommendations.loaded && !recommendations.loading) void loadRecommendations();
      await loadPlaylists();
      return;
    }
    if (state.tab === 'playlists') {
      await loadPlaylists();
      if (destroyed) return;
      if (state.playlistId) {
        await openPlaylist(state.playlistId);
        return;
      }
      renderActivePanel();
      return;
    }
    if (state.tab === 'collections') {
      if (state.collectionId) {
        readCollectionSummariesSync();
        collectionState.loaded = true;
        collectionState.loading = false;
        collectionState.error = '';
        await openCollection(state.collectionId);
        return;
      }
      await loadCollections();
      return;
    }
    if (state.tab === 'search') {
      if (state.entityId) {
        if (!cleanText(state.query)) clearSearchState();
        const detailTask = openEntity(state.entityId, { entityType: state.entityType });
        const searchTask = cleanText(state.query) ? runSearch({ reset: true }) : Promise.resolve();
        await Promise.all([detailTask, searchTask]);
        return;
      }
      if (cleanText(state.query)) {
        await runSearch({ reset: true });
        return;
      }
      clearSearchState();
    }
    if (state.tab === 'favorites' || state.tab === 'recent') readLibrary();
    renderActivePanel();
  }

  function refresh() {
    if (state.tab === 'home') {
      readLibrary();
      renderActivePanel();
      const recommendationsTask = loadRecommendations(true);
      const playlistsTask = loadPlaylists(true);
      return Promise.all([recommendationsTask, playlistsTask]);
    }
    if (state.tab === 'playlists') {
      return state.playlistId ? openPlaylist(state.playlistId) : loadPlaylists(true);
    }
    if (state.tab === 'collections') {
      return collectionState.activeId
        ? openCollection(collectionState.activeId, { quiet: true })
        : loadCollections({ showLoading: false });
    }
    if (state.tab === 'search') {
      if (state.entityId) return openEntity(state.entityId, { entityType: state.entityType });
      return runSearch({ reset: true });
    }
    readLibrary();
    renderActivePanel();
    return Promise.resolve();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    searchSeq += 1;
    entitySeq += 1;
    playlistsSeq += 1;
    playlistSeq += 1;
    recommendationsSeq += 1;
    collectionListSeq += 1;
    collectionDetailSeq += 1;
    collectionMutationDepth = 0;
    collectionDialog.open = false;
    collectionDialog.trackId = '';
    collectionDialog.track = null;
    collectionDialog.trigger = null;
    lyricsState.seq += 1;
    if (searchController) {
      try { searchController.abort(); } catch { /* ignore aborts */ }
      searchController = null;
    }
    cancelEntityRequest();
    cancelLyricsRequest();
    cancelRecommendationsRequest();
    audioInfoState.seq += 1;
    cancelAudioInfoRequest();
    if (audioInfoState.trigger && typeof audioInfoState.trigger.setAttribute === 'function') {
      audioInfoState.trigger.setAttribute('aria-expanded', 'false');
    }
    clearAudioInfoState();
    if (refs.audioInfoDialog) {
      refs.audioInfoDialog.hidden = true;
      refs.audioInfoDialog.setAttribute('hidden', '');
    }
    if (refs.audioInfoBody) refs.audioInfoBody.replaceChildren();
    recommendationsPending = null;
    lyricsState.open = false;
    resetLyricsLines();
    lyricsCache.clear();
    playlistsPending = null;
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = 0;
    }
    try { unsubscribeSession?.(); } catch { /* ignore unsubscribe failures */ }
    unsubscribeSession = null;
    try { libraryUnsubscribe?.(); } catch { /* ignore library unsubscribe failures */ }
    libraryUnsubscribe = null;
    try { collectionUnsubscribe?.(); } catch { /* ignore collection unsubscribe failures */ }
    collectionUnsubscribe = null;
    for (const off of [...listenerOffs]) {
      try { off(); } catch { /* keep cleanup moving */ }
    }
    listenerOffs.clear();
    trackRecords.clear();
    favoriteButtons.clear();
    tabButtons.clear();
    root.replaceChildren();
  }

  // ---------------------------------------------------------------------------
  // Persistent shell
  // ---------------------------------------------------------------------------

  refs.searchInput = h('input', {
    type: 'search',
    class: 'music-search-input',
    placeholder: '搜索歌曲、歌手、专辑或歌单',
    'aria-label': '搜索音乐',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  refs.searchInput.value = state.query;
  refs.searchClear = h('button', {
    type: 'button',
    class: 'music-search-clear',
    'data-music-action': 'clear-search',
    'aria-label': '清除搜索',
    title: '清除搜索',
  }, '×');
  refs.platformSelect = h('select', {
    class: 'music-platform-select',
    'aria-label': '音乐平台',
  }, ...PLATFORM_OPTIONS.map(option => h('option', { value: option.value }, option.label)));
  refs.platformSelect.value = state.platform;
  refs.searchTypeButtons = new Map();
  refs.searchTypeNav = h('div', {
    class: 'music-search-types',
    role: 'group',
    'aria-label': '搜索类型',
    'data-music-search-types': '',
  });
  for (const type of SEARCH_TYPES) {
    const active = type === state.searchType;
    const button = h('button', {
      type: 'button',
      class: 'music-search-type' + (active ? ' is-active' : ''),
      'data-music-search-type': type,
      'aria-pressed': active ? 'true' : 'false',
      'aria-label': '搜索' + SEARCH_TYPE_LABELS[type],
    }, SEARCH_TYPE_LABELS[type]);
    bind(button, 'click', () => setSearchType(type));
    bind(button, 'keydown', event => onSearchTypeKeyDown(event, type));
    refs.searchTypeButtons.set(type, button);
    refs.searchTypeNav.append(button);
  }
  refs.sortSelect = h('select', {
    class: 'music-sort-select',
    'data-music-sort': '',
    'aria-label': searchTypeLabel(state.searchType) + '结果排序',
  });
  const sortField = h('label', { class: 'music-sort-field' },
    h('span', { class: 'music-sort-label' }, '排序'),
    refs.sortSelect,
  );
  refs.searchOptions = h('div', { class: 'music-search-options' },
    refs.searchTypeNav,
    sortField,
  );
  refs.searchSubmit = h('button', {
    type: 'submit',
    class: 'music-button music-search-submit',
  }, '搜索');
  refs.searchForm = h('form', {
    class: 'music-search',
    role: 'search',
    'aria-label': '音乐搜索',
  },
    h('label', { class: 'music-search-field' }, refs.searchInput, refs.searchClear),
    refs.platformSelect,
    refs.searchSubmit,
  );
  bind(refs.searchForm, 'submit', onSubmitSearch);
  bind(refs.searchInput, 'input', updateSearchClear);
  bind(refs.searchInput, 'keydown', event => {
    if (event && event.key === 'Escape' && !audioInfoState.open && !lyricsState.open && !collectionDialog.open && cleanText(refs.searchInput.value)) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      clearSearch();
    }
  });
  bind(refs.searchClear, 'click', clearSearch);
  bind(refs.platformSelect, 'change', () => {
    const platform = cleanText(refs.platformSelect.value);
    state.platform = PLATFORM_VALUES.has(platform) ? platform : '';
    if (state.tab === 'search' && cleanText(state.query)) void runSearch({ reset: true });
  });
  bind(refs.sortSelect, 'change', () => {
    const sort = cleanText(refs.sortSelect.value);
    if (!isValidSortForSearchType(state.searchType, sort)) return;
    state.sort = sort;
    if (state.tab === 'search') renderActivePanel();
  });

  refs.lyricsButton = h('button', {
    type: 'button',
    class: 'music-button music-lyrics-entry',
    'data-music-action': 'lyrics',
    'aria-controls': LYRIC_PANEL_ID,
    'aria-expanded': 'false',
    hidden: true,
  }, '歌词');
  bind(refs.lyricsButton, 'click', toggleLyrics);

  const tabNav = h('nav', { class: 'music-tabs', role: 'tablist', 'aria-label': '音乐栏目' });
  for (const tab of TABS) {
    const button = h('button', {
      type: 'button',
      class: 'music-tab',
      role: 'tab',
      id: 'music-tab-' + tab,
      'data-music-tab': tab,
      'aria-controls': 'music-panel',
      'aria-selected': tab === state.tab ? 'true' : 'false',
      'aria-current': tab === state.tab ? 'page' : null,
      tabindex: tab === state.tab ? '0' : '-1',
    }, TAB_LABELS[tab]);
    bind(button, 'click', () => activateTab(tab));
    tabButtons.set(tab, button);
    tabNav.append(button);
  }
  bind(tabNav, 'keydown', onTabKeyDown);

  refs.notice = h('p', {
    class: 'music-playback-notice',
    role: 'status',
    'aria-live': 'polite',
    'data-music-notice': '',
    hidden: true,
  });
  refs.panel = h('section', {
    class: 'music-panel',
    id: 'music-panel',
    role: 'tabpanel',
    'aria-labelledby': 'music-tab-' + state.tab,
  });

  const closeLyricsButton = h('button', {
    type: 'button',
    class: 'music-lyrics-close',
    'data-music-action': 'close-lyrics',
    'aria-label': '关闭歌词',
    title: '关闭歌词',
  }, '×');
  bind(closeLyricsButton, 'click', () => closeLyrics({ restoreFocus: true }));
  refs.lyricsSubtitle = h('p', { class: 'music-lyrics-track', 'data-music-lyrics-track': '' }, '');
  refs.lyricsBody = h('div', { class: 'music-lyrics-body', 'data-music-lyrics-body': '' });
  refs.lyricsPanel = h('aside', {
    class: 'music-lyrics-panel',
    id: LYRIC_PANEL_ID,
    'data-music-lyrics-panel': '',
    role: 'dialog',
    'aria-modal': 'false',
    'aria-labelledby': 'music-lyrics-title',
    hidden: true,
  },
    h('div', { class: 'music-lyrics-head' },
      h('div', { class: 'music-lyrics-heading' },
        h('span', { class: 'music-lyrics-eyebrow' }, 'LYRICS'),
        h('h2', { class: 'music-lyrics-title', id: 'music-lyrics-title' }, '歌词'),
        refs.lyricsSubtitle,
      ),
      closeLyricsButton,
    ),
    refs.lyricsBody,
  );

  refs.audioInfoClose = h('button', {
    type: 'button',
    class: 'music-audio-info-close',
    'data-music-action': 'close-audio-info',
    'aria-label': '关闭音频信息',
    title: '关闭音频信息',
  }, '×');
  bind(refs.audioInfoClose, 'click', () => closeAudioInfo({ restoreFocus: true }));
  refs.audioInfoBody = h('div', {
    class: 'music-audio-info-body',
    'data-music-audio-info-body': '',
  });
  refs.audioInfoPanel = h('section', {
    class: 'music-audio-info-panel',
    id: AUDIO_INFO_DIALOG_ID,
    'data-music-audio-info-panel': '',
    'data-music-audio-info-state': 'closed',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '曲目音频信息',
    'aria-labelledby': 'music-audio-info-title',
  },
    h('div', { class: 'music-audio-info-head' },
      h('div', { class: 'music-audio-info-heading' },
        h('span', { class: 'music-eyebrow' }, 'AUDIO INFO'),
        h('h2', { class: 'music-audio-info-title', id: 'music-audio-info-title' }, '音频信息'),
      ),
      refs.audioInfoClose,
    ),
    refs.audioInfoBody,
  );
  refs.audioInfoDialog = h('div', {
    class: 'music-audio-info-dialog-backdrop',
    'data-music-audio-info-dialog': '',
    hidden: true,
  }, refs.audioInfoPanel);
  bind(refs.audioInfoDialog, 'click', event => {
    if (audioInfoState.open && event && event.target === refs.audioInfoDialog) {
      closeAudioInfo({ restoreFocus: true });
    }
  });

  const hero = h('header', { class: 'music-hero' },
    h('div', { class: 'music-hero-copy' },
      h('span', { class: 'music-eyebrow' }, 'MYTV MUSIC'),
      h('h1', { id: 'music-title' }, '音乐'),
      h('p', {}, '搜索全站曲库、收藏喜欢的歌曲，或从共享歌单和最近收听继续播放。'),
    ),
    h('div', { class: 'music-hero-actions' }, refs.lyricsButton, refs.searchForm, refs.searchOptions),
  );
  refs.collectionDialog = h('div', {
    class: 'music-collection-dialog-backdrop',
    'data-music-collection-dialog': '',
    hidden: true,
  });
  bind(refs.collectionDialog, 'click', event => {
    if (collectionDialog.open && event && event.target === refs.collectionDialog) {
      closeCollectionDialog({ restoreFocus: true });
    }
  });

  const content = h('div', { class: 'music-content' }, refs.notice, refs.panel);
  const workspace = h('div', { class: 'music-workspace' }, tabNav, content);
  const view = h('div', { class: 'music-app' }, hero, workspace, refs.lyricsPanel, refs.audioInfoDialog, refs.collectionDialog);
  root.replaceChildren(view);
  const lyricsKeyTarget = typeof document !== 'undefined' && document && typeof document.addEventListener === 'function'
    ? document
    : view;
  bind(lyricsKeyTarget, 'keydown', onLyricsKeyDown);

  try {
    unsubscribeSession = session?.subscribe?.(nextState => readSessionState(nextState));
  } catch { /* the page remains usable without session updates */ }
  readSessionState();

  readLibrary();
  if (library && typeof library.subscribe === 'function') {
    try {
      libraryUnsubscribe = library.subscribe(() => {
        if (destroyed) return;
        readLibrary();
        updateFavoriteButtons();
        if (state.tab === 'home' || state.tab === 'favorites' || state.tab === 'recent') renderActivePanel();
      });
    } catch { /* library updates remain optional */ }
  }

  if (collections && typeof collections.subscribe === 'function') {
    try {
      collectionUnsubscribe = collections.subscribe(() => {
        if (destroyed || collectionMutationDepth > 0) return;
        readCollectionSummariesSync();
        if (collectionDialog.open) renderCollectionDialog();
        if (state.tab !== 'collections') return;
        if (collectionState.activeId) {
          if (!collectionExists(collectionState.activeId)) {
            clearCollectionSelection();
            renderActivePanel();
            return;
          }
          void openCollection(collectionState.activeId, { quiet: true });
          return;
        }
        renderActivePanel();
      });
    } catch { /* collection updates remain optional */ }
  }

  updateSearchTypeControls();
  updateSearchClear();
  updateLyricsEntry();
  updateTabs();
  renderActivePanel();
  mounted = true;

  if (state.tab === 'home') {
    if (!playlists.loaded && !playlists.loading) void loadPlaylists();
    if (!recommendations.loaded && !recommendations.loading) void loadRecommendations();
  } else if (initial && initial.tab === 'playlists') {
    void loadPlaylists().then(() => {
      if (destroyed || !state.playlistId) return;
      return openPlaylist(state.playlistId);
    });
  } else if (initial && initial.tab === 'collections') {
    if (state.collectionId) {
      collectionState.activeId = state.collectionId;
      readCollectionSummariesSync();
      void loadCollections({ showLoading: false }).then(() => {
        if (destroyed || !state.collectionId) return;
        return openCollection(state.collectionId);
      });
    } else {
      void loadCollections();
    }
  } else if (state.tab === 'search' && state.entityId) {
    void openEntity(state.entityId, { entityType: state.entityType });
    if (cleanText(state.query)) void runSearch({ reset: true });
  } else if (state.tab === 'search' && cleanText(state.query)) {
    void runSearch({ reset: true });
  }

  return { destroy, refresh, capture, restore };
}
