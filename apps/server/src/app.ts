import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyLoggerOptions } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { WORKDECK_API_VERSION } from '@workdeck/shared';

export interface CreateAppOptions {
  logger?: boolean | FastifyLoggerOptions;
}

// The only real endpoint in G0: an honest health check. All domain routes
// (auth, hosts, projects, terminals, git, activity, artifacts) arrive with
// their gates — see src/plugins/.
export async function createApp(options: CreateAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      options.logger !== undefined ? options.logger : { level: process.env['WORKDECK_LOG_LEVEL'] ?? 'info' },
  });

  await app.register(cookie);

  app.get(`/api/${WORKDECK_API_VERSION}/health`, async () => ({
    status: 'ok',
    service: 'workdeck-server',
  }));

  // Same-origin static serving of the built web app. Only registered when the
  // build output exists; in G0 the Vite dev server (port 5173 proxy) is the
  // primary development path.
  const webDist = path.resolve(import.meta.dirname, '../../web/dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist });
  }

  return app;
}
