import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Component tests run in jsdom; the fake WebSocket servers and fetch stubs
// live only inside the test files. @workdeck/shared resolves to source like
// in the Vite dev server.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@workdeck/shared': path.resolve(import.meta.dirname, '../../packages/shared/src/index.ts'),
    },
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
