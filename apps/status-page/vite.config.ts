import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../..');

const apiProxyTarget =
  process.env.VITE_STATUS_PROXY_TARGET ??
  process.env.VITE_API_PROXY_TARGET ??
  `http://127.0.0.1:${process.env.API_PORT ?? '3001'}`;

const statusProxy = {
  '/api': { target: apiProxyTarget, changeOrigin: false },
  '/healthz': { target: apiProxyTarget, changeOrigin: false },
  '/readyz': { target: apiProxyTarget, changeOrigin: false },
};

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.STATUS_PAGE_PORT ?? '3002'),
    allowedHosts: true,
    fs: {
      allow: [REPO_ROOT],
    },
    proxy: statusProxy,
  },
  preview: {
    port: Number(process.env.STATUS_PAGE_PREVIEW_PORT ?? '4174'),
    allowedHosts: true,
    proxy: statusProxy,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (!normalized.includes('/node_modules/')) return undefined;
          if (/\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(react|react-dom|scheduler)\//.test(normalized)) {
            return 'react-vendor';
          }
          if (/\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(motion|framer-motion|motion-dom|motion-utils)\//.test(normalized)) {
            return 'motion';
          }
          if (/\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?lucide-react\//.test(normalized)) {
            return 'lucide';
          }
          return undefined;
        },
      },
    },
  },
});
