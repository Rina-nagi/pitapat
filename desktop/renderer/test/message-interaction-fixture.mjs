import { build } from 'esbuild';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { viteFileUrl } from './vite-file-url.mjs';
const renderer = fileURLToPath(new URL('..', import.meta.url));
export async function messageInteractionFixture(scene) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mou366-interaction-'));
  const entry = scene === 'desktop' ? 'src/main.jsx' : 'mobile/main.jsx';
  const css = [...readFileSync(path.join(renderer, entry), 'utf8').matchAll(/import '([^']+\.css)'/g)].map(([, name]) => `import ${JSON.stringify(path.resolve(renderer, path.dirname(entry), name))};`).join('\n');
  await build({ stdin: { contents: `import './test/message-interaction-entry.jsx';\n${css}`, loader: 'jsx', resolveDir: renderer }, bundle: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent', loader: { '.ttf': 'file', '.otf': 'file', '.webp': 'file' }, plugins: [viteFileUrl, { name: 'assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) })); } }] });
  cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
  copyFileSync(path.join(renderer, 'public/assets/dashboard-mascot.png'), path.join(dir, 'photo.png'));
  for (const file of ['message-interaction-driver.cjs', 'touch-input.cjs', 'process-motion-checks.cjs', 'message-notice-checks.cjs']) copyFileSync(path.join(renderer, 'test', file), path.join(dir, file));
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="app"></div><script>window.fixtureInitialStorage={local:localStorage.length,session:sessionStorage.length};</script><script type="module" src="./app.js"></script>');
  return dir;
}
