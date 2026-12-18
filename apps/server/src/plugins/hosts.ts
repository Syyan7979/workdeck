/**
 * G1 hosts: `GET /api/v1/hosts` — the persistent local host row only.
 * Connection is reported `connected` because it is the machine running this
 * service (genuinely reachable). Remote SSH hosts arrive in G3.
 */
import type { FastifyPluginAsync } from 'fastify';
import { WORKDECK_API_VERSION } from '@workdeck/shared';
import type { ServerDatabase } from '../db.js';
import { toHostDTO } from '../serialize.js';
import { requireAuth } from './auth.js';

export const hostsPlugin: FastifyPluginAsync<ServerDatabase> = async (fastify, options) => {
  fastify.get(`/api/${WORKDECK_API_VERSION}/hosts`, { preHandler: requireAuth }, async () => [
    toHostDTO(options.localHost, 'connected'),
  ]);
};
