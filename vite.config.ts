import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 9245,
    strictPort: true,
    cors: true,
    hmr: {
      host: '127.0.0.1',
    },
  },
  build: {
    outDir: 'internal/gui/assets',
    emptyOutDir: true,
  },
});


