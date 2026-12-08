import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { testElectron } from './test-electron.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const { assertIsolatedHome } = require('./hub-sample-driver.cjs');
const here = path.dirname(fileURLToPath(import.meta.url));
export async function renderAppLoginSamples(repo, output, mode) {
  if (!['core', 'quality'].includes(mode)) throw Error('sample mode must be core or quality');
  assertIsolatedHome();
  const scene = mkdtempSync(path.join(tmpdir(), 'app-login-samples-')); mkdirSync(output, { recursive: true });
  try {
    const renderer = path.join(repo, 'desktop/renderer');
    await build({ entryPoints: { app: path.join(renderer, 'src/main.jsx') }, bundle: true, format: 'esm', outdir: scene, logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'login-io', setup(builder) {
      builder.onResolve({ filter: /^@login-source$/ }, () => ({ path: path.join(renderer, 'src/deviceSource.js') }));
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /\/(?:deviceClient|deviceSource|sse)\.js$/ }, () => ({ path: 'io', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export * from "./app-login-sample-data.mjs";', loader: 'js', resolveDir: here }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(scene, 'assets'), { recursive: true });
    writeFileSync(path.join(scene, 'bootstrap.js'), 'window.loginInitialStorage={local:localStorage.length,session:sessionStorage.length};await import("./app.js");');
    writeFileSync(path.join(scene, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./bootstrap.js"></script></html>');
    const driver = path.join(scene, 'driver.cjs');
    writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'app-login-sample-driver.cjs'))})(${JSON.stringify({ scene, output, repo, mode })}).catch(error=>{console.error(error);require('electron').app.exit(1)});`);
    const result = spawnSync(testElectron(), [driver], { encoding: 'utf8', timeout: 90000, maxBuffer: 4 * 1024 * 1024, env: process.env });
    console.log(result.stdout); if (result.stderr) console.error(result.stderr);
    if (result.error || result.status !== 0 || !result.stdout.includes('APP_LOGIN_SCENE_OK ')) throw Error(`login scene failed: ${result.error?.message || result.stderr || 'missing completed scene report'}`);
  } finally { rmSync(scene, { recursive: true, force: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await renderAppLoginSamples(...process.argv.slice(2));
