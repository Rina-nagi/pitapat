import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { thirdPartyNotices } from './third-party-notices.mjs';

export default defineConfig({
  root: fileURLToPath(new URL('./mobile/', import.meta.url)),
  base: './',
  plugins: [{
    name: 'mobile-unbundled-assets',
    generateBundle() {
      for (const fileName of ['push-worker.js', 'splash.js', 'splash.css']) {
        const source = readFileSync(new URL(`./mobile/${fileName}`, import.meta.url), 'utf8');
        this.emitFile({ type: 'asset', fileName, source });
      }
    },
  }, thirdPartyNotices()],
  publicDir: fileURLToPath(new URL('./public/', import.meta.url)),
  build: { outDir: '../dist-mobile', emptyOutDir: true,
    rollupOptions: { output: { assetFileNames: asset => asset.names.some(name => name.endsWith('.webmanifest')) ? '[name][extname]' : 'assets/[name]-[hash][extname]' } },
  },
});
