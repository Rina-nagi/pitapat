import { testElectron, testElectronEnv } from './test-electron.mjs';
import { buildSidebarScene } from './sidebar-samples.mjs';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
const here = path.dirname(fileURLToPath(import.meta.url));
export const sidebarBottomScenes = [
  ...[1440, 1280, 1100].map(width => ({ width, height: 900, sample: 'chat' })),
  { width: 1100, height: 700, sample: 'chat' },
  { width: 1200, height: 900, sample: 'inspector' },
  { width: 1440, height: 900, sample: 'dashboard' },
  { width: 2200, height: 900, sample: 'chat' },
  { width: 960, height: 600, sample: 'collapsed' },
];

export async function renderSidebarBottom(repo, output, screenshots) {
  const scene = mkdtempSync(path.join(tmpdir(), 'sidebar-bottom-'));
  mkdirSync(output, { recursive: true });
  const reports = [];
  try {
    await buildSidebarScene(repo, scene);
    const bin = path.join(scene, 'bin'); mkdirSync(bin);
    writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho FAKE-CLAUDE-BLOCKED >&2\nexit 97\n'); chmodSync(path.join(bin, 'claude'), 0o755);
    for (const item of sidebarBottomScenes) {
      const storage = mkdtempSync(path.join(scene, 'storage-'));
      const home = path.join(storage, 'outer-home'); mkdirSync(home);
      const driver = path.join(storage, 'driver.cjs');
      writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'sidebar-bottom-driver.cjs'))})(${JSON.stringify({ ...item, scene, storage, output, screenshots })});`);
      const env = testElectronEnv({ home, claudeConfig: home, bin, tmp: storage });
      console.log(testElectron() + ' ' + JSON.stringify(env));
      const run = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
      console.log(run.stdout); if (run.stderr) console.error(run.stderr);
      const report = JSON.parse(readFileSync(path.join(output, `${item.width}x${item.height}-${item.sample}.json`), 'utf8'));
      rmSync(storage, { recursive: true }); report.storageRemoved = !existsSync(storage);
      console.log('STORAGE_REMOVED ' + storage);
      reports.push(report);
      if (run.error || run.status !== 0 || report.error) throw Error(report.error || run.error || `Electron exited ${run.status}`);
    }
    writeFileSync(path.join(output, 'measurements.json'), JSON.stringify(reports, null, 2));
    return reports;
  } finally { rmSync(scene, { recursive: true, force: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await renderSidebarBottom(process.argv[2], process.argv[3], true);
