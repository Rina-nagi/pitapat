const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WindowsPrivateFiles = require('../kit/core/private-file/WindowsPrivateFiles');
const writeAppConfig = require('../desktop/main/writeAppConfig');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');
const assertPrivateFile = require('./assert-private-file');

const windowsOnly = process.platform === 'win32' ? false : 'src/lib/require-token.js:21 readTokenFile与desktop/main/writeAppConfig.js:8仅在win32调用Windows ACL';
// 一次同步判权限 = 起一次 PowerShell。Windows 测试机实测最慢一次 1011.1 ms（win-batch-r1，整批 19 份一起跑），
// 上限按「最慢一次 × 1.5」＝ 1600 ms 定，每次判权限各自守这道线；守的是「在产品的 20 秒限时里正常回来」，不是设计停点。
const ACL_CALL_BUDGET_MS = 1600;

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-windows-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function appFiles(userData) {
  return { userData, configFile: path.join(userData, 'config.json'), tokenFile: path.join(userData, 'auth.json'), telegramFile: path.join(userData, 'telegram.json'), port: 1234 };
}
function writeMeasured(t, options) {
  const original = childProcess.spawnSync;
  const calls = [];
  const observer = t.mock.method(childProcess, 'spawnSync', (...args) => {
    const start = performance.now();
    const result = original(...args);
    if (args[2]?.env?.MOUSECREW_PRIVATE_ACTION) calls.push({ operation: args[2].env.MOUSECREW_PRIVATE_ACTION, milliseconds: performance.now() - start });
    return result;
  });
  const start = performance.now();
  const token = writeAppConfig(options);
  const milliseconds = performance.now() - start;
  observer.mock.restore();
  t.diagnostic(`App ACL measurement ${JSON.stringify({ calls, milliseconds })}`);
  assert.ok(calls.length <= 2, `App launched ${calls.length} PowerShell processes`);
  const detail = calls.map(call => `${call.operation} ${call.milliseconds.toFixed(1)} ms`).join(', ') || 'none';
  const budgetNote = `set as 1.5 x the slowest single call measured on this Windows machine (1011.1 ms in the 19-file batch run) and rounded up, `
    + 'a per-machine upper bound for how slow one synchronous ACL read may be on this machine, not a design stop point';
  for (const call of calls) {
    assert.ok(call.milliseconds <= ACL_CALL_BUDGET_MS,
      `App config write synchronous ACL call took ${call.milliseconds.toFixed(1)} ms (${call.operation}) over ${calls.length} call(s): ${detail}; `
      + `limit ${ACL_CALL_BUDGET_MS} ms per call, ${budgetNote}`);
  }
  assert.ok(milliseconds <= calls.length * ACL_CALL_BUDGET_MS,
    `App config write took ${milliseconds.toFixed(1)} ms over ${calls.length} PowerShell call(s): ${detail}; `
    + `limit ${calls.length * ACL_CALL_BUDGET_MS} ms = ${calls.length} x ${ACL_CALL_BUDGET_MS} ms per call, ${budgetNote}`);
  assert.ok(JSON.parse(fs.readFileSync(options.tokenFile, 'utf8')).token === token, 'stored token matches the returned token');
  return calls;
}
function assertProtectedThree(value) {
  assert.equal(value.protected, true);
  assert.deepEqual(value.rules.map(rule => rule.sid).sort(), [value.currentSid, 'S-1-5-18', 'S-1-5-32-544'].sort());
  assert.ok(value.rules.every(rule => rule.type === 'Allow' && rule.mask === 2032127));
}

test('Windows first ACL read with an empty LOCALAPPDATA returns inside the ACL tool bound', { skip: windowsOnly }, t => {
  const root = temporary(t);
  const local = path.join(root, 'empty-localappdata');
  fs.mkdirSync(local);
  assert.deepEqual(fs.readdirSync(local), []);
  const file = path.join(root, 'auth.json');
  fs.writeFileSync(file, '{"token":"fixture"}');
  const files = new WindowsPrivateFiles({ environment: { ...process.env, LOCALAPPDATA: local } });
  const start = performance.now();
  files.assert(file);
  const milliseconds = performance.now() - start;
  t.diagnostic(`empty LOCALAPPDATA first ACL ${milliseconds}ms`);
  assert.ok(milliseconds < 20000);
});

test('Windows quoted spaced dollar and Chinese path is read without executing it', { skip: windowsOnly }, t => {
  const root = temporary(t);
  const file = path.join(root, "quote ' $ 中文 key.json");
  fs.writeFileSync(file, '{"token":"fixture"}');
  new WindowsPrivateFiles().assert(file);
});

test('Windows App creates a protected userData under a public parent and writes a safe token', { skip: windowsOnly }, t => {
  const parent = temporary(t);
  const fixture = new WindowsAclFixture();
  fixture.grantRead(parent, 'S-1-5-32-545');
  const parentBefore = fixture.read(parent).sddl;
  const options = appFiles(path.join(parent, 'new-user-data'));
  writeMeasured(t, options);
  assertPrivateFile(options.userData);
  assertPrivateFile(options.tokenFile);
  assertProtectedThree(fixture.read(options.userData));
  const tokenAcl = fixture.read(options.tokenFile);
  assert.deepEqual(tokenAcl.rules.map(rule => rule.sid).sort(), [tokenAcl.currentSid, 'S-1-5-18', 'S-1-5-32-544'].sort());
  assert.equal(fixture.read(parent).sddl, parentBefore);
});

test('Windows App refuses an existing public userData without changing its ACL', { skip: windowsOnly }, t => {
  const root = temporary(t);
  const fixture = new WindowsAclFixture();
  fixture.grantRead(root, 'S-1-5-32-545');
  const before = fixture.read(root).sddl;
  const options = appFiles(root);
  assert.throws(() => writeAppConfig(options), { code: 'PRIVATE_FILE_UNSAFE' });
  assert.equal(fixture.read(root).sddl, before);
  assert.equal(fs.existsSync(options.tokenFile), false);
  assert.equal(fs.existsSync(options.configFile), false);
});

test('Windows App replaces an explicitly public old token rather than preserving its ACL', { skip: windowsOnly }, t => {
  const root = temporary(t);
  const fixture = new WindowsAclFixture();
  const options = appFiles(root);
  fs.writeFileSync(options.tokenFile, '{"token":"old-fixture"}');
  fixture.grantRead(options.tokenFile, 'S-1-5-32-545');
  assert.ok(fixture.read(options.tokenFile).rules.some(rule => rule.sid === 'S-1-5-32-545'));
  writeMeasured(t, options);
  assertPrivateFile(options.tokenFile);
  const current = fixture.read(options.tokenFile);
  assert.deepEqual(current.rules.map(rule => rule.sid).sort(), [current.currentSid, 'S-1-5-18', 'S-1-5-32-544'].sort());
  assert.equal(fs.readdirSync(root).some(file => file.startsWith('.auth-')), false);
});
