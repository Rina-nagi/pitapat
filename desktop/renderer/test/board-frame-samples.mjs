import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync, existsSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));
export async function renderBoardFrames(repo, output, label, screenshots = true) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Expected absolute repo/output and before|after');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'board-frames-'));
  mkdirSync(output, { recursive: true });
  for (const platform of ['desktop', 'mobile']) {
    const dir = path.join(scene, platform); mkdirSync(dir);
    const main = path.join(renderer, platform === 'desktop' ? 'src/main.jsx' : 'mobile/main.jsx');
    const css = [...readFileSync(main, 'utf8').matchAll(/import ['"]([^'"]+\.css)['"]/g)].map(match => `import ${JSON.stringify(path.resolve(path.dirname(main), match[1]))};`).join('\n');
    const gallery = path.join(dir, 'gallery.jsx');
    writeFileSync(gallery, `import ${JSON.stringify(path.join(here, 'board-frame-gallery.jsx'))};\n${css}`);
    await build({ entryPoints: { app: main, gallery }, bundle: true, splitting: true, format: 'esm', outdir: dir, logLevel: 'silent', alias: { react: path.dirname(require.resolve('react/package.json', { paths: [renderer] })), 'react-dom': path.dirname(require.resolve('react-dom/package.json', { paths: [renderer] })) }, define: { SAMPLE_IMAGE: JSON.stringify(readFileSync(path.join(renderer, 'public/assets/dashboard-mascot.png')).toString('base64')) }, loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'board-frame-boundaries', setup(builder) {
      builder.onResolve({ filter: /^\.\.\/(src|mobile)\// }, args => args.importer === path.join(here, 'board-frame-gallery.jsx') ? { path: path.resolve(renderer, 'test', args.path) } : null);
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /^white-surfaces-fixture$/ }, () => ({ path: path.join(here, 'white-surfaces-fixture.mjs') }));
      builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/webDeviceSource\.js$/ }, () => ({ path: 'web', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: {
        crew: 'export{default}from"white-surfaces-fixture";',
        devices: `import{createDeviceClient as base}from'white-surfaces-fixture';export{bridge,devices,deviceSource}from'white-surfaces-fixture';export function createDeviceClient(...args){const client=base(...args),api=client.api;client.readGroupNames=async()=>({app:null,home:null});client.api=async(route,options)=>route==='/api/asks'?{asks:[]}:route==='/api/asks/recipients'?{recipients:[]}:route==='/api/threads'||route==='/api/projects'?[]:api(route,options);return client;}`,
        home: 'export{useHomeGroup as default}from"white-surfaces-fixture";', web: 'export{createWebDeviceSource}from"white-surfaces-fixture";',
      }[id], loader: 'js', resolveDir: here }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
    for (const entry of ['app', 'gallery']) {
      writeFileSync(path.join(dir, `${entry}-start.js`), `window.boardInitialStorage={local:localStorage.length,session:sessionStorage.length};import('./${entry}.js');`);
      writeFileSync(path.join(dir, `${entry}.html`), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="default-src 'self';script-src 'self';style-src 'self' 'unsafe-inline';img-src 'self' data: blob:;connect-src 'none';font-src 'self'"><link rel="stylesheet" href="./${entry}.css"><div id="root"></div><script type="module" src="./${entry}-start.js"></script></html>`);
    }
  }
  const home = path.join(scene, 'outer-home'), bin = path.join(scene, 'bin'); mkdirSync(home); mkdirSync(bin);
  writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho FAKE-CLAUDE-BLOCKED >&2\nexit 97\n'); chmodSync(path.join(bin, 'claude'), 0o755);
  const driver = path.join(scene, 'driver.cjs');
  writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'board-frame-driver.cjs'))})(${JSON.stringify({ scene, output, label, screenshots })})`);
  const env = testElectronEnv({ home, claudeConfig: home, bin });
  const result = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 300000, maxBuffer: 4 * 1024 * 1024 });
  console.log(testElectron() + ' ' + JSON.stringify(env)); console.log(result.stdout); if (result.stderr) console.error(result.stderr);
  if (result.error) throw result.error;
  const report = JSON.parse(readFileSync(path.join(output, `${label}-computed.json`), 'utf8'));
  for (const storage of report.storage) {
    if (path.dirname(storage.path) !== path.join(scene, 'user-data/Partitions') || !path.basename(storage.path).startsWith('storage-')) throw Error('Unexpected storage removal path');
    rmSync(storage.path, { recursive: true, force: true }); storage.removed = !existsSync(storage.path);
  }
  writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2));
  if (result.status !== 0 || report.error) throw Error(report.error || `board runner exited ${result.status}`);
  return report;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = await renderBoardFrames(...process.argv.slice(2, 5));
  console.log(JSON.stringify({ samples: report.samples.length, paths: report.paths, errors: report.console.filter(n => n.level === 'error') }));
}
