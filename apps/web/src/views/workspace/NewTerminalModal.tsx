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
import { useEffect, useState } from 'react';
import type { CreateTerminalBody, Project, Terminal } from '@workdeck/shared';
import { ApiError, OperationError } from '../../api/client';
import { fetchBranches, planWorktree, type WorktreePlan } from '../../api/client';
import { useCreateTerminal, useDirectories, useUpdateProject, type DirectoryEntry } from '../../api/hooks';
import Icon from '../../components/Icon';
import ModalShell from '../../components/ModalShell';
import { hostSummary, shortPath } from './status';

export interface NewTerminalModalProps {
  project: Project;
  workdeckAccessEnabled?: boolean;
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

export default function NewTerminalModal({ project, onClose, onCreated, workdeckAccessEnabled = true }: NewTerminalModalProps) {
  const hostAccessAllowed = project.host.kind === 'local' || workdeckAccessEnabled;
  const [name, setName] = useState('');
  const [mode, setMode] = useState<'root' | 'auto' | 'custom'>('root');
  const [customPath, setCustomPath] = useState('');
  const [browseOpen, setBrowseOpen] = useState(false);
  const [browseFolder, setBrowseFolder] = useState(project.rootPath);
  const [error, setError] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<'shell' | 'claude' | 'opencode' | 'custom'>('shell');
  const [command, setCommand] = useState('');
  const [branch, setBranch] = useState('');
  const [branchTouched, setBranchTouched] = useState(false);
  const [baseRef, setBaseRef] = useState(project.git.currentBranch === null ? '' : project.git.currentBranch.startsWith('refs/') ? project.git.currentBranch : `refs/heads/${project.git.currentBranch}`);
  const [branchSearch, setBranchSearch] = useState('');
  const [plan, setPlan] = useState<WorktreePlan | null>(null);
  const [confirmedPlan, setConfirmedPlan] = useState<string | null>(null);

  const createTerminal = useCreateTerminal();
  const updateProject = useUpdateProject();
  const directories = useDirectories(project.host.id, browseFolder, browseOpen && hostAccessAllowed);
  const listing = directories.data;
  const directoriesListed: DirectoryEntry[] = listing?.entries.filter((entry) => entry.isDirectory) ?? [];

  const submitting = createTerminal.isPending || updateProject.isPending;
  const generatedBranch = `workdeck/${(name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'terminal')}`;
  const branchValue = branchTouched ? branch : generatedBranch;
  const [branches, setBranches] = useState<{ref:string;label:string}[]>([]);
  useEffect(() => { if (!hostAccessAllowed) return; let active = true; void fetchBranches(project.id, branchSearch).then((result) => { if (active) { setBranches(result.branches); if (result.currentBranch && baseRef === '') setBaseRef(result.branches.find(ref => ref.label === result.currentBranch)?.ref ?? result.currentBranch); } }).catch(() => undefined); return () => { active = false; }; }, [project.id, branchSearch, hostAccessAllowed]);

  function openBrowse(): void {
    if (!hostAccessAllowed) return;
    setBrowseFolder(customPath.trim().length > 0 ? customPath.trim() : project.rootPath);
    setBrowseOpen(true);
  }

  function selectBrowseFolder(): void {
    setCustomPath(listing?.canonicalPath ?? browseFolder);
    setBrowseOpen(false);
  }

  async function submit(): Promise<void> {
    if (!hostAccessAllowed) {
      setError('Connect the SSH host from the header before creating a terminal.');
      return;
    }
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
      let directory: CreateTerminalBody['directory'];
      if (mode === 'root') directory = { mode: 'root' };
      else if (mode === 'custom') directory = { mode: 'custom', path: customPath.trim() };
      else {
        if (plan === null) {
          const nextPlan = await planWorktree(project.id, { name: trimmed, branch: branchValue, ...(baseRef ? { baseRef } : {}) });
          setPlan(nextPlan); setConfirmedPlan(null); setError('The worktree plan is ready. Review the actual path and confirm before creating.'); return;
        }
        if (confirmedPlan !== plan.planId) {
          setError('Review the actual worktree path and explicitly confirm this plan before creating.');
          return;
        }
        directory = { mode: 'auto', branch: branchValue, ...(baseRef ? { baseRef } : {}), planId: plan.planId };
      }
      const terminal = await createTerminal.mutateAsync({
        projectId: project.id,
        body: {
          name: trimmed,
          directory,
          launch: runtime === 'custom' ? { runtime, command } : { runtime },
        },
      });
      await updateProject.mutateAsync({ projectId: project.id, body: { selectedTerminalId: terminal.id } });
      onCreated(terminal);
    } catch (failure) {
      // Server-side validation/operation failure: keep the modal open with
      // the safe server message; the inputs survive for correction.
      const failureCode = failure instanceof ApiError ? failure.code : failure instanceof OperationError ? failure.operation.error?.code : null;
      if (failureCode !== null && failureCode !== undefined && ['PLAN_STALE', 'WORKTREE_PATH_CONFLICT'].includes(failureCode)) {
        setPlan(null);
        setConfirmedPlan(null);
        setError('The worktree plan changed or is stale. Refresh the preview and confirm the updated plan.');
        return;
      }
      setError(
        failure instanceof ApiError || failure instanceof OperationError
          ? failure.message
          : 'Terminal could not be created. Try again.',
      );
    }
  }

  const autoReason = !project.git.available
    ? 'Unavailable: Git is not available on this host.'
    : !project.git.isRepo
      ? 'Unavailable: the session directory is not a Git repository.'
        : !project.git.worktreeEnabled
          ? 'Unavailable: this repository does not support worktrees.'
        : project.git.head === null ? 'Unavailable: repository has no commit (unborn HEAD).' : '';
  const autoAvailable = project.git.available && project.git.isRepo && project.git.worktreeEnabled && project.git.head !== null;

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
        {autoAvailable ? <button type="button" className={mode === 'auto' ? 'option chosen' : 'option'} onClick={() => setMode('auto')}>
          <Icon name="branch" />
          <div className="grow">
            <strong>Automatic worktree</strong>
            <div className="hint">{autoReason}</div>
          </div>
          <span className="radio" />
        </button> : <div className="option unavailable" aria-disabled="true"><Icon name="branch" /><div className="grow"><strong>Automatic worktree</strong><div className="hint">{autoReason || project.git.reason || 'Unavailable.'}</div></div></div>}
        {mode === 'auto' && <div className="field">
          <label htmlFor="wd-worktree-branch">Branch</label><input id="wd-worktree-branch" value={branchValue} onChange={e => { setBranch(e.target.value); setBranchTouched(true); setPlan(null); setConfirmedPlan(null); }} />
          <button type="button" className="ghost" onClick={() => { setBranchTouched(false); setPlan(null); setConfirmedPlan(null); }}>Reset generated branch</button>
          <label htmlFor="wd-worktree-base">Base branch</label><input id="wd-worktree-search" aria-label="Search branches" placeholder="Search branches" value={branchSearch} onChange={e => setBranchSearch(e.target.value)} /><select id="wd-worktree-base" value={baseRef} onChange={e => { setBaseRef(e.target.value); setPlan(null); setConfirmedPlan(null); }}><option value="">Select base</option>{branches.filter(b => `${b.label} ${b.ref}`.toLowerCase().includes(branchSearch.toLowerCase())).map(b => <option key={b.ref} value={b.ref}>{b.label}</option>)}</select>
          <button type="button" disabled={!hostAccessAllowed} onClick={() => { if (!hostAccessAllowed) return; void planWorktree(project.id, {name: name.trim(), branch: branchValue, ...(baseRef ? {baseRef} : {})}).then(p => { setPlan(p); setConfirmedPlan(null); setError(null); }).catch(e => setError(e instanceof Error ? e.message : 'Could not plan worktree.')); }}>Preview worktree</button>
          {plan && <div className="hint">Will {plan.action} {plan.branch} at {plan.canonicalPath}{plan.warning ? ` · ${plan.warning}` : ''} <button type="button" onClick={() => setConfirmedPlan(plan.planId)}>Confirm this plan</button></div>}
        </div>}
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
              <button type="button" disabled={!hostAccessAllowed} onClick={openBrowse}>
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
          <button type="button" className={runtime === 'shell' ? 'chosen' : ''} onClick={() => setRuntime('shell')}>
            Default shell
          </button>
          <button type="button" className={runtime === 'claude' ? 'chosen' : ''} onClick={() => setRuntime('claude')} title="Availability is verified by the server at launch">
            Claude Code
          </button>
          <button type="button" className={runtime === 'opencode' ? 'chosen' : ''} onClick={() => setRuntime('opencode')}>
            OpenCode
          </button>
          <button type="button" className={runtime === 'custom' ? 'chosen' : ''} onClick={() => setRuntime('custom')}>
            Custom command
          </button>
        </div>
        {runtime === 'custom' && <div className="field"><label htmlFor="wd-custom-command">Command</label><input id="wd-custom-command" value={command} onChange={e => setCommand(e.target.value)} /></div>}
        <div className="hint">Runtime availability is verified when the server starts the terminal; missing binaries are reported without substitution.</div>
      </div>
      {error !== null ? (
        <div className="error" role="alert">
          {error}
        </div>
      ) : null}
    </ModalShell>
  );
}
