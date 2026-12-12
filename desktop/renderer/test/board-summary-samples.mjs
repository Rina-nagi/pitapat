import { testElectron, testElectronEnv } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const here = path.dirname(fileURLToPath(import.meta.url));

export async function renderBoardSummary(repo, output, screenshots) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '')) throw Error('Expected absolute repo/output');
  const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'board-summary-'));
  mkdirSync(output, { recursive: true });
  try {
    for (const platform of ['desktop', 'mobile']) {
      const dir = path.join(scene, platform); mkdirSync(dir);
      await build({ entryPoints: { app: path.join(renderer, platform === 'desktop' ? 'src/main.jsx' : 'mobile/main.jsx') }, bundle: true, format: 'esm', outdir: dir, logLevel: 'silent', define: { SAMPLE_IMAGE: JSON.stringify(readFileSync(path.join(renderer, 'public/assets/dashboard-mascot.png')).toString('base64')) }, loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'board-summary-boundaries', setup(builder) {
        builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
        builder.onResolve({ filter: /^board-summary-fixture$/ }, () => ({ path: path.join(here, 'board-summary-fixture.jsx') }));
        builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/(?:deviceSource|deviceClient)\.js$/ }, () => ({ path: 'devices', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
        builder.onResolve({ filter: /\/webDeviceSource\.js$/ }, () => ({ path: 'web', namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: {
          crew: 'export{default}from"board-summary-fixture";',
          devices: 'export{bridge,devices,deviceSource,createDeviceClient}from"board-summary-fixture";',
          home: 'export{useHomeGroup as default}from"board-summary-fixture";',
          web: 'export{createWebDeviceSource}from"board-summary-fixture";',
        }[id], loader: 'js', resolveDir: here }));
      } }] });
      cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
      writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
    }
    const home = path.join(scene, 'outer-home'); mkdirSync(home);
    const driver = path.join(scene, 'driver.cjs');
    writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'board-summary-driver.cjs'))})(${JSON.stringify({ scene, output, screenshots })})`);
    const env = testElectronEnv({ home, claudeConfig: home });
    const result = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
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
  const report = await renderBoardSummary(...process.argv.slice(2, 4), true);
  console.log(JSON.stringify({ samples: report.samples.length, errors: report.console.filter(n => n.level === 'error') }));
}
