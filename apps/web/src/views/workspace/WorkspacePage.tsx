/**
 * Project workspace (reference `workspace()`/`top(p)` in project mode):
 * the fixed 258px sidebar with real terminal cards from useProject, the
 * terminal pane for the selected terminal, the new-terminal modal, the
 * stop/restart/delete/rename lifecycle through the real 202-Operation
 * mutations, the reference's ≤680px mobile flow (list ↔ focused terminal
 * via the UI store), the real activity drawer and the G4A artifact drawer
 * over the live artifact API.
 */
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router';
import {
  FONT_SIZES,
  type Activity,
  type FontSize,
  type Project,
  type Terminal,
} from '@workdeck/shared';
import { ApiError, type HostAuthKind } from '../../api/client';
import {
  useActivityEvents,
  useArtifacts,
  useDeleteTerminal,
  useDisconnectHost,
  useMarkActivityRead,
  usePreferences,
  useProject,
  useRestartTerminal,
  useStopTerminal,
  useUpdateProject,
  useUpdateTerminal,
} from '../../api/hooks';
import * as hooksModule from '../../api/hooks';
import ConfirmDialog from '../../components/ConfirmDialog';
import Icon from '../../components/Icon';
import Menu from '../../components/Menu';
import ModalShell from '../../components/ModalShell';
import { showToast } from '../../components/toast';
import { useUiStore } from '../../store/ui';
import NewTerminalModal from './NewTerminalModal';
import { connectionColor, headerCount, hostLine, shortPath } from './status';
import TerminalCard, { type CardAnchorRect } from './TerminalCard';
import TerminalPaneSection from './TerminalPaneSection';
import ActivityDrawer from './ActivityDrawer';
import ArtifactsDrawer from './ArtifactsDrawer';
import HostReconnectDialog from './HostReconnectDialog';
import { useMediaQuery } from './useMediaQuery';
import SessionsRail from './SessionsRail';

// Keep older hook mocks (that predate reconnect) usable while still calling
// the real invalidation helper in production and in updated tests.
let useWorkspaceReconnectInvalidation: () => (projectId: string) => void = () =>
  () => undefined;
try {
  const candidate = (
    hooksModule as { useInvalidateAfterReconnect?: () => (projectId: string) => void }
  ).useInvalidateAfterReconnect;
  if (typeof candidate === 'function') {
    useWorkspaceReconnectInvalidation = candidate;
  }
} catch {
  // Older partial hook mocks throw on unknown namespace reads; keep the no-op.
}

interface TerminalMenuState {
  terminal: Terminal;
  anchorRect: CardAnchorRect;
}

interface FontMenuState {
  anchorRect: CardAnchorRect;
}

type ConfirmKind = 'stop' | 'restart' | 'delete';
type BulkTerminalAction = 'stop' | 'restart';

interface ConfirmState {
  kind: ConfirmKind;
  terminal: Terminal;
}

interface RenameState {
  terminal: Terminal;
  name: string;
}

/** Safe failure surface for lifecycle mutations (server message, no fake OK). */
function failureToast(action: string, error: unknown): void {
  showToast(error instanceof ApiError ? `${action} failed: ${error.message}` : `${action} failed.`);
}

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  task: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= values.length) return;
        results[index] = await task(values[index] as T);
      }
    }),
  );
  return results;
}

export default function WorkspacePage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const projectId = id === undefined ? null : id;
  const detail = useProject(projectId);
  const preferencesQuery = usePreferences();
  const isMobile = useMediaQuery('(max-width: 680px)');

  const mobileTerminalFocus = useUiStore((state) => state.workspace.mobileTerminalFocus);
  const newTerminalOpen = useUiStore((state) => state.workspace.newTerminalOpen);
  const setNewTerminalOpen = useUiStore((state) => state.setNewTerminalOpen);
  const setSettingsOpen = useUiStore((state) => state.setSettingsOpen);
  const activityOpen = useUiStore((state) => state.workspace.activityOpen);
  const setActivityOpen = useUiStore((state) => state.setActivityOpen);
  const artifactsOpen = useUiStore((state) => state.workspace.artifactsOpen);
  const openArtifacts = useUiStore((state) => state.openArtifacts);
  const closeArtifacts = useUiStore((state) => state.closeArtifacts);
  const setMobileTerminalFocus = useUiStore((state) => state.setMobileTerminalFocus);

  const invalidateAfterReconnect = useWorkspaceReconnectInvalidation();
  const updateProject = useUpdateProject();
  const updateTerminal = useUpdateTerminal();
  const stopTerminal = useStopTerminal();
  const restartTerminal = useRestartTerminal();
  const deleteTerminal = useDeleteTerminal();
  const disconnectHost = useDisconnectHost();
  const artifactsQuery = useArtifacts(projectId);
  const markActivityRead = useMarkActivityRead();
  useActivityEvents(projectId, true, preferencesQuery.data?.sounds === true);
  const [terminalFocusRequest, setTerminalFocusRequest] = useState<{ terminalId: string; sequence: number } | null>(null);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const terminalFocusSequence = useRef(0);

  // Navigating to another project (or away) dismisses the temporary drawer.
  useEffect(() => {
    closeArtifacts();
    return () => {
      closeArtifacts();
    };
  }, [projectId, closeArtifacts]);

  // Push/activity deep links: /projects/:id?terminal=:tid&event=:eventId or
  // /projects/:id?artifact=:tid|all&event=:eventId (plus artifact without
  // event). Process exactly once after the authenticated project loads, then
  // replace to /projects/:id so the query cannot re-trigger.
  const searchParams = new URLSearchParams(location.search);
  const deepLinkEventId = searchParams.get('event');
  const deepLinkArtifact = searchParams.get('artifact');
  const deepLinkKey =
    projectId === null
      ? null
      : `${projectId}|${deepLinkEventId ?? ''}|${deepLinkArtifact ?? ''}|${location.search}`;
  const processedDeepLink = useRef<string | null>(null);
  const processedRailFocusIntent = useRef<string | null>(null);
  const hasRailFocusIntent =
    (location.state as { focusSelectedTerminal?: unknown } | null)?.focusSelectedTerminal === true;
  useEffect(() => {
    if (!hasRailFocusIntent || projectId === null) {
      return;
    }
    if (detail.data === undefined && !detail.isError) {
      return;
    }
    const intentKey = `${projectId}|${location.key}`;
    if (processedRailFocusIntent.current === intentKey) {
      return;
    }
    processedRailFocusIntent.current = intentKey;
    const terminals = detail.data?.terminals ?? [];
    const selectedId = detail.data?.project.selectedTerminalId;
    const selectedTerminal = terminals.find((terminal) => terminal.id === selectedId) ?? terminals[0];
    if (!isMobile && selectedTerminal !== undefined) {
      terminalFocusSequence.current += 1;
      setTerminalFocusRequest({
        terminalId: selectedTerminal.id,
        sequence: terminalFocusSequence.current,
      });
    }
    navigate(location.pathname, { replace: true, state: null });
  }, [
    detail.data,
    detail.isError,
    hasRailFocusIntent,
    isMobile,
    location.key,
    location.pathname,
    navigate,
    projectId,
  ]);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasProjectData = detail.data !== undefined;
  const reportedBackgroundError = useRef<unknown>(null);
  useEffect(() => {
    if (hasProjectData && detail.isError) {
      const marker = detail.error ?? 'background-refetch-error';
      if (reportedBackgroundError.current !== marker) {
        reportedBackgroundError.current = marker;
        showToast('Could not refresh this project. Showing the last loaded state.');
      }
      return;
    }
    if (!detail.isError) {
      reportedBackgroundError.current = null;
    }
  }, [hasProjectData, detail.isError, detail.error]);
  useEffect(() => {
    if (projectId === null || !hasProjectData || detail.data === undefined) {
      return;
    }
    if (deepLinkEventId === null && deepLinkArtifact === null) {
      // URL cleanup completed: allow a later push tap to process fresh.
      processedDeepLink.current = null;
      return;
    }
    if (deepLinkKey === null || processedDeepLink.current === deepLinkKey) {
      return;
    }
    processedDeepLink.current = deepLinkKey;
    const linkedProject = detail.data.project;
    const projectTerminals = detail.data.terminals;

    const finishDeepLink = () => {
      if (!mountedRef.current) {
        return;
      }
      navigate(`/projects/${encodeURIComponent(projectId)}`, { replace: true });
    };

    const runDeepLink = async () => {
      try {
        if (deepLinkEventId !== null) {
          let activity: Activity | null = null;
          try {
            activity = await markActivityRead.mutateAsync({
              projectId,
              eventId: deepLinkEventId,
            });
          } catch (error) {
            if (!mountedRef.current) return;
            showToast(
              error instanceof ApiError
                ? `Notification could not be opened: ${error.message}`
                : 'Notification could not be opened.',
            );
            return;
          }
          if (!mountedRef.current) return;
          if (activity === null) {
            showToast('This notification is no longer available.');
            return;
          }
          if (activity.projectId !== projectId) {
            showToast('This notification belongs to another project.');
            return;
          }
          if (activity.kind === 'artifacts_available') {
            // Artifact notifications open the drawer scoped to the source
            // terminal (or project-wide) without focusing a shell.
            openArtifacts(activity.terminalId ?? 'all');
          } else if (activity.terminalId === null) {
            showToast('This activity is not associated with a terminal.');
          } else {
            const terminal = projectTerminals.find(
              (candidate) => candidate.id === activity.terminalId,
            );
            if (terminal === undefined) {
              showToast('This terminal is no longer available.');
            } else {
              closeArtifacts();
              setActivityOpen(false);
              setMobileTerminalFocus(true);
              if (terminal.id !== linkedProject.selectedTerminalId) {
                updateProject.mutate(
                  { projectId: linkedProject.id, body: { selectedTerminalId: terminal.id } },
                  { onError: (error) => failureToast('Selection', error) },
                );
              }
            }
          }
        } else if (deepLinkArtifact !== null) {
          if (deepLinkArtifact === 'all') {
            openArtifacts('all');
          } else {
            const terminal = projectTerminals.find(
              (candidate) => candidate.id === deepLinkArtifact,
            );
            if (terminal === undefined) {
              showToast('This artifact scope is no longer available.');
            } else {
              openArtifacts(terminal.id);
            }
          }
        }
      } finally {
        finishDeepLink();
      }
    };
    void runDeepLink();
    // Primitive identities only: a mark-read invalidation refetches detail
    // without cancelling or re-triggering the deep link.
  }, [
    hasProjectData,
    deepLinkArtifact,
    deepLinkEventId,
    deepLinkKey,
    location.search,
    projectId,
  ]);

  const [terminalMenu, setTerminalMenu] = useState<TerminalMenuState | null>(null);
  const [bulkTerminalAction, setBulkTerminalAction] = useState<BulkTerminalAction | null>(null);
  const [bulkTerminalsRunning, setBulkTerminalsRunning] = useState(false);
  const [fontMenu, setFontMenu] = useState<FontMenuState | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [rename, setRename] = useState<RenameState | null>(null);
  const [reconnectTarget, setReconnectTarget] = useState<{
    hostId: string;
    hostLabel: string;
    hostname: string | undefined;
    port: number | undefined;
    username: string | undefined;
    authKind: HostAuthKind | undefined;
  } | null>(null);
  const [reconnectEpoch, setReconnectEpoch] = useState(0);
  const [disconnectConfirm, setDisconnectConfirm] = useState(false);
  const disconnectInFlight = useRef(false);

  if (detail.data === undefined) {
    if (detail.isError) {
      return (
        <div className="layout">
          <main className="workspace">
            <div className="activity-empty">This project could not be loaded.</div>
          </main>
        </div>
      );
    }
    return (
      <div className="layout">
        <main className="workspace">
          <div className="activity-empty">Loading…</div>
        </main>
      </div>
    );
  }

  const project: Project = detail.data.project;
  const terminals: Terminal[] = detail.data.terminals;

  // The server's selection is the truth; a dangling/absent selection falls
  // back to the first card for display (the reference's behavior).
  const selectedId =
    project.selectedTerminalId !== null && terminals.some((terminal) => terminal.id === project.selectedTerminalId)
      ? project.selectedTerminalId
      : (terminals[0]?.id ?? null);
  const selected = terminals.find((terminal) => terminal.id === selectedId) ?? null;
  const working = terminals.filter((terminal) => terminal.activity === 'working').length;

  async function executeBulkTerminalAction(): Promise<void> {
    if (bulkTerminalAction === null || bulkTerminalsRunning) return;
    const action = bulkTerminalAction;
    const targets = action === 'stop'
      ? terminals.filter((terminal) => terminal.process !== 'stopped')
      : terminals;
    const skipped = terminals.length - targets.length;
    setBulkTerminalAction(null);
    setBulkTerminalsRunning(true);
    const results = await mapWithConcurrency(targets, 3, async (terminal) => {
      try {
        const variables = { projectId: project.id, terminalId: terminal.id };
        if (action === 'stop') {
          await stopTerminal.mutateAsync(variables);
        } else {
          await restartTerminal.mutateAsync(variables);
        }
        return { terminal, error: null as string | null };
      } catch (error) {
        return {
          terminal,
          error: error instanceof Error && error.message.length > 0 ? error.message : 'Request failed.',
        };
      }
    });
    const succeeded = results.filter((result) => result.error === null).length;
    const failures = results.filter((result) => result.error !== null);
    showToast(
      `${action === 'stop' ? 'Stop all' : 'Restart all'} for ${project.name} finished: ` +
        `${succeeded} succeeded, ${failures.length} failed, ${skipped} skipped.` +
        (failures.length > 0
          ? ` Failures: ${failures.map(({ terminal, error }) => `${terminal.name}: ${error}`).join('; ')}`
          : ''),
    );
    setBulkTerminalsRunning(false);
  }

  function handleBack(): void {
    if (artifactsOpen) {
      closeArtifacts();
      return;
    }
    if (isMobile && mobileTerminalFocus && selected !== null) {
      setMobileTerminalFocus(false);
      return;
    }
    navigate('/');
  }

  function handleSelect(terminal: Terminal): void {
    closeArtifacts();
    terminalFocusSequence.current += 1;
    setTerminalFocusRequest({ terminalId: terminal.id, sequence: terminalFocusSequence.current });
    // Selecting enters terminal focus; the CSS gates it to ≤680px.
    setMobileTerminalFocus(true);
    if (terminal.id !== project.selectedTerminalId) {
      updateProject.mutate(
        { projectId: project.id, body: { selectedTerminalId: terminal.id } },
        { onError: (error) => failureToast('Selection', error) },
      );
    }
  }

  function handleActivitySelect(event: Activity): void {
    setNotificationsOpen(false);
    if (event.kind === 'artifacts_available') {
      openArtifacts(event.terminalId ?? 'all');
      return;
    }
    setActivityOpen(false);
    if (event.terminalId === null) {
      showToast('This activity is not associated with a terminal.');
      return;
    }
    const terminal = terminals.find((candidate) => candidate.id === event.terminalId);
    if (terminal === undefined) {
      showToast('This terminal is no longer available.');
      return;
    }
    handleSelect(terminal);
  }

  function handleHeaderArtifacts(): void {
    setNotificationsOpen(false);
    if (artifactsOpen) {
      closeArtifacts();
    } else {
      openArtifacts('all');
    }
  }

  function handleOpenArtifactTerminal(terminalId: string): void {
    const terminal = terminals.find((candidate) => candidate.id === terminalId);
    if (terminal === undefined) {
      showToast('This terminal is no longer available.');
      return;
    }
    closeArtifacts();
    handleSelect(terminal);
  }

  function copyDirectory(terminal: Terminal): void {
    setTerminalMenu(null);
    const clipboard = navigator.clipboard;
    if (clipboard !== undefined && clipboard !== null) {
      clipboard
        .writeText(terminal.cwd)
        .then(() => showToast('Directory copied'))
        .catch(() => showToast(terminal.cwd));
    } else {
      showToast(terminal.cwd);
    }
  }

  function handleConfirm(): void {
    if (confirm === null) {
      return;
    }
    const { kind, terminal } = confirm;
    setConfirm(null);
    if (kind === 'stop') {
      stopTerminal.mutate(
        { projectId: project.id, terminalId: terminal.id },
        { onError: (error) => failureToast('Stop', error) },
      );
    } else if (kind === 'restart') {
      restartTerminal.mutate(
        { projectId: project.id, terminalId: terminal.id },
        { onError: (error) => failureToast('Restart', error) },
      );
    } else {
      // The server's response performs the selection fix-up (a deleted
      // terminal can no longer be selected); the refetch reflects it.
      deleteTerminal.mutate(
        { projectId: project.id, terminalId: terminal.id },
        { onError: (error) => failureToast('Delete', error) },
      );
    }
  }

  function handleFont(fontPx: FontSize): void {
    setFontMenu(null);
    if (selected === null || fontPx === selected.fontPx) {
      return;
    }
    updateTerminal.mutate(
      { projectId: project.id, terminalId: selected.id, body: { fontPx } },
      { onError: (error) => failureToast('Font change', error) },
    );
  }

  function handleRenameSave(): void {
    if (rename === null) {
      return;
    }
    const name = rename.name.trim();
    if (name.length === 0) {
      return;
    }
    updateTerminal.mutate(
      { projectId: project.id, terminalId: rename.terminal.id, body: { name } },
      {
        onSuccess: () => showToast('Renamed'),
        onError: (error) => failureToast('Rename', error),
      },
    );
    setRename(null);
  }

  function handleTerminalCreated(): void {
    setNewTerminalOpen(false);
    // Mirrors the reference's createTerminal → selectTerminal: the new
    // pane is the focus (CSS gates the flag to mobile widths).
    setMobileTerminalFocus(true);
    showToast('Terminal created');
  }

  function openHostReconnect(host: Project['host']): void {
    const sshHost = host as Project['host'] & { authKind?: HostAuthKind | undefined };
    setReconnectTarget({
      hostId: sshHost.id,
      hostLabel: sshHost.label,
      hostname: sshHost.hostname,
      port: sshHost.port,
      username: sshHost.username,
      authKind: sshHost.authKind,
    });
  }

  function handleHostReconnected(): void {
    // Refresh the authoritative host/project state once, then remount the
    // terminal pane by epoch so it requests a fresh attach ticket and
    // reattaches to the existing remote tmux session.
    invalidateAfterReconnect(project.id);
    setReconnectTarget(null);
    setReconnectEpoch((epoch) => epoch + 1);
    showToast('SSH host reconnected');
  }

  function handleHostDisconnect(): void {
    if (project.host.kind !== 'ssh' || disconnectHost.isPending || disconnectInFlight.current) return;
    disconnectInFlight.current = true;
    disconnectHost.mutate(
      { hostId: project.host.id },
      {
        onSuccess: () => {
          disconnectInFlight.current = false;
          setDisconnectConfirm(false);
          showToast('Workdeck SSH access disconnected');
        },
        onError: (error) => {
          disconnectInFlight.current = false;
          failureToast('Disconnect', error);
        },
      },
    );
  }

  const artifactCount = artifactsQuery.data?.totalCount ?? artifactsQuery.data?.items.length ?? 0;
  const countsByTerminal = artifactsQuery.data?.countsByTerminal ?? {};
  const unread = project.unreadCount;

  return (
    <div className="layout">
      <header className="topbar">
        <div className="row grow">
          <button type="button" className="icon ghost home-nav-button" aria-label="Home" title="Home" onClick={handleBack}>
            <Icon name="home" />
          </button>
          <span className="desktop-only">
            <Icon name="terminal" className="workspace-terminal-icon" />
          </span>
          <span className="project-name">{project.name}</span>
        </div>
        <div className="row">
          <span className="host row">
            <span className={`dot ${connectionColor(project.host.connection)}`} />
            {hostLine(project.host)}
          </span>
          {project.host.kind === 'ssh' && !project.host.workdeckAccessEnabled ? (
            <button
              type="button"
              className="ghost header-icon reconnect-host-trigger"
              aria-label="Connect SSH host"
              title="Connect SSH host"
              onClick={() => openHostReconnect(project.host)}
            >
              <Icon name="reset" />
            </button>
          ) : project.host.kind === 'ssh' && project.host.connection === 'connected' ? (
            <button
              type="button"
              className="ghost header-icon reconnect-host-trigger"
              aria-label="Disconnect SSH host"
              title="Disconnect SSH host"
              disabled={disconnectHost.isPending}
              onClick={() => setDisconnectConfirm(true)}
            >
              <Icon name="reset" />
            </button>
          ) : project.host.kind === 'ssh' ? (
            <button
              type="button"
              className="ghost header-icon reconnect-host-trigger"
              aria-label="Reconnect SSH host"
              title="Reconnect SSH host"
              onClick={() => openHostReconnect(project.host)}
            >
              <Icon name="reset" />
            </button>
          ) : null}
          <div className="artifacts-anchor">
            <button
              type="button"
              className="ghost header-icon artifact-trigger"
              title={`Artifacts · ${artifactCount}`}
              aria-label={`Project artifacts, ${artifactCount} file${artifactCount === 1 ? '' : 's'}`}
              aria-expanded={artifactsOpen}
              aria-haspopup="dialog"
              onClick={handleHeaderArtifacts}
            >
              <Icon name="folder" />
              {artifactCount > 0 ? <span className="header-count" aria-hidden="true">{headerCount(artifactCount)}</span> : null}
            </button>
          </div>
          <div className="notifications-anchor">
            <button
              type="button"
              className="ghost header-icon activity-trigger"
              title="Project activity"
              aria-label={`Project activity, ${unread} unread`}
              aria-expanded={notificationsOpen || activityOpen}
              aria-haspopup="dialog"
              onClick={() => {
                if (activityOpen) setActivityOpen(false);
                if (artifactsOpen) closeArtifacts();
                setNotificationsOpen((open) => !open);
              }}
            >
              <Icon name="bell" />
              {unread > 0 ? <span className="header-count" aria-hidden="true">{headerCount(unread)}</span> : null}
            </button>
            {notificationsOpen ? (
              <ActivityDrawer
                projectId={project.id}
                terminals={terminals}
                mode="popover"
                onClose={() => setNotificationsOpen(false)}
                onOpenFullView={() => {
                  setNotificationsOpen(false);
                  setActivityOpen(true);
                }}
                onSelect={handleActivitySelect}
              />
            ) : null}
          </div>
          <button
            type="button"
            className="icon ghost"
            aria-label="Settings"
            title="Settings"
            onClick={() => setSettingsOpen(true)}
          >
            <Icon name="settings" />
          </button>
        </div>
      </header>
      <main className={mobileTerminalFocus && selected !== null ? 'workspace mobile-terminal' : 'workspace'}>
        {!isMobile ? <SessionsRail currentProjectId={project.id} /> : null}
        <aside className="sidebar">
          <div className="sidebar-heading sidebar-heading-with-actions">
            <span>TERMINALS</span>
            <span className="sidebar-heading-actions">
              <button
                type="button"
                className="sidebar-bulk-action sidebar-bulk-action-restart"
                aria-label={`Restart all terminals in ${project.name}`}
                title={`Restart all terminals in ${project.name}`}
                disabled={terminals.length === 0 || bulkTerminalsRunning ||
                  (project.host.kind === 'ssh' && project.host.connection !== 'connected')}
                onClick={() => setBulkTerminalAction('restart')}
              >
                <Icon name="reset" />
              </button>
              <button
                type="button"
                className="sidebar-bulk-action sidebar-bulk-action-stop"
                aria-label={`Stop all terminals in ${project.name}`}
                title={`Stop all terminals in ${project.name}`}
                disabled={terminals.length === 0 || bulkTerminalsRunning ||
                  (project.host.kind === 'ssh' && project.host.connection !== 'connected')}
                onClick={() => setBulkTerminalAction('stop')}
              >
                <Icon name="stop" />
              </button>
              <span
                className="sidebar-terminal-count"
                role="status"
                aria-label={`${terminals.length} terminals`}
              >
                {terminals.length}
              </span>
            </span>
          </div>
          {bulkTerminalsRunning ? <div className="sidebar-bulk-status" role="status">Applying action to {project.name} terminals…</div> : null}
          <button type="button" className="new-terminal primary" onClick={() => setNewTerminalOpen(true)}>
            <Icon name="plus" />
            New terminal
          </button>
          <div className="terminal-list">
            {terminals.length > 0 ? (
              terminals.map((terminal) => (
                <TerminalCard
                  key={terminal.id}
                  terminal={terminal}
                  selected={terminal.id === selectedId}
                  artifactCount={countsByTerminal[terminal.id] ?? 0}
                  onSelect={() => handleSelect(terminal)}
                  onArtifacts={() => openArtifacts(terminal.id)}
                  onMenu={(anchorRect) => setTerminalMenu({ terminal, anchorRect })}
                />
              ))
            ) : (
              <div className="empty-list">No terminals yet</div>
            )}
          </div>
          <div className="sidebar-summary">
            {terminals.length} terminal{terminals.length === 1 ? '' : 's'}
            {working > 0 ? ` · ${working} working` : ''}
          </div>
        </aside>
        {selected !== null ? (
          <TerminalPaneSection
            projectId={project.id}
            terminal={selected}
            focusRequest={terminalFocusRequest}
            onExitMobileFocus={() => setMobileTerminalFocus(false)}
            onMenu={(anchorRect) => setTerminalMenu({ terminal: selected, anchorRect })}
            onFontMenu={(anchorRect) => setFontMenu({ anchorRect })}
            reconnectEpoch={project.host.kind === 'ssh' ? reconnectEpoch : undefined}
            onRestartTerminal={() => setConfirm({ kind: 'restart', terminal: selected })}
            hostConnected={project.host.kind === 'local' || project.host.connection === 'connected'}
            workdeckAccessEnabled={project.host.kind === 'local' || project.host.workdeckAccessEnabled}
          />
        ) : (
          <section className="empty-workspace">
            <div>
              <div className="empty-icon">
                <Icon name="terminal" />
              </div>
              <h2>No terminals yet</h2>
              <p>Create a terminal to start working on this project.</p>
              <button type="button" className="primary" onClick={() => setNewTerminalOpen(true)}>
                <Icon name="plus" />
                Create terminal
              </button>
              <div className="source-root mono">{shortPath(project.rootPath)}</div>
              <span
                className={`status ${project.git.available && project.git.isRepo ? 'green' : 'gray'}`}
              >
                <span className="dot" />
                {!project.git.available
                  ? 'Git not available'
                  : project.git.isRepo
                    ? 'Git repository detected'
                    : 'Not a Git repository'}
              </span>
            </div>
          </section>
        )}
        {activityOpen ? (
          <ActivityDrawer
            projectId={project.id}
            terminals={terminals}
            onClose={() => setActivityOpen(false)}
            onSelect={handleActivitySelect}
          />
        ) : null}
        {artifactsOpen ? (
          <ArtifactsDrawer
            projectId={project.id}
            projectName={project.name}
            terminals={terminals}
            onClose={closeArtifacts}
            onOpenTerminal={handleOpenArtifactTerminal}
          />
        ) : null}
      </main>
      {terminalMenu !== null ? (
        <Menu
          anchorRect={terminalMenu.anchorRect}
          onClose={() => setTerminalMenu(null)}
          aria-label="Terminal options"
        >
          <button
            type="button"
            onClick={() => {
              setRename({ terminal: terminalMenu.terminal, name: terminalMenu.terminal.name });
              setTerminalMenu(null);
            }}
          >
            <Icon name="edit" />
            Rename terminal
          </button>
          <button type="button" onClick={() => copyDirectory(terminalMenu.terminal)}>
            <Icon name="copy" />
            Copy directory
          </button>
          {project.host.kind === 'ssh' ? (
            <button
              type="button"
              onClick={() => {
                setTerminalMenu(null);
                openHostReconnect(project.host);
              }}
            >
              <Icon name="reset" />
              Reconnect SSH host
            </button>
          ) : null}
          {terminalMenu.terminal.process === 'stopped' ? (
            <button
              type="button"
              onClick={() => {
                setConfirm({ kind: 'restart', terminal: terminalMenu.terminal });
                setTerminalMenu(null);
              }}
            >
              <Icon name="play" />
              Restart terminal
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setConfirm({ kind: 'stop', terminal: terminalMenu.terminal });
                setTerminalMenu(null);
              }}
            >
              <Icon name="stop" />
              Stop terminal
            </button>
          )}
          <button
            type="button"
            className="danger"
            onClick={() => {
              setConfirm({ kind: 'delete', terminal: terminalMenu.terminal });
              setTerminalMenu(null);
            }}
          >
            <Icon name="trash" />
            Delete terminal
          </button>
        </Menu>
      ) : null}
      {fontMenu !== null && selected !== null ? (
        <div className="wd-font-menu">
          <Menu
            anchorRect={fontMenu.anchorRect}
            onClose={() => setFontMenu(null)}
            aria-label="Terminal font size"
          >
            <div className="menu-caption">Font size</div>
            {FONT_SIZES.map((fontPx) => (
              <button
                key={fontPx}
                type="button"
                className={fontPx === selected.fontPx ? 'current-font' : ''}
                onClick={() => handleFont(fontPx)}
              >
                <span className="grow">{fontPx}px</span>
                {fontPx === selected.fontPx ? <Icon name="check" /> : null}
              </button>
            ))}
          </Menu>
        </div>
      ) : null}
      {confirm !== null ? (
        <ConfirmDialog
          title={`${
            confirm.kind === 'stop' ? 'Stop' : confirm.kind === 'restart' ? 'Restart' : 'Delete'
          } ${confirm.terminal.name}?`}
          detail={
            confirm.kind === 'stop'
              ? 'This stops the terminal process. Its configuration and worktree are preserved.'
              : confirm.kind === 'restart'
                ? 'Restart the terminal process using its saved configuration.'
                : 'Remove this terminal configuration. The Git branch and directory are not deleted.'
          }
          onConfirm={handleConfirm}
          onClose={() => setConfirm(null)}
        />
      ) : null}
      {bulkTerminalAction !== null ? (
        <ConfirmDialog
          title={`${bulkTerminalAction === 'stop' ? 'Stop' : 'Restart'} all terminals in ${project.name}?`}
          detail={
            `This affects only ${terminals.length} terminal${terminals.length === 1 ? '' : 's'} in ${project.name}. ` +
            'The action can interrupt work.' +
            (bulkTerminalAction === 'stop' ? ' Already stopped terminals will be skipped.' : '')
          }
          confirmLabel={bulkTerminalAction === 'stop' ? 'Stop all' : 'Restart all'}
          onConfirm={() => void executeBulkTerminalAction()}
          onClose={() => setBulkTerminalAction(null)}
        />
      ) : null}
      {rename !== null ? (
        <ModalShell
          title="Rename terminal"
          onClose={() => setRename(null)}
          foot={
            <>
              <button type="button" className="ghost" onClick={() => setRename(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="primary"
                disabled={rename.name.trim().length === 0}
                onClick={handleRenameSave}
              >
                Save
              </button>
            </>
          }
        >
          <div className="field">
            <label htmlFor="wd-rename-name">Name</label>
            <input
              id="wd-rename-name"
              value={rename.name}
              autoComplete="off"
              onChange={(event) =>
                setRename((previous) => (previous === null ? previous : { ...previous, name: event.target.value }))
              }
            />
          </div>
        </ModalShell>
      ) : null}
      {newTerminalOpen ? (
        <NewTerminalModal
          project={project}
          workdeckAccessEnabled={project.host.kind === 'local' || project.host.workdeckAccessEnabled}
          onClose={() => setNewTerminalOpen(false)}
          onCreated={handleTerminalCreated}
        />
      ) : null}
      {reconnectTarget !== null && project.host.kind === 'ssh' ? (
        <HostReconnectDialog
          hostId={reconnectTarget.hostId}
          hostLabel={reconnectTarget.hostLabel}
          hostname={reconnectTarget.hostname}
          port={reconnectTarget.port}
          username={reconnectTarget.username}
          authKind={reconnectTarget.authKind}
          onTargetUpdated={() => invalidateAfterReconnect(project.id)}
          onClose={() => setReconnectTarget(null)}
          onReconnected={handleHostReconnected}
        />
      ) : null}
      {disconnectConfirm ? (
        <ConfirmDialog
          title="Disconnect SSH host?"
          detail="All active Workdeck terminal attachments will close. Remote tmux sessions keep running and can be reattached after you Connect the host."
          confirmLabel={disconnectHost.isPending ? 'Disconnecting…' : 'Disconnect'}
          onConfirm={handleHostDisconnect}
          onClose={() => {
            if (!disconnectHost.isPending && !disconnectInFlight.current) setDisconnectConfirm(false);
          }}
        />
      ) : null}
    </div>
  );
}
