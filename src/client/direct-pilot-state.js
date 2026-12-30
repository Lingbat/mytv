// Pure state and contract helpers for the 0.17.2 direct-pilot client.

export const PILOT_CONFIG_ENDPOINT = '/api/admin/pilot-config';

const REAL_LIVE_ITEM_IDS = new Set([
  'cgtn',
  'cgtn_documentary',
  'zhejiang_tv',
  'zhejiang_intl',
  'zhijiang_doc',
]);
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function hasOnlyKeys(value, allowed) {
  const keys = Object.keys(value);
  return keys.length === allowed.size && keys.every((key) => allowed.has(key));
}

function parseExpiryMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const numeric = Number(value.trim());
    if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function parsePilotAuth(auth, { now = Date.now() } = {}) {
  if (!isRecord(auth)) return null;
  const user = auth.user;
  if (!isRecord(user) || user.role !== 'admin') return null;
  const id = user.id;
  if (!(typeof id === 'string' || typeof id === 'number')) return null;
  const userId = String(id).trim();
  if (!userId || userId.length > 256 || CONTROL_CHAR_PATTERN.test(userId)) return null;
  const csrf = auth.csrfToken;
  if (typeof csrf !== 'string' || csrf.length === 0 || csrf.length > 1024 ||
      CONTROL_CHAR_PATTERN.test(csrf)) return null;
  const expiry = parseExpiryMs(auth.expiresAt);
  if (expiry !== null && expiry <= now) return null;
  return Object.freeze({
    key: `${userId}\u0000admin\u0000${csrf}\u0000${String(auth.expiresAt ?? '')}`,
    userId,
    csrf,
  });
}

export function exactHttpsOrigin(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 ||
      value.trim() !== value || CONTROL_CHAR_PATTERN.test(value)) return '';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' || parsed.origin !== value ||
      parsed.username || parsed.password) return '';
  return value;
}

export function parsePilotConfig(value) {
  if (!isRecord(value) || !hasOnlyKeys(value, new Set(['adminMatrix', 'live']))) return null;
  if (typeof value.adminMatrix !== 'boolean') return null;
  if (value.live === null) {
    return Object.freeze({ adminMatrix: value.adminMatrix, live: null });
  }
  if (!isRecord(value.live) ||
      !hasOnlyKeys(value.live, new Set(['itemId', 'mediaOrigin', 'urlSha256']))) {
    return null;
  }
  const { itemId, mediaOrigin, urlSha256 } = value.live;
  if (typeof itemId !== 'string' || !REAL_LIVE_ITEM_IDS.has(itemId)) return null;
  const origin = exactHttpsOrigin(mediaOrigin);
  if (!origin) return null;
  if (typeof urlSha256 !== 'string' || !SHA256_HEX_PATTERN.test(urlSha256)) return null;
  return Object.freeze({
    adminMatrix: value.adminMatrix,
    live: Object.freeze({ itemId, mediaOrigin: origin, urlSha256 }),
  });
}

export function isOfflineNavigator(win) {
  return Boolean(win && win.navigator && win.navigator.onLine === false);
}

function describeFailure(detail = {}) {
  const code = typeof detail.code === 'string' ? detail.code : '';
  const phase = typeof detail.phase === 'string' ? detail.phase : '';
  if (code === 'ended' || phase === 'ended') return '直连直播已结束';
  if (code === 'issuer_expired') return phase === 'lease' ? '来源凭据已过期，播放租约到期' : '来源凭据已过期';
  if (code === 'lease_expired' || code === 'plan_expired') return '播放租约已到期';
  if (code === 'renew_failed' || code === 'invalid_renewal' || code === 'lease_mismatch' || phase === 'renew') {
    return '播放授权续租失败';
  }
  if (phase === 'lease') return '播放租约已到期';
  if (code === 'media_unreachable' || code === 'decode_failed' || code === 'origin_auth_failed' || phase === 'media') {
    return '媒体直连中断';
  }
  if (code === 'origin_not_allowed' || code === 'https_required' || code === 'signed_url_forbidden' ||
      code === 'url_credentials_forbidden') {
    return '媒体来源不符合匿名 HTTPS 直连限制';
  }
  if (code === 'format_unsupported' || code === 'invalid_device' || code === 'invalid_options') {
    return '当前终端或配置不支持直连试点';
  }
  if (code === 'channel_disabled' || code === 'invalid_item') return '直连试点频道未启用';
  if (code === 'auth_required' || code === 'unauthorized' || code === 'csrf_failed' || code === 'csrf_invalid') {
    return '登录会话或安全校验已失效';
  }
  if (code === 'strict_direct_unavailable' || code === 'pilot_config_invalid' || code === 'source_changed') {
    return '直连试点已停签或配置已失效';
  }
  if (code === 'lease_conflict' || code === 'concurrency_limit' || code === 'late_lease' || code === 'invalid_lease') {
    return '直连租约冲突或并发受限';
  }
  if (code === 'timeout' || code === 'control_unreachable' || code === 'control_http_error' || code === 'control_bad_response') {
    return '同源控制面暂不可用';
  }
  return '直连播放失败';
}

export function directFailureMessage(detail = {}, { afterStart = false } = {}) {
  const code = typeof detail.code === 'string' ? detail.code : '';
  if (code === 'cancelled') return '';
  const reason = describeFailure(detail);
  const prefix = afterStart ? '直连播放已停止：' : '直连播放失败：';
  return prefix + reason + '。不会自动回退代理；请点击“重试直连”手动重播。';
}
