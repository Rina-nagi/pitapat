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
export async function renderDeviceFrames(repo, output, label, screenshots = true) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Expected absolute repo/output and before|after');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'device-frames-'));
  mkdirSync(output, { recursive: true });
  for (const platform of ['desktop', 'mobile']) {
    const dir = path.join(scene, platform); mkdirSync(dir);
    const main = path.join(renderer, platform === 'desktop' ? 'src/main.jsx' : 'mobile/main.jsx');
    const css = [...readFileSync(main, 'utf8').matchAll(/import ['"]([^'"]+\.css)['"]/g)].map(match => `import ${JSON.stringify(path.resolve(path.dirname(main), match[1]))};`).join('\n');
    const gallery = path.join(dir, 'gallery.jsx');
    writeFileSync(gallery, `${css}\nimport ${JSON.stringify(path.join(here, 'device-frame-gallery.jsx'))};`);
    await build({ entryPoints: { app: main, gallery }, bundle: true, splitting: true, format: 'esm', outdir: dir, logLevel: 'silent', alias: { react: path.dirname(require.resolve('react/package.json', { paths: [renderer] })), 'react-dom': path.dirname(require.resolve('react-dom/package.json', { paths: [renderer] })) }, loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'device-frame-boundaries', setup(builder) {
      builder.onResolve({ filter: /^\.\.\/(src|mobile)\// }, args => args.importer === path.join(here, 'device-frame-gallery.jsx') ? { path: path.resolve(renderer, 'test', args.path) } : null);
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /^device-frame-fixture$/ }, () => ({ path: path.join(here, 'device-frame-fixture.mjs') }));
      builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/webDeviceSource\.js$/ }, () => ({ path: 'web', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: {
        crew: 'export{default}from"device-frame-fixture";', devices: 'import{createDeviceClient as create}from"device-frame-fixture";export{bridge,devices,deviceSource}from"device-frame-fixture";export function createDeviceClient(...args){const client=create(...args),api=client.api,calls=window.deviceFrameUsageCalls??={sent:0,returned:0,errors:0};client.api=async(route,...rest)=>{if(!route.startsWith("/api/usage"))return api(route,...rest);calls.sent++;try{const result=await api(route,...rest);calls.returned++;return result}catch(error){calls.errors++;throw error}};return client}',
        home: 'export{useHomeGroup as default}from"device-frame-fixture";', web: 'export{createWebDeviceSource}from"device-frame-fixture";',
      }[id], loader: 'js', resolveDir: here }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
    for (const entry of ['app', 'gallery']) {
      writeFileSync(path.join(dir, `${entry}-start.js`), `window.deviceInitialStorage={local:localStorage.length,session:sessionStorage.length};import('./${entry}.js');`);
      writeFileSync(path.join(dir, `${entry}.html`), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="default-src 'self';script-src 'self';style-src 'self' 'unsafe-inline';img-src 'self' data: blob:;connect-src 'none';font-src 'self'"><link rel="stylesheet" href="./${entry}.css"><div id="root"></div><script type="module" src="./${entry}-start.js"></script></html>`);
    }
  }
  const home = path.join(scene, 'outer-home'), bin = path.join(scene, 'bin'); mkdirSync(home); mkdirSync(bin);
  writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho FAKE-CLAUDE-BLOCKED >&2\nexit 97\n'); chmodSync(path.join(bin, 'claude'), 0o755);
  const driver = path.join(scene, 'driver.cjs');
  writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'device-frame-driver.cjs'))})(${JSON.stringify({ scene, output, label, screenshots })})`);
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
  if (result.status !== 0 || report.error) throw Error(report.error || `device frame runner exited ${result.status}`);
  return report;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = await renderDeviceFrames(...process.argv.slice(2, 5));
  console.log(JSON.stringify({ samples: report.samples.length, paths: report.paths, errors: report.console.filter(n => n.level === 'error') }));
}
