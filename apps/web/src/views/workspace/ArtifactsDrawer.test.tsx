/**
 * Artifact drawer component tests: real list/filter/search/selection
 * behavior, the authenticated anchor/zip/download wiring, inert preview
 * variants and empty/error states. Query hooks are local test doubles; the
 * UI store, toasts and browser clipboard/object-URL mocks are real.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { ArtifactRoot, Terminal } from '@workdeck/shared';
import { ApiError } from '../../api/client';
import { useUiStore } from '../../store/ui';
import ArtifactsDrawer, {
  artifactAge,
  artifactAttribution,
  artifactExtension,
  artifactIconName,
  artifactSourceLabel,
  artifactTypeLabel,
  formatArtifactBytes,
} from './ArtifactsDrawer';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

type ArtifactFixture = {
  id: string;
  projectId: string;
  terminalId: string | null;
  terminalName: string | null;
  branch?: string | null;
  name: string;
  path: string;
  sizeBytes: number;
  mime?: string;
  source: 'registered' | 'discovered';
  registeredAt: string;
  modifiedAt?: string;
  sha256?: string;
  availability: 'available' | 'missing' | 'changed' | 'unreachable' | 'denied';
};

const api = vi.hoisted(() => {
  const calls: Array<{ name: string; vars: unknown }> = [];
  const state: {
    artifacts: ArtifactFixture[];
    countsByTerminal: Record<string, number>;
    totalCountOverride: number | null;
    listPending: boolean;
    listError: unknown;
    detailData: ArtifactFixture | null;
    detailError: unknown;
    previewData: unknown;
    previewError: unknown;
    downloadError: unknown;
    roots: ArtifactRoot[];
    rootsPending: boolean;
    rootsError: unknown;
    mutationErrors: Record<string, unknown | null>;
  } = {
    artifacts: [],
    countsByTerminal: {},
    totalCountOverride: null,
    listPending: false,
    listError: null,
    detailData: null,
    detailError: null,
    previewData: null,
    previewError: null,
    downloadError: null,
    roots: [],
    rootsPending: false,
    rootsError: null,
    mutationErrors: {},
  };

  const mutation = (name: string) => ({
    mutate: (
      vars: unknown,
      options?: { onSuccess?: () => void; onError?: (error: unknown) => void },
    ) => {
      calls.push({ name, vars });
      if (name === 'downloadArtifactsZip' && state.downloadError !== null) {
        options?.onError?.(state.downloadError);
        return;
      }
      const mutationError = state.mutationErrors[name];
      if (mutationError !== undefined && mutationError !== null) {
        options?.onError?.(mutationError);
        return;
      }
      options?.onSuccess?.();
    },
    mutateAsync: async (vars: unknown) => {
      calls.push({ name, vars });
    },
    isPending: false,
  });

  return { calls, state, mutation };
});

vi.mock('../../api/hooks', () => ({
  useArtifacts: () => ({
    data:
      api.state.listPending
        ? undefined
        : {
            items: api.state.artifacts,
            nextCursor: null,
            totalCount: api.state.totalCountOverride ?? api.state.artifacts.length,
            countsByTerminal: api.state.countsByTerminal,
            projectOnlyCount: api.state.artifacts.filter((artifact) => artifact.terminalId === null).length,
          },
    isPending: api.state.listPending,
    isError: api.state.listError !== null,
    error: api.state.listError,
  }),
  useArtifact: (_projectId: string, artifactId: string | null) => ({
    data:
      api.state.detailData ??
      (artifactId === null ? undefined : api.state.artifacts.find((artifact) => artifact.id === artifactId)),
    isPending: false,
    isError: api.state.detailError !== null,
    error: api.state.detailError,
  }),
  useArtifactPreview: (_projectId: string, artifactId: string | null) => ({
    data: artifactId === null || api.state.previewError !== null ? undefined : api.state.previewData,
    isPending: false,
    isError: artifactId !== null && api.state.previewError !== null,
    error: api.state.previewError,
  }),
  useDownloadArtifactsZip: () => api.mutation('downloadArtifactsZip'),
  useArtifactRoots: () => ({
    data: api.state.rootsPending ? undefined : api.state.roots,
    isPending: api.state.rootsPending,
    isError: api.state.rootsError !== null,
    error: api.state.rootsError,
  }),
  useCreateArtifactRoot: () => api.mutation('createArtifactRoot'),
  useUpdateArtifactRoot: () => api.mutation('updateArtifactRoot'),
  useDeleteArtifactRoot: () => api.mutation('deleteArtifactRoot'),
  useRefreshArtifacts: () => api.mutation('refreshArtifacts'),
}));

function makeTerminal(overrides: Partial<Terminal> = {}): Terminal {
  return {
    id: 't1',
    projectId: 'p1',
    name: 'Main',
    directoryMode: 'root',
    cwd: '/home/dev/project',
    branch: 'main',
    baseRef: null,
    runtime: 'shell',
    fontPx: 14,
    transport: 'connected',
    process: 'running',
    activity: 'idle',
    unreadCount: 0,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

function makeArtifact(overrides: Partial<ArtifactFixture> = {}): ArtifactFixture {
  return {
    id: 'a1',
    projectId: 'p1',
    terminalId: 't1',
    terminalName: 'Main',
    branch: 'main',
    name: 'handoff.md',
    path: '/home/dev/project/artifacts/handoff.md',
    sizeBytes: 512,
    mime: 'text/markdown',
    source: 'registered',
    registeredAt: '2026-12-19T06:00:00.000Z',
    availability: 'available',
    ...overrides,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let onClose: Mock;
let onOpenTerminal: Mock;
const clipboardWrites: string[] = [];

function renderDrawer(terminals: Terminal[] = [makeTerminal(), makeTerminal({ id: 't2', name: 'Props' })]): void {
  onClose = vi.fn();
  onOpenTerminal = vi.fn();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <ArtifactsDrawer
        projectId="p1"
        projectName="The Life Archives"
        terminals={terminals}
        onClose={() => onClose()}
        onOpenTerminal={(terminalId) => onOpenTerminal(terminalId)}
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

function pointerDown(target: EventTarget): void {
  act(() => {
    target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  });
}

function clickCheckbox(element: Element | null | undefined): void {
  if (element === null || element === undefined) {
    throw new Error('checkbox target not found');
  }
  act(() => {
    (element as HTMLInputElement).click();
  });
}

function type(input: Element | null | undefined, value: string): void {
  if (input === null || input === undefined) {
    throw new Error('input target not found');
  }
  act(() => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function selectValue(select: Element | null | undefined, value: string): void {
  if (select === null || select === undefined) {
    throw new Error('select target not found');
  }
  act(() => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    descriptor?.set?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function text(selector: string): string {
  return container?.querySelector(selector)?.textContent ?? '';
}

function rowTexts(): Array<string | null | undefined> {
  return [...(container?.querySelectorAll('.artifact-row .artifact-name') ?? [])].map(
    (node) => node.textContent,
  );
}

function toastText(): string {
  return document.getElementById('toast')?.textContent ?? '';
}

beforeEach(() => {
  api.calls.length = 0;
  api.state.artifacts = [];
  api.state.countsByTerminal = {};
  api.state.totalCountOverride = null;
  api.state.listPending = false;
  api.state.listError = null;
  api.state.detailData = null;
  api.state.detailError = null;
  api.state.previewData = null;
  api.state.previewError = null;
  api.state.downloadError = null;
  api.state.roots = [];
  api.state.rootsPending = false;
  api.state.rootsError = null;
  api.state.mutationErrors = {};
  clipboardWrites.length = 0;
  useUiStore.getState().resetWorkspace();
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (value: string) => {
        clipboardWrites.push(value);
      },
    },
  });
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
  useUiStore.getState().resetWorkspace();
  document.getElementById('toast')?.remove();
  document.querySelectorAll('.menu').forEach((node) => node.remove());
  vi.restoreAllMocks();
});

describe('artifact display helpers', () => {
  it('derives extension, icons, type labels, sizes, ages and snapshot attribution', () => {
    expect(artifactExtension('HANDOFF.MD')).toBe('md');
    expect(artifactExtension('/tmp/archive.ZIP')).toBe('zip');
    expect(artifactExtension('README')).toBe('file');
    expect(artifactIconName('bundle.zip')).toBe('archive');
    expect(artifactIconName('preview.png')).toBe('image');
    expect(artifactIconName('photo.jpeg')).toBe('image');
    expect(artifactIconName('report.json')).toBe('codefile');
    expect(artifactIconName('notes.md')).toBe('file');
    expect(artifactIconName('unknown.bin')).toBe('file');
    expect(artifactTypeLabel('md')).toBe('Markdown');
    expect(artifactTypeLabel('zip')).toBe('ZIP archives');
    expect(artifactTypeLabel('png')).toBe('Images');
    expect(artifactTypeLabel('json')).toBe('JSON');
    expect(artifactTypeLabel('txt')).toBe('Text');
    expect(artifactTypeLabel('csv')).toBe('CSV');
    expect(formatArtifactBytes(512)).toBe('512 B');
    expect(formatArtifactBytes(2048)).toBe('2.0 KB');
    expect(artifactAge(new Date(0).toISOString(), 30_000)).toBe('Just now');
    expect(artifactAge(new Date(0).toISOString(), 5 * 60_000)).toBe('5 min ago');
    expect(artifactAge(new Date(0).toISOString(), 2 * 60 * 60_000)).toBe('2h ago');
    expect(artifactAttribution(makeArtifact({ terminalId: 'gone', terminalName: 'Props snapshot' }))).toBe(
      'Props snapshot',
    );
    expect(artifactAttribution(makeArtifact({ terminalId: 'gone', terminalName: null }))).toBe(
      'Removed terminal',
    );
    expect(artifactAttribution(makeArtifact({ terminalId: null, terminalName: null }))).toBe('Project');
    expect(artifactSourceLabel('registered')).toBe('Registered');
    expect(artifactSourceLabel('discovered')).toBe('Discovered');
  });
});

describe('artifact list view', () => {
  it('dismisses only when the pointer goes down outside the drawer', () => {
    renderDrawer();
    pointerDown(container!.querySelector('.artifact-head')!);
    expect(onClose).not.toHaveBeenCalled();
    pointerDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders real rows newest-first with metadata, filters, anchors and production empty selection state', () => {
    api.state.artifacts = [
      makeArtifact({
        id: 'a-old',
        terminalId: 't2',
        terminalName: 'Props',
        name: 'review.zip',
        path: '/home/dev/project-worktrees/props/review.zip',
        sizeBytes: 2048,
        registeredAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
      }),
      makeArtifact({
        id: 'a-new',
        terminalId: 't1',
        terminalName: 'Main',
        name: 'handoff.md',
        path: '/home/dev/project/artifacts/handoff.md',
        sizeBytes: 512,
        registeredAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      }),
      makeArtifact({
        id: 'a-gone',
        terminalId: 'removed',
        terminalName: 'Snapshot terminal',
        name: 'report.json',
        path: '/srv/report.json',
        sizeBytes: 30,
        mime: 'application/json',
        registeredAt: new Date(Date.now() - 30 * 60_000).toISOString(),
      }),
      makeArtifact({
        id: 'a-project',
        terminalId: null,
        terminalName: null,
        name: 'project.png',
        path: '/srv/project.png',
        sizeBytes: 100,
        mime: 'image/png',
        registeredAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      }),
    ];
    renderDrawer();
    expect(container?.querySelector('.artifact-panel')?.getAttribute('aria-label')).toBe('Artifacts');
    expect(text('.artifact-head h2')).toBe('Artifacts');
    expect(text('.artifact-head .small')).toBe('The Life Archives');
    expect(rowTexts()).toEqual(['handoff.md', 'report.json', 'project.png', 'review.zip']);

    const firstRow = container?.querySelector('.artifact-row');
    expect(firstRow?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.getAttribute('aria-label')).toBe(
      'Select handoff.md',
    );
    expect(firstRow?.querySelector('.artifact-meta')?.textContent).toBe(
      'Main · Registered · 512 B · 5 min ago',
    );
    expect(firstRow?.querySelector('.artifact-file-icon')).not.toBeNull();
    const anchor = firstRow?.querySelector<HTMLAnchorElement>('a.artifact-download');
    expect(anchor?.getAttribute('href')).toBe('/api/v1/projects/p1/artifacts/a-new/download');
    expect(anchor?.getAttribute('download')).toBe('handoff.md');
    expect(anchor?.getAttribute('aria-label')).toBe('Download handoff.md');

    const removedRow = container?.querySelectorAll('.artifact-row')[1];
    expect(removedRow?.querySelector('.artifact-meta')?.textContent).toContain('Snapshot terminal');
    const projectRow = container?.querySelectorAll('.artifact-row')[2];
    expect(projectRow?.querySelector('.artifact-meta')?.textContent).toContain('Project');

    const terminalOptions = [...(container?.querySelectorAll('#artifact-terminal-filter option') ?? [])].map(
      (option) => [option.getAttribute('value'), option.textContent],
    );
    expect(terminalOptions).toEqual([
      ['all', 'All terminals'],
      ['t1', 'Main'],
      ['t2', 'Props'],
      ['removed', 'Removed terminal'],
    ]);
    const typeOptions = [...(container?.querySelectorAll('#artifact-type-filter option') ?? [])].map(
      (option) => [option.getAttribute('value'), option.textContent],
    );
    expect(typeOptions).toEqual([
      ['all', 'All types'],
      ['json', 'JSON'],
      ['md', 'Markdown'],
      ['png', 'Images'],
      ['zip', 'ZIP archives'],
    ]);
    expect(
      [...(container?.querySelectorAll('#artifact-sort-by option') ?? [])].map(
        (option) => [option.getAttribute('value'), option.textContent],
      ),
    ).toEqual([
      ['date', 'Date'],
      ['name', 'Name'],
      ['size', 'Size'],
      ['type', 'Type'],
    ]);
    expect(container?.querySelector<HTMLSelectElement>('#artifact-sort-by')?.value).toBe('date');
    expect(container?.querySelector<HTMLSelectElement>('#artifact-sort-order')?.value).toBe('desc');
    expect(text('.artifact-select-row')).toContain('4 files');
    expect(text('.artifact-foot')).toContain('0 selected');
    expect(
      [...(container?.querySelectorAll('.artifact-foot button') ?? [])].some(
        (button) => button.textContent === 'Clear',
      ),
    ).toBe(false);
    const zipButton = [...(container?.querySelectorAll('.artifact-foot button') ?? [])].find((button) =>
      button.textContent?.includes('Download ZIP'),
    ) as HTMLButtonElement;
    expect(zipButton.disabled).toBe(true);
    click(container?.querySelector('button[aria-label="Close artifacts"]'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('searches name/path/attribution case-insensitively and persists selection across search and type', () => {
    const sameTime = new Date(Date.now() - 60_000).toISOString();
    api.state.artifacts = [
      makeArtifact({
        id: 'a-md',
        name: 'Alpha.md',
        path: '/home/dev/project/artifacts/Alpha.md',
        terminalName: 'Main',
        registeredAt: sameTime,
      }),
      makeArtifact({
        id: 'a-zip',
        terminalId: 't2',
        terminalName: 'Props',
        name: 'bundle.zip',
        path: '/home/dev/project-worktrees/props/bundle.zip',
        registeredAt: sameTime,
      }),
      makeArtifact({
        id: 'a-json',
        terminalId: 't2',
        terminalName: 'Props',
        name: 'data.json',
        path: '/srv/data.json',
        registeredAt: sameTime,
      }),
    ];
    renderDrawer();

    type(container?.querySelector('#artifact-search'), 'alpha');
    expect(rowTexts()).toEqual(['Alpha.md']);
    expect(text('.artifact-select-row')).toContain('1 file');
    clickCheckbox(container?.querySelector('.artifact-row input[type="checkbox"]'));
    expect(text('.artifact-foot')).toContain('1 selected');
    expect(useUiStore.getState().workspace.artifactView.selectedIds).toEqual(['a-md']);

    type(container?.querySelector('#artifact-search'), 'PROPS');
    expect(rowTexts()).toEqual(['bundle.zip', 'data.json']);
    expect(useUiStore.getState().workspace.artifactView.selectedIds).toEqual(['a-md']);
    expect(text('.artifact-foot')).toContain('1 selected');

    type(container?.querySelector('#artifact-search'), '/srv/data');
    expect(rowTexts()).toEqual(['data.json']);
    type(container?.querySelector('#artifact-search'), '');
    expect(rowTexts()).toHaveLength(3);

    selectValue(container?.querySelector('#artifact-type-filter'), 'zip');
    expect(rowTexts()).toEqual(['bundle.zip']);
    expect(text('.artifact-foot')).toContain('1 selected');

    clickCheckbox(container?.querySelector('#artifact-select-all'));
    expect(useUiStore.getState().workspace.artifactView.selectedIds).toEqual(['a-md', 'a-zip']);
    expect(text('.artifact-foot')).toContain('2 selected');
    clickCheckbox(container?.querySelector('#artifact-select-all'));
    expect(useUiStore.getState().workspace.artifactView.selectedIds).toEqual(['a-md']);
    expect(text('.artifact-foot')).toContain('1 selected');

    selectValue(container?.querySelector('#artifact-terminal-filter'), 't2');
    expect(useUiStore.getState().workspace.artifactView.scope).toBe('t2');
    expect(useUiStore.getState().workspace.artifactView.selectedIds).toEqual([]);
    expect(text('.artifact-foot')).toContain('0 selected');
    expect(text('.artifact-head .small')).toBe('The Life Archives · Props');
  });

  it('sorts artifacts by date, name, size, and type in ascending or descending order', () => {
    api.state.artifacts = [
      makeArtifact({
        id: 'zip',
        name: 'zeta.zip',
        sizeBytes: 30,
        registeredAt: '2026-12-28T00:00:00.000Z',
      }),
      makeArtifact({
        id: 'md',
        name: 'alpha.md',
        sizeBytes: 10,
        registeredAt: '2026-12-30T00:00:00.000Z',
      }),
      makeArtifact({
        id: 'json',
        name: 'middle.json',
        sizeBytes: 20,
        registeredAt: '2026-12-29T00:00:00.000Z',
      }),
    ];
    renderDrawer();

    expect(rowTexts()).toEqual(['alpha.md', 'middle.json', 'zeta.zip']);

    selectValue(container?.querySelector('#artifact-sort-by'), 'name');
    expect(rowTexts()).toEqual(['zeta.zip', 'middle.json', 'alpha.md']);
    selectValue(container?.querySelector('#artifact-sort-order'), 'asc');
    expect(rowTexts()).toEqual(['alpha.md', 'middle.json', 'zeta.zip']);

    selectValue(container?.querySelector('#artifact-sort-by'), 'size');
    expect(rowTexts()).toEqual(['alpha.md', 'middle.json', 'zeta.zip']);
    selectValue(container?.querySelector('#artifact-sort-order'), 'desc');
    expect(rowTexts()).toEqual(['zeta.zip', 'middle.json', 'alpha.md']);

    selectValue(container?.querySelector('#artifact-sort-by'), 'type');
    expect(rowTexts()).toEqual(['zeta.zip', 'alpha.md', 'middle.json']);
    selectValue(container?.querySelector('#artifact-sort-order'), 'asc');
    expect(rowTexts()).toEqual(['middle.json', 'alpha.md', 'zeta.zip']);

    selectValue(container?.querySelector('#artifact-sort-by'), 'date');
    expect(rowTexts()).toEqual(['zeta.zip', 'middle.json', 'alpha.md']);
  });

  it('select-all toggles only visible rows, clear empties selection, and terminal scope resets it', () => {
    api.state.artifacts = [
      makeArtifact({ id: 'a1', name: 'one.md' }),
      makeArtifact({ id: 'a2', terminalId: 't1', terminalName: 'Main', name: 'two.md' }),
      makeArtifact({ id: 'a3', terminalId: 't2', terminalName: 'Props', name: 'three.zip' }),
    ];
    renderDrawer();
    type(container?.querySelector('#artifact-search'), 'one');
    clickCheckbox(container?.querySelector('#artifact-select-all'));
    expect(useUiStore.getState().workspace.artifactView.selectedIds).toEqual(['a1']);
    type(container?.querySelector('#artifact-search'), '');
    clickCheckbox(container?.querySelector('#artifact-select-all'));
    expect(new Set(useUiStore.getState().workspace.artifactView.selectedIds)).toEqual(new Set(['a1', 'a2', 'a3']));
    expect(text('.artifact-foot')).toContain('3 selected');
    click(
      [...(container?.querySelectorAll('.artifact-foot button') ?? [])].find(
        (button) => button.textContent === 'Clear',
      ),
    );
    expect(useUiStore.getState().workspace.artifactView.selectedIds).toEqual([]);
    expect(text('.artifact-foot')).toContain('0 selected');

    clickCheckbox(container?.querySelector('.artifact-row input[type="checkbox"]'));
    expect(useUiStore.getState().workspace.artifactView.selectedIds).toEqual(['a1']);
    selectValue(container?.querySelector('#artifact-terminal-filter'), 't2');
    expect(useUiStore.getState().workspace.artifactView.selectedIds).toEqual([]);
    expect(rowTexts()).toEqual(['three.zip']);
  });

  it('shows the truthful empty state with no artifacts', () => {
    renderDrawer();
    expect(text('.artifact-panel .activity-empty')).toBe('No artifacts yet.');
    expect(container?.querySelectorAll('.artifact-row')).toHaveLength(0);
  });

  it('shows the no-matching state when filters exclude all rows', () => {
    api.state.artifacts = [makeArtifact()];
    renderDrawer();
    type(container?.querySelector('#artifact-search'), 'does-not-exist');
    expect(text('.artifact-panel .activity-empty')).toBe('No matching artifacts.');
  });

  it('shows the honest server error when the artifact list fails', () => {
    api.state.listError = new ApiError(404, 'ARTIFACT_NOT_FOUND', 'Project artifacts were not found.');
    renderDrawer();
    expect(text('.artifact-panel .activity-empty')).toBe('Project artifacts were not found.');
  });
});

describe('artifact preview and actions', () => {
  it('opens an inert text preview, copies the real path, and hides Open terminal for removed sources', async () => {
    api.state.artifacts = [
      makeArtifact({ id: 'a1', terminalId: 't1', terminalName: 'Main', name: 'handoff.md', path: '/home/dev/project/artifacts/handoff.md' }),
    ];
    api.state.previewData = { kind: 'text', text: '<script>alert(1)</script> literal', truncated: false };
    renderDrawer();
    clickCheckbox(container?.querySelector('.artifact-row input[type="checkbox"]'));
    click(container?.querySelector('.artifact-file'));

    expect(text('.artifact-preview h3')).toBe('handoff.md');
    expect(text('.artifact-preview .small')).toBe('Main · Registered · 512 B');
    expect(text('.artifact-path')).toBe('/home/dev/project/artifacts/handoff.md');
    expect(text('.artifact-text')).toBe('<script>alert(1)</script> literal');
    expect(container?.querySelector('.artifact-preview-content script')).toBeNull();
    expect(container?.querySelector('.artifact-tools')).toBeNull();
    expect(text('.artifact-head h2')).toBe('Artifacts');

    const download = container?.querySelector<HTMLAnchorElement>('.artifact-preview-foot a.artifact-download');
    expect(download?.getAttribute('href')).toBe('/api/v1/projects/p1/artifacts/a1/download');
    expect(download?.getAttribute('download')).toBe('handoff.md');

    click(
      [...(container?.querySelectorAll('.artifact-preview-foot button') ?? [])].find(
        (button) => button.textContent?.includes('Open terminal'),
      ),
    );
    expect(onOpenTerminal).toHaveBeenCalledWith('t1');
    expect(api.calls.filter((call) => call.name === 'downloadArtifactsZip')).toHaveLength(0);

    click(
      [...(container?.querySelectorAll('.artifact-preview-foot button') ?? [])].find(
        (button) => button.textContent?.includes('Copy path'),
      ),
    );
    await settle();
    expect(clipboardWrites).toContain('/home/dev/project/artifacts/handoff.md');
    expect(toastText()).toBe('Artifact path copied');

    click(container?.querySelector('.artifact-preview-close'));
    expect(container?.querySelector('.artifact-preview')).toBeNull();
    expect(text('.artifact-foot')).toContain('1 selected');
    expect(rowTexts()).toEqual(['handoff.md']);
  });

  it('hides Open terminal for removed sources and falls back honestly on clipboard failure', async () => {
    api.state.artifacts = [
      makeArtifact({
        id: 'a-gone',
        terminalId: 'removed',
        terminalName: null,
        name: 'report.json',
        path: '/srv/report.json',
      }),
    ];
    api.state.previewData = { kind: 'text', text: '{}', truncated: false };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => Promise.reject(new Error('denied')) },
    });
    renderDrawer();
    click(container?.querySelector('.artifact-file'));
    expect(text('.artifact-preview .small')).toContain('Removed terminal');
    expect(
      [...(container?.querySelectorAll('.artifact-preview-foot button') ?? [])].some(
        (button) => button.textContent?.includes('Open terminal'),
      ),
    ).toBe(false);
    click(
      [...(container?.querySelectorAll('.artifact-preview-foot button') ?? [])].find(
        (button) => button.textContent?.includes('Copy path'),
      ),
    );
    await settle();
    expect(toastText()).toBe('/srv/report.json');

    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    click(
      [...(container?.querySelectorAll('.artifact-preview-foot button') ?? [])].find(
        (button) => button.textContent?.includes('Copy path'),
      ),
    );
    expect(toastText()).toBe('/srv/report.json');
  });

  it('renders zip entry rows without extraction and safe raster images with disposal', async () => {
    api.state.artifacts = [
      makeArtifact({ id: 'a-zip', name: 'bundle.zip', path: '/srv/bundle.zip' }),
      makeArtifact({ id: 'a-png', name: 'preview.png', path: '/srv/preview.png', mime: 'image/png' }),
    ];
    api.state.previewData = {
      kind: 'zip_entries',
      entries: [
        { name: 'HANDOFF.md', sizeBytes: 12 },
        { name: 'report.json', sizeBytes: 34, compressedBytes: 20 },
      ],
      truncated: false,
    };
    renderDrawer();
    click(container?.querySelectorAll('.artifact-file')[0]);
    expect(text('.archive-entries')).toContain('HANDOFF.md');
    expect(text('.archive-entries')).toContain('report.json');
    expect(container?.querySelectorAll('.archive-entries .row')).toHaveLength(2);
    click(container?.querySelector('.artifact-preview-close'));

    const createObjectURL = vi.fn(() => 'blob:preview-image');
    const revokeObjectURL = vi.fn();
    const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL });
    try {
      api.state.previewData = {
        kind: 'image',
        blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
        mime: 'image/png',
      };
      click(container?.querySelectorAll('.artifact-file')[1]);
      await settle();
      const image = container?.querySelector<HTMLImageElement>('img.artifact-image');
      expect(image?.getAttribute('src')).toBe('blob:preview-image');
      expect(image?.getAttribute('alt')).toBe('preview.png');
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      click(container?.querySelector('.artifact-preview-close'));
      await settle();
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview-image');
    } finally {
      if (originalCreate === undefined) {
        delete (URL as unknown as Record<string, unknown>)['createObjectURL'];
      } else {
        Object.defineProperty(URL, 'createObjectURL', originalCreate);
      }
      if (originalRevoke === undefined) {
        delete (URL as unknown as Record<string, unknown>)['revokeObjectURL'];
      } else {
        Object.defineProperty(URL, 'revokeObjectURL', originalRevoke);
      }
    }
  });

  it('shows metadata/download fallback for unsupported/oversized previews and honest preview errors', async () => {
    api.state.artifacts = [
      makeArtifact({ id: 'a-pdf', name: 'spec.pdf', path: '/srv/spec.pdf', mime: 'application/pdf', sizeBytes: 4096 }),
    ];
    api.state.previewData = {
      kind: 'unsupported',
      mime: 'application/pdf',
      sizeBytes: 4096,
      reason: 'unsupported',
    };
    renderDrawer();
    click(container?.querySelector('.artifact-file'));
    expect(text('.artifact-preview-content')).toContain('Preview unavailable');
    expect(text('.artifact-preview-content')).toContain('application/pdf');
    expect(text('.artifact-preview-content')).toContain('cannot be previewed');
    expect(text('.artifact-preview .small')).toBe('Main · Registered · 4.0 KB');
    expect(text('.artifact-path')).toBe('/srv/spec.pdf');
    expect(container?.querySelector('.artifact-preview-foot a.artifact-download')).not.toBeNull();
    click(container?.querySelector('.artifact-preview-close'));

    api.state.previewData = {
      kind: 'unsupported',
      mime: 'application/octet-stream',
      sizeBytes: 999999,
      reason: 'too_large',
    };
    click(container?.querySelector('.artifact-file'));
    expect(text('.artifact-preview-content')).toContain('too large to preview');
    click(container?.querySelector('.artifact-preview-close'));

    api.state.previewError = new ApiError(404, 'ARTIFACT_NOT_FOUND', 'Artifact not found.');
    click(container?.querySelector('.artifact-file'));
    expect(text('.artifact-preview-content')).toContain('Artifact not found.');
  });

  it('executes the real ZIP mutation with selected IDs and reports success or failure honestly', () => {
    api.state.artifacts = [
      makeArtifact({ id: 'a1', name: 'handoff.md' }),
      makeArtifact({ id: 'a2', name: 'review.zip' }),
    ];
    renderDrawer();
    clickCheckbox(container?.querySelectorAll('.artifact-row input[type="checkbox"]')[0]);
    clickCheckbox(container?.querySelectorAll('.artifact-row input[type="checkbox"]')[1]);
    const zipButton = [...(container?.querySelectorAll('.artifact-foot button') ?? [])].find((button) =>
      button.textContent?.includes('Download ZIP'),
    ) as HTMLButtonElement;
    expect(zipButton.disabled).toBe(false);
    click(zipButton);
    expect(api.calls).toContainEqual({
      name: 'downloadArtifactsZip',
      vars: {
        projectId: 'p1',
        artifactIds: ['a1', 'a2'],
        fallbackFilename: 'the-life-archives-artifacts.zip',
      },
    });
    expect(toastText()).toBe('ZIP download started');

    api.state.downloadError = new ApiError(409, 'ARTIFACT_UNAVAILABLE', 'Artifact unavailable.');
    click(zipButton);
    expect(toastText()).toBe('Download failed: Artifact unavailable.');
  });

  it('closes preview first on Escape, then the drawer, unless a higher menu or dialog is open', () => {
    api.state.artifacts = [makeArtifact()];
    api.state.previewData = { kind: 'text', text: 'body', truncated: false };
    renderDrawer();
    click(container?.querySelector('.artifact-file'));
    expect(container?.querySelector('.artifact-preview')).not.toBeNull();

    const menu = document.createElement('div');
    menu.className = 'menu';
    document.body.append(menu);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(container?.querySelector('.artifact-preview')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    menu.remove();

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.append(dialog);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(container?.querySelector('.artifact-preview')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    dialog.remove();

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(container?.querySelector('.artifact-preview')).toBeNull();
    expect(container?.querySelector('.artifact-row')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('uses the fresh detail response for preview metadata', () => {
    api.state.artifacts = [makeArtifact({ id: 'a1', name: 'stale.md', path: '/stale/stale.md' })];
    api.state.detailData = makeArtifact({
      id: 'a1',
      name: 'fresh.md',
      path: '/fresh/fresh.md',
      availability: 'changed',
    });
    api.state.previewData = { kind: 'text', text: 'fresh', truncated: false };
    renderDrawer();
    click(container?.querySelector('.artifact-file'));
    expect(text('.artifact-preview h3')).toBe('fresh.md');
    expect(text('.artifact-path')).toBe('/fresh/fresh.md');
  });

  it('shows Registered vs Discovered source labels from the API in rows and preview metadata', () => {
    api.state.artifacts = [
      makeArtifact({
        id: 'a-discovered',
        terminalId: null,
        terminalName: null,
        name: 'found.txt',
        path: '/srv/found.txt',
        source: 'discovered',
      }),
    ];
    api.state.previewData = { kind: 'text', text: 'found', truncated: false };
    renderDrawer();
    const meta = container?.querySelector('.artifact-row .artifact-meta')?.textContent ?? '';
    expect(meta).toContain('Project · Discovered');
    expect(meta).not.toContain('Registered');
    click(container?.querySelector('.artifact-file'));
    const previewMeta = text('.artifact-preview .small');
    expect(previewMeta).toContain('Project · Discovered');
    expect(previewMeta).not.toContain('Registered');
  });
});

describe('artifact root configuration dialog', () => {
  function openRootsDialog(): Element {
    click(container?.querySelector('button[aria-label="Configure artifact roots"]'));
    const dialog = container?.querySelector('[role="dialog"]');
    if (dialog === null || dialog === undefined) {
      throw new Error('artifact roots dialog did not open');
    }
    return dialog;
  }

  it('opens from the artifact drawer header and shows an honest empty state', () => {
    renderDrawer();
    expect(container?.querySelector('button[aria-label="Configure artifact roots"]')?.getAttribute('title')).toBe(
      'Configure artifact roots',
    );
    const dialog = openRootsDialog();
    expect(dialog.getAttribute('aria-label')).toBe('Artifact roots');
    expect(dialog.textContent).toContain('No artifact roots configured.');
    expect(dialog.textContent).toContain('never deleted');
    expect(container?.querySelectorAll('[data-root-id]')).toHaveLength(0);
  });

  it('lists real roots with scope, path and discovery state, then adds terminal-scoped and project-wide roots', () => {
    api.state.roots = [
      {
        id: 'r1',
        projectId: 'p1',
        terminalId: null,
        path: '/srv/project-artifacts',
        discoveryEnabled: true,
      },
      {
        id: 'r2',
        projectId: 'p1',
        terminalId: 't2',
        path: '/srv/props-artifacts',
        discoveryEnabled: false,
      },
    ];
    renderDrawer();
    const dialog = openRootsDialog();
    const rows = [...(container?.querySelectorAll('[data-root-id]') ?? [])];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('Project-wide');
    expect(rows[0]?.textContent).toContain('/srv/project-artifacts');
    expect(rows[0]?.textContent).toContain('Discovery enabled');
    expect(rows[1]?.textContent).toContain('Props');
    expect(rows[1]?.textContent).toContain('/srv/props-artifacts');
    expect(rows[1]?.textContent).toContain('Discovery disabled');

    const pathInput = () => dialog.querySelector('#artifact-root-path');
    const addForm = () => pathInput()?.closest('form') ?? null;
    const addButton = () =>
      [...(addForm()?.querySelectorAll('button') ?? [])].find((button) =>
        button.textContent?.includes('Add root'),
      );
    type(pathInput(), '/srv/project-wide');
    click(addButton());
    expect(api.calls).toContainEqual({
      name: 'createArtifactRoot',
      vars: {
        projectId: 'p1',
        body: { path: '/srv/project-wide', discoveryEnabled: true },
      },
    });
    const projectBody = (
      api.calls.find((call) => call.name === 'createArtifactRoot')?.vars as {
        body: Record<string, unknown>;
      }
    ).body;
    expect('terminalId' in projectBody).toBe(false);

    selectValue(dialog.querySelector('#artifact-root-scope'), 't2');
    type(pathInput(), '/srv/terminal-root');
    clickCheckbox(addForm()?.querySelector('input[type="checkbox"]'));
    click(addButton());
    expect(api.calls).toContainEqual({
      name: 'createArtifactRoot',
      vars: {
        projectId: 'p1',
        body: { terminalId: 't2', path: '/srv/terminal-root', discoveryEnabled: false },
      },
    });
  });

  it('edits discoveryEnabled and path through a patch request', () => {
    api.state.roots = [
      {
        id: 'r1',
        projectId: 'p1',
        terminalId: 't1',
        path: '/srv/root',
        discoveryEnabled: false,
      },
    ];
    renderDrawer();
    const dialog = openRootsDialog();
    click(dialog.querySelector('button[aria-label="Edit root /srv/root"]'));
    const editInput = dialog.querySelector('input[aria-label="Edit root path"]');
    expect((editInput as HTMLInputElement).value).toBe('/srv/root');
    type(editInput, '/srv/edited-root');
    const editForm = editInput?.closest('form');
    clickCheckbox(editForm?.querySelector('input[type="checkbox"]'));
    click(
      [...(editForm?.querySelectorAll('button') ?? [])].find((button) =>
        button.textContent?.includes('Save root'),
      ),
    );
    expect(api.calls).toContainEqual({
      name: 'updateArtifactRoot',
      vars: {
        projectId: 'p1',
        rootId: 'r1',
        body: { path: '/srv/edited-root', discoveryEnabled: true },
      },
    });
    expect(dialog.querySelector('input[aria-label="Edit root path"]')).toBeNull();
  });

  it('deletes root configuration only after confirming and notes that host files are never deleted', () => {
    api.state.roots = [
      {
        id: 'r1',
        projectId: 'p1',
        terminalId: null,
        path: '/srv/root',
        discoveryEnabled: true,
      },
    ];
    renderDrawer();
    const dialog = openRootsDialog();
    click(dialog.querySelector('button[aria-label="Remove root /srv/root"]'));
    const confirm = container?.querySelector('[role="dialog"][aria-label="Remove artifact root"]');
    expect(confirm?.textContent).toContain('/srv/root');
    expect(confirm?.textContent).toContain('configuration only');
    expect(confirm?.textContent).toContain('never deleted');
    click(
      [...(confirm?.querySelectorAll('button') ?? [])].find((button) =>
        button.textContent?.includes('Remove root'),
      ),
    );
    expect(api.calls).toContainEqual({
      name: 'deleteArtifactRoot',
      vars: { projectId: 'p1', rootId: 'r1' },
    });
    expect(toastText()).toBe('Artifact root configuration removed');
  });

  it('triggers artifact discovery refresh and reports API list/mutation failures honestly', () => {
    api.state.rootsError = new ApiError(403, 'PATH_POLICY', 'Artifact roots could not be loaded.');
    renderDrawer();
    let dialog = openRootsDialog();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
      'Artifact roots could not be loaded.',
    );
    click([...dialog.querySelectorAll('button')].find((button) => button.textContent?.includes('Close')));
    expect(container?.querySelector('[role="dialog"]')).toBeNull();

    api.state.rootsError = null;
    api.state.mutationErrors = {
      createArtifactRoot: new ApiError(400, 'INVALID_PATH', 'path does not exist on the host.'),
      refreshArtifacts: new ApiError(503, 'HOST_UNREACHABLE', 'The target host is unreachable.'),
    };
    dialog = openRootsDialog();
    click([...dialog.querySelectorAll('button')].find((button) => button.textContent?.includes('Refresh artifacts')));
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('The target host is unreachable.');
    type(dialog.querySelector('#artifact-root-path'), '/srv/missing');
    const addForm = dialog.querySelector('#artifact-root-path')?.closest('form');
    click([...(addForm?.querySelectorAll('button') ?? [])].find((button) => button.textContent?.includes('Add root')));
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('path does not exist on the host.');
    expect((dialog.querySelector('#artifact-root-path') as HTMLInputElement | null)?.value).toBe('/srv/missing');

    api.state.mutationErrors = {};
    click([...dialog.querySelectorAll('button')].find((button) => button.textContent?.includes('Refresh artifacts')));
    expect(api.calls).toContainEqual({
      name: 'refreshArtifacts',
      vars: { projectId: 'p1' },
    });
    expect(toastText()).toBe('Artifact discovery refresh finished');
  });

  it('keeps the roots dialog mounted with its local state when switching between list and preview', () => {
    api.state.artifacts = [makeArtifact()];
    api.state.previewData = { kind: 'text', text: '# Hi', truncated: false };
    renderDrawer();
    const dialog = openRootsDialog();
    const pathInput = dialog.querySelector('#artifact-root-path');
    type(pathInput, '/srv/in-progress');

    // Switch the drawer from list to preview while the dialog is open.
    click(container?.querySelector('.artifact-file'));
    const previewDialog = container?.querySelector('[role="dialog"]');
    expect(previewDialog).toBe(dialog);
    expect((dialog.querySelector('#artifact-root-path') as HTMLInputElement).value).toBe(
      '/srv/in-progress',
    );

    // And back to the list view.
    click(container?.querySelector('.artifact-preview-close'));
    expect(container?.querySelector('[role="dialog"]')).toBe(dialog);
    expect((dialog.querySelector('#artifact-root-path') as HTMLInputElement).value).toBe(
      '/srv/in-progress',
    );
  });
});
