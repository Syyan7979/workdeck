import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';

const TEMP_ROOT = '/tmp/opencode';
fs.mkdirSync(TEMP_ROOT, { recursive: true });

describe('GET /api/v1/health', () => {
  it('reports service status honestly', async () => {
    const dir = fs.mkdtempSync(path.join(TEMP_ROOT, 'workdeck-health-'));
    const app = await createApp({
      logger: false,
      dbPath: path.join(dir, 'workdeck.sqlite'),
      sessionSecret: 'health-check-secret',
    });
    const response = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', service: 'workdeck-server' });
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
