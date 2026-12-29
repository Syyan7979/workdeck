/**
 * Production artifact drawer (G4A, approved Site v8 reference): project-wide
 * or terminal-scoped list from the real artifact API, client-side search /
 * type filtering over the complete unfiltered list, selectable rows with a
 * real authenticated bulk ZIP download, and an inert preview view (text,
 * archive entry names, safe raster images, or metadata-only fallback).
 * No sample artifact data or simulated downloads exist in this component.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Terminal } from '@workdeck/shared';
import { ApiError, artifactDownloadUrl } from '../../api/client';
import {
  useArtifact,
  useArtifactPreview,
  useArtifacts,
  useDownloadArtifactsZip,
  type ArtifactItem,
} from '../../api/hooks';
import Icon, { type IconName } from '../../components/Icon';
import { showToast } from '../../components/toast';
import { useUiStore } from '../../store/ui';
import ArtifactRootsDialog from './ArtifactRootsDialog';

export interface ArtifactsDrawerProps {
  projectId: string;
  projectName: string;
  terminals: Terminal[];
  onClose(): void;
  onOpenTerminal(terminalId: string): void;
}

/** Last lowercase extension of an artifact filename, or `file`. */
export function artifactExtension(name: string): string {
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  const base = slash >= 0 ? name.slice(slash + 1) : name;
  const dot = base.lastIndexOf('.');
  if (dot === -1 || dot === base.length - 1) {
    return 'file';
  }
  return base.slice(dot + 1).toLowerCase();
}

export function artifactIconName(name: string): IconName {
  const type = artifactExtension(name);
  switch (type) {
    case 'zip':
      return 'archive';
    case 'png':
    case 'jpg':
    case 'jpeg':
      return 'image';
    case 'json':
      return 'codefile';
    default:
      return 'file';
  }
}

export function formatArtifactBytes(sizeBytes: number): string {
  return sizeBytes < 1024 ? `${sizeBytes} B` : `${(sizeBytes / 1024).toFixed(1)} KB`;
}

export function artifactAge(registeredAt: string, now: number = Date.now()): string {
  const created = Date.parse(registeredAt);
  if (Number.isNaN(created)) {
    return '';
  }
  const minutes = Math.max(0, Math.floor((now - created) / 60000));
  if (minutes < 1) {
    return 'Just now';
  }
  if (minutes < 60) {
    return `${minutes} min ago`;
  }
  return `${Math.floor(minutes / 60)}h ago`;
}

/** Attribution uses the stored snapshot only, never a live terminal guess. */
export function artifactAttribution(artifact: ArtifactItem): string {
  if (artifact.terminalName !== null && artifact.terminalName.length > 0) {
    return artifact.terminalName;
  }
  return artifact.terminalId === null ? 'Project' : 'Removed terminal';
}

/** Source label comes from the API field, never inferred from the path. */
export function artifactSourceLabel(source: ArtifactItem['source']): string {
  return source === 'discovered' ? 'Discovered' : 'Registered';
}

export function artifactTypeLabel(type: string): string {
  switch (type) {
    case 'md':
      return 'Markdown';
    case 'zip':
      return 'ZIP archives';
    case 'png':
      return 'Images';
    case 'json':
      return 'JSON';
    case 'txt':
      return 'Text';
    default:
      return type.toUpperCase();
  }
}

function artifactTimestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

type ArtifactSortBy = 'date' | 'name' | 'size' | 'type';
type ArtifactSortOrder = 'asc' | 'desc';

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return fallback;
}

function unsupportedPreviewContent(
  artifact: ArtifactItem,
  previewMime: string,
  tooLarge: boolean,
): ReactNode {
  const mime = previewMime.length > 0 ? previewMime : artifact.mime ?? '';
  const detail = tooLarge
    ? 'This file is too large to preview. Download it to view the contents.'
    : 'This file type cannot be previewed. Download it to view the contents.';
  return (
    <div className="activity-empty">
      <div>Preview unavailable</div>
      {mime.length > 0 ? <div className="small">{mime}</div> : null}
      <p>{detail}</p>
    </div>
  );
}

function slug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function useBlobUrl(blob: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (blob === null) {
      setUrl(null);
      return;
    }
    if (typeof URL.createObjectURL === 'function') {
      const next = URL.createObjectURL(blob);
      setUrl(next);
      return () => {
        URL.revokeObjectURL(next);
      };
    }
    let cancelled = false;
    const reader = new FileReader();
    reader.onload = () => {
      if (!cancelled && typeof reader.result === 'string') {
        setUrl(reader.result);
      }
    };
    reader.readAsDataURL(blob);
    return () => {
      cancelled = true;
    };
  }, [blob]);
  return url;
}

export default function ArtifactsDrawer({
  projectId,
  projectName,
  terminals,
  onClose,
  onOpenTerminal,
}: ArtifactsDrawerProps) {
  const [rootsOpen, setRootsOpen] = useState(false);
  const [sortBy, setSortBy] = useState<ArtifactSortBy>('date');
  const [sortOrder, setSortOrder] = useState<ArtifactSortOrder>('desc');
  const panelRef = useRef<HTMLElement>(null);
  const view = useUiStore((state) => state.workspace.artifactView);
  const setArtifactScope = useUiStore((state) => state.setArtifactScope);
  const setArtifactType = useUiStore((state) => state.setArtifactType);
  const setArtifactQuery = useUiStore((state) => state.setArtifactQuery);
  const toggleArtifactSelected = useUiStore((state) => state.toggleArtifactSelected);
  const setArtifactsSelected = useUiStore((state) => state.setArtifactsSelected);
  const clearArtifactSelection = useUiStore((state) => state.clearArtifactSelection);
  const openArtifactPreview = useUiStore((state) => state.openArtifactPreview);
  const closeArtifactPreview = useUiStore((state) => state.closeArtifactPreview);

  const { scope, type: typeFilter, query, selectedIds, previewId } = view;

  const artifactsQuery = useArtifacts(projectId);
  const detailQuery = useArtifact(projectId, previewId);
  const previewQuery = useArtifactPreview(projectId, previewId);
  const downloadZip = useDownloadArtifactsZip();

  const imageBlob = previewQuery.data?.kind === 'image' ? previewQuery.data.blob : null;
  const imageUrl = useBlobUrl(imageBlob);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (rootsOpen) return;
      if (event.target instanceof Element && event.target.closest('.artifact-trigger') !== null) return;
      if (event.target instanceof Node && !panelRef.current?.contains(event.target)) onClose();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [onClose, rootsOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      // Higher-priority menus/dialogs already handle Escape themselves.
      if (document.querySelector('.menu, [role="dialog"]') !== null) {
        return;
      }
      if (previewId !== null) {
        closeArtifactPreview();
        return;
      }
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [closeArtifactPreview, onClose, previewId]);

  const all = artifactsQuery.data?.items ?? [];
  const needle = query.trim().toLowerCase();
  const visible = all
    .filter((artifact) => {
      if (scope !== 'all' && artifact.terminalId !== scope) {
        return false;
      }
      if (typeFilter !== 'all' && artifactExtension(artifact.name) !== typeFilter) {
        return false;
      }
      if (needle.length === 0) {
        return true;
      }
      return `${artifact.name} ${artifact.path} ${artifactAttribution(artifact)}`
        .toLowerCase()
        .includes(needle);
    })
    .sort((left, right) => {
      let comparison = 0;
      switch (sortBy) {
        case 'date':
          comparison = artifactTimestamp(left.registeredAt) - artifactTimestamp(right.registeredAt);
          break;
        case 'name':
          comparison = left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' });
          break;
        case 'size':
          comparison = left.sizeBytes - right.sizeBytes;
          break;
        case 'type':
          comparison = artifactExtension(left.name).localeCompare(
            artifactExtension(right.name),
            undefined,
            { numeric: true, sensitivity: 'base' },
          );
          break;
      }
      return sortOrder === 'asc' ? comparison : -comparison;
    });

  const liveTerminalIds = new Set(terminals.map((terminal) => terminal.id));
  const removedTerminalIds: string[] = [];
  for (const artifact of all) {
    if (
      artifact.terminalId !== null &&
      !liveTerminalIds.has(artifact.terminalId) &&
      !removedTerminalIds.includes(artifact.terminalId)
    ) {
      removedTerminalIds.push(artifact.terminalId);
    }
  }
  const terminalOptions: Array<[string, string]> = [
    ['all', 'All terminals'],
    ...terminals.map((terminal): [string, string] => [terminal.id, terminal.name]),
    ...removedTerminalIds.map((id): [string, string] => [id, 'Removed terminal']),
  ];
  if (scope !== 'all' && !terminalOptions.some(([key]) => key === scope)) {
    terminalOptions.push([scope, 'Removed terminal']);
  }

  const typeValues = Array.from(new Set(all.map((artifact) => artifactExtension(artifact.name)))).sort();
  const typeOptions: Array<[string, string]> = [
    ['all', 'All types'],
    ...typeValues.map((type): [string, string] => [type, artifactTypeLabel(type)]),
  ];

  const selectedCount = selectedIds.length;
  const allVisibleSelected = visible.length > 0 && visible.every((artifact) => selectedIds.includes(artifact.id));

  let scopeSuffix = '';
  if (scope !== 'all') {
    const liveScope = terminals.find((terminal) => terminal.id === scope);
    if (liveScope !== undefined) {
      scopeSuffix = ` · ${liveScope.name}`;
    } else {
      const snapshot = all.find(
        (artifact) =>
          artifact.terminalId === scope &&
          artifact.terminalName !== null &&
          artifact.terminalName.length > 0,
      );
      scopeSuffix = ` · ${snapshot?.terminalName ?? 'Removed terminal'}`;
    }
  }

  function handleDownloadZip(): void {
    if (selectedIds.length === 0 || downloadZip.isPending) {
      return;
    }
    const fallbackFilename = `${slug(projectName) || 'project'}-artifacts.zip`;
    downloadZip.mutate(
      { projectId, artifactIds: [...selectedIds], fallbackFilename },
      {
        onSuccess: () => showToast('ZIP download started'),
        onError: (error: unknown) =>
          showToast(`Download failed: ${errorMessage(error, 'The ZIP could not be downloaded.')}`),
      },
    );
  }

  function copyArtifactPath(artifact: ArtifactItem): void {
    const clipboard = navigator.clipboard;
    if (clipboard !== undefined && clipboard !== null) {
      clipboard
        .writeText(artifact.path)
        .then(() => showToast('Artifact path copied'))
        .catch(() => showToast(artifact.path));
    } else {
      showToast(artifact.path);
    }
  }

  const head = (
    <div className="artifact-head">
      <div className="row space">
        <h2>Artifacts</h2>
        <div className="row">
          <button
            type="button"
            className="icon ghost"
            aria-label="Configure artifact roots"
            title="Configure artifact roots"
            onClick={() => setRootsOpen(true)}
          >
            <Icon name="folder" />
          </button>
          <button
            type="button"
            className="icon ghost"
            aria-label="Close artifacts"
            title="Close artifacts"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>
      </div>
      <div className="small">
        {projectName}
        {scopeSuffix}
      </div>
    </div>
  );

  let panelContent: ReactNode;

  if (previewId !== null) {
    const previewArtifact = detailQuery.data ?? all.find((artifact) => artifact.id === previewId) ?? null;
    const sourceTerminalId =
      previewArtifact !== null &&
      previewArtifact.terminalId !== null &&
      terminals.some((terminal) => terminal.id === previewArtifact.terminalId)
        ? previewArtifact.terminalId
        : null;

    let previewMessage: ReactNode;
    if (previewArtifact === null) {
      if (detailQuery.isError) {
        previewMessage = (
          <div className="activity-empty">
            {errorMessage(detailQuery.error, 'The artifact could not be loaded.')}
          </div>
        );
      } else {
        previewMessage = <div className="activity-empty">Loading preview…</div>;
      }
    } else if (previewQuery.data === undefined) {
      if (previewQuery.isError) {
        const error = previewQuery.error;
        const refused =
          error instanceof ApiError &&
          (error.status === 422 ||
            error.status === 413 ||
            error.code === 'ARTIFACT_PREVIEW_UNSUPPORTED' ||
            error.code === 'ARTIFACT_TOO_LARGE');
        if (refused) {
          previewMessage = unsupportedPreviewContent(
            previewArtifact,
            '',
            error.status === 413 || error.code === 'ARTIFACT_TOO_LARGE',
          );
        } else {
          previewMessage = (
            <div className="activity-empty">
              {errorMessage(error, 'The preview could not be loaded.')}
            </div>
          );
        }
      } else {
        previewMessage = <div className="activity-empty">Loading preview…</div>;
      }
    } else {
      const preview = previewQuery.data;
      if (preview.kind === 'text') {
        previewMessage = <pre className="artifact-text">{preview.text}</pre>;
      } else if (preview.kind === 'zip_entries') {
        previewMessage = (
          <div className="archive-entries">
            {preview.entries.map((entry, index) => (
              <div className="row" key={`${entry.name}-${index}`}>
                <Icon name="file" />
                <span>{entry.name}</span>
              </div>
            ))}
          </div>
        );
      } else if (preview.kind === 'image') {
        previewMessage =
          imageUrl === null ? (
            <div className="activity-empty">Loading preview…</div>
          ) : (
            <img className="artifact-image" src={imageUrl} alt={previewArtifact.name} />
          );
      } else {
        previewMessage = unsupportedPreviewContent(
          previewArtifact,
          preview.mime,
          preview.reason === 'too_large',
        );
      }
    }

    panelContent = (
      <>
        <div className="artifact-preview">
          <div className="row">
            <button
              type="button"
              className="ghost artifact-preview-close"
              onClick={closeArtifactPreview}
            >
              <Icon name="back" />
              Back to artifacts
            </button>
          </div>
          {previewArtifact !== null ? (
            <>
              <h3>{previewArtifact.name}</h3>
              <div className="small">
                {artifactAttribution(previewArtifact)} ·{' '}
                {artifactSourceLabel(previewArtifact.source)} ·{' '}
                {formatArtifactBytes(previewArtifact.sizeBytes)}
              </div>
              <div className="artifact-path mono">{previewArtifact.path}</div>
              <div className="artifact-preview-content">{previewMessage}</div>
            </>
          ) : (
            <div className="artifact-preview-content">{previewMessage}</div>
          )}
        </div>
        {previewArtifact !== null ? (
          <div className="artifact-foot artifact-preview-foot">
            <button type="button" onClick={() => copyArtifactPath(previewArtifact)}>
              <Icon name="copy" />
              Copy path
            </button>
            {sourceTerminalId !== null ? (
              <button type="button" onClick={() => onOpenTerminal(sourceTerminalId)}>
                <Icon name="terminal" />
                Open terminal
              </button>
            ) : null}
            <a
              className="primary artifact-download"
              href={artifactDownloadUrl(projectId, previewArtifact.id)}
              download={previewArtifact.name}
            >
              <Icon name="download" />
              Download
            </a>
          </div>
        ) : null}
      </>
    );
  } else {
  let feedContent: ReactNode;
  if (artifactsQuery.isError) {
    feedContent = (
      <div className="activity-empty">
        {errorMessage(artifactsQuery.error, 'Artifacts could not be loaded.')}
      </div>
    );
  } else if (artifactsQuery.data === undefined) {
    feedContent = <div className="activity-empty">Loading artifacts…</div>;
  } else if (visible.length === 0) {
    feedContent = (
      <div className="activity-empty">
        {all.length === 0 ? 'No artifacts yet.' : 'No matching artifacts.'}
      </div>
    );
  } else {
    feedContent = visible.map((artifact) => (
      <div className="artifact-row" key={artifact.id}>
        <input
          type="checkbox"
          aria-label={`Select ${artifact.name}`}
          checked={selectedIds.includes(artifact.id)}
          onChange={() => toggleArtifactSelected(artifact.id)}
        />
        <span className="artifact-file-icon">
          <Icon name={artifactIconName(artifact.name)} />
        </span>
        <button
          type="button"
          className="artifact-file"
          onClick={() => openArtifactPreview(artifact.id)}
        >
          <span className="artifact-name">{artifact.name}</span>
          <span className="artifact-meta">
            {artifactAttribution(artifact)} · {artifactSourceLabel(artifact.source)} ·{' '}
            {formatArtifactBytes(artifact.sizeBytes)} · {artifactAge(artifact.registeredAt)}
          </span>
        </button>
        <a
          className="icon ghost artifact-download"
          href={artifactDownloadUrl(projectId, artifact.id)}
          download={artifact.name}
          title={`Download ${artifact.name}`}
          aria-label={`Download ${artifact.name}`}
        >
          <Icon name="download" />
        </a>
      </div>
    ));
  }

  panelContent = (
    <>
      <div className="artifact-tools">
        <div className="search">
          <Icon name="search" />
          <input
            id="artifact-search"
            aria-label="Search artifacts"
            placeholder="Search artifacts..."
            value={query}
            onChange={(event) => setArtifactQuery(event.target.value)}
          />
        </div>
        <div className="artifact-filters">
          <select
            id="artifact-terminal-filter"
            aria-label="Filter by terminal"
            value={scope}
            onChange={(event) => setArtifactScope(event.target.value)}
          >
            {terminalOptions.map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
          <select
            id="artifact-type-filter"
            aria-label="Filter by type"
            value={typeFilter}
            onChange={(event) => setArtifactType(event.target.value)}
          >
            {typeOptions.map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="artifact-filters artifact-sort-controls">
          <select
            id="artifact-sort-by"
            aria-label="Sort by"
            value={sortBy}
            onChange={(event) => setSortBy(event.target.value as ArtifactSortBy)}
          >
            <option value="date">Date</option>
            <option value="name">Name</option>
            <option value="size">Size</option>
            <option value="type">Type</option>
          </select>
          <select
            id="artifact-sort-order"
            aria-label="Sort order"
            value={sortOrder}
            onChange={(event) => setSortOrder(event.target.value as ArtifactSortOrder)}
          >
            <option value="desc">Descending</option>
            <option value="asc">Ascending</option>
          </select>
        </div>
        <div className="artifact-select-row">
          <label>
            <input
              type="checkbox"
              id="artifact-select-all"
              checked={allVisibleSelected}
              disabled={visible.length === 0}
              onChange={(event) => {
                const ids = visible.map((artifact) => artifact.id);
                setArtifactsSelected(ids, event.target.checked);
              }}
            />
            Select all
          </label>
          <span className="small">
            {visible.length} file{visible.length === 1 ? '' : 's'}
          </span>
        </div>
      </div>
      <div className="artifact-feed">{feedContent}</div>
      <div className="artifact-foot">
        <div className="row grow">
          <span className="small">{selectedCount} selected</span>
          {selectedCount > 0 ? (
            <button type="button" className="ghost" onClick={clearArtifactSelection}>
              Clear
            </button>
          ) : null}
        </div>
        <button
          type="button"
          className="primary"
          disabled={selectedCount === 0 || downloadZip.isPending}
          onClick={handleDownloadZip}
        >
          <Icon name="download" />
          Download ZIP
        </button>
      </div>
    </>
  );
  }

  return (
    <>
      <aside ref={panelRef} className="artifact-panel" aria-label="Artifacts">
        {head}
        {panelContent}
      </aside>
      {rootsOpen ? (
        <ArtifactRootsDialog
          projectId={projectId}
          terminals={terminals}
          onClose={() => setRootsOpen(false)}
        />
      ) : null}
    </>
  );
}
