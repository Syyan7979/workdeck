import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeActivityEvent } from '@workdeck/shared';
import type { RuntimeActivityService } from '../plugins/activity.js';
import { RuntimeActivityBridge } from './runtime-activity.js';

describe('runtime activity bridge', () => {
  const bridges: RuntimeActivityBridge[] = [];
  const temporaryDirs: string[] = [];
  afterEach(async () => {
    for (const bridge of bridges.splice(0)) await bridge.dispose();
    for (const directory of temporaryDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });

  it('prepares an isolated Claude invocation and acknowledges an accepted local spool event', async () => {
    const dataDir = fs.mkdtempSync('/tmp/opencode/runtime-activity-local-');
    temporaryDirs.push(dataDir);
    const ingested: RuntimeActivityEvent[] = [];
    const service: RuntimeActivityService = {
      registerInstance: vi.fn(),
      revokeInstance: vi.fn(),
      ingest: vi.fn(async ({ event }) => { ingested.push(event); return true; }),
    };
    const bridge = new RuntimeActivityBridge(dataDir);
    bridges.push(bridge);
    bridge.setService(service);
    const terminal = { id: 'terminal-1', cwd: dataDir, runtime: 'claude' as const };
    const host = { kind: 'local' as const, hostname: null, port: null, username: null };
    const launch = await bridge.prepare(host, 'project-1', terminal, '/bin/bash', '/private/bin/workdeck');
    expect(launch?.command).toContain('claude --settings');
    expect(launch?.command).toContain('--plugin-dir');
    expect(launch?.command).toContain('--append-system-prompt-file');
    expect(launch?.command).toContain(launch?.generation);
    expect(fs.statSync(launch!.spool).mode & 0o777).toBe(0o700);
    const generationRoot = path.dirname(launch!.spool);
    const claudeSkill = path.join(generationRoot, 'plugin', 'skills', 'workdeck-artifact', 'SKILL.md');
    const claudeInstructions = path.join(generationRoot, 'artifact-instructions.md');
    expect(fs.readFileSync(claudeSkill, 'utf8')).toContain('intentional final deliverable files or ZIPs');
    expect(fs.readFileSync(claudeSkill, 'utf8')).toContain('/private/bin/workdeck artifact add <path...>');
    expect(fs.readFileSync(claudeSkill, 'utf8')).not.toContain('`workdeck artifact add <path...>');
    expect(fs.readFileSync(claudeInstructions, 'utf8')).toContain('invoke the Workdeck artifact skill');
    expect(fs.readFileSync(claudeInstructions, 'utf8')).toContain('/private/bin/workdeck artifact add <path...>');
    expect(fs.readFileSync(claudeInstructions, 'utf8')).not.toContain('`workdeck artifact add <path...>');
    expect(fs.existsSync(path.join(dataDir, '.claude'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'CLAUDE.md'))).toBe(false);
    bridge.started(host, 'project-1', terminal, launch!);
    expect(service.registerInstance).toHaveBeenCalledWith({
      projectId: 'project-1', terminalId: 'terminal-1', runtime: 'claude', generation: launch?.generation,
    });

    const event: RuntimeActivityEvent = {
      schemaVersion: 1,
      eventId: '8a2a44b8-a678-4a30-b531-fb84174ab619',
      eventType: 'turn_completed',
      occurredAt: new Date().toISOString(),
      runtimeSessionId: 'claude-session',
      sourceEvent: 'Stop',
      title: 'Turn completed',
    };
    const eventFile = path.join(launch!.spool, `${event.eventId}.json`);
    fs.writeFileSync(eventFile, JSON.stringify(event), { mode: 0o600 });
    await bridge.pollOnce(); // polling continues without a browser/PTY connection
    expect(ingested).toEqual([event]);
    expect(fs.existsSync(eventFile)).toBe(false);
    await bridge.dispose();
    expect(fs.existsSync(generationRoot)).toBe(false);
    expect(service.revokeInstance).toHaveBeenCalledWith({
      terminalId: terminal.id, generation: launch?.generation,
    });
  });

  it('writes private OpenCode plugin configuration and retains malformed/child-scoped spool files', async () => {
    const dataDir = fs.mkdtempSync('/tmp/opencode/runtime-activity-invalid-');
    temporaryDirs.push(dataDir);
    const service: RuntimeActivityService = {
      registerInstance: vi.fn(),
      revokeInstance: vi.fn(),
      ingest: vi.fn(async () => true),
    };
    const bridge = new RuntimeActivityBridge(dataDir);
    bridges.push(bridge);
    bridge.setService(service);
    const terminal = { id: 'terminal-2', cwd: dataDir, runtime: 'opencode' as const };
    const host = { kind: 'local' as const, hostname: null, port: null, username: null };
    const launch = await bridge.prepare(host, 'project-1', terminal, '/bin/bash', '/private/bin/workdeck');
    expect(launch?.command).toContain('unset OPENCODE_CONFIG_DIR;');
    expect(launch?.command).toContain('OPENCODE_CONFIG=');
    expect(launch?.command).not.toContain('OPENCODE_CONFIG_DIR=');
    expect(launch?.command).toContain('opencode --standalone');
    const config = JSON.parse(fs.readFileSync(path.join(path.dirname(launch!.spool), 'config', 'opencode.json'), 'utf8')) as {
      plugins: string[];
      instructions: string[];
      skills: string[];
    };
    const generationRoot = path.dirname(launch!.spool);
    const expectedSkillDirectory = path.join(generationRoot, 'config', 'skills');
    const expectedInstructionsPath = path.join(generationRoot, 'artifact-instructions.md');
    const expectedPluginDirectory = path.join(generationRoot, 'config', 'plugins', 'workdeck-activity');
    expect(config.plugins).toEqual([expectedPluginDirectory]);
    const pluginSource = fs.readFileSync(path.join(expectedPluginDirectory, 'server.js'), 'utf8');
    expect(pluginSource).toContain("id: 'workdeck-activity'");
    expect(pluginSource).toContain('setup(ctx)');
    expect(pluginSource).toContain('ctx.event.subscribe');
    expect(config.instructions).toEqual([expectedInstructionsPath]);
    expect(path.isAbsolute(config.instructions[0]!)).toBe(true);
    expect(config.skills).toEqual([expectedSkillDirectory]);
    expect(path.isAbsolute(config.skills[0]!)).toBe(true);
    const skillPath = path.join(generationRoot, 'config', 'skills', 'workdeck-artifact', 'SKILL.md');
    expect(fs.existsSync(path.join(config.skills[0]!, 'workdeck-artifact', 'SKILL.md'))).toBe(true);
    expect(fs.readFileSync(skillPath, 'utf8')).toContain('intentional final deliverable files or ZIPs');
    expect(fs.readFileSync(skillPath, 'utf8')).toContain('/private/bin/workdeck artifact add <path...>');
    expect(fs.existsSync(config.instructions[0]!)).toBe(true);
    expect(fs.readFileSync(expectedInstructionsPath, 'utf8')).toContain('/private/bin/workdeck artifact add <path...>');
    expect(fs.existsSync(path.join(dataDir, 'opencode.json'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'AGENTS.md'))).toBe(false);
    bridge.started(host, 'project-1', terminal, launch!);
    const malformed = path.join(launch!.spool, '5a2a44b8-a678-4a30-b531-fb84174ab619.json');
    fs.writeFileSync(malformed, '{not-json');
    const nested = path.join(launch!.spool, '6a2a44b8-a678-4a30-b531-fb84174ab619.json');
    fs.writeFileSync(nested, JSON.stringify({
      schemaVersion: 1, eventId: '6a2a44b8-a678-4a30-b531-fb84174ab619',
      eventType: 'turn_completed', occurredAt: new Date().toISOString(),
      runtimeSessionId: 'child-session', parentSessionId: 'parent-session',
      sourceEvent: 'session.execution.succeeded', title: 'Turn completed',
    }));
    await bridge.pollOnce();
    expect(service.ingest).not.toHaveBeenCalled();
    expect(fs.existsSync(malformed)).toBe(true);
    expect(fs.existsSync(nested)).toBe(true);
  });
});
