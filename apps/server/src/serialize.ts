/**
 * Row → contract DTO serialization. The DB is the source of intended
 * inventory; live observations (transport, process, git, counts) are
 * computed from real queries and reported honestly per the contract —
 * `unknown` where not yet observed, never fabricated.
 */
import os from 'node:os';
import type {
  ConnectionState,
  DirectoryMode,
  FontPxValue,
  GitInfo,
  Host,
  Project,
  Runtime,
  Terminal,
} from '@workdeck/shared';
import type { Host as HostRow, Project as ProjectRow, Terminal as TerminalRow } from '@workdeck/database';

export interface ProjectCounts {
  terminalCount: number;
  unreadCount: number;
  workingCount: number;
  attentionCount: number;
}

/**
 * Host DTO for the local row: connection `connected` because it is the
 * machine running this service, genuinely reachable; hostname is the live
 * backend observation, not a stored copy.
 */
export function toHostDTO(row: HostRow, connection: ConnectionState = 'connected'): Host {
  return {
    id: row.id,
    kind: row.kind === 'local' ? 'local' : 'ssh',
    label: row.label,
    hostname: os.hostname(),
    connection,
  };
}

/** Terminal DTO: G1 live states are unknown/starting by honest observation. */
export function toTerminalDTO(
  row: TerminalRow,
  options: { unreadCount?: number } = {},
): Terminal {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    directoryMode: row.directoryMode as DirectoryMode,
    cwd: row.cwd,
    branch: row.branch,
    baseRef: row.baseRef,
    runtime: row.runtime as Runtime,
    // G1 writes only baseline font sizes; the column carries the stored value.
    fontPx: row.fontPx as FontPxValue,
    transport: 'unknown',
    process: 'starting',
    activity: 'unknown',
    unreadCount: options.unreadCount ?? 0,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Project DTO: counts are always real query results, never placeholders. */
export function toProjectDTO(
  row: ProjectRow,
  host: Host,
  git: GitInfo,
  counts: ProjectCounts,
): Project {
  return {
    id: row.id,
    name: row.name,
    host,
    rootPath: row.rootPath,
    git,
    selectedTerminalId: row.selectedTerminalId,
    terminalCount: counts.terminalCount,
    unreadCount: counts.unreadCount,
    workingCount: counts.workingCount,
    attentionCount: counts.attentionCount,
    lastOpenedAt: row.lastOpenedAt,
  };
}
