/**
 * Right-hand terminal pane chrome (reference `workspace()`): mobile-only
 * list button, terminal name, short cwd and the ⋮ terminal options menu
 * trigger in the header; the G1 TerminalPane for the selected terminal; the
 * mobile `.kbd-bar` (Esc/Tab/Ctrl/Alt/arrows/Paste) wired through the
 * pane's imperative send path; and the terminal-only footer (branch,
 * UTF-8, xterm, font-size selector). Keyboard/visualViewport handling
 * beyond these basics arrives in G5 — nothing here pretends to have it.
 */
import { useRef, useState } from 'react';
import type { Terminal } from '@workdeck/shared';
import Icon from '../../components/Icon';
import { showToast } from '../../components/toast';
import TerminalPane, { type TerminalInputHandle } from '../../terminal/TerminalPane';
import { shortPath } from './status';
import type { CardAnchorRect } from './TerminalCard';

export interface TerminalPaneSectionProps {
  projectId: string;
  terminal: Terminal;
  /** Mobile: the list button leaves terminal focus for the card list. */
  onExitMobileFocus: () => void;
  onMenu: (anchorRect: CardAnchorRect) => void;
  onFontMenu: (anchorRect: CardAnchorRect) => void;
}

/** Reference key set, in the reference's order. */
const KBD_KEYS = ['Esc', 'Tab', 'Ctrl', 'Alt', '↑', '↓', '←', '→', 'Paste'] as const;
type KbdKey = (typeof KBD_KEYS)[number];

const ARROW_LETTERS: Record<'↑' | '↓' | '←' | '→', string> = {
  '↑': 'A',
  '↓': 'B',
  '→': 'C',
  '←': 'D',
};

export default function TerminalPaneSection({
  projectId,
  terminal,
  onExitMobileFocus,
  onMenu,
  onFontMenu,
}: TerminalPaneSectionProps) {
  const inputHandle = useRef<TerminalInputHandle | null>(null);
  // Ctrl/Alt arm the NEXT helper key (arrows send the modified sequence);
  // combining them with the physical keyboard arrives with G5 input work.
  const [modifier, setModifier] = useState<'ctrl' | 'alt' | null>(null);

  function sendKey(key: KbdKey): void {
    if (key === 'Ctrl' || key === 'Alt') {
      const next = modifier === key.toLowerCase() ? null : (key.toLowerCase() as 'ctrl' | 'alt');
      setModifier(next);
      showToast(next === null ? `${key} cleared` : `${key} set for next key`);
      return;
    }
    const handle = inputHandle.current;
    if (key === 'Paste') {
      const clipboard = navigator.clipboard;
      if (clipboard !== undefined && clipboard !== null) {
        clipboard
          .readText()
          .then((text) => {
            if (text.length > 0) {
              handle?.send(text);
            }
          })
          .catch(() => {
            showToast("Use your keyboard's paste action.");
          });
      } else {
        showToast("Use your keyboard's paste action.");
      }
      return;
    }
    if (handle === null) {
      return;
    }
    if (key === 'Esc') {
      handle.send('\x1b');
      return;
    }
    if (key === 'Tab') {
      handle.send('\t');
      return;
    }
    const letter = ARROW_LETTERS[key];
    if (letter !== undefined) {
      // CSI sequences: plain, ctrl-modified (5) and alt-modified (3).
      handle.send(modifier === 'ctrl' ? `\x1b[1;5${letter}` : modifier === 'alt' ? `\x1b[1;3${letter}` : `\x1b[${letter}`);
      if (modifier !== null) {
        setModifier(null);
      }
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
      <TerminalPane projectId={projectId} terminal={terminal} inputHandle={inputHandle} />
      <div className="kbd-bar" aria-label="Helper keys">
        {KBD_KEYS.map((key) => (
          <button key={key} type="button" onClick={() => sendKey(key)}>
            {key}
          </button>
        ))}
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
