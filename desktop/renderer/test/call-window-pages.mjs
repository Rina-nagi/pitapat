import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { viteFileUrlCopiedTo } from './vite-file-url.mjs';

const require = createRequire(import.meta.url), { build } = require('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));
const page = '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script>';

async function bundle(dir, name, entry) {
  const out = path.join(dir, name);
  mkdirSync(out, { recursive: true });
  await build({ entryPoints: [path.join(renderer, entry)], bundle: true, format: 'esm', outdir: out, entryNames: 'app', logLevel: 'silent', loader: { '.md': 'text', '.ttf': 'file', '.otf': 'file', '.webp': 'file' },
    plugins: [{ name: 'assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) })); } }, viteFileUrlCopiedTo(out)] });
  writeFileSync(path.join(out, 'index.html'), page);
}

function folders(dir) {
  for (const name of ['home', 'user-data', 'sockets']) mkdirSync(path.join(dir, name));
  writeFileSync(path.join(dir, 'blank.html'), '<!doctype html><meta charset="utf-8">');
}

export async function buildCallPages(dir) {
  folders(dir);
  await bundle(dir, 'main', 'test/call-window-main-entry.jsx');
  await bundle(dir, 'call', 'test/call-window-call-entry.jsx');
  await bundle(dir, 'capsule', 'test/call-capsule-entry.jsx');
}

export async function buildCallVoicePages(dir) {
  folders(dir);
  await bundle(dir, 'main', 'test/call-window-voice-main-entry.jsx');
  await bundle(dir, 'call', 'test/call-window-call-entry.jsx');
}

export async function buildCallLinePages(dir, { standInMicrophone }) {
  folders(dir);
  await bundle(dir, 'main', 'test/call-window-main-entry.jsx');
  await bundle(dir, 'call', standInMicrophone ? 'test/call-line-stand-in-entry.js' : 'src/call/callMain.jsx');
}
