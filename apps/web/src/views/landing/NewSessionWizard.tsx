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
import { ApiError, createHostConnection, answerHostChallenge, deleteHostConnection, type HostConnectionDraft } from '../../api/client';
import {
  useCreateProject,
  useDirectories,
  useHosts,
  useOpenProject,
  useProbeDirectory,
  useDraftDirectories,
  useDraftProbe,
  type DirectoryListing,
  type DirectoryProbe,
} from '../../api/hooks';
import Icon from '../../components/Icon';
import ModalShell from '../../components/ModalShell';
import SecretInput from '../../components/SecretInput';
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
  const [draft, setDraft] = useState<HostConnectionDraft | null>(null);
  const [secret, setSecret] = useState('');
  const [connectionBusy, setConnectionBusy] = useState(false);
  const [authKind, setAuthKind] = useState<'config'|'key'|'agent'|'password'>('config');
  const [challengeIndex, setChallengeIndex] = useState(0);
  const readyHostId = wizard.kind === 'ssh' ? (draft?.state === 'ready' ? draft.host?.id ?? null : null) : hostId;
  const browseHostId = wizard.kind === 'ssh' ? readyHostId : hostId;

  // Live target-side probe; only runs while the Directory step is shown.
  const probe = useProbeDirectory(browseHostId, wizard.rootPath.trim(), wizard.step === 2 && wizard.kind === 'local');
  const listing = useDirectories(browseHostId, browsePath, browseOpen && wizard.kind === 'local');
  const draftProbe = useDraftProbe(draft?.connectionId ?? null, wizard.rootPath.trim(), wizard.step === 2 && wizard.kind === 'ssh' && readyHostId !== null);
  const draftListing = useDraftDirectories(draft?.connectionId ?? null, browsePath, browseOpen && wizard.kind === 'ssh' && readyHostId !== null);
  const activeProbe = wizard.kind === 'ssh' ? draftProbe : probe;
  const activeListing = wizard.kind === 'ssh' ? draftListing : listing;

  // Keep the draft's probe in sync with the server's real observation; the
  // draft copy is invalidated (set to null) whenever the target changes.
  useEffect(() => {
    if (activeProbe.data !== undefined) {
      patchWizard({ gitProbe: activeProbe.data });
    }
  }, [activeProbe.data, patchWizard]);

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

  async function respondChallenge(accepted: boolean): Promise<void> {
    if (!draft || !draft.challenges?.[challengeIndex]) return;
    const challenge = draft.challenges[challengeIndex]!;
    if (!accepted) {
      try { await answerHostChallenge(draft.connectionId, challenge.challengeId, { accepted: false }); } catch { /* rejection is expected to terminate authentication */ }
      await deleteHostConnection(draft.connectionId).catch(() => undefined);
      setDraft(null); setSecret(''); setError('SSH host verification was rejected. Retry to verify again.'); return;
    }
    setConnectionBusy(true);
    try {
      const result = await answerHostChallenge(draft.connectionId, challenge.challengeId, { accepted: true, ...(secret.length ? { value: secret } : {}) });
      setSecret('');
      setDraft(result);
      if (result.state === 'ready') { setChallengeIndex(0); setError(null); goToStep(2); }
      else { setChallengeIndex(0); }
      if (result.state === 'failed' || result.state === 'error') setError('SSH authentication failed. Retry with valid credentials.');
    } catch (e) { setSecret(''); setError(safeMessage(e, 'SSH authentication failed.')); }
    finally { setConnectionBusy(false); }
  }

  const onPrimary = () => {
    if (creating) {
      return;
    }
    if (wizard.step === 1) {
      if (wizard.kind === 'ssh') {
        if (draft?.state === 'ready') { goToStep(2); return; }
        if (draft?.state === 'challenges' && draft.challenges?.[challengeIndex]) { setError('Respond to the displayed SSH verification challenge first.'); return; }
        setConnectionBusy(true);
        void createHostConnection({ kind: 'ssh', hostname: wizard.hostname, port: Number(wizard.port) || 22, username: wizard.username, authKind }).then(result => { setDraft(result); setChallengeIndex(0); if (result.state === 'ready') goToStep(2); else if (result.state === 'failed' || result.state === 'error') setError('SSH connection failed. Check the connection details and retry.'); }).catch(e => setError(safeMessage(e, 'SSH connection failed.'))).finally(() => setConnectionBusy(false));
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
      if (activeProbe.isPending) {
        setError('Still checking the directory.');
        return;
      }
      if (activeProbe.error !== null) {
        setError(safeMessage(activeProbe.error, 'The directory could not be checked.'));
        return;
      }
      if (activeProbe.data === undefined || !activeProbe.data.accessible) {
        setError('Choose an accessible directory.');
        return;
      }
      const canonical = activeProbe.data.canonicalPath;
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
    const connectionId = wizard.kind === 'ssh' ? draft?.connectionId ?? null : hostId;
    if (readyHostId === null || connectionId === null) {
      setError('The selected host connection is not ready yet.');
      return;
    }
    setCreating(true);
    create.mutate(
      {
        name: wizard.name.trim(),
        connectionId,
        rootPath: wizard.rootPath,
      },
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
          {wizard.step === 1 && wizard.kind === 'ssh' && ['password', 'key_passphrase'].includes(draft?.challenges?.[challengeIndex]?.kind ?? '') ? (
            <div className="ssh-challenge-actions">
              <button type="button" className="ghost" onClick={closeWizard}>Cancel</button>
              <button type="submit" form="wd-wizard-challenge-form" className="primary" disabled={connectionBusy}>Submit</button>
            </div>
          ) : (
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
          <button type="button" className="primary" disabled={creating || connectionBusy} onClick={onPrimary}>
            {wizard.step === 3 ? 'Create session' : 'Continue'}
          </button>
            </>
          )}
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
                if (draft) void deleteHostConnection(draft.connectionId).catch(() => undefined);
                setDraft(null); setSecret(''); patchWizard({ kind: 'local', gitProbe: null });
                setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  if (draft) void deleteHostConnection(draft.connectionId).catch(() => undefined);
                  setDraft(null); setSecret(''); patchWizard({ kind: 'local', gitProbe: null });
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
            <button type="button" className={wizard.kind === 'ssh' ? 'option chosen' : 'option'} onClick={() => { patchWizard({ kind: 'ssh', gitProbe: null }); setDraft(null); setSecret(''); setError(null); }}>
              <Icon name="server" />
              <div className="grow">
                <strong>Remote SSH</strong>
                  <div className="hint">Connect to a remote development machine.</div>
              </div>
              <span className="radio" />
            </button>
          </div>
          {wizard.kind === 'ssh' && <div className="field">
            <label htmlFor="wd-ssh-host">Host</label><input id="wd-ssh-host" value={wizard.hostname} onChange={e => { patchWizard({hostname:e.target.value}); setDraft(null); }} />
            <label htmlFor="wd-ssh-user">Username</label><input id="wd-ssh-user" value={wizard.username} onChange={e => { patchWizard({username:e.target.value}); setDraft(null); }} />
            <label htmlFor="wd-ssh-port">Port</label><input id="wd-ssh-port" inputMode="numeric" value={wizard.port} onChange={e => { patchWizard({port:e.target.value}); setDraft(null); }} />
            <label htmlFor="wd-ssh-auth">Authentication</label><select id="wd-ssh-auth" value={authKind} onChange={e => setAuthKind(e.target.value as typeof authKind)}><option value="config">Existing SSH config</option><option value="key">Key</option><option value="agent">Agent</option><option value="password">Password</option></select>
            {draft?.challenges?.[challengeIndex] && <div className="field" role="group" aria-label="SSH verification challenge">
              <div>{draft.challenges[challengeIndex]?.kind === 'host_key_fingerprint' ? 'Verify host fingerprint' : draft.challenges[challengeIndex]?.kind === 'host_key_changed' ? 'WARNING: Host key changed' : draft.challenges[challengeIndex]?.kind === 'password' ? 'SSH password' : 'Key passphrase'}</div>
              {draft.challenges[challengeIndex]?.fingerprint && <strong>Fingerprint: {draft.challenges[challengeIndex]?.fingerprint}</strong>}
               {['password','key_passphrase'].includes(draft.challenges[challengeIndex]?.kind ?? '') && <form id="wd-wizard-challenge-form" onSubmit={event => { event.preventDefault(); void respondChallenge(true); }}><label htmlFor="wd-wizard-secret">{draft.challenges[challengeIndex]?.kind === 'password' ? 'SSH password' : 'Key passphrase'}</label><SecretInput key={draft.challenges[challengeIndex]?.challengeId} id="wd-wizard-secret" label={draft.challenges[challengeIndex]?.kind === 'password' ? 'SSH password' : 'Key passphrase'} value={secret} onChange={setSecret} disabled={connectionBusy} /></form>}
               {['host_key_fingerprint','host_key_changed'].includes(draft.challenges[challengeIndex]?.kind ?? '') && <><button type="button" onClick={() => void respondChallenge(true)}>Accept fingerprint</button><button type="button" onClick={() => void respondChallenge(false)}>Reject</button></>}
            </div>}
            {draft?.state === 'failed' || draft?.state === 'error' ? <button type="button" onClick={() => { setDraft(null); setError(null); }}>Retry SSH connection</button> : null}
          </div>}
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
                listing={activeListing.data}
                listingError={activeListing.error}
                listingPending={activeListing.isPending}
                browsePath={browsePath}
                onBrowsePath={setBrowsePath}
                onClose={() => setBrowseOpen(false)}
                onSelect={() => {
                  patchWizard({
                    rootPath: activeListing.data?.canonicalPath ?? browsePath,
                    gitProbe: null,
                  });
                  setBrowseOpen(false);
                }}
              />
            )}
            <div className="hint">Paste an absolute path or browse the {wizard.kind === 'ssh' ? 'remote' : 'local'} filesystem.</div>
          </div>
          {activeProbe.isPending && <div className="small">Checking directory…</div>}
          {!activeProbe.isPending && activeProbe.error !== null && (
            <div className="error" role="alert">
              {safeMessage(activeProbe.error, 'The directory could not be checked.')}
            </div>
          )}
          {!activeProbe.isPending && activeProbe.error === null && activeProbe.data !== undefined && !activeProbe.data.accessible && (
            <div className="error" role="alert">
              The directory is not accessible.
            </div>
          )}
          {!activeProbe.isPending &&
            activeProbe.error === null &&
            activeProbe.data !== undefined &&
            activeProbe.data.accessible && <div id="git-detect" className="small">{gitDetectLine(activeProbe.data)}</div>}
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
