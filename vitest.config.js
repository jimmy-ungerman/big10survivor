import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Component tests only. Server and pure-module tests run under `npm test`
// (node:test); this covers the React wiring.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    include: ['client/src/**/*.test.{js,jsx}'],
    setupFiles: ['client/src/test-setup.js'],
    mockReset: true,
    unstubGlobals: true,
  },
});
