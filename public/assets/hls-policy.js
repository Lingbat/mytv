export const VIDEO_PRELOAD_MODE_KEY = 'mytv.videoPreloadMode';

/** The browser preference is optional and storage can be unavailable. */
export function videoPreloadMode(mode) {
  if (mode === undefined) {
    try { mode = globalThis.localStorage?.getItem(VIDEO_PRELOAD_MODE_KEY); } catch { /* storage disabled */ }
  }
  return mode === 'save-data' || mode === 'smooth' ? mode : 'balanced';
}

// Snapshot preferences and network hints for each new HLS instance.
export function hlsPolicy({ live = false, target = 24, warm = false, preloadMode } = {}, device = globalThis.navigator) {
  const connection = device?.connection;
  const limited = Boolean(videoPreloadMode(preloadMode) === 'save-data' ||
    connection?.saveData || ['slow-2g', '2g'].includes(connection?.effectiveType)
    || (device?.deviceMemory > 0 && device.deviceMemory <= 2));
  const mobile = connection?.type === 'cellular' || connection?.effectiveType === '3g';
  const requested = live ? 30 : Number.isFinite(target) ? Math.round(target) : 24;
  const seconds = Math.max(12, Math.min(requested, limited ? 12 : mobile ? 18 : 36));
  return {
    lowLatencyMode: live && !limited,
    maxBufferLength: seconds,
    maxMaxBufferLength: Math.min(60, seconds * 2),
    // HLS.js uses this byte budget to derive the buffering horizon.
    maxBufferSize: (limited ? 12 : mobile ? 24 : 48) * 1024 * 1024,
    backBufferLength: limited ? 12 : mobile ? 18 : live ? 60 : 30,
    capLevelToPlayerSize: true,
    startFragPrefetch: !limited && !warm,
    ...(live ? {
      liveSyncDurationCount: 3,
      liveMaxLatencyDurationCount: 6,
      maxLiveSyncPlaybackRate: limited ? 1 : 1.05,
    } : {}),
  };
}
