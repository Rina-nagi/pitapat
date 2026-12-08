import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));

export async function renderBoardMap(repo, output, screenshots) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '')) throw Error('Expected absolute repo/output');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'board-map-'));
  mkdirSync(output, { recursive: true });
  try {
    await build({ entryPoints: { app: path.join(here, 'board-map-fixture.jsx') }, bundle: true, format: 'esm', outdir: scene, logLevel: 'silent', plugins: [{ name: 'public-assets', setup(builder) {
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
    } }] });
    cpSync(path.join(renderer, 'public/assets'), path.join(scene, 'assets'), { recursive: true });
    writeFileSync(path.join(scene, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
    const home = path.join(scene, 'outer-home'), bin = path.join(scene, 'bin'); mkdirSync(home); mkdirSync(bin);
    writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "fixture claude must not run" >&2\nexit 97\n', { mode: 0o755 });
    const driver = path.join(scene, 'driver.cjs');
    writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'board-map-driver.cjs'))})(${JSON.stringify({ scene, output, screenshots })})`);
    const env = testElectronEnv({ home, claudeConfig: home, bin });
    const result = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
    console.log(testElectron() + ' ' + JSON.stringify(env)); console.log(result.stdout); if (result.stderr) console.error(result.stderr);
    if (result.error) throw result.error;
    const report = JSON.parse(readFileSync(path.join(output, 'computed.json'), 'utf8'));
    for (const storage of report.storage) {
      if (path.dirname(storage.path) !== path.join(scene, 'user-data/Partitions') || !path.basename(storage.path).startsWith('storage-')) throw Error('Unexpected storage removal path');
      rmSync(storage.path, { recursive: true, force: true }); storage.removed = !existsSync(storage.path);
    }
    writeFileSync(path.join(output, 'computed.json'), JSON.stringify(report, null, 2));
    if (result.status !== 0 || report.error) throw Error(report.error || `board runner exited ${result.status}`);
    return report;
  } finally { rmSync(scene, { recursive: true, force: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = await renderBoardMap(...process.argv.slice(2, 4), true);
  console.log(JSON.stringify({ samples: report.samples.length, errors: report.console.filter(n => n.level === 'error') }));
}
