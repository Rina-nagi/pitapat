import { build } from 'esbuild';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const renderer = fileURLToPath(new URL('..', import.meta.url));
const gallery = readFileSync(new URL('./mobile-status-gallery.jsx', import.meta.url), 'utf8');
const driver = fileURLToPath(new URL('./mobile-status-driver.cjs', import.meta.url));
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:"><link rel="stylesheet" href="gallery.css"><div id="root"></div><script type="module" src="gallery.js"></script></html>`;

async function bundle(sourceRenderer, platform, outdir) {
  const source = path.join(sourceRenderer, platform === 'mobile' ? 'mobile' : 'src');
  const css = [...readFileSync(path.join(source, 'main.jsx'), 'utf8').matchAll(/import ['"]([^'"]+\.css)['"]/g)].map(([, file]) => `import ${JSON.stringify(path.resolve(source, file))};`);
  await build({ stdin: { contents: [...css, gallery].join('\n'), sourcefile: 'gallery.jsx', loader: 'jsx', resolveDir: path.join(sourceRenderer, 'test') }, entryNames: 'gallery', outdir, bundle: true, format: 'esm', loader: { '.md': 'text' }, plugins: [{ name: 'assets', setup(builder) {
    builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
  } }] });
  cpSync(path.join(sourceRenderer, 'public/assets'), path.join(outdir, 'assets'), { recursive: true });
  writeFileSync(path.join(outdir, 'index.html'), html);
}

async function run({ sourceRenderer, output, after }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mobile-status-'));
  try {
    for (const platform of ['mobile', 'desktop']) await bundle(sourceRenderer, platform, path.join(dir, platform));
    if (output) mkdirSync(output, { recursive: true });
    const home = path.join(dir, 'outer'), bin = path.join(dir, 'bin');
    mkdirSync(home); mkdirSync(bin);
    writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 97\n', { mode: 0o755 });
    const entry = path.join(dir, 'driver.cjs');
    writeFileSync(entry, `const {app}=require('electron');require(${JSON.stringify(driver)})(${JSON.stringify({ dir, output, after })}).then(()=>app.exit(0),error=>{console.error(error);app.exit(1)});`);
    const result = spawnSync(testElectron(), [entry], { env: testElectronEnv({ home, claudeConfig: home, bin }), encoding: 'utf8', timeout: 120000 });
    if (result.error || result.status !== 0) throw Error(`${result.error?.message || ''}\n${result.stdout}\n${result.stderr}`);
    console.log(result.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const [label, output, baseline] = process.argv.slice(2);
if (label === 'before' || label === 'after') {
  if (!path.isAbsolute(output || '') || label === 'before' && !path.isAbsolute(baseline || '')) throw Error('用法：mobile-status-samples.test.mjs before|after 绝对输出路径 [起点工作树]');
  await run({ after: label === 'after', sourceRenderer: label === 'before' ? path.join(baseline, 'desktop/renderer') : renderer, output });
} else test('手机状态和两处桌面翻页用共用正文档，窄屏可读且不遮已读消息', () => run({ after: true, sourceRenderer: renderer }));
