/**
 * G2 terminal REST: create (root AND custom directory, shell runtime),
 * per-terminal patch, and the stop/restart/delete lifecycle — all under
 * the 202 Operation contract with Idempotency-Key replay semantics.
 *
 * `POST /api/v1/projects/:id/terminals` validates the body
 * (@workdeck/shared `CreateTerminalBodySchema`), then applies the G2 scope
 * gates: directory mode `root` (cwd = project root) or `custom` (an
 * absolute, existing directory on the local host, stored as its realpath);
 * mode `auto` (worktrees) is an honest 422 until G3. Launch runtime stays
 * `shell` only; claude/opencode/custom are honest 422s until G3. On create
 * the real cheap git probe runs on the resolved cwd and the observed
 * branch is stored when inside a repository (the footer shows it). The
 * response is the 202 Operation envelope with the created Terminal DTO;
 * the tmux session itself is created lazily on first attach (G1 seam).
 *
 * `POST .../stop {confirmed:true}` kills ONLY that terminal's session on
 * the project's `wd-<projectId>` socket and records desired stopped with
 * `exited_at`. `POST .../restart {confirmed:true}` calls ensureSession in
 * the EXISTING cwd — never a new worktree, never git ops. Both, and
 * `DELETE .../terminals/:tid?confirmedStop=true` (stop if running, then
 * metadata-only delete — files and cwd are never touched, and a live
 * session without confirmedStop is 409 TERMINAL_ACTIVE), run through the
 * shared idempotent operation runner: replay returns the same operation,
 * a reused key with a different request is 409 IDEMPOTENCY_CONFLICT.
 *
 * `GET/PATCH .../terminals/:tid` are per-ID authorized: a terminal of
 * another project is TERMINAL_NOT_FOUND here, indistinguishable from a
 * missing one.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  activity as activityTable,
  artifactRoots as artifactRootsTable,
  artifacts as artifactsTable,
  worktrees as worktreesTable,
  operations as operationsTable,
  hosts as hostsTable,
  projects as projectsTable,
  terminals as terminalsTable,
  type Project as ProjectRow,
  type Terminal as TerminalRow,
} from '@workdeck/database';
import {
  ConfirmedBodySchema,
  CreateTerminalBodySchema,
  ERROR_CODES,
  PatchTerminalBodySchema,
  WorktreePlanBodySchema,
  TMUX_SESSION_PREFIX,
  WORKDECK_API_VERSION,
  type Operation,
  type Terminal,
  type Runtime,
} from '@workdeck/shared';
import { AppError } from '../errors.js';
import type { ServerDatabase } from '../db.js';
import { fingerprintOf, IDEMPOTENCY_KEY_HEADER, readIdempotencyKey } from '../idempotency.js';
import { performIdempotentOperation } from '../operation-runner.js';
import { toOperationDTO } from '../serialize.js';
import { forgetProcessState, noteProcessState } from '../terminal/observe.js';
import { resolveDataDir, TmuxManager } from '../terminal/manager.js';
import { runtimeLookupScript } from '../target/runtime-path.js';
import { withTerminalLifecycleLock } from '../terminal/lifecycle-lock.js';
import { requireAuth } from './auth.js';
import { loadTerminalDTO } from './operations.js';
import { targetHostOf, runTarget } from '../target/runner.js';
import { checkTargetDirectory } from '../target/fsops.js';
import { git, inspectGit, validateBranch, withGitLock } from './git.js';
import { randomBytes } from 'node:crypto';

interface WorktreePlan {
  id: string; projectId: string; hostId: string; userId: string; expires: number; fingerprint: string;
  action: 'create' | 'reuse'; canonicalPath: string; branch: string; baseCommit: string;
  existingBranch: boolean; commonDir: string; baseRef?: string; branchRef?: string;
  checkoutBranch?: string;
}
const plans = new Map<string, WorktreePlan>();
function slug(value: string): string {
  return value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'terminal';
}

export interface TerminalsPluginOptions extends ServerDatabase {
  /** Shared tmux session manager used by the lifecycle operations. */
  manager: TmuxManager;
  dataDir?: string;
}

/** Zod issue path → safe `field` for the error body. */
function validationField(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>): string | undefined {
  const first = issues[0];
  if (first === undefined) return undefined;
  return first.path.map(String).join('.') || undefined;
}

const CREATE_TERMINAL_OPERATION_TYPE = 'create_terminal';

/**
 * Safe terminal.updated SSE payload: identity, display metadata and observed
 * states only. Absolute cwd/startup command and terminal bytes stay out of
 * the stream (clients refetch the authoritative DTO on the event).
 */
function safeTerminalEventPayload(terminal: Terminal): Record<string, unknown> {
  return {
    id: terminal.id,
    projectId: terminal.projectId,
    name: terminal.name,
    directoryMode: terminal.directoryMode,
    branch: terminal.branch,
    runtime: terminal.runtime,
    fontPx: terminal.fontPx,
    transport: terminal.transport,
    process: terminal.process,
    activity: terminal.activity,
    unreadCount: terminal.unreadCount,
    updatedAt: terminal.updatedAt,
  };
}

/**
 * Provisional grid for a restart nobody is attached to yet; the first
 * attach/resize makes the real client geometry win.
 */
const RESTART_COLS = 120;
const RESTART_ROWS = 32;

export const terminalsPlugin: FastifyPluginAsync<TerminalsPluginOptions> = async (
  fastify,
  options,
) => {
  const apiPrefix = `/api/${WORKDECK_API_VERSION}`;

  function requireProject(projectId: string): ProjectRow {
    const project = options.db
      .select()
      .from(projectsTable)
      .where(eq(projectsTable.id, projectId))
      .get();
    if (project === undefined) {
      throw new AppError(ERROR_CODES.PROJECT_NOT_FOUND, 'Project not found.');
    }
    return project;
  }

  /** Terminal scoped to the project; another project's terminal is 404. */
  function requireTerminal(projectId: string, terminalId: string): TerminalRow {
    const row = options.db
      .select()
      .from(terminalsTable)
      .where(eq(terminalsTable.id, terminalId))
      .get();
    if (row === undefined || row.projectId !== projectId) {
      // A terminal of another project is indistinguishable from a missing
      // one — TERMINAL_NOT_FOUND, no cross-project probing.
      throw new AppError(ERROR_CODES.TERMINAL_NOT_FOUND, 'Terminal not found.');
    }
    return row;
  }

  /** Publish the live terminal's safe DTO fields for two-device sync. */
  function publishTerminalUpdated(projectId: string, terminalId: string): void {
    const terminal = loadTerminalDTO(options, terminalId);
    if (terminal !== undefined) {
      fastify.activityPublisher.publishEvent(
        'terminal.updated',
        projectId,
        safeTerminalEventPayload(terminal),
      );
    }
  }

  fastify.get(`${apiPrefix}/projects/:id/git/branches`, { preHandler: requireAuth }, async (request) => {
    const { id } = request.params as { id: string };
    const project = requireProject(id);
    const hostRow = options.db.select().from(hostsTable).where(eq(hostsTable.id, project.hostId)).get();
    if (hostRow === undefined) throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Project host not found.');
    const state = await inspectGit(targetHostOf(hostRow), options.dataDir ?? resolveDataDir(), project.rootPath);
    const query = String((request.query as { q?: string }).q ?? '').toLocaleLowerCase();
    const branches = state.branches.filter((branch) => branch.label.toLocaleLowerCase().includes(query));
    return {
      currentBranch: state.currentBranch,
      head: state.head,
      branches,
      worktreeEnabled: state.available && state.isRepo && state.head !== null,
      ...(!state.available ? { reason: 'Git is not installed on the target.' } :
        !state.isRepo ? { reason: 'The session directory is not a Git repository.' } :
          state.head === null ? { reason: 'The repository has no commit yet (unborn HEAD).' } : {}),
    };
  });

  fastify.post(`${apiPrefix}/projects/:id/worktree-plan`, { preHandler: requireAuth }, async (request) => {
    const { id } = request.params as { id: string };
    const project = requireProject(id);
    const parsed = WorktreePlanBodySchema.safeParse(request.body);
    if (!parsed.success) throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid worktree plan request.');
    const body = parsed.data;
    const hostRow = options.db.select().from(hostsTable).where(eq(hostsTable.id, project.hostId)).get();
    if (hostRow === undefined) throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Project host not found.');
    const host = targetHostOf(hostRow);
    const dataDir = options.dataDir ?? resolveDataDir();
    const state = await inspectGit(host, dataDir, project.rootPath);
    if (!state.available) throw new AppError(ERROR_CODES.GIT_UNAVAILABLE, 'Git is not installed on the target.', { status: 422 });
    if (!state.isRepo) throw new AppError(ERROR_CODES.NOT_GIT_REPO, 'The session directory is not a Git repository.', { status: 422 });
    if (state.head === null) throw new AppError(ERROR_CODES.UNBORN_HEAD, 'The repository has no commit yet.', { status: 422 });
    await validateBranch(host, dataDir, state.root!, body.branch);
    const fingerprint = fingerprintOf({ projectId: project.id, body });
    const localRef = `refs/heads/${body.branch}`;
    const remoteMatch = state.branches.find((ref) => ref.kind === 'remote' && ref.label.endsWith(`/${body.branch}`));
    const branchRef = state.branches.find((ref) => ref.ref === localRef) ?? remoteMatch;
    const checkedOut = state.worktrees.find((worktree) => worktree.branch === localRef || (branchRef?.kind === 'remote' && worktree.branch === branchRef.ref));
    const action: 'create' | 'reuse' = checkedOut ? 'reuse' : 'create';
    const canonicalPath = checkedOut?.path ?? `${state.root}-worktrees/${slug(body.name)}`;
    let baseCommit = branchRef?.commit ?? state.head;
    let selectedBaseRef: string | undefined;
    if (!branchRef && body.baseRef) {
      const selectedBase = state.branches.find((ref) => ref.ref === body.baseRef || ref.label === body.baseRef);
      if (selectedBase === undefined) {
        throw new AppError(ERROR_CODES.INVALID_BRANCH, 'Base ref must be a locally known branch.', { field: 'baseRef' });
      }
      baseCommit = selectedBase.commit;
      selectedBaseRef = selectedBase.ref;
    }
    if (action === 'create') {
      const occupied = await git(host, dataDir, state.root!, ['-C', canonicalPath, 'rev-parse', '--show-toplevel']);
      if (occupied.code === 0) throw new AppError(ERROR_CODES.WORKTREE_PATH_CONFLICT, 'Worktree destination already contains a repository.');
      const check = await runTarget(host, ['sh', '-c', '[ ! -L "$1" ] && [ ! -e "$1" ]', 'wd', canonicalPath], { dataDir, control: true });
      if (check.code !== 0) throw new AppError(ERROR_CODES.WORKTREE_PATH_CONFLICT, 'Worktree destination exists or is a symlink.');
    }
    const planId = randomBytes(32).toString('base64url');
    const plan: WorktreePlan = {
      id: planId, projectId: project.id, hostId: project.hostId, userId: request.user!,
      expires: Date.now() + 10 * 60_000, fingerprint, action, canonicalPath,
      branch: body.branch, baseCommit, existingBranch: branchRef !== undefined,
      commonDir: state.commonDir!,
      ...(selectedBaseRef ? { baseRef: selectedBaseRef } : {}),
      ...(branchRef ? { branchRef: branchRef.ref } : {}),
      ...(checkedOut?.branch ? { checkoutBranch: checkedOut.branch } : {}),
    };
    plans.set(planId, plan);
    return { planId, expiresAt: new Date(plan.expires).toISOString(), action, canonicalPath, branch: body.branch, baseCommit, existingBranch: plan.existingBranch };
  });

  function findOperationByIdempotencyKey(key: string) {
    return options.db
      .select()
      .from(operationsTable)
      .where(eq(operationsTable.idempotencyKey, key))
      .get();
  }

  /** Replay: the identical request already produced this operation. */
  function operationEnvelope(operationId: string): Operation {
    const row = options.db
      .select()
      .from(operationsTable)
      .where(eq(operationsTable.id, operationId))
      .get();
    if (row === undefined) {
      throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Operation could not be read back.');
    }
    return toOperationDTO(row, loadTerminalDTO(options, row.resultRef));
  }

  // -------------------------------------------------------------------------
  // POST /projects/:id/terminals — create (root or custom, shell only)
  // -------------------------------------------------------------------------

  fastify.post(
    `${apiPrefix}/projects/:id/terminals`,
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const project = requireProject(id);

      const parsed = CreateTerminalBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid terminal request body.', {
          field: validationField(parsed.error.issues),
          details: parsed.error.flatten().fieldErrors,
        });
      }
      const body = parsed.data;

      let worktreeId: string | null = null;
      let plan: WorktreePlan | undefined;
      const hostRow = options.db.select().from(hostsTable).where(eq(hostsTable.id, project.hostId)).get();
      if (hostRow === undefined) throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Project host not found.');
      const host = targetHostOf(hostRow);

      const idempotencyKey = readIdempotencyKey(request.headers[IDEMPOTENCY_KEY_HEADER]);
      const fingerprint = fingerprintOf({ projectId: project.id, body });

      // Idempotent replay: same key + same request → the SAME operation,
      // never a second terminal.
      const existing = findOperationByIdempotencyKey(idempotencyKey);
      if (existing !== undefined) {
        if (
          existing.operationType !== CREATE_TERMINAL_OPERATION_TYPE ||
          existing.requestFingerprint !== fingerprint
        ) {
          throw new AppError(
            ERROR_CODES.IDEMPOTENCY_CONFLICT,
            'This idempotency key was already used for a different request.',
          );
        }
        reply.code(202);
        return operationEnvelope(existing.id);
      }

      // Resolve directories on the selected target, including SSH hosts.
      let cwd = project.rootPath;
      if (body.directory.mode === 'auto') {
        plan = plans.get(body.directory.planId);
        if (plan === undefined || plan.expires < Date.now() || plan.projectId !== project.id || plan.hostId !== project.hostId || plan.userId !== request.user ||
            plan.branch !== body.directory.branch || fingerprintOf({ projectId: project.id, body: { name: body.name, branch: body.directory.branch, ...(body.directory.baseRef ? { baseRef: body.directory.baseRef } : {}) } }) !== plan.fingerprint) {
          throw new AppError(ERROR_CODES.PLAN_STALE, 'Worktree plan expired or no longer matches this request; refresh the plan.', { status: 409 });
        }
        const state = await inspectGit(host, options.dataDir ?? resolveDataDir(), project.rootPath);
        if (state.commonDir !== plan.commonDir || state.head === null) throw new AppError(ERROR_CODES.PLAN_STALE, 'Repository changed since preview; refresh the plan.', { status: 409 });
        cwd = plan.canonicalPath;
        await withGitLock(project.hostId, plan.commonDir, async () => {
          const latest = await inspectGit(host, options.dataDir ?? resolveDataDir(), project.rootPath);
          const stillExists = latest.branches.some((ref) => ref.label === plan!.branch || ref.label.endsWith(`/${plan!.branch}`));
          const freshBase = plan!.branchRef !== undefined
            ? latest.branches.find((ref) => ref.ref === plan!.branchRef)?.commit ?? null
            : plan!.baseRef !== undefined
              ? latest.branches.find((ref) => ref.ref === plan!.baseRef)?.commit ?? null
              : latest.head;
          if (latest.commonDir !== plan!.commonDir || stillExists !== plan!.existingBranch ||
              freshBase !== plan!.baseCommit) {
            throw new AppError(ERROR_CODES.PLAN_STALE, 'Branch or repository changed since preview; refresh the plan.', { status: 409 });
          }
          if (plan!.action === 'reuse') {
            const checkout = latest.worktrees.find((item) => item.path === plan!.canonicalPath);
            if (checkout === undefined || checkout.branch !== plan!.checkoutBranch) {
              throw new AppError(ERROR_CODES.PLAN_STALE, 'The planned checkout moved or changed branches; refresh the plan.', { status: 409 });
            }
          } else {
            const exists = await runTarget(host, ['sh', '-c', '[ ! -e "$1" ] && [ ! -L "$1" ]', 'wd', cwd], { dataDir: options.dataDir ?? resolveDataDir(), control: true });
            if (exists.code !== 0) throw new AppError(ERROR_CODES.WORKTREE_PATH_CONFLICT, 'Worktree destination exists or is a symlink.', { status: 409 });
            const args = plan!.existingBranch
              ? ['worktree', 'add', cwd, plan!.branch]
              : ['worktree', 'add', '-b', plan!.branch, cwd, plan!.baseCommit];
            const result = await git(host, options.dataDir ?? resolveDataDir(), project.rootPath, args);
            if (result.code !== 0) throw new AppError(ERROR_CODES.WORKTREE_PATH_CONFLICT, 'Git could not create the worktree; existing data was left untouched.', { status: 409 });
          }
        });
        if (plan.action === 'create') {
          worktreeId = randomUUID();
        } else {
          cwd = plan.canonicalPath;
        }
        if (worktreeId === null) {
          const recorded = options.db.select().from(worktreesTable)
            .where(and(eq(worktreesTable.hostId, project.hostId), eq(worktreesTable.path, cwd))).get();
          worktreeId = recorded?.id ?? randomUUID();
        }
      }
      if (body.directory.mode === 'custom') {
        const customPath = body.directory.path;
        if (!path.isAbsolute(customPath)) {
          throw new AppError(ERROR_CODES.INVALID_PATH, 'directory.path must be an absolute path.', {
            field: 'directory.path',
          });
        }
        const checked = await checkTargetDirectory(host, options.dataDir ?? resolveDataDir(), customPath);
        if (!checked.exists || !checked.isDirectory || checked.canonicalPath === null) {
          throw new AppError(ERROR_CODES.INVALID_PATH, 'directory.path is not an accessible directory on the target.', { field: 'directory.path' });
        }
        cwd = checked.canonicalPath;
      }

      // Real, cheap git probe on the resolved cwd (both modes): store the
      // observed branch when inside a repository — the footer shows it.
      // Best-effort; a missing git binary stores null, never an error.
      const gitState = await inspectGit(host, options.dataDir ?? resolveDataDir(), cwd);
      const branch = body.directory.mode === 'auto' ? body.directory.branch : (gitState.isRepo ? gitState.currentBranch : null);

      const runtimeBinary = body.launch.runtime === 'claude' ? 'claude' : body.launch.runtime === 'opencode' ? 'opencode' : null;
      if (runtimeBinary !== null) {
        const available = await runTarget(host, ['sh', '-c', runtimeLookupScript(), 'wd', runtimeBinary], { dataDir: options.dataDir ?? resolveDataDir(), control: true });
        if (available.code !== 0) throw new AppError(ERROR_CODES.RUNTIME_NOT_FOUND, `Runtime '${runtimeBinary}' is not installed on the target.`, { status: 422 });
      }
      if (body.launch.runtime === 'custom' && body.launch.command.trim() === '') {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Custom command must not be empty.', { field: 'launch.command' });
      }

      // One transaction: terminal inventory + completed operation record.
      const now = new Date().toISOString();
      const terminalId = randomUUID();
      const operationId = randomUUID();
      try {
        options.sqlite.transaction(() => {
          if (worktreeId !== null && plan !== undefined &&
              options.db.select().from(worktreesTable).where(eq(worktreesTable.id, worktreeId)).get() === undefined) {
            options.db.insert(worktreesTable).values({
              id: worktreeId,
              hostId: project.hostId,
              repoCommonDir: plan.commonDir,
              path: cwd,
              branchRef: `refs/heads/${plan.branch}`,
              createdByWorkdeck: plan.action === 'create' ? 1 : 0,
              createdAt: now,
            }).run();
          }
          options.db
            .insert(terminalsTable)
            .values({
              id: terminalId,
              projectId: project.id,
              name: body.name,
          directoryMode: body.directory.mode,
          cwd,
          ...(worktreeId !== null ? { worktreeId } : {}),
              branch,
              baseRef: null,
              runtime: body.launch.runtime,
              startupCommand: body.launch.runtime === 'custom' ? body.launch.command : null,
              tmuxSessionName: `${TMUX_SESSION_PREFIX}${terminalId}`,
              fontPx: 14,
              desiredState: 'running',
              lifecycle: 'active',
              createdAt: now,
              updatedAt: now,
            })
            .run();
          options.db
            .insert(operationsTable)
            .values({
              id: operationId,
              projectId: project.id,
              idempotencyKey,
              operationType: CREATE_TERMINAL_OPERATION_TYPE,
              requestFingerprint: fingerprint,
              state: 'succeeded',
              resultRef: terminalId,
              createdAt: now,
              updatedAt: now,
            })
            .run();
        })();
      } catch (error) {
        // A concurrent identical request won the UNIQUE race: replay it.
        if (/operations\.idempotency_key/.test(String((error as Error).message))) {
          const raced = findOperationByIdempotencyKey(idempotencyKey);
          if (
            raced !== undefined &&
            raced.operationType === CREATE_TERMINAL_OPERATION_TYPE &&
            raced.requestFingerprint === fingerprint
          ) {
            reply.code(202);
            return operationEnvelope(raced.id);
          }
        }
        throw error;
      }

      // Two-device sync: a created terminal is announced with its safe fields.
      publishTerminalUpdated(project.id, terminalId);
      reply.code(202);
      return operationEnvelope(operationId);
    },
  );

  // -------------------------------------------------------------------------
  // GET/PATCH /projects/:id/terminals/:tid
  // -------------------------------------------------------------------------

  fastify.get(
    `${apiPrefix}/projects/:id/terminals/:tid`,
    { preHandler: requireAuth },
    async (request): Promise<Terminal> => {
      const { id, tid } = request.params as { id: string; tid: string };
      requireProject(id);
      requireTerminal(id, tid);
      const terminal = loadTerminalDTO(options, tid);
      if (terminal === undefined) {
        throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Terminal could not be read back.');
      }
      return terminal;
    },
  );

  fastify.patch(
    `${apiPrefix}/projects/:id/terminals/:tid`,
    { preHandler: requireAuth },
    async (request): Promise<Terminal> => {
      const { id, tid } = request.params as { id: string; tid: string };
      requireProject(id);
      requireTerminal(id, tid);

      const parsed = PatchTerminalBodySchema.safeParse(request.body);
      if (!parsed.success) {
        // fontPx is validated against FONT_SIZES via the shared FontPx
        // schema (10/12/14/16/18/20/22 per the baseline).
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid terminal patch body.', {
          field: validationField(parsed.error.issues),
          details: parsed.error.flatten().fieldErrors,
        });
      }

      const now = new Date().toISOString();
      options.db
        .update(terminalsTable)
        .set({
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
          ...(parsed.data.fontPx !== undefined ? { fontPx: parsed.data.fontPx } : {}),
          updatedAt: now,
        })
        .where(eq(terminalsTable.id, tid))
        .run();

      if (parsed.data.name !== undefined) {
        // Renaming updates the displayed artifact source association without
        // touching any host file path.
        const artifacts = options.db
          .select({ id: artifactsTable.id })
          .from(artifactsTable)
          .where(and(eq(artifactsTable.terminalId, tid), eq(artifactsTable.projectId, id)))
          .all();
        if (artifacts.length > 0) {
          options.db
            .update(artifactsTable)
            .set({ terminalNameSnapshot: parsed.data.name })
            .where(and(eq(artifactsTable.terminalId, tid), eq(artifactsTable.projectId, id)))
            .run();
          fastify.activityPublisher.publishEvent('artifact.updated', id, {
            artifactIds: artifacts.map((artifact) => artifact.id),
            count: artifacts.length,
            terminalId: tid,
          });
          const total = options.sqlite
            .prepare('SELECT COUNT(*) AS c FROM artifacts WHERE project_id = ?')
            .get(id) as { c: number };
          fastify.activityPublisher.publishEvent('artifact.counts', id, {
            count: total.c,
            terminalId: tid,
          });
        }
      }

      const updated = loadTerminalDTO(options, tid);
      if (updated === undefined) {
        throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Terminal could not be read back.');
      }
      fastify.activityPublisher.publishEvent(
        'terminal.updated',
        id,
        safeTerminalEventPayload(updated),
      );
      return updated;
    },
  );

  // -------------------------------------------------------------------------
  // POST .../stop and .../restart — explicit confirmed lifecycle
  // -------------------------------------------------------------------------

  async function readConfirmedBody(request: FastifyRequest, action: string): Promise<void> {
    const parsed = ConfirmedBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${action} requires {"confirmed":true}.`, {
        field: 'confirmed',
      });
    }
  }

  fastify.post(
    `${apiPrefix}/projects/:id/terminals/:tid/stop`,
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id, tid } = request.params as { id: string; tid: string };
      await readConfirmedBody(request, 'Stopping a terminal');

      return withTerminalLifecycleLock(id, tid, () => performIdempotentOperation(options, request, reply, {
        operationType: 'stop_terminal',
        fingerprintInput: { action: 'stop_terminal', projectId: id, terminalId: tid, confirmed: true },
        projectId: id,
        resultRef: tid,
        hostEffect: async () => {
          const project = requireProject(id);
          const terminal = requireTerminal(id, tid);
          // Kill ONLY this terminal's managed session (wd-<projectId> socket,
          // wd-t-<terminalId> session); an already-dead session is a no-op.
          const hostRow = options.db.select().from(hostsTable).where(eq(hostsTable.id, project.hostId)).get();
          if (!hostRow) throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Project host not found.');
          const host = targetHostOf(hostRow);
          if (host.kind === 'ssh') await options.manager.killRemoteSession(host, project.id, terminal.id);
          else await options.manager.killSession(project.id, terminal.id);
        },
        commit: (now) => {
          options.db
            .update(terminalsTable)
            .set({ desiredState: 'stopped', exitedAt: now, updatedAt: now })
            .where(eq(terminalsTable.id, tid))
            .run();
          noteProcessState(tid, 'stopped');
          publishTerminalUpdated(id, tid);
        },
      }));
    },
  );

  fastify.post(
    `${apiPrefix}/projects/:id/terminals/:tid/restart`,
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id, tid } = request.params as { id: string; tid: string };
      await readConfirmedBody(request, 'Restarting a terminal');

      return withTerminalLifecycleLock(id, tid, () => performIdempotentOperation(options, request, reply, {
        operationType: 'restart_terminal',
        fingerprintInput: { action: 'restart_terminal', projectId: id, terminalId: tid, confirmed: true },
        projectId: id,
        resultRef: tid,
        hostEffect: async () => {
          const project = requireProject(id);
          const terminal = requireTerminal(id, tid);
          const hostRow = options.db.select().from(hostsTable).where(eq(hostsTable.id, project.hostId)).get();
          if (!hostRow) throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Project host not found.');
          const host = targetHostOf(hostRow);
          // ensureSession in the EXISTING cwd — never a new worktree,
          // never git operations. Runtime restarts replace the old runtime
          // process even when its fallback shell kept the tmux session alive.
          if (host.kind === 'ssh') {
            const runtimeTerminal = {
              id: terminal.id, cwd: terminal.cwd, runtime: terminal.runtime as Runtime,
              startupCommand: terminal.startupCommand,
            };
            if (runtimeTerminal.runtime === 'claude' || runtimeTerminal.runtime === 'opencode') {
              await options.manager.restartRemoteSession(host, project.id, runtimeTerminal, RESTART_COLS, RESTART_ROWS);
            } else {
              await options.manager.ensureRemoteSession(host, project.id, runtimeTerminal, RESTART_COLS, RESTART_ROWS);
            }
          } else {
            const runtimeTerminal = {
              id: terminal.id, cwd: terminal.cwd, runtime: terminal.runtime as Runtime,
              startupCommand: terminal.startupCommand,
            };
            if (runtimeTerminal.runtime === 'claude' || runtimeTerminal.runtime === 'opencode') {
              await options.manager.restartSession({ id: project.id }, runtimeTerminal, RESTART_COLS, RESTART_ROWS);
            } else {
              await options.manager.ensureSession({ id: project.id }, runtimeTerminal, RESTART_COLS, RESTART_ROWS);
            }
          }
        },
        commit: (now) => {
          options.db
            .update(terminalsTable)
            .set({ desiredState: 'running', exitedAt: null, updatedAt: now })
            .where(eq(terminalsTable.id, tid))
            .run();
          noteProcessState(tid, 'running');
          publishTerminalUpdated(id, tid);
        },
      }));
    },
  );

  // -------------------------------------------------------------------------
  // DELETE /projects/:id/terminals/:tid?confirmedStop=true
  // -------------------------------------------------------------------------

  fastify.delete(
    `${apiPrefix}/projects/:id/terminals/:tid`,
    { preHandler: requireAuth },
    async (request, reply) => {
      const { id, tid } = request.params as { id: string; tid: string };
      const query = request.query as { confirmedStop?: string | string[] };
      const rawFlag = Array.isArray(query.confirmedStop) ? query.confirmedStop[0] : query.confirmedStop;
      const confirmedStop = rawFlag === 'true';

      return performIdempotentOperation(options, request, reply, {
        operationType: 'delete_terminal',
        fingerprintInput: { action: 'delete_terminal', projectId: id, terminalId: tid, confirmedStop },
        projectId: id,
        resultRef: tid,
        hostEffect: async () => {
          const project = requireProject(id);
          const terminal = requireTerminal(id, tid);
          const hostRow = options.db.select().from(hostsTable).where(eq(hostsTable.id, project.hostId)).get();
          if (!hostRow) throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Project host not found.');
          const host = targetHostOf(hostRow);
          const hasSession = host.kind === 'ssh'
            ? await options.manager.remoteHasSession(host, project.id, terminal.id)
            : await options.manager.hasSession(project.id, terminal.id);
          if (!confirmedStop && hasSession) {
            throw new AppError(
              ERROR_CODES.TERMINAL_ACTIVE,
              'Terminal has a live session; pass confirmedStop=true to stop and delete it.',
            );
          }
          // Stop if running (a no-op when dead), then forget the record.
          if (host.kind === 'ssh') await options.manager.killRemoteSession(host, project.id, terminal.id);
          else await options.manager.killSession(project.id, terminal.id);
        },
        commit: (now) => {
          // Artifacts become project-level with their name snapshot retained;
          // a dedicated terminal root keeps its path as a project root.
          // NO host files are deleted and no artifact metadata is dropped.
          const terminalRow = options.db
            .select()
            .from(terminalsTable)
            .where(and(eq(terminalsTable.id, tid), eq(terminalsTable.projectId, id)))
            .get();
          const deletedTerminal = loadTerminalDTO(options, tid);
          const artifactIds = options.db
            .select({ id: artifactsTable.id })
            .from(artifactsTable)
            .where(and(eq(artifactsTable.terminalId, tid), eq(artifactsTable.projectId, id)))
            .all()
            .map((artifact) => artifact.id);
          const snapshotName = terminalRow?.name ?? null;
          if (snapshotName !== null) {
            options.sqlite
              .prepare(
                `UPDATE artifacts
                 SET terminal_id = NULL,
                     terminal_name_snapshot = COALESCE(terminal_name_snapshot, ?)
                 WHERE terminal_id = ? AND project_id = ?`,
              )
              .run(snapshotName, tid, id);
          } else {
            options.sqlite
              .prepare(
                `UPDATE artifacts SET terminal_id = NULL WHERE terminal_id = ? AND project_id = ?`,
              )
              .run(tid, id);
          }
          options.db
            .update(artifactRootsTable)
            .set({ terminalId: null })
            .where(and(eq(artifactRootsTable.terminalId, tid), eq(artifactRootsTable.projectId, id)))
            .run();
          // Metadata ONLY — files and the cwd are never touched.
          options.db.delete(terminalsTable).where(eq(terminalsTable.id, tid)).run();
          // Selection fix-up: a deleted terminal can no longer be selected.
          const selectionFix = options.db
            .update(projectsTable)
            .set({ selectedTerminalId: null, updatedAt: now })
            .where(and(eq(projectsTable.id, id), eq(projectsTable.selectedTerminalId, tid)))
            .run();
          // Activity keeps its rows with the terminal reference cleared
          // (the drawer shows the retained snapshot, never a dangling id).
          options.db
            .update(activityTable)
            .set({ terminalId: null })
            .where(eq(activityTable.terminalId, tid))
            .run();
          forgetProcessState(tid);
          fastify.artifactRegistration.revokeTerminal(tid);
          fastify.activityPublisher.publishEvent(
            'terminal.updated',
            id,
            deletedTerminal === undefined
              ? { id: tid, projectId: id, deleted: true }
              : { ...safeTerminalEventPayload(deletedTerminal), deleted: true },
          );
          if (selectionFix.changes > 0) {
            fastify.activityPublisher.publishEvent('project.updated', id, {
              id,
              selectedTerminalId: null,
            });
          }
          if (artifactIds.length > 0) {
            fastify.activityPublisher.publishEvent('artifact.updated', id, {
              artifactIds,
              count: artifactIds.length,
              terminalId: null,
            });
            const total = options.sqlite
              .prepare('SELECT COUNT(*) AS c FROM artifacts WHERE project_id = ?')
              .get(id) as { c: number };
            fastify.activityPublisher.publishEvent('artifact.counts', id, {
              count: total.c,
              terminalId: null,
            });
          }
        },
      });
    },
  );
};
