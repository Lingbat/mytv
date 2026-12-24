const PIN_LENGTH = 6;
const DIGITS = /^\d+$/;
const MASK = '•';

function digits(value) {
  return String(value ?? '').replace(/\D/g, '').slice(0, PIN_LENGTH);
}

function nativeValueDescriptor(input) {
  let cursor = input;
  while (cursor) {
    const descriptor = Object.getOwnPropertyDescriptor(cursor, 'value');
    if (descriptor) return descriptor;
    cursor = Object.getPrototypeOf(cursor);
  }
  return null;
}

/**
 * Create a six-digit PIN input that exposes digits to the caller while only
 * ever putting masking characters in the native input's rendered value.
 * The PIN is held in this control's transient closure and is never stored.
 */
export function createPinEntry(h, attrs = {}) {
  if (typeof h !== 'function') throw new TypeError('createPinEntry 需要 DOM 创建函数');

  const source = {...attrs};
  const initial = digits(source.value);
  delete source.value;
  delete source.type;
  delete source.name;
  source.type = 'text';
  source.inputmode = 'numeric';
  delete source.pattern;
  source.minlength = 6;
  source.maxlength = PIN_LENGTH;
  source.autocomplete = 'off';
  source.spellcheck = 'false';
  source.autocapitalize = 'off';
  if (!source['aria-label']) source['aria-label'] = '六位 PIN';

  const input = h('input', source);
  const descriptor = nativeValueDescriptor(input);
  const nativeGetter = descriptor?.get;
  const nativeSetter = descriptor?.set;
  let secret = initial;
  let visible = '';
  let selectionStart = initial.length;
  let selectionEnd = initial.length;
  let composing = false;

  const readNativeValue = () => {
    try {
      if (nativeGetter) return String(nativeGetter.call(input));
    } catch { /* use the local fallback below */ }
    return visible;
  };

  const writeNativeValue = value => {
    visible = value;
    try {
      if (nativeSetter) nativeSetter.call(input, value);
      // Hosts without a native setter use the closure as the fallback state.
      // Do not replace the public accessor while updating that fallback.
    } catch { /* a test double or restricted host may not expose a setter */ }
  };

  const masked = value => MASK.repeat(value.length);
  const syncDisplay = () => {
    writeNativeValue(masked(secret));
    const position = Math.min(selectionStart, secret.length);
    selectionStart = position;
    selectionEnd = Math.min(selectionEnd, secret.length);
    try { input.setSelectionRange?.(selectionStart, selectionEnd); } catch { /* optional */ }
  };

  const replaceSelection = value => {
    const start = Math.max(0, Math.min(selectionStart, secret.length));
    const end = Math.max(start, Math.min(selectionEnd, secret.length));
    if (!value) { syncDisplay(); return; }
    const replaceEnd = start === end && secret.length === PIN_LENGTH ? Math.min(PIN_LENGTH, end + value.length) : end;
    const next = digits(secret.slice(0, start) + value + secret.slice(replaceEnd));
    const inserted = Math.min(value.length, PIN_LENGTH - start + end);
    secret = next;
    selectionStart = Math.min(PIN_LENGTH, start + inserted);
    selectionEnd = selectionStart;
    syncDisplay();
  };

  Object.defineProperty(input, 'value', {
    configurable: true,
    enumerable: true,
    get: () => secret,
    set: value => {
      secret = digits(value);
      selectionStart = secret.length;
      selectionEnd = secret.length;
      syncDisplay();
    },
  });

  Object.defineProperty(input, 'valueLength', {
    configurable: true,
    get: () => secret.length,
  });

  const updateSelection = () => {
    try {
      selectionStart = Number.isInteger(input.selectionStart) ? input.selectionStart : secret.length;
      selectionEnd = Number.isInteger(input.selectionEnd) ? input.selectionEnd : selectionStart;
    } catch {
      selectionStart = secret.length;
      selectionEnd = secret.length;
    }
    selectionStart = Math.max(0, Math.min(selectionStart, secret.length));
    selectionEnd = Math.max(selectionStart, Math.min(selectionEnd, secret.length));
  };

  input.addEventListener?.('focus', updateSelection);
  input.addEventListener?.('click', updateSelection);
  input.addEventListener?.('select', updateSelection);
  input.addEventListener?.('compositionstart', () => { composing = true; });
  input.addEventListener?.('compositionend', event => {
    composing = false;
    const value = digits(event?.data || '');
    if (value) replaceSelection(value);
    else syncDisplay();
  });
  input.addEventListener?.('keydown', event => {
    if (event.ctrlKey || event.metaKey) {
      if (String(event.key).toLowerCase() === 'a') {
        event.preventDefault?.();
        selectionStart = 0;
        selectionEnd = secret.length;
        try { input.setSelectionRange?.(0, secret.length); } catch { /* optional */ }
      }
      return;
    }
    if (event.altKey) return;
    const key = String(event.key || '');
    if (DIGITS.test(key) && key.length === 1) {
      event.preventDefault?.();
      if (nativeGetter) updateSelection();
      replaceSelection(key);
      return;
    }
    if (key === 'Backspace' || key === 'Delete') {
      event.preventDefault?.();
      updateSelection();
      if (selectionStart === selectionEnd) {
        if (key === 'Backspace') selectionStart = Math.max(0, selectionStart - 1);
        else selectionEnd = Math.min(secret.length, selectionEnd + 1);
      }
      secret = secret.slice(0, selectionStart) + secret.slice(selectionEnd);
      selectionEnd = selectionStart;
      syncDisplay();
    }
  });
  input.addEventListener?.('beforeinput', event => {
    if (composing) return;
    const type = String(event.inputType || '');
    if (type === 'insertText' || type === 'insertFromPaste' || type === 'insertReplacementText') {
      event.preventDefault?.();
      if (nativeGetter) updateSelection();
      replaceSelection(digits(event.data || ''));
    } else if (type === 'deleteContentBackward' || type === 'deleteContentForward' || type === 'deleteByCut') {
      event.preventDefault?.();
      updateSelection();
      if (selectionStart === selectionEnd) {
        if (type === 'deleteContentBackward') selectionStart = Math.max(0, selectionStart - 1);
        else selectionEnd = Math.min(secret.length, selectionEnd + 1);
      }
      secret = secret.slice(0, selectionStart) + secret.slice(selectionEnd);
      selectionEnd = selectionStart;
      syncDisplay();
    }
  });
  input.addEventListener?.('paste', event => {
    event.preventDefault?.();
    const pasted = digits(event.clipboardData?.getData?.('text') || '');
    updateSelection();
    replaceSelection(pasted);
  });
  input.addEventListener?.('input', () => {
    if (composing) return;
    const native = readNativeValue();
    if (native === masked(secret)) return;
    const candidate = digits(native);
    secret = candidate;
    selectionStart = secret.length;
    selectionEnd = secret.length;
    syncDisplay();
  });

  syncDisplay();
  return input;
}
