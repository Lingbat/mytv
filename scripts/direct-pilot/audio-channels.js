// Isolated 0.17.1 direct-pilot audio adapter. Production entry points never import it.
import { normalizeAudioItem } from '../../public/assets/audio-session.js';
import {
  normalizeMusicPreferences,
  selectPreferredMusicStream,
} from '../../public/assets/music-preferences.js';

const RAW_CATALOG = [
  {
    id: 'music-1',
    type: 'music',
    title: '试点音乐 1',
    sourceId: 'pilot',
    sourceItemId: 'music-1',
    isLive: false,
    capabilities: { seekable: true },
    streams: [{ id: 'auto', codec: 'pcm', protocol: 'progressive', hls: false }],
  },
  {
    id: 'music-2',
    type: 'music',
    title: '试点音乐 2',
    sourceId: 'pilot',
    sourceItemId: 'music-2',
    isLive: false,
    capabilities: { seekable: true },
    streams: [{ id: 'auto', codec: 'pcm', protocol: 'progressive', hls: false }],
  },
  {
    id: 'radio-1',
    type: 'radio',
    title: '试点电台 1',
    sourceId: 'pilot',
    sourceItemId: 'radio-1',
    isLive: true,
    capabilities: { seekable: false },
    streams: [{ id: 'auto', codec: 'pcm', protocol: 'progressive', hls: false }],
  },
  {
    id: 'radio-2',
    type: 'radio',
    title: '试点电台 2',
    sourceId: 'pilot',
    sourceItemId: 'radio-2',
    isLive: true,
    capabilities: { seekable: false },
    streams: [{ id: 'auto', codec: 'pcm', protocol: 'progressive', hls: false }],
  },
];

const CHANNEL_NAMES = Object.freeze(['live', 'vod', 'music', 'radio']);

function normalizeEnabledChannels(value) {
  if (value === undefined) return new Set();
  if (!Array.isArray(value)) throw audioError('invalid_options', 'enabledChannels 必须是数组');
  const enabled = new Set();
  for (const channel of value) {
    if (typeof channel !== 'string' || !CHANNEL_NAMES.includes(channel)) {
      throw audioError('invalid_options', 'enabledChannels 包含未知频道');
    }
    enabled.add(channel);
  }
  return enabled;
}

function audioError(code, message) {
  const error = new Error(message);
  error.name = 'PilotAudioError';
  error.code = code;
  return error;
}

function cloneItem(item) {
  if (!item) return null;
  return {
    ...item,
    capabilities: { ...item.capabilities },
    streams: item.streams.map(stream => ({ ...stream })),
  };
}

function validateOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw audioError('invalid_options', '缺少音频试点参数');
  }
  const { player, element } = options;
  if (!player || ['play', 'stop', 'seek'].some(name => typeof player[name] !== 'function')) {
    throw audioError('invalid_options', '试点播放器缺少 play/stop/seek');
  }
  if (!element || typeof element.play !== 'function' || typeof element.pause !== 'function') {
    throw audioError('invalid_options', '缺少可暂停和恢复的媒体元素');
  }
  return options;
}

function makeErrorState(error, fallbackCode, message) {
  return {
    code: typeof error?.code === 'string' && error.code ? error.code : fallbackCode,
    message,
  };
}

export function createAudioChannels(options) {
  const opts = validateOptions(options);
  const { player, element } = opts;
  const enabled = normalizeEnabledChannels(options.enabledChannels);
  const catalog = Object.freeze(RAW_CATALOG.map(raw => {
    const item = normalizeAudioItem(raw);
    if (!item) throw audioError('invalid_catalog', '音频试点目录无效');
    return Object.freeze(item);
  }));
  const byId = new Map(catalog.map(item => [item.id, item]));

  let status = 'idle';
  let current = null;
  let index = -1;
  let position = 0;
  let userPaused = false;
  let errorState = null;
  let detachedDuration = null;
  let observedDuration = null;
  let generation = 0;

  function readPreferences() {
    try {
      const raw = typeof opts.getPreferences === 'function'
        ? opts.getPreferences()
        : opts.preferences;
      return normalizeMusicPreferences(raw);
    } catch {
      return normalizeMusicPreferences(null);
    }
  }

  function isSeekable(item = current) {
    return Boolean(item?.type === 'music' && item.capabilities?.seekable === true);
  }

  function selectedStreamId(item, preferences) {
    if (!item) return '';
    if (item.type === 'music') {
      return selectPreferredMusicStream(item.streams, preferences)?.id || '';
    }
    return item.streams[0]?.id || '';
  }

  function readDuration(item = current) {
    if (!item || item.type !== 'music') return null;
    if (item === current && status === 'idle' && detachedDuration !== null) return detachedDuration;
    try {
      const duration = Number(element.duration);
      if (Number.isFinite(duration) && duration > 0) return duration;
    } catch {
      /* metadata may be unavailable */
    }
    return typeof item.duration === 'number' && item.duration > 0 ? item.duration : null;
  }

  function readPosition(item = current, duration = readDuration(item)) {
    if (!isSeekable(item)) return 0;
    let value = position;
    if (!['idle', 'buffering'].includes(status)) {
      try {
        const mediaTime = Number(element.currentTime);
        if (Number.isFinite(mediaTime) && mediaTime > 0) value = mediaTime;
      } catch {
        /* retain the last requested position */
      }
    }
    if (!Number.isFinite(value) || value < 0) value = 0;
    return duration !== null && duration >= 0 ? Math.min(duration, value) : value;
  }

  function snapshot() {
    const preferences = readPreferences();
    const duration = readDuration();
    const seekable = isSeekable();
    return {
      status,
      current: cloneItem(current),
      queue: catalog.map(cloneItem),
      index,
      streamId: selectedStreamId(current, preferences),
      canSeek: seekable,
      seekable,
      paused: userPaused,
      userPaused,
      currentTime: readPosition(current, duration),
      duration,
      preferences,
      ...(errorState ? { errorCode: errorState.code, error: { ...errorState } } : {}),
    };
  }

  async function play(itemId) {
    const item = typeof itemId === 'string' ? byId.get(itemId) : null;
    if (!item) throw audioError('invalid_item', '仅支持受控音频试点条目');
    if (!enabled.has(item.type)) throw audioError('channel_disabled', '音频试点频道未启用');
    detachedDuration = null;
    observedDuration = null;
    const run = ++generation;
    current = item;
    index = catalog.findIndex(entry => entry.id === item.id);
    position = 0;
    userPaused = false;
    errorState = null;
    status = 'buffering';
    try {
      await player.play(item.id);
    } catch (error) {
      if (run === generation) {
        status = 'error';
        errorState = makeErrorState(error, 'playback_failed', '直连试点音频播放失败');
      }
      throw error;
    }
    if (run !== generation) return snapshot();
    if (userPaused) {
      try {
        await element.pause();
      } catch {
        /* keep the explicit pause state */
      }
      if (run === generation) status = 'paused';
    } else {
      status = 'playing';
    }
    return snapshot();
  }

  async function pause() {
    if (!current || !['playing', 'buffering'].includes(status)) return snapshot();
    position = readPosition();
    userPaused = true;
    status = 'paused';
    try {
      await element.pause();
    } catch (error) {
      status = 'error';
      userPaused = false;
      errorState = makeErrorState(error, 'pause_failed', '音频暂停失败');
      throw error;
    }
    return snapshot();
  }

  async function resume() {
    if (!current) {
      const first = catalog.find(item => enabled.has(item.type));
      if (!first) throw audioError('channel_disabled', '没有已启用的音频频道');
      return play(first.id);
    }
    if (status === 'error' || status === 'playing' || status === 'buffering') return snapshot();
    if (status === 'idle') return play(current.id);
    const run = generation;
    userPaused = false;
    status = 'buffering';
    try {
      await element.play();
    } catch (error) {
      if (run === generation) {
        status = 'error';
        userPaused = false;
        errorState = makeErrorState(error, 'resume_failed', '音频恢复播放失败');
      }
      throw error;
    }
    if (run !== generation) return snapshot();
    if (userPaused) {
      try {
        await element.pause();
      } catch {
        /* a later explicit pause wins */
      }
      status = 'paused';
    } else {
      status = 'playing';
    }
    return snapshot();
  }

  async function stop() {
    const run = ++generation;
    detachedDuration = null;
    observedDuration = null;
    userPaused = false;
    errorState = null;
    position = 0;
    try {
      await player.stop();
    } catch (error) {
      if (run === generation) {
        status = 'error';
        errorState = makeErrorState(error, 'stop_failed', '音频停止失败');
      }
      throw error;
    }
    if (run === generation) status = 'idle';
    return snapshot();
  }

  async function next() {
    if (!catalog.length) return snapshot();
    for (let step = 1; step <= catalog.length; step += 1) {
      const target = catalog[(index + step + catalog.length) % catalog.length];
      if (enabled.has(target.type)) return play(target.id);
    }
    throw audioError('channel_disabled', '没有已启用的音频频道');
  }

  function seek(seconds) {
    if (!current || !isSeekable() || !['playing', 'paused', 'buffering'].includes(status)) {
      return false;
    }
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return false;
    const duration = readDuration();
    const target = duration !== null ? Math.min(duration, seconds) : seconds;
    try {
      player.seek(target);
    } catch (error) {
      status = 'error';
      userPaused = false;
      errorState = makeErrorState(error, 'seek_failed', '音频定位失败');
      throw error;
    }
    position = target;
    return true;
  }

  function detach() {
    if (current) {
      detachedDuration = observedDuration ?? readDuration(current);
      position = readPosition();
    }
    generation += 1;
    status = 'idle';
    userPaused = false;
    errorState = null;
    return snapshot();
  }

  let disposed = false;
  const handleTimeUpdate = () => {
    if (disposed) return;
    if (!current || current.type !== 'music' || status !== 'playing') return;
    try {
      const mediaTime = Number(element.currentTime);
      if (Number.isFinite(mediaTime) && mediaTime >= 0) position = mediaTime;
      const duration = Number(element.duration);
      if (Number.isFinite(duration) && duration > 0) observedDuration = duration;
    } catch {
      /* media metadata may be transient */
    }
  };
  const canListen = typeof element.addEventListener === 'function' &&
    typeof element.removeEventListener === 'function';
  if (canListen) element.addEventListener('timeupdate', handleTimeUpdate);

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (canListen) {
      try { element.removeEventListener('timeupdate', handleTimeUpdate); } catch { /* isolated cleanup */ }
    }
  }

  return Object.freeze({ play, seek, stop, next, pause, resume, snapshot, detach, dispose });
}
