import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const CLI_PATH = path.resolve(import.meta.dirname, '../../../../scripts/workdeck.mjs');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  fs.mkdirSync('/tmp/opencode', { recursive: true });
  const directory = fs.mkdtempSync(path.join('/tmp/opencode', prefix));
  tempDirs.push(directory);
  return directory;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(
  args: string[],
  options: { cwd: string; env?: Record<string, string | undefined> },
): Promise<CliResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: options.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code: typeof code === 'number' ? code : 1, stdout, stderr });
    });
  });
}

interface ContextFixture {
  contextPath: string;
  requestSpool: string;
  responseSpool: string;
  token: string;
}

function makeContext(root: string, token = `token-${randomUUID()}`): ContextFixture {
  const requestSpool = path.join(root, 'requests é space');
  const responseSpool = path.join(root, 'responses ✓ space');
  fs.mkdirSync(requestSpool, { recursive: true, mode: 0o700 });
  fs.mkdirSync(responseSpool, { recursive: true, mode: 0o700 });
  const contextPath = path.join(root, 'context.json');
  fs.writeFileSync(
    contextPath,
    JSON.stringify({
      schemaVersion: 1,
      projectId: 'project-1',
      terminalId: 'terminal-1',
      hostId: 'host-1',
      token,
      requestSpool,
      responseSpool,
    }),
    { mode: 0o600 },
  );
  return { contextPath, requestSpool, responseSpool, token };
}

interface CapturedRequest {
  name: string;
  requestPath: string;
  payload: {
    token: string;
    body: { paths: string[]; cwd: string; registrationId: string };
  };
}

async function waitForRequest(requestSpool: string, timeoutMs = 5_000): Promise<CapturedRequest> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (fs.existsSync(requestSpool)) {
      const names = fs
        .readdirSync(requestSpool)
        .filter((name) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/.test(name));
      if (names.length > 0) {
        const name = names.sort()[0]!;
        const requestPath = path.join(requestSpool, name);
        return {
          name,
          requestPath,
          payload: JSON.parse(fs.readFileSync(requestPath, 'utf8')) as CapturedRequest['payload'],
        };
      }
    }
    if (Date.now() >= deadline) throw new Error('timed out waiting for CLI request file');
    await sleep(10);
  }
}

function writeResponse(responseSpool: string, name: string, response: unknown): string {
  const responsePath = path.join(responseSpool, name);
  const tempPath = path.join(responseSpool, `.resp-${randomUUID()}.tmp`);
  fs.writeFileSync(tempPath, JSON.stringify(response), { mode: 0o600 });
  fs.renameSync(tempPath, responsePath);
  return responsePath;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('workdeck artifact CLI', () => {
  it('writes one batch request from the invoking cwd preserving spaces/Unicode and reports real results', async () => {
    const root = makeTempDir('workdeck-cli-é space-');
    const workingDir = path.join(root, 'invoking cwd ✓ space');
    fs.mkdirSync(workingDir);
    const context = makeContext(root);
    const cliPromise = runCli(['artifact', 'add', './HANDOFF é space.md', './image ✓.png'], {
      cwd: workingDir,
      env: { WORKDECK_ARTIFACT_CONTEXT: context.contextPath },
    });
    const request = await waitForRequest(context.requestSpool);
    expect(fs.statSync(request.requestPath).mode & 0o777).toBe(0o600);
    expect(request.payload.token).toBe(context.token);
    expect(request.payload.body.paths).toEqual(['./HANDOFF é space.md', './image ✓.png']);
    expect(request.payload.body.cwd).toBe(fs.realpathSync(workingDir));
    expect(request.payload.body.registrationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(fs.readdirSync(context.requestSpool)).toContain(request.name);

    const responsePath = writeResponse(context.responseSpool, request.name, {
      status: 200,
      body: {
        items: [
          { id: 'item-1', name: 'HANDOFF é space.md', path: '/work/HANDOFF é space.md' },
          { id: 'item-2', name: 'image ✓.png', path: '/work/image ✓.png' },
        ],
        failures: [],
      },
    });
    const result = await cliPromise;
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('registered: HANDOFF é space.md (/work/HANDOFF é space.md)');
    expect(result.stdout).toContain('registered: image ✓.png (/work/image ✓.png)');
    expect(result.stdout).toContain('Registered 2 artifacts; 0 failed.');
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(context.token);
    expect(fs.existsSync(request.requestPath)).toBe(false);
    expect(fs.existsSync(responsePath)).toBe(false);
  });

  it('supports an explicit registrationId for idempotent retries', async () => {
    const root = makeTempDir('workdeck-cli-retry-');
    const context = makeContext(root);
    const response = {
      status: 200,
      body: { items: [{ id: 'same-id', name: 'file.txt', path: '/work/file.txt' }], failures: [] },
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cliPromise = runCli(
        ['artifact', 'add', '--registration-id', 'retry-batch-1', './file.txt'],
        { cwd: root, env: { WORKDECK_ARTIFACT_CONTEXT: context.contextPath } },
      );
      const request = await waitForRequest(context.requestSpool);
      expect(request.name).toBe('retry-batch-1.json');
      expect(request.payload.body.registrationId).toBe('retry-batch-1');
      writeResponse(context.responseSpool, request.name, response);
      const result = await cliPromise;
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('registered: file.txt');
    }
  });

  it('exits nonzero for partial failures and structured errors while cleaning up its spool files', async () => {
    const root = makeTempDir('workdeck-cli-failures-');
    const context = makeContext(root);
    const partialPromise = runCli(['artifact', 'add', './ok.md', './missing.txt'], {
      cwd: root,
      env: { WORKDECK_ARTIFACT_CONTEXT: context.contextPath },
    });
    const partialRequest = await waitForRequest(context.requestSpool);
    const partialResponsePath = writeResponse(context.responseSpool, partialRequest.name, {
      status: 200,
      body: {
        items: [{ id: 'ok-id', name: 'ok.md', path: '/work/ok.md' }],
        failures: [
          {
            path: './missing.txt',
            code: 'INVALID_PATH',
            message: 'Path does not exist on the terminal host.',
          },
        ],
      },
    });
    const partial = await partialPromise;
    expect(partial.code).not.toBe(0);
    expect(partial.stdout).toContain('registered: ok.md');
    expect(partial.stdout).toContain('failed: ./missing.txt: INVALID_PATH');
    expect(partial.stdout).toContain('Registered 1 artifact; 1 failed.');
    expect(`${partial.stdout}\n${partial.stderr}`).not.toContain(context.token);
    expect(fs.existsSync(partialRequest.requestPath)).toBe(false);
    expect(fs.existsSync(partialResponsePath)).toBe(false);

    const errorPromise = runCli(['artifact', 'add', './outside.txt'], {
      cwd: root,
      env: { WORKDECK_ARTIFACT_CONTEXT: context.contextPath },
    });
    const errorRequest = await waitForRequest(context.requestSpool);
    const errorResponsePath = writeResponse(context.responseSpool, errorRequest.name, {
      status: 403,
      error: {
        code: 'ARTIFACT_PATH_DENIED',
        message: 'Path is outside the allowed artifact roots for this terminal.',
      },
    });
    const errorResult = await errorPromise;
    expect(errorResult.code).not.toBe(0);
    expect(errorResult.stderr).toContain('ARTIFACT_PATH_DENIED');
    expect(errorResult.stderr).toContain('outside the allowed artifact roots');
    expect(`${errorResult.stdout}\n${errorResult.stderr}`).not.toContain(context.token);
    expect(fs.existsSync(errorRequest.requestPath)).toBe(false);
    expect(fs.existsSync(errorResponsePath)).toBe(false);
  });

  it('handles help, usage errors, missing context and bounded timeouts without leaking the token', async () => {
    const root = makeTempDir('workdeck-cli-usage-');
    const context = makeContext(root);

    const help = await runCli(['--help'], { cwd: root });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('Usage: workdeck artifact add');
    const subHelp = await runCli(['artifact', 'add', '--help'], { cwd: root });
    expect(subHelp.code).toBe(0);
    expect(subHelp.stdout).toContain('--registration-id');

    const noPaths = await runCli(['artifact', 'add'], { cwd: root });
    expect(noPaths.code).not.toBe(0);
    expect(noPaths.stderr).toContain('at least one path is required');
    const unknown = await runCli(['nope'], { cwd: root });
    expect(unknown.code).not.toBe(0);
    expect(unknown.stderr).toContain('Usage:');
    const badOption = await runCli(['artifact', 'add', '--wat', './x'], { cwd: root });
    expect(badOption.code).not.toBe(0);
    expect(badOption.stderr).toContain('unknown option');

    const missingContext = await runCli(['artifact', 'add', './x'], {
      cwd: root,
      env: { WORKDECK_ARTIFACT_CONTEXT: undefined },
    });
    expect(missingContext.code).not.toBe(0);
    expect(missingContext.stderr).toContain('artifact context file is unavailable');
    expect(`${missingContext.stdout}\n${missingContext.stderr}`).not.toContain(context.token);

    const timeoutResult = await runCli(
      ['artifact', 'add', '--timeout-ms', '150', './x'],
      { cwd: root, env: { WORKDECK_ARTIFACT_CONTEXT: context.contextPath } },
    );
    expect(timeoutResult.code).not.toBe(0);
    expect(timeoutResult.stderr).toContain('Timed out waiting for Workdeck');
    expect(`${timeoutResult.stdout}\n${timeoutResult.stderr}`).not.toContain(context.token);
    expect(fs.readdirSync(context.requestSpool)).toEqual([]);
    expect(fs.readdirSync(context.responseSpool)).toEqual([]);
  }, 15_000);
});
