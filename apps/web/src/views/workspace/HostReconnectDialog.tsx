/**
 * Reconnect an existing persisted SSH host through the real host-connection
 * draft flow: POST /hosts/:id/reconnect starts a fresh draft; pending
 * host-key / password / passphrase challenges are answered through the
 * existing /host-connections/:id/challenges/:challengeId endpoint and
 * cancellation deletes the draft best-effort. Secrets stay in component
 * state only and are cleared immediately after submit or close.
 *
 * When the stored target is unreachable for the host-key scan (or the user
 * explicitly chooses Edit SSH target), the safe target details (hostname,
 * port, username, auth method — never credentials) can be corrected in place
 * via PATCH /hosts/:id before starting a fresh reconnect.
 */
import { useEffect, useRef, useState } from 'react';
import {
  ApiError,
  answerHostChallenge,
  deleteHostConnection,
  reconnectHost,
  updateHost,
  type HostAuthKind,
  type HostChallenge,
  type HostConnectionDraft,
  type HostTargetPatch,
  type HostWithTarget,
} from '../../api/client';
import Icon from '../../components/Icon';
import ModalShell from '../../components/ModalShell';
import SecretInput from '../../components/SecretInput';
import { showToast } from '../../components/toast';

export interface HostReconnectDialogProps {
  hostId: string;
  hostLabel: string;
  hostname?: string | undefined;
  port?: number | undefined;
  username?: string | undefined;
  authKind?: HostAuthKind | undefined;
  onClose(): void;
  onReconnected(): void;
  /** Called after the target PATCH succeeds and before reconnect starts. */
  onTargetUpdated?(): void;
}

const AUTH_OPTIONS: readonly { value: HostAuthKind; label: string }[] = [
  { value: 'config', label: 'Existing SSH config' },
  { value: 'key', label: 'Key' },
  { value: 'agent', label: 'Agent' },
  { value: 'password', label: 'Password' },
];

const AUTH_LABELS: Record<HostAuthKind, string> = {
  config: 'Existing SSH config',
  key: 'Key',
  agent: 'Agent',
  password: 'Password',
};

const CHALLENGE_KINDS: readonly string[] = [
  'host_key_fingerprint',
  'host_key_changed',
  'key_passphrase',
  'password',
];

interface TargetState {
  hostname?: string | undefined;
  port?: number | undefined;
  username?: string | undefined;
  authKind?: HostAuthKind | undefined;
}

interface TargetFormState {
  hostname: string;
  port: string;
  username: string;
  authKind: HostAuthKind;
}

interface TargetFieldErrors {
  hostname?: string;
  port?: string;
  username?: string;
  authKind?: string;
}

function safeMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    return error.message.length > 0 ? error.message : fallback;
  }
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return fallback;
}

function cleanupDraft(connectionId: string): void {
  try {
    // Best effort: a cancel/close must never hang on draft cleanup.
    void deleteHostConnection(connectionId).catch(() => undefined);
  } catch {
    // Best effort only; the server expires drafts on its own.
  }
}

function parseChallenge(raw: unknown): HostChallenge | null {
  if (raw === null || typeof raw !== 'object') {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const challengeId = record['challengeId'];
  const kind = record['kind'];
  if (
    typeof challengeId !== 'string' ||
    challengeId.length === 0 ||
    typeof kind !== 'string' ||
    !CHALLENGE_KINDS.includes(kind)
  ) {
    return null;
  }
  const challenge: HostChallenge = {
    challengeId,
    kind: kind as HostChallenge['kind'],
  };
  for (const key of ['fingerprint', 'keyType', 'prompt'] as const) {
    const value = record[key];
    if (typeof value === 'string') {
      challenge[key] = value;
    }
  }
  return challenge;
}

/** Extract only the strictly-shaped safe challenge from SSH_HOST_KEY_CHANGED details. */
function extractChangedKeyChallenge(
  error: ApiError,
  fallbackConnectionId?: string,
): { connectionId: string; challenge: HostChallenge } | null {
  if (error.code !== 'SSH_HOST_KEY_CHANGED') {
    return null;
  }
  const details = error.details;
  if (details === null || typeof details !== 'object') {
    return null;
  }
  const record = details as Record<string, unknown>;
  const detailConnectionId = record['connectionId'];
  const connectionId =
    typeof detailConnectionId === 'string' && detailConnectionId.length > 0
      ? detailConnectionId
      : fallbackConnectionId;
  if (connectionId === undefined || connectionId.length === 0) {
    return null;
  }
  const challenge = parseChallenge(record['challenge']);
  if (challenge === null) {
    return null;
  }
  return { connectionId, challenge };
}

function draftFailureMessage(draft: HostConnectionDraft): string {
  const record = draft as unknown as Record<string, unknown>;
  if (typeof record['message'] === 'string' && record['message'].length > 0) {
    return record['message'];
  }
  const nested = record['error'];
  if (nested !== null && typeof nested === 'object') {
    const maybeMessage = (nested as Record<string, unknown>)['message'];
    if (typeof maybeMessage === 'string' && maybeMessage.length > 0) {
      return maybeMessage;
    }
  }
  return 'SSH connection failed. Check that the host is reachable, then retry.';
}

function isScanUnreachableMessage(message: string): boolean {
  return /could not scan the host key/i.test(message);
}

function isScanUnreachableError(error: unknown): boolean {
  if (error instanceof ApiError) {
    if (error.code === 'HOST_UNREACHABLE') {
      return true;
    }
    return isScanUnreachableMessage(error.message);
  }
  if (error instanceof Error) {
    return isScanUnreachableMessage(error.message);
  }
  return false;
}

function scanUnreachableMessage(error: unknown): string {
  const base = safeMessage(
    error,
    'Could not scan the host key of the target; it is unreachable or refuses ssh.',
  );
  return `The target could not be reached for host-key scan. ${base} Check and correct the SSH target details below, then save and reconnect.`;
}

function markDraftError(draft: HostConnectionDraft): HostConnectionDraft {
  const next = { ...draft };
  delete next.challenges;
  return { ...next, state: 'error' };
}

function challengeHeading(kind: HostChallenge['kind']): string {
  switch (kind) {
    case 'host_key_fingerprint':
      return 'Verify host fingerprint';
    case 'host_key_changed':
      return 'WARNING: Host key changed';
    case 'password':
      return 'SSH password';
    case 'key_passphrase':
      return 'Key passphrase';
  }
}

function targetAddress(target: TargetState, hostLabel: string): string {
  const hostname = target.hostname?.trim() ?? '';
  if (hostname.length === 0) {
    return hostLabel;
  }
  const username = target.username?.trim() ?? '';
  const authority =
    username.length > 0 ? `${username}@${hostname}` : hostname;
  return `${authority}:${target.port ?? 22}`;
}

function initialForm(target: TargetState): TargetFormState {
  return {
    hostname: target.hostname ?? '',
    port: String(target.port ?? 22),
    username: target.username ?? '',
    authKind: target.authKind ?? 'config',
  };
}

function validateTargetForm(form: TargetFormState):
  | { ok: true; value: { hostname: string; port: number; username: string; authKind: HostAuthKind } }
  | { ok: false; errors: TargetFieldErrors; message: string } {
  const errors: TargetFieldErrors = {};
  const hostname = form.hostname.trim();
  const username = form.username.trim();
  const portText = form.port.trim();
  if (hostname.length === 0) {
    errors.hostname = 'Enter a hostname.';
  }
  if (username.length === 0) {
    errors.username = 'Enter a username.';
  }
  let port: number | null = null;
  if (!/^\d+$/.test(portText)) {
    errors.port = 'Enter a port number between 1 and 65535.';
  } else {
    port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.port = 'Enter a port number between 1 and 65535.';
    }
  }
  if (!AUTH_OPTIONS.some((option) => option.value === form.authKind)) {
    errors.authKind = 'Choose an authentication method.';
  }
  const firstError =
    errors.hostname ?? errors.username ?? errors.port ?? errors.authKind;
  if (firstError !== undefined || port === null) {
    return {
      ok: false,
      errors,
      message: firstError ?? 'Check the SSH target details.',
    };
  }
  return {
    ok: true,
    value: { hostname, port, username, authKind: form.authKind },
  };
}

function targetFromUpdated(
  host: HostWithTarget,
  fields: { hostname: string; port: number; username: string; authKind: HostAuthKind },
): TargetState {
  return {
    hostname: host.hostname ?? fields.hostname,
    port: host.port ?? fields.port,
    username: host.username ?? fields.username,
    authKind: host.authKind ?? fields.authKind,
  };
}

export default function HostReconnectDialog({
  hostId,
  hostLabel,
  hostname,
  port,
  username,
  authKind,
  onClose,
  onReconnected,
  onTargetUpdated,
}: HostReconnectDialogProps) {
  const [target, setTarget] = useState<TargetState>(() => ({
    hostname,
    port,
    username,
    authKind,
  }));
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<TargetFormState>(() =>
    initialForm({ hostname, port, username, authKind }),
  );
  const [formErrors, setFormErrors] = useState<TargetFieldErrors>({});
  const [draft, setDraft] = useState<HostConnectionDraft | null>(null);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draftIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      const active = draftIdRef.current;
      draftIdRef.current = null;
      if (active !== null) {
        cleanupDraft(active);
      }
    };
  }, []);

  const activeChallenge =
    draft?.state === 'challenges' ? (draft.challenges?.[0] ?? null) : null;
  const failedDraft = draft !== null && (draft.state === 'failed' || draft.state === 'error');

  function adoptDraft(next: HostConnectionDraft | null): void {
    draftIdRef.current =
      next !== null && next.state !== 'ready' ? next.connectionId : null;
    setDraft(next);
  }

  function finishReady(): void {
    setSecret('');
    draftIdRef.current = null;
    setDraft(null);
    setBusy(false);
    setError(null);
    onReconnected();
    onClose();
  }

  function handleDraftResult(result: HostConnectionDraft): void {
    if (result.state === 'ready') {
      finishReady();
      return;
    }
    if (result.state === 'challenges') {
      if ((result.challenges ?? []).length === 0) {
        adoptDraft(markDraftError(result));
        setError('The host did not return a verification challenge. Retry the reconnect.');
        return;
      }
      adoptDraft(result);
      setError(null);
      return;
    }
    adoptDraft(result);
    const message = draftFailureMessage(result);
    setError(message);
    if (isScanUnreachableMessage(message)) {
      setFormOpen(true);
    }
  }

  function handleReconnectFailure(caught: unknown): void {
    setBusy(false);
    setSecret('');
    if (caught instanceof ApiError) {
      const changed = extractChangedKeyChallenge(caught);
      if (changed !== null) {
        adoptDraft({
          connectionId: changed.connectionId,
          kind: 'ssh',
          state: 'challenges',
          challenges: [changed.challenge],
        });
        setError(caught.message.length > 0 ? caught.message : 'The host key changed. Verify the new fingerprint explicitly.');
        return;
      }
      if (isScanUnreachableError(caught)) {
        setError(scanUnreachableMessage(caught));
        setFormOpen(true);
        return;
      }
      setError(safeMessage(caught, 'SSH reconnect failed. Check that the host is reachable and try again.'));
      return;
    }
    if (isScanUnreachableError(caught)) {
      setError(scanUnreachableMessage(caught));
      setFormOpen(true);
      return;
    }
    setError(safeMessage(caught, 'SSH reconnect failed. Check that the host is reachable and try again.'));
  }

  function startReconnect(): void {
    if (busy) {
      return;
    }
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    setBusy(true);
    setError(null);
    setFormErrors({});
    setFormOpen(false);
    setSecret('');
    // A fresh reconnect draft replaces any previous local draft; the server
    // expires superseded drafts on its own.
    const previousDraft = draftIdRef.current;
    draftIdRef.current = null;
    if (previousDraft !== null) {
      cleanupDraft(previousDraft);
    }
    setDraft(null);
    void reconnectHost(hostId)
      .then((result) => {
        if (!mountedRef.current || generationRef.current !== generation) {
          if (result.state !== 'ready') {
            cleanupDraft(result.connectionId);
          }
          return;
        }
        setBusy(false);
        handleDraftResult(result);
      })
      .catch((caught: unknown) => {
        if (!mountedRef.current || generationRef.current !== generation) {
          return;
        }
        handleReconnectFailure(caught);
      });
  }

  function openTargetForm(): void {
    setForm(initialForm(target));
    setFormErrors({});
    setFormOpen(true);
  }

  function saveAndReconnect(): void {
    if (busy) {
      return;
    }
    const validation = validateTargetForm(form);
    if (!validation.ok) {
      setFormErrors(validation.errors);
      setError(validation.message);
      return;
    }
    const fields = validation.value;
    const patch: HostTargetPatch = {
      hostname: fields.hostname,
      port: fields.port,
      username: fields.username,
      authKind: fields.authKind,
    };
    setFormErrors({});
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    setBusy(true);
    setError(null);
    setSecret('');
    // Editing the target replaces any active reconnect draft.
    const previousDraft = draftIdRef.current;
    draftIdRef.current = null;
    if (previousDraft !== null) {
      cleanupDraft(previousDraft);
    }
    setDraft(null);
    void (async () => {
      let updated: HostWithTarget;
      try {
        updated = await updateHost(hostId, patch);
      } catch (caught: unknown) {
        if (!mountedRef.current || generationRef.current !== generation) {
          return;
        }
        setBusy(false);
        // Keep the form and entered values for correction.
        setError(safeMessage(caught, 'Could not update the SSH target.'));
        return;
      }
      if (!mountedRef.current || generationRef.current !== generation) {
        return;
      }
      setTarget(targetFromUpdated(updated, fields));
      setFormOpen(false);
      onTargetUpdated?.();
      let result: HostConnectionDraft;
      try {
        result = await reconnectHost(hostId);
      } catch (caught: unknown) {
        if (!mountedRef.current || generationRef.current !== generation) {
          return;
        }
        handleReconnectFailure(caught);
        return;
      }
      if (!mountedRef.current || generationRef.current !== generation) {
        if (result.state !== 'ready') {
          cleanupDraft(result.connectionId);
        }
        return;
      }
      setBusy(false);
      handleDraftResult(result);
    })();
  }

  function respondChallenge(accepted: boolean): void {
    if (draft === null || activeChallenge === null || busy) {
      return;
    }
    const connectionId = draft.connectionId;
    const challenge = activeChallenge;
    const generation = generationRef.current;

    if (!accepted) {
      setBusy(true);
      setError(null);
      setSecret('');
      void (async () => {
        try {
          await answerHostChallenge(connectionId, challenge.challengeId, { accepted: false });
        } catch {
          // A rejected key is expected to terminate authentication.
        }
        if (!mountedRef.current || generationRef.current !== generation) {
          return;
        }
        cleanupDraft(connectionId);
        draftIdRef.current = null;
        setDraft(null);
        setBusy(false);
        const message = 'SSH host verification was rejected. Reconnect to verify the host again.';
        setError(message);
        showToast(message);
        onClose();
      })();
      return;
    }

    const secretChallenge =
      challenge.kind === 'password' || challenge.kind === 'key_passphrase';
    let secretValue: string | undefined;
    if (secretChallenge) {
      if (secret.length === 0) {
        setError(
          challenge.kind === 'password'
            ? 'Enter the SSH password.'
            : 'Enter the key passphrase.',
        );
        return;
      }
      secretValue = secret;
      const input = document.getElementById('wd-reconnect-secret');
      if (input instanceof HTMLInputElement) {
        input.value = '';
      }
      setSecret('');
    }

    setBusy(true);
    setError(null);
    void (async () => {
      try {
        const result = await answerHostChallenge(connectionId, challenge.challengeId, {
          accepted: true,
          ...(secretValue === undefined ? {} : { value: secretValue }),
        });
        if (!mountedRef.current || generationRef.current !== generation) {
          if (result.state !== 'ready') {
            cleanupDraft(result.connectionId);
          }
          return;
        }
        setSecret('');
        setBusy(false);
        handleDraftResult(result);
      } catch (caught: unknown) {
        if (!mountedRef.current || generationRef.current !== generation) {
          return;
        }
        setSecret('');
        setBusy(false);
        if (caught instanceof ApiError) {
          const changed = extractChangedKeyChallenge(caught, connectionId);
          if (changed !== null) {
            adoptDraft({
              connectionId: changed.connectionId,
              kind: 'ssh',
              state: 'challenges',
              challenges: [changed.challenge],
            });
            setError(caught.message.length > 0 ? caught.message : 'The host key changed. Verify the new fingerprint explicitly.');
            return;
          }
          setDraft((previous) =>
            previous === null ? previous : markDraftError(previous),
          );
          setError(safeMessage(caught, 'SSH authentication failed. Retry to reconnect.'));
          return;
        }
        setDraft((previous) =>
          previous === null ? previous : markDraftError(previous),
        );
        setError(safeMessage(caught, 'SSH authentication failed. Retry to reconnect.'));
      }
    })();
  }

  function handleClose(): void {
    generationRef.current += 1;
    const active = draftIdRef.current;
    draftIdRef.current = null;
    setDraft(null);
    setSecret('');
    setError(null);
    setFormErrors({});
    setBusy(false);
    if (active !== null) {
      cleanupDraft(active);
    }
    onClose();
  }

  const secretChallenge =
    activeChallenge !== null &&
    (activeChallenge.kind === 'password' || activeChallenge.kind === 'key_passphrase');
  const hostKeyChallenge =
    activeChallenge !== null &&
    (activeChallenge.kind === 'host_key_fingerprint' ||
      activeChallenge.kind === 'host_key_changed');
  const primaryLabel = busy
    ? 'Connecting…'
    : error !== null || failedDraft
      ? 'Retry'
      : 'Reconnect';
  const address = targetAddress(target, hostLabel);

  return (
    <ModalShell
      title="Reconnect SSH host"
      onClose={handleClose}
      foot={
        <div className="host-reconnect-dialog-actions">
          <button type="button" className="ghost" onClick={handleClose}>
            Cancel
          </button>
          {secretChallenge && !busy ? (
            <button type="submit" form="wd-reconnect-challenge-form" className="primary" disabled={busy}>
              Submit
            </button>
          ) : activeChallenge === null ? (
            formOpen ? (
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={saveAndReconnect}
              >
                {busy ? 'Connecting…' : 'Save and reconnect'}
              </button>
            ) : (
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={startReconnect}
              >
                {primaryLabel}
              </button>
            )
          ) : null}
        </div>
      }
    >
      <div className="row">
        <span className="project-icon">
          <Icon name="server" />
        </span>
        <div className="grow">
          <strong>{hostLabel}</strong>
          <div className="small">SSH host</div>
        </div>
      </div>
      {!formOpen ? (
        <div className="field" role="group" aria-label="Current SSH target">
          <div className="label">Current SSH target</div>
          <div className="mono">{address}</div>
          {target.authKind !== undefined ? (
            <div className="small">Authentication: {AUTH_LABELS[target.authKind]}</div>
          ) : null}
          {activeChallenge === null ? (
            <div className="row">
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={openTargetForm}
              >
                Edit SSH target
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {draft === null && !busy && error === null && !formOpen ? (
        <p className="hint">
          Re-authenticate this SSH host. Existing tmux sessions are preserved and
          will reattach after the connection is ready.
        </p>
      ) : null}
      {busy ? (
        <div className="notice" role="status">
          Connecting to {hostLabel}…
        </div>
      ) : null}
      {error !== null ? (
        <div className="error" role="alert">
          {error}
        </div>
      ) : null}
      {formOpen && activeChallenge === null ? (
        <div className="stack" role="group" aria-label="Edit SSH target">
          <div className="field">
            <label htmlFor="wd-reconnect-hostname">Hostname</label>
            <input
              id="wd-reconnect-hostname"
              value={form.hostname}
              autoComplete="off"
              disabled={busy}
              aria-invalid={formErrors.hostname !== undefined}
              aria-describedby={formErrors.hostname !== undefined ? 'wd-reconnect-hostname-error' : undefined}
              onChange={(event) => {
                const next = event.target.value;
                setForm((previous) => ({ ...previous, hostname: next }));
              }}
            />
            {formErrors.hostname !== undefined ? (
              <div className="error" id="wd-reconnect-hostname-error" role="alert">
                {formErrors.hostname}
              </div>
            ) : null}
          </div>
          <div className="field">
            <label htmlFor="wd-reconnect-port">Port</label>
            <input
              id="wd-reconnect-port"
              inputMode="numeric"
              value={form.port}
              autoComplete="off"
              disabled={busy}
              aria-invalid={formErrors.port !== undefined}
              aria-describedby={formErrors.port !== undefined ? 'wd-reconnect-port-error' : undefined}
              onChange={(event) => {
                const next = event.target.value;
                setForm((previous) => ({ ...previous, port: next }));
              }}
            />
            {formErrors.port !== undefined ? (
              <div className="error" id="wd-reconnect-port-error" role="alert">
                {formErrors.port}
              </div>
            ) : null}
          </div>
          <div className="field">
            <label htmlFor="wd-reconnect-username">Username</label>
            <input
              id="wd-reconnect-username"
              value={form.username}
              autoComplete="off"
              disabled={busy}
              aria-invalid={formErrors.username !== undefined}
              aria-describedby={formErrors.username !== undefined ? 'wd-reconnect-username-error' : undefined}
              onChange={(event) => {
                const next = event.target.value;
                setForm((previous) => ({ ...previous, username: next }));
              }}
            />
            {formErrors.username !== undefined ? (
              <div className="error" id="wd-reconnect-username-error" role="alert">
                {formErrors.username}
              </div>
            ) : null}
          </div>
          <div className="field">
            <label htmlFor="wd-reconnect-auth">Authentication method</label>
            <select
              id="wd-reconnect-auth"
              value={form.authKind}
              disabled={busy}
              onChange={(event) => {
                const next = event.target.value as HostAuthKind;
                setForm((previous) => ({ ...previous, authKind: next }));
              }}
            >
              {AUTH_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            {formErrors.authKind !== undefined ? (
              <div className="error" id="wd-reconnect-auth-error" role="alert">
                {formErrors.authKind}
              </div>
            ) : null}
          </div>
          <div className="hint">
            Credentials are requested securely after the host key is verified;
            they are never stored here.
          </div>
        </div>
      ) : null}
      {activeChallenge !== null && !busy ? (
        <div className="field" role="group" aria-label="SSH verification challenge">
          <div className="label">{challengeHeading(activeChallenge.kind)}</div>
          {activeChallenge.kind === 'host_key_changed' ? (
            <div className="notice">
              The host presented a different key than the previously trusted one.
              Accept only if you expected this change.
            </div>
          ) : null}
          {activeChallenge.fingerprint !== undefined ? (
            <strong>Fingerprint: {activeChallenge.fingerprint}</strong>
          ) : null}
          {activeChallenge.keyType !== undefined ? (
            <div className="small">{activeChallenge.keyType}</div>
          ) : null}
          {activeChallenge.prompt !== undefined ? (
            <div className="hint">{activeChallenge.prompt}</div>
          ) : null}
          {secretChallenge ? (
            <form
              id="wd-reconnect-challenge-form"
              onSubmit={(event) => {
                event.preventDefault();
                respondChallenge(true);
              }}
            >
              <label htmlFor="wd-reconnect-secret">
                {activeChallenge.kind === 'password' ? 'SSH password' : 'Key passphrase'}
              </label>
              <SecretInput
                key={activeChallenge.challengeId}
                id="wd-reconnect-secret"
                label={activeChallenge.kind === 'password' ? 'SSH password' : 'Key passphrase'}
                value={secret}
                disabled={busy}
                onChange={setSecret}
              />
            </form>
          ) : null}
          {hostKeyChallenge ? (
            <div className="row">
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => respondChallenge(true)}
              >
                Accept fingerprint
              </button>
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={() => respondChallenge(false)}
              >
                Reject
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </ModalShell>
  );
}
