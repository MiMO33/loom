import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const viteEnvPort = (
  globalThis as { process?: { env?: Record<string, string | undefined> } }
).process?.env?.VITE_PORT;
const vitePort = Number(viteEnvPort) || 9245;

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: vitePort,
    strictPort: true,
    cors: true,
    hmr: {
      host: '127.0.0.1',
      port: vitePort,
      clientPort: vitePort,
      protocol: 'ws',
    },
  },
  build: {
    outDir: 'internal/gui/assets',
    emptyOutDir: true,
  },
});


