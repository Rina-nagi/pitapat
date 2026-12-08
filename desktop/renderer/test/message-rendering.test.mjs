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

test('real desktop message bodies skip unchanged rows and retain current data and callbacks', { timeout: 240000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'message-rendering-'));
  try {
    for (const name of ['home', 'app-data', 'user-data']) mkdirSync(path.join(dir, name));
    const css = [...readFileSync(path.join(renderer, 'src/main.jsx'), 'utf8').matchAll(/import '([^']+\.css)'/g)].map(([, name]) => `import ${JSON.stringify(path.resolve(renderer, 'src', name))};`);
    await build({ stdin: { contents: `import './test/message-rendering-entry.jsx';\n${css.join('\n')}`, loader: 'jsx', resolveDir: renderer }, bundle: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent', loader: { '.ttf': 'file', '.otf': 'file' }, plugins: [{ name: 'real-message-render-counters', setup(builder) {
      builder.onLoad({ filter: /[\\/](?:GroupConversation|Conversation|HomeGroupMessage)\.jsx$/ }, args => {
        let found = 0;
        const contents = readFileSync(args.path, 'utf8').replace(/function (?:ChatMessage|HomeGroupMessage|OrderMessage)(?:Content)?\(\{[^)]*\) \{/g, match => { found++; return match + '\nwindow.renderCounts[message.id] = (window.renderCounts[message.id] || 0) + 1;'; });
        assert.equal(found, 1, args.path + ' must count the real message body exactly once');
        return { contents, loader: 'jsx' };
      });
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(renderer, 'public', args.path) }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
    copyFileSync(path.join(renderer, 'public/assets/dashboard-mascot.png'), path.join(dir, 'photo.png'));
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script>');
    copyFileSync(new URL('./message-rendering-driver.cjs', import.meta.url), path.join(dir, 'driver.cjs'));
    const samples = process.env.MESSAGE_RENDERING_SAMPLES || '';
    if (samples) mkdirSync(samples, { recursive: true });
    for (const scene of ['private', 'group', 'home']) await t.test(scene, () => {
      const run = spawnSync(testElectron(), [path.join(dir, 'driver.cjs'), dir, scene, samples], { env: testElectronEnv({ home: path.join(dir, 'home') }), encoding: 'utf8', timeout: 70000, maxBuffer: 4 * 1024 * 1024 });
      assert.equal(run.error, undefined, run.stderr);
      assert.equal(run.status, 0, run.stdout + '\n' + run.stderr);
      console.log(run.stdout.trim());
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
