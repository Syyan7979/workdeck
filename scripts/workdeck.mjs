#!/usr/bin/env node
/**
 * Workdeck artifact CLI — explicit registration from a Workdeck-launched
 * terminal or runtime. Uses only Node's standard library.
 *
 * The server injects WORKDECK_ARTIFACT_CONTEXT pointing at a private 0600
 * JSON file containing the scoped registration token and the per-session
 * request/response spool paths. The CLI writes one atomic request for the
 * batch, waits (bounded) for the server poller's durable response, removes
 * its own spool files and prints real per-item results/failures. It never
 * prints or logs the token.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 5 * 60_000;
const MAX_CONTEXT_BYTES = 128 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const REGISTRATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const USAGE = `Usage: workdeck artifact add [options] <path...>

Explicitly register files from this Workdeck terminal as project artifacts.
Each path is resolved relative to the terminal's current working directory;
spaces and Unicode are preserved. Multiple paths are registered as one batch.

Options:
  --registration-id <id>   Reuse a registration id for an idempotent retry
  --timeout-ms <ms>        Maximum wait for Workdeck (default ${DEFAULT_TIMEOUT_MS})
  -h, --help               Show this help

Environment:
  WORKDECK_ARTIFACT_CONTEXT  Private context file provided by Workdeck
`;

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

function writeOut(text) {
  process.stdout.write(text);
}

function writeErr(text) {
  process.stderr.write(text);
}

function parseTimeoutMs(value, source) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new CliError(`${source} must be a positive integer number of milliseconds.`, 2);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_TIMEOUT_MS) {
    throw new CliError(`${source} must be between 1 and ${MAX_TIMEOUT_MS} milliseconds.`, 2);
  }
  return parsed;
}

function parseArgs(argv) {
  if (argv.length === 0) {
    throw new CliError('missing command; expected "workdeck artifact add <path...>".', 2);
  }
  if (argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    return { help: true };
  }
  if (argv[0] !== 'artifact') {
    throw new CliError(`unknown command "${argv[0]}"; expected "workdeck artifact add <path...>".`, 2);
  }
  const subcommand = argv[1];
  if (subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    return { help: true };
  }
  if (subcommand === undefined) {
    throw new CliError('missing subcommand; expected "workdeck artifact add <path...>".', 2);
  }
  if (subcommand !== 'add') {
    throw new CliError(`unknown artifact subcommand "${subcommand}"; expected "add".`, 2);
  }

  const rest = argv.slice(2);
  const paths = [];
  let registrationId = null;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let literal = false;

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (literal) {
      paths.push(arg);
      continue;
    }
    if (arg === '--') {
      literal = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      return { help: true };
    }
    if (arg === '--registration-id') {
      const value = rest[index + 1];
      if (value === undefined) {
        throw new CliError('--registration-id requires a value.', 2);
      }
      index += 1;
      if (!REGISTRATION_ID_PATTERN.test(value)) {
        throw new CliError('--registration-id must be 1-128 safe filename characters.', 2);
      }
      registrationId = value;
      continue;
    }
    if (arg.startsWith('--registration-id=')) {
      const value = arg.slice('--registration-id='.length);
      if (!REGISTRATION_ID_PATTERN.test(value)) {
        throw new CliError('--registration-id must be 1-128 safe filename characters.', 2);
      }
      registrationId = value;
      continue;
    }
    if (arg === '--timeout-ms') {
      const value = rest[index + 1];
      if (value === undefined) {
        throw new CliError('--timeout-ms requires a value.', 2);
      }
      index += 1;
      timeoutMs = parseTimeoutMs(value, '--timeout-ms');
      continue;
    }
    if (arg.startsWith('--timeout-ms=')) {
      timeoutMs = parseTimeoutMs(arg.slice('--timeout-ms='.length), '--timeout-ms');
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      throw new CliError(`unknown option "${arg}"; use "--" before paths beginning with "-".`, 2);
    }
    paths.push(arg);
  }

  if (paths.length === 0) {
    throw new CliError('at least one path is required for "workdeck artifact add".', 2);
  }
  return {
    help: false,
    paths,
    registrationId: registrationId ?? randomUUID(),
    timeoutMs,
  };
}

function readContext() {
  const executablePath = process.argv[1];
  const bundledContextPath = typeof executablePath === 'string'
    ? path.resolve(path.dirname(executablePath), '..', 'context.json')
    : '';
  const contextPath = process.env['WORKDECK_ARTIFACT_CONTEXT'] || bundledContextPath;
  if (typeof contextPath !== 'string' || contextPath.trim() === '') {
    throw new CliError(
      'No Workdeck artifact context was found; run this command from its generation-scoped executable inside a managed terminal.',
    );
  }
  let stat;
  try {
    stat = fs.statSync(contextPath);
  } catch {
    throw new CliError('The Workdeck artifact context file is unavailable.');
  }
  if (!stat.isFile()) {
    throw new CliError('The Workdeck artifact context path is not a regular file.');
  }
  if (stat.size > MAX_CONTEXT_BYTES) {
    throw new CliError('The Workdeck artifact context file is too large.');
  }

  let raw;
  try {
    raw = fs.readFileSync(contextPath, 'utf8');
  } catch {
    throw new CliError('The Workdeck artifact context file could not be read.');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError('The Workdeck artifact context file is not valid JSON.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError('The Workdeck artifact context file is invalid.');
  }
  const token = parsed.token;
  const requestSpool = parsed.requestSpool;
  const responseSpool = parsed.responseSpool;
  if (typeof token !== 'string' || token === '') {
    throw new CliError('The Workdeck artifact context is missing its registration authorization.');
  }
  if (
    typeof requestSpool !== 'string' ||
    requestSpool === '' ||
    requestSpool.includes('\0') ||
    !path.isAbsolute(requestSpool)
  ) {
    throw new CliError('The Workdeck artifact context has an invalid request spool path.');
  }
  if (
    typeof responseSpool !== 'string' ||
    responseSpool === '' ||
    responseSpool.includes('\0') ||
    !path.isAbsolute(responseSpool)
  ) {
    throw new CliError('The Workdeck artifact context has an invalid response spool path.');
  }
  for (const field of ['projectId', 'terminalId', 'hostId']) {
    if (parsed[field] !== undefined && (typeof parsed[field] !== 'string' || parsed[field] === '')) {
      throw new CliError('The Workdeck artifact context contains an invalid identity field.');
    }
  }
  return { token, requestSpool, responseSpool };
}

function assertSpoolDirectory(directory, label) {
  let stat;
  try {
    stat = fs.statSync(directory);
  } catch {
    throw new CliError(`The Workdeck artifact ${label} spool is unavailable.`);
  }
  if (!stat.isDirectory()) {
    throw new CliError(`The Workdeck artifact ${label} spool is not a directory.`);
  }
}

function writeAtomic(filePath, contents, mode) {
  const dir = path.dirname(filePath);
  const tempPath = path.join(dir, `.workdeck-${randomUUID()}.tmp`);
  let descriptor;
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
  } catch {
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
    throw new CliError('Could not write the Workdeck registration request.');
  }
}

function readResponseFile(filePath) {
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return null;
    throw new CliError('The Workdeck registration response could not be read.');
  }
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) {
      throw new CliError('The Workdeck registration response is not a regular file.');
    }
    if (stat.size > MAX_RESPONSE_BYTES) {
      throw new CliError('The Workdeck registration response is too large.');
    }
    return fs.readFileSync(descriptor, 'utf8');
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('The Workdeck registration response could not be read.');
  } finally {
    try {
      fs.closeSync(descriptor);
    } catch {
      // already closed
    }
  }
}

function cleanupFile(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // already deleted by the server or never created
  }
}

async function waitForResponse(responsePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let invalidResponse = false;
  for (;;) {
    const raw = readResponseFile(responsePath);
    if (raw !== null) {
      try {
        return JSON.parse(raw);
      } catch {
        invalidResponse = true;
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(25, Math.max(1, remaining)));
  }
  if (invalidResponse) {
    throw new CliError('Workdeck returned an invalid registration response.');
  }
  throw new CliError('Timed out waiting for Workdeck to process the registration request.');
}

function reportResponse(response) {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) {
    throw new CliError('Workdeck returned an invalid registration response.');
  }
  if (response.status !== 200) {
    const error = response.error;
    const code =
      error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code !== ''
        ? error.code
        : 'ERROR';
    const message =
      error !== null && typeof error === 'object' && typeof error.message === 'string' && error.message !== ''
        ? error.message
        : 'Workdeck rejected the registration request.';
    throw new CliError(`${code}: ${message}`);
  }
  const body = response.body;
  if (
    body === null ||
    typeof body !== 'object' ||
    !Array.isArray(body.items) ||
    !Array.isArray(body.failures)
  ) {
    throw new CliError('Workdeck returned an invalid registration response body.');
  }
  const lines = [];
  for (const item of body.items) {
    const name =
      item !== null && typeof item === 'object' && typeof item.name === 'string' ? item.name : 'artifact';
    const itemPath =
      item !== null && typeof item === 'object' && typeof item.path === 'string' ? item.path : '';
    lines.push(`registered: ${name}${itemPath === '' ? '' : ` (${itemPath})`}`);
  }
  for (const failure of body.failures) {
    const failurePath =
      failure !== null && typeof failure === 'object' && typeof failure.path === 'string'
        ? failure.path
        : '';
    const code =
      failure !== null && typeof failure === 'object' && typeof failure.code === 'string'
        ? failure.code
        : 'ERROR';
    const message =
      failure !== null && typeof failure === 'object' && typeof failure.message === 'string'
        ? failure.message
        : 'Registration failed.';
    lines.push(`failed: ${failurePath}: ${code} - ${message}`);
  }
  lines.push(
    `Registered ${body.items.length} artifact${body.items.length === 1 ? '' : 's'}; ${body.failures.length} failed.`,
  );
  writeOut(`${lines.join('\n')}\n`);
  return body.failures.length === 0 && body.items.length > 0 ? 0 : 1;
}

async function runAdd(options) {
  const context = readContext();
  assertSpoolDirectory(context.requestSpool, 'request');
  assertSpoolDirectory(context.responseSpool, 'response');

  const registrationId = options.registrationId;
  const requestPath = path.join(context.requestSpool, `${registrationId}.json`);
  const responsePath = path.join(context.responseSpool, `${registrationId}.json`);
  const cwd = process.cwd();
  const payload = {
    token: context.token,
    body: {
      paths: options.paths,
      cwd,
      registrationId,
    },
  };
  writeAtomic(requestPath, JSON.stringify(payload), 0o600);
  let response;
  try {
    response = await waitForResponse(responsePath, options.timeoutMs);
  } finally {
    cleanupFile(requestPath);
    cleanupFile(responsePath);
  }
  return reportResponse(response);
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof CliError) {
      writeErr(`workdeck: ${error.message}\n`);
      writeErr(USAGE);
      return error.exitCode;
    }
    throw error;
  }
  if (parsed.help) {
    writeOut(USAGE);
    return 0;
  }
  try {
    return await runAdd(parsed);
  } catch (error) {
    if (error instanceof CliError) {
      writeErr(`workdeck: ${error.message}\n`);
      return error.exitCode;
    }
    writeErr('workdeck: the artifact registration request failed.\n');
    return 1;
  }
}

main().then(
  (exitCode) => {
    process.exitCode = exitCode;
  },
  () => {
    writeErr('workdeck: the artifact registration request failed.\n');
    process.exitCode = 1;
  },
);
