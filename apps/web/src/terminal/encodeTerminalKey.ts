export interface TerminalKeyModifiers {
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  meta?: boolean;
}

const TILDE_KEYS: Record<string, number> = {
  Insert: 2,
  Delete: 3,
  PageUp: 5,
  PageDown: 6,
  F5: 15,
  F6: 17,
  F7: 18,
  F8: 19,
  F9: 20,
  F10: 21,
  F11: 23,
  F12: 24,
};

const CURSOR_KEYS: Record<string, string> = {
  ArrowUp: 'A',
  ArrowDown: 'B',
  ArrowRight: 'C',
  ArrowLeft: 'D',
  Home: 'H',
  End: 'F',
};

/** Encode accessory keys with the same VT/xterm conventions as xterm's keyboard handler. */
export function encodeTerminalKey(
  key: string,
  modifiers: TerminalKeyModifiers = {},
  modes: { applicationCursorKeysMode: boolean; applicationKeypadMode: boolean },
  backspace: string,
  enter: string,
): string | null {
  const modifier = 1 + Number(Boolean(modifiers.shift)) + 2 * Number(Boolean(modifiers.alt)) +
    4 * Number(Boolean(modifiers.ctrl)) + 8 * Number(Boolean(modifiers.meta));
  const modified = modifier !== 1;
  const cursor = CURSOR_KEYS[key];
  if (cursor !== undefined) {
    if (modified) return `\x1b[1;${modifier}${cursor}`;
    return `\x1b${modes.applicationCursorKeysMode ? 'O' : '['}${cursor}`;
  }
  if (key === 'Escape') return '\x1b';
  if (key === 'Tab') return modifiers.shift ? '\x1b[Z' : '\t';
  if (key === 'Enter' || key === 'NumpadEnter') return enter;
  if (key === 'Backspace') return backspace;
  const keypad: Record<string, string> = {
    Numpad0: 'p', Numpad1: 'q', Numpad2: 'r', Numpad3: 's', Numpad4: 't',
    Numpad5: 'u', Numpad6: 'v', Numpad7: 'w', Numpad8: 'x', Numpad9: 'y',
    NumpadDecimal: 'n', NumpadDivide: 'o', NumpadMultiply: 'j',
    NumpadSubtract: 'm', NumpadAdd: 'k',
  };
  if (modes.applicationKeypadMode && keypad[key] !== undefined && !modified) {
    return `\x1bO${keypad[key]}`;
  }
  if (key === 'F1' || key === 'F2' || key === 'F3' || key === 'F4') {
    const final = { F1: 'P', F2: 'Q', F3: 'R', F4: 'S' }[key];
    return modified ? `\x1b[1;${modifier}${final}` : `\x1bO${final}`;
  }
  const tilde = TILDE_KEYS[key];
  if (tilde !== undefined) {
    return modified ? `\x1b[${tilde};${modifier}~` : `\x1b[${tilde}~`;
  }
  if (key.length !== 1 || key === 'Dead' || key === 'Process') return null;
  if (modifiers.ctrl) {
    const code = key.toUpperCase().charCodeAt(0);
    if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
    if (key === ' ') return '\x00';
    return null;
  }
  // Meta/Alt convention is the xterm default ESC-prefix behavior. Preserve
  // text exactly (including composed Unicode) when no shortcut modifier applies.
  const text = modifiers.shift ? key.toUpperCase() : key;
  return modifiers.alt || modifiers.meta ? `\x1b${text}` : text;
}
