/* ==========================================================================
 * MyTV · HPP local plugin options
 *
 * Renders the small, non-sensitive setting controls declared by
 * `probe.meta.settings` and stores their overrides in this browser only.
 * Storage is scoped to the signed-in account, installed plugin id, plugin
 * version, API host and media host so an override can never drift to another
 * account, installation, version or host policy.
 *
 * Only `switch`, `select`, `number` and `text` declarations are supported.
 * Password fields, credential-shaped keys and credential-shaped values are
 * refused on both render and save. This module never performs network I/O,
 * never changes host permissions and never stores secrets.
 * ========================================================================== */

const OPTIONS_STORAGE_PREFIX = 'mytv.hpp.options.v1.';
const MAX_OPTIONS = 100;
const MAX_OPTION_KEY_CHARS = 64;
const MAX_UID_CHARS = 512;
const MAX_PLUGIN_VERSION_CHARS = 80;
const MAX_HOST_CHARS = 253;
const MAX_TEXT_CHARS = 4096;
const MAX_TEXT_BYTES = 8192;
const MAX_SELECT_VALUE_CHARS = 200;
const MAX_SELECT_VALUE_BYTES = 1024;
const MAX_RAW_OPTIONS_BYTES = 1024 * 1024;
const OPTION_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const NUMBER_INPUT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000A-\u001F\u007F]/;
const OPTION_RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SUPPORTED_OPTION_TYPES = new Set(['switch', 'select', 'number', 'text']);
const SENSITIVE_KEY_TOKENS = new Set([
  'auth', 'authorization', 'proxyauthorization', 'bearer', 'cookie', 'cookies', 'setcookie',
  'csrf', 'xsrf', 'csrftoken', 'xsrftoken', 'password', 'passwd', 'passcode', 'pass', 'pwd',
  'secret', 'secrets', 'token', 'tokens', 'credential', 'credentials', 'apikey', 'apikeys',
  'authkey', 'accesskey', 'secretkey', 'privatekey', 'clientsecret', 'session', 'sessionid',
  'sign', 'signature', 'sig', 'pin', 'otp', 'totp',
]);
const SENSITIVE_KEY_PAIRS = new Set([
  'api:key', 'api:keys', 'api:token', 'access:key', 'access:token', 'refresh:token', 'id:token',
  'auth:key', 'auth:token', 'private:key', 'secret:key', 'client:secret', 'session:key', 'session:id',
  'bearer:token',
]);
const SENSITIVE_VALUE_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/i,
  /\bBasic\s+(?=[A-Za-z0-9+/=]*[0-9+/=])[A-Za-z0-9+/=]{4,}/,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/,
  /\bsk-[A-Za-z0-9_-]{8,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bhttps?:\/\/[^/\s:@]+:[^/\s@]+@/i,
  /^\s*(?:authorization|cookie|set-cookie|proxy-authorization|x-api-key)\s*:/i,
  /(?:^|[?&#;\s])(?:cookie|authorization|proxy-authorization|password|passwd|pwd|token|access_token|refresh_token|id_token|api[-_]?key|apikey|key|secret|secret_key|client_secret|session|sessionid|signature|sig|auth|auth_token)=/i,
  /(?:^|[\s;,])(?:password|passwd|pwd|token|access_token|refresh_token|id_token|api[-_]?key|apikey|secret|client_secret|auth_token)\s*[:=]\s*\S+/i,
  /"?(?:password|passwd|pwd|token|access_token|refresh_token|id_token|api[-_]?key|apikey|secret|client_secret|authorization|cookie)"?\s*[:=]\s*"[^"]+"/i,
  /(?:密码|口令|密钥|私钥|令牌|凭据|授权码|验证码)\s*[:：=]/,
];
const SENSITIVE_META_RE = /密码|口令|密钥|私钥|令牌|凭据|授权码|验证码|\bPIN\b|(?:^|[^a-z0-9])(?:password|passwd|passcode|secret|token|cookie|credential|api[\s_-]*key|access[\s_-]*key|private[\s_-]*key|authorization|otp|totp)(?:$|[^a-z0-9])/i;

const encoder = new TextEncoder();
const memoryStore = new Map();
const memoryOnly = new Set();
const memoryRemoved = new Set();
let optionInstanceSeq = 0;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function byteLength(value) {
  return encoder.encode(value).byteLength;
}

function normalizeUid(uid) {
  const raw = typeof uid === 'number' && Number.isFinite(uid) ? String(uid) : uid;
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (!value || value.length > MAX_UID_CHARS || CONTROL_CHAR_RE.test(value)) return '';
  return value;
}

function normalizeHost(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return '';
  if (trimmed.length > MAX_HOST_CHARS || /[\s/?#@*\\]/.test(trimmed) || trimmed.includes('://')) return null;
  let parsed;
  try {
    parsed = new URL('https://' + trimmed + '/');
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.port || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname || hostname.includes(':') || hostname.includes('[') || hostname.includes(']')) return null;
  return hostname;
}

function normalizePlugin(plugin) {
  if (!isPlainObject(plugin)) return null;
  if (plugin.enabled === false || plugin.disabled === true || plugin.mature === true
      || plugin.adult === true || plugin.private === true || plugin.privateEnabled === true) {
    return null;
  }
  if (plugin.kind !== undefined && plugin.kind !== 'hpp') return null;
  const rating = typeof plugin.rating === 'string' ? plugin.rating.trim().toLowerCase() : '';
  if (rating && rating !== 'general') return null;

  const id = typeof plugin.id === 'string' ? plugin.id.trim() : '';
  if (!PLUGIN_ID_RE.test(id)) return null;
  const version = typeof plugin.version === 'string' ? plugin.version.trim() : '';
  if (!version || version.length > MAX_PLUGIN_VERSION_CHARS || CONTROL_CHAR_RE.test(version)) return null;
  const apiHost = normalizeHost(plugin.apiHost);
  const mediaHost = normalizeHost(plugin.mediaHost);
  if (apiHost === null || mediaHost === null) return null;
  return Object.freeze({ id, version, apiHost, mediaHost });
}

function optionsStorageKey(uid, plugin) {
  try {
    const fingerprint = JSON.stringify([uid, plugin.id, plugin.version, plugin.apiHost, plugin.mediaHost]);
    return OPTIONS_STORAGE_PREFIX + encodeURIComponent(fingerprint);
  } catch {
    return '';
  }
}

function findStorage() {
  try {
    const storage = typeof globalThis !== 'undefined' ? globalThis.localStorage : null;
    if (storage && typeof storage.getItem === 'function'
        && typeof storage.setItem === 'function' && typeof storage.removeItem === 'function') {
      return storage;
    }
  } catch { /* Storage can be blocked by browser privacy settings. */ }
  return null;
}

function readRaw(key) {
  if (memoryRemoved.has(key)) return null;
  const storage = findStorage();
  if (storage && !memoryOnly.has(key)) {
    try {
      const value = storage.getItem(key);
      if (typeof value === 'string') return value;
      if (value === null) return null;
    } catch { /* Fall back to the page-memory copy below. */ }
  }
  return memoryStore.has(key) ? memoryStore.get(key) : null;
}

function writeRaw(key, value) {
  memoryRemoved.delete(key);
  const storage = findStorage();
  if (storage) {
    try {
      storage.setItem(key, value);
      memoryOnly.delete(key);
      memoryStore.delete(key);
      return;
    } catch { /* Keep a local in-memory copy for this page. */ }
  }
  memoryStore.set(key, value);
  memoryOnly.add(key);
}

function removeRaw(key) {
  memoryStore.delete(key);
  memoryOnly.delete(key);
  const storage = findStorage();
  if (storage) {
    try {
      storage.removeItem(key);
      memoryRemoved.delete(key);
      return;
    } catch { /* Mark removed locally so a failing storage cannot resurrect it. */ }
  }
  memoryRemoved.add(key);
}

function optionKeyWords(key) {
  return key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isSensitiveOptionKey(key) {
  if (typeof key !== 'string' || key.length === 0) return false;
  const words = optionKeyWords(key);
  for (const word of words) {
    if (SENSITIVE_KEY_TOKENS.has(word)) return true;
  }
  for (let index = 0; index + 1 < words.length; index += 1) {
    if (SENSITIVE_KEY_PAIRS.has(words[index] + ':' + words[index + 1])) return true;
  }
  return false;
}

function looksLikeCredentialValue(value) {
  if (typeof value !== 'string') return false;
  for (const pattern of SENSITIVE_VALUE_PATTERNS) {
    if (pattern.test(value)) return true;
  }
  return false;
}

function metadataLooksSensitive(value) {
  return typeof value === 'string' && value.length > 0 && SENSITIVE_META_RE.test(value);
}

function isValidOptionKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= MAX_OPTION_KEY_CHARS
    && OPTION_KEY_RE.test(key) && !OPTION_RESERVED_KEYS.has(key);
}

function cleanMetaText(value, maxChars) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(cleaned).slice(0, maxChars).join('');
}

function normalizeNumber(value) {
  return Object.is(value, -0) ? 0 : value;
}

function parseFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? normalizeNumber(value) : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || !NUMBER_INPUT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? normalizeNumber(parsed) : null;
}

function validateStringValue(value, maxChars, maxBytes) {
  if (typeof value !== 'string') return { ok: false, message: '内容类型无效。' };
  if (CONTROL_CHAR_RE.test(value)) return { ok: false, message: '不能包含换行或控制字符。' };
  if (Array.from(value).length > maxChars || byteLength(value) > maxBytes) {
    return { ok: false, message: '内容超过允许长度。' };
  }
  if (looksLikeCredentialValue(value)) {
    return { ok: false, message: '不得保存密码、令牌、Cookie 等凭据。' };
  }
  return { ok: true, value };
}

function normalizeStoredPrimitive(value) {
  if (typeof value === 'string') {
    return validateStringValue(value, MAX_TEXT_CHARS, MAX_TEXT_BYTES);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { ok: true, value: normalizeNumber(value) } : { ok: false };
  }
  if (typeof value === 'boolean') return { ok: true, value };
  return { ok: false };
}

function readStoredOptions(key) {
  const raw = readRaw(key);
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RAW_OPTIONS_BYTES) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  const entries = Object.entries(parsed);
  if (entries.length === 0 || entries.length > MAX_OPTIONS) return undefined;
  const out = {};
  let count = 0;
  for (const [optionKey, rawValue] of entries) {
    if (!isValidOptionKey(optionKey) || isSensitiveOptionKey(optionKey)) continue;
    const normalized = normalizeStoredPrimitive(rawValue);
    if (!normalized.ok) continue;
    out[optionKey] = normalized.value;
    count += 1;
  }
  return count > 0 ? Object.freeze(out) : undefined;
}

function normalizeDeclarations(settings) {
  if (!Array.isArray(settings)) return [];
  const declarations = [];
  const seen = new Set();
  const limit = Math.min(settings.length, MAX_OPTIONS);
  for (let index = 0; index < limit; index += 1) {
    const raw = settings[index];
    if (!isPlainObject(raw)) continue;
    const key = typeof raw.key === 'string' ? raw.key : '';
    if (!isValidOptionKey(key) || seen.has(key) || isSensitiveOptionKey(key)) continue;
    if (typeof raw.type !== 'string' || !SUPPORTED_OPTION_TYPES.has(raw.type)) continue;

    const labelText = cleanMetaText(raw.label, 200);
    const description = cleanMetaText(raw.description, 5000);
    const placeholder = cleanMetaText(raw.placeholder, 200);
    if (metadataLooksSensitive(labelText) || metadataLooksSensitive(description) || metadataLooksSensitive(placeholder)) {
      continue;
    }
    const label = labelText || key;

    if (raw.type === 'switch') {
      seen.add(key);
      declarations.push({
        key,
        type: 'switch',
        label,
        description,
        placeholder,
        defaultValue: typeof raw.default === 'boolean' ? raw.default : false,
      });
      continue;
    }

    if (raw.type === 'number') {
      const min = raw.min === undefined ? null : parseFiniteNumber(raw.min);
      const max = raw.max === undefined ? null : parseFiniteNumber(raw.max);
      if ((raw.min !== undefined && min === null) || (raw.max !== undefined && max === null)) continue;
      if (min !== null && max !== null && min > max) continue;
      let defaultValue = parseFiniteNumber(raw.default);
      if (defaultValue === null) {
        if (min !== null && min > 0) defaultValue = min;
        else if (max !== null && max < 0) defaultValue = max;
        else defaultValue = 0;
      }
      if (min !== null) defaultValue = Math.max(defaultValue, min);
      if (max !== null) defaultValue = Math.min(defaultValue, max);
      defaultValue = normalizeNumber(defaultValue);
      seen.add(key);
      declarations.push({ key, type: 'number', label, description, placeholder, defaultValue, min, max });
      continue;
    }

    if (raw.type === 'select') {
      if (!Array.isArray(raw.options)) continue;
      const options = [];
      const values = new Set();
      const optionLimit = Math.min(raw.options.length, 100);
      for (let optionIndex = 0; optionIndex < optionLimit; optionIndex += 1) {
        const candidate = raw.options[optionIndex];
        if (!isPlainObject(candidate) || typeof candidate.value !== 'string') continue;
        const checked = validateStringValue(candidate.value, MAX_SELECT_VALUE_CHARS, MAX_SELECT_VALUE_BYTES);
        if (!checked.ok || values.has(checked.value)) continue;
        const optionLabel = cleanMetaText(candidate.label, 200);
        if (metadataLooksSensitive(optionLabel)) continue;
        values.add(checked.value);
        options.push({ value: checked.value, label: optionLabel || checked.value });
      }
      if (options.length === 0) continue;
      const defaultValue = typeof raw.default === 'string' && values.has(raw.default)
        ? raw.default
        : options[0].value;
      seen.add(key);
      declarations.push({
        key,
        type: 'select',
        label,
        description,
        placeholder,
        defaultValue,
        options,
        values,
      });
      continue;
    }

    let defaultValue = '';
    if (typeof raw.default === 'string') {
      const checked = validateStringValue(raw.default, MAX_TEXT_CHARS, MAX_TEXT_BYTES);
      if (checked.ok) defaultValue = checked.value;
    }
    seen.add(key);
    declarations.push({ key, type: 'text', label, description, placeholder, defaultValue });
  }
  return declarations;
}

function validateDeclarationValue(decl, raw) {
  if (decl.type === 'switch') {
    if (typeof raw !== 'boolean') return { ok: false, message: '开关值无效。' };
    return { ok: true, value: raw };
  }
  if (decl.type === 'number') {
    const parsed = parseFiniteNumber(raw);
    if (parsed === null) return { ok: false, message: '请输入有效数字。' };
    if (decl.min !== null && parsed < decl.min) {
      return { ok: false, message: '请输入不小于 ' + decl.min + ' 的数字。' };
    }
    if (decl.max !== null && parsed > decl.max) {
      return { ok: false, message: '请输入不大于 ' + decl.max + ' 的数字。' };
    }
    return { ok: true, value: parsed };
  }
  if (decl.type === 'select') {
    if (typeof raw !== 'string') return { ok: false, message: '请选择列表中的有效选项。' };
    const checked = validateStringValue(raw, MAX_SELECT_VALUE_CHARS, MAX_SELECT_VALUE_BYTES);
    if (!checked.ok) return checked;
    if (!decl.values.has(raw)) return { ok: false, message: '请选择列表中的有效选项。' };
    return { ok: true, value: raw };
  }
  if (decl.type === 'text') {
    return validateStringValue(raw, MAX_TEXT_CHARS, MAX_TEXT_BYTES);
  }
  return { ok: false, message: '不支持的设置类型。' };
}

function initialValueFor(decl, stored) {
  if (Object.prototype.hasOwnProperty.call(stored, decl.key)) {
    const raw = stored[decl.key];
    const typeMatches = decl.type === 'switch'
      ? typeof raw === 'boolean'
      : decl.type === 'number' ? typeof raw === 'number' : typeof raw === 'string';
    if (typeMatches) {
      const checked = validateDeclarationValue(decl, raw);
      if (checked.ok) return checked.value;
    }
  }
  return decl.defaultValue;
}

function setAriaInvalid(control, invalid) {
  if (!control) return;
  if (invalid) {
    if (typeof control.setAttribute === 'function') control.setAttribute('aria-invalid', 'true');
  } else if (typeof control.removeAttribute === 'function') {
    control.removeAttribute('aria-invalid');
  }
}

/**
 * Read the saved, non-sensitive local overrides for one account and one
 * installed plugin identity. Returns undefined when no valid overrides exist.
 */
export function readOptions(uid, plugin) {
  const normalizedUid = normalizeUid(uid);
  const normalizedPlugin = normalizePlugin(plugin);
  if (!normalizedUid || !normalizedPlugin) return undefined;
  const key = optionsStorageKey(normalizedUid, normalizedPlugin);
  if (!key) return undefined;
  return readStoredOptions(key);
}

/**
 * Render the plugin-declared local settings as a native `<details>` element.
 * `onApply` is invoked with the saved overrides (or undefined after restoring
 * defaults) and a small `{ reason: 'save' | 'reset', uid, plugin }` context so
 * the caller can rebuild/reload the plugin client.
 */
export function renderOptions(input = {}) {
  const { h, uid, plugin, settings, onApply } = isPlainObject(input) ? input : {};
  if (typeof h !== 'function') return null;
  const normalizedUid = normalizeUid(uid);
  const normalizedPlugin = normalizePlugin(plugin);
  if (!normalizedUid || !normalizedPlugin) return null;
  const declarations = normalizeDeclarations(settings);
  if (declarations.length === 0) return null;
  const storageKey = optionsStorageKey(normalizedUid, normalizedPlugin);
  if (!storageKey) return null;
  const stored = readStoredOptions(storageKey) || {};

  optionInstanceSeq += 1;
  const baseId = 'hpp-options-' + optionInstanceSeq.toString(36);
  const fields = [];
  const fieldNodes = [];
  const statusNode = h('p', {
    class: 'field-hint hpp-options-status',
    role: 'status',
    'aria-live': 'polite',
    'data-hpp-option-status': '',
  });

  function setStatus(message, isError = false) {
    statusNode.textContent = message || '';
    if (statusNode.dataset && typeof statusNode.dataset === 'object') {
      statusNode.dataset.state = message ? (isError ? 'error' : 'ok') : '';
    }
  }

  function notifyApply(value, reason) {
    if (typeof onApply !== 'function') return;
    const context = { reason, uid: normalizedUid, plugin: normalizedPlugin };
    try {
      const result = onApply(value, context);
      if (result && typeof result.then === 'function') {
        result.catch(() => {
          setStatus(reason === 'reset' ? '已恢复默认，但重新加载失败。' : '设置已保存，但重新加载失败。', true);
        });
      }
    } catch {
      setStatus(reason === 'reset' ? '已恢复默认，但重新加载失败。' : '设置已保存，但重新加载失败。', true);
    }
  }

  for (let index = 0; index < declarations.length; index += 1) {
    const decl = declarations[index];
    const initial = initialValueFor(decl, stored);
    const controlId = baseId + '-control-' + index;
    const descriptionId = baseId + '-description-' + index;
    const errorId = baseId + '-error-' + index;
    const errorNode = h('p', {
      class: 'form-error hpp-option-error',
      id: errorId,
      role: 'alert',
      hidden: true,
    });
    errorNode.hidden = true;

    let control;
    const handleEdit = () => {
      if (errorNode.textContent) {
        errorNode.textContent = '';
        errorNode.hidden = true;
      }
      setAriaInvalid(control, false);
      if (statusNode.textContent) setStatus('');
    };
    const describedBy = decl.description ? descriptionId + ' ' + errorId : errorId;
    const commonAttrs = {
      id: controlId,
      'data-hpp-option-input': decl.key,
      'aria-describedby': describedBy,
      on: { input: handleEdit, change: handleEdit },
    };

    if (decl.type === 'switch') {
      control = h('input', {
        ...commonAttrs,
        type: 'checkbox',
        autocomplete: 'off',
      });
      control.checked = initial === true;
    } else if (decl.type === 'select') {
      const optionNodes = decl.options.map((option) => h('option', { value: option.value }, option.label));
      control = h('select', {
        ...commonAttrs,
        autocomplete: 'off',
      }, ...optionNodes);
      control.value = initial;
    } else if (decl.type === 'number') {
      control = h('input', {
        ...commonAttrs,
        type: 'number',
        inputmode: 'decimal',
        min: decl.min === null ? null : String(decl.min),
        max: decl.max === null ? null : String(decl.max),
        step: 'any',
        autocomplete: 'off',
      });
      control.value = String(initial);
    } else {
      control = h('input', {
        ...commonAttrs,
        type: 'text',
        maxlength: String(MAX_TEXT_CHARS),
        autocomplete: 'off',
        spellcheck: 'false',
        placeholder: decl.placeholder || null,
      });
      control.value = initial;
    }

    const descriptionNode = decl.description
      ? h('p', { class: 'field-hint', id: descriptionId }, decl.description)
      : null;
    const labelNode = h('label', { for: controlId }, decl.label);
    const fieldNode = h('div', {
      class: 'field hpp-option',
      'data-hpp-option': decl.key,
    },
    labelNode,
    control,
    descriptionNode,
    errorNode);

    const field = {
      decl,
      control,
      errorNode,
      read() {
        if (decl.type === 'switch') return control.checked === true;
        return typeof control.value === 'string' ? control.value : String(control.value ?? '');
      },
      write(value) {
        if (decl.type === 'switch') control.checked = value === true;
        else control.value = String(value);
      },
      clearError() {
        errorNode.textContent = '';
        errorNode.hidden = true;
        setAriaInvalid(control, false);
      },
      setError(message) {
        errorNode.textContent = message;
        errorNode.hidden = !message;
        setAriaInvalid(control, Boolean(message));
      },
    };
    fields.push(field);
    fieldNodes.push(fieldNode);
  }

  function handleSave() {
    const overrides = {};
    let invalidCount = 0;
    let firstInvalid = null;
    for (const field of fields) {
      const checked = validateDeclarationValue(field.decl, field.read());
      if (!checked.ok) {
        field.setError(checked.message);
        invalidCount += 1;
        if (!firstInvalid) firstInvalid = field.control;
        continue;
      }
      field.clearError();
      if (!Object.is(checked.value, field.decl.defaultValue)) {
        overrides[field.decl.key] = checked.value;
      }
    }
    if (invalidCount > 0) {
      setStatus('有 ' + invalidCount + ' 项设置无效，未保存。', true);
      if (firstInvalid && typeof firstInvalid.focus === 'function') {
        try { firstInvalid.focus(); } catch { /* Focus is best-effort. */ }
      }
      return;
    }

    const keys = Object.keys(overrides);
    if (keys.length > 0) writeRaw(storageKey, JSON.stringify(overrides));
    else removeRaw(storageKey);
    const storedAfter = keys.length > 0 ? (readStoredOptions(storageKey) || Object.freeze({ ...overrides })) : undefined;
    setStatus('设置已保存。');
    notifyApply(storedAfter, 'save');
  }

  function handleReset() {
    removeRaw(storageKey);
    for (const field of fields) {
      field.write(field.decl.defaultValue);
      field.clearError();
    }
    setStatus('已恢复默认设置。');
    notifyApply(undefined, 'reset');
  }

  const summary = h('summary', {
    class: 'hpp-options-summary',
    'data-hpp-options-summary': '',
  },
  h('span', {}, '插件设置'),
  h('span', {
    class: 'badge badge-muted',
    'data-hpp-option-count': String(fields.length),
  }, fields.length + ' 项'));

  const saveButton = h('button', {
    type: 'button',
    class: 'btn btn-primary btn-sm',
    'data-hpp-option-action': 'save',
    on: { click: handleSave },
  }, '保存设置');
  const resetButton = h('button', {
    type: 'button',
    class: 'btn btn-ghost btn-sm',
    'data-hpp-option-action': 'reset',
    on: { click: handleReset },
  }, '恢复默认');

  return h('details', {
    class: 'hpp-safe-details hpp-options',
    'data-hpp-options': '',
    'data-hpp-option-count': String(fields.length),
  },
  summary,
  h('div', { class: 'hpp-options-body' },
    h('p', { class: 'field-hint hpp-options-note' }, '仅保存在当前浏览器和账号；请勿填写密码、令牌等凭据。'),
    ...fieldNodes,
    h('div', { class: 'form-actions hpp-actions hpp-options-actions' }, saveButton, resetButton),
    statusNode));
}
