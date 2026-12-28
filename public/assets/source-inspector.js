import {
  PRIVACY_DEFAULT_IDLE_MINUTES,
  PRIVACY_IDLE_OPTIONS,
  broadcastPrivacyLock,
  clearPrivacyAccess,
  getPrivacySnapshot,
  isPrivacyStatusValid,
  setupPrivacyPin,
  subscribePrivacy,
  unlockPrivacyPin,
} from './vod.js';
import { createPinEntry } from './pin-entry.js';
import { mountSubscriptions } from './subscriptions.js';

// Only keep the current tab's short navigation history. No browser storage.
const LABELS = {
  cms: '点播候选', live: '直播列表', subscription: '子订阅',
  hpp: 'HPP 清单项', unsupported: '暂不支持',
};
const FORMATS = {
  multi: '多仓', tvbox: 'TVBox / 影视仓', cms: 'MacCMS',
  hpp: 'HGhub', m3u: 'M3U', txt: 'TXT',
};
const RATINGS = {
  general: '普通',
  mixed: '混合分级',
  adult: '成人',
  unknown: '未分级',
};

export function inspectionInput(value) {
  const text = value.trim();
  if (!text) throw new Error('请填写订阅地址或粘贴内容。');
  if (new TextEncoder().encode(text).length > 1024 * 1024) throw new Error('内容超过 1 MiB，请拆分后再分析。');
  if (/^https?:\/\//i.test(text) && !/[\r\n]/.test(text)) {
    if (!/^https:\/\//i.test(text)) throw new Error('远程订阅只接受 HTTPS 地址。');
    return { inputKind: 'url', remoteUrl: text };
  }
  return { inputKind: 'text', text };
}

function hostOf(value) {
  if (!value) return '';
  try {
    return new URL(value).hostname;
  } catch {
    return '';
  }
}

function ratingOf(value) {
  return Object.prototype.hasOwnProperty.call(RATINGS, value) ? value : 'unknown';
}

function ratingLabel(value) {
  return RATINGS[ratingOf(value)];
}

function capabilityOf(entry) {
  const value = entry && entry.capability;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.label !== 'string' || !value.label.trim() || typeof value.supported !== 'boolean') return null;
  const capability = {
    runtime: typeof value.runtime === 'string' ? value.runtime : 'unknown',
    label: value.label.trim().slice(0, 80),
    supported: value.supported,
    host: typeof value.host === 'string' ? value.host : 'none',
  };
  if (typeof value.blocker === 'string' && value.blocker.trim()) {
    capability.blocker = value.blocker.trim().slice(0, 500);
  }
  return capability;
}

const RUNNERS = new Map([
  ['tvbox-js', 'JS'], ['tvbox-jar', 'JAR'], ['tvbox-python', 'Python'],
  ['tvbox-type4', 'Type 4'], ['tvbox-proxy', 'Proxy'], ['tvbox-spider', 'Spider'],
]);

// Guidance is selected from fixed strings; never echo a source's ext or script.
function nextStep(entry, capability) {
  if (entry.kind === 'cms') return '下一步：确认接口后检测搜索、详情和播放；识别不代表可播。';
  switch (capability?.runtime) {
    case 'tvbox-js': return '下一步：需要兼容的 JS 规则宿主；或向来源提供方索取标准接口。';
    case 'tvbox-jar': return '下一步：需确认 JAR 的 JVM 或 Android 依赖并适配；或索取标准接口。';
    case 'tvbox-python': return '下一步：需要兼容的 Python 运行器；或索取标准接口。';
    case 'tvbox-type4': return '下一步：需适配 Type 4 协议；或索取标准接口。';
    case 'tvbox-proxy': return '下一步：需适配代理协议；或索取直连直播列表。';
    case 'tvbox-spider': return '下一步：运行时未知，需确认依赖及宿主接口；或索取标准接口。';
    default: return entry.kind === 'unsupported' ? '下一步：请向来源提供方确认格式或索取标准接口。' : '';
  }
}

function previewKind(entry) {
  const capability = capabilityOf(entry);
  if (entry.kind === 'unsupported' || capability?.supported === false) {
    if (capability?.host === 'external' || String(entry.reason).includes('需要外部运行器')) return 'external';
    return 'unsupported';
  }
  return Object.hasOwn(LABELS, entry.kind) ? entry.kind : 'unsupported';
}

function mountInspectorPanel(root, { h, apiRequest, fillLive, fillPlugin }) {
  const el = id => root.querySelector('#inspect-' + id);
  const form = el('form'), input = el('input'), submit = el('submit');
  const back = el('back'), error = el('error'), result = el('result');
  const panel = el('panel');
  if (![panel, form, input, submit, back, error, result].every(Boolean)) return;
  const trail = [];
  let revision = 0;

  function message(text = '') {
    error.textContent = text;
    error.hidden = !text;
  }

  function busy(on) {
    submit.disabled = back.disabled = on;
    submit.textContent = on ? '分析中…' : '分析订阅';
    result.inert = on;
  }

  function clear() {
    revision++;
    trail.length = 0;
    busy(false);
    message();
    back.hidden = result.hidden = true;
    result.replaceChildren();
  }

  function render() {
    const { data, value } = trail[trail.length - 1];
    input.value = value;
    back.hidden = trail.length < 2;
    const filters = h('div', { class: 'preview-chips', role: 'group', 'aria-label': '按来源类型筛选' });
    const rows = h('div', { class: 'inspection-rows' });
    const buttons = new Map();

    const counts = new Map();
    const runners = new Map();
    for (const entry of data.entries) {
      const kind = previewKind(entry);
      counts.set(kind, (counts.get(kind) || 0) + 1);
      if (kind === 'external') {
        const name = RUNNERS.get(capabilityOf(entry)?.runtime) || '未细分';
        runners.set(name, (runners.get(name) || 0) + 1);
      }
    }

    function show(kind) {
      for (const [key, button] of buttons) button.setAttribute('aria-pressed', String(key === kind));
      const visible = data.entries.filter(entry => !kind || previewKind(entry) === kind);
      rows.replaceChildren(...visible.map(entry => {
        const capability = capabilityOf(entry);
        const details = [entry.id, hostOf(entry.url), entry.reason].filter(Boolean).join(' · ');
        const info = h('div', { class: 'inspection-info' },
          h('strong', {}, entry.name),
          h('p', { class: 'field-hint' }, details));
        if (capability && capability.supported === false && capability.blocker
          && !details.includes(capability.blocker)) {
          info.append(h('p', { class: 'field-hint' }, '阻塞原因：' + capability.blocker));
        }
        const guidance = nextStep(entry, capability);
        if (guidance) info.append(h('p', { class: 'field-hint' }, guidance));
        const flags = [];
        if (capability) {
          flags.push(h('span', { class: 'badge badge-muted' }, capability.label));
          if (!capability.supported) {
            flags.push(h('span', { class: 'badge is-off' },
              capability.host === 'external' ? '当前宿主不可运行' : '当前不可用'));
          }
        }
        if (entry.manualConfirmation === true) {
          flags.push(h('span', { class: 'badge badge-muted' }, '静态提取候选'));
        }
        if (entry.mature === true) {
          flags.push(h('span', { class: 'badge is-off' }, '成人标记'));
        }
        if (typeof entry.enabled === 'boolean') {
          flags.push(h('span', { class: 'badge ' + (entry.enabled ? 'is-on' : 'is-off') },
            entry.enabled ? '仓库已启用' : '仓库已停用'));
        }
        if (flags.length) info.append(h('div', { class: 'preview-chips' }, ...flags));

        const category = previewKind(entry);
        const chipLabel = category === 'external' ? '需要外部运行器' : LABELS[category];
        const row = h('div', { class: 'inspection-row' },
          h('span', { class: 'chip' }, chipLabel), info);
        const action = (title, click) => row.append(h('button', {
          class: 'btn btn-soft btn-sm', type: 'button', on: { click },
        }, title));
        if (category === 'external' || category === 'unsupported') return row;
        if (entry.kind === 'subscription') {
          action('分析此仓', () => inspect(entry.url, true));
        } else if (entry.kind === 'hpp') {
          // A list item opens one read-only plugin declaration. A single-plugin
          // result points back to itself, so it never gets a loop button.
          if (fillPlugin && entry.url && entry.mature !== true) {
            action('填入插件表单', () => message(fillPlugin({...entry, version:entry.version || /插件版本\s+([0-9.]+)/.exec(entry.reason)?.[1]})));
          }
          const alreadyVisited = trail.some(page => page.value === entry.url || page.data.rawUrl === entry.url);
          if (!data.singlePlugin && entry.url && !alreadyVisited) {
            action('查看插件', () => inspect(entry.url, true));
          }
        } else if (entry.kind === 'live') {
          action('填入直播表单', () => {
            const raw = data.format === 'm3u' || data.format === 'txt';
            // Save a remote playlist's original address, not its final redirect.
            const url = raw ? data.rawUrl || inspectionInput(value).remoteUrl || '' : entry.url;
            message(fillLive({ name: entry.name, url, text: url ? '' : value }));
          });
        }
        return row;
      }));
      rows.scrollTop = 0;
    }

    for (const [kind, label] of Object.entries({ '': '全部', ...LABELS, external: '需要外部运行器', unsupported: '其他不支持' })) {
      const count = kind ? counts.get(kind) : data.entries.length;
      if (!count) continue;
      const button = h('button', { type: 'button', class: 'chip inspection-filter',
        on: { click: () => show(kind) } }, label + ' ' + count);
      buttons.set(kind, button);
      filters.append(button);
    }
    show('');
    const hasLive = counts.has('live');
    const hasCms = counts.has('cms');
    const hasBlocked = runners.size > 0;
    const candidates = ['cms', 'live', 'hpp'].reduce((n, key) => n + (counts.get(key) || 0), 0);
    const tips = [
      '待核验候选 ' + candidates + '。识别成功或 HTTP 可达都不代表可播放。',
      hasCms && '先核对点播接口，再检测已添加的来源。',
      hasLive && '直播列表请先预览频道。',
      counts.has('hpp') && '先核对 HPP 声明和版本。',
      counts.has('subscription') && '子订阅需逐仓分析。',
      hasBlocked && '需要外部运行器（' + Array.from(runners, ([key, n]) => key + ' ' + n).join('、') + '），请改用兼容的直连接口。',
      counts.has('unsupported') && '其他不支持项请按原因检查格式和地址。',
    ].filter(Boolean).join(' ');
    const note = '只读预览：不执行插件脚本，不安装或保存。仅检查格式，未测试播放'
      + (hasLive ? '；直播源填入后仍需预览并确认保存。' : '。')
      + (hasCms ? ' MacCMS 候选仅展示识别结果；新增点播源入口已关闭，已添加来源仍可管理。' : '')
      + (hasBlocked ? ' 运行受阻条目仅展示能力与阻塞原因，主页面不会执行外部代码。' : '');
    result.replaceChildren(
      h('div', { class: 'preview-head' }, h('h4', { class: 'preview-title' }, data.name),
        h('span', { class: 'badge badge-muted' }, FORMATS[data.format] + (data.verificationLevel === 'L2' ? ' · L2 配置已解析' : ''))),
      h('p', { class: 'field-hint' }, tips),
      filters, ...data.warnings.map(warning => h('p', { class: 'field-hint' }, warning)), rows,
      h('p', { class: 'field-hint' }, note));
    result.hidden = false;
  }

  async function inspect(value, child) {
    if (!child) clear();
    if (trail.length >= 8) return message('已展开 8 层，请返回上一级或重新提交。');
    if (trail.some(page => page.value === value || page.data.rawUrl === value)) return message('此订阅已在上级目录中，请选择其他条目。');
    const current = ++revision;
    busy(true);
    message();
    try {
      const data = await apiRequest('/api/admin/sources/inspect', {
        method: 'POST', body: inspectionInput(value),
      });
      if (!root.isConnected || current !== revision) return;
      trail.push({ value, data });
      render();
    } catch (err) {
      if (root.isConnected && current === revision) message(err.message || '无法分析，请检查输入。');
    } finally {
      if (current === revision) busy(false);
    }
  }

  input.addEventListener('input', clear);
  form.addEventListener('reset', clear);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!submit.disabled) void inspect(input.value.trim(), false);
  });
  back.addEventListener('click', () => {
    if (trail.length < 2) return;
    trail.pop();
    message();
    render();
  });
  panel.hidden = false;
  return value => {
    panel.scrollIntoView?.({block:'start'});
    if (submit.disabled) return;
    if (input.value.trim() && !trail.length && input.value.trim() !== value) {
      message('上方有尚未分析的输入，请先分析或清空，再打开快照条目。');
      return;
    }
    void inspect(value, trail.length > 0);
  };
}

/** Manage existing dynamic VOD sources without mounting source creation or checks. */
export function mountVodSources(root, { h, apiRequest }) {
  const find = id => root && typeof root.querySelector === 'function' ? root.querySelector('#' + id) : null;
  const list = find('vod-source-list');
  const refreshBtn = find('vod-source-refresh');
  const feedback = find('vod-source-feedback');
  if (![list, refreshBtn, feedback].every(Boolean)) return;

  let listSeq = 0;
  let actionBusy = false;
  let sources = [];
  let privacyUnlocked = isPrivacyStatusValid(getPrivacySnapshot());
  let privacyUnsubscribe = null;

  function setFeedback(message = '', kind = 'info') {
    feedback.textContent = message;
    feedback.className = 'feedback is-' + kind;
    feedback.hidden = !message;
    if (typeof feedback.setAttribute === 'function') {
      feedback.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    }
  }

  function privacyIsUnlocked() {
    privacyUnlocked = isPrivacyStatusValid(getPrivacySnapshot());
    return privacyUnlocked;
  }

  function mountPrivacyAdminPanel() {
    const canInsert = typeof list.before === 'function' ||
      (list.parentNode && typeof list.parentNode.insertBefore === 'function');
    if (!canInsert) return;

    const passwordInput = h('input', {
      type: 'password', name: 'password', maxlength: '256', autocomplete: 'off', required: true,
      placeholder: '当前登录密码', 'aria-label': '当前登录密码',
    });
    const pinInput = h('input', {
      type: 'password', name: 'pin', inputmode: 'numeric', pattern: '[0-9]{6}', maxlength: '6',
      autocomplete: 'off', required: true, placeholder: '六位数字 PIN', 'aria-label': '六位隐私 PIN',
    });
    const idleSelect = h('select', {
      name: 'idleMinutes', 'aria-label': '空闲自动上锁时长',
    }, ...PRIVACY_IDLE_OPTIONS.map(value => h('option', {
      value: String(value), selected: value === PRIVACY_DEFAULT_IDLE_MINUTES,
    }, String(value) + ' 分钟')));
    idleSelect.value = String(PRIVACY_DEFAULT_IDLE_MINUTES);
    const setupButton = h('button', {type: 'submit', class: 'btn btn-soft btn-sm'}, '设置 / 重置 PIN');
    const unlockPin = createPinEntry(h, {
      inputmode: 'numeric',
      maxlength: '6', autocomplete: 'off', required: true,
      placeholder: '管理员六位 PIN', 'aria-label': '验证管理员隐私 PIN',
    });
    const adminUnlockButton = h('button', {type: 'submit', class: 'btn btn-primary btn-sm'}, '解锁隐私管理');
    const accessBadge = h('span', {class: 'badge badge-muted'}, '管理员未解锁');
    const panelStatus = h('p', {class: 'feedback vod-privacy-admin-status', role: 'status', 'aria-live': 'polite', hidden: true});

    function showStatus(message = '', kind = 'info') {
      panelStatus.textContent = message;
      panelStatus.className = 'feedback vod-privacy-admin-status' + (message ? ' is-' + kind : '');
      panelStatus.hidden = !message;
      panelStatus.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    }

    function paintAccess() {
      const unlocked = privacyIsUnlocked();
      accessBadge.textContent = unlocked ? '管理员已解锁' : '管理员未解锁';
      accessBadge.className = 'badge ' + (unlocked ? 'is-on' : 'badge-muted');
    }

    const setupForm = h('form', {
      class: 'vod-privacy-setup',
      autocomplete: 'off',
      novalidate: true,
      on: {
        submit: event => {
          event.preventDefault();
          if (setupButton.disabled) return;
          showStatus('');
          const password = passwordInput.value;
          const pin = pinInput.value.trim();
          const idleMinutes = Number(idleSelect.value);
          setupButton.disabled = true;
          setupButton.textContent = '设置中…';
          void setupPrivacyPin(apiRequest, {password, pin, idleMinutes})
            .then(() => {
              if (!root.isConnected) return;
              privacyUnlocked = false;
              showStatus('已设置或重置隐私 PIN，隐私会话保持锁定。', 'success');
              paintAccess();
              renderSources();
            })
            .catch(err => {
              if (!root.isConnected) return;
              if (err && err.status === 401) return;
              showStatus((err && err.message) || '设置隐私 PIN 失败，请稍后重试。', 'error');
            })
            .finally(() => {
              passwordInput.value = '';
              pinInput.value = '';
              setupButton.disabled = false;
              setupButton.textContent = '设置 / 重置 PIN';
            });
        },
      },
    },
    h('label', {}, h('span', {class: 'field-hint'}, '当前登录密码'), passwordInput),
    h('label', {}, h('span', {class: 'field-hint'}, '六位 PIN'), pinInput),
    h('label', {}, h('span', {class: 'field-hint'}, '空闲上锁'), idleSelect),
    setupButton);

    const unlockForm = h('form', {
      class: 'vod-privacy-admin-unlock',
      autocomplete: 'off',
      on: {
        submit: event => {
          event.preventDefault();
          if (adminUnlockButton.disabled) return;
          showStatus('');
          const pin = unlockPin.value.trim();
          adminUnlockButton.disabled = true;
          adminUnlockButton.textContent = '验证中…';
          void unlockPrivacyPin(apiRequest, pin)
            .then(status => {
              unlockPin.value = '';
              if (!root.isConnected) return;
              privacyUnlocked = isPrivacyStatusValid(status);
              showStatus('已解锁隐私管理，可切换成人或混合分级来源的隐私专区。', 'success');
              paintAccess();
              renderSources();
            })
            .catch(err => {
              unlockPin.value = '';
              if (!root.isConnected) return;
              if (err && err.status === 401) return;
              showStatus(err && err.status === 403
                ? 'PIN 不正确，无法解锁隐私管理。'
                : ((err && err.message) || '解锁失败，请稍后重试。'), 'error');
            })
            .finally(() => {
              adminUnlockButton.disabled = false;
              adminUnlockButton.textContent = '解锁隐私管理';
            });
        },
      },
    },
    h('label', {}, h('span', {class: 'field-hint'}, '管理员验证'), unlockPin),
    adminUnlockButton);

    const panel = h('section', {
      class: 'vod-privacy-admin', 'aria-label': '点播内容与隐私管理员设置',
    },
    h('div', {class: 'vod-privacy-admin-head'},
      h('div', {},
        h('h4', {}, '内容与隐私'),
        h('p', {class: 'field-hint'}, '用当前登录密码加六位数字 PIN 设置或重置隐私保护；默认空闲 15 分钟自动上锁。密码与 PIN 只随提交请求发送，不写入浏览器存储。')),
      accessBadge),
    setupForm,
    h('div', {class: 'vod-privacy-admin-divider'}),
    h('div', {class: 'vod-privacy-admin-copy'},
      h('strong', {}, '管理员解锁'),
      h('p', {class: 'field-hint'}, '解锁后可切换成人或混合分级来源的「隐私专区」；未分级来源不可启用。')),
    unlockForm,
    panelStatus);

    if (list.parentNode && typeof list.parentNode.insertBefore === 'function') {
      list.parentNode.insertBefore(panel, list.parentNode.firstChild || list);
    } else list.before(panel);
    paintAccess();

    const unsubscribe = subscribePrivacy(status => {
      if (!root.isConnected) {
        unsubscribe();
        return;
      }
      privacyUnlocked = isPrivacyStatusValid(status);
      paintAccess();
      renderSources();
    });
    privacyUnsubscribe = unsubscribe;
  }

  async function updateSource(source, patch, control) {
    if (actionBusy || !source || !source.id) return;
    actionBusy = true;
    if (control) control.disabled = true;
    const privacyPatch = Object.prototype.hasOwnProperty.call(patch, 'privateEnabled');
    const ratingPatch = Object.prototype.hasOwnProperty.call(patch, 'rating');
    try {
      const data = await apiRequest('/api/admin/vod-sources/' + encodeURIComponent(source.id), {
        method: 'PATCH',
        body: patch,
      });
      if (!root.isConnected) return;
      const updated = data && data.source ? data.source : null;
      if (updated && typeof updated === 'object') {
        sources = sources.map(item => {
          if (item.id !== source.id) return item;
          const merged = {...item, ...updated, id: item.id};
          if (privacyPatch && typeof updated.privateEnabled !== 'boolean') {
            merged.privateEnabled = Boolean(patch.privateEnabled);
          }
          if (merged.rating !== 'adult' && merged.rating !== 'mixed') merged.privateEnabled = false;
          return merged;
        });
        renderSources();
      } else {
        await loadSources();
      }
      const label = updated && updated.name ? updated.name : source.name;
      if (privacyPatch) {
        const on = updated && typeof updated.privateEnabled === 'boolean'
          ? updated.privateEnabled : Boolean(patch.privateEnabled);
        setFeedback('已更新点播源“' + label + '”，隐私专区' + (on ? '已开启' : '已关闭') + '。', 'success');
      } else if (ratingPatch) {
        const rating = ratingOf(updated && updated.rating ? updated.rating : patch.rating);
        setFeedback('已更新点播源“' + label + '”的内容分级，当前以后端返回为' + ratingLabel(rating) + '。', 'success');
      } else {
        const state = updated && updated.enabled ? '已启用' : '已停用';
        setFeedback('已更新点播源“' + label + '”，当前' + state + '。', 'success');
      }
    } catch (err) {
      if (!root.isConnected) return;
      if (err && err.status === 401) return;
      if (err && err.status === 403 && privacyPatch) {
        clearPrivacyAccess();
        broadcastPrivacyLock();
        privacyUnlocked = false;
      }
      setFeedback((err && err.message) || '更新点播源失败，请稍后重试。', 'error');
      if (control) {
        control.disabled = false;
        if (typeof control.tagName === 'string' && control.tagName.toLowerCase() === 'select') {
          control.value = ratingOf(source.rating);
        }
      }
      if (privacyPatch || ratingPatch) renderSources();
    } finally {
      actionBusy = false;
    }
  }

  function buildSourceCard(source) {
    const name = String(source.name || '未命名点播源');
    const rating = ratingOf(source.rating);
    const enabled = rating === 'general' && Boolean(source.enabled);
    const privateEligible = rating === 'adult' || rating === 'mixed';
    const privateEnabled = privateEligible && source.privateEnabled === true;
    const badges = h('div', { class: 'preview-chips' },
      h('span', { class: 'badge badge-muted' }, '分级：' + ratingLabel(rating)),
      h('span', { class: 'badge ' + (enabled ? 'is-on' : 'is-off') }, enabled ? '已启用' : '已停用'));
    if (privateEligible) {
      badges.append(h('span', { class: 'badge ' + (privateEnabled ? 'is-on' : 'is-off') },
        privateEnabled ? '隐私专区已开启' : '隐私专区未开启'));
    }
    const info = h('div', { class: 'vod-source-info' },
      h('strong', {}, name),
      h('p', { class: 'field-hint' }, '媒体主机：' + String(source.mediaHost || '未设置')),
      badges);
    const actions = h('div', { class: 'vod-source-actions' });
    const options = Object.entries(RATINGS).map(([value, label]) =>
      h('option', { value, selected: value === rating }, label));
    const select = h('select', {
      'aria-label': name + ' 的内容分级',
      on: {
        change: () => {
          if (actionBusy) {
            select.value = rating;
            return;
          }
          void updateSource(source, { rating: ratingOf(select.value) }, select);
        },
      },
    }, ...options);
    select.value = rating;
    actions.append(h('label', { class: 'vod-source-rating' },
      h('span', { class: 'field-hint' }, '分级'), select));
    if (rating === 'general') {
      actions.append(h('button', {
        type: 'button',
        class: 'btn btn-sm ' + (enabled ? 'btn-ghost' : 'btn-soft'),
        on: { click: () => void updateSource(source, { enabled: !enabled }, null) },
      }, enabled ? '停用' : '启用'));
    } else if (privateEligible) {
      if (privacyIsUnlocked()) {
        const privateButton = h('button', {
          type: 'button',
          class: 'btn btn-sm ' + (privateEnabled ? 'btn-ghost' : 'btn-soft'),
          'aria-pressed': String(privateEnabled),
          title: privateEnabled ? '关闭此来源的隐私专区' : '仅在隐私解锁后于受限专区展示此来源',
          on: {
            click: () => {
              if (actionBusy) return;
              void updateSource(source, {privateEnabled: !privateEnabled}, privateButton);
            },
          },
        }, privateEnabled ? '隐私专区：已开启' : '启用隐私专区');
        actions.append(privateButton);
      } else {
        const protectedButton = h('button', {
          type: 'button', class: 'btn btn-ghost btn-sm', disabled: true,
          title: '请管理员先在“内容与隐私”中验证六位 PIN，再切换隐私专区',
        }, '需 PIN');
        protectedButton.disabled = true;
        actions.append(protectedButton);
      }
    } else {
      actions.append(h('span', {class: 'badge badge-muted', title: '未分级来源不能启用隐私专区'},
        '未分级不可启用'));
    }
    return h('article', { class: 'vod-source-item', 'data-source-id': String(source.id || '') },
      info, actions);
  }

  function renderSources() {
    if (!sources.length) {
      list.replaceChildren(h('p', { class: 'field-hint' },
        '当前没有已添加的自定义点播源。'));
      return;
    }
    list.replaceChildren(...sources.map(buildSourceCard));
  }

  async function loadSources() {
    const seq = ++listSeq;
    refreshBtn.disabled = true;
    if (typeof list.setAttribute === 'function') list.setAttribute('aria-busy', 'true');
    try {
      const data = await apiRequest('/api/admin/vod-sources');
      if (seq !== listSeq || !root.isConnected) return;
      sources = Array.isArray(data && data.sources)
        ? data.sources.filter(source => source && typeof source === 'object' && typeof source.id === 'string')
        : [];
      renderSources();
    } catch (err) {
      if (seq !== listSeq || !root.isConnected) return;
      if (err && err.status === 401) return;
      list.replaceChildren(
        h('p', { class: 'field-hint' }, '无法加载点播源：' + ((err && err.message) || '请稍后重试。')),
        h('button', { type: 'button', class: 'btn btn-soft btn-sm', on: { click: () => void loadSources() } }, '重新读取'),
      );
    } finally {
      if (seq === listSeq && root.isConnected) {
        refreshBtn.disabled = false;
        if (typeof list.removeAttribute === 'function') list.removeAttribute('aria-busy');
      }
    }
  }

  refreshBtn.addEventListener('click', () => { if (!actionBusy) void loadSources(); });

  mountPrivacyAdminPanel();
  void loadSources();
  return () => {
    try { privacyUnsubscribe?.(); } catch { /* ignore */ }
    privacyUnsubscribe = null;
  };
}

export function mountSourceInspector(root, options = {}) {
  const { h, apiRequest, fillLive } = options;
  const {fillPlugin} = options;
  const inspectSaved = mountInspectorPanel(root, { h, apiRequest, fillLive, fillPlugin });
  const dispose = mountVodSources(root, { h, apiRequest });
  const subscriptions = mountSubscriptions(root, { h, apiRequest, fillLive, fillPlugin, inspectSaved });
  return () => { dispose?.(); if (typeof subscriptions === 'function') subscriptions(); };
}
