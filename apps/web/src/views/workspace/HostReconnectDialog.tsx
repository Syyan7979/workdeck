/**
 * Reconnect an existing persisted SSH host through the real host-connection
 * draft flow: POST /hosts/:id/reconnect starts a fresh draft; pending
 * host-key / password / passphrase challenges are answered through the
 * existing /host-connections/:id/challenges/:challengeId endpoint and
 * cancellation deletes the draft best-effort. Secrets stay in component
 * state only and are cleared immediately after submit or close.
 */
import { useEffect, useRef, useState } from 'react';
import {
  ApiError,
  answerHostChallenge,
  deleteHostConnection,
  reconnectHost,
  type HostChallenge,
  type HostConnectionDraft,
} from '../../api/client';
import Icon from '../../components/Icon';
import ModalShell from '../../components/ModalShell';
import { showToast } from '../../components/toast';

export interface HostReconnectDialogProps {
  hostId: string;
  hostLabel: string;
  onClose(): void;
  onReconnected(): void;
}

const CHALLENGE_KINDS: readonly string[] = [
  'host_key_fingerprint',
  'host_key_changed',
  'key_passphrase',
  'password',
];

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

export default function HostReconnectDialog({
  hostId,
  hostLabel,
  onClose,
  onReconnected,
}: HostReconnectDialogProps) {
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
    setError(draftFailureMessage(result));
  }

  function startReconnect(): void {
    if (busy) {
      return;
    }
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    setBusy(true);
    setError(null);
    setSecret('');
    // A fresh reconnect draft replaces any previous local draft; the server
    // expires superseded drafts on its own.
    draftIdRef.current = null;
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
          setError(safeMessage(caught, 'SSH reconnect failed. Check that the host is reachable and try again.'));
          return;
        }
        setError(safeMessage(caught, 'SSH reconnect failed. Check that the host is reachable and try again.'));
      });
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

  return (
    <ModalShell
      title="Reconnect SSH host"
      onClose={handleClose}
      foot={
        <>
          <button type="button" className="ghost" onClick={handleClose}>
            Cancel
          </button>
          {activeChallenge === null ? (
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={startReconnect}
            >
              {primaryLabel}
            </button>
          ) : null}
        </>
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
      {draft === null && !busy && error === null ? (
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
      {activeChallenge !== null ? (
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
            <>
              <label htmlFor="wd-reconnect-secret">
                {activeChallenge.kind === 'password' ? 'SSH password' : 'Key passphrase'}
              </label>
              <input
                id="wd-reconnect-secret"
                type="password"
                autoComplete="new-password"
                aria-label="SSH secret"
                value={secret}
                disabled={busy}
                onChange={(event) => setSecret(event.target.value)}
              />
            </>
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
          ) : (
            <div className="row">
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => respondChallenge(true)}
              >
                Submit securely
              </button>
            </div>
          )}
        </div>
      ) : null}
    </ModalShell>
  );
}
