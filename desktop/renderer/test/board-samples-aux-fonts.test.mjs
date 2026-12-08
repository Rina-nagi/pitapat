import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// 真实组件与真实样式的采样管线必须成功，且两处 small 节点存在。
// 几何/省略断言在 board-home-fit.test.mjs，这边不重复。
test('real rendered board: project-card and map-row small text render without errors', { timeout: 300000 }, () => {
  const repo = fileURLToPath(new URL('../../..', import.meta.url));
  const out = mkdtempSync(path.join(tmpdir(), 'board-samples-aux-'));
  const home = mkdtempSync(path.join(tmpdir(), 'board-samples-home-'));
  let scene;
  try {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./theme-samples-board.mjs', import.meta.url)), repo, out, 'after'], {
      encoding: 'utf8', timeout: 240000,
      env: { HOME: home, PATH: process.env.PATH, TMPDIR: tmpdir(), LANG: 'en_US.UTF-8' },
    });
    scene = /Scene retained: (\S+)/.exec(result.stdout || '')?.[1];
    assert.equal(result.status, 0, `sample pipeline failed: ${(result.stderr || '').slice(-1200)}`);
    const report = JSON.parse(readFileSync(path.join(out, 'after-computed.json'), 'utf8'));
    assert.deepEqual(report.errors, [], `render errors: ${report.errors.join(' | ').slice(0, 600)}`);
    for (const tag of ['desktop-1440', 'desktop-1100-inspector']) {
      const projectSmall = report.computed[`${tag}-board-projects`]?.['.project-metrics small'];
      assert.ok(projectSmall, `${tag}: .project-metrics small missing from the real project card`);

      const mapSmall = report.computed[`${tag}-board-map`]?.['.map-item-head small'];
      assert.ok(mapSmall, `${tag}: .map-item-head small missing from the real map row`);

    }
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    if (scene) rmSync(scene, { recursive: true, force: true });
  }
});
