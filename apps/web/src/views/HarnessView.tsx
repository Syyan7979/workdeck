// temporary G1 verification harness — replaced by approved workspace UI in G2.
//
// Everything here is REAL: projects and terminals are created/listed through
// the REST API (GET/POST /api/v1/projects, POST /projects/:id/terminals with
// the fixed root+shell mode — the only backend-supported combination in G1),
// and the pane is the real xterm/WSS client. No fabricated rows anywhere.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import type { Project, Terminal } from '@workdeck/shared';
import {
  ApiError,
  awaitOperation,
  createProject,
  createTerminal,
  extractTerminal,
  fetchProjectDetail,
  listHosts,
  listProjects,
  OperationError,
} from '../api/client';
import TerminalPane from '../terminal/TerminalPane';

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof OperationError) {
    return `Operation failed: ${error.message}`;
  }
  return error instanceof Error ? error.message : 'Request failed.';
}

export default function HarnessView() {
  const queryClient = useQueryClient();
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [selectedTerminal, setSelectedTerminal] = useState<Terminal | null>(null);
  const [projectName, setProjectName] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [terminalName, setTerminalName] = useState('');

  const projectsQuery = useQuery({ queryKey: ['projects'], queryFn: listProjects });
  const detailQuery = useQuery({
    queryKey: ['project', selectedProjectId],
    queryFn: () => fetchProjectDetail(selectedProjectId as string),
    enabled: selectedProjectId !== null,
  });

  const createProjectMutation = useMutation({
    mutationFn: async (input: { name: string; rootPath: string }) => {
      // POST /projects requires connectionId; the local host from GET /hosts
      // (the contract's "local default") is the local connection.
      const hosts = await listHosts();
      const local = hosts.find((host) => host.kind === 'local') ?? hosts[0];
      if (local === undefined) {
        throw new ApiError(0, 'NO_LOCAL_HOST', 'No local host is available.');
      }
      return createProject({ name: input.name, connectionId: local.id, rootPath: input.rootPath });
    },
    onSuccess: () => {
      setProjectName('');
      setRootPath('');
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
  });

  const createTerminalMutation = useMutation({
    mutationFn: async (name: string) => {
      if (selectedProjectId === null) {
        throw new ApiError(0, 'NO_PROJECT', 'Select a project first.');
      }
      const operation = await createTerminal(selectedProjectId, {
        name,
        directory: { mode: 'root' },
        launch: { runtime: 'shell' },
      });
      const finished = await awaitOperation(operation.id, { timeoutMs: 60_000 });
      return extractTerminal(finished.result);
    },
    onSuccess: (terminal) => {
      setTerminalName('');
      setSelectedTerminal(terminal);
      void queryClient.invalidateQueries({ queryKey: ['project'] });
    },
  });

  const onSubmitProject = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (projectName.trim().length === 0 || rootPath.trim().length === 0) {
      return;
    }
    createProjectMutation.mutate({ name: projectName.trim(), rootPath: rootPath.trim() });
  };

  const onSubmitTerminal = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (selectedProjectId === null || terminalName.trim().length === 0) {
      return;
    }
    createTerminalMutation.mutate(terminalName.trim());
  };

  const projects = projectsQuery.data ?? [];
  const detail = selectedProjectId !== null ? (detailQuery.data ?? null) : null;

  return (
    <div className="layout">
      <div className="wd-harness-controls">
        <h1>G1 verification harness</h1>
        <p className="small">temporary G1 verification harness — replaced by approved workspace UI in G2</p>

        <section className="section-box">
          <h3>Projects</h3>
          {projectsQuery.isLoading ? (
            <div className="small">Loading…</div>
          ) : projects.length === 0 ? (
            <div className="small">No projects yet.</div>
          ) : (
            <div className="stack">
              {projects.map((project: Project) => (
                <button
                  key={project.id}
                  type="button"
                  className="branch-item"
                  data-testid="wd-project-row"
                  data-wd-project-id={project.id}
                  onClick={() => {
                    setSelectedProjectId(project.id);
                    setSelectedTerminal(null);
                  }}
                >
                  <span className="truncate">
                    {project.name} — <span className="mono small">{project.rootPath}</span> —{' '}
                    {project.terminalCount} terminals
                  </span>
                </button>
              ))}
            </div>
          )}
          <form className="stack" onSubmit={onSubmitProject}>
            <div className="row">
              <div className="grow field">
                <label htmlFor="wd-project-name">Project name</label>
                <input
                  id="wd-project-name"
                  value={projectName}
                  onChange={(event) => setProjectName(event.target.value)}
                />
              </div>
              <div className="grow field">
                <label htmlFor="wd-project-root">Root path (absolute)</label>
                <input
                  id="wd-project-root"
                  value={rootPath}
                  onChange={(event) => setRootPath(event.target.value)}
                  placeholder="/absolute/path"
                />
              </div>
            </div>
            <button className="primary" type="submit" data-testid="wd-create-project" disabled={createProjectMutation.isPending}>
              Create project
            </button>
          </form>
          {createProjectMutation.error !== null ? (
            <div className="error" role="alert">
              {errorText(createProjectMutation.error)}
            </div>
          ) : null}
        </section>

        {selectedProjectId !== null ? (
          <section className="section-box">
            <h3>Terminals</h3>
            {detail === null || detail.terminals.length === 0 ? (
              <div className="small">No terminals yet.</div>
            ) : (
              <div className="stack">
                {detail.terminals.map((terminal: Terminal) => (
                  <button
                    key={terminal.id}
                    type="button"
                    className="branch-item"
                    data-testid="wd-terminal-row"
                    data-wd-terminal-id={terminal.id}
                    onClick={() => setSelectedTerminal(terminal)}
                  >
                    <span className="truncate">
                      {terminal.name} — <span className="mono small">{terminal.cwd}</span> — {terminal.runtime}
                    </span>
                  </button>
                ))}
              </div>
            )}
            <form className="stack" onSubmit={onSubmitTerminal}>
              <div className="field">
                <label htmlFor="wd-terminal-name">Terminal name</label>
                <input
                  id="wd-terminal-name"
                  value={terminalName}
                  onChange={(event) => setTerminalName(event.target.value)}
                />
                <div className="hint">
                  Created at the project root with the default shell — the only backend-supported mode in G1.
                </div>
              </div>
              <button
                className="primary"
                type="submit"
                data-testid="wd-create-terminal"
                disabled={createTerminalMutation.isPending}
              >
                Create terminal
              </button>
            </form>
            {createTerminalMutation.error !== null ? (
              <div className="error" role="alert">
                {errorText(createTerminalMutation.error)}
              </div>
            ) : null}
          </section>
        ) : null}
      </div>
      {selectedProjectId !== null && selectedTerminal !== null ? (
        <TerminalPane projectId={selectedProjectId} terminal={selectedTerminal} />
      ) : null}
    </div>
  );
}
