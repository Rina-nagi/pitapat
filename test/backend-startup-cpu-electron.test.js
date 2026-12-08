'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const test = require('node:test');

function preferenceKeys(root, name) {
  const file = path.join(root, name + '.plist');
  execFileSync('/usr/bin/defaults', ['export', 'com.github.Electron', file], { stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(execFileSync('python3', ['-c',
    'import json,plistlib,sys; print(json.dumps(sorted(plistlib.load(open(sys.argv[1], "rb")).keys())))', file], { encoding: 'utf8' }));
}

test('真实 Electron utility 的累计 CPU 忙时上涨、闲时十五秒少于门槛', {
  skip: !['darwin', 'win32'].includes(process.platform) && '本格只在 Mac 和 Windows 读 Electron 度量',
  timeout: 60_000,
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-startup-cpu-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { testElectron, testElectronEnv } = await import('../desktop/renderer/test/test-electron.mjs');
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const claudeConfig = path.join(root, 'claude');
  const tmp = path.join(root, 'tmp');
  for (const directory of [home, bin, claudeConfig, tmp]) fs.mkdirSync(directory);
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude'),
    process.platform === 'win32' ? '@exit /b 97\r\n' : '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  const before = process.platform === 'darwin' ? preferenceKeys(root, 'before') : [];
  let child;
  try {
    child = spawnSync(testElectron(), [path.join(__dirname, 'fixtures/backend-startup-cpu-electron.cjs'), root], {
      env: testElectronEnv({ home, claudeConfig, bin, tmp }), encoding: 'utf8', timeout: 55_000,
    });
  } finally {
    if (process.platform === 'darwin') {
      const after = preferenceKeys(root, 'after');
      const added = after.filter(key => !before.includes(key));
      const removed = before.filter(key => !after.includes(key));
      const allowed = new Set(['AppleTextDirection', 'NSForceRightToLeftWritingDirection',
        'NSTreatUnknownArgumentsAsOpen', 'SKPurchaseIntentUpdatesLastChecked']);
      t.diagnostic('Electron 偏好键名变化 ' + JSON.stringify({ added, removed }));
      assert.deepEqual([...added, ...removed].filter(key => !allowed.has(key)), []);
    }
  }
  assert.ifError(child.error);
  const file = path.join(root, 'result.json');
  const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  assert.equal(child.status, 0, JSON.stringify({ result, stderr: child.stderr, stdout: child.stdout }));
  assert.deepEqual(result.paths, { home, userData: path.join(root, 'electron-data'), sessionData: path.join(root, 'electron-session') });
  assert.equal(result.childExited, true, '只起的那个 utility 已收掉');
  t.diagnostic('真实 utility 累计 CPU ' + JSON.stringify(result));
  const busy = result.rows.filter(row => row.phase === 'busy' && typeof row.cpu === 'number');
  const idle = result.rows.filter(row => row.phase === 'idle' && typeof row.cpu === 'number');
  if (process.platform === 'win32' && (busy.length < 2 || idle.length < 2)) {
    t.skip('Windows 实际度量读不到足够的 cumulativeCPUUsage，累计 CPU 的单位与进度未验；产品按合同等到60秒');
    return;
  }
  assert.ok(busy.length >= 2, '忙时至少读到两次累计 CPU');
  const busySeconds = (busy.at(-1).at - busy[0].at) / 1_000;
  const busyCpu = busy.at(-1).cpu - busy[0].cpu;
  assert.ok(busyCpu > 0, `忙时累计 CPU 在上涨：${busyCpu}s`);
  assert.ok(busyCpu <= busySeconds + 1, `累计 CPU 单位为秒：${busyCpu}s / ${busySeconds}s`);
  assert.ok(idle.length >= 2);
  assert.ok(idle.at(-1).at - idle[0].at >= 15_000, '实读完整十五秒静默区间');
  const idleCpu = idle.at(-1).cpu - idle[0].cpu;
  assert.ok(idleCpu >= 0 && idleCpu < 0.1, `静默十五秒累计 CPU 涨 ${idleCpu}s`);
});
