const FIELDS = [
  ['defaultQuality', '默认音质', [['low', '低音质'], ['standard', '标准音质'], ['high', '高音质'], ['super', '超高音质']]],
  ['missingQualityBehavior', '音质缺失时', [['lower', '播放更低音质'], ['higher', '播放更高音质'], ['skip', '跳过']]],
  ['playbackFailureBehavior', '播放失败时', [['switchSource', '尝试更换音源'], ['otherQuality', '播放其他音质'], ['next', '跳到下一首'], ['pause', '暂停播放']]],
];
export function mountMusicSettingsDialog(root, h, preferences) {
  const doc = root.ownerDocument || document;
  let returnFocus = null;
  const controls = new Map();
  const title = h('h2', { id: 'music-settings-title' }, '音乐播放设置');
  const closeButton = h('button', { type: 'button', 'aria-label': '关闭音乐设置' }, '关闭');
  const panel = h('div', { class: 'music-settings-panel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'music-settings-title', tabindex: '-1' }, title);
  for (const [key, label, choices] of FIELDS) {
    const select = h('select', { 'aria-label': label }, ...choices.map(([value, text]) => h('option', { value }, text)));
    select.addEventListener('change', () => preferences.set({ [key]: select.value }));
    controls.set(key, select);
    panel.append(h('label', {}, h('span', {}, label), select));
  }
  const checkbox = h('input', { type: 'checkbox' });
  checkbox.addEventListener('change', () => preferences.set({ caseSensitiveSearch: checkbox.checked }));
  controls.set('caseSensitiveSearch', checkbox);
  panel.append(h('label', {}, checkbox, '搜索区分大小写'), closeButton);
  const overlay = h('div', { class: 'music-settings-overlay', hidden: true }, panel);
  function sync(value) {
    for (const [key, control] of controls) {
      if (key === 'caseSensitiveSearch') control.checked = value[key];
      else control.value = value[key];
    }
  }
  const unsubscribe = preferences.subscribe(sync);
  function close() {
    if (overlay.hidden) return;
    overlay.hidden = true;
    if (returnFocus?.isConnected) returnFocus.focus();
  }
  closeButton.addEventListener('click', close);
  overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
  overlay.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    if (event.key === 'Tab') {
      const focusable = [...controls.values(), closeButton];
      const first = focusable[0], last = focusable.at(-1);
      if (event.shiftKey && (doc.activeElement === first || doc.activeElement === panel)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && doc.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  });
  root.append(overlay);
  return {
    open() { returnFocus = doc.activeElement; sync(preferences.get()); overlay.hidden = false; controls.values().next().value.focus(); },
    close,
    destroy() { close(); unsubscribe(); overlay.remove(); },
  };
}
