/**
 * Presentation mapping from REAL server observations to the reference's
 * status color semantics (design/reference/v1.1/frontend/app.js `S()`).
 *
 * Colors use the original.css semantic classes plus distinct status tints;
 * labels stay honest — `Unknown` is a distinct visible outcome, never a
 * fabricated "Running". The server's process/activity fields are the truth;
 * nothing here infers state from inactivity.
 */
import type { Host, Terminal } from '@workdeck/shared';

export type StatusColor =
  | 'green'
  | 'blue'
  | 'yellow'
  | 'red'
  | 'gray'
  | 'orange'
  | 'cyan'
  | 'teal'
  | 'purple';

export interface TerminalStatusView {
  color: StatusColor;
  label: string;
}

/**
 * Terminal card status: activity signals outrank the bare process state
 * (attention states stay visible while a process runs); a stopped/errored
 * process always shows its own outcome.
 */
export function terminalStatus(terminal: Terminal): TerminalStatusView {
  if (terminal.process === 'error') {
    return { color: 'red', label: 'Error' };
  }
  if (terminal.activity === 'needs_input') {
    return { color: 'yellow', label: 'Needs input' };
  }
  if (terminal.activity === 'permission_required') {
    return { color: 'orange', label: 'Permission required' };
  }
  if (terminal.activity === 'working') {
    return { color: 'green', label: 'Working' };
  }
  if (terminal.activity === 'turn_complete') {
    return { color: 'blue', label: 'Turn complete' };
  }
  if (terminal.process === 'stopped') {
    return { color: 'gray', label: 'Stopped' };
  }
  if (terminal.process === 'starting') {
    return { color: 'cyan', label: 'Starting' };
  }
  if (terminal.process === 'running') {
    return { color: 'teal', label: 'Running' };
  }
  return { color: 'purple', label: 'Unknown' };
}

/** The reference's `short()`: /home/<user> collapses to `~`. */
export function shortPath(path: string): string {
  return path.replace(/^\/home\/[^/]+/, '~');
}

/** Card runtime label (reference runtime names). */
export function runtimeLabel(terminal: Terminal): string {
  switch (terminal.runtime) {
    case 'shell':
      return 'Shell';
    case 'claude':
      return 'Claude Code';
    case 'opencode':
      return 'OpenCode';
    case 'custom':
      return 'Custom';
  }
}

/** Dot color for the OBSERVED host connection state — never always-green. */
export function connectionColor(connection: Host['connection']): StatusColor {
  if (connection === 'connected') {
    return 'green';
  }
  if (connection === 'disconnected') {
    return 'red';
  }
  return 'gray';
}

/** Topbar host line: "Local · <machine>" / "SSH · <machine>". */
export function hostLine(host: Host): string {
  const machine = host.hostname ?? host.label;
  return `${host.kind === 'ssh' ? 'SSH' : 'Local'} · ${machine}`;
}

/** New-terminal modal summary: matches the reference's copy per host kind. */
export function hostSummary(host: Host): string {
  if (host.kind === 'ssh') {
    const machine = host.username !== undefined ? `${host.username}@${host.hostname ?? host.label}` : host.hostname ?? host.label;
    return `SSH · ${machine}`;
  }
  return 'Local machine';
}

/** Reference `headerCount` clamp: zero hides the badge, >99 shows "99+". */
export function headerCount(count: number): string {
  return count > 99 ? '99+' : String(count);
}
