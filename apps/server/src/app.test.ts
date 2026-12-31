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

describe('web app history fallback', () => {
  it('serves the built app shell for a direct project deep link', async () => {
    const dir = fs.mkdtempSync(path.join(TEMP_ROOT, 'workdeck-web-'));
    const webDist = path.join(dir, 'dist');
    fs.mkdirSync(webDist);
    fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><title>Workdeck</title>');
    const app = await createApp({
      logger: false,
      dbPath: path.join(dir, 'workdeck.sqlite'),
      sessionSecret: 'web-fallback-secret',
      webDist,
    });
    try {
      const response = await app.inject({ method: 'GET', url: '/projects/project-123' });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('<title>Workdeck</title>');
    } finally {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not serve the app shell for unknown API routes or missing assets', async () => {
    const dir = fs.mkdtempSync(path.join(TEMP_ROOT, 'workdeck-web-'));
    const webDist = path.join(dir, 'dist');
    fs.mkdirSync(webDist);
    fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><title>Workdeck</title>');
    const app = await createApp({
      logger: false,
      dbPath: path.join(dir, 'workdeck.sqlite'),
      sessionSecret: 'web-fallback-secret',
      webDist,
    });
    try {
      const apiResponse = await app.inject({ method: 'GET', url: '/api/v1/unknown' });
      const assetResponse = await app.inject({ method: 'GET', url: '/assets/missing.js' });
      const extensionlessAssetResponse = await app.inject({ method: 'GET', url: '/assets/missing' });
      expect(apiResponse.statusCode).toBe(404);
      expect(apiResponse.body).not.toContain('<title>Workdeck</title>');
      expect(assetResponse.statusCode).toBe(404);
      expect(assetResponse.body).not.toContain('<title>Workdeck</title>');
      expect(extensionlessAssetResponse.statusCode).toBe(404);
      expect(extensionlessAssetResponse.body).not.toContain('<title>Workdeck</title>');
    } finally {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
