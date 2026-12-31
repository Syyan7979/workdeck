/**
 * Right-hand terminal pane chrome (reference `workspace()`): mobile-only
 * list button, terminal name, short cwd and the ⋮ terminal options menu
 * trigger in the header; the G1 TerminalPane for the selected terminal; the
 * mobile `.kbd-bar` (Esc/Tab/Ctrl/Alt/arrows) wired through the
 * pane's imperative send path; and the terminal-only footer (branch,
 * UTF-8, xterm, font-size selector).
 *
 * G5 mobile input: Ctrl/Alt helper toggles arm the next helper key and
 * combine with physical Ctrl/Alt state (tracked read-only from key events);
 * helper taps prevent mouse focus loss and refocus xterm's textarea.
 */
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import type { Terminal } from '@workdeck/shared';
import Icon from '../../components/Icon';
import { showToast } from '../../components/toast';
import TerminalPane, { type TerminalInputHandle } from '../../terminal/TerminalPane';
import { shortPath } from './status';
import type { CardAnchorRect } from './TerminalCard';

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

/** Reference key set, in the reference's order. */
const KBD_KEYS = ['Esc', 'Tab', 'Ctrl', 'Alt', '↑', '↓', '←', '→'] as const;
type KbdKey = (typeof KBD_KEYS)[number];

const ARROW_LETTERS: Record<'↑' | '↓' | '←' | '→', string> = {
  '↑': 'A',
  '↓': 'B',
  '→': 'C',
  '←': 'D',
};

interface ModifierState {
  ctrl: boolean;
  alt: boolean;
}

const NO_MODIFIERS: ModifierState = { ctrl: false, alt: false };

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
  const pastePendingRef = useRef(false);
  // Ctrl/Alt helper toggles arm the NEXT helper key for arrow sequences.
  const [armed, setArmed] = useState<ModifierState>(NO_MODIFIERS);
  const [pastePending, setPastePending] = useState(false);
  // Physical keyboard modifiers are tracked read-only (capture-phase
  // listeners without preventDefault) so they combine with helper taps and
  // never interfere with xterm's own physical keyboard input.
  const physical = useRef<ModifierState>(NO_MODIFIERS);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      physical.current = {
        ctrl: event.ctrlKey || event.key === 'Control',
        alt: event.altKey || event.key === 'Alt',
      };
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      physical.current = {
        ctrl: event.key === 'Control' ? false : event.ctrlKey,
        alt: event.key === 'Alt' ? false : event.altKey,
      };
    };
    const onBlur = (): void => {
      physical.current = NO_MODIFIERS;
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

  function focusTerminal(): void {
    const handle = inputHandle.current;
    if (handle !== null) {
      handle.focus?.();
    }
  }

  function consumeArmed(): void {
    if (armed.ctrl || armed.alt) {
      setArmed(NO_MODIFIERS);
    }
  }

  function toggleModifier(kind: 'ctrl' | 'alt'): void {
    const label = kind === 'ctrl' ? 'Ctrl' : 'Alt';
    const next = !armed[kind];
    setArmed({ ...armed, [kind]: next });
    showToast(next ? `${label} set for next key` : `${label} cleared`);
  }

  function sendKey(key: KbdKey, event: MouseEvent<HTMLButtonElement>): void {
    // Helper taps keep (or restore) the terminal textarea focus; the
    // button's mousedown is prevented so the virtual keyboard stays open.
    focusTerminal();
    if (key === 'Ctrl' || key === 'Alt') {
      toggleModifier(key === 'Ctrl' ? 'ctrl' : 'alt');
      return;
    }

    const handle = inputHandle.current;
    if (handle === null) {
      consumeArmed();
      return;
    }
    if (key === 'Esc') {
      handle.send('\x1b');
      consumeArmed();
      return;
    }
    if (key === 'Tab') {
      handle.send('\t');
      consumeArmed();
      return;
    }
    const letter = ARROW_LETTERS[key];
    if (letter !== undefined) {
      const ctrl = armed.ctrl || physical.current.ctrl || event.ctrlKey;
      const alt = armed.alt || physical.current.alt || event.altKey;
      // CSI sequences: plain (A), ctrl (1;5), alt (1;3), ctrl+alt (1;7).
      let sequence: string;
      if (ctrl && alt) {
        sequence = `\x1b[1;7${letter}`;
      } else if (ctrl) {
        sequence = `\x1b[1;5${letter}`;
      } else if (alt) {
        sequence = `\x1b[1;3${letter}`;
      } else {
        sequence = `\x1b[${letter}`;
      }
      handle.send(sequence);
      consumeArmed();
    }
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
        showToast('Clipboard access unavailable.');
        return;
      }
      const text = await clipboard.readText();
      handle.send(text);
      focusTerminal();
    } catch {
      showToast('Clipboard access denied.');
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
      <div className="kbd-bar" aria-label="Helper keys">
        {KBD_KEYS.map((key) => {
          const modifierKey = key === 'Ctrl' ? 'ctrl' : key === 'Alt' ? 'alt' : null;
          return (
            <button
              key={key}
              type="button"
              aria-pressed={modifierKey === null ? undefined : armed[modifierKey]}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => sendKey(key, event)}
            >
              {key}
            </button>
          );
        })}
        <button
          type="button"
          aria-label="Paste from clipboard"
          aria-busy={pastePending}
          disabled={pastePending}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void pasteFromClipboard()}
        >
          {pastePending ? 'Reading clipboard…' : 'Paste'}
        </button>
      </div>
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
