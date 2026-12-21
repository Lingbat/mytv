// Only keep the current tab's short navigation history. No browser storage.
const LABELS = {
  cms: '点播候选', live: '直播列表', subscription: '子订阅',
  hpp: 'HPP 清单项', unsupported: '暂不支持',
};
const FORMATS = {
  multi: '多仓', tvbox: 'TVBox / 影视仓', cms: 'MacCMS',
  hpp: 'HGhub', m3u: 'M3U', txt: 'TXT',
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

export function mountSourceInspector(root, { h, apiRequest, fillLive }) {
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

    function show(kind) {
      for (const [key, button] of buttons) button.setAttribute('aria-pressed', String(key === kind));
      const visible = data.entries.filter(entry => !kind || entry.kind === kind);
      rows.replaceChildren(...visible.map(entry => {
        const details = [entry.id, hostOf(entry.url), entry.reason].filter(Boolean).join(' · ');
        const info = h('div', { class: 'inspection-info' },
          h('strong', {}, entry.name),
          h('p', { class: 'field-hint' }, details));
        const flags = [];
        if (entry.mature === true) {
          flags.push(h('span', { class: 'badge is-off' }, '成人标记'));
        }
        if (typeof entry.enabled === 'boolean') {
          flags.push(h('span', { class: 'badge ' + (entry.enabled ? 'is-on' : 'is-off') },
            entry.enabled ? '仓库已启用' : '仓库已停用'));
        }
        if (flags.length) info.append(h('div', { class: 'preview-chips' }, ...flags));

        const row = h('div', { class: 'inspection-row' },
          h('span', { class: 'chip' }, LABELS[entry.kind] || LABELS.unsupported), info);
        const action = (title, click) => row.append(h('button', {
          class: 'btn btn-soft btn-sm', type: 'button', on: { click },
        }, title));
        if (entry.kind === 'subscription') {
          action('分析此仓', () => inspect(entry.url, true));
        } else if (entry.kind === 'hpp') {
          // A list item opens one read-only plugin declaration. A single-plugin
          // result points back to itself, so it never gets a loop button.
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

    for (const [kind, label] of Object.entries({ '': '全部', ...LABELS })) {
      const count = data.entries.filter(entry => !kind || entry.kind === kind).length;
      if (!count) continue;
      const button = h('button', { type: 'button', class: 'chip inspection-filter',
        on: { click: () => show(kind) } }, label + ' ' + count);
      buttons.set(kind, button);
      filters.append(button);
    }
    show('');
    const hasLive = data.entries.some(entry => entry.kind === 'live');
    const note = '只读预览：不执行插件脚本，不安装或保存。仅检查格式，未测试播放'
      + (hasLive ? '；直播源填入后仍需预览并确认保存。' : '。');
    result.replaceChildren(
      h('div', { class: 'preview-head' }, h('h4', { class: 'preview-title' }, data.name),
        h('span', { class: 'badge badge-muted' }, FORMATS[data.format])),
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
}
