import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, writeFileSync, cpSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { testElectron, testElectronEnv } from './test-electron.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url)), renderer = path.dirname(here);
const output = process.argv[2];
if (!path.isAbsolute(output || '')) throw Error('Pass an absolute output directory');
mkdirSync(output, { recursive: true });
const scene = mkdtempSync(path.join(tmpdir(), 'mou639-samples-'));
const suite = process.argv[3] === 'files' ? 'onboarding-files' : process.argv[3] === 'later' ? 'onboarding-later' : 'onboarding';
const data = JSON.stringify(path.join(here, `${suite}-sample-data.mjs`));
await build({ entryPoints: [path.join(renderer, 'src/main.jsx')], bundle: true, format: 'esm', outfile: path.join(scene, 'app.js'), logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'onboarding-samples', setup(builder) {
  builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
  builder.onResolve({ filter: /\/(useCrew|useHomeGroup|deviceSource|deviceClient|sse)\.js$/ }, args => ({ path: path.basename(args.path), namespace: 'sample' }));
  builder.onLoad({ filter: /.*/, namespace: 'sample' }, ({ path: id }) => ({ contents: {
    'useCrew.js': `export{crew as default}from ${data};`,
    'useHomeGroup.js': 'export default()=>({enabled:false});',
    'deviceSource.js': `export{deviceSource}from ${data};`,
    'deviceClient.js': `export{createDeviceClient}from ${data};`,
    'sse.js': 'export function subscribeSSE({onEvent,onState}){window.sampleLoginEvent=onEvent;onState?.("connected");return{close(){},reconnect(){}}}',
  }[id], loader: 'js', resolveDir: here }));
} }] });
cpSync(path.join(renderer, 'public/assets'), path.join(scene, 'assets'), { recursive: true });
writeFileSync(path.join(scene, 'boot.js'), 'window.storageBefore=localStorage.length;import("./app.js");');
writeFileSync(path.join(scene, 'app.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./boot.js"></script></html>');
const home = path.join(scene, 'home'); mkdirSync(home);
const driver = path.join(scene, 'driver.cjs');
writeFileSync(driver, `require(${JSON.stringify(path.join(here, `${suite}-sample-driver.cjs`))})(${JSON.stringify({ scene, output, suite: process.argv[3] })})`);
const result = spawnSync(testElectron(), [driver], { env: testElectronEnv({ home }), encoding: 'utf8', timeout: 240000, maxBuffer: 4 * 1024 * 1024 });
console.log(result.stdout); if (result.stderr) console.error(result.stderr);
if (result.error) throw result.error;
if (result.status !== 0) process.exitCode = 1;
