import dotenv from 'dotenv';
import { createApp } from './app.js';

dotenv.config();

const bind = process.env['WORKDECK_BIND'] ?? '127.0.0.1';
const port = Number(process.env['WORKDECK_PORT'] ?? 8787);
// Deploy/test override for the global per-minute rate limit; the product
// default (30/min) lives in the auth plugin and is unchanged.
const rateLimitEnv = Number(process.env['WORKDECK_RATE_LIMIT_MAX']);
const app = await createApp(
  Number.isFinite(rateLimitEnv) && rateLimitEnv > 0 ? { rateLimitMax: rateLimitEnv } : {},
);

try {
  await app.listen({ host: bind, port });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
