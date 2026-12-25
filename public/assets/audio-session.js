const STATUSES = new Set([
  'idle',
  'buffering',
  'playing',
  'paused',
  'reconnecting',
  'error',
  'unsupported',
]);
const DEFAULT_PAUSE_RELEASE_MS = 30000;
const RETRY_DELAY_MS = 1000;
const MAX_RETRIES = 2;
const LEASE_RENEW_TIMEOUT_MS = 10000;
const REPEAT_MODES = new Set(['off', 'all', 'one']);

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function finiteNumber(value) {
  const number = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(number)
    ? number
    : null;
}

function normalizeRepeat(value) {
  return REPEAT_MODES.has(value) ? value : 'off';
}

function normalizeArtwork(value) {
  const raw = cleanText(value);
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw) || raw.startsWith('//')) return '';
  if (/^(?:javascript|data|vbscript|file|blob):/i.test(raw)) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw)) return '';
  return raw;
}

function normalizeStream(raw) {
  const source = typeof raw === 'string' ? { id: raw } : raw;
  if (!isObject(source)) return null;
  const id = cleanText(source.id);
  if (!id) return null;
  const protocol = cleanText(source.protocol);
  const bitrate = finiteNumber(source.bitrateKbps);
  return {
    id,
    codec: cleanText(source.codec),
    bitrateKbps: bitrate !== null && bitrate >= 0 ? bitrate : null,
    protocol,
    hls: typeof source.hls === 'boolean' ? source.hls : protocol.toLowerCase() === 'hls',
  };
}

export function normalizeAudioItem(input) {
  if (!isObject(input)) return null;
  const id = cleanText(input.id);
  const title = cleanText(input.title);
  if (!id || !title) return null;

  const type = input.type === 'music' ? 'music' : 'radio';
  const streams = [];
  const seenStreams = new Set();
  if (Array.isArray(input.streams)) {
    for (const raw of input.streams) {
      const stream = normalizeStream(raw);
      if (!stream || seenStreams.has(stream.id)) continue;
      seenStreams.add(stream.id);
      streams.push(stream);
    }
  }

  const rawCapabilities = isObject(input.capabilities) ? input.capabilities : {};
  const duration = finiteNumber(input.duration);
  return {
    id,
    type,
    title,
    sourceId: cleanText(input.sourceId),
    sourceItemId: cleanText(input.sourceItemId),
    isLive: typeof input.isLive === 'boolean' ? input.isLive : type === 'radio',
    capabilities: {
      seekable: rawCapabilities.seekable === true,
      hasLyrics: rawCapabilities.hasLyrics === true,
      hasQualityOptions: rawCapabilities.hasQualityOptions === true,
      hasAlternativeStreams: typeof rawCapabilities.hasAlternativeStreams === 'boolean'
        ? rawCapabilities.hasAlternativeStreams
        : streams.length > 1,
    },
    artwork: normalizeArtwork(input.artwork),
    artist: cleanText(input.artist),
    album: cleanText(input.album),
    duration: duration !== null && duration >= 0 ? duration : null,
    streams,
  };
}

function cloneItem(item) {
  if (!item) return null;
  return {
    ...item,
    capabilities: { ...item.capabilities },
    streams: item.streams.map(stream => ({ ...stream })),
  };
}

function getDefaultHls() {
  return typeof globalThis !== 'undefined' && globalThis.Hls ? globalThis.Hls : null;
}

function getDefaultMediaSession() {
  try {
    return typeof navigator !== 'undefined' && navigator.mediaSession
      ? navigator.mediaSession
      : null;
  } catch {
    return null;
  }
}

function defaultCreateAudio() {
  const AudioCtor = typeof globalThis !== 'undefined' ? globalThis.Audio : null;
  if (typeof AudioCtor !== 'function') throw new Error('audio_unavailable');
  return new AudioCtor();
}

function createAbortController() {
  return typeof AbortController === 'function' ? new AbortController() : null;
}

function isUnsupportedError(error) {
  if (!error) return false;
  if (error.name === 'NotSupportedError' || error.code === 4) return true;
  const message = typeof error.message === 'string' ? error.message.toLowerCase() : '';
  return message.includes('not supported') || message.includes('unsupported');
}

function isUnsupportedHlsData(data) {
  if (!data) return false;
  const details = cleanText(data.details).toLowerCase();
  const type = cleanText(data.type).toLowerCase();
  if (details === 'manifestparsingerror' || details === 'manifestparsingerror') return true;
  if (type === 'keysystemerror') return true;
  return isUnsupportedError(data.error);
}

export function createAudioSession(options = {}) {
  const opts = isObject(options) ? options : {};
  const requestedPauseRelease = Number(opts.pauseReleaseMs);
  const pauseReleaseMs = Number.isFinite(requestedPauseRelease) && requestedPauseRelease >= 0
    ? requestedPauseRelease
    : DEFAULT_PAUSE_RELEASE_MS;
  const scheduleTimer = typeof opts.setTimeout === 'function'
    ? opts.setTimeout
    : (fn, delay) => globalThis.setTimeout(fn, delay);
  const cancelTimer = typeof opts.clearTimeout === 'function'
    ? opts.clearTimeout
    : id => globalThis.clearTimeout(id);
  const hasInjectedMediaSession = Object.prototype.hasOwnProperty.call(opts, 'mediaSession');
  const mediaSession = hasInjectedMediaSession ? opts.mediaSession : getDefaultMediaSession();

  let status = 'idle';
  let queue = [];
  let index = -1;
  let current = null;
  let currentStreamId = '';
  let lineIndex = null;
  let lineCount = null;
  let expiresAt = null;
  let volume = 1;
  let muted = false;

  let generation = 0;
  let retryCount = 0;
  let reportedGeneration = -1;
  let failureHandledGeneration = -1;
  let heldLeaseId = null;
  let activeAbort = null;
  let retryTimer = null;
  let pauseTimer = null;
  let leaseRenewTimer = null;
  let audio = null;
  let audioBindings = [];
  let hls = null;
  let hlsBinding = null;
  let mediaReady = false;
  let destroyed = false;
  let destroyPromise = null;
  const renewLease = typeof opts.renewLease === 'function' ? opts.renewLease : null;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const randomFn = typeof opts.random === 'function' ? opts.random : Math.random;
  const failedStreams = new Set();

  let repeat = normalizeRepeat(opts.repeat);
  let shuffle = opts.shuffle === true;
  let currentTime = 0;
  let pendingSeek = null;
  let positionItemId = '';
  let shuffleVisited = new Set();
  let positionStateActive = false;

  const listeners = new Set();
  const releasedLeaseIds = new Set();

  function isCurrent(gen) {
    return !destroyed && gen === generation;
  }

  function makeSnapshot() {
    const snapshotDuration = effectiveDuration();
    const snapshotTime = isSeekableMusic()
      ? clampTime(readTimeFromAudio(), snapshotDuration)
      : 0;
    return {
      status: STATUSES.has(status) ? status : 'idle',
      current: current ? cloneItem(current) : null,
      queue: queue.map(cloneItem),
      index,
      volume,
      muted,
      streamId: currentStreamId,
      lineIndex,
      lineCount,
      expiresAt,
      retryCount,
      duration: snapshotDuration,
      currentTime: snapshotTime,
      repeat,
      shuffle,
    };
  }

  function emit() {
    if (destroyed || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      if (destroyed) break;
      try {
        listener(makeSnapshot());
      } catch {
        /* subscriber errors must not break playback */
      }
    }
  }

  function setStatus(next) {
    status = STATUSES.has(next) ? next : 'idle';
  }

  function isSeekableMusic(item = current) {
    return Boolean(
      item &&
      item.type === 'music' &&
      item.capabilities &&
      item.capabilities.seekable === true
    );
  }

  function effectiveDuration(item = current) {
    if (!item || item.type !== 'music') return null;
    if (audio && mediaReady) {
      const mediaDuration = finiteNumber(audio.duration);
      if (mediaDuration !== null && mediaDuration > 0) return mediaDuration;
    }
    const itemDuration = finiteNumber(item.duration);
    return itemDuration !== null && itemDuration >= 0 ? itemDuration : null;
  }

  function clampTime(value, durationValue = effectiveDuration()) {
    const number = finiteNumber(value);
    if (number === null) return 0;
    const clamped = Math.max(0, number);
    if (durationValue !== null && durationValue >= 0) return Math.min(durationValue, clamped);
    return clamped;
  }

  function readTimeFromAudio() {
    if (!isSeekableMusic()) {
      currentTime = 0;
      return 0;
    }
    if (audio && mediaReady) {
      const mediaTime = finiteNumber(audio.currentTime);
      if (mediaTime !== null && mediaTime >= 0) {
        if (pendingSeek !== null) {
          const target = clampTime(pendingSeek);
          if (Math.abs(mediaTime - target) <= 1.5) {
            pendingSeek = null;
          } else {
            currentTime = target;
            return currentTime;
          }
        }
        currentTime = clampTime(mediaTime);
        return currentTime;
      }
    }
    if (pendingSeek !== null) currentTime = clampTime(pendingSeek);
    return currentTime;
  }

  function hasPositionState() {
    if (!mediaSession) return false;
    try {
      return typeof mediaSession.setPositionState === 'function';
    } catch {
      return false;
    }
  }

  function clearPositionState() {
    if (!hasPositionState()) {
      positionStateActive = false;
      return;
    }
    if (!positionStateActive) return;
    try {
      mediaSession.setPositionState();
    } catch {
      /* media session position state is best effort */
    } finally {
      positionStateActive = false;
    }
  }

  function updatePositionState() {
    if (!hasPositionState()) return;
    const activeStatus = status === 'playing' || status === 'buffering' || status === 'reconnecting';
    if (destroyed || !isSeekableMusic() || !activeStatus) {
      clearPositionState();
      return;
    }
    const durationValue = effectiveDuration();
    if (durationValue === null || durationValue <= 0) {
      clearPositionState();
      return;
    }
    const position = clampTime(readTimeFromAudio(), durationValue);
    try {
      mediaSession.setPositionState({
        duration: durationValue,
        playbackRate: 1,
        position,
      });
      positionStateActive = true;
    } catch {
      clearPositionState();
    }
  }

  function resetPositionForItem(item, options = {}) {
    const restart = options.restart === true;
    const nextId = item ? item.id : '';
    if (!restart && nextId === positionItemId) return;
    positionItemId = nextId;
    currentTime = 0;
    pendingSeek = isSeekableMusic(item) ? 0 : null;
  }

  function applyPendingSeek(target) {
    if (!target || pendingSeek === null || !isSeekableMusic()) return;
    const durationValue = effectiveDuration();
    if (durationValue === null || durationValue <= 0) return;
    const next = clampTime(pendingSeek, durationValue);
    try {
      target.currentTime = next;
      currentTime = next;
      pendingSeek = null;
      updatePositionState();
    } catch {
      /* metadata may not be ready yet; retry on loadedmetadata/durationchange */
    }
  }

  function resetShuffleCycle(indexValue = index) {
    shuffleVisited = new Set();
    if (Number.isInteger(indexValue) && indexValue >= 0 && indexValue < queue.length) {
      shuffleVisited.add(indexValue);
    }
  }

  function updateMediaMetadata() {
    if (!mediaSession) return;
    try {
      if (destroyed || !current) {
        mediaSession.metadata = null;
        clearPositionState();
        return;
      }
      const data = {
        title: current.title,
        artist: current.artist,
        album: current.album,
        artwork: current.artwork ? [{ src: current.artwork }] : [],
      };
      const MetadataCtor = typeof globalThis !== 'undefined' ? globalThis.MediaMetadata : null;
      let metadata = data;
      if (typeof MetadataCtor === 'function') {
        try {
          metadata = new MetadataCtor(data);
        } catch {
          metadata = data;
        }
      }
      mediaSession.metadata = metadata;
    } catch {
      /* media session is best effort */
    }
  }

  function trackTimer(fn, delay, kind) {
    let wrapper = null;
    const id = scheduleTimer(() => {
      if (kind === 'retry') {
        if (retryTimer === wrapper) retryTimer = null;
      } else if (kind === 'pause') {
        if (pauseTimer === wrapper) pauseTimer = null;
      } else if (kind === 'renew') {
        if (leaseRenewTimer === wrapper) leaseRenewTimer = null;
      }
      fn();
    }, delay);
    wrapper = { id };
    return wrapper;
  }

  function clearTimerRecord(record, cancel) {
    if (!record) return;
    try {
      cancel(record.id);
    } catch {
      /* timer may already be gone */
    }
  }

  function clearRetryTimer() {
    clearTimerRecord(retryTimer, cancelTimer);
    retryTimer = null;
  }

  function clearPauseTimer() {
    clearTimerRecord(pauseTimer, cancelTimer);
    pauseTimer = null;
  }

  function clearLeaseRenew() {
    clearTimerRecord(leaseRenewTimer, cancelTimer);
    leaseRenewTimer = null;
  }

  function abortActive() {
    const controller = activeAbort;
    activeAbort = null;
    if (!controller) return;
    try {
      if (!controller.signal || !controller.signal.aborted) controller.abort();
    } catch {
      /* abort is best effort */
    }
  }

  function releaseLeaseSafe(leaseId, keepalive = false) {
    const id = cleanText(leaseId);
    if (!id || releasedLeaseIds.has(id)) return Promise.resolve();
    releasedLeaseIds.add(id);
    if (typeof opts.releaseLease !== 'function') return Promise.resolve();
    try {
      const result = opts.releaseLease(id, { keepalive: Boolean(keepalive) });
      if (result && typeof result.then === 'function') return result.catch(() => {});
    } catch {
      /* lease release is best effort */
    }
    return Promise.resolve();
  }

  function ensureAudio() {
    if (audio) return audio;
    const creator = typeof opts.createAudio === 'function' ? opts.createAudio : defaultCreateAudio;
    const created = creator();
    if (!created) throw new Error('audio_unavailable');
    audio = created;
    try {
      audio.volume = volume;
      audio.muted = muted;
    } catch {
      /* fake or restricted audio element */
    }
    try {
      const doc = opts.document && opts.document.body ? opts.document : null;
      if (doc && typeof audio.setAttribute === 'function') {
        audio.setAttribute('data-mytv-audio', 'true');
        audio.hidden = true;
        audio.setAttribute('aria-hidden', 'true');
        if (!audio.isConnected) doc.body.append(audio);
      }
    } catch {
      /* keeping the element detached still allows playback */
    }
    return audio;
  }

  function unbindAudio() {
    for (const binding of audioBindings) {
      try {
        if (binding.kind === 'listener') {
          binding.target.removeEventListener(binding.type, binding.handler);
        } else if (binding.kind === 'emitter') {
          if (typeof binding.target.off === 'function') binding.target.off(binding.type, binding.handler);
          else if (typeof binding.target.removeListener === 'function') binding.target.removeListener(binding.type, binding.handler);
        } else if (binding.kind === 'property') {
          binding.target[binding.key] = binding.previous;
        }
      } catch {
        /* ignore teardown errors */
      }
    }
    audioBindings = [];
  }

  function bindAudio(gen) {
    unbindAudio();
    const target = ensureAudio();
    const handlers = {
      playing: () => {
        if (isCurrent(gen)) reportPlaying(gen);
      },
      timeupdate: () => {
        if (!isCurrent(gen) || !isSeekableMusic()) return;
        readTimeFromAudio();
        updatePositionState();
        emit();
      },
      durationchange: () => {
        if (!isCurrent(gen) || !isSeekableMusic()) return;
        readTimeFromAudio();
        applyPendingSeek(target);
        updatePositionState();
        emit();
      },
      loadedmetadata: () => {
        if (!isCurrent(gen) || !isSeekableMusic()) return;
        readTimeFromAudio();
        applyPendingSeek(target);
        updatePositionState();
        emit();
      },
      error: event => {
        if (!isCurrent(gen)) return;
        const error = target.error || (event && event.error) || event || new Error('audio_error');
        if (isUnsupportedError(error)) markUnsupported(gen);
        else handleFailure(gen, error);
      },
      ended: () => {
        if (!isCurrent(gen)) return;
        handleEnded(gen);
      },
    };

    for (const [type, handler] of Object.entries(handlers)) {
      if (typeof target.addEventListener === 'function') {
        target.addEventListener(type, handler);
        audioBindings.push({ kind: 'listener', target, type, handler });
      } else if (typeof target.on === 'function') {
        target.on(type, handler);
        audioBindings.push({ kind: 'emitter', target, type, handler });
      } else {
        const key = 'on' + type;
        const previous = typeof target[key] === 'function' ? target[key] : null;
        const wrapped = event => {
          if (previous) previous.call(target, event);
          handler(event);
        };
        target[key] = wrapped;
        audioBindings.push({ kind: 'property', target, key, previous, handler: wrapped });
      }
    }
    return target;
  }

  function destroyHls() {
    const instance = hls;
    hls = null;
    if (instance && hlsBinding && typeof instance.off === 'function') {
      try {
        instance.off(hlsBinding.event, hlsBinding.handler);
      } catch {
        /* ignore */
      }
    }
    hlsBinding = null;
    if (instance) {
      try {
        instance.destroy?.();
      } catch {
        /* ignore */
      }
    }
  }

  function clearAudioSource() {
    if (!audio) return;
    try {
      if (typeof audio.removeAttribute === 'function') audio.removeAttribute('src');
      else audio.src = '';
      if (audio.src) audio.src = '';
    } catch {
      /* ignore */
    }
    try {
      if (typeof audio.load === 'function') audio.load();
    } catch {
      /* ignore */
    }
  }

  function teardownMedia(pauseAudio = true) {
    unbindAudio();
    destroyHls();
    if (audio) {
      if (pauseAudio) {
        try {
          audio.pause?.();
        } catch {
          /* ignore */
        }
      }
      clearAudioSource();
    }
    mediaReady = false;
  }

  function nextSequentialIndex(base, allowWrap) {
    if (!queue.length) return -1;
    const normalizedBase = base >= 0 ? Math.min(base, queue.length - 1) : -1;
    if (normalizedBase + 1 < queue.length) return normalizedBase + 1;
    return allowWrap ? 0 : -1;
  }

  function chooseShuffleIndex(base, allowReset) {
    if (!queue.length) return -1;
    const normalizedBase = base >= 0 && base < queue.length ? base : 0;
    if (queue.length === 1) return allowReset ? 0 : -1;
    if (!shuffleVisited.has(normalizedBase)) shuffleVisited.add(normalizedBase);
    let candidates = [];
    for (let candidate = 0; candidate < queue.length; candidate += 1) {
      if (candidate !== normalizedBase && !shuffleVisited.has(candidate)) candidates.push(candidate);
    }
    if (!candidates.length) {
      if (!allowReset) return -1;
      shuffleVisited = new Set([normalizedBase]);
      for (let candidate = 0; candidate < queue.length; candidate += 1) {
        if (candidate !== normalizedBase) candidates.push(candidate);
      }
    }
    if (!candidates.length) return -1;
    let raw = 0;
    try {
      raw = Number(randomFn());
    } catch {
      raw = 0;
    }
    const factor = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0;
    const target = candidates[Math.floor(factor * candidates.length)];
    shuffleVisited.add(target);
    return Number.isInteger(target) ? target : -1;
  }

  async function replayCurrent() {
    if (destroyed || !current) return;
    resetPositionForItem(current, { restart: true });
    clearPositionState();
    await beginAttempt({
      item: current,
      streamId: currentStreamId || chooseStreamId(current),
      leaseId: heldLeaseId,
      preserveRetry: false,
    });
  }

  async function playQueueIndex(targetIndex, options = {}) {
    if (destroyed) return;
    const requested = Number(targetIndex);
    if (!Number.isInteger(requested) || requested < 0 || requested >= queue.length) return;
    const item = queue[requested];
    index = requested;
    current = item;
    currentStreamId = chooseStreamId(item, options.streamId);
    retryCount = 0;
    resetPositionForItem(item, { restart: true });
    clearPositionState();
    if (!options.preserveShuffle) resetShuffleCycle(requested);
    updateMediaMetadata();
    await beginAttempt({
      item,
      streamId: currentStreamId,
      leaseId: heldLeaseId,
      preserveRetry: false,
    });
  }

  function handleEnded(gen) {
    if (!isCurrent(gen) || !current) return;
    readTimeFromAudio();
    if (current.type === 'music') {
      if (repeat === 'one') {
        void replayCurrent();
        return;
      }
      let base = index;
      if (!Number.isInteger(base) || base < 0 || base >= queue.length) {
        base = queue.findIndex(item => item.id === current.id);
      }
      const target = shuffle
        ? chooseShuffleIndex(base, repeat === 'all')
        : nextSequentialIndex(base, repeat === 'all');
      if (target >= 0) {
        void playQueueIndex(target, { preserveShuffle: true, streamId: currentStreamId });
        return;
      }
    }
    setStatus('paused');
    clearPositionState();
    emit();
    schedulePauseRelease();
  }

  function reportPlaying(gen) {
    if (!isCurrent(gen) || !current) return;
    if (reportedGeneration === gen) return;
    reportedGeneration = gen;
    retryCount = 0;
    failedStreams.clear();
    readTimeFromAudio();
    updatePositionState();
    const kind = current.type;
    if (status !== 'playing') {
      setStatus('playing');
      emit();
    }
    scheduleLeaseRenew(gen);
    if (!destroyed && typeof opts.onPlaybackStarted === 'function') {
      try {
        const result = opts.onPlaybackStarted(kind);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch {
        /* reporting must not interrupt playback */
      }
    }
  }

  async function playAudio(gen) {
    if (!audio || !isCurrent(gen)) return;
    let result;
    try {
      result = typeof audio.play === 'function' ? audio.play() : undefined;
    } catch (error) {
      if (isCurrent(gen)) {
        if (error && error.name === 'NotAllowedError') {
          clearLeaseRenew();
          setStatus('paused');
          clearPositionState();
          emit();
          schedulePauseRelease();
        } else {
          handleFailure(gen, error);
        }
      }
      return;
    }
    if (result && typeof result.then === 'function') {
      try {
        await result;
      } catch (error) {
        if (isCurrent(gen)) {
          if (error && error.name === 'NotAllowedError') {
            clearLeaseRenew();
            setStatus('paused');
            clearPositionState();
            emit();
            schedulePauseRelease();
          } else if (isUnsupportedError(error)) markUnsupported(gen);
          else handleFailure(gen, error);
        }
        return;
      }
      if (isCurrent(gen) && (status === 'buffering' || status === 'reconnecting')) {
        reportPlaying(gen);
      }
      return;
    }
    if (isCurrent(gen) && (status === 'buffering' || status === 'reconnecting') &&
        (audio.paused === false || audio.paused === undefined)) {
      reportPlaying(gen);
    }
  }

  function nativeHlsSupported(target) {
    if (!target || typeof target.canPlayType !== 'function') return false;
    try {
      return Boolean(
        target.canPlayType('application/vnd.apple.mpegurl') ||
        target.canPlayType('application/x-mpegURL')
      );
    } catch {
      return false;
    }
  }

  function kindFromResolution(kindValue, stream) {
    const kind = cleanText(kindValue).toLowerCase();
    if (kind === 'hls' || kind === 'progressive') return kind;
    if (!kind) {
      return stream && (stream.hls || stream.protocol.toLowerCase() === 'hls')
        ? 'hls'
        : 'progressive';
    }
    return 'unsupported';
  }

  function mountHls(gen, url, target) {
    const HlsImpl = typeof opts.getHls === 'function' ? opts.getHls() : getDefaultHls();
    let supported = false;
    if (HlsImpl) {
      try {
        supported = typeof HlsImpl.isSupported !== 'function' || Boolean(HlsImpl.isSupported());
      } catch {
        supported = false;
      }
    }
    if (!supported) {
      if (nativeHlsSupported(target)) {
        target.src = url;
        mediaReady = true;
        return true;
      }
      return false;
    }

    const instance = new HlsImpl({ capLevelToPlayerSize: false });
    hls = instance;
    const events = (HlsImpl && HlsImpl.Events) || (instance && instance.Events) || {};
    const errorEvent = events.ERROR || 'hlsError';
    const onError = (maybeEvent, maybeData) => {
      if (!isCurrent(gen)) return;
      const data = maybeData !== undefined ? maybeData : maybeEvent;
      if (data && data.fatal === false) return;
      if (isUnsupportedHlsData(data)) {
        markUnsupported(gen);
        return;
      }
      const error = data && (data.error || data);
      if (isUnsupportedError(error)) markUnsupported(gen);
      else handleFailure(gen, error || new Error('hls_error'));
    };
    if (typeof instance.on === 'function') {
      instance.on(errorEvent, onError);
      hlsBinding = { event: errorEvent, handler: onError };
    }
    if (typeof instance.loadSource === 'function') instance.loadSource(url);
    if (typeof instance.attachMedia === 'function') instance.attachMedia(target);
    mediaReady = true;
    return true;
  }

  function markUnsupported(gen) {
    if (!isCurrent(gen)) return;
    failureHandledGeneration = gen;
    clearRetryTimer();
    clearLeaseRenew();
    teardownMedia();
    const lease = heldLeaseId;
    heldLeaseId = null;
    setStatus('unsupported');
    clearPositionState();
    emit();
    void releaseLeaseSafe(lease, false);
  }

  function handleFailure(gen, error) {
    if (!isCurrent(gen) || failureHandledGeneration === gen) return;
    if (isUnsupportedError(error)) {
      markUnsupported(gen);
      return;
    }
    failureHandledGeneration = gen;
    clearLeaseRenew();
    readTimeFromAudio();
    if (isSeekableMusic() && currentTime > 0 && pendingSeek === null) pendingSeek = currentTime;
    teardownMedia();
    if (retryCount < MAX_RETRIES) {
      retryCount += 1;
      setStatus('reconnecting');
      emit();
      retryTimer = trackTimer(() => {
        if (destroyed || gen !== generation || !current) return;
        void beginAttempt({
          item: current,
          streamId: currentStreamId,
          leaseId: heldLeaseId,
          preserveRetry: true,
          startStatus: 'reconnecting',
        });
      }, RETRY_DELAY_MS, 'retry');
      return;
    }

    // The current line exhausted its bounded retries. Try the next public
    // stream that has not already failed in this playback cycle.
    const nextStream = current && Array.isArray(current.streams)
      ? current.streams.find(stream => stream.id !== currentStreamId && !failedStreams.has(stream.id))
      : null;
    if (nextStream) {
      if (currentStreamId) failedStreams.add(currentStreamId);
      currentStreamId = nextStream.id;
      retryCount = 0;
      lineIndex = null;
      lineCount = null;
      expiresAt = null;
      setStatus('reconnecting');
      emit();
      retryTimer = trackTimer(() => {
        if (destroyed || gen !== generation || !current) return;
        void beginAttempt({
          item: current,
          streamId: currentStreamId,
          leaseId: heldLeaseId,
          preserveRetry: true,
          startStatus: 'reconnecting',
        });
      }, RETRY_DELAY_MS, 'retry');
      return;
    }

    const lease = heldLeaseId;
    heldLeaseId = null;
    setStatus('error');
    emit();
    void releaseLeaseSafe(lease, false);
  }

  function scheduleLeaseRenew(gen, overrideDelay = null) {
    if (!renewLease || destroyed || !heldLeaseId || leaseRenewTimer) return;
    if (status !== 'playing' && status !== 'buffering' && status !== 'reconnecting') return;
    const remaining = expiresAt === null ? null : expiresAt - nowFn();
    const computed = overrideDelay !== null
      ? overrideDelay
      : remaining === null || !Number.isFinite(remaining) || remaining <= 0
        ? null
        : Math.max(1000, Math.min(60000, Math.floor(remaining * 0.6)));
    if (computed === null) return;
    const delay = Math.max(1000, Math.min(60000, Math.floor(computed)));
    leaseRenewTimer = trackTimer(async () => {
      if (destroyed || gen !== generation || !heldLeaseId || !current) return;
      if (status !== 'playing' && status !== 'buffering' && status !== 'reconnecting') return;
      const leaseId = heldLeaseId;
      try {
        const result = await renewWithTimeout(leaseId);
        if (!isCurrent(gen) || heldLeaseId !== leaseId) return;
        const nextExpiry = finiteNumber(result && (result.leaseExpiresAt ?? result.expiresAt));
        if (nextExpiry !== null) {
          expiresAt = nextExpiry;
          emit();
          scheduleLeaseRenew(gen);
        } else {
          // A renewal response without an explicit expiry must not silently
          // stop future renewals; retry on a conservative cadence.
          emit();
          scheduleLeaseRenew(gen, 30000);
        }
      } catch (error) {
        if (!isCurrent(gen) || heldLeaseId !== leaseId) return;
        if (error && (error.status === 401 || error.status === 403 || error.code === 'lease_invalid')) {
          heldLeaseId = null;
          handleFailure(gen, error);
          return;
        }
        // Keep the current stream playing on transient renewal failures and
        // try again shortly; the proxy still revalidates each media request.
        scheduleLeaseRenew(gen, 5000);
      }
    }, delay, 'renew');
  }

  function renewWithTimeout(leaseId) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('renew_timeout'));
      }, LEASE_RENEW_TIMEOUT_MS);
      Promise.resolve()
        .then(() => renewLease(leaseId))
        .then(value => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }, error => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        });
    });
  }

  function schedulePauseRelease() {
    if (!heldLeaseId || pauseTimer) return;
    pauseTimer = trackTimer(() => {
      if (destroyed || status !== 'paused') return;
      readTimeFromAudio();
      if (isSeekableMusic() && currentTime > 0) pendingSeek = currentTime;
      teardownMedia(false);
      const lease = heldLeaseId;
      heldLeaseId = null;
      lineIndex = null;
      lineCount = null;
      expiresAt = null;
      void releaseLeaseSafe(lease, false);
      emit();
    }, pauseReleaseMs, 'pause');
  }

  function chooseStreamId(item, requested) {
    const requestedId = cleanText(requested);
    if (requestedId && item.streams.some(stream => stream.id === requestedId)) return requestedId;
    if (item.type === 'music') return 'auto';
    return item.streams[0]?.id || '';
  }

  async function beginAttempt({
    item,
    streamId,
    leaseId,
    preserveRetry = false,
    startStatus,
  }) {
    if (destroyed || !item) return;
    const gen = ++generation;
    clearRetryTimer();
    clearPauseTimer();
    clearLeaseRenew();
    abortActive();
    resetPositionForItem(item);
    if (isSeekableMusic(item)) {
      if (currentTime > 0 && pendingSeek === null) pendingSeek = currentTime;
    } else {
      pendingSeek = null;
    }
    teardownMedia();
    if (!preserveRetry) {
      retryCount = 0;
      failedStreams.clear();
    }
    failureHandledGeneration = -1;
    reportedGeneration = -1;
    currentStreamId = chooseStreamId(item, streamId);
    lineIndex = null;
    lineCount = null;
    expiresAt = null;
    setStatus(startStatus || (preserveRetry ? 'reconnecting' : 'buffering'));
    emit();

    const requestLeaseId = typeof leaseId === 'string' && leaseId ? leaseId : null;
    const controller = createAbortController();
    activeAbort = controller;
    try {
      if (typeof opts.onBeforePlay === 'function') {
        await opts.onBeforePlay(cloneItem(item));
        if (!isCurrent(gen)) return;
      }
      if (typeof opts.resolveStream !== 'function') throw new Error('resolve_unavailable');
      const resolved = await opts.resolveStream(cloneItem(item), {
        audioType: item.type === 'music' ? 'music' : 'radio',
        itemId: item.id,
        quality: currentStreamId,
        streamId: currentStreamId,
        leaseId: requestLeaseId,
        signal: controller ? controller.signal : undefined,
      });
      if (!isCurrent(gen)) {
        const staleLease = resolved && typeof resolved.leaseId === 'string' ? resolved.leaseId : '';
        if (staleLease && staleLease !== heldLeaseId) void releaseLeaseSafe(staleLease, false);
        return;
      }
      if (!resolved || typeof resolved.url !== 'string' || !resolved.url.trim()) {
        throw new Error('invalid_stream_response');
      }

      const nextLease = typeof resolved.leaseId === 'string' && resolved.leaseId
        ? resolved.leaseId
        : null;
      const previousLease = heldLeaseId;
      heldLeaseId = nextLease;
      if (nextLease) releasedLeaseIds.delete(nextLease);
      if (previousLease && previousLease !== nextLease) {
        void releaseLeaseSafe(previousLease, false);
      }

      const resolvedStreamId = cleanText(resolved.streamId);
      if (resolvedStreamId) currentStreamId = resolvedStreamId;
      lineIndex = Number.isInteger(resolved.lineIndex) ? resolved.lineIndex : null;
      lineCount = Number.isInteger(resolved.lineCount) ? resolved.lineCount : null;
      const expiry = finiteNumber(resolved.leaseExpiresAt) ?? finiteNumber(resolved.expiresAt);
      expiresAt = expiry !== null ? expiry : null;
      emit();
      scheduleLeaseRenew(gen);

      bindAudio(gen);
      const stream = item.streams.find(entry => entry.id === currentStreamId) || null;
      const kind = kindFromResolution(resolved.kind, stream);
      if (kind === 'unsupported') {
        markUnsupported(gen);
        return;
      }
      const url = resolved.url.trim();
      if (kind === 'hls') {
        if (!mountHls(gen, url, audio)) {
          markUnsupported(gen);
          return;
        }
      } else {
        audio.src = url;
        mediaReady = true;
      }
      if (!isCurrent(gen)) return;
      applyPendingSeek(audio);
      updatePositionState();
      await playAudio(gen);
    } catch (error) {
      if (!isCurrent(gen)) return;
      if (isUnsupportedError(error)) markUnsupported(gen);
      else handleFailure(gen, error);
    }
  }

  function getState() {
    return makeSnapshot();
  }

  function subscribe(listener) {
    if (typeof listener !== 'function' || destroyed) return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  async function setQueue(items, nextIndex, queueOptions = {}) {
    if (destroyed) return;
    const normalizedQueue = [];
    const seen = new Set();
    if (Array.isArray(items)) {
      for (const raw of items) {
        const item = normalizeAudioItem(raw);
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        normalizedQueue.push(item);
      }
    }
    const queueOpts = isObject(queueOptions) ? queueOptions : {};
    if (Object.prototype.hasOwnProperty.call(queueOpts, 'repeat')) {
      repeat = normalizeRepeat(queueOpts.repeat);
    }
    if (typeof queueOpts.shuffle === 'boolean') shuffle = queueOpts.shuffle;
    if (normalizedQueue.length === 0) {
      await stop();
      queue = [];
      index = -1;
      current = null;
      currentStreamId = '';
      positionItemId = '';
      currentTime = 0;
      pendingSeek = null;
      resetShuffleCycle(-1);
      lineIndex = null;
      lineCount = null;
      expiresAt = null;
      setStatus('idle');
      updateMediaMetadata();
      emit();
      return;
    }

    const requestedIndex = Number(nextIndex);
    let targetIndex;
    if (Number.isInteger(requestedIndex)) {
      targetIndex = Math.min(normalizedQueue.length - 1, Math.max(0, requestedIndex));
    } else if (current) {
      const found = normalizedQueue.findIndex(item => item.id === current.id);
      targetIndex = found >= 0 ? found : 0;
    } else {
      targetIndex = 0;
    }

    const hadActive = Boolean(current) && status !== 'idle';
    const previousCurrent = current;
    queue = normalizedQueue;
    const foundPrevious = previousCurrent
      ? queue.findIndex(item => item.id === previousCurrent.id)
      : -1;

    if (queueOpts.autoplay === true) {
      index = targetIndex;
      current = queue[targetIndex];
      currentStreamId = chooseStreamId(current, queueOpts.streamId);
      retryCount = 0;
      resetPositionForItem(current, { restart: true });
      clearPositionState();
      resetShuffleCycle(index);
      updateMediaMetadata();
      await beginAttempt({
        item: current,
        streamId: currentStreamId,
        leaseId: heldLeaseId,
        preserveRetry: false,
      });
      return;
    }

    if (hadActive && previousCurrent) {
      index = foundPrevious;
      resetShuffleCycle(index);
      emit();
      return;
    }

    index = targetIndex;
    current = queue[targetIndex];
    currentStreamId = chooseStreamId(current, queueOpts.streamId);
    retryCount = 0;
    resetPositionForItem(current);
    clearPositionState();
    resetShuffleCycle(index);
    lineIndex = null;
    lineCount = null;
    expiresAt = null;
    setStatus('idle');
    updateMediaMetadata();
    emit();
  }

  async function playItem(input, itemOptions = {}) {
    if (destroyed) return;
    const item = normalizeAudioItem(input);
    if (!item) return;
    const itemOpts = isObject(itemOptions) ? itemOptions : {};
    const reuseLease = heldLeaseId;
    const matched = queue.findIndex(entry => entry.id === item.id);
    if (matched >= 0) {
      queue[matched] = item;
      index = matched;
    } else {
      queue = [item];
      index = 0;
    }
    current = item;
    currentStreamId = chooseStreamId(item, itemOpts.streamId);
    retryCount = 0;
    resetPositionForItem(item, { restart: true });
    clearPositionState();
    resetShuffleCycle(index);
    updateMediaMetadata();

    if (itemOpts.autoplay === false) {
      const lease = heldLeaseId;
      heldLeaseId = null;
      generation += 1;
      clearRetryTimer();
      clearPauseTimer();
      clearLeaseRenew();
      abortActive();
      teardownMedia();
      lineIndex = null;
      lineCount = null;
      expiresAt = null;
      setStatus('idle');
      clearPositionState();
      emit();
      await releaseLeaseSafe(lease, false);
      return;
    }

    await beginAttempt({
      item,
      streamId: currentStreamId,
      leaseId: reuseLease,
      preserveRetry: false,
    });
  }

  async function play() {
    if (destroyed) return;
    if (!current) {
      if (!queue.length) return;
      const targetIndex = index >= 0 && index < queue.length ? index : 0;
      current = queue[targetIndex];
      index = targetIndex;
      currentStreamId = chooseStreamId(current);
      resetPositionForItem(current);
      updateMediaMetadata();
      emit();
    }
    if (status === 'playing' || status === 'buffering' || status === 'reconnecting') return;
    if (status === 'unsupported') return;

    if (isSeekableMusic()) {
      const durationValue = effectiveDuration();
      if (durationValue !== null && durationValue > 0 && currentTime >= durationValue - 0.25) {
        currentTime = 0;
        pendingSeek = 0;
        if (audio && mediaReady) {
          try {
            audio.currentTime = 0;
          } catch {
            /* loadedmetadata will apply the pending seek */
          }
        }
      }
    }

    if (status === 'paused' && mediaReady && audio) {
      clearPauseTimer();
      const gen = ++generation;
      abortActive();
      retryCount = 0;
      failureHandledGeneration = -1;
      reportedGeneration = -1;
      if (isSeekableMusic()) {
        applyPendingSeek(audio);
      }
      setStatus('buffering');
      if (isSeekableMusic()) updatePositionState();
      emit();
      bindAudio(gen);
      await playAudio(gen);
      return;
    }

    await beginAttempt({
      item: current,
      streamId: currentStreamId || chooseStreamId(current),
      leaseId: heldLeaseId,
      preserveRetry: false,
    });
  }

  async function pause() {
    if (destroyed || !current) return;
    if (status === 'idle' || status === 'paused' || status === 'unsupported') return;
    readTimeFromAudio();
    const wasPlaying = status === 'playing';
    generation += 1;
    abortActive();
    clearRetryTimer();
    clearLeaseRenew();
    if (wasPlaying && mediaReady && audio) {
      try {
        audio.pause?.();
      } catch {
        /* ignore */
      }
    } else {
      if (isSeekableMusic() && currentTime > 0) pendingSeek = currentTime;
      teardownMedia();
    }
    setStatus('paused');
    clearPositionState();
    emit();
    schedulePauseRelease();
  }

  async function stop(stopOptions = {}) {
    if (destroyed) return;
    const stopOpts = isObject(stopOptions) ? stopOptions : {};
    generation += 1;
    clearRetryTimer();
    clearPauseTimer();
    clearLeaseRenew();
    abortActive();
    teardownMedia();
    positionItemId = current ? current.id : '';
    currentTime = 0;
    pendingSeek = isSeekableMusic() ? 0 : null;
    clearPositionState();
    const lease = heldLeaseId;
    heldLeaseId = null;
    lineIndex = null;
    lineCount = null;
    expiresAt = null;
    retryCount = 0;
    setStatus('idle');
    emit();
    await releaseLeaseSafe(lease, stopOpts.keepalive === true);
  }

  async function moveQueue(delta) {
    if (destroyed || queue.length === 0) return;
    let base = index;
    if (current) {
      const found = queue.findIndex(item => item.id === current.id);
      if (found >= 0) base = found;
    }
    let target;
    if (base < 0) target = delta > 0 ? 0 : queue.length - 1;
    else if (shuffle && delta > 0 && queue.length > 1) {
      target = chooseShuffleIndex(base, true);
      if (target < 0) return;
    }
    else target = (base + delta + queue.length) % queue.length;
    await playQueueIndex(target, { preserveShuffle: shuffle, streamId: currentStreamId });
  }

  async function next() {
    await moveQueue(1);
  }

  async function previous() {
    await moveQueue(-1);
  }

  async function selectStream(streamId) {
    if (destroyed || !current) return;
    const id = cleanText(streamId);
    if (!id || !current.streams.some(stream => stream.id === id)) return;
    const reuseLease = heldLeaseId;
    currentStreamId = id;
    retryCount = 0;
    await beginAttempt({
      item: current,
      streamId: id,
      leaseId: reuseLease,
      preserveRetry: false,
    });
  }

  async function retry() {
    if (destroyed || !current) return;
    retryCount = 0;
    await beginAttempt({
      item: current,
      streamId: currentStreamId || chooseStreamId(current),
      leaseId: heldLeaseId,
      preserveRetry: false,
      startStatus: 'reconnecting',
    });
  }

  async function suspendForVideo() {
    if (destroyed) return;
    readTimeFromAudio();
    if (isSeekableMusic() && currentTime > 0) pendingSeek = currentTime;
    generation += 1;
    clearRetryTimer();
    clearPauseTimer();
    clearLeaseRenew();
    abortActive();
    teardownMedia();
    clearPositionState();
    const lease = heldLeaseId;
    heldLeaseId = null;
    lineIndex = null;
    lineCount = null;
    expiresAt = null;
    retryCount = 0;
    setStatus(current && status !== 'idle' ? 'paused' : 'idle');
    emit();
    await releaseLeaseSafe(lease, false);
  }

  function destroy(destroyOptions = {}) {
    if (destroyPromise) return destroyPromise;
    const destroyOpts = isObject(destroyOptions) ? destroyOptions : {};
    destroyed = true;
    generation += 1;
    clearRetryTimer();
    clearPauseTimer();
    clearLeaseRenew();
    abortActive();
    teardownMedia();
    const lease = heldLeaseId;
    heldLeaseId = null;
    queue = [];
    index = -1;
    current = null;
    currentStreamId = '';
    positionItemId = '';
    currentTime = 0;
    pendingSeek = null;
    resetShuffleCycle(-1);
    lineIndex = null;
    lineCount = null;
    expiresAt = null;
    retryCount = 0;
    setStatus('idle');
    clearPositionState();
    updateMediaMetadata();
    listeners.clear();
    try {
      if (audio && typeof audio.remove === 'function' && audio.isConnected) audio.remove();
    } catch {
      /* detached audio needs no DOM cleanup */
    }
    destroyPromise = releaseLeaseSafe(lease, destroyOpts.keepalive === true);
    return destroyPromise;
  }

  function setVolume(value) {
    const next = Number(value);
    if (!Number.isFinite(next)) return;
    volume = Math.min(1, Math.max(0, next));
    if (audio) {
      try {
        audio.volume = volume;
      } catch {
        /* ignore */
      }
    }
    emit();
  }

  function setMuted(value) {
    muted = Boolean(value);
    if (audio) {
      try {
        audio.muted = muted;
      } catch {
        /* ignore */
      }
    }
    emit();
  }

  function seek(seconds) {
    if (destroyed || !current || !isSeekableMusic()) return false;
    const durationValue = effectiveDuration();
    if (durationValue === null || durationValue <= 0) return false;
    const number = Number(seconds);
    if (!Number.isFinite(number)) return false;
    const next = clampTime(number, durationValue);
    currentTime = next;
    if (audio && mediaReady) {
      try {
        audio.currentTime = next;
        pendingSeek = null;
      } catch {
        pendingSeek = next;
      }
    } else {
      pendingSeek = next;
    }
    updatePositionState();
    emit();
    return true;
  }

  function setRepeat(value) {
    const next = normalizeRepeat(value);
    if (next === repeat) return repeat;
    repeat = next;
    emit();
    return repeat;
  }

  function setShuffle(value) {
    const next = value === true;
    if (next === shuffle) return shuffle;
    shuffle = next;
    resetShuffleCycle(index);
    emit();
    return shuffle;
  }

  return {
    subscribe,
    getState,
    setQueue,
    playItem,
    play,
    pause,
    stop,
    next,
    previous,
    selectStream,
    retry,
    suspendForVideo,
    destroy,
    setVolume,
    setMuted,
    seek,
    setRepeat,
    setShuffle,
  };
}
