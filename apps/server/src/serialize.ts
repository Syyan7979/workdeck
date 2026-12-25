/**
 * Row → contract DTO serialization. The DB is the source of intended
 * inventory; live observations (transport, process, git, counts) are
 * computed from real queries and reported honestly per the contract —
 * `unknown` where not yet observed, never fabricated.
 */
import os from 'node:os';
import { HOST_AUTH_KINDS, type ConnectionState, type DirectoryMode, type ErrorObject, type FontPxValue, type GitInfo, type Host, type HostAuthKind, type Operation, type OperationState, type Project, type Runtime, type Terminal } from '@workdeck/shared';
import type {
  Host as HostRow,
  Operation as OperationRow,
  Project as ProjectRow,
  Terminal as TerminalRow,
} from '@workdeck/database';
import { processStateForRow } from './terminal/observe.js';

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
  const isLocal = row.kind === 'local';
  const dto: Host = {
    id: row.id,
    kind: isLocal ? 'local' : 'ssh',
    label: row.label,
    hostname: isLocal ? os.hostname() : (row.hostname ?? os.hostname()),
    connection,
    workdeckAccessEnabled: isLocal || row.workdeckAccessEnabled,
  };
  if (!isLocal) {
    if (row.port !== null) dto.port = row.port;
    if (row.username !== null) dto.username = row.username;
    if (row.authKind !== null && HOST_AUTH_KINDS.includes(row.authKind as HostAuthKind)) {
      dto.authKind = row.authKind as HostAuthKind;
    }
  }
  return dto;
}

/**
 * Terminal DTO: live observations are computed from real queries and the
 * process-observation cache (create → `starting`, attach/restart →
 * `running`, stop → `stopped`, boot reconcile → probed reality); transport
 * stays `unknown` until a byte-stream attachment exists.
 */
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
    startupCommand: row.startupCommand,
    // G1 writes only baseline font sizes; the column carries the stored value.
    fontPx: row.fontPx as FontPxValue,
    transport: 'unknown',
    process: processStateForRow(row),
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

/**
 * Operation DTO (reference contract: 202 responses and GET /operations/:id).
 * `result` is the live resource DTO for succeeded operations (the caller
 * re-reads it from the DB); `error` is the stored safe error for failed ones.
 */
export function toOperationDTO(row: OperationRow, terminal?: Terminal): Operation {
  const operation: Operation = { id: row.id, state: row.state as OperationState };
  if (row.state === 'succeeded' && row.resultRef !== null && terminal !== undefined) {
    operation.result = terminal;
  }
  if (row.state === 'failed' && row.safeError !== null) {
    operation.error = JSON.parse(row.safeError) as ErrorObject;
  }
  return operation;
}
