import dotenv from 'dotenv';
import { createApp } from './app.js';

dotenv.config();

const bind = process.env['WORKDECK_BIND'] ?? '127.0.0.1';
const port = Number(process.env['WORKDECK_PORT'] ?? 8787);

const app = await createApp();

try {
  await app.listen({ host: bind, port });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
