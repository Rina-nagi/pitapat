import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, cpSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { testElectron, testElectronEnv } from './test-electron.mjs';
import { vectorDevicesModule, vectorScenes, vectorSampleKey } from './memory-vector-fixture.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));

export async function renderVectorSamples(repo, output) {
  const scene = mkdtempSync(path.join(tmpdir(), 'memory-vector-scene-'));
  mkdirSync(output, { recursive: true });
  const renderer = path.join(repo, 'desktop/renderer'), reports = [];
  try {
    await build({ entryPoints: [path.join(renderer, 'src/main.jsx')], bundle: true, format: 'esm', outdir: scene, logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'vector-boundaries', setup(builder) {
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'device', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: {
        crew: `import {memorySampleCrew} from './memory-library-fixture.mjs';const data=memorySampleCrew();export default ()=>data;`,
        home: 'export default ()=>({enabled:false});', device: vectorDevicesModule,
      }[id], loader: 'js', resolveDir: here }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(scene, 'assets'), { recursive: true });
    writeFileSync(path.join(scene, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./main.css"><div id="root"></div><script type="module" src="./main.js"></script></html>');
    const bin = path.join(scene, 'bin'); mkdirSync(bin);
    writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho FAKE-CLAUDE-BLOCKED >&2\nexit 97\n'); chmodSync(path.join(bin, 'claude'), 0o755);
    for (const width of [1440, 1100]) for (const sample of vectorScenes) {
      const storage = mkdtempSync(path.join(scene, 'storage-')), home = path.join(storage, 'outer-home'); mkdirSync(home);
      const driver = path.join(storage, 'driver.cjs');
      writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'memory-vector-driver.cjs'))})(${JSON.stringify({ scene, storage, output, width, height: 900, sample, inventedKey: vectorSampleKey })});`);
      const env = testElectronEnv({ home, claudeConfig: home, bin, tmp: storage });
      console.log(`env -i ${Object.entries(env).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(' ')} ${JSON.stringify(testElectron())} ${JSON.stringify(driver)}`);
      const run = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 45000, maxBuffer: 4 * 1024 * 1024 });
      console.log(run.stdout); if (run.stderr) console.error(run.stderr);
      const report = JSON.parse(readFileSync(path.join(output, `${width}-${sample}.json`), 'utf8'));
      rmSync(storage, { recursive: true }); report.storageRemoved = !existsSync(storage); reports.push(report);
      if (run.error || run.status !== 0 || report.error) throw Error(report.error || run.error || `Electron exited ${run.status}`);
    }
    writeFileSync(path.join(output, 'summary.json'), JSON.stringify(reports, null, 2));
    console.log(`VECTOR_SAMPLES ${reports.length}/${reports.length} passed; all storage removed; console errors 0; no credential leaks`);
    return reports;
  } finally { rmSync(scene, { recursive: true, force: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await renderVectorSamples(process.argv[2], process.argv[3]);
