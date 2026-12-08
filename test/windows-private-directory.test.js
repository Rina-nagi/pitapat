const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');
const { cleanEnv, waitForStartup } = require('./server-cli-fixture.cjs');
require('./clean-caller-env');

test('Windows existing public data directory keeps its SDDL and refuses key creation', {
  skip: process.platform === 'win32' ? false : 'src/server.js:431 runStandalone仅在win32用本次mkdir结果；ensureServerToken的win32分支检查已有目录',
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-directory-'));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'existing-public');
  fs.mkdirSync(home);
  fs.mkdirSync(dataDir);
  const fixture = new WindowsAclFixture();
  fixture.grantRead(dataDir, 'S-1-5-32-545');
  const before = fixture.read(dataDir).sddl;
  const child = spawn(process.execPath, [path.join(__dirname, '../bin/mousecrew-server.js'), 'run', '--data-dir', dataDir], {
    cwd: path.join(__dirname, '..'),
    env: cleanEnv(home),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => child.on('close', code => resolve(code)));
  try {
    // 和别的测试同一道墙（Windows 测试机上慢起来要 11 秒）。这条等的其实是「它拒了然后退出」，
    // 所以 tolerateExit：自己退了不算错，接着查 SDDL 和报错。
    await waitForStartup(() => fs.existsSync(path.join(dataDir, 'server.json')), child,
      () => ({ stdout, stderr }), { tolerateExit: true });
    assert.equal(fixture.read(dataDir).sddl, before, 'existing public data directory SDDL must remain byte-for-byte unchanged');
    const code = await closed;
    assert.notEqual(code, 0);
    assert.ok(stderr.includes(dataDir));
    assert.match(stderr, /别的普通用户/);
    assert.match(stderr, /新的、尚不存在/);
    assert.equal(fs.existsSync(path.join(dataDir, 'auth.json')), false);
    assert.ok(!stdout.includes('"token":'));
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await closed;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
