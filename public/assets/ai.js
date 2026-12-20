/* ==========================================================================
 * MyTV AI 助手前端 — 原生 ES module，无外部依赖、无内联脚本、无 HTML 注入
 *
 * - 登录后在顶栏注入“AI 助手”按钮；路由重绘顶栏时由 MutationObserver 补回，
 *   与 pwa.js 的“安装应用”按钮互不影响。
 * - 使用 app.js 传入的 apiRequest（自动带 CSRF）；密钥只存在服务端。
 * - 对话仅保存在本页内存，刷新/退出/清空即丢弃，不写 localStorage/sessionStorage。
 * - 只把最近 6 条历史发给服务端；欢迎语与所有消息都用 textContent 渲染。
 * ========================================================================== */

const ENTRY_ATTR = 'data-ai-entry';
const MAX_MESSAGE = 500;
const MAX_HISTORY = 6;
const MAX_HISTORY_ITEM_CHARS = 1000;
const MAX_HISTORY_TOTAL_CHARS = 3000;
const ROUTE_PATTERN = /^\/[A-Za-z0-9._~%/?=&+-]{0,159}$/;
const FILM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

const WELCOME_TEXT =
  '你好，我是 MyTV 站内 AI 助手。可以问我 MyTV 的功能怎么用、你在 MyTV 的观看记录与收藏，或让我帮你找站内影片。我只回答与 MyTV 有关的问题。';
const SUGGESTIONS = [
  '怎么用手机遥控电脑？',
  'PWA 怎么安装？',
  '我上次看到哪部片/哪一集了？',
  '根据我的收藏推荐影片',
];

let initialized = false;
let signedIn = false;
let apiCall = null;

let observer = null;
let entryQueued = false;
let ui = null;
let nextRequestId = 0;

const chat = {
  messages: [], // {role:'user'|'assistant', content:string}，仅内存
  pending: false,
  activeId: 0,
  error: null, // {message:string, payload:object|null}
  remaining: null,
};

/* ------------------------------- 小工具 ------------------------------- */

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, String(value));
    }
  }
  append(node, children);
  return node;
}

function append(parent, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    parent.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

function icon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const star = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  star.setAttribute('d', 'M12 3.2l1.9 5.3 5.4 1.9-5.4 1.9L12 17.6l-1.9-5.3-5.4-1.9 5.4-1.9L12 3.2Z');
  const small = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  small.setAttribute('d', 'M19 15.5l.8 2.2 2.2.8-2.2.8L19 21.5l-.8-2.2-2.2-.8 2.2-.8.8-2.2Z');
  svg.append(star, small);
  return svg;
}

function messageText(error) {
  const text = error && typeof error.message === 'string' ? error.message.trim() : '';
  return text || 'AI 助手暂时无法回答，请稍后重试。';
}

/* ------------------------------- 顶栏入口 ------------------------------- */

function isRouteSafe(pathname) {
  return typeof pathname === 'string' && ROUTE_PATTERN.test(pathname) && !pathname.includes('..');
}

function createEntryButton() {
  const button = el(
    'button',
    {
      type: 'button',
      class: 'btn btn-soft btn-sm ai-entry-btn',
      title: '打开 MyTV AI 助手',
      'aria-haspopup': 'dialog',
      'aria-controls': 'ai-dialog',
      [ENTRY_ATTR]: '',
    },
    icon(),
    el('span', { class: 'ai-entry-label', text: 'AI 助手' }),
  );
  button.addEventListener('click', openDialog);
  return button;
}

function ensureEntry() {
  if (!initialized || !signedIn || !apiCall) return;
  const right = document.querySelector('.topbar-right');
  if (!right) return;
  // 只保留当前顶栏里的入口；旧顶栏被替换后残留的节点会随旧顶栏一起移除。
  for (const node of document.querySelectorAll(`[${ENTRY_ATTR}]`)) {
    if (node.parentElement !== right) node.remove();
  }
  if (right.querySelector(`[${ENTRY_ATTR}]`)) return;
  const button = createEntryButton();
  const logout = right.querySelector('#logout-btn');
  right.insertBefore(button, logout || null);
}

function scheduleEnsureEntry() {
  if (entryQueued) return;
  entryQueued = true;
  Promise.resolve().then(() => {
    entryQueued = false;
    ensureEntry();
  });
}

function onDomChange() {
  if (!signedIn) return;
  const right = document.querySelector('.topbar-right');
  if (!right) return;
  if (right.querySelector(`[${ENTRY_ATTR}]`)) return;
  scheduleEnsureEntry();
}

function startObserver() {
  if (observer || typeof MutationObserver !== 'function' || !document.body) return;
  observer = new MutationObserver(onDomChange);
  observer.observe(document.body, { childList: true, subtree: true });
}

function stopObserver() {
  if (observer) {
    observer.disconnect();
    observer = null;
  }
  entryQueued = false;
}

function removeEntry() {
  document.querySelectorAll(`[${ENTRY_ATTR}]`).forEach((node) => node.remove());
}

/* ------------------------------- 聊天状态 ------------------------------- */

function resetConversation() {
  nextRequestId += 1;
  chat.activeId = 0;
  chat.pending = false;
  chat.error = null;
  chat.messages = [];
}

function clearConversation() {
  resetConversation();
  if (ui) {
    render();
    announce('对话已清空');
    ui.input.focus();
  }
}

function findFilmId() {
  const selectors = [
    ['video[data-vod-id]', 'data-vod-id'],
    ['[data-film-id]', 'data-film-id'],
    ['[data-vod-id]', 'data-vod-id'],
  ];
  for (const [selector, attribute] of selectors) {
    let node = null;
    try {
      node = document.querySelector(selector);
    } catch {
      node = null;
    }
    const value = node && typeof node.getAttribute === 'function' ? node.getAttribute(attribute) : null;
    if (typeof value === 'string' && FILM_ID_PATTERN.test(value)) return value;
  }
  return null;
}

function currentContext() {
  const context = {};
  try {
    if (isRouteSafe(window.location.pathname)) context.route = window.location.pathname;
  } catch {
    // 页面上下文只是提示，读取失败不影响聊天。
  }
  const filmId = findFilmId();
  if (filmId) context.filmId = filmId;
  return context;
}

/**
 * 取最近 6 条历史；每条最多 1000 字，总长不超过 3000 字（与服务端限制一致）。
 * 从最新一条向前收，收不下就停止（不发送半截的旧历史）。
 */
function buildHistory() {
  const rows = [];
  let total = 0;
  for (let i = chat.messages.length - 1; i >= 0 && rows.length < MAX_HISTORY; i -= 1) {
    const message = chat.messages[i];
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
    if (typeof message.content !== 'string') continue;
    let content = message.content;
    if (content.length > MAX_HISTORY_ITEM_CHARS) {
      content = content.slice(0, MAX_HISTORY_ITEM_CHARS);
    }
    content = content.trim();
    if (!content) continue;
    const chars = Array.from(content).length;
    if (total + chars > MAX_HISTORY_TOTAL_CHARS) break;
    rows.unshift({ role: message.role, content });
    total += chars;
  }
  return rows;
}

function submitInput() {
  if (!signedIn || !ui || chat.pending) return;
  const message = ui.input.value.trim();
  if (!message) return;
  if (Array.from(message).length > MAX_MESSAGE) return;
  const payload = {
    message,
    history: buildHistory(),
    context: currentContext(),
  };
  ui.input.value = '';
  autoGrowInput();
  void dispatch(payload, true);
}

async function dispatch(payload, appendUserMessage) {
  if (!signedIn || !apiCall || chat.pending) return;
  if (appendUserMessage) {
    chat.messages.push({ role: 'user', content: payload.message });
  }
  chat.error = null;
  const requestId = ++nextRequestId;
  chat.activeId = requestId;
  chat.pending = true;
  render();
  announce('正在生成回答');
  try {
    const data = await apiCall('/api/ai/chat', { method: 'POST', body: payload });
    if (requestId !== chat.activeId || !signedIn) return;
    if (!data || typeof data.reply !== 'string' || !data.reply.trim()) {
      throw new Error('AI 助手返回了无法识别的内容，请重试。');
    }
    chat.messages.push({ role: 'assistant', content: data.reply });
    chat.error = null;
    if (typeof data.remaining === 'number' && Number.isFinite(data.remaining)) {
      chat.remaining = Math.max(0, Math.floor(data.remaining));
    }
    announce('AI 助手已回复');
  } catch (error) {
    if (requestId !== chat.activeId || !signedIn) return;
    chat.error = { message: messageText(error), payload };
  } finally {
    if (requestId === chat.activeId) {
      chat.pending = false;
      chat.activeId = 0;
      render();
    }
  }
}

/* --------------------------------- UI --------------------------------- */

function ensureUi() {
  if (ui) return ui;
  const clearButton = el('button', {
    type: 'button',
    class: 'btn btn-ghost btn-xs ai-clear-btn',
    text: '清空',
    title: '清空当前对话',
    'aria-label': '清空对话',
  });
  const closeButton = el('button', {
    type: 'button',
    class: 'ai-close-btn',
    text: '×',
    title: '关闭（Esc）',
    'aria-label': '关闭 AI 助手',
  });
  const title = el('h2', { class: 'ai-title', id: 'ai-dialog-title', text: 'MyTV AI 助手' });
  const sub = el('p', { class: 'ai-sub', text: '仅回答 MyTV 相关问题' });
  const head = el(
    'header',
    { class: 'ai-head' },
    el('div', { class: 'ai-head-text' }, title, sub),
    el('div', { class: 'ai-head-actions' }, clearButton, closeButton),
  );

  const messages = el('div', {
    class: 'ai-messages',
    id: 'ai-messages',
    role: 'log',
    'aria-label': 'AI 助手对话',
    'aria-live': 'off',
  });
  const status = el('p', { class: 'ai-sr-only', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
  const errorBox = el('div', { class: 'ai-error', role: 'alert', hidden: true });

  const input = el('textarea', {
    class: 'ai-input',
    id: 'ai-input',
    rows: '1',
    maxlength: String(MAX_MESSAGE),
    placeholder: '问一个 MyTV 相关的问题…',
    'aria-label': '输入问题',
    enterkeyhint: 'send',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const sendButton = el('button', { type: 'submit', class: 'btn btn-primary ai-send-btn', text: '发送' });
  const counter = el('span', { class: 'ai-counter', text: '0/500', 'aria-hidden': 'true' });
  const quota = el('span', { class: 'ai-quota', hidden: true });
  const note = el('p', {
    class: 'ai-note',
    id: 'ai-dialog-note',
    text: '仅回答 MyTV 相关问题，不会操作账号或播放，也不联网检索。聊天仅保存在当前页面，刷新即清空。',
  });
  const form = el(
    'form',
    { class: 'ai-composer', id: 'ai-form', novalidate: true },
    el('div', { class: 'ai-input-row' }, input, sendButton),
    el('div', { class: 'ai-meta' }, note, el('span', { class: 'ai-meta-right' }, quota, counter)),
  );

  const shell = el('div', { class: 'ai-shell' }, head, messages, status, errorBox, form);
  const dialog = el(
    'dialog',
    {
      class: 'ai-dialog',
      id: 'ai-dialog',
      'aria-labelledby': 'ai-dialog-title',
      'aria-describedby': 'ai-dialog-note',
    },
    shell,
  );
  document.body.append(dialog);

  ui = {
    dialog,
    input,
    form,
    messages,
    status,
    errorBox,
    sendButton,
    clearButton,
    closeButton,
    counter,
    quota,
  };

  input.addEventListener('input', () => {
    autoGrowInput();
    updateComposer();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else submitInput();
    }
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submitInput();
  });
  clearButton.addEventListener('click', clearConversation);
  closeButton.addEventListener('click', closeDialog);
  // 点击遮罩关闭：内容由 .ai-shell 覆盖，只有点到 dialog 本身才视为遮罩。
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) closeDialog();
  });
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDialog();
    }
  });
  dialog.addEventListener('close', () => {
    document.body.classList.remove('ai-dialog-open');
  });
  return ui;
}

function autoGrowInput() {
  if (!ui) return;
  const input = ui.input;
  input.style.height = 'auto';
  const next = Math.min(Math.max(input.scrollHeight || 40, 40), 120);
  input.style.height = `${next}px`;
}

function updateComposer() {
  if (!ui) return;
  const value = ui.input.value;
  ui.counter.textContent = `${Array.from(value).length}/500`;
  ui.sendButton.disabled = chat.pending || value.trim().length === 0;
  ui.clearButton.disabled = chat.messages.length === 0 && !chat.error && !chat.pending;
  ui.form.setAttribute('aria-busy', chat.pending ? 'true' : 'false');
}

function bubble(role, content) {
  return el('div', {
    class: `ai-msg ai-msg-${role === 'user' ? 'user' : 'assistant'}`,
    'data-role': role === 'user' ? 'user' : 'assistant',
    text: content,
  });
}

function typingBubble() {
  const dots = el('span', { class: 'ai-typing', 'aria-label': 'AI 助手正在思考' });
  dots.append(el('i'), el('i'), el('i'));
  return dots;
}

function renderMessages() {
  const list = ui.messages;
  list.replaceChildren();
  if (chat.messages.length === 0) {
    const welcome = bubble('assistant', WELCOME_TEXT);
    welcome.classList.add('ai-welcome');
    list.append(welcome);
    const chips = el('div', { class: 'ai-chips', 'aria-label': '试试这些问题' });
    for (const suggestion of SUGGESTIONS) {
      const chip = el('button', { type: 'button', class: 'ai-chip', text: suggestion });
      chip.addEventListener('click', () => {
        if (chat.pending || !ui) return;
        ui.input.value = suggestion;
        autoGrowInput();
        submitInput();
      });
      chips.append(chip);
    }
    list.append(chips);
  } else {
    for (const message of chat.messages) {
      list.append(bubble(message.role, message.content));
    }
  }
  if (chat.pending) list.append(typingBubble());
  list.setAttribute('aria-busy', chat.pending ? 'true' : 'false');
  // 等浏览器完成布局后再滚到底部；同步赋值在弹窗尚未显示时无效。
  Promise.resolve().then(() => {
    if (ui && ui.messages === list) list.scrollTop = list.scrollHeight;
  });
}

function renderError() {
  const box = ui.errorBox;
  box.replaceChildren();
  if (!chat.error) {
    box.hidden = true;
    return;
  }
  const text = el('span', { class: 'ai-error-text', text: chat.error.message });
  box.append(text);
  if (chat.error.payload) {
    const retry = el('button', {
      type: 'button',
      class: 'btn btn-ghost btn-xs ai-retry-btn',
      text: '重试',
      'aria-label': '重试上一条问题',
    });
    retry.addEventListener('click', () => {
      if (chat.pending || !chat.error || !chat.error.payload) return;
      const payload = chat.error.payload;
      chat.error = null;
      void dispatch(payload, false);
    });
    box.append(retry);
  }
  box.hidden = false;
}

function render() {
  if (!ui) return;
  renderMessages();
  renderError();
  updateComposer();
  if (chat.remaining === null) {
    ui.quota.hidden = true;
    ui.quota.textContent = '';
  } else {
    ui.quota.hidden = false;
    ui.quota.textContent = `今日剩余 ${chat.remaining} 次`;
  }
}

function announce(message) {
  if (!ui || !ui.status) return;
  ui.status.textContent = message;
}

function openDialog() {
  if (!signedIn || !apiCall) return;
  const parts = ensureUi();
  render();
  if (!parts.dialog.open) {
    let shown = false;
    if (typeof parts.dialog.showModal === 'function') {
      try {
        parts.dialog.showModal();
        shown = parts.dialog.open;
      } catch {
        shown = false;
      }
    }
    if (!shown) parts.dialog.setAttribute('open', '');
    document.body.classList.add('ai-dialog-open');
  }
  parts.input.focus();
  parts.messages.scrollTop = parts.messages.scrollHeight;
  announce('AI 助手已打开');
}

function closeDialog() {
  const dialog = ui && ui.dialog;
  if (dialog && dialog.open) {
    try {
      dialog.close();
    } catch {
      dialog.removeAttribute('open');
    }
  }
  document.body.classList.remove('ai-dialog-open');
}

/* ------------------------------- 对外接口 ------------------------------- */

/**
 * app.js 启动时调用一次。options.request 为 app.js 的 apiRequest（自动带 CSRF）。
 * 可重复调用；初始化后由 syncAiAuth 控制是否显示入口与清理会话。
 */
export function initAi(options = {}) {
  if (initialized) return;
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (options && typeof options.request === 'function') apiCall = options.request;
  initialized = true;
  if (signedIn) {
    startObserver();
    ensureEntry();
  }
}

/**
 * 登录态变化时由 app.js 调用。false：移除入口、关闭弹窗、清空内存对话。
 * true：恢复观察顶栏并在当前顶栏注入入口。
 */
export function syncAiAuth(value) {
  const next = value === true;
  if (signedIn === next) {
    if (next && initialized) ensureEntry();
    return;
  }
  signedIn = next;
  if (!initialized) return;
  if (next) {
    startObserver();
    ensureEntry();
  } else {
    stopObserver();
    closeDialog();
    removeEntry();
    resetConversation();
    chat.remaining = null;
    render();
  }
}
