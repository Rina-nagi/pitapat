import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { thirdPartyNotices } from './third-party-notices.mjs';
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  html: { cspNonce: 'mousecrew-dev-style' },
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
  plugins: [thirdPartyNotices()],
  build: { rollupOptions: { input: ['index.html', 'call.html', 'component-library.html'].map(file => fileURLToPath(new URL(file, import.meta.url))) } },
});
