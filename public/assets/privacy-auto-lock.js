const AUTO_LOCK_KEY_PREFIX = 'mytv.privacy.auto-lock.v1.';

export function createPrivacyAutoLockPreference(storage, userId) {
  const normalizedUserId = typeof userId === 'string' ? userId.trim() : '';
  const key = normalizedUserId ? AUTO_LOCK_KEY_PREFIX + encodeURIComponent(normalizedUserId) : '';
  let enabled = true;

  if (key && storage && typeof storage.getItem === 'function') {
    try {
      const stored = storage.getItem(key);
      if (stored === '0') enabled = false;
      else if (stored === '1') enabled = true;
    } catch { /* Storage access can be unavailable in restricted browser contexts. */ }
  }

  return {
    key,
    get: () => enabled,
    set(value) {
      if (typeof value !== 'boolean') return false;
      enabled = value;
      if (!key || !storage || typeof storage.setItem !== 'function') return false;
      try {
        storage.setItem(key, value ? '1' : '0');
        return true;
      } catch {
        return false;
      }
    },
    sync(stored) {
      if (stored === '0') enabled = false;
      else if (stored === '1') enabled = true;
    },
  };
}

export function bindPrivacyLockLifecycle({doc, win, isAutoLockEnabled, lock}) {
  const cleanups = [];
  const listen = (target, type, handler) => {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler);
    cleanups.push(() => target.removeEventListener?.(type, handler));
  };
  const onBlur = () => {
    if (isAutoLockEnabled()) lock('blur');
  };
  const onVisibility = () => {
    let hidden = false;
    try { hidden = Boolean(doc && (doc.hidden || doc.visibilityState === 'hidden')); } catch { /* ignore */ }
    if (hidden && isAutoLockEnabled()) lock('visibility');
  };

  listen(win, 'blur', onBlur);
  listen(doc, 'visibilitychange', onVisibility);
  listen(win, 'pagehide', () => lock('pagehide'));
  listen(win, 'beforeunload', () => lock('beforeunload'));

  return () => {
    for (const cleanup of cleanups.splice(0)) {
      try { cleanup(); } catch { /* ignore detached event targets */ }
    }
  };
}
