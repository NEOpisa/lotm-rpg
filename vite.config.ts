import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Frontend servido pelo próprio Worker (binding ASSETS). Em dev, o Vite
// faz proxy de /api (HTTP + WebSocket) para o `wrangler dev` na porta 8787.
export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  build: { outDir: '../../dist/web', emptyOutDir: true },
  server: {
    port: 5173,
    proxy: { '/api': { target: 'http://127.0.0.1:8787', ws: true, changeOrigin: true } },
  },
});
