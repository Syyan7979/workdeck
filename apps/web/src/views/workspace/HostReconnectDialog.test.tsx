/**
 * HostReconnectDialog tests: explicit reconnect start, host-key and
 * password/passphrase challenges, changed-key rejection, API failure/retry,
 * best-effort draft cancellation and ephemeral secret handling. The client
 * module is stubbed with test-local spies; ApiError stays real.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import HostReconnectDialog from './HostReconnectDialog';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

const api = vi.hoisted(() => ({
  reconnectHost: vi.fn(),
  answerHostChallenge: vi.fn(),
  deleteHostConnection: vi.fn(),
}));

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    reconnectHost: api.reconnectHost,
    answerHostChallenge: api.answerHostChallenge,
    deleteHostConnection: api.deleteHostConnection,
  };
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let onClose: ReturnType<typeof vi.fn<() => void>>;
let onReconnected: ReturnType<typeof vi.fn<() => void>>;

function renderDialog(): void {
  onClose = vi.fn<() => void>();
  onReconnected = vi.fn<() => void>();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <HostReconnectDialog
        hostId="h-ssh"
        hostLabel="dev@ssh.example.test"
        onClose={onClose}
        onReconnected={onReconnected}
      />,
    );
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function click(element: Element | null | undefined): void {
  if (element === null || element === undefined) {
    throw new Error('click target not found');
  }
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

function buttonWithText(text: string): HTMLButtonElement | undefined {
  return [...(container?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
    (button) => button.textContent?.trim() === text || button.textContent?.includes(text),
  );
}

function typeInto(input: Element | null | undefined, value: string): void {
  if (input === null || input === undefined) {
    throw new Error('input not found');
  }
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  api.reconnectHost.mockReset();
  api.answerHostChallenge.mockReset();
  api.deleteHostConnection.mockReset();
  api.deleteHostConnection.mockResolvedValue(undefined);
  localStorage.clear();
  sessionStorage.clear();
  document.getElementById('toast')?.remove();
});

afterEach(async () => {
  if (root !== null) {
    const current = root;
    await act(async () => {
      current.unmount();
    });
  }
  root = null;
  container?.remove();
  container = null;
  document.getElementById('toast')?.remove();
  vi.restoreAllMocks();
});

describe('HostReconnectDialog', () => {
  it('waits for the explicit Reconnect action and calls onReconnected/onClose on ready', async () => {
    api.reconnectHost.mockResolvedValue({
      connectionId: 'draft-r1',
      kind: 'ssh',
      state: 'ready',
      host: { id: 'h-ssh', kind: 'ssh', label: 'dev@ssh.example.test', connection: 'connected' },
    });
    renderDialog();
    expect(api.reconnectHost).not.toHaveBeenCalled();
    expect(container?.textContent).toContain('dev@ssh.example.test');

    click(buttonWithText('Reconnect'));
    await settle();

    expect(api.reconnectHost).toHaveBeenCalledWith('h-ssh');
    expect(api.deleteHostConnection).not.toHaveBeenCalled();
    expect(onReconnected).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('accepts a fingerprint, submits a password ephemerally, and clears the secret', async () => {
    api.reconnectHost.mockResolvedValue({
      connectionId: 'draft-1',
      kind: 'ssh',
      state: 'challenges',
      challenges: [
        {
          challengeId: 'fp-1',
          kind: 'host_key_fingerprint',
          fingerprint: 'SHA256:fingerprint-one',
          keyType: 'ssh-ed25519',
        },
      ],
    });
    api.answerHostChallenge
      .mockResolvedValueOnce({
        connectionId: 'draft-1',
        kind: 'ssh',
        state: 'challenges',
        challenges: [{ challengeId: 'pw-1', kind: 'password', prompt: 'Enter password' }],
      })
      .mockResolvedValueOnce({
        connectionId: 'draft-1',
        kind: 'ssh',
        state: 'ready',
      });

    renderDialog();
    click(buttonWithText('Reconnect'));
    await settle();
    expect(container?.textContent).toContain('Verify host fingerprint');
    expect(container?.textContent).toContain('SHA256:fingerprint-one');

    click(buttonWithText('Accept fingerprint'));
    await settle();
    expect(api.answerHostChallenge).toHaveBeenCalledWith('draft-1', 'fp-1', { accepted: true });

    const passwordInput = container?.querySelector<HTMLInputElement>('input[aria-label="SSH secret"]');
    expect(passwordInput?.type).toBe('password');
    typeInto(passwordInput, 'super-secret-password');
    click(buttonWithText('Submit securely'));
    await settle();

    expect(api.answerHostChallenge).toHaveBeenLastCalledWith('draft-1', 'pw-1', {
      accepted: true,
      value: 'super-secret-password',
    });
    expect(passwordInput?.value).toBe('');
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.body.innerHTML).not.toContain('super-secret-password');
    expect(onReconnected).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('validates a passphrase before answering and clears it after submit', async () => {
    api.reconnectHost.mockResolvedValue({
      connectionId: 'draft-key',
      kind: 'ssh',
      state: 'challenges',
      challenges: [{ challengeId: 'pass-1', kind: 'key_passphrase' }],
    });
    api.answerHostChallenge.mockResolvedValue({
      connectionId: 'draft-key',
      kind: 'ssh',
      state: 'ready',
    });

    renderDialog();
    click(buttonWithText('Reconnect'));
    await settle();
    click(buttonWithText('Submit securely'));
    expect(api.answerHostChallenge).not.toHaveBeenCalled();
    expect(container?.textContent).toContain('Enter the key passphrase.');

    const input = container?.querySelector<HTMLInputElement>('input[aria-label="SSH secret"]');
    typeInto(input, 'passphrase-only');
    click(buttonWithText('Submit securely'));
    await settle();
    expect(api.answerHostChallenge).toHaveBeenCalledWith('draft-key', 'pass-1', {
      accepted: true,
      value: 'passphrase-only',
    });
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('rejects a changed host key explicitly, deletes the draft and closes honestly', async () => {
    api.reconnectHost.mockResolvedValue({
      connectionId: 'draft-changed',
      kind: 'ssh',
      state: 'challenges',
      challenges: [
        { challengeId: 'changed-1', kind: 'host_key_changed', fingerprint: 'SHA256:new-key' },
      ],
    });
    api.answerHostChallenge.mockRejectedValue(
      new ApiError(403, 'HOST_KEY_REJECTED', 'The host key was rejected.'),
    );

    renderDialog();
    click(buttonWithText('Reconnect'));
    await settle();
    expect(container?.textContent).toContain('WARNING: Host key changed');
    expect(container?.textContent).toContain('SHA256:new-key');
    expect(api.answerHostChallenge).not.toHaveBeenCalled();

    click(buttonWithText('Reject'));
    await settle();

    expect(api.answerHostChallenge).toHaveBeenCalledWith('draft-changed', 'changed-1', {
      accepted: false,
    });
    expect(api.deleteHostConnection).toHaveBeenCalledWith('draft-changed');
    expect(container?.textContent).toContain('SSH host verification was rejected');
    expect(document.getElementById('toast')?.textContent).toContain(
      'SSH host verification was rejected',
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onReconnected).not.toHaveBeenCalled();
  });

  it('turns an SSH_HOST_KEY_CHANGED error into an explicit updated challenge', async () => {
    api.reconnectHost.mockResolvedValue({
      connectionId: 'draft-2',
      kind: 'ssh',
      state: 'challenges',
      challenges: [{ challengeId: 'fp-2', kind: 'host_key_fingerprint', fingerprint: 'SHA256:old' }],
    });
    api.answerHostChallenge
      .mockRejectedValueOnce(
        new ApiError(
          502,
          'SSH_HOST_KEY_CHANGED',
          'The host key changed; accept the new fingerprint explicitly.',
          {
            details: {
              connectionId: 'draft-2',
              challenge: {
                challengeId: 'changed-2',
                kind: 'host_key_changed',
                fingerprint: 'SHA256:new',
              },
            },
          },
        ),
      )
      .mockResolvedValueOnce({ connectionId: 'draft-2', kind: 'ssh', state: 'ready' });

    renderDialog();
    click(buttonWithText('Reconnect'));
    await settle();
    click(buttonWithText('Accept fingerprint'));
    await settle();

    expect(container?.textContent).toContain('WARNING: Host key changed');
    expect(container?.textContent).toContain('SHA256:new');
    click(buttonWithText('Accept fingerprint'));
    await settle();
    expect(api.answerHostChallenge).toHaveBeenLastCalledWith('draft-2', 'changed-2', {
      accepted: true,
    });
    expect(onReconnected).toHaveBeenCalledTimes(1);
  });

  it('shows the safe API failure and retries with a fresh reconnect draft', async () => {
    api.reconnectHost
      .mockRejectedValueOnce(new ApiError(502, 'SSH_AUTH_FAILED', 'SSH authentication failed.'))
      .mockResolvedValueOnce({ connectionId: 'draft-retry', kind: 'ssh', state: 'ready' });

    renderDialog();
    click(buttonWithText('Reconnect'));
    await settle();
    expect(container?.textContent).toContain('SSH authentication failed.');
    expect(onReconnected).not.toHaveBeenCalled();

    click(buttonWithText('Retry'));
    await settle();
    expect(api.reconnectHost).toHaveBeenCalledTimes(2);
    expect(api.reconnectHost).toHaveBeenLastCalledWith('h-ssh');
    expect(onReconnected).toHaveBeenCalledTimes(1);
  });

  it('shows a failed draft message and retries from scratch', async () => {
    api.reconnectHost
      .mockResolvedValueOnce({
        connectionId: 'draft-failed',
        kind: 'ssh',
        state: 'failed',
        message: 'SSH authentication failed; check your credentials.',
      })
      .mockResolvedValueOnce({ connectionId: 'draft-ok', kind: 'ssh', state: 'ready' });

    renderDialog();
    click(buttonWithText('Reconnect'));
    await settle();
    expect(container?.textContent).toContain('SSH authentication failed; check your credentials.');
    click(buttonWithText('Retry'));
    await settle();
    expect(api.reconnectHost).toHaveBeenCalledTimes(2);
    expect(onReconnected).toHaveBeenCalledTimes(1);
  });

  it('deletes an active draft best-effort on cancel without waiting and clears secrets', async () => {
    api.reconnectHost.mockResolvedValue({
      connectionId: 'draft-cancel',
      kind: 'ssh',
      state: 'challenges',
      challenges: [{ challengeId: 'pw-cancel', kind: 'password' }],
    });
    // Cleanup promise never settles: cancel/close must not hang on it.
    api.deleteHostConnection.mockReturnValue(new Promise<void>(() => undefined));

    renderDialog();
    click(buttonWithText('Reconnect'));
    await settle();
    const input = container?.querySelector<HTMLInputElement>('input[aria-label="SSH secret"]');
    typeInto(input, 'never-persisted');
    expect(container?.textContent).toContain('SSH password');

    click(buttonWithText('Cancel'));

    expect(api.deleteHostConnection).toHaveBeenCalledWith('draft-cancel');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(container?.querySelector('input[aria-label="SSH secret"]')).toBeNull();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('deletes an active draft when closed with the dialog X', async () => {
    api.reconnectHost.mockResolvedValue({
      connectionId: 'draft-close',
      kind: 'ssh',
      state: 'challenges',
      challenges: [{ challengeId: 'fp-close', kind: 'host_key_fingerprint', fingerprint: 'SHA256:x' }],
    });

    renderDialog();
    click(buttonWithText('Reconnect'));
    await settle();
    click(container?.querySelector('button[aria-label="Close"]'));
    expect(api.deleteHostConnection).toHaveBeenCalledWith('draft-close');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
