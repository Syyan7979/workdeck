/**
 * Terminal card (reference `card()`): status dot with the reference's color
 * semantics applied to the server's REAL process/activity observations,
 * name, unread badge (hidden at zero), branch or short cwd, runtime label,
 * the per-terminal artifact access control (always clickable, including a
 * zero count) and the ⋮ terminal menu.
 */
import type { Terminal } from '@workdeck/shared';
import Icon from '../../components/Icon';
import { runtimeLabel, shortPath, terminalStatus } from './status';

/** Rectangle subset used to anchor the shared context Menu. */
export interface CardAnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface TerminalCardProps {
  terminal: Terminal;
  selected: boolean;
  /** Real per-terminal count from GET /projects/:id/artifacts countsByTerminal. */
  artifactCount?: number;
  accessDisabled?: boolean | undefined;
  onSelect: () => void;
  onArtifacts?: () => void;
  onMenu: (anchorRect: CardAnchorRect) => void;
}

export default function TerminalCard({
  terminal,
  selected,
  artifactCount = 0,
  accessDisabled = false,
  onSelect,
  onArtifacts,
  onMenu,
}: TerminalCardProps) {
  const status = terminalStatus(terminal);
  return (
    <div
      className={selected ? 'terminal-card selected' : 'terminal-card'}
      tabIndex={0}
      role="button"
      aria-label={`Terminal ${terminal.name}`}
      aria-disabled={accessDisabled}
      onClick={() => {
        if (!accessDisabled) onSelect();
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) {
          return;
        }
        if (!accessDisabled && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          onSelect();
        }
      }}
    >
      <div className="row">
        <span className={`dot ${status.color}`} />
        <span className="name grow truncate">{terminal.name}</span>
        {terminal.unreadCount > 0 ? (
          <span className="badge" title={`${terminal.unreadCount} unread`}>
            {terminal.unreadCount}
          </span>
        ) : null}
        <button
          type="button"
          className="dots"
          aria-label={`Terminal options for ${terminal.name}`}
          onClick={(event) => {
            event.stopPropagation();
            onMenu(event.currentTarget.getBoundingClientRect());
          }}
        >
          <Icon name="more" />
        </button>
      </div>
      <div className="row metadata truncate">
        <Icon name={terminal.branch !== null ? 'branch' : 'folder'} />
        <span className="truncate">{terminal.branch ?? shortPath(terminal.cwd)}</span>
      </div>
      <div className="row space metadata">
        <span className="truncate">{runtimeLabel(terminal)}</span>
        <span className={`status ${status.color}`}>
          <span className="dot" />
          {status.label}
        </span>
      </div>
      <button
        type="button"
        className="card-artifacts"
        aria-label={`Artifacts for ${terminal.name}`}
        onClick={(event) => {
          event.stopPropagation();
          onArtifacts?.();
        }}
      >
        <Icon name="folder" />
        <span>
          {artifactCount} artifact{artifactCount === 1 ? '' : 's'}
        </span>
      </button>
    </div>
  );
}
