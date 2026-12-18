import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';

describe('GET /api/v1/health', () => {
  it('reports service status honestly', async () => {
    const app = await createApp({ logger: false });
    const response = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', service: 'workdeck-server' });
    await app.close();
  });
});
