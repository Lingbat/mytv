// Music browser view (0.15.7.1): multi-type search, entity detail, audio-info,
// recommendations, playlists, favorites, collections and session-cached lyrics.
// Playback, leases, queues and account sync remain owned by the global
// AudioSession / AudioLibrary / AudioDock; this module only renders and calls
// them. No playback URL, token or account secret is ever written to storage.

import { activeLyricIndex, alignLyricLines, parseLrc } from './music-lyrics.js';
import { normalizeCollectionName } from './music-collections.js';
import { createSessionCatalogCache } from './catalog-cache.js';
import { createListPosition } from './navigation.js';
import { filterMusicItemsByCase, isSameMusicRecording, normalizeMusicPreferences } from './music-preferences.js';

const entryCapability = (searchSupported, entityDetailSupported, enabled, reason = '') =>
  Object.freeze({ searchSupported, entityDetailSupported, enabled, reason });
const fullEntryCapabilities = () => Object.freeze(Object.fromEntries(
  ['music', 'artist', 'album', 'playlist'].map(type => [type, entryCapability(true, true, true)]),
));
export const MUSIC_ENTRY_CAPABILITIES = Object.freeze({
  kw: fullEntryCapabilities(), kg: fullEntryCapabilities(), wy: fullEntryCapabilities(), qishui: fullEntryCapabilities(), qs: fullEntryCapabilities(),
  tx: Object.freeze({ ...fullEntryCapabilities(),
    artist: entryCapability(false, null, false, '歌手搜索暂不可用，详情能力尚未确认'),
    album: entryCapability(false, null, false, '专辑搜索暂不可用，详情能力尚未确认'),
  }),
  mg: Object.freeze({ ...fullEntryCapabilities(),
    artist: entryCapability(true, true, false, '歌手入口曲目历史播放失败，暂不可用'),
  }),
  maoerfm: Object.freeze({ ...fullEntryCapabilities(),
    artist: entryCapability(false, false, false, '旧版插件不支持歌手入口'),
    playlist: entryCapability(false, null, false, '歌单搜索暂不可用，详情能力尚未确认'),
  }),
});
export function supportsMusicEntry(platform, type, kind = 'search') {
  const entryType = cleanText(type).toLowerCase();
  if (!['music', 'artist', 'album', 'playlist'].includes(entryType)) return false;
  // Aggregated search, restored snapshots and legacy entities may not carry a
  // platform. Let the server be authoritative for those instead of blocking.
  const key = cleanText(platform).toLowerCase();
  if (!key) return true;
  const capability = MUSIC_ENTRY_CAPABILITIES[key]?.[entryType];
  return capability?.enabled === true && capability[kind === 'entity' ? 'entityDetailSupported' : 'searchSupported'] === true;
}
function musicEntryUnavailable(platform, type) {
  const prefix = platformLabel(platform);
  const reason = MUSIC_ENTRY_CAPABILITIES[cleanText(platform).toLowerCase()]?.[cleanText(type).toLowerCase()]?.reason
    || '当前入口能力尚未确认，暂不可用';
  return (prefix ? prefix + '：' : '') + reason;
}
export function filterMusicSearchItems(items, query, caseSensitive) {
  if (!caseSensitive || !cleanText(query)) return items;
  return filterMusicItemsByCase(items, query, true);
}

const musicCatalogCache = createSessionCatalogCache();

const TABS = Object.freeze(['home', 'discover', 'playlists', 'favorites', 'collections', 'recent', 'settings']);
const SNAPSHOT_TABS = Object.freeze(['home', 'discover', 'search', 'playlists', 'favorites', 'collections', 'recent', 'settings']);
const TAB_LABELS = Object.freeze({
  home: '首页',
  discover: '发现',
  search: '搜索',
  playlists: '歌单',
  favorites: '喜欢',
  collections: '收藏',
  recent: '最近',
  settings: '设置',
});
const MUSIC_SETTINGS_FIELDS = Object.freeze([
  ['defaultQuality', '默认音质', '新曲目默认使用的音质', [['low', '低音质'], ['standard', '标准音质'], ['high', '高音质'], ['super', '超高音质']]],
  ['missingQualityBehavior', '音质缺失时', '所选音质不可用时的处理方式', [['lower', '播放更低音质'], ['higher', '播放更高音质'], ['skip', '跳过']]],
  ['playbackFailureBehavior', '播放失败时', '重试结束后的处理方式', [['switchSource', '尝试更换音源'], ['otherQuality', '播放其他音质'], ['next', '跳到下一首'], ['pause', '暂停播放']]],
]);
const DISCOVER_DEFAULT_PLATFORM = 'tx';
const DISCOVER_PLATFORM_OPTIONS = Object.freeze([
  Object.freeze({ value: 'tx', label: 'QQ 音乐' }),
  Object.freeze({ value: 'kw', label: '酷我' }),
  Object.freeze({ value: 'wy', label: '网易云' }),
  Object.freeze({ value: 'kg', label: '酷狗' }),
  Object.freeze({ value: 'mg', label: '咪咕' }),
  Object.freeze({ value: 'qishui', label: '汽水音乐' }),
]);
const DISCOVER_PLATFORM_VALUES = new Set(DISCOVER_PLATFORM_OPTIONS.map(option => option.value));
const DISCOVER_SECTIONS = Object.freeze(['charts', 'recommends']);
const DISCOVER_SECTION_LABELS = Object.freeze({
  charts: '榜单',
  recommends: '推荐歌单',
});
const DISCOVERY_ENDPOINTS = Object.freeze({
  charts: '/api/music/charts',
  tags: '/api/music/recommend-tags',
  hot: '/api/music/hot-search',
});
const DISCOVERY_RETRY_DELAYS_MS = Object.freeze([1000, 2000, 4000]);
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
  Object.freeze({ value: 'maoerfm', label: '猫耳 FM（旧版）' }),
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
const LIKES_TYPES = Object.freeze(['music', 'artist', 'album', 'playlist']);
const LIKES_TYPE_LABELS = Object.freeze({
  music: '歌曲',
  artist: '歌手',
  album: '专辑',
  playlist: '歌单',
});
const COLLECTIONS_TYPES = Object.freeze(['folders', 'music', 'artist', 'album', 'playlist']);
const COLLECTIONS_TYPE_LABELS = Object.freeze({
  folders: '收藏夹',
  music: '歌曲',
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
  maoerfm: '猫耳 FM',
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
const LYRICS_CORRUPTED_COPY = '歌词内容异常，请点击“重试”重新获取。';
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
    artistEntity: isObject(raw.artistEntity) ? normalizeEntity(raw.artistEntity, 'artist') : null,
    albumEntity: isObject(raw.albumEntity) ? normalizeEntity(raw.albumEntity, 'album') : null,
  };
}

function musicDurationMs(track) {
  const ms = finiteNumber(track?.durationMs);
  if (ms !== null && ms > 0) return ms;
  const seconds = finiteNumber(track?.duration);
  return seconds !== null && seconds > 0 ? seconds * 1000 : null;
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
  const topLiked = [];
  for (const entry of Array.isArray(raw.topLiked) ? raw.topLiked : []) {
    if (topLiked.length >= HOME_ITEM_LIMIT) break;
    const track = normalizeTrack(entry);
    if (!track) continue;
    const likeCountValue = finiteNumber(entry && entry.likeCount);
    if (likeCountValue === null || likeCountValue <= 0) continue;
    const likeCount = Math.floor(likeCountValue);
    if (likeCount <= 0) continue;
    const rankValue = finiteNumber(entry && entry.rank);
    const rank = rankValue !== null && rankValue >= 1 ? Math.floor(rankValue) : topLiked.length + 1;
    topLiked.push({ ...track, likeCount, rank });
  }
  return {
    forYou: normalizeList(raw.forYou),
    discover: normalizeList(raw.discover),
    topLiked,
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

function normalizeStoredEntity(raw, fallbackType = 'playlist') {
  if (!isObject(raw)) return null;
  const source = isObject(raw.entity) ? raw.entity : raw;
  const id = cleanText(source.entityId ?? source.id);
  const entityType = normalizeEntityType(source.entityType ?? source.type)
    || normalizeEntityType(fallbackType)
    || 'playlist';
  if (!id) return null;
  return normalizeEntity({ ...source, id, entityType }, entityType);
}

function entityKey(entity) {
  const normalized = normalizeStoredEntity(entity);
  return normalized ? normalized.entityType + ':' + normalized.id : '';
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

function normalizeDiscoverPlatform(value, fallback = '') {
  const key = cleanText(value).toLowerCase();
  return DISCOVER_PLATFORM_VALUES.has(key) ? key : fallback;
}

function normalizeDiscoverSection(value) {
  const key = cleanText(value).toLowerCase();
  return DISCOVER_SECTIONS.includes(key) ? key : 'charts';
}

function normalizeSnapshot(value) {
  if (!isObject(value)) return null;
  const limitText = (input, max = 200) => (typeof input === 'string' ? input.slice(0, max) : '');
  const tab = SNAPSHOT_TABS.includes(value.tab) ? value.tab : 'home';
  const platform = typeof value.platform === 'string' && PLATFORM_VALUES.has(value.platform) ? value.platform : '';
  const rawSearchType = cleanText(value.searchType ?? value.type).toLowerCase();
  const searchType = SEARCH_TYPES.includes(rawSearchType) ? rawSearchType : 'music';
  const rawSort = cleanText(value.sort);
  const sort = isValidSortForSearchType(searchType, rawSort)
    ? rawSort
    : defaultSortForSearchType(searchType);
  const rawLikesType = cleanText(value.likesType).toLowerCase();
  const likesType = LIKES_TYPES.includes(rawLikesType) ? rawLikesType : 'music';
  const rawCollectionsType = cleanText(value.collectionsType).toLowerCase();
  const collectionsType = COLLECTIONS_TYPES.includes(rawCollectionsType) ? rawCollectionsType : 'folders';
  const restoresEntity = tab === 'search' || tab === 'discover';
  const entityId = restoresEntity ? limitText(value.entityId, 128) : '';
  const discoverSection = normalizeDiscoverSection(value.discoverSection);
  const discoverPlatform = normalizeDiscoverPlatform(value.discoverPlatform);
  const discoverTagId = limitText(value.discoverTagId, 128);
  const discoverTagTitle = limitText(value.discoverTagTitle, 128);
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
    collectionId: tab === 'collections' && collectionsType === 'folders' ? limitText(value.collectionId, 160) : '',
    likesType,
    collectionsType,
    discoverSection,
    discoverPlatform,
    chartId: discoverSection === 'charts' ? limitText(value.chartId, 128) : '',
    discoverTagId,
    discoverTagTitle,
    searchPage: Number.isSafeInteger(value.searchPage) && value.searchPage > 1 ? value.searchPage : 1,
    position: isObject(value.position) ? value.position : null,
  };
}

function normalizeChartMeta(raw, platformFallback = '', groupTitleFallback = '') {
  if (!isObject(raw)) return null;
  const id = cleanText(raw.id).slice(0, 128);
  const title = cleanText(raw.title ?? raw.name).slice(0, 256);
  if (!id || !title) return null;
  const count = finiteNumber(raw.trackCount);
  const platform = normalizeDiscoverPlatform(raw.platform)
    || normalizeDiscoverPlatform(platformFallback)
    || cleanText(raw.platform).toLowerCase();
  return {
    id,
    protocol: cleanText(raw.protocol).toLowerCase().slice(0, 32),
    platform,
    groupTitle: cleanText(raw.groupTitle ?? groupTitleFallback).slice(0, 256),
    title,
    description: entityDescription(raw.description ?? raw.desc),
    artwork: safeArtworkUrl(raw.artwork ?? raw.cover),
    trackCount: count !== null && count >= 0 ? Math.floor(count) : null,
  };
}

function findDiscoveryPlatformEntry(payload, platform) {
  const entries = isObject(payload) && Array.isArray(payload.platforms) ? payload.platforms : [];
  const exact = entries.find(entry => isObject(entry) && normalizeDiscoverPlatform(entry.platform) === platform);
  if (exact) return exact;
  return entries.find(entry => isObject(entry) && !cleanText(entry.platform)) || null;
}

function hasDiscoveryFailure(payload, platform) {
  const failures = isObject(payload) && Array.isArray(payload.failures) ? payload.failures : [];
  return failures.some(failure => isObject(failure) && normalizeDiscoverPlatform(failure.platform) === platform);
}

function normalizeChartsPayload(payload, platform) {
  const normalizedPlatform = normalizeDiscoverPlatform(platform, DISCOVER_DEFAULT_PLATFORM);
  const entry = findDiscoveryPlatformEntry(payload, normalizedPlatform);
  const groups = [];
  const rawGroups = entry && Array.isArray(entry.groups) ? entry.groups : [];
  for (const rawGroup of rawGroups) {
    if (!isObject(rawGroup)) continue;
    const groupTitle = cleanText(rawGroup.title ?? rawGroup.name).slice(0, 256);
    const rawCharts = Array.isArray(rawGroup.charts) ? rawGroup.charts : [];
    const charts = [];
    const seen = new Set();
    for (const rawChart of rawCharts) {
      const chart = normalizeChartMeta(rawChart, normalizedPlatform, groupTitle);
      if (!chart || seen.has(chart.id)) continue;
      seen.add(chart.id);
      charts.push(chart);
    }
    if (charts.length) groups.push({ title: groupTitle, charts });
  }
  return {
    platform: normalizedPlatform,
    groups,
    failed: hasDiscoveryFailure(payload, normalizedPlatform),
    stale: Boolean(isObject(payload) && payload.stale === true),
  };
}

function normalizeRecommendTagsPayload(payload, platform) {
  const normalizedPlatform = normalizeDiscoverPlatform(platform, DISCOVER_DEFAULT_PLATFORM);
  const entry = findDiscoveryPlatformEntry(payload, normalizedPlatform);
  const groups = [];
  const rawGroups = entry && Array.isArray(entry.groups) ? entry.groups : [];
  for (const rawGroup of rawGroups) {
    if (!isObject(rawGroup)) continue;
    const title = cleanText(rawGroup.title ?? rawGroup.name).slice(0, 256);
    const rawTags = Array.isArray(rawGroup.tags) ? rawGroup.tags : [];
    const tags = [];
    const seen = new Set();
    for (const rawTag of rawTags) {
      if (!isObject(rawTag)) continue;
      const tagTitle = cleanText(rawTag.title ?? rawTag.name).slice(0, 128);
      const id = cleanText(rawTag.id ?? rawTag.tagId).slice(0, 128) || tagTitle;
      if (!id || !tagTitle) continue;
      const key = id || tagTitle;
      if (seen.has(key)) continue;
      seen.add(key);
      tags.push({ id, title: tagTitle, pinned: rawTag.pinned === true });
    }
    if (tags.length) groups.push({ title, tags });
  }
  return {
    platform: normalizedPlatform,
    groups,
    failed: hasDiscoveryFailure(payload, normalizedPlatform),
    stale: Boolean(isObject(payload) && payload.stale === true),
  };
}

function normalizeHotSearchPayload(payload, platform) {
  const normalizedPlatform = normalizeDiscoverPlatform(platform, DISCOVER_DEFAULT_PLATFORM);
  const entry = findDiscoveryPlatformEntry(payload, normalizedPlatform);
  const words = [];
  const seen = new Set();
  const rawWords = entry && Array.isArray(entry.words) ? entry.words : [];
  for (const rawWord of rawWords) {
    const word = cleanText(rawWord).slice(0, 120);
    const key = word.toLowerCase();
    if (!word || seen.has(key)) continue;
    seen.add(key);
    words.push(word);
  }
  return {
    platform: normalizedPlatform,
    words,
    failed: hasDiscoveryFailure(payload, normalizedPlatform),
    stale: Boolean(isObject(payload) && payload.stale === true),
  };
}

function normalizeRecommendSheetsPayload(payload) {
  const rawItems = isObject(payload) && Array.isArray(payload.items) ? payload.items : [];
  const items = [];
  const seen = new Set();
  for (const raw of rawItems) {
    const entity = normalizeEntity(raw, 'playlist');
    if (!entity || seen.has(entity.id)) continue;
    seen.add(entity.id);
    items.push(entity);
  }
  return {
    items,
    hasMore: Boolean(isObject(payload) && payload.hasMore === true),
  };
}

function normalizeChartDetailPayload(payload, chartId) {
  const raw = isObject(payload) ? payload : {};
  const rawChart = normalizeChartMeta(raw.chart, '', '');
  const chart = rawChart && (!chartId || rawChart.id === chartId) ? rawChart : null;
  const rawTracks = Array.isArray(raw.tracks) ? raw.tracks : [];
  const tracks = [];
  const seen = new Set();
  for (const rawTrack of rawTracks) {
    const track = normalizeTrack(rawTrack);
    if (!track || seen.has(track.id)) continue;
    seen.add(track.id);
    tracks.push(track);
  }
  return {
    chart,
    tracks,
    hasMore: raw.hasMore === true,
    truncated: raw.truncated === true,
  };
}

const publicCatalogText = value => !/\b(?:https?|ftp|rtmp|magnet|data|blob):|(?:^|\s)\/\/\S|\/p\/media\//i.test(value);

function reusableMusicItem(item) {
  if (!item) return false;
  const picture = item.artwork || item.cover;
  if (picture) {
    try {
      const origin = globalThis.location?.origin || 'https://mytv.invalid';
      const url = new URL(picture, origin);
      if ((url.protocol !== 'https:' && url.origin !== origin) || url.username || url.password ||
          /[?#\\]/.test(picture) || !/\.(?:avif|gif|jpe?g|png|svg|webp)$/i.test(url.pathname)) return false;
      if (url.origin === origin && !/^\/(?:assets|icons)\//.test(url.pathname)) return false;
    } catch {
      return false;
    }
  }
  return !Object.entries(item).some(([key, value]) => key !== 'artwork' && key !== 'cover' &&
    typeof value === 'string' && !publicCatalogText(value));
}

function projectMusicList(items, normalize) {
  if (!Array.isArray(items)) return undefined;
  const data = items.map(normalize);
  return data.every(reusableMusicItem) ? data : undefined;
}

function projectMusicSearch(payload, type) {
  if (payload?.stale || payload?.failures?.length) return undefined;
  const items = projectMusicList(payload?.items, type === 'music' ? normalizeTrack : item => normalizeEntity(item, type));
  if (!items) return undefined;
  return { items, total: finiteNumber(payload.total), hasMore: payload.hasMore === true };
}

function projectMusicEntity(payload, type) {
  const entity = normalizeEntity(payload?.entity, type);
  const tracks = projectMusicList(payload?.tracks, normalizeTrack);
  if (!reusableMusicItem(entity) || !tracks) return undefined;
  return { entity, tracks, hasMore: payload.hasMore === true };
}

function projectMusicPlaylists(payload) {
  const playlists = projectMusicList(payload?.playlists, normalizePlaylist);
  if (playlists) return { playlists };
}

function projectMusicPlaylist(payload) {
  const playlist = normalizePlaylist(payload?.playlist);
  const tracks = projectMusicList(payload?.playlist?.tracks, normalizeTrack);
  if (!reusableMusicItem(playlist) || !tracks) return undefined;
  return { playlist: { ...playlist, tracks } };
}

function projectMusicDiscovery(payload, kind, platform) {
  if (!Array.isArray(payload?.platforms) || !findDiscoveryPlatformEntry(payload, platform) ||
      payload.stale || payload.failures?.length) return undefined;
  const normalized = kind === 'charts' ? normalizeChartsPayload(payload, platform) : normalizeRecommendTagsPayload(payload, platform);
  if (normalized.groups.some(group => !publicCatalogText(group.title) ||
    !(group.charts || group.tags).every(reusableMusicItem))) return undefined;
  return { platforms: [{ platform, groups: normalized.groups }] };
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

function isDiscoveryRefreshingError(error) {
  return Boolean(error) && cleanText(error.code).toLowerCase() === 'music_discovery_refreshing';
}

function withoutDiscoveryRefresh(url) {
  const raw = String(url || '');
  const question = raw.indexOf('?');
  if (question < 0) return raw;
  const query = raw.slice(question + 1)
    .split('&')
    .filter(part => part && part.split('=')[0] !== 'refresh');
  return raw.slice(0, question) + (query.length ? '?' + query.join('&') : '');
}

function discoveryAbortError() {
  const error = new Error('请求已取消');
  error.name = 'AbortError';
  return error;
}

function waitForDiscoveryRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(discoveryAbortError());
      return;
    }
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(discoveryAbortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, Math.max(0, Number(ms) || 0));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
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
  const listPosition = createListPosition(root, {
    anchorSelector: '[data-music-track], [data-music-entity], [data-music-playlist], [data-music-collection-open], [data-music-chart]',
    anchorKey: node => ['track', 'entity', 'playlist', 'collection-open', 'chart'].map(key =>
      node.getAttribute('data-music-' + key),
    ).join('|'),
    focusAttributes: [
      'data-music-search-focus', 'data-music-search-type', 'data-music-sort',
      'data-music-tab', 'data-music-track', 'data-music-entity',
      'data-music-playlist', 'data-music-collection-open', 'data-music-chart', 'data-music-queue-add',
    ],
  });
  const initialPosition = listPosition.prepare(initial?.position);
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
    likesType: initial?.likesType || 'music',
    collectionsType: initial?.collectionsType || 'folders',
    discoverSection: initial?.discoverSection || 'charts',
    discoverPlatform: initial?.discoverPlatform || '',
    chartId: initial?.chartId || '',
    discoverTagId: initial?.discoverTagId || '',
    discoverTagTitle: initial?.discoverTagTitle || '',
  };

  const library = options.library && typeof options.library === 'object' ? options.library : null;
  const canFavorite = Boolean(library && library.available !== false && typeof library.toggleFavorite === 'function');
  const collections = options.collections && typeof options.collections === 'object' ? options.collections : null;
  const entityLikes = options.entityLikes && typeof options.entityLikes === 'object' ? options.entityLikes : null;

  let destroyed = false;
  let mounted = false;
  let unsubscribeSession = null;
  let unsubscribePreferences = null;
  function caseSensitiveSearch() {
    try { return options.preferences?.get?.()?.caseSensitiveSearch === true; } catch { return false; }
  }
  let previousCaseSensitive = caseSensitiveSearch();
  const alternatives = { seq: 0, loading: false, loaded: false, error: '', items: [] };
  let libraryUnsubscribe = null;
  let entityLikesUnsubscribe = null;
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
    topLiked: [],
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
    entities: [],
    detailError: '',
    renamingId: '',
    renameValue: '',
    confirmDeleteId: '',
  };
  const collectionDialog = {
    open: false,
    kind: '',
    targetId: '',
    target: null,
    trigger: null,
  };
  const collectionAggregate = {
    loading: false,
    loaded: false,
    tracksLoaded: false,
    error: '',
    trackIds: [],
    tracks: [],
    entities: [],
    seq: 0,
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
    returnTab: '',
    returnCollectionId: '',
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
  const discoveryCache = {
    charts: new Map(),
    tags: new Map(),
    hot: new Map(),
  };
  const chartDetail = {
    id: '',
    loading: false,
    loaded: false,
    error: '',
    chart: null,
    tracks: [],
    hasMore: false,
    truncated: false,
    seq: 0,
    controller: null,
    pending: null,
  };
  const recommendSheets = {
    platform: '',
    tagId: '',
    tagTitle: '',
    page: 0,
    items: [],
    hasMore: false,
    loading: false,
    loadingMore: false,
    loaded: false,
    error: '',
    moreError: '',
    seq: 0,
    controller: null,
    pending: null,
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
  const entityLikeButtons = new Map();
  const subTabButtons = new Map();
  const tabButtons = new Map();
  const discoverPlatformButtons = new Map();
  const listenerOffs = new Set();
  let pendingSubTabFocus = null;
  let pendingDiscoverPlatformFocus = '';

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
        button.textContent = favorite ? '♥' : '♡';
        button.setAttribute('aria-pressed', favorite ? 'true' : 'false');
        button.setAttribute('aria-label', (favorite ? '取消喜欢 ' : '喜欢 ') + record.track.title);
        setClassFlag(button, 'is-active', favorite);
      }
    }
  }

  function entityLikesAvailable() {
    return Boolean(
      entityLikes
      && entityLikes.available !== false
      && typeof entityLikes.list === 'function'
      && typeof entityLikes.isLiked === 'function'
      && typeof entityLikes.toggleLike === 'function'
    );
  }

  function isEntityLiked(entity) {
    if (!entityLikesAvailable() || !entity) return false;
    try {
      return Boolean(entityLikes.isLiked(entity));
    } catch {
      return false;
    }
  }

  function updateEntityLikeButtons() {
    for (const records of entityLikeButtons.values()) {
      for (const record of records) {
        const button = record.button;
        const entity = record.entity;
        if (!button || !entity) continue;
        const liked = isEntityLiked(entity);
        button.textContent = liked ? '♥' : '♡';
        button.setAttribute('aria-pressed', liked ? 'true' : 'false');
        button.setAttribute('aria-label', (liked ? '取消喜欢 ' : '喜欢 ') + entity.title);
        setClassFlag(button, 'is-active', liked);
      }
    }
  }

  function toggleEntityLike(entity) {
    const normalized = normalizeStoredEntity(entity);
    if (!normalized || destroyed) return false;
    if (!entityLikesAvailable()) {
      showNotice('登录并开启同步后可以喜欢歌手、专辑和歌单。');
      return false;
    }
    const desired = !isEntityLiked(normalized);
    try {
      entityLikes.toggleLike(normalized, desired);
    } catch {
      showNotice('喜欢操作失败，请稍后重试。');
      return false;
    }
    const actual = isEntityLiked(normalized);
    updateEntityLikeButtons();
    if (state.tab === 'favorites' && state.likesType !== 'music' && !state.entityId) renderActivePanel();
    if (actual === desired) {
      showNotice(actual ? '已喜欢“' + normalized.title + '”' : '已取消喜欢“' + normalized.title + '”');
    } else {
      showNotice('喜欢操作失败，请稍后重试。');
    }
    return actual;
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
    if (force) lyricsCache.delete(trackId);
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
      const refreshQuery = force ? '?refresh=1' : '';
      payload = await api(
        '/api/music/lyric/' + encodeURIComponent(trackId) + refreshQuery,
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
    if (normalized.lyric.includes('\uFFFD') || normalized.tlyric.includes('\uFFFD')) {
      lyricsState.error = LYRICS_CORRUPTED_COPY;
      renderLyricsError(LYRICS_CORRUPTED_COPY);
      return;
    }
    lyricsCache.set(trackId, normalized);
    showLyricsPayload(normalized);
  }

  function notifyLyricsState(open) {
    const listener = options && options.onLyricsChange;
    if (typeof listener !== 'function') return;
    try { listener(Boolean(open)); } catch { /* the lyrics view stays usable without hooks */ }
  }

  function requestLyricsFocusReturn() {
    const listener = options && options.onLyricsFocusReturn;
    if (typeof listener !== 'function') return;
    try { listener(); } catch { /* focus restoration is best effort */ }
  }

  function openLyrics() {
    if (destroyed || !currentMusic) return false;
    if (lyricsState.open) {
      updateLyricsHeader();
      return true;
    }
    lyricsState.open = true;
    lyricsState.trackId = currentLyricsTrackId();
    if (refs.lyricsPanel) {
      refs.lyricsPanel.hidden = false;
      refs.lyricsPanel.removeAttribute('hidden');
    }
    updateLyricsHeader();
    notifyLyricsState(true);
    void loadLyricsForCurrent();
    return true;
  }

  function closeLyrics({ restoreFocus = true } = {}) {
    const wasOpen = lyricsState.open;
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
    if (wasOpen) notifyLyricsState(false);
    if (restoreFocus) requestLyricsFocusReturn();
    return false;
  }

  function toggleLyrics() {
    if (lyricsState.open) return closeLyrics({ restoreFocus: true });
    return openLyrics();
  }

  function isLyricsOpen() {
    return Boolean(lyricsState.open);
  }

  function onLyricsKeyDown(event) {
    if (event?.key === 'Tab' && audioInfoState.open && !collectionDialog.open) {
      cycleAudioInfoFocus(event);
      return;
    }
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

  function randomCandidateTracks() {
    const sources = [
      recommendations.personalized ? recommendations.forYou : [],
      recommendations.discover,
      recommendations.topLiked,
      favorites,
      recents,
      playlistDetail.loaded ? playlistDetail.tracks : [],
    ];
    const seen = new Set();
    const candidates = [];
    for (const source of sources) {
      if (!Array.isArray(source)) continue;
      for (const raw of source) {
        const track = normalizeTrack(raw);
        if (!track || seen.has(track.id)) continue;
        seen.add(track.id);
        candidates.push(track);
      }
    }
    return candidates;
  }

  function buildRandomPlaybackQueue() {
    const tracks = [];
    const items = [];
    const seen = new Set();
    for (const track of randomCandidateTracks()) {
      const item = buildMusicItem(track);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      tracks.push(track);
      items.push(item);
    }
    return { tracks, items };
  }

  function playRandom() {
    if (destroyed) return;
    clearNotice();
    const { tracks, items } = buildRandomPlaybackQueue();
    if (!items.length) {
      showNotice('暂无可播放的歌曲。');
      return;
    }
    const randomIndex = Math.min(items.length - 1, Math.max(0, Math.floor(Math.random() * items.length)));
    if (session && typeof session.setQueue === 'function') {
      invokeSession(session.setQueue(items, randomIndex, {
        autoplay: true,
        shuffle: true,
        repeat: 'all',
      }));
    } else if (session && typeof session.playItem === 'function') {
      invokeSession(session.playItem(items[randomIndex], { autoplay: true }));
    }
    if (tracks[randomIndex]) recordRecent(tracks[randomIndex]);
  }

  function toggleFavorite(track) {
    if (!canFavorite || destroyed || !track) return;
    try {
      const item = buildMusicItem(track);
      if (!item) return;
      const result = library.toggleFavorite(item);
      if (result && typeof result.catch === 'function') {
        result.catch(() => { if (!destroyed) showNotice('喜欢保存失败，请稍后重试。'); });
      }
      readLibrary();
      updateFavoriteButtons();
      if (state.tab === 'favorites' || state.tab === 'home') renderActivePanel();
    } catch {
      showNotice('喜欢保存失败，请稍后重试。');
    }
  }

  function cancelAudioInfoRequest() {
    if (!audioInfoState.controller) return;
    try { audioInfoState.controller.abort(); } catch { /* ignore abort failures */ }
    audioInfoState.controller = null;
  }

  function clearAudioInfoState() {
    alternatives.seq += 1;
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

  function cycleAudioInfoFocus(event) {
    const panel = refs.audioInfoPanel;
    if (!panel) return;
    const candidates = [];
    function visit(node, blocked = false) {
      if (!node || typeof node.getAttribute !== 'function') return;
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
      const hidden = blocked || node.hidden || node.hasAttribute('hidden') || node.hasAttribute('inert')
        || node.getAttribute('aria-hidden') === 'true' || style?.display === 'none' || style?.visibility === 'hidden';
      if (hidden) return;
      const tag = cleanText(node.tagName).toLowerCase();
      const disabled = node.disabled || node.matches?.(':disabled');
      const tabIndexAttr = node.getAttribute('tabindex');
      const tabIndex = tabIndexAttr === null ? 0 : Number(tabIndexAttr);
      const native = ['button', 'select', 'textarea', 'iframe', 'object', 'embed', 'summary'].includes(tag)
        || (tag === 'input' && node.getAttribute('type') !== 'hidden')
        || (['a', 'area'].includes(tag) && node.hasAttribute('href'))
        || (['audio', 'video'].includes(tag) && node.hasAttribute('controls'))
        || (node.hasAttribute('contenteditable') && node.getAttribute('contenteditable') !== 'false');
      if (!disabled && tabIndex >= 0 && (native || tabIndexAttr !== null)) candidates.push({ node, tabIndex });
      for (const child of Array.from(node.children || [])) visit(child, hidden);
    }
    for (const child of Array.from(panel.children || [])) visit(child);
    candidates.sort((a, b) => (a.tabIndex > 0 ? a.tabIndex : Infinity) - (b.tabIndex > 0 ? b.tabIndex : Infinity));
    const current = (typeof document !== 'undefined' && document.activeElement) || event.target;
    const index = candidates.findIndex(entry => entry.node === current);
    const next = candidates.length
      ? candidates[index < 0 ? (event.shiftKey ? candidates.length - 1 : 0)
        : (index + (event.shiftKey ? -1 : 1) + candidates.length) % candidates.length].node
      : panel;
    event.preventDefault?.();
    next.focus?.();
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
        h('span', { class: 'music-audio-info-meta' }, '歌手：', renderTrackEntityControl(track, 'artist', '未知歌手')),
        h('span', { class: 'music-audio-info-meta' }, '专辑：', renderTrackEntityControl(track, 'album', '未知专辑')),
        h('span', { class: 'music-audio-info-meta' }, '可用音质：' + (trackQualities(track).join(' / ') || '未知')),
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
    nodes.push(renderAlternativeSources());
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
    alternatives.seq += 1;
    Object.assign(alternatives, { loading: false, loaded: false, error: '', items: [] });
    audioInfoState.open = true;
    audioInfoState.track = {
      id: cleanText(track.id),
      title: cleanText(track.title) || '未命名歌曲',
      artist: cleanText(track.artist),
      album: cleanText(track.album),
      artwork: safeArtworkUrl(track.artwork),
      platform: cleanText(track.platform) || cleanText(track.sourceId).replace(/^music:/, ''),
      qualities: trackQualities(track),
      artistEntity: isObject(track.artistEntity) ? normalizeEntity(track.artistEntity, 'artist') : null,
      albumEntity: isObject(track.albumEntity) ? normalizeEntity(track.albumEntity, 'album') : null,
      trackId: cleanText(track.trackId ?? track.platformId ?? track.sourceItemId),
      durationMs: musicDurationMs(track),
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

  function enforceSearchCapability() {
    if (!supportsMusicEntry(state.platform, state.searchType)) {
      const reason = musicEntryUnavailable(state.platform, state.searchType);
      state.searchType = 'music';
      state.sort = 'relevance';
      state.entityId = '';
      state.entityType = '';
      clearEntityDetail();
      showNotice(reason + '，已切换到歌曲搜索');
    }
    updateSearchTypeControls();
  }

  function openSearchFor({ type = 'music', query = '', platform = '' } = {}) {
    if (destroyed) return Promise.resolve();
    closeAudioInfo({ restoreFocus: false });
    const normalizedPlatform = cleanText(platform).toLowerCase();
    const nextPlatform = PLATFORM_VALUES.has(normalizedPlatform) ? normalizedPlatform : '';
    const nextType = SEARCH_TYPES.includes(type) ? type : 'music';
    if (!supportsMusicEntry(nextPlatform, nextType)) {
      showNotice(musicEntryUnavailable(nextPlatform, nextType));
      return Promise.resolve();
    }
    state.tab = 'search';
    state.query = cleanText(query).slice(0, 200);
    state.platform = nextPlatform;
    state.searchType = nextType;
    state.sort = defaultSortForSearchType(state.searchType);
    state.entityId = '';
    state.entityType = '';
    state.playlistId = '';
    clearEntityDetail();
    clearCollectionSelection();
    refs.searchInput.value = state.query;
    refs.platformSelect.value = state.platform;
    enforceSearchCapability();
    updateSearchClear();
    updateTabs();
    void ensureHotSearch();
    return runSearch({ reset: true });
  }

  function openSongDetail(track, trigger) { openAudioInfo(track, trigger); }

  function renderTrackEntityControl(track, type, fallback = '') {
    const name = cleanText(track?.[type]);
    if (!name) return h('span', { class: 'music-entity-inline is-static' }, fallback || '');
    const supported = supportsMusicEntry(track.platform || state.platform, type);
    const button = h('button', {
      type: 'button', class: 'music-entity-inline',
      'data-music-track-entity': type,
      'aria-label': '检索' + SEARCH_TYPE_LABELS[type] + '：' + name,
      disabled: !supported,
      title: supported ? name : musicEntryUnavailable(track.platform || state.platform, type),
    }, name);
    if (supported) bind(button, 'click', () => {
      const known = track[type + 'Entity'];
      if (isObject(known) && known.id) {
        closeAudioInfo({ restoreFocus: false });
        void openEntity(known.id, { known, entityType: type });
      } else void openSearchFor({ type, query: name, platform: track.platform || state.platform });
    });
    return button;
  }

  function renderTrackMetaLine(track) {
    const parts = [renderTrackEntityControl(track, 'artist', '未知歌手')];
    if (cleanText(track?.album)) {
      parts.push(h('span', { class: 'music-track-meta-sep', 'aria-hidden': 'true' }, '·'));
      parts.push(renderTrackEntityControl(track, 'album', track.album));
    }
    return h('div', { class: 'music-track-meta' }, ...parts);
  }

  function renderAlternativeSources() {
    const track = audioInfoState.track;
    const button = h('button', {
      type: 'button', class: 'music-button', 'data-music-action': 'find-other-sources',
      disabled: alternatives.loading || !track?.title || !track?.artist,
    }, alternatives.loading ? '正在查找…' : '查找其他来源');
    bind(button, 'click', () => { void findAlternativeSources(); });
    const body = h('section', { class: 'music-other-sources', 'aria-label': '其他来源' }, button);
    body.append(h('p', { role: 'status', 'aria-live': 'polite' }, alternatives.loading ? '正在查找其他来源…'
      : alternatives.error || (alternatives.loaded && !alternatives.items.length ? '没有找到标题和歌手一致、且专辑或时长证据充分的其他来源。' : '')));
    for (const item of alternatives.items) {
      const play = h('button', { type: 'button', class: 'music-button', 'data-music-action': 'play-other-source',
        'aria-label': '播放此来源：' + platformLabel(item.platform) }, '播放此来源');
      bind(play, 'click', () => playTrack(item, alternatives.items));
      body.append(h('div', { class: 'music-other-source' },
        h('span', {}, platformLabel(item.platform) + ' · ' + (trackQualities(item).join(' / ') || '音质未知')), play));
    }
    return body;
  }

  async function findAlternativeSources() {
    const track = audioInfoState.track;
    if (!track?.title || !track?.artist || alternatives.loading) return;
    const seq = ++alternatives.seq;
    alternatives.loading = true;
    alternatives.error = '';
    renderAudioInfoDialog();
    try {
      const params = new URLSearchParams({ q: track.title + ' ' + track.artist, type: 'music' });
      const payload = await api('/api/music/search?' + params.toString());
      if (destroyed || seq !== alternatives.seq || !audioInfoState.open) return;
      const key = item => item.platform + ':' + (item.trackId || item.id);
      const seen = new Set([key(track)]);
      alternatives.items = (Array.isArray(payload?.items) ? payload.items : []).map(normalizeTrack).filter(item => {
        if (!item || !isSameMusicRecording(track, item) || seen.has(key(item))) return false;
        seen.add(key(item)); return true;
      }).slice(0, 6);
    } catch {
      if (destroyed || seq !== alternatives.seq || !audioInfoState.open) return;
      alternatives.error = '其他来源查找失败，请重试。';
    }
    if (destroyed || seq !== alternatives.seq || !audioInfoState.open) return;
    alternatives.loading = false;
    alternatives.loaded = true;
    renderAudioInfoDialog();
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
    const ranked = options && options.ranked === true;
    const collectionAddEnabled = collectionsCanAdd();
    for (const [index, track] of tracks.entries()) {
      const current = Boolean(playingId) && track.id === playingId;
      const active = current && (playbackStatus === 'playing' || playbackStatus === 'buffering' || playbackStatus === 'reconnecting');
      const favorite = isFavorite(track.id);
      const likeCountValue = ranked ? finiteNumber(track.likeCount) : null;
      const likeCount = likeCountValue !== null && likeCountValue > 0 ? Math.floor(likeCountValue) : 0;
      const rankValue = ranked ? finiteNumber(track.rank) : null;
      const rank = likeCount > 0
        ? (rankValue !== null && rankValue >= 1 ? Math.floor(rankValue) : index + 1)
        : 0;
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
          h('span', { class: 'music-track-title-row', 'data-music-title-row': '' },
            rank ? h('span', { class: 'music-track-rank', 'data-music-rank': String(rank) }, '第 ' + rank + ' 名') : null,
            h('span', { class: 'music-track-title' }, track.title),
            likeCount > 0
              ? h('span', { class: 'music-track-like-count', 'data-music-like-count': String(likeCount) }, likeCount + ' 人喜欢')
              : null,
            badge,
          ),
        ),
      );
      bind(playButton, 'click', () => playTrack(track, tracks));
      const favButton = h('button', {
        type: 'button',
        class: 'music-fav' + (favorite ? ' is-active' : ''),
        'data-music-favorite': track.id,
        'aria-pressed': favorite ? 'true' : 'false',
        'aria-label': (favorite ? '取消喜欢 ' : '喜欢 ') + track.title,
        title: canFavorite ? (favorite ? '取消喜欢' : '喜欢') : '登录并开启同步后可以喜欢',
      }, favorite ? '♥' : '♡');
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
        'aria-label': '查看歌曲详情与音频信息：' + track.title,
        title: '歌曲详情与音频信息',
      }, 'ⓘ');
      bind(audioInfoButton, 'click', () => openAudioInfo(track, audioInfoButton));

      const actionButtons = [];
      if (typeof session?.appendToQueue === 'function') {
        const queueButton = h('button', {
          type: 'button',
          class: 'music-queue-add',
          'data-music-queue-add': track.id,
          'aria-label': '加入播放队列：' + track.title,
          title: '加入播放队列',
        }, '≡+');
        bind(queueButton, 'click', () => {
          const item = buildMusicItem(track);
          if (!item) return;
          showNotice(session.appendToQueue(item) ? '已加入播放队列' : '已在播放队列中');
        });
        actionButtons.push(queueButton);
      }
      actionButtons.push(favButton, collectionButton, audioInfoButton);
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
      const sourceLabel = platformLabel(track.platform) || '未知源';
      const sourceColumn = h('span', {
        class: 'music-track-source',
        'data-music-source-column': '',
        title: sourceLabel,
      }, h('span', { class: 'music-platform-tag' }, sourceLabel));
      const durationColumn = h('span', {
        class: 'music-track-duration',
        'data-music-duration-column': '',
      }, formatMusicDuration(track.durationMs));
      const row = h('li', {
        class: 'music-track' + (current ? ' is-current' : '') + (active ? ' is-playing' : ''),
        'data-music-id': track.id,
      },
        playButton,
        renderTrackMetaLine(track),
        sourceColumn,
        durationColumn,
        h('div', { class: 'music-track-actions' }, ...actionButtons),
      );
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
    if (type === 'artist') return '未知歌手';
    if (type === 'playlist') return '未知创建者';
    return '未知歌手';
  }

  function entityCreatorDetailLabel(entity) {
    const type = normalizeEntityType(entity && entity.entityType);
    const creator = cleanText(entity && entity.artist);
    if (type === 'playlist') return creator ? '创建者：' + creator : '未知创建者';
    return creator ? '歌手：' + creator : '未知歌手';
  }

  function entityProtocolLabel(protocol) {
    const key = cleanText(protocol).toLowerCase();
    if (key === 'lx') return 'LX';
    if (key === 'musicfree') return 'MusicFree';
    return '';
  }

  function entitySourceLabel(entity) {
    const platform = platformLabel(entity && entity.platform);
    const protocol = entityProtocolLabel(entity && entity.protocol);
    const parts = [platform, protocol].filter(Boolean);
    return parts.length ? parts.join(' · ') : '未知来源';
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

  function createEntityLikeButton(entity, extraClass = '') {
    const key = entityKey(entity);
    const liked = isEntityLiked(entity);
    const available = entityLikesAvailable();
    const button = h('button', {
      type: 'button',
      class: 'music-entity-like' + (liked ? ' is-active' : '') + (extraClass ? ' ' + extraClass : ''),
      'data-music-entity-like': key,
      'data-music-entity-type': entity.entityType,
      'data-music-entity-id': entity.id,
      'aria-pressed': liked ? 'true' : 'false',
      'aria-label': (liked ? '取消喜欢 ' : '喜欢 ') + entity.title,
      title: available ? (liked ? '取消喜欢' : '喜欢') : '登录并开启同步后可以喜欢',
    }, liked ? '♥' : '♡');
    if (!available) button.disabled = true;
    bind(button, 'click', () => {
      if (!available) {
        showNotice('登录并开启同步后可以喜欢歌手、专辑和歌单。');
        return;
      }
      toggleEntityLike(entity);
    });
    registerRecord(entityLikeButtons, key, { button, entity });
    return button;
  }

  function createEntityCollectionButton(entity, extraClass = '') {
    const key = entityKey(entity);
    const enabled = collectionsCanAddEntity();
    const button = h('button', {
      type: 'button',
      class: 'music-entity-collection-add' + (extraClass ? ' ' + extraClass : ''),
      'data-music-entity-collection-add': key,
      'data-music-entity-type': entity.entityType,
      'data-music-entity-id': entity.id,
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
      'aria-label': '加入收藏夹：' + entity.title,
      title: enabled ? '加入收藏夹' : '登录并开启同步后可加入收藏夹',
    }, '＋');
    if (!enabled) button.disabled = true;
    bind(button, 'click', () => openCollectionDialog({ kind: 'entity', entity }, button));
    return button;
  }

  function renderEntityList(items, options = {}) {
    const collectionId = options && typeof options.collectionId === 'string' ? options.collectionId : '';
    const grid = h('ul', { class: 'music-entity-grid', 'data-music-entity-list': '' });
    for (const entity of items) {
      const normalized = normalizeStoredEntity(entity);
      if (!normalized) continue;
      const label = entityTypeLabel(normalized.entityType);
      const entrySupported = supportsMusicEntry(normalized.platform, normalized.entityType, 'entity');
      const count = entityTrackCountLabel(normalized);
      const main = h('button', {
        type: 'button',
        class: 'music-entity-main',
        'data-music-entity': normalized.id,
        'aria-disabled': entrySupported ? 'false' : 'true',
        title: entrySupported ? '查看详情' : musicEntryUnavailable(normalized.platform, normalized.entityType),
        'data-music-entity-type': normalized.entityType,
        'aria-label': '查看' + label + ' ' + normalized.title + '，' + count,
      },
        renderArtwork(normalized, 'music-entity-cover'),
        h('span', { class: 'music-entity-copy' },
          h('span', { class: 'music-entity-kicker' },
            h('span', { class: 'music-entity-kind' }, label),
            normalized.platform ? h('span', { class: 'music-platform-tag' }, platformLabel(normalized.platform)) : null,
          ),
          h('strong', { class: 'music-entity-title' }, normalized.title),
          h('span', { class: 'music-entity-artist' }, entityCreatorLabel(normalized)),
          normalized.description ? h('span', { class: 'music-entity-desc' }, normalized.description) : null,
          h('span', { class: 'music-entity-meta' },
            h('span', {}, count),
            h('span', { class: 'music-entity-enter' }, entrySupported ? '查看详情 →' : musicEntryUnavailable(normalized.platform, normalized.entityType)),
          ),
        ),
      );
      bind(main, 'click', () => {
        void openEntity(normalized.id, { known: normalized, entityType: normalized.entityType, originTab: state.tab });
      });
      const actions = [
        createEntityLikeButton(normalized),
        createEntityCollectionButton(normalized),
      ];
      if (collectionId) {
        const remove = h('button', {
          type: 'button',
          class: 'music-entity-remove',
          'data-music-entity-remove': entityKey(normalized),
          'data-music-entity-type': normalized.entityType,
          'data-music-entity-id': normalized.id,
          'aria-label': '移出收藏夹：' + normalized.title,
          title: '移出当前收藏夹',
        }, '−');
        bind(remove, 'click', () => { void removeEntityFromCollection(normalized); });
        actions.push(remove);
      }
      grid.append(h('li', { class: 'music-entity-item' },
        h('article', { class: 'music-entity-card', 'data-music-entity-card': entityKey(normalized) },
          main,
          h('div', { class: 'music-entity-actions' }, ...actions),
        ),
      ));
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
    const returnTab = entityDetail.returnTab || (state.tab === 'search' ? 'search' : state.tab);
    const backLabel = returnTab === 'favorites'
      ? '← 返回喜欢'
      : returnTab === 'collections'
        ? '← 返回收藏'
        : returnTab === 'discover'
          ? '← 返回发现'
          : '← 返回搜索';
    const back = h('button', {
      type: 'button',
      class: 'music-button music-back-button',
      'data-music-action': 'entity-back',
    }, backLabel);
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
            h('p', { class: 'music-entity-artist' }, entityCreatorDetailLabel(entity)),
            h('p', { class: 'music-entity-desc' }, entity.description || '暂无简介'),
            h('span', { class: 'music-entity-meta' },
              h('span', { class: 'music-entity-count' }, entityTrackCountLabel(entity, entityDetail.tracks)),
              h('span', { class: 'music-platform-tag', 'data-music-entity-source': '' }, entitySourceLabel(entity)),
            ),
          ),
          h('div', { class: 'music-entity-banner-actions' },
            playAll,
            createEntityLikeButton(entity),
            createEntityCollectionButton(entity),
          ),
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

  function renderSearchControls() {
    const query = cleanText(state.query);
    const clearButton = h('button', {
      type: 'button',
      class: 'music-button music-search-view-clear',
      'data-music-action': 'search-clear',
      disabled: !query && !state.entityId,
    }, '清除搜索');
    bind(clearButton, 'click', clearSearch);
    const homeButton = h('button', {
      type: 'button',
      class: 'music-button music-search-view-home',
      'data-music-action': 'search-home',
    }, '返回首页');
    bind(homeButton, 'click', () => activateTab('home'));
    const nodes = [
      h('div', { class: 'music-search-view-head', 'data-music-search-head': '' },
        h('div', { class: 'music-search-view-copy' },
          h('h2', { class: 'music-section-title' }, '搜索结果'),
          h('p', { class: 'music-search-view-query' }, query ? '关键词：' + query : '输入关键词后按回车开始搜索。'),
        ),
        h('div', { class: 'music-search-view-actions' }, clearButton, homeButton),
      ),
      refs.searchOptions,
    ];
    if (!state.entityId) nodes.push(renderHotSearchSection());
    return nodes;
  }

  function renderSearchPanel() {
    const controls = renderSearchControls();
    if (state.entityId) return [...controls, ...renderEntityDetail()];
    const visibleItems = filterMusicSearchItems(search.items, state.query, caseSensitiveSearch());
    const type = state.searchType;
    const label = searchTypeLabel(type);
    if (search.error) {
      return [...controls, renderErrorBlock(search.error, '搜索失败', '重试', 'retry-search', () => { void runSearch({ reset: true }); })];
    }
    if (search.loading && !search.items.length) {
      return [...controls, renderLoadingBlock(type === 'music' ? '正在搜索歌曲…' : '正在搜索' + label + '…')];
    }
    if (!search.loaded) {
      if (type === 'music') {
        return [...controls, renderEmptyBlock('搜索全站曲库', '输入歌名、歌手或专辑后按回车；点击歌曲即可交给全局播放条播放。', '♪')];
      }
      return [...controls, renderEmptyBlock(
        '搜索' + label,
        '输入关键词后按回车；点击结果卡片可查看详情和播放曲目。',
        type === 'artist' ? '♙' : (type === 'album' ? '◎' : '♫'),
      )];
    }
    if (!visibleItems.length && !search.hasMore) {
      if (search.emptyReason === 'unsupported') {
        return [...controls, renderSearchNotice(
          '当前平台暂不支持该类型',
          '当前平台暂未提供' + label + '搜索能力，可切换其他类型或其他平台后重试。',
          '∅',
        )];
      }
      if (search.emptyReason === 'not_found') {
        return [...controls, renderSearchNotice('没有找到相关' + label, '该结果可能已下架或不可用，换个关键词或平台再试。', '∅')];
      }
      return [...controls, renderSearchNotice('没有找到相关' + label, '换个关键词，或切换平台后再试。', '∅')];
    }
    const summary = [];
    const unit = type === 'music' ? '首' : '个';
    summary.push(search.total !== null ? `共 ${search.total} ${unit}` : `已加载 ${search.items.length} ${unit}`);
    if (caseSensitiveSearch()) summary.push('大小写匹配 ' + visibleItems.length + ' ' + unit);
    if (search.loading) summary.push('正在加载…');
    const sortedItems = sortSearchItems(visibleItems, type, state.sort);
    const nodes = [
      ...controls,
      h('div', { class: 'music-section-head' },
        h('div', { class: 'music-section-heading' },
          h('h2', { class: 'music-section-title' }, '搜索结果'),
          h('span', { class: 'music-search-type-tag' }, label),
        ),
        h('span', { class: 'music-result-summary' }, summary.join(' · ')),
      ),
      !visibleItems.length ? h('p', { role: 'status' }, '当前已加载结果没有大小写匹配项，可继续加载更多。')
        : type === 'music' ? renderTrackList(sortedItems) : renderEntityList(sortedItems),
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
    else bits.push('曲目数未知');
    if (playlist.updatedAt) bits.push('更新于 ' + playlist.updatedAt);
    else bits.push('更新时间未知');
    return bits.join(' · ');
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

  function renderHomeActions() {
    const candidates = randomCandidateTracks();
    const randomButton = h('button', {
      type: 'button',
      class: 'music-button music-home-random-action',
      'data-music-action': 'random-play',
      disabled: candidates.length === 0,
      title: candidates.length ? '从当前可用歌曲中随机播放' : '暂无可随机播放的歌曲',
      'aria-label': candidates.length ? '随机播放' : '随机播放（暂无可播放歌曲）',
    }, '随机播放');
    bind(randomButton, 'click', playRandom);
    const searchButton = h('button', {
      type: 'button',
      class: 'music-button music-home-search-action',
      'data-music-action': 'home-search',
    }, '搜索音乐');
    bind(searchButton, 'click', () => {
      activateTab('search');
      refs.searchInput?.focus?.();
    });
    return h('div', { class: 'music-home-actions' }, randomButton, searchButton);
  }

  function renderHomeWelcome({ emptyCatalog = false } = {}) {
    const copy = emptyCatalog
      ? h('p', { 'data-music-home-empty': 'catalog' },
        '曲库暂无歌曲或歌单：当前没有可播放的歌曲，也暂无共享歌单。可以搜索歌曲，或稍后刷新再试。')
      : h('p', {}, '还没有播放记录或喜欢。试试随机播放，或搜索喜欢的歌曲；有了记录后这里会展示最近收听、我的喜欢和个性化推荐。');
    return h('div', { class: 'music-home-welcome', 'data-music-home-welcome': '' },
      h('span', { class: 'music-home-welcome-glyph', 'aria-hidden': 'true' }, '♫'),
      h('div', { class: 'music-home-welcome-copy' },
        h('h3', {}, '欢迎来到 MyTV 音乐'),
        copy,
      ),
      renderHomeActions(),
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
      recommendations.topLiked = normalized.topLiked;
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

  function renderHomeDiscoveryEntry() {
    const button = h('button', {
      type: 'button',
      class: 'music-home-discovery-entry',
      'data-music-home-discover-entry': '',
      'data-music-action': 'home-discover',
      'aria-label': '发现平台榜单与推荐歌单',
    },
      h('span', { class: 'music-home-discovery-entry-copy' },
        h('strong', { class: 'music-home-discovery-entry-title' }, '发现平台榜单 / 推荐歌单'),
        h('span', { class: 'music-home-discovery-entry-desc' }, '浏览 QQ 音乐、酷我、网易云、酷狗、咪咕与汽水音乐的公开榜单和推荐歌单。'),
      ),
      h('span', { class: 'music-home-discovery-entry-arrow', 'aria-hidden': 'true' }, '→'),
    );
    bind(button, 'click', () => activateTab('discover'));
    return button;
  }

  function renderHomePanel() {
    const personalizedForYou = recommendations.personalized ? recommendations.forYou : [];
    const hasPersonalData = Boolean(
      currentMusic
      || recents.length
      || favorites.length
      || personalizedForYou.length,
    );
    const hasCatalogData = Boolean(
      personalizedForYou.length
      || recommendations.discover.length
      || recommendations.topLiked.length
      || playlists.items.length,
    );
    const hasData = hasPersonalData || hasCatalogData;
    const loadingHome = !hasData && (
      (!recommendations.loaded && !recommendations.error)
      || (!playlists.loaded && !playlists.error)
    );
    const catalogEmpty = !loadingHome
      && !recommendations.error
      && !playlists.error
      && recommendations.loaded
      && playlists.loaded
      && !hasCatalogData;
    const showWelcome = !hasPersonalData;
    const nodes = [
      h('div', { class: 'music-home-intro' },
        h('div', { class: 'music-home-intro-copy' },
          h('span', { class: 'music-eyebrow' }, 'YOUR MUSIC'),
          h('h2', { id: 'music-home-title' }, '音乐首页'),
          h('p', {}, '继续收听、快速回到喜欢，或从共享歌单发现下一首。'),
        ),
        showWelcome ? null : renderHomeActions(),
      ),
      renderHomeDiscoveryEntry(),
    ];

    if (showWelcome && !loadingHome) {
      nodes.push(renderHomeWelcome({ emptyCatalog: catalogEmpty }));
    }

    if (personalizedForYou.length) {
      const summary = personalizedForYou.length + ' 首';
      nodes.push(renderHomeSection('for-you', '为你推荐', summary, renderTrackList(personalizedForYou)));
    }

    if (recommendations.discover.length) {
      const summary = recommendations.discover.length + ' 首';
      nodes.push(renderHomeSection('discover', '新歌速递', summary, renderTrackList(recommendations.discover)));
    }

    if (recommendations.topLiked.length) {
      const summary = '按真实喜欢数排序 · ' + recommendations.topLiked.length + ' 首';
      nodes.push(renderHomeSection(
        'top-liked',
        '全站喜欢榜',
        summary,
        renderTrackList(recommendations.topLiked, { ranked: true }),
      ));
    }

    if (recommendations.error) {
      nodes.push(renderRecommendationsError());
    }

    if (currentMusic) {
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
      const shown = recents.slice(0, HOME_ITEM_LIMIT);
      const summary = recents.length > HOME_ITEM_LIMIT ? '最近 ' + shown.length + ' 首' : recents.length + ' 首';
      nodes.push(renderHomeSection('recent', '最近收听', summary, renderTrackList(shown)));
    }

    if (favorites.length) {
      const shown = favorites.slice(0, HOME_ITEM_LIMIT);
      const summary = favorites.length > HOME_ITEM_LIMIT ? '最近 ' + shown.length + ' 首' : favorites.length + ' 首';
      nodes.push(renderHomeSection('favorites', '我的喜欢', summary, renderTrackList(shown)));
    }

    if (playlists.items.length) {
      const shown = playlists.items.slice(0, HOME_ITEM_LIMIT);
      const summary = playlists.items.length > HOME_ITEM_LIMIT ? '显示 ' + shown.length + ' 个' : playlists.items.length + ' 个歌单';
      nodes.push(renderHomeSection('playlists', '共享歌单', summary, renderPlaylistGrid(shown)));
    }

    if (loadingHome) {
      nodes.push(renderLoadingBlock('正在加载音乐首页…'));
    }

    if (playlists.error) {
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
      return [renderEmptyBlock('暂无共享歌单', '管理员还没有创建共享歌单，可以先在“收藏”中创建自己的收藏夹；共享歌单创建后会展示在这里。', '♫')];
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
          h('span', { class: 'music-entity-type-badge' }, '共享歌单'),
          h('h2', { class: 'music-section-title' }, detail.title),
          h('p', { class: 'music-playlist-desc' }, detail.description || '暂无简介'),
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

  function renderSecondaryTabs(prefix, values, labels, active, onSelect, ariaLabel) {
    const nav = h('div', {
      class: 'music-subtabs',
      role: 'tablist',
      'aria-label': ariaLabel,
      'data-music-subtabs': prefix,
    });
    for (const value of values) {
      const selected = value === active;
      const button = h('button', {
        type: 'button',
        class: 'music-subtab' + (selected ? ' is-active' : ''),
        role: 'tab',
        id: 'music-' + prefix + '-tab-' + value,
        'data-music-subtab': prefix,
        'data-music-subtab-value': value,
        'aria-selected': selected ? 'true' : 'false',
        'aria-controls': 'music-' + prefix + '-panel',
        tabindex: selected ? '0' : '-1',
      }, labels[value] || value);
      bind(button, 'click', () => {
        if (!selected) onSelect(value);
      });
      subTabButtons.set(prefix + ':' + value, button);
      nav.append(button);
    }
    bind(nav, 'keydown', event => onSecondaryTabKeyDown(event, prefix, values, onSelect));
    return nav;
  }

  function onSecondaryTabKeyDown(event, prefix, values, onSelect) {
    const key = event && event.key;
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'Home' && key !== 'End') return;
    const target = event && event.target;
    const from = target && typeof target.getAttribute === 'function'
      ? target.getAttribute('data-music-subtab-value')
      : '';
    let index = values.indexOf(from);
    if (index < 0) index = 0;
    let nextIndex = index;
    if (key === 'ArrowLeft' || key === 'ArrowUp') nextIndex = (index - 1 + values.length) % values.length;
    else if (key === 'ArrowRight' || key === 'ArrowDown') nextIndex = (index + 1) % values.length;
    else if (key === 'Home') nextIndex = 0;
    else if (key === 'End') nextIndex = values.length - 1;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    pendingSubTabFocus = { prefix, value: values[nextIndex] };
    onSelect(values[nextIndex]);
  }

  function renderSubPanel(prefix, active, ...children) {
    return h('div', {
      class: 'music-subpanel',
      id: 'music-' + prefix + '-panel',
      role: 'tabpanel',
      'aria-labelledby': 'music-' + prefix + '-tab-' + active,
      'data-music-subpanel': prefix,
    }, ...children);
  }

  function selectLikesType(type) {
    if (!LIKES_TYPES.includes(type)) return;
    state.likesType = type;
    renderActivePanel();
  }

  function likedEntities(type) {
    if (!entityLikesAvailable()) return [];
    try {
      const rows = entityLikes.list(type);
      if (!Array.isArray(rows)) return [];
      return rows.map(row => normalizeStoredEntity(row, type)).filter(Boolean);
    } catch {
      return [];
    }
  }

  function renderFavoritesPanel() {
    const tabs = renderSecondaryTabs(
      'likes',
      LIKES_TYPES,
      LIKES_TYPE_LABELS,
      state.likesType,
      selectLikesType,
      '喜欢类型',
    );
    const type = state.likesType;
    const children = [];
    if (type === 'music') {
      if (!favorites.length) {
        children.push(renderEmptyBlock(
          '还没有喜欢的歌曲',
          canFavorite ? '点击歌曲右侧的 ♡ 即可喜欢，并随账号同步。' : '登录并开启同步后可以喜欢歌曲。',
          '♡',
        ));
      } else {
        children.push(
          h('div', { class: 'music-section-head' },
            h('h2', { class: 'music-section-title' }, '喜欢的歌曲'),
            h('span', { class: 'music-result-summary' }, favorites.length + ' 首'),
          ),
          renderTrackList(favorites),
        );
      }
    } else {
      const label = entityTypeLabel(type);
      const items = likedEntities(type);
      if (!items.length) {
        children.push(renderEmptyBlock(
          '还没有喜欢的' + label,
          entityLikesAvailable()
            ? '点击' + label + '卡片上的 ♡ 即可喜欢，并随账号同步。'
            : '登录并开启同步后可以喜欢' + label + '。',
          '♡',
        ));
      } else {
        children.push(
          h('div', { class: 'music-section-head' },
            h('h2', { class: 'music-section-title' }, '喜欢的' + label),
            h('span', { class: 'music-result-summary' }, items.length + ' 个'),
          ),
          renderEntityList(items),
        );
      }
    }
    return [tabs, renderSubPanel('likes', type, ...children)];
  }

  function renderLibraryPanel(kind) {
    if (kind === 'favorites') return renderFavoritesPanel();
    const tracks = recents;
    if (!tracks.length) {
      return [renderEmptyBlock('还没有最近播放', '播放过的歌曲会记录在这里，并随账号同步。', '◷')];
    }
    return [
      h('div', { class: 'music-section-head' },
        h('h2', { class: 'music-section-title' }, '最近播放'),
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

  function collectionsCanAddEntity() {
    return Boolean(collectionsReady() && typeof collections.addEntity === 'function');
  }

  function normalizeCollectionSummaries(rows) {
    const source = Array.isArray(rows) ? rows : [];
    return source
      .filter(isObject)
      .map(row => {
        const count = finiteNumber(row.trackCount);
        const entityCountValue = finiteNumber(row.entityCount);
        const itemCountValue = finiteNumber(row.itemCount);
        const trackCount = count !== null && count >= 0 ? Math.floor(count) : 0;
        const entityCount = entityCountValue !== null && entityCountValue >= 0 ? Math.floor(entityCountValue) : 0;
        const itemCount = itemCountValue !== null && itemCountValue >= 0
          ? Math.floor(itemCountValue)
          : trackCount + entityCount;
        const updated = finiteNumber(row.updatedAt);
        return {
          id: cleanText(row.id),
          name: cleanText(row.name).slice(0, 60),
          trackCount,
          entityCount,
          itemCount,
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
    collectionState.entities = [];
    collectionState.detailError = '';
    collectionState.renamingId = '';
    collectionState.renameValue = '';
    collectionState.confirmDeleteId = '';
  }

  function invalidateCollectionAggregate() {
    collectionAggregate.seq += 1;
    collectionAggregate.loading = false;
    collectionAggregate.loaded = false;
    collectionAggregate.tracksLoaded = false;
    collectionAggregate.error = '';
    collectionAggregate.trackIds = [];
    collectionAggregate.tracks = [];
    collectionAggregate.entities = [];
  }

  async function loadCollectionAggregate({ showLoading = true } = {}) {
    const seq = ++collectionAggregate.seq;
    const wantTracks = state.collectionsType === 'music';
    if (!collectionsReady() || typeof collections.aggregate !== 'function') {
      collectionAggregate.loading = false;
      collectionAggregate.loaded = true;
      collectionAggregate.tracksLoaded = true;
      collectionAggregate.error = '';
      collectionAggregate.trackIds = [];
      collectionAggregate.tracks = [];
      collectionAggregate.entities = [];
      if (state.tab === 'collections' && state.collectionsType !== 'folders') renderActivePanel();
      return;
    }
    collectionAggregate.loading = true;
    collectionAggregate.error = '';
    if (showLoading && state.tab === 'collections' && state.collectionsType !== 'folders') renderActivePanel();
    let raw;
    try {
      raw = collections.aggregate();
      if (raw && typeof raw.then === 'function') raw = await raw;
    } catch (error) {
      if (destroyed || seq !== collectionAggregate.seq) return;
      collectionAggregate.loading = false;
      collectionAggregate.loaded = true;
      collectionAggregate.tracksLoaded = false;
      collectionAggregate.error = musicErrorMessage(error, '收藏内容加载失败，请稍后重试。');
      if (state.tab === 'collections' && state.collectionsType !== 'folders') renderActivePanel();
      return;
    }
    if (destroyed || seq !== collectionAggregate.seq) return;
    const trackIds = Array.isArray(raw && raw.trackIds)
      ? raw.trackIds.filter(trackId => typeof trackId === 'string')
      : [];
    const rawEntities = Array.isArray(raw && raw.entities) ? raw.entities : [];
    const seenEntities = new Set();
    const entities = [];
    for (const item of rawEntities) {
      const entity = normalizeStoredEntity(item);
      if (!entity) continue;
      const key = entityKey(entity);
      if (!key || seenEntities.has(key)) continue;
      seenEntities.add(key);
      entities.push(entity);
    }
    let tracks = [];
    if (wantTracks && trackIds.length && typeof collections.resolveTracks === 'function') {
      try {
        const resolved = await collections.resolveTracks(trackIds);
        if (destroyed || seq !== collectionAggregate.seq) return;
        tracks = (Array.isArray(resolved) ? resolved : []).map(normalizeTrack).filter(Boolean);
      } catch (error) {
        if (destroyed || seq !== collectionAggregate.seq) return;
        collectionAggregate.trackIds = trackIds;
        collectionAggregate.entities = entities;
        collectionAggregate.tracks = [];
        collectionAggregate.tracksLoaded = false;
        collectionAggregate.loading = false;
        collectionAggregate.loaded = true;
        collectionAggregate.error = musicErrorMessage(error, '收藏歌曲加载失败，请稍后重试。');
        if (state.tab === 'collections' && state.collectionsType !== 'folders') renderActivePanel();
        return;
      }
    }
    if (destroyed || seq !== collectionAggregate.seq) return;
    collectionAggregate.trackIds = trackIds;
    collectionAggregate.entities = entities;
    collectionAggregate.tracks = wantTracks ? tracks : [];
    collectionAggregate.tracksLoaded = wantTracks;
    collectionAggregate.loading = false;
    collectionAggregate.loaded = true;
    collectionAggregate.error = '';
    if (state.tab === 'collections' && state.collectionsType !== 'folders') renderActivePanel();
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
    invalidateCollectionAggregate();
    if (collectionDialog.open) renderCollectionDialog();
    if (state.tab !== 'collections') return;
    if (state.collectionsType !== 'folders') {
      await loadCollectionAggregate();
      return;
    }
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
    if (state.tab !== 'collections' || state.collectionsType !== 'folders') {
      state.tab = 'collections';
      state.collectionsType = 'folders';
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
      collectionState.entities = [];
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
      collectionState.entities = [];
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
      collectionState.entities = [];
      collectionState.detailError = '收藏夹不存在或已被删除。';
      renderActivePanel();
      return;
    }
    const trackIds = Array.isArray(rawDetail.trackIds)
      ? rawDetail.trackIds.filter(trackId => typeof trackId === 'string')
      : [];
    const entities = (Array.isArray(rawDetail.entities) ? rawDetail.entities : [])
      .map(item => normalizeStoredEntity(item))
      .filter(Boolean);
    collectionState.detail = {
      id: cleanText(rawDetail.id) || collectionId,
      name: cleanText(rawDetail.name).slice(0, 60) || '收藏夹',
      trackIds,
      entities,
      updatedAt: finiteNumber(rawDetail.updatedAt) ?? 0,
    };
    collectionState.entities = entities;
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
    invalidateCollectionAggregate();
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
    invalidateCollectionAggregate();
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
    invalidateCollectionAggregate();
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
    invalidateCollectionAggregate();
    showNotice('已移出收藏夹');
    await refreshCollectionsView();
    return true;
  }

  async function removeEntityFromCollection(entity) {
    const collectionId = collectionState.activeId;
    const normalized = normalizeStoredEntity(entity);
    if (!collectionId || !normalized || !collectionsReady() || typeof collections.removeEntity !== 'function') {
      showNotice('登录并开启同步后可使用个人收藏夹。');
      return false;
    }
    const ok = await invokeCollectionMutation(() => collections.removeEntity(collectionId, normalized.entityType, normalized.id));
    if (!ok) {
      showNotice('移出收藏夹失败，请稍后重试。');
      return false;
    }
    invalidateCollectionAggregate();
    showNotice('已移出收藏夹');
    await refreshCollectionsView();
    return true;
  }

  function setCollectionTriggerExpanded(trigger, expanded) {
    if (!trigger || typeof trigger.setAttribute !== 'function') return;
    trigger.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  }

  function normalizeCollectionDialogTarget(value) {
    if (!isObject(value)) return null;
    const raw = isObject(value.entity) ? value.entity : (isObject(value.track) ? value.track : value);
    const explicitKind = cleanText(value.kind).toLowerCase();
    const isEntity = explicitKind === 'entity'
      || Boolean(normalizeEntityType(raw.entityType ?? raw.type))
      || Object.prototype.hasOwnProperty.call(raw, 'entityId');
    if (isEntity) {
      const entity = normalizeStoredEntity(raw);
      if (!entity) return null;
      return {
        kind: 'entity',
        key: entityKey(entity),
        title: entity.title,
        artist: entity.artist,
        entity,
      };
    }
    const track = normalizeTrack(raw);
    if (!track) return null;
    return {
      kind: 'track',
      key: track.id,
      title: track.title,
      artist: track.artist,
      track,
    };
  }

  function openCollectionDialog(targetValue, trigger) {
    if (!targetValue || destroyed) return;
    const target = normalizeCollectionDialogTarget(targetValue);
    if (!target) return;
    const canAdd = target.kind === 'entity' ? collectionsCanAddEntity() : collectionsCanAdd();
    if (!canAdd || !collectionsReady()) {
      showNotice('登录并开启同步后可使用个人收藏夹。');
      return;
    }
    if (collectionDialog.open && collectionDialog.trigger && collectionDialog.trigger !== trigger) {
      setCollectionTriggerExpanded(collectionDialog.trigger, false);
    }
    collectionDialog.open = true;
    collectionDialog.kind = target.kind;
    collectionDialog.targetId = target.key;
    collectionDialog.target = target;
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
    collectionDialog.kind = '';
    collectionDialog.targetId = '';
    collectionDialog.target = null;
    if (refs.collectionDialog) {
      refs.collectionDialog.hidden = true;
      refs.collectionDialog.setAttribute('hidden', '');
      refs.collectionDialog.replaceChildren();
    }
    if (restoreFocus && trigger && typeof trigger.focus === 'function') trigger.focus();
  }

  function renderCollectionDialog({ focus = false } = {}) {
    if (!refs.collectionDialog) return;
    if (!collectionDialog.open || !collectionDialog.target) {
      refs.collectionDialog.hidden = true;
      refs.collectionDialog.setAttribute('hidden', '');
      refs.collectionDialog.replaceChildren();
      return;
    }
    const target = collectionDialog.target;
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
        h('span', { class: 'music-collection-choice-count' }, collectionCountsLabel(item)),
      );
      bind(choice, 'click', () => { void chooseCollectionForTarget(item); });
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
      void createCollectionAndAddTarget(target, nameInput.value);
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
      'data-music-collection-dialog-kind': target.kind,
    },
      h('div', { class: 'music-collection-dialog-head' },
        h('div', { class: 'music-collection-dialog-heading' },
          h('span', { class: 'music-eyebrow' }, 'COLLECTIONS'),
          h('h2', { id: 'music-collection-dialog-title' }, '加入收藏夹'),
          h('p', { class: 'music-collection-dialog-track' },
            (target.kind === 'entity' ? entityTypeLabel(target.entity.entityType) + ' · ' : '')
              + target.title + (target.artist ? ' · ' + target.artist : ''),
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

  async function chooseCollectionForTarget(item) {
    const target = collectionDialog.target;
    if (!target || !item) return;
    const canAdd = target.kind === 'entity' ? collectionsCanAddEntity() : collectionsCanAdd();
    if (!collectionsReady() || !canAdd) {
      showNotice('登录并开启同步后可使用个人收藏夹。');
      return;
    }
    const ok = await invokeCollectionMutation(() => target.kind === 'entity'
      ? collections.addEntity(item.id, target.entity)
      : collections.addTrack(item.id, target.track.id));
    if (!ok) {
      showNotice('加入收藏夹失败，请稍后重试。');
      return;
    }
    closeCollectionDialog({ restoreFocus: true });
    showNotice('已加入收藏夹“' + item.name + '”');
    await refreshCollectionsView();
  }

  async function createCollectionAndAddTarget(target, rawName) {
    if (!target) return;
    const name = normalizeCollectionName(rawName);
    if (!name) {
      showNotice('收藏夹名称需为 1–60 个字符，且不能包含控制字符。');
      return;
    }
    const canAdd = target.kind === 'entity' ? collectionsCanAddEntity() : collectionsCanAdd();
    if (!collectionsReady() || typeof collections.create !== 'function' || !canAdd) {
      showNotice('登录并开启同步后可使用个人收藏夹。');
      return;
    }
    const created = await createCollection(name, { notify: false });
    if (!created || !cleanText(created.id)) return;
    const ok = await invokeCollectionMutation(() => target.kind === 'entity'
      ? collections.addEntity(created.id, target.entity)
      : collections.addTrack(created.id, target.track.id));
    if (!ok) {
      showNotice(target.kind === 'entity'
        ? '收藏夹已创建，但加入收藏失败，请稍后重试。'
        : '收藏夹已创建，但加入歌曲失败，请稍后重试。');
      await refreshCollectionsView();
      return;
    }
    closeCollectionDialog({ restoreFocus: true });
    showNotice('已加入收藏夹“' + (cleanText(created.name) || name) + '”');
    await refreshCollectionsView();
  }

  function collectionCountsLabel(item) {
    const trackCountValue = finiteNumber(item && item.trackCount);
    const entityCountValue = finiteNumber(item && item.entityCount);
    const trackCount = trackCountValue !== null && trackCountValue >= 0 ? Math.floor(trackCountValue) : 0;
    const entityCount = entityCountValue !== null && entityCountValue >= 0 ? Math.floor(entityCountValue) : 0;
    const bits = [trackCount + ' 首'];
    if (entityCount > 0) bits.push(entityCount + ' 个收藏项');
    return bits.join(' · ');
  }

  function collectionMetaLabel(item) {
    const bits = [collectionCountsLabel(item)];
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

  function selectCollectionsType(type) {
    if (!COLLECTIONS_TYPES.includes(type)) return;
    if (state.entityId) {
      entitySeq += 1;
      cancelEntityRequest();
      state.entityId = '';
      state.entityType = '';
      clearEntityDetail();
    }
    state.collectionsType = type;
    if (type !== 'folders') {
      if (state.collectionId || collectionState.activeId) clearCollectionSelection();
      if (!collectionAggregate.loaded || (type === 'music' && !collectionAggregate.tracksLoaded)) {
        void loadCollectionAggregate();
        return;
      }
    } else {
      readCollectionSummariesSync();
      if (!collectionState.loaded && !collectionState.loading) {
        void loadCollections();
        return;
      }
    }
    renderActivePanel();
  }

  function renderCollectionFoldersPanel() {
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
      nodes.push(renderEmptyBlock('还没有收藏夹', '创建收藏夹后，可在任意歌曲或实体卡片点击“＋”保存内容。', '♫'));
      return nodes;
    }
    const grid = h('ul', { class: 'music-collection-grid', 'data-music-collections-list': '' });
    for (const item of collectionState.items) grid.append(renderCollectionCard(item));
    nodes.push(grid);
    return nodes;
  }

  function renderCollectionAggregatePanel() {
    if (!collectionsReady() || typeof collections.aggregate !== 'function') {
      return [renderEmptyBlock(
        '个人收藏夹不可用',
        '登录并开启同步后可查看跨收藏夹汇总的歌曲与实体。',
        '♫',
      )];
    }
    if (collectionAggregate.error) {
      return [renderErrorBlock(collectionAggregate.error, '收藏内容加载失败', '重试', 'retry-collection-aggregate', () => {
        void loadCollectionAggregate();
      })];
    }
    const type = state.collectionsType;
    if (!collectionAggregate.loaded || collectionAggregate.loading
        || (type === 'music' && !collectionAggregate.tracksLoaded)) {
      return [renderLoadingBlock('正在加载收藏内容…')];
    }
    if (type === 'music') {
      if (!collectionAggregate.tracks.length) {
        return [renderEmptyBlock('收藏里还没有歌曲', '在任意歌曲右侧点击“＋”并选择收藏夹即可收藏。', '♫')];
      }
      return [
        h('div', { class: 'music-section-head' },
          h('h2', { class: 'music-section-title' }, '收藏的歌曲'),
          h('span', { class: 'music-result-summary' }, collectionAggregate.tracks.length + ' 首（跨收藏夹去重）'),
        ),
        renderTrackList(collectionAggregate.tracks),
      ];
    }
    const label = entityTypeLabel(type);
    const items = collectionAggregate.entities.filter(entity => entity.entityType === type);
    if (!items.length) {
      return [renderEmptyBlock(
        '还没有收藏的' + label,
        '在' + label + '卡片上点击“＋”并选择收藏夹即可收藏。',
        type === 'playlist' ? '♫' : (type === 'album' ? '◎' : '♙'),
      )];
    }
    return [
      h('div', { class: 'music-section-head' },
        h('h2', { class: 'music-section-title' }, '收藏的' + label),
        h('span', { class: 'music-result-summary' }, items.length + ' 个（跨收藏夹去重）'),
      ),
      renderEntityList(items),
    ];
  }

  function renderCollectionsPanel() {
    const tabs = renderSecondaryTabs(
      'collections',
      COLLECTIONS_TYPES,
      COLLECTIONS_TYPE_LABELS,
      state.collectionsType,
      selectCollectionsType,
      '收藏内容类型',
    );
    if (state.collectionsType !== 'folders') {
      if (collectionsReady()
          && typeof collections.aggregate === 'function'
          && !collectionAggregate.loading
          && !collectionAggregate.error
          && (!collectionAggregate.loaded
            || (state.collectionsType === 'music' && !collectionAggregate.tracksLoaded))) {
        void Promise.resolve().then(() => {
          if (destroyed || state.tab !== 'collections' || state.collectionsType === 'folders') return;
          if (collectionAggregate.loading || collectionAggregate.error) return;
          if (!collectionAggregate.loaded
              || (state.collectionsType === 'music' && !collectionAggregate.tracksLoaded)) {
            void loadCollectionAggregate();
          }
        });
      }
      return [tabs, renderSubPanel('collections', state.collectionsType, ...renderCollectionAggregatePanel())];
    }
    return [tabs, renderSubPanel('collections', 'folders', ...renderCollectionFoldersPanel())];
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
            h('span', { class: 'music-result-summary' }, collectionCountsLabel({
              trackCount: collectionState.tracks.length,
              entityCount: collectionState.entities.length,
            })),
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
    const hasTracks = collectionState.tracks.length > 0;
    const hasEntities = collectionState.entities.length > 0;
    if (!hasTracks && !hasEntities) {
      nodes.push(renderEmptyBlock('这个收藏夹还没有歌曲或收藏项', '在任意歌曲或实体卡片点击“＋”即可添加。', '♫'));
      return nodes;
    }
    if (hasTracks) {
      nodes.push(h('section', {
        class: 'music-collection-section',
        'data-music-collection-section': 'tracks',
      },
        h('div', { class: 'music-section-head' },
          h('h3', { class: 'music-collection-section-title' }, '歌曲'),
          h('span', { class: 'music-result-summary' }, collectionState.tracks.length + ' 首'),
        ),
        renderTrackList(collectionState.tracks, { collectionId: detail.id }),
      ));
    }
    if (hasEntities) {
      nodes.push(h('section', {
        class: 'music-collection-section',
        'data-music-collection-section': 'entities',
      },
        h('div', { class: 'music-section-head' },
          h('h3', { class: 'music-collection-section-title' }, '收藏的歌手 / 专辑 / 歌单'),
          h('span', { class: 'music-result-summary' }, collectionState.entities.length + ' 个'),
        ),
        renderEntityList(collectionState.entities, { collectionId: detail.id }),
      ));
    }
    return nodes;
  }

  function activeDiscoverPlatform() {
    return normalizeDiscoverPlatform(state.discoverPlatform)
      || normalizeDiscoverPlatform(state.platform)
      || DISCOVER_DEFAULT_PLATFORM;
  }

  function activeHotPlatform() {
    return normalizeDiscoverPlatform(state.platform)
      || normalizeDiscoverPlatform(state.discoverPlatform)
      || DISCOVER_DEFAULT_PLATFORM;
  }

  function discoverPlatformLabel(platform) {
    const key = normalizeDiscoverPlatform(platform);
    const option = DISCOVER_PLATFORM_OPTIONS.find(item => item.value === key);
    return option?.label || platformLabel(key) || 'QQ 音乐';
  }

  function abortDiscoverTarget(target) {
    if (!target || !target.controller) return;
    const controller = target.controller;
    target.controller = null;
    try { controller.abort(); } catch { /* ignore abort failures */ }
  }

  function discoveryEntry(kind, platform) {
    const map = discoveryCache[kind];
    if (!map) return null;
    let entry = map.get(platform);
    if (!entry) {
      entry = {
        loading: false,
        loaded: false,
        error: '',
        stale: false,
        data: null,
        seq: 0,
        controller: null,
        pending: null,
      };
      map.set(platform, entry);
    }
    return entry;
  }

  function rerenderDiscoveryUi(kind, platform) {
    if (destroyed || !mounted) return;
    if (kind === 'hot') {
      if (state.tab === 'search' && !state.entityId && activeHotPlatform() === platform) renderHotSearchSection();
      return;
    }
    if (state.tab === 'discover' && !state.entityId) renderActivePanel();
  }

  function notifyDiscoveryUi(kind, platform) {
    try { rerenderDiscoveryUi(kind, platform); } catch { /* background discovery must not break the page */ }
  }

  function rerenderDiscoverPanel() {
    if (destroyed || !mounted) return;
    if (state.tab === 'discover' && !state.entityId) renderActivePanel();
  }

  function notifyDiscoverPanel() {
    try { rerenderDiscoverPanel(); } catch { /* background discovery must not break the page */ }
  }

  async function requestDiscoveryApi(url, init) {
    const retryUrl = withoutDiscoveryRefresh(url);
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await api(attempt === 0 ? url : retryUrl, init);
      } catch (error) {
        if (!isDiscoveryRefreshingError(error) || attempt >= DISCOVERY_RETRY_DELAYS_MS.length) throw error;
        await waitForDiscoveryRetry(DISCOVERY_RETRY_DELAYS_MS[attempt], init && init.signal);
      }
    }
  }

  function loadDiscoveryResource(kind, platform, { force = false, retry = false } = {}) {
    if (destroyed) return Promise.resolve();
    const normalizedPlatform = normalizeDiscoverPlatform(platform, DISCOVER_DEFAULT_PLATFORM);
    const entry = discoveryEntry(kind, normalizedPlatform);
    if (!entry) return Promise.resolve();
    if (!force) {
      if (entry.loading && entry.pending) return entry.pending;
      if (!retry && entry.loaded) return Promise.resolve();
    }
    const seq = ++entry.seq;
    abortDiscoverTarget(entry);
    let controller = null;
    if (typeof AbortController === 'function') {
      controller = new AbortController();
      entry.controller = controller;
    }
    entry.loading = true;
    entry.error = '';
    let url = DISCOVERY_ENDPOINTS[kind] + '?platform=' + encodeURIComponent(normalizedPlatform);
    if (force) url += '&refresh=1';
    const pending = (async () => {
      try {
        const request = signal => requestDiscoveryApi(url, { signal: signal ?? controller?.signal });
        const payload = kind === 'hot'
          ? await request()
          : await musicCatalogCache.load(withoutDiscoveryRefresh(url), request, {
            force: force || retry,
            project: data => projectMusicDiscovery(data, kind, normalizedPlatform),
          });
        if (destroyed || seq !== entry.seq) return;
        if (kind === 'charts') {
          const data = normalizeChartsPayload(payload, normalizedPlatform);
          entry.data = data;
          entry.stale = data.stale;
          entry.error = data.failed ? '该平台的榜单暂时不可用，请稍后重试。' : '';
        } else if (kind === 'tags') {
          const data = normalizeRecommendTagsPayload(payload, normalizedPlatform);
          entry.data = data;
          entry.stale = data.stale;
          entry.error = data.failed ? '该平台的推荐标签暂时不可用，请稍后重试。' : '';
        } else {
          const data = normalizeHotSearchPayload(payload, normalizedPlatform);
          entry.data = data;
          entry.stale = data.stale;
          entry.error = data.failed ? '热搜暂不可用，请稍后重试。' : '';
        }
        entry.loading = false;
        entry.loaded = true;
        notifyDiscoveryUi(kind, normalizedPlatform);
      } catch (error) {
        if (destroyed || seq !== entry.seq) return;
        entry.loading = false;
        entry.loaded = true;
        if (error && error.name === 'AbortError') {
          notifyDiscoveryUi(kind, normalizedPlatform);
          return;
        }
        const fallback = kind === 'charts'
          ? '榜单加载失败，请稍后重试。'
          : kind === 'tags'
            ? '推荐标签加载失败，请稍后重试。'
            : '热搜暂不可用，请稍后重试。';
        entry.error = musicErrorMessage(error, fallback);
        notifyDiscoveryUi(kind, normalizedPlatform);
      } finally {
        if (entry.controller === controller) entry.controller = null;
      }
    })();
    entry.pending = pending;
    notifyDiscoveryUi(kind, normalizedPlatform);
    return pending;
  }

  function resetRecommendSheets() {
    recommendSheets.seq += 1;
    abortDiscoverTarget(recommendSheets);
    recommendSheets.platform = '';
    recommendSheets.tagId = '';
    recommendSheets.tagTitle = '';
    recommendSheets.page = 0;
    recommendSheets.items = [];
    recommendSheets.hasMore = false;
    recommendSheets.loading = false;
    recommendSheets.loadingMore = false;
    recommendSheets.loaded = false;
    recommendSheets.error = '';
    recommendSheets.moreError = '';
    recommendSheets.pending = null;
  }

  function loadRecommendSheets({
    platform,
    tagId,
    tagTitle,
    page = 1,
    append = false,
    force = false,
  } = {}) {
    if (destroyed) return Promise.resolve();
    const normalizedPlatform = normalizeDiscoverPlatform(platform, activeDiscoverPlatform());
    const id = cleanText(tagId).slice(0, 128);
    const title = cleanText(tagTitle).slice(0, 128);
    if (!id && !title) return Promise.resolve();
    if (append) {
      if (recommendSheets.loading || recommendSheets.loadingMore || !recommendSheets.hasMore) return Promise.resolve();
      if (recommendSheets.platform !== normalizedPlatform || recommendSheets.tagId !== id) return Promise.resolve();
    } else if (!force) {
      if (recommendSheets.loading && recommendSheets.pending
          && recommendSheets.platform === normalizedPlatform
          && recommendSheets.tagId === id
          && recommendSheets.page === 0) {
        return recommendSheets.pending;
      }
      if (recommendSheets.loaded && !recommendSheets.error
          && recommendSheets.platform === normalizedPlatform
          && recommendSheets.tagId === id) {
        return Promise.resolve();
      }
    }
    const requestPage = append ? Math.max(1, Math.floor(Number(page) || 1)) : 1;
    const seq = ++recommendSheets.seq;
    abortDiscoverTarget(recommendSheets);
    let controller = null;
    if (typeof AbortController === 'function') {
      controller = new AbortController();
      recommendSheets.controller = controller;
    }
    recommendSheets.platform = normalizedPlatform;
    recommendSheets.tagId = id;
    recommendSheets.tagTitle = title;
    if (append) {
      recommendSheets.loadingMore = true;
      recommendSheets.moreError = '';
    } else {
      recommendSheets.loading = true;
      recommendSheets.loadingMore = false;
      recommendSheets.loaded = false;
      recommendSheets.items = [];
      recommendSheets.page = 0;
      recommendSheets.hasMore = false;
      recommendSheets.error = '';
      recommendSheets.moreError = '';
    }
    let query = '?platform=' + encodeURIComponent(normalizedPlatform) + '&page=' + requestPage;
    if (id) query += '&tagId=' + encodeURIComponent(id);
    if (title) query += '&tagTitle=' + encodeURIComponent(title);
    if (force) query += '&refresh=1';
    const url = '/api/music/recommend-sheets' + query;
    const pending = (async () => {
      try {
        const payload = await requestDiscoveryApi(url, controller ? { signal: controller.signal } : undefined);
        if (destroyed || seq !== recommendSheets.seq
            || recommendSheets.platform !== normalizedPlatform
            || recommendSheets.tagId !== id) return;
        const normalized = normalizeRecommendSheetsPayload(payload);
        if (append) {
          const seen = new Set(recommendSheets.items.map(item => item.id));
          recommendSheets.items = recommendSheets.items.concat(normalized.items.filter(item => !seen.has(item.id)));
        } else {
          recommendSheets.items = normalized.items;
        }
        recommendSheets.page = requestPage;
        recommendSheets.hasMore = normalized.hasMore;
        recommendSheets.loading = false;
        recommendSheets.loadingMore = false;
        recommendSheets.loaded = true;
        recommendSheets.error = '';
        recommendSheets.moreError = '';
        notifyDiscoverPanel();
      } catch (error) {
        if (destroyed || seq !== recommendSheets.seq) return;
        if (append) {
          recommendSheets.loadingMore = false;
          if (error && error.name === 'AbortError') {
            notifyDiscoverPanel();
            return;
          }
          recommendSheets.moreError = musicErrorMessage(error, '加载更多失败，请稍后重试。');
        } else {
          recommendSheets.loading = false;
          recommendSheets.loaded = true;
          if (error && error.name === 'AbortError') {
            notifyDiscoverPanel();
            return;
          }
          recommendSheets.error = musicErrorMessage(error, '推荐歌单加载失败，请稍后重试。');
        }
        notifyDiscoverPanel();
      } finally {
        if (recommendSheets.controller === controller) recommendSheets.controller = null;
      }
    })();
    recommendSheets.pending = pending;
    notifyDiscoverPanel();
    return pending;
  }

  function loadChartDetail(chartId, { force = false } = {}) {
    if (destroyed) return Promise.resolve();
    const id = cleanText(chartId).slice(0, 128);
    if (!id) return Promise.resolve();
    if (!force) {
      if (chartDetail.loading && chartDetail.id === id && chartDetail.pending) return chartDetail.pending;
      if (chartDetail.id === id && chartDetail.loaded && !chartDetail.error) return Promise.resolve();
    }
    const seq = ++chartDetail.seq;
    abortDiscoverTarget(chartDetail);
    let controller = null;
    if (typeof AbortController === 'function') {
      controller = new AbortController();
      chartDetail.controller = controller;
    }
    const switched = chartDetail.id !== id;
    chartDetail.id = id;
    chartDetail.loading = true;
    chartDetail.error = '';
    if (switched) {
      chartDetail.loaded = false;
      chartDetail.tracks = [];
      chartDetail.hasMore = false;
      chartDetail.truncated = false;
      if (!isObject(chartDetail.chart) || cleanText(chartDetail.chart.id) !== id) chartDetail.chart = null;
    }
    const url = '/api/music/charts/' + encodeURIComponent(id) + (force ? '?refresh=1' : '');
    const pending = (async () => {
      try {
        const payload = await requestDiscoveryApi(url, controller ? { signal: controller.signal } : undefined);
        if (destroyed || seq !== chartDetail.seq || chartDetail.id !== id) return;
        const normalized = normalizeChartDetailPayload(payload, id);
        if (normalized.chart) chartDetail.chart = normalized.chart;
        chartDetail.tracks = normalized.tracks;
        chartDetail.hasMore = normalized.hasMore;
        chartDetail.truncated = normalized.truncated;
        chartDetail.loading = false;
        chartDetail.loaded = true;
        chartDetail.error = normalized.chart ? '' : '榜单不存在或已下架。';
        notifyDiscoverPanel();
      } catch (error) {
        if (destroyed || seq !== chartDetail.seq || chartDetail.id !== id) return;
        chartDetail.loading = false;
        chartDetail.loaded = true;
        if (error && error.name === 'AbortError') {
          notifyDiscoverPanel();
          return;
        }
        chartDetail.error = musicErrorMessage(error, '榜单详情加载失败，请稍后重试。');
        notifyDiscoverPanel();
      } finally {
        if (chartDetail.controller === controller) chartDetail.controller = null;
      }
    })();
    chartDetail.pending = pending;
    notifyDiscoverPanel();
    return pending;
  }

  function ensureDiscoverSurface({ force = false } = {}) {
    const platform = activeDiscoverPlatform();
    if (state.discoverSection === 'charts') {
      if (state.chartId) return loadChartDetail(state.chartId, { force });
      return loadDiscoveryResource('charts', platform, { force });
    }
    const tasks = [loadDiscoveryResource('tags', platform, { force })];
    if (cleanText(state.discoverTagId) || cleanText(state.discoverTagTitle)) {
      tasks.push(loadRecommendSheets({
        platform,
        tagId: state.discoverTagId,
        tagTitle: state.discoverTagTitle,
        page: 1,
        append: false,
        force,
      }));
    }
    return Promise.all(tasks).then(() => {});
  }

  function ensureHotSearch({ force = false } = {}) {
    return loadDiscoveryResource('hot', activeHotPlatform(), { force });
  }

  function selectDiscoverPlatform(platform) {
    const next = normalizeDiscoverPlatform(platform);
    if (!next || destroyed) return;
    const focusTarget = pendingDiscoverPlatformFocus;
    const previous = activeDiscoverPlatform();
    state.discoverPlatform = next;
    if (previous !== next) {
      state.chartId = '';
      state.discoverTagId = '';
      state.discoverTagTitle = '';
      resetRecommendSheets();
      if (chartDetail.loading) {
        chartDetail.seq += 1;
        abortDiscoverTarget(chartDetail);
        chartDetail.loading = false;
        chartDetail.pending = null;
        chartDetail.id = '';
        chartDetail.loaded = false;
        chartDetail.error = '';
      }
    }
    renderActivePanel();
    const surfaceTask = ensureDiscoverSurface();
    if (focusTarget) {
      pendingDiscoverPlatformFocus = '';
      const refocus = () => {
        if (destroyed || activeDiscoverPlatform() !== focusTarget || state.tab !== 'discover' || state.entityId) return;
        discoverPlatformButtons.get(focusTarget)?.focus?.();
      };
      refocus();
      void surfaceTask.then(refocus).catch(() => {});
    }
  }

  function onDiscoverPlatformKeyDown(event) {
    const key = event && event.key;
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'Home' && key !== 'End') return;
    const target = event && event.target;
    const from = target && typeof target.getAttribute === 'function'
      ? target.getAttribute('data-music-discover-platform')
      : '';
    const values = DISCOVER_PLATFORM_OPTIONS.map(option => option.value);
    let index = values.indexOf(from);
    if (index < 0) index = Math.max(0, values.indexOf(activeDiscoverPlatform()));
    let nextIndex = index;
    if (key === 'ArrowLeft' || key === 'ArrowUp') nextIndex = (index - 1 + values.length) % values.length;
    else if (key === 'ArrowRight' || key === 'ArrowDown') nextIndex = (index + 1) % values.length;
    else if (key === 'Home') nextIndex = 0;
    else if (key === 'End') nextIndex = values.length - 1;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    pendingDiscoverPlatformFocus = values[nextIndex];
    selectDiscoverPlatform(values[nextIndex]);
  }

  function selectDiscoverSection(section) {
    const next = normalizeDiscoverSection(section);
    if (next === state.discoverSection) return;
    const focusTarget = pendingSubTabFocus;
    state.discoverSection = next;
    state.chartId = '';
    if (chartDetail.loading) {
      chartDetail.seq += 1;
      abortDiscoverTarget(chartDetail);
      chartDetail.loading = false;
      chartDetail.pending = null;
      chartDetail.id = '';
      chartDetail.loaded = false;
      chartDetail.error = '';
    }
    renderActivePanel();
    const surfaceTask = ensureDiscoverSurface();
    if (focusTarget) {
      pendingSubTabFocus = null;
      const refocus = () => {
        if (destroyed || state.discoverSection !== next || state.tab !== 'discover' || state.entityId) return;
        subTabButtons.get(focusTarget.prefix + ':' + focusTarget.value)?.focus?.();
      };
      refocus();
      void surfaceTask.then(refocus).catch(() => {});
    }
  }

  function openChartDetail(chart) {
    const id = cleanText(chart && chart.id).slice(0, 128);
    if (!id) return;
    state.chartId = id;
    if (!isObject(chartDetail.chart) || chartDetail.chart.id !== id) {
      chartDetail.chart = normalizeChartMeta(chart, activeDiscoverPlatform());
    }
    renderActivePanel();
    void loadChartDetail(id);
  }

  function closeChartDetail() {
    state.chartId = '';
    if (chartDetail.loading) {
      chartDetail.seq += 1;
      abortDiscoverTarget(chartDetail);
      chartDetail.loading = false;
      chartDetail.pending = null;
      chartDetail.id = '';
      chartDetail.loaded = false;
      chartDetail.error = '';
    }
    renderActivePanel();
  }

  function selectDiscoverTag(tag) {
    const id = cleanText(tag && tag.id).slice(0, 128);
    const title = cleanText(tag && tag.title).slice(0, 128);
    if (!id && !title) return;
    state.discoverTagId = id;
    state.discoverTagTitle = title;
    renderActivePanel();
    const platform = activeDiscoverPlatform();
    const sameSelection = recommendSheets.platform === platform && recommendSheets.tagId === id;
    if (!sameSelection || (!recommendSheets.loaded && !recommendSheets.loading) || recommendSheets.error) {
      void loadRecommendSheets({ platform, tagId: id, tagTitle: title, page: 1, append: false });
    }
  }

  function chartTrackCountLabel(chart) {
    const count = finiteNumber(chart && chart.trackCount);
    return count !== null && count >= 0 ? Math.floor(count) + ' 首曲目' : '曲目数未知';
  }

  function renderDiscoverPlatformTabs() {
    const active = activeDiscoverPlatform();
    const nav = h('div', {
      class: 'music-discover-platforms',
      role: 'group',
      'aria-label': '发现平台',
      'data-music-discover-platforms': '',
    });
    for (const option of DISCOVER_PLATFORM_OPTIONS) {
      const selected = option.value === active;
      const button = h('button', {
        type: 'button',
        class: 'music-discover-platform' + (selected ? ' is-active' : ''),
        id: 'music-discover-platform-' + option.value,
        'data-music-discover-platform': option.value,
        'aria-pressed': selected ? 'true' : 'false',
        tabindex: selected ? '0' : '-1',
      }, option.label);
      bind(button, 'click', () => selectDiscoverPlatform(option.value));
      discoverPlatformButtons.set(option.value, button);
      nav.append(button);
    }
    bind(nav, 'keydown', onDiscoverPlatformKeyDown);
    return nav;
  }

  function renderChartGroups(platform) {
    const entry = discoveryCache.charts.get(platform);
    const body = h('div', {
      class: 'music-discover-body',
      'data-music-discover-body': 'charts',
      'data-music-discover-state': 'loading',
    });
    if (!entry || (entry.loading && !(entry.data && entry.data.groups.length))) {
      body.append(renderLoadingBlock('正在加载榜单…'));
      return body;
    }
    if (entry.error) {
      body.setAttribute('data-music-discover-state', 'error');
      body.append(renderErrorBlock(entry.error, '榜单加载失败', '重试', 'retry-discover-charts', () => {
        void loadDiscoveryResource('charts', platform, { retry: true });
      }));
      return body;
    }
    if (!entry.data || !entry.data.groups.length) {
      body.setAttribute('data-music-discover-state', 'empty');
      body.append(renderEmptyBlock('暂无榜单', '当前平台暂未返回可用榜单，可以稍后重试或切换平台。', '♫'));
      return body;
    }
    body.setAttribute('data-music-discover-state', 'ready');
    if (entry.stale) {
      body.append(h('p', { class: 'music-discover-stale', role: 'status' }, '当前展示最近一次缓存的榜单数据。'));
    }
    for (const [groupIndex, group] of entry.data.groups.entries()) {
      const headingId = 'music-chart-group-' + groupIndex;
      const grid = h('ul', { class: 'music-chart-grid' });
      for (const chart of group.charts) {
        const card = h('button', {
          type: 'button',
          class: 'music-chart-card',
          'data-music-chart': chart.id,
          'aria-label': '查看榜单 ' + chart.title + '，' + chartTrackCountLabel(chart),
        },
          renderArtwork(chart, 'music-chart-cover'),
          h('span', { class: 'music-chart-copy' },
            chart.groupTitle ? h('span', { class: 'music-chart-kicker' }, chart.groupTitle) : null,
            h('strong', { class: 'music-chart-title' }, chart.title),
            chart.description ? h('span', { class: 'music-chart-desc' }, chart.description) : null,
            h('span', { class: 'music-chart-meta' }, chartTrackCountLabel(chart)),
          ),
        );
        bind(card, 'click', () => openChartDetail(chart));
        grid.append(h('li', { class: 'music-chart-item' }, card));
      }
      body.append(h('section', {
        class: 'music-chart-group',
        'data-music-chart-group': group.title || '未分组',
        'aria-labelledby': headingId,
      },
        h('h3', { class: 'music-chart-group-title', id: headingId }, group.title || '未分组'),
        grid,
      ));
    }
    return body;
  }

  function renderChartDetail() {
    const id = state.chartId;
    const detail = chartDetail.id === id
      ? chartDetail
      : {
        id,
        loading: false,
        loaded: false,
        error: '',
        chart: null,
        tracks: [],
        hasMore: false,
        truncated: false,
      };
    const chart = detail.chart;
    const back = h('button', {
      type: 'button',
      class: 'music-button music-back-button',
      'data-music-action': 'discover-chart-back',
    }, '← 返回榜单');
    bind(back, 'click', closeChartDetail);
    const nodes = [h('div', { class: 'music-discover-detail-head' }, back)];
    const sectionChildren = [];
    if (chart) {
      const playAll = h('button', {
        type: 'button',
        class: 'music-button music-chart-play-all',
        'data-music-action': 'play-chart-all',
        disabled: detail.loading || !detail.tracks.length,
      }, '播放全部');
      bind(playAll, 'click', () => {
        if (!detail.tracks.length) return;
        playTrack(detail.tracks[0], detail.tracks);
      });
      sectionChildren.push(h('div', { class: 'music-chart-banner' },
        renderArtwork(chart, 'music-chart-banner-cover'),
        h('div', { class: 'music-chart-banner-copy' },
          chart.groupTitle ? h('span', { class: 'music-chart-kicker' }, chart.groupTitle) : null,
          h('h2', { class: 'music-section-title' }, chart.title),
          chart.description ? h('p', {}, chart.description) : null,
          h('span', { class: 'music-chart-meta' }, chartTrackCountLabel(chart)),
        ),
        h('div', { class: 'music-discover-detail-actions' }, playAll),
      ));
    }
    if (detail.error) {
      sectionChildren.push(renderErrorBlock(detail.error, '榜单详情加载失败', '重试', 'retry-discover-chart', () => {
        if (state.chartId) void loadChartDetail(state.chartId);
      }));
    } else if (detail.loading || !detail.loaded) {
      sectionChildren.push(renderLoadingBlock('正在加载榜单详情…'));
    } else if (!detail.tracks.length) {
      sectionChildren.push(renderEmptyBlock('该榜单暂无可播放曲目', '可以返回榜单列表，稍后重试或切换平台。', '♫'));
    } else {
      sectionChildren.push(renderTrackList(detail.tracks));
      if (detail.truncated) {
        sectionChildren.push(h('p', {
          class: 'music-chart-truncated',
          role: 'status',
          'data-music-chart-truncated': '',
        }, '已展示前 ' + detail.tracks.length + ' 首'));
      }
    }
    nodes.push(h('section', {
      class: 'music-chart-detail',
      'data-music-chart-detail': id,
    }, ...sectionChildren));
    return nodes;
  }

  function renderDiscoverTagButton(tag) {
    const selected = cleanText(state.discoverTagId) === tag.id;
    const button = h('button', {
      type: 'button',
      class: 'music-discover-tag' + (selected ? ' is-active' : ''),
      'data-music-discover-tag-id': tag.id,
      'data-music-discover-tag-title': tag.title,
      'aria-pressed': selected ? 'true' : 'false',
    }, tag.title);
    bind(button, 'click', () => selectDiscoverTag(tag));
    return button;
  }

  function renderRecommendTags(platform) {
    const entry = discoveryCache.tags.get(platform);
    const body = h('div', {
      class: 'music-discover-tags-area',
      'data-music-recommend-tags-state': 'loading',
    });
    if (!entry || (entry.loading && !(entry.data && entry.data.groups.length))) {
      body.append(renderLoadingBlock('正在加载推荐标签…'));
      return body;
    }
    if (entry.error) {
      body.setAttribute('data-music-recommend-tags-state', 'error');
      body.append(renderErrorBlock(entry.error, '推荐标签加载失败', '重试', 'retry-discover-tags', () => {
        void loadDiscoveryResource('tags', platform, { retry: true });
      }));
      return body;
    }
    const groups = entry.data && Array.isArray(entry.data.groups) ? entry.data.groups : [];
    if (!groups.some(group => group.tags.length)) {
      body.setAttribute('data-music-recommend-tags-state', 'empty');
      body.append(renderEmptyBlock('暂无推荐标签', '当前平台暂未返回推荐歌单标签，可以稍后重试或切换平台。', '♫'));
      return body;
    }
    const pinned = [];
    const pinnedKeys = new Set();
    for (const group of groups) {
      for (const tag of group.tags) {
        const key = tag.id || tag.title;
        if (!tag.pinned || pinnedKeys.has(key)) continue;
        pinnedKeys.add(key);
        pinned.push(tag);
      }
    }
    const normalGroups = groups
      .map(group => ({
        title: group.title,
        tags: group.tags.filter(tag => !pinnedKeys.has(tag.id || tag.title)),
      }))
      .filter(group => group.tags.length);
    body.setAttribute('data-music-recommend-tags-state', 'ready');
    if (entry.stale) {
      body.append(h('p', { class: 'music-discover-stale', role: 'status' }, '当前展示最近一次缓存的推荐标签。'));
    }
    if (pinned.length) {
      body.append(h('section', {
        class: 'music-recommend-tag-group',
        'data-music-recommend-tag-group': 'pinned',
      },
        h('h3', { class: 'music-recommend-tag-group-title' }, '推荐'),
        h('div', { class: 'music-recommend-tags' }, ...pinned.map(renderDiscoverTagButton)),
      ));
    }
    for (const group of normalGroups) {
      body.append(h('section', {
        class: 'music-recommend-tag-group',
        'data-music-recommend-tag-group': group.title || '标签',
      },
        h('h3', { class: 'music-recommend-tag-group-title' }, group.title || '标签'),
        h('div', { class: 'music-recommend-tags' }, ...group.tags.map(renderDiscoverTagButton)),
      ));
    }
    return body;
  }

  function renderRecommendSheets(platform) {
    const selectedId = cleanText(state.discoverTagId);
    const selectedTitle = cleanText(state.discoverTagTitle);
    if (!selectedId && !selectedTitle) {
      return h('div', {
        class: 'music-discover-body music-recommend-sheets',
        'data-music-recommend-sheets-state': 'idle',
      }, renderEmptyBlock('选择标签查看推荐歌单', '点击上方推荐标签，即可按标签加载对应平台的公开歌单。', '♫'));
    }
    const matches = recommendSheets.platform === platform
      && ((selectedId && recommendSheets.tagId === selectedId)
        || (!selectedId && selectedTitle && recommendSheets.tagTitle === selectedTitle));
    const current = matches ? recommendSheets : null;
    const body = h('div', {
      class: 'music-discover-body music-recommend-sheets',
      'data-music-recommend-sheets-state': 'loading',
    });
    if (!current || (current.loading && !current.loaded)) {
      body.append(renderLoadingBlock('正在加载推荐歌单…'));
      return body;
    }
    if (current.error) {
      body.setAttribute('data-music-recommend-sheets-state', 'error');
      body.append(renderErrorBlock(current.error, '推荐歌单加载失败', '重试', 'retry-discover-recommend', () => {
        void loadRecommendSheets({
          platform,
          tagId: selectedId,
          tagTitle: selectedTitle,
          page: 1,
          append: false,
        });
      }));
      return body;
    }
    if (!current.loaded) {
      body.append(renderLoadingBlock('正在加载推荐歌单…'));
      return body;
    }
    if (!current.items.length) {
      body.setAttribute('data-music-recommend-sheets-state', 'empty');
      body.append(renderEmptyBlock('该标签下暂无可展示的歌单', '可以切换标签或稍后重试。', '♫'));
      return body;
    }
    body.setAttribute('data-music-recommend-sheets-state', 'ready');
    const tagLabel = selectedTitle || current.tagTitle || '当前标签';
    body.append(
      h('div', { class: 'music-recommend-sheets-head' },
        h('h3', { class: 'music-recommend-sheets-title' }, '推荐歌单 · ' + tagLabel),
        h('span', { class: 'music-result-summary' }, '已加载 ' + current.items.length + ' 个'),
      ),
      renderEntityList(current.items),
    );
    if (current.moreError) {
      body.append(renderErrorBlock(current.moreError, '加载更多失败', '重试', 'retry-discover-recommend-more', () => {
        if (!current.hasMore) return;
        void loadRecommendSheets({
          platform,
          tagId: selectedId,
          tagTitle: selectedTitle,
          page: current.page + 1,
          append: true,
        });
      }));
    }
    if (current.hasMore && !current.moreError) {
      const more = h('button', {
        type: 'button',
        class: 'music-button',
        'data-music-action': 'discover-recommend-more',
        disabled: current.loadingMore,
      }, current.loadingMore ? '加载中…' : '加载更多');
      bind(more, 'click', () => {
        if (current.loadingMore) return;
        void loadRecommendSheets({
          platform,
          tagId: selectedId,
          tagTitle: selectedTitle,
          page: current.page + 1,
          append: true,
        });
      });
      body.append(h('div', { class: 'music-more' }, more));
    }
    return body;
  }

  function renderRecommendSection(platform) {
    return h('div', {
      class: 'music-recommend-section',
      'data-music-discover-recommend': '',
    },
      renderRecommendTags(platform),
      renderRecommendSheets(platform),
    );
  }

  function renderDiscoverPanel() {
    const platform = activeDiscoverPlatform();
    const section = state.discoverSection;
    const head = h('div', { class: 'music-section-head music-discover-head' },
      h('div', { class: 'music-section-heading' },
        h('h2', { class: 'music-section-title' }, '音乐发现'),
        h('span', { class: 'music-result-summary' }, '平台榜单与公开推荐歌单'),
      ),
      h('span', { class: 'music-discover-current-platform' }, discoverPlatformLabel(platform)),
    );
    const sectionTabs = renderSecondaryTabs(
      'discover',
      DISCOVER_SECTIONS,
      DISCOVER_SECTION_LABELS,
      section,
      selectDiscoverSection,
      '发现内容',
    );
    const content = section === 'charts'
      ? (state.chartId ? renderChartDetail() : [renderChartGroups(platform)])
      : [renderRecommendSection(platform)];
    const contentPanel = h('div', {
      class: 'music-subpanel music-discover-panel',
      id: 'music-discover-panel',
      role: 'tabpanel',
      'aria-labelledby': 'music-discover-tab-' + section,
      'data-music-discover-panel': section,
    }, ...content);
    return [h('div', {
      class: 'music-discover',
      'data-music-discover': '',
      'data-music-discover-active-platform': platform,
      'data-music-discover-section': section,
    },
      head,
      renderDiscoverPlatformTabs(),
      sectionTabs,
      contentPanel,
    )];
  }

  function renderHotSearchSection() {
    const platform = activeHotPlatform();
    const entry = discoveryCache.hot.get(platform);
    const platformName = discoverPlatformLabel(platform);
    const body = h('div', { class: 'music-hot-search-body' });
    if (!entry || (entry.loading && !(entry.data && entry.data.words.length))) {
      body.append(h('span', {
        class: 'music-hot-status',
        role: 'status',
        'data-music-hot-state': 'loading',
      }, '正在加载热搜…'));
    } else if (entry.error) {
      const retry = h('button', {
        type: 'button',
        class: 'music-button music-hot-retry',
        'data-music-action': 'retry-hot-search',
      }, '重试');
      bind(retry, 'click', () => { void loadDiscoveryResource('hot', platform, { retry: true }); });
      body.append(
        h('span', {
          class: 'music-hot-status',
          role: 'status',
          'data-music-hot-state': 'error',
        }, entry.error || '热搜暂不可用，请稍后重试。'),
        retry,
      );
    } else if (!entry.data || !entry.data.words.length) {
      body.append(h('span', {
        class: 'music-hot-status',
        role: 'status',
        'data-music-hot-state': 'empty',
      }, '暂无热搜词'));
    } else {
      body.setAttribute('data-music-hot-state', 'ready');
      const chips = h('div', { class: 'music-hot-words' });
      for (const word of entry.data.words) {
        const chip = h('button', {
          type: 'button',
          class: 'music-hot-chip',
          'data-music-hot-word': word,
          'aria-label': '搜索热词 ' + word,
        }, word);
        bind(chip, 'click', () => {
          if (refs.searchInput) {
            refs.searchInput.value = word;
            updateSearchClear();
          }
          onSubmitSearch();
        });
        chips.append(chip);
      }
      body.append(chips);
    }
    if (!refs.hotSearch) {
      refs.hotSearch = h('section', {
        class: 'music-hot-search',
        'aria-label': '平台热搜',
        'data-music-hot-search': '',
      });
    }
    refs.hotSearch.setAttribute('data-music-hot-platform', platform);
    refs.hotSearch.replaceChildren(
      h('span', { class: 'music-hot-search-label' }, '热搜'),
      h('span', { class: 'music-platform-tag music-hot-search-platform', 'data-music-hot-platform-label': '' }, platformName),
      body,
    );
    return refs.hotSearch;
  }

  function renderSettingsPanel() {
    const prefs = normalizeMusicPreferences(options.preferences?.get?.());
    const fields = [];
    for (const [key, label, description, choices] of MUSIC_SETTINGS_FIELDS) {
      const selectId = 'music-setting-' + key;
      const select = h('select', {
        id: selectId,
        class: 'music-settings-select',
        'data-music-setting': key,
        'aria-label': label,
      }, ...choices.map(([value, text]) => h('option', { value }, text)));
      select.value = prefs[key];
      if (typeof options.preferences?.set === 'function') {
        bind(select, 'change', () => { options.preferences.set({ [key]: select.value }); });
      }
      fields.push(h('label', { class: 'music-settings-item', for: selectId },
        h('span', { class: 'music-settings-copy' },
          h('strong', {}, label),
          h('span', {}, description),
        ),
        select,
      ));
    }
    const checkbox = h('input', {
      type: 'checkbox',
      id: 'music-setting-caseSensitiveSearch',
      'data-music-setting': 'caseSensitiveSearch',
      'aria-label': '搜索区分大小写',
    });
    checkbox.checked = prefs.caseSensitiveSearch === true;
    if (typeof options.preferences?.set === 'function') {
      bind(checkbox, 'change', () => {
        options.preferences.set({ caseSensitiveSearch: checkbox.checked === true });
      });
    }
    fields.push(h('label', { class: 'music-settings-item music-settings-check', for: 'music-setting-caseSensitiveSearch' },
      h('span', { class: 'music-settings-copy' },
        h('strong', {}, '搜索区分大小写'),
        h('span', {}, '默认关闭；开启后仅保留大小写完全匹配的搜索结果'),
      ),
      checkbox,
    ));
    return [
      h('div', { class: 'music-settings-panel', 'data-music-settings-panel': '' },
        h('div', { class: 'music-settings-head' },
          h('span', { class: 'music-eyebrow' }, 'MUSIC SETTINGS'),
          h('h2', { class: 'music-section-title' }, '音乐设置'),
          h('p', { class: 'music-settings-hint' }, '更改会立即保存，并用于之后播放的歌曲。'),
        ),
        h('div', { class: 'music-settings-grid' }, ...fields),
      ),
    ];
  }

  function renderActivePanel() {
    if (!refs.panel) return;
    trackRecords.clear();
    favoriteButtons.clear();
    entityLikeButtons.clear();
    subTabButtons.clear();
    discoverPlatformButtons.clear();
    let nodes;
    if (state.entityId && state.tab !== 'search') nodes = renderEntityDetail();
    else if (state.tab === 'home') nodes = renderHomePanel();
    else if (state.tab === 'discover') nodes = renderDiscoverPanel();
    else if (state.tab === 'playlists') nodes = renderPlaylistsPanel();
    else if (state.tab === 'favorites') nodes = renderLibraryPanel('favorites');
    else if (state.tab === 'collections') nodes = renderCollectionsPanel();
    else if (state.tab === 'recent') nodes = renderLibraryPanel('recent');
    else if (state.tab === 'settings') nodes = renderSettingsPanel();
    else nodes = renderSearchPanel();
    refs.panel.replaceChildren(...nodes);
    if (refs.app) refs.app.setAttribute('data-music-tab', state.tab);
    updatePlayingVisual();
    if (pendingSubTabFocus) {
      const key = pendingSubTabFocus.prefix + ':' + pendingSubTabFocus.value;
      const target = subTabButtons.get(key);
      pendingSubTabFocus = null;
      target?.focus?.();
    }
    if (pendingDiscoverPlatformFocus) {
      const target = discoverPlatformButtons.get(pendingDiscoverPlatformFocus);
      pendingDiscoverPlatformFocus = '';
      target?.focus?.();
    }
  }

  function updateTabs() {
    const searchMode = state.tab === 'search';
    for (const [tab, button] of tabButtons) {
      const active = !searchMode && tab === state.tab;
      setClassFlag(button, 'is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
      const fallback = searchMode && tab === 'home';
      button.setAttribute('tabindex', active || fallback ? '0' : '-1');
    }
    if (refs.panel) {
      if (searchMode) {
        refs.panel.removeAttribute('aria-labelledby');
        refs.panel.setAttribute('aria-label', '搜索结果');
      } else {
        refs.panel.removeAttribute('aria-label');
        refs.panel.setAttribute('aria-labelledby', 'music-tab-' + state.tab);
      }
      refs.panel.setAttribute('data-music-panel', state.tab);
    }
    if (refs.app) refs.app.setAttribute('data-music-tab', state.tab);
  }

  function updateSearchClear() {
    if (!refs.searchClear) return;
    refs.searchClear.hidden = !cleanText(refs.searchInput && refs.searchInput.value);
  }

  function updateSearchTypeControls() {
    for (const [type, button] of (refs.searchTypeButtons || new Map())) {
      const active = type === state.searchType;
      button.disabled = !supportsMusicEntry(state.platform, type);
      button.setAttribute('aria-disabled', button.disabled ? 'true' : 'false');
      button.setAttribute('title', button.disabled ? musicEntryUnavailable(state.platform, type) : '搜索' + SEARCH_TYPE_LABELS[type]);
      setClassFlag(button, 'is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
      button.setAttribute('aria-selected', active ? 'true' : 'false');
      button.setAttribute('tabindex', active ? '0' : '-1');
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
    if (!supportsMusicEntry(state.platform, next)) { showNotice(musicEntryUnavailable(state.platform, next)); return; }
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
    const availableTypes = SEARCH_TYPES.filter(type => supportsMusicEntry(state.platform, type));
    const index = availableTypes.indexOf(currentType);
    if (index < 0) return;
    let nextIndex = index;
    if (key === 'ArrowLeft' || key === 'ArrowUp') nextIndex = (index - 1 + availableTypes.length) % availableTypes.length;
    else if (key === 'ArrowRight' || key === 'ArrowDown') nextIndex = (index + 1) % availableTypes.length;
    else if (key === 'Home') nextIndex = 0;
    else if (key === 'End') nextIndex = availableTypes.length - 1;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const nextType = availableTypes[nextIndex];
    setSearchType(nextType);
    refs.searchTypeButtons?.get(nextType)?.focus?.();
  }

  async function runSearch({ reset = false, page = 0, force = false } = {}) {
    enforceSearchCapability();
    if (!supportsMusicEntry(state.platform, state.searchType)) { showNotice(musicEntryUnavailable(state.platform, state.searchType)); return; }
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
      const url = '/api/music/search?' + params.toString();
      payload = await musicCatalogCache.load(url, signal => api(url, { signal: signal ?? controller?.signal }), {
        force,
        project: data => projectMusicSearch(data, requestType),
      });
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
    entityDetail.returnTab = '';
    entityDetail.returnCollectionId = '';
  }

  async function openEntity(id, options = {}) {
    const entityId = cleanText(id);
    if (!entityId || destroyed) return;
    if (collectionDialog.open) closeCollectionDialog({ restoreFocus: false });
    const optionsEntity = isObject(options.known) ? normalizeEntity(options.known, options.entityType) : null;
    const known = optionsEntity
      || (entityDetail.id === entityId ? entityDetail.entity : null)
      || findSearchEntity(entityId);
    const contextPlatform = known?.platform || (state.tab === 'discover' ? activeDiscoverPlatform() : state.platform);
    const entityType = options.entityType || known?.entityType || state.entityType;
    if (!supportsMusicEntry(contextPlatform, entityType, 'entity')) {
      showNotice(musicEntryUnavailable(contextPlatform, entityType)); return;
    }
    const originTab = options.originTab && SNAPSHOT_TABS.includes(options.originTab)
      ? options.originTab
      : state.tab;
    const returnTab = originTab === 'search' ? 'search' : originTab;
    if (originTab === 'search') state.tab = 'search';
    state.entityId = entityId;
    entityDetail.returnTab = returnTab;
    entityDetail.returnCollectionId = originTab === 'collections'
      ? (options.returnCollectionId || state.collectionId || collectionState.activeId || '')
      : '';
    const nextType = normalizeEntityType(options.entityType)
      || normalizeEntityType(known && known.entityType)
      || normalizeEntityType(state.entityType);
    if (nextType) state.entityType = nextType;
    updateTabs();
    await loadEntityPage(1, { known, force: options.force });
  }

  async function loadEntityPage(pageNumber, { append = false, known = null, force = false } = {}) {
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
      const url = '/api/music/entity/' + encodeURIComponent(id) + '?page=' + requestPage;
      const type = state.entityType || 'playlist';
      payload = await musicCatalogCache.load(JSON.stringify([url, type]), signal => api(url, {
        signal: signal ?? controller?.signal,
      }), { force, project: data => projectMusicEntity(data, type) });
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
    const returnTab = entityDetail.returnTab || (state.tab === 'search' ? 'search' : state.tab);
    entitySeq += 1;
    cancelEntityRequest();
    state.entityId = '';
    state.entityType = '';
    clearEntityDetail();
    if (returnTab === 'favorites') {
      pendingSubTabFocus = { prefix: 'likes', value: state.likesType };
    } else if (returnTab === 'collections') {
      pendingSubTabFocus = { prefix: 'collections', value: state.collectionsType };
    }
    renderActivePanel();
    if (returnTab === 'search') refs.searchInput?.focus?.();
  }

  function loadPlaylists(force = false) {
    if (!force && playlists.loading && playlistsPending) return playlistsPending;
    if (playlists.loaded && !force) return Promise.resolve();
    const seq = ++playlistsSeq;
    playlists.loading = true;
    playlists.error = '';
    renderActivePanel();
    playlistsPending = (async () => {
      let payload;
      try {
        const url = '/api/music/playlists';
        payload = await musicCatalogCache.load(url, signal => api(url, { signal }), {
          force, project: projectMusicPlaylists,
        });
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

  async function openPlaylist(id, { force = false } = {}) {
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
      const url = '/api/music/playlists/' + encodeURIComponent(playlistId);
      payload = await musicCatalogCache.load(url, signal => api(url, { signal }), {
        force, project: projectMusicPlaylist,
      });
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
    const next = TABS.includes(tab) || tab === 'search' ? tab : 'home';
    if (state.tab === next) return;
    if (collectionDialog.open) closeCollectionDialog({ restoreFocus: false });
    if (state.entityId || entityDetail.id) {
      entitySeq += 1;
      cancelEntityRequest();
      state.entityId = '';
      state.entityType = '';
      clearEntityDetail();
    }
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
    if (next === 'discover') {
      renderActivePanel();
      void ensureDiscoverSurface();
      return;
    }
    if (next === 'playlists') {
      renderActivePanel();
      if (!playlists.loaded && !playlists.loading) void loadPlaylists();
      else if (state.playlistId && !playlistDetail.loaded && !playlistDetail.loading) void openPlaylist(state.playlistId);
      return;
    }
    if (next === 'collections') {
      if (state.collectionsType !== 'folders') {
        renderActivePanel();
        return;
      }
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
    if (next === 'settings') {
      renderActivePanel();
      return;
    }
    renderActivePanel();
    if (next === 'search') void ensureHotSearch();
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
    void ensureHotSearch();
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
    let index = TABS.indexOf(state.tab);
    if (index < 0) {
      const target = event && event.target;
      const targetTab = target && typeof target.getAttribute === 'function'
        ? target.getAttribute('data-music-tab')
        : '';
      const targetIndex = TABS.indexOf(targetTab);
      index = targetIndex >= 0 ? targetIndex : 0;
    }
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
    const restoresEntity = state.tab === 'search' || state.tab === 'discover';
    return {
      v: 1,
      tab: state.tab,
      query: state.query.slice(0, 200),
      platform: state.platform,
      searchType: state.searchType,
      sort: state.sort,
      entityId: restoresEntity ? state.entityId : '',
      entityType: restoresEntity ? state.entityType : '',
      playlistId: state.playlistId,
      collectionId: state.tab === 'collections' && state.collectionsType === 'folders' ? state.collectionId : '',
      likesType: state.likesType,
      collectionsType: state.collectionsType,
      discoverSection: state.discoverSection,
      discoverPlatform: activeDiscoverPlatform(),
      chartId: state.chartId,
      discoverTagId: state.discoverTagId,
      discoverTagTitle: state.discoverTagTitle,
      ...(state.tab === 'search' && search.page > 1 ? {searchPage: search.page} : {}),
      position: listPosition.capture(),
    };
  }

  async function restoreSearchPages(next, position) {
    await runSearch({ reset: true });
    while (listPosition.isCurrent(position) && state.tab === 'search' &&
        state.query === next.query && state.searchType === next.searchType &&
        state.platform === next.platform && search.hasMore && search.page < next.searchPage) {
      const previous = search.page;
      await loadMoreSearch();
      if (search.page <= previous) break;
    }
  }

  async function restore(snapshot) {
    if (destroyed) return;
    const next = normalizeSnapshot(snapshot);
    if (!next) return;
    const position = listPosition.prepare(next.position);
    await restoreView(next, position);
    listPosition.apply(position);
  }

  async function restoreView(next, position) {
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
    state.likesType = next.likesType;
    state.collectionsType = next.collectionsType;
    state.discoverSection = next.discoverSection;
    state.discoverPlatform = next.discoverPlatform;
    state.chartId = next.chartId;
    state.discoverTagId = next.discoverTagId;
    state.discoverTagTitle = next.discoverTagTitle;
    invalidateCollectionAggregate();
    const restoresEntity = state.tab === 'search' || state.tab === 'discover';
    if (!restoresEntity || !state.entityId) {
      state.entityId = '';
      state.entityType = '';
      clearEntityDetail();
    }
    if (state.tab !== 'collections' || state.collectionsType !== 'folders') {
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
      collectionState.entities = [];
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
    if (state.tab === 'discover') {
      if (state.entityId) {
        await openEntity(state.entityId, {
          entityType: state.entityType || 'playlist',
          originTab: 'discover',
        });
        return;
      }
      await ensureDiscoverSurface();
      return;
    }
    if (state.tab === 'home') {
      readLibrary();
      renderActivePanel();
      await Promise.all([loadPlaylists(), loadRecommendations()]);
      return;
    }
    if (state.tab === 'playlists') {
      await loadPlaylists();
      if (destroyed || state.tab !== 'playlists' || state.playlistId !== next.playlistId) return;
      if (state.playlistId) {
        await openPlaylist(state.playlistId);
        return;
      }
      renderActivePanel();
      return;
    }
    if (state.tab === 'collections') {
      if (state.collectionsType !== 'folders') {
        readCollectionSummariesSync();
        await loadCollectionAggregate();
        return;
      }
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
      void ensureHotSearch();
      if (state.entityId) {
        if (!cleanText(state.query)) clearSearchState();
        const detailTask = openEntity(state.entityId, { entityType: state.entityType });
        const searchTask = cleanText(state.query) ? restoreSearchPages(next, position) : Promise.resolve();
        await Promise.all([detailTask, searchTask]);
        return;
      }
      if (cleanText(state.query)) {
        await restoreSearchPages(next, position);
        return;
      }
      clearSearchState();
    }
    if (state.tab === 'favorites' || state.tab === 'recent') readLibrary();
    renderActivePanel();
  }

  function refresh() {
    if (state.entityId && state.tab !== 'search') {
      return openEntity(state.entityId, { entityType: state.entityType, originTab: state.tab, force: true });
    }
    if (state.tab === 'home') {
      readLibrary();
      renderActivePanel();
      const recommendationsTask = loadRecommendations(true);
      const playlistsTask = loadPlaylists(true);
      return Promise.all([recommendationsTask, playlistsTask]);
    }
    if (state.tab === 'discover') {
      if (state.discoverSection === 'charts') {
        return state.chartId
          ? loadChartDetail(state.chartId, { force: true })
          : loadDiscoveryResource('charts', activeDiscoverPlatform(), { force: true });
      }
      const platform = activeDiscoverPlatform();
      const tasks = [loadDiscoveryResource('tags', platform, { force: true })];
      if (cleanText(state.discoverTagId) || cleanText(state.discoverTagTitle)) {
        tasks.push(loadRecommendSheets({
          platform,
          tagId: state.discoverTagId,
          tagTitle: state.discoverTagTitle,
          page: 1,
          append: false,
          force: true,
        }));
      }
      return Promise.all(tasks).then(() => {});
    }
    if (state.tab === 'playlists') {
      return state.playlistId ? openPlaylist(state.playlistId, { force: true }) : loadPlaylists(true);
    }
    if (state.tab === 'collections') {
      if (state.collectionsType !== 'folders') return loadCollectionAggregate();
      return collectionState.activeId
        ? openCollection(collectionState.activeId, { quiet: true })
        : loadCollections({ showLoading: false });
    }
    if (state.tab === 'search') {
      const hotTask = loadDiscoveryResource('hot', activeHotPlatform(), { force: true });
      const searchTask = state.entityId
        ? openEntity(state.entityId, { entityType: state.entityType, force: true })
        : runSearch({ reset: true, force: true });
      return Promise.all([hotTask, searchTask]).then(() => {});
    }
    readLibrary();
    renderActivePanel();
    return Promise.resolve();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    listPosition.destroy();
    searchSeq += 1;
    entitySeq += 1;
    playlistsSeq += 1;
    playlistSeq += 1;
    recommendationsSeq += 1;
    collectionListSeq += 1;
    collectionDetailSeq += 1;
    collectionAggregate.seq += 1;
    for (const map of Object.values(discoveryCache)) {
      for (const entry of map.values()) {
        entry.seq += 1;
        abortDiscoverTarget(entry);
        entry.pending = null;
        entry.loading = false;
      }
    }
    chartDetail.seq += 1;
    abortDiscoverTarget(chartDetail);
    chartDetail.pending = null;
    chartDetail.loading = false;
    recommendSheets.seq += 1;
    abortDiscoverTarget(recommendSheets);
    recommendSheets.pending = null;
    recommendSheets.loading = false;
    recommendSheets.loadingMore = false;
    collectionMutationDepth = 0;
    collectionDialog.open = false;
    collectionDialog.kind = '';
    collectionDialog.targetId = '';
    collectionDialog.target = null;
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
    const wasLyricsOpen = lyricsState.open;
    lyricsState.open = false;
    resetLyricsLines();
    lyricsCache.clear();
    if (wasLyricsOpen) notifyLyricsState(false);
    playlistsPending = null;
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = 0;
    }
    try { unsubscribePreferences?.(); } catch { /* optional preferences */ }
    try { unsubscribeSession?.(); } catch { /* ignore unsubscribe failures */ }
    unsubscribeSession = null;
    try { libraryUnsubscribe?.(); } catch { /* ignore library unsubscribe failures */ }
    libraryUnsubscribe = null;
    try { entityLikesUnsubscribe?.(); } catch { /* ignore entity like unsubscribe failures */ }
    entityLikesUnsubscribe = null;
    try { collectionUnsubscribe?.(); } catch { /* ignore collection unsubscribe failures */ }
    collectionUnsubscribe = null;
    for (const off of [...listenerOffs]) {
      try { off(); } catch { /* keep cleanup moving */ }
    }
    listenerOffs.clear();
    trackRecords.clear();
    favoriteButtons.clear();
    entityLikeButtons.clear();
    subTabButtons.clear();
    tabButtons.clear();
    discoverPlatformButtons.clear();
    pendingSubTabFocus = null;
    pendingDiscoverPlatformFocus = '';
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
    'data-music-search-focus': 'query',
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
    'data-music-search-focus': 'platform',
  }, ...PLATFORM_OPTIONS.map(option => h('option', { value: option.value }, option.label)));
  refs.platformSelect.value = state.platform;
  const platformField = h('label', { class: 'music-platform-field' },
    h('span', { class: 'music-sort-label' }, '平台'),
    refs.platformSelect,
  );
  refs.searchTypeButtons = new Map();
  refs.searchTypeNav = h('div', {
    class: 'music-search-types',
    role: 'tablist',
    'aria-label': '搜索类型',
    'data-music-search-types': '',
  });
  for (const type of SEARCH_TYPES) {
    const active = type === state.searchType;
    const button = h('button', {
      type: 'button',
      class: 'music-search-type' + (active ? ' is-active' : ''),
      role: 'tab',
      id: 'music-search-type-' + type,
      'data-music-search-type': type,
      'aria-pressed': active ? 'true' : 'false',
      'aria-selected': active ? 'true' : 'false',
      tabindex: active ? '0' : '-1',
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
    platformField,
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
    enforceSearchCapability();
    if (state.tab === 'search') {
      if (cleanText(state.query)) void runSearch({ reset: true });
      void ensureHotSearch();
      renderActivePanel();
    }
  });
  bind(refs.sortSelect, 'change', () => {
    const sort = cleanText(refs.sortSelect.value);
    if (!isValidSortForSearchType(state.searchType, sort)) return;
    state.sort = sort;
    if (state.tab === 'search') renderActivePanel();
  });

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
    tabindex: '-1',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '曲目音频信息',
    'aria-labelledby': 'music-audio-info-title',
  },
    h('div', { class: 'music-audio-info-head' },
      h('div', { class: 'music-audio-info-heading' },
        h('span', { class: 'music-eyebrow' }, 'AUDIO INFO'),
        h('h2', { class: 'music-audio-info-title', id: 'music-audio-info-title' }, '歌曲详情'),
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
      h('p', {}, '搜索全站曲库、喜欢歌曲，或从共享歌单和最近收听继续播放。'),
    ),
    h('div', { class: 'music-hero-actions' }, refs.searchForm),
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
  refs.app = view;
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

  if (entityLikes && typeof entityLikes.subscribe === 'function') {
    try {
      entityLikesUnsubscribe = entityLikes.subscribe(() => {
        if (destroyed) return;
        updateEntityLikeButtons();
        if (state.tab === 'favorites' && state.likesType !== 'music' && !state.entityId) renderActivePanel();
      });
    } catch { /* entity like updates remain optional */ }
  }

  if (collections && typeof collections.subscribe === 'function') {
    try {
      collectionUnsubscribe = collections.subscribe(() => {
        if (destroyed || collectionMutationDepth > 0) return;
        readCollectionSummariesSync();
        invalidateCollectionAggregate();
        if (collectionDialog.open) renderCollectionDialog();
        if (state.tab !== 'collections') return;
        if (state.collectionsType !== 'folders') {
          void loadCollectionAggregate();
          return;
        }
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

  try {
    unsubscribePreferences = options.preferences?.subscribe?.(() => {
      if (destroyed) return;
      const next = caseSensitiveSearch();
      if (next === previousCaseSensitive) return;
      previousCaseSensitive = next;
      if (state.tab === 'search') renderActivePanel();
    });
  } catch { /* optional preferences */ }
  updateSearchTypeControls();
  updateSearchClear();
  updateTabs();
  renderActivePanel();
  mounted = true;

  const prefetchPlatform = activeDiscoverPlatform();
  void loadDiscoveryResource('charts', prefetchPlatform);
  void loadDiscoveryResource('tags', prefetchPlatform);
  void loadDiscoveryResource('hot', prefetchPlatform);
  if (state.tab === 'search') {
    const hotPlatform = activeHotPlatform();
    if (hotPlatform !== prefetchPlatform) void loadDiscoveryResource('hot', hotPlatform);
  }

  let initialTask;
  if (state.tab === 'discover') {
    if (state.entityId) {
      initialTask = openEntity(state.entityId, {
        entityType: state.entityType || 'playlist',
        originTab: 'discover',
      });
    } else {
      initialTask = ensureDiscoverSurface();
    }
  } else if (state.tab === 'home') {
    initialTask = Promise.all([loadPlaylists(), loadRecommendations()]);
  } else if (initial && initial.tab === 'playlists') {
    initialTask = loadPlaylists().then(() => {
      if (destroyed || state.tab !== 'playlists' || !initial.playlistId || state.playlistId !== initial.playlistId) return;
      return openPlaylist(state.playlistId);
    });
  } else if (initial && initial.tab === 'collections') {
    if (state.collectionsType !== 'folders') {
      readCollectionSummariesSync();
      initialTask = loadCollectionAggregate();
    } else if (state.collectionId) {
      collectionState.activeId = state.collectionId;
      readCollectionSummariesSync();
      initialTask = loadCollections({ showLoading: false }).then(() => {
        if (destroyed || state.tab !== 'collections' || state.collectionId !== initial.collectionId) return;
        return openCollection(state.collectionId);
      });
    } else {
      initialTask = loadCollections();
    }
  } else if (state.tab === 'search' && state.entityId) {
    initialTask = Promise.all([
      openEntity(state.entityId, { entityType: state.entityType }),
      cleanText(state.query) ? restoreSearchPages(initial, initialPosition) : null,
    ]);
  } else if (state.tab === 'search' && cleanText(state.query)) {
    initialTask = restoreSearchPages(initial, initialPosition);
  }
  if (initialPosition) {
    void Promise.resolve(initialTask).then(() => listPosition.apply(initialPosition));
  }

  return { destroy, refresh, capture, restore, openSearchFor, openSongDetail, openLyrics, closeLyrics, toggleLyrics, isLyricsOpen };
}
