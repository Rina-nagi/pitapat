import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { testElectron, testElectronEnv } from './test-electron.mjs';
import { viteFileUrl } from './vite-file-url.mjs';

const file = name => fileURLToPath(new URL(name, import.meta.url));

export async function runSessionPages({ output, baseline, kinds }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'session-pages-'));
  try {
    if (output) mkdirSync(output, { recursive: true });
    await build({ entryPoints: [file('./session-pages-gallery.jsx')], bundle: true, format: 'esm', outfile: path.join(dir, 'gallery.js'), loader: { '.md': 'text' },
      plugins: [viteFileUrl, { name: 'static-assets', setup(b) { b.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true })); } }],
    });
    cpSync(file('../public/assets'), path.join(dir, 'assets'), { recursive: true });
    writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'self';script-src 'self';style-src 'self' 'unsafe-inline';img-src 'self' data:;connect-src 'none';font-src 'self'"><link rel="stylesheet" href="gallery.css"><div id="root"></div><script type="module" src="gallery.js"></script></html>`);
    const home = path.join(dir, 'home'); mkdirSync(home);
    const driver = path.join(dir, 'driver.cjs');
    writeFileSync(driver, `require(${JSON.stringify(file('./session-pages-driver.cjs'))})(${JSON.stringify({ dir, output, baseline, kinds })})`);
    const result = spawnSync(testElectron(), [driver], { env: testElectronEnv({ home }), encoding: 'utf8', timeout: 75_000 });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /session pages:/);
    console.log(result.stdout.trim());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
