/**
 * New-session wizard component tests: step navigation and validation, the
 * disabled Remote SSH reason, the live directory browser and git probe
 * display, the basename name default, input preservation when stepping
 * back, the create flow (open + navigate + toast) and no double submission.
 * The hook stubs in the vi.mock factory below are test infrastructure and
 * exist only in this file; the UI store and the toast element are real.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useUiStore } from '../../store/ui';
import NewSessionWizard from './NewSessionWizard';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

// --- stubbed hook state (hoisted for the vi.mock factory) ----------------

const wiz = vi.hoisted(() => ({
  hosts: [] as Array<Record<string, unknown>>,
  probes: {} as Record<string, unknown>,
  probeErrors: {} as Record<string, unknown>,
  directories: {} as Record<string, unknown>,
  createCalls: [] as Array<Record<string, unknown>>,
  openCalls: [] as string[],
  createSucceeds: true,
  draft: null as Record<string, unknown> | null,
  challengeAnswers: [] as Array<Record<string, unknown>>,
  fetchCalls: [] as Array<{url:string; body:Record<string,unknown>}>,
  draftDirectoryRequests: [] as string[],
  draftProbeRequests: [] as string[],
}));

vi.mock('../../api/hooks', () => ({
  useHosts: () => ({ data: wiz.hosts, isPending: false, error: null }),
  useDirectories: (_hostId: string, path: string) => ({
    data: wiz.directories[path],
    isPending: false,
    error: null,
  }),
  useProbeDirectory: (_hostId: string, path: string) => ({
    data: wiz.probes[path],
    isPending: false,
    error: wiz.probeErrors[path] ?? null,
  }),
  useDraftDirectories: (id: string, path: string) => { if(id) wiz.draftDirectoryRequests.push(`${id}:${path}`); return { data: wiz.directories[path], isPending: false, error: null }; },
  useDraftProbe: (id: string, path: string) => { if(id) wiz.draftProbeRequests.push(`${id}:${path}`); return { data: wiz.probes[path], isPending: false, error: null }; },
  useCreateProject: () => ({
    isPending: false,
    mutate: (body: Record<string, unknown>, opts: { onSuccess?: (project: { id: string }) => void }) => {
      wiz.createCalls.push(body);
      if (wiz.createSucceeds) {
        opts.onSuccess?.({ id: 'p-new' });
      }
    },
  }),
  useOpenProject: () => ({
    isPending: false,
    mutate: (projectId: string) => {
      wiz.openCalls.push(projectId);
    },
  }),
}));

// --- fixtures -------------------------------------------------------------

const localHost = {
  id: 'h1',
  kind: 'local',
  label: 'Local machine',
  hostname: 'devbox',
  connection: 'connected',
};

const repoProbe = {
  canonicalPath: '/home/dev/proj',
  accessible: true,
  git: { available: true, isRepo: true, currentBranch: 'main', head: 'abc123' },
};

const plainProbe = {
  canonicalPath: '/home/dev/plain',
  accessible: true,
  git: { available: true, isRepo: false, currentBranch: null, head: null },
};

const listingDev = {
  canonicalPath: '/home/dev',
  parentPath: '/home',
  homePath: '/home/dev',
  entries: [
    { name: 'proj', path: '/home/dev/proj', isDirectory: true, accessible: true },
    { name: 'plain', path: '/home/dev/plain', isDirectory: true, accessible: true },
  ],
};

const listingProj = {
  canonicalPath: '/home/dev/proj',
  parentPath: '/home/dev',
  homePath: '/home/dev',
  entries: [{ name: 'src', path: '/home/dev/proj/src', isDirectory: true, accessible: true }],
};

// --- harness --------------------------------------------------------------

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderWizard(): void {
  useUiStore.getState().openWizard();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<NewSessionWizard />} />
          <Route path="/projects/:id" element={<div data-testid="wd-workspace-marker" />} />
        </Routes>
      </MemoryRouter>,
    );
  });
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function primary(): HTMLButtonElement {
  const buttons = container?.querySelectorAll<HTMLButtonElement>('.dialog-foot button.primary');
  const button = buttons?.[buttons.length - 1];
  if (button === null || button === undefined) {
    throw new Error('primary footer button missing');
  }
  return button;
}

/** Steps 1 → 2, types the path, then continues to step 3. */
async function advanceToStep3(rootPath: string): Promise<void> {
  await click(primary());
  const rootInput = container?.querySelector<HTMLInputElement>('#wd-wizard-root');
  if (rootInput === null || rootInput === undefined) {
    throw new Error('Main directory input missing');
  }
  await setInputValue(rootInput, rootPath);
  await click(primary());
}

beforeEach(() => {
  wiz.hosts = [localHost];
  wiz.probes = {
    '/home/dev/proj': repoProbe,
    '/home/dev/plain': plainProbe,
    '/home/dev': plainProbe,
  };
  wiz.probeErrors = {};
  wiz.directories = {
    '/home/dev': listingDev,
    '/home/dev/proj': listingProj,
  };
  wiz.createCalls = [];
  wiz.openCalls = [];
  wiz.createSucceeds = true;
  wiz.draft = { connectionId: 'draft-ssh', kind: 'ssh', state: 'challenges', challenges: [{ challengeId: 'challenge-fp', kind: 'host_key_fingerprint', fingerprint: 'SHA256:test-fingerprint' }] };
  wiz.challengeAnswers = [];
  wiz.fetchCalls = [];
  wiz.draftDirectoryRequests = [];
  wiz.draftProbeRequests = [];
  let answers = 0;
  vi.spyOn(window, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    wiz.fetchCalls.push({ url, body });
    if (url.endsWith('/host-connections') && init?.method === 'POST') return Response.json(wiz.draft);
    if (url.includes('/challenges/')) {
      wiz.challengeAnswers.push({ ...body });
      answers += 1;
      const snapshots = [
        { connectionId:'draft-ssh', kind:'ssh', state:'challenges', challenges:[{challengeId:'passphrase',kind:'key_passphrase',prompt:'Key passphrase'}] },
        { connectionId:'draft-ssh', kind:'ssh', state:'challenges', challenges:[{challengeId:'password',kind:'password',prompt:'Password'}] },
        { connectionId:'draft-ssh', kind:'ssh', state:'ready', host:{id:'remote-host',kind:'ssh',label:'Remote',connection:'connected'} },
      ];
      return Response.json(snapshots[Math.min(answers - 1, 2)]);
    }
    if (url.includes('/directories?')) return Response.json(listingDev);
    if (url.endsWith('/probe-directory')) return Response.json(repoProbe);
    if (url.includes('/host-connections/')) return new Response(null, { status: 204 });
    return Response.json({});
  });
  useUiStore.getState().resetWizard();
});

it('shows a host fingerprint, requires acceptance and keeps auth secrets out of the wizard store', async () => {
  renderWizard();
  await click(container?.querySelector('.options .option:nth-child(2)') ?? document.createElement('button'));
  await setInputValue(container?.querySelector<HTMLInputElement>('#wd-ssh-host') ?? document.createElement('input'), 'ssh.example.test');
  await click(primary());
  expect(container?.textContent).toContain('SHA256:test-fingerprint');
  expect(useUiStore.getState().wizard).not.toHaveProperty('secret');
  await click([...container!.querySelectorAll('button')].find((button) => button.textContent?.includes('Accept fingerprint'))!);
  expect(wiz.challengeAnswers).toEqual([{ accepted: true }]);
  expect(wiz.fetchCalls.at(-1)?.url).toContain('/challenges/challenge-fp');
});

it('sends sequential passphrase/password challenges ephemerally and creates SSH drafts with selected auth kind', async () => {
  renderWizard();
  await click(container?.querySelector('.options .option:nth-child(2)') ?? document.createElement('button'));
  await setInputValue(container?.querySelector<HTMLInputElement>('#wd-ssh-host') ?? document.createElement('input'), 'ssh.example.test');
  const auth = container?.querySelector<HTMLSelectElement>('#wd-ssh-auth');
  await act(async () => { if(auth) { auth.value='agent'; auth.dispatchEvent(new Event('change',{bubbles:true})); } });
  await click(primary());
  await click([...container!.querySelectorAll('button')].find((button) => button.textContent?.includes('Accept fingerprint'))!);
  const secret = container?.querySelector<HTMLInputElement>('#wd-wizard-secret');
  expect(secret?.type).toBe('password');
  await setInputValue(secret!, 'private-passphrase');
  expect(secret?.type).toBe('password');
  expect(container?.querySelector('.dialog-foot button.ghost')?.textContent?.trim()).toBe('Cancel');
  expect(container?.querySelector('.dialog-foot button[type="submit"]')?.textContent?.trim()).toBe('Submit');
  await click(container!.querySelector('button[aria-label="Show password"]')!);
  expect(secret?.type).toBe('text');
  await click(container!.querySelector('button[aria-label="Hide password"]')!);
  expect(secret?.type).toBe('password');
  await click([...container!.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Submit')!);
  const nextSecret = container!.querySelector<HTMLInputElement>('input#wd-wizard-secret');
  expect(container?.textContent).toContain('SSH password');
  expect(nextSecret?.value).toBe('');
  expect(nextSecret?.type).toBe('password');
  await setInputValue(nextSecret!, 'private-password');
  await click([...container!.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Submit')!);
  expect(container?.querySelector('.wizard-step.current')?.textContent).toContain('Directory');
  expect(wiz.fetchCalls[0]?.body).toMatchObject({kind:'ssh',authKind:'agent',hostname:'ssh.example.test'});
  expect(wiz.challengeAnswers).toEqual([{accepted:true},{accepted:true,value:'private-passphrase'},{accepted:true,value:'private-password'}]);
  expect(JSON.stringify(useUiStore.getState())).not.toContain('private-passphrase');
  expect(JSON.stringify(useUiStore.getState())).not.toContain('private-password');
  expect(localStorage.length).toBe(0);
});

it('requires explicit reacceptance of a changed host key and rejects it safely', async () => {
  wiz.draft = { connectionId:'draft-ssh', kind:'ssh', state:'challenges', challenges:[{challengeId:'changed-key',kind:'host_key_changed',fingerprint:'SHA256:new-key'}] };
  renderWizard();
  await click(container?.querySelector('.options .option:nth-child(2)') ?? document.createElement('button'));
  await setInputValue(container?.querySelector<HTMLInputElement>('#wd-ssh-host') ?? document.createElement('input'), 'ssh.example.test');
  await click(primary());
  expect(container?.textContent).toContain('WARNING: Host key changed');
  expect(container?.textContent).toContain('SHA256:new-key');
  await click([...container!.querySelectorAll('button')].find((button) => button.textContent?.includes('Reject'))!);
  expect(container?.textContent).toContain('SSH host verification was rejected');
  expect(wiz.fetchCalls.some(call => call.url.endsWith('/challenges/changed-key') && call.body.accepted === false)).toBe(true);
});

it('shows retry on authentication failure and starts a fresh draft when retried', async () => {
  wiz.draft = { connectionId:'failed-draft', kind:'ssh', state:'failed' };
  renderWizard();
  await click(container?.querySelector('.options .option:nth-child(2)') ?? document.createElement('button'));
  await setInputValue(container?.querySelector<HTMLInputElement>('#wd-ssh-host') ?? document.createElement('input'), 'ssh.example.test');
  await click(primary());
  expect(container?.textContent).toContain('SSH connection failed');
  await click([...container!.querySelectorAll('button')].find(button => button.textContent?.includes('Retry SSH connection'))!);
  await click(primary());
  expect(wiz.fetchCalls.filter(call => call.url.endsWith('/host-connections'))).toHaveLength(2);
});

it('uses ready SSH draft browse and probe results and retains wizard fields when navigating back', async () => {
  wiz.draft = { connectionId:'draft-ssh', kind:'ssh', state:'challenges', challenges:[{challengeId:'fp',kind:'host_key_fingerprint',fingerprint:'SHA256:ok'}] };
  wiz.directories['/home/dev'] = listingDev;
  wiz.probes['/home/dev/proj'] = repoProbe;
  renderWizard();
  await click(container?.querySelector('.options .option:nth-child(2)') ?? document.createElement('button'));
  await setInputValue(container?.querySelector<HTMLInputElement>('#wd-ssh-host') ?? document.createElement('input'), 'ssh.example.test');
  await click(primary());
  await click([...container!.querySelectorAll('button')].find((button) => button.textContent?.includes('Accept fingerprint'))!);
  for (const value of ['passphrase-value', 'password-value']) {
    await setInputValue(container!.querySelector<HTMLInputElement>('#wd-wizard-secret')!, value);
    await click([...container!.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Submit')!);
  }
  await setInputValue(container?.querySelector<HTMLInputElement>('#wd-wizard-root') ?? document.createElement('input'), '/home/dev/proj');
  await click([...container!.querySelectorAll('button')].find((button) => button.textContent === 'Browse')!);
  expect(container?.textContent).toContain('Directory explorer');
  await click([...container!.querySelectorAll('button')].find((button) => button.textContent?.includes('Select directory'))!);
  expect(wiz.draftDirectoryRequests).toContain('draft-ssh:/home/dev/proj');
  expect(wiz.draftProbeRequests).toContain('draft-ssh:/home/dev/proj');
  await click(primary());
  await click([...container!.querySelectorAll('button.wizard-step.complete')][0]!);
  expect((container?.querySelector('#wd-ssh-host') as HTMLInputElement)?.value).toBe('ssh.example.test');
});

afterEach(async () => {
  if (root !== null) {
    const current = root;
    await act(async () => {
      current.unmount();
    });
  }
  container?.remove();
  container = null;
  root = null;
  document.getElementById('toast')?.remove();
});

// --- tests ----------------------------------------------------------------

it('shows local selected and exposes SSH connection configuration', () => {
  renderWizard();

  expect(container?.querySelector('.dialog')?.getAttribute('aria-label')).toBe('New session');
  expect(container?.querySelector('.wizard-step.current')?.getAttribute('aria-current')).toBe(
    'step',
  );
  expect(container?.querySelector('.wizard-step.current')?.textContent).toContain('Connection');

  const chosen = container?.querySelector('.option.chosen');
  expect(chosen?.textContent).toContain('Local machine');
  expect(chosen?.textContent).toContain('Run terminals on Local machine (devbox).');

  expect(container?.querySelector('.option.unavailable')).toBeNull();
  expect(container?.textContent).toContain('Remote SSH');

  expect(primary().disabled).toBe(false);
  expect(primary().textContent).toBe('Continue');
});

it('advances to Directory, and completed steps are clickable', async () => {
  renderWizard();
  await click(primary());

  expect(container?.querySelector('.wizard-step.current')?.textContent).toContain('Directory');
  expect(container?.querySelector('#wd-wizard-root')).not.toBeNull();

  const completed = container?.querySelector<HTMLButtonElement>('.wizard-step.complete');
  expect(completed?.textContent).toContain('Connection');
  if (completed === null || completed === undefined) {
    throw new Error('completed step button missing');
  }
  await click(completed);
  expect(container?.querySelector('.wizard-step.current')?.textContent).toContain('Connection');
});

it('rejects a relative path with the reference error copy', async () => {
  renderWizard();
  await click(primary());

  const rootInput = container?.querySelector<HTMLInputElement>('#wd-wizard-root');
  if (rootInput === null || rootInput === undefined) {
    throw new Error('Main directory input missing');
  }
  await setInputValue(rootInput, 'relative/path');
  await click(primary());

  expect(container?.querySelector('.dialog .error')?.textContent).toBe(
    'Enter an absolute directory path.',
  );
  expect(container?.querySelector('.wizard-step.current')?.textContent).toContain('Directory');
});

it('shows the live git probe status and defaults the name to the root basename', async () => {
  renderWizard();
  await click(primary());

  const rootInput = container?.querySelector<HTMLInputElement>('#wd-wizard-root');
  if (rootInput === null || rootInput === undefined) {
    throw new Error('Main directory input missing');
  }
  await setInputValue(rootInput, '/home/dev/proj');
  expect(container?.querySelector('#git-detect')?.textContent).toBe(
    'Git repository detected · main',
  );
  await click(primary());

  expect(container?.querySelector('.wizard-step.current')?.textContent).toContain('Name');
  expect(container?.querySelector<HTMLInputElement>('#wd-wizard-name')?.value).toBe('proj');
  const summary = container?.querySelector('.section-box')?.textContent ?? '';
  expect(summary).toContain('Local machine');
  expect(summary).toContain('/home/dev/proj');
  expect(summary).toContain('0 terminals');
  expect(summary).toContain('The session starts empty. Terminals are created separately.');
});

it('treats an honest non-Git directory as valid and selectable', async () => {
  renderWizard();
  await click(primary());

  const rootInput = container?.querySelector<HTMLInputElement>('#wd-wizard-root');
  if (rootInput === null || rootInput === undefined) {
    throw new Error('Main directory input missing');
  }
  await setInputValue(rootInput, '/home/dev/plain');
  expect(container?.querySelector('#git-detect')?.textContent).toBe('Git repository not detected');

  await click(primary());
  expect(container?.querySelector('.wizard-step.current')?.textContent).toContain('Name');
  expect(container?.querySelector<HTMLInputElement>('#wd-wizard-name')?.value).toBe('plain');
});

it('refuses an inaccessible path inline and on Continue', async () => {
  wiz.probes['/home/dev/nope'] = {
    canonicalPath: '/home/dev/nope',
    accessible: false,
    git: { available: true, isRepo: false, currentBranch: null, head: null },
  };
  renderWizard();
  await click(primary());

  const rootInput = container?.querySelector<HTMLInputElement>('#wd-wizard-root');
  if (rootInput === null || rootInput === undefined) {
    throw new Error('Main directory input missing');
  }
  await setInputValue(rootInput, '/home/dev/nope');
  expect(container?.querySelector('.dialog .error')?.textContent).toBe(
    'The directory is not accessible.',
  );

  await click(primary());
  expect(container?.querySelector('.wizard-step.current')?.textContent).toContain('Directory');
  const afterContinue = [...(container?.querySelectorAll('.dialog .error') ?? [])].map(
    (element) => element.textContent,
  );
  expect(afterContinue).toContain('Choose an accessible directory.');
});

it('surfaces a failed probe with the safe server message', async () => {
  const { ApiError } = await import('../../api/client');
  wiz.probeErrors['/home/dev/blocked'] = new ApiError(
    403,
    'PATH_POLICY',
    'The path is outside the allowed roots.',
  );
  renderWizard();
  await click(primary());

  const rootInput = container?.querySelector<HTMLInputElement>('#wd-wizard-root');
  if (rootInput === null || rootInput === undefined) {
    throw new Error('Main directory input missing');
  }
  await setInputValue(rootInput, '/home/dev/blocked');
  expect(container?.querySelector('.dialog .error')?.textContent).toBe(
    'The path is outside the allowed roots.',
  );
});

it('browses real directories: enter, parent, home and Select directory', async () => {
  renderWizard();
  await click(primary());

  const rootInput = container?.querySelector<HTMLInputElement>('#wd-wizard-root');
  if (rootInput === null || rootInput === undefined) {
    throw new Error('Main directory input missing');
  }
  await setInputValue(rootInput, '/home/dev');
  const browseButton = [...container!.querySelectorAll<HTMLButtonElement>('.field button')].find(
    (button) => button.textContent?.includes('Browse'),
  );
  if (browseButton === undefined) {
    throw new Error('Browse button missing');
  }
  await click(browseButton);

  expect(container?.querySelector('.directory-browser')).not.toBeNull();
  expect(
    [...(container?.querySelectorAll('.folder-row') ?? [])].map((row) => row.textContent),
  ).toEqual(expect.arrayContaining(['proj', 'plain']));

  // Enter the proj subdirectory.
  const projRow = [...container!.querySelectorAll<HTMLButtonElement>('.folder-row')].find((row) =>
    row.textContent?.includes('proj'),
  );
  if (projRow === undefined) {
    throw new Error('proj folder row missing');
  }
  await click(projRow);
  expect(
    [...(container?.querySelectorAll('.folder-row') ?? [])].map((row) => row.textContent),
  ).toEqual(expect.arrayContaining(['src']));

  // Parent directory returns to /home/dev.
  const up = container?.querySelector<HTMLButtonElement>('button[aria-label="Parent directory"]');
  if (up === null || up === undefined) {
    throw new Error('Parent directory button missing');
  }
  await click(up);
  expect(
    [...(container?.querySelectorAll('.folder-row') ?? [])].map((row) => row.textContent),
  ).toEqual(expect.arrayContaining(['proj']));
  expect(container?.querySelector<HTMLInputElement>('.path-input')?.value).toBe('/home/dev');

  // Home directory navigates to the listing's homePath.
  const home = container?.querySelector<HTMLButtonElement>('button[aria-label="Home directory"]');
  if (home === null || home === undefined) {
    throw new Error('Home directory button missing');
  }
  await click(home);
  expect(container?.querySelector<HTMLInputElement>('.path-input')?.value).toBe('/home/dev');

  // Select directory commits the canonical path into the field.
  const select = [...container!.querySelectorAll<HTMLButtonElement>('.browser-bottom button')].find(
    (button) => button.textContent?.includes('Select directory'),
  );
  if (select === undefined) {
    throw new Error('Select directory button missing');
  }
  await click(select);
  expect(container?.querySelector('.directory-browser')).toBeNull();
  expect(container?.querySelector<HTMLInputElement>('#wd-wizard-root')?.value).toBe('/home/dev');
});

it('preserves inputs when stepping back and forward', async () => {
  renderWizard();
  await advanceToStep3('/home/dev/proj');

  const nameInput = container?.querySelector<HTMLInputElement>('#wd-wizard-name');
  if (nameInput === null || nameInput === undefined) {
    throw new Error('Session name input missing');
  }
  await setInputValue(nameInput, 'Custom name');

  const back = [...container!.querySelectorAll<HTMLButtonElement>('.dialog-foot button.ghost')].find(
    (button) => button.textContent === 'Back',
  );
  if (back === undefined) {
    throw new Error('Back button missing');
  }
  await click(back);

  expect(container?.querySelector('.wizard-step.current')?.textContent).toContain('Directory');
  expect(container?.querySelector<HTMLInputElement>('#wd-wizard-root')?.value).toBe('/home/dev/proj');

  await click(primary());
  expect(container?.querySelector<HTMLInputElement>('#wd-wizard-name')?.value).toBe('Custom name');
});

it('creates the session, opens it, toasts and navigates to the workspace', async () => {
  renderWizard();
  await advanceToStep3('/home/dev/proj');

  const create = primary();
  expect(create.textContent).toBe('Create session');
  await click(create);

  expect(wiz.createCalls).toEqual([
    { name: 'proj', connectionId: 'h1', rootPath: '/home/dev/proj' },
  ]);
  expect(wiz.openCalls).toEqual(['p-new']);
  expect(useUiStore.getState().wizard.open).toBe(false);
  expect(document.getElementById('toast')?.textContent).toBe('Session created');
  expect(container?.querySelector('[data-testid="wd-workspace-marker"]')).not.toBeNull();
});

it('creates an SSH session with its ready draft id rather than the host id', async () => {
  wiz.draft = {
    connectionId: 'draft-ssh',
    kind: 'ssh',
    state: 'ready',
    host: { id: 'remote-host', kind: 'ssh', label: 'Remote', connection: 'connected' },
  };
  renderWizard();
  await click(container?.querySelector('.options .option:nth-child(2)') ?? document.createElement('button'));
  await click(primary());
  const rootInput = container?.querySelector<HTMLInputElement>('#wd-wizard-root');
  if (rootInput === null || rootInput === undefined) throw new Error('Main directory input missing');
  await setInputValue(rootInput, '/home/dev/proj');
  await click(primary());
  await click(primary());

  expect(wiz.createCalls).toEqual([
    { name: 'proj', connectionId: 'draft-ssh', rootPath: '/home/dev/proj' },
  ]);
});

it('requires a session name before creating', async () => {
  renderWizard();
  await advanceToStep3('/home/dev/proj');

  const nameInput = container?.querySelector<HTMLInputElement>('#wd-wizard-name');
  if (nameInput === null || nameInput === undefined) {
    throw new Error('Session name input missing');
  }
  await setInputValue(nameInput, '');
  await click(primary());

  expect(container?.querySelector('.dialog .error')?.textContent).toBe('Enter a session name.');
  expect(wiz.createCalls).toEqual([]);
});

it('disables Create session while the create is pending (no double submit)', async () => {
  wiz.createSucceeds = false; // The mutation never settles.
  renderWizard();
  await advanceToStep3('/home/dev/proj');

  const create = primary();
  await click(create);
  expect(wiz.createCalls).toHaveLength(1);
  expect(primary().disabled).toBe(true);

  // A second click must not submit again.
  await click(primary());
  expect(wiz.createCalls).toHaveLength(1);
});
