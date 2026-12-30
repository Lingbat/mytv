import {readOptions,renderOptions} from './hpp-options.js';
/*
 * MyTV HPP plugin center UI.
 *
 * Plugin source is treated as untrusted data: it is sent only to the isolated
 * HPP client (which owns the Worker boundary), never inserted into this DOM,
 * never evaluated here, and never used to build a script element.
 */

import {
  applyTmdbMetadata, canBindSource,
  createVodLibrary,
  episodeMatchScore,
  findResumeEpisode,
  hppSourceRef,
  makeWork,
} from './vod-library.js';

const MAX_HPP_CODE_BYTES = 256 * 1024;
const HPP_CLIENT_URL = '/assets/hpp-client.js';
const HPP_WORKER_URL = '/assets/hpp-worker.js';
const MAX_ERROR_TEXT = 420;
const MAX_DISPLAY_TEXT = 260;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function textValue(value, max = MAX_DISPLAY_TEXT) {
  if (value === null || value === undefined) return '';
  let text = String(value).replace(/\s+/g, ' ').trim();
  if (text.length > max) text = text.slice(0, max - 1) + '…';
  return text;
}

function byteSize(text) {
  const value = String(text ?? '');
  try {
    return new TextEncoder().encode(value).byteLength;
  } catch {
    return value.length * 3;
  }
}

function scrubSecrets(message) {
  return String(message ?? '')
    .replace(/\b(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[redacted]@')
    .replace(/\b(authorization|cookie|set-cookie|token|password|secret)\b\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
}

function errorMessage(error, fallback) {
  const raw = error && typeof error === 'object' && 'message' in error
    ? error.message
    : error;
  const clean = scrubSecrets(textValue(raw, MAX_ERROR_TEXT));
  return clean || fallback;
}

function setHidden(node, hidden) {
  if (!node) return;
  node.hidden = Boolean(hidden);
}

function setFeedback(node, message, kind = 'info') {
  if (!node) return;
  node.textContent = message || '';
  node.className = 'feedback hpp-feedback is-' + kind;
  node.hidden = !message;
  if (typeof node.setAttribute === 'function') {
    node.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  }
}

function setMessageNode(node, message) {
  if (!node) return;
  node.textContent = message || '';
  node.hidden = !message;
}

function validateSinglePluginUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { ok: false, message: '请填写单个 .js 插件地址。' };
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, message: '请输入有效的 HTTPS .js 插件地址。' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, message: '插件预览只接受 HTTPS 地址。' };
  }
  if (url.username || url.password) {
    return { ok: false, message: '插件地址不能包含用户名或密码等凭据。' };
  }
  if (!url.pathname.toLowerCase().endsWith('.js')) {
    return { ok: false, message: '这里只能预览单个 .js 插件文件。' };
  }
  if (url.href.length > 4096) {
    return { ok: false, message: '插件地址过长，请使用更短的原始文件地址。' };
  }
  return { ok: true, value: url.href };
}

function validateHost(value, label, { required = false } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) {
    return required
      ? { ok: false, message: label + '不能为空，请填写精确 HTTPS 主机名。' }
      : { ok: true, value: '' };
  }
  if (raw.length > 253) return { ok: false, message: label + '过长。' };
  if (/[\s/\\:?#@*]/.test(raw)) {
    return {
      ok: false,
      message: label + '只填写精确 HTTPS 主机名，不含协议、路径、端口或通配符。',
    };
  }
  try {
    const parsed = new URL('https://' + raw);
    if (parsed.hostname !== raw.toLowerCase() || parsed.port || parsed.pathname !== '/') {
      return {
        ok: false,
        message: label + '只填写精确 HTTPS 主机名，不含协议、路径、端口或通配符。',
      };
    }
  } catch {
    return { ok: false, message: label + '格式无效，请填写精确主机名。' };
  }
  return { ok: true, value: raw.toLowerCase() };
}

/* ----------------------------- static JS scanning ----------------------------- */

const REGEX_PREFIX_WORDS = new Set([
  'await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new', 'of',
  'return', 'throw', 'typeof', 'void', 'yield',
]);

function isIdentifierStartCode(code) {
  return code === 36 || code === 95 || (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) || code > 127;
}

function isIdentifierPartCode(code) {
  return isIdentifierStartCode(code) || (code >= 48 && code <= 57);
}

function skipQuotedText(text, start) {
  const quote = text[start];
  let pos = start + 1;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    if (ch === quote) return pos + 1;
    if (ch === '\n' || ch === '\r') return pos;
    pos += 1;
  }
  return text.length;
}

function skipTemplateExpression(text, start) {
  let pos = start;
  let depth = 1;
  let canStartRegex = true;
  while (pos < text.length && depth > 0) {
    const ch = text[pos];
    if (ch === '/' && text[pos + 1] === '/') {
      pos += 2;
      while (pos < text.length && text[pos] !== '\n' && text[pos] !== '\r') pos += 1;
      continue;
    }
    if (ch === '/' && text[pos + 1] === '*') {
      const end = text.indexOf('*/', pos + 2);
      pos = end < 0 ? text.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      pos = skipQuotedText(text, pos);
      canStartRegex = false;
      continue;
    }
    if (ch === '`') {
      pos = skipTemplateText(text, pos);
      canStartRegex = false;
      continue;
    }
    if (ch === '/' && canStartRegex) {
      const end = skipRegexText(text, pos);
      if (end > pos + 1) {
        pos = end;
        canStartRegex = false;
        continue;
      }
    }
    if (ch === '{') {
      depth += 1;
      canStartRegex = true;
    } else if (ch === '}') {
      depth -= 1;
      canStartRegex = false;
    } else if (ch === '(' || ch === '[' || ch === ',' || ch === '=' || ch === ':') {
      canStartRegex = true;
    } else if (!/\s/.test(ch)) {
      canStartRegex = false;
    }
    pos += 1;
  }
  return pos;
}

function skipTemplateText(text, start) {
  let pos = start + 1;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    if (ch === '`') return pos + 1;
    if (ch === '$' && text[pos + 1] === '{') {
      pos = skipTemplateExpression(text, pos + 2);
      continue;
    }
    pos += 1;
  }
  return text.length;
}

function skipRegexText(text, start) {
  let pos = start + 1;
  let inClass = false;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') return start;
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      pos += 1;
      while (pos < text.length && /[a-z]/i.test(text[pos])) pos += 1;
      return pos;
    }
    pos += 1;
  }
  return start;
}

/** Mask comments, strings, templates and regex literals without evaluating JS. */
function maskNonCode(text) {
  const out = text.split('');
  const mask = (from, to) => {
    for (let i = from; i < to; i += 1) {
      if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' ';
    }
  };
  let pos = 0;
  let canStartRegex = true;
  let pendingControlParen = false;
  const parenStack = [];
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === '/' && text[pos + 1] === '/') {
      let end = pos + 2;
      while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end += 1;
      mask(pos, end);
      pos = end;
      continue;
    }
    if (ch === '/' && text[pos + 1] === '*') {
      const close = text.indexOf('*/', pos + 2);
      const end = close < 0 ? text.length : close + 2;
      mask(pos, end);
      pos = end;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = skipQuotedText(text, pos);
      mask(pos, end);
      pos = end;
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if (ch === '`') {
      const end = skipTemplateText(text, pos);
      mask(pos, end);
      pos = end;
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if (ch === '/' && canStartRegex) {
      const end = skipRegexText(text, pos);
      if (end > pos + 1) {
        mask(pos, end);
        pos = end;
        canStartRegex = false;
        pendingControlParen = false;
        continue;
      }
    }
    if (isIdentifierStartCode(text.charCodeAt(pos))) {
      let end = pos + 1;
      while (end < text.length && isIdentifierPartCode(text.charCodeAt(end))) end += 1;
      const word = text.slice(pos, end);
      if (word === 'if' || word === 'while' || word === 'for' || word === 'with') {
        pendingControlParen = true;
      } else {
        canStartRegex = REGEX_PREFIX_WORDS.has(word);
        pendingControlParen = false;
      }
      pos = end;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let end = pos + 1;
      while (end < text.length && /[0-9a-fA-FxXoObBeE._+-]/.test(text[end])) {
        if ((text[end] === '+' || text[end] === '-') && !/[eE]/.test(text[end - 1])) break;
        end += 1;
      }
      pos = end;
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if (ch === '(') {
      parenStack.push(pendingControlParen);
      pendingControlParen = false;
      canStartRegex = true;
    } else if (ch === ')') {
      canStartRegex = Boolean(parenStack.pop());
      pendingControlParen = false;
    } else if (ch === ']' || ch === '}') {
      canStartRegex = false;
      pendingControlParen = false;
    } else if (!/\s/.test(ch)) {
      canStartRegex = ch !== '.';
      pendingControlParen = false;
    }
    pos += 1;
  }
  return out.join('');
}

function skipTrivia(text, pos) {
  let current = pos;
  while (current < text.length) {
    const ch = text[current];
    if (/\s/.test(ch)) {
      current += 1;
      continue;
    }
    if (ch === '/' && text[current + 1] === '/') {
      current += 2;
      while (current < text.length && text[current] !== '\n' && text[current] !== '\r') current += 1;
      continue;
    }
    if (ch === '/' && text[current + 1] === '*') {
      const end = text.indexOf('*/', current + 2);
      if (end < 0) return text.length;
      current = end + 2;
      continue;
    }
    break;
  }
  return current;
}

function readEscapeSequence(text, pos) {
  if (text[pos] !== '\\') return { value: '', pos };
  let current = pos + 1;
  if (current >= text.length) throw new Error('unterminated escape');
  const ch = text[current++];
  switch (ch) {
    case 'n': return { value: '\n', pos: current };
    case 'r': return { value: '\r', pos: current };
    case 't': return { value: '\t', pos: current };
    case 'b': return { value: '\b', pos: current };
    case 'f': return { value: '\f', pos: current };
    case 'v': return { value: '\v', pos: current };
    case '0': return { value: '\0', pos: current };
    case '\n': return { value: '', pos: current };
    case '\r':
      if (text[current] === '\n') current += 1;
      return { value: '', pos: current };
    case 'x': {
      const hex = text.slice(current, current + 2);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new Error('invalid escape');
      return { value: String.fromCharCode(Number.parseInt(hex, 16)), pos: current + 2 };
    }
    case 'u': {
      if (text[current] === '{') {
        const end = text.indexOf('}', current + 1);
        if (end < 0) throw new Error('invalid escape');
        const hex = text.slice(current + 1, end);
        if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) throw new Error('invalid escape');
        const codePoint = Number.parseInt(hex, 16);
        if (codePoint > 0x10ffff) throw new Error('invalid escape');
        return { value: String.fromCodePoint(codePoint), pos: end + 1 };
      }
      const hex = text.slice(current, current + 4);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error('invalid escape');
      return { value: String.fromCharCode(Number.parseInt(hex, 16)), pos: current + 4 };
    }
    default: return { value: ch, pos: current };
  }
}

function parseStringLiteral(text, pos) {
  const quote = text[pos];
  if (quote !== "'" && quote !== '"') throw new Error('expected string');
  let current = pos + 1;
  let value = '';
  while (current < text.length) {
    const ch = text[current];
    if (ch === quote) return { value, pos: current + 1 };
    if (ch === '\n' || ch === '\r') throw new Error('newline in string');
    if (ch === '\\') {
      const escaped = readEscapeSequence(text, current);
      value += escaped.value;
      current = escaped.pos;
      continue;
    }
    value += ch;
    current += 1;
  }
  throw new Error('unterminated string');
}

function parseStaticTemplateLiteral(text, pos) {
  if (text[pos] !== '`') throw new Error('expected template');
  let current = pos + 1;
  let value = '';
  while (current < text.length) {
    const ch = text[current];
    if (ch === '`') return { value, pos: current + 1 };
    if (ch === '$' && text[current + 1] === '{') throw new Error('dynamic template');
    if (ch === '\\') {
      const escaped = readEscapeSequence(text, current);
      value += escaped.value;
      current = escaped.pos;
      continue;
    }
    value += ch;
    current += 1;
  }
  throw new Error('unterminated template');
}

function parseLiteralValue(text, start, depth = 0) {
  if (depth > 32) throw new Error('meta too deep');
  let pos = skipTrivia(text, start);
  const ch = text[pos];
  if (ch === "'" || ch === '"') return parseStringLiteral(text, pos);
  if (ch === '`') return parseStaticTemplateLiteral(text, pos);
  if (ch === '[') {
    const value = [];
    pos = skipTrivia(text, pos + 1);
    if (text[pos] === ']') return { value, pos: pos + 1 };
    while (pos < text.length) {
      const item = parseLiteralValue(text, pos, depth + 1);
      value.push(item.value);
      pos = skipTrivia(text, item.pos);
      if (text[pos] === ']') return { value, pos: pos + 1 };
      if (text[pos] !== ',') throw new Error('expected comma in array');
      pos = skipTrivia(text, pos + 1);
      if (text[pos] === ']') return { value, pos: pos + 1 };
    }
    throw new Error('unterminated array');
  }
  if (ch === '{') {
    const value = new Map();
    pos = skipTrivia(text, pos + 1);
    if (text[pos] === '}') return { value, pos: pos + 1 };
    while (pos < text.length) {
      let key;
      if (text[pos] === "'" || text[pos] === '"') {
        const parsed = parseStringLiteral(text, pos);
        key = parsed.value;
        pos = parsed.pos;
      } else if (isIdentifierStartCode(text.charCodeAt(pos))) {
        const keyStart = pos;
        pos += 1;
        while (pos < text.length && isIdentifierPartCode(text.charCodeAt(pos))) pos += 1;
        key = text.slice(keyStart, pos);
      } else {
        throw new Error('invalid object key');
      }
      pos = skipTrivia(text, pos);
      if (text[pos] !== ':') throw new Error('expected colon');
      const parsed = parseLiteralValue(text, pos + 1, depth + 1);
      value.set(key, parsed.value);
      pos = skipTrivia(text, parsed.pos);
      if (text[pos] === '}') return { value, pos: pos + 1 };
      if (text[pos] !== ',') throw new Error('expected comma in object');
      pos = skipTrivia(text, pos + 1);
      if (text[pos] === '}') return { value, pos: pos + 1 };
    }
    throw new Error('unterminated object');
  }
  if (ch === '-' || ch === '+' || (ch >= '0' && ch <= '9') || (ch === '.' && /[0-9]/.test(text[pos + 1] || ''))) {
    let end = pos + 1;
    while (end < text.length && /[0-9a-fA-FxXoObBeE._+-]/.test(text[end])) {
      if ((text[end] === '+' || text[end] === '-') && !/[eE]/.test(text[end - 1])) break;
      end += 1;
    }
    const raw = text.slice(pos, end).replace(/_/g, '');
    if (!/^[+-]?(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/.test(raw)) {
      throw new Error('invalid number');
    }
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new Error('invalid number');
    return { value, pos: end };
  }
  if (isIdentifierStartCode(text.charCodeAt(pos))) {
    let end = pos + 1;
    while (end < text.length && isIdentifierPartCode(text.charCodeAt(end))) end += 1;
    const word = text.slice(pos, end);
    if (word === 'true') return { value: true, pos: end };
    if (word === 'false') return { value: false, pos: end };
    if (word === 'null') return { value: null, pos: end };
  }
  throw new Error('unsupported meta expression');
}

function skipDynamicValue(text, start) {
  let pos = start;
  const stack = [];
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === "'" || ch === '"') {
      pos = skipQuotedText(text, pos);
      continue;
    }
    if (ch === '`') {
      pos = skipTemplateText(text, pos);
      continue;
    }
    if (ch === '/' && text[pos + 1] === '/') {
      pos += 2;
      while (pos < text.length && text[pos] !== '\n' && text[pos] !== '\r') pos += 1;
      continue;
    }
    if (ch === '/' && text[pos + 1] === '*') {
      const end = text.indexOf('*/', pos + 2);
      pos = end < 0 ? text.length : end + 2;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') {
      stack.push(ch === '{' ? '}' : ch === '[' ? ']' : ')');
      pos += 1;
      continue;
    }
    if (ch === '}' || ch === ']' || ch === ')') {
      if (!stack.length) return pos;
      if (stack[stack.length - 1] === ch) {
        stack.pop();
        pos += 1;
        continue;
      }
    }
    if (ch === ',' && !stack.length) return pos;
    pos += 1;
  }
  return pos;
}

function parseMetaObject(text, start) {
  if (text[start] !== '{') return null;
  let pos = start + 1;
  const fields = new Map();
  while (pos < text.length) {
    pos = skipTrivia(text, pos);
    if (text[pos] === '}') return { fields, end: pos + 1 };
    let key = '';
    if (text[pos] === "'" || text[pos] === '"') {
      try {
        const parsed = parseStringLiteral(text, pos);
        key = parsed.value;
        pos = parsed.pos;
      } catch {
        return null;
      }
    } else if (isIdentifierStartCode(text.charCodeAt(pos))) {
      const keyStart = pos;
      pos += 1;
      while (pos < text.length && isIdentifierPartCode(text.charCodeAt(pos))) pos += 1;
      key = text.slice(keyStart, pos);
    } else if (text[pos] >= '0' && text[pos] <= '9') {
      const keyStart = pos;
      pos += 1;
      while (pos < text.length && /[0-9]/.test(text[pos])) pos += 1;
      key = text.slice(keyStart, pos);
    } else {
      return null;
    }
    pos = skipTrivia(text, pos);
    if (text[pos] !== ':') return null;
    pos = skipTrivia(text, pos + 1);
    const valueStart = pos;
    let value;
    let nextPos;
    try {
      const parsed = parseLiteralValue(text, valueStart, 0);
      value = parsed.value;
      nextPos = parsed.pos;
    } catch {
      nextPos = skipDynamicValue(text, valueStart);
      if (nextPos <= valueStart) return null;
      value = undefined;
    }
    if (value !== undefined) fields.set(key, value);
    pos = skipTrivia(text, nextPos);
    if (text[pos] === ',') {
      pos += 1;
      continue;
    }
    if (text[pos] === '}') return { fields, end: pos + 1 };
    return { fields, end: pos };
  }
  return null;
}

function extractSafeMeta(fields) {
  const meta = {};
  for (const key of ['id', 'name', 'version', 'kind', 'author', 'description']) {
    const value = fields.get(key);
    if (typeof value === 'string') meta[key] = key === 'description' ? value.slice(0, 600) : value.slice(0, 240);
  }
  const protocol = fields.get('protocol');
  if (typeof protocol === 'string' || (typeof protocol === 'number' && Number.isFinite(protocol))) {
    meta.protocol = protocol;
  }
  for (const key of ['mature', 'enabled']) {
    const value = fields.get(key);
    if (typeof value === 'boolean') meta[key] = value;
  }
  const domains = fields.get('linkDomains');
  if (Array.isArray(domains)) {
    meta.linkDomains = domains.filter((item) => typeof item === 'string').slice(0, 20).map((item) => item.slice(0, 253));
  }
  return meta;
}

/** Read only literal metadata text; never evaluates or executes plugin code. */
function readStaticMeta(code) {
  const masked = maskNonCode(code);
  const declaration = /\b(?:export\s+)?(?:const|let|var)\s+meta\s*=\s*\{/g;
  let match;
  let start = -1;
  while ((match = declaration.exec(masked))) {
    start = match.index + match[0].lastIndexOf('{');
  }
  if (start < 0) {
    const loose = /\bmeta\s*=\s*\{/g;
    while ((match = loose.exec(masked))) {
      if (match.index > 0 && masked[match.index - 1] === '.') continue;
      start = match.index + match[0].lastIndexOf('{');
    }
  }
  if (start < 0) return { found: false, meta: null, missing: ['id', 'name', 'version'] };
  const parsed = parseMetaObject(code, start);
  if (!parsed) return { found: false, meta: null, missing: ['id', 'name', 'version'] };
  const meta = extractSafeMeta(parsed.fields);
  const missing = ['id', 'name', 'version'].filter((key) => typeof meta[key] !== 'string' || !meta[key].trim());
  return { found: true, meta, missing };
}

function metaDisplayRows(meta) {
  const rows = [
    ['ID', textValue(meta.id, 120) || '未声明'],
    ['名称', textValue(meta.name, 160) || '未声明'],
    ['版本', textValue(meta.version, 80) || '未声明'],
    ['协议', meta.protocol === undefined ? '未声明' : textValue(meta.protocol, 40)],
    ['类型', textValue(meta.kind, 80) || '未声明'],
    ['作者', textValue(meta.author, 120) || '未声明'],
    ['成人标记', meta.mature === true ? '是（仅隔离保存）' : meta.mature === false ? '否（普通）' : '未声明'],
    ['仓库声明', meta.enabled === true ? '已启用' : meta.enabled === false ? '已停用' : '未声明'],
  ];
  if (meta.description) rows.push(['说明', textValue(meta.description, 320)]);
  return rows;
}

function renderMetaList(h, meta) {
  const list = h('dl', { class: 'hpp-meta-grid' });
  for (const [label, value] of metaDisplayRows(meta)) {
    list.append(h('div', { class: 'hpp-meta-row' },
      h('dt', {}, label),
      h('dd', {}, value)));
  }
  return list;
}

const COMPATIBILITY_STATUS_LABELS = Object.freeze({
  passed: '通过',
  attention: '需关注',
  blocked: '阻断',
  unverified: '未验证',
});

function renderCompatibilityDiagnostics(h, diagnostics) {
  if (!Array.isArray(diagnostics) || !diagnostics.length) return null;
  const list = h('dl', { class: 'hpp-meta-grid' });
  let rendered = 0;
  for (const item of diagnostics.slice(0, 8)) {
    if (!isObject(item)) continue;
    const stage = textValue(item.stage, 40) || 'stage';
    const label = textValue(item.label, 60) || stage;
    const status = textValue(item.status, 24) || 'unverified';
    const statusLabel = Object.prototype.hasOwnProperty.call(COMPATIBILITY_STATUS_LABELS, status)
      ? COMPATIBILITY_STATUS_LABELS[status]
      : status;
    const summary = textValue(item.summary, 520);
    const suggestion = textValue(item.suggestion, 520);
    const detail = h('dd', {},
      h('strong', {}, statusLabel + (summary ? ' · ' : '')),
      summary);
    if (suggestion) {
      const prefix = status === 'passed' || status === 'unverified' ? '后续建议：' : '修复建议：';
      detail.append(h('span', { class: 'field-hint' }, ' ' + prefix + suggestion));
    }
    list.append(h('div', {
      class: 'hpp-meta-row',
      'data-hpp-stage': stage,
      'data-hpp-status': status,
    }, h('dt', {}, label), detail));
    rendered += 1;
  }
  if (!rendered) return null;
  return h('div', { 'data-hpp-role': 'compatibility-diagnostics' },
    h('h5', { class: 'hpp-subtitle' }, '分阶段兼容诊断'),
    list);
}

/* --------------------------------- admin UI --------------------------------- */

export function mountHppAdmin(root, options = {}) {
  const { h, apiRequest } = options || {};
  if (!root || typeof root.replaceChildren !== 'function' ||
      typeof h !== 'function' || typeof apiRequest !== 'function') {
    return () => {};
  }

  let disposed = false;
  let previewSeq = 0;
  let previewBusy = false;
  let installBusy = false;
  let listSeq = 0;
  let listBusy = false;
  let actionBusy = false;
  let plugins = [];
  let previewState = null;
  let configSeq = 0;
  let configLoading = false;
  let configSaving = false;
  let configPluginId = '';
  let configDetail = null;
  let configError = '';
  let configNotice = '';
  let activeConfig = null;
  const configTriggers = new Map();

  const alive = () => !disposed && root.isConnected !== false;

  function publishSummary(state) {
    if (typeof options.onSummary !== 'function') return;
    const pluginsForOverview = state === 'ready'
      ? plugins
        .filter(plugin => plugin && plugin.reviewedRating === 'general')
        .map(plugin => ({
          name: textValue(plugin.name, 120) || '未命名 HPP 插件',
          version: textValue(plugin.version, 80),
          enabled: plugin.enabled === true,
        }))
      : [];
    options.onSummary({ state, plugins: pluginsForOverview });
  }

  const previewError = h('p', { class: 'form-error hpp-error', role: 'alert', 'data-hpp-role': 'preview-error' });
  const installError = h('p', { class: 'form-error hpp-error', role: 'alert', 'data-hpp-role': 'install-error' });
  const listError = h('p', { class: 'form-error hpp-error', role: 'alert', 'data-hpp-role': 'list-error' });
  const feedback = h('p', { class: 'feedback hpp-feedback is-info', role: 'status', 'data-hpp-role': 'admin-feedback' });
  setHidden(previewError, true);
  setHidden(installError, true);
  setHidden(listError, true);
  setHidden(feedback, true);

  const urlInput = h('input', {
    type: 'url',
    inputmode: 'url',
    placeholder: 'https://raw.githubusercontent.com/example/repo/main/plugins/demo.js',
    'aria-label': '单个 .js 插件地址',
    autocomplete: 'off',
    spellcheck: 'false',
    'data-hpp-field': 'url',
  });
  const previewBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary hpp-preview-btn',
    'data-hpp-action': 'preview',
  }, '预览插件');
  const previewForm = h('form', {
    class: 'hpp-preview-form',
    'data-hpp-action': 'preview-form',
    novalidate: true,
    autocomplete: 'off',
  },
  h('div', { class: 'field' },
    h('label', { for: 'hpp-preview-url' }, '单个插件 .js 地址'),
    urlInput,
    h('p', { class: 'field-hint' },
      '仅读取远程单个 .js 做静态预览，不执行脚本、不自动安装。单文件最多 256 KiB，地址不可包含凭据。')),
  h('div', { class: 'form-actions hpp-actions' }, previewBtn));
  urlInput.setAttribute('id', 'hpp-preview-url');

  const staticMeta = h('div', { class: 'hpp-static-preview' });
  const metaTitle = h('h4', { class: 'hpp-subtitle' }, '静态 meta（只读）');
  const metaContent = h('div', { class: 'hpp-meta-content' });
  staticMeta.append(metaTitle, metaContent);
  setHidden(staticMeta, true);

  const apiHostInput = h('input', {
    id: 'hpp-api-host',
    type: 'text',
    inputmode: 'url',
    maxlength: '253',
    placeholder: 'api.example.com（可留空）',
    autocomplete: 'off',
    spellcheck: 'false',
    'data-hpp-field': 'api-host',
  });
  const mediaHostInput = h('input', {
    id: 'hpp-media-host',
    type: 'text',
    inputmode: 'url',
    maxlength: '253',
    placeholder: 'media.example.com（必填）',
    autocomplete: 'off',
    spellcheck: 'false',
    'data-hpp-field': 'media-host',
  });
  const confirmInput = h('input', {
    type: 'checkbox',
    'data-hpp-field': 'confirmed-general',
  });
  confirmInput.checked = false;
  const installBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary',
    'data-hpp-action': 'install',
  }, '安装插件');
  const confirmedText = h('span', {}, '仅安装明确声明为普通、非成人协议插件');
  const confirmedLabel = h('label', { class: 'hpp-confirm' },
    confirmInput,
    confirmedText);
  const installHint = h('p', { class: 'field-hint', 'data-hpp-role': 'install-hint' },
    '请先预览并勾选确认；提交时只会发送插件代码、主机声明和确认标记。');
  const aliasInput=h('input',{type:'text',maxlength:'160',id:'hpp-install-name',
    'data-hpp-field':'display-name',placeholder:'留空沿用插件原名',autocomplete:'off'});
  const rating=h('select',{'data-hpp-field':'review-rating',id:'hpp-review-rating'},
    h('option',{value:''},'未分级 · 待审核'),h('option',{value:'general'},'已复核为普通内容'),
    h('option',{value:'mixed'},'混合内容 · 不启用'),h('option',{value:'adult'},'成人内容 · 不启用'));
  const reviewPanel=h('div',{class:'hpp-upgrade-diff',hidden:true},
    h('label',{for:'hpp-review-rating'},'MyTV 本地分级（本版本）'),rating,
    h('p',{},'请核查内容和使用授权。保存订阅可留待复核，未审核不能安装。仅生成运行副本，保留上游原文。'));
  rating.addEventListener('change',()=>{confirmInput.checked=false;updateInstallControls()});
  const installForm = h('form', {
    class: 'hpp-install-form',
    'data-hpp-action': 'install-form',
    novalidate: true,
    autocomplete: 'off',
  },
  reviewPanel,
  h('div',{class:'field'},h('label',{for:'hpp-install-name'},'MyTV 显示名称（可选）'),aliasInput),
  h('div', { class: 'form-grid-2 hpp-host-grid' },
    h('div', { class: 'field' },
      h('label', { for: 'hpp-api-host' }, 'API 主机（可留空）'),
      apiHostInput,
      h('p', { class: 'field-hint' }, '可留空；填写时只写精确 HTTPS 主机名，不含协议、路径、端口或通配符。')),
    h('div', { class: 'field' },
      h('label', { for: 'hpp-media-host' }, '媒体主机'),
      mediaHostInput,
      h('p', { class: 'field-hint' }, '必填。只填写媒体域名，不含协议、路径、端口或通配符。'))),
  h('div', { class: 'hpp-confirm-row' }, confirmedLabel),
  h('div', { class: 'form-actions hpp-actions' }, installBtn, installHint));
  setHidden(installForm, true);
  setHidden(installError, true);

  const installSection = h('section', { class: 'hpp-subsection', 'aria-label': 'HPP 插件安装设置' },
    staticMeta, installForm, installError);
  setHidden(installSection, true);

  const configMount = h('div', { class: 'hpp-admin-config-mount' });
  const listEl = h('div', { class: 'hpp-admin-list', 'data-hpp-role': 'admin-list', 'aria-live': 'polite' },
    h('p', { class: 'field-hint' }, '正在加载 HPP 插件…'));
  const refreshBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost btn-sm',
    'data-hpp-action': 'admin-refresh',
  }, '刷新列表');

  const labOutput=h('div',{role:'status','data-hpp-role':'lab-output'});
  let labRun=null;
  const labButton=h('button',{type:'button',class:'btn btn-soft btn-sm','data-hpp-action':'host-lab'},'运行本机自检');
  labButton.addEventListener('click',async()=>{
    if(labRun){labRun.abort();return;}
    const run=labRun=new AbortController();
    labButton.textContent='停止自检';
    labOutput.replaceChildren();
    const rows=new Map();
    let stage='加载自检模块';
    try{
      const {runHostLab}=await import('./hpp-lab.js');
      await runHostLab(run.signal,(label,result)=>{
        if(!alive()||run.signal.aborted)return;
        stage=label;
        if(!rows.has(label)){const row=h('p',{class:'field-hint'});rows.set(label,row);labOutput.append(row);}
        rows.get(label).textContent=label+' · '+result;
      });
      if(alive()&&!run.signal.aborted)labOutput.append(h('p',{},'本机自检通过。未访问真实上游或播放视频。'));
    }catch{
      if(alive()&&!run.signal.aborted)labOutput.append(h('p',{class:'form-error'},stage+'失败，请检查浏览器是否支持 Worker 和 WASM。'));
    }finally{
      if(alive()&&run.signal.aborted)labOutput.replaceChildren(h('p',{},'已停止自检。'));
      labRun=null;labButton.textContent='运行本机自检';
    }
  });
  const container = h('div', { class: 'hpp-center hpp-admin' },
    h('div', { class: 'card-head hpp-card-head' },
      h('div', {},
        h('h3', { class: 'card-title' }, 'HPP 插件中心'),
        h('p', { class: 'section-sub' },
          '可自定义名称和授权主机。预览同一插件的新版文件可比较版本并更新，预览不会执行脚本。')),
      h('span', { class: 'badge badge-muted' }, '隔离运行时')),
    feedback,
    h('section', { class: 'hpp-subsection', 'aria-label': '预览并安装 HPP 插件' },
      h('h4', { class: 'hpp-subtitle' }, '预览、安装或更新'),
      previewForm, previewError, installSection),
    h('section', { class: 'hpp-subsection', 'aria-label': '已安装 HPP 插件' },
      h('div', { class: 'hpp-list-head' },
        h('h4', { class: 'hpp-subtitle' }, '已安装插件'),
        refreshBtn),
      listError, configMount, listEl),
    h('details',{class:'hpp-safe-details'},h('summary',{},'兼容性实验室 · 本机自检'),
      h('p',{class:'field-hint'},'仅运行 MyTV 自带的模拟样本，检查当前浏览器的宿主能力，不执行已安装插件。'),labButton,labOutput));

  root.replaceChildren(container);

  function updatePreviewControls() {
    previewBtn.disabled = previewBusy || installBusy;
    previewBtn.textContent = previewBusy ? '预览中…' : '预览插件';
  }

  function installBlockReason() {
    if (!previewState) return '请先完成静态预览。';
    if (previewState.tooLarge) return '插件代码超过 256 KiB 限制。';
    if (!previewState.meta.found) return '未找到可静态识别的 meta 声明。';
    if (previewState.meta.missing.length) return 'meta 缺少完整声明：' + previewState.meta.missing.join('、') + '。';
    const declaredAdult = previewState.meta.meta.mature === true;
    const reviewing=previewState.compatibility?.reviewRequired===true&&previewState.meta.meta.mature===undefined;
    if(reviewing&&rating.value!=='general')return '需要管理员逐项复核为普通内容后再次确认。';
    if (!reviewing && !declaredAdult && previewState.meta.meta.mature !== false) return '仅支持明确声明 mature 的插件。';
    if(!reviewing&&!declaredAdult&&previewState.compatibility?.admitted===false)return previewState.compatibility.reason;
    const old=previewState.previous;
    if(old){
      if(old.enabled)return '更新前请先停用插件，然后重新预览。';
      const parts=String(previewState.meta.meta.version).split('.');
      const prior=old.version.split('.');
      const index=parts.findIndex((v,i)=>v!==prior[i]);
      if(index<0||parts[index].length<prior[index].length||
        (parts[index].length===prior[index].length&&parts[index]<prior[index]))return '已安装相同或更新的版本。需要改名称或主机时请使用「配置」。';
    }
    if (!confirmInput.checked) return declaredAdult ? '必须确认成人声明插件仅隔离入库且不会运行。' : '必须勾选“仅安装明确声明为普通、非成人协议插件”。';
    return '';
  }

  function updateInstallControls() {
    const blocked = installBusy || previewBusy || Boolean(installBlockReason());
    installBtn.disabled = blocked;
    const upgrade=Boolean(previewState?.previous);
    installBtn.textContent = installBusy ? '正在保存…' : (upgrade?'确认更新并保持停用':'安装插件');
    aliasInput.disabled=installBusy||upgrade;
    urlInput.disabled = installBusy;
    apiHostInput.disabled = installBusy||upgrade;
    mediaHostInput.disabled = installBusy||upgrade;
    rating.disabled=installBusy;
    reviewPanel.hidden=!previewState?.compatibility?.reviewRequired;
    confirmInput.disabled = installBusy || (!reviewPanel.hidden && rating.value!=='general');
    confirmedText.textContent = previewState?.meta?.meta?.mature === true
      ? '确认成人声明插件仅隔离入库，保持停用且不会运行'
      : '仅安装明确声明为普通、非成人协议插件';
    installHint.textContent = installBusy
      ? '正在保存并刷新插件列表…'
      : (installBlockReason() || (upgrade?'确认替换后需手动重新启用。':'确认无误后安装，默认停用。'));
    updatePreviewControls();
  }

  function invalidatePreview({ keepError = false } = {}) {
    previewSeq += 1;
    previewBusy = false;
    previewState = null;
    metaContent.replaceChildren();
    setHidden(staticMeta, true);
    setHidden(installSection, true);
    setHidden(installForm, true);
    setHidden(installError, true);
    if (!keepError) setMessageNode(previewError, '');
    updateInstallControls();
  }

  function renderPreviewState() {
    if (!previewState) {
      setHidden(installSection, true);
      updateInstallControls();
      return;
    }
    metaContent.replaceChildren();
    const meta = previewState.meta.meta;
    if (previewState.meta.found && meta) {
      metaContent.append(renderMetaList(h, meta));
      if (previewState.meta.missing.length) {
        metaContent.append(h('p', { class: 'hpp-warning', role: 'note' },
          '静态 meta 缺少必需字段：' + previewState.meta.missing.join('、') + '。'));
      }
      if (meta.mature === true) {
        metaContent.append(h('p', { class: 'hpp-warning', role: 'note' },
          '此插件明确标记为成人协议；管理员可隔离入库，但插件保持停用且不会运行。'));
      }
      if (Array.isArray(meta.linkDomains) && meta.linkDomains.length) {
        metaContent.append(h('p', { class: 'field-hint' },
          '静态声明域名：' + meta.linkDomains.join('、')));
      }
    } else {
      metaContent.append(h('p', { class: 'hpp-warning', role: 'note' },
        '未找到可静态识别的 meta 声明（仅扫描文本，未执行插件）。'));
    }
    const check=previewState.compatibility;
    if(check){
      metaContent.append(h('p',{class:check.admitted?'field-hint':'hpp-warning','data-hpp-role':'compatibility'},check.reason));
      const diagnostics=renderCompatibilityDiagnostics(h,check.diagnostics);
      if(diagnostics)metaContent.append(diagnostics);
      for(const warning of check.warnings||[])metaContent.append(h('p',{class:'hpp-warning'},warning));
    }
    const old=previewState.previous;
    if(old){
      metaContent.append(h('div',{class:'hpp-upgrade-diff'},
        h('strong',{},'已安装版本 '+old.version+' → 预览版本 '+meta.version),
        h('p',{},'上游名称：'+old.originalName+' → '+meta.name),
        h('p',{},'更新后显示：'+(old.name===old.originalName?meta.name:old.name)),
        h('p',{},'保留安装编号和已授权主机，替换原代码，不保留旧版副本。更新后需重新启用并确认聚合搜索授权。')));
    }
    setHidden(staticMeta, false);
    setHidden(installSection, false);
    setHidden(installForm, false);
    updateInstallControls();
  }

  function normalizeRevision(value) {
    const number = typeof value === 'number'
      ? value
      : (typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN);
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
  }

  function normalizeAdminPlugin(raw, fallback = {}) {
    if (!isObject(raw)) return null;
    const id = raw.id === null || raw.id === undefined
      ? (fallback.id === null || fallback.id === undefined ? '' : String(fallback.id))
      : String(raw.id);
    const pluginId = raw.pluginId === null || raw.pluginId === undefined
      ? (fallback.pluginId === null || fallback.pluginId === undefined ? '' : String(fallback.pluginId))
      : String(raw.pluginId);
    const name = typeof raw.name === 'string' ? raw.name : (typeof fallback.name === 'string' ? fallback.name : '');
    const version = typeof raw.version === 'string' || typeof raw.version === 'number'
      ? String(raw.version)
      : (typeof fallback.version === 'string' || typeof fallback.version === 'number' ? String(fallback.version) : '');
    const originalName = typeof raw.originalName === 'string'
      ? raw.originalName
      : (typeof fallback.originalName === 'string' ? fallback.originalName : name);
    let displayName = '';
    if (typeof raw.displayName === 'string') displayName = raw.displayName;
    else if (name !== originalName) displayName = name;
    const revision = normalizeRevision(raw.revision);
    if (!id || revision === null) return null;
    return {
      id,
      pluginId,
      name,
      version,
      enabled: raw.enabled === true,
      apiHost: typeof raw.apiHost === 'string' ? raw.apiHost : (typeof fallback.apiHost === 'string' ? fallback.apiHost : ''),
      mediaHost: typeof raw.mediaHost === 'string' ? raw.mediaHost : (typeof fallback.mediaHost === 'string' ? fallback.mediaHost : ''),
      originalName,
      displayName,
      revision,
      reviewedRating: ['general', 'mixed', 'adult', 'pending'].includes(raw.reviewedRating) ? raw.reviewedRating : 'pending',
      originalMature: raw.originalMature === true ? true : raw.originalMature === false ? false : null,
    };
  }

  function findPlugin(id) {
    return plugins.find((plugin) => plugin.id === id) || null;
  }

  function upsertPluginFromDetail(detail) {
    const index = plugins.findIndex((plugin) => plugin.id === detail.id);
    const summary = {
      id: detail.id,
      pluginId: detail.pluginId,
      name: detail.name,
      version: detail.version,
      enabled: detail.enabled,
      apiHost: detail.apiHost,
      mediaHost: detail.mediaHost,
      originalName: detail.originalName,
      revision: detail.revision,
      reviewedRating: detail.reviewedRating,
    };
    if (index >= 0) plugins[index] = { ...plugins[index], ...summary };
    else plugins.push(summary);
    publishSummary('ready');
  }

  function controlsLocked() {
    return actionBusy || listBusy || configLoading || configSaving;
  }

  function validateDisplayName(value) {
    const raw = String(value ?? '').trim();
    if (/[\u0000-\u001f\u007f]/.test(raw)) {
      return { ok: false, message: '显示名称不能包含控制字符或换行。' };
    }
    if (raw.length > 160) {
      return { ok: false, message: '显示名称不能超过 160 个字符。' };
    }
    return { ok: true, value: raw };
  }

  function configHasHostChange(detail, controls = activeConfig) {
    if (!detail || !controls) return false;
    const savedApi = String(detail.apiHost || '').trim().toLowerCase();
    const savedMedia = String(detail.mediaHost || '').trim().toLowerCase();
    const draftApi = String(controls.apiHostInput.value ?? '').trim().toLowerCase();
    const draftMedia = String(controls.mediaHostInput.value ?? '').trim().toLowerCase();
    return draftApi !== savedApi || draftMedia !== savedMedia;
  }

  function configHasChanges(detail, controls = activeConfig) {
    if (!detail || !controls) return false;
    const savedName = String(detail.displayName ?? '').trim();
    const draftName = String(controls.displayNameInput.value ?? '').trim();
    return draftName !== savedName || configHasHostChange(detail, controls);
  }

  function setConfigError(message) {
    configError = message || '';
    if (activeConfig && activeConfig.errorNode) {
      setMessageNode(activeConfig.errorNode, configError);
    }
  }

  function focusConfigTrigger(id) {
    const trigger = configTriggers.get(id);
    if (trigger && typeof trigger.focus === 'function') trigger.focus();
  }

  function onConfigKeydown(event) {
    if (!event || event.key !== 'Escape') return;
    if (configSaving) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    closeConfiguration({ restoreFocus: true });
  }

  function renderConfigLoading(plugin) {
    const name = textValue(plugin.name, 120) || '未命名 HPP 插件';
    const cancelBtn = h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-sm',
      'data-hpp-action': 'configure-cancel',
    }, '取消');
    const panel = h('section', {
      id: 'hpp-admin-plugin-config',
      class: 'hpp-admin-config hpp-config-state',
      'data-hpp-role': 'config-panel',
      'aria-labelledby': 'hpp-config-title',
      tabindex: '-1',
    },
    h('div', { class: 'hpp-config-head' },
      h('div', {},
        h('h4', { class: 'hpp-subtitle hpp-config-title', id: 'hpp-config-title' }, '配置“' + name + '”'),
        h('p', { class: 'field-hint' }, '正在读取最新配置、原始名称与修订号…'))),
    h('div', { class: 'form-actions hpp-actions hpp-config-actions' }, cancelBtn));
    cancelBtn.addEventListener('click', () => closeConfiguration({ restoreFocus: true }));
    panel.addEventListener('keydown', onConfigKeydown);
    activeConfig = null;
    configMount.replaceChildren(panel);
  }

  function renderConfigError() {
    const plugin = findPlugin(configPluginId);
    const name = textValue((plugin && plugin.name) || '该插件', 120);
    const retryBtn = h('button', {
      type: 'button',
      class: 'btn btn-primary btn-sm',
      'data-hpp-action': 'configure-retry',
    }, '重新加载');
    const cancelBtn = h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-sm',
      'data-hpp-action': 'configure-cancel',
    }, '关闭');
    const errorNode = h('p', {
      class: 'form-error hpp-error',
      role: 'alert',
      'data-hpp-role': 'config-error',
    }, configError || '加载插件配置失败，请稍后重试。');
    const panel = h('section', {
      id: 'hpp-admin-plugin-config',
      class: 'hpp-admin-config hpp-config-state',
      'data-hpp-role': 'config-panel',
      'aria-labelledby': 'hpp-config-title',
      tabindex: '-1',
    },
    h('div', { class: 'hpp-config-head' },
      h('h4', { class: 'hpp-subtitle hpp-config-title', id: 'hpp-config-title' }, '配置“' + name + '”')),
    errorNode,
    h('div', { class: 'form-actions hpp-actions hpp-config-actions' }, retryBtn, cancelBtn));
    retryBtn.addEventListener('click', () => {
      const current = findPlugin(configPluginId);
      if (current) void openConfiguration(current);
    });
    cancelBtn.addEventListener('click', () => closeConfiguration({ restoreFocus: true }));
    panel.addEventListener('keydown', onConfigKeydown);
    activeConfig = null;
    configMount.replaceChildren(panel);
  }

  function renderConfigPanel(focusMode = '') {
    const detail = configDetail;
    if (!detail) return;
    const original = detail.originalName || detail.name || '未命名 HPP 插件';
    const effective = detail.name || original;
    const originalDisplay = textValue(original, 160);
    const effectiveDisplay = textValue(effective, 160);
    const displayNameInput = h('input', {
      id: 'hpp-config-display-name',
      type: 'text',
      maxlength: '160',
      placeholder: '留空恢复原始名称：' + originalDisplay,
      autocomplete: 'off',
      'aria-describedby': 'hpp-config-name-hint hpp-config-name-preview',
      'data-hpp-field': 'config-display-name',
    });
    displayNameInput.value = detail.displayName || '';
    const resetNameBtn = h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-sm hpp-config-reset-name',
      'data-hpp-action': 'configure-reset-name',
      'aria-label': '还原原始名称 ' + originalDisplay,
    }, '还原原名');
    const namePreview = h('p', {
      class: 'field-hint hpp-config-preview',
      id: 'hpp-config-name-preview',
      'data-hpp-role': 'config-name-preview',
      'aria-live': 'polite',
    });
    const apiHostInput = h('input', {
      id: 'hpp-config-api-host',
      type: 'text',
      inputmode: 'url',
      maxlength: '253',
      placeholder: 'api.example.com（可留空）',
      autocomplete: 'off',
      spellcheck: 'false',
      'data-hpp-field': 'config-api-host',
    });
    apiHostInput.value = detail.apiHost || '';
    const mediaHostInput = h('input', {
      id: 'hpp-config-media-host',
      type: 'text',
      inputmode: 'url',
      maxlength: '253',
      placeholder: 'media.example.com（可留空）',
      autocomplete: 'off',
      spellcheck: 'false',
      'data-hpp-field': 'config-media-host',
    });
    mediaHostInput.value = detail.mediaHost || '';
    const ratingSelect = h('select', { 'data-hpp-field': 'config-rating', 'aria-label': 'MyTV 本地分级' },
      h('option', { value: 'general' }, '普通'), h('option', { value: 'mixed' }, '混合'),
      h('option', { value: 'adult' }, '成人'), h('option', { value: 'pending' }, '待审'));
    ratingSelect.value = detail.reviewedRating || 'pending';
    ratingSelect.disabled = detail.originalMature === true;
    const confirmHosts = h('input', {
      type: 'checkbox',
      'data-hpp-field': 'config-confirmed-hosts',
      'aria-label': '确认主机变更并保持插件停用',
    });
    confirmHosts.checked = false;
    const confirmHostsRow = h('div', {
      class: 'hpp-confirm-row hpp-config-confirm-row',
      'data-hpp-role': 'config-confirm-row',
    },
    h('label', { class: 'hpp-confirm' },
      confirmHosts,
      h('span', {}, '我已核对上述主机变更，确认保存后插件保持停用，需手动重新启用。')));
    const hostNotice = h('p', {
      class: 'hpp-warning hpp-config-host-notice',
      role: 'note',
      'data-hpp-role': 'config-host-notice',
    });
    const note = h('p', { class: 'hpp-config-note' },
      '显示名称留空并保存会恢复原始名称。主机只接受精确 HTTPS 域名，不会增加默认网络授权；修改任一主机必须先停用插件并明确确认，保存后继续保持停用。插件 ID、代码、协议、分级与版本在这里不可修改。');
    const errorNode = h('p', {
      class: 'form-error hpp-error',
      role: 'alert',
      'data-hpp-role': 'config-error',
    });
    setMessageNode(errorNode, configError);
    const feedbackNode = h('p', {
      class: 'feedback hpp-feedback is-success',
      role: 'status',
      'data-hpp-role': 'config-feedback',
    });
    setMessageNode(feedbackNode, configNotice);
    const saveHint = h('p', {
      class: 'field-hint hpp-config-save-hint',
      id: 'hpp-config-save-hint',
      'data-hpp-role': 'config-save-hint',
    });
    const resetNameHint = h('p', { class: 'field-hint', id: 'hpp-config-name-hint' },
      '可自定义显示名称；留空或点击“还原原名”后保存，即恢复原始名称“' + originalDisplay + '”。');
    const saveBtn = h('button', {
      type: 'button',
      class: 'btn btn-primary',
      'data-hpp-action': 'configure-save',
      'aria-describedby': 'hpp-config-save-hint',
    }, '保存配置');
    const cancelBtn = h('button', {
      type: 'button',
      class: 'btn btn-ghost',
      'data-hpp-action': 'configure-cancel',
    }, '取消');

    const compare = h('dl', {
      class: 'hpp-config-compare',
      'data-hpp-role': 'config-compare',
    },
    h('div', { class: 'hpp-config-compare-row' },
      h('dt', {}, '原始名称'),
      h('dd', {}, originalDisplay)),
    h('div', { class: 'hpp-config-compare-row' },
      h('dt', {}, '当前生效名称'),
      h('dd', {}, effectiveDisplay)),
    h('div', { class: 'hpp-config-compare-row' },
      h('dt', {}, '当前生效 API 主机'),
      h('dd', {}, textValue(detail.apiHost, 253) || '未设置')),
    h('div', { class: 'hpp-config-compare-row' },
      h('dt', {}, '当前生效媒体主机'),
      h('dd', {}, textValue(detail.mediaHost, 253) || '未设置')));

    const form = h('form', {
      class: 'hpp-config-form',
      'data-hpp-action': 'configure-form',
      novalidate: true,
      autocomplete: 'off',
    },
    h('div', { class: 'hpp-config-name-row' },
      h('div', { class: 'field' },
        h('label', { for: 'hpp-config-display-name' }, '显示名称'),
        displayNameInput,
        resetNameHint,
        namePreview),
      resetNameBtn),
    h('div', { class: 'form-grid-2 hpp-host-grid hpp-config-host-grid' },
      h('div', { class: 'field' },
        h('label', { for: 'hpp-config-api-host' }, 'API 主机（可留空）'),
        apiHostInput,
        h('p', { class: 'field-hint' }, '只填写精确 HTTPS 主机名，不含协议、路径、端口或通配符。')),
      h('div', { class: 'field' },
        h('label', { for: 'hpp-config-media-host' }, '媒体主机（可留空）'),
        mediaHostInput,
        h('p', { class: 'field-hint' }, '只填写精确 HTTPS 主机名，不含协议、路径、端口或通配符。'))),
    h('div', { class: 'field' }, h('label', {}, 'MyTV 本地分级'), ratingSelect,
      h('p', { class: 'field-hint' }, detail.originalMature === true ? '原始成人声明不可降级。' : '受限分级会自动停用；切回普通后仍需手动启用。')),
    hostNotice,
    confirmHostsRow,
    errorNode,
    h('div', { class: 'form-actions hpp-actions hpp-config-actions' },
      saveBtn, cancelBtn, saveHint));

    const panel = h('section', {
      id: 'hpp-admin-plugin-config',
      class: 'hpp-admin-config',
      'data-hpp-role': 'config-panel',
      'aria-labelledby': 'hpp-config-title',
      tabindex: '-1',
    },
    h('div', { class: 'hpp-config-head' },
      h('div', {},
        h('h4', { class: 'hpp-subtitle hpp-config-title', id: 'hpp-config-title' }, '配置“' + textValue(effective, 120) + '”'),
        h('p', { class: 'field-hint' }, '原始名称与当前生效值对比如下；保存时会携带当前修订号以防覆盖其他修改。')),
      h('span', { class: 'badge ' + (detail.enabled ? 'is-on' : 'is-off') },
        detail.enabled ? '已启用' : '已停用')),
    compare,
    note,
    feedbackNode,
    form);

    activeConfig = {
      panel,
      displayNameInput,
      apiHostInput,
      mediaHostInput,
      ratingSelect,
      confirmHosts,
      confirmHostsRow,
      hostNotice,
      namePreview,
      errorNode,
      feedbackNode,
      saveHint,
      resetNameBtn,
      saveBtn,
      cancelBtn,
    };

    displayNameInput.addEventListener('input', () => {
      setConfigError('');
      updateConfigControls();
    });
    ratingSelect.addEventListener('change', () => {
      setConfigError('');
      updateConfigControls();
    });
    apiHostInput.addEventListener('input', () => {
      confirmHosts.checked = false;
      setConfigError('');
      updateConfigControls();
    });
    mediaHostInput.addEventListener('input', () => {
      confirmHosts.checked = false;
      setConfigError('');
      updateConfigControls();
    });
    confirmHosts.addEventListener('change', () => {
      setConfigError('');
      updateConfigControls();
    });
    resetNameBtn.addEventListener('click', () => {
      if (resetNameBtn.disabled || configSaving) return;
      displayNameInput.value = '';
      setConfigError('');
      updateConfigControls();
      if (typeof displayNameInput.focus === 'function') displayNameInput.focus();
    });
    cancelBtn.addEventListener('click', () => closeConfiguration({ restoreFocus: true }));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void submitConfiguration();
    });
    saveBtn.addEventListener('click', () => { void submitConfiguration(); });
    panel.addEventListener('keydown', onConfigKeydown);
    configMount.replaceChildren(panel);
    updateConfigControls();
    if (focusMode === 'field' && typeof displayNameInput.focus === 'function') displayNameInput.focus();
    if (focusMode === 'panel' && typeof panel.focus === 'function') {
      panel.focus();
      if (typeof panel.scrollIntoView === 'function') panel.scrollIntoView({ block: 'nearest' });
    }
  }

  function updateConfigControls() {
    if (!activeConfig || !configDetail) return;
    const c = activeConfig;
    const detail = configDetail;
    const saving = configSaving;
    const original = detail.originalName || detail.name || '未命名 HPP 插件';
    const draftName = String(c.displayNameInput.value ?? '').trim();
    const nameAfterSave = draftName || original;
    c.namePreview.textContent = draftName
      ? '保存后生效名称：' + textValue(nameAfterSave, 160) + '（原始名称仍为“' + textValue(original, 160) + '”）'
      : '保存后生效名称：' + textValue(original, 160) + '（已还原原始名称）';

    const hostChanged = configHasHostChange(detail, c);
    const hasChanges = configHasChanges(detail, c) || c.ratingSelect.value !== (detail.reviewedRating || 'pending');
    const savedApi = String(detail.apiHost || '').trim();
    const savedMedia = String(detail.mediaHost || '').trim();
    const draftApi = String(c.apiHostInput.value ?? '').trim();
    const draftMedia = String(c.mediaHostInput.value ?? '').trim();
    const hostParts = [];
    if (draftApi.toLowerCase() !== savedApi.toLowerCase()) {
      hostParts.push('API 主机：' + (textValue(savedApi, 253) || '未设置') + ' → ' + (textValue(draftApi, 253) || '未设置'));
    }
    if (draftMedia.toLowerCase() !== savedMedia.toLowerCase()) {
      hostParts.push('媒体主机：' + (textValue(savedMedia, 253) || '未设置') + ' → ' + (textValue(draftMedia, 253) || '未设置'));
    }
    if (hostChanged && detail.enabled) {
      c.hostNotice.textContent = '主机已变更（' + hostParts.join('；') + '）。当前插件处于启用状态，必须先停用：请先关闭设置并在列表点击“停用”，再回来修改主机并确认；保存后仍保持停用。';
    } else if (hostChanged) {
      c.hostNotice.textContent = '主机变更说明（' + hostParts.join('；') + '）：这会改变插件可访问的精确 HTTPS 主机范围，不会增加默认网络授权。请核对后勾选确认；保存后插件继续保持停用。';
    } else {
      c.hostNotice.textContent = '';
    }
    setHidden(c.hostNotice, !hostChanged);
    setHidden(c.confirmHostsRow, !hostChanged);
    if (!hostChanged) c.confirmHosts.checked = false;
    if (hostChanged && detail.enabled) c.confirmHosts.checked = false;

    c.displayNameInput.disabled = saving;
    c.ratingSelect.disabled = saving || detail.originalMature === true;
    c.apiHostInput.disabled = saving;
    c.mediaHostInput.disabled = saving;
    c.confirmHosts.disabled = saving || detail.enabled;
    c.resetNameBtn.disabled = saving || !String(c.displayNameInput.value ?? '').trim();
    c.cancelBtn.disabled = saving;

    let saveDisabled = saving || (!hasChanges && c.ratingSelect.value === (detail.reviewedRating || 'pending'));
    if (hostChanged && detail.enabled) saveDisabled = true;
    if (hostChanged && !c.confirmHosts.checked) saveDisabled = true;
    c.saveBtn.disabled = saveDisabled;
    c.saveBtn.textContent = saving ? '保存中…' : '保存配置';
    if (saving) c.saveHint.textContent = '正在保存配置并校验修订号…';
    else if (!hasChanges) c.saveHint.textContent = '当前没有待保存的修改。';
    else if (hostChanged && detail.enabled) c.saveHint.textContent = '主机已变更：请先停用插件后再保存，保存后继续保持停用。';
    else if (hostChanged && !c.confirmHosts.checked) c.saveHint.textContent = '请先勾选主机变更确认项。';
    else c.saveHint.textContent = '保存时只提交显示名称、主机、确认标记和当前修订号。';
  }

  async function openConfiguration(plugin) {
    if (!plugin || !plugin.id || controlsLocked()) return;
    const seq = ++configSeq;
    configLoading = true;
    configSaving = false;
    configPluginId = plugin.id;
    configDetail = null;
    configError = '';
    configNotice = '';
    activeConfig = null;
    setMessageNode(listError, '');
    setFeedback(feedback, '');
    renderConfigLoading(plugin);
    renderAdminList();
    try {
      const data = await apiRequest('/api/admin/hpp/' + encodeURIComponent(plugin.id));
      if (!alive() || seq !== configSeq) return;
      const detail = normalizeAdminPlugin(data && data.plugin);
      if (!detail || detail.id !== plugin.id) {
        throw new Error('插件配置响应格式无效或与所选插件不一致。');
      }
      configDetail = detail;
      configLoading = false;
      upsertPluginFromDetail(detail);
      renderAdminList();
      renderConfigPanel('field');
    } catch (error) {
      if (!alive() || seq !== configSeq) return;
      configLoading = false;
      configError = errorMessage(error, '加载插件配置失败，请稍后重试。');
      renderConfigError();
      renderAdminList();
    } finally {
      if (alive() && seq === configSeq && configLoading) {
        configLoading = false;
        renderAdminList();
      }
    }
  }

  function closeConfiguration({ restoreFocus = true } = {}) {
    if (configSaving) return;
    const previousId = configPluginId;
    configSeq += 1;
    configLoading = false;
    configPluginId = '';
    configDetail = null;
    configError = '';
    configNotice = '';
    activeConfig = null;
    configMount.replaceChildren();
    renderAdminList();
    if (restoreFocus && previousId) focusConfigTrigger(previousId);
  }

  function isConflictError(error) {
    if (!error || typeof error !== 'object') return false;
    const status = Number(error.status);
    const code = String(error.code || '');
    return status === 409 || /conflict|revision|stale/i.test(code);
  }

  async function submitConfiguration() {
    if (configSaving || configLoading || !configDetail || !activeConfig) return;
    if (actionBusy || listBusy) return;
    const seq = configSeq;
    const detail = configDetail;
    const c = activeConfig;
    const checkedName = validateDisplayName(c.displayNameInput.value);
    const checkedApi = validateHost(c.apiHostInput.value, 'API 主机');
    const checkedMedia = validateHost(c.mediaHostInput.value, '媒体主机');
    if (!checkedName.ok) {
      setConfigError(checkedName.message);
      updateConfigControls();
      return;
    }
    if (!checkedApi.ok) {
      setConfigError(checkedApi.message);
      updateConfigControls();
      return;
    }
    if (!checkedMedia.ok) {
      setConfigError(checkedMedia.message);
      updateConfigControls();
      return;
    }
    const hostChanged = checkedApi.value !== String(detail.apiHost || '').trim().toLowerCase()
      || checkedMedia.value !== String(detail.mediaHost || '').trim().toLowerCase();
    const ratingChanged = c.ratingSelect.value !== (detail.reviewedRating || 'pending');
    const hasChanges = checkedName.value !== String(detail.displayName ?? '').trim() || hostChanged || ratingChanged;
    if (!hasChanges) {
      setConfigError('当前没有待保存的修改。');
      updateConfigControls();
      return;
    }
    if (hostChanged && detail.enabled) {
      setConfigError('修改主机前请先停用该插件；保存后仍保持停用。');
      updateConfigControls();
      return;
    }
    if (hostChanged && !c.confirmHosts.checked) {
      setConfigError('请先勾选主机变更确认项。');
      updateConfigControls();
      return;
    }

    setConfigError('');
    configNotice = '';
    setMessageNode(c.feedbackNode, '');
    configSaving = true;
    updateConfigControls();
    renderAdminList();
    let saved = false;
    try {
      let currentRevision = detail.revision;
      if (ratingChanged) {
        const rated = await apiRequest('/api/admin/hpp/' + encodeURIComponent(detail.id), { method: 'PATCH', body: {
          action: 'rating', revision: currentRevision, reviewedRating: c.ratingSelect.value,
        } });
        if (!alive() || seq !== configSeq) return;
        const ratedDetail = normalizeAdminPlugin(rated && rated.plugin, detail);
        if (!ratedDetail || ratedDetail.id !== detail.id) throw new Error('插件分级保存响应格式无效。');
        configDetail = ratedDetail;
        upsertPluginFromDetail(ratedDetail);
        currentRevision = ratedDetail.revision;
        if (!hostChanged && checkedName.value === String(detail.displayName ?? '').trim()) {
          saved = true;
          configSaving = false;
          configNotice = '已保存本地分级；受限分级已停用，切回普通后仍需手动启用。';
          setFeedback(feedback, configNotice, 'success');
          renderAdminList();
          renderConfigPanel('panel');
          return;
        }
      }
      const data = await apiRequest('/api/admin/hpp/' + encodeURIComponent(detail.id), {
        method: 'PATCH',
        body: {
          action: 'configure',
          revision: currentRevision,
          displayName: checkedName.value,
          apiHost: checkedApi.value,
          mediaHost: checkedMedia.value,
          confirmedHosts: hostChanged,
        },
      });
      if (!alive() || seq !== configSeq) return;
      const updated = normalizeAdminPlugin(data && data.plugin, detail);
      if (!updated || updated.id !== detail.id) {
        throw new Error('插件配置保存响应格式无效或与所选插件不一致。');
      }
      configDetail = updated;
      upsertPluginFromDetail(updated);
      saved = true;
      configSaving = false;
      const label = textValue(updated.name, 120) || 'HPP 插件';
      configNotice = hostChanged
        ? '已保存“' + label + '”的主机配置，插件保持停用；请核对后手动重新启用。'
        : '已保存“' + label + '”的配置。';
      setFeedback(feedback, configNotice, 'success');
      renderAdminList();
      renderConfigPanel('panel');
    } catch (error) {
      if (!alive() || seq !== configSeq) return;
      configSaving = false;
      let message = errorMessage(error, '保存插件配置失败，当前草稿已保留。');
      if (isConflictError(error)) {
        message += ' 配置可能已在其他页面更新，请关闭并重新打开设置获取最新修订号。';
      }
      setConfigError(message);
      updateConfigControls();
      renderAdminList();
    } finally {
      if (alive() && seq === configSeq && !saved && configSaving) {
        configSaving = false;
        updateConfigControls();
        renderAdminList();
      }
    }
  }

  function renderAdminList() {
    configTriggers.clear();
    const locked = controlsLocked();
    if (!plugins.length) {
      listEl.replaceChildren(h('p', { class: 'field-hint' },
        listBusy ? '正在加载 HPP 插件…' : '尚未安装 HPP 插件。'));
      refreshBtn.disabled = locked;
      refreshBtn.textContent = listBusy ? '刷新中…' : '刷新列表';
      return;
    }
    const rows = plugins.map((plugin) => {
      const name = textValue(plugin.name, 120) || '未命名 HPP 插件';
      const enabled = plugin.enabled === true;
      const configOpen = configPluginId === plugin.id;
      const detailForRow = configDetail && configDetail.id === plugin.id ? configDetail : null;
      const originalName = (detailForRow && detailForRow.originalName) || plugin.originalName || '';
      const configure = h('button', {
        type: 'button',
        class: 'btn btn-ghost btn-xs hpp-config-trigger' + (configOpen ? ' is-open' : ''),
        'data-hpp-action': 'configure',
        'data-plugin-id': String(plugin.id),
        'aria-label': '配置 ' + name,
        'aria-expanded': configOpen ? 'true' : 'false',
        'aria-controls': 'hpp-admin-plugin-config',
      }, configOpen ? '收起配置' : '配置');
      const toggle = h('button', {
        type: 'button',
        class: 'btn btn-soft btn-xs',
        'data-hpp-action': 'toggle',
        'aria-label': (enabled ? '停用 ' : '启用 ') + name,
      }, enabled ? '停用' : '启用');
      const remove = h('button', {
        type: 'button',
        class: 'btn btn-danger-ghost btn-xs',
        'data-hpp-action': 'delete',
        'aria-label': '卸载 ' + name,
      }, '卸载');
      configure.disabled = locked;
      toggle.disabled = locked || (!enabled && ['pending','mixed','adult'].includes(plugin.reviewedRating));
      remove.disabled = locked;
      configure.addEventListener('click', () => {
        if (configure.disabled || controlsLocked()) return;
        if (configOpen && (configDetail || configError)) {
          closeConfiguration({ restoreFocus: true });
        } else if (configOpen && configLoading) {
          return;
        } else {
          void openConfiguration(plugin);
        }
      });
      toggle.addEventListener('click', () => {
        if (toggle.disabled || controlsLocked()) return;
        void togglePlugin(plugin, toggle);
      });
      remove.addEventListener('click', () => {
        if (remove.disabled || controlsLocked()) return;
        void removePlugin(plugin, remove);
      });
      if (!configTriggers.has(plugin.id)) configTriggers.set(plugin.id, configure);

      const metaParts = [];
      if (plugin.pluginId) metaParts.push('插件 ID：' + textValue(plugin.pluginId, 120));
      metaParts.push('MyTV 本地分级：' + ({ general: '普通', mixed: '混合', adult: '成人', pending: '待审' }[plugin.reviewedRating] || '待审'));
      if (plugin.version) metaParts.push('版本：' + textValue(plugin.version, 80));
      if (originalName && textValue(originalName, 120) !== name) {
        metaParts.push('原始名称：' + textValue(originalName, 120));
      }

      return h('article', {
        class: 'hpp-admin-item' + (enabled ? ' is-enabled' : '') + (configOpen ? ' is-configuring' : ''),
        'data-plugin-id': String(plugin.id),
      },
      h('div', { class: 'hpp-admin-item-main' },
        h('div', { class: 'hpp-admin-item-title' },
          h('strong', {}, name),
          h('span', { class: 'badge ' + (enabled ? 'is-on' : 'is-off') }, enabled ? '已启用' : '已停用')),
        metaParts.length ? h('p', { class: 'field-hint' }, metaParts.join(' · ')) : null,
        h('p', { class: 'field-hint hpp-host-line' },
          'API 主机：' + (textValue(plugin.apiHost, 253) || '未设置'),
          ' · 媒体主机：' + (textValue(plugin.mediaHost, 253) || '未设置')),
      ),
      h('div', { class: 'hpp-admin-item-actions' }, configure, toggle, remove));
    });
    listEl.replaceChildren(...rows);
    refreshBtn.disabled = locked;
    refreshBtn.textContent = listBusy ? '刷新中…' : '刷新列表';
  }

  async function loadPlugins() {
    if (listBusy || configSaving) return false;
    if (configPluginId) closeConfiguration({ restoreFocus: false });
    const seq = ++listSeq;
    listBusy = true;
    setMessageNode(listError, '');
    publishSummary('loading');
    renderAdminList();
    let outcome = 'error';
    try {
      const data = await apiRequest('/api/admin/hpp');
      if (!alive() || seq !== listSeq) return false;
      if (!data || !Array.isArray(data.plugins)) {
        throw new Error('HPP 插件列表响应格式无效。');
      }
      plugins = data.plugins.filter(isObject).map((plugin) => ({
        id: plugin.id === null || plugin.id === undefined ? '' : String(plugin.id),
        pluginId: plugin.pluginId === null || plugin.pluginId === undefined ? '' : String(plugin.pluginId),
        name: typeof plugin.name === 'string' ? plugin.name : '',
        version: typeof plugin.version === 'string' || typeof plugin.version === 'number' ? String(plugin.version) : '',
        enabled: plugin.enabled === true,
        apiHost: typeof plugin.apiHost === 'string' ? plugin.apiHost : '',
        mediaHost: typeof plugin.mediaHost === 'string' ? plugin.mediaHost : '',
        originalName: typeof plugin.originalName === 'string' ? plugin.originalName : '',
        revision: normalizeRevision(plugin.revision),
        reviewedRating: plugin.reviewedRating,
      })).filter((plugin) => plugin.id);
      outcome = 'ready';
      renderAdminList();
      return true;
    } catch (error) {
      if (alive() && seq === listSeq) {
        setMessageNode(listError, errorMessage(error, '无法加载 HPP 插件列表，请稍后重试。'));
        renderAdminList();
      }
      return false;
    } finally {
      if (seq === listSeq) {
        listBusy = false;
        if (alive()) {
          renderAdminList();
          publishSummary(outcome);
        }
      }
    }
  }

  async function togglePlugin(plugin, trigger) {
    if (controlsLocked() || !plugin || !plugin.id) return;
    if (configPluginId) closeConfiguration({ restoreFocus: false });
    actionBusy = true;
    if (trigger) trigger.disabled = true;
    setMessageNode(listError, '');
    setFeedback(feedback, '');
    renderAdminList();
    const enabled = plugin.enabled !== true;
    const name = textValue(plugin.name, 120) || '该插件';
    try {
      await apiRequest('/api/admin/hpp/' + encodeURIComponent(plugin.id), {
        method: 'PATCH',
        body: { enabled, ...(Number.isSafeInteger(plugin.revision)?{revision:plugin.revision}:{}) },
      });
      if (!alive()) return;
      await loadPlugins();
      if (!alive()) return;
      setFeedback(feedback, (enabled ? '已启用' : '已停用') + ' HPP 插件“' + name + '”，列表已刷新。', 'success');
    } catch (error) {
      if (alive()) {
        setMessageNode(listError, errorMessage(error, '更新 HPP 插件状态失败，当前列表已保留。'));
      }
    } finally {
      actionBusy = false;
      if (alive()) renderAdminList();
    }
  }

  function canConfirm() {
    const view = root && root.ownerDocument && root.ownerDocument.defaultView;
    if (view && typeof view.confirm === 'function') return view.confirm.bind(view);
    if (typeof globalThis.confirm === 'function') return globalThis.confirm.bind(globalThis);
    return null;
  }

  async function removePlugin(plugin, trigger) {
    if (controlsLocked() || !plugin || !plugin.id) return;
    const name = textValue(plugin.name, 120) || '该插件';
    const confirmFn = canConfirm();
    if (!confirmFn) {
      setMessageNode(listError, '当前环境无法弹出确认框，已取消卸载。');
      return;
    }
    if (!confirmFn('确认卸载 HPP 插件“' + name + '”吗？卸载后会移除配置并从插件中心消失。')) {
      return;
    }
    if (configPluginId) closeConfiguration({ restoreFocus: false });
    actionBusy = true;
    if (trigger) trigger.disabled = true;
    setMessageNode(listError, '');
    setFeedback(feedback, '');
    renderAdminList();
    try {
      await apiRequest('/api/admin/hpp/' + encodeURIComponent(plugin.id), { method: 'DELETE' });
      if (!alive()) return;
      await loadPlugins();
      if (!alive()) return;
      setFeedback(feedback, '已卸载 HPP 插件“' + name + '”，列表已刷新。', 'success');
    } catch (error) {
      if (alive()) {
        setMessageNode(listError, errorMessage(error, '卸载 HPP 插件失败，当前列表已保留。'));
      }
    } finally {
      actionBusy = false;
      if (alive()) renderAdminList();
    }
  }

  async function submitPreview() {
    if (previewBusy || installBusy) return;
    setMessageNode(previewError, '');
    setMessageNode(installError, '');
    const checked = validateSinglePluginUrl(urlInput.value);
    if (!checked.ok) {
      invalidatePreview({ keepError: true });
      setMessageNode(previewError, checked.message);
      return;
    }
    const seq = ++previewSeq;
    confirmInput.checked=false;rating.value='';
    aliasInput.value=apiHostInput.value=mediaHostInput.value='';
    previewBusy = true;
    previewState = null;
    setHidden(installSection, true);
    updateInstallControls();
    try {
      const data = await apiRequest('/api/admin/hpp/preview', {
        method: 'POST',
        body: { url: checked.value },
      });
      if (!alive() || seq !== previewSeq) return;
      const code = data && typeof data.code === 'string' ? data.code : '';
      if (!code.trim()) throw new Error('预览响应没有返回可识别的插件代码。');
      const tooLarge = byteSize(code) > MAX_HPP_CODE_BYTES;
      if (tooLarge) {
        previewState = { code: '', meta: { found: false, meta: null, missing: ['id', 'name', 'version'] }, tooLarge: true };
        renderPreviewState();
        setHidden(installForm, true);
        throw new Error('插件代码超过 256 KiB 限制，无法安装。');
      }
      const meta = readStaticMeta(code);
      const compatibility=data.compatibility;
      if((compatibility?.admitted||compatibility?.reviewRequired)&&compatibility.meta){
        meta.meta={...meta.meta,...compatibility.meta};
        meta.found=true;
        meta.missing=[];
      }
      if ((urlInput.dataset?.expectedId && meta.meta?.id !== urlInput.dataset.expectedId) ||
          (urlInput.dataset?.expectedVersion && meta.meta?.version !== urlInput.dataset.expectedVersion)) {
        throw new Error('插件文件与订阅声明的 ID 或版本不一致，请先刷新订阅。');
      }
      let previous=null;
      if(compatibility?.admitted||compatibility?.reviewRequired){
        const existing=plugins.find(p=>p.pluginId===meta.meta.id);
        if(existing){
          const detail=await apiRequest('/api/admin/hpp/'+encodeURIComponent(existing.id));
          if(!alive()||seq!==previewSeq)return;
          previous=normalizeAdminPlugin(detail?.plugin);
          if(!previous||previous.pluginId!==meta.meta.id)throw new Error('无法核对已安装版本，请刷新后重试。');
          aliasInput.value=previous.displayName;
          apiHostInput.value=previous.apiHost;
          mediaHostInput.value=previous.mediaHost;
        }
      }
      previewState = { code, meta, tooLarge: false, compatibility, previous };
      renderPreviewState();
    } catch (error) {
      if (alive() && seq === previewSeq) {
        setMessageNode(previewError, errorMessage(error, '插件预览失败，请检查地址后重试。'));
      }
    } finally {
      if (seq === previewSeq) {
        previewBusy = false;
        if (alive()) updateInstallControls();
      }
    }
  }

  previewForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitPreview();
  });
  previewBtn.addEventListener('click', () => { void submitPreview(); });

  urlInput.addEventListener('input', () => {
    if (urlInput.dataset) {
      delete urlInput.dataset.expectedId;
      delete urlInput.dataset.expectedVersion;
    }
    if (installBusy) return;
    invalidatePreview();
  });

  confirmInput.addEventListener('change', () => {
    updateInstallControls();
  });

  async function submitInstall() {
    if (installBusy || previewBusy) return;
    setMessageNode(installError, '');
    const reason = installBlockReason();
    if (reason) {
      setMessageNode(installError, reason);
      updateInstallControls();
      return;
    }
    const localName=validateDisplayName(aliasInput.value||'');
    if(!localName.ok){
      setMessageNode(installError, localName.message);
      return;
    }
    const apiHost = validateHost(apiHostInput.value, 'API 主机');
    if (!apiHost.ok) {
      setMessageNode(installError, apiHost.message);
      return;
    }
    const mediaHost = validateHost(mediaHostInput.value, '媒体主机', { required: !previewState.previous });
    if (!mediaHost.ok) {
      setMessageNode(installError, mediaHost.message);
      return;
    }
    if (byteSize(previewState.code) > MAX_HPP_CODE_BYTES) {
      setMessageNode(installError, '插件代码超过 256 KiB 限制，无法安装。');
      return;
    }
    const body = {
      code: previewState.code,
      apiHost: apiHost.value,
      mediaHost: mediaHost.value,
      confirmedGeneral: true,
    };
    const previous=previewState.previous;
    const review=previewState.compatibility?.reviewRequired?{reviewedRating:rating.value}:{};
    Object.assign(body,review);
    if(!previous && aliasInput.value?.trim())body.displayName=aliasInput.value.trim();
    const installedLabel = aliasInput.value?.trim() || (previewState.meta.meta && textValue(previewState.meta.meta.name, 120)) || 'HPP 插件';
    installBusy = true;
    setMessageNode(installError, '');
    updateInstallControls();
    try {
      if(previous){
        await apiRequest('/api/admin/hpp/'+encodeURIComponent(previous.id)+'/upgrade',
          {method:'POST',body:{revision:previous.revision,code:body.code,confirmedGeneral:true,...review}});
      }else await apiRequest('/api/admin/hpp', { method: 'POST', body });
      if (!alive()) return;
      previewSeq += 1;
      previewBusy = false;
      previewState = null;
      urlInput.value = '';
      apiHostInput.value = '';
      mediaHostInput.value = '';
      confirmInput.checked = false;
      metaContent.replaceChildren();
      setHidden(staticMeta, true);
      setHidden(installSection, true);
      setHidden(installForm, true);
      await loadPlugins();
      if (alive()) {
        setFeedback(feedback, (previous?'已更新并停用“':'已安装“') + installedLabel + '”，插件列表已刷新。', 'success');
      }
    } catch (error) {
      if (alive()) {
        setMessageNode(installError, errorMessage(error, '安装 HPP 插件失败，请稍后重试。'));
      }
    } finally {
      installBusy = false;
      if (alive()) updateInstallControls();
    }
  }

  installForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitInstall();
  });
  installBtn.addEventListener('click', () => { void submitInstall(); });

  refreshBtn.addEventListener('click', () => {
    if (controlsLocked()) return;
    void loadPlugins();
  });

  updatePreviewControls();
  updateInstallControls();
  void loadPlugins();

  return () => {
    if (disposed) return;
    disposed = true;
    labRun?.abort();
    previewSeq += 1;
    listSeq += 1;
    configSeq += 1;
    configLoading = false;
    configSaving = false;
    activeConfig = null;
    if (typeof root.replaceChildren === 'function') root.replaceChildren();
  };
}

/* ------------------------------- user catalog ------------------------------- */

const MAX_HPP_RESTORE_PAGE = 40;
const MAX_HPP_RESTORE_DETAIL_DEPTH = 20;

function isPluginEnabled(plugin) {
  return isObject(plugin) && plugin.enabled !== false && plugin.enabled !== 0;
}

function normalizePlugin(plugin) {
  return {
    id: plugin.id === null || plugin.id === undefined ? '' : String(plugin.id),
    pluginId: plugin.pluginId === null || plugin.pluginId === undefined ? '' : String(plugin.pluginId),
    name: textValue(plugin.name, 120) || '未命名 HPP 插件',
    version: plugin.version === null || plugin.version === undefined ? '' : textValue(plugin.version, 80),
    apiHost: typeof plugin.apiHost === 'string' ? plugin.apiHost : '',
    mediaHost: typeof plugin.mediaHost === 'string' ? plugin.mediaHost : '',
  };
}

async function defaultCreateClient(config) {
  let runtime;
  try {
    runtime = await import(/* @vite-ignore */ HPP_CLIENT_URL);
  } catch {
    throw new Error('HPP 客户端运行时无法加载；失败不会回退到宿主执行。');
  }
  if (!runtime || typeof runtime.createHppClient !== 'function') {
    throw new Error('HPP 客户端运行时缺少 createHppClient；失败不会回退到宿主执行。');
  }
  return runtime.createHppClient(config);
}

function normalizeDeclaredAssetHost(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim().toLowerCase();
  if (!raw || raw.length > 253 || raw.includes('://')
      || /[\u0000-\u0020\u007f-\u009f/@?#\\*,\[\]%]/.test(raw)) return '';
  let host = raw;
  if (host.endsWith(':443') && !host.slice(0, -4).includes(':')) host = host.slice(0, -4);
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host || host.includes(':') || host.includes('[') || host.endsWith('.')) return '';
  return host;
}

function allowedHppAssetHosts(plugin) {
  const hosts = new Set();
  if (!isObject(plugin)) return hosts;
  for (const value of [plugin.mediaHost, plugin.apiHost]) {
    const host = normalizeDeclaredAssetHost(value);
    if (host) hosts.add(host);
  }
  return hosts;
}

function safeHppImageUrl(value, allowedHosts) {
  if (typeof value !== 'string') return '';
  if (!allowedHosts || typeof allowedHosts.has !== 'function' || allowedHosts.size === 0) return '';
  const raw = value.trim();
  if (!raw || raw.length > 2048) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password) return '';
    const host = parsed.hostname.toLowerCase();
    if (!allowedHosts.has(host)) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

function isLegacyTrustedOpenFilms(plugin, probe) {
  const meta = isObject(probe) && isObject(probe.meta) ? probe.meta : {};
  const declaredFeatures = Array.isArray(meta.features) ? meta.features : [];
  return isObject(plugin)
    && plugin.pluginId === 'open-films'
    && normalizeDeclaredAssetHost(plugin.mediaHost) === 'video.blender.org'
    && meta.id === 'open-films'
    && meta.version === '1.0.0'
    && declaredFeatures.length === 0;
}

function featureSetFromMeta(meta) {
  const values = meta && Array.isArray(meta.features) ? meta.features : [];
  const out = new Set();
  for (const value of values.slice(0, 50)) {
    if (typeof value !== 'string') continue;
    const normalized = value.trim().toLowerCase().replace(/:/g, '.');
    if (normalized) out.add(normalized);
  }
  return out;
}

function catalogCapabilitiesFromProbe(probe, plugin) {
  const result = isObject(probe) ? probe : {};
  const meta = isObject(result.meta) ? result.meta : {};
  const caps = isObject(result.capabilities) ? result.capabilities : {};
  const legacyOpenFilms = isLegacyTrustedOpenFilms(plugin, probe);
  const searchGroup = isObject(caps.search) ? caps.search : {};
  const mediaGroup = isObject(caps.media) ? caps.media : {};
  const catalogGroup = isObject(caps.catalog) ? caps.catalog : {};
  const homeGroup = isObject(caps.home) ? caps.home : {};
  const features = featureSetFromMeta(meta);
  const has = (...names) => names.some((name) => features.has(name));
  const search = typeof searchGroup.search === 'boolean' ? searchGroup.search : true;
  const getDetail = typeof mediaGroup.getDetail === 'boolean' ? mediaGroup.getDetail : true;
  const resolvePlayback = typeof mediaGroup.resolvePlayback === 'boolean' ? mediaGroup.resolvePlayback : true;
  // HPP 1 exposes only search/search-detail/playback. A plugin opts into an
  // automatic landing page or an empty query explicitly through meta.features
  // (or an explicit runtime capability extension when a host provides one).
  const declaredHome = catalogGroup.home === true || homeGroup.home === true || caps.home === true;
  const declaredEmpty = catalogGroup.emptyQuery === true || catalogGroup.empty === true
    || searchGroup.emptyQuery === true || searchGroup.empty === true;
  const home = search && (legacyOpenFilms || has('catalog.home', 'catalog.browse', 'home', 'browse', 'catalog') || declaredHome);
  const emptyQuery = search && (legacyOpenFilms || home || declaredEmpty || has(
    'catalog.emptyquery', 'catalog.empty-query', 'search.emptyquery', 'search.empty-query',
    'emptyquery', 'empty-query', 'empty_query',
  ));
  const pagination = search && (legacyOpenFilms || has('catalog.pagination', 'search.pagination', 'pagination')
    || catalogGroup.pagination === true || searchGroup.pagination === true);
  const categories = search && (has('catalog.categories', 'catalog.category', 'categories')
    || catalogGroup.categories === true);
  return {
    search,
    getDetail,
    resolvePlayback,
    home,
    emptyQuery,
    pagination,
    categories,
    features: Array.from(features),
  };
}

function appendCreditPart(parts, value, max = 300) {
  const text = textValue(value, max);
  if (!text) return;
  if (parts.some((item) => item === text || item.includes(text) || text.includes(item))) return;
  parts.push(text);
}

function normalizeCredit(source) {
  if (typeof source === 'string') return textValue(source, 420);
  if (!isObject(source)) return '';
  const parts = [];
  if (source.license !== undefined) appendCreditPart(parts, '许可：' + textValue(source.license, 80), 120);
  if (source.attribution !== undefined) appendCreditPart(parts, source.attribution, 360);
  if (isObject(source.author)) {
    if (source.author.name !== undefined) appendCreditPart(parts, source.author.name, 120);
    if (source.author.description !== undefined) appendCreditPart(parts, source.author.description, 420);
  } else if (typeof source.author === 'string') {
    appendCreditPart(parts, source.author, 200);
  }
  return textValue(parts.join(' · '), 520);
}

function normalizeTagList(value, limit = 6) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string' ? value.split(/[,，·]/) : [];
  const out = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const tag = textValue(entry, 30);
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length >= limit) break;
  }
  return out;
}

function normalizeDescription(raw) {
  const source = typeof raw === 'string' ? raw.replace(/\r\n?/g, '\n') : '';
  const paragraphs = source.split(/\n\s*\n/).map((part) => textValue(part, 700)).filter(Boolean).slice(0, 10);
  return {
    description: paragraphs.length ? paragraphs.join(' ') : '',
    paragraphs,
  };
}

function inferHppStreamFormat(url) {
  let pathname = '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return '';
    pathname = parsed.pathname.toLowerCase();
  } catch {
    return '';
  }
  if (pathname.endsWith('.m3u8') || pathname.endsWith('.m3u')) return 'hls';
  if (/\.(?:mp4|m4v|webm|mov|mkv|flv|mp3|m4a|aac|ogg|oga)$/.test(pathname)) return 'progressive';
  return '';
}

function supportedHppStreamFormat(stream) {
  if (typeof stream === 'string') return inferHppStreamFormat(stream.trim());
  if (!isObject(stream)) return '';
  if (stream.kind !== undefined && stream.kind !== null && stream.kind !== 'media') return '';
  if (stream.format === 'hls' || stream.format === 'progressive') return stream.format;
  if (stream.format !== undefined && stream.format !== null && stream.format !== '') return '';
  return inferHppStreamFormat(streamUrl(stream));
}

function normalizePagedResult(raw, requestedPage, assetHosts) {
  let itemsRaw = null;
  let meta = isObject(raw) ? raw : {};
  if (Array.isArray(raw)) itemsRaw = raw;
  else if (isObject(raw)) {
    if (Array.isArray(raw.list)) itemsRaw = raw.list;
    else if (Array.isArray(raw.items)) itemsRaw = raw.items;
    else if (Array.isArray(raw.results)) itemsRaw = raw.results;
    else if (Array.isArray(raw.data)) itemsRaw = raw.data;
    else if (isObject(raw.data)) {
      meta = Object.assign({}, raw, raw.data);
      if (Array.isArray(raw.data.list)) itemsRaw = raw.data.list;
      else if (Array.isArray(raw.data.items)) itemsRaw = raw.data.items;
      else if (Array.isArray(raw.data.results)) itemsRaw = raw.data.results;
      else if (Array.isArray(raw.data.data)) itemsRaw = raw.data.data;
    }
  }
  if (!Array.isArray(itemsRaw)) throw new Error('搜索响应格式无效。');

  const items = itemsRaw.filter((item) => typeof item === 'string' || isObject(item)).map((item) => {
    if (typeof item === 'string') {
      const name = textValue(item, 160) || '未命名结果';
      return {
        id: '',
        name,
        pic: '',
        year: '',
        type: '',
        note: '',
        cover: '',
        tags: [],
        credit: '',
        description: '',
        raw: item,
      };
    }
    const idValue = item.id ?? item.playId ?? item.vodId ?? item.videoId;
    const id = idValue === null || idValue === undefined ? '' : String(idValue).slice(0, 240);
    const name = textValue(item.name ?? item.title ?? item.videoName, 160) || '未命名结果';
    const rawYear = Number(item.year);
    const year = Number.isInteger(rawYear) && rawYear >= 1000 && rawYear <= 2999 ? String(rawYear) : '';
    const type = textValue(item.type ?? item.mediaType, 40);
    const tags = normalizeTagList(item.tags, 5);
    const tagLine = tags.slice(0, 3).join(' · ');
    const facts = [year, type, item.area, item.category, tagLine]
      .map((part) => textValue(part, 40)).filter(Boolean);
    const note = facts.length
      ? facts.join(' · ')
      : textValue(item.note ?? item.remarks ?? item.desc ?? '', 160);
    const cover = safeHppImageUrl(item.cover ?? item.poster ?? item.pic ?? item.image ?? item.thumb, assetHosts);
    const credit = normalizeCredit(item);
    const description = textValue(item.description ?? item.desc ?? '', 260);
    return { id, name, pic: cover, year, type, note, cover, tags, credit, description, raw: item };
  });

  const pageRaw = meta.page ?? meta.currentPage ?? meta.current ?? requestedPage;
  const pageNumber = Number(pageRaw);
  const page = Number.isInteger(pageNumber) && pageNumber > 0 ? pageNumber : requestedPage;
  const hasNextField = Object.prototype.hasOwnProperty.call(meta, 'next')
    || Object.prototype.hasOwnProperty.call(meta, 'nextCursor');
  const nextValue = meta.next !== undefined ? meta.next : meta.nextCursor;
  const nextCursor = typeof nextValue === 'string'
    ? nextValue.trim()
    : (typeof nextValue === 'number' && Number.isFinite(nextValue) ? String(nextValue) : '');
  const explicitMore = typeof meta.hasMore === 'boolean'
    ? meta.hasMore
    : typeof meta.hasNext === 'boolean'
      ? meta.hasNext
      : typeof meta.more === 'boolean' ? meta.more : null;
  const totalPages = Number(meta.totalPages ?? meta.pages ?? meta.pageCount);
  const totalRaw = Number(meta.total);
  const total = Number.isFinite(totalRaw) && totalRaw >= 0 ? Math.floor(totalRaw) : null;
  const pageSize = Number(meta.pageSize ?? meta.limit ?? meta.perPage);
  let hasMore = explicitMore === true || Boolean(nextCursor);
  if (explicitMore === null && !hasNextField && !nextCursor) {
    if (Number.isFinite(totalPages) && totalPages > 0) hasMore = page < totalPages;
    else if (total !== null) {
      const size = Number.isFinite(pageSize) && pageSize > 0 ? pageSize : items.length;
      hasMore = size > 0 && page * size < total;
    } else if (meta.nextPage !== undefined && meta.nextPage !== null && meta.nextPage !== false) {
      const next = Number(meta.nextPage);
      hasMore = Number.isFinite(next) ? next > page : true;
    }
  }
  return { items, page, hasMore, nextCursor, total };
}

const HPP_INSTALL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_HPP_SOURCE_PAGE = MAX_HPP_RESTORE_PAGE;

function hppAdapterError(code, message) {
  const error = new Error(message);
  error.name = 'HppAdapterError';
  error.code = code;
  return error;
}

function abortError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('HPP 操作已取消。');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError(signal);
}

function hppRequestOptions(signal) {
  return signal ? { signal } : undefined;
}

function disposeHppClient(client) {
  if (!client) return;
  try {
    if (typeof client.dispose === 'function') client.dispose();
    else if (typeof client.terminate === 'function') client.terminate();
  } catch { /* cleanup must not block the caller */ }
}

function isNonGeneralHppSource(value) {
  if (!isObject(value)) return false;
  if (value.mature === true || value.adult === true || value.private === true || value.restricted === true) {
    return true;
  }
  const rating = typeof value.rating === 'string' ? value.rating.trim().toLowerCase() : '';
  return rating === 'adult' || rating === 'mixed' || rating === 'restricted' || rating === 'private';
}

function validateAggregateSource(source) {
  if (!isObject(source) || source.kind !== 'hpp') {
    throw hppAdapterError('hpp_source_invalid', 'HPP 来源参数无效。');
  }
  if (source.aggregateEnabled !== true) {
    throw hppAdapterError('hpp_aggregate_not_allowed', '该 HPP 来源未显式允许参与跨源聚合。');
  }
  if (isNonGeneralHppSource(source)) {
    throw hppAdapterError('hpp_source_not_general', '仅普通 HPP 来源允许跨源聚合。');
  }
  if (typeof source.id !== 'string' || !source.id.startsWith('hpp:')) {
    throw hppAdapterError('hpp_source_invalid', 'HPP 来源标识必须为 hpp:<安装 UUID>。');
  }
  const installId = source.id.slice(4);
  if (!HPP_INSTALL_ID_RE.test(installId)) {
    throw hppAdapterError('hpp_source_invalid', 'HPP 来源的安装 UUID 无效。');
  }
  return installId;
}

function normalizeSourcePage(value) {
  if (value === undefined || value === null || value === '') return 1;
  const page = Number(value);
  if (!Number.isSafeInteger(page) || page < 1) {
    throw hppAdapterError('hpp_source_page_invalid', 'HPP 来源页码无效。');
  }
  if (page > MAX_HPP_SOURCE_PAGE) {
    throw hppAdapterError('hpp_source_page_limit', 'HPP 来源分页最多支持到第 ' + MAX_HPP_SOURCE_PAGE + ' 页。');
  }
  return page;
}

async function loadSearchHppRuntime() {
  let runtime;
  try {
    runtime = await import('./hpp-client.js');
  } catch {
    throw hppAdapterError('hpp_runtime_unavailable', 'HPP 客户端运行时无法加载；失败不会回退到宿主执行。');
  }
  if (!runtime || typeof runtime.createHppClient !== 'function') {
    throw hppAdapterError('hpp_runtime_unavailable', 'HPP 客户端运行时缺少 createHppClient；失败不会回退到宿主执行。');
  }
  return runtime;
}

/**
 * Search one explicitly opted-in, currently enabled ordinary HPP source for the
 * cross-source catalog. Each call uses a fresh isolated client and replays the
 * source's opaque cursors to reach the requested page; no keyword is cached.
 */
export async function searchHppSource(source, options = {}) {
  const installId = validateAggregateSource(source);
  const settings = isObject(options) ? options : {};
  const { apiRequest, signal } = settings;
  if (typeof apiRequest !== 'function') {
    throw new TypeError('searchHppSource: apiRequest 必须为函数。');
  }
  const page = normalizeSourcePage(settings.page);
  const query = typeof settings.query === 'string' ? settings.query.trim().slice(0, 80) : '';
  throwIfAborted(signal);

  let client = null;
  try {
    const requestOptions = hppRequestOptions(signal);
    const catalog = requestOptions
      ? await apiRequest('/api/hpp', requestOptions)
      : await apiRequest('/api/hpp');
    throwIfAborted(signal);
    if (!catalog || !Array.isArray(catalog.plugins)) {
      throw hppAdapterError('hpp_source_catalog_invalid', 'HPP 插件列表响应格式无效。');
    }
    const rawPlugin = catalog.plugins.find((entry) => isObject(entry)
      && (entry.id === installId || (entry.id !== undefined && entry.id !== null && String(entry.id) === installId)));
    if (!rawPlugin || !isPluginEnabled(rawPlugin)) {
      throw hppAdapterError('hpp_source_disabled', '该 HPP 来源未启用或不存在。');
    }
    if (isNonGeneralHppSource(rawPlugin)) {
      throw hppAdapterError('hpp_source_not_general', '仅普通 HPP 来源允许跨源聚合。');
    }
    // Current backend metadata is authoritative. Never take hosts from the
    // caller-supplied source object or an older rendered list.
    const currentPlugin = normalizePlugin(rawPlugin);
    if (typeof settings.allowed==='function' && (!settings.allowed() ||
        ['pluginId','version','apiHost','mediaHost'].some(k=>(source[k]||'')!==(currentPlugin[k]||'')))) {
      throw hppAdapterError('hpp_consent_changed','来源信息已变更，请重新确认搜索范围。');
    }
    const codePath = '/api/hpp/' + encodeURIComponent(installId);
    const codeResponse = requestOptions
      ? await apiRequest(codePath, requestOptions)
      : await apiRequest(codePath);
    throwIfAborted(signal);
    const code = codeResponse && typeof codeResponse.code === 'string' ? codeResponse.code : '';
    if (!code.trim()) throw hppAdapterError('hpp_source_code_missing', '该 HPP 来源没有可用的代码。');
    if (byteSize(code) > MAX_HPP_CODE_BYTES) {
      throw hppAdapterError('hpp_source_code_too_large', 'HPP 插件代码超过 256 KiB 限制，无法启动。');
    }

    const runtime = await loadSearchHppRuntime();
    client = runtime.createHppClient({
      workerUrl: HPP_WORKER_URL,
      pluginId: installId,
      apiRequest,
      allowedApiHost: currentPlugin.apiHost,
      settings:readOptions(settings.uid,currentPlugin),
    });
    const runOptions = hppRequestOptions(signal);
    let probe = null;
    if (typeof client.probe === 'function') {
      try {
        probe = await client.probe(code, runOptions);
      } catch (error) {
        if (signal && signal.aborted) throw abortError(signal);
        probe = null;
      }
    }
    throwIfAborted(signal);
    if (typeof settings.allowed==='function' && (!probe?.meta ||
        probe.meta.id!==currentPlugin.pluginId || probe.meta.version!==currentPlugin.version ||
        probe.meta.mature!==false || !settings.allowed())) {
      throw hppAdapterError('hpp_consent_changed','运行文件与已授权版本不一致，请刷新并重新确认。');
    }
    if (isObject(probe) && isObject(probe.meta) && probe.meta.mature === true) {
      throw hppAdapterError('hpp_source_not_general', '仅普通 HPP 来源允许跨源聚合。');
    }
    const capabilities = probe
      ? catalogCapabilitiesFromProbe(probe, currentPlugin)
      : catalogCapabilitiesFromProbe(null, currentPlugin);
    if (!capabilities.search || typeof client.search !== 'function') {
      throw hppAdapterError('hpp_source_search_unsupported', '该 HPP 来源未声明搜索能力。');
    }
    if (!query && !capabilities.emptyQuery) {
      throw hppAdapterError('hpp_source_query_required', '该 HPP 来源不支持空查询，请提供搜索关键词。');
    }

    const assetHosts = allowedHppAssetHosts(currentPlugin);
    const seenCursors = new Set();
    let cursor = '';
    let last = null;
    for (let currentPage = 1; currentPage <= page; currentPage += 1) {
      throwIfAborted(signal);
      const params = { query, limit: 20 };
      if (cursor) params.cursor = cursor;
      if (typeof settings.allowed==='function' && !settings.allowed()) throw abortError(signal);
      const raw = await client.search(code, params, runOptions);
      throwIfAborted(signal);
      const normalized = normalizePagedResult(raw, currentPage, assetHosts);
      last = normalized;
      if (currentPage === page) break;
      const nextCursor = normalized.nextCursor;
      if (!nextCursor) {
        last = { items: [], page, hasMore: false, nextCursor: '', total: normalized.total };
        break;
      }
      if (seenCursors.has(nextCursor)) {
        throw hppAdapterError('hpp_source_cursor_cycle', 'HPP 来源分页游标未前进，无法加载目标页。');
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    if (!last) last = { items: [], page, hasMore: false, nextCursor: '', total: null };
    return {
      list: last.items.map((item) => ({
        id: item.id,
        name: item.name,
        pic: item.pic,
        year: item.year,
        type: item.type,
        note: item.note,
        tags: Array.isArray(item.tags) ? item.tags.slice() : [],
        credit: item.credit,
        description: item.description,
      })),
      more: Boolean(last.hasMore && last.nextCursor),
    };
  } catch (error) {
    if (signal && signal.aborted) throw abortError(signal);
    throw error;
  } finally {
    disposeHppClient(client);
  }
}

function normalizeStreamList(raw) {
  const output = [];
  const seen = new Set();
  const visit = (value, depth) => {
    if (value === null || value === undefined || depth > 4) return;
    if (typeof value === 'string') {
      const url = value.trim();
      const format = supportedHppStreamFormat(url);
      if (!url || !format) return;
      const key = 's:' + url;
      if (!seen.has(key)) {
        seen.add(key);
        output.push({ url, format });
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (!isObject(value)) return;
    const urlValue = value.url ?? value.playUrl ?? value.src ?? value.link;
    if (typeof urlValue === 'string' && urlValue.trim()) {
      const format = supportedHppStreamFormat(value);
      if (!format) return;
      const url = urlValue.trim();
      const key = 'o:' + url + ':' + textValue(value.label ?? value.name ?? value.quality, 80) + ':' + format;
      if (!seen.has(key)) {
        seen.add(key);
        output.push(Object.assign({}, value, { url, format }));
      }
      return;
    }
    for (const key of ['streams', 'sources', 'urls', 'list', 'items', 'data', 'result', 'playlist', 'episodes']) {
      if (Object.prototype.hasOwnProperty.call(value, key)) visit(value[key], depth + 1);
    }
  };
  visit(raw, 0);
  return output.slice(0, 20);
}

function streamUrl(stream) {
  if (typeof stream === 'string') return stream.trim();
  if (!isObject(stream)) return '';
  const value = stream.url ?? stream.playUrl ?? stream.src ?? stream.link;
  return typeof value === 'string' ? value.trim() : '';
}

function streamLabel(stream, index) {
  if (isObject(stream)) {
    const name = textValue(stream.label ?? stream.name ?? stream.quality ?? stream.resolution ?? stream.title, 100);
    const kind = textValue(stream.type ?? stream.format, 40);
    if (name && kind) return name + ' · ' + kind;
    if (name) return name;
    if (kind) return kind;
  }
  return '媒体流 ' + (index + 1);
}

function streamHeight(stream) {
  if (!isObject(stream)) return 0;
  const value = Number(stream.height ?? stream.resolution);
  return Number.isFinite(value) && value > 0 && value <= 10000 ? Math.floor(value) : 0;
}

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function normalizeEpisode(entry, index, assetHosts) {
  if (typeof entry === 'string') {
    const value = textValue(entry, 160);
    const numbered = /S(\d+)E(\d+)/i.exec(value);
    const numberMatch = /第?\s*0*(\d+)\s*[集期话]?/.exec(value);
    return {
      name: value || '第 ' + (index + 1) + ' 集',
      id: value,
      flag: value,
      thumbnail: '',
      durationSec: 0,
      url: /^https?:\/\//i.test(entry.trim()) ? entry.trim() : '',
      episodeIndex: index,
      season: numbered ? Number(numbered[1]) : undefined,
      episodeNumber: numbered ? Number(numbered[2]) : numberMatch ? positiveNumber(numberMatch[1]) : undefined,
      raw: entry,
    };
  }
  if (!isObject(entry)) {
    return { name: '第 ' + (index + 1) + ' 集', id: '', flag: index, thumbnail: '', durationSec: 0, url: '', episodeIndex: index, raw: entry };
  }
  const idValue = entry.id ?? entry.episodeId ?? entry.value ?? entry.flag;
  const id = idValue === null || idValue === undefined ? '' : String(idValue);
  const url = [entry.url, entry.playUrl, entry.src, entry.link]
    .find((value) => typeof value === 'string' && value.trim()) || '';
  const duration = Number(entry.durationSec ?? entry.duration);
  const numbered = /S(\d+)E(\d+)/i.exec(entry.name || entry.title || entry.label || '');
  const seasonValue = Number(entry.season ?? entry.seasonNumber ?? numbered?.[1]);
  const season = Number.isSafeInteger(seasonValue) && seasonValue >= 0 ? seasonValue : undefined;
  const number = positiveNumber(entry.episodeNumber ?? entry.episode_number ?? entry.number ?? numbered?.[2] ?? entry.index);
  return {
    name: textValue(entry.name ?? entry.title ?? entry.label ?? entry.episodeName, 160) || '第 ' + (index + 1) + ' 集',
    id,
    flag: entry.flag ?? entry.playFlag ?? entry.index ?? entry.value ?? id,
    thumbnail: safeHppImageUrl(entry.thumbnail ?? entry.cover ?? entry.pic, assetHosts),
    durationSec: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0,
    url,
    episodeIndex: index,
    ...(season !== undefined ? { season } : {}),
    ...(number !== undefined ? { episodeNumber: number } : {}),
    raw: entry,
  };
}

function normalizeLines(payload) {
  let candidates = payload.playlists ?? payload.lines ?? payload.playList ?? payload.playlist ?? payload.sources ?? payload.routes ?? payload.groups;
  if (Array.isArray(candidates)) {
    if (!candidates.length) return [];
    const looksLikeLines = candidates.some((item) => isObject(item) && (
      Array.isArray(item.episodes) || Array.isArray(item.list) ||
      Array.isArray(item.items) || Array.isArray(item.playList)
    ));
    if (looksLikeLines) return candidates;
    return [{ name: '默认线路', episodes: candidates }];
  }
  if (Array.isArray(payload.episodes)) return [{ name: '默认线路', episodes: payload.episodes }];
  return [];
}

function normalizeDetail(raw, fallbackId, assetHosts) {
  if (typeof raw === 'string') {
    const desc = normalizeDescription(raw);
    return {
      id: fallbackId,
      name: textValue(raw, 180) || '影片详情',
      description: desc.description,
      paragraphs: desc.paragraphs,
      cover: '',
      note: '',
      credit: '',
      lines: [],
      raw: { name: raw },
    };
  }
  if (!isObject(raw)) throw new Error('详情响应格式无效。');
  const payload = isObject(raw.data) && !raw.name && !raw.title && !raw.lines && !raw.playlists ? raw.data : raw;
  const idValue = payload.id ?? payload.playId ?? payload.vodId ?? fallbackId;
  const id = idValue === null || idValue === undefined ? '' : String(idValue);
  const name = textValue(payload.name ?? payload.title ?? payload.videoName, 180) || '影片详情';
  const desc = normalizeDescription(payload.description ?? payload.desc ?? payload.intro ?? payload.content ?? '');
  const cover = safeHppImageUrl(payload.cover ?? payload.poster ?? payload.pic ?? payload.image, assetHosts);
  const tags = normalizeTagList(payload.tags, 6);
  const rawYear = Number(payload.year);
  const year = Number.isInteger(rawYear) && rawYear >= 1000 && rawYear <= 2999 ? String(rawYear) : '';
  const type = textValue(payload.type ?? payload.mediaType ?? payload.kind, 40);
  const rawScore = Number(payload.score ?? payload.rating);
  const score = Number.isFinite(rawScore) && rawScore > 0 && rawScore <= 10 ? Math.round(rawScore * 10) / 10 : 0;
  const countValue = Number(payload.episodeCount ?? payload.totalEpisodes);
  const count = Number.isSafeInteger(countValue) && countValue > 0 ? countValue : undefined;
  const updatedValue = Number(payload.updatedAt ?? payload.updated);
  const updated = Number.isSafeInteger(updatedValue) && updatedValue > 0 ? updatedValue : undefined;
  const status = textValue(payload.status, 40);
  const facts = [payload.year, payload.type, payload.area, payload.category, tags.slice(0, 3).join(' · ')]
    .map((part) => textValue(part, 40)).filter(Boolean);
  const note = facts.join(' · ');
  const credit = normalizeCredit(payload);
  const lineEntries = normalizeLines(payload);
  const lines = lineEntries.map((line, lineIndex) => {
    if (!isObject(line)) return { name: '线路 ' + (lineIndex + 1), raw: line, episodes: [] };
    let rawEpisodes = [];
    if (Array.isArray(line.episodes)) rawEpisodes = line.episodes;
    else if (Array.isArray(line.list)) rawEpisodes = line.list;
    else if (Array.isArray(line.items)) rawEpisodes = line.items;
    else if (Array.isArray(line.playList)) rawEpisodes = line.playList;
    if (!rawEpisodes.length && (typeof line.url === 'string' || typeof line.playUrl === 'string')) rawEpisodes = [line];
    return {
      name: textValue(line.name ?? line.title ?? line.label ?? line.lineName, 120) || '线路 ' + (lineIndex + 1),
      raw: line,
      episodes: rawEpisodes.map((entry, index) => normalizeEpisode(entry, index, assetHosts)),
    };
  });

  if (!lines.length) {
    const direct = normalizeStreamList(payload.streams ?? payload.urls ?? payload.playUrls ?? (payload.url ? [payload] : []));
    if (direct.length) {
      lines.push({
        name: '媒体流',
        raw: { name: '媒体流' },
        episodes: direct.map((stream, index) => ({
          name: streamLabel(stream, index),
          id: '',
          flag: index,
          thumbnail: '',
          durationSec: 0,
          url: streamUrl(stream),
          raw: stream,
        })),
      });
    }
  }

  const totalEpisodes = count ?? (lines.reduce((max, line) => Math.max(max, line.episodes.length), 0) || undefined);
  return {
    id,
    name,
    description: desc.description,
    paragraphs: desc.paragraphs,
    cover,
    pic: cover,
    note,
    credit,
    year,
    type,
    score,
    count: totalEpisodes,
    updated,
    status,
    tags,
    lines,
    raw: payload,
  };
}

function safeStateId(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw.length > 240) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.includes('://') || raw.includes('?') || raw.includes('#') || raw.includes('=')) return '';
  if (/[\u0000-\u001f\u007f\s]/.test(raw)) return '';
  return raw;
}

function safeSearchStateText(value, max = 80) {
  if (typeof value !== 'string') return '';
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  if (!clean) return '';
  if (/\bhttps?:\/\//i.test(clean)) return '';
  if (/\b(?:authorization|bearer|cookie|token|password|secret)\b\s*[:=]/i.test(clean)) return '';
  return clean;
}

function clampedInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function playbackResumeSeconds(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

function compactEpisodeLabel(value) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function episodeLabelIdentity(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const label = value.normalize('NFKC').trim();
  const seasonEpisode = /S(\d+)\s*E(\d+)/i.exec(label);
  if (seasonEpisode) {
    return { season: Number(seasonEpisode[1]), number: Number(seasonEpisode[2]) };
  }
  const numbered = /第\s*0*(\d+)\s*[集话期]/.exec(label);
  if (numbered) return { number: Number(numbered[1]) };
  const episodeOnly = /(?:^|[^\p{L}\p{N}])E(?:P|pisode)?\s*0*(\d+)(?:$|[^\p{L}\p{N}])/i.exec(label);
  if (episodeOnly) return { number: Number(episodeOnly[1]) };
  const bare = /^0*(\d+)$/.exec(label);
  if (bare) return { number: Number(bare[1]) };
  return null;
}

function episodeLineIdentity(episode) {
  const raw = isObject(episode) && isObject(episode.raw) ? episode.raw : {};
  const rawSeason = Number(raw.season ?? raw.seasonNumber ?? raw.season_number);
  const rawNumber = Number(raw.episodeNumber ?? raw.episode_number ?? raw.number);
  const rawIndex = Number(raw.index ?? raw.episodeIndex ?? raw.ep);
  const explicitSeason = Number.isSafeInteger(rawSeason) && rawSeason >= 0 ? rawSeason : undefined;
  const explicitNumber = Number.isSafeInteger(rawNumber) && rawNumber > 0 ? rawNumber : undefined;
  const indexNumber = Number.isSafeInteger(rawIndex) && rawIndex >= 0 ? rawIndex : undefined;
  const label = episode && typeof episode.name === 'string' ? episode.name : '';
  const parsed = episodeLabelIdentity(label);
  const normalizedSeason = episode ? Number(episode.season) : NaN;
  const season = explicitSeason ?? parsed?.season ?? (
    Number.isSafeInteger(normalizedSeason) && normalizedSeason >= 0 ? normalizedSeason : undefined
  );
  const number = explicitNumber ?? parsed?.number;
  return {
    explicitNumber,
    indexNumber,
    season,
    number,
    label: compactEpisodeLabel(label),
  };
}

function episodeLineMatchQuality(source, candidate) {
  const left = episodeLineIdentity(source);
  const right = episodeLineIdentity(candidate);
  if (left.season !== undefined && right.season !== undefined && left.season !== right.season) return 0;
  // Providers can count from zero or reorder the same episodes.
  // Treat an index conflict as ambiguous only without a shared episode number.
  if ((left.number === undefined || right.number === undefined) &&
      left.indexNumber !== undefined && right.indexNumber !== undefined &&
      left.indexNumber !== right.indexNumber) return 0;
  if (left.number !== undefined && right.number !== undefined && left.number !== right.number) return 0;
  if (left.label && right.label && left.label === right.label) return 100;
  if (left.explicitNumber !== undefined && right.explicitNumber !== undefined &&
      left.explicitNumber === right.explicitNumber) return 80;
  if (left.number !== undefined && right.number !== undefined && left.number === right.number) return 60;
  return 0;
}

function findMatchingEpisodeIndex(sourceEpisode, episodes) {
  if (!sourceEpisode || !Array.isArray(episodes) || !episodes.length) return -1;
  let bestIndex = -1;
  let bestQuality = 0;
  let tied = false;
  episodes.forEach((episode, index) => {
    const quality = episodeLineMatchQuality(sourceEpisode, episode);
    if (quality > bestQuality) {
      bestQuality = quality;
      bestIndex = index;
      tied = false;
    } else if (quality > 0 && quality === bestQuality) {
      tied = true;
    }
  });
  return bestIndex >= 0 && !tied ? bestIndex : -1;
}

export function mountHppCatalog(root, options = {}) {
  const { h, apiRequest, onPlay } = options || {};
  if (!root || typeof root.replaceChildren !== 'function' ||
      typeof h !== 'function' || typeof apiRequest !== 'function') {
    return () => {};
  }
  const createClient = typeof options.createClient === 'function'
    ? options.createClient
    : defaultCreateClient;
  const bridge = options.catalog && typeof options.catalog === 'object' ? options.catalog : null;
  let library = options.library && typeof options.library === 'object' ? options.library : null;
  if (!library && options.sync) {
    try { library = createVodLibrary({ sync: options.sync }); } catch { library = null; }
  }

  let disposed = false;
  let catalogSeq = 0;
  let catalogBusy = false;
  let catalogLoaded = false;
  let catalogLoadPromise = null;
  let plugins = [];
  let selectedPlugin = null;
  let activeClient = null;
  let sessionCode = '';
  let pluginProbe = null;
  let pluginAssetHosts = new Set();
  let pluginCapabilities = {
    search: false,
    getDetail: false,
    resolvePlayback: false,
    home: false,
    emptyQuery: false,
    pagination: false,
    categories: false,
    features: [],
  };
  let selectionSeq = 0;
  let selectionBusy = false;
  let searchSeq = 0;
  let searchBusy = false;
  let searchState = null;
  let detailSeq = 0;
  let detailBusy = false;
  let detailState = null;
  let playSeq = 0;
  let playBusy = false;
  let streams = [];
  let playContext = null;
  let onPlayBusy = false;
  let chooseSeq = 0;
  let currentStreamIndex = -1;
  let currentPlayError = '';
  let playbackRequested = false;
  let activePlaybackContext = null;
  let sessionController = null;
  let stepDepth = 0;
  let restoreDepth = 0;
  let restoreSeq = 0;
  let currentWork = null;
  let currentDetailSource = null;
  let currentResume = null;
  let aggregateOpenContext = null;
  let pendingLibraryRecord = null;
  let pendingOpen = null;
  const onSessionReset = typeof options.onSessionReset === 'function' ? options.onSessionReset : null;

  const alive = () => !disposed && root.isConnected !== false;
  const currentSelection = (seq) => alive()
    && seq === selectionSeq
    && Boolean(sessionController)
    && !sessionController.signal.aborted;
  const currentSignal = () => (sessionController ? sessionController.signal : undefined);

  function notifySessionReset() {
    if (!onSessionReset) return;
    try { onSessionReset(); } catch { /* cleanup must not block plugin switching */ }
  }

  function beginStep() {
    if (restoreDepth > 0) return false;
    if (stepDepth === 0 && bridge && typeof bridge.beforeStep === 'function') {
      try { bridge.beforeStep(); } catch { /* navigation hooks must not break the plugin */ }
    }
    stepDepth += 1;
    return true;
  }

  function endStep(active) {
    if (!active) return;
    stepDepth = Math.max(0, stepDepth - 1);
    if (stepDepth === 0 && bridge && typeof bridge.afterStep === 'function') {
      try { bridge.afterStep(); } catch { /* navigation hooks must not break the plugin */ }
    }
  }

  function runStep(task) {
    const active = beginStep();
    let result;
    try {
      result = task();
    } catch (error) {
      endStep(active);
      throw error;
    }
    if (result && typeof result.then === 'function') {
      return result.finally(() => endStep(active));
    }
    endStep(active);
    return result;
  }

  const catalogError = h('p', { class: 'form-error hpp-error', role: 'alert', 'data-hpp-role': 'catalog-error' });
  const catalogStatus = h('p', { class: 'field-hint hpp-catalog-status', 'data-hpp-role': 'catalog-status' },
    '正在加载已启用的 HPP 插件…');
  const pluginList = h('div', { class: 'hpp-plugin-list', 'data-hpp-role': 'plugin-list', 'aria-live': 'polite' });
  const refreshBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost btn-sm',
    'data-hpp-action': 'catalog-refresh',
  }, '刷新插件');

  const selectedTitle = h('h4', { class: 'hpp-selected-title' }, '请选择一个已启用的插件');
  const selectedMetaLine = h('p', { class: 'field-hint' });
  const probeBox = h('div', { class: 'hpp-probe', 'data-hpp-role': 'probe' });
  const workspaceError = h('p', { class: 'form-error hpp-error', role: 'alert', 'data-hpp-role': 'workspace-error' });
  const workspaceStatus = h('p', { class: 'field-hint', 'data-hpp-role': 'workspace-status' });
  setHidden(probeBox, true);
  setHidden(workspaceError, true);
  setHidden(workspaceStatus, true);

  const searchInput = h('input', {
    type: 'search',
    placeholder: '输入关键词搜索影片',
    maxlength: '80',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': 'HPP 插件搜索关键词',
    'data-hpp-field': 'search',
  });
  searchInput.disabled = true;
  const searchBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary btn-sm',
    'data-hpp-action': 'search',
  }, '搜索');
  searchBtn.disabled = true;
  const searchForm = h('form', { class: 'hpp-search-form', novalidate: true, autocomplete: 'off' },
    searchInput, searchBtn);
  setHidden(searchForm, true);
  const searchStatus = h('p', { class: 'field-hint hpp-search-status', 'data-hpp-role': 'search-status' });
  const searchError = h('p', { class: 'form-error hpp-error', role: 'alert', 'data-hpp-role': 'search-error' });
  setHidden(searchError, true);
  const resultList = h('div', { class: 'vgrid hpp-results', 'data-hpp-role': 'results', 'aria-live': 'polite' });
  const pageStatus = h('span', { class: 'hpp-page-status', 'data-hpp-role': 'page-status' }, '第 1 页');
  const prevBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-hpp-action': 'prev-page' }, '上一页');
  const nextBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-hpp-action': 'next-page' }, '下一页');
  const pager = h('div', { class: 'hpp-pager', 'data-hpp-role': 'pager' }, prevBtn, pageStatus, nextBtn);
  prevBtn.disabled = true;
  nextBtn.disabled = true;
  setHidden(pager, true);

  const detailStatus = h('p', { class: 'field-hint hpp-detail-status', 'data-hpp-role': 'detail-status' });
  const detailError = h('p', { class: 'form-error hpp-error', role: 'alert', 'data-hpp-role': 'detail-error' });
  setHidden(detailError, true);
  const lineList = h('div', { class: 'hpp-chip-list', 'data-hpp-role': 'lines' });
  const lineSection = h('div', { class: 'hpp-line-section' },
    h('h5', { class: 'hpp-subtitle' }, '线路'), lineList);
  const episodeList = h('div', { class: 'hpp-episode-list', 'data-hpp-role': 'episodes' });
  const episodeSection = h('div', { class: 'hpp-episode-section' },
    h('h5', { class: 'hpp-subtitle' }, '分集'), episodeList);
  const detailBox = h('section', { class: 'hpp-detail', 'data-hpp-role': 'detail', 'aria-live': 'polite' });
  setHidden(detailBox, true);

  const playStatus = h('p', { class: 'field-hint hpp-play-status', 'data-hpp-role': 'play-status' });
  const playError = h('p', { class: 'form-error hpp-error', role: 'alert', 'data-hpp-role': 'play-error' });
  setHidden(playError, true);
  const retryBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost btn-sm',
    'data-hpp-action': 'retry',
  }, '重试');
  retryBtn.disabled = true;
  retryBtn.hidden = true;
  const streamList = h('div', { class: 'hpp-stream-list', 'data-hpp-role': 'stream-list' });
  const safeDetails = h('div', { class: 'hpp-safe-details', 'data-hpp-role': 'safe-details', 'aria-live': 'polite' });
  setHidden(safeDetails, true);
  const playBox = h('section', { class: 'hpp-play', 'data-hpp-role': 'play' },
    h('div', { class: 'hpp-play-head' }, playStatus, retryBtn),
    playError, streamList, safeDetails);
  setHidden(playBox, true);

  const workspace = h('section', { class: 'hpp-workspace', 'data-hpp-role': 'workspace' },
    h('div', { class: 'hpp-workspace-head' },
      h('div', {}, selectedTitle, selectedMetaLine, workspaceStatus),
      probeBox),
    workspaceError,
    searchForm, searchError, searchStatus, resultList, pager,
    detailStatus, detailError, bridge?.playerRoot || null, detailBox,
    playBox);
  setHidden(workspace, true);

  const runtimeNote = h('details', { class: 'hpp-runtime-disclosure' },
    h('summary', {}, '运行与安全说明'),
    h('p', { class: 'hpp-runtime-note' },
      '插件需在浏览器隔离 Worker 中运行；运行时不可用或插件失败时不会回退到宿主页面执行。只有明确选择分集或媒体流才会请求播放解析与代理播放。'));
  runtimeNote.open = false;

  const details = h('details', {
    class: 'hpp-catalog-shell',
    'data-testid': 'hpp-catalog',
    'data-hpp-role': 'catalog',
  },
  h('summary', { class: 'hpp-catalog-summary' },
    h('span', { class: 'hpp-catalog-title' }, 'HPP 插件中心'),
    h('span', { class: 'hpp-catalog-summary-hint' }, '浏览器隔离运行时 · 展开后手动选择插件')),
  h('div', { class: 'hpp-catalog-body' },
    runtimeNote,
    h('div', { class: 'hpp-catalog-toolbar' }, catalogStatus, refreshBtn),
    catalogError, pluginList, workspace));
  details.open = false;

  let bridgeReady = Promise.resolve(false);
  let bridgeGeneration = 0;
  if (bridge) {
    const notifyPendingLibraryRecord = (pluginId) => {
      if (!pendingLibraryRecord || selectedPlugin?.id !== pluginId || !activeClient) return;
      searchInput.value = pendingLibraryRecord.name || '';
      bridge.setQuery?.(searchInput.value);
      setWorkspaceStatus('已切换插件。请搜索并确认同名且年份/类型一致的影片；原收藏会保留。');
    };
    bridge.choose = (id) => {
      bridgeGeneration += 1;
      restoreSeq += 1;
      const pluginId = typeof id === 'string' ? id : '';
      bridgeReady = Promise.resolve(false);
      if (!pluginId) {
        pendingLibraryRecord = null;
        clearSession();
        return bridgeReady;
      }
      const plugin = plugins.find((entry) => entry.id === pluginId);
      if (!plugin) {
        clearSession();
        if (pendingLibraryRecord) showReselect(pendingLibraryRecord);
        return bridgeReady;
      }
      if (!bridge.refreshStep) {
        bridgeReady = runStep(() => {
          clearSession();
          return selectPlugin(plugin).then((selected) => {
            if (selected) notifyPendingLibraryRecord(plugin.id);
            return selected;
          });
        });
        return bridgeReady;
      }
      clearSession();
      const generation = bridgeGeneration;
      bridgeReady = selectPlugin(plugin).then((selected) => {
        if (selected) notifyPendingLibraryRecord(plugin.id);
        return selected;
      }).finally(() => {
        if (!disposed && generation === bridgeGeneration && bridge.active) bridge.refreshStep?.();
      });
      return bridgeReady;
    };
    bridge.search = async (keyword) => {
      const ticket = bridgeGeneration;
      await bridgeReady;
      if (disposed || ticket !== bridgeGeneration) return false;
      if (bridge && bridge.active === false) return false;
      searchInput.value = typeof keyword === 'string' ? keyword : '';
      return runStep(() => submitSearch());
    };
    bridge.openRecord = async (record, opts = {}) => {
      if (disposed || !isObject(record)) return false;
      aggregateOpenContext = null;
      const refs = [];
      if (Array.isArray(record.sources)) {
        for (const ref of record.sources) {
          if (ref?.sourceType === 'hpp' && ref.sourceId) refs.push(ref);
        }
      }
      if (record.source && record.source.sourceType === 'hpp') refs.push(record.source);
      if (record.lastSource?.sourceType === 'hpp') refs.unshift(record.lastSource);
      const requested = textValue(opts.pluginId || '', 128);
      const requestedRef = refs.find((ref) => ref.sourceId === requested) || null;
      const installedRef = refs.find((ref) => plugins.some((p) => p.id === ref.sourceId)) || null;
      const target = (requestedRef && plugins.some((p) => p.id === requestedRef.sourceId))
        ? requestedRef
        : installedRef || requestedRef || refs[0] || null;
      const pluginId = target?.sourceId || requested || '';
      const plugin = plugins.find((p) => p.id === pluginId);
      if (catalogBusy && !plugins.length && !plugin) {
        pendingOpen = { record, opts };
        return false;
      }
      if (!plugin) {
        pendingLibraryRecord = record;
        showReselect(record);
        return false;
      }
      if (!(activeClient && selectedPlugin?.id === plugin.id)) {
        if (selectionBusy && selectedPlugin?.id === plugin.id) {
          await bridgeReady;
        } else {
          bridgeGeneration += 1;
          restoreSeq += 1;
          clearSession();
          bridgeReady = selectPlugin(plugin);
          await bridgeReady;
        }
      }
      if (disposed || !activeClient || selectedPlugin?.id !== plugin.id) return false;
      const itemId = textValue(opts.itemId || target?.itemId || '', 240);
      if (itemId) {
        await openDetail({ id: itemId, name: textValue(record.name, 160) });
      } else {
        searchInput.value = textValue(record.name, 160);
        setWorkspaceStatus('请搜索并确认同名且年份/类型一致的影片。');
      }
      return true;
    };
    bridge.openAggregateResult = async (input = {}) => {
      if (disposed) return false;
      const data = isObject(input) ? input : {};
      const title = textValue(data.name, 160);
      const rawPluginId = typeof data.pluginId === 'string' ? data.pluginId.trim() : '';
      const itemId = textValue(data.itemId, 240);
      if (!rawPluginId || rawPluginId.startsWith('hpp:') || !HPP_INSTALL_ID_RE.test(rawPluginId)) {
        showAggregateOpenFailure('HPP 安装 UUID 无效；pluginId 不能带 hpp: 前缀。', title);
        return false;
      }
      if (!itemId) {
        showAggregateOpenFailure('聚合结果缺少可打开的条目 ID。', title);
        return false;
      }
      try {
        const loaded = await ensureCatalogLoaded();
        if (disposed) return false;
        if (!loaded) {
          showAggregateOpenFailure('无法加载已启用的 HPP 插件列表。', title);
          return false;
        }
        const plugin = plugins.find((entry) => entry.id === rawPluginId);
        if (!plugin) {
          showAggregateOpenFailure('对应 HPP 来源未启用或不存在，无法直接打开该条目。', title);
          return false;
        }
        if (!(activeClient && selectedPlugin?.id === plugin.id)) {
          if (selectionBusy && selectedPlugin?.id === plugin.id) {
            await bridgeReady;
          } else {
            bridgeGeneration += 1;
            restoreSeq += 1;
            pendingLibraryRecord = null;
            clearSession();
            const selection = selectPlugin(plugin, { skipHome: true });
            bridgeReady = selection;
            await selection;
          }
        }
        if (disposed || !activeClient || selectedPlugin?.id !== plugin.id) {
          if (alive()) showAggregateOpenFailure('无法启动该 HPP 来源或来源当前不可用。', title);
          return false;
        }
        aggregateOpenContext = {
          query: safeSearchStateText(data.query, 80),
          page: clampedInt(data.page, 1, MAX_HPP_RESTORE_PAGE, 1),
        };
        searchState = null;
        searchInput.value = aggregateOpenContext.query;
        const opened = await openDetail({ id: itemId, name: title || '聚合搜索结果' });
        if (!opened) {
          setHidden(workspace, false);
          if (!String(detailError?.textContent || '').trim()) {
            setMessageNode(detailError, '打开 HPP 聚合结果详情失败。');
          }
          return false;
        }
        return true;
      } catch (error) {
        if (alive()) showAggregateOpenFailure(errorMessage(error, '打开 HPP 聚合结果失败。'), title);
        return false;
      }
    };
    bridge.capturePlugin = () => capturePluginSnapshot();
    bridge.restorePlugin = (snapshot) => {
      bridgeGeneration += 1;
      const promise = restorePluginSnapshot(snapshot);
      bridgeReady = promise;
      return promise;
    };
    if (typeof searchForm.remove === 'function') searchForm.remove();
    else setHidden(searchForm, true);
    if (typeof selectedMetaLine.remove === 'function') selectedMetaLine.remove();
    else setHidden(selectedMetaLine, true);
    root.replaceChildren(workspace);
  } else {
    root.replaceChildren(details);
  }

  function setCatalogError(message) {
    setMessageNode(catalogError, message);
  }

  function setWorkspaceError(message) {
    setMessageNode(workspaceError, message);
  }

  function setWorkspaceStatus(message) {
    workspaceStatus.textContent = message || '';
    workspaceStatus.hidden = !message;
  }

  function setSearchStatus(message) {
    searchStatus.textContent = message || '';
    searchStatus.hidden = !message;
  }

  function setDetailStatus(message) {
    detailStatus.textContent = message || '';
    detailStatus.hidden = !message;
  }

  function setPlayStatus(message) {
    playStatus.textContent = message || '';
    playStatus.hidden = !message;
  }

  function terminateAny(client) {
    disposeHppClient(client);
  }

  function terminateClient(client = activeClient) {
    if (!client) return;
    if (client === activeClient) activeClient = null;
    terminateAny(client);
  }

  function updateSearchPlaceholder() {
    if (typeof searchInput.setAttribute !== 'function') return;
    if (pluginCapabilities.emptyQuery) searchInput.setAttribute('placeholder', '输入关键词搜索；留空显示全部');
    else searchInput.setAttribute('placeholder', '输入关键词搜索影片');
  }

  function clearPlaybackState(stopPlayer = true) {
    playSeq += 1;
    chooseSeq += 1;
    activePlaybackContext = null;
    playBusy = false;
    onPlayBusy = false;
    streams = [];
    playContext = null;
    currentStreamIndex = -1;
    currentPlayError = '';
    playbackRequested = false;
    retryBtn.disabled = true;
    retryBtn.hidden = true;
    setHidden(playBox, true);
    streamList.replaceChildren();
    safeDetails.replaceChildren();
    safeDetails.hidden = true;
    setMessageNode(playError, '');
    setPlayStatus('');
    if (stopPlayer) notifySessionReset();
  }

  function clearSession() {
    selectionSeq += 1;
    searchSeq += 1;
    detailSeq += 1;
    playSeq += 1;
    activePlaybackContext = null;
    selectionBusy = false;
    notifySessionReset();
    if (sessionController) {
      try { sessionController.abort(); } catch { /* ignore */ }
      sessionController = null;
    }
    searchBusy = false;
    detailBusy = false;
    playBusy = false;
    onPlayBusy = false;
    chooseSeq += 1;
    terminateClient();
    sessionCode = '';
    selectedPlugin = null;
    pluginProbe = null;
    pluginAssetHosts = new Set();
    pluginCapabilities = {
      search: false,
      getDetail: false,
      resolvePlayback: false,
      home: false,
      emptyQuery: false,
      pagination: false,
      categories: false,
      features: [],
    };
    currentWork = null;
    currentDetailSource = null;
    currentResume = null;
    aggregateOpenContext = null;
    searchState = null;
    detailState = null;
    streams = [];
    playContext = null;
    currentStreamIndex = -1;
    currentPlayError = '';
    playbackRequested = false;
    searchInput.value = '';
    searchInput.disabled = true;
    searchBtn.disabled = true;
    setHidden(searchForm, true);
    setHidden(workspace, true);
    setHidden(probeBox, true);
    setHidden(resultList, false);
    resultList.replaceChildren();
    setHidden(pager, true);
    setHidden(detailBox, true);
    setHidden(playBox, true);
    retryBtn.hidden = true;
    retryBtn.disabled = true;
    setHidden(safeDetails, true);
    streamList.replaceChildren();
    detailBox.replaceChildren();
    probeBox.replaceChildren();
    setMessageNode(searchError, '');
    setMessageNode(detailError, '');
    setMessageNode(playError, '');
    setMessageNode(workspaceError, '');
    setSearchStatus('');
    setDetailStatus('');
    setPlayStatus('');
    setWorkspaceStatus('');
    selectedTitle.textContent = '请选择一个已启用的插件';
    selectedMetaLine.textContent = '';
    renderPluginList();
  }

  function showAggregateOpenFailure(message, title = '') {
    pendingLibraryRecord = null;
    clearSession();
    setHidden(workspace, false);
    setHidden(searchForm, true);
    selectedTitle.textContent = title || '无法打开 HPP 聚合结果';
    selectedMetaLine.textContent = '';
    setWorkspaceStatus('');
    setWorkspaceError(message || '无法打开 HPP 聚合结果。');
  }

  function renderPluginList() {
    refreshBtn.disabled = catalogBusy;
    refreshBtn.textContent = catalogBusy ? '刷新中…' : '刷新插件';
    if (!plugins.length) {
      pluginList.replaceChildren(h('p', { class: 'field-hint' },
        catalogBusy ? '正在加载已启用的 HPP 插件…' : '当前没有已启用的 HPP 插件。'));
      return;
    }
    const rows = plugins.map((plugin) => {
      const isSelected = selectedPlugin && selectedPlugin.id === plugin.id;
      const button = h('button', {
        type: 'button',
        class: 'btn btn-soft btn-sm',
        'data-hpp-action': 'select-plugin',
        'aria-label': '选择插件：' + plugin.name,
        'aria-pressed': String(Boolean(isSelected)),
      }, selectionBusy && isSelected ? '加载中…' : isSelected ? '已选择' : '选择');
      if (selectionBusy && isSelected) button.disabled = true;
      button.addEventListener('click', () => {
        if (selectionBusy && selectedPlugin && selectedPlugin.id === plugin.id) return;
        if (bridge) {
          void bridge.choose(plugin.id);
          return;
        }
        void runStep(() => selectPlugin(plugin));
      });
      const meta = [];
      if (plugin.version) meta.push('版本 ' + plugin.version);
      if (plugin.pluginId) meta.push('ID ' + plugin.pluginId);
      return h('article', { class: 'hpp-plugin-item' + (isSelected ? ' is-selected' : '') },
        h('div', { class: 'hpp-plugin-info' },
          h('strong', {}, plugin.name),
          meta.length ? h('span', { class: 'field-hint' }, meta.join(' · ')) : null),
        button);
    });
    pluginList.replaceChildren(...rows);
  }

  function renderSavedMeta(meta, label = '插件信息、许可与来源') {
    if (!isObject(meta)) return null;
    const source = isObject(meta.meta) ? meta.meta : meta;
    const rows = [];
    for (const [key, title] of [
      ['name', '名称'], ['id', 'ID'], ['version', '版本'], ['protocol', '协议'],
      ['kind', '类型'], ['author', '作者'], ['description', '说明'],
      ['homepage', '主页'], ['license', '许可'], ['attribution', '署名'],
    ]) {
      const value = source[key];
      if (value !== undefined && value !== null && value !== '') {
        rows.push([title, textValue(value, key === 'description' || key === 'attribution' ? 360 : 180)]);
      }
    }
    if (Array.isArray(source.features) && source.features.length) {
      rows.push(['能力标记', source.features.filter((item) => typeof item === 'string').slice(0, 12).join(' · ')]);
    }
    if (isObject(meta.capabilities)) {
      const caps = [];
      if (isObject(meta.capabilities.search) && meta.capabilities.search.search) caps.push('搜索');
      if (isObject(meta.capabilities.media) && meta.capabilities.media.getDetail) caps.push('详情');
      if (isObject(meta.capabilities.media) && meta.capabilities.media.resolvePlayback) caps.push('播放解析');
      if (caps.length) rows.push(['运行时能力', caps.join(' · ')]);
    }
    if (typeof source.mature === 'boolean') rows.push(['成人标记', source.mature ? '是' : '否']);
    if (!rows.length) return null;
    const list = h('dl', { class: 'hpp-meta-grid' });
    for (const [title, value] of rows) {
      list.append(h('div', { class: 'hpp-meta-row' }, h('dt', {}, title), h('dd', {}, value)));
    }
    const disclosure = h('details', { class: 'hpp-probe-disclosure' },
      h('summary', {}, label), list);
    disclosure.open = false;
    return disclosure;
  }

  function resetWorkspace(plugin) {
    notifySessionReset();
    aggregateOpenContext = null;
    pluginAssetHosts = allowedHppAssetHosts(plugin);
    searchSeq += 1;
    detailSeq += 1;
    playSeq += 1;
    chooseSeq += 1;
    activePlaybackContext = null;
    searchBusy = false;
    detailBusy = false;
    playBusy = false;
    onPlayBusy = false;
    searchState = null;
    detailState = null;
    currentWork = null;
    currentDetailSource = null;
    currentResume = null;
    streams = [];
    playContext = null;
    currentStreamIndex = -1;
    currentPlayError = '';
    playbackRequested = false;
    pluginProbe = null;
    pluginCapabilities = {
      search: false,
      getDetail: false,
      resolvePlayback: false,
      home: false,
      emptyQuery: false,
      pagination: false,
      categories: false,
      features: [],
    };
    selectedPlugin = plugin;
    selectedTitle.textContent = plugin.name;
    selectedMetaLine.textContent = [plugin.version ? '版本 ' + plugin.version : '', plugin.pluginId ? '插件 ID ' + plugin.pluginId : '']
      .filter(Boolean).join(' · ');
    searchInput.value = '';
    updateSearchPlaceholder();
    resultList.replaceChildren();
    pager.hidden = true;
    detailBox.replaceChildren();
    detailBox.hidden = true;
    playBox.hidden = true;
    streamList.replaceChildren();
    safeDetails.replaceChildren();
    safeDetails.hidden = true;
    probeBox.replaceChildren();
    probeBox.hidden = true;
    searchForm.hidden = true;
    searchInput.disabled = true;
    searchBtn.disabled = true;
    retryBtn.hidden = true;
    retryBtn.disabled = true;
    setWorkspaceError('');
    setWorkspaceStatus('正在读取插件代码并启动隔离客户端…');
    setMessageNode(searchError, '');
    setMessageNode(detailError, '');
    setMessageNode(playError, '');
    setSearchStatus('');
    setDetailStatus('');
    setPlayStatus('');
    setHidden(workspace, false);
  }

  function showReselect(record) {
    pendingLibraryRecord = record;
    clearSession();
    selectedTitle.textContent = '重新选择来源';
    setHidden(workspace, false);
    setHidden(searchForm, true);
    setWorkspaceStatus(record?.name ? '原影片：' + textValue(record.name, 120) : '收藏与历史已保留');
    setMessageNode(
      workspaceError,
      '原 HPP 插件已卸载或停用，收藏与历史仍已保留。请从上方片源重新选择已启用的 HPP 插件，打开影片后点击“绑定到原记录”；不会自动合并同名影片。',
    );
  }

  function loadCatalog() {
    if (catalogBusy) return catalogLoadPromise || Promise.resolve(false);
    const seq = ++catalogSeq;
    catalogBusy = true;
    setCatalogError('');
    renderPluginList();
    catalogLoadPromise = (async () => {
      try {
        const data = await apiRequest('/api/hpp');
        if (!alive() || seq !== catalogSeq) return false;
        if (!data || !Array.isArray(data.plugins)) throw new Error('HPP 插件列表响应格式无效。');
        const unique = [];
        const seen = new Set();
        for (const entry of data.plugins) {
          if (!isPluginEnabled(entry)) continue;
          const plugin = normalizePlugin(entry);
          if (!plugin.id || seen.has(plugin.id)) continue;
          seen.add(plugin.id);
          unique.push(plugin);
        }
        plugins = unique;
        catalogLoaded = true;
        if (bridge && typeof bridge.setPlugins === 'function') bridge.setPlugins(plugins);
        if (bridge) bridge.pluginIds = new Set(plugins.map((plugin) => plugin.id));
        catalogStatus.textContent = plugins.length
          ? '已加载 ' + plugins.length + ' 个已启用插件。'
          : '当前没有已启用的 HPP 插件。';
        if (selectedPlugin) {
          const stillAvailable = plugins.find((plugin) => plugin.id === selectedPlugin.id);
          if (!stillAvailable) clearSession();
          else selectedPlugin = stillAvailable;
        }
        renderPluginList();
        return true;
      } catch (error) {
        if (alive() && seq === catalogSeq) {
          setCatalogError(errorMessage(error, '无法加载 HPP 插件列表，现有列表已保留。'));
          if (bridge && typeof bridge.setPlugins === 'function') bridge.setPlugins(plugins, loadCatalog);
          catalogStatus.textContent = plugins.length ? '刷新失败，仍显示上次取得的列表。' : '无法加载插件列表。';
          renderPluginList();
        }
        return false;
      } finally {
        if (seq === catalogSeq) {
          catalogBusy = false;
          catalogLoadPromise = null;
          if (alive()) renderPluginList();
        }
        if (alive() && pendingOpen && bridge?.openRecord) {
          const next = pendingOpen;
          pendingOpen = null;
          void bridge.openRecord(next.record, next.opts);
        }
      }
    })();
    return catalogLoadPromise;
  }

  async function ensureCatalogLoaded() {
    if (catalogLoaded) return true;
    return loadCatalog();
  }

  function fallbackCapabilities() {
    return {
      search: true,
      getDetail: true,
      resolvePlayback: true,
      home: false,
      emptyQuery: false,
      pagination: false,
      categories: false,
      features: [],
    };
  }

  async function selectPlugin(plugin, selectOptions = {}) {
    if (!alive() || !plugin || !plugin.id) return false;
    if (selectionBusy && selectedPlugin && selectedPlugin.id === plugin.id) return false;
    const seq = ++selectionSeq;
    if (sessionController) {
      try { sessionController.abort(); } catch { /* ignore */ }
    }
    const controller = new AbortController();
    sessionController = controller;
    searchSeq += 1;
    detailSeq += 1;
    playSeq += 1;
    chooseSeq += 1;
    selectionBusy = true;
    terminateClient();
    sessionCode = '';
    resetWorkspace(plugin);
    renderPluginList();

    let client = null;
    try {
      const data = await apiRequest(
        '/api/hpp/' + encodeURIComponent(plugin.id),
        { signal: controller.signal },
      );
      if (!currentSelection(seq)) return false;
      const code = data && typeof data.code === 'string' ? data.code : '';
      if (!code.trim()) throw new Error('该插件没有可用的代码。');
      if (byteSize(code) > MAX_HPP_CODE_BYTES) throw new Error('插件代码超过 256 KiB 限制，无法启动。');

      // The installation UUID is the only client/proxy plugin identity. The
      // backend list record supplies allowedApiHost; empty string denies all.
      const created = await createClient({
        workerUrl: HPP_WORKER_URL,
        pluginId: plugin.id,
        apiRequest,
        allowedApiHost: plugin.apiHost,
        ...(bridge?.uid?{settings:readOptions(bridge.uid,plugin)}:{}),
      });
      if (!currentSelection(seq)) {
        terminateAny(created);
        return false;
      }
      client = created;
      if (!client || typeof client !== 'object') throw new Error('HPP 隔离客户端创建失败。');
      activeClient = client;
      sessionCode = code;

      let probe = null;
      if (typeof client.probe === 'function') {
        try {
          probe = await client.probe(code, { signal: controller.signal });
          if (!currentSelection(seq)) return false;
          pluginProbe = probe;
          pluginCapabilities = catalogCapabilitiesFromProbe(probe, plugin);
          const content = renderSavedMeta(probe);
          probeBox.replaceChildren();
          if (content) probeBox.append(content);
          const panel=renderOptions({h,uid:bridge?.uid,plugin,settings:probe?.meta?.settings,
            onApply:async()=>{
              if(!currentSelection(seq)||bridge?.active===false)return;
              notifySessionReset();
              bridge?.invalidateResults?.();
              if(bridge?.choose)await bridge.choose(plugin.id);
              else await selectPlugin(plugin);
            }});
          if(panel)probeBox.append(panel);
          probeBox.hidden = !content&&!panel;
        } catch (error) {
          if (currentSelection(seq)) {
            pluginProbe = null;
            pluginCapabilities = fallbackCapabilities();
            setWorkspaceError('插件信息读取失败：' + errorMessage(error, 'probe 失败') + '；仍可尝试搜索。');
          }
        }
      } else {
        pluginCapabilities = fallbackCapabilities();
      }
      if (!currentSelection(seq)) return false;
      updateSearchPlaceholder();
      searchForm.hidden = false;
      searchInput.disabled = false;
      searchBtn.disabled = false;

      if (!selectOptions.skipHome && pluginCapabilities.home) {
        setWorkspaceStatus('');
        await runSearch('', 1, '', { home: true, internal: true });
        if (!currentSelection(seq)) return false;
      } else if (pluginCapabilities.emptyQuery) {
        setWorkspaceStatus('隔离客户端已就绪。可输入关键词，或留空搜索查看全部。');
      } else {
        setWorkspaceStatus('隔离客户端已就绪。该插件仅声明关键词搜索，请输入关键词后搜索。');
      }
      return true;
    } catch (error) {
      if (currentSelection(seq)) {
        if (client && activeClient === client) terminateClient(client);
        sessionCode = '';
        client = null;
        pluginProbe = null;
        pluginCapabilities = fallbackCapabilities();
        setWorkspaceError(errorMessage(error, '无法加载或初始化 HPP 插件；不会回退到宿主执行。'));
        setWorkspaceStatus('插件当前不可用。');
        searchForm.hidden = true;
        searchInput.disabled = true;
        searchBtn.disabled = true;
      }
      return false;
    } finally {
      if (client && activeClient !== client) terminateAny(client);
      if (seq === selectionSeq) {
        selectionBusy = false;
        if (alive()) {
          renderPluginList();
          updateSearchControls();
        }
      }
    }
  }

  function updateSearchControls() {
    const locked = !activeClient || selectionBusy || searchBusy;
    searchInput.disabled = locked;
    searchBtn.disabled = locked;
    searchBtn.textContent = searchBusy ? '搜索中…' : '搜索';
    prevBtn.disabled = locked || !searchState || searchState.page <= 1;
    nextBtn.disabled = locked || !searchState || !searchState.hasMore || searchState.items.length === 0;
  }

  function posterNode(cover, name, posterClass = 'hpp-poster') {
    const box = h('div', { class: posterClass },
      h('span', { 'aria-hidden': 'true' }, textValue(name, 60) || '影片'));
    if (cover) {
      let image = null;
      image = h('img', {
        src: cover,
        alt: '',
        loading: 'lazy',
        decoding: 'async',
        referrerpolicy: 'no-referrer',
        on: { error: () => { if (image) image.hidden = true; } },
      });
      box.append(image);
    }
    return box;
  }

  function renderSearchState() {
    if (!searchState) {
      resultList.replaceChildren();
      setHidden(pager, true);
      updateSearchControls();
      return;
    }
    if (!searchState.items.length) {
      resultList.replaceChildren(h('p', { class: 'field-hint' },
        searchState.keyword ? '未找到匹配结果。' : '插件没有返回可浏览内容。'));
    } else {
      const rows = searchState.items.map((item) => {
        const hint = [item.note, item.credit].filter(Boolean).join(' · ');
        const card = h('button', {
          type: 'button',
          class: 'vcard hpp-result-item',
          'data-hpp-action': 'detail',
          'data-hpp-result-id': item.id || '',
          'aria-label': '查看详情：' + item.name,
          title: [item.name, hint].filter(Boolean).join(' · '),
        },
        posterNode(item.cover, item.name, 'vposter'),
        h('strong', {}, item.name),
        h('span', { class: 'vhint' }, hint));
        card.disabled = !item.id || !pluginCapabilities.getDetail || detailBusy || searchBusy;
        card.addEventListener('click', () => {
          void runStep(() => openDetail(item));
        });
        return card;
      });
      resultList.replaceChildren(...rows);
    }
    pageStatus.textContent = '第 ' + searchState.page + ' 页';
    setHidden(pager, false);
    updateSearchControls();
  }

  async function runSearch(keyword, page, cursor = '', searchOptions = {}) {
    if (!activeClient || searchBusy || (selectionBusy && !searchOptions.internal)) return { ok: false };
    const normalizedKeyword = typeof keyword === 'string' ? keyword.trim().slice(0, 80) : '';
    if (!normalizedKeyword && !pluginCapabilities.emptyQuery) {
      setMessageNode(searchError, '');
      setSearchStatus('请输入搜索关键词。该插件仅声明关键词搜索，未提供空查询或首页能力。');
      return { ok: false, reason: 'query_required' };
    }
    if (searchOptions.fromRestore && restoreDepth === 0) {
      // no-op: restore handles its own hook suppression
    }
    const selection = selectionSeq;
    const seq = ++searchSeq;
    aggregateOpenContext = null;
    activePlaybackContext = null;
    searchBusy = true;
    detailSeq += 1;
    playSeq += 1;
    chooseSeq += 1;
    detailBusy = false;
    playBusy = false;
    onPlayBusy = false;
    detailState = null;
    streams = [];
    playContext = null;
    currentStreamIndex = -1;
    currentPlayError = '';
    playbackRequested = false;
    notifySessionReset();
    setHidden(detailBox, true);
    setHidden(playBox, true);
    setHidden(safeDetails, true);
    retryBtn.hidden = true;
    retryBtn.disabled = true;
    setDetailStatus('');
    setMessageNode(detailError, '');
    setMessageNode(playError, '');
    setMessageNode(searchError, '');
    streamList.replaceChildren();
    safeDetails.replaceChildren();
    detailBox.replaceChildren();
    searchInput.value = normalizedKeyword;
    const pageLabel = page > 1 ? '第 ' + page + ' 页' : '';
    if (normalizedKeyword) setSearchStatus('正在搜索' + pageLabel + '…');
    else setSearchStatus(searchOptions.home ? '正在加载插件首页…' : '正在恢复全部内容…');
    updateSearchControls();
    try {
      if (!pluginCapabilities.search || typeof activeClient.search !== 'function') {
        throw new Error('HPP 隔离运行时未提供搜索接口。');
      }
      const params = { query: normalizedKeyword, limit: 20 };
      if (cursor) params.cursor = cursor;
      const raw = await activeClient.search(sessionCode, params, { signal: currentSignal() });
      if (!alive() || seq !== searchSeq || selection !== selectionSeq || !activeClient) return { ok: false, stale: true };
      const normalized = normalizePagedResult(raw, page, pluginAssetHosts);
      const cursorByPage = searchState && searchState.keyword === normalizedKeyword && searchState.cursorByPage
        ? new Map(searchState.cursorByPage)
        : new Map([[1, '']]);
      cursorByPage.set(page, cursor || '');
      if (normalized.nextCursor) cursorByPage.set(normalized.page + 1, normalized.nextCursor);
      searchState = {
        keyword: normalizedKeyword,
        page: normalized.page,
        items: normalized.items,
        hasMore: normalized.hasMore,
        nextCursor: normalized.nextCursor,
        cursorByPage,
        total: normalized.total,
      };
      setSearchStatus(normalizedKeyword
        ? '找到 ' + normalized.items.length + ' 条结果' + (normalized.hasMore ? '，还有下一页。' : '。')
        : '共找到 ' + normalized.items.length + ' 条可浏览内容' + (normalized.hasMore ? '，还有下一页。' : '。'));
      renderSearchState();
      return {
        ok: true,
        page: searchState.page,
        hasMore: searchState.hasMore,
        nextCursor: searchState.nextCursor,
        count: searchState.items.length,
      };
    } catch (error) {
      if (alive() && seq === searchSeq) {
        setMessageNode(searchError, errorMessage(error, '搜索失败，当前结果已保留。'));
        setSearchStatus(searchState ? '搜索失败，仍显示上次结果。' : '搜索失败。');
      }
      return { ok: false, error };
    } finally {
      if (seq === searchSeq) {
        searchBusy = false;
        if (alive()) renderSearchState();
      }
    }
  }

  async function restoreSearch(query, targetPage) {
    let page = 1;
    let cursor = '';
    let lastCursor = '';
    let renderedPage = 0;
    while (page <= targetPage && page <= MAX_HPP_RESTORE_PAGE) {
      const result = await runSearch(query, page, cursor, {
        home: page === 1 && !query,
        internal: true,
        fromRestore: true,
      });
      if (!result || !result.ok) return false;
      renderedPage = result.page || page;
      if (page >= targetPage || renderedPage >= targetPage) return true;
      if (!result.hasMore || !result.nextCursor || result.nextCursor === lastCursor) {
        return renderedPage >= targetPage;
      }
      lastCursor = result.nextCursor;
      cursor = result.nextCursor;
      page += 1;
    }
    return false;
  }

  async function openDetail(item) {
    if (!activeClient || selectionBusy || searchBusy || detailBusy || !item || !item.id) return false;
    if (!pluginCapabilities.getDetail) {
      setMessageNode(detailError, '当前插件未声明详情能力。');
      return false;
    }
    const seq = ++detailSeq;
    const selection = selectionSeq;
    activePlaybackContext = null;
    playSeq += 1;
    chooseSeq += 1;
    playBusy = false;
    onPlayBusy = false;
    playbackRequested = false;
    detailBusy = true;
    detailState = null;
    detailBox.replaceChildren();
    setHidden(detailBox, true);
    setMessageNode(detailError, '');
    setDetailStatus('正在读取“' + item.name + '”的详情…');
    setHidden(playBox, true);
    streamList.replaceChildren();
    safeDetails.replaceChildren();
    streams = [];
    playContext = null;
    currentStreamIndex = -1;
    currentPlayError = '';
    retryBtn.hidden = true;
    retryBtn.disabled = true;
    setMessageNode(playError, '');
    setPlayStatus('');
    notifySessionReset();
    renderSearchState();
    try {
      if (typeof activeClient.getDetail !== 'function') throw new Error('HPP 隔离运行时未提供详情接口。');
      const raw = await activeClient.getDetail(sessionCode, { id: item.id }, { signal: currentSignal() });
      if (!alive() || seq !== detailSeq || selection !== selectionSeq || !activeClient) return false;
      const normalized = normalizeDetail(raw, item.id, pluginAssetHosts);
      detailState = normalized;
      detailState.sourceItem = item;
      detailState.lineIndex = 0;
      detailState.episodeIndex = -1;
      detailState.meta = null;
      currentDetailSource = hppSourceRef(selectedPlugin, normalized.id);
      currentWork = makeWork(normalized, currentDetailSource);
      currentResume = library && currentWork ? library.findHistory(currentWork) : null;
      if (library && currentWork) {
        const existingFavorite = library.findFavorite(currentWork);
        if (existingFavorite && ((normalized.count || 0) > (existingFavorite.count || 0) ||
            (normalized.updated || 0) > (existingFavorite.updated || 0))) {
          library.saveFavorite({ ...existingFavorite, ...currentWork,
            year:currentWork.year || existingFavorite.year, type:currentWork.type || existingFavorite.type,
            pic:currentWork.pic || existingFavorite.pic }, {
            groups: existingFavorite.groups,
            tracking: existingFavorite.tracking,
            added: existingFavorite.added,
          });
        }
      }
      renderDetail();
      void loadHppMetadata();
      return true;
    } catch (error) {
      if (alive() && seq === detailSeq) {
        setMessageNode(detailError, errorMessage(error, '读取详情失败，当前搜索结果已保留。'));
        setDetailStatus('详情加载失败。');
      }
      return false;
    } finally {
      if (seq === detailSeq) {
        detailBusy = false;
        if (alive()) { renderSearchState(); if (detailState) renderDetail(); }
      }
    }
  }

  function closeDetail() {
    if (!detailState) return false;
    detailSeq += 1;
    playSeq += 1;
    chooseSeq += 1;
    activePlaybackContext = null;
    detailBusy = false;
    playBusy = false;
    onPlayBusy = false;
    detailState = null;
    streams = [];
    playContext = null;
    currentStreamIndex = -1;
    currentPlayError = '';
    playbackRequested = false;
    notifySessionReset();
    setHidden(detailBox, true);
    setHidden(playBox, true);
    retryBtn.hidden = true;
    retryBtn.disabled = true;
    detailBox.replaceChildren();
    streamList.replaceChildren();
    safeDetails.replaceChildren();
    safeDetails.hidden = true;
    setDetailStatus('');
    setMessageNode(detailError, '');
    setMessageNode(playError, '');
    setPlayStatus('');
    renderSearchState();
    return true;
  }


  function metadataNode() {
    if (!detailState || !isObject(detailState.meta)) return null;
    const meta = detailState.meta;
    const tmdbId = Number(meta.tmdbId);
    const links = [];
    if (Number.isSafeInteger(tmdbId) && tmdbId > 0) {
      links.push(h('a', {
        href: 'https://www.themoviedb.org/' + (meta.mediaType === 'tv' ? 'tv/' : 'movie/') + tmdbId,
        target: '_blank',
        rel: 'noopener noreferrer',
        referrerpolicy: 'no-referrer',
      }, '在 TMDB 查看 ↗'));
    }
    if (/^tt\d{7,10}$/.test(textValue(meta.imdbId, 20))) {
      links.push(h('a', {
        href: 'https://www.imdb.com/title/' + meta.imdbId,
        target: '_blank',
        rel: 'noopener noreferrer',
        referrerpolicy: 'no-referrer',
      }, 'IMDb 条目 ↗'));
    }
    const facts = [];
    const score = Number(meta.rating);
    if (Number.isFinite(score) && score > 0 && score <= 10) facts.push('TMDB 评分 ' + score.toFixed(1));
    if (Array.isArray(meta.genres)) facts.push(...meta.genres.filter((item) => typeof item === 'string').slice(0, 6));
    if (typeof meta.releaseDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(meta.releaseDate)) facts.push(meta.releaseDate);
    if (meta.mediaType === 'tv' && Number(meta.seasons) > 0) facts.push('共 ' + Number(meta.seasons) + ' 季');
    const nodes = [h('h5', { class: 'hpp-subtitle' }, 'TMDB 资料')];
    if (links.length) nodes.push(h('p', { class: 'hpp-detail-meta' }, ...links));
    if (facts.length) nodes.push(h('p', { class: 'field-hint' }, facts.join(' · ')));
    if (textValue(meta.overview, 800)) nodes.push(h('p', { class: 'hpp-detail-overview' }, textValue(meta.overview, 800)));
    const cast = Array.isArray(meta.cast)
      ? meta.cast.filter((person) => isObject(person) && textValue(person.name, 80)).slice(0, 6)
      : [];
    if (cast.length) nodes.push(h('p', { class: 'field-hint' }, '演员：' + cast.map((person) => textValue(person.name, 80)).join('、')));
    nodes.push(h('p', { class: 'field-hint' }, '资料来自 TMDB；IMDb 编号仅作外部标识，评分来源保持独立。'));
    return h('section', { class: 'hpp-probe hpp-detail-meta', 'data-hpp-role': 'metadata' }, ...nodes);
  }

  async function loadHppMetadata() {
    if (!detailState || !textValue(detailState.name, 180)) return;
    const seq = detailSeq;
    const selection = selectionSeq;
    const params = new URLSearchParams({ title: textValue(detailState.name, 100) });
    if (detailState.year) params.set('year', detailState.year);
    if (detailState.type) params.set('type', detailState.type);
    try {
      const result = await apiRequest('/api/vod/meta/hpp?' + params.toString(), {
        redirectOn401: false,
        signal: currentSignal(),
      });
      if (!alive() || seq !== detailSeq || selection !== selectionSeq || !detailState) return;
      if (!result || result.enabled !== true || result.matched !== true || !isObject(result.meta)) return;
      detailState.meta = result.meta;
      currentWork = library && currentWork
        ? library.applyMetadata(currentWork, result.meta)
        : applyTmdbMetadata(currentWork, result.meta);
      currentResume = library && currentWork ? library.findHistory(currentWork) : currentResume;
      renderDetail();
    } catch {
      // TMDB is optional; plugin details and its own rating remain usable.
    }
  }

  function renderEpisodes() {
    if (!detailState) return;
    const line = detailState.lines[detailState.lineIndex];
    episodeList.replaceChildren();
    if (!line || !line.episodes.length) {
      episodeList.append(h('p', { class: 'field-hint' }, '该线路没有可列出的分集。'));
      return;
    }
    line.episodes.forEach((episode, episodeIndex) => {
      const button = h('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm' + (detailState.episodeIndex === episodeIndex ? ' is-selected' : ''),
        'data-hpp-action': 'episode',
        'data-hpp-index': String(episodeIndex),
        'aria-pressed': String(detailState.episodeIndex === episodeIndex),
      }, episode.name);
      button.disabled = detailBusy || playBusy || onPlayBusy || searchBusy || selectionBusy;
      button.addEventListener('click', () => {
        void runStep(() => resolveEpisode(episodeIndex));
      });
      episodeList.append(button);
    });
  }

  function renderDetail() {
    if (!detailState) return;
    if (library && currentWork) currentResume = library.findHistory(currentWork);
    const scoreFact = detailState.score > 0 ? '★ ' + Number(detailState.score).toFixed(1) + ' 片源评分' : '';
    const facts = [];
    if (!detailState.note) {
      if (detailState.year) facts.push(detailState.year);
      if (detailState.type) facts.push(detailState.type);
    }
    if (scoreFact) facts.push(scoreFact);
    const paragraphs = Array.isArray(detailState.paragraphs) && detailState.paragraphs.length
      ? detailState.paragraphs.map((part) => h('p', { class: 'field-hint hpp-detail-desc' }, part))
      : (detailState.description ? [h('p', { class: 'field-hint hpp-detail-desc' }, detailState.description)] : []);
    const heading = h('div', { class: 'hpp-detail-head' },
      h('h4', {}, detailState.name),
      detailState.note ? h('p', { class: 'field-hint' }, detailState.note) : null,
      facts.length ? h('p', { class: 'field-hint hpp-detail-meta' }, facts.join(' · ')) : null);
    const meta = h('div', { class: 'hpp-detail-meta' }, heading, ...paragraphs);
    const hero = h('div', { class: 'hpp-detail-hero' },
      posterNode(detailState.cover, detailState.name),
      meta);
    const credit = detailState.credit
      ? h('div', { class: 'hpp-credit-box' },
        h('strong', {}, '来源、许可与署名'),
        h('p', {}, detailState.credit))
      : null;
    const backBtn = h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-sm',
      'data-hpp-action': 'detail-back',
    }, '返回列表');
    backBtn.disabled = detailBusy || searchBusy;
    backBtn.addEventListener('click', () => {
      if (!bridge?.back?.()) void runStep(() => closeDetail());
    });
    const toolbar = h('div', { class: 'hpp-detail-toolbar' }, backBtn);
    const actions = [];
    if (library && currentWork) {
      const favorite = library.findFavorite(currentWork);
      const tracking = favorite?.tracking ?? (favorite?.count > 1);
      const favoriteBtn = h('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        'data-hpp-action': 'favorite',
        'aria-pressed': String(Boolean(favorite)),
      }, favorite ? '★ 已收藏' : '☆ 收藏');
      favoriteBtn.addEventListener('click', () => {
        if (library.findFavorite(currentWork)) library.removeFavorite(currentWork);
        else library.saveFavorite(currentWork, { source: currentDetailSource, groups: [''], added: Date.now() });
        currentResume = library.findHistory(currentWork);
        renderDetail();
      });
      const followBtn = h('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        'data-hpp-action': 'follow',
        'aria-pressed': String(Boolean(tracking)),
      }, tracking ? '✓ 已追剧' : '＋ 追剧');
      followBtn.addEventListener('click', () => {
        const latest = library.findFavorite(currentWork);
        const next = !(latest?.tracking ?? (latest?.count > 1));
        library.setTracking(currentWork, next, currentDetailSource);
        currentResume = library.findHistory(currentWork);
        renderDetail();
      });
      actions.push(favoriteBtn, followBtn);
      if (currentResume) {
        let target = findResumeEpisode(detailState.lines, currentResume);
        if (target && currentResume.completed) {
          target.episodeIndex++;
          if (!detailState.lines[target.lineIndex].episodes[target.episodeIndex]) target = null;
        }
        if (target) {
          const resumeBtn = h('button', {
            type: 'button',
            class: 'btn btn-primary btn-sm',
            'data-hpp-action': 'resume',
          }, '继续观看');
          resumeBtn.addEventListener('click', () => {
            if (!detailState || playBusy || detailBusy) return;
            detailState.lineIndex = target.lineIndex;
            detailState.episodeIndex = target.episodeIndex;
            void runStep(() => resolveEpisode(target.episodeIndex));
          });
          actions.push(resumeBtn);
        }
      }
      if (pendingLibraryRecord && canBindSource(pendingLibraryRecord, currentWork)) {
        const bindBtn = h('button', {
          type: 'button',
          class: 'btn btn-soft btn-sm',
          'data-hpp-action': 'bind',
        }, '绑定到原收藏/历史 · ' + pendingLibraryRecord.name);
        bindBtn.addEventListener('click', () => {
          const bound = library.bindSource(pendingLibraryRecord, currentWork, currentDetailSource);
          if (!bound) return;
          pendingLibraryRecord = null;
          currentWork = {
            ...currentWork,
            workId: bound.workId || currentWork.workId,
            externalIds: bound.externalIds || currentWork.externalIds,
            ratings: bound.ratings || currentWork.ratings,
            sources: bound.sources || currentWork.sources,
          };
          currentResume = library.findHistory(currentWork);
          renderDetail();
        });
        actions.push(bindBtn);
      }
    }
    const actionBar = actions.length
      ? h('div', { class: 'hpp-chip-list hpp-library-actions', 'data-hpp-role': 'library-actions' }, ...actions)
      : null;

    lineList.replaceChildren();
    if (!detailState.lines.length) {
      lineList.append(h('p', { class: 'field-hint' }, '详情未声明线路或分集。'));
    } else {
      detailState.lines.forEach((line, lineIndex) => {
        const button = h('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm' + (detailState.lineIndex === lineIndex ? ' is-selected' : ''),
          'data-hpp-action': 'line',
          'data-hpp-index': String(lineIndex),
          'aria-pressed': String(detailState.lineIndex === lineIndex),
        }, '线路 ' + (lineIndex + 1) + ' · ' + line.name);
        button.disabled = detailBusy || playBusy || onPlayBusy || searchBusy || selectionBusy;
        button.addEventListener('click', () => {
          if (!detailState || playBusy || onPlayBusy) return;
          const resume = playbackRequested || streams.length > 0;
          void runStep(() => switchLine(lineIndex, { resume }));
        });
        lineList.append(button);
      });
    }
    renderEpisodes();
    const metadata = metadataNode();
    // Keep the video in its own stable sibling. Repainting controls after
    // progress or metadata updates must never detach the media element.
    const controls = h('div', {class:'hpp-watch-actions'}, toolbar, actionBar);
    const sections = playbackRequested
      ? [controls, lineSection, episodeSection, hero, credit, metadata]
      : [hero, controls, lineSection, episodeSection, credit, metadata];
    detailBox.replaceChildren(...sections.filter(Boolean));
    setHidden(detailBox, false);
    if (!detailState.lines.length) {
      setDetailStatus('该插件未返回可播放的线路或分集。');
    } else if (playbackRequested) {
      setDetailStatus('');
    } else {
      setDetailStatus('');
    }
  }

  function renderStreams(errorText = null) {
    if (errorText !== null) currentPlayError = errorText;
    setMessageNode(playError, currentPlayError);
    retryBtn.hidden = !(detailState && detailState.episodeIndex >= 0);
    retryBtn.disabled = !(detailState && detailState.episodeIndex >= 0)
      || playBusy || onPlayBusy || searchBusy || detailBusy || selectionBusy;
    streamList.replaceChildren();
    if (!streams.length) {
      if (playBusy || currentPlayError) {
        setHidden(playBox, false);
        playBox.hidden = false;
        if (!currentPlayError) streamList.append(h('p', { class: 'field-hint' }, '正在解析所选分集的媒体流…'));
      }
      return;
    }
    setHidden(playBox, false);
    playBox.hidden = false;
    const multiple = streams.length > 1;
    streams.forEach((stream, index) => {
      const label = streamLabel(stream, index);
      const button = h('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm' + (currentStreamIndex === index ? ' is-selected' : ''),
        'data-hpp-action': 'stream',
        'data-hpp-index': String(index),
        'aria-pressed': String(currentStreamIndex === index),
      }, (multiple ? '清晰度 · ' : '媒体流 · ') + label);
      button.disabled = onPlayBusy || playBusy || searchBusy || detailBusy || selectionBusy;
      button.addEventListener('click', () => {
        void runStep(() => chooseStream(stream, index));
      });
      streamList.append(button);
    });
  }

  function showSafeDetails(stream, index, stateText) {
    safeDetails.replaceChildren();
    const formatValue = supportedHppStreamFormat(stream);
    const height = streamHeight(stream);
    const rows = [
      ['媒体流', streamLabel(stream, index)],
      ['格式', formatValue ? formatValue.toUpperCase() : ''],
      ['清晰度', height ? String(height) + 'p' : ''],
      ['插件', selectedPlugin ? selectedPlugin.name : '未知插件'],
      ['影片', detailState ? detailState.name : ''],
      ['线路', playContext && playContext.line ? textValue(playContext.line, 120) : ''],
      ['分集', playContext && playContext.episode ? textValue(playContext.episode, 120) : ''],
      ['状态', stateText],
    ].filter(([, value]) => value);
    const list = h('dl', { class: 'hpp-meta-grid' });
    for (const [label, value] of rows) {
      list.append(h('div', { class: 'hpp-meta-row' }, h('dt', {}, label), h('dd', {}, value)));
    }
    safeDetails.append(
      h('h5', { class: 'hpp-subtitle' }, '受控播放信息'),
      list,
      h('p', { class: 'field-hint' }, '页面不会展示上游地址；媒体通过同源受控代理加载。'));
    safeDetails.hidden = false;
  }

  function isPlaybackContextCurrent(contextState) {
    return Boolean(contextState)
      && contextState === activePlaybackContext
      && contextState.ready === true
      && currentSelection(contextState.selectionSeq)
      && contextState.detailSeq === detailSeq
      && contextState.playSeq === playSeq
      && contextState.chooseSeq === chooseSeq
      && playbackRequested === true
      && Boolean(detailState && playContext)
      && detailState.id === contextState.detailId
      && detailState.lineIndex === contextState.lineIndex
      && detailState.episodeIndex === contextState.episodeIndex
      && playContext.lineIndex === contextState.lineIndex
      && playContext.episodeIndex === contextState.episodeIndex;
  }

  function buildPlaybackContext(streamIndex, playbackOptions = {}) {
    const contextState = playbackOptions.contextState || null;
    const contextCurrent = () => isPlaybackContextCurrent(contextState);
    const lines = detailState ? detailState.lines.map((line, index) => ({
      index,
      name: line.name,
      episodeCount: line.episodes.length,
    })) : [];
    const streamOptions = streams.map((stream, index) => ({
      index,
      label: streamLabel(stream, index),
      format: supportedHppStreamFormat(stream),
      height: streamHeight(stream),
    }));

    const episodeRaw = playContext && isObject(playContext.episodeRaw) ? playContext.episodeRaw : {};
    const episodeInfo = {
      index: playContext ? playContext.episodeIndex : undefined,
      label: playContext ? playContext.episode : '',
      episodeId: playContext ? playContext.episodeId : '',
      season: episodeRaw.season,
      episodeNumber: episodeRaw.episodeNumber ?? episodeRaw.episode_number ?? episodeRaw.number ?? episodeRaw.index,
    };
    const resumeMatches = currentResume && episodeMatchScore(currentResume, episodeInfo) > 0;
    const historyResume = resumeMatches && !currentResume.completed ? Number(currentResume.time) || 0 : 0;
    const overrideResume = playbackResumeSeconds(playbackOptions.seconds);
    const resumeTime = overrideResume !== null ? overrideResume : historyResume;

    return {
      plugin: selectedPlugin ? {
        id: selectedPlugin.id,
        pluginId: selectedPlugin.pluginId,
        name: selectedPlugin.name,
      } : null,
      detail: detailState ? detailState.raw : null,
      detailId: detailState ? detailState.id : '',
      title: detailState ? detailState.name : '',
      cover: detailState ? detailState.cover : '',
      line: playContext ? playContext.lineRaw : null,
      lineName: playContext ? playContext.line : '',
      lineIndex: playContext ? playContext.lineIndex : -1,
      episode: playContext ? playContext.episodeId : '',
      episodeName: playContext ? playContext.episode : '',
      episodeIndex: playContext ? playContext.episodeIndex : -1,
      flag: playContext ? playContext.flag : null,
      work: currentWork,
      source: currentDetailSource,
      episodeInfo,
      resumeTime,
      streams: streamOptions,
      streamIndex,
      lines,
      onSelectStream: (nextIndex, seconds) => {
        if (!contextCurrent()) return Promise.resolve(false);
        const index = Number(nextIndex);
        if (!Number.isInteger(index) || index < 0 || index >= streams.length) return Promise.resolve(false);
        const stream = streams[index];
        return runStep(() => chooseStream(stream, index, { fromPlayer: true, seconds }));
      },
      onSelectLine: (nextLineIndex, seconds) => {
        if (!contextCurrent()) return Promise.resolve(false);
        const index = Number(nextLineIndex);
        if (!Number.isInteger(index) || index < 0 || index >= detailState.lines.length) return Promise.resolve(false);
        return runStep(() => switchLine(index, { resume: true, seconds }));
      },
      onRetry: (seconds) => {
        if (!contextCurrent()) return Promise.resolve(false);
        return runStep(() => retryPlayback(seconds));
      },
      onEnded: () => {
        if (!contextCurrent() || contextState.ended) return Promise.resolve(false);
        const line = detailState && detailState.lines && detailState.lines[detailState.lineIndex];
        const nextEpisodeIndex = contextState.episodeIndex + 1;
        if (!line || !Array.isArray(line.episodes) ||
            nextEpisodeIndex < 0 || nextEpisodeIndex >= line.episodes.length) {
          return Promise.resolve(false);
        }
        contextState.ended = true;
        return runStep(() => resolveEpisode(nextEpisodeIndex, {
          forcePlay: true,
          streamIndexHint: contextState.streamIndex,
          seconds: 0,
        }));
      },
    };
  }

  async function chooseStream(stream, index, chooseOptions = {}) {
    if (onPlayBusy || playBusy || searchBusy || detailBusy || !streams[index]) return false;
    const selected = streams[index];
    const seq = ++chooseSeq;
    const selection = selectionSeq;
    const playToken = playSeq;
    const detailToken = detailSeq;
    activePlaybackContext = null;
    const contextState = {
      ready: false,
      ended: false,
      selectionSeq: selection,
      detailSeq: detailToken,
      playSeq: playToken,
      chooseSeq: seq,
      detailId: detailState ? detailState.id : '',
      lineIndex: playContext ? playContext.lineIndex : -1,
      episodeIndex: playContext ? playContext.episodeIndex : -1,
      streamIndex: index,
    };
    const context = {
      ...buildPlaybackContext(index, { contextState, seconds: chooseOptions.seconds }),
      restoring: restoreDepth > 0,
    };
    currentStreamIndex = index;
    currentPlayError = '';
    setMessageNode(playError, '');
    const stillCurrent = () => alive()
      && seq === chooseSeq
      && selection === selectionSeq
      && playToken === playSeq
      && detailToken === detailSeq;
    if (typeof onPlay !== 'function') {
      if (!stillCurrent()) return false;
      showSafeDetails(selected, index, '未接入播放回调；仅展示安全详情');
      setPlayStatus('已选择媒体流。当前页面未提供播放回调，不会自动播放。');
      renderStreams();
      return false;
    }
    onPlayBusy = true;
    playbackRequested = true;
    showSafeDetails(selected, index, '正在提交给播放器…');
    setPlayStatus(chooseOptions.auto ? '正在开始播放…' : '正在切换媒体流…');
    renderStreams();
    renderDetail();
    try {
      await onPlay(selected, context);
      if (stillCurrent()) {
        contextState.ready = true;
        activePlaybackContext = contextState;
        showSafeDetails(selected, index, '已提交给播放器');
        setPlayStatus(chooseOptions.auto ? '已开始播放。可切换线路、清晰度或重试。' : '已切换媒体流。');
        return true;
      }
      return false;
    } catch (error) {
      if (stillCurrent()) {
        activePlaybackContext = null;
        playbackRequested = false;
        currentPlayError = errorMessage(error, '播放处理失败，请重新选择媒体流或重试。');
        showSafeDetails(selected, index, '播放失败，可重试或切换清晰度');
        setMessageNode(playError, currentPlayError);
        setPlayStatus('播放失败，可重试或切换清晰度。');
      }
      return false;
    } finally {
      if (seq === chooseSeq) {
        onPlayBusy = false;
        if (stillCurrent()) {
          renderDetail();
          renderStreams();
        }
      }
    }
  }

  function pickRestoredStreamIndex(hint) {
    const parsed = Number(hint);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed < streams.length) return parsed;
    return streams.length ? 0 : -1;
  }

  async function resolveEpisode(episodeIndex, resolveOptions = {}) {
    if (!activeClient || !detailState || selectionBusy || searchBusy || detailBusy || playBusy || onPlayBusy) return false;
    const lineIndex = detailState.lineIndex;
    const line = detailState.lines[lineIndex];
    const episode = line && line.episodes[episodeIndex];
    if (!line || !episode) return false;
    const selection = selectionSeq;
    const detailToken = detailSeq;
    const seq = ++playSeq;
    chooseSeq += 1;
    activePlaybackContext = null;
    onPlayBusy = false;
    playBusy = true;
    playbackRequested = false;
    currentPlayError = '';
    detailState.episodeIndex = episodeIndex;
    streams = [];
    playContext = null;
    currentStreamIndex = -1;
    retryBtn.hidden = false;
    retryBtn.disabled = true;
    setMessageNode(playError, '');
    setPlayStatus('正在解析所选分集的媒体流…');
    setHidden(playBox, false);
    playBox.hidden = false;
    streamList.replaceChildren(h('p', { class: 'field-hint' }, '正在解析所选分集的媒体流…'));
    safeDetails.replaceChildren();
    safeDetails.hidden = true;
    notifySessionReset();
    renderDetail();
    let resolved = false;
    try {
      if (!pluginCapabilities.resolvePlayback || typeof activeClient.resolvePlayback !== 'function') {
        throw new Error('HPP 隔离客户端不支持播放解析。');
      }
      const playback = {
        mediaId: detailState.id,
        episodeId: episode.id || String(episode.flag ?? episodeIndex),
      };
      const lineRaw = isObject(line.raw) ? line.raw : null;
      const episodeRaw = isObject(episode.raw) ? episode.raw : null;
      const playlistId = lineRaw ? lineRaw.id : undefined;
      if (playlistId !== undefined && playlistId !== null && String(playlistId).trim()) {
        playback.playlistId = String(playlistId);
      }
      const serverId = (episodeRaw && episodeRaw.serverId) ?? (lineRaw && lineRaw.serverId);
      if (serverId !== undefined && serverId !== null && String(serverId).trim()) {
        playback.serverId = String(serverId);
      }
      const raw = await activeClient.resolvePlayback(
        sessionCode,
        playback,
        { signal: currentSignal() },
      );
      if (!alive() || seq !== playSeq || selection !== selectionSeq || detailToken !== detailSeq || !activeClient) {
        return false;
      }
      const normalized = normalizeStreamList(raw);
      if (!normalized.length) throw new Error('插件没有返回可选择的媒体流。');
      streams = normalized;
      playContext = {
        id: detailState.id,
        detailId: detailState.id,
        title: detailState.name,
        line: line.name,
        lineIndex,
        lineRaw: line.raw,
        episode: episode.name,
        episodeId: episode.id,
        episodeIndex,
        flag: episode.flag,
        episodeRaw: episode,
        detail: detailState.raw,
      };
      resolved = true;
      currentPlayError = '';
      retryBtn.disabled = false;
      const defaultLine = lineIndex === 0;
      const singleEpisode = line.episodes.length === 1;
      const singleStream = streams.length === 1;
      const shouldAutoPlay = resolveOptions.forcePlay === true || defaultLine || (singleEpisode && singleStream);
      const hintIndex = Number.isInteger(Number(resolveOptions.streamIndexHint))
        ? pickRestoredStreamIndex(resolveOptions.streamIndexHint)
        : 0;
      const autoIndex = shouldAutoPlay ? hintIndex : -1;
      if (autoIndex >= 0) {
        setPlayStatus('已解析媒体流，正在准备播放…');
      } else {
        setPlayStatus('已解析 ' + streams.length + ' 个媒体流，请选择清晰度或媒体流。');
      }
      // Release the resolve lock before an automatic one-click play so
      // chooseStream can submit the selected stream to the player.
      playBusy = false;
      renderDetail();
      renderStreams();
      if (autoIndex >= 0) {
        const targetStream = streams[autoIndex];
        return await chooseStream(targetStream, autoIndex, {
          auto: true,
          retry: resolveOptions.retry === true,
          seconds: resolveOptions.seconds,
        });
      }
      return true;
    } catch (error) {
      if (alive() && seq === playSeq && selection === selectionSeq && detailToken === detailSeq) {
        streams = [];
        playContext = null;
        currentPlayError = errorMessage(error, '解析播放地址失败，已保留线路与分集。');
        setPlayStatus('播放地址解析失败，可重试。');
      }
      return false;
    } finally {
      if (seq === playSeq) {
        playBusy = false;
        if (alive() && selection === selectionSeq && detailToken === detailSeq && detailState) {
          renderDetail();
          renderStreams();
        }
      }
    }
  }

  async function switchLine(lineIndex, lineOptions = {}) {
    if (!detailState || detailBusy || searchBusy || playBusy || onPlayBusy) return false;
    const nextLine = detailState.lines[lineIndex];
    if (!nextLine) return false;
    const previousLine = detailState.lineIndex;
    if (previousLine === lineIndex) return true;
    const targetEpisode = detailState.episodeIndex;
    const sourceEpisode = targetEpisode >= 0 && detailState.lines[previousLine]
      ? detailState.lines[previousLine].episodes[targetEpisode] || null
      : null;
    const streamHint = Number.isInteger(Number(lineOptions.streamIndexHint))
      ? Number(lineOptions.streamIndexHint)
      : currentStreamIndex;
    const shouldResume = lineOptions.resume === true || playbackRequested || streams.length > 0;
    playSeq += 1;
    chooseSeq += 1;
    activePlaybackContext = null;
    playBusy = false;
    onPlayBusy = false;
    playbackRequested = false;
    streams = [];
    playContext = null;
    currentStreamIndex = -1;
    currentPlayError = '';
    detailState.lineIndex = lineIndex;
    detailState.episodeIndex = -1;
    setHidden(playBox, true);
    retryBtn.hidden = true;
    retryBtn.disabled = true;
    streamList.replaceChildren();
    safeDetails.replaceChildren();
    safeDetails.hidden = true;
    setMessageNode(playError, '');
    setPlayStatus('');
    notifySessionReset();
    const resumeEpisode = shouldResume && targetEpisode >= 0
      ? findMatchingEpisodeIndex(sourceEpisode, nextLine.episodes)
      : -1;
    if (resumeEpisode >= 0) {
      detailState.episodeIndex = resumeEpisode;
      renderDetail();
      return resolveEpisode(resumeEpisode, {
        forcePlay: true,
        streamIndexHint: streamHint,
        seconds: lineOptions.seconds,
      });
    }
    renderDetail();
    if (previousLine !== lineIndex) {
      if (shouldResume && targetEpisode >= 0) {
        setDetailStatus(nextLine.episodes.length
          ? '新线路未找到同一集，请手动选择分集。'
          : '该线路没有分集。');
      } else {
        setDetailStatus('已切换线路。' + (nextLine.episodes.length ? '请选择分集播放。' : '该线路没有分集。'));
      }
    }
    return !(shouldResume && targetEpisode >= 0);
  }

  async function retryPlayback(seconds) {
    if (!detailState || detailState.episodeIndex < 0 || playBusy || onPlayBusy) return false;
    const hint = currentStreamIndex;
    return resolveEpisode(detailState.episodeIndex, {
      forcePlay: true,
      streamIndexHint: hint,
      retry: true,
      seconds,
    });
  }

  function submitSearch() {
    if (!activeClient || selectionBusy || searchBusy) return Promise.resolve(false);
    const keyword = searchInput.value.trim();
    if (!keyword && !pluginCapabilities.emptyQuery) {
      setMessageNode(searchError, '');
      setSearchStatus('请输入搜索关键词。该插件仅声明关键词搜索，未提供空查询或首页能力。');
      return Promise.resolve(false);
    }
    return runSearch(keyword, 1, '', { home: !keyword });
  }

  function capturePluginSnapshot() {
    if (disposed || !alive() || !selectedPlugin) return null;
    const pluginId = safeStateId(selectedPlugin.id);
    if (!pluginId) return null;
    const snapshot = {
      v: 1,
      kind: 'hpp',
      pluginId,
      searched: false,
      query: '',
      page: 1,
      view: 'list',
    };
    if (searchState) {
      snapshot.searched = true;
      snapshot.query = safeSearchStateText(searchState.keyword, 80);
      snapshot.page = clampedInt(searchState.page, 1, MAX_HPP_RESTORE_PAGE, 1);
    } else if (aggregateOpenContext) {
      snapshot.query = safeSearchStateText(aggregateOpenContext.query, 80);
      snapshot.page = clampedInt(aggregateOpenContext.page, 1, MAX_HPP_RESTORE_PAGE, 1);
    }
    const detailId = detailState ? safeStateId(detailState.id) : '';
    if (detailState && detailId) {
      const lineIndex = clampedInt(detailState.lineIndex, 0, Math.max(0, detailState.lines.length - 1), 0);
      const episodes = detailState.lines[lineIndex] ? detailState.lines[lineIndex].episodes : [];
      const episodeIndex = detailState.episodeIndex >= 0 && detailState.episodeIndex < episodes.length
        ? detailState.episodeIndex
        : -1;
      snapshot.detailId = detailId;
      snapshot.lineIndex = lineIndex;
      snapshot.episodeIndex = episodeIndex;
      if (playbackRequested && episodeIndex >= 0) {
        snapshot.view = 'playback';
        snapshot.streamIndex = clampedInt(currentStreamIndex, 0, MAX_HPP_RESTORE_DETAIL_DEPTH - 1, 0);
      } else {
        snapshot.view = 'detail';
      }
    }
    return snapshot;
  }

  async function restorePluginSnapshot(snapshot) {
    if (disposed || !isObject(snapshot)) return false;
    if (snapshot.kind !== undefined && snapshot.kind !== 'hpp') return false;
    const pluginId = safeStateId(snapshot.pluginId);
    if (!pluginId) return false;
    const seq = ++restoreSeq;
    restoreDepth += 1;
    try {
      const loaded = await ensureCatalogLoaded();
      if (!loaded || disposed || seq !== restoreSeq) return false;
      const plugin = plugins.find((entry) => entry.id === pluginId);
      if (!plugin) return false;
      const selected = await selectPlugin(plugin, { skipHome: true });
      if (!selected || disposed || seq !== restoreSeq) return false;

      const query = safeSearchStateText(snapshot.query, 80);
      const targetPage = clampedInt(snapshot.page, 1, MAX_HPP_RESTORE_PAGE, 1);
      if (snapshot.searched === true) {
        if (!query && !pluginCapabilities.emptyQuery) return false;
        const listRestored = await restoreSearch(query, targetPage);
        if (!listRestored || disposed || seq !== restoreSeq) return false;
      } else if (query || targetPage > 1) {
        aggregateOpenContext = { query, page: targetPage };
        searchInput.value = query;
      }

      const detailId = safeStateId(snapshot.detailId);
      if (detailId) {
        const opened = await openDetail({ id: detailId, name: '正在恢复详情' });
        if (!opened || disposed || seq !== restoreSeq || !detailState) return false;
        const lineIndex = clampedInt(snapshot.lineIndex, 0, Math.max(0, detailState.lines.length - 1), 0);
        detailState.lineIndex = lineIndex;
        const episodes = detailState.lines[lineIndex] ? detailState.lines[lineIndex].episodes : [];
        const episodeRaw = Number(snapshot.episodeIndex);
        const episodeIndex = Number.isInteger(episodeRaw) && episodeRaw >= 0 && episodeRaw < episodes.length
          ? episodeRaw
          : -1;
        detailState.episodeIndex = episodeIndex;
        renderDetail();
        if (episodeIndex >= 0 && snapshot.view === 'playback') {
          const streamHint = clampedInt(snapshot.streamIndex, 0, MAX_HPP_RESTORE_DETAIL_DEPTH - 1, 0);
          const restoredPlayback = await resolveEpisode(episodeIndex, {
            forcePlay: true,
            streamIndexHint: streamHint,
          });
          if (!restoredPlayback || disposed || seq !== restoreSeq) return false;
        }
      }
      return true;
    } catch {
      return false;
    } finally {
      restoreDepth = Math.max(0, restoreDepth - 1);
    }
  }

  searchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void runStep(() => submitSearch());
  });
  searchBtn.addEventListener('click', () => {
    void runStep(() => submitSearch());
  });

  prevBtn.addEventListener('click', () => {
    if (!searchState || searchBusy || searchState.page <= 1) return;
    const page = searchState.page - 1;
    const cursor = searchState.cursorByPage?.get(page) || '';
    const keyword = searchState.keyword;
    void runStep(() => runSearch(keyword, page, cursor));
  });

  nextBtn.addEventListener('click', () => {
    if (!searchState || searchBusy || !searchState.hasMore) return;
    const keyword = searchState.keyword;
    const page = searchState.page + 1;
    const cursor = searchState.nextCursor || '';
    void runStep(() => runSearch(keyword, page, cursor));
  });

  refreshBtn.addEventListener('click', () => {
    if (catalogBusy) return;
    void loadCatalog();
  });

  retryBtn.addEventListener('click', () => {
    void runStep(() => retryPlayback());
  });

  details.addEventListener('toggle', () => {
    if (!details.open) clearSession();
  });

  renderPluginList();
  void loadCatalog();

  return () => {
    if (disposed) return;
    disposed = true;
    catalogSeq += 1;
    selectionSeq += 1;
    searchSeq += 1;
    detailSeq += 1;
    playSeq += 1;
    chooseSeq += 1;
    restoreSeq += 1;
    activePlaybackContext = null;
    notifySessionReset();
    if (sessionController) {
      try { sessionController.abort(); } catch { /* ignore */ }
      sessionController = null;
    }
    terminateClient();
    sessionCode = '';
    activeClient = null;
    if (typeof root.replaceChildren === 'function') root.replaceChildren();
  };
}
