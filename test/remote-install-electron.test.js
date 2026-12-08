const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const supported = ['darwin', 'win32'].includes(process.platform);

test('真实 Electron contextBridge 保留 installBackend 拒绝回包的原话', { skip: !supported && 'Linux 车道不装 Electron' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-install-electron-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { testElectron, testElectronEnv } = await import('../desktop/renderer/test/test-electron.mjs');
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const claudeConfig = path.join(root, 'claude');
  for (const folder of [home, path.join(home, 'AppData'), bin, claudeConfig]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude'),
    process.platform === 'win32' ? '@exit /b 97\r\n' : '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  const driver = path.join(__dirname, 'fixtures', 'remote-install-electron.cjs');
  const child = spawnSync(testElectron(), [driver, root, home], {
    env: testElectronEnv({ home, claudeConfig, bin, tmp: root }), encoding: 'utf8', timeout: 25_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const verification = child.stdout.split(/\r?\n/).find(line => line.startsWith('INSTALL_BRIDGE_PATHS '));
  assert.ok(verification, child.stdout);
  const actual = JSON.parse(verification.slice('INSTALL_BRIDGE_PATHS '.length));
  assert.deepEqual(actual, { home, userData: path.join(home, 'AppData', 'bridge-fixture') });
  t.diagnostic(verification);
  const result = JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'));
  assert.deepEqual(result, { ok: false, reason: '这台设备已断开' });
  t.diagnostic('INSTALL_BRIDGE_RESULT ' + JSON.stringify(result));
});
