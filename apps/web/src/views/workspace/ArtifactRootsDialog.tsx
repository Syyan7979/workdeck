/**
 * Artifact discovery-root configuration dialog (G4A): lists the real
 * configured roots, scopes them to project-wide or a terminal, validates
 * changes through the artifact root API and triggers bounded discovery
 * refreshes. Root deletion only removes saved configuration; host files are
 * never deleted. No sample or mock roots exist in this component.
 */
import { useState, type FormEvent, type ReactNode } from 'react';
import type { ArtifactRoot, ArtifactRootCreateBody, Terminal } from '@workdeck/shared';
import { ApiError } from '../../api/client';
import {
  useArtifactRoots,
  useCreateArtifactRoot,
  useDeleteArtifactRoot,
  useRefreshArtifacts,
  useUpdateArtifactRoot,
} from '../../api/hooks';
import ConfirmDialog from '../../components/ConfirmDialog';
import Icon from '../../components/Icon';
import ModalShell from '../../components/ModalShell';
import { showToast } from '../../components/toast';

export interface ArtifactRootsDialogProps {
  projectId: string;
  terminals: Terminal[];
  onClose(): void;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return fallback;
}

function rootScopeLabel(root: ArtifactRoot, terminals: Terminal[]): string {
  if (root.terminalId === null) {
    return 'Project-wide';
  }
  const terminal = terminals.find((entry) => entry.id === root.terminalId);
  return terminal === undefined ? 'Removed terminal' : terminal.name;
}

export default function ArtifactRootsDialog({
  projectId,
  terminals,
  onClose,
}: ArtifactRootsDialogProps) {
  const rootsQuery = useArtifactRoots(projectId);
  const createRoot = useCreateArtifactRoot();
  const updateRoot = useUpdateArtifactRoot();
  const deleteRoot = useDeleteArtifactRoot();
  const refresh = useRefreshArtifacts();

  const [scopeId, setScopeId] = useState('');
  const [newPath, setNewPath] = useState('');
  const [newDiscovery, setNewDiscovery] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editPath, setEditPath] = useState('');
  const [editDiscovery, setEditDiscovery] = useState(true);
  const [pendingDelete, setPendingDelete] = useState<ArtifactRoot | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  function handleAdd(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const trimmed = newPath.trim();
    if (trimmed.length === 0) {
      return;
    }
    setActionError(null);
    const body: ArtifactRootCreateBody =
      scopeId === ''
        ? { path: trimmed, discoveryEnabled: newDiscovery }
        : { terminalId: scopeId, path: trimmed, discoveryEnabled: newDiscovery };
    createRoot.mutate(
      { projectId, body },
      {
        onSuccess: () => {
          setScopeId('');
          setNewPath('');
          setNewDiscovery(true);
          showToast('Artifact root added');
        },
        onError: (error: unknown) =>
          setActionError(errorMessage(error, 'The artifact root could not be added.')),
      },
    );
  }

  function beginEdit(root: ArtifactRoot): void {
    setActionError(null);
    setEditingId(root.id);
    setEditPath(root.path);
    setEditDiscovery(root.discoveryEnabled);
  }

  function handleEdit(event: FormEvent<HTMLFormElement>, rootId: string): void {
    event.preventDefault();
    const trimmed = editPath.trim();
    if (trimmed.length === 0) {
      return;
    }
    setActionError(null);
    updateRoot.mutate(
      {
        projectId,
        rootId,
        body: { path: trimmed, discoveryEnabled: editDiscovery },
      },
      {
        onSuccess: () => {
          setEditingId(null);
          showToast('Artifact root updated');
        },
        onError: (error: unknown) =>
          setActionError(errorMessage(error, 'The artifact root could not be updated.')),
      },
    );
  }

  function confirmDelete(root: ArtifactRoot): void {
    setPendingDelete(null);
    setActionError(null);
    deleteRoot.mutate(
      { projectId, rootId: root.id },
      {
        onSuccess: () => showToast('Artifact root configuration removed'),
        onError: (error: unknown) =>
          setActionError(errorMessage(error, 'The artifact root could not be removed.')),
      },
    );
  }

  function handleRefresh(): void {
    setActionError(null);
    refresh.mutate(
      { projectId },
      {
        onSuccess: () => showToast('Artifact discovery refresh finished'),
        onError: (error: unknown) =>
          setActionError(errorMessage(error, 'Artifact discovery refresh failed.')),
      },
    );
  }

  let listContent: ReactNode;
  if (rootsQuery.isError) {
    listContent = (
      <div className="error" role="alert">
        {errorMessage(rootsQuery.error, 'Artifact roots could not be loaded.')}
      </div>
    );
  } else if (rootsQuery.data === undefined) {
    listContent = <div className="activity-empty">Loading artifact roots…</div>;
  } else if (rootsQuery.data.length === 0) {
    listContent = <div className="activity-empty">No artifact roots configured.</div>;
  } else {
    listContent = rootsQuery.data.map((root) => {
      const scope = rootScopeLabel(root, terminals);
      if (editingId === root.id) {
        return (
          <form
            key={root.id}
            className="section-box"
            data-root-id={root.id}
            onSubmit={(event) => handleEdit(event, root.id)}
          >
            <div className="row space">
              <strong>{scope}</strong>
              <span className="small">Editing root</span>
            </div>
            <div className="field">
              <label htmlFor={`artifact-root-edit-path-${root.id}`}>Path</label>
              <input
                id={`artifact-root-edit-path-${root.id}`}
                aria-label="Edit root path"
                value={editPath}
                onChange={(event) => setEditPath(event.target.value)}
              />
            </div>
            <label className="row">
              <input
                type="checkbox"
                checked={editDiscovery}
                onChange={(event) => setEditDiscovery(event.target.checked)}
              />
              <span>Discovery enabled</span>
            </label>
            <div className="row">
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  setEditingId(null);
                  setActionError(null);
                }}
              >
                Cancel
              </button>
              <button type="submit" className="primary" disabled={editPath.trim().length === 0}>
                Save root
              </button>
            </div>
          </form>
        );
      }
      return (
        <div className="section-box" key={root.id} data-root-id={root.id}>
          <div className="row space">
            <div className="row">
              <span className="badge">{scope}</span>
              <span className="small">
                {root.discoveryEnabled ? 'Discovery enabled' : 'Discovery disabled'}
              </span>
            </div>
            <div className="row">
              <button
                type="button"
                className="icon ghost"
                aria-label={`Edit root ${root.path}`}
                title="Edit root"
                onClick={() => beginEdit(root)}
              >
                <Icon name="edit" />
              </button>
              <button
                type="button"
                className="icon ghost"
                aria-label={`Remove root ${root.path}`}
                title="Remove root"
                onClick={() => {
                  setActionError(null);
                  setPendingDelete(root);
                }}
              >
                <Icon name="trash" />
              </button>
            </div>
          </div>
          <div className="artifact-path mono">{root.path}</div>
        </div>
      );
    });
  }

  return (
    <>
      <ModalShell
        title="Artifact roots"
        wide
        onClose={onClose}
        foot={
          <>
            <button type="button" className="ghost" disabled={refresh.isPending} onClick={onClose}>
              Close
            </button>
            <button
              type="button"
              disabled={refresh.isPending}
              onClick={handleRefresh}
            >
              <Icon name="reset" />
              Refresh artifacts
            </button>
          </>
        }
      >
        <div className="stack">
          <div className="notice">
            Removing a root deletes its saved discovery configuration only. Files on the host are
            never deleted.
          </div>
          {actionError !== null ? (
            <div className="error" role="alert">
              {actionError}
            </div>
          ) : null}
          <section className="stack">
            <h3>Configured roots</h3>
            {listContent}
          </section>
          <form className="section-box" onSubmit={handleAdd}>
            <h3>Add a root</h3>
            <div className="field">
              <label htmlFor="artifact-root-scope">Scope</label>
              <select
                id="artifact-root-scope"
                aria-label="Root scope"
                value={scopeId}
                onChange={(event) => setScopeId(event.target.value)}
              >
                <option value="">Project-wide</option>
                {terminals.map((terminal) => (
                  <option key={terminal.id} value={terminal.id}>
                    {terminal.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="artifact-root-path">Path</label>
              <input
                id="artifact-root-path"
                aria-label="Root path"
                placeholder="~/artifacts or /absolute/path"
                value={newPath}
                onChange={(event) => setNewPath(event.target.value)}
              />
              <div className="hint">
                Paths are validated on the host. Terminal-scoped roots may be relative to that
                terminal&apos;s working directory.
              </div>
            </div>
            <label className="row">
              <input
                type="checkbox"
                checked={newDiscovery}
                onChange={(event) => setNewDiscovery(event.target.checked)}
              />
              <span>Discovery enabled</span>
            </label>
            <div className="row">
              <button
                type="submit"
                className="primary"
                disabled={newPath.trim().length === 0 || createRoot.isPending}
              >
                Add root
              </button>
            </div>
          </form>
        </div>
      </ModalShell>
      {pendingDelete !== null ? (
        <ConfirmDialog
          title="Remove artifact root"
          detail={
            <>
              Remove the saved discovery root{' '}
              <span className="mono">{pendingDelete.path}</span>? This removes the saved
              configuration only; files on the host are never deleted.
            </>
          }
          confirmLabel="Remove root"
          onClose={() => setPendingDelete(null)}
          onConfirm={() => confirmDelete(pendingDelete)}
        />
      ) : null}
    </>
  );
}
