/**
 * Mobile artifact drawer hardening tests (G5): full-screen drawer structure
 * (independently scrolling list with persistent bottom selection/download
 * actions), preview back preserving the list/selection, close restoring the
 * parent origin via onClose, download anchors wired to the real artifact
 * route, and the ≤680px CSS rules/safe-area/no-horizontal-overflow
 * constraints. Query hooks are local test doubles; no artifact data is
 * fabricated outside fixtures.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '@workdeck/shared';
import { useUiStore } from '../../store/ui';
import ArtifactsDrawer from './ArtifactsDrawer';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

type ArtifactFixture = {
  id: string;
  projectId: string;
  terminalId: string | null;
  terminalName: string | null;
  name: string;
  path: string;
  sizeBytes: number;
  mime?: string;
  source: 'registered' | 'discovered';
  registeredAt: string;
  availability: 'available';
};

const api = vi.hoisted(() => {
  const state: { artifacts: ArtifactFixture[]; preview: unknown } = {
    artifacts: [],
    preview: { kind: 'text', text: 'mobile preview', truncated: false },
  };
  return { state };
});

vi.mock('../../api/hooks', () => ({
  useArtifacts: () => ({
    data: {
      items: api.state.artifacts,
      nextCursor: null,
      totalCount: api.state.artifacts.length,
      countsByTerminal: {},
      projectOnlyCount: api.state.artifacts.filter((artifact) => artifact.terminalId === null).length,
    },
    isPending: false,
    isError: false,
    error: null,
  }),
  useArtifact: (_projectId: string, artifactId: string | null) => ({
    data:
      artifactId === null
        ? undefined
        : api.state.artifacts.find((artifact) => artifact.id === artifactId),
    isPending: false,
    isError: false,
    error: null,
  }),
  useArtifactPreview: (_projectId: string, artifactId: string | null) => ({
    data: artifactId === null ? undefined : api.state.preview,
    isPending: false,
    isError: false,
    error: null,
  }),
  useDownloadArtifactsZip: () => ({
    mutate: () => undefined,
    mutateAsync: async () => undefined,
    isPending: false,
  }),
}));

const terminalFixture: Terminal = {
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
};

function makeArtifact(overrides: Partial<ArtifactFixture> = {}): ArtifactFixture {
  return {
    id: 'a1',
    projectId: 'p1',
    terminalId: 't1',
    terminalName: 'Main',
    name: 'handoff.md',
    path: '/home/dev/project/artifacts/handoff.md',
    sizeBytes: 512,
    mime: 'text/markdown',
    source: 'registered',
    registeredAt: '2026-12-19T00:05:00.000Z',
    availability: 'available',
    ...overrides,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let onClose: ReturnType<typeof vi.fn<() => void>>;
let onOpenTerminal: ReturnType<typeof vi.fn<(terminalId: string) => void>>;

function renderDrawer(): void {
  onClose = vi.fn<() => void>();
  onOpenTerminal = vi.fn<(terminalId: string) => void>();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <ArtifactsDrawer
        projectId="p1"
        projectName="The Life Archives"
        terminals={[terminalFixture]}
        onClose={() => onClose()}
        onOpenTerminal={(terminalId) => onOpenTerminal(terminalId)}
      />,
    );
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

function clickCheckbox(element: Element | null | undefined): void {
  if (element === null || element === undefined) {
    throw new Error('checkbox target not found');
  }
  act(() => {
    (element as HTMLInputElement).click();
  });
}

beforeEach(() => {
  api.state.artifacts = [];
  api.state.preview = { kind: 'text', text: 'mobile preview', truncated: false };
  useUiStore.getState().resetWorkspace();
  document.getElementById('toast')?.remove();
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async () => undefined },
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
  vi.restoreAllMocks();
});

describe('mobile artifact drawer', () => {
  it('keeps the list feed independent with a persistent footer selection/download action and real download links', () => {
    api.state.artifacts = [
      makeArtifact({ id: 'a1', name: 'handoff.md' }),
      makeArtifact({
        id: 'a2',
        name: 'review.zip',
        path: '/home/dev/project/artifacts/review.zip',
        sizeBytes: 4096,
      }),
    ];
    renderDrawer();

    const panel = container?.querySelector('.artifact-panel');
    expect(panel).not.toBeNull();
    expect([...(panel?.children ?? [])].map((child) => child.className)).toEqual([
      'artifact-head',
      'artifact-tools',
      'artifact-feed',
      'artifact-foot',
    ]);
    expect(container?.querySelector('.artifact-feed .artifact-row')).not.toBeNull();
    expect(container?.querySelector('.artifact-foot .artifact-feed')).toBeNull();
    expect(container?.querySelector('.artifact-foot')?.textContent).toContain('0 selected');

    const zipButton = () =>
      [...(container?.querySelectorAll<HTMLButtonElement>('.artifact-foot button') ?? [])].find(
        (button) => button.textContent?.includes('Download ZIP'),
      );
    expect(zipButton()?.disabled).toBe(true);
    clickCheckbox(container?.querySelector('.artifact-row input[type="checkbox"]'));
    expect(container?.querySelector('.artifact-foot')?.textContent).toContain('1 selected');
    expect(zipButton()?.disabled).toBe(false);

    const rowDownload = container?.querySelector<HTMLAnchorElement>(
      '.artifact-row a.artifact-download',
    );
    expect(rowDownload?.getAttribute('href')).toBe('/api/v1/projects/p1/artifacts/a1/download');
    expect(rowDownload?.getAttribute('download')).toBe('handoff.md');
    expect(rowDownload?.getAttribute('aria-label')).toBe('Download handoff.md');
  });

  it('opens preview inside the drawer with Back to artifacts, persistent actions and a real Download anchor', () => {
    api.state.artifacts = [makeArtifact({ id: 'a1', name: 'handoff.md' })];
    renderDrawer();
    clickCheckbox(container?.querySelector('.artifact-row input[type="checkbox"]'));
    click(container?.querySelector('.artifact-file'));

    const preview = container?.querySelector('.artifact-preview');
    expect(preview).not.toBeNull();
    expect(container?.querySelector('.artifact-feed')).toBeNull();
    const back = container?.querySelector('.artifact-preview-close');
    expect(back?.textContent).toContain('Back to artifacts');
    const previewFoot = container?.querySelector('.artifact-foot.artifact-preview-foot');
    expect(previewFoot).not.toBeNull();
    expect(previewFoot?.textContent).toContain('Copy path');
    expect(previewFoot?.textContent).toContain('Open terminal');
    const download = previewFoot?.querySelector<HTMLAnchorElement>('a.artifact-download');
    expect(download?.getAttribute('href')).toBe('/api/v1/projects/p1/artifacts/a1/download');
    expect(download?.getAttribute('download')).toBe('handoff.md');

    click(back);
    expect(container?.querySelector('.artifact-preview')).toBeNull();
    expect(container?.querySelector('.artifact-feed .artifact-row')).not.toBeNull();
    expect(container?.querySelector('.artifact-foot')?.textContent).toContain('1 selected');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes back to the originating view through onClose without losing the list first, and keeps source/root controls', () => {
    api.state.artifacts = [makeArtifact({ id: 'a1' })];
    renderDrawer();
    const close = container?.querySelector<HTMLButtonElement>(
      'button[aria-label="Close artifacts"]',
    );
    expect(close).not.toBeNull();
    click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(container?.querySelector('.artifact-panel')).not.toBeNull();

    // G4A roots/source affordances remain intact on mobile.
    expect(
      container?.querySelector('button[aria-label="Configure artifact roots"]'),
    ).not.toBeNull();
    expect(container?.querySelector('.artifact-meta')?.textContent).toContain('Registered');
  });

  it('has mobile CSS rules for full-screen panel, safe areas, independent feed scroll and no horizontal overflow', () => {
    renderDrawer();
    const originalCss = readFileSync(path.resolve(process.cwd(), 'src/styles/original.css'), 'utf8');
    const appCss = readFileSync(path.resolve(process.cwd(), 'src/styles/app.css'), 'utf8');

    expect(originalCss).toContain(
      '.artifact-panel{position:fixed;inset:0;width:100%;border:0;z-index:21;padding-top:env(safe-area-inset-top)}',
    );
    expect(originalCss).toContain(
      '.artifact-foot{padding-bottom:calc(12px + env(safe-area-inset-bottom))}',
    );
    expect(originalCss).toContain('.artifact-feed{flex:1;min-height:0;overflow:auto;padding:0 14px}');
    const mobileStart = appCss.indexOf('@media (max-width: 680px)');
    expect(mobileStart).toBeGreaterThanOrEqual(0);
    const mobileBlock = appCss.slice(mobileStart);
    expect(mobileBlock).toContain('.artifact-panel');
    expect(mobileBlock).toContain('.artifact-feed');
    expect(mobileBlock).toContain('max-width: 100%');
    expect(mobileBlock).toContain('overscroll-behavior: contain');

    // No rendered artifact element carries an inline fixed width that could
    // force page-wide horizontal scrolling at 390×844.
    const fixedWidth = [...(container?.querySelectorAll<HTMLElement>('.artifact-panel *') ?? [])].filter(
      (element) => /(^|;)\s*(min-)?width\s*:\s*\d/.test(element.getAttribute('style') ?? ''),
    );
    expect(fixedWidth).toEqual([]);
  });
});
