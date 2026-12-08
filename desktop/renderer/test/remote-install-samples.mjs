import { build } from 'esbuild';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), renderer = path.dirname(here);
const output = process.argv[2], selected = process.argv.slice(3).map(Number);
if (!path.isAbsolute(output || '')) throw Error('Pass an absolute output directory');
mkdirSync(output, { recursive: true });
const scene = mkdtempSync(path.join(tmpdir(), 'remote-install-samples-'));
const fixture = path.join(here, 'remote-install-gallery.jsx');
await build({ entryPoints: [path.join(renderer, 'src/main.jsx')], bundle: true, format: 'esm', outfile: path.join(scene, 'app.js'), logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'remote-install-samples', setup(builder) {
  builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
  builder.onResolve({ filter: /\/(useCrew|useHomeGroup|deviceSource|deviceClient)\.js$/ }, args => args.importer === fixture ? undefined : ({ path: path.basename(args.path), namespace: 'fixture' }));
  builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: {
    'useCrew.js': `export{default}from ${JSON.stringify(fixture)};`,
    'useHomeGroup.js': 'export default()=>({enabled:false});',
    'deviceSource.js': `export{deviceSource}from ${JSON.stringify(fixture)};`,
    'deviceClient.js': `export{createDeviceClient}from ${JSON.stringify(fixture)};`,
  }[id], loader: 'js', resolveDir: here }));
} }] });
cpSync(path.join(renderer, 'public/assets'), path.join(scene, 'assets'), { recursive: true });
writeFileSync(path.join(scene, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
const home = path.join(scene, 'home'); mkdirSync(home);
const driver = path.join(scene, 'driver.cjs');
writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'remote-install-driver.cjs'))})(${JSON.stringify({ scene, output, selected })})`);
const result = spawnSync(testElectron(), [driver], { env: testElectronEnv({ home }), encoding: 'utf8', timeout: 300000, maxBuffer: 4 * 1024 * 1024 });
console.log(result.stdout); if (result.stderr) console.error(result.stderr);
if (result.error) throw result.error;
const report = JSON.parse(readFileSync(path.join(output, 'report.json'), 'utf8'));
console.log(JSON.stringify({ samples: report.samples.length, errors: report.console.filter(item => item.level === 'error'), paths: report.paths, behavior: report.behavior }));
if (result.status !== 0 || report.error) process.exitCode = 1;
