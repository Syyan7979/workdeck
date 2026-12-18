import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// G0: dev server on 5173 with same-origin proxying to the Fastify backend.
// React Router wiring arrives with the real UI in G2.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/terminal-stream': { target: 'ws://127.0.0.1:8787', ws: true },
    },
  },
});
