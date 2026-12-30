// Local-only 0.17.2 product integration entry for the loopback direct-pilot
// fixture. Both feature flags are independent and default to off.

import { mountLivePilot } from './app-live.js';

const defaultLoadMatrixModule = () => import('./app-matrix.js');

function mountAdminEntry({ doc, win, loadMatrixModule }) {
  const loader = typeof loadMatrixModule === 'function' ? loadMatrixModule : defaultLoadMatrixModule;
  let disposed = false;
  let observer = null;
  let matrixButton = null;
  let ownsButton = false;
  let matrixCleanup = null;
  let matrixRoot = null;
  let matrixBusy = false;
  let generation = 0;

  function findAdmin() {
    const panel = doc.getElementById('admin-panel');
    if (!panel) return null;
    return { panel, root: panel.parentElement || panel };
  }

  function removeElement(button) {
    if (!button) return;
    if (typeof button.remove === 'function') {
      try { button.remove(); return; } catch { /* fall through */ }
    }
    if (button.parentNode) {
      try { button.parentNode.removeChild(button); } catch { /* ignore */ }
    }
  }

  function removeButton() {
    const button = matrixButton;
    const owned = ownsButton;
    matrixButton = null;
    ownsButton = false;
    if (!owned) return;
    removeElement(button);
  }

  function findNativeEntry(root) {
    const nav = root && typeof root.querySelector === 'function' ? root.querySelector('.admin-nav') : null;
    if (!nav || typeof nav.querySelector !== 'function') return null;
    const entry = nav.querySelector('[id="pilot-matrix-open"]');
    return entry && entry !== matrixButton ? entry : null;
  }

  function runMatrixCleanup() {
    const fn = matrixCleanup;
    matrixCleanup = null;
    matrixRoot = null;
    generation += 1;
    matrixBusy = false;
    if (matrixButton) {
      try { matrixButton.setAttribute('aria-expanded', 'false'); } catch { /* ignore */ }
    }
    if (typeof fn !== 'function') return undefined;
    try {
      return fn();
    } catch {
      return undefined;
    }
  }

  async function openMatrix() {
    if (disposed || matrixBusy) return;
    if (matrixCleanup && matrixRoot && matrixRoot.isConnected) return;
    const admin = findAdmin();
    if (!admin) return;
    const root = admin.root;
    matrixBusy = true;
    const gen = ++generation;
    if (matrixButton) {
      try {
        matrixButton.setAttribute('aria-busy', 'true');
        matrixButton.disabled = true;
      } catch { /* ignore */ }
    }
    try {
      const mod = await loader();
      if (disposed || gen !== generation) return;
      const current = findAdmin();
      if (!current || current.root !== root || !root.isConnected) return;
      const mount = mod && mod.mountAdminMatrix;
      if (typeof mount !== 'function') throw new Error('mount_admin_matrix_missing');
      const cleanup = mount(root);
      if (disposed || gen !== generation || !root.isConnected) {
        if (typeof cleanup === 'function') {
          try { cleanup(); } catch { /* late cleanup */ }
        }
        return;
      }
      matrixCleanup = typeof cleanup === 'function' ? cleanup : null;
      matrixRoot = root;
      const nativeEntry = findNativeEntry(root);
      if (nativeEntry) {
        const fallback = ownsButton ? matrixButton : null;
        matrixButton = nativeEntry;
        ownsButton = false;
        if (fallback) removeElement(fallback);
        if (typeof nativeEntry.click === 'function') {
          try { nativeEntry.click(); } catch { /* ignore */ }
        }
      } else if (matrixButton) {
        matrixButton.setAttribute('aria-expanded', 'true');
        delete matrixButton.dataset.state;
        matrixButton.title = '直连兼容矩阵已打开';
      }
    } catch {
      if (!disposed && gen === generation && matrixButton) {
        if (matrixButton.dataset) matrixButton.dataset.state = 'error';
        matrixButton.title = '兼容矩阵暂不可用，可再次点击重试';
      }
    } finally {
      if (gen === generation) {
        matrixBusy = false;
        if (matrixButton) {
          try {
            matrixButton.removeAttribute('aria-busy');
            matrixButton.disabled = false;
          } catch { /* ignore */ }
        }
      }
    }
  }

  function createButton(admin) {
    const button = doc.createElement('button');
    button.setAttribute('type', 'button');
    button.setAttribute('id', 'pilot-matrix-open');
    button.setAttribute('class', 'btn btn-soft');
    button.setAttribute('data-pilot-matrix-open', '1');
    button.setAttribute('aria-label', '打开直连兼容矩阵');
    button.setAttribute('aria-expanded', 'false');
    button.textContent = '兼容矩阵';
    button.addEventListener('click', () => { void openMatrix(); });

    const head = (admin.root.parentElement && admin.root.parentElement.querySelector &&
      admin.root.parentElement.querySelector('.admin-head')) ||
      (doc.querySelector && doc.querySelector('.admin-head'));
    if (head && typeof head.append === 'function') head.append(button);
    else if (admin.root.parentElement && typeof admin.root.parentElement.insertBefore === 'function') {
      admin.root.parentElement.insertBefore(button, admin.root);
    } else admin.root.append(button);
    matrixButton = button;
    ownsButton = true;
  }

  function reconcile() {
    if (disposed) return;
    const admin = findAdmin();
    if (!admin) {
      const adminPage = doc.querySelector && doc.querySelector('.admin-page');
      if (matrixCleanup && adminPage) return;
      runMatrixCleanup();
      removeButton();
      return;
    }
    if (matrixRoot && (matrixRoot !== admin.root || !matrixRoot.isConnected)) {
      runMatrixCleanup();
    }
    if (matrixCleanup && matrixRoot === admin.root) {
      const nativeEntry = findNativeEntry(admin.root);
      if (nativeEntry) {
        if (matrixButton && ownsButton) removeElement(matrixButton);
        matrixButton = nativeEntry;
        ownsButton = false;
        return;
      }
    }
    if (!matrixButton || !matrixButton.isConnected) {
      removeButton();
      createButton(admin);
    }
  }

  const winListeners = [];
  function addWinListener(type, handler) {
    if (!win || typeof win.addEventListener !== 'function') return;
    win.addEventListener(type, handler);
    winListeners.push({ type, handler });
  }
  addWinListener('popstate', reconcile);
  addWinListener('hashchange', reconcile);

  reconcile();

  const Observer = (win && win.MutationObserver) || globalThis.MutationObserver;
  if (typeof Observer === 'function') {
    const target = doc.body || doc.documentElement || doc;
    if (target) {
      try {
        observer = new Observer(() => reconcile());
        observer.observe(target, { childList: true, subtree: true });
      } catch {
        observer = null;
      }
    }
  }

  function cleanup() {
    if (disposed) return Promise.resolve();
    disposed = true;
    if (observer) {
      try { observer.disconnect(); } catch { /* ignore */ }
      observer = null;
    }
    for (const entry of winListeners) {
      try {
        if (win && typeof win.removeEventListener === 'function') {
          win.removeEventListener(entry.type, entry.handler);
        }
      } catch { /* ignore */ }
    }
    winListeners.length = 0;
    const pending = runMatrixCleanup();
    removeButton();
    return pending && typeof pending.then === 'function'
      ? pending.then(() => undefined, () => undefined)
      : Promise.resolve();
  }

  return cleanup;
}

export function mountAppPilot(options = {}) {
  const config = options && typeof options === 'object' ? options : {};
  const adminMatrix = config.adminMatrix === true;
  const directLive = config.directLive === true;
  if (!adminMatrix && !directLive) {
    return function noopCleanup() { return Promise.resolve(); };
  }
  const doc = config.document || globalThis.document || null;
  if (!doc) return function noopCleanup() { return Promise.resolve(); };
  const win = config.window || doc.defaultView || globalThis.window || null;

  const cleanups = [];
  if (directLive) {
    const liveCleanup = mountLivePilot({
      document: doc,
      window: win,
      mediaOrigin: config.mediaOrigin,
      csrf: config.csrf,
      Hls: config.Hls,
      createPlayer: config.createPlayer,
    });
    if (typeof liveCleanup === 'function') cleanups.push(liveCleanup);
  }
  if (adminMatrix) {
    cleanups.push(mountAdminEntry({ doc, win, loadMatrixModule: config.loadMatrixModule }));
  }

  let cleaned = false;
  return function cleanup() {
    if (cleaned) return Promise.resolve();
    cleaned = true;
    const pending = [];
    for (const fn of cleanups.slice().reverse()) {
      try {
        const result = fn();
        if (result && typeof result.then === 'function') pending.push(result.catch(() => undefined));
      } catch { /* ignore */ }
    }
    return Promise.all(pending).then(() => undefined);
  };
}
