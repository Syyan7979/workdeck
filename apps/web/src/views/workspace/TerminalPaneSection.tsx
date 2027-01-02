/**
 * Right-hand terminal pane chrome (reference `workspace()`): mobile-only
 * list button, terminal name, short cwd and the ⋮ terminal options menu
 * trigger in the header; the G1 TerminalPane for the selected terminal; the
 * mobile fixed-edge, independently scrolling terminal toolbar wired through
 * the pane's imperative input path; and the terminal-only footer (branch,
 * UTF-8, xterm, font-size selector).
 *
 * Mobile toolbar helpers preserve terminal focus and model armed/locked
 * accessory modifiers independently from physical keyboard modifiers.
 */
import { useEffect, useRef, useState } from 'react';
import type { Terminal } from '@workdeck/shared';
import Icon from '../../components/Icon';
import { showToast } from '../../components/toast';
import TerminalPane, { type TerminalInputHandle } from '../../terminal/TerminalPane';
import { shortPath } from './status';
import type { CardAnchorRect } from './TerminalCard';
import MobileTerminalUtilities from './MobileTerminalUtilities';
import './MobileTerminalToolbar.css';

export interface TerminalPaneSectionProps {
  projectId: string;
  terminal: Terminal;
  /** Incremented only for explicit terminal selection. */
  focusRequest?: { terminalId: string; sequence: number } | null | undefined;
  /** Mobile: the list button leaves terminal focus for the card list. */
  onExitMobileFocus: () => void;
  onMenu: (anchorRect: CardAnchorRect) => void;
  onFontMenu: (anchorRect: CardAnchorRect) => void;
  /** Incremented after a successful host reconnect to get a fresh attach attempt. */
  reconnectEpoch?: number | undefined;
  /** Opens the existing WorkspacePage restart confirmation. */
  onRestartTerminal?: (() => void) | undefined;
  /** True for local hosts and SSH hosts exactly in `connected` state. */
  hostConnected?: boolean | undefined;
  workdeckAccessEnabled?: boolean | undefined;
}

type Modifier = 'ctrl' | 'alt' | 'shift';
type ModifierMode = 'inactive' | 'armed' | 'locked';
type ModifierState = Record<Modifier, ModifierMode>;
const KEY_ITEMS = [
  ['esc', 'Escape'], ['ctrl', 'Control'], ['alt', 'Alt'], ['tab', 'Tab'], ['enter', 'Enter'],
  ['left', 'ArrowLeft'], ['right', 'ArrowRight'], ['up', 'ArrowUp'], ['down', 'ArrowDown'],
  ['shift', 'Shift'], ['home', 'Home'], ['end', 'End'], ['pageup', 'PageUp'],
  ['pagedown', 'PageDown'], ['insert', 'Insert'], ['delete', 'Delete'], ['backspace', 'Backspace'],
  ...Array.from({ length: 12 }, (_, index) => [`F${index + 1}`, `F${index + 1}`]),
] as const;
const REPEAT_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Delete', 'Backspace']);
const EMPTY_MODIFIERS: ModifierState = { ctrl: 'inactive', alt: 'inactive', shift: 'inactive' };
const KEY_LABELS: Record<string, string> = {
  Escape: 'esc', Control: 'ctrl', Alt: 'alt', Tab: 'tab', Enter: '↵', ArrowLeft: '←', ArrowRight: '→',
  ArrowUp: '↑', ArrowDown: '↓', Shift: 'shift', Home: 'home', End: 'end', PageUp: 'pgup',
  PageDown: 'pgdn', Insert: 'ins', Delete: 'del', Backspace: '⌫',
};

export default function TerminalPaneSection({
  projectId,
  terminal,
  focusRequest = null,
  onExitMobileFocus,
  onMenu,
  onFontMenu,
  reconnectEpoch,
  onRestartTerminal,
  hostConnected,
  workdeckAccessEnabled,
}: TerminalPaneSectionProps) {
  const inputHandle = useRef<TerminalInputHandle | null>(null);
  const activeTerminalId = useRef(terminal.id);
  activeTerminalId.current = terminal.id;
  const pastePendingRef = useRef(false);
  // Accessory modifiers are shared with xterm and apply to the next key.
  const [modifiers, setModifiers] = useState<ModifierState>(EMPTY_MODIFIERS);
  const [pastePending, setPastePending] = useState(false);
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const [panel, setPanel] = useState<'composer' | 'snippets' | 'more' | null>(null);
  const [panelTarget, setPanelTarget] = useState<string | null>(null);
  const repeatRef = useRef<{ timer: number; key: string } | null>(null);
  const pointerGesture = useRef<{
    key: string;
    startX: number;
    startY: number;
    scrolling: boolean;
    repeated: boolean;
    timer: number | null;
  } | null>(null);
  const suppressClick = useRef(false);
  // Physical keyboard modifiers are tracked read-only (capture-phase
  // listeners without preventDefault) so they combine with helper taps and
  // never interfere with xterm's own physical keyboard input.
  const physical = useRef<{ ctrl: boolean; alt: boolean; shift: boolean }>({ ctrl: false, alt: false, shift: false });

  function publishModifiers(next: ModifierState): void {
    setModifiers(next);
    inputHandle.current?.setAccessoryModifiers({
      ctrl: next.ctrl !== 'inactive', alt: next.alt !== 'inactive', shift: next.shift !== 'inactive',
    }, () => setModifiers((current) => ({
      ctrl: current.ctrl === 'armed' ? 'inactive' : current.ctrl,
      alt: current.alt === 'armed' ? 'inactive' : current.alt,
      shift: current.shift === 'armed' ? 'inactive' : current.shift,
    })));
  }

  function stopRepeat(): void {
    if (repeatRef.current !== null) window.clearInterval(repeatRef.current.timer);
    repeatRef.current = null;
  }

  function endPointerGesture(sendTap: boolean): void {
    const gesture = pointerGesture.current;
    if (gesture === null) return;
    if (gesture.timer !== null) window.clearTimeout(gesture.timer);
    if (sendTap && !gesture.scrolling && !gesture.repeated) {
      if (gesture.key === 'Control' || gesture.key === 'Alt' || gesture.key === 'Shift') {
        toggleModifier(gesture.key === 'Control' ? 'ctrl' : gesture.key.toLowerCase() as Modifier);
      } else {
        focusTerminal();
        sendInput(gesture.key);
      }
    }
    pointerGesture.current = null;
    stopRepeat();
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      physical.current = {
        ctrl: event.ctrlKey || event.key === 'Control',
        alt: event.altKey || event.key === 'Alt',
        shift: event.shiftKey || event.key === 'Shift',
      };
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      physical.current = {
        ctrl: event.key === 'Control' ? false : event.ctrlKey,
        alt: event.key === 'Alt' ? false : event.altKey,
        shift: event.key === 'Shift' ? false : event.shiftKey,
      };
    };
    const onBlur = (): void => {
      physical.current = { ctrl: false, alt: false, shift: false };
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  useEffect(() => {
    stopRepeat();
    endPointerGesture(false);
    publishModifiers(EMPTY_MODIFIERS);
  }, [terminal.id, hostConnected, workdeckAccessEnabled]);

  function focusTerminal(): void {
    const handle = inputHandle.current;
    if (handle !== null) {
      handle.focus?.();
    }
  }

  function toggleModifier(kind: Modifier): void {
    const state = modifiers[kind];
    const nextState: ModifierMode = state === 'inactive' ? 'armed' : state === 'armed' ? 'locked' : 'inactive';
    publishModifiers({ ...modifiers, [kind]: nextState });
  }

  function sendInput(key: string, requested?: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean }): boolean {
    const handle = inputHandle.current;
    if (handle === null) return false;
    const applicable = key !== 'Escape' && key !== 'F1' && !/^F\d+$/.test(key);
    const effective = {
      ctrl: requested?.ctrl || physical.current.ctrl || (applicable && modifiers.ctrl !== 'inactive'),
      alt: requested?.alt || physical.current.alt || (applicable && modifiers.alt !== 'inactive'),
      shift: requested?.shift || physical.current.shift || (applicable && modifiers.shift !== 'inactive'),
      ...(requested?.meta === undefined ? {} : { meta: requested.meta }),
    };
    const sent = handle.sendKey(key, effective);
    if (applicable) {
      publishModifiers({
        ctrl: modifiers.ctrl === 'armed' ? 'inactive' : modifiers.ctrl,
        alt: modifiers.alt === 'armed' ? 'inactive' : modifiers.alt,
        shift: modifiers.shift === 'armed' ? 'inactive' : modifiers.shift,
      });
    }
    return sent;
  }

  async function pasteFromClipboard(): Promise<void> {
    if (pastePendingRef.current) return;
    const handle = inputHandle.current;
    if (handle === null) {
      showToast('Terminal input is not ready.');
      return;
    }
    pastePendingRef.current = true;
    setPastePending(true);
    try {
      const clipboard = navigator.clipboard;
      if (clipboard === undefined || typeof clipboard.readText !== 'function') {
        setPanelTarget(terminal.id);
        setPanel('composer');
        showToast('Clipboard unavailable. Paste manually into the composer using your device text-field paste menu.');
        return;
      }
      const text = await clipboard.readText();
      if (activeTerminalId.current !== terminal.id || inputHandle.current !== handle) return;
      handle.paste(text);
      focusTerminal();
    } catch {
      setPanelTarget(terminal.id);
      setPanel('composer');
      showToast('Clipboard access denied. Paste manually into the composer using your device text-field paste menu.');
    } finally {
      pastePendingRef.current = false;
      setPastePending(false);
    }
  }

  return (
    <section className="terminal-pane">
      <div className="terminal-header">
        <button
          type="button"
          className="mobile-only icon ghost"
          aria-label="Terminal list"
          onClick={onExitMobileFocus}
        >
          <Icon name="list" />
        </button>
        <strong>{terminal.name}</strong>
        <span className="path grow truncate" title={terminal.cwd}>
          {shortPath(terminal.cwd)}
        </span>
        <button
          type="button"
          className="icon ghost"
          aria-label="Terminal options"
          onClick={(event) => onMenu(event.currentTarget.getBoundingClientRect())}
        >
          <Icon name="more" />
        </button>
      </div>
      <TerminalPane
        key={reconnectEpoch ?? 0}
        projectId={projectId}
        terminal={terminal}
        focusRequest={focusRequest}
        inputHandle={inputHandle}
        onRestartTerminal={onRestartTerminal}
        hostConnected={hostConnected}
        workdeckAccessEnabled={workdeckAccessEnabled}
        reconnectEpoch={reconnectEpoch}
      />
      <div className="mobile-terminal-toolbar" aria-label="Terminal controls">
        <div className="mobile-toolbar-fixed mobile-toolbar-left">
          <button type="button" aria-label="Open composer" onClick={() => { setPanelTarget(terminal.id); setPanel('composer'); }}><Icon name="edit" /></button>
          <button type="button" aria-label="Open snippets" onClick={() => { setPanelTarget(terminal.id); setPanel('snippets'); }}><Icon name="codefile" /></button>
          <button type="button" aria-label="Paste from clipboard" aria-busy={pastePending} disabled={pastePending} onClick={() => void pasteFromClipboard()}><Icon name="copy" /></button>
        </div>
        <div className="mobile-toolbar-scroll" aria-label="Terminal keys" onScroll={stopRepeat} onTouchStart={stopRepeat}>
          {KEY_ITEMS.map(([key, inputKey]) => {
            const modifier = inputKey === 'Control' ? 'ctrl' : inputKey === 'Alt' ? 'alt' : inputKey === 'Shift' ? 'shift' : null;
            return <button key={key} type="button" aria-label={inputKey} aria-pressed={modifier === null ? undefined : modifiers[modifier] !== 'inactive'} data-modifier-state={modifier === null ? undefined : modifiers[modifier]} onMouseDown={(event) => event.preventDefault()} onPointerDown={(event) => {
              suppressClick.current = true;
              endPointerGesture(false);
              const gesture = {
                key: inputKey,
                startX: event.clientX,
                startY: event.clientY,
                scrolling: false,
                repeated: false,
                timer: null as number | null,
              };
              pointerGesture.current = gesture;
              if (REPEAT_KEYS.has(inputKey)) {
                gesture.timer = window.setTimeout(() => {
                  if (pointerGesture.current !== gesture || gesture.scrolling) return;
                  gesture.repeated = true;
                  focusTerminal();
                  sendInput(inputKey);
                  const interval = window.setInterval(() => sendInput(inputKey), 75);
                  repeatRef.current = { timer: interval, key: inputKey };
                }, 400);
              }
            }} onPointerMove={(event) => {
              const gesture = pointerGesture.current;
              if (gesture !== null && Math.abs(event.clientX - gesture.startX) > 8 && Math.abs(event.clientX - gesture.startX) > Math.abs(event.clientY - gesture.startY)) {
                gesture.scrolling = true;
                endPointerGesture(false);
              }
            }} onPointerUp={() => endPointerGesture(true)} onPointerCancel={() => endPointerGesture(false)} onPointerLeave={() => {
              if (pointerGesture.current !== null) endPointerGesture(false);
            }} onClick={() => {
              if (suppressClick.current) { suppressClick.current = false; return; }
              if (inputKey === 'Control' || inputKey === 'Alt' || inputKey === 'Shift') {
                toggleModifier(inputKey === 'Control' ? 'ctrl' : inputKey.toLowerCase() as Modifier);
              } else {
                focusTerminal();
                sendInput(inputKey);
              }
            }}>{KEY_LABELS[inputKey] ?? key}</button>;
          })}
        </div>
        <div className="mobile-toolbar-fixed mobile-toolbar-right">
          <button type="button" aria-label="More terminal utilities" aria-expanded={panel === 'more'} onClick={() => { if (panel === 'more') setPanel(null); else { setPanelTarget(terminal.id); setPanel('more'); } }}><Icon name="more" /></button>
          <button type="button" aria-label={keyboardVisible ? 'Hide keyboard' : 'Show keyboard'} aria-pressed={keyboardVisible} onClick={() => {
            const handle = inputHandle.current;
            if (keyboardVisible) { handle?.blur?.(); setKeyboardVisible(false); }
            else { handle?.focus(); setKeyboardVisible(true); }
          }}><Icon name="keyboard" /></button>
        </div>
      </div>
      <MobileTerminalUtilities
        panel={panel}
        currentTerminalId={terminal.id}
        targetTerminalId={panelTarget}
        onClose={() => setPanel(null)}
        onKey={(key, requested) => {
          if (panelTarget !== terminal.id) return false;
          focusTerminal();
          return sendInput(key, requested);
        }}
        onModifier={(kind) => {
          if (panelTarget === terminal.id) toggleModifier(kind);
        }}
        onPaste={(text) => {
          if (panelTarget !== terminal.id || !inputHandle.current) return false;
          const inserted = inputHandle.current.paste(text);
          focusTerminal();
          return inserted;
        }}
      />
      <footer className="terminal-footer">
        <div className="row branch truncate">
          <Icon name="branch" />
          <span className="truncate">{terminal.branch ?? 'No Git branch'}</span>
        </div>
        <div className="row">
          <span>UTF-8</span>
          <span>xterm</span>
          <button
            type="button"
            aria-label="Adjust terminal font size"
            onClick={(event) => onFontMenu(event.currentTarget.getBoundingClientRect())}
          >
            {terminal.fontPx}px
          </button>
        </div>
      </footer>
    </section>
  );
}
