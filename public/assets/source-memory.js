/* ==========================================================================
 * MyTV 2.4 · 全局播放源记忆（前端 helper）
 *
 * D1 的 /api/preferences 是唯一 source of truth；这里只保留内存缓存加速，
 * 不使用 localStorage。模块不访问 window / document / localStorage，可同时
 * 在浏览器 ES module 与 Node 测试中直接 import。
 *
 * `api(path, options)` 的调用约定与 app.js 的 apiRequest 一致：
 *   - GET 返回解析后的 JSON；非 2xx 抛错（ApiError）。
 *   - POST 的 X-CSRF-Token、同源 cookie 由 apiRequest 自己附加。
 * 所有失败都静默：偏好读取、写入绝不能阻塞或打断播放。
 *
 * 对外：
 *   loadSourceMemory(api, {refresh?})  -> Promise<{live:{..},vod:{..}}>
 *   rememberSource(api, kind, key, value) -> Promise<boolean>
 *   preferredLiveLine(key)  -> number|null
 *   preferredVodSource(key) -> string|null
 *   resetSourceMemory()     -> void（清空缓存；测试/显式重置用）
 * ========================================================================== */

const PATH = '/api/preferences';
const MAX_KEY_CHARS = 400;
const MAX_VOD_CHARS = 120;
const MAX_LIVE_INDEX = 255;
// 与 Worker 端一致：拒绝 C0/C1 控制字符。
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
// 成功的 GET 在此时长内复用；显式 refresh 可绕过。
const LOAD_TTL_MS = 60_000;
// GET 失败后短时间不再重试，避免每次切换详情都重新等待网络。
const RETRY_MS = 15_000;

let memory = { live: new Map(), vod: new Map() };
let loading = null; // 共享的在途 GET：{promise}
let chains = new Map(); // 复合 key -> 该 key 顺序执行的写入 promise
let changedAt = new Map(); // 复合 key -> 最近一次本地乐观写入的序号
let writeCounter = 0;
let loadedAt = 0; // 最近一次成功 GET 的时间；0 表示从未成功
let failedAt = 0; // 最近一次失败 GET 的时间
let epoch = 0; // reset 后忽略旧请求的响应

const composite = (kind, key) => kind + '\u0000' + key;
const charCount = (value) => Array.from(value).length;

/** 与服务端校验同口径；供 rememberSource 提前过滤明显非法的值。 */
export function isValidSourcePreference(kind, key, value) {
  if (kind !== 'live' && kind !== 'vod') return false;
  if (typeof key !== 'string' || key.trim().length === 0 ||
      charCount(key) > MAX_KEY_CHARS || CONTROL_CHARS.test(key)) return false;
  if (kind === 'live') {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_LIVE_INDEX;
  }
  return typeof value === 'string' && value.trim().length > 0 &&
    charCount(value) <= MAX_VOD_CHARS && !CONTROL_CHARS.test(value);
}

function snapshot() {
  return { live: Object.fromEntries(memory.live), vod: Object.fromEntries(memory.vod) };
}

function applyServer(data, startMark) {
  const next = { live: new Map(), vod: new Map() };
  for (const kind of ['live', 'vod']) {
    const source = data && typeof data === 'object' && data[kind] &&
      typeof data[kind] === 'object' && !Array.isArray(data[kind]) ? data[kind] : {};
    for (const [key, raw] of Object.entries(source)) {
      let value = raw;
      if (kind === 'live' && typeof value === 'string' && /^(0|[1-9]\d{0,2})$/.test(value)) value = Number(value);
      if (!isValidSourcePreference(kind, key, value)) continue;
      next[kind].set(key, value);
    }
  }
  // 一个 GET 可能与本地写入并发：本地值更新（或该 key 正在写入）时，
  // 不能被较早的服务端快照覆盖。其余 key 完全以本次 GET 结果为准。
  for (const kind of ['live', 'vod']) {
    for (const [key, value] of memory[kind]) {
      const c = composite(kind, key);
      if ((changedAt.get(c) || 0) > startMark || chains.has(c)) next[kind].set(key, value);
    }
  }
  memory = next;
}

/**
 * 加载并缓存全部全局偏好。并发调用共享同一个请求；失败静默返回当前缓存
 * （首次加载失败时为空 {live:{},vod:{}}）。不会 throw。
 */
export function loadSourceMemory(api, options = {}) {
  if (loading) return loading.promise;
  if (typeof api !== 'function') return Promise.resolve(snapshot());
  const refresh = Boolean(options && (options.refresh === true || options.force === true));
  const now = Date.now();
  if (!refresh) {
    if (loadedAt && now - loadedAt < LOAD_TTL_MS) return Promise.resolve(snapshot());
    if (failedAt && now - failedAt < RETRY_MS) return Promise.resolve(snapshot());
  }
  const token = epoch;
  const startMark = writeCounter;
  const ticket = {};
  ticket.promise = (async () => {
    try {
      // 用 then 包一层，保证 api 同步抛错时 loading 也已在 finally 前赋值。
      const data = await Promise.resolve().then(() => api(PATH, { redirectOn401: false }));
      if (token !== epoch) return snapshot();
      if (data && typeof data === 'object' && !Array.isArray(data)) applyServer(data, startMark);
      loadedAt = Date.now();
      failedAt = 0;
    } catch {
      if (token === epoch) failedAt = Date.now();
    } finally {
      if (loading === ticket) loading = null;
    }
    return snapshot();
  })();
  loading = ticket;
  return ticket.promise;
}

export function preferredLiveLine(key) {
  if (typeof key !== 'string') return null;
  const value = memory.live.get(key);
  return typeof value === 'number' ? value : null;
}

export function preferredVodSource(key) {
  if (typeof key !== 'string') return null;
  const value = memory.vod.get(key);
  return typeof value === 'string' ? value : null;
}

/**
 * 记住一次“已确认成功”的播放源。
 * - 与本地缓存相同则不重复 POST（返回 false）。
 * - 先乐观更新本地缓存，再异步 POST；失败静默并保留乐观值（D1 仍为准：
 *   之后的 GET / 重新加载会用服务端值覆盖）。
 * - 同一 key 的写入串行化；若期间出现了更新的值，旧值的 POST 会被跳过，
 *   由最新值负责写入。
 */
export function rememberSource(api, kind, key, value) {
  if (typeof api !== 'function' || !isValidSourcePreference(kind, key, value)) {
    return Promise.resolve(false);
  }
  if (memory[kind].get(key) === value) return Promise.resolve(false);
  memory[kind].set(key, value);
  writeCounter += 1;
  const c = composite(kind, key);
  changedAt.set(c, writeCounter);
  const previous = chains.get(c) || Promise.resolve();
  const run = previous.catch(() => {}).then(async () => {
    // 排队期间若已有更新的成功线路/片源，跳过这次旧写入。
    if (memory[kind].get(key) !== value) return false;
    try {
      await api(PATH, {
        method: 'POST',
        body: { kind, key, value },
        redirectOn401: false,
      });
      return true;
    } catch {
      return false;
    }
  });
  chains.set(c, run);
  const cleanup = () => { if (chains.get(c) === run) chains.delete(c); };
  run.then(cleanup, cleanup);
  return run;
}

/** 清空内存缓存与在途状态（不删除服务端数据）。 */
export function resetSourceMemory() {
  epoch += 1;
  memory = { live: new Map(), vod: new Map() };
  loading = null;
  chains = new Map();
  changedAt = new Map();
  writeCounter = 0;
  loadedAt = 0;
  failedAt = 0;
}
