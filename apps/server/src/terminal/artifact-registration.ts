/**
 * Scoped artifact CLI context for local and SSH terminal sessions.
 *
 * For every managed terminal session Workdeck prepares a private context
 * (one generation per session): a scoped registration token from the shared
 * artifactRegistration service, a Workdeck-owned context file (0600), a
 * request/response spool and a deployed `workdeck` CLI executable. The
 * launched shell/runtime receives only the context file path and the CLI bin
 * dir on PATH — the token lives solely inside the private 0600 file.
 *
 * A server-side poller (independent of any browser PTY attachment) observes
 * active local/SSH spools, validates each request against the shared token
 * service and active generation binding, delegates to the shared artifact
 * registry's registerArtifacts (same idempotency/activity semantics as the
 * REST route), writes one atomic durable response and only then removes the
 * request. Revocation happens on session stop/restart/delete and manager
 * dispose; runtime CLI exit does not revoke because the shell remains.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ArtifactRegisterBodySchema,
  type ArtifactRegisterBody,
  type ArtifactRegisterResponse,
} from '@workdeck/shared';
import type {
  ArtifactRegistrationContext,
  ArtifactRegistrationService,
} from '../artifacts/auth.js';
import type { ArtifactRegistryService } from '../artifacts/registry.js';
import { AppError } from '../errors.js';
import { runTarget, sshTargetArgs, type RunTargetResult, type TargetHost } from '../target/runner.js';
import type { TmuxTerminalRef } from './manager.js';

const POLL_MS = 500;
const MAX_REQUESTS_PER_POLL = 20;
const MAX_REQUEST_BYTES = 128 * 1024;
const REQUEST_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CLI_EXECUTABLE_NAME = 'workdeck';

export type ArtifactRegistryRegistration = Pick<ArtifactRegistryService, 'registerArtifacts'>;

export interface ArtifactContextFile {
  schemaVersion: 1;
  projectId: string;
  terminalId: string;
  hostId: string;
  token: string;
  requestSpool: string;
  responseSpool: string;
}

export interface ArtifactContextLaunch {
  generation: string;
  projectId: string;
  terminalId: string;
  hostId: string;
  host: TargetHost;
  rootDir: string;
  contextFile: string;
  binDir: string;
  requestSpool: string;
  responseSpool: string;
  token: string;
}

type ActiveArtifactContext = ArtifactContextLaunch;

interface SpoolResponsePayload {
  status: number;
  body?: unknown;
  error?: { code: string; message: string };
}

function safeSegment(value: string, label: string): string {
  if (typeof value !== 'string' || !SAFE_SEGMENT.test(value)) {
    throw new Error(`Invalid ${label} for the artifact registration context.`);
  }
  return value;
}

function hostPath(host: TargetHost, ...segments: string[]): string {
  return host.kind === 'local' ? path.join(...segments) : path.posix.join(...segments);
}

function cliScriptContents(): string {
  const source = path.resolve(import.meta.dirname, '../../../../scripts/workdeck.mjs');
  return fs.readFileSync(source, 'utf8');
}

function requestFileNames(files: string[]): string[] {
  return files.filter((name) => REQUEST_FILE.test(name)).sort();
}

function normalizeError(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof AppError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  return { status: 500, code: 'INTERNAL_ERROR', message: 'Artifact registration failed.' };
}

function writeLocalAtomic(filePath: string, contents: string, mode: number): void {
  const tempPath = path.join(path.dirname(filePath), `.wd-${randomUUID()}.tmp`);
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(
      tempPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      mode,
    );
    fs.writeFileSync(descriptor, contents, 'utf8');
    fs.fchmodSync(descriptor, mode);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // already closed
      }
    }
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // temp file was never created or already moved
    }
    throw error;
  }
}

interface StdinRunOptions {
  dataDir: string;
  timeoutMs: number;
  maxBufferBytes?: number;
}

/** Run an explicit remote argv over the strict managed SSH transport with stdin data. */
function runSshWithInput(
  host: TargetHost,
  argv: string[],
  input: string,
  options: StdinRunOptions,
): Promise<RunTargetResult> {
  if (host.kind !== 'ssh') {
    return Promise.reject(new Error('Stdin transport is only available for SSH targets.'));
  }
  const args = sshTargetArgs(host, argv, { dataDir: options.dataDir }).slice(1);
  const maxBuffer = options.maxBufferBytes ?? 256 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs);
    const finish = (result: RunTargetResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk, 'utf8');
      if (stdoutBytes > maxBuffer) {
        child.kill('SIGKILL');
        fail(new Error('Remote command output exceeded the allowed limit.'));
        return;
      }
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderrBytes += Buffer.byteLength(chunk, 'utf8');
      if (stderrBytes > maxBuffer) {
        child.kill('SIGKILL');
        fail(new Error('Remote command output exceeded the allowed limit.'));
        return;
      }
      stderr += chunk;
    });
    child.on('error', (error) => fail(error));
    child.on('close', (code) => {
      if (timedOut) {
        finish({ code: 124, stdout, stderr });
        return;
      }
      finish({ code: typeof code === 'number' ? code : 1, stdout, stderr });
    });
    child.stdin.on('error', () => {
      // ssh may close stdin early on connection failure
    });
    child.stdin.end(input, 'utf8');
  });
}

export class ArtifactRegistrationBridge {
  private readonly active = new Map<string, ActiveArtifactContext>();
  private registration: ArtifactRegistrationService | null = null;
  private registry: ArtifactRegistryRegistration | null = null;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(
    private readonly dataDir: string,
    private readonly pollMs: number = POLL_MS,
  ) {}

  setServices(
    registration: ArtifactRegistrationService,
    registry: ArtifactRegistryRegistration,
  ): void {
    this.registration = registration;
    this.registry = registry;
    this.timer ??= setInterval(() => {
      void this.safePoll();
    }, this.pollMs);
    this.timer.unref();
  }

  get enabled(): boolean {
    return this.registration !== null && this.registry !== null;
  }

  private async safePoll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.pollOnce();
    } catch {
      // Poll errors never escape the timer; individual entries are handled
      // independently and no token/content is logged.
    } finally {
      this.polling = false;
    }
  }

  async pollOnce(): Promise<void> {
    const entries = [...this.active.values()];
    await Promise.all(entries.map(async (entry) => {
      await this.pollEntry(entry);
    }));
  }

  async dispose(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    const entries = [...this.active.values()];
    this.active.clear();
    for (const entry of entries) {
      this.registration?.revokeToken(entry.token);
    }
    await Promise.allSettled(entries.map(async (entry) => {
      await this.removeOwnedRoot(entry.host, entry.rootDir);
    }));
  }

  async prepare(
    host: TargetHost,
    projectId: string,
    terminal: TmuxTerminalRef,
  ): Promise<ArtifactContextLaunch | null> {
    if (this.registration === null || this.registry === null) return null;
    const generation = randomUUID();
    const projectSegment = safeSegment(projectId, 'project id');
    const terminalSegment = safeSegment(terminal.id, 'terminal id');
    const rootDir = host.kind === 'local'
      ? path.join(
          path.resolve(this.dataDir),
          'artifact-context',
          projectSegment,
          terminalSegment,
          generation,
        )
      : path.posix.join(
          await this.remoteHome(host),
          '.workdeck',
          'artifact-context',
          projectSegment,
          terminalSegment,
          generation,
        );
    const binDir = hostPath(host, rootDir, 'bin');
    const requestSpool = hostPath(host, rootDir, 'requests');
    const responseSpool = hostPath(host, rootDir, 'responses');
    const contextFile = hostPath(host, rootDir, 'context.json');

    const issued = this.registration.issueToken({ terminalId: terminal.id, projectId });
    try {
      await this.createDirectories(host, rootDir, binDir, requestSpool, responseSpool);
      await this.writeContextFile(
        host,
        hostPath(host, binDir, CLI_EXECUTABLE_NAME),
        cliScriptContents(),
        0o755,
      );
      const context: ArtifactContextFile = {
        schemaVersion: 1,
        projectId: issued.projectId,
        terminalId: issued.terminalId,
        hostId: issued.hostId,
        token: issued.token,
        requestSpool,
        responseSpool,
      };
      await this.writeContextFile(host, contextFile, JSON.stringify(context), 0o600);
    } catch (error) {
      this.registration.revokeToken(issued.token);
      try {
        await this.removeOwnedRoot(host, rootDir);
      } catch {
        // best effort cleanup of a partially prepared context
      }
      throw error instanceof Error
        ? error
        : new Error('Could not prepare the artifact registration context.');
    }

    return {
      generation,
      projectId: issued.projectId,
      terminalId: issued.terminalId,
      hostId: issued.hostId,
      host,
      rootDir,
      contextFile,
      binDir,
      requestSpool,
      responseSpool,
      token: issued.token,
    };
  }

  started(launch: ArtifactContextLaunch): void {
    const existing = this.active.get(launch.terminalId);
    if (existing !== undefined && existing.generation !== launch.generation) {
      this.registration?.revokeToken(existing.token);
      void this.removeOwnedRoot(existing.host, existing.rootDir).catch(() => undefined);
    }
    this.active.set(launch.terminalId, {
      generation: launch.generation,
      projectId: launch.projectId,
      terminalId: launch.terminalId,
      hostId: launch.hostId,
      host: launch.host,
      rootDir: launch.rootDir,
      contextFile: launch.contextFile,
      binDir: launch.binDir,
      requestSpool: launch.requestSpool,
      responseSpool: launch.responseSpool,
      token: launch.token,
    });
  }

  async discard(launch: ArtifactContextLaunch): Promise<void> {
    this.registration?.revokeToken(launch.token);
    await this.removeOwnedRoot(launch.host, launch.rootDir);
  }

  async revoke(terminalId: string, generation?: string): Promise<void> {
    const active = this.active.get(terminalId);
    if (active === undefined) return;
    if (generation !== undefined && active.generation !== generation) return;
    this.active.delete(terminalId);
    this.registration?.revokeToken(active.token);
    await this.removeOwnedRoot(active.host, active.rootDir);
  }

  private belongsToActive(entry: ActiveArtifactContext): boolean {
    return this.active.get(entry.terminalId)?.generation === entry.generation;
  }

  private async remoteHome(host: TargetHost): Promise<string> {
    const result = await runTarget(host, ['printenv', 'HOME'], {
      dataDir: this.dataDir,
      timeoutMs: 10_000,
    });
    const raw = result.stdout.trim();
    if (result.code !== 0 || !raw.startsWith('/') || /[\0\r\n]/.test(raw)) {
      throw new Error('Could not resolve a safe remote HOME for artifact registration.');
    }
    const normalized = path.posix.normalize(raw.replace(/\/+$/, '') || '/');
    if (!normalized.startsWith('/')) {
      throw new Error('Could not resolve a safe remote HOME for artifact registration.');
    }
    return normalized;
  }

  private async createDirectories(
    host: TargetHost,
    rootDir: string,
    binDir: string,
    requestSpool: string,
    responseSpool: string,
  ): Promise<void> {
    if (host.kind === 'local') {
      fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
      for (const directory of [rootDir, binDir, requestSpool, responseSpool]) {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        fs.chmodSync(directory, 0o700);
      }
      return;
    }
    const script = [
      'umask 077',
      'mkdir -p -- "$1" "$2" "$3" "$4" || exit 1',
      'chmod 700 "$1" "$2" "$3" "$4" || exit 1',
    ].join('; ');
    const result = await runTarget(
      host,
      ['sh', '-c', script, 'workdeck-artifacts', rootDir, binDir, requestSpool, responseSpool],
      { dataDir: this.dataDir, timeoutMs: 15_000 },
    );
    if (result.code !== 0) {
      throw new Error('Could not create the remote artifact registration directories.');
    }
  }

  private async writeContextFile(
    host: TargetHost,
    filePath: string,
    contents: string,
    mode: number,
  ): Promise<void> {
    if (host.kind === 'local') {
      writeLocalAtomic(filePath, contents, mode);
      return;
    }
    const parent = path.posix.dirname(filePath);
    const tempPath = path.posix.join(
      parent,
      `.wd-${path.posix.basename(filePath)}-${randomUUID()}.tmp`,
    );
    const script = [
      'umask 077',
      'tmp="$2"',
      'if cat > "$tmp" && chmod "$3" "$tmp" && mv -f -- "$tmp" "$1"; then exit 0; else rm -f -- "$tmp"; exit 1; fi',
    ].join('; ');
    const result = await runSshWithInput(
      host,
      ['sh', '-c', script, 'workdeck-write', filePath, tempPath, mode.toString(8)],
      contents,
      { dataDir: this.dataDir, timeoutMs: 15_000 },
    );
    if (result.code !== 0) {
      throw new Error('Could not write a remote artifact registration context file.');
    }
  }

  private async removeOwnedRoot(host: TargetHost, rootDir: string): Promise<void> {
    if (host.kind === 'local') {
      fs.rmSync(rootDir, { recursive: true, force: true });
      return;
    }
    const result = await runTarget(host, ['rm', '-rf', '--', rootDir], {
      dataDir: this.dataDir,
      timeoutMs: 10_000,
    });
    if (result.code !== 0) {
      throw new Error('Could not remove the remote artifact registration directory.');
    }
  }

  private async listRequestFiles(entry: ActiveArtifactContext): Promise<string[]> {
    try {
      if (entry.host.kind === 'local') {
        const files = fs.readdirSync(entry.requestSpool);
        return requestFileNames(files).slice(0, MAX_REQUESTS_PER_POLL);
      }
      const result = await runTarget(
        entry.host,
        [
          'find',
          entry.requestSpool,
          '-maxdepth',
          '1',
          '-type',
          'f',
          '-name',
          '*.json',
          '-print',
        ],
        { dataDir: this.dataDir, timeoutMs: 10_000, maxBufferBytes: 64 * 1024 },
      );
      if (result.code !== 0) return [];
      const files = result.stdout
        .split('\n')
        .filter((name) => name !== '' && path.posix.dirname(name) === entry.requestSpool)
        .map((name) => path.posix.basename(name));
      return requestFileNames(files).slice(0, MAX_REQUESTS_PER_POLL);
    } catch {
      return [];
    }
  }

  private readLocalRequest(
    filePath: string,
  ): { kind: 'ok'; raw: string } | { kind: 'tooLarge' } | { kind: 'skip' } {
    let descriptor: number;
    try {
      descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch {
      return { kind: 'skip' };
    }
    try {
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile()) return { kind: 'skip' };
      if (stat.size > MAX_REQUEST_BYTES) return { kind: 'tooLarge' };
      return { kind: 'ok', raw: fs.readFileSync(descriptor, 'utf8') };
    } catch {
      return { kind: 'skip' };
    } finally {
      try {
        fs.closeSync(descriptor);
      } catch {
        // already closed
      }
    }
  }

  private async readRemoteRequest(
    entry: ActiveArtifactContext,
    filePath: string,
  ): Promise<{ kind: 'ok'; raw: string } | { kind: 'tooLarge' } | { kind: 'skip' }> {
    const script = [
      'if [ -L "$1" ] || [ ! -f "$1" ]; then exit 3; fi',
      'size=$(wc -c < "$1") || exit 4',
      'if [ "$size" -gt "$2" ]; then exit 5; fi',
      'cat -- "$1"',
    ].join('; ');
    try {
      const result = await runTarget(
        entry.host,
        ['sh', '-c', script, 'workdeck-read', filePath, String(MAX_REQUEST_BYTES)],
        {
          dataDir: this.dataDir,
          timeoutMs: 10_000,
          maxBufferBytes: MAX_REQUEST_BYTES + 1024,
        },
      );
      if (result.code === 5) return { kind: 'tooLarge' };
      if (result.code !== 0) return { kind: 'skip' };
      if (Buffer.byteLength(result.stdout, 'utf8') > MAX_REQUEST_BYTES) {
        return { kind: 'tooLarge' };
      }
      return { kind: 'ok', raw: result.stdout };
    } catch {
      return { kind: 'skip' };
    }
  }

  private async readRequest(
    entry: ActiveArtifactContext,
    filePath: string,
  ): Promise<{ kind: 'ok'; raw: string } | { kind: 'tooLarge' } | { kind: 'skip' }> {
    if (entry.host.kind === 'local') return this.readLocalRequest(filePath);
    return this.readRemoteRequest(entry, filePath);
  }

  private async writeResponse(
    entry: ActiveArtifactContext,
    name: string,
    payload: SpoolResponsePayload,
  ): Promise<void> {
    const contents = JSON.stringify(payload);
    if (entry.host.kind === 'local') {
      const filePath = path.join(entry.responseSpool, name);
      writeLocalAtomic(filePath, contents, 0o600);
      return;
    }
    const parent = entry.responseSpool;
    const tempPath = path.posix.join(parent, `.wd-resp-${randomUUID()}.tmp`);
    const filePath = path.posix.join(parent, name);
    const script = [
      'umask 077',
      'tmp="$2"',
      'if cat > "$tmp" && chmod 600 "$tmp" && mv -f -- "$tmp" "$1"; then exit 0; else rm -f -- "$tmp"; exit 1; fi',
    ].join('; ');
    const result = await runSshWithInput(
      entry.host,
      ['sh', '-c', script, 'workdeck-response', filePath, tempPath],
      contents,
      { dataDir: this.dataDir, timeoutMs: 15_000 },
    );
    if (result.code !== 0) {
      throw new Error('Could not write a remote artifact registration response.');
    }
  }

  private async removeRequest(entry: ActiveArtifactContext, filePath: string): Promise<void> {
    if (entry.host.kind === 'local') {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // already removed
      }
      return;
    }
    try {
      await runTarget(entry.host, ['rm', '--', filePath], {
        dataDir: this.dataDir,
        timeoutMs: 10_000,
      });
    } catch {
      // Retried on the next poll; the durable response is already written.
    }
  }

  private errorPayload(status: number, code: string, message: string): SpoolResponsePayload {
    return { status, error: { code, message } };
  }

  private async processRequest(
    entry: ActiveArtifactContext,
    raw: string,
  ): Promise<SpoolResponsePayload> {
    if (this.registration === null || this.registry === null) {
      return this.errorPayload(503, 'SERVICE_UNAVAILABLE', 'Artifact registration is unavailable.');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return this.errorPayload(400, 'VALIDATION_ERROR', 'Registration request must be valid JSON.');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return this.errorPayload(400, 'VALIDATION_ERROR', 'Invalid artifact registration request.');
    }
    const record = parsed as { token?: unknown; body?: unknown };
    if (typeof record.token !== 'string' || record.token === '') {
      return this.errorPayload(
        401,
        'AUTH_REQUIRED',
        'A valid terminal registration authorization is required.',
      );
    }
    const validated: ArtifactRegistrationContext | null = this.registration.validateToken(
      record.token,
    );
    if (validated === null) {
      return this.errorPayload(
        401,
        'AUTH_REQUIRED',
        'A valid terminal registration authorization is required.',
      );
    }
    if (
      record.token !== entry.token ||
      validated.terminalId !== entry.terminalId ||
      validated.projectId !== entry.projectId ||
      validated.hostId !== entry.hostId
    ) {
      return this.errorPayload(
        403,
        'FORBIDDEN',
        'The registration authorization does not match this terminal context.',
      );
    }
    const bodyParsed = ArtifactRegisterBodySchema.safeParse(record.body);
    if (!bodyParsed.success) {
      return this.errorPayload(400, 'VALIDATION_ERROR', 'Invalid artifact registration request body.');
    }
    if (!this.belongsToActive(entry)) return { status: 204 };
    try {
      const body: ArtifactRegisterBody = bodyParsed.data;
      const response: ArtifactRegisterResponse = await this.registry.registerArtifacts(
        validated,
        body,
      );
      return { status: 200, body: response };
    } catch (error) {
      const mapped = normalizeError(error);
      return this.errorPayload(mapped.status, mapped.code, mapped.message);
    }
  }

  private async pollEntry(entry: ActiveArtifactContext): Promise<void> {
    if (!this.belongsToActive(entry)) return;
    if (this.registration === null || this.registry === null) return;
    const names = await this.listRequestFiles(entry);
    for (const name of names) {
      if (!this.belongsToActive(entry)) return;
      const filePath = hostPath(entry.host, entry.requestSpool, name);
      try {
        const read = await this.readRequest(entry, filePath);
        if (read.kind === 'skip') continue;
        if (!this.belongsToActive(entry)) return;
        let payload: SpoolResponsePayload;
        if (read.kind === 'tooLarge') {
          payload = this.errorPayload(413, 'VALIDATION_ERROR', 'Registration request is too large.');
        } else {
          payload = await this.processRequest(entry, read.raw);
        }
        if (!this.belongsToActive(entry)) return;
        if (payload.status === 204) continue;
        await this.writeResponse(entry, name, payload);
        await this.removeRequest(entry, filePath);
      } catch {
        // Invalid/stale/oversized/transiently inaccessible requests are
        // retained for diagnosis/retry and never escape the poller.
      }
    }
  }
}
