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
  updateHost: vi.fn(),
  answerHostChallenge: vi.fn(),
  deleteHostConnection: vi.fn(),
}));

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    reconnectHost: api.reconnectHost,
    updateHost: api.updateHost,
    answerHostChallenge: api.answerHostChallenge,
    deleteHostConnection: api.deleteHostConnection,
  };
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let onClose: ReturnType<typeof vi.fn<() => void>>;
let onReconnected: ReturnType<typeof vi.fn<() => void>>;
let onTargetUpdated: ReturnType<typeof vi.fn<() => void>>;

interface DialogTargetProps {
  hostname?: string | undefined;
  port?: number | undefined;
  username?: string | undefined;
  authKind?: 'config' | 'key' | 'agent' | 'password' | undefined;
}

function renderDialog(target: DialogTargetProps = {}): void {
  onClose = vi.fn<() => void>();
  onReconnected = vi.fn<() => void>();
  onTargetUpdated = vi.fn<() => void>();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <HostReconnectDialog
        hostId="h-ssh"
        hostLabel="dev@ssh.example.test"
        hostname={target.hostname}
        port={target.port}
        username={target.username}
        authKind={target.authKind}
        onTargetUpdated={onTargetUpdated}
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

function selectOption(select: Element | null | undefined, value: string): void {
  if (select === null || select === undefined) {
    throw new Error('select not found');
  }
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

beforeEach(() => {
  api.reconnectHost.mockReset();
  api.updateHost.mockReset();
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
  it('places Cancel and the primary reconnect action at opposite footer sides', () => {
    renderDialog();

    const actions = container?.querySelector('.dialog-foot .host-reconnect-dialog-actions');
    expect(actions?.firstElementChild?.textContent?.trim()).toBe('Cancel');
    expect(actions?.lastElementChild?.textContent?.trim()).toBe('Reconnect');
    expect(actions?.children).toHaveLength(2);
  });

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

    const passwordInput = container?.querySelector<HTMLInputElement>('#wd-reconnect-secret');
    expect(passwordInput?.type).toBe('password');
    typeInto(passwordInput, 'super-secret-password');
    expect(container?.querySelector('.dialog-foot .host-reconnect-dialog-actions button')?.textContent?.trim()).toBe('Cancel');
    expect(container?.querySelector('.dialog-foot button[type="submit"]')?.textContent?.trim()).toBe('Submit');
    const revealButton = container?.querySelector<HTMLButtonElement>('button[aria-label="Show password"]');
    expect(revealButton?.type).toBe('button');
    expect(revealButton?.getAttribute('aria-pressed')).toBe('false');
    expect(revealButton?.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    click(revealButton);
    expect(passwordInput?.type).toBe('text');
    expect(container?.querySelector('button[aria-label="Hide password"]')?.getAttribute('aria-pressed')).toBe('true');
    click(container?.querySelector('button[aria-label="Hide password"]'));
    expect(passwordInput?.type).toBe('password');
    click(buttonWithText('Submit'));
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
    click(buttonWithText('Submit'));
    expect(api.answerHostChallenge).not.toHaveBeenCalled();
    expect(container?.textContent).toContain('Enter the key passphrase.');

    const input = container?.querySelector<HTMLInputElement>('#wd-reconnect-secret');
    typeInto(input, 'passphrase-only');
    click(buttonWithText('Submit'));
    await settle();
    expect(api.answerHostChallenge).toHaveBeenCalledWith('draft-key', 'pass-1', {
      accepted: true,
      value: 'passphrase-only',
    });
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('hides a submitted password challenge while waiting and shows the returned sequential challenge', async () => {
    api.reconnectHost.mockResolvedValue({
      connectionId: 'draft-sequential',
      kind: 'ssh',
      state: 'challenges',
      challenges: [{ challengeId: 'password-1', kind: 'password', prompt: 'Enter the old password' }],
    });
    let resolveAnswer!: (draft: {
      connectionId: string;
      kind: 'ssh';
      state: 'challenges';
      challenges: { challengeId: string; kind: 'key_passphrase'; prompt: string }[];
    }) => void;
    api.answerHostChallenge.mockReturnValue(
      new Promise((resolve) => {
        resolveAnswer = resolve;
      }),
    );

    renderDialog();
    click(buttonWithText('Reconnect'));
    await settle();
    expect(container?.textContent).toContain('Enter the old password');

    typeInto(container?.querySelector('#wd-reconnect-secret'), 'submitted-password');
    click(buttonWithText('Submit'));

    expect(api.answerHostChallenge).toHaveBeenCalledWith('draft-sequential', 'password-1', {
      accepted: true,
      value: 'submitted-password',
    });
    expect(container?.querySelector('[role="status"]')?.textContent).toContain('Connecting to');
    expect(container?.textContent).not.toContain('Enter the old password');
    expect(container?.querySelector('#wd-reconnect-secret')).toBeNull();
    expect(buttonWithText('Submit')).toBeUndefined();

    await act(async () => {
      resolveAnswer({
        connectionId: 'draft-sequential',
        kind: 'ssh',
        state: 'challenges',
        challenges: [{ challengeId: 'passphrase-2', kind: 'key_passphrase', prompt: 'Enter the next passphrase' }],
      });
    });

    expect(container?.textContent).toContain('Enter the next passphrase');
    expect(container?.querySelector('#wd-reconnect-secret')).not.toBeNull();
    expect(container?.querySelector('[role="status"]')).toBeNull();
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
    const input = container?.querySelector<HTMLInputElement>('#wd-reconnect-secret');
    typeInto(input, 'never-persisted');
    expect(container?.textContent).toContain('SSH password');

    click(buttonWithText('Cancel'));

    expect(api.deleteHostConnection).toHaveBeenCalledWith('draft-cancel');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(container?.querySelector('#wd-reconnect-secret')).toBeNull();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('summarizes the current target, prefills Edit SSH target, and offers no secret field', () => {
    renderDialog({
      hostname: 'ssh.example.test',
      port: 2222,
      username: 'dev',
      authKind: 'key',
    });

    expect(container?.textContent).toContain('dev@ssh.example.test:2222');
    expect(container?.textContent).toContain('Authentication: Key');
    expect(buttonWithText('Edit SSH target')).toBeDefined();
    expect(container?.querySelector('#wd-reconnect-hostname')).toBeNull();

    click(buttonWithText('Edit SSH target'));

    const hostname = container?.querySelector<HTMLInputElement>('#wd-reconnect-hostname');
    const port = container?.querySelector<HTMLInputElement>('#wd-reconnect-port');
    const username = container?.querySelector<HTMLInputElement>('#wd-reconnect-username');
    const auth = container?.querySelector<HTMLSelectElement>('#wd-reconnect-auth');
    expect(hostname?.value).toBe('ssh.example.test');
    expect(port?.value).toBe('2222');
    expect(username?.value).toBe('dev');
    expect(auth?.value).toBe('key');
    expect([...(auth?.options ?? [])].map((option) => option.textContent)).toEqual([
      'Existing SSH config',
      'Key',
      'Agent',
      'Password',
    ]);
    expect(container?.querySelector('input[type="password"]')).toBeNull();
    expect(container?.textContent).not.toContain('Passphrase');
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('auto-opens the editable target form with a safe message when the host-key scan is unreachable', async () => {
    api.reconnectHost.mockRejectedValue(
      new ApiError(
        503,
        'HOST_UNREACHABLE',
        'Could not scan the host key of the target; it is unreachable or refuses ssh.',
      ),
    );
    renderDialog({
      hostname: 'old.example.test',
      port: 2200,
      username: 'dev',
      authKind: 'config',
    });

    click(buttonWithText('Reconnect'));
    await settle();

    expect(container?.querySelector('.error')?.textContent).toContain(
      'Could not scan the host key',
    );
    expect(container?.textContent).toContain('correct the SSH target details');
    const hostname = container?.querySelector<HTMLInputElement>('#wd-reconnect-hostname');
    expect(hostname?.value).toBe('old.example.test');
    expect(container?.querySelector<HTMLInputElement>('#wd-reconnect-port')?.value).toBe('2200');
    expect(buttonWithText('Save and reconnect')).toBeDefined();
    expect(api.updateHost).not.toHaveBeenCalled();
  });

  it('validates hostname, username and integer port locally before saving', async () => {
    renderDialog({
      hostname: 'ssh.example.test',
      port: 22,
      username: 'dev',
      authKind: 'config',
    });
    click(buttonWithText('Edit SSH target'));

    typeInto(container?.querySelector('#wd-reconnect-hostname'), '');
    typeInto(container?.querySelector('#wd-reconnect-username'), '');
    typeInto(container?.querySelector('#wd-reconnect-port'), '70000');
    click(buttonWithText('Save and reconnect'));

    expect(container?.textContent).toContain('Enter a hostname.');
    expect(container?.textContent).toContain('Enter a username.');
    expect(container?.textContent).toContain('Enter a port number between 1 and 65535.');
    expect(api.updateHost).not.toHaveBeenCalled();

    typeInto(container?.querySelector('#wd-reconnect-hostname'), 'new.example.test');
    typeInto(container?.querySelector('#wd-reconnect-username'), 'ops');
    typeInto(container?.querySelector('#wd-reconnect-port'), '2.5');
    click(buttonWithText('Save and reconnect'));
    expect(container?.textContent).toContain('Enter a port number between 1 and 65535.');
    expect(api.updateHost).not.toHaveBeenCalled();
  });

  it('saves the target, invalidates, reconnects and requires explicit fingerprint acceptance', async () => {
    const order: string[] = [];
    api.updateHost.mockImplementation(async () => {
      order.push('update');
      return {
        id: 'h-ssh',
        kind: 'ssh',
        label: 'ops@new.example.test',
        hostname: 'new.example.test',
        port: 2222,
        username: 'ops',
        authKind: 'agent',
        connection: 'disconnected',
      };
    });
    api.reconnectHost.mockImplementation(async () => {
      order.push('reconnect');
      return {
        connectionId: 'draft-new',
        kind: 'ssh',
        state: 'challenges',
        challenges: [
          {
            challengeId: 'fp-new',
            kind: 'host_key_fingerprint',
            fingerprint: 'SHA256:new-target',
            keyType: 'ssh-ed25519',
          },
        ],
      };
    });
    api.answerHostChallenge.mockResolvedValue({
      connectionId: 'draft-new',
      kind: 'ssh',
      state: 'ready',
    });
    renderDialog({
      hostname: 'old.example.test',
      port: 22,
      username: 'dev',
      authKind: 'config',
    });

    click(buttonWithText('Edit SSH target'));
    typeInto(container?.querySelector('#wd-reconnect-hostname'), 'new.example.test');
    typeInto(container?.querySelector('#wd-reconnect-port'), '2222');
    typeInto(container?.querySelector('#wd-reconnect-username'), 'ops');
    selectOption(container?.querySelector('#wd-reconnect-auth'), 'agent');
    act(() => {
      onTargetUpdated.mockImplementation(() => {
        order.push('invalidate');
      });
    });

    click(buttonWithText('Save and reconnect'));
    await settle();
    await settle();

    expect(api.updateHost).toHaveBeenCalledWith('h-ssh', {
      hostname: 'new.example.test',
      port: 2222,
      username: 'ops',
      authKind: 'agent',
    });
    expect(order).toEqual(['update', 'invalidate', 'reconnect']);
    expect(api.reconnectHost).toHaveBeenCalledWith('h-ssh');
    expect(container?.textContent).toContain('Verify host fingerprint');
    expect(container?.textContent).toContain('SHA256:new-target');
    expect(container?.textContent).toContain('ops@new.example.test:2222');
    expect(api.answerHostChallenge).not.toHaveBeenCalled();
    expect(onReconnected).not.toHaveBeenCalled();

    click(buttonWithText('Accept fingerprint'));
    await settle();
    expect(api.answerHostChallenge).toHaveBeenCalledWith('draft-new', 'fp-new', { accepted: true });
    expect(onReconnected).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('keeps the form and entered values for correction when PATCH fails', async () => {
    api.updateHost.mockRejectedValue(
      new ApiError(400, 'VALIDATION_ERROR', 'Hostname is invalid.'),
    );
    renderDialog({
      hostname: 'old.example.test',
      port: 22,
      username: 'dev',
      authKind: 'config',
    });

    click(buttonWithText('Edit SSH target'));
    typeInto(container?.querySelector('#wd-reconnect-hostname'), 'bad host');
    click(buttonWithText('Save and reconnect'));
    await settle();

    expect(container?.querySelector('.error')?.textContent).toContain('Hostname is invalid.');
    const hostname = container?.querySelector<HTMLInputElement>('#wd-reconnect-hostname');
    expect(hostname?.value).toBe('bad host');
    expect(container?.querySelector('#wd-reconnect-port')).not.toBeNull();
    expect(api.reconnectHost).not.toHaveBeenCalled();
    expect(onTargetUpdated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('deletes an existing reconnect draft before PATCHing an edited target', async () => {
    api.reconnectHost.mockResolvedValueOnce({
      connectionId: 'draft-stale',
      kind: 'ssh',
      state: 'failed',
      message: 'SSH authentication failed; check your credentials.',
    });
    api.updateHost.mockResolvedValue({
      id: 'h-ssh',
      kind: 'ssh',
      label: 'dev@new.example.test',
      hostname: 'new.example.test',
      port: 22,
      username: 'dev',
      authKind: 'config',
      connection: 'disconnected',
    });
    api.reconnectHost.mockResolvedValueOnce({
      connectionId: 'draft-fresh',
      kind: 'ssh',
      state: 'ready',
      host: { id: 'h-ssh', kind: 'ssh', label: 'dev@new.example.test', connection: 'connected' },
    });
    renderDialog({
      hostname: 'old.example.test',
      port: 22,
      username: 'dev',
      authKind: 'config',
    });

    click(buttonWithText('Reconnect'));
    await settle();
    click(buttonWithText('Edit SSH target'));
    typeInto(container?.querySelector('#wd-reconnect-hostname'), 'new.example.test');
    click(buttonWithText('Save and reconnect'));
    await settle();
    await settle();

    expect(api.deleteHostConnection).toHaveBeenCalledWith('draft-stale');
    expect(api.updateHost).toHaveBeenCalledWith('h-ssh', {
      hostname: 'new.example.test',
      port: 22,
      username: 'dev',
      authKind: 'config',
    });
    expect(onReconnected).toHaveBeenCalledTimes(1);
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
