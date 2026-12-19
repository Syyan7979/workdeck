/**
 * New-session wizard (reference projectForm + wizardSteps + browseUI):
 * a ModalShell dialog with the Connection → Directory → Name step nav
 * (completed steps clickable, current step aria-current="step", chevron
 * separators, no progress bars). Step 1 offers the real local host from
 * GET /hosts; Remote SSH renders per design but is disabled until G3.
 * Step 2 browses and probes the real local filesystem (useDirectories /
 * useProbeDirectory) — non-Git directories are honest and selectable.
 * The draft lives in the UI store so inputs survive stepping back; the
 * probe result in the draft is cleared whenever the target path changes.
 */
import { Fragment, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import type { Host } from '@workdeck/shared';
import { ApiError } from '../../api/client';
import {
  useCreateProject,
  useDirectories,
  useHosts,
  useOpenProject,
  useProbeDirectory,
  type DirectoryListing,
  type DirectoryProbe,
} from '../../api/hooks';
import Icon from '../../components/Icon';
import ModalShell from '../../components/ModalShell';
import { showToast } from '../../components/toast';
import { useUiStore } from '../../store/ui';
import { basename } from './format';

const STEP_LABELS = ['Connection', 'Directory', 'Name'] as const;

/** Safe server-provided message, never raw stderr. */
function safeMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error && error.message.length > 0) {
    // OperationError carries the safe server error message too.
    return error.message;
  }
  return fallback;
}

/** The reference's #git-detect line from the server's real observation. */
function gitDetectLine(probe: DirectoryProbe): string {
  if (!probe.git.available) {
    return 'Git is not available on this host';
  }
  if (!probe.git.isRepo) {
    return 'Git repository not detected';
  }
  const branch = probe.git.currentBranch;
  return branch !== null && branch !== undefined && branch.length > 0
    ? `Git repository detected · ${branch}`
    : 'Git repository detected';
}

interface DirectoryBrowserProps {
  listing: DirectoryListing | undefined;
  listingError: Error | null;
  listingPending: boolean;
  browsePath: string;
  onBrowsePath(path: string): void;
  onClose(): void;
  onSelect(): void;
}

/** Reference browseUI: up/home controls, real folder rows, Select button. */
function DirectoryBrowser({
  listing,
  listingError,
  listingPending,
  browsePath,
  onBrowsePath,
  onClose,
  onSelect,
}: DirectoryBrowserProps) {
  const folders = (listing?.entries ?? []).filter((entry) => entry.isDirectory && entry.accessible);
  const atRoot = listing !== undefined && listing.parentPath === listing.canonicalPath;
  return (
    <div className="directory-browser">
      <div className="browser-controls">
        <div className="row">
          <span className="small grow">Directory explorer</span>
          <button
            type="button"
            className="icon ghost"
            aria-label="Close explorer"
            title="Close explorer"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>
        <div className="row">
          <button
            type="button"
            className="icon ghost"
            aria-label="Parent directory"
            title="Parent directory"
            disabled={listing === undefined || atRoot}
            onClick={() => {
              if (listing !== undefined) {
                onBrowsePath(listing.parentPath);
              }
            }}
          >
            <Icon name="up" />
          </button>
          <button
            type="button"
            className="icon ghost"
            aria-label="Home directory"
            title="Home directory"
            disabled={listing === undefined}
            onClick={() => {
              if (listing !== undefined) {
                onBrowsePath(listing.homePath);
              }
            }}
          >
            <Icon name="home" />
          </button>
          <input
            className="path-input"
            aria-label="Browse path"
            value={browsePath}
            onChange={(event) => onBrowsePath(event.target.value)}
          />
        </div>
      </div>
      <div className="file-list">
        {listingPending && <div className="small" style={{ padding: 12 }}>Loading directories…</div>}
        {!listingPending && listingError !== null && (
          <div className="error" role="alert">
            {safeMessage(listingError, 'The directory could not be listed.')}
          </div>
        )}
        {!listingPending &&
          listingError === null &&
          folders.map((entry) => (
            <button
              type="button"
              className="folder-row"
              key={entry.path}
              onClick={() => onBrowsePath(entry.path)}
            >
              <Icon name="folder" />
              <span className="grow">{entry.name}</span>
              <Icon name="chevron" />
            </button>
          ))}
        {!listingPending && listingError === null && folders.length === 0 && (
          <div className="small" style={{ padding: 12 }}>
            No subdirectories in this directory.
          </div>
        )}
      </div>
      <div className="browser-bottom">
        <button type="button" className="primary" disabled={listing === undefined} onClick={onSelect}>
          Select directory
        </button>
      </div>
    </div>
  );
}

export default function NewSessionWizard() {
  const navigate = useNavigate();
  const wizard = useUiStore((state) => state.wizard);
  const setWizardStep = useUiStore((state) => state.setWizardStep);
  const patchWizard = useUiStore((state) => state.patchWizard);
  const closeWizard = useUiStore((state) => state.closeWizard);

  const hostsQuery = useHosts();
  const localHost: Host | null = hostsQuery.data?.find((host) => host.kind === 'local') ?? null;
  const hostId = localHost?.id ?? null;

  const create = useCreateProject();
  const openProject = useOpenProject();

  const [error, setError] = useState<string | null>(null);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [browsePath, setBrowsePath] = useState('/');
  const [creating, setCreating] = useState(false);

  // Live target-side probe; only runs while the Directory step is shown.
  const probe = useProbeDirectory(hostId, wizard.rootPath.trim(), wizard.step === 2);
  const listing = useDirectories(hostId, browsePath, browseOpen);

  // Keep the draft's probe in sync with the server's real observation; the
  // draft copy is invalidated (set to null) whenever the target changes.
  useEffect(() => {
    if (probe.data !== undefined) {
      patchWizard({ gitProbe: probe.data });
    }
  }, [probe.data, patchWizard]);

  const machineLabel =
    wizard.kind === 'ssh' ? `${wizard.username}@${wizard.hostname}:${wizard.port}` : 'Local machine';

  const stepsNav = (
    <nav className="wizard-steps" aria-label="Session setup progress">
      {STEP_LABELS.map((label, index) => {
        const step = (index + 1) as 1 | 2 | 3;
        const current = step === wizard.step;
        const done = step < wizard.step;
        const content = (
          <>
            {done ? <Icon name="check" /> : <span className="step-number">{step}</span>}
            <span>{label}</span>
          </>
        );
        return (
          <Fragment key={label}>
            {index > 0 && (
              <span className="step-separator" aria-hidden="true">
                <Icon name="chevron" />
              </span>
            )}
            {done ? (
              <button
                type="button"
                className="wizard-step complete"
                onClick={() => {
                  setError(null);
                  setBrowseOpen(false);
                  setWizardStep(step);
                }}
              >
                {content}
              </button>
            ) : (
              <span
                className={`wizard-step ${current ? 'current' : 'future'}`}
                aria-current={current ? 'step' : undefined}
              >
                {content}
              </span>
            )}
          </Fragment>
        );
      })}
    </nav>
  );

  const goToStep = (step: 1 | 2 | 3) => {
    setError(null);
    setBrowseOpen(false);
    setWizardStep(step);
  };

  const onPrimary = () => {
    if (creating) {
      return;
    }
    if (wizard.step === 1) {
      if (wizard.kind === 'ssh') {
        setError('SSH setup requires completing connection verification first.');
        return;
      }
      goToStep(2);
      return;
    }
    if (wizard.step === 2) {
      const trimmed = wizard.rootPath.trim();
      if (trimmed.length === 0 || !trimmed.startsWith('/')) {
        setError('Enter an absolute directory path.');
        return;
      }
      if (probe.isPending) {
        setError('Still checking the directory.');
        return;
      }
      if (probe.error !== null) {
        setError(safeMessage(probe.error, 'The directory could not be checked.'));
        return;
      }
      if (probe.data === undefined || !probe.data.accessible) {
        setError('Choose an accessible directory.');
        return;
      }
      const canonical = probe.data.canonicalPath;
      patchWizard({
        rootPath: canonical,
        name: wizard.name.trim().length > 0 ? wizard.name : basename(canonical),
      });
      goToStep(3);
      return;
    }
    // Step 3: create the empty session.
    if (wizard.name.trim().length === 0) {
      setError('Enter a session name.');
      return;
    }
    if (hostId === null) {
      setError('The local host is not available yet.');
      return;
    }
    setCreating(true);
    create.mutate(
      { name: wizard.name.trim(), connectionId: hostId, rootPath: wizard.rootPath },
      {
        onSuccess: (project) => {
          openProject.mutate(project.id);
          closeWizard();
          showToast('Session created');
          navigate(`/projects/${project.id}`);
        },
        onError: (mutationError) => {
          setCreating(false);
          setError(safeMessage(mutationError, 'The session could not be created.'));
        },
      },
    );
  };

  const connectionColor =
    localHost?.connection === 'connected'
      ? 'green'
      : localHost?.connection === 'disconnected'
        ? 'red'
        : 'gray';

  return (
    <ModalShell
      title="New session"
      onClose={closeWizard}
      head={
        <>
          <div className="row space wizard-title">
            <h2>New session</h2>
            <button
              type="button"
              className="icon ghost"
              aria-label="Close"
              title="Close"
              onClick={closeWizard}
            >
              <Icon name="close" />
            </button>
          </div>
          {stepsNav}
        </>
      }
      foot={
        <>
          {wizard.step === 1 ? (
            <button type="button" className="ghost" onClick={closeWizard}>
              Cancel
            </button>
          ) : (
            <button
              type="button"
              className="ghost"
              onClick={() => goToStep((wizard.step - 1) as 1 | 2)}
            >
              Back
            </button>
          )}
          <button type="button" className="primary" disabled={creating} onClick={onPrimary}>
            {wizard.step === 3 ? 'Create session' : 'Continue'}
          </button>
        </>
      }
    >
      {wizard.step === 1 && (
        <>
          <div className="label">Where will this session run?</div>
          <div className="options">
            <div
              className={wizard.kind === 'local' ? 'option chosen' : 'option'}
              role="button"
              tabIndex={0}
              aria-label="Local machine"
              onClick={() => {
                patchWizard({ kind: 'local' });
                setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  patchWizard({ kind: 'local' });
                  setError(null);
                }
              }}
            >
              <Icon name="monitor" />
              <div className="grow">
                <strong>Local machine</strong>
                <div className="hint">
                  Run terminals on{' '}
                  {localHost !== null
                    ? `${localHost.label} (${localHost.hostname ?? 'this host'})`
                    : 'the Workdeck host'}
                  .
                </div>
              </div>
              <span className="radio" />
            </div>
            <button type="button" className={wizard.kind === 'ssh' ? 'option chosen' : 'option'} onClick={() => { patchWizard({ kind: 'ssh', gitProbe: null }); setError(null); }}>
              <Icon name="server" />
              <div className="grow">
                <strong>Remote SSH</strong>
                  <div className="hint">Connect to a remote development machine.</div>
              </div>
              <span className="radio" />
            </button>
          </div>
        </>
      )}
      {wizard.step === 2 && (
        <>
          <div className="row">
            <span className="project-icon">
              <Icon name={wizard.kind === 'ssh' ? 'server' : 'monitor'} />
            </span>
            <div className="grow">
              <strong>{machineLabel}</strong>
              <div className="small">Selected machine</div>
            </div>
            <span className={`status ${connectionColor}`}>
              <span className="dot" />
              {localHost?.connection ?? 'unknown'}
            </span>
          </div>
          <div className="field">
            <label htmlFor="wd-wizard-root">Main directory</label>
            <div className="path-row">
              <input
                id="wd-wizard-root"
                value={wizard.rootPath}
                placeholder="/home/dev/my-project"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  patchWizard({ rootPath: event.target.value, gitProbe: null });
                  setError(null);
                }}
              />
              <button
                type="button"
                onClick={() => {
                  setBrowseOpen(true);
                  setBrowsePath(
                    wizard.rootPath.trim().length > 0 ? wizard.rootPath.trim() : '/',
                  );
                }}
              >
                <Icon name="folder" />
                Browse
              </button>
            </div>
            {browseOpen && (
              <DirectoryBrowser
                listing={listing.data}
                listingError={listing.error}
                listingPending={listing.isPending}
                browsePath={browsePath}
                onBrowsePath={setBrowsePath}
                onClose={() => setBrowseOpen(false)}
                onSelect={() => {
                  patchWizard({
                    rootPath: listing.data?.canonicalPath ?? browsePath,
                    gitProbe: null,
                  });
                  setBrowseOpen(false);
                }}
              />
            )}
            <div className="hint">Paste an absolute path or browse the local filesystem.</div>
          </div>
          {probe.isPending && <div className="small">Checking directory…</div>}
          {!probe.isPending && probe.error !== null && (
            <div className="error" role="alert">
              {safeMessage(probe.error, 'The directory could not be checked.')}
            </div>
          )}
          {!probe.isPending && probe.error === null && probe.data !== undefined && !probe.data.accessible && (
            <div className="error" role="alert">
              The directory is not accessible.
            </div>
          )}
          {!probe.isPending &&
            probe.error === null &&
            probe.data !== undefined &&
            probe.data.accessible && <div id="git-detect" className="small">{gitDetectLine(probe.data)}</div>}
        </>
      )}
      {wizard.step === 3 && (
        <>
          <div className="field">
            <label htmlFor="wd-wizard-name">Session name</label>
            <input
              id="wd-wizard-name"
              value={wizard.name}
              placeholder="Project name"
              autoComplete="off"
              onChange={(event) => {
                patchWizard({ name: event.target.value });
                setError(null);
              }}
            />
          </div>
          <div className="section-box">
            <div className="row">
              <Icon name={wizard.kind === 'ssh' ? 'server' : 'monitor'} />
              <span>{machineLabel}</span>
            </div>
            <div className="row">
              <Icon name="folder" />
              <span className="mono" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>
                {wizard.rootPath}
              </span>
            </div>
            <div className="row">
              <Icon name="terminal" />
              <span>0 terminals</span>
            </div>
            <div className="hint">The session starts empty. Terminals are created separately.</div>
          </div>
        </>
      )}
      {error !== null && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
    </ModalShell>
  );
}
