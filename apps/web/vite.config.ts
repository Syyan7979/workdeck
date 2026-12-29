import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const serverPort = process.env['WORKDECK_PORT'] ?? '8787';

// G0: dev server on 5173 with same-origin proxying to the Fastify backend.
// G1: @workdeck/shared resolves to its TypeScript source in dev/test; the
// built dist is used by other consumers.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@workdeck/shared': path.resolve(import.meta.dirname, '../../packages/shared/src/index.ts'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: `http://127.0.0.1:${serverPort}`, changeOrigin: true },
      '/terminal-stream': { target: `ws://127.0.0.1:${serverPort}`, ws: true },
    },
  },
});
