import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { testElectron } from './test-electron.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const { assertIsolatedHome } = require('./hub-sample-driver.cjs');
const here = path.dirname(fileURLToPath(import.meta.url));
export async function renderHubSamples(repo, output) {
  assertIsolatedHome();
  const scene = mkdtempSync(path.join(tmpdir(), 'hub-samples-')); mkdirSync(output, { recursive: true });
  try {
    const claude = process.env.CLAUDE_CONFIG_DIR || path.join(scene, 'claude');
    mkdirSync(claude, { recursive: true });
    const renderer = path.join(repo, 'desktop/renderer');
    await build({ entryPoints: { app: path.join(renderer, 'src/main.jsx') }, bundle: true, format: 'esm', outdir: scene, logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'hub-external-io', setup(builder) {
      builder.onResolve({ filter: /^@hub-source$/ }, () => ({ path: path.join(renderer, 'src/deviceSource.js') }));
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /\/(?:deviceClient|deviceSource|sse)\.js$/ }, () => ({ path: 'io', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export * from "./hub-sample-data.mjs";', loader: 'js', resolveDir: here }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(scene, 'assets'), { recursive: true });
    writeFileSync(path.join(scene, 'bootstrap.js'), 'window.hubInitialStorage = {local:localStorage.length,session:sessionStorage.length};await import("./app.js");');
    writeFileSync(path.join(scene, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./bootstrap.js"></script></html>');
    const preload = readFileSync(path.join(repo, 'desktop/preload/index.js'), 'utf8').replace("contextBridge.exposeInMainWorld('mousecrew', {", "contextBridge.exposeInMainWorld('mousecrew', {\n  getHub: () => ipcRenderer.invoke('hub:get'),\n  setHub: id => ipcRenderer.invoke('hub:set', id),\n  retryHub: () => ipcRenderer.invoke('hub:retry'),\n  onHubEvent: callback => { const listener = (_event, value) => callback(value); ipcRenderer.on('hub:event', listener); return () => ipcRenderer.removeListener('hub:event', listener); },");
    writeFileSync(path.join(scene, 'preload.cjs'), preload);
    const driver = path.join(scene, 'driver.cjs');
    writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'hub-sample-driver.cjs'))})(${JSON.stringify({ scene, output })}).catch(error => { console.error(error); require('electron').app.exit(1); });`);
    const electron = testElectron();
    const result = spawnSync(electron, [driver], { encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, CLAUDE_CONFIG_DIR: claude } });
    console.log(`HUB_ELECTRON_COMMAND ${electron} ${driver} (isolated HOME / CLAUDE_CONFIG_DIR=${claude})`);
    console.log(result.stdout); if (result.stderr) console.error(result.stderr);
    // 子进程退出后才会放手这些目录：Windows 上不能删自己还开着的文件。场景没跑成也要清。
    if (result.error || result.status !== 0) {
      try { const run = JSON.parse(readFileSync(path.join(output, 'report.json'), 'utf8')).run; if (run) rmSync(run, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
      throw Error(`scene exited ${result.status ?? result.signal}: ${result.error?.message || ''}\n${result.stderr || result.stdout || ''}`);
    }
    const report = JSON.parse(readFileSync(path.join(output, 'report.json'), 'utf8'));
    rmSync(report.run, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    if (report.error) throw Error(report.error);
    return report;
  } finally { rmSync(scene, { recursive: true, force: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await renderHubSamples(...process.argv.slice(2))));
