import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const require = createRequire(import.meta.url), { build } = require('esbuild');
const renderer = fileURLToPath(new URL('..', import.meta.url));

test('three real mobile conversation entries mount bounded history and keep saved reading positions', { timeout: 180000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mobile-conversation-window-'));
  try {
    for (const name of ['home', 'app-data', 'user-data']) mkdirSync(path.join(dir, name));
    const css = [...readFileSync(path.join(renderer, 'mobile/main.jsx'), 'utf8').matchAll(/import '([^']+\.css)'/g)].map(([, name]) => `import ${JSON.stringify(path.resolve(renderer, 'mobile', name))};`);
    await build({ stdin: { contents: `import './test/mobile-conversation-window-entry.jsx';\n${css.join('\n')}`, loader: 'jsx', resolveDir: renderer }, bundle: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent', loader: { '.ttf': 'file', '.otf': 'file' }, plugins: [{ name: 'assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) })); } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script>');
    copyFileSync(new URL('./mobile-conversation-window-driver.cjs', import.meta.url), path.join(dir, 'driver.cjs'));
    const output = process.env.MOBILE_WINDOW_SAMPLES || dir;
    mkdirSync(output, { recursive: true });
    for (const scene of ['private', 'group', 'home']) await t.test(scene + ' window, follow, prepend, and exact restore', () => {
      const run = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir, output, scene], { env: testElectronEnv({ home: path.join(dir, 'home') }), encoding: 'utf8', timeout: 50000, maxBuffer: 4 * 1024 * 1024 });
      assert.equal(run.error, undefined, run.stderr);
      assert.equal(run.status, 0, run.stdout + '\n' + run.stderr);
      const report = JSON.parse(readFileSync(path.join(output, scene + '-report.json'), 'utf8'));
      assert.equal(report.passed, true);
      console.log(run.stdout);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
