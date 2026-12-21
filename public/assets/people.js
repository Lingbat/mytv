/**
 * MyTV 2.4 — 演员检索（原生 ES module，无外部依赖）。
 *
 * 这个模块只负责「演员」这条线：按姓名检索演员、查看简介/生日/地区与参演
 * 作品，并把作品点击接到点播页已有的片名搜索。它不请求播放地址，也不声称
 * 站内有某个片源；作品按钮只是把片名交给 vod.js 的 go('搜索')。
 *
 * 安全约定：
 *  - 不拼接 HTML、不使用 innerHTML；所有服务端文本都经 textContent 渲染。
 *  - TMDB 图片只接受与 Worker 图片代理同口径的官方路径，并改写为同源
 *    /api/vod/image?size=...&file=...；其它 URL 一律丢弃。
 *  - 非关键请求统一 redirectOn401:false，失败只影响演员面板，不影响点播。
 *
 * 页面接线（见阶段一总结的 vod.js 片段）：
 *   const people = createPeopleView({root, api, getSearchInput:()=>search,
 *                                    goSearch:()=>go('搜索')});
 *   // paintTmdb 末尾（tmdb.hidden=false 之后）：people.enhanceCast(tmdb);
 *   // mountVod 的清理函数内：people.destroy();
 */

export const ACTOR_QUERY_MAX = 50;
export const PEOPLE_ENDPOINT = '/api/vod/people';

const PEOPLE_SEARCH_MAX = 6;
const KNOWN_FOR_MAX = 6;
const CREDITS_MAX = 40;
const PERSON_ID_MAX = 9_999_999_999;
const PANEL_ID = 'vod-people-view';
const TITLE_ID = 'vod-people-title';
const INPUT_ID = 'vod-people-q';

/**
 * 与 vod.js 的 tmdbArtworkUrl() 完全相同的严格路径检查（有意重复一份，
 * 避免 people.js <-> vod.js 循环 import；也不要改变这个口径）。
 */
export const TMDB_ARTWORK_PATTERN = String.raw`^https:\/\/image\.tmdb\.org\/t\/p\/(w185|w300|w500|w780|w1280)\/([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:jpe?g|png|webp))$`;
const ARTWORK_PATTERN = new RegExp(TMDB_ARTWORK_PATTERN, 'i');

const DEPARTMENT_LABELS = {
  acting: '演员',
  directing: '导演',
  production: '制片',
  writing: '编剧',
  camera: '摄影',
  editing: '剪辑',
  sound: '声音',
  art: '美术',
  crew: '幕后',
  'costume & make-up': '服装化妆',
  'visual effects': '视觉效果',
  lighting: '灯光',
};

const isText = value => typeof value === 'string';

/** 清理单行服务端文本：去控制字符、压空白、Trim、限长（不会解释为 HTML）。 */
function plain(value, max = 200) {
  if (!isText(value)) return '';
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function positiveId(value) {
  if (typeof value !== 'number' && !isText(value)) return 0;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= PERSON_ID_MAX ? n : 0;
}

function popularityOf(value) {
  if (typeof value !== 'number' && !isText(value)) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Math.min(n, 1e9) * 1000) / 1000;
}

function ratingOf(value) {
  if (typeof value !== 'number' && !isText(value)) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 10) return null;
  return Math.round(n * 10) / 10;
}

function countOf(value) {
  if (typeof value !== 'number' && !isText(value)) return 0;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function yearOf(value) {
  const text = isText(value) ? value.trim() : '';
  const match = /^(\d{4})/.exec(text);
  return match ? match[1] : '';
}

/**
 * 把 TMDB 的绝对图片 URL 改写为同源 /api/vod/image 代理地址。
 * 不接受 http、其它域名、目录穿越、未知尺寸或其它扩展名；失败返回 ''。
 */
export function tmdbArtworkUrl(value) {
  if (!isText(value)) return '';
  const match = ARTWORK_PATTERN.exec(value);
  if (!match) return '';
  return '/api/vod/image?' + new URLSearchParams({ size: match[1].toLowerCase(), file: match[2] }).toString();
}

/** 与 Worker 的演员姓名参数清洗/上限保持一致（只清理、不静默截断）。 */
export function cleanActorQuery(value) {
  if (!isText(value)) return '';
  return value.replace(/[\p{Cc}\p{Cf}]+/gu, '').replace(/\s+/g, ' ').trim();
}

/** @returns {{ok: boolean, value: string, message: string}} */
export function validateActorQuery(value) {
  const query = cleanActorQuery(value);
  if (!query) return { ok: false, value: '', message: '请输入演员姓名。' };
  if (query.length > ACTOR_QUERY_MAX) {
    return { ok: false, value: query, message: '演员姓名最多 ' + ACTOR_QUERY_MAX + ' 个字符，请缩短后重试。' };
  }
  return { ok: true, value: query, message: '' };
}

export function peopleSearchPath(query) {
  return PEOPLE_ENDPOINT + '?q=' + encodeURIComponent(cleanActorQuery(query));
}

export function personDetailPath(id) {
  const n = positiveId(id);
  return n ? PEOPLE_ENDPOINT + '?id=' + n : '';
}

/** 把搜索接口返回的不可信对象收窄成只含安全字段的候选列表。 */
export function normalizePeopleSearch(payload) {
  const enabled = !!payload && payload.enabled === true;
  const people = [];
  if (!enabled || !Array.isArray(payload.people)) {
    return { enabled, matched: false, people: [] };
  }
  const seen = new Set();
  for (const raw of payload.people) {
    if (people.length >= PEOPLE_SEARCH_MAX) break;
    if (!raw || typeof raw !== 'object') continue;
    const tmdbId = positiveId(raw.tmdbId);
    if (!tmdbId || seen.has(tmdbId)) continue;
    const name = plain(raw.name, 80) || plain(raw.originalName, 80);
    if (!name) continue;
    const originalName = plain(raw.originalName, 80) || name;
    const knownFor = [];
    if (Array.isArray(raw.knownFor)) {
      for (const item of raw.knownFor) {
        if (knownFor.length >= KNOWN_FOR_MAX) break;
        if (!item || typeof item !== 'object') continue;
        const title = plain(item.title, 160);
        if (!title) continue;
        const mediaType = item.mediaType === 'movie' || item.mediaType === 'tv' ? item.mediaType : '';
        knownFor.push({ title, year: yearOf(item.year), mediaType });
      }
    }
    seen.add(tmdbId);
    people.push({
      tmdbId,
      name,
      originalName,
      profile: tmdbArtworkUrl(raw.profile),
      knownForDepartment: plain(raw.knownForDepartment, 40),
      popularity: popularityOf(raw.popularity),
      knownFor,
    });
  }
  return { enabled: true, matched: people.length > 0, people };
}

function normalizeCredit(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tmdbId = positiveId(raw.tmdbId);
  if (!tmdbId) return null;
  const mediaType = raw.mediaType === 'movie' || raw.mediaType === 'tv' ? raw.mediaType : '';
  if (!mediaType) return null;
  const title = plain(raw.title, 200) || plain(raw.originalTitle, 200);
  if (!title) return null;
  const year = yearOf(raw.year);
  if (!year) return null;
  const releaseDate = isText(raw.releaseDate) && /^\d{4}-\d{2}-\d{2}$/.test(raw.releaseDate.trim())
    ? raw.releaseDate.trim() : '';
  const creditId = isText(raw.creditId) && /^[A-Za-z0-9_-]{1,80}$/.test(raw.creditId) ? raw.creditId : '';
  return {
    tmdbId,
    mediaType,
    title,
    originalTitle: plain(raw.originalTitle, 200) || title,
    year,
    releaseDate,
    poster: tmdbArtworkUrl(raw.poster),
    rating: ratingOf(raw.rating),
    voteCount: countOf(raw.voteCount),
    character: plain(raw.character, 120),
    popularity: popularityOf(raw.popularity),
    creditId,
  };
}

/** 把演员详情接口返回值收窄；enabled/matched 语义与后端一致。 */
export function normalizePersonDetail(payload) {
  const enabled = !!payload && payload.enabled === true;
  if (!enabled || payload.matched !== true || !payload.person || typeof payload.person !== 'object') {
    return { enabled, matched: false, person: null };
  }
  const raw = payload.person;
  const tmdbId = positiveId(raw.tmdbId);
  const name = plain(raw.name, 80) || plain(raw.originalName, 80);
  if (!tmdbId || !name) return { enabled: true, matched: false, person: null };
  const rawBirthday = isText(raw.birthday) ? raw.birthday.trim() : '';
  const credits = [];
  const seen = new Set();
  if (Array.isArray(raw.credits)) {
    for (const item of raw.credits) {
      if (credits.length >= CREDITS_MAX) break;
      const credit = normalizeCredit(item);
      if (!credit) continue;
      const key = credit.mediaType + ':' + credit.tmdbId;
      if (seen.has(key)) continue;
      seen.add(key);
      credits.push(credit);
    }
  }
  return {
    enabled: true,
    matched: true,
    person: {
      tmdbId,
      name,
      originalName: plain(raw.originalName, 80) || name,
      profile: tmdbArtworkUrl(raw.profile),
      biography: isText(raw.biography)
        ? raw.biography.replace(/\r\n?/g, '\n')
          .replace(/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
          .trim().slice(0, 2000)
        : '',
      birthday: /^\d{4}-\d{2}-\d{2}$/.test(rawBirthday) ? rawBirthday : '',
      placeOfBirth: plain(raw.placeOfBirth, 160),
      knownForDepartment: plain(raw.knownForDepartment, 40),
      credits,
    },
  };
}

/** TMDB 部门英文名 → 中文；未知部门保留清洗后的原文。 */
export function departmentLabel(value) {
  const text = plain(value, 40);
  if (!text) return '';
  return DEPARTMENT_LABELS[text.toLowerCase()] || text;
}

export function mediaTypeLabel(value) {
  if (value === 'movie') return '电影';
  if (value === 'tv') return '剧集';
  return '';
}

/** 作品卡片小字：「电影 · 1994 · 饰 安迪」。 */
export function creditSubtitle(credit) {
  if (!credit || typeof credit !== 'object') return '';
  const parts = [];
  const kind = mediaTypeLabel(credit.mediaType);
  if (kind) parts.push(kind);
  const year = yearOf(credit.year);
  if (year) parts.push(year);
  const character = plain(credit.character, 120);
  if (character) parts.push('饰 ' + character);
  return parts.join(' · ');
}

/** 候选卡片的代表作一行：「无间道（2002） · 无间道Ⅲ（2003）」。 */
export function knownForText(person) {
  const rows = person && Array.isArray(person.knownFor) ? person.knownFor : [];
  return rows.map(item => {
    if (!item || typeof item !== 'object') return '';
    const title = plain(item.title, 160);
    if (!title) return '';
    const year = yearOf(item.year);
    return year ? title + '（' + year + '）' : title;
  }).filter(Boolean).join(' · ');
}

/** 演员资料的事实小标签（只返回存在的项）。 */
export function personFacts(person) {
  const facts = [];
  if (!person || typeof person !== 'object') return facts;
  const birthday = isText(person.birthday) ? person.birthday.trim() : '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(birthday)) facts.push({ label: '生日', value: birthday });
  const place = plain(person.placeOfBirth, 160);
  if (place) facts.push({ label: '出生地', value: place });
  const department = departmentLabel(person.knownForDepartment);
  if (department) facts.push({ label: '领域', value: department });
  return facts;
}

/** 面向用户的错误文案；401 不跳转，只提示重新登录。 */
export function peopleErrorMessage(error) {
  if (error && Number(error.status) === 401) return '登录状态已失效，请重新登录后再试。';
  const message = plain(error && error.message, 200);
  return message || '请求失败，请检查网络后重试。';
}

/* ------------------------------- DOM 工具 ------------------------------- */

function appendChild(node, child) {
  if (child && typeof child === 'object' && typeof child.nodeType === 'number') node.append(child);
  else node.append(String(child));
}

/** 小型安全元素工厂：只写属性/文本，不解析 HTML。 */
function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else if (key === 'dataset') {
        for (const [dk, dv] of Object.entries(value)) {
          if (dv === null || dv === undefined) continue;
          node.dataset[dk] = String(dv);
          node.setAttribute('data-' + dk.replace(/[A-Z]/g, ch => '-' + ch.toLowerCase()), String(dv));
        }
      } else if (key === 'on') {
        for (const [eventName, handler] of Object.entries(value)) {
          node.addEventListener(eventName, handler);
        }
      } else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, String(value));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    appendChild(node, child);
  }
  return node;
}

function firstChar(value) {
  const chars = Array.from(plain(value, 80));
  return chars[0] || '?';
}

function picture(kind, url, fallback) {
  const frame = el('span', { class: kind, 'aria-hidden': 'true' }, el('span', {}, fallback));
  if (url) {
    const img = el('img', {
      src: url,
      alt: '',
      loading: 'lazy',
      decoding: 'async',
      referrerpolicy: 'no-referrer',
    });
    img.addEventListener('error', () => img.remove(), { once: true });
    frame.append(img);
  }
  return frame;
}

/**
 * 把 paintTmdb 生成的 .vtmdbcast 条目升级为真正的 <button>：
 * 保留原来的头像/姓名/角色节点，只是包进一个可聚焦、可回车/空格触发的按钮，
 * 并写入 data-people-actor。可重复调用（幂等）。
 * @returns {number} 本次升级的条目数
 */
export function enhanceTmdbCast(container) {
  if (!container) return 0;
  const lists = [];
  if (typeof container.matches === 'function' && container.matches('.vtmdbcast')) lists.push(container);
  else if (typeof container.querySelectorAll === 'function') {
    for (const list of container.querySelectorAll('.vtmdbcast')) lists.push(list);
  }
  let count = 0;
  for (const list of lists) {
    for (const item of Array.from(list.children || [])) {
      if (!item || typeof item.querySelector !== 'function') continue;
      if (item.querySelector('.vcastbutton')) continue;
      const label = item.querySelector('strong');
      const name = plain(label && label.textContent, 80);
      if (!name) continue;
      const button = el('button', {
        type: 'button',
        class: 'vcastbutton',
        dataset: { peopleActor: name },
        title: '查看 ' + name + ' 的资料与作品',
      });
      while (item.firstChild) button.append(item.firstChild);
      item.append(button);
      count += 1;
    }
  }
  return count;
}

/* ------------------------------- 点播页控制器 ------------------------------- */

/**
 * 在已挂载的点播页里创建演员检索视图。
 *
 * @param {object} options
 * @param {Element} options.root .cinema 根元素（已包含 .vhead/.vtabs/.vbody/.vrecent）
 * @param {(path: string, init?: object) => Promise<any>} options.api 现有 apiRequest
 * @param {() => HTMLInputElement|null} [options.getSearchInput] 返回点播原搜索框
 * @param {(title: string) => void} [options.goSearch] 使点播开始搜索（如 () => go('搜索')）
 * @param {() => void} [options.onOpen] 面板打开后的可选回调
 * @param {() => void} [options.onClose] 面板关闭后的可选回调
 */
export function createPeopleView(options = {}) {
  const { root, api } = options;
  if (!root || typeof root.querySelector !== 'function') {
    throw new TypeError('createPeopleView 需要一个点播页 root 元素');
  }
  if (typeof api !== 'function') throw new TypeError('createPeopleView 需要 api(path, options) 函数');
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc) throw new TypeError('createPeopleView 需要可用的 document');
  const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  const getSearchInput = typeof options.getSearchInput === 'function' ? options.getSearchInput : () => null;
  const goSearch = typeof options.goSearch === 'function' ? options.goSearch : null;
  const onOpen = typeof options.onOpen === 'function' ? options.onOpen : null;
  const onClose = typeof options.onClose === 'function' ? options.onClose : null;

  const head = root.querySelector('.vhead');
  const tabs = root.querySelector('.vtabs');
  const vodBody = root.querySelector('.vbody');
  const recent = root.querySelector('.vrecent');
  const vodSearchForm = root.querySelector('.vsearch');
  if (!head || !vodBody) {
    throw new Error('createPeopleView 需要在点播页 DOM（.vhead/.vbody）挂载后调用');
  }

  /* ---------- 入口按钮与面板 ---------- */
  const entry = el('button', {
    type: 'button',
    class: 'vpeople-entry',
    'aria-controls': PANEL_ID,
    'aria-expanded': 'false',
    title: '按演员姓名查找资料与作品',
    on: { click: () => { if (open) closePanel(); else openPanel(); } },
  }, '搜演员');
  if (vodSearchForm && typeof vodSearchForm.after === 'function') vodSearchForm.after(entry);
  else head.append(entry);
  head.classList.add('has-people');

  const input = el('input', {
    type: 'search',
    id: INPUT_ID,
    name: 'q',
    maxlength: String(ACTOR_QUERY_MAX),
    placeholder: '输入演员姓名，如：刘德华',
    'aria-label': '演员姓名',
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    enterkeyhint: 'search',
  });
  const submit = el('button', { type: 'submit' }, '搜索');
  const form = el('form', {
    class: 'vpeople-search',
    role: 'search',
    on: { submit: event => { event.preventDefault(); void runSearch(input.value); } },
  }, input, submit);

  const backButton = el('button', {
    type: 'button', class: 'vpeople-back', on: { click: () => goBack() },
  }, '‹ 返回点播');
  const heading = el('h2', { id: TITLE_ID }, '演员检索');
  const closeButton = el('button', {
    type: 'button', class: 'vpeople-close', on: { click: () => closePanel() },
  }, '关闭');
  const top = el('div', { class: 'vpeople-top' }, backButton, heading, closeButton);
  const status = el('p', { class: 'vpeople-status', role: 'status', 'aria-live': 'polite' });
  const results = el('div', { class: 'vpeople-results' });
  const panel = el('section', {
    class: 'vpeople', id: PANEL_ID, 'aria-labelledby': TITLE_ID, hidden: true,
  }, top, form, status, results);
  root.append(panel);

  /* ---------- 状态 ---------- */
  let open = false;
  let sequence = 0;
  let previousFocus = null;
  let previousScroll = 0;
  const savedHidden = new Map();
  const state = {
    mode: 'search',          // 'search' | 'detail'
    query: '',               // last submitted actor name
    people: [],              // candidates for that name
    person: null,            // selected person detail
    detailName: '',          // display heading while detail is loading
    pending: false,
    searched: false,         // a search response for query was received
    unavailable: false,      // search API answered enabled:false
    error: null,             // {title, message, retry?: () => unknown}
  };

  /* ---------- 打开/关闭与返回 ---------- */
  function hideVod(hide) {
    if (hide) {
      for (const node of [head, tabs, vodBody, recent]) {
        if (!node) continue;
        savedHidden.set(node, Boolean(node.hidden));
        node.hidden = true;
      }
    } else {
      for (const [node, wasHidden] of savedHidden) node.hidden = wasHidden;
      savedHidden.clear();
    }
  }

  function openPanel() {
    if (open) return;
    open = true;
    previousFocus = doc.activeElement || null;
    previousScroll = win && Number.isFinite(win.scrollY) ? win.scrollY : 0;
    hideVod(true);
    panel.hidden = false;
    entry.setAttribute('aria-expanded', 'true');
    doc.addEventListener('keydown', onKeydown, true);
    // 打开演员资料时暂停正在播放的视频，返回后由用户自行继续。
    const video = root.querySelector('video');
    if (video && !video.paused) { try { video.pause(); } catch {} }
    if (onOpen) { try { onOpen(); } catch {} }
    render();
    if (win && typeof win.scrollTo === 'function') win.scrollTo(0, 0);
    if (typeof input.focus === 'function') input.focus({ preventScroll: true });
  }

  function closePanel({ restoreFocus = true, restoreScroll = true } = {}) {
    if (!open) return;
    sequence += 1;
    open = false;
    state.pending = false;
    state.error = null;
    if (state.mode === 'detail') { state.mode = 'search'; state.person = null; state.detailName = ''; }
    panel.hidden = true;
    doc.removeEventListener('keydown', onKeydown, true);
    entry.setAttribute('aria-expanded', 'false');
    hideVod(false);
    if (onClose) { try { onClose(); } catch {} }
    if (win && restoreScroll && typeof win.scrollTo === 'function') win.scrollTo(0, previousScroll);
    if (restoreFocus) {
      const target = previousFocus && previousFocus.isConnected && previousFocus !== doc.body ? previousFocus : entry;
      if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
    }
  }

  function onKeydown(event) {
    if (!open || event.key !== 'Escape') return;
    event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    goBack();
  }

  function goBack() {
    if (!open) return;
    if (state.mode === 'detail') {
      sequence += 1;
      state.mode = 'search';
      state.person = null;
      state.detailName = '';
      state.pending = false;
      state.error = null;
      render();
      if (typeof input.focus === 'function') input.focus({ preventScroll: true });
      if (typeof panel.scrollIntoView === 'function') panel.scrollIntoView({ block: 'start' });
      return;
    }
    closePanel();
  }

  /* ---------- 请求 ---------- */
  async function runSearch(rawQuery, { force = true } = {}) {
    const checked = validateActorQuery(rawQuery);
    if (!checked.ok) {
      state.mode = 'search';
      state.query = checked.value;
      state.people = [];
      state.person = null;
      state.detailName = '';
      state.pending = false;
      state.searched = false;
      state.unavailable = false;
      state.error = { title: '请检查输入', message: checked.message, retry: null };
      sequence += 1;
      render();
      if (typeof input.focus === 'function') input.focus({ preventScroll: true });
      return false;
    }
    const query = checked.value;
    if (input.value !== query) input.value = query;
    if (!force && state.mode === 'search' && state.query === query && state.searched &&
        !state.pending && !state.error && !state.unavailable) {
      render();
      return true;
    }
    const token = ++sequence;
    state.mode = 'search';
    state.query = query;
    state.people = [];
    state.person = null;
    state.detailName = '';
    state.pending = true;
    state.searched = false;
    state.unavailable = false;
    state.error = null;
    render();
    try {
      const payload = await api(peopleSearchPath(query), { redirectOn401: false });
      if (token !== sequence || !open) return false;
      state.pending = false;
      const result = normalizePeopleSearch(payload);
      state.searched = true;
      if (!result.enabled) { state.unavailable = true; state.people = []; }
      else state.people = result.people;
      render();
      return true;
    } catch (error) {
      if (token !== sequence || !open) return false;
      state.pending = false;
      state.searched = false;
      state.error = { title: '演员搜索失败', message: peopleErrorMessage(error), retry: () => runSearch(query, { force: true }) };
      render();
      return false;
    }
  }

  async function openPerson(tmdbId, { name = '' } = {}) {
    const id = positiveId(tmdbId);
    if (!id) return false;
    const token = ++sequence;
    state.mode = 'detail';
    state.person = null;
    state.detailName = plain(name, 80);
    state.pending = true;
    state.error = null;
    render();
    try {
      const payload = await api(personDetailPath(id), { redirectOn401: false });
      if (token !== sequence || !open) return false;
      state.pending = false;
      const result = normalizePersonDetail(payload);
      if (!result.enabled) {
        state.error = {
          title: '演员资料暂不可用',
          message: '未配置 TMDB，暂时无法查看演员简介与作品。你仍可在点播中按片名搜索。',
          kind: 'disabled',
          retry: () => openPerson(id, { name: state.detailName }),
        };
      } else if (!result.matched || !result.person) {
        state.error = {
          title: '未找到演员资料',
          message: '没有找到这位演员的详细资料，可能已被 TMDB 移除。可以返回候选列表重试。',
          retry: () => openPerson(id, { name: state.detailName }),
        };
      } else {
        state.person = result.person;
      }
      render();
      if (state.person && typeof backButton.focus === 'function') backButton.focus({ preventScroll: true });
      return !!state.person;
    } catch (error) {
      if (token !== sequence || !open) return false;
      state.pending = false;
      state.error = {
        title: '演员资料加载失败',
        message: peopleErrorMessage(error),
        retry: () => openPerson(id, { name: state.detailName }),
      };
      render();
      return false;
    }
  }

  /** 把作品片名交给点播原有搜索；这里只做搜索，不涉及播放。 */
  function searchVod(title) {
    const keyword = plain(title, 200);
    if (!keyword) return;
    const target = getSearchInput();
    closePanel({ restoreFocus: false, restoreScroll: false });
    if (target) target.value = keyword;
    if (goSearch) goSearch(keyword);
    else if (target && typeof target.focus === 'function') target.focus();
  }

  /* ---------- 渲染（全部 textContent） ---------- */
  function actionButton(label, handler) {
    return el('button', {
      type: 'button', class: 'vpeople-action',
      on: { click: event => { if (event && typeof event.preventDefault === 'function') event.preventDefault(); handler(); } },
    }, label);
  }

  function renderError(error) {
    const box = el('div', { class: 'vpeople-empty vpeople-error', role: 'alert' },
      el('strong', {}, error.title || '加载失败'),
      el('p', {}, error.message || '请稍后重试。'));
    if (typeof error.retry === 'function') box.append(actionButton(error.kind === 'disabled' ? '重新检测' : '重试', error.retry));
    results.append(box);
  }

  function renderIdle() {
    results.append(el('div', { class: 'vpeople-empty' },
      el('strong', {}, '按姓名查找演员'),
      el('p', {}, '输入演员姓名，查看简介、生日与地区，并浏览参演作品。'),
      el('p', { class: 'vpeople-hint' }, '点击作品会在点播中搜索同名影片；这里只提供找片线索，实际可播放情况以搜索结果为准。')));
  }

  function renderUnavailable() {
    results.append(el('div', { class: 'vpeople-empty' },
      el('strong', {}, '演员资料暂不可用'),
      el('p', {}, '未配置 TMDB，暂时无法搜索演员或查看作品。你仍可在点播中按片名搜索。'),
      actionButton('重新检测', () => { void runSearch(state.query, { force: true }); })));
  }

  function renderNoResults() {
    results.append(el('div', { class: 'vpeople-empty' },
      el('strong', {}, '没有找到“' + state.query + '”'),
      el('p', {}, '请检查姓名是否完整，或换一种写法后重试。'),
      actionButton('重新搜索', () => { void runSearch(state.query, { force: true }); })));
  }

  function renderCandidates() {
    const list = el('ul', { class: 'vpeople-people' });
    for (const person of state.people) {
      const department = departmentLabel(person.knownForDepartment) || '演员';
      const alt = person.originalName && person.originalName !== person.name ? ' · ' + person.originalName : '';
      const known = knownForText(person);
      const card = el('button', {
        type: 'button', class: 'vpersoncard',
        on: { click: () => { void openPerson(person.tmdbId, { name: person.name }); } },
      },
      picture('vpersonface', person.profile, firstChar(person.name)),
      el('span', { class: 'vpersontext' },
        el('strong', {}, person.name),
        el('span', { class: 'vpersonmeta' }, department + alt),
        known ? el('span', { class: 'vpersonknown' }, '代表作：' + known) : null));
      card.title = '查看 ' + person.name + ' 的资料与作品';
      card.setAttribute('aria-label', '查看 ' + person.name + ' 的演员资料与作品');
      list.append(el('li', {}, card));
    }
    results.append(list);
    results.append(el('p', { class: 'vpeople-credit' },
      '演员资料来自 TMDB；本产品使用 TMDB API，但未获 TMDB 认可或认证。'));
  }

  function renderPerson(person) {
    const facts = personFacts(person);
    const hero = el('div', { class: 'vpersonhero' },
      picture('vpersonportrait', person.profile, firstChar(person.name)),
      el('div', { class: 'vpersonabout' },
        el('h2', { class: 'vpersonname', tabindex: '-1' }, person.name),
        person.originalName && person.originalName !== person.name
          ? el('p', { class: 'vpersonoriginal' }, person.originalName) : null,
        facts.length
          ? el('p', { class: 'vpersonfacts' }, facts.map(fact => el('span', {}, el('b', {}, fact.label), fact.value)))
          : null,
        el('p', { class: 'vpersonbio' + (person.biography ? '' : ' vpeople-muted') }, person.biography || '暂无简介。')));

    const works = el('section', { class: 'vpeople-works', 'aria-label': '参演作品' },
      el('div', { class: 'vpeople-workshead' },
        el('h3', {}, '参演作品'),
        el('span', { class: 'vpeople-count' }, '共 ' + person.credits.length + ' 部')));
    if (person.credits.length) {
      works.append(el('p', { class: 'vpeople-hint' },
        '点击任意作品，会在点播中搜索同名影片；实际可播放情况以站内搜索结果为准。'));
      const list = el('ul', { class: 'vcredits' });
      for (const credit of person.credits) {
        const meta = creditSubtitle(credit);
        const title = el('span', { class: 'vcredittext' },
          el('strong', {}, credit.title),
          credit.originalTitle && credit.originalTitle !== credit.title
            ? el('span', { class: 'vcreditoriginal' }, credit.originalTitle) : null,
          meta ? el('span', { class: 'vcreditmeta' }, meta) : null,
          credit.rating !== null ? el('span', { class: 'vcreditrating' }, '★ ' + credit.rating.toFixed(1)) : null);
        const card = el('button', {
          type: 'button', class: 'vcredit',
          title: '在点播中搜索《' + credit.title + '》',
          on: { click: () => searchVod(credit.title) },
        }, picture('vcreditposter', credit.poster, firstChar(credit.title)), title);
        card.setAttribute('aria-label', '在点播中搜索《' + credit.title + '》' + (meta ? '，' + meta : ''));
        list.append(el('li', {}, card));
      }
      works.append(list);
    } else {
      works.append(el('p', { class: 'vpeople-hint' }, '暂无可展示的参演作品。'));
    }
    works.append(el('p', { class: 'vpeople-credit' },
      '演员资料与作品来自 TMDB；本产品使用 TMDB API，但未获 TMDB 认可或认证。'));
    results.append(el('article', { class: 'vperson' }, hero, works));
  }

  function render() {
    const detail = state.mode === 'detail';
    backButton.textContent = detail ? '‹ 返回演员列表' : '‹ 返回点播';
    heading.textContent = detail ? (state.person ? state.person.name : (state.detailName || '演员资料')) : '演员检索';
    form.hidden = detail;
    submit.disabled = state.pending;
    results.setAttribute('aria-busy', state.pending ? 'true' : 'false');
    status.textContent = '';
    results.replaceChildren();

    if (detail) {
      if (state.pending) { status.textContent = '正在获取演员资料…'; return; }
      if (state.error) { renderError(state.error); return; }
      if (!state.person) { renderError({ title: '未找到演员资料', message: '没有可显示的演员资料。', retry: null }); return; }
      renderPerson(state.person);
      return;
    }
    if (state.pending) { status.textContent = '正在搜索演员“' + state.query + '”…'; return; }
    if (state.error) { renderError(state.error); return; }
    if (state.unavailable) { renderUnavailable(); return; }
    if (state.searched) {
      if (!state.people.length) { renderNoResults(); return; }
      status.textContent = '找到 ' + state.people.length + ' 位演员，选择一位查看资料与作品。';
      renderCandidates();
      return;
    }
    renderIdle();
  }

  /* ---------- 事件绑定 ---------- */
  function onRootClick(event) {
    const target = event.target && typeof event.target.closest === 'function'
      ? event.target.closest('[data-people-actor]') : null;
    if (!target || !root.contains(target)) return;
    const name = plain(target.getAttribute('data-people-actor'), 80);
    if (!name) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    void openActor(name);
  }

  function onRemote() {
    if (open) closePanel({ restoreFocus: false, restoreScroll: false });
  }

  root.addEventListener('click', onRootClick);
  if (win && typeof win.addEventListener === 'function') win.addEventListener('mytv:remote', onRemote);

  /* ---------- 公开方法 ---------- */
  function openActor(name) {
    if (!open) openPanel();
    input.value = cleanActorQuery(name);
    return runSearch(name, { force: false });
  }

  function enhanceCast(container) {
    return enhanceTmdbCast(container || panel);
  }

  function getState() {
    return {
      open,
      mode: state.mode,
      query: state.query,
      pending: state.pending,
      searched: state.searched,
      unavailable: state.unavailable,
      people: state.people.map(person => person.name),
      person: state.person ? {
        tmdbId: state.person.tmdbId,
        name: state.person.name,
        credits: state.person.credits.length,
      } : null,
      error: state.error ? { title: state.error.title, message: state.error.message } : null,
    };
  }

  function destroy() {
    if (open) closePanel({ restoreFocus: false, restoreScroll: false });
    sequence += 1;
    root.removeEventListener('click', onRootClick);
    if (win && typeof win.removeEventListener === 'function') win.removeEventListener('mytv:remote', onRemote);
    doc.removeEventListener('keydown', onKeydown, true);
    if (typeof entry.remove === 'function') entry.remove();
    if (typeof panel.remove === 'function') panel.remove();
    head.classList.remove('has-people');
  }

  return {
    open: openPanel,
    close: closePanel,
    openActor,
    search: openActor,
    openPerson,
    goBack,
    enhanceCast,
    getState,
    destroy,
    isOpen: () => open,
    elements: { panel, entry, input, submit, results, status, backButton },
  };
}

/** 别名，供接线时按偏好命名。 */
export { createPeopleView as mountPeople, createPeopleView as mountPeopleView };
