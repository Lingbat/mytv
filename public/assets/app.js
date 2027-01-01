import {hlsPolicy} from './hls-policy.js';
import {loadMerged} from './live-merge.js';
import {createLiveCatalogCache} from './live-catalog-cache.js';
import {clearSessionCatalogCaches, resetSessionCatalogScope, setSessionCatalogScope} from './catalog-cache.js';
import {observePlayback,resetPlaybackBaseline} from './playback-baseline.js';
import {enhancePlayer} from './player.js';
import {mountEpg} from './epg.js';
import {createRemote} from "./remote.js";
import {startReminders} from "./epg.js";
let remoteControl=null;
import {openSync} from './sync.js';
import {recordHealth,initHealth,renderHealth} from './health.js';
let accountSync=null;
import {mountHgHubAdmin} from './hghub-admin.js';
import {mountRadioAdmin} from './radio-admin.js';
import {mountSourceConfigSync} from './source-config-sync.js';
import {renderIncrementalAnalysis, mountSourceContributions} from './live-source-insights.js';
import {mountHgHubPanel} from './hghub-panel.js';
import {mountVod} from "./vod.js";
import {initPwa} from './pwa.js';
import {initAi, syncAiAuth} from './ai.js';
import {loadSourceMemory, preferredLiveLine, rememberSource, resetSourceMemory} from './source-memory.js';
import {captureScrollAnchor,createStepHistory,scrollAnchorDelta,trackViewportInteraction} from './navigation.js';
import {createAudioSession} from './audio-session.js';
import {createAudioLibrary} from './audio-library.js';
import {mountAudioDock} from './audio-dock.js';
import {mountRadio} from './radio.js';
import {createMusicPreferences, isSameMusicRecording} from './music-preferences.js';
import {mountMusic, buildMusicItem, supportsMusicEntry} from './music.js';
import {createMusicCollections, createMusicEntityLikes} from './music-collections.js';
/* ==========================================================================
 * MyTV · 私人云直播 — 原生 ES module 单页应用
 *
 * - History API 路由：/login /setup /live /admin（无 hash）
 * - API 鉴权：同源 HttpOnly cookie + 内存中的 CSRF token（绝不写入 localStorage）
 * - 所有 API / 用户数据均通过 textContent / DOM API 渲染，不拼接 HTML
 * ========================================================================== */

const APP_NAME = 'MyTV';

/* ------------------------------- 基础工具 ------------------------------- */

const byId = (id, root = document) => root.querySelector('#' + id);

/**
 * 创建元素的小工具。
 * attrs: class / text / dataset / on / 普通属性（true 表示布尔属性）。
 * 子节点中的字符串以文本节点追加，永远不会被当作 HTML 解析。
 */
function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') {
        node.className = value;
      } else if (key === 'text') {
        node.textContent = String(value);
      } else if (key === 'dataset') {
        for (const [dk, dv] of Object.entries(value)) {
          if (dv !== null && dv !== undefined) node.dataset[dk] = String(dv);
        }
      } else if (key === 'on') {
        for (const [eventName, handler] of Object.entries(value)) {
          node.addEventListener(eventName, handler);
        }
      } else if (value === true) {
        node.setAttribute(key, '');
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }
  appendChildren(node, children);
  return node;
}

function appendChildren(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

function fromTemplate(id) {
  const tpl = document.getElementById(id);
  if (!tpl || !(tpl instanceof HTMLTemplateElement)) {
    throw new Error('缺少页面模板：' + id);
  }
  const element = tpl.content.firstElementChild;
  if (!element) throw new Error('页面模板为空：' + id);
  return element.cloneNode(true);
}

function clearInvalid(inputs) {
  for (const input of inputs) {
    if (input) input.removeAttribute('aria-invalid');
  }
}

function markInvalid(input) {
  if (input) input.setAttribute('aria-invalid', 'true');
}

function setFormError(el, message) {
  if (!el) return;
  el.textContent = message ? String(message) : '';
  el.hidden = !message;
}

function normalizePath(pathname) {
  let p = pathname || '/';
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p || '/';
}

function currentStepHref() {
  return location.pathname + location.search + location.hash;
}

const routeLists = new Map();
function rememberRouteList(target) {
  if (target === renderedRoute || !authState.user) return;
  const snapshot = renderedRoute === '/live' ? liveNavigation?.captureList()
    : renderedRoute === '/vod' ? vodNavigation?.captureList()
    : renderedRoute === '/music' ? musicNavigation?.capture()
    : renderedRoute === '/radio' ? radioNavigation?.capture() : null;
  if (snapshot) routeLists.set(renderedRoute, snapshot);
}

function captureAppStep(href = currentStepHref()) {
  const route = normalizePath(href.split(/[?#]/, 1)[0]);
  if (route === '/vod' && renderedRoute === route && vodNavigation) {
    return {v:1, route, href, vod:vodNavigation.capture()};
  }
  if (route === '/radio' && renderedRoute === route && radioNavigation) {
    let radio = null;
    try { radio = radioNavigation.capture(); } catch { radio = null; }
    return {v:1, route, href, radio};
  }
  if (route === '/music' && renderedRoute === route && musicNavigation) {
    let music = null;
    try { music = musicNavigation.capture(); } catch { music = null; }
    return {v:1, route, href, music};
  }
  if (route === '/live' && renderedRoute === '/live' && liveNavigation) {
    let live = null;
    try { live = liveNavigation.capture(); } catch { live = null; }
    return {v: 1, route, href, live};
  }
  return {v: 1, route, href};
}

function backAppOverlay() {
  if(vodNavigation?.backOverlay())return true;
  if(vodNavigation?.backHub?.())return true;
  const fullscreen = document.fullscreenElement || document.webkitFullscreenElement;
  if (fullscreen) {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (typeof exit === 'function') {
      try {
        const result = exit.call(document);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch { /* ignore fullscreen exit failures */ }
      return true;
    }
  }
  const dialogs = document.querySelectorAll('dialog[open]');
  if (dialogs.length) {
    const top = dialogs[dialogs.length - 1];
    try {
      if (typeof top.close === 'function') top.close();
      else top.removeAttribute('open');
    } catch { /* ignore dialog close failures */ }
    return true;
  }
  return false;
}

async function restoreAppStep(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return;
  if (setupRequired === null) return;
  const route = normalizePath(typeof snapshot.route === 'string' ? snapshot.route : '');
  if (!route || normalizePath(location.pathname) !== route) return;
  rememberRouteList(route);
  const seq = ++navigationRestoreSeq;
  if (route === '/vod') {
    if(renderedRoute !== route) renderRoute({fromHistory:true, vodSnapshot:snapshot.vod});
    const target=vodNavigation;
    if(!target || !snapshot.vod)return;
    if(snapshot.vod.catalogActive)await target.ready;
    if(target===vodNavigation && seq===navigationRestoreSeq)await target.restore(snapshot.vod);
    return;
  }
  if (route === '/radio') {
    if (!authState.user || !authState.csrfToken) {
      renderRoute({fromHistory: true});
      return;
    }
    if (renderedRoute === '/radio' && radioNavigation) {
      try { await radioNavigation.restore(snapshot.radio || null); } catch { /* keep page usable */ }
      return;
    }
    if (seq !== navigationRestoreSeq) return;
    renderRoute({fromHistory: true, radioSnapshot: snapshot.radio || null});
    return;
  }
  if (route === '/music') {
    if (!authState.user || !authState.csrfToken) {
      renderRoute({fromHistory: true});
      return;
    }
    if (renderedRoute === '/music' && musicNavigation) {
      try { await musicNavigation.restore(snapshot.music || null); } catch { /* keep page usable */ }
      return;
    }
    if (seq !== navigationRestoreSeq) return;
    renderRoute({fromHistory: true, musicSnapshot: snapshot.music || null});
    return;
  }
  if (route === '/live') {
    if (!authState.user || !authState.csrfToken) {
      renderRoute({fromHistory: true});
      return;
    }
    if (renderedRoute === '/live' && liveNavigation) {
      try { await liveNavigation.restore(snapshot.live || null); } catch { /* keep page usable */ }
      return;
    }
    if (seq !== navigationRestoreSeq) return;
    renderRoute({fromHistory: true, liveSnapshot: snapshot.live || null});
    return;
  }
  if (renderedRoute !== route) renderRoute({fromHistory: true});
}

function ensureStepHistory() {
  if (!stepHistory) {
    stepHistory = createStepHistory({
      capture: captureAppStep,
      captureDeparture: href => {
        const route = normalizePath(href.split(/[?#]/, 1)[0]);
        return route === renderedRoute && (route === '/music' || route === '/radio')
          ? captureAppStep(href)
          : null;
      },
      restore: restoreAppStep,
      backOverlay: backAppOverlay,
    });
  }
  return stepHistory;
}

function resetStepHistory() {
  if (stepHistory) stepHistory.reset();
}

function recordCurrentStep() {
  if (stepHistory) stepHistory.replace();
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function formatNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return Math.round(n).toLocaleString('zh-CN');
}

function toDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return toDate(numeric);
    const d = new Date(trimmed);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

let dateTimeFormatter = null;
try {
  dateTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
} catch {
  dateTimeFormatter = null;
}

function formatDateTime(value) {
  const d = toDate(value);
  if (!d) return '—';
  if (dateTimeFormatter) {
    try { return dateTimeFormatter.format(d); } catch { /* fall through */ }
  }
  return d.toLocaleString();
}

function formatSourceFormat(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (raw === 'm3u' || raw === 'm3u8') return 'M3U';
  if (raw === 'txt') return 'TXT';
  return raw ? raw.toUpperCase() : '—';
}

function inputKindLabel(value) {
  switch (value) {
    case 'url': return '远程 URL';
    case 'text': return '粘贴文本';
    case 'upload': return '上传文件';
    case 'builtin': return '内置种子';
    default: return value ? String(value) : '未知';
  }
}

function lastStatusLabel(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  switch (raw.toLowerCase()) {
    case '': return '未刷新';
    case 'ok': case 'success': case 'ready': return '成功';
    case 'error': case 'failed': case 'fail': return '失败';
    case 'pending': case 'refreshing': return '处理中';
    default: return raw;
  }
}

function roleLabel(role) {
  if (role === 'admin') return '管理员';
  if (role === 'user') return '普通用户';
  return role ? String(role) : '未知';
}

function initialOf(value) {
  const chars = Array.from(String(value || '').trim());
  return chars.length ? chars[0].toUpperCase() : '?';
}

function shortId(value) {
  const s = String(value || '');
  return s.length > 16 ? s.slice(0, 10) + '…' + s.slice(-4) : s || '—';
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KiB';
  return (n / (1024 * 1024)).toFixed(2) + ' MiB';
}

function safeLogoUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed, window.location.origin);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
  } catch { /* invalid URL */ }
  return '';
}

/* ------------------------------- 偏好默认值 ------------------------------- */

const PREFS_VERSION = 1;

function defaultPrefs() {
  return {
    version: PREFS_VERSION,
    favorites: [],
    lastSourceId: null,
    lastChannelKey: null,
    volume: 1,
    muted: false,
  };
}

function channelKeyOf(channel) {
  if(channel?.libraryKey)return channel.libraryKey;
  return String(channel && channel.group !== undefined ? channel.group : '') + '::' +
    String(channel && channel.title !== undefined ? channel.title : '');
}

/* ------------------------------- 全局状态 ------------------------------- */

let setupRequired = null;
let authState = { user: null, csrfToken: null, expiresAt: null };
const liveCatalogCache = createLiveCatalogCache({getStorage: () => window.sessionStorage});
let viewCleanup = null;
let bootToken = 0;
let logoutInFlight = false;
let hppCenterModulePromise = null;
let stepHistory = null;
let liveNavigation = null;
let renderedRoute = null, vodNavigation = null;
let navigationRestoreSeq = 0;
let radioNavigation = null;
let musicNavigation = null;
let pendingMusicLyrics = false;
let pendingMusicAction = null;
const musicPreferences = createMusicPreferences();
function openMusicAction(action) {
  if (action?.type !== 'song' && !supportsMusicEntry(action?.platform || '', action?.type)) {
    showToast('当前平台暂不支持该入口');
    return;
  }
  if (normalizePath(location.pathname) === '/music' && musicNavigation) {
    if (action.type === 'song') return musicNavigation.openSongDetail?.(action.track, action.trigger);
    return musicNavigation.openSearchFor?.(action);
  }
  pendingMusicAction = action;
  navigate('/music');
}
async function resolveAlternateMusicSource(item) {
  const normalized = value => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!normalized(item.title) || !normalized(item.artist)) return null;
  const params = new URLSearchParams({ q: item.title + ' ' + item.artist, type: 'music', page: '1' });
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timeout = controller ? window.setTimeout(() => controller.abort(), 8000) : 0;
  let result;
  try {
    result = await apiRequest('/api/music/search?' + params, {
      redirectOn401: false,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } finally {
    if (timeout) window.clearTimeout(timeout);
  }
  for (const candidate of (Array.isArray(result?.items) ? result.items : []).slice(0, 12)) {
    const alternate = buildMusicItem(candidate);
    if (alternate && alternate.id !== item.id && alternate.sourceId !== item.sourceId
      && isSameMusicRecording(item, alternate)) return alternate;
  }
  return null;
}
let audioSession = null;
let audioLibrary = null;
let musicLibrary = null;
let musicCollections = null;
let musicEntityLikes = null;
let audioDockCleanup = null;
let audioVideoOwnershipBound = false;
let activeVideoStop = null;

function loadHppCenterModule() {
  if (!hppCenterModulePromise) {
    hppCenterModulePromise = import('./hpp-center.js').catch((error) => {
      hppCenterModulePromise = null;
      throw error;
    });
  }
  return hppCenterModulePromise;
}

function disposeAudioLibrary() {
  try { audioLibrary?.destroy?.(); } catch { /* ignore library cleanup */ }
  audioLibrary = null;
  try { musicLibrary?.destroy?.(); } catch { /* ignore music library cleanup */ }
  musicLibrary = null;
  try { musicCollections?.destroy?.(); } catch { /* ignore music collection cleanup */ }
  musicCollections = null;
  try { musicEntityLikes?.destroy?.(); } catch { /* ignore music entity like cleanup */ }
  musicEntityLikes = null;
}

function disposeAudio() {
  disposeAudioLibrary();
  try { audioDockCleanup?.destroy?.(); } catch { /* ignore dock cleanup */ }
  audioDockCleanup = null;
  try { audioSession?.destroy?.(); } catch { /* ignore audio cleanup */ }
  audioSession = null;
}

function ensureAudioSession() {
  if (audioSession) return audioSession;
  audioSession = createAudioSession({
    getPreferences: musicPreferences.get,
    resolveAlternateSource: resolveAlternateMusicSource,
    resolveStream: (item, {streamId, leaseId, signal} = {}) => apiRequest('/api/play', {
      method: 'POST',
      redirectOn401: false,
      signal,
      body: {
        audioType: item.type,
        itemId: item.id,
        ...(streamId ? {streamId} : {}),
        ...(leaseId ? {leaseId} : {}),
      },
    }),
    releaseLease: (leaseId, {keepalive = false} = {}) => apiRequest('/api/play/stop', {
      method: 'POST',
      redirectOn401: false,
      keepalive,
      body: {leaseId},
    }),
    renewLease: leaseId => apiRequest('/api/play/renew', {
      method: 'POST',
      redirectOn401: false,
      body: {leaseId},
    }),
    onPlaybackStarted: kind => reportPlaybackStart(kind),
    onBeforePlay: async () => {
      // Starting unified audio is the symmetric half of media mutex: stop the
      // active video controller and release its lease before resolving audio.
      try { await activeVideoStop?.(); } catch { /* keep audio control available */ }
      window.dispatchEvent(new CustomEvent('mytv:audio-will-play'));
    },
    getHls: () => window.Hls || null,
    ...(typeof document !== 'undefined' ? {document} : {}),
  });
  return audioSession;
}

function ensureAudioLibrary() {
  if (audioLibrary) return audioLibrary;
  if (!accountSync || !authState.user) return null;
  const session = ensureAudioSession();
  audioLibrary = createAudioLibrary({ sync: accountSync, session });
  try {
    const state = session.getState?.();
    if (!state || !Array.isArray(state.queue) || state.queue.length === 0) {
      const result = audioLibrary.restoreQueue?.();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    }
  } catch { /* queue restoration is optional */ }
  return audioLibrary;
}

function ensureMusicLibrary() {
  if (musicLibrary) return musicLibrary;
  if (!accountSync || !authState.user) return null;
  const session = ensureAudioSession();
  musicLibrary = createAudioLibrary({
    sync: accountSync,
    session,
    kinds: { favorite: 'musicFav', recent: 'musicRecent', queue: 'musicQueue' },
    types: ['music'],
  });
  try {
    const state = session.getState?.();
    if (!state || !Array.isArray(state.queue) || state.queue.length === 0) {
      const result = musicLibrary.restoreQueue?.();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    }
  } catch { /* queue restoration is optional */ }
  return musicLibrary;
}

function ensureMusicCollections() {
  if (musicCollections) return musicCollections;
  if (!accountSync || !authState.user) return null;
  musicCollections = createMusicCollections({ sync: accountSync, api: apiRequest });
  return musicCollections;
}

function ensureMusicEntityLikes() {
  if (musicEntityLikes) return musicEntityLikes;
  if (!accountSync || !authState.user) return null;
  musicEntityLikes = createMusicEntityLikes({ sync: accountSync });
  return musicEntityLikes;
}

function ensureDockLibrary(audioKind) {
  if (audioKind === 'radio') return ensureAudioLibrary();
  if (audioKind === 'music') return ensureMusicLibrary();
  return null;
}

function ensureAudioDock() {
  if (audioDockCleanup) return;
  const root = document.getElementById('audio-dock-root');
  if (!root) return;
  ensureAudioLibrary();
  bindVideoPlaybackOwnership();
  audioDockCleanup = mountAudioDock(root, h, ensureAudioSession(), {
    getLibrary: ensureDockLibrary,
    onOpenSongDetail: (track, trigger) => openMusicAction({ type: 'song', track, trigger }),
    onOpen: () => {
      let current = null;
      try { current = ensureAudioSession().getState?.().current || null; } catch { current = null; }
      const target = current && current.type === 'music' ? '/music' : '/radio';
      if (normalizePath(location.pathname) !== target) navigate(target);
    },
    onLyrics: () => {
      const route = normalizePath(location.pathname);
      if (route === '/music' && musicNavigation) {
        try { return Boolean(musicNavigation.toggleLyrics?.()); } catch { return false; }
      }
      pendingMusicLyrics = true;
      navigate('/music');
      const opened = Boolean(musicNavigation && musicNavigation.isLyricsOpen?.());
      if (!opened) pendingMusicLyrics = false;
      return opened;
    },
    loadLyrics: (trackId) => apiRequest('/api/music/lyric/' + encodeURIComponent(trackId)),
  });
}

function bindVideoPlaybackOwnership() {
  if (audioVideoOwnershipBound || typeof document === 'undefined') return;
  audioVideoOwnershipBound = true;
  document.addEventListener('playing', event => {
    const target = event && event.target;
    if (!target || String(target.tagName || '').toUpperCase() !== 'VIDEO') return;
    void Promise.resolve(audioSession?.suspendForVideo?.()).catch(() => {});
  }, true);
}

function clearAuth({preserveLiveCatalog = false} = {}) {
  if (!preserveLiveCatalog) liveCatalogCache.clear();
  resetSessionCatalogScope();
  resetPlaybackBaseline();
  resetSourceMemory();
  routeLists.clear();
  if (stepHistory) stepHistory.reset();
  remoteControl?.dispose(); remoteControl=null; startReminders(null);
  disposeAudio();
  accountSync?.close(); accountSync=null;
  authState = { user: null, csrfToken: null, expiresAt: null };
  syncAiAuth(false);
}

async function applyAuthPayload(data, {freshSession = false} = {}) {
  if (!data || typeof data !== 'object' || !data.user || typeof data.user !== 'object' ||
      typeof data.csrfToken !== 'string' || !data.csrfToken) {
    throw new ApiError(0, 'invalid_response', '服务端返回了无法识别的登录信息，请稍后重试。');
  }
  const previousUserId = authState.user?.id || null;
  if (previousUserId && previousUserId !== data.user.id) disposeAudio();
  if (freshSession || previousUserId !== data.user.id) {
    routeLists.clear();
    resetStepHistory();
  }
  accountSync?.close();
  disposeAudioLibrary();
  if (authState.user?.id !== data.user.id) resetSourceMemory();
  authState = {
    user: data.user,
    csrfToken: data.csrfToken,
    expiresAt: data.expiresAt !== undefined ? data.expiresAt : null,
  };
  if (freshSession) liveCatalogCache.clear();
  liveCatalogCache.setSession(authState.user.id, authState.expiresAt);
  if (freshSession) resetSessionCatalogScope();
  setSessionCatalogScope(authState.user.id, authState.expiresAt);
  initHealth(apiRequest);
  const session=authState;
  accountSync=null;
  const store=await openSync(apiRequest,data.user.id,()=>{if(session===authState)handleUnauthorized()});
  if(session!==authState)store.close();
  else {accountSync=store; startReminders(store);remoteControl?.dispose();remoteControl=createRemote(h,apiRequest,navigate,showToast);}
  syncAiAuth(Boolean(authState.user));
  ensureAudioDock();
}

function cleanupView() {
  const fn = viewCleanup;
  viewCleanup = null;
  if (typeof fn === 'function') {
    try { fn(); } catch { /* 忽略清理异常，避免阻塞路由 */ }
  }
}

/* ------------------------------- 全局 Toast ------------------------------- */

function showToast(message, kind = 'info') {
  const container = document.getElementById('toast-root');
  if (!container) return;
  const toast = h('div', {
    class: 'toast is-' + kind,
    role: kind === 'error' ? 'alert' : 'status',
  }, String(message));
  container.append(toast);
  window.setTimeout(() => {
    toast.classList.add('is-leaving');
    window.setTimeout(() => toast.remove(), 240);
  }, 4200);
}

/* ------------------------------- API 客户端 ------------------------------- */

const STATUS_FALLBACK = {
  400: '请求参数有误，请检查后重试。',
  401: '登录已失效，请重新登录。',
  403: '没有权限执行此操作。',
  404: '请求的资源不存在。',
  405: '请求方法不支持。',
  409: '操作发生冲突，请刷新后重试。',
  413: '提交的内容过大。',
  429: '请求过于频繁或已达用量上限，请稍后再试。',
  500: '服务器内部错误，请稍后重试。',
  502: '服务暂时不可用，请稍后重试。',
  503: '服务暂时不可用，请稍后重试。',
  504: '服务暂时不可用，请稍后重试。',
};

const PUBLIC_AUTH_PATHS = new Set(['/api/auth/login', '/api/auth/setup']);

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message || '请求失败');
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * 统一请求封装。
 * - 同源 cookie 自动携带（credentials: 'same-origin'）
 * - 非 GET 调用（login/setup 除外）自动附加内存中的 X-CSRF-Token
 * - 非 2xx 统一抛出 ApiError（message 为服务端 error.message，或中文兜底）
 * - 401 默认清理登录状态并回登录页
 */
function abortedRequestError(signal) {
  const reason = signal && signal.reason;
  if (reason && reason.name === 'AbortError') return reason;
  try {
    return new DOMException('请求已取消', 'AbortError');
  } catch {
    const error = new Error('请求已取消');
    error.name = 'AbortError';
    return error;
  }
}

function reportPlaybackStart(kind) {
  // radio / music are the unified audio session's own kinds; only video kinds
  // (live/vod/hpp/hghub) may suspend audio.
  if (kind !== 'radio' && kind !== 'music' && audioSession) {
    void Promise.resolve(audioSession.suspendForVideo?.()).catch(() => {});
  }
  void apiRequest('/api/play/started', {method:'POST', body:{kind}, redirectOn401:false}).catch(() => {});
}

async function apiRequest(path, options = {}) {
  const session = authState;
  const method = String(options.method || 'GET').toUpperCase();
  const redirectOn401 = options.redirectOn401 !== false;
  const headers = { Accept: 'application/json' };
  const init = { method, keepalive:Boolean(options.keepalive), credentials: 'same-origin', headers };
  if (options.signal !== undefined) init.signal = options.signal;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' &&
      !PUBLIC_AUTH_PATHS.has(path) && authState.csrfToken) {
    headers['X-CSRF-Token'] = authState.csrfToken;
  }
  if (method === 'POST' && /^\/api\/hghub\/(?:home|categories|detail)$/.test(path)) {
    try {
      if (new Headers(options.headers || {}).get('X-MyTV-Refresh') === '1') {
        headers['X-MyTV-Refresh'] = '1';
      }
    } catch { /* Ignore caller headers that cannot be parsed. */ }
  }

  // Any non-audio /api/play request is a video lease. Release audio first so
  // concurrency slots and playback ownership never overlap.
  if (method === 'POST' && path === '/api/play' && audioSession && options.body &&
      typeof options.body === 'object' && !options.body.audioType) {
    try {
      await Promise.race([
        Promise.resolve(audioSession.suspendForVideo?.()),
        new Promise(resolve => setTimeout(resolve, 1200)),
      ]);
    } catch { /* video play remains available even if audio teardown fails */ }
  }

  let response;
  try {
    response = await fetch(path, init);
  } catch (err) {
    if ((err && err.name === 'AbortError') || (options.signal && options.signal.aborted)) {
      throw abortedRequestError(options.signal);
    }
    throw new ApiError(0, 'network_error', '网络连接失败，请检查网络后重试。');
  }

  let data = null;
  try {
    if (response.status !== 204) {
      const contentType = response.headers.get('content-type') || '';
      if (contentType.includes('json')) {
        data = await response.json();
      } else {
        const text = await response.text();
        if (text) {
          try { data = JSON.parse(text); } catch { data = null; }
        }
      }
    }
  } catch (err) {
    if ((err && err.name === 'AbortError') || (options.signal && options.signal.aborted)) {
      throw abortedRequestError(options.signal);
    }
    data = null;
  }
  if (options.signal && options.signal.aborted) throw abortedRequestError(options.signal);

  if (!response.ok) {
    const errObj = (data && typeof data === 'object' && data.error && typeof data.error === 'object')
      ? data.error : {};
    const message = (typeof errObj.message === 'string' && errObj.message.trim())
      ? errObj.message.trim()
      : (STATUS_FALLBACK[response.status] || '请求失败（HTTP ' + response.status + '），请稍后重试。');
    if (response.status === 401 && redirectOn401 && authState === session) handleUnauthorized();
    throw new ApiError(
      response.status,
      typeof errObj.code === 'string' ? errObj.code : 'http_error',
      message,
      errObj.details,
    );
  }

  if (authState === session && ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) {
    if (/^\/api\/admin\/sources(?:$|\/(?!preview$))/.test(path)) liveCatalogCache.invalidate();
    if (/^\/api\/(?:admin\/(?:vod-sources|radio\/sources|integrations\/tmdb|source-config\/import)|music\/playlists)(?:\/|$)/.test(path)) {
      clearSessionCatalogCaches();
    }
  }
  return data === null ? {} : data;
}

function handleUnauthorized() {
  if (!authState.user && location.pathname === '/login') return;
  cleanupView();
  clearAuth();
  if (setupRequired) return;
  history.replaceState(null, '', '/login');
  resetStepHistory();
  renderRoute();
}

/* ------------------------------- Boot / 路由 ------------------------------- */

const appRoot = document.getElementById('app');

function renderBootScreen(text, isError = false, retry = null) {
  const brand = h('div', { class: 'boot-brand' },
    h('span', { class: 'brand-mark', 'aria-hidden': 'true' }, h('span', { class: 'brand-tri' })),
    h('span', {}, APP_NAME),
  );
  const children = [brand, h('p', { class: 'boot-title' }, isError ? '暂时无法连接到服务' : (text || '正在加载…'))];
  if (isError) {
    children.push(h('p', {}, text || '请检查网络后重试。'));
    if (retry) {
      const button = h('button', { type: 'button', class: 'btn btn-soft' }, '重试');
      button.addEventListener('click', () => { button.disabled = true; retry(); });
      children.push(h('div', { class: 'boot-actions' }, button));
    }
  } else {
    children.push(h('span', { class: 'spinner', 'aria-hidden': 'true' }));
  }
  appRoot.replaceChildren(h('div', {
    class: 'boot-screen', role: isError ? 'alert' : 'status', 'aria-live': 'polite',
  }, ...children));
}

function renderBootFailure(message) {
  renderBootScreen(message || '无法连接到服务，请稍后重试。', true, () => { void boot(); });
}

async function boot() {
  initPwa();
  initAi({ request: apiRequest });
  const token = ++bootToken;
  cleanupView();
  setupRequired = null;
  clearAuth({preserveLiveCatalog: !authState.user});
  renderBootScreen('正在加载…');

  let status;
  try {
    status = await apiRequest('/api/auth/setup-status', { redirectOn401: false });
  } catch (err) {
    if (token !== bootToken) return;
    renderBootFailure(err && err.message ? err.message : '无法连接到服务，请稍后重试。');
    return;
  }
  if (token !== bootToken) return;
  setupRequired = Boolean(status && status.setupRequired);
  if (setupRequired) liveCatalogCache.clear();

  if (!setupRequired) {
    try {
      const me = await apiRequest('/api/me', { redirectOn401: false });
      if (token !== bootToken) return;
      await applyAuthPayload(me);
    } catch (err) {
      if (token !== bootToken) return;
      if (err instanceof ApiError && err.status === 401) {
        clearAuth();
      } else {
        renderBootFailure(err && err.message ? err.message : '无法加载登录状态，请稍后重试。');
        return;
      }
    }
  }

  if (token !== bootToken) return;
  ensureStepHistory();
  renderRoute();
  recordCurrentStep();
}

function navigate(path, options = {}) {
  const target = typeof path === 'string' && path.startsWith('/') ? path : '/live';
  const current = currentStepHref();
  if (current === target) {
    if (options.replace && stepHistory) stepHistory.replace();
    if (!options.replace && ['/live', '/vod', '/music', '/radio'].includes(renderedRoute)) return;
    renderRoute();
    return;
  }
  rememberRouteList(normalizePath(target.split(/[?#]/, 1)[0]));
  const steps = ensureStepHistory();
  if (options.replace) {
    history.replaceState(null, '', target);
    steps.reset();
    if (!options.preserveScroll) window.scrollTo(0, 0);
    renderRoute();
    steps.replace();
    return;
  }
  // Checkpoint the origin before the operation, then record the new state after it.
  steps.replace();
  history.pushState(null, '', target);
  if (!options.preserveScroll) window.scrollTo(0, 0);
  renderRoute();
  steps.push();
}

function renderRoute(options = {}) {
  if(authState.user && !accountSync)return;
  cleanupView();
  renderedRoute = null;
  if (setupRequired === null) return; // boot 仍在进行，完成后会再次调用

  let path = normalizePath(location.pathname);
  if (path !== location.pathname) {
    history.replaceState(null, '', path);
    resetStepHistory();
  }

  if (setupRequired) {
    if (path !== '/setup') { history.replaceState(null, '', '/setup'); resetStepHistory(); }
    renderedRoute = '/setup';
    renderSetupPage();
    return;
  }

  if (!authState.user || !authState.csrfToken) {
    if (path !== '/login') { history.replaceState(null, '', '/login'); resetStepHistory(); }
    renderedRoute = '/login';
    renderLoginPage();
    return;
  }

  if (path === '/login' || path === '/setup') {
    history.replaceState(null, '', '/live');
    resetStepHistory();
    renderedRoute = '/live';
    renderLivePage();
    return;
  }
  renderedRoute = path;
  if (path === '/admin') {
    if (authState.user.role === 'admin') renderAdminPage();
    else renderForbiddenPage();
    return;
  }
  if (path === '/music') {
    document.title = '音乐 · MyTV';
    const main = h('main', {class:'music-page',id:'main-content'});
    appRoot.replaceChildren(renderTopbar('music'), main);
    const session = ensureAudioSession();
    const mount = mountMusic(main, h, apiRequest, session, {
      preferences: musicPreferences,
      steps: ensureStepHistory(),
      initial: options.musicSnapshot || routeLists.get('/music') || null,
      library: ensureMusicLibrary(),
      collections: ensureMusicCollections(),
      entityLikes: ensureMusicEntityLikes(),
      onLyricsChange: open => { audioDockCleanup?.setLyricsOpen?.(open); },
      onLyricsFocusReturn: () => {
        if (normalizePath(location.pathname) === '/music') audioDockCleanup?.focusLyricsButton?.();
      },
    });
    musicNavigation = mount;
    if (pendingMusicAction) {
      const action = pendingMusicAction;
      pendingMusicAction = null;
      Promise.resolve().then(() => openMusicAction(action)).catch(() => {});
    }
    if (pendingMusicLyrics) {
      pendingMusicLyrics = false;
      try { mount.openLyrics?.(); } catch { /* keep the music page usable */ }
    }
    viewCleanup = () => {
      if (musicNavigation === mount) musicNavigation = null;
      audioDockCleanup?.setLyricsOpen?.(false);
      try { mount.destroy?.(); } catch { /* keep navigation usable */ }
    };
    return;
  }
  if (path === '/radio') {
    document.title = '电台 · MyTV';
    const main = h('main', {class:'radio-page',id:'main-content'});
    appRoot.replaceChildren(renderTopbar('radio'), main);
    const session = ensureAudioSession();
    const mount = mountRadio(main, h, apiRequest, session, {
      steps: ensureStepHistory(),
      initial: options.radioSnapshot || routeLists.get('/radio') || null,
      library: ensureAudioLibrary(),
    });
    radioNavigation = mount;
    viewCleanup = () => {
      if (radioNavigation === mount) radioNavigation = null;
      try { mount.destroy?.(); } catch { /* keep navigation usable */ }
    };
    return;
  }
  if (path === '/vod') {
    document.title = '点播 · MyTV';
    const main = h('main', {class:'cinema',id:'main-content'});
    appRoot.replaceChildren(renderTopbar('vod'), main);
    const rememberedList = options.fromHistory ? null : routeLists.get('/vod');
    const catalog = {steps:ensureStepHistory(), isAdmin:authState.user.role === 'admin',
      deferInitialRender:Boolean(options.vodSnapshot || rememberedList)};
    let hubVisible = false;
    let syncHubVisibility = () => {};
    catalog.showHub = visible => {
      hubVisible = Boolean(visible);
      syncHubVisibility();
    };
    catalog.reportVodStart = () => reportPlaybackStart('vod');
    vodNavigation=catalog;
    const vodCleanup = mountVod(main,h,apiRequest,authState.user.id,accountSync,catalog);
    const hppRoot = h('section', {class:'hpp-center hpp-vod-entry',id:'hpp-vod-panel'});
    const hppPlayerRoot = h('section', {class:'hpp-vod-player',id:'hpp-vod-player',hidden:true});
    catalog.playerRoot = hppPlayerRoot;
    const picker = main.querySelector('.vod-source-picker');
    if (picker) (main.querySelector('.vtabs') || picker).after(hppPlayerRoot, hppRoot);
    else main.append(hppRoot, hppPlayerRoot);
    const hppPlayer = createHppVodPlayer(hppPlayerRoot, h, {
      onPlaying: () => reportPlaybackStart('hpp'),
      onProgress: (context, progress) => catalog.library?.recordPlayback?.(context, progress),
    });
    const stopVodForAudio = async () => {
      hppPlayer.destroy();
      try { await catalog.stopVodForHub?.(); } catch { /* keep audio control available */ }
      try { await catalog.stopHub?.(); } catch { /* keep audio control available */ }
    };
    activeVideoStop = stopVodForAudio;
    const privateZone = main.querySelector('.vprivate');
    const remoteCatalog = h('section', {class:'hghub-entry',hidden:true});
    hppRoot.after(remoteCatalog);
    const stageRoot = h('section', {class:'hghub-stage'});
    (picker || hppRoot).before(stageRoot);
    const register = key => fn => {
      catalog[key] = fn;
      return () => { if (catalog[key] === fn) delete catalog[key]; };
    };
    let releaseRemote = null;
    syncHubVisibility = () => {
      stageRoot.hidden = remoteCatalog.hidden = !hubVisible || Boolean(privateZone && !privateZone.hidden);
    };
    const hideHpp = () => {
      const privateActive = Boolean(privateZone && !privateZone.hidden);
      syncHubVisibility();
      if (privateActive) {
        releaseRemote?.();
        releaseRemote = null;
      } else if (!releaseRemote) {
        releaseRemote = mountHgHubPanel(remoteCatalog, {
          h, apiRequest, stageRoot, isAdmin:catalog.isAdmin,
          onPlaying:() => reportPlaybackStart('hghub'),
          onProviders:(providers, select) => catalog.setHubProviders?.(providers, select),
          onDetailActions:catalog.hgActions, onLibraryBack:() => catalog.returnToLibrary?.(),
          registerBack:fn => register('backHub')(() => hubVisible && !stageRoot.hidden && fn()), registerOpen:register('hgReopen'), registerStop:register('stopHub'),
          onStart:() => { hppPlayer.destroy(); catalog.stopVodForHub?.(); }
        });
      }
      hppRoot.hidden = !catalog.active || Boolean(privateZone && !privateZone.hidden);
      if (hppRoot.hidden) {
        const panel = hppRoot.querySelector('details');
        if (panel) panel.open = false;
        hppPlayer.destroy();
      }
    };
    catalog.update = hideHpp;
    const privateObserver = new MutationObserver(hideHpp);
    if (privateZone) privateObserver.observe(privateZone,{attributes:true,attributeFilter:['hidden']});
    hideHpp();
    let hppCatalogCleanup = null;
    let hppDisposed = false;
    const onHppPageHide = () => {
      hppPlayer.destroy({keepalive:true});
    };
    window.addEventListener('pagehide', onHppPageHide);
    catalog.ready=loadHppCenterModule().then(({mountHppCatalog}) => {
      if (hppDisposed || !hppRoot.isConnected) return;
      hppCatalogCleanup = mountHppCatalog(hppRoot, {
        catalog,
        h,
        apiRequest,
        library: catalog.library,
        sync: accountSync,
        onSessionReset: () => hppPlayer.destroy(),
        onPlay: (selected, context) => { catalog.stopHub?.(); return hppPlayer.play(selected, context); },
      });
    }).catch(() => {
      if (!hppDisposed && hppRoot.isConnected) {
        catalog.setPlugins([], () => location.reload());
      }
    });
    viewCleanup = () => {
      if (activeVideoStop === stopVodForAudio) activeVideoStop = null;
      vodNavigation=null;
      privateObserver.disconnect();
      releaseRemote?.();
      hppDisposed = true;
      window.removeEventListener('pagehide', onHppPageHide);
      try { hppCatalogCleanup?.(); } catch { /* ignore */ }
      hppPlayer.destroy();
      try { vodCleanup?.(); } catch { /* ignore */ }
    };
    if (rememberedList) void catalog.restore(rememberedList).then(() => {
      if (vodNavigation === catalog) recordCurrentStep();
    }).catch(() => {});
    return;
  }
  if (path !== '/live') {
    history.replaceState(null, '', '/live');
    resetStepHistory();
  }
  renderedRoute = '/live';
  renderLivePage(options.liveSnapshot || (!options.fromHistory && routeLists.get('/live')) || null);
}

/* ------------------------------- 顶栏 / 退出 ------------------------------- */

function renderTopbar(active) {
  const bar = fromTemplate('tpl-topbar');
  const user = authState.user;

  const chip = byId('topbar-user', bar);
  if (user) {
    const username = typeof user.username === 'string' && user.username ? user.username : '用户';
    chip.replaceChildren(
      h('span', { class: 'user-avatar', 'aria-hidden': 'true' }, initialOf(username)),
      h('span', { class: 'user-name' }, username),
      h('span', {
        class: 'role-badge ' + (user.role === 'admin' ? 'role-admin' : 'role-user'),
        title: '当前角色',
      }, roleLabel(user.role)),
    );
    chip.title = username + ' · ' + roleLabel(user.role);
  } else {
    chip.hidden = true;
  }

  const adminLink = byId('nav-admin', bar);
  if (adminLink) {
    if (user && user.role === 'admin') adminLink.hidden = false;
    else adminLink.remove();
  }

  if (active === 'vod') {
    const vodLink = byId('nav-vod',bar);
    vodLink.classList.add('is-active');
    vodLink.setAttribute('aria-current','page');
  }
  if (active === 'radio') {
    const radioLink = byId('nav-radio',bar);
    if (radioLink) {
      radioLink.classList.add('is-active');
      radioLink.setAttribute('aria-current','page');
    }
  }
  if (active === 'music') {
    const musicLink = byId('nav-music',bar);
    if (musicLink) {
      musicLink.classList.add('is-active');
      musicLink.setAttribute('aria-current','page');
    }
  }
  const liveLink = byId('nav-live', bar);
  if (active === 'live' && liveLink) {
    liveLink.classList.add('is-active');
    liveLink.setAttribute('aria-current', 'page');
  }
  if (active === 'admin' && adminLink && adminLink.isConnected) {
    adminLink.classList.add('is-active');
    adminLink.setAttribute('aria-current', 'page');
  }

  const remoteButton=byId("nav-remote",bar);
  if(remoteButton&&remoteControl){remoteButton.textContent=remoteControl.label();remoteButton.onclick=remoteControl.open;}
  const logoutBtn = byId('logout-btn', bar);
  if (logoutBtn) logoutBtn.addEventListener('click', handleLogoutClick);
  return bar;
}

function finishLogout() {
  cleanupView();
  clearAuth();
  if (location.pathname !== '/login') history.replaceState(null, '', '/login');
  resetStepHistory();
  renderRoute();
}

async function handleLogoutClick(event) {
  if (logoutInFlight) return;
  logoutInFlight = true;
  const button = event.currentTarget;
  const previousLabel = button.textContent;
  button.disabled = true;
  button.textContent = '退出中…';
  try {
    window.dispatchEvent(new Event("mytv:save"));
    try {
      await Promise.race([
        Promise.resolve(audioSession?.stop?.()),
        new Promise(r=>setTimeout(r,800)),
      ]);
    } catch { /* logout must still clear local playback */ }
    await Promise.race([accountSync?.flush(),new Promise(r=>setTimeout(r,1200))]);
    await apiRequest('/api/auth/logout', { method: 'POST', redirectOn401: false });
    finishLogout();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      finishLogout();
    } else {
      showToast('退出登录失败：' + (err && err.message ? err.message : '请稍后重试'), 'error');
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = previousLabel;
      }
    }
  } finally {
    logoutInFlight = false;
  }
}

/* ------------------------------- 登录 / 初始化页面 ------------------------------- */

function authLayoutTitle(text) {
  document.title = text + ' · ' + APP_NAME;
}

function renderLoginPage() {
  authLayoutTitle('登录');
  const root = fromTemplate('tpl-login');
  appRoot.replaceChildren(root);
  const form = byId('login-form', root);
  const usernameInput = byId('login-username', root);
  const passwordInput = byId('login-password', root);
  const submitBtn = byId('login-submit', root);
  const errorEl = byId('login-error', root);
  let busy = false;

  function fail(message, focusEl) {
    setFormError(errorEl, message);
    if (focusEl) focusEl.focus();
  }

  function setBusy(on) {
    busy = on;
    submitBtn.disabled = on;
    submitBtn.textContent = on ? '登录中…' : '登录';
    if (on) form.setAttribute('aria-busy', 'true');
    else form.removeAttribute('aria-busy');
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    setFormError(errorEl, '');
    clearInvalid([usernameInput, passwordInput]);
    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    if (!username) {
      markInvalid(usernameInput);
      fail('请输入用户名。', usernameInput);
      return;
    }
    if (!password) {
      markInvalid(passwordInput);
      fail('请输入密码。', passwordInput);
      return;
    }
    setBusy(true);
    try {
      const data = await apiRequest('/api/auth/login', {
        method: 'POST',
        body: { username, password },
        redirectOn401: false,
      });
      await applyAuthPayload(data, {freshSession: true});
      setupRequired = false;
      navigate('/live', { replace: true });
    } catch (err) {
      if (!root.isConnected) return;
      setBusy(false);
      const message = err && err.message ? err.message : '登录失败，请稍后重试。';
      setFormError(errorEl, message);
      passwordInput.focus();
      passwordInput.select();
    }
  });

  try { usernameInput.focus(); } catch { /* ignore */ }
}

function renderSetupPage() {
  authLayoutTitle('初始化');
  const root = fromTemplate('tpl-setup');
  appRoot.replaceChildren(root);
  const form = byId('setup-form', root);
  const codeInput = byId('setup-code', root);
  const usernameInput = byId('setup-username', root);
  const passwordInput = byId('setup-password', root);
  const confirmInput = byId('setup-confirm', root);
  const submitBtn = byId('setup-submit', root);
  const errorEl = byId('setup-error', root);
  const refreshBtn = byId('setup-refresh-status', root);
  let busy = false;
  let refreshing = false;

  function setBusy(on) {
    busy = on;
    submitBtn.disabled = on;
    submitBtn.textContent = on ? '正在创建管理员…' : '创建管理员并进入';
    if (on) form.setAttribute('aria-busy', 'true');
    else form.removeAttribute('aria-busy');
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    setFormError(errorEl, '');
    clearInvalid([codeInput, usernameInput, passwordInput, confirmInput]);
    const setupCode = codeInput.value.trim();
    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    const confirm = confirmInput.value;

    if (!setupCode) {
      markInvalid(codeInput);
      setFormError(errorEl, '请输入初始化码。');
      codeInput.focus();
      return;
    }
    if (!username) {
      markInvalid(usernameInput);
      setFormError(errorEl, '请输入管理员用户名。');
      usernameInput.focus();
      return;
    }
    if (password.length < 12) {
      markInvalid(passwordInput);
      setFormError(errorEl, '密码至少需要 12 个字符。');
      passwordInput.focus();
      return;
    }
    if (password.length > 128) {
      markInvalid(passwordInput);
      setFormError(errorEl, '密码不能超过 128 个字符。');
      passwordInput.focus();
      return;
    }
    if (confirm !== password) {
      markInvalid(confirmInput);
      setFormError(errorEl, '两次输入的密码不一致，请重新确认。');
      confirmInput.focus();
      return;
    }

    setBusy(true);
    try {
      const data = await apiRequest('/api/auth/setup', {
        method: 'POST',
        body: { setupCode, username, password },
        redirectOn401: false,
      });
      await applyAuthPayload(data, {freshSession: true});
      setupRequired = false;
      navigate('/admin?tab=integrations', { replace: true });
    } catch (err) {
      if (!root.isConnected) return;
      setBusy(false);
      setFormError(errorEl, err && err.message ? err.message : '初始化失败，请稍后重试。');
    }
  });

  refreshBtn.addEventListener('click', async () => {
    if (refreshing || busy) return;
    refreshing = true;
    refreshBtn.disabled = true;
    setFormError(errorEl, '');
    try {
      const status = await apiRequest('/api/auth/setup-status', { redirectOn401: false });
      if (status && status.setupRequired) {
        setFormError(errorEl, '仍需要初始化：请填写初始化码并创建管理员账号。');
        if (refreshBtn.isConnected) refreshBtn.disabled = false;
      } else {
        await boot();
      }
    } catch (err) {
      setFormError(errorEl, err && err.message ? err.message : '刷新状态失败，请稍后重试。');
      if (refreshBtn.isConnected) refreshBtn.disabled = false;
    } finally {
      refreshing = false;
    }
  });

  try { codeInput.focus(); } catch { /* ignore */ }
}

/* ------------------------------- 播放控制器 ------------------------------- */

function parseExpiry(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric;
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function sendStopKeepalive(lease) {
  if (!lease) return;
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (authState.csrfToken) headers['X-CSRF-Token'] = authState.csrfToken;
    void fetch('/api/play/stop', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers,
      body: JSON.stringify({ leaseId: lease }),
    }).catch(() => {});
  } catch {
    // 页面正在卸载时忽略网络错误。
  }
}

/**
 * 单标签页播放控制器。
 * - 同一时间只保留一个播放租约；切换频道时把旧 leaseId 传给 /api/play 复用
 * - HLS 失败自动尝试下一条线路；progressive 用原生 <video>
 * - 到期前 ~60 秒用相同 channelId/lineIndex/leaseId 续期并重载地址
 */
const HPP_MEDIA_HEADER_ALLOWLIST = new Set([
  'user-agent',
  'referer',
  'origin',
  'accept',
  'accept-language',
]);

function hppSameOriginPlaybackPath(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  let parsed;
  try {
    parsed = new URL(raw, window.location.origin);
  } catch {
    return '';
  }
  if (parsed.origin !== window.location.origin) return '';
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) return '';
  if (parsed.pathname !== '/p' && !parsed.pathname.startsWith('/p/')) return '';
  return parsed.pathname + parsed.search;
}

function hppPlaybackFormat(stream) {
  if (!stream || typeof stream !== 'object') return '';
  if (stream.format !== undefined && stream.format !== null && stream.format !== '') {
    return stream.format === 'hls' || stream.format === 'progressive' ? stream.format : '';
  }
  try {
    const pathname = new URL(stream.url).pathname.toLowerCase();
    if (pathname.endsWith('.m3u8') || pathname.endsWith('.m3u')) return 'hls';
    if (/\.(?:mp4|m4v|webm|mov|mkv|flv|mp3|m4a|aac|ogg|oga)$/.test(pathname)) return 'progressive';
  } catch {
    return '';
  }
  return '';
}

function hppPlaybackHeaders(stream) {
  const out = {};
  if (!stream || !stream.headers || typeof stream.headers !== 'object' || Array.isArray(stream.headers)) {
    return out;
  }
  let count = 0;
  for (const [rawName, rawValue] of Object.entries(stream.headers)) {
    if (count >= 16) break;
    const name = String(rawName || '').trim().toLowerCase();
    if (!HPP_MEDIA_HEADER_ALLOWLIST.has(name)) continue;
    if (typeof rawValue !== 'string' || !rawValue || rawValue.length > 4096 || /[\r\n\0]/.test(rawValue)) continue;
    out[name] = rawValue;
    count += 1;
  }
  return out;
}

function createHppVodPlayer(root, h) {
  const options = arguments[2] || {};
  let generation = 0;
  let requestController = null;
  let hls = null;
  let video = null;
  let leaseId = null;
  let pluginId = '';
  let flushProgress = null;
  let cancelBufferWatch = null, endHppMeasurement=null;
  const onProgress = options && typeof options.onProgress === 'function' ? options.onProgress : null;

  function cleanLabel(value, max = 100) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
  }

  function playbackErrorMessage(error) {
    const raw = error && typeof error === 'object' && 'message' in error ? error.message : error;
    return cleanLabel(raw, 160) || '播放处理失败';
  }

  function stopLease(id, keepalive = false) {
    if (!id) return;
    if (keepalive) {
      sendStopKeepalive(id);
      return;
    }
    void apiRequest('/api/play/stop', { method: 'POST', body: { leaseId: id } }).catch(() => {});
  }

  function clearMedia() {
    endHppMeasurement?.();endHppMeasurement=null;
    cancelBufferWatch?.();
    cancelBufferWatch = null;
    const flush = flushProgress;
    flushProgress = null;
    if (typeof flush === 'function') {
      try { flush(); } catch { /* ignore progress persistence failure */ }
    }
    const instance = hls;
    hls = null;
    if (instance) {
      try { instance.destroy(); } catch { /* ignore */ }
    }
    const element = video;
    video = null;
    if (element) {
      try { element.pause(); } catch { /* ignore */ }
      try { element.removeAttribute('src'); element.load(); } catch { /* ignore */ }
      try { element.remove(); } catch { /* ignore */ }
    }
    root.replaceChildren();
    root.hidden = true;
  }

  function startPlayback(safePath, kind, stream, context, token, status, retryButton) {
    const info = isObjectLike(context) ? context : {};
    const pluginName = isObjectLike(info.plugin) && info.plugin.name
      ? cleanLabel(info.plugin.name, 80)
      : 'HPP 插件';
    const streamName = isObjectLike(stream) && (stream.label || stream.name || stream.quality)
      ? cleanLabel(stream.label || stream.name || stream.quality, 100)
      : '';
    const titleParts = [];
    for (const value of [
      pluginName,
      cleanLabel(info.title, 80),
      cleanLabel(info.lineName, 60),
      cleanLabel(info.episodeName, 80),
      streamName,
    ]) {
      if (value && !titleParts.includes(value)) titleParts.push(value);
    }
    const title = h('div', { class: 'hpp-vod-player-head' },
      h('strong', {}, 'HPP 受控播放'),
      h('span', { class: 'field-hint' }, titleParts.join(' · ')));
    const element = h('video', {
      controls: true,
      playsinline: true,
      preload: 'metadata',
      'aria-label': 'HPP 受控播放器',
    });
    video = element;
    if(typeof observePlayback==='function')endHppMeasurement=observePlayback(element,'hpp');

    let endedHandled = false;
    let timer = null;
    let lastPosition = Number(info.resumeTime) || 0;
    let started = false;
    const current = () => token === generation && video === element;
    const position = () => {
      const time = Number(element.currentTime);
      if (!started && !time && lastPosition > 0) return lastPosition;
      return Number.isFinite(time) && time >= 0 ? time : lastPosition;
    };
    const cancelWatch = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    cancelBufferWatch = cancelWatch;
    // One timer per active video, no automatic grant renewal or source changes.
    const watchBuffer = () => {
      if (!current() || timer !== null || typeof setTimeout !== 'function') return;
      timer = setTimeout(() => {
        timer = null;
        if (!current() || element.ended || (started && element.paused)) return;
        status.textContent = started ? '播放中断，请重试或切换线路' : '首帧加载超时，请重试或切换线路';
      }, 15000);
    };
    let lastProgressAt = 0;
    let lastProgressTime = -1;
    let lastProgressEnded = false;
    const reportProgress = (completed = false, force = false) => {
      if (typeof onProgress !== 'function' || !context) return;
      const duration = Number(element.duration);
      const current = Number(element.currentTime);
      if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(current) || current < 0) return;
      const ended = Boolean(completed || element.ended);
      if (!ended && current < 0.5) return;
      const now = Date.now();
      if (!force && !ended && now - lastProgressAt < 10000) return;
      if (!force && current === lastProgressTime && ended === lastProgressEnded) return;
      lastProgressAt = now;
      lastProgressTime = current;
      lastProgressEnded = ended;
      try {
        onProgress(context, {
          time: ended ? duration : current,
          duration,
          completed: ended,
          at: now,
        });
      } catch { /* playback must continue when persistence is unavailable */ }
    };
    flushProgress = () => { reportProgress(Boolean(element.ended), true); };
    if (typeof element.addEventListener === 'function') {
      element.addEventListener('loadedmetadata', () => {
        if (token !== generation) return;
        const resume = Number(context && context.resumeTime);
        const duration = Number(element.duration);
        if (Number.isFinite(resume) && resume > 0 && Number.isFinite(duration) &&
            duration > 0 && resume < duration) {
          try { element.currentTime = resume; } catch { /* browser may reject seek */ }
        }
      });
      element.addEventListener('timeupdate', () => {
        if (!current()) return;
        const time = position();
        if (time !== lastPosition) {
          lastPosition = time;
          cancelWatch();
          if (!element.paused && !element.ended) watchBuffer();
        }
        reportProgress(false, false);
      });
      element.addEventListener('pause', () => {
        if (!current()) return;
        cancelWatch();
        reportProgress(false, true);
      });
      element.addEventListener('ended', () => {
        if (!current() || endedHandled) return;
        endedHandled = true;
        cancelWatch();
        reportProgress(true, true);
        status.textContent = '本集播放完毕';
        if (typeof info.onEnded === 'function') {
          Promise.resolve().then(() => current() && endedHandled && info.onEnded()).catch(() => {
            if (current()) status.textContent = '下一集加载失败，请手动选择分集';
          });
        }
      });
    }

    const tryPlay = () => {
      if (!current()) return;
      try {
        const result = element.play();
        if (result && typeof result.catch === 'function') result.catch(error => {
          if (current() && error?.name === 'NotAllowedError') {
            cancelWatch();
            status.textContent = '请点视频上的播放键开始观看';
          }
        });
      } catch { /* browser gesture policy */ }
    };

    const markPlaybackError = (message) => {
      if (token !== generation) return;
      cancelWatch();
      status.textContent = message;
      if (retryButton) retryButton.disabled = false;
    };

    if (typeof element.addEventListener === 'function') {
      element.addEventListener('error', () => {
        markPlaybackError('视频加载失败，可点击重试或切换线路、清晰度。');
      });
      element.addEventListener('playing', () => {
        if (!current()) return;
        if (!started) options?.onPlaying?.();
        started = true;
        endedHandled = false;
        cancelWatch();
        watchBuffer();
        status.textContent = '正在播放';
      });
      element.addEventListener('waiting', () => {
        if (!current() || element.paused || element.ended) return;
        status.textContent = '正在缓冲…';
        watchBuffer();
      });
      element.addEventListener('play', watchBuffer);
    }

    const controls = h('div', { class: 'hpp-vod-player-controls' });
    const lines = Array.isArray(info.lines) ? info.lines.filter(isObjectLike).slice(0, 20) : [];
    if (lines.length > 1 && typeof info.onSelectLine === 'function') {
      const group = h('div', { class: 'hpp-player-group', role: 'group', 'aria-label': '线路' },
        h('span', { class: 'field-hint' }, '线路'));
      for (const line of lines) {
        const index = Number(line.index);
        if (!Number.isInteger(index) || index < 0) continue;
        const selected = index === Number(info.lineIndex);
        const button = h('button', {
          type: 'button',
          class: 'hpp-player-btn' + (selected ? ' is-selected' : ''),
          'data-hpp-player-action': 'line',
          'data-hpp-player-index': String(index),
          'aria-pressed': String(selected),
        }, cleanLabel(line.name, 40) || '线路 ' + (index + 1));
        button.addEventListener('click', () => {
          if (!current() || index === Number(info.lineIndex)) return;
          try {
            const pending = info.onSelectLine(index, position());
            if (pending && typeof pending.catch === 'function') {
              pending.catch(() => markPlaybackError('切换线路失败，请重试。'));
            }
          } catch {
            markPlaybackError('切换线路失败，请重试。');
          }
        });
        group.append(button);
      }
      if (group.children && group.children.length > 1) controls.append(group);
    }

    const choices = Array.isArray(info.streams) ? info.streams.filter(isObjectLike).slice(0, 20) : [];
    if (choices.length > 1 && typeof info.onSelectStream === 'function') {
      const group = h('div', { class: 'hpp-player-group', role: 'group', 'aria-label': '清晰度' },
        h('span', { class: 'field-hint' }, '清晰度'));
      for (const choice of choices) {
        const index = Number(choice.index);
        if (!Number.isInteger(index) || index < 0) continue;
        const selected = index === Number(info.streamIndex);
        const label = cleanLabel(choice.label, 40)
          || (Number(choice.height) > 0 ? cleanLabel(choice.height, 8) + 'p' : '媒体流 ' + (index + 1));
        const button = h('button', {
          type: 'button',
          class: 'hpp-player-btn' + (selected ? ' is-selected' : ''),
          'data-hpp-player-action': 'quality',
          'data-hpp-player-index': String(index),
          'aria-pressed': String(selected),
        }, label);
        button.addEventListener('click', () => {
          if (!current() || index === Number(info.streamIndex)) return;
          try {
            const pending = info.onSelectStream(index, position());
            if (pending && typeof pending.catch === 'function') {
              pending.catch(() => markPlaybackError('切换清晰度失败，请重试。'));
            }
          } catch {
            markPlaybackError('切换清晰度失败，请重试。');
          }
        });
        group.append(button);
      }
      if (group.children && group.children.length > 1) controls.append(group);
    }

    if (typeof info.onRetry === 'function') {
      if (!retryButton) {
        retryButton = h('button', {
          type: 'button',
          class: 'hpp-player-btn hpp-player-retry',
          'data-hpp-player-action': 'retry',
        }, '重试');
      }
      let retrying = false;
      retryButton.addEventListener('click', async () => {
        if (retrying || token !== generation) return;
        retrying = true;
        retryButton.disabled = true;
        status.textContent = '正在重新解析播放地址…';
        try {
          const result = await info.onRetry(position());
          if (token !== generation) return;
          if (result === false) {
            retrying = false;
            retryButton.disabled = false;
            status.textContent = '重试失败，可切换线路或清晰度。';
            return;
          }
          retrying = false;
          retryButton.disabled = false;
          status.textContent = '已重新解析，正在准备播放…';
        } catch (error) {
          if (token !== generation) return;
          retrying = false;
          retryButton.disabled = false;
          status.textContent = '重试失败：' + playbackErrorMessage(error);
        }
      });
      controls.append(retryButton);
    }

    watchBuffer();
    const nodes = [title, status, element];
    if (controls.children && controls.children.length) nodes.push(controls);
    root.replaceChildren(...nodes);
    root.hidden = false;
    if (!info.restoring && typeof requestAnimationFrame === 'function') requestAnimationFrame(() => {
      if (token !== generation || root.hidden || !root.isConnected) return;
      const rect = root.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > window.innerHeight - 96) {
        root.scrollIntoView({block:'start', behavior:'instant'});
      }
    });

    if (kind === 'hls') {
      const HlsCtor = window.Hls;
      if (HlsCtor && typeof HlsCtor.isSupported === 'function' && HlsCtor.isSupported()) {
        // Keep HLS.js in the page thread: this avoids adding blob worker
        // permission to the strict CSP while preserving the same vendor parser.
        const instance = new HlsCtor({
          enableWorker: false,
          ...hlsPolicy(),
        });
        hls = instance;
        const errorEvent = HlsCtor.Events && HlsCtor.Events.ERROR;
        if (errorEvent) {
          instance.on(errorEvent, (_event, data) => {
            if (!data || !data.fatal || token !== generation || hls !== instance) return;
            markPlaybackError('HLS 播放失败，可点击重试或切换清晰度。');
            try { instance.destroy(); } catch { /* ignore */ }
            if (hls === instance) hls = null;
            const oldLease = leaseId;
            leaseId = null;
            stopLease(oldLease, false);
          });
        }
        const parsedEvent = HlsCtor.Events && HlsCtor.Events.MANIFEST_PARSED;
        if (parsedEvent) {
          instance.on(parsedEvent, () => {
            if (token !== generation) return;
            status.textContent = '正在缓冲…';
            tryPlay();
          });
        }
        instance.attachMedia(element);
        instance.loadSource(safePath);
      } else if (typeof element.canPlayType === 'function' && element.canPlayType('application/vnd.apple.mpegurl')) {
        element.src = safePath;
        element.load();
        status.textContent = '正在缓冲…';
        tryPlay();
      } else {
        throw new Error('当前浏览器不支持 HLS 播放。');
      }
    } else {
      element.src = safePath;
      element.load();
      status.textContent = '正在缓冲…';
      tryPlay();
    }
  }

  function destroy(options = {}) {
    const keepalive = Boolean(options && options.keepalive);
    generation += 1;
    if (requestController) {
      try { requestController.abort(); } catch { /* ignore */ }
      requestController = null;
    }
    clearMedia();
    const oldLease = leaseId;
    leaseId = null;
    pluginId = '';
    stopLease(oldLease, keepalive);
  }

  async function play(stream, context) {
    const currentPluginId = context && context.plugin && typeof context.plugin.id === 'string'
      ? context.plugin.id
      : '';
    if (!currentPluginId) throw new Error('缺少 HPP 安装标识，无法播放。');
    const sourceUrl = isObjectLike(stream) && typeof stream.url === 'string' ? stream.url.trim() : '';
    const format = hppPlaybackFormat(stream);
    if (!sourceUrl || !format) throw new Error('仅支持 HLS 或 progressive 媒体流。');
    const headers = hppPlaybackHeaders(stream);
    const reuseLease = leaseId && pluginId === currentPluginId ? leaseId : null;
    const previousLease = leaseId;

    generation += 1;
    const token = generation;
    if (requestController) {
      try { requestController.abort(); } catch { /* ignore */ }
    }
    const controller = new AbortController();
    requestController = controller;
    clearMedia();
    if (previousLease && previousLease !== reuseLease) stopLease(previousLease, false);
    if (!reuseLease) leaseId = null;
    pluginId = currentPluginId;

    const body = { url: sourceUrl, format };
    if (Object.keys(headers).length) body.headers = headers;
    if (reuseLease) body.leaseId = reuseLease;

    let grantedLease = '';
    try {
      const grant = await apiRequest(
        '/api/hpp/' + encodeURIComponent(currentPluginId) + '/play',
        { method: 'POST', body, signal: controller.signal },
      );
      if (token !== generation || controller.signal.aborted) {
        const late = grant?.leaseId;
        if (typeof late === 'string' && late && late !== leaseId && late !== reuseLease) stopLease(late);
        return;
      }
      const safePath = hppSameOriginPlaybackPath(grant && grant.url);
      grantedLease = grant && typeof grant.leaseId === 'string' ? grant.leaseId : '';
      if (!safePath || !grantedLease) throw new Error('播放服务返回了无效的同源播放地址。');
      leaseId = grantedLease;
      const kind = grant.kind === 'hls' || grant.kind === 'progressive' ? grant.kind : format;
      const status = h('p', { class: 'field-hint hpp-vod-player-status' }, '正在连接同源受控播放…');
      let retryButton = null;
      if (isObjectLike(context) && typeof context.onRetry === 'function') {
        retryButton = h('button', {
          type: 'button',
          class: 'hpp-player-btn hpp-player-retry',
          'data-hpp-player-action': 'retry',
        }, '重试');
      }
      startPlayback(safePath, kind, stream, context, token, status, retryButton);
    } catch (error) {
      if (token !== generation || controller.signal.aborted || (error && error.name === 'AbortError')) return;
      clearMedia();
      const oldLease = leaseId || grantedLease;
      leaseId = null;
      pluginId = '';
      stopLease(oldLease, false);
      throw error;
    } finally {
      if (requestController === controller) requestController = null;
    }
  }

  return { play, destroy, getLeaseId: () => leaseId };
}

function isObjectLike(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function createPlaybackController(options) {
  const video = options.video;
  const endLiveMeasurement=typeof observePlayback==='function'?observePlayback(video,'live'):null;
  const elements = options.elements;
  const getSourceName = typeof options.getSourceName === 'function' ? options.getSourceName : () => '';
  const onActiveChannel = typeof options.onActiveChannel === 'function' ? options.onActiveChannel : null;
  const getPreferredLine = typeof options.getPreferredLine === 'function'
    ? options.getPreferredLine : () => null;

  let disposed = false;
  let gen = 0;
  let attempt = 0;
  let channel = null;
  let variant = 0;
  let routeChange = '';
  let mappingVersion = 0;
  const physical = () => channel?.variants?.[variant] || channel;
  const triedSources = new Set();
  const attemptedLineKeys = new Set();
  function lineKeyFor(sourceIndex = variant, linePosition = lineIndex) {
    const source = channel?.variants?.[sourceIndex] || channel;
    const explicit = Array.isArray(source?.lineKeys) ? source.lineKeys[linePosition] : '';
    if (typeof explicit === 'string' && explicit) return explicit;
    return 'fallback:' + String(source?.id || channel?.id || '') + ':' + sourceIndex + ':' + linePosition;
  }
  let lineKeyOwnerChannel = null;
  let lineKeyOwners = new Map();
  function ensureLineKeyOwners() {
    if (lineKeyOwnerChannel === channel) return;
    lineKeyOwnerChannel = channel;
    lineKeyOwners = new Map();
    const variants = pickerVariants();
    for (let i = 0; i < variants.length; i += 1) {
      const count = Math.max(0, Number(variants[i]?.lineCount) || 0);
      for (let j = 0; j < count; j += 1) {
        const key = lineKeyFor(i, j);
        if (!lineKeyOwners.has(key)) lineKeyOwners.set(key, i + ':' + j);
      }
    }
  }
  function isCanonicalLine(sourceIndex, linePosition) {
    ensureLineKeyOwners();
    return lineKeyOwners.get(lineKeyFor(sourceIndex, linePosition)) === sourceIndex + ':' + linePosition;
  }
  function hasUntriedLine(sourceIndex) {
    const source = channel?.variants?.[sourceIndex] || channel;
    const count = Math.max(0, Number(source?.lineCount) || 0);
    for (let i = 0; i < count; i += 1) {
      if (!attemptedLineKeys.has(lineKeyFor(sourceIndex, i)) && isCanonicalLine(sourceIndex, i)) return true;
    }
    return false;
  }
  const picker = h('select',{class:'live-route','aria-label':'直播源与线路'});
  picker.hidden = true;
  elements.statusRow.append(picker);
  picker.addEventListener('change',()=>{
    if(!channel || disposed)return;
    const [source,index]=picker.value.split(':').map(Number);
    const variants=pickerVariants();
    if(variants[source] && index>=0 && index<Number(variants[source].lineCount))
      void playChannel(channel,source,index);
  });
  function pickerVariants() {
    return Array.isArray(channel?.variants) && channel.variants.length ? channel.variants : [channel];
  }
  function rebuildPicker() {
    picker.replaceChildren();
    if (!channel) {
      picker.hidden = true;
      picker.disabled = true;
      return;
    }
    const variants = pickerVariants();
    const seen = new Set();
    let ordinal = 0;
    const total = Math.max(0, Number(channel.lineCount) || 0);
    for (let i = 0; i < variants.length; i += 1) {
      const item = variants[i] || {};
      const count = Math.max(0, Number(item.lineCount) || 0);
      for (let j = 0; j < count; j += 1) {
        const key = lineKeyFor(i, j);
        if (seen.has(key)) continue;
        seen.add(key);
        ordinal += 1;
        picker.append(new Option((item.sourceName || '直播源') + ' · 线路 ' + ordinal + '/' + Math.max(total, ordinal), i + ':' + j));
      }
    }
    picker.hidden = !picker.options.length;
    picker.disabled = picker.options.length < 2;
  }
  function selectVariant(index){
    const variants = pickerVariants();
    const next = Math.max(0, Math.min(variants.length - 1, Number(index) || 0));
    variant = next;
    triedSources.add(next);
    attemptedLines.clear();
    lineCount = Math.max(0, Number(physical()?.lineCount) || 0);
    const past=sync.list('liveLine').find(item=>item.id===physical()?.id)?.stats;
    stats=Array.isArray(past)?past.slice(0,64).map(row=>
      row&&['at','rate','delay','until','failures'].every(k=>Number.isFinite(row[k]))?row:null):[];
    lineIndex=rankLine();
  }
  function adoptChannel(nextChannel) {
    if (disposed || !channel || !nextChannel || channelKeyOf(channel) !== channelKeyOf(nextChannel)) return false;
    if (channel === nextChannel) return true;
    const currentLineKey = lineKeyFor(variant, lineIndex);
    const oldSourceId = physical()?.sourceId || '';
    mappingVersion += 1;
    channel = nextChannel;
    const variants = pickerVariants();
    let nextVariant = -1;
    let nextLine = -1;
    for (let i = 0; i < variants.length && nextVariant < 0; i += 1) {
      const item = variants[i] || {};
      const count = Math.max(0, Number(item.lineCount) || 0);
      for (let j = 0; j < count; j += 1) {
        const explicit = Array.isArray(item.lineKeys) ? item.lineKeys[j] : '';
        const key = typeof explicit === 'string' && explicit
          ? explicit
          : 'fallback:' + String(item.id || nextChannel.id || '') + ':' + i + ':' + j;
        if (key === currentLineKey) {
          nextVariant = i;
          nextLine = j;
          break;
        }
      }
    }
    if (nextVariant < 0) {
      nextVariant = variants.findIndex(item => item?.sourceId && item.sourceId === oldSourceId);
      if (nextVariant < 0) nextVariant = 0;
    }
    variant = nextVariant;
    lineCount = Math.max(0, Number(variants[variant]?.lineCount) || 0);
    attemptedLines.clear();
    triedSources.clear();
    triedSources.add(variant);
    const past = sync.list('liveLine').find(item => item.id === physical()?.id)?.stats;
    stats = Array.isArray(past) ? past.slice(0, 64).map(row =>
      row && ['at', 'rate', 'delay', 'until', 'failures'].every(k => Number.isFinite(row[k])) ? row : null) : [];
    if (nextLine >= 0) lineIndex = nextLine;
    else lineIndex = lineCount > 0 ? rankLine() : 0;
    rebuildPicker();
    paintHeader();
    return true;
  }
  let lineIndex = 0;
  let lineCount = 0;
  let leaseId = null;
  let kind = null;
  let url = null;
  let expiresAt = 0;
  let hls = null;
  let strategy = null;
  let mediaActive = false;
  let finished = false;
  let wantPlaying = false;
  let renewTimer = null;
  let watchdogTimer = null;
  let lastError = '';
  let grantTail = Promise.resolve();
  let leaseEpoch = 0;
  let holdingMedia = false;
  let switching = false;
  let unsupportedFailures = 0;
  let otherFailures = 0;
  let networkFailures = 0;
  let mediaFailures = 0;
  let linePass = 0;
  const attemptedLines = new Set();
  let hasPlayed = false;
  const sync = options.sync;
  let startedAt = 0;
  let lastSuccess = -1;
  let stats = [];
  function rankLine() {
    // A channel ID belongs to a particular source version. Never reuse
    // numeric line indices across catalog replacements.
    let best = lineCount;
    let highest = -Infinity;
    for (let i = 0; i < lineCount; i++) {
      if (attemptedLines.has(i) || attemptedLineKeys.has(lineKeyFor(variant, i)) || !isCanonicalLine(variant, i)) continue;
      const row = stats[i];
      let score = 0;
      if (row && Date.now() - row.at < 7 * 86400000) {
        score = row.rate * 100 - row.delay / 500 - (row.until > Date.now() ? 200 : 0);
      }
      if (score > highest) { best = i; highest = score; }
    }
    return best;
  }

  function noteLine(ok) {
    const elapsed = Math.min(60000, Math.max(0, Math.round(performance.now() - startedAt)));
    recordHealth('live', physical().id + ':' + lineIndex, ok, elapsed);
    if (lineCount < 2 || lineIndex >= 64) return;
    const prev = stats[lineIndex];
    const failures = ok ? 0 : Math.min(6, (prev?.failures || 0) + 1);
    stats[lineIndex] = {
      at: Date.now(),
      rate: (prev?.rate ?? 0.5) * 0.6 + (ok ? 0.4 : 0),
      failures,
      delay: ok ? Math.round(((prev?.delay ?? elapsed) + elapsed) / 2) : prev?.delay || 0,
      until: ok ? 0 : Date.now() + 30000 * 2 ** failures,
    };
    sync.put('liveLine', {id: physical().id, stats});
    for (const old of sync.list('liveLine').slice(120)) sync.remove('liveLine', old.id);
  }
  const MAX_LINE_PASSES = 2;

  function setStatus(text, state) {
    elements.status.textContent = text;
    elements.statusRow.dataset.state = state || 'idle';
  }

  function displayName() {
    return channel ? (channel.title || channel.name || '未命名频道') : '未命名频道';
  }

  function lineSwitchAvailable() {
    const variants = pickerVariants();
    const seen = new Set();
    for (let i = 0; i < variants.length; i += 1) {
      const count = Math.max(0, Number(variants[i]?.lineCount) || 0);
      for (let j = 0; j < count; j += 1) {
        const key = lineKeyFor(i, j);
        if (seen.has(key)) continue;
        seen.add(key);
        if (seen.size > 1) return true;
      }
    }
    return false;
  }

  function retryHint() {
    const switchHint = lineSwitchAvailable() ? '，或在“直播源与线路”中选择其他线路' : '';
    return '点击“播放”重试' + switchHint + '。';
  }

  function formatFailureText() {
    const action = lineSwitchAvailable()
      ? '请更换浏览器，或在“直播源与线路”中选择其他线路后重试。'
      : '请更换浏览器或切换频道。';
    return '该频道暂不支持播放：当前浏览器无法播放该频道的线路格式。' + action;
  }

  function noLineFailureText() {
    return '该频道暂不支持播放（目录中没有可用线路）。请选择其他频道。';
  }

  function requestFailureText(err) {
    const status = err instanceof ApiError ? Number(err.status) || 0 : 0;
    const code = err instanceof ApiError && typeof err.code === 'string' ? err.code : '';
    if (code === 'concurrency_limit') {
      return '同时播放数已达上限。请关闭其他正在播放的页面后重试。';
    }
    if (code === 'daily_limit') {
      return '今日播放额度已用完。请稍后再试或联系管理员。';
    }
    if (code === 'proxy_disabled') {
      return '代理播放已被管理员关闭，请联系管理员。';
    }
    if (code === 'channel_not_found') {
      return '频道不存在或已下线，请选择其他频道。';
    }
    if (code === 'line_not_found' || code === 'line_unavailable') {
      return '当前线路不可用，' + retryHint();
    }
    if (status === 401) {
      return '登录已失效，请重新登录后重试。';
    }
    if (status === 403) {
      return '没有播放权限或播放授权已失效，请确认权限后重试。';
    }
    if (status === 429) {
      return '请求过于频繁，请稍后重试。';
    }
    if (status === 404) {
      return lineSwitchAvailable()
        ? '频道或线路不存在，请选择其他频道或线路后重试。'
        : '频道或线路不存在，请选择其他频道后重试。';
    }
    if (status === 0) {
      return '网络连接失败，请检查网络后' + retryHint();
    }
    if (status >= 500 || status === 408) {
      return '播放服务暂时不可用，请稍后' + retryHint();
    }
    return '暂时无法获取播放地址，请稍后' + retryHint();
  }

  function lineLabel(index=lineIndex) {
    const name=physical()?.sourceName||getSourceName();
    const total=Number.isFinite(Number(channel?.lineCount)) ? Number(channel.lineCount) : lineCount;
    const variants=channel?.variants?.length ? channel.variants : [physical() || channel];
    const seen=new Set();
    let ordinal=0;
    for(let si=0;si<variants.length;si++){
      const item=variants[si];
      const count=Math.max(0,Number(item?.lineCount)||0);
      for(let li=0;li<count;li++){
        const key=lineKeyFor(si,li);
        if(seen.has(key))continue;
        seen.add(key);
        ordinal+=1;
        if(si===variant&&li===index){
          return (name?name+' · ':'')+'线路 '+ordinal+'/'+(total>0?total:ordinal);
        }
      }
    }
    return (name?name+' · ':'')+'线路 '+(total>0?'—/'+total:'—');
  }

  function paintHeader() {
    if (!channel) return;
    elements.title.textContent = displayName();
    const group = channel.group || '未分组';
    const sourceName = physical().sourceName || getSourceName() || '';
    picker.value=variant+':'+lineIndex;
    elements.meta.textContent = sourceName ? group + ' · ' + sourceName : String(group);
    elements.badge.textContent = lineCount > 0 ? lineLabel() : '无可用线路';
  }

  function clearRenewTimer() {
    if (renewTimer !== null) {
      window.clearTimeout(renewTimer);
      renewTimer = null;
    }
  }

  function clearWatchdog() {
    if (watchdogTimer !== null) {
      window.clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function startWatchdog(g, a) {
    clearWatchdog();
    watchdogTimer = window.setTimeout(() => {
      watchdogTimer = null;
      if (g !== gen || a !== attempt || disposed || finished || !mediaActive) return;
      if (video.readyState < 3) failCurrentLine(g, a, 'timeout');
    }, channel.lineCount > 1 ? (!hasPlayed && linePass === 0 ? 10000 : 18000) : 30000);
  }

  function getHlsCtor() {
    const ctor = window.Hls;
    if (!ctor) return null;
    try {
      if (typeof ctor.isSupported === 'function' && ctor.isSupported()) return ctor;
    } catch {
      return null;
    }
    return null;
  }

  function canPlayNativeHls() {
    try {
      return Boolean(
        typeof video.canPlayType === 'function' &&
        (video.canPlayType('application/vnd.apple.mpegurl') ||
          video.canPlayType('application/x-mpegURL')),
      );
    } catch {
      return false;
    }
  }

  function desiredStrategyFor(kindValue) {
    if (kindValue === 'progressive') return 'progressive';
    if (getHlsCtor()) return 'hls';
    if (canPlayNativeHls()) return 'native';
    return 'none';
  }

  function destroyMedia() {
    holdingMedia = false;
    mediaActive = false;
    clearWatchdog();
    const instance = hls;
    hls = null;
    strategy = null;
    if (instance) {
      try { instance.destroy(); } catch { /* ignore */ }
    }
    try { video.pause(); } catch { /* ignore */ }
    try {
      video.removeAttribute('src');
      video.load();
    } catch { /* ignore */ }
  }

  function showIdleDefaults() {
    elements.eyebrow.textContent = '等待播放';
    elements.title.textContent = '选择一个频道开始观看';
    elements.meta.textContent = '频道会从这里开始播放，线路失败时自动尝试下一条。';
    elements.badge.textContent = '未开始';
    elements.empty.hidden = false;
    setStatus('点击频道开始播放', 'idle');
  }

  function showIdle() {
    if (channel) return;
    showIdleDefaults();
  }

  function showRestored(channelValue) {
    if (channel || !channelValue) return;
    elements.empty.hidden = false;
    elements.eyebrow.textContent = '上次观看';
    elements.title.textContent = channelValue.title || channelValue.name || '未命名频道';
    elements.meta.textContent = String(channelValue.group || '未分组') + ' · 点击播放继续观看';
    elements.badge.textContent = '未开始';
    setStatus('已恢复上次观看的频道，点击频道或“播放”开始（不会自动播放）。', 'idle');
  }

  function hint(text) {
    if (!channel) setStatus(text, 'idle');
  }

  /* ----------------------------- 租约 / 播放请求 ----------------------------- */

  async function releaseLeaseById(id) {
    if (!id) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 1200);
    try {
      await apiRequest('/api/play/stop', { method: 'POST', body: { leaseId: id }, signal: controller.signal });
    } catch {
      // 401 已由 apiRequest 统一处理；其余错误在清理场景下忽略。
    } finally {
      window.clearTimeout(timer);
    }
  }

  async function dropLeaseSilently() {
    const id = leaseId;
    leaseId = null;
    clearRenewTimer();
    if (id) await releaseLeaseById(id);
  }

  function requestPlay(channelId, index, reuseLease) {
    const body = { channelId, lineIndex: index };
    if (reuseLease) body.leaseId = reuseLease;
    let timer;
    let timedOut = false;
    const request = apiRequest('/api/play', { method: 'POST', body }).then(resp => {
      const granted = resp?.leaseId;
      if (timedOut && typeof granted === 'string' && granted && granted !== reuseLease && granted !== leaseId) {
        sendStopKeepalive(granted);
      }
      return resp;
    });
    const deadline = new Promise((_, reject) => {
      timer = window.setTimeout(() => {
        timedOut = true;
        reject(new ApiError(504, 'live_grant_timeout', '请求播放地址超时'));
      }, 5000);
    });
    return Promise.race([request, deadline]).finally(() => window.clearTimeout(timer));
  }

  // /api/play can create or update a lease even after a client aborts. Wait
  // up to the deadline for lease reuse, then reclaim any late new lease.
  function queueGrant(work) {
    const pending = grantTail.then(work);
    grantTail = pending.catch(() => {});
    return pending;
  }

  function keepGrantLease(resp, epoch, reusedLease) {
    const granted = resp?.leaseId;
    if (typeof granted !== 'string' || !granted || granted === leaseId) return;
    if (epoch !== leaseEpoch || disposed) {
      if (granted !== reusedLease) sendStopKeepalive(granted);
      return;
    }
    const previous = leaseId;
    leaseId = granted;
    if (previous) sendStopKeepalive(previous);
  }

  function applyGrant(resp) {
    if (!resp || typeof resp !== 'object') return false;
    if (typeof resp.leaseId !== 'string' || !resp.leaseId) return false;
    if (typeof resp.url !== 'string' || !resp.url) return false;
    let safeUrl = '';
    try {
      const parsed = new URL(resp.url, window.location.origin);
      if (parsed.origin === window.location.origin &&
          (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
        safeUrl = parsed.pathname + parsed.search;
      }
    } catch {
      return false;
    }
    if (!safeUrl) return false;
    leaseId = resp.leaseId;
    if (Number.isInteger(resp.lineIndex) && resp.lineIndex >= 0) lineIndex = resp.lineIndex;
    if (Number.isInteger(resp.lineCount) && resp.lineCount >= 0) lineCount = resp.lineCount;
    kind = typeof resp.kind === 'string' ? resp.kind : 'unknown';
    url = safeUrl;
    const parsedExpiry = parseExpiry(resp.expiresAt);
    expiresAt = parsedExpiry > 0 ? parsedExpiry : Date.now() + 55 * 60 * 1000;
    paintHeader();
    scheduleRenewal();
    return true;
  }

  function finishFailure(g, message) {
    if (g !== gen || disposed) return;
    attempt += 1;
    leaseEpoch += 1;
    finished = true;
    switching = false;
    mediaActive = false;
    wantPlaying = false;
    clearRenewTimer();
    clearWatchdog();
    destroyMedia();
    const id = leaseId;
    leaseId = null;
    if (id) void releaseLeaseById(id);
    elements.eyebrow.textContent = '无法播放';
    if (channel) paintHeader();
    setStatus(message, 'error');
  }

  function fetchAndStart(g, token) {
    return queueGrant(() => resolveAndStart(g, token));
  }

  async function resolveAndStart(g, token) {
    if (g !== gen || disposed || token !== attempt || !channel) return;
    if (lineCount <= 0) {
      finishFailure(g, noLineFailureText());
      return;
    }
    const targetLine = lineIndex;
    startedAt = performance.now();
    const mapping = mappingVersion;
    const epoch = leaseEpoch;
    let effectiveLease = leaseId;
    let resp;
    try {
      try {
        resp = await requestPlay(physical().id, targetLine, effectiveLease);
      } catch (err) {
        // 旧租约失效/冲突时：释放它并用无 leaseId 的方式重新申请一次。
        if (err instanceof ApiError && effectiveLease &&
            !['line_unavailable','line_not_found'].includes(err.code) &&
            (err.status === 404 || err.status === 409) &&
            g === gen && !disposed && token === attempt && mapping === mappingVersion) {
          if (leaseId === effectiveLease) leaseId = null;
          await releaseLeaseById(effectiveLease);
          if (g !== gen || disposed || token !== attempt) return;
          if (mapping !== mappingVersion) return resolveAndStart(g, token);
          effectiveLease = null;
          resp = await requestPlay(physical().id, targetLine, null);
        } else {
          throw err;
        }
      }
    } catch (err) {
      if (g !== gen || disposed || token !== attempt) return;
      if (err instanceof ApiError && err.status === 401) return;
      if (mapping !== mappingVersion) return resolveAndStart(g, token);
      if (err instanceof ApiError && (['line_unavailable','line_not_found'].includes(err.code) || [502, 504].includes(err.status))) {
        lastError = '';
        failCurrentLine(g, token, 'network');
        return;
      }
      await dropLeaseSilently();
      if (g !== gen || disposed || token !== attempt) return;
      if (mapping !== mappingVersion) return resolveAndStart(g, token);
      finishFailure(g, requestFailureText(err));
      return;
    }
    keepGrantLease(resp, epoch, effectiveLease);
    if (g !== gen || disposed || token !== attempt) return;
    if (mapping !== mappingVersion) {
      // The catalog was refreshed while /api/play was in flight. The response
      // refers to the old variant/lineIndex; discard it and resolve against
      // the remapped channel instead of writing a mismatched grant.
      return resolveAndStart(g, token);
    }
    if (!applyGrant(resp)) {
      finishFailure(g, '播放地址无效，暂时无法开始播放。' + retryHint());
      return;
    }
    startMedia(g, token);
  }

  /* ----------------------------- 线路加载 / 回退 ----------------------------- */

  function tryPlay(g, a) {
    if (g !== gen || a !== attempt || disposed || finished) return;
    let promise;
    try {
      promise = video.play();
    } catch (err) {
      handlePlayRejection(err, g, a);
      return;
    }
    if (promise && typeof promise.then === 'function') {
      promise.catch((err) => handlePlayRejection(err, g, a));
    }
  }

  function handlePlayRejection(err, g, a) {
    if (g !== gen || a !== attempt || disposed || finished) return;
    const name = err && err.name ? err.name : '';
    if (name === 'NotAllowedError') {
      wantPlaying = true;
      setStatus('浏览器阻止了自动播放，请点击播放器上的“播放”按钮继续。', 'paused');
      return;
    }
    if (name === 'AbortError') return;
    if (name === 'NotSupportedError') {
      failCurrentLine(g, a, 'unsupported');
      return;
    }
    setStatus('无法开始播放，' + retryHint(), 'error');
  }

  function startMedia(g, a) {
    if (g !== gen || a !== attempt || disposed || !channel) return;
    lastError = '';
    finished = false;
    elements.eyebrow.textContent = '正在连接';
    elements.empty.hidden = true;
    paintHeader();

    const chosen = desiredStrategyFor(kind);
    if (chosen === 'none') {
      strategy = null;
      failCurrentLine(g, a, 'unsupported');
      return;
    }
    if (holdingMedia) destroyMedia();
    switching = false;
    mediaActive = true;
    strategy = chosen;
    setStatus('正在加载 · ' + lineLabel() + '…', 'loading');
    startWatchdog(g, a);

    if (chosen === 'hls') {
      const HlsCtor = getHlsCtor();
      if (!HlsCtor) {
        strategy = null;
        failCurrentLine(g, a, 'unsupported');
        return;
      }
      let instance;
      try {
        instance = new HlsCtor({
          enableWorker: true,
          // Decode TS chunks as they arrive. Keep the normal loader on a retry pass.
          progressive: linePass === 0,
          ...(channel.lineCount > 1 && linePass === 0 ? {
            manifestLoadPolicy: { default: {
              maxTimeToFirstByteMs: 4500, maxLoadTimeMs: 6500,
              timeoutRetry: null, errorRetry: null,
            } },
          } : {}),
          ...hlsPolicy({live:true}),
          startLevel: -1,
        });
      } catch {
        strategy = null;
        failCurrentLine(g, a, 'unsupported');
        return;
      }
      hls = instance;
      instance.on(HlsCtor.Events.ERROR, (_event, data) => handleHlsError(g, a, instance, data));
      instance.on(HlsCtor.Events.MANIFEST_PARSED, () => {
        if (g !== gen || a !== attempt || hls !== instance || finished || disposed) return;
        if (wantPlaying) tryPlay(g, a);
      });
      try {
        instance.loadSource(url);
        instance.attachMedia(video);
      } catch {
        if (hls === instance) hls = null;
        strategy = null;
        try { instance.destroy(); } catch { /* ignore */ }
        failCurrentLine(g, a, 'unsupported');
        return;
      }
      return;
    }

    // progressive，或 Hls 不可用时 Safari 的原生 HLS：使用 <video src>
    try {
      video.src = url;
      video.load();
    } catch {
      failCurrentLine(g, a, 'media');
      return;
    }
    if (wantPlaying) tryPlay(g, a);
  }

  function handleHlsError(g, a, instance, data) {
    if (g !== gen || a !== attempt || instance !== hls || finished || disposed) return;
    if (!data) return;
    const HlsCtor = window.Hls;
    const errorTypes = HlsCtor && HlsCtor.ErrorTypes ? HlsCtor.ErrorTypes : {};
    const networkType = errorTypes.NETWORK_ERROR || 'networkError';
    const mediaType = errorTypes.MEDIA_ERROR || 'mediaError';
    if (/^[a-zA-Z]+$/.test(data.details)) {
      console.warn('MyTV HLS',data.details,data.fatal ? 'fatal' : 'retry',Number(data.response?.code)||0);
    }
    if (data.fatal) {
      const code = Number(data.response?.code);
      if (code === 401) {
        finishFailure(g, '播放授权已失效，请重新登录或重试。');
        return;
      }
      if (code === 402 || code === 403) {
        finishFailure(g, '没有播放权限或播放功能受限，请确认权限后重试。');
        return;
      }
      if (code === 407) {
        finishFailure(g, '网络需要认证，请检查网络设置后重试。');
        return;
      }
      if (code === 429) {
        // Media responses carry no API error code; do not assume concurrency_limit.
        finishFailure(g, '请求过于频繁，请稍后重试。');
        return;
      }
      failCurrentLine(g, a, data.type === networkType ? 'network' : data.type === mediaType ? 'media' : 'other');
      return;
    }
    // hls.js handles nonfatal retries, including ordinary buffer stalls.
    // Calling recoverMediaError here detaches a healthy MediaSource.

  }

  function failCurrentLine(g, a, reason) {
    if (g !== gen || a !== attempt || finished || disposed || !channel) return;
    attempt += 1; // 使本次线路的其它事件回调失效
    if (reason === 'timeout') lastError = '缓冲超时';
    const failedLabel = lineLabel();
    if (reason === 'unsupported') unsupportedFailures += 1;
    else otherFailures += 1;
    if (reason === 'network' || reason === 'timeout') networkFailures += 1;
    if (reason === 'media' || reason === 'unsupported') mediaFailures += 1;
    clearRenewTimer();
    if (!holdingMedia) destroyMedia();
    attemptedLines.add(lineIndex);
    attemptedLineKeys.add(lineKeyFor(variant, lineIndex));
    noteLine(false);
    const next = rankLine();
    if (next < lineCount) {
      lineIndex = next;
      paintHeader();
      if(!routeChange.startsWith('已自动换源'))routeChange='已自动切线';
      setStatus(failedLabel+' 失败，正在尝试 '+lineLabel()+'…','loading');
      const token = attempt;
      void fetchAndStart(g, token);
      return;
    }
    const alternate=channel.variants?.findIndex((v,i)=>!triedSources.has(i)&&hasUntriedLine(i))??-1;
    if(alternate>=0){
      routeChange='已自动换源（原 '+physical().sourceName+'）';
      selectVariant(alternate);
      paintHeader();
      setStatus('正在切换至 '+lineLabel(),'loading');
      void fetchAndStart(g,attempt);
      return;
    }
    // Retry at most once, in current health order, for transient network failures.
    if (otherFailures > 0 && linePass + 1 < MAX_LINE_PASSES) {
      linePass += 1;
      triedSources.clear();
      triedSources.add(variant);
      attemptedLines.clear();
      attemptedLineKeys.clear();
      lineIndex = rankLine();
      paintHeader();
      setStatus('正在重试 '+lineLabel() + '…', 'loading');
      const token = attempt;
      window.setTimeout(() => {
        if (g !== gen || token !== attempt || disposed || finished) return;
        void fetchAndStart(g, token);
      }, 800);
      return;
    }
    const tried = Math.max(1, Number(channel.lineCount) || lineCount || 1);
    if (networkFailures === 0 && (unsupportedFailures > 0 || mediaFailures > 0)) {
      finishFailure(g, formatFailureText());
      return;
    }
    const finalReason = lastError === '直播信号中断' ? '直播信号中断'
      : lastError === '缓冲超时' ? '加载超时' : '网络或线路暂时不可用';
    finishFailure(g, finalReason + '（已尝试 ' + tried + ' 条线路）。' + retryHint());
  }

  /* ----------------------------- 续期 ----------------------------- */

  function scheduleRenewal() {
    clearRenewTimer();
    if (finished || !leaseId || !channel || disposed) return;
    const now = Date.now();
    let delay = expiresAt - now - 60000;
    if (delay < 5000) {
      delay = Math.max(1000, Math.min(30000, Math.floor((expiresAt - now) / 2)));
    }
    delay = Math.max(1000, Math.min(delay, 2000000000));
    const g = gen;
    renewTimer = window.setTimeout(() => {
      renewTimer = null;
      if (g === gen && !disposed) void renewLease(g);
    }, delay);
  }

  function reloadMediaSource(newUrl) {
    const currentTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const resume = wantPlaying;
    try {
      video.src = newUrl;
      video.load();
    } catch {
      failCurrentLine(gen, attempt, 'media');
      return;
    }
    if (currentTime > 0.5) {
      video.addEventListener('loadedmetadata', () => {
        try { video.currentTime = currentTime; } catch { /* ignore */ }
      }, { once: true });
    }
    if (resume) tryPlay(gen, attempt);
  }

  function handleRenewalError(g, err) {
    if (g !== gen || disposed) return;
    if (err instanceof ApiError && err.status === 401) return;
    const retriable = !(err instanceof ApiError) || err.status === 0 || err.status >= 500;
    const remaining = expiresAt - Date.now();
    if (retriable && remaining > 15000) {
      clearRenewTimer();
      const delay = Math.max(2000, Math.min(15000, remaining - 10000));
      renewTimer = window.setTimeout(() => {
        renewTimer = null;
        if (g === gen && !disposed) void renewLease(g);
      }, delay);
      return;
    }
    finishFailure(g, '播放授权续期失败：' + requestFailureText(err));
  }

  function renewLease(g) {
    const token = attempt;
    return queueGrant(() => renewCurrentLease(g, token));
  }

  async function renewCurrentLease(g, renewalAttempt) {
    if (g !== gen || renewalAttempt !== attempt || disposed || finished || !leaseId || !channel) return;
    const chId = physical().id;
    const li = lineIndex;
    const mapping = mappingVersion;
    const epoch = leaseEpoch;
    let reusedLease = leaseId;
    try {
      let resp;
      try {
        resp = await requestPlay(chId, li, reusedLease);
      } catch (err) {
        if (err instanceof ApiError && (err.status === 404 || err.status === 409) &&
            g === gen && renewalAttempt === attempt && !disposed && !finished) {
          const oldLease = leaseId;
          leaseId = null;
          await releaseLeaseById(oldLease);
          if (g !== gen || renewalAttempt !== attempt || disposed || finished) return;
          reusedLease = null;
          resp = await requestPlay(chId, li, null);
        } else {
          throw err;
        }
      }
      keepGrantLease(resp, epoch, reusedLease);
      if (g !== gen || renewalAttempt !== attempt || disposed || finished) return;
      if (mapping !== mappingVersion) {
        clearRenewTimer();
        renewTimer = window.setTimeout(() => {
          renewTimer = null;
          if (g === gen && !disposed && !finished) void renewLease(g);
        }, 0);
        return;
      }
      const previousStrategy = strategy;
      if (!applyGrant(resp)) {
        finishFailure(g, '播放授权续期失败：播放信息无效，请' + retryHint());
        return;
      }
      if (!mediaActive || finished) return;
      const desired = desiredStrategyFor(kind);
      if (desired === 'none') {
        finishFailure(g, formatFailureText());
        return;
      }
      if (desired === 'hls' && previousStrategy === 'hls' && hls) {
        try { hls.loadSource(url); } catch { failCurrentLine(g, attempt, 'media'); }
      } else if ((desired === 'progressive' && previousStrategy === 'progressive') ||
                 (desired === 'native' && previousStrategy === 'native')) {
        reloadMediaSource(url);
      } else {
        attempt += 1;
        destroyMedia();
        startMedia(g, attempt);
      }
    } catch (err) {
      if (g !== gen || renewalAttempt !== attempt || disposed) return;
      if (err instanceof ApiError && err.status === 401) return;
      handleRenewalError(g, err);
    }
  }

  /* ----------------------------- 视频事件 ----------------------------- */

  function onCanPlay() {
    if (mediaActive && video.readyState >= 3) clearWatchdog();
  }

  function onPlay() {
    if (mediaActive || holdingMedia) wantPlaying = true;
  }

  function onPlaying() {
    if (disposed || finished || !mediaActive || !channel || video.paused) return;
    clearWatchdog();
    wantPlaying = true;
    if (lastSuccess !== attempt) {
      lastSuccess = attempt;
      reportPlaybackStart('live');
      noteLine(true);
      // Only a confirmed playback writes the global preference. The key is the
      // stable group::title (not the per-source channel id), and the value is
      // the line that actually played. Failed attempts/fallbacks never write.
      if(variant===0) void rememberSource(apiRequest, 'live', channelKeyOf(channel), lineIndex);
      if (!hasPlayed) options.onWatched(channel);
      hasPlayed = true;
    }
    elements.eyebrow.textContent = '正在播放';
    paintHeader();
    setStatus('正在播放：' + displayName() + ' · ' + lineLabel() + (routeChange?' · '+routeChange:''), 'playing');
  }

  function onWaiting() {
    if (disposed || finished || !mediaActive || !channel) return;
    if (!wantPlaying || video.readyState >= 3) return;
    if (watchdogTimer === null) startWatchdog(gen, attempt);
    setStatus('正在缓冲 · ' + lineLabel() + '…', 'loading');
  }

  function onPause() {
    if (video.ended || !video.paused) return;
    if (holdingMedia) {
      wantPlaying = false;
      return;
    }
    if (disposed || finished || !mediaActive || !channel || video.readyState < 2) return;
    clearWatchdog();
    wantPlaying = false;
    setStatus('已暂停 · ' + lineLabel(), 'paused');
  }

  function onEnded() {
    if (disposed || finished || !mediaActive || !channel) return;
    if (wantPlaying && kind === 'hls') {
      lastError = '直播信号中断';
      failCurrentLine(gen, attempt, 'network');
      return;
    }
    wantPlaying = false;
    setStatus('播放已结束。可重新点击频道或“播放”按钮重试。', 'idle');
  }

  function onVideoError() {
    if (disposed || finished || !mediaActive || !channel) return;
    console.warn('MyTV video',video.error?.code);
    failCurrentLine(gen, attempt, 'media');
  }

  video.addEventListener('loadeddata', onCanPlay);
  video.addEventListener('canplay', onCanPlay);
  video.addEventListener('play', onPlay);
  video.addEventListener('playing', onPlaying);
  video.addEventListener('waiting', onWaiting);
  video.addEventListener('stalled', onWaiting);
  video.addEventListener('pause', onPause);
  video.addEventListener('ended', onEnded);
  video.addEventListener('error', onVideoError);

  /* ----------------------------- 对外方法 ----------------------------- */

  async function playChannel(nextChannel,source=0,manualLine=null) {
    if (disposed || !nextChannel) return;
    const g = ++gen;
    attempt += 1;
    clearRenewTimer();
    clearWatchdog();
    holdingMedia = holdingMedia || (mediaActive && !video.paused && !video.ended && video.readyState >= 2);
    if (!holdingMedia) destroyMedia();
    // The outgoing stream keeps playing while the replacement is authorized.
    // Its media events no longer belong to the channel now selected in the UI.
    mediaActive = false;
    switching = true;
    routeChange=manualLine===null?'':'已手动切换';
    channel = nextChannel;
    lineIndex = 0;
    lineCount = Number.isInteger(nextChannel.lineCount) ? Math.max(0, nextChannel.lineCount) : 0;
    finished = false;
    wantPlaying = true;
    unsupportedFailures = 0;
    otherFailures = 0;
    networkFailures = 0;
    mediaFailures = 0;
    linePass = 0;
    hasPlayed = false;
    attemptedLines.clear();
    attemptedLineKeys.clear();
    triedSources.clear();
    selectVariant(source);
    rebuildPicker();
    // Prefer the last successfully played line for this stable channel key.
    // The preference stores a variant-0 index, so it must not be applied to a
    // manually selected alternate variant. A source-version refresh with no
    // remembered index falls back to the existing health ranking above.
    if (variant === 0) {
      const rememberedLine = getPreferredLine(channelKeyOf(nextChannel));
      if (Number.isInteger(rememberedLine) && rememberedLine >= 0 && rememberedLine < lineCount) {
        lineIndex = rememberedLine;
      }
    }
    if (Number.isInteger(manualLine) && manualLine >= 0 && manualLine < lineCount) lineIndex = manualLine;
    elements.empty.hidden = true;
    elements.eyebrow.textContent = '正在连接';
    paintHeader();
    setStatus('正在请求播放地址 · ' + lineLabel() + '…', 'loading');
    if (onActiveChannel) onActiveChannel(channel.id);
    if (lineCount <= 0) {
      finishFailure(g, noLineFailureText());
      return;
    }
    const token = attempt;
    await fetchAndStart(g, token);
  }

  function togglePlay() {
    if (!channel) return 'no-channel';
    if (switching) {
      if (!holdingMedia || video.ended) return 'pending';
      wantPlaying = video.paused;
      if (wantPlaying) {
        try { video.play()?.catch(() => {}); } catch { /* ignore */ }
        return 'played';
      }
      try { video.pause(); } catch { /* ignore */ }
      return 'paused';
    }
    if (finished || !mediaActive) {
      void playChannel(channel);
      return 'restarted';
    }
    if (video.ended) {
      wantPlaying = true;
      void playChannel(channel);
      return 'restarted';
    }
    if (video.paused) {
      wantPlaying = true;
      tryPlay(gen, attempt);
      return 'played';
    }
    wantPlaying = false;
    try { video.pause(); } catch { /* ignore */ }
    return 'paused';
  }

  function reset(resetOptions = {}) {
    gen += 1;
    attempt += 1;
    leaseEpoch += 1;
    switching = false;
    clearRenewTimer();
    clearWatchdog();
    finished = false;
    wantPlaying = false;
    destroyMedia();
    const oldLease = leaseId;
    leaseId = null;
    channel = null;
    picker.hidden=true;picker.replaceChildren();
    lineIndex = 0;
    lineCount = 0;
    kind = null;
    url = null;
    expiresAt = 0;
    unsupportedFailures = 0;
    otherFailures = 0;
    networkFailures = 0;
    mediaFailures = 0;
    linePass = 0;
    if (oldLease && resetOptions?.keepLease !== true) void releaseLeaseById(oldLease);
    if (onActiveChannel) onActiveChannel(null);
    showIdleDefaults();
    return oldLease;
  }

  function dispose() {
    if (disposed) return;
    endLiveMeasurement?.();
    disposed = true;
    gen += 1;
    attempt += 1;
    leaseEpoch += 1;
    switching = false;
    clearRenewTimer();
    clearWatchdog();
    finished = true;
    wantPlaying = false;
    destroyMedia();
    const l = leaseId;
    leaseId = null;
    if (l) sendStopKeepalive(l);
  }

  showIdleDefaults();

  return {
    playChannel,
    adoptChannel,
    togglePlay,
    reset,
    dispose,
    hint,
    showRestored,
    showIdle,
    hasChannel: () => Boolean(channel),
    getChannel: () => channel,
    getActiveChannelId: () => (channel ? channel.id : null),
    getLeaseId: () => leaseId,
    getHls: () => hls,
    supportsDvr: () => mediaActive && (strategy === 'native' || strategy === 'hls')
      && (hls?.levels?.[hls.currentLevel]?.details?.live ?? video.duration === Infinity),
  };
}

/* ------------------------------- 直播页 ------------------------------- */

const FAVORITES_FILTER = '__favorites__';

function makeStatePanel(spec) {
  const kind = spec.kind || 'empty';
  const children = [];
  if (kind === 'loading') {
    children.push(h('span', { class: 'spinner', 'aria-hidden': 'true' }));
  }
  if (spec.title) children.push(h('p', { class: 'state-title' }, spec.title));
  if (spec.detail) children.push(h('p', {}, spec.detail));
  if (typeof spec.retry === 'function') {
    const button = h('button', { type: 'button', class: 'btn btn-soft btn-sm' }, spec.retryLabel || '重试');
    button.addEventListener('click', () => { button.disabled = true; spec.retry(); });
    children.push(button);
  }
  const attrs = { class: 'state-panel' + (kind === 'error' ? ' is-error' : '') };
  if (kind === 'error') attrs.role = 'alert';
  return h('div', attrs, ...children);
}

function renderLivePage(initialSnapshot = null) {
  document.title = '直播 · ' + APP_NAME;
  const root = fromTemplate('tpl-live');
  const topbarSlot = root.querySelector('[data-topbar-slot]');
  if (topbarSlot) topbarSlot.replaceWith(renderTopbar('live'));
  appRoot.replaceChildren(root);

  const els = {
    sourceSelect: byId('source-select', root),
    sourceRefresh: byId('live-refresh-btn', root),
    sourceMeta: byId('source-meta', root),
    groupNav: byId('group-nav', root),
    channelList: byId('channel-list', root),
    search: byId('channel-search', root),
    searchClear: byId('channel-search-clear', root),
    resultCount: byId('channel-result-count', root),
    video: byId('video-player', root),
    playerPanel: byId('player-panel', root),
    playerEmpty: byId('player-empty', root),
    status: byId('player-status', root),
    statusRow: byId('player-status-row', root),
    nowTitle: byId('now-playing-title', root),
    nowMeta: byId('now-playing-meta', root),
    nowBadge: byId('now-playing-line', root),
    nowEyebrow: byId('now-playing-eyebrow', root),
    playBtn: byId('player-play', root),
    muteBtn: byId('player-mute', root),
    volume: byId('player-volume', root),
    fullscreenBtn: byId('player-fullscreen', root),
  };
  const video = els.video;

  let disposed = false;
  const abort = new AbortController();
  const signal = abort.signal;
  const viewportRevision = trackViewportInteraction(window, signal);

  let sources = [];
  let channels = [];
  let groups = [];
  let channelById = new Map();
  let channelsByGroup = new Map();
  let selectedSourceId = null;
  let selectedGroup = null; // null = 全部；FAVORITES_FILTER = 收藏；其它 = 分组名
  let searchRaw = '';
  let searchQuery = '';
  let sourceName = '';
  const sync = accountSync;
  const prefs = defaultPrefs();
  const historyFilter = Symbol('history');
  const customPrefix = '__liveGroup:';
  const historyMap = new Map();
  const favoriteSet = new Map();
  let customGroups = [];
  let lastChannelKey;
  const liveSession = authState;
  const storageNote = root.querySelector('.storage-note');
  if (storageNote) storageNote.textContent = '收藏、观看记录与线路偏好随账号同步。';
  function loadLibrary() {
    favoriteSet.clear();
    for (const row of sync.list('liveFav')) {
      favoriteSet.set(row.id, Array.isArray(row.groups) ? row.groups.filter(id => typeof id === 'string') : []);
    }
    historyMap.clear();
    for (const row of sync.list('liveHistory')) historyMap.set(row.id, Number(row.at) || 0);
    customGroups = sync.list('liveGroup').filter(g => typeof g.name === 'string' && g.name.trim());
    const settings = sync.list('livePrefs');
    const audio = settings.find(item => item.id === 'audio');
    const selection = settings.find(item => item.id === 'selection');
    prefs.volume = clampNumber(audio?.volume, 0, 1, 1);
    prefs.muted = audio?.muted === true;
    prefs.lastSourceId = typeof selection?.lastSourceId === 'string' ? selection.lastSourceId : null;
    lastChannelKey = typeof selection?.lastChannelKey === 'string' ? selection.lastChannelKey : null;
    if (typeof selectedGroup === 'string' && selectedGroup.startsWith(customPrefix)
        && !customGroups.some(g => customPrefix + g.id === selectedGroup)) selectedGroup = FAVORITES_FILTER;
  }
  const pendingLibraryChanges = new Set();
  let libraryRefreshQueued = false;
  function refreshLibrary(changed = null) {
    pendingLibraryChanges.clear();
    if (disposed) return;
    const lastBefore = lastChannelKey;
    loadLibrary();
    if (catalogLoaded) {
      restoredChannel = channels.find(ch => channelKeyOf(ch) === lastChannelKey) || null;
      if (!playback.hasChannel()) {
        if (restoredChannel) playback.showRestored(restoredChannel);
        else playback.showIdle();
      }
      if (!changed || ['liveFav','liveGroup','liveHistory'].some(kind => changed.has(kind))) renderGroupNav();
      if (!changed || changed.has('liveFav') || changed.has('liveGroup') || changed.has('liveOrder') ||
          (changed.has('liveHistory') && selectedGroup === historyFilter)) {
        renderChannelList();
      } else if (lastBefore !== lastChannelKey) {
        for (const row of channelRows()) {
          row.classList.toggle('is-last', rowKey(row) === lastChannelKey && !row.classList.contains('is-active'));
        }
      }
    }
  }
  loadLibrary();
  // Global (account-independent) playback preferences load in the background;
  // a slow or failed request must never delay the live page or playback.
  void loadSourceMemory(apiRequest);
  let restoredChannel = null;
  let restoreSeq = 0;
  let sourceSeq = 0;
  let catalogSeq = 0;
  let catalogLoaded = false;
  let listRenderQueued = false;
  const unsubscribe = sync.subscribe(changed => {
    for (const kind of ['liveFav','liveGroup','liveHistory','livePrefs','liveOrder']) {
      if (changed.has(kind)) pendingLibraryChanges.add(kind);
    }
    if (libraryRefreshQueued || !pendingLibraryChanges.size) return;
    libraryRefreshQueued = true;
    queueMicrotask(() => {
      libraryRefreshQueued = false;
      if (disposed || !pendingLibraryChanges.size) return;
      const kinds = new Set(pendingLibraryChanges);
      if (catalogLoaded && kinds.has('liveOrder')) applyOrder();
      refreshLibrary(kinds);
    });
  });

  const playback = createPlaybackController({
    video, sync,
    onWatched(ch) {
      if (disposed) return;
      lastChannelKey = channelKeyOf(ch);
      sync.put('livePrefs', {id:'selection', lastSourceId:selectedSourceId, lastChannelKey});
      sync.put('liveHistory', {id:lastChannelKey, at:Date.now()});
      for (const old of sync.list('liveHistory').slice(60)) sync.remove('liveHistory', old.id);
    },
    elements: {
      title: els.nowTitle,
      meta: els.nowMeta,
      badge: els.nowBadge,
      status: els.status,
      statusRow: els.statusRow,
      empty: els.playerEmpty,
      eyebrow: els.nowEyebrow,
    },
    getSourceName: () => sourceName,
    getPreferredLine: key => preferredLiveLine(key),
    onActiveChannel: (id) => updateActiveChannel(id),
  });

  const stopLiveForAudio = async () => {
    const lease = playback.getLeaseId();
    playback.reset({keepLease: true});
    if (lease) {
      await apiRequest('/api/play/stop', {
        method: 'POST', body: {leaseId: lease}, redirectOn401: false,
      }).catch(() => {});
    }
  };
  activeVideoStop = stopLiveForAudio;
  const liveController = {capture: captureLiveState, captureList: captureLiveList, restore: restoreLiveState};
  liveNavigation = liveController;
  viewCleanup = () => {
    if (activeVideoStop === stopLiveForAudio) activeVideoStop = null;
    disposed = true;
    if (liveNavigation === liveController) liveNavigation = null;
    unsubscribe();
    clearTimeout(digitTimeout);
    playerCleanup?.();
    epgCleanup?.();
    closeAllViews();
    abort.abort();
    playback.dispose();
  };

  // Main player remains the target of channel navigation and remote controls.
  const shell = video.parentElement;
  const wall = h('div',{class:'live-wall'});
  shell.before(wall);
  wall.append(shell);
  const playerCleanup = enhancePlayer(video, {live:true, getHls:playback.getHls});
  const epg = h('div',{id:'epg'});
  let epgCleanup;
  let previousChannel = null;
  let visibleChannels = [];
  const secondary = new Map();
  let digitTimeout;
  const numberInput = h('input',{inputmode:'numeric',type:'text',pattern:'[0-9]+',maxlength:5,
    'aria-label':'频道号',placeholder:'台号',autocomplete:'off'});
  const lastButton = actionButton('回看上台',()=>activateChannel(previousChannel));
  lastButton.textContent = '返回上次';
  lastButton.title = '返回上次频道 (Q)';
  lastButton.disabled = true;
  const addView = actionButton('＋ 分屏',()=>pickChannel());
  const closeViews = actionButton('单屏',()=>closeAllViews(),'btn-ghost');
  closeViews.hidden = true;
  const tools = h('div',{class:'live-tune'},
    actionButton('上一台',()=>stepChannel(-1)),
    actionButton('下一台',()=>stepChannel(1)),
    lastButton,
    h('form',{on:{submit:e=>{e.preventDefault();tuneNumber();}}},numberInput,actionButton('转台',tuneNumber)),
    addView,closeViews);
  const hint = root.querySelector('.player-hint');
  hint.before(tools,epg);
  hint.textContent = '数字键选台，＋ / − 切台，Q 返回上次频道。分屏每路单独使用并发名额与流量，关闭即释放。';
  const dvrRange = h('input',{type:'range',step:1,'aria-label':'直播时移'});
  const dvrLabel = h('span',{});
  const dvrBox = h('div',{class:'live-dvr',hidden:true},dvrLabel,dvrRange,actionButton('回到直播',()=>{
    const range = seekWindow();
    if (!range) return;
    video.currentTime = range.end;
    video.play().catch(()=>{});
  }));
  wall.after(dvrBox);
  function seekWindow() {
    if (!video.seekable.length || !playback.supportsDvr()) return;
    const n = video.seekable.length - 1;
    const start = Math.ceil(video.seekable.start(n));
    const edge = video.seekable.end(n);
    const target = playback.getHls()?.liveSyncPosition;
    const end = Math.floor(Number.isFinite(target) ? Math.min(edge,target) : edge - 2);
    if (end - start >= 8) return {start,end};
  }
  function dvrTime(secs) {
    return Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2,'0');
  }
  let scrubbing = false;
  function refreshDvr() {
    const range = seekWindow();
    dvrBox.hidden = !range;
    if (!range || scrubbing) return;
    dvrRange.min = range.start;
    dvrRange.max = range.end;
    dvrRange.value = Math.round(video.currentTime);
    const lag = range.end - Number(dvrRange.value);
    dvrLabel.textContent = lag > 2 ? '落后 ' + dvrTime(lag) : '可回看 ' + dvrTime(range.end - range.start);
  }
  dvrRange.oninput = () => {
    scrubbing = true;
    dvrLabel.textContent = '回看 ' + dvrTime(Number(dvrRange.max) - Number(dvrRange.value));
  };
  dvrRange.onchange = () => {
    scrubbing = false;
    const range = seekWindow();
    if (range) video.currentTime = Math.max(range.start, Math.min(range.end,Number(dvrRange.value)));
    refreshDvr();
  };
  dvrRange.onpointercancel = () => { scrubbing = false; refreshDvr(); };
  for (const name of ['timeupdate','progress','durationchange','emptied'])
    video.addEventListener(name,refreshDvr,{signal});

  function stepChannel(delta) {
    if (!catalogLoaded || !visibleChannels.length) return;
    const index = visibleChannels.indexOf(playback.getChannel() || restoredChannel);
    const count = visibleChannels.length;
    activateChannel(visibleChannels[index < 0 ? (delta < 0 ? count-1 : 0) : (index + delta + count) % count]);
  }
  function tuneNumber() {
    clearTimeout(digitTimeout);
    const index = Number(numberInput.value) - 1;
    numberInput.value = '';
    if (!catalogLoaded || !channels[index]) return showToast('未找到这个频道号','error');
    activateChannel(channels[index]);
  }
  window.addEventListener('keydown', e => {
    if (!catalogLoaded || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey ||
        document.querySelector('dialog[open]') || e.target?.isContentEditable ||
        /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName)) return;
    if (/^[0-9]$/.test(e.key)) {
      e.preventDefault();
      clearTimeout(digitTimeout);
      numberInput.value = (numberInput.value + e.key).slice(-5);
      digitTimeout = setTimeout(tuneNumber,1100);
    } else if (e.key === 'Enter' && numberInput.value) {
      e.preventDefault(); tuneNumber();
    } else if (e.key === 'Escape' && numberInput.value) {
      clearTimeout(digitTimeout); numberInput.value = '';
    } else if (!e.repeat && ['+','-','=','q','Q'].includes(e.key)) {
      e.preventDefault();
      if (e.key.toLowerCase() === 'q') activateChannel(previousChannel);
      else stepChannel(e.key === '-' ? -1 : 1);
    }
  },{signal});
  numberInput.onfocus = () => clearTimeout(digitTimeout);
  window.addEventListener('mytv:remote', e => {
    if (!catalogLoaded) return;
    const {action,id} = e.detail || {};
    if (action === 'next' || action === 'prev') stepChannel(action === 'next' ? 1 : -1);
    if (action === 'channel') activateChannel(channelById.get(id));
  },{signal});

  function closeView(id) {
    const slot = secondary.get(id);
    if (!slot) return;
    slot.controller.dispose();
    slot.card.remove();
    secondary.delete(id);
    addView.disabled = false;
    closeViews.hidden = secondary.size === 0;
    wall.classList.toggle('is-multi',secondary.size > 0);
  }
  function closeAllViews() {
    for (const id of secondary.keys()) closeView(id);
  }
  function hasSecondaryChannel(key) {
    if (!key) return false;
    for (const slot of secondary.values()) {
      if (slot.channelKey === key) return true;
    }
    return false;
  }
  function reconcileSecondaryViews() {
    for (const id of [...secondary.keys()]) {
      const slot = secondary.get(id);
      if (!slot) continue;
      const match = channels.find(ch => channelKeyOf(ch) === slot.channelKey) || null;
      if (!match) {
        closeView(id);
        continue;
      }
      slot.channel = match;
      if (slot.controller.getChannel() !== match) slot.controller.adoptChannel?.(match);
    }
  }
  function resetLiveRuntime() {
    clearTimeout(digitTimeout);
    numberInput.value = '';
    scrubbing = false;
    dvrBox.hidden = true;
    epgCleanup?.();
    epgCleanup = null;
    epg.replaceChildren();
    closeAllViews();
    previousChannel = null;
    lastButton.disabled = true;
  }

  function serializeLiveGroup(group = selectedGroup) {
    if (group === null) return {kind: 'all'};
    if (group === FAVORITES_FILTER) return {kind: 'favorites'};
    if (group === historyFilter) return {kind: 'history'};
    if (typeof group === 'string' && group.startsWith(customPrefix)) {
      return {kind: 'custom', id: group.slice(customPrefix.length)};
    }
    return {kind: 'group', name: typeof group === 'string' ? group : ''};
  }

  function readLiveGroup(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') {
      if (value === FAVORITES_FILTER) return FAVORITES_FILTER;
      if (value.startsWith(customPrefix)) return value;
      return value || null;
    }
    if (typeof value !== 'object' || Array.isArray(value)) return null;
    if (value.kind === 'all') return null;
    if (value.kind === 'favorites') return FAVORITES_FILTER;
    if (value.kind === 'history') return historyFilter;
    if (value.kind === 'custom' && typeof value.id === 'string' && value.id) {
      return customPrefix + value.id;
    }
    if (value.kind === 'group' && typeof value.name === 'string' && value.name) return value.name;
    return null;
  }

  function normalizeLiveGroup() {
    if (selectedGroup === null || selectedGroup === FAVORITES_FILTER || selectedGroup === historyFilter) return;
    if (typeof selectedGroup === 'string' && selectedGroup.startsWith(customPrefix)) {
      const id = selectedGroup.slice(customPrefix.length);
      if (!customGroups.some(group => group.id === id)) selectedGroup = null;
      return;
    }
    if (!groups.some(group => String(group.name) === selectedGroup)) selectedGroup = null;
  }

  const channelRows = () => els.channelList.querySelectorAll('.channel-item');
  const rowKey = row => row.dataset.channelKey;
  let listFocus = null;
  root.addEventListener('focusin', event => {
    const focus = captureLiveFocus(event.target);
    if (focus && focus.type !== 'id') listFocus = focus;
  }, {signal});

  function captureLiveFocus(active = document.activeElement) {
    if (!active || typeof active.closest !== 'function' || !root.contains(active)) return null;
    if (active === els.search) return {type: 'search'};
    if (active === els.sourceSelect) return {type: 'source'};
    const channel = active.closest('.channel-item');
    if (channel && els.channelList.contains(channel)) {
      return {
        type: 'channel',
        id: channel.dataset.channelId || '',
        key: rowKey(channel),
        action: active.dataset?.action === 'favorite' ? 'favorite' : 'play',
      };
    }
    const group = active.closest('button[data-group-kind]');
    if (group && els.groupNav.contains(group)) {
      return {type: 'group', kind: group.dataset.groupKind || '', name: group.dataset.groupName || ''};
    }
    if (active === els.channelList) return {type: 'channel-list'};
    if (active.id) return {type: 'id', id: active.id};
    return null;
  }

  function readLiveFocus(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (value.type === 'search' || value.type === 'source' || value.type === 'channel-list') return {type: value.type};
    if (value.type === 'channel') {
      return {
        type: 'channel',
        id: typeof value.id === 'string' ? value.id : '',
        key: typeof value.key === 'string' ? value.key : '',
        action: value.action === 'favorite' ? 'favorite' : 'play',
      };
    }
    if (value.type === 'group') {
      return {
        type: 'group',
        kind: typeof value.kind === 'string' ? value.kind : '',
        name: typeof value.name === 'string' ? value.name : '',
      };
    }
    if (value.type === 'id' && typeof value.id === 'string' && value.id) {
      return {type: 'id', id: value.id.slice(0, 120)};
    }
    return null;
  }

  function resolveLiveFocus(value) {
    if (!value) return null;
    if (value.type === 'search') return els.search;
    if (value.type === 'source') return els.sourceSelect;
    if (value.type === 'channel-list') return els.channelList;
    if (value.type === 'channel') {
      const rows = Array.from(channelRows());
      const item = rows.find(row => row.dataset.channelId === value.id)
        || (value.key && rows.find(row => rowKey(row) === value.key));
      return item?.querySelector(value.action === 'favorite' ? '[data-action="favorite"]' : '.channel-main') || null;
    }
    if (value.type === 'group') {
      const buttons = els.groupNav.querySelectorAll('button[data-group-kind]');
      for (const button of buttons) {
        if ((button.dataset.groupKind || '') !== value.kind) continue;
        if (value.kind === 'group' || value.kind === 'custom') {
          if ((button.dataset.groupName || '') !== value.name) continue;
        }
        return button;
      }
      return null;
    }
    if (value.type === 'id') return byId(value.id, root);
    return null;
  }

  function readLiveSnapshot(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const stringOrNull = input => typeof input === 'string' && input ? input.slice(0, 240) : null;
    const nonNegative = input => clampNumber(input, 0, 10000000, 0);
    return {
      version: 1,
      sourceId: stringOrNull(value.sourceId),
      group: readLiveGroup(value.group),
      query: typeof value.query === 'string' ? value.query.slice(0, 200) : '',
      channelListScrollTop: Math.round(nonNegative(value.channelListScrollTop)),
      anchor: value.anchor,
      pageScrollX: Math.round(nonNegative(value.pageScrollX)),
      pageScrollY: Math.round(nonNegative(value.pageScrollY)),
      focus: readLiveFocus(value.focus),
      activeChannelId: stringOrNull(value.activeChannelId),
      activeChannelKey: stringOrNull(value.activeChannelKey),
      restoredChannelKey: stringOrNull(value.restoredChannelKey),
      previousChannelKey: stringOrNull(value.previousChannelKey),
      viewportRevision: viewportRevision(),
    };
  }

  function captureLiveState() {
    const active = playback.getChannel();
    const bounds = els.channelList.getBoundingClientRect();
    return {
      version: 1,
      sourceId: selectedSourceId,
      group: serializeLiveGroup(),
      query: searchRaw,
      channelListScrollTop: Math.max(0, Math.round(Number(els.channelList.scrollTop) || 0)),
      anchor: captureScrollAnchor(channelRows(), rowKey, bounds.top, bounds.bottom),
      pageScrollX: Math.max(0, Math.round(Number(window.scrollX) || 0)),
      pageScrollY: Math.max(0, Math.round(Number(window.scrollY) || 0)),
      focus: captureLiveFocus(),
      activeChannelId: active && typeof active.id === 'string' ? active.id : null,
      activeChannelKey: active ? channelKeyOf(active) : null,
      restoredChannelKey: restoredChannel ? channelKeyOf(restoredChannel) : null,
      previousChannelKey: previousChannel ? channelKeyOf(previousChannel) : null,
    };
  }

  function captureLiveList() {
    if (!catalogLoaded) return null;
    const snapshot = captureLiveState();
    return {...snapshot, focus:listFocus, activeChannelId:null, activeChannelKey:null,
      restoredChannelKey:snapshot.activeChannelKey || snapshot.restoredChannelKey, previousChannelKey:null};
  }

  function findSnapshotChannel(id, key) {
    if (id) {
      const byIdMatch = channelById.get(id);
      if (byIdMatch && (!key || channelKeyOf(byIdMatch) === key)) return byIdMatch;
    }
    if (key) return channels.find(channel => channelKeyOf(channel) === key) || null;
    return null;
  }

  function restoreLiveViewport(state) {
    if (!state || (state.viewportRevision !== undefined && state.viewportRevision !== viewportRevision())) return;
    const scrollTop = clampNumber(state.channelListScrollTop, 0, 10000000, 0);
    const pageX = clampNumber(state.pageScrollX, 0, 10000000, 0);
    const pageY = clampNumber(state.pageScrollY, 0, 10000000, 0);
    const bounds = els.channelList.getBoundingClientRect();
    const offset = scrollAnchorDelta(channelRows(), rowKey, state.anchor, bounds.top);
    els.channelList.scrollTop = offset === null ? scrollTop : els.channelList.scrollTop + offset;
    if (typeof window.scrollTo === 'function') {
      try { window.scrollTo(pageX, pageY); } catch { /* ignore scroll failures */ }
    }
    focusLiveControl(state.focus);
  }

  function focusLiveControl(focus) {
    try { resolveLiveFocus(focus)?.focus({preventScroll:true}); } catch { /* ignore focus failures */ }
  }
  function addScreen(ch) {
    const key = channelKeyOf(ch);
    const mainChannel = playback.getChannel();
    if (!catalogLoaded || secondary.size >= 3 || hasSecondaryChannel(key) ||
        (mainChannel && channelKeyOf(mainChannel) === key)) return;
    const slotId = ch.id;
    const screen = h('video',{controls:true,playsinline:true,preload:'none','aria-label':'分屏 ' + ch.title});
    screen.muted = true;
    const status = h('span',{role:'status'});
    const statusRow = h('div',{class:'live-mini-status'}, status);
    const title = h('strong',{});
    let controller;
    let slot;
    const card = h('div',{class:'live-mini'},
      h('div',{class:'live-mini-head'}, title,
        actionButton('重试',()=>slot?.channel && controller?.playChannel(slot.channel),'btn-ghost'),
        actionButton('关闭',()=>closeView(slotId),'btn-ghost')),
      h('div',{class:'video-shell'},screen), statusRow);
    controller = createPlaybackController({
      video:screen, sync,
      elements:{title,status,statusRow,empty:h('span'),badge:h('span'),eyebrow:h('span'),meta:h('span')},
      getPreferredLine: key => preferredLiveLine(key),
      onWatched() {
        if (!disposed && secondary.has(slotId)) {
          sync.put('liveHistory',{id:slot?.channelKey || key,at:Date.now()});
          for (const old of sync.list('liveHistory').slice(60)) sync.remove('liveHistory',old.id);
          refreshLibrary();
        }
      },
    });
    slot = {id:slotId, channel:ch, channelKey:key, controller, card};
    secondary.set(slotId,slot);
    wall.classList.add('is-multi');
    wall.append(card);
    addView.disabled = secondary.size >= 3;
    closeViews.hidden = false;
    void controller.playChannel(ch);
  }
  function pickChannel() {
    if (!catalogLoaded || !channels.length) return;
    if (!playback.hasChannel()) return showToast('请先选择主画面频道');
    const modal = h('dialog',{class:'modal live-picker','aria-label':'添加分屏'});
    const list = h('div',{class:'live-pick-list'});
    const search = h('input',{type:'search',placeholder:'输入频道名称或台号','aria-label':'查找分屏频道'});
    function draw() {
      const q = search.value.trim().toLowerCase();
      const mainChannel = playback.getChannel();
      const matches = channels.filter(ch=>!hasSecondaryChannel(channelKeyOf(ch)) && (!mainChannel || channelKeyOf(ch) !== channelKeyOf(mainChannel)) &&
        (String(ch.number) === q || (ch.title+' '+ch.group).toLowerCase().includes(q)));
      list.replaceChildren(...matches.map(ch=>actionButton(ch.number+' · '+ch.title,()=>{
        modal.close();
        addScreen(ch);
      },'btn-ghost')));
      if (!matches.length) list.append('没有可添加的频道');
    }
    search.oninput = draw;
    modal.append(h('div',{class:'live-mini-head'},h('strong',{},'添加分屏'),actionButton('取消',()=>modal.close())),
      h('p',{class:'section-sub'},'最多四路，新增画面默认静音。实际路数受账号并发与流量限制。'),search,list);
    modal.addEventListener('close',()=>modal.remove(),{once:true});
    els.playerPanel.append(modal);
    draw();
    modal.showModal();
  }

  // Persist only changed positions. Sibling filters use the same global order.
  let reordering = false;
  let hasCustomOrder = false;
  const editOrder = actionButton('调整顺序',()=>{
    reordering = !reordering;
    editOrder.textContent = reordering ? '完成排序' : '调整顺序';
    if (reordering) {
      selectedGroup = null;
      els.search.value = '';
      syncSearchState();
      renderGroupNav();
    }
    resetOrder.hidden = !reordering;
    renderChannelList();
  },'btn-ghost');
  const resetOrder = actionButton('恢复默认',()=>{
    if (!confirm('恢复当前直播源的默认频道顺序？')) return;
    for (const row of sync.list('liveOrder')) if (row.source === selectedSourceId) sync.remove('liveOrder',row.id);
    applyOrder();
    renderChannelList();
  },'btn-ghost');
  resetOrder.hidden = true;
  const sortBar = h('div',{class:'live-sort'},editOrder,resetOrder);
  els.resultCount.before(sortBar);
  sortBar.prepend(els.resultCount);
  function applyOrder() {
    const saved = new Map(sync.list('liveOrder').filter(r=>r.source === selectedSourceId && Number.isFinite(r.rank)).map(r=>[r.id,r.rank]));
    hasCustomOrder = saved.size > 0;
    for (const ch of channels) ch.rank = saved.get(ch.sortId) ?? ch.defaultOrder;
    channels.sort((a,b)=>a.rank-b.rank || a.defaultOrder-b.defaultOrder);
    channels.forEach((ch,i)=>{ch.number=i+1;});
  }
  function moveTo(ch,position) {
    if (!Number.isInteger(position) || position < 1 || position > channels.length || position === ch.number) return;
    const others = channels.filter(x=>x!==ch);
    const before = others[position - 2]?.rank;
    const after = others[position - 1]?.rank;
    const rank = before === undefined ? after - 1 : after === undefined ? before + 1 : (before+after)/2;
    const save = (entry,value)=>sync.put('liveOrder',{id:entry.sortId,source:selectedSourceId,rank:value});
    if (rank === before || rank === after) {
      others.splice(position - 1,0,ch);
      others.forEach((entry,i)=>save(entry,i));
    } else if (!save(ch,rank)) return showToast('无法保存排序','error');
    applyOrder();
    renderChannelList();
    Array.from(els.channelList.querySelectorAll('.channel-item')).find(row=>row.dataset.channelId===ch.id)
      ?.scrollIntoView?.({block:'nearest'});
  }

  /* ----------------------------- 播放器控制条 ----------------------------- */

  function syncTransportUi() {
    const paused = video.paused || video.ended;
    els.playBtn.textContent = paused ? '播放' : '暂停';
    els.playBtn.setAttribute('aria-label', paused ? '播放' : '暂停');
    els.muteBtn.textContent = video.muted ? '取消静音' : '静音';
    els.muteBtn.setAttribute('aria-pressed', String(Boolean(video.muted)));
    let volume = Number(video.volume);
    if (!Number.isFinite(volume)) volume = 1;
    const pct = Math.round(Math.min(1, Math.max(0, volume)) * 100);
    els.volume.value = String(pct);
    els.volume.style.setProperty('--vol', pct + '%');
    els.volume.setAttribute('aria-valuetext', pct + '%');
    const fullscreen = document.fullscreenElement === els.playerPanel ||
      document.webkitFullscreenElement === els.playerPanel;
    els.fullscreenBtn.textContent = fullscreen ? '退出全屏' : '全屏';
    els.fullscreenBtn.setAttribute('aria-label', fullscreen ? '退出全屏' : '进入全屏');
    els.fullscreenBtn.setAttribute('aria-pressed', String(fullscreen));
  }

  try {
    video.volume = clampNumber(prefs.volume, 0, 1, 1);
    video.muted = Boolean(prefs.muted);
  } catch { /* ignore */ }

  video.addEventListener('volumechange', () => {
    const volume = Number(video.volume);
    if (Number.isFinite(volume)) prefs.volume = Math.min(1, Math.max(0, volume));
    prefs.muted = Boolean(video.muted);
    if (!disposed) sync.put('livePrefs', {id:'audio', volume:prefs.volume, muted:prefs.muted});
    syncTransportUi();
  });
  video.addEventListener('emptied', syncTransportUi);
  video.addEventListener('play', syncTransportUi);
  video.addEventListener('pause', syncTransportUi);
  video.addEventListener('ended', syncTransportUi);
  video.addEventListener('loadedmetadata', syncTransportUi);
  document.addEventListener('fullscreenchange', syncTransportUi, { signal });
  document.addEventListener('webkitfullscreenchange', syncTransportUi, { signal });

  els.playBtn.addEventListener('click', () => {
    const result = playback.togglePlay();
    if (result === 'no-channel') {
      if (restoredChannel) activateChannel(restoredChannel);
      else playback.hint('请先从左侧选择一个频道。');
    }
  });

  els.muteBtn.addEventListener('click', () => {
    video.muted = !video.muted;
    if (!video.muted && video.volume === 0) {
      try { video.volume = 0.5; } catch { /* ignore */ }
    }
  });

  els.volume.addEventListener('input', () => {
    const raw = Number(els.volume.value);
    if (!Number.isFinite(raw)) return;
    const next = Math.min(100, Math.max(0, raw)) / 100;
    try {
      video.volume = next;
      if (next > 0 && video.muted) video.muted = false;
    } catch { /* ignore */ }
  });

  function toggleFullscreen() {
    try {
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        if (typeof exit === 'function') {
          const result = exit.call(document);
          if (result && typeof result.catch === 'function') result.catch(() => {});
        }
        return;
      }
      const request = els.playerPanel.requestFullscreen || els.playerPanel.webkitRequestFullscreen;
      if (typeof request !== 'function') {
        showToast('当前浏览器不支持全屏。', 'error');
        return;
      }
      const result = request.call(els.playerPanel);
      if (result && typeof result.catch === 'function') {
        result.catch((err) => {
          showToast('无法进入全屏：' + ((err && err.message) || '浏览器拒绝了该操作'), 'error');
        });
      }
    } catch (err) {
      showToast('无法进入全屏：' + ((err && err.message) || '浏览器拒绝了该操作'), 'error');
    }
  }
  els.fullscreenBtn.addEventListener('click', toggleFullscreen);

  // 页面被真正卸载/离开时尽力释放租约（keepalive + 当前 CSRF）。
  window.addEventListener('pagehide', (event) => {
    closeAllViews();
    // The history engine has already captured the channel. Drop the lease
    // even when the document is frozen, so pageshow must obtain a fresh one.
    if (event.persisted) playback.reset();
    else playback.dispose();
  }, { signal });


  /* ----------------------------- 列表 / 分组渲染 ----------------------------- */

  function updateActiveChannel(id) {
    const items = els.channelList.querySelectorAll('.channel-item');
    for (const item of items) {
      const on = id !== null && item.dataset.channelId === id;
      item.classList.toggle('is-active', on);
      if (on) item.classList.remove('is-last');
      const button = item.querySelector('.channel-main');
      if (button) {
        if (on) button.setAttribute('aria-current', 'true');
        else button.removeAttribute('aria-current');
      }
    }
  }

  function makeGroupButton(kind, label, count, pressed, icon) {
    const attrs = {
      type: 'button',
      class: 'group-btn' + (kind === 'favorites' ? ' is-favorites' : ''),
      'data-group-kind': kind,
      'aria-pressed': String(Boolean(pressed)),
    };
    if (kind === 'group') attrs['data-group-name'] = label;
    const children = [];
    if (icon) children.push(h('span', { class: 'group-icon', 'aria-hidden': 'true' }, icon));
    children.push(h('span', { class: 'group-name' }, label));
    children.push(h('span', { class: 'group-count' }, formatNumber(count)));
    return h('button', attrs, ...children);
  }

  function renderGroupNav() {
    const focus = els.groupNav.contains(document.activeElement) ? captureLiveFocus() : null;
    const scrollTop = els.groupNav.scrollTop;
    const frag = document.createDocumentFragment();
    frag.append(makeGroupButton('all', '全部', channels.length, selectedGroup === null, ''));
    let favoriteCount = 0;
    for (const ch of channels) {
      if (favoriteSet.has(channelKeyOf(ch))) favoriteCount += 1;
    }
    frag.append(makeGroupButton('favorites', '收藏', favoriteCount, selectedGroup === FAVORITES_FILTER, '★'));
    const recentCount = channels.filter(ch => historyMap.has(channelKeyOf(ch))).length;
    frag.append(makeGroupButton('history', '最近观看', recentCount, selectedGroup === historyFilter, '◷'));
    if (selectedGroup === historyFilter && recentCount) {
      frag.append(actionButton('清除此源观看记录', () => {
        if (!confirm('清除当前直播源中这些频道的观看记录？同名同组的频道共用记录。')) return;
        for (const ch of channels) {
          const key = channelKeyOf(ch);
          if (historyMap.has(key)) sync.remove('liveHistory', key);
        }
        if (channels.some(ch => channelKeyOf(ch) === lastChannelKey))
          sync.put('livePrefs', {id:'selection', lastSourceId:selectedSourceId, lastChannelKey:null});
        refreshLibrary();
      }));
    }
    for (const group of customGroups) {
      const count = channels.filter(ch => favoriteSet.get(channelKeyOf(ch))?.includes(group.id)).length;
      const name = customPrefix + group.id;
      const button = makeGroupButton('custom', group.name, count, selectedGroup === name, '★');
      button.dataset.groupName = name;
      frag.append(button);
    }
    frag.append(actionButton('管理收藏分组', () => groupEditor()));
    for (const g of groups) {
      const name = String(g.name);
      const count = Number.isFinite(Number(g.count))
        ? Number(g.count)
        : (channelsByGroup.get(name) || []).length;
      frag.append(makeGroupButton('group', name, count, selectedGroup === name, ''));
    }
    els.groupNav.replaceChildren(frag);
    els.groupNav.scrollTop = scrollTop;
    if (focus?.type === 'group') focusLiveControl(focus);
  }

  function buildChannelItem(ch) {
    const key = channelKeyOf(ch);
    const title = String(ch.title || ch.name || '未命名频道');
    const secondary = ch.name && ch.name !== title ? String(ch.name) : '';
    const activeId = playback.getActiveChannelId();
    const isActive = activeId !== null && activeId === ch.id;
    const isLast = !isActive && key === lastChannelKey;
    const item = h('div', {
      class: 'channel-item' + (isActive ? ' is-active' : '') + (isLast ? ' is-last' : ''),
      'data-channel-id': String(ch.id),
      'data-channel-key': key,
    });

    const logoWrap = h('span', { class: 'channel-logo', 'aria-hidden': 'true' },
      h('span', { class: 'channel-logo-ph' }, initialOf(title)));
    const logoUrl = safeLogoUrl(ch.logo);
    if (logoUrl) {
      const img = h('img', { src: logoUrl, alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', () => { img.remove(); }, { once: true });
      logoWrap.append(img);
    }

    const text = h('span', { class: 'channel-text' },
      h('span', { class: 'channel-title' }, title));
    if (secondary) text.append(h('span', { class: 'channel-sub' }, secondary));

    const side = h('span', { class: 'channel-side' });
    if (ch.group) {
      side.append(h('span', { class: 'channel-group-tag', title: '分组：' + String(ch.group) }, String(ch.group)));
    }
    const mainButton = h('button', {
      type: 'button',
      class: 'channel-main',
      'data-action': 'play-channel',
      'data-channel-id': String(ch.id),
      title: '播放 ' + title,
      'aria-label': '播放 ' + title + (ch.group ? '（' + ch.group + '）' : ''),
    }, h('span',{class:'live-number'},String(ch.number)),logoWrap, text, side);
    if (isActive) mainButton.setAttribute('aria-current', 'true');

    const favoriteOn = favoriteSet.has(key);
    const favLabel = (favoriteOn ? '取消收藏 ' : '收藏 ') + title;
    const favButton = h('button', {
      type: 'button',
      class: 'fav-btn',
      'data-action': 'favorite',
      'data-fav-key': key,
      'data-fav-title': title,
      'aria-pressed': String(favoriteOn),
      'aria-label': favLabel,
      title: favLabel,
    }, favoriteOn ? '★' : '☆');

    item.append(mainButton);
    if (reordering) {
      const to = actionButton('移至',()=>{
        const position = prompt('将「' + title + '」移到全部频道的第几位？(1–' + channels.length + ')',String(ch.number));
        if (position !== null) moveTo(ch,Number(position));
      });
      const up = actionButton('↑',()=>moveTo(ch,ch.number - 1),'btn-ghost');
      const down = actionButton('↓',()=>moveTo(ch,ch.number + 1),'btn-ghost');
      up.disabled = ch.number <= 1;
      down.disabled = ch.number >= channels.length;
      up.setAttribute('aria-label','上移 ' + title);
      down.setAttribute('aria-label','下移 ' + title);
      item.classList.add('is-sorting');
      item.append(up,down,to);
      return item;
    }
    if (favoriteOn) item.append(h('button', {
      type:'button', class:'live-folder', title:'设置收藏分组', 'aria-label':'设置收藏分组 ' + title,
      on:{click:() => groupEditor(key, title)}
    }, '分组'));
    item.append(favButton);
    return item;
  }

  function buildGroupHeading(name, count) {
    return h('div', { class: 'channel-group-heading' },
      h('span', { class: 'channel-group-name' }, name),
      h('span', { class: 'channel-group-count' }, formatNumber(count) + ' 个频道'));
  }

  function renderChannelList() {
    if (!catalogLoaded || disposed) return;
    const focus = els.channelList.contains(document.activeElement) ? captureLiveFocus() : null;
    const scrollTop = els.channelList.scrollTop;
    const total = channels.length;
    const tokens = searchQuery ? searchQuery.split(/\s+/).filter(Boolean) : [];
    const matchesSearch = (ch) => {
      if (!tokens.length) return true;
      const haystack = (ch.variants||[ch]).map(v=>[v.title,v.name,v.group].join(' ')).join(' ').toLowerCase();
      return tokens.every((token) => String(ch.number) === token || haystack.includes(token));
    };

    let base = channels;
    if (selectedGroup === FAVORITES_FILTER) {
      base = channels.filter((ch) => favoriteSet.has(channelKeyOf(ch)));
    } else if (selectedGroup === historyFilter) {
      base = channels.filter(ch => historyMap.has(channelKeyOf(ch)))
        .sort((a,b) => historyMap.get(channelKeyOf(b)) - historyMap.get(channelKeyOf(a)));
    } else if (selectedGroup?.startsWith(customPrefix)) {
      const groupId = selectedGroup.slice(customPrefix.length);
      base = channels.filter(ch => favoriteSet.get(channelKeyOf(ch))?.includes(groupId));
    } else if (selectedGroup !== null) {
      base = channels.filter((ch) => String(ch.group || '未分组') === selectedGroup);
    }
    const matched = tokens.length ? base.filter(matchesSearch) : base;
    visibleChannels = matched;
    const frag = document.createDocumentFragment();
    let shown = 0;

    if (!total) {
      frag.append(makeStatePanel({
        kind: 'empty',
        title: '该直播源没有频道',
        detail: '请联系管理员检查已启用的直播源。',
      }));
    } else if (!matched.length) {
      if (!tokens.length && selectedGroup === FAVORITES_FILTER) {
        frag.append(makeStatePanel({
          kind: 'empty',
          title: '还没有收藏的频道',
          detail: '点击频道右侧的 ☆ 收藏，再点击「分组」整理频道。',
        }));
      } else if (!tokens.length && selectedGroup !== null) {
        frag.append(makeStatePanel({
          kind: 'empty',
          title: selectedGroup === historyFilter ? '当前直播源暂无观看记录' : '该分组暂无频道',
          detail: selectedGroup === historyFilter ? '成功播放后会自动记录。' : '点击已收藏频道旁的「分组」添加频道。',
        }));
      } else {
        frag.append(makeStatePanel({
          kind: 'empty',
          title: '没有找到匹配的频道',
          detail: '没有与“' + searchRaw + '”匹配的频道或分组，试试更短的关键词或切换分组。',
        }));
      }
    } else if (!hasCustomOrder && !reordering && !tokens.length && selectedGroup === null && groups.length) {
      // “全部”且没有搜索时按分组呈现，便于快速浏览。
      const usedNames = new Set();
      for (const g of groups) {
        const name = String(g.name);
        const list = channelsByGroup.get(name) || [];
        if (!list.length) continue;
        usedNames.add(name);
        frag.append(buildGroupHeading(name, list.length));
        for (const ch of list) frag.append(buildChannelItem(ch));
        shown += list.length;
      }
      const leftover = channels.filter((ch) => !usedNames.has(String(ch.group || '未分组')));
      if (leftover.length) {
        frag.append(buildGroupHeading('其他', leftover.length));
        for (const ch of leftover) frag.append(buildChannelItem(ch));
        shown += leftover.length;
      }
      if (!shown) {
        for (const ch of channels) frag.append(buildChannelItem(ch));
        shown = total;
      }
    } else {
      for (const ch of matched) frag.append(buildChannelItem(ch));
      shown = matched.length;
    }

    els.channelList.replaceChildren(frag);
    els.channelList.scrollTop = scrollTop;
    if (focus?.type === 'channel') focusLiveControl(focus);

    if (!total) {
      els.resultCount.textContent = '0 个频道';
    } else if (tokens.length || selectedGroup !== null) {
      els.resultCount.textContent = '显示 ' + formatNumber(shown) + ' / ' + formatNumber(total) + ' 个频道';
    } else {
      let totalLines = 0;
      for (const ch of channels) totalLines += Number(ch.lineCount) || 0;
      els.resultCount.textContent = formatNumber(total) + ' 个频道 · ' + formatNumber(totalLines) + ' 条线路';
    }
  }

  function scheduleChannelRender() {
    if (listRenderQueued) return;
    listRenderQueued = true;
    window.requestAnimationFrame(() => {
      listRenderQueued = false;
      if (!disposed) renderChannelList();
    });
  }

  function syncSearchState() {
    searchRaw = els.search.value.trim();
    searchQuery = searchRaw.toLowerCase();
    els.searchClear.hidden = els.search.value.length === 0;
  }

  function actionButton(label, click, style = 'btn-soft') {
    return h('button', {type:'button', class:'btn btn-sm ' + style, on:{click}}, label);
  }

  function groupEditor(key = '', title = '') {
    const pending = new Set(favoriteSet.get(key) || []);
    const heading = key ? '设置收藏分组 · ' + title : '管理收藏分组';
    const modal = h('dialog', {class:'modal live-lists', 'aria-label':heading});
    const list = h('div', {class:'live-list-rows'});
    const input = h('input', {placeholder:'新分组名称', 'aria-label':'新分组名称', maxlength:24});
    const error = h('span', {role:'alert'});
    function valid(name, except) {
      error.textContent = !name || name.length > 24 ? '请输入 1 至 24 个字符。' :
        customGroups.some(g => g.id !== except && g.name === name) ? '已有同名分组。' : '';
      return !error.textContent;
    }
    function draw() {
      list.replaceChildren();
      if (!customGroups.length) list.append('还没有分组，试试「央视」或「体育」。');
      for (const group of customGroups) {
        const check = h('input', {type:'checkbox', checked:pending.has(group.id),
          on:{change:() => check.checked ? pending.add(group.id) : pending.delete(group.id)}});
        const row = h('div', {class:'live-list-row'}, h('label', {}, key ? check : null, group.name));
        row.append(actionButton('重命名', () => {
          const name = prompt('分组名称', group.name)?.trim();
          if (name === undefined || !valid(name,group.id)) return;
          sync.put('liveGroup', {id:group.id,name});
          refreshLibrary();
          draw();
        }, 'btn-ghost'), actionButton('删除', () => {
          if (!confirm('删除分组「' + group.name + '」？已收藏频道会保留。')) return;
          sync.remove('liveGroup',group.id);
          pending.delete(group.id);
          for (const [id, ids] of favoriteSet) {
            if (ids.includes(group.id)) sync.put('liveFav',{id,groups:ids.filter(g => g !== group.id)});
          }
          refreshLibrary();
          draw();
        }, 'btn-danger-ghost'));
        list.append(row);
      }
    }
    function create() {
      const name = input.value.trim();
      if (!valid(name)) return;
      if (customGroups.length >= 40) { error.textContent = '最多创建 40 个分组。'; return; }
      const id = crypto.randomUUID();
      sync.put('liveGroup',{id,name});
      pending.add(id);
      input.value = '';
      refreshLibrary();
      draw();
    }
    const form = h('form', {on:{submit:e=>{e.preventDefault();create();}}},
      h('div', {class:'modal-head'},h('h3',{},heading),
        h('p',{class:'section-sub'},key ? '支持多选。分组名称的更改即时生效。' : '先收藏频道，再点击频道旁的「分组」。')),
      h('div',{class:'live-list-row'},input,actionButton('新建',create)), error, list,
      h('div',{class:'modal-actions'},actionButton(key?'取消':'完成',()=>modal.close()),
        key ? actionButton('保存分组',()=>{
          if (favoriteSet.has(key)) {
            const groups = customGroups.filter(g => pending.has(g.id)).map(g => g.id);
            sync.put('liveFav',{id:key,groups});
            refreshLibrary();
          }
          modal.close();
        },'btn-primary') : null));
    draw();
    modal.append(form);
    root.append(modal);
    modal.addEventListener('close',()=>modal.remove(),{once:true});
    modal.showModal();
  }

  function toggleFavorite(key) {
    if (!key) return;
    if (favoriteSet.has(key)) sync.remove('liveFav', key);
    else if (!sync.put('liveFav', {id:key, groups:[]})) {
      showToast('未能保存收藏，请检查频道名称是否过长。', 'error');
      return;
    }
    const top = els.channelList.scrollTop;
    refreshLibrary();
    els.channelList.scrollTop = top;
    const buttons = els.channelList.querySelectorAll('[data-action="favorite"]');
    for (const button of buttons) {
      if (button.dataset.favKey === key) {
        button.focus({preventScroll:true});
        break;
      }
    }
  }

  function activateChannel(ch, options = {}) {
    if (!ch || !catalogLoaded) return;
    const fromHistory = options && options.fromHistory === true;
    if (!fromHistory && stepHistory) stepHistory.replace();
    clearTimeout(digitTimeout);
    numberInput.value = '';
    const current = playback.getChannel() || restoredChannel;
    if (!fromHistory && current && current !== ch) previousChannel = current;
    lastButton.disabled = !previousChannel;
    restoredChannel = null;
    scrubbing = false;
    dvrBox.hidden = true;
    closeView(ch.id);
    void playback.playChannel(ch);
    epgCleanup?.();
    epg.replaceChildren();
    epgCleanup = mountEpg(epg,ch,apiRequest,sync);
    try {
      if (!fromHistory && typeof window.matchMedia === 'function' &&
          window.matchMedia('(max-width: 900px)').matches) {
        const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        els.playerPanel.scrollIntoView({ behavior: reduceMotion ? 'instant' : 'smooth', block: 'start' });
      }
    } catch { /* ignore */ }
    if (!fromHistory && stepHistory) stepHistory.push();
  }

  els.groupNav.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('button[data-group-kind]') : null;
    if (!button || !els.groupNav.contains(button)) return;
    const kind = button.dataset.groupKind;
    const next = kind === 'all' ? null : kind === 'favorites' ? FAVORITES_FILTER :
      kind === 'history' ? historyFilter : (button.dataset.groupName || '');
    if (next === selectedGroup) return;
    if (stepHistory) stepHistory.replace();
    selectedGroup = next;
    renderGroupNav();
    renderChannelList();
    els.channelList.scrollTop = 0;
    const focusTarget = resolveLiveFocus({type: 'group', kind, name: button.dataset.groupName || ''});
    if (focusTarget) {
      try { focusTarget.focus({preventScroll: true}); } catch { /* ignore focus failures */ }
    }
    if (stepHistory) stepHistory.push();
  });

  els.channelList.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('button[data-action]') : null;
    if (!button || !els.channelList.contains(button)) return;
    if (button.dataset.action === 'favorite') {
      event.preventDefault();
      toggleFavorite(button.dataset.favKey || '');
      return;
    }
    if (button.dataset.action === 'play-channel') {
      const ch = channelById.get(button.dataset.channelId || '');
      if (ch) activateChannel(ch);
    }
  });

  els.search.addEventListener('input', () => {
    syncSearchState();
    scheduleChannelRender();
  });
  els.search.addEventListener('search', () => {
    // 某些浏览器在原生“清除”时会触发 search 事件。只更新当前步骤，不逐步入栈。
    syncSearchState();
    scheduleChannelRender();
    recordCurrentStep();
  });
  els.search.addEventListener('change', () => {
    syncSearchState();
    recordCurrentStep();
  });
  els.searchClear.addEventListener('click', () => {
    els.search.value = '';
    syncSearchState();
    els.search.focus();
    renderChannelList();
    recordCurrentStep();
  });

  els.sourceSelect.addEventListener('change', () => {
    const next = els.sourceSelect.value;
    if (!next || next === selectedSourceId) return;
    sourceSeq += 1;
    restoreSeq += 1;
    if (stepHistory) stepHistory.replace();
    selectedSourceId = next;
    sync.put('livePrefs', {id:'selection', lastSourceId:next, lastChannelKey:null});
    lastChannelKey = null;
    playback.reset();
    resetLiveRuntime();
    restoredChannel = null;
    selectedGroup = null;
    els.channelList.scrollTop = 0;
    if (liveCatalogCache.getSources()) void loadCatalog(next);
    else void loadLiveSources(captureLiveState());
    if (stepHistory) stepHistory.push();
  });
  if (els.sourceRefresh) {
    els.sourceRefresh.addEventListener('click', () => {
      if (els.sourceRefresh.disabled) return;
      els.sourceRefresh.disabled = true;
      els.sourceRefresh.textContent = '刷新中…';
      const snapshot = selectedSourceId ? captureLiveState() : null;
      void loadLiveSources(snapshot, undefined, true).finally(() => {
        if (!root.isConnected) return;
        els.sourceRefresh.disabled = false;
        els.sourceRefresh.textContent = '刷新目录';
      });
    });
  }

  /* ----------------------------- 数据加载 ----------------------------- */

  function showSourceLoadError(err) {
    els.sourceSelect.disabled = true;
    els.sourceSelect.replaceChildren(new Option('加载失败', ''));
    els.sourceMeta.textContent = '直播源加载失败';
    els.resultCount.textContent = '加载失败';
    els.groupNav.replaceChildren();
    els.channelList.replaceChildren(makeStatePanel({
      kind: 'error',
      title: '无法加载直播源',
      detail: (err && err.message) || '请稍后重试。',
      retry: () => { void loadLiveSources(); },
    }));
  }

  function applyLoadedSnapshot(state) {
    selectedGroup = state.group;
    normalizeLiveGroup();
    els.search.value = state.query;
    syncSearchState();
    const active = findSnapshotChannel(state.activeChannelId, state.activeChannelKey);
    const restored = active ? null : findSnapshotChannel(null, state.restoredChannelKey);
    const previous = findSnapshotChannel(null, state.previousChannelKey);
    const current = playback.getChannel();
    // Refresh can replace source version/channel IDs while the media lease is
    // still healthy. Preserve playback by stable channel key and remap the
    // active lineKey onto the new catalog object instead of tearing down media.
    const keepPlayback = Boolean(active && current && channelKeyOf(current) === channelKeyOf(active));

    if (!keepPlayback) {
      resetLiveRuntime();
      playback.reset();
    } else {
      if (current !== active) playback.adoptChannel?.(active);
      reconcileSecondaryViews();
    }
    renderGroupNav();
    renderChannelList();
    previousChannel = previous;
    lastButton.disabled = !previousChannel;
    restoredChannel = restored;
    if (active) {
      if (keepPlayback) updateActiveChannel(active.id);
      else activateChannel(active, {fromHistory: true});
    } else if (restored) {
      playback.showRestored(restored);
    } else {
      playback.showIdle();
    }
    restoreLiveViewport(state);
  }

  async function restoreLiveState(raw) {
    if (disposed) return;
    const state = readLiveSnapshot(raw);
    if (!state) return;
    const seq = ++restoreSeq;
    const sourceAvailable = Boolean(state.sourceId && sources.some(source => source.id === state.sourceId));
    if (!sourceAvailable) {
      await loadLiveSources(state, seq);
      return;
    }
    if (state.sourceId !== selectedSourceId) {
      playback.reset();
      resetLiveRuntime();
      selectedSourceId = state.sourceId;
      els.sourceSelect.value = state.sourceId;
      selectedGroup = state.group;
      els.search.value = state.query;
      syncSearchState();
      restoredChannel = null;
      await loadCatalog(state.sourceId, {snapshot: state, restoreSeq: seq});
      return;
    }
    if (!catalogLoaded) {
      selectedGroup = state.group;
      els.search.value = state.query;
      syncSearchState();
      restoredChannel = null;
      await loadCatalog(state.sourceId, {snapshot: state, restoreSeq: seq});
      return;
    }
    applyLoadedSnapshot(state);
    if (!disposed && seq === restoreSeq && stepHistory) stepHistory.replace();
  }

  function requestLiveData(path) {
    if (liveSession !== authState) throw new ApiError(401, 'unauthorized', '登录已失效');
    return apiRequest(path, {signal: AbortSignal.timeout?.(10000)});
  }

  async function loadLiveSources(targetSnapshot = null, restoreToken = undefined, force = false) {
    const seq = ++sourceSeq;
    catalogSeq += 1;
    const keepVisible = force && catalogLoaded;
    let data = !force && liveCatalogCache.getSources();
    if (!data && !keepVisible) {
      catalogLoaded = false;
      els.sourceSelect.disabled = true;
      els.sourceSelect.replaceChildren(new Option('加载中…', ''));
      els.sourceMeta.textContent = '正在加载直播源…';
      els.resultCount.textContent = '加载中…';
      els.groupNav.replaceChildren(h('p', { class: 'group-state' }, '正在载入分组…'));
      els.channelList.replaceChildren(makeStatePanel({ kind: 'loading', title: '正在载入直播源…' }));
    }
    try {
      if (!data) data = await liveCatalogCache.loadSources(() => requestLiveData('/api/live/sources'), force);
    } catch (err) {
      if (seq !== sourceSeq || disposed) return;
      if (restoreToken !== undefined && restoreToken !== restoreSeq) return;
      if (err instanceof ApiError && err.status === 401) return;
      if (keepVisible && err?.status !== 403) {
        showToast('直播源刷新失败：' + (err?.message || '请稍后重试。'), 'error');
      } else {
        catalogLoaded = false;
        showSourceLoadError(err);
      }
      return;
    }
    if (seq !== sourceSeq || disposed) return;
    if (restoreToken !== undefined && restoreToken !== restoreSeq) return;

    if (keepVisible) targetSnapshot = captureLiveState();
    sources = data.sources;

    if (!sources.length) {
      selectedSourceId = null;
      catalogLoaded = false;
      resetLiveRuntime();
      playback.reset();
      els.sourceSelect.disabled = true;
      els.sourceSelect.replaceChildren(new Option('暂无可用直播源', ''));
      els.sourceMeta.textContent = '没有已启用的直播源';
      els.resultCount.textContent = '0 个频道';
      els.groupNav.replaceChildren();
      els.channelList.replaceChildren(makeStatePanel({
        kind: 'empty',
        title: '暂无可用直播源',
        detail: '请联系管理员在管理后台添加并启用直播源。',
        retry: () => { void loadLiveSources(); },
        retryLabel: '重新加载',
      }));
      return;
    }

    const defaultSourceId = typeof data.defaultSourceId === 'string' ? data.defaultSourceId : null;
    const ids = new Set(sources.map((s) => s.id));
    let chosen = null;
    if (targetSnapshot && targetSnapshot.sourceId && ids.has(targetSnapshot.sourceId)) {
      chosen = targetSnapshot.sourceId;
    }

    if (!chosen && prefs.lastSourceId && ids.has(prefs.lastSourceId)) chosen = prefs.lastSourceId;
    if (!chosen && defaultSourceId && ids.has(defaultSourceId)) chosen = defaultSourceId;
    if (!chosen) chosen = sources[0].id;
    selectedSourceId = chosen;

    const options = [];
    for (const src of sources) {
      const label = (src.name || '未命名直播源') + ' · ' + formatNumber(src.channelCount) + ' 个频道' +
        (src.isDefault ? '（默认）' : '');
      options.push(new Option(label, src.id));
    }
    els.sourceSelect.replaceChildren(...options);
    els.sourceSelect.value = chosen;
    els.sourceSelect.disabled = false;

    const snapshot = targetSnapshot && targetSnapshot.sourceId === chosen ? targetSnapshot : null;
    if (snapshot) {
      selectedGroup = snapshot.group;
      els.search.value = snapshot.query;
      syncSearchState();
    } else if (targetSnapshot) {
      selectedGroup = null;
      els.search.value = targetSnapshot.query;
      syncSearchState();
    }
    await loadCatalog(chosen, {
      resetGroup: !snapshot,
      snapshot,
      restoreSeq: restoreToken,
      force,
      keepVisible: keepVisible && Boolean(snapshot),
    });
  }

  function applyCatalog(data, sourceId, snapshot = null, restoreToken = undefined) {
    const info = data && data.source && typeof data.source === 'object' ? data.source : {};
    channels = Array.isArray(data && data.channels)
      ? data.channels.filter((c) => c && typeof c.id === 'string' && c.id)
      : [];
    groups = Array.isArray(data && data.groups)
      ? data.groups.filter((g) => g && typeof g.name === 'string')
      : [];
    channelById = new Map();
    channelsByGroup = new Map();
    for (const ch of channels) {
      const aliases=(ch.variants||[ch]).map(channelKeyOf);
      ch.libraryKey=aliases.find(k=>favoriteSet.has(k))||aliases.find(k=>k===lastChannelKey)
        ||aliases.find(k=>historyMap.has(k))||aliases[0];
      if (!channelById.has(ch.id)) channelById.set(ch.id, ch);
      const groupName = String(ch.group || '未分组');
      const list = channelsByGroup.get(groupName);
      if (list) list.push(ch);
      else channelsByGroup.set(groupName, [ch]);
    }
    const seen = new Map();
    channels.forEach((ch,i)=>{
      const key = channelKeyOf(ch);
      ch.defaultOrder = i;
      ch.sortId = JSON.stringify([sourceId,key,seen.get(key)||0]);
      seen.set(key,(seen.get(key)||0)+1);
    });
    applyOrder();
    const matchedSource = sources.find((s) => s.id === sourceId);
    sourceName = (typeof info.name === 'string' && info.name)
      ? info.name
      : (matchedSource && matchedSource.name) || '';
    const loadedSources = Array.isArray(data.loadedSources) ? data.loadedSources : [];
    const failedSources = Array.isArray(data.failedSources) ? data.failedSources : [];
    const totalSources = loadedSources.length + failedSources.length;
    const summaryParts = [];
    summaryParts.push(totalSources > 0
      ? loadedSources.length + '/' + totalSources + ' 个直播源'
      : (sourceName || '当前直播源'));
    summaryParts.push(formatNumber(channels.length) + ' 个频道');
    let summary = summaryParts.join(' · ');
    if (failedSources.length) {
      const names = failedSources.slice(0, 3).map((src) => src.name || src.id || '未知来源');
      summary += ' · 未加载：' + names.join('、') +
        (failedSources.length > 3 ? ' 等 ' + failedSources.length + ' 个' : '');
    }
    els.sourceMeta.textContent = summary;
    els.sourceMeta.title = failedSources.length
      ? '未加载来源：' + failedSources.map((src) => src.name || src.id || '未知来源').join('、')
      : '';

    catalogLoaded = true;
    if (snapshot) {
      applyLoadedSnapshot(snapshot);
    } else {
      normalizeLiveGroup();
      const current = playback.getChannel();
      const matched = current
        ? channels.find((ch) => channelKeyOf(ch) === channelKeyOf(current)) || null
        : null;
      if (current && matched) {
        if (current !== matched) playback.adoptChannel?.(matched);
        updateActiveChannel(matched.id);
      } else if (current) {
        resetLiveRuntime();
        playback.reset();
      }
      restoredChannel = lastChannelKey
        ? (channels.find((ch) => channelKeyOf(ch) === lastChannelKey) || null)
        : null;
      renderGroupNav();
      renderChannelList();
      if (!playback.hasChannel()) {
        if (restoredChannel) playback.showRestored(restoredChannel);
        else playback.showIdle();
      }
    }
    window.dispatchEvent(new Event("mytv:live-ready"));
    if (restoreToken === undefined || restoreToken === restoreSeq) recordCurrentStep();
  }

  async function loadCatalog(sourceId, options = {}) {
    const seq = ++catalogSeq;
    const ordered = sources.slice().sort((a,b)=>Number(b.id===sourceId)-Number(a.id===sourceId));
    const knownSources = new Map(ordered.map(source => [source.id, source]));
    const allCached = !options.force && ordered.every(source => liveCatalogCache.getCatalog(source));
    if (!options.keepVisible) {
      catalogLoaded = false;
      channels = [];
      groups = [];
      channelById = new Map();
      channelsByGroup = new Map();
      restoredChannel = null;
    }
    if (options.resetGroup && !options.snapshot) selectedGroup = null;
    if (!options.keepVisible && !allCached) {
      els.resultCount.textContent = '正在加载频道…';
      els.sourceMeta.textContent = '正在加载频道目录…';
      els.groupNav.replaceChildren(h('p', { class: 'group-state' }, '正在载入分组…'));
      els.channelList.replaceChildren(makeStatePanel({ kind: 'loading', title: '正在载入频道目录…' }));
    }

    const fallbacks = new Map();
    let data;
    try {
      data = await loadMerged(ordered, async id => {
        if (liveSession !== authState) throw new ApiError(401, 'unauthorized', '登录已失效');
        const source = knownSources.get(id);
        try {
          return await liveCatalogCache.loadCatalog(source, () => requestLiveData(
            '/api/live/catalog?sourceId=' + encodeURIComponent(id),
          ), options.force);
        } catch (err) {
          if (liveSession !== authState) throw err;
          if (err?.status === 0 || err?.status === 429 || err?.status >= 500 || err?.name === 'AbortError') {
            const cached = liveCatalogCache.getCatalog(source);
            if (cached) fallbacks.set(id, cached);
          }
          throw err;
        }
      }, {fallback: id => fallbacks.get(id)});
    } catch (err) {
      if (seq !== catalogSeq || disposed) return;
      if (options.restoreSeq !== undefined && options.restoreSeq !== restoreSeq) return;
      if (err instanceof ApiError && err.status === 401) return;
      catalogLoaded = false;
      els.sourceMeta.textContent = '频道目录加载失败';
      els.resultCount.textContent = '加载失败';
      els.groupNav.replaceChildren();
      els.channelList.replaceChildren(makeStatePanel({
        kind: 'error',
        title: '无法加载频道目录',
        detail: (err && err.message) || '请稍后重试。',
        retry: () => {
          if (selectedSourceId !== sourceId) return;
          void loadCatalog(sourceId, {...options, force: true, keepVisible: false});
        },
      }));
      return;
    }
    if (seq !== catalogSeq || disposed) return;
    if (options.restoreSeq !== undefined && options.restoreSeq !== restoreSeq) return;
    const snapshot = options.keepVisible ? captureLiveState() : options.snapshot;
    applyCatalog(data, sourceId, snapshot || null, options.restoreSeq);
  }

  const initialLiveSnapshot = readLiveSnapshot(initialSnapshot);
  syncTransportUi();
  const initialRestoreToken = initialLiveSnapshot ? ++restoreSeq : undefined;
  void loadLiveSources(initialLiveSnapshot, initialRestoreToken);
}

/* ------------------------------- 管理后台外壳 ------------------------------- */

function setFeedback(el, message, kind) {
  if (!el) return;
  el.textContent = message ? String(message) : '';
  el.className = 'feedback is-' + (kind || 'info');
  el.hidden = !message;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
}

function clearFeedback(el) {
  if (!el) return;
  el.hidden = true;
  el.textContent = '';
}

function renderForbiddenPage() {
  document.title = '403 · ' + APP_NAME;
  const root = fromTemplate('tpl-forbidden');
  const slot = root.querySelector('[data-topbar-slot]');
  if (slot) slot.replaceWith(renderTopbar('none'));
  appRoot.replaceChildren(root);
}

function renderAdminPage() {
  document.title = '管理后台 · ' + APP_NAME;
  const root = fromTemplate('tpl-admin');
  const slot = root.querySelector('[data-topbar-slot]');
  if (slot) slot.replaceWith(renderTopbar('admin'));
  appRoot.replaceChildren(root);

  const panel = byId('admin-panel', root);
  const tablist = root.querySelector('[role="tablist"]');
  const tabs = Array.from(root.querySelectorAll('[data-admin-tab]'));
  const adminState = { tab: 'users' };
  let tabCleanup = null;

  function runTabCleanup() {
    const cleanup = tabCleanup;
    tabCleanup = null;
    if (typeof cleanup === 'function') {
      try { cleanup(); } catch { /* ignore */ }
    }
  }

  function selectTab(tab) {
    if (!tabs.some((button) => button.dataset.adminTab === tab)) tab = 'users';
    adminState.tab = tab;
    for (const button of tabs) {
      const on = button.dataset.adminTab === tab;
      button.setAttribute('aria-selected', String(on));
      button.tabIndex = on ? 0 : -1;
    }
    runTabCleanup();
    panel.setAttribute('aria-labelledby', 'admin-nav-' + tab);
    panel.replaceChildren();
    if (tab === 'users') renderUsersTab(panel);
    else if (tab === 'sources') tabCleanup = renderSourcesTab(panel);
    else if (tab === 'radio') tabCleanup = mountRadioAdmin(panel,{h,apiRequest});
    else if (tab === 'hghub') tabCleanup = mountHgHubAdmin(panel,{h,apiRequest});
    else if (tab === 'health') renderHealth(panel,h);
    else if (tab === 'settings') renderSettingsTab(panel);
    else if (tab === 'integrations') renderIntegrationsTab(panel, { selectTab });
    else if (tab === 'audit') renderAuditTab(panel);
    try {
      history.replaceState(null, '', adminTabPath(tab));
      if (stepHistory) stepHistory.replace();
    } catch { /* ignore */ }
  }

  for (const button of tabs) {
    button.addEventListener('click', () => {
      if (adminState.tab !== button.dataset.adminTab) selectTab(button.dataset.adminTab);
    });
  }

  tablist.addEventListener('keydown', (event) => {
    const keys = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    const currentIndex = tabs.indexOf(document.activeElement);
    if (currentIndex < 0) return;
    event.preventDefault();
    let nextIndex = currentIndex;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabs.length;
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabs.length - 1;
    const next = tabs[nextIndex];
    if (!next) return;
    next.focus();
    if (adminState.tab !== next.dataset.adminTab) selectTab(next.dataset.adminTab);
  });

  viewCleanup = runTabCleanup;
  selectTab(adminInitialTab(location.search));
}

/* ------------------------------- 管理 · 用户 ------------------------------- */

function renderUsersTab(panel) {
  const root = fromTemplate('tpl-admin-users');
  panel.append(root);

  const feedback = byId('users-feedback', root);
  const listEl = byId('users-list', root);
  const refreshBtn = byId('users-refresh-btn', root);
  const form = byId('user-create-form', root);
  const usernameInput = byId('user-create-username', root);
  const passwordInput = byId('user-create-password', root);
  const roleSelect = byId('user-create-role', root);
  const submitBtn = byId('user-create-submit', root);
  const createError = byId('user-create-error', root);

  const dialog = byId('reset-password-dialog', root);
  const resetForm = byId('reset-password-form', root);
  const resetUsername = byId('reset-password-username', root);
  const resetInput = byId('reset-password-input', root);
  const resetSubmit = byId('reset-password-submit', root);
  const resetCancel = byId('reset-password-cancel', root);
  const resetError = byId('reset-password-error', root);

  let users = [];
  let usersSeq = 0;
  let actionBusy = false;
  let createBusy = false;
  let resetBusy = false;
  let resetUser = null;

  function renderUserTable() {
    if (!users.length) {
      listEl.replaceChildren(makeStatePanel({
        kind: 'empty',
        title: '暂无用户',
        detail: '使用上方表单创建第一个用户。',
      }));
      return;
    }
    const tbody = document.createDocumentFragment();
    for (const user of users) {
      const username = String(user.username || '—');
      const isSelf = Boolean(authState.user && authState.user.id === user.id);
      const role = user.role === 'admin' ? 'admin' : 'user';
      const disabled = Boolean(user.disabled);

      const usernameCell = h('td', {},
        h('span', { class: 'cell-strong' }, username),
        isSelf ? h('span', { class: 'cell-sub' }, '当前账号') : null,
      );
      const roleCell = h('td', {}, h('span', { class: 'badge ' + (role === 'admin' ? 'is-admin' : 'is-user') }, roleLabel(role)));
      const statusCell = h('td', {}, h('span', { class: 'badge ' + (disabled ? 'is-off' : 'is-on') }, disabled ? '已禁用' : '正常'));
      const lastLoginCell = h('td', {},
        user.lastLoginAt === null || user.lastLoginAt === undefined ? '从未登录' : formatDateTime(user.lastLoginAt));
      const sessionsCell = h('td', {}, formatNumber(user.activeSessions === undefined ? 0 : user.activeSessions));

      const actionWrap = h('div', { class: 'cell-actions' });
      actionWrap.append(
        h('button', {
          type: 'button',
          class: 'btn btn-xs ' + (disabled ? 'btn-soft' : 'btn-danger-ghost'),
          'data-user-action': 'toggle-disabled',
          'data-user-id': user.id,
          'aria-label': (disabled ? '启用用户 ' : '禁用用户 ') + username,
        }, disabled ? '启用' : '禁用'),
        h('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          'data-user-action': 'toggle-role',
          'data-user-id': user.id,
          'aria-label': (role === 'admin' ? '将 ' + username + ' 设为普通用户' : '将 ' + username + ' 设为管理员'),
        }, role === 'admin' ? '设为普通用户' : '设为管理员'),
        h('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          'data-user-action': 'reset-password',
          'data-user-id': user.id,
          'aria-label': '重置用户 ' + username + ' 的密码',
        }, '重置密码'),
      );

      tbody.append(h('tr', { 'data-user-id': user.id },
        usernameCell, roleCell, statusCell, lastLoginCell, sessionsCell,
        h('td', { class: 'cell-actions-cell' }, actionWrap),
      ));
    }

    const thead = h('thead', {}, h('tr', {},
      h('th', { scope: 'col' }, '用户名'),
      h('th', { scope: 'col' }, '角色'),
      h('th', { scope: 'col' }, '状态'),
      h('th', { scope: 'col' }, '最近登录'),
      h('th', { scope: 'col' }, '活跃会话'),
      h('th', { scope: 'col' }, '操作'),
    ));
    const table = h('table', { class: 'data-table', id: 'users-table' }, thead, h('tbody', {}, tbody));
    listEl.replaceChildren(h('div', { class: 'table-scroll' }, table));
  }

  async function loadUsers() {
    const seq = ++usersSeq;
    if (refreshBtn) refreshBtn.disabled = true;
    listEl.setAttribute('aria-busy', 'true');
    listEl.replaceChildren(makeStatePanel({ kind: 'loading', title: '正在加载用户…' }));
    try {
      const data = await apiRequest('/api/admin/users');
      if (seq !== usersSeq || !listEl.isConnected) return;
      users = Array.isArray(data && data.users)
        ? data.users.filter((u) => u && typeof u.id === 'string')
        : [];
      renderUserTable();
    } catch (err) {
      if (seq !== usersSeq || !listEl.isConnected) return;
      if (err instanceof ApiError && err.status === 401) return;
      listEl.replaceChildren(makeStatePanel({
        kind: 'error',
        title: '无法加载用户列表',
        detail: (err && err.message) || '请稍后重试。',
        retry: () => { void loadUsers(); },
      }));
    } finally {
      listEl.removeAttribute('aria-busy');
      if (refreshBtn && refreshBtn.isConnected) refreshBtn.disabled = false;
    }
  }

  /* ----------------------------- 新建用户 ----------------------------- */

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (createBusy) return;
    setFormError(createError, '');
    clearInvalid([usernameInput, passwordInput, roleSelect]);
    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    const role = roleSelect.value;
    if (!username) {
      markInvalid(usernameInput);
      setFormError(createError, '请输入用户名。');
      usernameInput.focus();
      return;
    }
    if (password.length < 12) {
      markInvalid(passwordInput);
      setFormError(createError, '密码至少需要 12 个字符。');
      passwordInput.focus();
      return;
    }
    if (password.length > 128) {
      markInvalid(passwordInput);
      setFormError(createError, '密码不能超过 128 个字符。');
      passwordInput.focus();
      return;
    }
    if (role !== 'admin' && role !== 'user') {
      markInvalid(roleSelect);
      setFormError(createError, '请选择有效的角色（普通用户或管理员）。');
      roleSelect.focus();
      return;
    }

    createBusy = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '创建中…';
    form.setAttribute('aria-busy', 'true');
    try {
      await apiRequest('/api/admin/users', { method: 'POST', body: { username, password, role } });
      if (!root.isConnected) return;
      form.reset();
      setFormError(createError, '');
      setFeedback(feedback, '已创建用户“' + username + '”（' + roleLabel(role) + '）。', 'success');
      try { usernameInput.focus(); } catch { /* ignore */ }
      await loadUsers();
    } catch (err) {
      if (root.isConnected) {
        setFormError(createError, (err && err.message) || '创建用户失败，请稍后重试。');
      }
    } finally {
      createBusy = false;
      if (submitBtn.isConnected) {
        submitBtn.disabled = false;
        submitBtn.textContent = '创建用户';
        form.removeAttribute('aria-busy');
      }
    }
  });

  /* ----------------------------- 重置密码弹窗 ----------------------------- */

  function openResetDialog(user) {
    resetUser = user;
    resetUsername.textContent = String(user.username || '该用户');
    resetInput.value = '';
    setFormError(resetError, '');
    clearInvalid([resetInput]);
    resetSubmit.disabled = false;
    resetSubmit.textContent = '确认重置';
    try {
      if (typeof dialog.showModal === 'function') {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
    } catch { /* 弹窗已打开或浏览器不支持，忽略 */ }
    try { resetInput.focus(); } catch { /* ignore */ }
  }

  resetCancel.addEventListener('click', () => {
    try { dialog.close(); } catch { dialog.removeAttribute('open'); }
  });
  dialog.addEventListener('close', () => {
    resetUser = null;
    resetInput.value = '';
    setFormError(resetError, '');
    resetBusy = false;
    if (resetSubmit.isConnected) {
      resetSubmit.disabled = false;
      resetSubmit.textContent = '确认重置';
    }
  });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog && !resetBusy) {
      try { dialog.close(); } catch { /* ignore */ }
    }
  });
  resetForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (resetBusy || !resetUser) return;
    setFormError(resetError, '');
    clearInvalid([resetInput]);
    const password = resetInput.value;
    if (password.length < 12) {
      markInvalid(resetInput);
      setFormError(resetError, '密码至少需要 12 个字符。');
      resetInput.focus();
      return;
    }
    if (password.length > 128) {
      markInvalid(resetInput);
      setFormError(resetError, '密码不能超过 128 个字符。');
      resetInput.focus();
      return;
    }
    const target = resetUser;
    resetBusy = true;
    resetSubmit.disabled = true;
    resetSubmit.textContent = '重置中…';
    try {
      await apiRequest('/api/admin/users/' + encodeURIComponent(target.id) + '/reset-password', {
        method: 'POST',
        body: { password },
      });
      const name = target.username || '该用户';
      resetInput.value = '';
      resetUser = null;
      if (dialog.open) dialog.close();
      if (root.isConnected) {
        setFeedback(feedback, '已重置用户“' + name + '”的密码，其现有会话与播放租约已失效。', 'success');
        await loadUsers();
      }
    } catch (err) {
      if (dialog.open) {
        setFormError(resetError, (err && err.message) || '重置密码失败，请稍后重试。');
      }
    } finally {
      resetBusy = false;
      if (resetSubmit.isConnected) {
        resetSubmit.disabled = false;
        resetSubmit.textContent = '确认重置';
      }
    }
  });

  /* ----------------------------- 行内操作 ----------------------------- */

  listEl.addEventListener('click', async (event) => {
    const button = event.target instanceof Element ? event.target.closest('button[data-user-action]') : null;
    if (!button || !listEl.contains(button)) return;
    const action = button.dataset.userAction;
    const id = button.dataset.userId;
    const user = users.find((u) => u.id === id);
    if (!user) return;
    if (action === 'reset-password') {
      openResetDialog(user);
      return;
    }
    if (actionBusy) return;
    actionBusy = true;
    const row = button.closest('tr');
    const originalLabel = button.textContent;
    if (row) {
      for (const b of row.querySelectorAll('button')) b.disabled = true;
    }
    button.textContent = action === 'toggle-disabled'
      ? (user.disabled ? '启用中…' : '禁用中…')
      : '处理中…';
    let successMessage = '';
    try {
      if (action === 'toggle-disabled') {
        await apiRequest('/api/admin/users/' + encodeURIComponent(id), {
          method: 'PATCH',
          body: { disabled: !user.disabled },
        });
        successMessage = user.disabled
          ? '已启用用户“' + user.username + '”。'
          : '已禁用用户“' + user.username + '”，其现有会话与播放租约已失效。';
      } else if (action === 'toggle-role') {
        const nextRole = user.role === 'admin' ? 'user' : 'admin';
        await apiRequest('/api/admin/users/' + encodeURIComponent(id), {
          method: 'PATCH',
          body: { role: nextRole },
        });
        successMessage = '已将用户“' + user.username + '”设为' + roleLabel(nextRole) + '。';
      } else {
        return;
      }
      if (!root.isConnected) return;
      setFeedback(feedback, successMessage, 'success');
      await loadUsers();
    } catch (err) {
      if (root.isConnected) {
        setFeedback(feedback, (err && err.message) || '操作失败，请稍后重试。', 'error');
      }
      if (button.isConnected) {
        button.textContent = originalLabel;
      }
      if (row && row.isConnected) {
        for (const b of row.querySelectorAll('button')) b.disabled = false;
      }
    } finally {
      actionBusy = false;
    }
  });

  refreshBtn.addEventListener('click', () => { void loadUsers(); });
  void loadUsers();
}

/* ------------------------------- 管理 · 直播源 ------------------------------- */

const MAX_CONTENT_BYTES = 1024 * 1024;

function byteLengthOf(text) {
  try { return new Blob([text]).size; } catch { return String(text).length * 2; }
}

function textOf(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

function renderSourcesTab(panel) {
  const root = fromTemplate('tpl-admin-sources');
  panel.append(root);

  const feedback = byId('sources-feedback', root);
  const listEl = byId('sources-list', root);
  const syncRoot = byId('source-config-sync', root);
  const refreshBtn = byId('sources-refresh-btn', root);
  const overview = byId('source-overview', root);
  const showOverviewStatus = (section, message) => {
    const node = byId('source-overview-' + section, root);
    if (node) node.textContent = message;
  };
  const enableOverviewLink = section => {
    const button = overview?.querySelector('[data-source-section="' + section + '"]');
    if (button && byId(section, root)) button.disabled = false;
  };

  const pluginStatus = byId('plugin-status', root);
  const pluginStatusContent = byId('plugin-status-content', root);
  const pluginStatusRefresh = byId('plugin-status-refresh', root);
  const hppAdminRoot = byId('hpp-admin-panel', root);
  const hppOverviewList = byId('source-overview-hpp-list', root);
  const hppOverviewRefresh = byId('source-overview-hpp-refresh', root);
  let disposed = false;
  let pluginStatusSeq = 0;
  let pluginStatusBusy = false;
  let hppAdminAvailable = false;
  let hppOverviewMode = 'loading';
  let hppRefreshObserver = null;

  const PLUGIN_STATUS_VALUES = {
    lx: new Set(['binding', 'https', 'loopback', 'missing', 'invalid']),
    hghub: new Set(['binding', 'https', 'missing', 'invalid']),
  };
  const PLUGIN_STATUS_COPY = {
    lx: {
      binding: ['已配置（服务绑定）', ''],
      https: ['已配置（HTTPS）', ''],
      loopback: ['已配置（本机回环）', '仅用于本机开发。'],
      missing: ['未配置', '未设置解析服务，LX 音乐能力关闭。'],
      invalid: ['配置无效', '入口或配套配置无效，LX 音乐能力关闭。'],
    },
    hghub: {
      binding: ['已配置（服务绑定）', ''],
      https: ['已配置（旧版 HTTPS）', '仅支持普通目录，管理和私密功能需要服务绑定。'],
      missing: ['未配置', '未设置 HGhub 服务，HGhub 能力关闭。'],
      invalid: ['配置无效', '入口或配套配置无效，HGhub 能力关闭。'],
    },
  };
  const PLUGIN_SERVICE_CAPABILITY = {
    lx: '音乐搜索与播放解析。',
    hghub: '浏览目录、搜索和解析影片。',
    cms: '普通点播源的搜索、详情和播放。',
  };

  function normalizePluginStatus(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const lx = typeof data.lx === 'string' ? data.lx : '';
    const hghub = typeof data.hghub === 'string' ? data.hghub : '';
    if (!PLUGIN_STATUS_VALUES.lx.has(lx) || !PLUGIN_STATUS_VALUES.hghub.has(hghub)) return null;
    return { lx, hghub };
  }

  function pluginStatusRow(service, title, state, capability, copy) {
    const label = copy[0];
    const reason = copy[1];
    const badgeClass = state === 'missing' || state === 'invalid' ? 'badge is-off' : 'badge badge-muted';
    const children = [
      h('div', { class: 'plugin-status-row-head' },
        h('h5', {}, title),
        h('span', { class: badgeClass }, label)),
      h('p', {}, h('strong', {}, '能力：'), capability),
    ];
    if (reason) children.push(h('p', {}, h('strong', {}, '配置：'), reason));
    return h('article', {
      class: 'plugin-status-row',
      'data-plugin-service': service,
      'data-plugin-state': state,
    }, ...children);
  }

  function renderPluginStatus(data) {
    pluginStatus.dataset.pluginStatusState = 'ready';
    pluginStatusContent.replaceChildren(h('div', { class: 'plugin-status-list' },
      pluginStatusRow('lx', 'LX 音乐', data.lx, PLUGIN_SERVICE_CAPABILITY.lx, PLUGIN_STATUS_COPY.lx[data.lx]),
      pluginStatusRow('hghub', 'HGhub', data.hghub, PLUGIN_SERVICE_CAPABILITY.hghub, PLUGIN_STATUS_COPY.hghub[data.hghub]),
      pluginStatusRow('cms', '标准 CMS', 'independent', PLUGIN_SERVICE_CAPABILITY.cms,
        ['独立配置', '由下方「动态点播」维护来源与启停，不依赖插件或解析服务。']),
    ));
    setPluginStatusRefresh('ready');
  }

  function setPluginStatusRefresh(mode) {
    if (!pluginStatusRefresh) return;
    const labels = {
      closed: '展开后读取',
      loading: '读取中…',
      error: '重试读取',
      ready: '刷新插件与服务',
    };
    pluginStatusRefresh.textContent = labels[mode] || labels.closed;
    pluginStatusRefresh.disabled = mode === 'closed' || mode === 'loading';
  }

  async function loadPluginStatus() {
    if (disposed || pluginStatusBusy || !pluginStatus || !pluginStatus.open) return;
    const seq = ++pluginStatusSeq;
    pluginStatusBusy = true;
    pluginStatus.dataset.pluginStatusState = 'loading';
    pluginStatusContent.replaceChildren(h('p', { class: 'field-hint' }, '正在读取插件与服务配置…'));
    setPluginStatusRefresh('loading');
    try {
      const data = await apiRequest('/api/admin/integrations/plugin-status');
      if (disposed || seq !== pluginStatusSeq || !pluginStatus.open || !root.isConnected) return;
      const status = normalizePluginStatus(data);
      if (!status) throw new Error('invalid_plugin_status');
      renderPluginStatus(status);
    } catch {
      if (disposed || seq !== pluginStatusSeq || !pluginStatus.open || !root.isConnected) return;
      pluginStatus.dataset.pluginStatusState = 'error';
      pluginStatusContent.replaceChildren(h('p', { class: 'form-error', role: 'alert' },
        '读取失败，旧结果已清空，请重试。'));
      setPluginStatusRefresh('error');
    } finally {
      if (seq === pluginStatusSeq) pluginStatusBusy = false;
    }
  }

  function overviewText(value, max) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    let text = String(value).replace(/\s+/g, ' ').trim();
    if (text.length > max) text = text.slice(0, max - 1) + '…';
    return text;
  }

  function syncHppOverviewRefresh() {
    if (!hppOverviewRefresh) return;
    const trigger = hppAdminRoot?.querySelector('[data-hpp-action="admin-refresh"]');
    hppOverviewRefresh.disabled = !hppAdminAvailable || !trigger
      || hppOverviewMode === 'loading' || hppOverviewMode === 'unavailable'
      || trigger.disabled === true;
  }

  function setHppOverviewRefresh(mode) {
    hppOverviewMode = mode;
    if (!hppOverviewRefresh) return;
    const labels = {
      loading: '刷新中…',
      error: '重试 HPP 概览',
      ready: '刷新 HPP 概览',
    };
    hppOverviewRefresh.textContent = labels[mode] || labels.ready;
    syncHppOverviewRefresh();
  }

  function renderHppOverview(summary) {
    const state = summary && typeof summary === 'object' ? summary.state : 'error';
    if (state === 'loading') {
      showOverviewStatus('hpp', '正在读取 HPP 插件概览…');
      hppOverviewList?.replaceChildren(h('p', { class: 'field-hint' }, '正在读取 HPP 插件概览…'));
      setHppOverviewRefresh('loading');
      return;
    }
    if (state !== 'ready') {
      showOverviewStatus('hpp', 'HPP 插件概览读取失败');
      hppOverviewList?.replaceChildren(h('p', { class: 'form-error', role: 'alert' },
        'HPP 插件概览读取失败，旧摘要已清空。'));
      setHppOverviewRefresh('error');
      return;
    }
    const items = [];
    for (const plugin of Array.isArray(summary.plugins) ? summary.plugins : []) {
      if (!plugin || typeof plugin !== 'object') continue;
      items.push({
        name: overviewText(plugin.name, 120) || '未命名 HPP 插件',
        version: overviewText(plugin.version, 80),
        enabled: plugin.enabled === true,
      });
    }
    const enabledCount = items.filter(item => item.enabled).length;
    const disabledCount = items.length - enabledCount;
    if (!items.length) {
      showOverviewStatus('hpp', '暂无已审核的普通插件');
      hppOverviewList?.replaceChildren(h('p', { class: 'field-hint' }, '暂无已审核的普通插件。'));
    } else {
      const parts = ['已审核普通插件 ' + items.length];
      if (enabledCount) parts.push('已启用 ' + enabledCount);
      if (disabledCount) parts.push('已停用 ' + disabledCount);
      showOverviewStatus('hpp', parts.join(' · '));
      hppOverviewList?.replaceChildren(...items.map(item => {
        const label = item.enabled ? '已启用' : '已停用';
        const badgeClass = 'badge ' + (item.enabled ? 'is-on' : 'is-off');
        return h('article', { class: 'plugin-status-hpp-item' },
          h('div', { class: 'plugin-status-hpp-main' },
            h('strong', {}, item.name),
            h('span', {}, item.version ? '版本：' + item.version : '版本未知')),
          h('span', { class: badgeClass }, label));
      }));
    }
    setHppOverviewRefresh('ready');
  }

  pluginStatus?.addEventListener('toggle', () => {
    if (disposed) return;
    if (pluginStatus.open) {
      pluginStatusSeq += 1;
      pluginStatusBusy = false;
      void loadPluginStatus();
    } else {
      pluginStatusSeq += 1;
      pluginStatusBusy = false;
      pluginStatus.dataset.pluginStatusState = 'idle';
      setPluginStatusRefresh('closed');
    }
  });
  pluginStatusRefresh?.addEventListener('click', () => {
    if (disposed || pluginStatusBusy || !pluginStatus?.open) return;
    void loadPluginStatus();
  });
  hppOverviewRefresh?.addEventListener('click', () => {
    if (disposed || !hppAdminAvailable || hppOverviewRefresh.disabled) return;
    const trigger = hppAdminRoot?.querySelector('[data-hpp-action="admin-refresh"]');
    if (!trigger || trigger.disabled) {
      syncHppOverviewRefresh();
      return;
    }
    trigger.click();
  });

  overview?.addEventListener('click', event => {
    const button = event.target instanceof Element && event.target.closest('[data-source-section]');
    if (!button) return;
    const destination = byId(button.dataset.sourceSection, root);
    if (!destination) return;
    destination.tabIndex = -1;
    destination.focus({ preventScroll: true });
    destination.scrollIntoView({ block: 'start' });
  });
  const form = byId('source-add-form', root);
  const nameInput = byId('source-name', root);
  const priorityInput = byId('source-priority', root);
  const urlInput = byId('source-url', root);
  const textInput = byId('source-text', root);
  const fileInput = byId('source-file', root);
  const urlField = byId('source-url-field', root);
  const fileField = byId('source-file-field', root);
  const textField = byId('source-text-field', root);
  const fileHint = byId('source-file-hint', root);
  const addError = byId('source-add-error', root);
  const previewBtn = byId('source-preview-btn', root);
  const saveBtn = byId('source-save-btn', root);
  const saveHint = byId('source-save-hint', root);
  const previewResult = byId('source-preview-result', root);
  const contributionsRoot = h('section', {
    class: 'source-contributions',
    id: 'source-contributions',
    'data-testid': 'source-contributions',
  });
  listEl.before(contributionsRoot);
  let contributionsCleanup = null;
  const refreshContributions = () => {
    if (contributionsCleanup) {
      try { contributionsCleanup(); } catch { /* ignore cleanup failure */ }
      contributionsCleanup = null;
    }
    if (!contributionsRoot.isConnected) return;
    contributionsCleanup = mountSourceContributions(contributionsRoot, { h, apiRequest });
  };
  const fileHintDefault = fileHint.textContent;
  const saveHintDefault = saveHint.textContent;

  const contentDialog = byId('source-content-dialog', root);
  const contentForm = byId('source-content-form', root);
  const contentTitle = byId('source-content-title', root);
  const contentSub = byId('source-content-sub', root);
  const contentFile = byId('source-content-file', root);
  const contentText = byId('source-content-text', root);
  const contentError = byId('source-content-error', root);
  const contentCancel = byId('source-content-cancel', root);
  const contentSubmit = byId('source-content-submit', root);

  let sources = [];
  let sourcesById = new Map();
  let listSeq = 0;
  let sourceBusy = false;
  let preview = null; // { signature, data }
  let previewSeq = 0;
  let previewBusy = false;
  let saveBusy = false;
  let readingFile = false;
  let fileReadSeq = 0;
  let contentTarget = null;
  let contentBusy = false;
  let contentReading = false;
  let contentReadSeq = 0;

  /* ----------------------------- 新增源表单状态 ----------------------------- */

  function currentKind() {
    const checked = root.querySelector('input[name="inputKind"]:checked');
    return checked ? checked.value : 'url';
  }

  function showAddError(message) {
    setFormError(addError, message);
  }

  function hideAddError() {
    setFormError(addError, '');
  }

  function signature() {
    return JSON.stringify({
      name: nameInput.value.trim(),
      priority: priorityInput.value.trim(),
      kind: currentKind(),
      url: urlInput.value.trim(),
      text: textInput.value,
    });
  }

  function updateAddButtons() {
    const canSave = Boolean(preview) && preview.signature === signature() &&
      !previewBusy && !saveBusy && !readingFile;
    previewBtn.disabled = previewBusy || saveBusy || readingFile;
    previewBtn.textContent = previewBusy ? '校验中…' : '预览并校验';
    saveBtn.disabled = !canSave;
    saveBtn.textContent = saveBusy ? '保存中…' : '保存并启用';
  }

  function invalidatePreview(message) {
    preview = null;
    previewResult.hidden = true;
    previewResult.replaceChildren();
    saveHint.textContent = message || '输入已更改，请重新预览并校验。';
    updateAddButtons();
  }

  function syncKindFields() {
    const kind = currentKind();
    urlField.hidden = kind !== 'url';
    fileField.hidden = kind !== 'upload';
    textField.hidden = kind !== 'text' && kind !== 'upload';
  }

  function collectAddPayload(kind) {
    const fail = (message, field) => ({ ok: false, message, field });
    const name = nameInput.value.trim();
    if (!name) return fail('请输入直播源名称。', nameInput);
    const priorityRaw = priorityInput.value.trim();
    const priority = Number(priorityRaw);
    if (!/^\d+$/.test(priorityRaw) || !Number.isInteger(priority) || priority < 0 || priority > 10000) {
      return fail('优先级必须是 0–10000 的整数。', priorityInput);
    }
    if (kind === 'url') {
      const remoteUrl = urlInput.value.trim();
      if (!remoteUrl) return fail('请输入远程 M3U / TXT 地址。', urlInput);
      let parsed;
      try {
        parsed = new URL(remoteUrl);
      } catch {
        return fail('请输入有效的 http / https 地址。', urlInput);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return fail('远程地址只支持 http / https。', urlInput);
      }
      return { ok: true, payload: { name, priority, inputKind: 'url', remoteUrl } };
    }
    const text = textInput.value;
    if (!text.trim()) {
      return fail(
        kind === 'upload' ? '请选择要上传的 M3U / TXT 文件（或直接在文本框中粘贴内容）。' : '请粘贴直播源内容。',
        kind === 'upload' ? fileInput : textInput,
      );
    }
    if (byteLengthOf(text) > MAX_CONTENT_BYTES) {
      return fail('直播源内容超过 1 MiB 限制，请精简后再试。', textInput);
    }
    return { ok: true, payload: { name, priority, inputKind: kind, text } };
  }

  function renderPreviewResult(data) {
    previewResult.replaceChildren();
    const format = formatSourceFormat(data && data.format);
    const channelCount = Number(data && data.channelCount) || 0;
    const urlCount = Number(data && data.urlCount) || 0;

    previewResult.append(
      h('div', { class: 'preview-head' },
        h('h4', { class: 'preview-title' }, '校验通过'),
        h('span', { class: 'badge is-on' }, '可保存'),
      ),
      h('div', { class: 'preview-chips' },
        h('span', { class: 'chip' }, '格式：' + format),
        h('span', { class: 'chip' }, '频道数：' + formatNumber(channelCount)),
        h('span', { class: 'chip' }, '线路数：' + formatNumber(urlCount)),
      ),
    );
    if (data && data.incremental && typeof renderIncrementalAnalysis === 'function') {
      const incrementalNode = renderIncrementalAnalysis(h, data.incremental);
      if (incrementalNode) previewResult.append(incrementalNode);
    }

    const groupsArr = Array.isArray(data && data.groups) ? data.groups : [];
    const groupsBlock = h('div', { class: 'preview-block' },
      h('h5', {}, '分组（' + formatNumber(groupsArr.length) + '）'));
    if (groupsArr.length) {
      const chips = h('div', { class: 'preview-chips' });
      for (const group of groupsArr.slice(0, 60)) {
        const groupName = group && group.name !== undefined && group.name !== null ? String(group.name) : '未分组';
        chips.append(h('span', { class: 'chip' }, groupName + ' · ' + formatNumber(group && group.count)));
      }
      groupsBlock.append(chips);
      if (groupsArr.length > 60) {
        groupsBlock.append(h('p', { class: 'field-hint' }, '仅显示前 60 个分组，共 ' + formatNumber(groupsArr.length) + ' 个。'));
      }
    } else {
      groupsBlock.append(h('p', { class: 'field-hint' }, '无分组信息。'));
    }
    previewResult.append(groupsBlock);

    const sampleArr = Array.isArray(data && data.sample) ? data.sample : [];
    const sampleBlock = h('div', { class: 'preview-block' },
      h('h5', {}, '示例频道（' + formatNumber(sampleArr.length) + '）'));
    if (sampleArr.length) {
      const ul = h('ul', { class: 'preview-list' });
      for (const item of sampleArr.slice(0, 20)) {
        ul.append(h('li', {},
          (item && item.group ? String(item.group) : '未分组') + ' · ' +
          (item && item.title ? String(item.title) : '未命名') + ' · ' +
          formatNumber(item && item.lineCount) + ' 条线路'));
      }
      sampleBlock.append(ul);
      if (sampleArr.length > 20) {
        sampleBlock.append(h('p', { class: 'field-hint' }, '仅显示前 20 个示例，共 ' + formatNumber(sampleArr.length) + ' 个。'));
      }
    } else {
      sampleBlock.append(h('p', { class: 'field-hint' }, '没有示例频道。'));
    }
    previewResult.append(sampleBlock);

    const warnings = Array.isArray(data && data.warnings)
      ? data.warnings.map((w) => textOf(w)).filter(Boolean)
      : [];
    if (warnings.length) {
      const box = h('div', { class: 'preview-warnings' }, h('h5', {}, '提示与警告（' + formatNumber(warnings.length) + '）'));
      const ul = h('ul', {});
      for (const warning of warnings.slice(0, 20)) ul.append(h('li', {}, warning));
      box.append(ul);
      if (warnings.length > 20) {
        box.append(h('p', { class: 'field-hint' }, '仅显示前 20 条，共 ' + formatNumber(warnings.length) + ' 条。'));
      }
      previewResult.append(box);
    } else {
      previewResult.append(h('p', { class: 'field-hint' }, '没有警告。'));
    }
  }

  function resetAddForm() {
    form.reset();
    urlInput.value = '';
    textInput.value = '';
    try { fileInput.value = ''; } catch { /* ignore */ }
    fileReadSeq += 1;
    readingFile = false;
    previewSeq += 1;
    previewBusy = false;
    preview = null;
    previewResult.hidden = true;
    previewResult.replaceChildren();
    hideAddError();
    fileHint.textContent = fileHintDefault;
    saveHint.textContent = saveHintDefault;
    syncKindFields();
    updateAddButtons();
  }

  form.addEventListener('input', (event) => {
    if (event.target === fileInput) return; // 文件在 change 事件里读取
    if (event.target && event.target.name === 'inputKind') syncKindFields();
    hideAddError();
    invalidatePreview();
  });
  form.addEventListener('change', (event) => {
    if (event.target && event.target.name === 'inputKind') {
      syncKindFields();
      hideAddError();
      invalidatePreview();
    }
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) {
      fileHint.textContent = fileHintDefault;
      return;
    }
    hideAddError();
    if (file.size > MAX_CONTENT_BYTES) {
      try { fileInput.value = ''; } catch { /* ignore */ }
      showAddError('文件超过 1 MiB 的限制，请换一个更小的 M3U / TXT 文件。');
      return;
    }
    const seq = ++fileReadSeq;
    readingFile = true;
    fileHint.textContent = '正在读取 ' + file.name + '…';
    updateAddButtons();
    try {
      const text = await file.text();
      if (seq !== fileReadSeq || !root.isConnected) return;
      textInput.value = text;
      readingFile = false;
      fileHint.textContent = '已读取 ' + file.name + '（' + formatBytes(file.size) + '）。可继续编辑下方文本。';
      invalidatePreview('已读取文件，请点击“预览并校验”。');
    } catch {
      if (seq !== fileReadSeq) return;
      readingFile = false;
      fileHint.textContent = fileHintDefault;
      showAddError('无法读取所选文件，请确认它是 UTF-8 的 M3U / TXT 文本。');
    } finally {
      if (seq === fileReadSeq) {
        readingFile = false;
        if (root.isConnected) updateAddButtons();
      }
    }
  });

  previewBtn.addEventListener('click', async () => {
    if (previewBusy || saveBusy || readingFile) return;
    hideAddError();
    const kind = currentKind();
    const collected = collectAddPayload(kind);
    if (!collected.ok) {
      showAddError(collected.message);
      if (collected.field) {
        try { collected.field.focus(); } catch { /* ignore */ }
      }
      updateAddButtons();
      return;
    }
    const sig = signature();
    const body = { inputKind: collected.payload.inputKind };
    if (collected.payload.name) body.name = collected.payload.name;
    if (kind === 'url') body.remoteUrl = collected.payload.remoteUrl;
    else body.text = collected.payload.text;

    const seq = ++previewSeq;
    previewBusy = true;
    preview = null;
    previewResult.hidden = true;
    previewResult.replaceChildren();
    saveHint.textContent = '正在校验直播源，请稍候…';
    updateAddButtons();
    try {
      const data = await apiRequest('/api/admin/sources/preview', { method: 'POST', body });
      if (seq !== previewSeq || !root.isConnected) return;
      if (signature() !== sig) {
        saveHint.textContent = '输入已更改，本次校验结果已失效；请重新预览并校验。';
        return;
      }
      preview = { signature: sig, data };
      renderPreviewResult(data);
      previewResult.hidden = false;
      saveHint.textContent = '校验通过，可以保存并启用。';
      hideAddError();
    } catch (err) {
      if (seq !== previewSeq || !root.isConnected) return;
      if (err instanceof ApiError && err.status === 401) return;
      if (signature() !== sig) {
        saveHint.textContent = '输入已更改，本次校验结果已失效；请重新预览并校验。';
        return;
      }
      preview = null;
      previewResult.hidden = true;
      previewResult.replaceChildren();
      saveHint.textContent = '校验失败，请修正输入后重试。';
      showAddError((err && err.message) || '预览校验失败，请稍后重试。');
    } finally {
      if (seq === previewSeq) previewBusy = false;
      if (root.isConnected) updateAddButtons();
    }
  });

  saveBtn.addEventListener('click', async () => {
    if (saveBusy || previewBusy || readingFile) return;
    if (!preview || preview.signature !== signature()) {
      updateAddButtons();
      saveHint.textContent = '请先预览并校验，通过后才能保存。';
      return;
    }
    hideAddError();
    const kind = currentKind();
    const collected = collectAddPayload(kind);
    if (!collected.ok) {
      showAddError(collected.message);
      if (collected.field) {
        try { collected.field.focus(); } catch { /* ignore */ }
      }
      updateAddButtons();
      return;
    }
    const body = {
      name: collected.payload.name,
      type: 'live',
      inputKind: kind,
      enabled: true,
      priority: collected.payload.priority,
    };
    if (kind === 'url') body.remoteUrl = collected.payload.remoteUrl;
    else body.text = collected.payload.text;

    const createdName = collected.payload.name;
    saveBusy = true;
    updateAddButtons();
    try {
      await apiRequest('/api/admin/sources', { method: 'POST', body });
      if (!root.isConnected) return;
      resetAddForm();
      setFeedback(feedback, '已保存并启用直播源“' + createdName + '”。', 'success');
      await loadSources();
    } catch (err) {
      if (!root.isConnected) return;
      if (!(err instanceof ApiError && err.status === 401)) {
        showAddError((err && err.message) || '保存直播源失败，请稍后重试。');
      }
    } finally {
      saveBusy = false;
      if (root.isConnected) updateAddButtons();
    }
  });

  /* ----------------------------- 源列表渲染 ----------------------------- */

  function buildSourceCard(source) {
    const name = String(source.name || '未命名直播源');
    const versions = Array.isArray(source.versions) ? source.versions.filter((v) => v && typeof v === 'object') : [];
    const latest = versions.length ? versions[0] : null;
    const enabled = Boolean(source.enabled);
    const isDefault = Boolean(source.isDefault);

    const card = h('article', {
      class: 'source-card' + (isDefault ? ' is-default' : ''),
      'data-source-id': source.id,
      'data-testid': 'source-card-' + source.id,
    });

    const badges = h('div', { class: 'source-badges' },
      h('span', { class: 'badge' }, '类型：' + (source.type === 'vod' ? '点播' : '直播')),
      h('span', { class: 'badge badge-muted' }, '输入：' + inputKindLabel(source.inputKind)),
      h('span', { class: 'badge ' + (enabled ? 'is-on' : 'is-off') }, enabled ? '已启用' : '已停用'),
      isDefault ? h('span', { class: 'badge is-default' }, '默认源') : null,
      h('span', { class: 'badge badge-muted' }, '优先级 ' + formatNumber(source.priority)),
    );
    card.append(h('div', { class: 'source-card-head' },
      h('div', { class: 'source-title-wrap' }, h('h3', { class: 'source-name' }, name)),
      badges,
    ));

    const stats = h('dl', { class: 'source-stats' });
    const addStat = (label, value, titleText) => {
      stats.append(h('div', { class: 'source-stat' },
        h('dt', {}, label),
        h('dd', titleText ? { title: String(titleText) } : null, String(value))));
    };
    addStat('频道数', formatNumber(source.channelCount));
    addStat('线路数', formatNumber(source.urlCount));
    addStat('优先级', formatNumber(source.priority));
    addStat('最近校验', lastStatusLabel(source.lastStatus), source.lastStatus ? '原始状态：' + source.lastStatus : '');
    if (latest) {
      addStat('最近版本', formatSourceFormat(latest.format) + ' · ' + formatDateTime(latest.createdAt), latest.id || '');
    } else {
      addStat('最近版本', source.versionId ? '版本 ' + shortId(source.versionId) : '暂无版本');
    }
    addStat('版本数', formatNumber(versions.length || (source.versionId ? 1 : 0)));
    card.append(stats);

    if (source.lastError) {
      card.append(h('p', { class: 'source-error', role: 'note' }, '最近错误：' + textOf(source.lastError)),
        h('p', { class: 'field-hint' }, source.inputKind === 'url'
          ? '请检查远程主机和来源格式，再手动刷新。'
          : '请检查频道列表格式后更新内容。'));
    }
    if (source.remoteUrl) {
      let host = '未知';
      try { host = new URL(source.remoteUrl).hostname || host; } catch { /* malformed legacy address */ }
      card.append(h('p', { class: 'source-note' }, '远程主机：',
        h('code', { class: 'inline-code' }, host)));
    }

    if (versions.length) {
      const details = h('details', { class: 'versions-details' },
        h('summary', {}, '版本历史（' + formatNumber(versions.length) + '）'));
      const list = h('ol', { class: 'versions-list' });
      for (const version of versions.slice(0, 20)) {
        list.append(h('li', {},
          h('span', { class: 'version-meta' },
            formatDateTime(version.createdAt) + ' · ' + formatSourceFormat(version.format) + ' · ' +
            formatNumber(version.channelCount) + ' 频道 / ' + formatNumber(version.urlCount) + ' 线路'),
          h('code', { class: 'inline-code', title: String(version.id || '') }, shortId(version.id)),
        ));
      }
      details.append(list);
      if (versions.length > 20) {
        details.append(h('p', { class: 'field-hint' }, '仅显示最近 20 个版本，共 ' + formatNumber(versions.length) + ' 个。'));
      }
      card.append(details);
    }

    const actions = h('div', { class: 'source-actions' });
    const makeAction = (action, label, cls, ariaLabel) => h('button', {
      type: 'button',
      class: 'btn btn-sm ' + cls,
      'data-source-action': action,
      'data-source-id': source.id,
      'aria-label': ariaLabel,
    }, label);
    actions.append(makeAction('toggle-enabled', enabled ? '禁用' : '启用',
      enabled ? 'btn-ghost' : 'btn-soft', (enabled ? '禁用' : '启用') + '直播源 ' + name));
    const defaultButton = makeAction('set-default', '设为默认', 'btn-ghost', '将直播源 ' + name + ' 设为默认');
    defaultButton.disabled = isDefault || !enabled;
    defaultButton.title = isDefault ? '已是默认直播源' : (!enabled ? '请先启用该直播源' : '设为默认直播源');
    actions.append(defaultButton);
    if (source.inputKind === 'url') {
      actions.append(makeAction('refresh', '刷新源', 'btn-ghost', '刷新直播源 ' + name + '（重新下载并解析远程地址）'));
    }
    if (source.inputKind === 'text' || source.inputKind === 'upload') {
      actions.append(makeAction('update-content', '更新内容', 'btn-ghost', '更新直播源 ' + name + ' 的内容'));
    }
    card.append(actions);
    if (source.inputKind === 'builtin') {
      card.append(h('p', { class: 'field-hint' }, '内置直播源的内容由代码版本提供，不支持刷新或更新内容。'));
    }

    const editDetails = h('details', { class: 'edit-details' }, h('summary', {}, '编辑名称 / 优先级'));
    const editForm = h('form', {
      class: 'edit-form',
      novalidate: true,
      'data-source-edit': source.id,
      'aria-label': '编辑直播源 ' + name + ' 的名称与优先级',
    });
    const editName = h('input', {
      type: 'text', name: 'name', value: name, maxlength: '80', autocomplete: 'off',
      'data-edit-field': 'name', 'aria-label': '直播源名称',
    });
    const editPriority = h('input', {
      type: 'number', name: 'priority', value: String(source.priority === undefined ? 0 : source.priority),
      min: '0', max: '10000', step: '1', inputmode: 'numeric',
      'data-edit-field': 'priority', 'aria-label': '直播源优先级（0–10000）',
    });
    editForm.append(
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, '名称'), editName),
      h('label', { class: 'field field-priority' }, h('span', { class: 'field-label' }, '优先级（0–10000）'), editPriority),
      h('button', { type: 'submit', class: 'btn btn-primary btn-sm' }, '保存修改'),
      h('p', { class: 'form-error', role: 'alert', hidden: true }),
    );
    editDetails.append(editForm);
    card.append(editDetails);

    return card;
  }

  function renderSourcesList() {
    const enabled = sources.filter(source => source.enabled).length;
    const errors = sources.filter(source => source.lastError).length;
    showOverviewStatus('live', '启用 ' + enabled + ' · 停用 ' + (sources.length - enabled)
      + (errors ? ' · 最近有错误 ' + errors : ''));
    if (!sources.length) {
      listEl.replaceChildren(makeStatePanel({
        kind: 'empty',
        title: '还没有直播源',
        detail: '使用下方“新增直播源”表单添加第一个直播源。',
      }));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const source of sources) frag.append(buildSourceCard(source));
    listEl.replaceChildren(frag);
  }

  async function loadSources() {
    const seq = ++listSeq;
    if (refreshBtn) refreshBtn.disabled = true;
    listEl.setAttribute('aria-busy', 'true');
    listEl.replaceChildren(makeStatePanel({ kind: 'loading', title: '正在加载直播源…' }));
    try {
      const data = await apiRequest('/api/admin/sources');
      if (seq !== listSeq || !listEl.isConnected) return;
      sources = Array.isArray(data && data.sources)
        ? data.sources.filter((s) => s && typeof s.id === 'string')
        : [];
      sourcesById = new Map(sources.map((s) => [s.id, s]));
      renderSourcesList();
      refreshContributions();
    } catch (err) {
      if (seq !== listSeq || !listEl.isConnected) return;
      showOverviewStatus('live', '读取失败，可在列表重试');
      if (err instanceof ApiError && err.status === 401) return;
      listEl.replaceChildren(makeStatePanel({
        kind: 'error',
        title: '无法加载直播源列表',
        detail: (err && err.message) || '请稍后重试。',
        retry: () => { void loadSources(); },
      }));
    } finally {
      listEl.removeAttribute('aria-busy');
      if (refreshBtn && refreshBtn.isConnected) refreshBtn.disabled = false;
    }
  }

  /* ----------------------------- 源卡片操作 ----------------------------- */

  listEl.addEventListener('click', async (event) => {
    const button = event.target instanceof Element ? event.target.closest('button[data-source-action]') : null;
    if (!button || !listEl.contains(button)) return;
    if (sourceBusy) return;
    const action = button.dataset.sourceAction;
    const source = sourcesById.get(button.dataset.sourceId || '');
    if (!source) return;
    if (action === 'update-content') {
      openContentDialog(source);
      return;
    }
    const base = '/api/admin/sources/' + encodeURIComponent(source.id);
    const originalLabel = button.textContent;
    sourceBusy = true;
    button.disabled = true;
    button.textContent = action === 'refresh' ? '刷新中…' : '处理中…';
    let message = '';
    try {
      if (action === 'toggle-enabled') {
        await apiRequest(base, { method: 'PATCH', body: { enabled: !source.enabled } });
        message = source.enabled
          ? '已禁用直播源“' + source.name + '”。'
          : '已启用直播源“' + source.name + '”。';
      } else if (action === 'set-default') {
        await apiRequest(base, { method: 'PATCH', body: { isDefault: true } });
        message = '已将“' + source.name + '”设为默认直播源。';
      } else if (action === 'refresh') {
        await apiRequest(base + '/refresh', { method: 'POST' });
        message = '已刷新直播源“' + source.name + '”，新版本已生效。';
      } else {
        return;
      }
      if (!root.isConnected) return;
      setFeedback(feedback, message, 'success');
      await loadSources();
    } catch (err) {
      if (!root.isConnected) return;
      if (err instanceof ApiError && err.status === 401) return;
      setFeedback(feedback, (err && err.message) || '操作失败，请稍后重试。', 'error');
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = originalLabel;
      }
    } finally {
      sourceBusy = false;
    }
  });

  listEl.addEventListener('submit', async (event) => {
    const editForm = event.target instanceof Element ? event.target.closest('form[data-source-edit]') : null;
    if (!editForm || !listEl.contains(editForm)) return;
    event.preventDefault();
    if (sourceBusy) return;
    const sourceId = editForm.dataset.sourceEdit || '';
    const source = sourcesById.get(sourceId);
    if (!source) return;
    const errorEl = editForm.querySelector('.form-error');
    const submitBtn = editForm.querySelector('button[type="submit"]');
    const nameField = editForm.querySelector('[data-edit-field="name"]');
    const priorityField = editForm.querySelector('[data-edit-field="priority"]');
    if (!nameField || !priorityField || !submitBtn) return;
    setFormError(errorEl, '');
    clearInvalid([nameField, priorityField]);
    const name = nameField.value.trim();
    const priorityRaw = priorityField.value.trim();
    const priority = Number(priorityRaw);
    if (!name) {
      markInvalid(nameField);
      setFormError(errorEl, '请输入直播源名称。');
      nameField.focus();
      return;
    }
    if (!/^\d+$/.test(priorityRaw) || !Number.isInteger(priority) || priority < 0 || priority > 10000) {
      markInvalid(priorityField);
      setFormError(errorEl, '优先级必须是 0–10000 的整数。');
      priorityField.focus();
      return;
    }
    sourceBusy = true;
    const originalLabel = submitBtn.textContent;
    submitBtn.disabled = true;
    submitBtn.textContent = '保存中…';
    try {
      await apiRequest('/api/admin/sources/' + encodeURIComponent(sourceId), {
        method: 'PATCH',
        body: { name, priority },
      });
      if (!root.isConnected) return;
      setFeedback(feedback, '已更新直播源“' + name + '”的名称 / 优先级。', 'success');
      await loadSources();
    } catch (err) {
      if (!root.isConnected) return;
      if (err instanceof ApiError && err.status === 401) return;
      setFormError(errorEl, (err && err.message) || '更新直播源失败，请稍后重试。');
      if (submitBtn.isConnected) {
        submitBtn.disabled = false;
        submitBtn.textContent = originalLabel;
      }
    } finally {
      sourceBusy = false;
    }
  });

  /* ----------------------------- 更新内容弹窗 ----------------------------- */

  function openContentDialog(source) {
    contentTarget = source;
    contentTitle.textContent = '更新直播源内容';
    contentSub.textContent = '直播源：' + (source.name || '未命名') +
      '。保存后会生成新版本并立即生效，旧版本保留在版本历史中。';
    contentText.value = '';
    try { contentFile.value = ''; } catch { /* ignore */ }
    setFormError(contentError, '');
    contentSubmit.disabled = false;
    contentSubmit.textContent = '保存并更新';
    try {
      if (typeof contentDialog.showModal === 'function') {
        if (!contentDialog.open) contentDialog.showModal();
      } else {
        contentDialog.setAttribute('open', '');
      }
    } catch { /* ignore */ }
    try { contentText.focus(); } catch { /* ignore */ }
  }

  contentCancel.addEventListener('click', () => {
    try { contentDialog.close(); } catch { contentDialog.removeAttribute('open'); }
  });
  contentDialog.addEventListener('close', () => {
    contentTarget = null;
    contentBusy = false;
    contentReading = false;
    contentReadSeq += 1;
    contentText.value = '';
    try { contentFile.value = ''; } catch { /* ignore */ }
    setFormError(contentError, '');
    if (contentSubmit.isConnected) {
      contentSubmit.disabled = false;
      contentSubmit.textContent = '保存并更新';
    }
  });
  contentDialog.addEventListener('click', (event) => {
    if (event.target === contentDialog && !contentBusy && !contentReading) {
      try { contentDialog.close(); } catch { /* ignore */ }
    }
  });

  contentFile.addEventListener('change', async () => {
    const file = contentFile.files && contentFile.files[0];
    if (!file) return;
    setFormError(contentError, '');
    if (file.size > MAX_CONTENT_BYTES) {
      try { contentFile.value = ''; } catch { /* ignore */ }
      setFormError(contentError, '文件超过 1 MiB 的限制，请换一个更小的 M3U / TXT 文件。');
      return;
    }
    const seq = ++contentReadSeq;
    contentReading = true;
    contentSubmit.disabled = true;
    contentSubmit.textContent = '读取文件中…';
    try {
      const text = await file.text();
      if (seq !== contentReadSeq || !contentDialog.isConnected) return;
      contentText.value = text;
      contentSubmit.textContent = '保存并更新';
      contentSubmit.disabled = false;
      contentText.focus();
    } catch {
      if (seq === contentReadSeq) {
        setFormError(contentError, '无法读取所选文件，请确认它是 UTF-8 的 M3U / TXT 文本。');
      }
    } finally {
      if (seq === contentReadSeq) {
        contentReading = false;
        if (contentDialog.isConnected && !contentBusy) {
          contentSubmit.disabled = false;
          contentSubmit.textContent = '保存并更新';
        }
      }
    }
  });

  contentForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (contentBusy || contentReading || !contentTarget) return;
    setFormError(contentError, '');
    const text = contentText.value;
    if (!text.trim()) {
      setFormError(contentError, '请输入新的直播源内容。');
      contentText.focus();
      return;
    }
    if (byteLengthOf(text) > MAX_CONTENT_BYTES) {
      setFormError(contentError, '直播源内容超过 1 MiB 限制，请精简后再试。');
      contentText.focus();
      return;
    }
    const target = contentTarget;
    contentBusy = true;
    contentSubmit.disabled = true;
    contentSubmit.textContent = '保存中…';
    try {
      await apiRequest('/api/admin/sources/' + encodeURIComponent(target.id) + '/content', {
        method: 'PUT',
        body: { text },
      });
      const name = target.name || '该直播源';
      contentTarget = null;
      if (contentDialog.open) contentDialog.close();
      if (root.isConnected) {
        setFeedback(feedback, '已更新直播源“' + name + '”的内容并生成新版本。', 'success');
        await loadSources();
      }
    } catch (err) {
      if (contentDialog.open && contentDialog.isConnected) {
        setFormError(contentError, (err && err.message) || '更新内容失败，请稍后重试。');
      }
    } finally {
      contentBusy = false;
      if (contentSubmit.isConnected) {
        contentSubmit.disabled = false;
        contentSubmit.textContent = '保存并更新';
      }
    }
  });

  function fillLive({ name, url, text }) {
    if (previewBusy || saveBusy || readingFile) return '请等当前直播源操作完成后再填入。';
    if ((nameInput.value || urlInput.value || textInput.value || priorityInput.value !== '100') &&
        !window.confirm('替换下方尚未保存的直播源表单？')) return;
    resetAddForm();
    form.querySelector('input[name="inputKind"][value="' + (url ? 'url' : 'text') + '"]').checked = true;
    syncKindFields();
    nameInput.value = name.slice(0, 80);
    if (url) urlInput.value = url;
    else textInput.value = text;
    invalidatePreview('已填入直播源。请检查名称和内容，再预览并校验。');
    form.scrollIntoView({ block: 'center' });
    nameInput.focus({ preventScroll: true });
  }

  // A PWA update can briefly pair a cached script with another shell revision.
  let inspectorCleanup;
  function fillPlugin(entry) {
    const field = root.querySelector('#hpp-admin-panel [data-hpp-field="url"]');
    if (!field || field.disabled) return '请等待插件中心就绪后重试。';
    if (entry.mature === true) return '隐私插件暂不支持安装。';
    if (!entry.url) return '请先提供插件文件的 HTTPS 地址。';
    field.value = entry.url;
    field.dispatchEvent(new Event('input', {bubbles:true}));
    field.dataset.expectedId = entry.id || '';
    field.dataset.expectedVersion = entry.version || '';
    field.scrollIntoView({block:'center'});
    field.focus({preventScroll:true});
    return '';
  }
  const inspection = byId('inspect-panel', root);
  if (inspection) {
    import('./source-inspector.js').then(({ mountSourceInspector }) => {
      if (!root.isConnected) return;
      inspectorCleanup = mountSourceInspector(root, { h, apiRequest, fillLive, fillPlugin, showOverviewStatus });
      if (!inspection.hidden) enableOverviewLink('inspect-title');
      enableOverviewLink('subscription-title');
    }).catch(() => {
      if (root.isConnected) {
        showOverviewStatus('subscriptions', '模块读取失败，请刷新页面');
        showOverviewStatus('vod', '模块读取失败，请刷新页面');
        inspection.hidden = false;
        inspection.replaceChildren(
          h('h3', { id: 'inspect-title', class: 'card-title' }, '订阅分析'),
          h('p', { class: 'field-hint' }, '订阅分析暂时无法加载，请刷新重试。直播源管理仍可使用。'));
        enableOverviewLink('inspect-title');
      }
    });
  }

  let configSyncCleanup = null;
  if (syncRoot) {
    configSyncCleanup = mountSourceConfigSync(syncRoot, {
      h,
      apiRequest,
      onImported: async () => {
        if (!root.isConnected) return;
        await loadSources();
        refreshContributions();
      },
    });
  }

  let hppAdminCleanup = null;
  let hppAdminDisposed = false;
  if (hppAdminRoot) {
    void loadHppCenterModule().then(({ mountHppAdmin }) => {
      if (hppAdminDisposed || !hppAdminRoot.isConnected) return;
      hppAdminAvailable = true;
      hppAdminCleanup = mountHppAdmin(hppAdminRoot, {
        h, apiRequest, onSummary: summary => renderHppOverview(summary),
      });
      const trigger = hppAdminRoot.querySelector('[data-hpp-action="admin-refresh"]');
      if (trigger && typeof MutationObserver === 'function') {
        hppRefreshObserver = new MutationObserver(() => syncHppOverviewRefresh());
        hppRefreshObserver.observe(trigger, { attributes: true, attributeFilter: ['disabled'] });
      }
      syncHppOverviewRefresh();
      enableOverviewLink('hpp-admin-panel');
    }).catch(() => {
      hppAdminAvailable = false;
      if (!hppAdminDisposed && hppAdminRoot.isConnected) {
        showOverviewStatus('hpp', 'HPP 模块读取失败');
        hppOverviewList?.replaceChildren(h('p', { class: 'form-error', role: 'alert' },
          'HPP 插件中心模块读取失败，请刷新页面后重试。'));
        setHppOverviewRefresh('unavailable');
        hppAdminRoot.replaceChildren(h('p', { class: 'form-error', role: 'alert' },
          'HPP 插件中心暂时无法加载，请刷新页面后重试。'));
        enableOverviewLink('hpp-admin-panel');
      }
    });
  }

  refreshBtn.addEventListener('click', () => {
    if (sourceBusy) return;
    void loadSources();
  });

  syncKindFields();
  updateAddButtons();
  void loadSources();
  return () => {
    disposed = true;
    pluginStatusSeq += 1;
    pluginStatusBusy = false;
    hppAdminDisposed = true;
    if (hppRefreshObserver) {
      try { hppRefreshObserver.disconnect(); } catch { /* ignore */ }
      hppRefreshObserver = null;
    }
    if (typeof configSyncCleanup === 'function') {
      try { configSyncCleanup(); } catch { /* ignore */ }
    }
    inspectorCleanup?.();
    if (contributionsCleanup) {
      try { contributionsCleanup(); } catch { /* ignore cleanup failure */ }
      contributionsCleanup = null;
    }
    if (typeof hppAdminCleanup === 'function') {
      try { hppAdminCleanup(); } catch { /* ignore */ }
    }
  };
}

/* ------------------------------- 管理 · 设置 ------------------------------- */

function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const num = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  return {
    proxyEnabled: typeof src.proxyEnabled === 'boolean' ? src.proxyEnabled : true,
    maxConcurrent: num(src.maxConcurrent, 2),
    dailyGlobalLimit: num(src.dailyGlobalLimit, 90000),
    dailyUserLimit: num(src.dailyUserLimit, 50000),
  };
}

function renderSettingsTab(panel) {
  const root = fromTemplate('tpl-admin-settings');
  panel.append(root);

  const feedback = byId('settings-feedback', root);
  const form = byId('settings-form', root);
  const loadingEl = byId('settings-loading', root);
  const fieldsEl = byId('settings-fields', root);
  const proxyCheckbox = byId('settings-proxy-enabled', root);
  const warningEl = byId('settings-proxy-warning', root);
  const maxInput = byId('settings-max-concurrent', root);
  const globalInput = byId('settings-daily-global', root);
  const userInput = byId('settings-daily-user', root);
  const errorEl = byId('settings-error', root);
  const saveBtn = byId('settings-save-btn', root);
  const refreshBtn = byId('settings-refresh-btn', root);
  const usageRefreshBtn = byId('usage-refresh-btn', root);
  const usageContent = byId('usage-content', root);

  let savedProxy = true;
  let loadedSettings = null;
  let lastUsage = null;
  let submitting = false;
  let loadingSeq = 0;
  let usageLoading = false;
  let usageSeq = 0;

  function updateProxyWarning() {
    const checked = proxyCheckbox.checked;
    warningEl.hidden = checked;
    if (!checked) {
      warningEl.textContent = savedProxy
        ? '关闭后保存：所有播放请求都会被拒绝，用户仍可浏览频道目录。'
        : '视频代理当前已关闭：所有播放请求都会被拒绝，用户只能浏览频道目录。';
    }
  }

  function applySettings(settings) {
    proxyCheckbox.checked = Boolean(settings.proxyEnabled);
    maxInput.value = String(settings.maxConcurrent);
    globalInput.value = String(settings.dailyGlobalLimit);
    userInput.value = String(settings.dailyUserLimit);
    clearInvalid([maxInput, globalInput, userInput, proxyCheckbox]);
    setFormError(errorEl, '');
    updateProxyWarning();
  }

  proxyCheckbox.addEventListener('change', updateProxyWarning);

  function readInteger(input, min, max) {
    const raw = String(input.value).trim();
    if (!/^\d+$/.test(raw)) return null;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) return null;
    return value;
  }

  function renderUsage(usage, settings) {
    usageContent.replaceChildren();
    const data = usage && typeof usage === 'object' ? usage : {};
    const globalRequestsRaw = Number(data.globalRequests);
    const globalRequests = Number.isFinite(globalRequestsRaw) ? globalRequestsRaw : 0;
    const activeLeasesRaw = Number(data.activeLeases);
    const activeLeases = Number.isFinite(activeLeasesRaw) ? activeLeasesRaw : 0;
    const day = data.day ? String(data.day) : '—';
    const perUser = Array.isArray(data.perUser)
      ? data.perUser.filter((u) => u && typeof u === 'object')
      : [];
    const limit = settings && Number(settings.dailyGlobalLimit) > 0 ? Number(settings.dailyGlobalLimit) : 0;

    usageContent.append(h('div', { class: 'usage-top' },
      h('div', { class: 'usage-stat' },
        h('span', { class: 'usage-label' }, '日期（UTC）'),
        h('strong', { class: 'usage-value' }, day)),
      h('div', { class: 'usage-stat' },
        h('span', { class: 'usage-label' }, '全局请求'),
        h('strong', { class: 'usage-value' }, formatNumber(globalRequests)),
        limit ? h('span', { class: 'usage-sub' }, '上限 ' + formatNumber(limit)) : null),
      h('div', { class: 'usage-stat' },
        h('span', { class: 'usage-label' }, '活跃播放租约'),
        h('strong', { class: 'usage-value' }, formatNumber(activeLeases))),
    ));

    if (limit > 0) {
      const pct = Math.min(100, Math.max(0, (globalRequests / limit) * 100));
      const fill = h('div', { class: 'usage-bar-fill' });
      fill.style.width = pct.toFixed(1) + '%';
      usageContent.append(h('div', {
        class: 'usage-bar',
        role: 'progressbar',
        'aria-label': '全局每日请求用量',
        'aria-valuemin': '0',
        'aria-valuemax': String(limit),
        'aria-valuenow': String(globalRequests),
      }, fill));
    }

    usageContent.append(h('h4', { class: 'usage-subtitle' }, '按用户请求数'));
    if (!perUser.length) {
      usageContent.append(h('p', { class: 'field-hint' }, '今日暂无用户请求记录。'));
      return;
    }
    const sorted = perUser.slice().sort((a, b) => (Number(b.requests) || 0) - (Number(a.requests) || 0));
    const tbody = h('tbody', {});
    for (const row of sorted) {
      tbody.append(h('tr', {},
        h('td', {}, String(row.username || '未知用户')),
        h('td', {}, formatNumber(row.requests))));
    }
    usageContent.append(h('table', { class: 'usage-table' },
      h('thead', {}, h('tr', {},
        h('th', { scope: 'col' }, '用户'),
        h('th', { scope: 'col' }, '请求数'))),
      tbody));
  }

  async function loadSettingsData() {
    const seq = ++loadingSeq;
    loadingEl.hidden = false;
    fieldsEl.hidden = true;
    loadingEl.replaceChildren(makeStatePanel({ kind: 'loading', title: '正在加载设置…' }));
    usageContent.replaceChildren(makeStatePanel({ kind: 'loading', title: '正在加载用量…' }));
    try {
      const data = await apiRequest('/api/admin/settings');
      if (seq !== loadingSeq || !root.isConnected) return;
      const settings = normalizeSettings(data && data.settings);
      savedProxy = settings.proxyEnabled;
      loadedSettings = settings;
      lastUsage = data && data.usage ? data.usage : null;
      applySettings(settings);
      loadingEl.hidden = true;
      fieldsEl.hidden = false;
      renderUsage(lastUsage, settings);
    } catch (err) {
      if (seq !== loadingSeq || !root.isConnected) return;
      if (err instanceof ApiError && err.status === 401) return;
      loadingEl.replaceChildren(makeStatePanel({
        kind: 'error',
        title: '无法加载设置',
        detail: (err && err.message) || '请稍后重试。',
        retry: () => { void loadSettingsData(); },
      }));
      usageContent.replaceChildren(makeStatePanel({
        kind: 'empty',
        title: '无法加载用量',
        detail: '设置加载成功后会自动刷新用量。',
      }));
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) return;
    setFormError(errorEl, '');
    clearInvalid([maxInput, globalInput, userInput, proxyCheckbox]);

    const maxConcurrent = readInteger(maxInput, 1, 10);
    if (maxConcurrent === null) {
      markInvalid(maxInput);
      setFormError(errorEl, '同时播放上限必须是 1–10 的整数。');
      maxInput.focus();
      return;
    }
    const dailyGlobalLimit = readInteger(globalInput, 1, 100000000);
    if (dailyGlobalLimit === null) {
      markInvalid(globalInput);
      setFormError(errorEl, '全局每日请求上限必须是 1–100000000 的整数。');
      globalInput.focus();
      return;
    }
    const dailyUserLimit = readInteger(userInput, 1, 100000000);
    if (dailyUserLimit === null) {
      markInvalid(userInput);
      setFormError(errorEl, '每位用户的每日请求上限必须是 1–100000000 的整数。');
      userInput.focus();
      return;
    }
    if (dailyUserLimit > dailyGlobalLimit) {
      markInvalid(userInput);
      setFormError(errorEl, '每位用户的每日请求上限不能大于全局每日请求上限。');
      userInput.focus();
      return;
    }

    const payload = {
      proxyEnabled: proxyCheckbox.checked,
      maxConcurrent,
      dailyGlobalLimit,
      dailyUserLimit,
    };
    submitting = true;
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';
    form.setAttribute('aria-busy', 'true');
    try {
      const data = await apiRequest('/api/admin/settings', { method: 'PATCH', body: payload });
      if (!root.isConnected) return;
      const settings = normalizeSettings(data && data.settings ? data.settings : payload);
      savedProxy = settings.proxyEnabled;
      loadedSettings = settings;
      applySettings(settings);
      renderUsage(lastUsage, settings);
      setFeedback(feedback, '设置已保存并立即生效。', 'success');
    } catch (err) {
      if (!root.isConnected) return;
      if (err instanceof ApiError && err.status === 401) return;
      setFormError(errorEl, (err && err.message) || '保存设置失败，请稍后重试。');
    } finally {
      submitting = false;
      if (saveBtn.isConnected) {
        saveBtn.disabled = false;
        saveBtn.textContent = '保存设置';
        form.removeAttribute('aria-busy');
      }
    }
  });

  refreshBtn.addEventListener('click', () => {
    if (submitting) return;
    void loadSettingsData();
  });

  usageRefreshBtn.addEventListener('click', async () => {
    if (usageLoading) return;
    usageLoading = true;
    usageRefreshBtn.disabled = true;
    usageRefreshBtn.textContent = '刷新中…';
    const seq = ++usageSeq;
    try {
      const data = await apiRequest('/api/admin/settings');
      if (seq !== usageSeq || !root.isConnected) return;
      lastUsage = data && data.usage ? data.usage : null;
      renderUsage(lastUsage, loadedSettings || normalizeSettings(data && data.settings));
    } catch (err) {
      if (seq !== usageSeq || !root.isConnected) return;
      if (err instanceof ApiError && err.status === 401) return;
      usageContent.replaceChildren(makeStatePanel({
        kind: 'error',
        title: '无法加载用量',
        detail: (err && err.message) || '请稍后重试。',
        retry: () => { usageRefreshBtn.click(); },
      }));
    } finally {
      usageLoading = false;
      if (usageRefreshBtn.isConnected) {
        usageRefreshBtn.disabled = false;
        usageRefreshBtn.textContent = '刷新用量';
      }
    }
  });

  void loadSettingsData();
}

/* ------------------------------- 管理 · 操作日志 ------------------------------- */

const AUDIT_ACTION_LABELS = {
  'auth.login': '登录成功',
  'playback.live': '直播开始播放（客户端上报）',
  'playback.vod': '点播开始播放（客户端上报）',
  'playback.hpp': 'HPP 开始播放（客户端上报）',
  'playback.hghub': 'HGhub 开始播放（客户端上报）',
  'auth.setup': '初始化管理员',
  'auth.logout': '退出登录',
  'user.create': '创建用户',
  'user.disable': '禁用用户',
  'user.enable': '启用用户',
  'user.role': '调整角色',
  'user.reset_password': '重置密码',
  'source.create': '新增直播源',
  'source.update': '更新直播源',
  'source.refresh': '刷新直播源',
  'source.content': '更新源内容',
  'source.default': '切换默认源',
  'settings.update': '更新设置',
};

function formatAuditDetail(detail) {
  if (detail === null || detail === undefined) return '';
  if (typeof detail === 'string') {
    const trimmed = detail.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { return JSON.stringify(JSON.parse(trimmed), null, 2); } catch { return detail; }
    }
    return detail;
  }
  if (typeof detail === 'object') {
    try { return JSON.stringify(detail, null, 2); } catch { return String(detail); }
  }
  return String(detail);
}

// <audit-ui-pure>
function auditUnixSeconds(value) {
  if (!value) return '';
  const milliseconds = Date.parse(String(value));
  return Number.isFinite(milliseconds) ? String(Math.floor(milliseconds / 1000)) : '';
}

function buildAuditQuery(filters = {}) {
  const params = new URLSearchParams();
  params.set('limit', '50');
  const category = ['admin', 'user', 'playback'].includes(filters.category) ? filters.category : '';
  const query = String(filters.q || '').trim().slice(0, 120);
  const from = auditUnixSeconds(filters.from);
  const to = auditUnixSeconds(filters.to);
  const offset = Math.max(0, Math.floor(Number(filters.offset) || 0));
  if (category) params.set('category', category);
  if (query) params.set('q', query);
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  if (category || query || from || to || offset > 0) params.set('offset', String(offset));
  return '/api/admin/audit?' + params.toString();
}
// </audit-ui-pure>

function renderAuditTab(panel) {
  const root = fromTemplate('tpl-admin-audit');
  panel.append(root);
  const listEl = byId('audit-list', root);
  const refreshBtn = byId('audit-refresh-btn', root);
  const filterForm = byId('audit-filter-form', root);
  const categoryInput = byId('audit-category-filter', root);
  const queryInput = byId('audit-query', root);
  const fromInput = byId('audit-from', root);
  const toInput = byId('audit-to', root);
  const resetBtn = byId('audit-reset-btn', root);
  const prevBtn = byId('audit-prev-btn', root);
  const nextBtn = byId('audit-next-btn', root);
  const pageStatus = byId('audit-page-status', root);
  const pageSize = 50;
  let offset = 0;
  let seq = 0;

  function renderAuditTable(entries) {
    const rows = entries.filter((entry) => entry && typeof entry === 'object');
    if (!rows.length) {
      listEl.replaceChildren(makeStatePanel({
        kind: 'empty',
        title: '暂无操作记录',
        detail: '当前条件下没有操作记录。',
      }));
      return;
    }
    const tbody = h('tbody', {});
    for (const entry of rows) {
      const actor = entry.actorName || entry.actorId || '系统';
      const actorCell = h('td', { 'data-label': '用户' }, h('span', { class: 'cell-strong' }, String(actor)));
      if (entry.actorName && entry.actorId) actorCell.append(h('span', { class: 'cell-sub' }, String(entry.actorId)));

      const actionCode = String(entry.action || '未知动作');
      const actionCell = h('td', { 'data-label': '动作' }, h('code', { class: 'inline-code' }, actionCode));
      const actionLabel = AUDIT_ACTION_LABELS[actionCode];
      if (actionLabel) actionCell.append(h('span', { class: 'action-label' }, actionLabel));

      const targetParts = [entry.targetType, entry.targetId]
        .filter((value) => value !== null && value !== undefined && value !== '')
        .map((value) => String(value));
      const targetCell = h('td', { 'data-label': '对象' }, targetParts.length ? targetParts.join(' · ') : '—');

      const detailText = formatAuditDetail(entry.detail);
      let detailCell;
      if (!detailText) {
        detailCell = h('td', { 'data-label': '详情' }, '—');
      } else if (detailText.length <= 160) {
        detailCell = h('td', { 'data-label': '详情' }, h('span', { class: 'audit-detail-preview' }, detailText));
      } else {
        const pre = h('pre', {});
        pre.textContent = detailText;
        detailCell = h('td', { 'data-label': '详情' },
          h('p', { class: 'audit-detail-preview' }, detailText.slice(0, 140) + '…'),
          h('details', { class: 'audit-full' }, h('summary', {}, '查看完整详情'), pre));
      }

      tbody.append(h('tr', {},
        h('td', { 'data-label': '时间' }, formatDateTime(entry.createdAt)),
        actorCell,
        actionCell,
        targetCell,
        detailCell));
    }

    const table = h('table', { class: 'data-table audit-table' },
      h('thead', {}, h('tr', {},
        h('th', { scope: 'col' }, '时间'),
        h('th', { scope: 'col' }, '操作者'),
        h('th', { scope: 'col' }, '动作'),
        h('th', { scope: 'col' }, '对象'),
        h('th', { scope: 'col' }, '详情'))),
      tbody);
    listEl.replaceChildren(h('div', { class: 'table-scroll' }, table));
  }

  function updatePager(entries, hasMore) {
    const count = entries.length;
    const first = count ? offset + 1 : offset;
    const last = offset + count;
    pageStatus.textContent = count
      ? `第 ${first}–${last} 条${hasMore ? '，还有更多' : ''}`
      : (offset ? `第 ${Math.floor(offset / pageSize) + 1} 页，无记录` : '暂无记录');
    prevBtn.disabled = offset === 0;
    nextBtn.disabled = !hasMore;
  }

  async function loadAudit() {
    const my = ++seq;
    refreshBtn.disabled = true;
    for (const control of filterForm.elements) control.disabled = true;
    prevBtn.disabled = true;
    nextBtn.disabled = true;
    listEl.setAttribute('aria-busy', 'true');
    listEl.replaceChildren(makeStatePanel({ kind: 'loading', title: '正在加载操作日志…' }));
    try {
      const data = await apiRequest(buildAuditQuery({
        category: categoryInput.value,
        q: queryInput.value,
        from: fromInput.value,
        to: toInput.value,
        offset,
      }));
      if (my !== seq || !listEl.isConnected) return;
      const entries = Array.isArray(data && data.entries) ? data.entries : [];
      renderAuditTable(entries);
      updatePager(entries, data && data.hasMore === true);
    } catch (err) {
      if (my !== seq || !listEl.isConnected) return;
      if (err instanceof ApiError && err.status === 401) return;
      listEl.replaceChildren(makeStatePanel({
        kind: 'error',
        title: '无法加载操作日志',
        detail: (err && err.message) || '请稍后重试。',
        retry: () => { void loadAudit(); },
      }));
    } finally {
      if (my === seq) {
        listEl.removeAttribute('aria-busy');
        if (refreshBtn.isConnected) refreshBtn.disabled = false;
        for (const control of filterForm.elements) control.disabled = false;
        prevBtn.disabled = offset === 0;
      }
    }
  }

  filterForm.addEventListener('submit', (event) => {
    event.preventDefault();
    offset = 0;
    void loadAudit();
  });
  resetBtn.addEventListener('click', () => {
    categoryInput.value = '';
    queryInput.value = '';
    fromInput.value = '';
    toInput.value = '';
    offset = 0;
    void loadAudit();
  });
  prevBtn.addEventListener('click', () => {
    if (offset === 0) return;
    offset = Math.max(0, offset - pageSize);
    void loadAudit();
  });
  nextBtn.addEventListener('click', () => {
    if (nextBtn.disabled) return;
    offset += pageSize;
    void loadAudit();
  });
  refreshBtn.addEventListener('click', () => { void loadAudit(); });
  void loadAudit();
}

/* ------------------------------- 管理 · AI 与 TMDB ------------------------------- */

const INTEGRATIONS_API = '/api/admin/integrations';

const AI_PROVIDER_PRESETS = [
  {
    id: 'deepseek', label: 'DeepSeek', name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat',
    modelPlaceholder: 'deepseek-chat',
  },
  {
    id: 'openai', label: 'OpenAI', name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1', model: '',
    modelPlaceholder: '账号可用的模型 ID，例如 gpt-4o-mini',
  },
  {
    id: 'openrouter', label: 'OpenRouter', name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1', model: '',
    modelPlaceholder: '例如 openai/gpt-4o-mini',
  },
];

/*
 * 集成配置页的纯逻辑（无 DOM 依赖，测试可直接求值）：
 *   - 只构造“要提交的字段”，绝不把空输入变成 clear 标志；
 *   - 状态文案只读取布尔值与枚举，永远不接触密钥。
 */
// <integrations-ui-pure>
function integrationTrim(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function adminTabPath(tab) {
  const tabs = ['users', 'sources', 'radio', 'health', 'settings', 'audit', 'integrations', 'hghub'];
  if (tabs.indexOf(tab) < 0 || tab === 'users') return '/admin';
  return '/admin?tab=' + tab;
}

function adminInitialTab(search) {
  const tabs = ['users', 'sources', 'radio', 'health', 'settings', 'audit', 'integrations', 'hghub'];
  try {
    const tab = new URLSearchParams(typeof search === 'string' ? search : '').get('tab');
    return tab && tabs.indexOf(tab) >= 0 ? tab : 'users';
  } catch {
    return 'users';
  }
}

function buildTmdbUpdatePayload(input) {
  const source = input && typeof input === 'object' ? input : {};
  const payload = {};
  const token = integrationTrim(source.readAccessToken);
  const apiKey = integrationTrim(source.apiKey);
  if (token) payload.readAccessToken = token;
  if (apiKey) payload.apiKey = apiKey;
  return Object.keys(payload).length > 0 ? payload : null;
}

function buildTmdbClearPayload(field) {
  if (field === 'readAccessToken') return { clearReadAccessToken: true };
  if (field === 'apiKey') return { clearApiKey: true };
  return null;
}

function buildAiProviderCreatePayload(input) {
  const source = input && typeof input === 'object' ? input : {};
  const payload = {
    name: integrationTrim(source.name),
    baseUrl: integrationTrim(source.baseUrl),
    model: integrationTrim(source.model),
  };
  const apiKey = integrationTrim(source.apiKey);
  if (apiKey) payload.apiKey = apiKey;
  return payload;
}

function buildAiProviderUpdatePayload(input) {
  // 留空 apiKey 时绝不附带 apiKey / clearApiKey：编辑留空 = 保持后端已保存的值。
  return buildAiProviderCreatePayload(input);
}

function buildAiProviderClearKeyPayload() {
  return { clearApiKey: true };
}

function buildAiProviderActivePayload(active) {
  return { active: active === true };
}

function describeTmdbStatus(tmdb, configSecretReady) {
  const info = tmdb && typeof tmdb === 'object' ? tmdb : {};
  if (info.decryptError === true) {
    return {
      label: '解密失败',
      tone: 'is-off',
      detail: '管理员已保存的 TMDB 凭据无法解密。请检查 CONFIG_SECRET 是否与保存时一致（至少 24 个字符）；修复前不会回退到环境变量旧配置。',
    };
  }
  if (info.configured === true && info.source === 'admin') {
    return {
      label: '已由管理员配置',
      tone: 'is-on',
      detail: '运行时优先使用管理员保存的 TMDB 凭据。',
    };
  }
  if (info.configured === true && info.source === 'env') {
    return {
      label: '正在使用环境变量旧配置',
      tone: 'is-admin',
      detail: '尚未在管理后台保存 TMDB 凭据。保存任意一项后，管理员配置会优先于环境变量。',
    };
  }
  if (info.source === 'admin') {
    return {
      label: '管理员配置不可用',
      tone: 'is-off',
      detail: '管理员已保存 TMDB 字段，但当前不可用；请重新保存或用下方按钮清除。',
    };
  }
  if (configSecretReady !== true) {
    return {
      label: '未配置 · 需 CONFIG_SECRET',
      tone: 'badge-muted',
      detail: '请先按页面提示设置 CONFIG_SECRET，再保存 TMDB 凭据。',
    };
  }
  return {
    label: '未配置',
    tone: 'badge-muted',
    detail: '在下方粘贴 v4 Read Access Token 或 v3 API Key 并保存。',
  };
}

function describeAiStatus(ai, configSecretReady) {
  const info = ai && typeof ai === 'object' ? ai : {};
  if (info.configured === true && info.source === 'admin') {
    return {
      label: '已配置',
      tone: 'is-on',
      detail: '正在使用管理后台启用的 AI 供应商。',
    };
  }
  if (info.configured === true && info.source === 'env') {
    return {
      label: '使用环境变量旧配置',
      tone: 'is-admin',
      detail: '当前没有启用的管理供应商，正在回退旧环境变量配置。建议在下方添加供应商并设为当前。',
    };
  }
  if (info.activeProviderId) {
    return {
      label: info.decryptError === true ? '当前供应商无法解密' : '当前供应商不可用',
      tone: 'is-off',
      detail: info.decryptError === true
        ? '当前启用供应商的 API Key 无法解密。请检查 CONFIG_SECRET，或编辑该供应商重新保存 API Key；修复前不会回退旧环境变量配置。'
        : '当前启用的供应商不存在或字段无效。请重新“设为当前”或编辑修正；未自动回退到环境变量。',
    };
  }
  if (configSecretReady !== true) {
    return {
      label: '未配置 · 需 CONFIG_SECRET',
      tone: 'badge-muted',
      detail: '请先设置 CONFIG_SECRET，再添加 AI 供应商并保存 API Key。',
    };
  }
  return {
    label: '未配置',
    tone: 'badge-muted',
    detail: '在下方添加一个 OpenAI Chat Completions 兼容供应商；第一个添加的供应商会自动设为当前。',
  };
}

function integrationWarningMessages(warnings) {
  const list = Array.isArray(warnings) ? warnings : [];
  const messages = {
    config_secret_missing: 'CONFIG_SECRET 未设置或不足 24 个字符：保存管理员凭据会返回 503（config_secret_missing）。',
    tmdb_admin_decrypt_failed: '管理员保存的 TMDB 凭据无法解密：请检查 CONFIG_SECRET 是否与保存时一致。修复前不会使用环境变量旧配置。',
    ai_providers_unavailable: 'AI 供应商列表暂时不可用：请确认数据库可用且已执行最新迁移。',
    ai_active_provider_missing: '当前启用的 AI 供应商已不存在：请重新添加并设为当前，或编辑现有供应商。',
    ai_active_provider_invalid: '当前启用的 AI 供应商配置无效：请编辑 Base URL 与 Model 后重新设为当前。',
    ai_active_decrypt_failed: '当前 AI 供应商的 API Key 无法解密：请检查 CONFIG_SECRET，或编辑该供应商重新保存 API Key。',
  };
  const out = [];
  for (const code of list) {
    if (typeof code !== 'string' || !code) continue;
    if (out.some((item) => item.code === code)) continue;
    out.push({ code, message: messages[code] || ('服务端提示：' + code) });
  }
  return out;
}
// </integrations-ui-pure>

function renderIntegrationsTab(panel, options = {}) {
  const root = fromTemplate('tpl-admin-integrations');
  panel.append(root);

  const switchTab = typeof options.selectTab === 'function' ? options.selectTab : null;

  const refreshBtn = byId('integrations-refresh-btn', root);
  const feedback = byId('integrations-feedback', root);
  const loadingEl = byId('integrations-loading', root);
  const contentEl = byId('integrations-content', root);
  const secretBox = byId('integrations-secret-box', root);
  const warningsEl = byId('integrations-warnings', root);
  const guideAiBadge = byId('guide-ai-status', root);
  const guideTmdbBadge = byId('guide-tmdb-status', root);
  const guideSourcesBtn = byId('guide-goto-sources', root);
  const guideHealthBtn = byId('guide-goto-health', root);

  const tmdbBadge = byId('tmdb-status-badge', root);
  const tmdbDetail = byId('tmdb-status-detail', root);
  const tmdbSummary = byId('tmdb-saved-summary', root);
  const tmdbForm = byId('tmdb-form', root);
  const tmdbTokenInput = byId('tmdb-read-token', root);
  const tmdbKeyInput = byId('tmdb-api-key', root);
  const tmdbTokenHint = byId('tmdb-read-token-hint', root);
  const tmdbKeyHint = byId('tmdb-api-key-hint', root);
  const tmdbError = byId('tmdb-error', root);
  const tmdbSaveBtn = byId('tmdb-save-btn', root);
  const tmdbClearTokenBtn = byId('tmdb-clear-token-btn', root);
  const tmdbClearKeyBtn = byId('tmdb-clear-key-btn', root);

  const aiBadge = byId('ai-status-badge', root);
  const aiDetail = byId('ai-status-detail', root);
  const aiList = byId('ai-provider-list', root);
  const aiForm = byId('ai-provider-form', root);
  const aiFormTitle = byId('ai-form-title', root);
  const aiIdInput = byId('ai-provider-id', root);
  const aiNameInput = byId('ai-provider-name', root);
  const aiBaseUrlInput = byId('ai-provider-base-url', root);
  const aiModelInput = byId('ai-provider-model', root);
  const aiApiKeyInput = byId('ai-provider-api-key', root);
  const aiApiKeyHint = byId('ai-provider-api-key-hint', root);
  const aiError = byId('ai-provider-error', root);
  const aiSubmitBtn = byId('ai-provider-submit', root);
  const aiCancelEditBtn = byId('ai-provider-cancel-edit', root);
  const aiSubmitHint = byId('ai-provider-submit-hint', root);

  let status = null;
  let loadingSeq = 0;
  let loading = false;
  let busy = false;
  let editingId = null;

  function secretReady() {
    return Boolean(status && status.configSecretReady === true);
  }

  function tmdbInfo() {
    return status && status.tmdb && typeof status.tmdb === 'object' ? status.tmdb : {};
  }

  function aiInfo() {
    return status && status.ai && typeof status.ai === 'object' ? status.ai : {};
  }

  function providerList() {
    const list = aiInfo().providers;
    return Array.isArray(list)
      ? list.filter((item) => item && typeof item.id === 'string' && item.id !== '')
      : [];
  }

  function providerPath(id) {
    return INTEGRATIONS_API + '/ai/providers/' + encodeURIComponent(id);
  }

  function setStatusBadge(el, label, tone) {
    if (!el) return;
    el.textContent = label;
    el.className = 'badge ' + (tone || 'badge-muted');
  }

  function renderWarnings() {
    const items = integrationWarningMessages(status && status.warnings);
    if (!items.length) {
      warningsEl.hidden = true;
      warningsEl.replaceChildren();
      return;
    }
    const nodes = [h('p', { class: 'integration-warnings-title' }, '服务端提示')];
    for (const item of items) {
      nodes.push(h('p', { class: 'warning-box', role: 'note', 'data-warning-code': item.code }, item.message));
    }
    warningsEl.replaceChildren(...nodes);
    warningsEl.hidden = false;
  }

  function renderTmdbSummary() {
    const tmdb = tmdbInfo();
    const flag = (label, on, onTone) => h('span', {
      class: 'badge ' + (on ? (onTone || 'is-on') : 'badge-muted'),
    }, label);
    tmdbSummary.replaceChildren(
      h('span', { class: 'field-label' }, '管理员已保存：'),
      flag('v4 token ' + (tmdb.adminReadToken === true ? '已保存' : '未保存'), tmdb.adminReadToken === true),
      flag('v3 key ' + (tmdb.adminApiKey === true ? '已保存' : '未保存'), tmdb.adminApiKey === true),
      h('span', { class: 'field-label' }, '环境变量：'),
      flag('TMDB_READ_ACCESS_TOKEN ' + (tmdb.envReadToken === true ? '存在' : '无'), tmdb.envReadToken === true, 'is-admin'),
      flag('TMDB_API_KEY ' + (tmdb.envApiKey === true ? '存在' : '无'), tmdb.envApiKey === true, 'is-admin'),
    );
  }

  function renderTmdbStatus() {
    const tmdb = tmdbInfo();
    const desc = describeTmdbStatus(tmdb, secretReady());
    setStatusBadge(tmdbBadge, desc.label, desc.tone);
    setStatusBadge(guideTmdbBadge, desc.label, desc.tone);
    tmdbDetail.textContent = desc.detail;

    const hasToken = tmdb.adminReadToken === true;
    const hasKey = tmdb.adminApiKey === true;
    tmdbTokenInput.placeholder = hasToken ? '已保存，留空保持不变' : '粘贴 v4 Read Access Token';
    tmdbTokenHint.textContent = hasToken
      ? '已保存，留空保持不变；填写新值将替换已保存的 token。'
      : '尚未保存管理员的 v4 token；留空表示不改动。';
    tmdbKeyInput.placeholder = hasKey ? '已保存，留空保持不变' : '粘贴 v3 API Key';
    tmdbKeyHint.textContent = hasKey
      ? '已保存，留空保持不变；填写新值将替换已保存的 key。'
      : '尚未保存管理员的 v3 key；留空表示不改动。';
    tmdbClearTokenBtn.hidden = !hasToken;
    tmdbClearKeyBtn.hidden = !hasKey;
    renderTmdbSummary();
  }

  function renderAiStatus() {
    const desc = describeAiStatus(aiInfo(), secretReady());
    setStatusBadge(aiBadge, desc.label, desc.tone);
    setStatusBadge(guideAiBadge, desc.label, desc.tone);
    aiDetail.textContent = desc.detail;
  }

  function renderProviderCard(provider) {
    const active = provider.active === true;
    const hasKey = provider.hasApiKey === true;
    const name = String(provider.name || '未命名供应商');
    const actions = h('div', { class: 'cell-actions' });

    if (active) {
      actions.append(h('button', {
        type: 'button', class: 'btn btn-ghost btn-xs',
        'data-ai-action': 'deactivate', 'data-ai-id': provider.id,
        'aria-label': '取消当前：' + name,
      }, '取消当前'));
    } else {
      actions.append(h('button', {
        type: 'button', class: 'btn btn-soft btn-xs',
        'data-ai-action': 'activate', 'data-ai-id': provider.id,
        'aria-label': '设为当前：' + name,
      }, '设为当前'));
    }
    actions.append(h('button', {
      type: 'button', class: 'btn btn-ghost btn-xs',
      'data-ai-action': 'edit', 'data-ai-id': provider.id,
      'aria-label': '编辑：' + name,
    }, '编辑'));
    if (hasKey) {
      actions.append(h('button', {
        type: 'button', class: 'btn btn-ghost btn-xs',
        'data-ai-action': 'clear-key', 'data-ai-id': provider.id,
        'aria-label': '清除 API Key：' + name,
      }, '清除 API Key'));
    }
    actions.append(h('button', {
      type: 'button', class: 'btn btn-danger-ghost btn-xs',
      'data-ai-action': 'delete', 'data-ai-id': provider.id,
      'aria-label': '删除：' + name,
    }, '删除'));

    return h('article', {
      class: 'integration-provider' + (active ? ' is-active' : ''),
      'data-ai-provider-id': provider.id,
    },
      h('div', { class: 'integration-provider-head' },
        h('div', { class: 'integration-provider-title' },
          h('strong', { class: 'cell-strong' }, name),
          active
            ? h('span', { class: 'badge is-default' }, '当前')
            : h('span', { class: 'badge badge-muted' }, '未启用'),
          h('span', { class: 'badge ' + (hasKey ? 'is-on' : 'badge-muted') },
            hasKey ? 'API Key 已保存' : '未保存 API Key'),
        ),
        actions,
      ),
      h('dl', { class: 'integration-provider-meta' },
        h('div', {}, h('dt', {}, 'Base URL'), h('dd', {}, String(provider.baseUrl || '—'))),
        h('div', {}, h('dt', {}, 'Chat URL'), h('dd', {}, String(provider.chatUrl || '—'))),
        h('div', {}, h('dt', {}, 'Model'), h('dd', {}, String(provider.model || '—'))),
      ),
    );
  }

  function renderProviderList() {
    const ai = aiInfo();
    const providers = providerList();
    const nodes = [];

    if (!providers.length) {
      nodes.push(h('p', { class: 'field-hint integration-empty' },
        '还没有 AI 供应商。使用下方表单添加；第一个添加的供应商会自动设为当前。'));
      if (ai.activeProviderId) {
        nodes.push(h('p', { class: 'warning-box integration-inline-notice', role: 'note' },
          '当前记录的启用供应商已不存在，请添加供应商并设为当前。'));
      } else if (ai.envConfigured === true) {
        nodes.push(h('p', { class: 'warning-box integration-inline-notice', role: 'note' },
          '当前没有启用的管理供应商，正在使用旧环境变量配置；添加供应商并“设为当前”即可切换到管理配置。'));
      } else {
        nodes.push(h('p', { class: 'warning-box integration-inline-notice', role: 'note' },
          '当前暂无可用 AI：请添加供应商并设为当前。'));
      }
      aiList.replaceChildren(...nodes);
      return;
    }

    if (!ai.activeProviderId) {
      nodes.push(h('p', { class: 'warning-box integration-inline-notice', role: 'note' },
        '当前没有启用的供应商：请在下方列表中点击“设为当前”启用一个。' +
        (ai.envConfigured === true
          ? '（在此之前会回退使用旧环境变量配置。）'
          : '（当前没有旧环境变量配置，AI 暂不可用。）')));
    } else if (!providers.some((item) => item.id === ai.activeProviderId)) {
      nodes.push(h('p', { class: 'warning-box integration-inline-notice', role: 'note' },
        '当前记录的启用供应商已不存在，请重新添加并“设为当前”。'));
    }
    if (ai.decryptError === true) {
      nodes.push(h('p', { class: 'warning-box integration-inline-notice', role: 'note' },
        '当前启用的供应商 API Key 无法解密：请检查 CONFIG_SECRET，或编辑该供应商重新保存 API Key。'));
    }
    for (const provider of providers) nodes.push(renderProviderCard(provider));
    aiList.replaceChildren(...nodes);
  }

  function applyControlState() {
    const tmdb = tmdbInfo();
    const locked = busy || loading || !secretReady();
    tmdbSaveBtn.disabled = locked;
    tmdbClearTokenBtn.disabled = locked || tmdb.adminReadToken !== true;
    tmdbClearKeyBtn.disabled = locked || tmdb.adminApiKey !== true;
    aiSubmitBtn.disabled = locked;
    aiCancelEditBtn.disabled = busy || loading;
    for (const btn of root.querySelectorAll('[data-ai-preset]')) btn.disabled = busy || loading;
    for (const btn of aiList.querySelectorAll('[data-ai-action]')) {
      const action = btn.getAttribute('data-ai-action');
      const provider = providerList().find((item) => item.id === btn.getAttribute('data-ai-id'));
      let disabled = locked || !provider;
      if (action === 'clear-key') disabled = locked || !provider || provider.hasApiKey !== true;
      btn.disabled = disabled;
    }
    if (refreshBtn.isConnected) refreshBtn.disabled = busy || loading;
  }

  function renderAll() {
    secretBox.hidden = secretReady();
    renderWarnings();
    renderTmdbStatus();
    renderAiStatus();
    renderProviderList();
    applyControlState();
  }

  function resetAiForm() {
    editingId = null;
    aiForm.reset();
    aiIdInput.value = '';
    aiApiKeyInput.value = '';
    aiFormTitle.textContent = '添加供应商';
    aiSubmitBtn.textContent = '添加供应商';
    aiCancelEditBtn.hidden = true;
    aiModelInput.placeholder = 'deepseek-chat';
    aiApiKeyInput.placeholder = '可留空（无鉴权供应商）';
    aiApiKeyHint.textContent = '添加时留空表示该供应商不需要 API Key；编辑时留空表示保持已保存的 Key 不变。';
    aiSubmitHint.textContent = '第一个添加的供应商会自动设为当前。';
    setFormError(aiError, '');
    clearInvalid([aiNameInput, aiBaseUrlInput, aiModelInput, aiApiKeyInput]);
    applyControlState();
  }

  function startEdit(provider) {
    const name = String(provider.name || '未命名供应商');
    const hasKey = provider.hasApiKey === true;
    editingId = provider.id;
    aiIdInput.value = provider.id;
    aiNameInput.value = String(provider.name || '');
    aiBaseUrlInput.value = String(provider.baseUrl || '');
    aiModelInput.value = String(provider.model || '');
    aiApiKeyInput.value = '';
    aiModelInput.placeholder = '例如 deepseek-chat';
    aiFormTitle.textContent = '编辑供应商：' + name;
    aiSubmitBtn.textContent = '保存修改';
    aiCancelEditBtn.hidden = false;
    aiApiKeyInput.placeholder = hasKey ? '已保存，留空保持不变' : '未保存 API Key（可留空）';
    aiApiKeyHint.textContent = hasKey
      ? '已保存 API Key：留空保持不变；填写新值会替换它。如需移除 Key，请使用该供应商上的“清除 API Key”。'
      : '该供应商尚未保存 API Key；留空表示不使用 Key，填写后保存即可设置。';
    aiSubmitHint.textContent = '编辑时留空 API Key 表示保持已保存的 Key 不变；不会清除。';
    setFormError(aiError, '');
    clearInvalid([aiNameInput, aiBaseUrlInput, aiModelInput, aiApiKeyInput]);
    applyControlState();
    try { aiNameInput.focus(); } catch { /* ignore */ }
  }

  async function loadStatus(quiet) {
    const seq = ++loadingSeq;
    loading = true;
    applyControlState();
    if (!quiet) {
      loadingEl.hidden = false;
      contentEl.hidden = true;
      loadingEl.replaceChildren(makeStatePanel({ kind: 'loading', title: '正在加载集成配置…' }));
    }
    try {
      const data = await apiRequest(INTEGRATIONS_API);
      if (seq !== loadingSeq || !root.isConnected) return false;
      status = data && typeof data === 'object' ? data : {};
      loadingEl.hidden = true;
      contentEl.hidden = false;
      renderAll();
      return true;
    } catch (err) {
      if (seq !== loadingSeq || !root.isConnected) return false;
      if (err instanceof ApiError && err.status === 401) return false;
      const message = (err && err.message) || '请稍后重试。';
      if (quiet) {
        setFeedback(feedback, '刷新状态失败：' + message, 'error');
      } else {
        contentEl.hidden = true;
        loadingEl.hidden = false;
        loadingEl.replaceChildren(makeStatePanel({
          kind: 'error',
          title: '无法加载集成配置',
          detail: message,
          retry: () => { void loadStatus(false); },
        }));
      }
      return false;
    } finally {
      if (seq === loadingSeq) {
        loading = false;
        if (root.isConnected) applyControlState();
      }
    }
  }

  async function runWrite(action, successMessage) {
    if (busy || loading) return false;
    if (!secretReady()) {
      setFeedback(feedback, 'CONFIG_SECRET 未就绪：保存或清除会返回 503。请先按上方提示设置 CONFIG_SECRET，再刷新本页。', 'error');
      return false;
    }
    busy = true;
    applyControlState();
    let ok = false;
    try {
      await action();
      ok = true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return false;
      setFeedback(feedback, (err && err.message) || '操作失败，请稍后重试。', 'error');
      return false;
    } finally {
      busy = false;
      if (root.isConnected) applyControlState();
    }
    if (!ok || !root.isConnected) return false;
    setFeedback(feedback, successMessage, 'success');
    await loadStatus(true);
    return true;
  }

  function clearTmdbInputs() {
    tmdbTokenInput.value = '';
    tmdbKeyInput.value = '';
  }

  /* ----------------------------- TMDB 表单 ----------------------------- */

  tmdbForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || loading) return;
    setFormError(tmdbError, '');
    clearInvalid([tmdbTokenInput, tmdbKeyInput]);
    const payload = buildTmdbUpdatePayload({
      readAccessToken: tmdbTokenInput.value,
      apiKey: tmdbKeyInput.value,
    });
    if (!payload) {
      setFormError(tmdbError, '请至少填写一项要保存的凭据；要清除已保存的值，请使用下方“清除”按钮。');
      tmdbTokenInput.focus();
      return;
    }
    if (!secretReady()) {
      setFormError(tmdbError, 'CONFIG_SECRET 未就绪，保存会返回 503。请先按上方提示设置 CONFIG_SECRET，然后刷新本页。');
      return;
    }
    const ok = await runWrite(
      () => apiRequest(INTEGRATIONS_API + '/tmdb', { method: 'PATCH', body: payload }),
      'TMDB 凭据已保存并生效。',
    );
    if (ok) {
      clearTmdbInputs();
      setFormError(tmdbError, '');
    }
  });

  tmdbClearTokenBtn.addEventListener('click', async () => {
    if (busy || loading) return;
    if (tmdbInfo().adminReadToken !== true) return;
    if (!window.confirm('确认清除管理员保存的 v4 Read Access Token？清除后若没有其他管理员 TMDB 凭据，会回退到环境变量旧配置（如存在）。')) return;
    const payload = buildTmdbClearPayload('readAccessToken');
    if (!payload) return;
    const ok = await runWrite(
      () => apiRequest(INTEGRATIONS_API + '/tmdb', { method: 'PATCH', body: payload }),
      '已清除管理员保存的 v4 Read Access Token。',
    );
    if (ok) clearTmdbInputs();
  });

  tmdbClearKeyBtn.addEventListener('click', async () => {
    if (busy || loading) return;
    if (tmdbInfo().adminApiKey !== true) return;
    if (!window.confirm('确认清除管理员保存的 v3 API Key？清除后若没有其他管理员 TMDB 凭据，会回退到环境变量旧配置（如存在）。')) return;
    const payload = buildTmdbClearPayload('apiKey');
    if (!payload) return;
    const ok = await runWrite(
      () => apiRequest(INTEGRATIONS_API + '/tmdb', { method: 'PATCH', body: payload }),
      '已清除管理员保存的 v3 API Key。',
    );
    if (ok) clearTmdbInputs();
  });

  /* ----------------------------- AI 供应商 ----------------------------- */

  aiForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || loading) return;
    setFormError(aiError, '');
    clearInvalid([aiNameInput, aiBaseUrlInput, aiModelInput, aiApiKeyInput]);
    const formValues = {
      name: aiNameInput.value,
      baseUrl: aiBaseUrlInput.value,
      model: aiModelInput.value,
      apiKey: aiApiKeyInput.value,
    };
    if (!integrationTrim(formValues.name)) {
      markInvalid(aiNameInput);
      setFormError(aiError, '请填写供应商名称。');
      aiNameInput.focus();
      return;
    }
    if (!integrationTrim(formValues.baseUrl)) {
      markInvalid(aiBaseUrlInput);
      setFormError(aiError, '请填写 Base URL（http/https 地址）。');
      aiBaseUrlInput.focus();
      return;
    }
    if (!integrationTrim(formValues.model)) {
      markInvalid(aiModelInput);
      setFormError(aiError, '请填写模型名称。');
      aiModelInput.focus();
      return;
    }
    if (!secretReady()) {
      setFormError(aiError, 'CONFIG_SECRET 未就绪，保存会返回 503。请先按上方提示设置 CONFIG_SECRET，然后刷新本页。');
      return;
    }

    if (editingId) {
      const payload = buildAiProviderUpdatePayload(formValues);
      const targetId = editingId;
      const ok = await runWrite(
        () => apiRequest(providerPath(targetId), { method: 'PATCH', body: payload }),
        '供应商已更新。',
      );
      if (ok) {
        resetAiForm();
      }
      return;
    }

    const payload = buildAiProviderCreatePayload(formValues);
    const ok = await runWrite(
      () => apiRequest(INTEGRATIONS_API + '/ai/providers', { method: 'POST', body: payload }),
      '供应商已添加。若此前没有启用的供应商，它会自动成为当前。',
    );
    if (ok) {
      resetAiForm();
    }
  });

  aiCancelEditBtn.addEventListener('click', () => {
    if (busy || loading) return;
    resetAiForm();
  });

  for (const btn of root.querySelectorAll('[data-ai-preset]')) {
    btn.addEventListener('click', () => {
      if (busy || loading) return;
      const preset = AI_PROVIDER_PRESETS.find((item) => item.id === btn.getAttribute('data-ai-preset'));
      if (!preset) return;
      if (!aiNameInput.value.trim()) aiNameInput.value = preset.name;
      aiBaseUrlInput.value = preset.baseUrl;
      aiModelInput.placeholder = preset.modelPlaceholder;
      if (preset.model) aiModelInput.value = preset.model;
      clearInvalid([aiNameInput, aiBaseUrlInput, aiModelInput]);
      if (!aiModelInput.value.trim()) {
        aiSubmitHint.textContent = '已填入 ' + preset.label + ' 的 Base URL；请补全可用的模型 ID 后再保存。';
        try { aiModelInput.focus(); } catch { /* ignore */ }
      } else {
        aiSubmitHint.textContent = '已填入 ' + preset.label + ' 的地址与模型；填写 API Key 后即可保存。';
        try { aiApiKeyInput.focus(); } catch { /* ignore */ }
      }
    });
  }

  aiList.addEventListener('click', async (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-ai-action]') : null;
    if (!target || busy || loading) return;
    const action = target.getAttribute('data-ai-action') || '';
    const provider = providerList().find((item) => item.id === target.getAttribute('data-ai-id'));
    if (!provider) return;
    const name = String(provider.name || '未命名供应商');

    if (action === 'edit') {
      startEdit(provider);
      return;
    }
    if (action === 'activate') {
      await runWrite(
        () => apiRequest(providerPath(provider.id), {
          method: 'PATCH', body: buildAiProviderActivePayload(true),
        }),
        '已将“' + name + '”设为当前供应商。',
      );
      return;
    }
    if (action === 'deactivate') {
      await runWrite(
        () => apiRequest(providerPath(provider.id), {
          method: 'PATCH', body: buildAiProviderActivePayload(false),
        }),
        '已取消当前供应商，未自动启用下一个；需要时请重新“设为当前”。',
      );
      return;
    }
    if (action === 'clear-key') {
      if (!window.confirm('确认清除供应商“' + name + '”已保存的 API Key？清除后该供应商将不再使用鉴权。')) return;
      const ok = await runWrite(
        () => apiRequest(providerPath(provider.id), {
          method: 'PATCH', body: buildAiProviderClearKeyPayload(),
        }),
        '已清除“' + name + '”保存的 API Key。',
      );
      if (ok && editingId === provider.id) {
        const fresh = providerList().find((item) => item.id === provider.id);
        if (fresh) startEdit(fresh);
      }
      return;
    }
    if (action === 'delete') {
      const wasActive = provider.active === true;
      const warning = wasActive
        ? '这是当前启用的供应商：删除后不会自动启用下一个；如存在旧环境变量配置会回退使用，否则 AI 暂不可用。'
        : '';
      if (!window.confirm('确认删除供应商“' + name + '”？' + warning)) return;
      const ok = await runWrite(
        () => apiRequest(providerPath(provider.id), { method: 'DELETE' }),
        wasActive
          ? '已删除当前供应商，未自动启用下一个。请重新“设为当前”一个供应商，或检查是否回退到旧环境变量配置。'
          : '已删除供应商“' + name + '”。',
      );
      if (ok && editingId === provider.id) resetAiForm();
      return;
    }
  });

  /* ----------------------------- 指引跳转/刷新 ----------------------------- */

  if (guideSourcesBtn) {
    guideSourcesBtn.addEventListener('click', () => {
      if (switchTab) switchTab('sources');
    });
  }
  if (guideHealthBtn) {
    guideHealthBtn.addEventListener('click', () => {
      if (switchTab) switchTab('health');
    });
  }

  refreshBtn.addEventListener('click', () => {
    if (busy || loading) return;
    setFeedback(feedback, '', 'info');
    void loadStatus(true);
  });

  secretBox.hidden = true;
  resetAiForm();
  void loadStatus(false);
}

/* ------------------------------- 启动 ------------------------------- */

document.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
      event.shiftKey || event.altKey) return;
  const link = event.target instanceof Element ? event.target.closest('a[data-link]') : null;
  if (!link) return;
  const href = link.getAttribute('href');
  if (!href || !href.startsWith('/') || href.startsWith('//')) return;
  event.preventDefault();
  navigate(href);
});

window.addEventListener('popstate', (event) => {
  if (stepHistory && stepHistory.handlePopState(event)) return;
  if (renderedRoute === '/music' || renderedRoute === '/radio') {
    rememberRouteList(normalizePath(location.pathname));
  }
  if (setupRequired !== null) renderRoute({fromHistory: true});
});
window.addEventListener('pagehide', () => {
  liveCatalogCache.flush();
  if (!audioSession || typeof audioSession.stop !== 'function') return;
  void Promise.resolve(audioSession.stop({keepalive: true})).catch(() => {});
});

void boot();
