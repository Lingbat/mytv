/* ==========================================================================
 * MyTV PWA 客户端 — 渐进增强，不依赖任何外部库或网络资源
 *
 * - 仅在安全上下文注册 /sw.js（scope: /），失败不影响主应用。
 * - 捕获 beforeinstallprompt 后在顶栏提供“安装应用”入口；iOS 等没有该事件
 *   的浏览器不会显示无效按钮。appinstalled 后入口自动移除。
 * - 发现 waiting 的新 Service Worker 时显示“新版本可用 / 刷新”提示，只有用户
 *   主动点击才会激活新版本并刷新一次，绝不自动刷新打断播放。
 * ========================================================================== */

const SW_URL = '/sw.js';
const SW_SCOPE = '/';
const SKIP_WAITING = { type: 'SKIP_WAITING' };
const STYLE_ID = 'mytv-pwa-styles';

let initialized = false;

/* 安装入口状态 */
let deferredPrompt = null;
let installObserver = null;
let installEntryQueued = false;

/* 更新提示状态 */
const trackedRegistrations = new WeakSet();
let updateRegistration = null;
let waitingWorker = null;
let updatePromptEl = null;
let updateRequested = false;
let reloadRequested = false;
let reloadTimer = 0;
let reloadDone = false;

/**
 * 在 app.js 启动时调用。可重复调用，只有第一次生效。
 */
export function initPwa() {
  if (initialized) return;
  initialized = true;
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  try {
    setupInstallPrompt();
  } catch (error) {
    // PWA 是渐进增强：安装入口失败不影响主应用。
  }
  try {
    setupServiceWorker();
  } catch (error) {
    // PWA 是渐进增强：注册失败不影响主应用。
  }
}

/* ------------------------------- 样式 ------------------------------- */

function installStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = [
    '.pwa-install-btn { display: inline-flex; align-items: center; gap: 6px; }',
    '.pwa-install-btn svg { flex: none; }',
    '.pwa-install-label { white-space: nowrap; }',
    '.pwa-install-btn[data-pwa-install="fab"] { position: fixed; left: 16px; bottom: 16px; z-index: 70; background: #101b25; box-shadow: 0 8px 22px rgba(0, 0, 0, 0.35); }',
    '.pwa-prompt { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }',
    '.pwa-prompt-text { flex: 1 1 120px; min-width: 0; }',
    '.pwa-prompt-actions { display: flex; gap: 6px; flex: none; }',
    '@media (max-width: 760px) {',
    '  .pwa-install-btn .pwa-install-label { display: none; }',
    '  .pwa-install-btn { padding: 6px 8px; }',
    '  .pwa-install-btn[data-pwa-install="fab"] { left: 12px; bottom: 12px; }',
    '}',
  ].join('\n');
  (document.head || document.documentElement).append(style);
}

/* ----------------------------- 安装入口 ----------------------------- */

function isStandalone() {
  try {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: minimal-ui)').matches ||
      window.navigator.standalone === true
    );
  } catch (error) {
    return false;
  }
}

function setupInstallPrompt() {
  window.addEventListener('beforeinstallprompt', (event) => {
    if (isStandalone()) return;
    // 阻止默认的迷你提示条，改用页面内的“安装应用”入口。
    event.preventDefault();
    deferredPrompt = event;
    ensureInstallEntry();
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    removeInstallEntry();
  });

  try {
    const media = window.matchMedia('(display-mode: standalone)');
    if (media && typeof media.addEventListener === 'function') {
      media.addEventListener('change', () => {
        if (isStandalone()) {
          deferredPrompt = null;
          removeInstallEntry();
        }
      });
    }
  } catch (error) {
    // 忽略 display-mode 监听失败。
  }
}

function createInstallButton(variant) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-ghost btn-sm pwa-install-btn';
  button.dataset.pwaInstall = variant;
  button.title = '将 MyTV 安装到当前设备';
  button.setAttribute('aria-label', '安装 MyTV 应用');

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M12 3v12m0 0 4-4m-4 4-4-4M5 21h14');
  svg.append(path);

  const label = document.createElement('span');
  label.className = 'pwa-install-label';
  label.textContent = '安装应用';

  button.append(svg, label);
  button.addEventListener('click', () => { void installApp(); });
  return button;
}

function ensureInstallEntry() {
  if (!deferredPrompt || isStandalone()) {
    removeInstallEntry();
    return;
  }
  installStyles();

  const topbarRight = document.querySelector('.topbar-right');
  if (topbarRight) {
    document.querySelectorAll('[data-pwa-install="fab"]').forEach((node) => node.remove());
    if (!topbarRight.querySelector('[data-pwa-install]')) {
      const button = createInstallButton('topbar');
      const logout = topbarRight.querySelector('#logout-btn');
      topbarRight.insertBefore(button, logout || null);
    }
  } else if (!document.querySelector('[data-pwa-install="fab"]')) {
    // 登录页等没有顶栏的页面：放一个低调的浮动入口。
    document.body.append(createInstallButton('fab'));
  }
  watchForTopbar();
}

function removeInstallEntry() {
  document.querySelectorAll('[data-pwa-install]').forEach((node) => node.remove());
  stopWatchingTopbar();
}

function scheduleInstallEntry() {
  if (installEntryQueued) return;
  installEntryQueued = true;
  Promise.resolve().then(() => {
    installEntryQueued = false;
    if (deferredPrompt) ensureInstallEntry();
  });
}

function watchForTopbar() {
  if (installObserver || typeof MutationObserver !== 'function') return;
  installObserver = new MutationObserver(() => {
    if (!deferredPrompt) {
      stopWatchingTopbar();
      return;
    }
    scheduleInstallEntry();
  });
  if (document.body) {
    installObserver.observe(document.body, { childList: true, subtree: true });
  }
}

function stopWatchingTopbar() {
  if (installObserver) {
    installObserver.disconnect();
    installObserver = null;
  }
  installEntryQueued = false;
}

async function installApp() {
  const prompt = deferredPrompt;
  if (!prompt) {
    removeInstallEntry();
    return;
  }
  // beforeinstallprompt 事件只能 prompt 一次，用后即弃。
  deferredPrompt = null;
  document.querySelectorAll('[data-pwa-install]').forEach((button) => {
    button.disabled = true;
  });
  try {
    prompt.prompt();
    await prompt.userChoice;
  } catch (error) {
    // 用户取消或浏览器拒绝：若浏览器再次触发 beforeinstallprompt 会重新出现入口。
  } finally {
    removeInstallEntry();
  }
}

/* ----------------------- Service Worker 注册 ----------------------- */

function setupServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (window.isSecureContext !== true) return;

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // 只有用户点击了“刷新”才重新加载；其他标签页触发的激活不会影响当前页面。
    if (!reloadRequested) return;
    reloadOnce();
  });

  const start = () => {
    void registerServiceWorker();
  };
  if (document.readyState === 'complete') start();
  else window.addEventListener('load', start, { once: true });
}

async function registerServiceWorker() {
  let registration;
  try {
    registration = await navigator.serviceWorker.register(SW_URL, { scope: SW_SCOPE });
  } catch (error) {
    // 注册失败（隐私模式、CSP、网络等）时保持原应用可用。
    return;
  }
  if (!registration) return;
  trackRegistration(registration);
  try {
    await registration.update();
  } catch (error) {
    // 离线或更新检查失败不影响已注册的 SW。
  }
  trackRegistration(registration);
}

function trackRegistration(registration) {
  if (!registration || trackedRegistrations.has(registration)) return;
  trackedRegistrations.add(registration);

  registration.addEventListener('updatefound', () => {
    const installing = registration.installing;
    if (!installing) return;
    installing.addEventListener('statechange', () => {
      if (installing.state === 'installed' && navigator.serviceWorker.controller) {
        offerUpdate(registration, registration.waiting || installing);
      }
    });
  });

  // 页面打开时可能已有等待中的新版本（例如在另一个标签页触发了更新）。
  if (registration.waiting) offerUpdate(registration, registration.waiting);
}

function offerUpdate(registration, worker) {
  if (!worker) return;
  if (waitingWorker === worker && updatePromptEl && updatePromptEl.isConnected) return;
  updateRegistration = registration;
  waitingWorker = worker;
  updateRequested = false;
  ensureUpdatePrompt();
}

function getToastHost() {
  let host = document.getElementById('toast-root');
  if (!host) {
    host = document.createElement('div');
    host.id = 'pwa-toast-root';
    host.className = 'toast-root';
    host.setAttribute('aria-live', 'polite');
    document.body.append(host);
  }
  return host;
}

function ensureUpdatePrompt() {
  if (updatePromptEl && updatePromptEl.isConnected) return;
  installStyles();

  const prompt = document.createElement('div');
  prompt.className = 'toast pwa-prompt';
  prompt.dataset.pwaUpdate = '';
  prompt.setAttribute('role', 'status');

  const text = document.createElement('span');
  text.className = 'pwa-prompt-text';
  text.textContent = '新版本可用';

  const actions = document.createElement('span');
  actions.className = 'pwa-prompt-actions';

  const refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.className = 'btn btn-soft btn-sm';
  refresh.textContent = '刷新';
  refresh.title = '刷新页面以使用新版本';
  refresh.addEventListener('click', () => { requestReload(refresh); });

  const later = document.createElement('button');
  later.type = 'button';
  later.className = 'btn btn-ghost btn-sm';
  later.textContent = '稍后';
  later.setAttribute('aria-label', '稍后提醒更新');
  later.addEventListener('click', dismissUpdatePrompt);

  actions.append(refresh, later);
  prompt.append(text, actions);
  getToastHost().append(prompt);
  updatePromptEl = prompt;
  updateRequested = false;
}

function dismissUpdatePrompt() {
  if (updatePromptEl) updatePromptEl.remove();
  updatePromptEl = null;
  waitingWorker = null;
  updateRequested = false;
}

/**
 * 用户点击“刷新”后：通知等待中的 SW 激活，并只刷新一次。
 */
function requestReload(button) {
  if (updateRequested || reloadRequested) return;
  updateRequested = true;
  if (button) {
    button.disabled = true;
    button.textContent = '正在刷新…';
  }

  const worker = waitingWorker || (updateRegistration && updateRegistration.waiting);
  const controller = navigator.serviceWorker && navigator.serviceWorker.controller;

  if (!worker || worker.state === 'activated' || worker.state === 'redundant' || controller === worker) {
    reloadOnce();
    return;
  }

  reloadRequested = true;
  try {
    worker.postMessage(SKIP_WAITING);
  } catch (error) {
    reloadOnce();
    return;
  }

  // 兜底：若浏览器没有触发 controllerchange，用户主动点击后仍刷新一次。
  window.clearTimeout(reloadTimer);
  reloadTimer = window.setTimeout(() => { reloadOnce(); }, 3000);
}

function reloadOnce() {
  if (reloadDone) return;
  reloadDone = true;
  window.clearTimeout(reloadTimer);
  window.location.reload();
}
