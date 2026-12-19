/**
 * New terminal modal (reference `terminalForm()`), ModalShell `.wide`:
 * project summary head, terminal name, EXACTLY three working-directory
 * options — Session directory, Automatic worktree (disabled with the real
 * reason: Git worktree creation arrives in G3, or the session directory is
 * not a Git repository), Custom directory (path input + real Browse via
 * useDirectories) — and the `.runtime-grid` where only the default shell is
 * enabled (Claude Code / OpenCode / custom commands arrive in G3). Creation
 * goes through the real 202-Operation path and then selects the new
 * terminal; no fabricated success, no double submit.
 */
import { useState } from 'react';
import type { Project, Terminal } from '@workdeck/shared';
import { ApiError } from '../../api/client';
import { useCreateTerminal, useDirectories, useUpdateProject, type DirectoryEntry } from '../../api/hooks';
import Icon from '../../components/Icon';
import ModalShell from '../../components/ModalShell';
import { hostSummary, shortPath } from './status';

export interface NewTerminalModalProps {
  project: Project;
  onClose: () => void;
  /** The terminal was really created (and selected) — close and toast. */
  onCreated: (terminal: Terminal) => void;
}

/** The reference's parent() for the browser's up-navigation fallback. */
function parentPath(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const index = trimmed.lastIndexOf('/');
  return index <= 0 ? '/' : trimmed.substring(0, index);
}

export default function NewTerminalModal({ project, onClose, onCreated }: NewTerminalModalProps) {
  const [name, setName] = useState('');
  const [mode, setMode] = useState<'root' | 'custom'>('root');
  const [customPath, setCustomPath] = useState('');
  const [browseOpen, setBrowseOpen] = useState(false);
  const [browseFolder, setBrowseFolder] = useState(project.rootPath);
  const [error, setError] = useState<string | null>(null);

  const createTerminal = useCreateTerminal();
  const updateProject = useUpdateProject();
  const directories = useDirectories(project.host.id, browseFolder, browseOpen);
  const listing = directories.data;
  const directoriesListed: DirectoryEntry[] = listing?.entries.filter((entry) => entry.isDirectory) ?? [];

  const submitting = createTerminal.isPending || updateProject.isPending;

  function openBrowse(): void {
    setBrowseFolder(customPath.trim().length > 0 ? customPath.trim() : project.rootPath);
    setBrowseOpen(true);
  }

  function selectBrowseFolder(): void {
    setCustomPath(listing?.canonicalPath ?? browseFolder);
    setBrowseOpen(false);
  }

  async function submit(): Promise<void> {
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      setError('Enter a terminal name.');
      return;
    }
    if (mode === 'custom') {
      const path = customPath.trim();
      if (path.length === 0 || !/^[~/]/.test(path)) {
        setError('Enter an absolute directory path.');
        return;
      }
    }
    try {
      const terminal = await createTerminal.mutateAsync({
        projectId: project.id,
        body: {
          name: trimmed,
          directory: mode === 'root' ? { mode: 'root' } : { mode: 'custom', path: customPath.trim() },
          launch: { runtime: 'shell' },
        },
      });
      await updateProject.mutateAsync({ projectId: project.id, body: { selectedTerminalId: terminal.id } });
      onCreated(terminal);
    } catch (failure) {
      // Server-side validation/operation failure: keep the modal open with
      // the safe server message; the inputs survive for correction.
      setError(
        failure instanceof ApiError ? failure.message : 'Terminal could not be created. Try again.',
      );
    }
  }

  const autoReason = !project.git.available
    ? 'Unavailable: Git is not available on this host.'
    : !project.git.isRepo
      ? 'Unavailable: the session directory is not a Git repository.'
      : !project.git.worktreeEnabled
        ? 'Unavailable: this repository does not support worktrees.'
        : 'Git worktree creation arrives in G3.';

  return (
    <ModalShell
      title="New terminal"
      wide
      onClose={onClose}
      foot={
        <>
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="primary" disabled={submitting} onClick={() => void submit()}>
            Create terminal
          </button>
        </>
      }
    >
      <div className="row">
        <span className="project-icon">
          <Icon name="folder" />
        </span>
        <div className="grow">
          <strong>{project.name}</strong>
          <div className="small">
            {hostSummary(project.host)} · {shortPath(project.rootPath)}
          </div>
        </div>
      </div>
      <div className="field">
        <label htmlFor="wd-new-terminal-name">Terminal name</label>
        <input
          id="wd-new-terminal-name"
          value={name}
          placeholder="e.g. Props"
          autoComplete="off"
          onChange={(event) => {
            setName(event.target.value);
            if (error !== null) {
              setError(null);
            }
          }}
        />
      </div>
      <div className="label">Working directory</div>
      <div className="options">
        <button
          type="button"
          className={mode === 'root' ? 'option chosen' : 'option'}
          onClick={() => setMode('root')}
        >
          <Icon name="folder" />
          <div className="grow">
            <strong>Session directory</strong>
            <div className="hint">{shortPath(project.rootPath)}</div>
          </div>
          <span className="radio" />
        </button>
        {/* Disabled per the roadmap: worktree creation is a G3 capability.
            The reason reflects the project's REAL Git observation. */}
        <div className="option unavailable" aria-disabled="true">
          <Icon name="branch" />
          <div className="grow">
            <strong>Automatic worktree</strong>
            <div className="hint">{autoReason}</div>
          </div>
          <span className="radio" />
        </div>
        <button
          type="button"
          className={mode === 'custom' ? 'option chosen' : 'option'}
          onClick={() => setMode('custom')}
        >
          <Icon name="folder" />
          <div className="grow">
            <strong>Custom directory</strong>
            <div className="hint">Specify another directory on this machine.</div>
          </div>
          <span className="radio" />
        </button>
        {mode === 'custom' ? (
          <div className="field">
            <label htmlFor="wd-new-terminal-directory">Directory path</label>
            <div className="path-row">
              <input
                id="wd-new-terminal-directory"
                value={customPath}
                placeholder="/home/dev/my-project"
                autoComplete="off"
                onChange={(event) => {
                  setCustomPath(event.target.value);
                  if (error !== null) {
                    setError(null);
                  }
                }}
              />
              <button type="button" onClick={openBrowse}>
                <Icon name="folder" />
                Browse
              </button>
            </div>
            <div className="hint">
              Paste an absolute path or browse the {project.host.kind === 'ssh' ? 'remote' : 'local'} filesystem.
            </div>
            {browseOpen ? (
              <div className="directory-browser">
                <div className="browser-controls">
                  <div className="row">
                    <span className="small grow">Directory explorer</span>
                    <button
                      type="button"
                      className="icon ghost"
                      aria-label="Close explorer"
                      onClick={() => setBrowseOpen(false)}
                    >
                      <Icon name="close" />
                    </button>
                  </div>
                  <div className="row">
                    <button
                      type="button"
                      className="icon ghost"
                      aria-label="Parent directory"
                      onClick={() => setBrowseFolder(listing?.parentPath ?? parentPath(browseFolder))}
                    >
                      <Icon name="up" />
                    </button>
                    <button
                      type="button"
                      className="icon ghost"
                      aria-label="Home directory"
                      onClick={() => setBrowseFolder(listing?.homePath ?? '/')}
                    >
                      <Icon name="home" />
                    </button>
                    <input
                      className="path-input"
                      aria-label="Browse path"
                      value={browseFolder}
                      onChange={(event) => setBrowseFolder(event.target.value)}
                    />
                  </div>
                </div>
                <div className="file-list">
                  {listing === undefined ? (
                    <div className="small" style={{ padding: '12px' }}>
                      Loading directories…
                    </div>
                  ) : directoriesListed.length === 0 ? (
                    <div className="small" style={{ padding: '12px' }}>
                      No subdirectories.
                    </div>
                  ) : (
                    directoriesListed.map((entry) => (
                      <button
                        key={entry.path}
                        type="button"
                        className="folder-row"
                        disabled={!entry.accessible}
                        title={entry.accessible ? undefined : 'Not accessible'}
                        onClick={() => setBrowseFolder(entry.path)}
                      >
                        <Icon name="folder" />
                        <span className="grow">{entry.name}</span>
                        <Icon name="chevron" />
                      </button>
                    ))
                  )}
                </div>
                <div className="browser-bottom">
                  <button type="button" className="primary" onClick={selectBrowseFolder}>
                    Select directory
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="field">
        <label>Launch with</label>
        <div className="runtime-grid">
          <button type="button" className="chosen">
            Default shell
          </button>
          {/* Runtime launches beyond the default shell arrive in G3. */}
          <button type="button" disabled title="Arrives in G3" aria-label="Claude Code (arrives in G3)">
            Claude Code
          </button>
          <button type="button" disabled title="Arrives in G3" aria-label="OpenCode (arrives in G3)">
            OpenCode
          </button>
          <button type="button" disabled title="Arrives in G3" aria-label="Custom command (arrives in G3)">
            Custom command
          </button>
        </div>
        <div className="hint">Claude Code, OpenCode and custom commands arrive in G3.</div>
      </div>
      {error !== null ? (
        <div className="error" role="alert">
          {error}
        </div>
      ) : null}
    </ModalShell>
  );
}
