// Page-local playback baseline for normal (non-private) playback experiments.
// The module keeps only numeric aggregates in memory. It never persists data,
// performs network I/O, or reads media addresses and content identifiers.

const PLAYBACK_KINDS = ['vod', 'hpp', 'live'];
const PERCENTILE_SAMPLE_LIMIT = 4096;

function emptyBucket() {
  return {
    startup: {
      successes: 0,
      failures: 0,
      totalMs: 0,
      minMs: null,
      maxMs: null,
      samples: [],
    },
    firstFrame: {
      count: 0,
      totalMs: 0,
      minMs: null,
      maxMs: null,
      samples: [],
    },
    stalls: {
      count: 0,
      recovered: 0,
      timed: 0,
      totalMs: 0,
      minMs: null,
      maxMs: null,
      samples: [],
    },
    failures: {
      startup: 0,
      playback: 0,
    },
    recoveries: {
      stalls: 0,
      failures: 0,
    },
  };
}

function emptyBaseline() {
  return {
    total: emptyBucket(),
    byKind: {
      vod: emptyBucket(),
      hpp: emptyBucket(),
      live: emptyBucket(),
    },
  };
}

let baseline = emptyBaseline();
let baselineEpoch = 0;

function clockMs() {
  const performanceApi = globalThis.performance;
  if (performanceApi && typeof performanceApi.now === 'function') {
    return performanceApi.now();
  }
  return Date.now();
}

function durationMs(startedAt, endedAt = clockMs()) {
  const value = Number(endedAt - startedAt);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function roundOne(value) {
  return Math.round(value * 10) / 10;
}

function roundFour(value) {
  return Math.round(value * 10000) / 10000;
}

function pushSample(samples, value) {
  if (samples.length >= PERCENTILE_SAMPLE_LIMIT) samples.shift();
  samples.push(value);
}

function percentile(sortedSamples, fraction) {
  if (!sortedSamples.length) return null;
  const position = (sortedSamples.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sortedSamples[lower];
  const interpolated = sortedSamples[lower] +
    (sortedSamples[upper] - sortedSamples[lower]) * (position - lower);
  return roundOne(interpolated);
}

function summarizeTiming(samples, totalMs, count, minMs, maxMs) {
  const sorted = samples.slice().sort((left, right) => left - right);
  return {
    totalMs,
    averageMs: count ? roundOne(totalMs / count) : null,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    minMs,
    maxMs,
  };
}

function summarizeBucket(bucket) {
  const attempts = bucket.startup.successes + bucket.startup.failures;
  const failureCount = bucket.failures.startup + bucket.failures.playback;
  const recoveryCount = bucket.recoveries.stalls + bucket.recoveries.failures;
  const startupTiming = summarizeTiming(
    bucket.startup.samples,
    bucket.startup.totalMs,
    bucket.startup.successes,
    bucket.startup.minMs,
    bucket.startup.maxMs,
  );
  const stallTiming = summarizeTiming(
    bucket.stalls.samples,
    bucket.stalls.totalMs,
    bucket.stalls.timed,
    bucket.stalls.minMs,
    bucket.stalls.maxMs,
  );
  return {
    startup: {
      attempts,
      successes: bucket.startup.successes,
      failures: bucket.startup.failures,
      successRate: attempts ? roundFour(bucket.startup.successes / attempts) : null,
      ...startupTiming,
    },
    firstFrame: {
      count: bucket.firstFrame.count,
      ...summarizeTiming(bucket.firstFrame.samples, bucket.firstFrame.totalMs,
        bucket.firstFrame.count, bucket.firstFrame.minMs, bucket.firstFrame.maxMs),
    },
    stalls: {
      count: bucket.stalls.count,
      recovered: bucket.stalls.recovered,
      unrecovered: Math.max(0, bucket.stalls.count - bucket.stalls.recovered),
      recoveryRate: bucket.stalls.count
        ? roundFour(bucket.stalls.recovered / bucket.stalls.count)
        : null,
      durationSamples: bucket.stalls.timed,
      ...stallTiming,
    },
    failures: {
      count: failureCount,
      startup: bucket.failures.startup,
      playback: bucket.failures.playback,
      recoveryRate: failureCount
        ? roundFour(bucket.recoveries.failures / failureCount)
        : null,
    },
    recoveries: {
      count: recoveryCount,
      stalls: bucket.recoveries.stalls,
      failures: bucket.recoveries.failures,
    },
  };
}

function isPrivateMarker(value) {
  if (value === undefined || value === null || value === false) return false;
  if (value === true) return true;
  const normalized = String(value).trim().toLowerCase();
  return normalized !== '0' && normalized !== 'false';
}

function isPrivateVideo(video) {
  try {
    if (isPrivateMarker(video.dataset && video.dataset.privateMedia)) return true;
    if (typeof video.getAttribute === 'function' &&
        isPrivateMarker(video.getAttribute('data-private-media'))) {
      return true;
    }
    if (typeof video.closest === 'function') {
      const owner = video.closest('[data-private-media]');
      if (owner) {
        let marker;
        if (typeof owner.getAttribute === 'function') {
          marker = owner.getAttribute('data-private-media');
        }
        if (marker === undefined || marker === null) {
          marker = owner.dataset && owner.dataset.privateMedia;
        }
        if (marker === undefined || marker === null || isPrivateMarker(marker)) return true;
      }
    }
    return false;
  } catch {
    // Privacy inspection failures must never enable collection.
    return true;
  }
}

function isPaused(video) {
  return video.paused === true;
}

function isSeeking(video) {
  return video.seeking === true;
}

function isEnded(video) {
  return video.ended === true;
}

function isActivelyPlaying(video) {
  return !isPaused(video) && !isEnded(video) &&
    Number.isFinite(Number(video.readyState)) && Number(video.readyState) >= 3;
}

function updateBoth(kind, update) {
  update(baseline.total);
  update(baseline.byKind[kind]);
}

function recordStartupSuccess(kind, elapsedMs) {
  const value = Math.max(0, Math.round(elapsedMs));
  updateBoth(kind, bucket => {
    bucket.startup.successes += 1;
    bucket.startup.totalMs += value;
    bucket.startup.minMs = bucket.startup.minMs === null
      ? value
      : Math.min(bucket.startup.minMs, value);
    bucket.startup.maxMs = bucket.startup.maxMs === null
      ? value
      : Math.max(bucket.startup.maxMs, value);
    pushSample(bucket.startup.samples, value);
  });
}

function recordStartupFailure(kind) {
  updateBoth(kind, bucket => {
    bucket.startup.failures += 1;
  });
}

function recordFirstFrame(kind, elapsedMs) {
  updateBoth(kind, bucket => {
    const frame = bucket.firstFrame;
    frame.count += 1;
    frame.totalMs += elapsedMs;
    frame.minMs = frame.minMs === null ? elapsedMs : Math.min(frame.minMs, elapsedMs);
    frame.maxMs = frame.maxMs === null ? elapsedMs : Math.max(frame.maxMs, elapsedMs);
    pushSample(frame.samples, elapsedMs);
  });
}

function recordStallStart(kind) {
  updateBoth(kind, bucket => {
    bucket.stalls.count += 1;
  });
}

function undoStallStart(kind) {
  updateBoth(kind, bucket => {
    bucket.stalls.count = Math.max(0, bucket.stalls.count - 1);
  });
}

function recordStallEnd(kind, elapsedMs, recovered) {
  const value = Math.max(0, Math.round(elapsedMs));
  updateBoth(kind, bucket => {
    bucket.stalls.timed += 1;
    bucket.stalls.totalMs += value;
    bucket.stalls.minMs = bucket.stalls.minMs === null
      ? value
      : Math.min(bucket.stalls.minMs, value);
    bucket.stalls.maxMs = bucket.stalls.maxMs === null
      ? value
      : Math.max(bucket.stalls.maxMs, value);
    pushSample(bucket.stalls.samples, value);
    if (recovered) bucket.stalls.recovered += 1;
  });
  if (recovered) {
    updateBoth(kind, bucket => {
      bucket.recoveries.stalls += 1;
    });
  }
}

function recordFailure(kind, phase) {
  updateBoth(kind, bucket => {
    if (phase === 'startup') bucket.failures.startup += 1;
    else bucket.failures.playback += 1;
  });
}

function recordFailureRecovery(kind) {
  updateBoth(kind, bucket => {
    bucket.recoveries.failures += 1;
  });
}

/**
 * Observe one normal playback element. Only `vod`, `hpp` and `live` are
 * supported. Privacy-marked media is refused without registering listeners.
 * The returned cleanup function is idempotent and releases every listener.
 */
export function observePlayback(video, kind) {
  if (!PLAYBACK_KINDS.includes(kind)) {
    throw new TypeError('observePlayback: kind 必须为 vod、hpp 或 live');
  }
  if (!video || typeof video.addEventListener !== 'function' ||
      typeof video.removeEventListener !== 'function') {
    throw new TypeError('observePlayback: video 需要支持 addEventListener/removeEventListener');
  }
  if (isPrivateVideo(video)) return () => {};

  let epoch = baselineEpoch;
  let phase = isActivelyPlaying(video) ? 'playing' : 'starting';
  let attemptStartedAt = clockMs();
  let loadStarted = false;
  let playRequested = false;
  let pausedDuringStartup = false;
  let attemptHadPlayback = phase === 'playing';
  let failureReportedThisAttempt = false;
  let failureActive = false;
  let stallStartedAt = null;
  let disposed = false;
  let frameHandle = null;
  let frameGeneration = 0;
  let frameObserved = false;

  function clearFrameRequest() {
    frameGeneration += 1;
    if (frameHandle === null) return;
    try { video.cancelVideoFrameCallback?.(frameHandle); } catch { /* Best-effort cleanup. */ }
    frameHandle = null;
  }

  function requestFirstFrame() {
    if (frameHandle !== null || frameObserved || typeof video.requestVideoFrameCallback !== 'function') return;
    const frameEpoch = epoch;
    const generation = frameGeneration;
    try {
      frameHandle = video.requestVideoFrameCallback((now, metadata) => {
        if (disposed || frameEpoch !== baselineEpoch || generation !== frameGeneration) return;
        frameHandle = null;
        if (isPaused(video)) return;
        frameObserved = true;
        const presented = Number.isFinite(metadata?.presentationTime) ? metadata.presentationTime : now;
        recordFirstFrame(kind, durationMs(attemptStartedAt, presented));
      });
    } catch { /* Some media implementations cannot register frame callbacks. */ }
  }

  function beginAttempt(startedAt) {
    clearFrameRequest();
    frameObserved = false;
    phase = 'starting';
    attemptStartedAt = startedAt;
    loadStarted = false;
    playRequested = false;
    pausedDuringStartup = false;
    attemptHadPlayback = false;
    failureReportedThisAttempt = false;
  }

  function syncEpoch() {
    if (epoch === baselineEpoch) return;
    // A reset starts a new measurement window. Drop cross-window fragments so
    // the new baseline never receives an orphaned recovery or duration.
    epoch = baselineEpoch;
    clearFrameRequest();
    stallStartedAt = null;
    failureActive = false;
    failureReportedThisAttempt = false;
    if (phase === 'starting') {
      phase = 'idle';
      attemptHadPlayback = false;
      loadStarted = false;
      playRequested = false;
      pausedDuringStartup = false;
    }
  }

  function finishActiveStall(endedAt, recovered) {
    if (stallStartedAt === null) return;
    const elapsed = durationMs(stallStartedAt, endedAt);
    stallStartedAt = null;
    recordStallEnd(kind, elapsed, recovered);
  }

  function onLoadStart() {
    if (disposed) return;
    syncEpoch();
    const at = clockMs();
    if (phase === 'starting') {
      if (!loadStarted && !playRequested) attemptStartedAt = at;
      loadStarted = true;
      return;
    }
    if (stallStartedAt !== null) finishActiveStall(at, false);
    beginAttempt(at);
    loadStarted = true;
  }

  function onEmptied() {
    if (disposed) return;
    syncEpoch();
    const at = clockMs();
    if (stallStartedAt !== null) finishActiveStall(at, false);
    beginAttempt(at);
  }

  function onPlay() {
    if (disposed) return;
    syncEpoch();
    const at = clockMs();
    if (phase === 'idle' || (phase === 'playing' && isEnded(video))) {
      beginAttempt(at);
      playRequested = true;
      requestFirstFrame();
      return;
    }
    if (phase === 'playing' && !frameObserved) {
      attemptStartedAt = at;
      requestFirstFrame();
      return;
    }
    if (phase !== 'starting') return;
    if (!loadStarted && !playRequested) attemptStartedAt = at;
    if (pausedDuringStartup) {
      attemptStartedAt = at;
      pausedDuringStartup = false;
    }
    playRequested = true;
    requestFirstFrame();
  }

  function onPlaying() {
    if (disposed) return;
    syncEpoch();
    const at = clockMs();
    const stalled = stallStartedAt !== null;
    const filteredRecovery = isPaused(video) || isSeeking(video);

    if (phase === 'starting') {
      recordStartupSuccess(kind, durationMs(attemptStartedAt, at));
    }
    if (stalled) finishActiveStall(at, !filteredRecovery);
    if (failureActive && !filteredRecovery) {
      recordFailureRecovery(kind);
      failureActive = false;
    }

    phase = 'playing';
    attemptHadPlayback = true;
    failureReportedThisAttempt = false;
  }

  function onBuffering() {
    if (disposed) return;
    syncEpoch();
    if (phase !== 'playing' || isPaused(video) || isSeeking(video) || isEnded(video)) return;
    if (stallStartedAt !== null) return;
    stallStartedAt = clockMs();
    recordStallStart(kind);
  }

  function onTimeUpdate() {
    if (disposed) return;
    syncEpoch();
    if (stallStartedAt === null) return;
    if (isPaused(video) || isSeeking(video)) {
      finishActiveStall(clockMs(), false);
      return;
    }
    // A time update proves playback kept advancing (for example a background
    // `stalled` signal while the forward buffer still covered playback).
    stallStartedAt = null;
    undoStallStart(kind);
  }

  function onPause() {
    if (disposed) return;
    syncEpoch();
    clearFrameRequest();
    if (stallStartedAt !== null) finishActiveStall(clockMs(), false);
    if (phase === 'starting') pausedDuringStartup = true;
  }

  function onSeeking() {
    if (disposed) return;
    syncEpoch();
    if (stallStartedAt !== null) finishActiveStall(clockMs(), false);
  }

  function onEnded() {
    if (disposed) return;
    syncEpoch();
    clearFrameRequest();
    if (stallStartedAt !== null) finishActiveStall(clockMs(), false);
    phase = 'idle';
    attemptHadPlayback = false;
    failureReportedThisAttempt = false;
  }

  function onError() {
    if (disposed) return;
    syncEpoch();
    clearFrameRequest();
    const at = clockMs();
    if (stallStartedAt !== null) finishActiveStall(at, false);
    if (!failureReportedThisAttempt) {
      const failurePhase = attemptHadPlayback || phase === 'playing' ? 'playback' : 'startup';
      if (failurePhase === 'startup') recordStartupFailure(kind);
      recordFailure(kind, failurePhase);
      failureReportedThisAttempt = true;
      failureActive = true;
    }
    phase = 'idle';
    attemptHadPlayback = false;
  }

  const listeners = [
    ['loadstart', onLoadStart],
    ['emptied', onEmptied],
    ['play', onPlay],
    ['playing', onPlaying],
    ['waiting', onBuffering],
    ['stalled', onBuffering],
    ['timeupdate', onTimeUpdate],
    ['pause', onPause],
    ['seeking', onSeeking],
    ['ended', onEnded],
    ['error', onError],
  ];

  for (const [type, listener] of listeners) video.addEventListener(type, listener);

  return function cleanupPlaybackBaseline() {
    if (disposed) return;
    disposed = true;
    clearFrameRequest();
    for (const [type, listener] of listeners) video.removeEventListener(type, listener);
    if (stallStartedAt !== null && epoch === baselineEpoch) {
      finishActiveStall(clockMs(), false);
    } else {
      stallStartedAt = null;
    }
  };
}

/** Return an isolated snapshot of the current page-local aggregates. */
export function getPlaybackBaseline() {
  return {
    ...summarizeBucket(baseline.total),
    byKind: {
      vod: summarizeBucket(baseline.byKind.vod),
      hpp: summarizeBucket(baseline.byKind.hpp),
      live: summarizeBucket(baseline.byKind.live),
    },
  };
}

/** Clear all in-memory aggregates; active observers keep their listeners. */
export function resetPlaybackBaseline() {
  baseline = emptyBaseline();
  baselineEpoch += 1;
}
