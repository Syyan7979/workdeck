/**
 * Zustand UI store (G2) — client-only interface state.
 *
 * Server state lives in TanStack Query (src/api/hooks.ts); nothing here is
 * persisted, fabricated or sent to the server. The G2 round-2 views
 * (web-landing, web-workspace) consume this shape — keep it stable:
 *
 *   landing   — the sessions search box (`query`)
 *   wizard    — the three-step new-session draft; fields survive stepping
 *               back, and the directory probe is invalidated by the views
 *               when the target host/path changes (probe result in
 *               `gitProbe` is the server's real observation, never assumed)
 *   workspace — overlay/menu flags plus the last context menu anchor
 */
import { create } from 'zustand';
import type { DirectoryProbe } from '../api/hooks';

/** Rectangle captured from the element that opened a context menu. */
export interface AnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/** Three-step new-session wizard draft. */
export interface WizardDraft {
  open: boolean;
  step: 1 | 2 | 3;
  kind: 'local' | 'ssh';
  hostname: string;
  port: string;
  username: string;
  authKind: 'config' | 'key' | 'password';
  rootPath: string;
  gitProbe: DirectoryProbe | null;
  name: string;
}

export type ContextMenuKind = 'project' | 'terminal';

export interface ContextMenu {
  open: boolean;
  anchorRect: AnchorRect;
  kind: ContextMenuKind;
  targetId: string;
}

/** Artifact drawer view state (scope/filters/selection/preview). */
export interface ArtifactViewState {
  /** 'all' (project-wide) or a terminal ID. */
  scope: string;
  /** 'all' or a lowercase file extension. */
  type: string;
  query: string;
  selectedIds: string[];
  previewId: string | null;
}

/** Workspace chrome state (drawers, modals, mobile focus, context menu). */
export interface WorkspaceUi {
  newTerminalOpen: boolean;
  settingsOpen: boolean;
  activityOpen: boolean;
  artifactsOpen: boolean;
  artifactView: ArtifactViewState;
  mobileTerminalFocus: boolean;
  contextMenu: ContextMenu | null;
}

export interface UiState {
  landing: { query: string };
  wizard: WizardDraft;
  workspace: WorkspaceUi;
  setLandingQuery(query: string): void;
  openWizard(): void;
  closeWizard(): void;
  setWizardStep(step: 1 | 2 | 3): void;
  patchWizard(patch: Partial<Omit<WizardDraft, 'open'>>): void;
  resetWizard(): void;
  setNewTerminalOpen(open: boolean): void;
  setSettingsOpen(open: boolean): void;
  setActivityOpen(open: boolean): void;
  setArtifactsOpen(open: boolean): void;
  openArtifacts(scope?: string | null): void;
  closeArtifacts(): void;
  setArtifactScope(scope: string): void;
  setArtifactType(type: string): void;
  setArtifactQuery(query: string): void;
  toggleArtifactSelected(id: string): void;
  setArtifactsSelected(ids: string[], selected: boolean): void;
  clearArtifactSelection(): void;
  openArtifactPreview(id: string): void;
  closeArtifactPreview(): void;
  setMobileTerminalFocus(focused: boolean): void;
  openContextMenu(kind: ContextMenuKind, targetId: string, anchorRect: AnchorRect): void;
  closeContextMenu(): void;
  resetWorkspace(): void;
}

const closedWizard: Omit<WizardDraft, 'open'> = {
  step: 1,
  kind: 'local',
  hostname: '',
  port: '22',
  username: '',
  authKind: 'config',
  rootPath: '',
  gitProbe: null,
  name: '',
};

const initialArtifactView = (): ArtifactViewState => ({
  scope: 'all',
  type: 'all',
  query: '',
  selectedIds: [],
  previewId: null,
});

const initialWorkspace = (): WorkspaceUi => ({
  newTerminalOpen: false,
  settingsOpen: false,
  activityOpen: false,
  artifactsOpen: false,
  artifactView: initialArtifactView(),
  mobileTerminalFocus: false,
  contextMenu: null,
});

export const useUiStore = create<UiState>()((set) => ({
  landing: { query: '' },
  wizard: { ...closedWizard, open: false },
  workspace: initialWorkspace(),

  setLandingQuery: (query) => set({ landing: { query } }),

  openWizard: () => set({ wizard: { ...closedWizard, open: true } }),
  closeWizard: () => set({ wizard: { ...closedWizard, open: false } }),
  setWizardStep: (step) => set((state) => ({ wizard: { ...state.wizard, step } })),
  patchWizard: (patch) => set((state) => ({ wizard: { ...state.wizard, ...patch } })),
  resetWizard: () => set({ wizard: { ...closedWizard, open: false } }),

  setNewTerminalOpen: (open) =>
    set((state) => ({ workspace: { ...state.workspace, newTerminalOpen: open } })),
  setSettingsOpen: (open) => set((state) => ({ workspace: { ...state.workspace, settingsOpen: open } })),
  setActivityOpen: (open) =>
    set((state) => ({
      workspace: open
        ? {
            ...state.workspace,
            activityOpen: true,
            artifactsOpen: false,
            artifactView: initialArtifactView(),
          }
        : { ...state.workspace, activityOpen: false },
    })),
  setArtifactsOpen: (open) =>
    set((state) => ({
      workspace: open
        ? {
            ...state.workspace,
            activityOpen: false,
            artifactsOpen: true,
            artifactView: state.workspace.artifactsOpen
              ? state.workspace.artifactView
              : initialArtifactView(),
          }
        : {
            ...state.workspace,
            artifactsOpen: false,
            artifactView: initialArtifactView(),
          },
    })),
  openArtifacts: (scope) =>
    set((state) => ({
      workspace: {
        ...state.workspace,
        activityOpen: false,
        artifactsOpen: true,
        artifactView: {
          scope: scope === undefined || scope === null || scope.length === 0 ? 'all' : scope,
          type: 'all',
          query: '',
          selectedIds: [],
          previewId: null,
        },
      },
    })),
  closeArtifacts: () =>
    set((state) => ({
      workspace: {
        ...state.workspace,
        artifactsOpen: false,
        artifactView: initialArtifactView(),
      },
    })),
  setArtifactScope: (scope) =>
    set((state) => ({
      workspace: {
        ...state.workspace,
        artifactView: {
          ...state.workspace.artifactView,
          scope,
          selectedIds: [],
          previewId: null,
        },
      },
    })),
  setArtifactType: (type) =>
    set((state) => ({
      workspace: {
        ...state.workspace,
        artifactView: { ...state.workspace.artifactView, type, previewId: null },
      },
    })),
  setArtifactQuery: (query) =>
    set((state) => ({
      workspace: {
        ...state.workspace,
        artifactView: { ...state.workspace.artifactView, query },
      },
    })),
  toggleArtifactSelected: (id) =>
    set((state) => {
      const selected = state.workspace.artifactView.selectedIds;
      const next = selected.includes(id)
        ? selected.filter((candidate) => candidate !== id)
        : [...selected, id];
      return {
        workspace: {
          ...state.workspace,
          artifactView: { ...state.workspace.artifactView, selectedIds: next },
        },
      };
    }),
  setArtifactsSelected: (ids, selected) =>
    set((state) => {
      const next = new Set(state.workspace.artifactView.selectedIds);
      for (const id of ids) {
        if (selected) {
          next.add(id);
        } else {
          next.delete(id);
        }
      }
      return {
        workspace: {
          ...state.workspace,
          artifactView: { ...state.workspace.artifactView, selectedIds: [...next] },
        },
      };
    }),
  clearArtifactSelection: () =>
    set((state) => ({
      workspace: {
        ...state.workspace,
        artifactView: { ...state.workspace.artifactView, selectedIds: [] },
      },
    })),
  openArtifactPreview: (id) =>
    set((state) => ({
      workspace: {
        ...state.workspace,
        artifactView: { ...state.workspace.artifactView, previewId: id },
      },
    })),
  closeArtifactPreview: () =>
    set((state) => ({
      workspace: {
        ...state.workspace,
        artifactView: { ...state.workspace.artifactView, previewId: null },
      },
    })),
  setMobileTerminalFocus: (focused) =>
    set((state) => ({ workspace: { ...state.workspace, mobileTerminalFocus: focused } })),
  openContextMenu: (kind, targetId, anchorRect) =>
    set((state) => ({
      workspace: { ...state.workspace, contextMenu: { open: true, anchorRect, kind, targetId } },
    })),
  closeContextMenu: () =>
    set((state) => ({ workspace: { ...state.workspace, contextMenu: null } })),
  resetWorkspace: () => set({ workspace: initialWorkspace() }),
}));
