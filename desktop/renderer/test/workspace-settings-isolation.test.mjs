import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectronEnv } from './test-electron.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));

for (const existing of [false, true]) {
  test(`真实HTTP回归不污染调用者HOME：${existing ? '已有工位和skill不覆盖' : '空家不安装工位'}`, { timeout: 40000 }, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-settings-isolation-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, 'caller-home'), tmp = path.join(root, 'tmp');
    fs.mkdirSync(home); fs.mkdirSync(tmp);
    const skill = path.join(home, 'mousecrew/frontend/.agents/skills/mousecrew-workflow/SKILL.md');
    if (existing) {
      fs.mkdirSync(path.dirname(skill), { recursive: true });
      fs.writeFileSync(skill, 'caller-owned skill sentinel\n');
      fs.writeFileSync(path.join(home, 'mousecrew/frontend/AGENTS.md'), 'caller-owned instructions\n');
    }
    const before = fs.readdirSync(home, { recursive: true }).sort();
    const result = spawnSync(process.execPath, ['--test', 'desktop/renderer/test/workspace-settings-http.test.mjs'], {
      cwd: repo, env: testElectronEnv({ home, searchPath: process.env.PATH, tmp }),
      encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024,
    });
    assert.equal(result.error, undefined);
    if (existing) {
      assert.equal(fs.readFileSync(skill, 'utf8'), 'caller-owned skill sentinel\n', 'caller skill must not be refreshed by the regression');
      assert.equal(fs.readFileSync(path.join(home, 'mousecrew/frontend/AGENTS.md'), 'utf8'), 'caller-owned instructions\n');
    }
    assert.deepEqual(fs.readdirSync(home, { recursive: true }).sort(), before, 'caller HOME must not gain factory workspaces');
    assert.deepEqual(fs.readdirSync(tmp), [], 'the regression must remove its own temporary root');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /(?:ℹ|#) pass 5/);
  });
}
