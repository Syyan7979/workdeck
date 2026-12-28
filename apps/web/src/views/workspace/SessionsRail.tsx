import { useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useOpenProject, useProjects } from '../../api/hooks';
import { ApiError } from '../../api/client';
import Icon from '../../components/Icon';

function message(error: unknown): string {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return 'Sessions could not be loaded.';
}

export default function SessionsRail({ currentProjectId }: { currentProjectId: string }) {
  const navigate = useNavigate();
  const projects = useProjects();
  const openProject = useOpenProject();
  const [openError, setOpenError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [search, setSearch] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const query = search.trim().toLocaleLowerCase();
  const visibleProjects = projects.data?.filter((project) =>
    `${project.name} ${project.rootPath} ${project.host.label} ${project.host.hostname ?? ''}`
      .toLocaleLowerCase()
      .includes(query),
  );

  function open(id: string) {
    if (openProject.isPending) return;
    setOpenError(null);
    openProject.mutate(id, {
      onSuccess: () => navigate(`/projects/${id}`, { state: { focusSelectedTerminal: true } }),
      onError: (error) => setOpenError(message(error)),
    });
  }

  return (
    <nav
      className={`sessions-rail${expanded ? ' expanded' : ''}`}
      aria-label="Sessions"
      data-layout-state={expanded ? 'sidebar-overlay' : 'column'}
      data-overlay-scope="rail-and-terminal-sidebar"
      data-collapsed-width="44"
      data-expanded-width="302"
      data-expanded-left="0"
      onMouseEnter={() => setExpanded(true)}
      onMouseLeave={() => {
        if (!document.activeElement || !document.activeElement.closest('.sessions-rail')) setExpanded(false);
      }}
      onFocusCapture={() => setExpanded(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setExpanded(false);
      }}
    >
      <div className={`sessions-rail-header${expanded ? ' expanded' : ''}`}>
        <h2 className="sessions-rail-label">
          <Icon name="folder" /><span>Sessions</span>
        </h2>
      </div>
      <div className="sessions-rail-collapsed" aria-label="Quick session access">
        <button
          type="button"
          className="sessions-rail-icon-button sessions-rail-row"
          aria-label="Search sessions"
          title="Search sessions"
          onClick={() => {
            setExpanded(true);
            requestAnimationFrame(() => searchRef.current?.focus());
          }}
        >
          <Icon name="search" />
        </button>
        {visibleProjects?.map((project) => (
          <button
            key={project.id}
            type="button"
            className={`sessions-rail-icon-button sessions-rail-row${project.id === currentProjectId ? ' current' : ''}`}
            aria-label={`Open session ${project.name}`}
            aria-current={project.id === currentProjectId ? 'page' : undefined}
            title={project.name}
            disabled={openProject.isPending}
            onClick={() => open(project.id)}
          >
            <span className="sessions-rail-leading-icon" aria-hidden="true">
              <span className="sessions-rail-avatar">{project.name.trim().charAt(0).toUpperCase()}</span>
            </span>
          </button>
        ))}
      </div>
      <div className="sessions-rail-content">
        <label className="sessions-rail-search-label" htmlFor="sessions-rail-search">Search sessions</label>
        <div className="sessions-rail-search-wrap">
          <Icon name="search" />
          <input
            id="sessions-rail-search"
            ref={searchRef}
            aria-label="Search sessions"
            className="sessions-rail-search"
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        {projects.isPending ? <div className="sessions-rail-message" role="status">Loading sessions…</div> : null}
        {projects.isError ? <div className="sessions-rail-message error" role="alert">{message(projects.error)}</div> : null}
        {!projects.isPending && !projects.isError && (visibleProjects?.length ?? 0) === 0
          ? <div className="sessions-rail-message">{query ? 'No matching projects.' : 'No sessions yet.'}</div> : null}
        {visibleProjects?.map((project) => (
          <button
            type="button"
            className={`sessions-rail-project sessions-rail-row${project.id === currentProjectId ? ' current' : ''}`}
            key={project.id}
            aria-current={project.id === currentProjectId ? 'page' : undefined}
            title={project.name}
            disabled={openProject.isPending}
            onClick={() => open(project.id)}
        >
          <span className="sessions-rail-leading-icon"><Icon name="folder" /></span>
            <span className="sessions-rail-project-copy">
              <span className="sessions-rail-project-name">{project.name}</span>
              <span className="sessions-rail-project-meta">{project.rootPath} · {project.host.hostname ?? project.host.label}</span>
            </span>
          </button>
        ))}
        {openError ? <div className="sessions-rail-message error" role="alert">{openError}</div> : null}
      </div>
    </nav>
  );
}
