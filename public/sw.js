/* ==========================================================================
 * MyTV Service Worker — 只缓存静态应用壳（离线启动外壳）
 *
 * 明确不缓存：
 *   - /api/ 下的任何接口（包括 /api/sync、/api/me 等账号数据）
 *   - /p/、/p/media/ 下的播放地址、HLS 清单、分片等媒体内容
 *   - 跨源请求、非 GET 请求、带 Authorization 头的请求
 *   - 非 2xx、opaque、带 Set-Cookie 或 Cache-Control: private/no-store 的响应
 *
 * 升级策略：新版本安装后进入 waiting，由页面提示用户主动点击刷新，
 * 页面通过 postMessage({type:'SKIP_WAITING'}) 触发激活，避免自动刷新打断播放。
 * ========================================================================== */

const PWA_VERSION = '0.16.6';
const CACHE_PREFIX = 'mytv-shell-';
const SHELL_CACHE = CACHE_PREFIX + 'v' + PWA_VERSION + '-r41';

/** 版本更新时同步修改 PWA_VERSION；这里的每个文件都必须真实存在于 public/。 */
const SHELL_ASSETS = [
  '/index.html',
  '/site.webmanifest',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/assets/styles.css',
  '/assets/vod.css',
  '/assets/radio.css',
  '/assets/music.css',
  '/assets/audio-dock.css',
  '/assets/radio-admin.css',
  '/assets/source-config-sync.css',
  '/assets/live-source-insights.css',
  '/assets/epg.css',
  '/assets/player.css',
  '/assets/remote.css',
  '/assets/ai.css',
  '/assets/people.css',
  '/assets/vendor/hls.min.js',
  '/assets/app.js',
  '/assets/live-merge.js',
  '/assets/live-catalog-cache.js',
  '/assets/catalog-cache.js',
  '/assets/playback-baseline.js',
  '/assets/hpp-options.js',
  '/assets/hpp-lab.js',
  '/assets/navigation.js',
  '/assets/source-inspector.js',
  '/assets/subscriptions.js',
  '/assets/pwa.js',
  '/assets/music-preferences.js',
  '/assets/music-settings-dialog.js',
  '/assets/music-settings.css',
  '/assets/audio-session.js',
  '/assets/audio-library.js',
  '/assets/audio-dock.js',
  '/assets/radio.js',
  '/assets/music.js',
  '/assets/music-lyrics.js',
  '/assets/music-collections.js',
  '/assets/radio-admin.js',
  '/assets/source-config-sync.js',
  '/assets/live-source-insights.js',
  '/assets/ai.js',
  '/assets/player.js',
  '/assets/epg.js',
  '/assets/remote.js',
  '/assets/sync.js',
  '/assets/health.js',
  '/assets/vod.js',
  '/assets/vod-library.js',
  '/assets/vod-picker.js',
  '/assets/aggregate-settings.js',
  '/assets/aggregate-engine.js',
  '/assets/aggregate-view.js',
  '/assets/hpp-worker.js',
  '/assets/hpp-center.css',
  '/assets/hghub-panel.css',
  '/assets/hls-policy.js',
  '/assets/hghub-panel.js',
  '/assets/hghub-library.js',
  '/assets/privacy-auto-lock.js',
  '/assets/pin-entry.js',
  '/assets/hghub-admin.js',
  '/assets/hghub-distribution.js',
  '/assets/hghub-admin.css',
  '/assets/hpp-client.js',
  '/assets/hpp-center.js',
  '/assets/source-memory.js',
  '/assets/prefetch.js',
  '/assets/vod-recovery.js',
  '/assets/failover-match.js',
  '/assets/people.js',
];

/** 只允许这些本地静态路径进入运行时缓存。 */
function isShellAsset(pathname) {
  if (SHELL_ASSETS.indexOf(pathname) !== -1) return true;
  return pathname.startsWith('/assets/') || pathname.startsWith('/icons/');
}

/** 私有接口与播放代理永远不经过缓存逻辑。 */
function isPrivatePath(pathname) {
  return (
    pathname === '/api' || pathname.startsWith('/api/') ||
    pathname === '/p' || pathname.startsWith('/p/') ||
    pathname.startsWith('/p/media/')
  );
}

function isCacheableResponse(response) {
  if (!response || !response.ok || response.status !== 200) return false;
  // 同源 fetch 的响应类型是 basic；opaque / cors 响应一律不缓存。
  const type = response.type;
  if (type && type !== 'basic' && type !== 'default') return false;
  const headers = response.headers;
  if (!headers) return true;
  if (headers.has('set-cookie')) return false;
  const cacheControl = headers.get('cache-control') || '';
  return !/(?:^|,)\s*(?:private|no-store)\b/i.test(cacheControl);
}

/** 去掉 redirected 标记，避免导航请求因重定向响应被浏览器拒绝。 */
function cleanRedirect(response) {
  if (!response || !response.redirected) return response;
  const headers = new Headers(response.headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/* ------------------------------- install ------------------------------- */

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // 使用 cache: 'reload' 绕过 HTTP 缓存，确保新版本真正拿到新文件。
      const requests = SHELL_ASSETS.map(
        (path) => new Request(new URL(path, self.location.origin), { cache: 'reload' }),
      );
      await cache.addAll(requests);
    })(),
  );
});

/* ------------------------------- activate ------------------------------- */

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== SHELL_CACHE)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

/* ------------------------------ 更新握手 ------------------------------ */

self.addEventListener('message', (event) => {
  const data = event.data;
  if (data === 'SKIP_WAITING' || (data && data.type === 'SKIP_WAITING')) {
    event.waitUntil(self.skipWaiting());
  }
});

/* -------------------------------- fetch -------------------------------- */

async function handleNavigation(event) {
  let networkResponse = null;
  try {
    const response = await fetch(event.request);
    networkResponse = response;
    if (response && (response.ok || response.type === 'opaqueredirect')) {
      return cleanRedirect(response);
    }
    // 服务端 5xx 等错误：若有离线壳则兜底，否则原样交给页面。
  } catch (error) {
    // 离线：使用安装时预缓存的应用壳。
  }

  const cache = await caches.open(SHELL_CACHE);
  const fallback =
    (await cache.match('/index.html')) || (await cache.match('/'));
  if (fallback) return fallback;
  if (networkResponse) return networkResponse;
  return Response.error();
}

/** 静态同源 GET：缓存优先 + 后台重新验证（stale-while-revalidate）。 */
async function handleAsset(event, url) {
  const cache = await caches.open(SHELL_CACHE);
  // 静态文件按路径缓存；服务端文件版本由 SHELL_CACHE 的版本号区分。
  const key = new URL(url.pathname, url.origin).href;
  const cached = await cache.match(key);

  if (cached) {
    event.waitUntil(
      (async () => {
        try {
          const response = await fetch(event.request);
          if (isCacheableResponse(response)) await cache.put(key, response.clone());
        } catch (error) {
          // 离线或网络失败时继续使用已有缓存。
        }
      })(),
    );
    return cached;
  }

  const response = await fetch(event.request);
  if (isCacheableResponse(response)) {
    try {
      await cache.put(key, response.clone());
    } catch (error) {
      // 配额不足等缓存失败不应影响正常响应。
    }
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (!request || request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch (error) {
    return;
  }

  // 非本地源、私有接口、播放代理、带认证头的请求：完全不拦截、不缓存。
  if (url.origin !== self.location.origin) return;
  if (isPrivatePath(url.pathname)) return;
  if (request.headers && request.headers.has('authorization')) return;

  // 页面导航：网络优先，离线（或服务端错误）兜底预缓存的 /index.html。
  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(event));
    return;
  }

  // 静态资源：仅限白名单内的同源 GET，忽略 Range 请求。
  if (request.headers && request.headers.has('range')) return;
  if (!isShellAsset(url.pathname)) return;
  event.respondWith(handleAsset(event, url));
});
