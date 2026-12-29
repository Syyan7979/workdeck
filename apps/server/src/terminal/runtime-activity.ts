import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RuntimeActivityEventSchema, type RuntimeActivityEvent } from '@workdeck/shared';
import { AppError } from './errors.js';
import type { RuntimeActivityService } from '../plugins/activity.js';
import { runTarget, shSingleQuote, type TargetHost } from '../target/runner.js';
import type { TmuxTerminalRef } from './manager.js';

const MAX_EVENTS_PER_POLL = 100;
const MAX_EVENT_BYTES = 16 * 1024;
const POLL_MS = 1_000;
const EVENT_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/;

interface ActiveRuntime {
  projectId: string;
  terminalId: string;
  runtime: 'claude' | 'opencode';
  generation: string;
  spool: string;
  host: TargetHost;
}

export interface RuntimeLaunch {
  generation: string;
  command: string;
  spool: string;
}

const EXIT_CONTROL_FILE = 'runtime-exit';

function integrationFile(runtime: 'claude' | 'opencode', file: string): string {
  return path.resolve(import.meta.dirname, '../../../../integrations', runtime === 'claude' ? 'claude-code' : 'opencode', file);
}

function validEvent(value: unknown): RuntimeActivityEvent | null {
  const parsed = RuntimeActivityEventSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export class RuntimeActivityBridge {
  private readonly active = new Map<string, ActiveRuntime>();
  private service: RuntimeActivityService | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly dataDir: string) {}

  setService(service: RuntimeActivityService): void {
    this.service = service;
    this.timer ??= setInterval(() => void this.pollOnce(), POLL_MS);
    this.timer.unref();
  }

  async pollOnce(): Promise<void> {
    await Promise.all([...this.active.values()].map((entry) => this.poll(entry)));
  }

  async dispose(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const activeRuntimes = [...this.active.values()];
    this.active.clear();
    await Promise.all(activeRuntimes.map(async (active) => {
      this.service?.revokeInstance({ terminalId: active.terminalId, generation: active.generation });
      await this.removeGeneration(active.host, active.spool);
    }));
  }

  async prepare(
    host: TargetHost,
    projectId: string,
    terminal: TmuxTerminalRef,
    fallbackShell: string,
    artifactCliPath?: string,
  ): Promise<RuntimeLaunch | null> {
    if (terminal.runtime !== 'claude' && terminal.runtime !== 'opencode') return null;
    if (!this.service) throw new Error('Runtime activity service is not initialized.');
    if (host.kind === 'ssh' && terminal.runtime === 'claude') {
      const node = await runTarget(host, ['node', '--version'], { dataDir: this.dataDir, timeoutMs: 10_000 });
      if (node.code !== 0) {
        throw new AppError('RUNTIME_NOT_FOUND', 'Claude Code activity hooks require Node.js on the SSH target.');
      }
    }
    const generation = randomUUID();
    const terminalRoot = host.kind === 'local'
      ? path.resolve(this.dataDir, 'runtime-activity', projectId, terminal.id, generation)
      : await this.remoteRoot(host, projectId, terminal.id, generation);
    const spool = path.join(terminalRoot, 'spool');
    const runtimeCommand = await this.writeAdapter(host, terminal.runtime, terminalRoot, spool, artifactCliPath);
    const wrapperPath = path.join(terminalRoot, 'runtime-wrapper.sh');
    const wrapper = [
      '#!/bin/sh',
      'fallback_shell=$1',
      'shift',
      '"$@"',
      'runtime_status=$?',
      `exit_file=${shSingleQuote(path.join(spool, EXIT_CONTROL_FILE))}`,
      'temporary="$exit_file.$$"',
      `if printf '%s\\n' ${shSingleQuote(terminal.id)} ${shSingleQuote(generation)} "$runtime_status" > "$temporary"; then`,
      '  mv "$temporary" "$exit_file"',
      'fi',
      'exec "$fallback_shell"',
      '',
    ].join('\n');
    await this.writeFiles(host, terminalRoot, spool, new Map([[wrapperPath, wrapper]]));
    const environment = terminal.runtime === 'claude'
      ? `WORKDECK_EVENT_SPOOL=${shSingleQuote(spool)}`
      : [
        'unset OPENCODE_CONFIG_DIR;',
        `WORKDECK_EVENT_SPOOL=${shSingleQuote(spool)} OPENCODE_CONFIG=${shSingleQuote(path.join(terminalRoot, 'config', 'opencode.json'))}`,
      ].join(' ');
    const command = `${environment} /bin/sh ${shSingleQuote(wrapperPath)} ${shSingleQuote(fallbackShell)} ${runtimeCommand}`;
    return { generation, spool, command };
  }

  started(
    host: TargetHost,
    projectId: string,
    terminal: TmuxTerminalRef,
    launch: RuntimeLaunch,
  ): void {
    if (!this.service || (terminal.runtime !== 'claude' && terminal.runtime !== 'opencode')) return;
    const entry: ActiveRuntime = {
      projectId, terminalId: terminal.id, runtime: terminal.runtime,
      generation: launch.generation, spool: launch.spool, host,
    };
    this.active.set(terminal.id, entry);
    this.service.registerInstance({
      projectId, terminalId: terminal.id, runtime: terminal.runtime, generation: launch.generation,
    });
  }

  async revoke(terminalId: string, generation?: string): Promise<void> {
    const active = this.active.get(terminalId);
    if (!active || (generation !== undefined && active.generation !== generation)) return;
    this.active.delete(terminalId);
    this.service?.revokeInstance({ terminalId, generation: active.generation });
    await this.removeGeneration(active.host, active.spool);
  }

  async discard(host: TargetHost, spool: string): Promise<void> {
    await this.removeGeneration(host, spool);
  }

  private async removeGeneration(host: TargetHost, spool: string): Promise<void> {
    if (host.kind === 'local') {
      fs.rmSync(path.dirname(spool), { recursive: true, force: true });
    } else {
      const result = await runTarget(host, ['rm', '-rf', '--', path.dirname(spool)], {
        dataDir: this.dataDir, timeoutMs: 10_000,
      });
      if (result.code !== 0) throw new Error('Could not remove the remote runtime activity generation directory.');
    }
  }

  private async remoteRoot(host: TargetHost, projectId: string, terminalId: string, generation: string): Promise<string> {
    const home = await runTarget(host, ['printenv', 'HOME'], { dataDir: this.dataDir, timeoutMs: 10_000 });
    const root = home.stdout.trim();
    if (home.code !== 0 || !root.startsWith('/') || /[\0\r\n]/.test(root)) {
      throw new Error('Could not resolve a safe remote HOME for runtime activity.');
    }
    return path.posix.join(root, '.workdeck', 'runtime-activity', projectId, terminalId, generation);
  }

  private async writeAdapter(
    host: TargetHost,
    runtime: 'claude' | 'opencode',
    root: string,
    spool: string,
    artifactCliPath?: string,
  ): Promise<string> {
    const node = host.kind === 'local' ? process.execPath : 'node';
    if (runtime === 'claude') {
      const hook = integrationFile(runtime, 'hook.cjs');
      const hookPath = path.join(root, 'hook.cjs');
      const command = `${shSingleQuote(node)} ${shSingleQuote(hookPath)}`;
      const settingsPath = path.join(root, 'settings.json');
      const instructionsPath = path.join(root, 'artifact-instructions.md');
      const pluginRoot = path.join(root, 'plugin');
      const settings = {
        hooks: Object.fromEntries(['Stop', 'StopFailure', 'Notification'].map((event) => [
          event,
          [{ hooks: [{ type: 'command', command: `WORKDECK_EVENT_SPOOL=${shSingleQuote(spool)} ${command}` }] }],
        ])),
      };
      await this.writeFiles(host, root, spool, new Map([
        [hookPath, fs.readFileSync(hook, 'utf8')],
        [settingsPath, JSON.stringify(settings)],
        [instructionsPath, fs.readFileSync(integrationFile(runtime, 'artifact-instructions.md'), 'utf8')
          .replaceAll('{{WORKDECK_ARTIFACT_CLI}}', artifactCliPath ?? 'workdeck')],
        [path.join(pluginRoot, '.claude-plugin', 'plugin.json'), JSON.stringify({
          name: 'workdeck-artifacts',
          description: 'Register intentional final deliverables with Workdeck.',
        })],
        [path.join(pluginRoot, 'skills', 'workdeck-artifact', 'SKILL.md'),
          fs.readFileSync(integrationFile(runtime, 'artifact-skill/SKILL.md'), 'utf8')
            .replaceAll('{{WORKDECK_ARTIFACT_CLI}}', artifactCliPath ?? 'workdeck')],
      ]));
      return `claude --settings ${shSingleQuote(settingsPath)} --plugin-dir ${shSingleQuote(pluginRoot)} --append-system-prompt-file ${shSingleQuote(instructionsPath)}`;
    }
    const plugin = integrationFile(runtime, 'plugin.js');
    const configDir = path.join(root, 'config');
    const configPath = path.join(configDir, 'opencode.json');
    const pluginDirectory = path.join(configDir, 'plugins', 'workdeck-activity');
    const pluginPath = path.join(pluginDirectory, 'server.js');
    const skillsPath = path.join(configDir, 'skills', 'workdeck-artifact', 'SKILL.md');
    const instructionsPath = path.join(root, 'artifact-instructions.md');
    await this.writeFiles(host, root, spool, new Map([
      [pluginPath, fs.readFileSync(plugin, 'utf8')],
      [skillsPath, fs.readFileSync(integrationFile(runtime, 'artifact-skill/SKILL.md'), 'utf8')
        .replaceAll('{{WORKDECK_ARTIFACT_CLI}}', artifactCliPath ?? 'workdeck')],
      [instructionsPath, fs.readFileSync(integrationFile(runtime, 'artifact-instructions.md'), 'utf8')
        .replaceAll('{{WORKDECK_ARTIFACT_CLI}}', artifactCliPath ?? 'workdeck')],
      [configPath, JSON.stringify({
        $schema: 'https://opencode.ai/config.json',
        plugins: [pluginDirectory],
        instructions: [instructionsPath],
        skills: [path.join(configDir, 'skills')],
      })],
    ]));
    return 'opencode --standalone';
  }

  private async writeFiles(host: TargetHost, root: string, spool: string, files: Map<string, string>): Promise<void> {
    if (host.kind === 'local') {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      fs.chmodSync(root, 0o700);
      fs.mkdirSync(spool, { recursive: true, mode: 0o700 });
      fs.chmodSync(spool, 0o700);
      for (const [file, contents] of files) {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, contents, { mode: 0o600 });
      }
      return;
    }
    const mkdir = await runTarget(host, [
      'sh', '-c', 'umask 077; mkdir -p -- "$1" "$2"; chmod 700 "$1" "$2"',
      'workdeck', root, spool,
    ], {
      dataDir: this.dataDir, timeoutMs: 10_000,
    });
    if (mkdir.code !== 0) throw new Error('Could not create remote runtime activity spool.');
    for (const [file, contents] of files) {
      const parent = path.posix.dirname(file);
      const encoded = Buffer.from(contents).toString('base64');
      const result = await runTarget(host, ['sh', '-c',
        'umask 077; mkdir -p -- "$1"; printf %s "$2" | base64 -d > "$1/$3"; chmod 600 "$1/$3"',
        'workdeck-runtime', parent, encoded, path.posix.basename(file)],
      { dataDir: this.dataDir, timeoutMs: 10_000 });
      if (result.code !== 0) throw new Error('Could not write remote runtime adapter configuration.');
    }
  }

  private async poll(entry: ActiveRuntime): Promise<void> {
    if (!this.service || this.active.get(entry.terminalId)?.generation !== entry.generation) return;
    let files: string[];
    try {
      if (entry.host.kind === 'local') {
        files = fs.readdirSync(entry.spool).filter((name) => EVENT_FILE.test(name)).slice(0, MAX_EVENTS_PER_POLL);
      } else {
        const result = await runTarget(entry.host, [
          'find', entry.spool, '-type', 'f', '-name', '*.json', '-print',
        ], { dataDir: this.dataDir, timeoutMs: 10_000, maxBufferBytes: 64 * 1024 });
        if (result.code !== 0) return;
        files = result.stdout.split('\n').filter((name) => path.posix.dirname(name) === entry.spool)
          .map((name) => path.posix.basename(name))
          .filter((name) => EVENT_FILE.test(name)).slice(0, MAX_EVENTS_PER_POLL);
      }
    } catch {
      return;
    }
    for (const name of files) {
      if (this.active.get(entry.terminalId)?.generation !== entry.generation) return;
      const file = path.join(entry.spool, name);
      try {
        let raw: string;
        if (entry.host.kind === 'local') {
          const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
          try {
            const stat = fs.fstatSync(descriptor);
            if (!stat.isFile() || stat.size > MAX_EVENT_BYTES) continue;
            raw = fs.readFileSync(descriptor, 'utf8');
          } finally {
            fs.closeSync(descriptor);
          }
        } else {
          const result = await runTarget(entry.host, ['cat', '--', file], {
            dataDir: this.dataDir, timeoutMs: 10_000, maxBufferBytes: MAX_EVENT_BYTES,
          });
          if (result.code !== 0 || Buffer.byteLength(result.stdout) > MAX_EVENT_BYTES) continue;
          raw = result.stdout;
        }
        const event = validEvent(JSON.parse(raw));
        if (!event || `${event.eventId}.json` !== name || event.parentSessionId != null) continue;
        // A valid envelope for the active generation that returns false is
        // already present under the service's generation:eventId dedupe key.
        await this.service.ingest({ terminalId: entry.terminalId, generation: entry.generation, event });
        if (this.active.get(entry.terminalId)?.generation !== entry.generation) continue;
        if (entry.host.kind === 'local') fs.unlinkSync(file);
        else await runTarget(entry.host, ['rm', '--', file], { dataDir: this.dataDir, timeoutMs: 10_000 });
      } catch {
        // Invalid, stale, oversized, or temporarily inaccessible events are
        // retained for diagnosis/retry and never enter the activity service.
      }
    }
    if (files.length < MAX_EVENTS_PER_POLL && this.active.get(entry.terminalId)?.generation === entry.generation) {
      const exited = await this.runtimeExited(entry);
      if (exited) await this.revoke(entry.terminalId, entry.generation);
    }
  }

  private async runtimeExited(entry: ActiveRuntime): Promise<boolean> {
    const controlFile = path.join(entry.spool, EXIT_CONTROL_FILE);
    try {
      let raw: string;
      if (entry.host.kind === 'local') {
        const descriptor = fs.openSync(controlFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const stat = fs.fstatSync(descriptor);
          if (!stat.isFile() || stat.size > 512) return false;
          raw = fs.readFileSync(descriptor, 'utf8');
        } finally {
          fs.closeSync(descriptor);
        }
      } else {
        const result = await runTarget(entry.host, ['cat', '--', controlFile], {
          dataDir: this.dataDir, timeoutMs: 10_000, maxBufferBytes: 512,
        });
        if (result.code !== 0 || Buffer.byteLength(result.stdout) > 512) return false;
        raw = result.stdout;
      }
      const [terminalId, generation, status, trailing, ...rest] = raw.split('\n');
      return terminalId === entry.terminalId && generation === entry.generation &&
        status !== undefined && /^(0|[1-9]\d{0,2})$/.test(status) &&
        Number(status) <= 255 && trailing === '' && rest.length === 0;
    } catch {
      return false;
    }
  }
}
