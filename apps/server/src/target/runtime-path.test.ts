import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runtimeLookupScript, runtimePathExport } from './runtime-path.js';

describe('built-in runtime PATH policy', () => {
  const homes: string[] = [];

  afterEach(() => {
    for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
  });

  it('uses target HOME for lookup and launch while preserving the existing PATH', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'workdeck-runtime-path-'));
    homes.push(home);
    const bin = path.join(home, '.opencode', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const marker = path.join(home, 'launch-path');
    const executable = path.join(bin, 'opencode');
    fs.writeFileSync(executable, `#!/bin/sh\nprintf '%s' "$PATH" > ${JSON.stringify(marker)}\n`, { mode: 0o700 });

    const env = { ...process.env, HOME: home, PATH: '/controlled/bin:/usr/bin:/bin' };
    execFileSync('/bin/sh', ['-c', runtimeLookupScript(), 'workdeck', 'opencode'], { env });
    execFileSync('/bin/sh', ['-c', `${runtimePathExport()}opencode`, 'workdeck'], { env });

    expect(fs.readFileSync(marker, 'utf8')).toBe(`${home}/.opencode/bin:${home}/.local/bin:/controlled/bin:/usr/bin:/bin`);
  });
});
