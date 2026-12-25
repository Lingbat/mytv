// Music browser view (0.15.2): search, shared playlists, favorites and recent.
// Playback, leases, queues and account sync remain owned by the global
// AudioSession / AudioLibrary / AudioDock; this module only renders and calls
// them. No playback URL, token or account secret is ever written to storage.

const TABS = Object.freeze(['home', 'search', 'playlists', 'favorites', 'recent']);
const TAB_LABELS = Object.freeze({
  home: '首页',
  search: '搜索',
  playlists: '歌单',
  favorites: '收藏',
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

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  if (typeof value === 'string') return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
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

function normalizeSnapshot(value) {
  if (!isObject(value)) return null;
  const limitText = (input, max = 200) => (typeof input === 'string' ? input.slice(0, max) : '');
  const tab = TABS.includes(value.tab) ? value.tab : 'home';
  const platform = typeof value.platform === 'string' && PLATFORM_VALUES.has(value.platform) ? value.platform : '';
  return {
    v: 1,
    tab,
    query: limitText(value.query),
    platform,
    playlistId: tab === 'playlists' ? limitText(value.playlistId, 160) : '',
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
    playlistId: initial?.playlistId || '',
  };

  const library = options.library && typeof options.library === 'object' ? options.library : null;
  const canFavorite = Boolean(library && library.available !== false && typeof library.toggleFavorite === 'function');

  let destroyed = false;
  let mounted = false;
  let unsubscribeSession = null;
  let libraryUnsubscribe = null;
  let playingId = '';
  let currentMusic = null;
  let playbackStatus = 'idle';
  let noticeTimer = 0;

  let favorites = [];
  let recents = [];
  let favoriteIds = new Set();

  const search = {
    page: 1,
    items: [],
    total: null,
    hasMore: false,
    loading: false,
    loaded: false,
    error: '',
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
  let playlistsSeq = 0;
  let playlistsPending = null;
  let playlistSeq = 0;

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

  function readSessionState(hint) {
    let next = hint;
    if (!(isObject(hint) && ('current' in hint || 'status' in hint))) {
      try { next = session && typeof session.getState === 'function' ? session.getState() : null; } catch { next = null; }
    }
    if (!isObject(next)) return;
    const previousStatus = playbackStatus;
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
    playingId = extractCurrentId(next);
    playbackStatus = typeof next.status === 'string' ? next.status : 'idle';
    const homeNeedsRender = mounted && state.tab === 'home'
      && (previousStatus !== playbackStatus || previousMusicKey !== nextMusicKey);
    updatePlayingVisual();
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

  function renderTrackList(tracks) {
    const list = h('ol', { class: 'music-track-list' });
    const rows = [];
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
      const row = h('li', {
        class: 'music-track' + (current ? ' is-current' : '') + (active ? ' is-playing' : ''),
        'data-music-id': track.id,
      }, playButton, favButton);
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

  function renderSearchPanel() {
    if (search.error) {
      return [renderErrorBlock(search.error, '搜索失败', '重试', 'retry-search', () => { void runSearch({ reset: true }); })];
    }
    if (search.loading && !search.items.length) {
      return [renderLoadingBlock('正在搜索歌曲…')];
    }
    if (!search.loaded) {
      return [renderEmptyBlock('搜索全站曲库', '输入歌名、歌手或专辑后按回车；点击歌曲即可交给全局播放条播放。', '♪')];
    }
    if (!search.items.length) {
      return [renderEmptyBlock('没有找到相关歌曲', '换个关键词，或切换平台后再试。', '∅')];
    }
    const summary = [];
    summary.push(search.total !== null ? `共 ${search.total} 首` : `已加载 ${search.items.length} 首`);
    if (search.loading) summary.push('正在加载…');
    const nodes = [
      h('div', { class: 'music-section-head' },
        h('h2', { class: 'music-section-title' }, '搜索结果'),
        h('span', { class: 'music-result-summary' }, summary.join(' · ')),
      ),
      renderTrackList(search.items),
    ];
    if (search.hasMore) {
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

  function renderActivePanel() {
    if (!refs.panel) return;
    trackRecords.clear();
    favoriteButtons.clear();
    let nodes;
    if (state.tab === 'home') nodes = renderHomePanel();
    else if (state.tab === 'playlists') nodes = renderPlaylistsPanel();
    else if (state.tab === 'favorites') nodes = renderLibraryPanel('favorites');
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

  async function runSearch({ reset = false, page = 0 } = {}) {
    const query = cleanText(state.query);
    if (!query) {
      search.items = [];
      search.total = null;
      search.hasMore = false;
      search.loaded = false;
      search.loading = false;
      search.error = '';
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
    search.loading = true;
    search.error = '';
    renderActivePanel();
    const params = new URLSearchParams();
    params.set('q', query);
    params.set('page', String(requestPage));
    params.set('limit', String(SEARCH_LIMIT));
    if (state.platform) params.set('platform', state.platform);
    let payload;
    try {
      payload = await api('/api/music/search?' + params.toString(), controller ? { signal: controller.signal } : undefined);
    } catch (error) {
      if (destroyed || seq !== searchSeq) return;
      search.loading = false;
      searchController = null;
      if (error && error.name === 'AbortError') return;
      search.error = musicErrorMessage(error, '搜索失败，请稍后重试。');
      search.loaded = true;
      renderActivePanel();
      return;
    }
    if (destroyed || seq !== searchSeq) return;
    search.loading = false;
    searchController = null;
    const rawItems = Array.isArray(payload && payload.items) ? payload.items : [];
    const tracks = rawItems.map(normalizeTrack).filter(Boolean);
    if (requestPage <= 1) {
      search.items = tracks;
    } else {
      const seen = new Set(search.items.map(track => track.id));
      search.items = search.items.concat(tracks.filter(track => !seen.has(track.id)));
    }
    search.page = requestPage;
    search.hasMore = payload?.hasMore === true;
    const total = finiteNumber(payload?.total);
    search.total = total !== null && total >= 0 ? total : null;
    search.loaded = true;
    search.error = '';
    renderActivePanel();
  }

  function loadMoreSearch() {
    if (search.loading || !search.hasMore) return Promise.resolve();
    return runSearch({ page: search.page + 1 });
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
    state.tab = next;
    if (next !== 'playlists') state.playlistId = '';
    updateTabs();
    if (next === 'home') {
      readLibrary();
      renderActivePanel();
      if (!playlists.loaded && !playlists.loading) void loadPlaylists();
      return;
    }
    if (next === 'playlists') {
      renderActivePanel();
      if (!playlists.loaded && !playlists.loading) void loadPlaylists();
      else if (state.playlistId && !playlistDetail.loaded && !playlistDetail.loading) void openPlaylist(state.playlistId);
      return;
    }
    if (next === 'favorites' || next === 'recent') {
      readLibrary();
      renderActivePanel();
      return;
    }
    renderActivePanel();
    if (cleanText(state.query) && !search.loaded && !search.loading) void runSearch({ reset: true });
  }

  function onSubmitSearch(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    state.query = cleanText(refs.searchInput && refs.searchInput.value).slice(0, 200);
    const platform = cleanText(refs.platformSelect && refs.platformSelect.value);
    state.platform = PLATFORM_VALUES.has(platform) ? platform : '';
    state.tab = 'search';
    state.playlistId = '';
    updateSearchClear();
    updateTabs();
    void runSearch({ reset: true });
  }

  function clearSearch() {
    state.query = '';
    if (refs.searchInput) refs.searchInput.value = '';
    search.items = [];
    search.total = null;
    search.hasMore = false;
    search.loaded = false;
    search.loading = false;
    search.error = '';
    search.page = 1;
    searchSeq += 1;
    if (searchController) {
      try { searchController.abort(); } catch { /* ignore aborts */ }
      searchController = null;
    }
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
      playlistId: state.playlistId,
    };
  }

  async function restore(snapshot) {
    if (destroyed) return;
    const next = normalizeSnapshot(snapshot);
    if (!next) return;
    state.tab = next.tab;
    state.query = next.query;
    state.platform = next.platform;
    state.playlistId = next.playlistId;
    if (refs.searchInput) refs.searchInput.value = state.query;
    if (refs.platformSelect) refs.platformSelect.value = state.platform;
    updateSearchClear();
    updateTabs();
    if (state.tab === 'home') {
      readLibrary();
      renderActivePanel();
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
    if (state.tab === 'search' && cleanText(state.query)) {
      await runSearch({ reset: true });
      return;
    }
    if (state.tab === 'favorites' || state.tab === 'recent') readLibrary();
    renderActivePanel();
  }

  function refresh() {
    if (state.tab === 'home') {
      readLibrary();
      renderActivePanel();
      return loadPlaylists(true);
    }
    if (state.tab === 'playlists') {
      return state.playlistId ? openPlaylist(state.playlistId) : loadPlaylists(true);
    }
    if (state.tab === 'search') return runSearch({ reset: true });
    readLibrary();
    renderActivePanel();
    return Promise.resolve();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    searchSeq += 1;
    playlistsSeq += 1;
    playlistSeq += 1;
    if (searchController) {
      try { searchController.abort(); } catch { /* ignore aborts */ }
      searchController = null;
    }
    playlistsPending = null;
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = 0;
    }
    try { unsubscribeSession?.(); } catch { /* ignore unsubscribe failures */ }
    unsubscribeSession = null;
    try { libraryUnsubscribe?.(); } catch { /* ignore library unsubscribe failures */ }
    libraryUnsubscribe = null;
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
    placeholder: '搜索歌曲、歌手或专辑',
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
    if (event && event.key === 'Escape' && cleanText(refs.searchInput.value)) {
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
    hidden: true,
  });
  refs.panel = h('section', {
    class: 'music-panel',
    id: 'music-panel',
    role: 'tabpanel',
    'aria-labelledby': 'music-tab-' + state.tab,
  });

  const hero = h('header', { class: 'music-hero' },
    h('div', { class: 'music-hero-copy' },
      h('span', { class: 'music-eyebrow' }, 'MYTV MUSIC'),
      h('h1', { id: 'music-title' }, '音乐'),
      h('p', {}, '搜索全站曲库、收藏喜欢的歌曲，或从共享歌单和最近收听继续播放。'),
    ),
    refs.searchForm,
  );
  const content = h('div', { class: 'music-content' }, refs.notice, refs.panel);
  const workspace = h('div', { class: 'music-workspace' }, tabNav, content);
  const view = h('div', { class: 'music-app' }, hero, workspace);
  root.replaceChildren(view);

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

  updateSearchClear();
  updateTabs();
  renderActivePanel();
  mounted = true;

  if (state.tab === 'home') {
    if (!playlists.loaded && !playlists.loading) void loadPlaylists();
  } else if (initial && initial.tab === 'playlists') {
    void loadPlaylists().then(() => {
      if (destroyed || !state.playlistId) return;
      return openPlaylist(state.playlistId);
    });
  } else if (state.tab === 'search' && cleanText(state.query)) {
    void runSearch({ reset: true });
  }

  return { destroy, refresh, capture, restore };
}
