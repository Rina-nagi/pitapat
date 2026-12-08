import { build } from 'esbuild';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const renderer = fileURLToPath(new URL('..', import.meta.url));
const gallery = fileURLToPath(new URL('./board-status-gallery.jsx', import.meta.url));
const driver = fileURLToPath(new URL('./board-status-driver.cjs', import.meta.url));
async function run(label, output) {
  const dir = mkdtempSync(path.join(tmpdir(), 'board-status-'));
  try {
    for (const platform of ['desktop', 'mobile']) {
      const source = path.join(renderer, platform === 'mobile' ? 'mobile' : 'src');
      const css = [...readFileSync(path.join(source, 'main.jsx'), 'utf8').matchAll(/import ['"]([^'"]+\.css)['"]/g)].map(([, file]) => `import ${JSON.stringify(path.resolve(source, file))};`);
      const outdir = path.join(dir, platform);
      await build({ stdin: { contents: [...css, `import ${JSON.stringify(gallery)};`].join('\n'), resolveDir: renderer }, entryNames: 'gallery', outdir, bundle: true, format: 'esm', loader: { '.md': 'text' }, plugins: [{ name: 'assets', setup(builder) {
        builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      } }] });
      cpSync(path.join(renderer, 'public/assets'), path.join(outdir, 'assets'), { recursive: true });
      const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; connect-src \'none\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data: blob:\"><link rel="stylesheet" href="./gallery.css"><div id="root"></div><script type="module" src="./gallery.js"></script></html>';
      writeFileSync(path.join(outdir, 'index.html'), html);
      if (platform === 'desktop') {
        cpSync(path.join(source, 'side-panel.css'), path.join(outdir, 'side-panel.css'));
        writeFileSync(path.join(outdir, 'side-panel.html'), html.replace('<div id="root">', '<link rel="stylesheet" href="./side-panel.css"><div id="root">'));
      }
    }
    if (output) mkdirSync(output, { recursive: true });
    const outer = path.join(dir, 'outer'), bin = path.join(dir, 'bin'); mkdirSync(outer); mkdirSync(bin);
    writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 97\n', { mode: 0o755 });
    const entry = path.join(dir, 'driver.cjs');
    writeFileSync(entry, `const {app}=require('electron');require(${JSON.stringify(driver)})(${JSON.stringify({ dir, output, label })}).then(()=>app.exit(0),error=>{console.error(error);app.exit(1)});`);
    const result = spawnSync(testElectron(), [entry], { env: testElectronEnv({ home: outer, claudeConfig: outer, bin }), encoding: 'utf8', timeout: 90000 });
    if (result.error || result.status !== 0) throw Error(result.error?.message || `${result.stdout}\n${result.stderr}`);
    if (output) console.log(result.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const [label, output] = process.argv.slice(2);
if (['before', 'after'].includes(label) && path.isAbsolute(output || '')) await run(label, output);
else test('看板、检查器、弹窗、浏览区和手机的共用状态用正文字阶，不越框或重叠', () => run('after'));
