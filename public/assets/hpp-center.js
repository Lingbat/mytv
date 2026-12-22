/*
 * MyTV HPP plugin center UI.
 *
 * Plugin source is treated as untrusted data: it is sent only to the isolated
 * HPP client (which owns the Worker boundary), never inserted into this DOM,
 * never evaluated here, and never used to build a script element.
 */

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
    ['成人标记', meta.mature === true ? '是（成人协议，禁止安装）' : meta.mature === false ? '否（普通）' : '未声明'],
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

  const alive = () => !disposed && root.isConnected !== false;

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
  const confirmedLabel = h('label', { class: 'hpp-confirm' },
    confirmInput,
    h('span', {}, '仅安装明确声明为普通、非成人协议插件'));
  const installHint = h('p', { class: 'field-hint', 'data-hpp-role': 'install-hint' },
    '请先预览并勾选确认；提交时只会发送插件代码、主机声明和确认标记。');
  const installForm = h('form', {
    class: 'hpp-install-form',
    'data-hpp-action': 'install-form',
    novalidate: true,
    autocomplete: 'off',
  },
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

  const listEl = h('div', { class: 'hpp-admin-list', 'data-hpp-role': 'admin-list', 'aria-live': 'polite' },
    h('p', { class: 'field-hint' }, '正在加载 HPP 插件…'));
  const refreshBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost btn-sm',
    'data-hpp-action': 'admin-refresh',
  }, '刷新列表');

  const container = h('div', { class: 'hpp-center hpp-admin' },
    h('div', { class: 'card-head hpp-card-head' },
      h('div', {},
        h('h3', { class: 'card-title' }, 'HPP 插件中心'),
        h('p', { class: 'section-sub' },
          '安装、启停和卸载单个 HPP 插件。管理端只做静态识别；插件代码仅在隔离运行器中执行，宿主不执行或回退执行。')),
      h('span', { class: 'badge badge-muted' }, '隔离运行时')),
    feedback,
    h('section', { class: 'hpp-subsection', 'aria-label': '预览并安装 HPP 插件' },
      h('h4', { class: 'hpp-subtitle' }, '预览并安装'),
      previewForm, previewError, installSection),
    h('section', { class: 'hpp-subsection', 'aria-label': '已安装 HPP 插件' },
      h('div', { class: 'hpp-list-head' },
        h('h4', { class: 'hpp-subtitle' }, '已安装插件'),
        refreshBtn),
      listError, listEl));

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
    if (previewState.meta.meta.mature === true) return '静态 meta 标记为成人协议，不能在此安装。';
    if (previewState.meta.meta.mature !== false) return '仅支持静态声明 mature: false 的普通插件。';
    if (!confirmInput.checked) return '必须勾选“仅安装明确声明为普通、非成人协议插件”。';
    return '';
  }

  function updateInstallControls() {
    const blocked = installBusy || Boolean(installBlockReason());
    installBtn.disabled = blocked;
    installBtn.textContent = installBusy ? '安装中…' : '安装插件';
    urlInput.disabled = installBusy;
    apiHostInput.disabled = installBusy;
    mediaHostInput.disabled = installBusy;
    confirmInput.disabled = installBusy;
    installHint.textContent = installBusy
      ? '正在安装并刷新插件列表…'
      : (installBlockReason() || '确认无误后安装；动作完成后会重新拉取列表。');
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
          '此插件明确标记为成人协议，管理端禁止在此安装。'));
      }
      if (Array.isArray(meta.linkDomains) && meta.linkDomains.length) {
        metaContent.append(h('p', { class: 'field-hint' },
          '静态声明域名：' + meta.linkDomains.join('、')));
      }
    } else {
      metaContent.append(h('p', { class: 'hpp-warning', role: 'note' },
        '未找到可静态识别的 meta 声明（仅扫描文本，未执行插件）。'));
    }
    setHidden(staticMeta, false);
    setHidden(installSection, false);
    setHidden(installForm, false);
    updateInstallControls();
  }

  function renderAdminList() {
    if (!plugins.length) {
      listEl.replaceChildren(h('p', { class: 'field-hint' },
        listBusy ? '正在加载 HPP 插件…' : '尚未安装 HPP 插件。'));
      refreshBtn.disabled = listBusy || actionBusy;
      refreshBtn.textContent = listBusy ? '刷新中…' : '刷新列表';
      return;
    }
    const rows = plugins.map((plugin) => {
      const name = textValue(plugin.name, 120) || '未命名 HPP 插件';
      const enabled = plugin.enabled === true;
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
      toggle.disabled = actionBusy || listBusy;
      remove.disabled = actionBusy || listBusy;
      toggle.addEventListener('click', () => {
        if (toggle.disabled || actionBusy || listBusy) return;
        void togglePlugin(plugin, toggle);
      });
      remove.addEventListener('click', () => {
        if (remove.disabled || actionBusy || listBusy) return;
        void removePlugin(plugin, remove);
      });

      const metaParts = [];
      if (plugin.pluginId) metaParts.push('插件 ID：' + textValue(plugin.pluginId, 120));
      if (plugin.version) metaParts.push('版本：' + textValue(plugin.version, 80));

      return h('article', {
        class: 'hpp-admin-item' + (enabled ? ' is-enabled' : ''),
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
      h('div', { class: 'hpp-admin-item-actions' }, toggle, remove));
    });
    listEl.replaceChildren(...rows);
    refreshBtn.disabled = listBusy || actionBusy;
    refreshBtn.textContent = listBusy ? '刷新中…' : '刷新列表';
  }

  async function loadPlugins() {
    if (listBusy) return false;
    const seq = ++listSeq;
    listBusy = true;
    setMessageNode(listError, '');
    renderAdminList();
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
      })).filter((plugin) => plugin.id);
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
        if (alive()) renderAdminList();
      }
    }
  }

  async function togglePlugin(plugin, trigger) {
    if (actionBusy || listBusy || !plugin || !plugin.id) return;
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
        body: { enabled },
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
    if (actionBusy || listBusy || !plugin || !plugin.id) return;
    const name = textValue(plugin.name, 120) || '该插件';
    const confirmFn = canConfirm();
    if (!confirmFn) {
      setMessageNode(listError, '当前环境无法弹出确认框，已取消卸载。');
      return;
    }
    if (!confirmFn('确认卸载 HPP 插件“' + name + '”吗？卸载后会移除配置并从插件中心消失。')) {
      return;
    }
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
      if ((urlInput.dataset?.expectedId && meta.meta?.id !== urlInput.dataset.expectedId) ||
          (urlInput.dataset?.expectedVersion && meta.meta?.version !== urlInput.dataset.expectedVersion)) {
        throw new Error('插件文件与订阅声明的 ID 或版本不一致，请先刷新订阅。');
      }
      previewState = { code, meta, tooLarge: false };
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
    const apiHost = validateHost(apiHostInput.value, 'API 主机');
    if (!apiHost.ok) {
      setMessageNode(installError, apiHost.message);
      return;
    }
    const mediaHost = validateHost(mediaHostInput.value, '媒体主机', { required: true });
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
    const installedLabel = (previewState.meta.meta && textValue(previewState.meta.meta.name, 120)) || 'HPP 插件';
    installBusy = true;
    setMessageNode(installError, '');
    updateInstallControls();
    try {
      await apiRequest('/api/admin/hpp', { method: 'POST', body });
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
        setFeedback(feedback, '已安装“' + installedLabel + '”，插件列表已刷新。', 'success');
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
    if (listBusy || actionBusy) return;
    void loadPlugins();
  });

  updatePreviewControls();
  updateInstallControls();
  void loadPlugins();

  return () => {
    if (disposed) return;
    disposed = true;
    previewSeq += 1;
    listSeq += 1;
    if (typeof root.replaceChildren === 'function') root.replaceChildren();
  };
}

/* ------------------------------- user catalog ------------------------------- */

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

function normalizePagedResult(raw, requestedPage) {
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
      return { id: '', name, note: '', raw: item };
    }
    const idValue = item.id ?? item.playId ?? item.vodId ?? item.videoId;
    const id = idValue === null || idValue === undefined ? '' : String(idValue).slice(0, 240);
    const name = textValue(item.name ?? item.title ?? item.videoName, 160) || '未命名结果';
    const tags = Array.isArray(item.tags)
      ? item.tags.filter((tag) => typeof tag === 'string' && tag.trim()).slice(0, 3).join(' · ')
      : '';
    const facts = [item.year, item.type, item.area, item.category, tags]
      .map((part) => textValue(part, 40)).filter(Boolean);
    const note = facts.length ? facts.join(' · ') : textValue(item.note ?? item.remarks ?? item.desc ?? '', 160);
    return { id, name, note, raw: item };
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
  const total = Number(meta.total);
  const pageSize = Number(meta.pageSize ?? meta.limit ?? meta.perPage);
  let hasMore = explicitMore === true || Boolean(nextCursor);
  if (explicitMore === null && !hasNextField && !nextCursor) {
    if (Number.isFinite(totalPages) && totalPages > 0) hasMore = page < totalPages;
    else if (Number.isFinite(total) && total >= 0) {
      const size = Number.isFinite(pageSize) && pageSize > 0 ? pageSize : items.length;
      hasMore = size > 0 && page * size < total;
    } else if (meta.nextPage !== undefined && meta.nextPage !== null && meta.nextPage !== false) {
      const next = Number(meta.nextPage);
      hasMore = Number.isFinite(next) ? next > page : true;
    }
  }
  return { items, page, hasMore, nextCursor };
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

function normalizeEpisode(entry, index) {
  if (typeof entry === 'string') {
    const value = textValue(entry, 160);
    return {
      name: value || '第 ' + (index + 1) + ' 集',
      id: value,
      flag: value,
      url: /^https?:\/\//i.test(entry.trim()) ? entry.trim() : '',
      raw: entry,
    };
  }
  if (!isObject(entry)) {
    return { name: '第 ' + (index + 1) + ' 集', id: '', flag: index, url: '', raw: entry };
  }
  const idValue = entry.id ?? entry.episodeId ?? entry.value ?? entry.flag;
  const id = idValue === null || idValue === undefined ? '' : String(idValue);
  const url = [entry.url, entry.playUrl, entry.src, entry.link]
    .find((value) => typeof value === 'string' && value.trim()) || '';
  return {
    name: textValue(entry.name ?? entry.title ?? entry.label ?? entry.episodeName, 160) || '第 ' + (index + 1) + ' 集',
    id,
    flag: entry.flag ?? entry.playFlag ?? entry.index ?? entry.value ?? id,
    url,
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

function normalizeDetail(raw, fallbackId) {
  if (typeof raw === 'string') {
    return {
      id: fallbackId,
      name: textValue(raw, 160) || '影片详情',
      description: '',
      lines: [],
      raw: { name: raw },
    };
  }
  if (!isObject(raw)) throw new Error('详情响应格式无效。');
  const payload = isObject(raw.data) && !raw.name && !raw.title && !raw.lines ? raw.data : raw;
  const idValue = payload.id ?? payload.playId ?? payload.vodId ?? fallbackId;
  const id = idValue === null || idValue === undefined ? '' : String(idValue);
  const name = textValue(payload.name ?? payload.title ?? payload.videoName, 180) || '影片详情';
  const description = textValue(payload.description ?? payload.desc ?? payload.intro ?? payload.content ?? '', 600);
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
      episodes: rawEpisodes.map(normalizeEpisode),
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
          url: streamUrl(stream),
          raw: stream,
        })),
      });
    }
  }

  return { id, name, description, lines, raw: payload };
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

  let disposed = false;
  let catalogSeq = 0;
  let catalogBusy = false;
  let plugins = [];
  let selectedPlugin = null;
  let activeClient = null;
  let sessionCode = '';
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
  let sessionController = null;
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
  const resultList = h('div', { class: 'hpp-results', 'data-hpp-role': 'results', 'aria-live': 'polite' });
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
  const streamList = h('div', { class: 'hpp-stream-list', 'data-hpp-role': 'stream-list' });
  const safeDetails = h('div', { class: 'hpp-safe-details', 'data-hpp-role': 'safe-details', 'aria-live': 'polite' });
  setHidden(safeDetails, true);
  const playBox = h('section', { class: 'hpp-play', 'data-hpp-role': 'play' },
    playStatus, playError, streamList, safeDetails);
  setHidden(playBox, true);

  const workspace = h('section', { class: 'hpp-workspace', 'data-hpp-role': 'workspace' },
    h('div', { class: 'hpp-workspace-head' },
      h('div', {}, selectedTitle, selectedMetaLine, workspaceStatus),
      probeBox),
    workspaceError,
    searchForm, searchError, searchStatus, resultList, pager,
    detailStatus, detailError, detailBox,
    playBox);
  setHidden(workspace, true);

  const details = h('details', {
    class: 'hpp-catalog-shell',
    'data-testid': 'hpp-catalog',
    'data-hpp-role': 'catalog',
  },
  h('summary', { class: 'hpp-catalog-summary' },
    h('span', { class: 'hpp-catalog-title' }, 'HPP 插件中心'),
    h('span', { class: 'hpp-catalog-summary-hint' }, '浏览器隔离运行时 · 展开后手动选择插件')),
  h('div', { class: 'hpp-catalog-body' },
    h('p', { class: 'hpp-runtime-note' },
      '插件需在浏览器隔离 Worker 中运行；运行时不可用或插件失败时不会回退到宿主页面执行。只有点击明确按钮才会解析或提交播放。'),
    h('div', { class: 'hpp-catalog-toolbar' }, catalogStatus, refreshBtn),
    catalogError, pluginList, workspace));
  details.open = false;

  if(options.catalog){
    const bridge=options.catalog;
    let ready, generation=0;
    bridge.choose=id=>{
      generation++;
      clearSession();
      const plugin=plugins.find(p=>p.id===id);
      ready=plugin?selectPlugin(plugin):null;
    };
    bridge.search=async keyword=>{
      const ticket=generation;
      await ready;
      if(disposed || ticket!==generation || !bridge.active)return;
      searchInput.value=keyword;
      submitSearch();
    };
    searchForm.remove();
    probeBox.remove();
    selectedMetaLine.remove();
    root.replaceChildren(workspace);
  }else root.replaceChildren(details);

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
    if (!client) return;
    try {
      if (typeof client.dispose === 'function') client.dispose();
      else if (typeof client.terminate === 'function') client.terminate();
    } catch { /* cleanup must not block switching */ }
  }

  function terminateClient(client = activeClient) {
    if (!client) return;
    if (client === activeClient) activeClient = null;
    terminateAny(client);
  }

  function clearSession() {
    selectionSeq += 1;
    searchSeq += 1;
    detailSeq += 1;
    playSeq += 1;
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
    searchState = null;
    detailState = null;
    streams = [];
    playContext = null;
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
        void selectPlugin(plugin);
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

  function renderSavedMeta(meta, label = '插件元信息') {
    if (!isObject(meta)) return null;
    const source = isObject(meta.meta) ? meta.meta : meta;
    const rows = [];
    for (const [key, title] of [
      ['name', '名称'], ['id', 'ID'], ['version', '版本'], ['protocol', '协议'],
      ['kind', '类型'], ['author', '作者'], ['description', '说明'],
    ]) {
      const value = source[key];
      if (value !== undefined && value !== null && value !== '') {
        rows.push([title, textValue(value, key === 'description' ? 320 : 160)]);
      }
    }
    if (typeof source.mature === 'boolean') rows.push(['成人标记', source.mature ? '是' : '否']);
    if (!rows.length) return null;
    const list = h('dl', { class: 'hpp-meta-grid' });
    for (const [title, value] of rows) {
      list.append(h('div', { class: 'hpp-meta-row' }, h('dt', {}, title), h('dd', {}, value)));
    }
    return h('div', { class: 'hpp-probe-content' }, h('h5', {}, label), list);
  }

  function resetWorkspace(plugin) {
    notifySessionReset();
    searchSeq += 1;
    detailSeq += 1;
    playSeq += 1;
    searchBusy = false;
    detailBusy = false;
    playBusy = false;
    onPlayBusy = false;
    chooseSeq += 1;
    searchState = null;
    detailState = null;
    streams = [];
    playContext = null;
    selectedPlugin = plugin;
    selectedTitle.textContent = plugin.name;
    selectedMetaLine.textContent = [plugin.version ? '版本 ' + plugin.version : '', plugin.pluginId ? '插件 ID ' + plugin.pluginId : '']
      .filter(Boolean).join(' · ');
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

  async function loadCatalog() {
    if (catalogBusy) return;
    const seq = ++catalogSeq;
    catalogBusy = true;
    setCatalogError('');
    renderPluginList();
    try {
      const data = await apiRequest('/api/hpp');
      if (!alive() || seq !== catalogSeq) return;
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
      options.catalog?.setPlugins(plugins);
      catalogStatus.textContent = plugins.length
        ? '已加载 ' + plugins.length + ' 个已启用插件。'
        : '当前没有已启用的 HPP 插件。';
      if (selectedPlugin) {
        const stillAvailable = plugins.find((plugin) => plugin.id === selectedPlugin.id);
        if (!stillAvailable) clearSession();
        else selectedPlugin = stillAvailable;
      }
      renderPluginList();
    } catch (error) {
      if (alive() && seq === catalogSeq) {
        setCatalogError(errorMessage(error, '无法加载 HPP 插件列表，现有列表已保留。'));
        options.catalog?.setPlugins(plugins, loadCatalog);
        catalogStatus.textContent = plugins.length ? '刷新失败，仍显示上次取得的列表。' : '无法加载插件列表。';
        renderPluginList();
      }
    } finally {
      if (seq === catalogSeq) {
        catalogBusy = false;
        if (alive()) renderPluginList();
      }
    }
  }

  async function selectPlugin(plugin) {
    if (!alive() || !plugin || !plugin.id) return;
    if (selectionBusy && selectedPlugin && selectedPlugin.id === plugin.id) return;
    const seq = ++selectionSeq;
    if (sessionController) {
      try { sessionController.abort(); } catch { /* ignore */ }
    }
    const controller = new AbortController();
    sessionController = controller;
    searchSeq += 1;
    detailSeq += 1;
    playSeq += 1;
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
      if (!currentSelection(seq)) return;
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
      });
      if (!currentSelection(seq)) {
        terminateAny(created);
        return;
      }
      client = created;
      if (!client || typeof client !== 'object') throw new Error('HPP 隔离客户端创建失败。');
      activeClient = client;
      sessionCode = code;

      if (typeof client.probe === 'function') {
        try {
          const probe = await client.probe(code, { signal: controller.signal });
          if (!currentSelection(seq)) return;
          const content = renderSavedMeta(probe, '插件元信息');
          probeBox.replaceChildren();
          if (content) probeBox.append(content);
          probeBox.hidden = !content;
        } catch (error) {
          if (currentSelection(seq)) {
            setWorkspaceError('插件元信息读取失败：' + errorMessage(error, 'probe 失败') + '；仍可尝试搜索。');
          }
        }
      }
      if (!currentSelection(seq)) return;
      searchForm.hidden = false;
      searchInput.disabled = false;
      searchBtn.disabled = false;
      setWorkspaceStatus('隔离客户端已就绪。请输入关键词并点击“搜索”。');
    } catch (error) {
      if (currentSelection(seq)) {
        if (client && activeClient === client) terminateClient(client);
        sessionCode = '';
        client = null;
        setWorkspaceError(errorMessage(error, '无法加载或初始化 HPP 插件；不会回退到宿主执行。'));
        setWorkspaceStatus('插件当前不可用。');
        searchForm.hidden = true;
        searchInput.disabled = true;
        searchBtn.disabled = true;
      }
    } finally {
      if (client && activeClient !== client) terminateAny(client);
      if (seq === selectionSeq) {
        selectionBusy = false;
        if (alive()) renderPluginList();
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

  function renderSearchState() {
    if (!searchState) {
      resultList.replaceChildren();
      setHidden(pager, true);
      updateSearchControls();
      return;
    }
    if (!searchState.items.length) {
      resultList.replaceChildren(h('p', { class: 'field-hint' }, '未找到匹配结果。'));
    } else {
      const rows = searchState.items.map((item) => {
        const detailBtn = h('button', {
          type: 'button',
          class: 'btn btn-soft btn-xs',
          'data-hpp-action': 'detail',
          'aria-label': '查看详情：' + item.name,
        }, '查看详情');
        detailBtn.disabled = !item.id || detailBusy || searchBusy;
        detailBtn.addEventListener('click', () => { void openDetail(item); });
        return h('article', { class: 'hpp-result-item' },
          h('div', { class: 'hpp-result-text' },
            h('strong', {}, item.name),
            item.note ? h('span', { class: 'field-hint' }, item.note) : null),
          detailBtn);
      });
      resultList.replaceChildren(...rows);
    }
    pageStatus.textContent = '第 ' + searchState.page + ' 页';
    setHidden(pager, false);
    updateSearchControls();
  }

  async function runSearch(keyword, page, cursor = '') {
    if (!activeClient || selectionBusy || searchBusy) return;
    if(options.catalog)notifySessionReset();
    const seq = ++searchSeq;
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
    setHidden(detailBox, true);
    setHidden(playBox, true);
    setHidden(safeDetails, true);
    setDetailStatus('');
    setMessageNode(detailError, '');
    setMessageNode(playError, '');
    streamList.replaceChildren();
    safeDetails.replaceChildren();
    detailBox.replaceChildren();
    setMessageNode(searchError, '');
    setSearchStatus('正在搜索第 ' + page + ' 页…');
    updateSearchControls();
    try {
      if (typeof activeClient.search !== 'function') throw new Error('HPP 隔离运行时未提供搜索接口。');
      const params = { query: keyword, limit: 20 };
      if (cursor) params.cursor = cursor;
      const raw = await activeClient.search(sessionCode, params, { signal: currentSignal() });
      if (!alive() || seq !== searchSeq || !activeClient) return;
      const normalized = normalizePagedResult(raw, page);
      const cursorByPage = searchState && searchState.keyword === keyword && searchState.cursorByPage
        ? new Map(searchState.cursorByPage)
        : new Map([[1, '']]);
      cursorByPage.set(page, cursor || '');
      if (normalized.nextCursor) cursorByPage.set(normalized.page + 1, normalized.nextCursor);
      searchState = {
        keyword,
        page: normalized.page,
        items: normalized.items,
        hasMore: normalized.hasMore,
        nextCursor: normalized.nextCursor,
        cursorByPage,
      };
      setSearchStatus('找到 ' + normalized.items.length + ' 条结果' + (normalized.hasMore ? '，还有下一页。' : '。'));
      renderSearchState();
    } catch (error) {
      if (alive() && seq === searchSeq) {
        setMessageNode(searchError, errorMessage(error, '搜索失败，当前结果已保留。'));
        setSearchStatus(searchState ? '搜索失败，仍显示上次结果。' : '搜索失败。');
      }
    } finally {
      if (seq === searchSeq) {
        searchBusy = false;
        if (alive()) renderSearchState();
      }
    }
  }

  async function openDetail(item) {
    if (!activeClient || selectionBusy || searchBusy || detailBusy || !item || !item.id) return;
    const seq = ++detailSeq;
    playSeq += 1;
    chooseSeq += 1;
    playBusy = false;
    onPlayBusy = false;
    detailBusy = true;
    detailState = null;
    detailBox.replaceChildren();
    setHidden(detailBox, true);
    setMessageNode(detailError, '');
    setDetailStatus('正在读取“' + item.name + '”的详情…');
    setHidden(playBox, true);
    streamList.replaceChildren();
    streams = [];
    playContext = null;
    setMessageNode(playError, '');
    setPlayStatus('');
    renderSearchState();
    try {
      if (typeof activeClient.getDetail !== 'function') throw new Error('HPP 隔离运行时未提供详情接口。');
      const raw = await activeClient.getDetail(sessionCode, { id: item.id }, { signal: currentSignal() });
      if (!alive() || seq !== detailSeq || !activeClient) return;
      const normalized = normalizeDetail(raw, item.id);
      detailState = normalized;
      detailState.sourceItem = item;
      detailState.lineIndex = 0;
      detailState.episodeIndex = -1;
      renderDetail();
    } catch (error) {
      if (alive() && seq === detailSeq) {
        setMessageNode(detailError, errorMessage(error, '读取详情失败，当前搜索结果已保留。'));
        setDetailStatus('详情加载失败。');
      }
    } finally {
      if (seq === detailSeq) {
        detailBusy = false;
        if (alive()) { renderSearchState(); if (detailState) renderDetail(); }
      }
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
      button.disabled = detailBusy || playBusy;
      button.addEventListener('click', () => { void resolveEpisode(episodeIndex); });
      episodeList.append(button);
    });
  }

  function renderDetail() {
    if (!detailState) return;
    const heading = h('div', { class: 'hpp-detail-head' },
      h('h4', {}, detailState.name),
      detailState.description ? h('p', { class: 'field-hint hpp-detail-desc' }, detailState.description) : null);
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
        button.disabled = detailBusy || playBusy;
        button.addEventListener('click', () => {
          if (!detailState || playBusy) return;
          detailState.lineIndex = lineIndex;
          detailState.episodeIndex = -1;
          playSeq += 1;
          streams = [];
          playContext = null;
          setHidden(playBox, true);
          streamList.replaceChildren();
          safeDetails.replaceChildren();
          safeDetails.hidden = true;
          setMessageNode(playError, '');
          setPlayStatus('');
          renderDetail();
        });
        lineList.append(button);
      });
    }
    renderEpisodes();
    detailBox.replaceChildren(heading, lineSection, episodeSection);
    setHidden(detailBox, false);
    setDetailStatus('详情已加载。请明确选择线路与分集；不会自动播放。');
  }

  function renderStreams(errorText = '') {
    setMessageNode(playError, errorText);
    streamList.replaceChildren();
    if (!streams.length) {
      setHidden(playBox, false);
      playBox.hidden = false;
      return;
    }
    setHidden(playBox, false);
    playBox.hidden = false;
    streams.forEach((stream, index) => {
      const label = streamLabel(stream, index);
      const button = h('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        'data-hpp-action': 'stream',
        'data-hpp-index': String(index),
      }, '选择媒体流 · ' + label);
      button.disabled = onPlayBusy;
      button.addEventListener('click', () => { void chooseStream(stream, index); });
      streamList.append(button);
    });
  }

  function showSafeDetails(stream, index, stateText) {
    safeDetails.replaceChildren();
    const formatValue = supportedHppStreamFormat(stream);
    const heightValue = isObject(stream) && stream.height !== undefined && stream.height !== null
      ? String(stream.height) + 'p'
      : '';
    const rows = [
      ['媒体流', streamLabel(stream, index)],
      ['格式', formatValue ? formatValue.toUpperCase() : ''],
      ['清晰度', heightValue],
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
      h('h5', { class: 'hpp-subtitle' }, '媒体流详情（安全展示）'),
      list,
      h('p', { class: 'field-hint' }, '页面不会展示上游地址；只有明确选择媒体流后才由同源受控代理播放。'));
    safeDetails.hidden = false;
  }

  async function resolveEpisode(episodeIndex) {
    if (!activeClient || !detailState || selectionBusy || searchBusy || detailBusy || playBusy) return;
    const lineIndex = detailState.lineIndex;
    const line = detailState.lines[lineIndex];
    const episode = line && line.episodes[episodeIndex];
    if (!line || !episode) return;
    const seq = ++playSeq;
    chooseSeq += 1;
    onPlayBusy = false;
    playBusy = true;
    detailState.episodeIndex = episodeIndex;
    streams = [];
    playContext = null;
    setMessageNode(playError, '');
    setPlayStatus('正在解析所选分集的媒体流…');
    setHidden(playBox, false);
    playBox.hidden = false;
    streamList.replaceChildren();
    safeDetails.replaceChildren();
    safeDetails.hidden = true;
    renderDetail();
    try {
      if (typeof activeClient.resolvePlayback !== 'function') {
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
      notifySessionReset();
      const raw = await activeClient.resolvePlayback(
        sessionCode,
        playback,
        { signal: currentSignal() },
      );
      if (!alive() || seq !== playSeq || !activeClient) return;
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
        detail: detailState.raw,
      };
      setPlayStatus('已解析 ' + streams.length + ' 个媒体流。请点击明确的媒体流按钮；不会自动播放。');
      renderStreams();
    } catch (error) {
      if (alive() && seq === playSeq) {
        streams = [];
        setPlayStatus('播放地址解析失败。');
        renderStreams(errorMessage(error, '解析播放地址失败，已保留线路与分集。'));
      }
    } finally {
      if (seq === playSeq) {
        playBusy = false;
        if (alive() && detailState) renderDetail();
      }
    }
  }

  async function chooseStream(stream, index) {
    if (onPlayBusy || playBusy || searchBusy || detailBusy || !streams[index]) return;
    const selected = streams[index];
    const seq = ++chooseSeq;
    const selection = selectionSeq;
    const context = {
      plugin: selectedPlugin ? Object.assign({}, selectedPlugin) : null,
      detail: detailState ? detailState.raw : null,
      detailId: detailState ? detailState.id : '',
      title: detailState ? detailState.name : '',
      line: playContext ? playContext.lineRaw : null,
      lineName: playContext ? playContext.line : '',
      lineIndex: playContext ? playContext.lineIndex : -1,
      episode: playContext ? playContext.episodeId : '',
      episodeName: playContext ? playContext.episode : '',
      episodeIndex: playContext ? playContext.episodeIndex : -1,
      flag: playContext ? playContext.flag : null,
    };
    setMessageNode(playError, '');
    const stillCurrent = () => alive() && seq === chooseSeq && selection === selectionSeq;
    if (typeof onPlay !== 'function') {
      if (!stillCurrent()) return;
      showSafeDetails(selected, index, '未接入播放回调；仅展示安全详情');
      setPlayStatus('已选择媒体流。当前页面未提供 onPlay 回调，不会自动播放。');
      return;
    }
    onPlayBusy = true;
    showSafeDetails(selected, index, '正在提交给播放器…');
    setPlayStatus('正在提交所选的媒体流…');
    renderStreams();
    try {
      await onPlay(selected, context);
      if (stillCurrent()) {
        showSafeDetails(selected, index, '已提交给播放器');
        setPlayStatus('已把所选媒体流提交给播放器。');
      }
    } catch (error) {
      if (stillCurrent()) {
        showSafeDetails(selected, index, '播放处理失败，未自动重试');
        setMessageNode(playError, errorMessage(error, '播放处理失败，请重新选择媒体流。'));
        setPlayStatus('播放处理失败。');
      }
    } finally {
      if (seq === chooseSeq) {
        onPlayBusy = false;
        if (alive() && selection === selectionSeq) renderStreams();
      }
    }
  }

  function submitSearch() {
    if (!activeClient || selectionBusy || searchBusy) return;
    const keyword = searchInput.value.trim();
    if (!keyword) {
      setMessageNode(searchError, '请输入搜索关键词。');
      return;
    }
    void runSearch(keyword, 1);
  }

  searchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    submitSearch();
  });
  searchBtn.addEventListener('click', submitSearch);

  prevBtn.addEventListener('click', () => {
    if (!searchState || searchBusy || searchState.page <= 1) return;
    const page = searchState.page - 1;
    const cursor = searchState.cursorByPage?.get(page) || '';
    void runSearch(searchState.keyword, page, cursor);
  });

  nextBtn.addEventListener('click', () => {
    if (!searchState || searchBusy || !searchState.hasMore) return;
    void runSearch(searchState.keyword, searchState.page + 1, searchState.nextCursor || '');
  });

  refreshBtn.addEventListener('click', () => {
    if (catalogBusy) return;
    void loadCatalog();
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
