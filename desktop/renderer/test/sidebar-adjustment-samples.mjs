import { testElectron, testElectronEnv } from './test-electron.mjs';
import { buildSidebarScene } from './sidebar-samples.mjs';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
const here = path.dirname(fileURLToPath(import.meta.url));

export async function renderSidebarAdjustment(repo, output, label, screenshots) {
  if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Expected absolute repo/output and before|after');
  const scene = mkdtempSync(path.join(tmpdir(), 'sidebar-adjustment-'));
  mkdirSync(output, { recursive: true });
  await buildSidebarScene(repo, scene);
  const home = path.join(scene, 'outer-home'), bin = path.join(scene, 'bin'); mkdirSync(home); mkdirSync(bin);
  writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho FAKE-CLAUDE-BLOCKED >&2\nexit 97\n'); chmodSync(path.join(bin, 'claude'), 0o755);
  const driver = path.join(scene, 'driver.cjs');
  writeFileSync(driver, `require(${JSON.stringify(path.join(here, 'sidebar-adjustment-driver.cjs'))})(${JSON.stringify({ scene, output, label, screenshots })})`);
  const env = testElectronEnv({ home, claudeConfig: home, bin });
  console.log(testElectron() + ' ' + JSON.stringify(env));
  const result = spawnSync(testElectron(), [driver], { env, encoding: 'utf8', timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
  console.log(result.stdout); if (result.stderr) console.error(result.stderr); if (result.error) throw result.error;
  const report = JSON.parse(readFileSync(path.join(output, `${label}-computed.json`), 'utf8'));
  for (const storage of report.storage) {
    if (path.dirname(storage.path) !== path.join(scene, 'user-data/Partitions') || !path.basename(storage.path).startsWith('storage-')) throw Error('Unexpected storage removal path');
    rmSync(storage.path, { recursive: true, force: true }); storage.removed = !existsSync(storage.path);
  }
  writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2));
  if (result.status !== 0 || report.error) throw Error(report.error || `sidebar adjustment runner exited ${result.status}`);
  return report;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = await renderSidebarAdjustment(...process.argv.slice(2, 5), true);
  console.log(JSON.stringify({ samples: report.samples.length, paths: report.paths, errors: report.console.filter(n => n.level === 'error') }));
}
