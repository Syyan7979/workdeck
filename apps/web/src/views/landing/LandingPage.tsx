/**
 * Sessions landing (reference home()): the landing topbar with brand and
 * Settings, the Sessions heading, client-side search over name/path/host,
 * the single primary New session CTA and a grid of REAL project cards from
 * GET /projects. Cards open the workspace via POST /projects/:id/open; the
 * per-card ⋮ menu offers Rename (PATCH) and Delete (DELETE, with the
 * 409 TERMINAL_ACTIVE → confirmedStop=true retry). Empty states are the
 * reference's honest copy; no demo label, no fixture rows.
 */
import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import type { Project } from '@workdeck/shared';
import { ApiError } from '../../api/client';
import { useDeleteProject, useOpenProject, useProjects, useUpdateProject } from '../../api/hooks';
import ConfirmDialog from '../../components/ConfirmDialog';
import Icon from '../../components/Icon';
import Menu from '../../components/Menu';
import ModalShell from '../../components/ModalShell';
import { showToast } from '../../components/toast';
import { useUiStore, type AnchorRect } from '../../store/ui';
import NewSessionWizard from './NewSessionWizard';
import SessionCard from './SessionCard';

/** Safe server-provided message, never raw stderr. */
function safeMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return fallback;
}

interface MenuState {
  project: Project;
  anchorRect: AnchorRect;
}

interface DeleteState {
  project: Project;
  stage: 'confirm' | 'confirmStop';
}

export default function LandingPage() {
  const navigate = useNavigate();
  const query = useUiStore((state) => state.landing.query);
  const setLandingQuery = useUiStore((state) => state.setLandingQuery);
  const wizardOpen = useUiStore((state) => state.wizard.open);
  const openWizard = useUiStore((state) => state.openWizard);
  const setSettingsOpen = useUiStore((state) => state.setSettingsOpen);

  const projectsQuery = useProjects();
  const openProject = useOpenProject();
  const updateProject = useUpdateProject();
  const deletePlain = useDeleteProject(false);
  const deleteConfirmed = useDeleteProject(true);

  const [menu, setMenu] = useState<MenuState | null>(null);
  const [renaming, setRenaming] = useState<{ project: Project; name: string } | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<DeleteState | null>(null);

  const projects = projectsQuery.data ?? [];
  const needle = query.trim().toLowerCase();
  const filtered =
    needle.length === 0
      ? projects
      : projects.filter((project) =>
          `${project.name} ${project.rootPath} ${project.host.label} ${project.host.hostname ?? ''}`
            .toLowerCase()
            .includes(needle),
        );

  const open = (project: Project) => {
    if (openProject.isPending) {
      return;
    }
    openProject.mutate(project.id, {
      onSuccess: () => navigate(`/projects/${project.id}`),
      onError: (error) => showToast(safeMessage(error, 'The session could not be opened.')),
    });
  };

  const startRename = (project: Project) => {
    setMenu(null);
    setRenameError(null);
    setRenaming({ project, name: project.name });
  };

  const submitRename = () => {
    if (renaming === null || updateProject.isPending) {
      return;
    }
    const name = renaming.name.trim();
    if (name.length === 0) {
      return;
    }
    updateProject.mutate(
      { projectId: renaming.project.id, body: { name } },
      {
        onSuccess: () => {
          setRenaming(null);
          showToast('Renamed');
        },
        onError: (error) => setRenameError(safeMessage(error, 'The rename could not be saved.')),
      },
    );
  };

  const startDelete = (project: Project) => {
    setMenu(null);
    setDeleting({ project, stage: 'confirm' });
  };

  const confirmDelete = () => {
    if (deleting === null) {
      return;
    }
    const { project, stage } = deleting;
    const mutation = stage === 'confirm' ? deletePlain : deleteConfirmed;
    if (mutation.isPending) {
      return;
    }
    mutation.mutate(project.id, {
      onSuccess: () => setDeleting(null),
      onError: (error) => {
        if (error instanceof ApiError && error.code === 'TERMINAL_ACTIVE') {
          // Live session without explicit confirmation: ask again with the
          // stop-confirmation copy, then retry with confirmedStop=true.
          setDeleting({ project, stage: 'confirmStop' });
          return;
        }
        setDeleting(null);
        showToast(safeMessage(error, 'The session could not be deleted.'));
      },
    });
  };

  let gridContent: ReactNode = null;
  if (projectsQuery.error !== null) {
    gridContent = (
      <div className="error" role="alert">
        {safeMessage(projectsQuery.error, 'Sessions could not be loaded.')}
      </div>
    );
  } else if (!projectsQuery.isPending) {
    if (projects.length === 0) {
      gridContent = <div className="home-empty">No sessions yet.</div>;
    } else if (filtered.length === 0) {
      gridContent = <div className="home-empty">No matching sessions.</div>;
    } else {
      gridContent = filtered.map((project) => (
        <SessionCard
          key={project.id}
          project={project}
          onOpen={open}
          onMenu={(target, anchorRect) => setMenu({ project: target, anchorRect })}
        />
      ));
    }
  }

  return (
    <div className="layout">
      <header className="topbar landing">
        <div className="row grow">
          <div className="brand">
            <span className="brand-mark">
              <Icon name="terminal" />
            </span>
            workdeck
          </div>
        </div>
        <div className="row">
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
      <main className="home">
        <div className="home-head">
          <h1>Sessions</h1>
          <div className="home-actions">
            <div className="search">
              <Icon name="search" />
              <input
                value={query}
                placeholder="Search sessions..."
                autoComplete="off"
                aria-label="Search sessions"
                onChange={(event) => setLandingQuery(event.target.value)}
              />
            </div>
            <button type="button" className="primary" onClick={openWizard}>
              <Icon name="plus" />
              New session
            </button>
          </div>
        </div>
        <div className="session-grid">{gridContent}</div>
      </main>

      {menu !== null && (
        <Menu
          anchorRect={menu.anchorRect}
          onClose={() => setMenu(null)}
          aria-label="Session options"
        >
          <button type="button" onClick={() => startRename(menu.project)}>
            <Icon name="edit" />
            Rename session
          </button>
          <button type="button" className="danger" onClick={() => startDelete(menu.project)}>
            <Icon name="trash" />
            Delete session
          </button>
        </Menu>
      )}

      {renaming !== null && (
        <ModalShell
          title="Rename session"
          onClose={() => setRenaming(null)}
          foot={
            <>
              <button type="button" className="ghost" onClick={() => setRenaming(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="primary"
                disabled={updateProject.isPending || renaming.name.trim().length === 0}
                onClick={submitRename}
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
              value={renaming.name}
              autoFocus
              autoComplete="off"
              onChange={(event) => {
                setRenaming({ ...renaming, name: event.target.value });
                setRenameError(null);
              }}
            />
          </div>
          {renameError !== null && (
            <div className="error" role="alert">
              {renameError}
            </div>
          )}
        </ModalShell>
      )}

      {deleting !== null && (
        <ConfirmDialog
          title="Delete session?"
          detail={
            deleting.stage === 'confirm'
              ? 'Remove this workspace and its terminal configurations. Project files and Git worktrees are preserved.'
              : 'A terminal in this workspace still has a live session. Stopping it ends the running process. Project files and Git worktrees are preserved.'
          }
          onConfirm={confirmDelete}
          onClose={() => setDeleting(null)}
        />
      )}

      {wizardOpen && <NewSessionWizard />}
    </div>
  );
}
