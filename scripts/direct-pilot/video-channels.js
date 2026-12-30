// Isolated 0.17.1 direct-pilot video adapter. Production entry points never import it.
import {
  findResumeEpisode,
  makeWork,
  normalizeEpisodeInfo,
  vodSourceRef,
} from '../../public/assets/vod-library.js';

const PROVIDER_ID = 'pilot';
const PROVIDER_REVISION = 'r1';
const SCOPE = 'general';
const LIVE_DIRECTORY = Object.freeze({ id: 'pilot-live', kind: 'live', name: '直播合成目录' });
const MACCMS_SOURCE = Object.freeze({ sourceId: 'pv', source: '普通 MacCMS 合成片源' });
const MACCMS_ROW = Object.freeze({
  vod_id: 1,
  vod_name: 'MacCMS 点播试点',
  type_name: '国产剧',
  vod_year: '2026',
  vod_remarks: '更新至 2 集',
  vod_play_from: 'pilot',
  vod_play_url: '第 1 集$/vod-1.m3u8#第 2 集$/vod-2.m3u8',
});
const PRIVATE_ID = /(private|secret|adult|restricted|privacy|私密|隐私)/i;
const CHANNEL_NAMES = Object.freeze(['live', 'vod', 'music', 'radio']);

function normalizeEnabledChannels(value) {
  if (value === undefined) return { set: new Set(), list: [] };
  if (!Array.isArray(value)) throw videoError('invalid_options', 'enabledChannels 必须是数组');
  const set = new Set();
  const list = [];
  for (const channel of value) {
    if (typeof channel !== 'string' || !CHANNEL_NAMES.includes(channel)) {
      throw videoError('invalid_options', 'enabledChannels 包含未知频道');
    }
    if (!set.has(channel)) list.push(channel);
    set.add(channel);
  }
  return { set, list };
}

function videoError(code, message) {
  const error = new Error(message);
  error.name = 'PilotVideoError';
  error.code = code;
  return error;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value, max = 120) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cloneItem(item) {
  if (!item) return null;
  return {
    ...item,
    directory: item.directory ? { ...item.directory } : null,
    episode: item.episode ? { ...item.episode } : null,
    capabilities: { ...item.capabilities },
  };
}

function hasPrivateMark(value) {
  if (typeof value === 'string') return PRIVATE_ID.test(value);
  if (!isObject(value)) return false;
  if (value.private === true || value.isPrivate === true || value.privateSpace === true ||
      value.visibility === 'private' || value.scope === 'private') return true;
  return ['adult', 'mixed', 'private', 'restricted'].includes(
    cleanText(value.rating ?? value.ratingGroup ?? value.visibility, 32).toLowerCase(),
  );
}

function parseMacCmsEpisodes(raw, allowedIds) {
  for (const group of String(raw ?? '').split('$$$')) {
    const episodes = [];
    for (const entry of group.split('#').slice(0, 1000)) {
      const split = entry.startsWith('/') ? -1 : entry.indexOf('$');
      const label = cleanText(split < 0 ? '正片' : entry.slice(0, split), 36) || '正片';
      const path = (split < 0 ? entry : entry.slice(split + 1)).trim();
      const match = /^\/([a-z0-9-]+)\.m3u8$/i.exec(path);
      const itemId = match?.[1] || '';
      if (!allowedIds.has(itemId) || episodes.some(episode => episode.itemId === itemId)) continue;
      episodes.push({
        ...normalizeEpisodeInfo({
          index: episodes.length,
          episodeNumber: episodes.length + 1,
          episodeId: itemId,
          label,
        }),
        itemId,
        label,
      });
    }
    if (episodes.length) return episodes;
  }
  return [];
}

function buildCatalog() {
  const episodes = parseMacCmsEpisodes(MACCMS_ROW.vod_play_url, new Set(['vod-1', 'vod-2']));
  if (episodes.length !== 2) {
    throw videoError('invalid_catalog', 'MacCMS 视频试点目录无效');
  }
  const sourceRef = vodSourceRef({
    sourceId: MACCMS_SOURCE.sourceId,
    source: MACCMS_SOURCE.source,
    playId: 'pv-1',
  });
  const work = makeWork({
    id: 'pv-1',
    sourceId: MACCMS_SOURCE.sourceId,
    source: MACCMS_SOURCE.source,
    name: MACCMS_ROW.vod_name,
    type: MACCMS_ROW.type_name,
    year: MACCMS_ROW.vod_year,
    note: MACCMS_ROW.vod_remarks,
    episodeCount: episodes.length,
  }, sourceRef);
  const directory = Object.freeze({
    id: work.workId,
    kind: 'maccms',
    sourceId: MACCMS_SOURCE.sourceId,
    name: work.name,
    type: work.type,
    year: work.year,
    note: work.note,
    episodeCount: episodes.length,
  });
  const items = [
    {
      id: 'live-1',
      type: 'live',
      kind: 'live',
      title: '试点直播 1',
      sourceId: 'live',
      source: LIVE_DIRECTORY.name,
      sourceItemId: 'live-1',
      group: '综合',
      lineCount: 1,
      isLive: true,
      engine: 'mse',
      format: 'hls',
      directory: { ...LIVE_DIRECTORY },
      episode: null,
      capabilities: { seekable: false },
    },
    {
      id: 'live-2',
      type: 'live',
      kind: 'live',
      title: '试点直播 2',
      sourceId: 'live',
      source: LIVE_DIRECTORY.name,
      sourceItemId: 'live-2',
      group: '综合',
      lineCount: 1,
      isLive: true,
      engine: 'mse',
      format: 'hls',
      directory: { ...LIVE_DIRECTORY },
      episode: null,
      capabilities: { seekable: false },
    },
    ...episodes.map(episode => ({
      id: episode.itemId,
      type: 'vod',
      kind: 'vod',
      title: `${work.name} · ${episode.label}`,
      name: work.name,
      label: episode.label,
      sourceId: MACCMS_SOURCE.sourceId,
      source: MACCMS_SOURCE.source,
      sourceItemId: episode.itemId,
      isLive: false,
      engine: 'mse',
      format: 'hls',
      directoryId: directory.id,
      directory: { ...directory },
      episode: { ...episode },
      capabilities: { seekable: true },
    })),
  ];
  return {
    items: Object.freeze(items.map(item => Object.freeze(item))),
    series: new Map([[directory.id, Object.freeze({ directory, episodes: Object.freeze(episodes.map(e => Object.freeze({ ...e }))) })]]),
  };
}

function validateOptions(options) {
  if (!isObject(options)) throw videoError('invalid_options', '缺少视频试点参数');
  const { player, element } = options;
  if (!player || ['play', 'stop', 'seek'].some(name => typeof player[name] !== 'function')) {
    throw videoError('invalid_options', '试点播放器缺少 play/stop/seek');
  }
  if (!element || typeof element !== 'object') {
    throw videoError('invalid_options', '缺少视频媒体元素');
  }
  return options;
}

function makeErrorState(error, fallbackCode, message) {
  return {
    code: typeof error?.code === 'string' && error.code ? error.code : fallbackCode,
    message,
  };
}

export function createVideoChannels(options) {
  const opts = validateOptions(options);
  const { player, element } = opts;
  const channelSwitch = normalizeEnabledChannels(options.enabledChannels);
  const enabledChannels = Object.freeze([...channelSwitch.list]);
  const { items: catalog, series: seriesById } = buildCatalog();
  const byId = new Map(catalog.map(item => [item.id, item]));
  const progressByItem = new Map();
  const seriesHistory = new Map();

  let status = 'idle';
  let current = null;
  let index = -1;
  let position = 0;
  let ended = false;
  let errorState = null;
  let detachedDuration = null;
  let generation = 0;
  let prefetchController = null;
  let prefetchRun = 0;

  function cancelPrefetch() {
    prefetchRun += 1;
    const controller = prefetchController;
    prefetchController = null;
    if (controller) {
      try { controller.abort(); } catch { /* isolated cleanup */ }
    }
  }

  function resolveItem(itemId) {
    if (typeof itemId === 'string' && hasPrivateMark(itemId)) {
      throw videoError('private_rejected', '不接受私密视频条目');
    }
    const item = typeof itemId === 'string' ? byId.get(itemId) : null;
    if (!item) throw videoError('invalid_item', '仅支持受控视频试点条目');
    return item;
  }

  function isSeekable(item = current) {
    return Boolean(item?.type === 'vod' && item.capabilities?.seekable === true);
  }

  function readDuration(item = current) {
    if (!isSeekable(item)) return null;
    if (item === current && status === 'idle' && detachedDuration !== null) return detachedDuration;
    try {
      const duration = Number(element.duration);
      if (Number.isFinite(duration) && duration > 0) return duration;
    } catch {
      /* metadata may be unavailable */
    }
    return null;
  }

  function savedDurationFor(item) {
    const own = progressByItem.get(item.id);
    if (own?.duration > 0) return own.duration;
    const history = seriesHistory.get(item.directoryId);
    return history?.duration > 0 ? history.duration : null;
  }

  function clampPosition(value, duration) {
    if (!Number.isFinite(value) || value < 0) return 0;
    return duration !== null ? Math.min(duration, value) : value;
  }

  function readPosition(item = current, duration = readDuration(item)) {
    return isSeekable(item) ? clampPosition(position, duration) : 0;
  }

  function isHidden() {
    try {
      if (globalThis.document?.visibilityState === 'hidden') return true;
      if (element.hidden === true || element.getAttribute?.('aria-hidden') === 'true') return true;
      return typeof element.closest === 'function' ? Boolean(element.closest('[hidden]')) : false;
    } catch {
      return false;
    }
  }

  function storeProgress(item, time, duration, completed) {
    if (!item || item.type !== 'vod') return;
    const safeDuration = duration !== null && Number.isFinite(duration) && duration > 0 ? duration : 0;
    const safeTime = clampPosition(Number(time), safeDuration || null);
    const done = Boolean(completed || (safeDuration > 0 && safeTime >= safeDuration));
    const record = { time: safeTime, duration: safeDuration, completed: done, at: Date.now() };
    progressByItem.set(item.id, record);
    seriesHistory.set(item.directoryId, { episode: { ...item.episode }, ...record });
  }

  function captureProgress(completed = false) {
    if (!current || current.type !== 'vod' || status !== 'playing') return;
    const duration = readDuration(current);
    let time = position;
    try {
      const mediaTime = Number(element.currentTime);
      if (Number.isFinite(mediaTime) && mediaTime > 0) time = mediaTime;
    } catch {
      /* keep the tracked position */
    }
    position = clampPosition(time, duration);
    storeProgress(current, position, duration, completed);
  }

  function resumeTimeFor(item) {
    const own = progressByItem.get(item.id);
    if (own?.completed) return 0;
    const series = seriesById.get(item.directoryId);
    const history = seriesHistory.get(item.directoryId);
    if (series && history && !history.completed) {
      const match = findResumeEpisode([{ episodes: series.episodes }], history.episode);
      const matched = match ? series.episodes[match.episodeIndex] : null;
      if (matched?.itemId === item.id && Number.isFinite(history.time) && history.time > 0) {
        return history.time;
      }
    }
    return own && Number.isFinite(own.time) && own.time > 0 ? own.time : 0;
  }

  function previewNext() {
    if (!current || current.type !== 'vod') return null;
    const series = seriesById.get(current.directoryId);
    if (!series) return null;
    const next = series.episodes.find(episode => episode.index === current.episode.index + 1);
    const nextItem = next ? byId.get(next.itemId) : null;
    return nextItem ? cloneItem(nextItem) : null;
  }

  async function prefetchNext() {
    if (current?.id !== 'vod-1' || current.type !== 'vod' || status !== 'playing' ||
        ended || isHidden() || !channelSwitch.set.has('vod')) {
      return null;
    }
    cancelPrefetch();
    const run = ++prefetchRun;
    const controller = new AbortController();
    prefetchController = controller;
    try {
      const module = await import('./vod-prefetch.js');
      if (run !== prefetchRun || controller.signal.aborted) {
        return { ok: false, reason: 'aborted', bytes: 0 };
      }
      if (typeof module?.prefetchNext !== 'function') {
        throw videoError('prefetch_unavailable', '点播预取模块不可用');
      }
      return await module.prefetchNext({
        currentItemId: current.id,
        enabledChannels: [...enabledChannels],
        csrf: opts.csrf,
        mediaOrigin: opts.mediaOrigin,
        signal: controller.signal,
        enabled: true,
      });
    } catch (error) {
      if (controller.signal.aborted || run !== prefetchRun) {
        return { ok: false, reason: 'aborted', bytes: 0 };
      }
      throw error;
    } finally {
      if (prefetchController === controller) prefetchController = null;
    }
  }

  function snapshot() {
    const duration = status === 'idle' && detachedDuration !== null ? detachedDuration : readDuration();
    const seekable = isSeekable();
    const next = previewNext();
    return {
      providerId: PROVIDER_ID,
      providerRevision: PROVIDER_REVISION,
      scope: SCOPE,
      status,
      current: cloneItem(current),
      queue: catalog.map(cloneItem),
      index,
      kind: current?.kind ?? null,
      canSeek: seekable,
      seekable,
      paused: Boolean(element.paused),
      ended,
      currentTime: readPosition(current, duration),
      duration,
      next,
      hidden: isHidden(),
      prefetch: Boolean(prefetchController && !prefetchController.signal.aborted),
      ...(errorState ? { errorCode: errorState.code, error: { ...errorState } } : {}),
    };
  }

  async function play(itemId, playOptions = undefined) {
    if (hasPrivateMark(playOptions)) throw videoError('private_rejected', '不接受私密视频条目');
    const item = resolveItem(itemId);
    if (!channelSwitch.set.has(item.type)) {
      throw videoError('channel_disabled', '视频试点频道未启用');
    }
    cancelPrefetch();
    if (current && current.type === 'vod' && status === 'playing') captureProgress();
    detachedDuration = null;
    const run = ++generation;
    current = item;
    index = catalog.findIndex(entry => entry.id === item.id);
    position = 0;
    ended = false;
    errorState = null;
    status = 'buffering';
    try {
      await player.play(item.id);
    } catch (error) {
      if (run === generation) {
        status = 'error';
        errorState = makeErrorState(error, 'playback_failed', '直连试点视频播放失败');
      }
      throw error;
    }
    if (run !== generation) return snapshot();
    const resumeAt = item.type === 'vod' ? resumeTimeFor(item) : 0;
    const resumeDuration = item.type === 'vod'
      ? (savedDurationFor(item) ?? readDuration(item))
      : null;
    const resumeTarget = clampPosition(resumeAt, resumeDuration);
    if (resumeTarget > 0) {
      try {
        await player.seek(resumeTarget);
      } catch (error) {
        if (run === generation) {
          status = 'error';
          errorState = makeErrorState(error, 'resume_failed', '视频续播定位失败');
        }
        throw error;
      }
      if (run !== generation) return snapshot();
    }
    position = resumeTarget;
    status = 'playing';
    return snapshot();
  }

  async function seek(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
      throw videoError('invalid_seek', '定位时间必须是非负有限秒数');
    }
    if (!current || !isSeekable()) throw videoError('not_seekable', '当前视频不支持定位');
    if (status !== 'playing') throw videoError('not_playing', '当前没有可定位的视频播放');
    cancelPrefetch();
    const run = generation;
    const duration = readDuration();
    const target = clampPosition(seconds, duration);
    try {
      await player.seek(target);
    } catch (error) {
      if (run === generation) {
        status = 'error';
        errorState = makeErrorState(error, 'seek_failed', '视频定位失败');
      }
      throw error;
    }
    if (run !== generation) return snapshot();
    position = target;
    ended = false;
    storeProgress(current, target, duration, duration !== null && target >= duration);
    return snapshot();
  }

  async function stop() {
    cancelPrefetch();
    if (current && current.type === 'vod' && status === 'playing') captureProgress();
    const run = ++generation;
    errorState = null;
    try {
      await player.stop();
    } catch (error) {
      if (run === generation) {
        status = 'error';
        errorState = makeErrorState(error, 'stop_failed', '视频停止失败');
      }
      throw error;
    }
    if (run === generation) {
      status = 'idle';
      position = 0;
      ended = false;
      detachedDuration = null;
    }
    return snapshot();
  }

  let disposed = false;
  const handleTimeUpdate = () => {
    if (disposed) return;
    if (!current || current.type !== 'vod' || status !== 'playing') return;
    try {
      const mediaTime = Number(element.currentTime);
      if (!Number.isFinite(mediaTime) || mediaTime < 0) return;
      const duration = readDuration(current);
      position = clampPosition(mediaTime, duration);
      if (mediaTime > 0) storeProgress(current, position, duration, false);
    } catch {
      /* media metadata may be transient */
    }
  };
  const handlePause = () => {
    if (!disposed && current?.type === 'vod' && status === 'playing') captureProgress(false);
  };
  const handleEnded = () => {
    if (disposed) return;
    cancelPrefetch();
    if (!current || status !== 'playing') return;
    if (current.type === 'vod') {
      const duration = readDuration(current);
      position = duration ?? position;
      storeProgress(current, position, duration, true);
    }
    status = 'idle';
    ended = true;
    detachedDuration = null;
  };
  const canListen = typeof element.addEventListener === 'function' &&
    typeof element.removeEventListener === 'function';
  if (canListen) {
    element.addEventListener('timeupdate', handleTimeUpdate);
    element.addEventListener('pause', handlePause);
    element.addEventListener('ended', handleEnded);
  }

  function detach() {
    cancelPrefetch();
    if (current?.type === 'vod') {
      if (status === 'playing') captureProgress(false);
      detachedDuration = savedDurationFor(current) ?? readDuration(current);
    }
    generation += 1;
    status = 'idle';
    ended = false;
    errorState = null;
    return snapshot();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelPrefetch();
    if (canListen) {
      for (const [type, listener] of [
        ['timeupdate', handleTimeUpdate],
        ['pause', handlePause],
        ['ended', handleEnded],
      ]) {
        try { element.removeEventListener(type, listener); } catch { /* isolated cleanup */ }
      }
    }
  }

  return Object.freeze({ play, seek, stop, snapshot, previewNext, prefetchNext, detach, dispose });
}
