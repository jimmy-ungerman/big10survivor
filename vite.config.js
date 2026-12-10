import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  // Read .env from the repo root (Vite's own envDir would be client/), so each
  // worktree's PORT / VITE_PORT apply to the dev server and API proxy.
  const env = loadEnv(mode, process.cwd(), '');
  const apiPort = env.PORT || 3002;
  return {
    plugins: [react()],
    root: 'client',
    server: {
      port: Number(env.VITE_PORT) || 5174,
      strictPort: true,
      proxy: { '/api': `http://localhost:${apiPort}` },
    },
    build: { outDir: '../dist' },
  };
});
