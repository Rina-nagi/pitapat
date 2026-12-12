import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { viteFileUrl } from './vite-file-url.mjs';

const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));
const [repo, output] = process.argv.slice(2);
if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '')) throw Error('Expected absolute repo and output');
const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'ask-actions-'));
mkdirSync(output, { recursive: true });
for (const platform of ['desktop', 'mobile']) {
  const dir = path.join(scene, platform); mkdirSync(dir);
  const main = path.join(renderer, platform === 'desktop' ? 'src/main.jsx' : 'mobile/main.jsx');
  const css = [...readFileSync(main, 'utf8').matchAll(/import ['"]([^'"]+\.css)['"]/g)].map(match => `import ${JSON.stringify(path.resolve(path.dirname(main), match[1]))};`).join('\n');
  const entry = path.join(dir, 'entry.jsx');
  writeFileSync(entry, `${css}\nimport ${JSON.stringify(path.join(here, 'ask-actions-gallery.jsx'))};`);
  await build({ entryPoints: [entry], bundle: true, format: 'esm', outfile: path.join(dir, 'gallery.js'), logLevel: 'silent',
    alias: { react: path.dirname(require.resolve('react/package.json', { paths: [renderer] })), 'react-dom': path.dirname(require.resolve('react-dom/package.json', { paths: [renderer] })) }, loader: { '.md': 'text' },
    plugins: [viteFileUrl, { name: 'assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true })); } }],
  });
  cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
  writeFileSync(path.join(dir, 'start.js'), 'window.askInitialStorage={local:localStorage.length,session:sessionStorage.length};import("./gallery.js");');
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./gallery.css"><div id="root"></div><script type="module" src="./start.js"></script></html>');
}
const home = path.join(scene, 'outer-home'), bin = path.join(scene, 'bin'); mkdirSync(home); mkdirSync(bin);
writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 97\n', { mode: 0o755 });
const driver = path.join(scene, 'run.cjs');
writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'ask-actions-driver.cjs'))})(${JSON.stringify({ scene, output })});`);
const result = spawnSync(testElectron(), [driver], { env: testElectronEnv({ home, claudeConfig: home, bin }), stdio: 'inherit', timeout: 180000 });
if (result.error) throw result.error;
if (result.status !== 0) throw Error(`ask actions samples exited ${result.status}`);
const report = JSON.parse(readFileSync(path.join(output, 'readback.json'), 'utf8'));
rmSync(scene, { recursive: true, force: true });
report.storageRemoved = true;
writeFileSync(path.join(output, 'readback.json'), JSON.stringify(report, null, 2));
console.log(`ask actions samples: ${report.samples.length}, empty storage, no overflow, agreement and dismiss exercised`);
