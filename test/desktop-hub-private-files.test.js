const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const HubFiles = require('../desktop/main/HubFiles');
const PhoneServe = require('../desktop/main/PhoneServe');
const HubStore = require('../desktop/main/HubStore');
const WindowsPrivateFiles = require('../kit/core/private-file/WindowsPrivateFiles');
const PrivateFileError = require('../kit/core/private-file/PrivateFileError');
const privateFileSids = require('../kit/core/private-file/privateFileSids');
const assertPrivateFile = require('./assert-private-file');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');

function hubFileFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-private-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'hub.json'), logs = [];
  const logger = message => logs.push(message);
  const store = new HubStore(file, logger);
  const files = new HubFiles({ userData: dir, ssh: () => assert.fail('local writes must not use SSH') });
  return { dir, file, logs, logger, store, files };
}

test('HubStore 0640 is repaired without losing the saved selection', {
  skip: process.platform === 'win32' && 'HubStore constructor uses ACL repair on win32; 0640 is POSIX-only',
}, t => {
  const h = hubFileFixture(t), value = { ...h.store.value, homeDeviceId: 'original' };
  h.store.save(value);
  const before = fs.readFileSync(h.file);
  fs.chmodSync(h.file, 0o640);
  assert.deepEqual(new HubStore(h.file, h.logger).value, value);
  assert.equal(fs.statSync(h.file).mode & 0o777, 0o600);
  assert.equal(Buffer.compare(fs.readFileSync(h.file), before), 0);
  assert.ok(h.logs.some(message => /0600/.test(message)));
});

test('HubStore EIO leaves the original file unchanged and removes the temporary file', t => {
  const h = hubFileFixture(t), value = { ...h.store.value, homeDeviceId: 'original' };
  h.store.save(value);
  const before = fs.readFileSync(h.file);
  t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('forced file flush failure'), { code: 'EIO' }); });
  assert.throws(() => h.store.save({ ...value, homeDeviceId: 'replacement' }), { code: 'EIO' });
  assert.equal(Buffer.compare(fs.readFileSync(h.file), before), 0);
  assert.deepEqual(fs.readdirSync(h.dir), ['hub.json']);
  assert.deepEqual(h.store.value, value);
  assert.deepEqual(new HubStore(h.file, h.logger).value, value);
});

test('HubStore failed ACL tool reads the original selection without a corrupt backup', t => {
  const h = hubFileFixture(t), value = { ...h.store.value, homeDeviceId: 'original' };
  h.store.save(value);
  const before = fs.readFileSync(h.file);
  const privateFiles = new WindowsPrivateFiles({ run: () => { throw new Error('forced ACL tool failure'); } });
  assert.deepEqual(new HubStore(h.file, h.logger, privateFiles).value, value);
  assert.equal(Buffer.compare(fs.readFileSync(h.file), before), 0);
  assert.deepEqual(fs.readdirSync(h.dir), ['hub.json']);
  assert.ok(h.logs.some(message => /判不出来/.test(message)));
});

test('HubStore injected ACL repair failure reads the original selection without a corrupt backup', t => {
  const h = hubFileFixture(t), value = { ...h.store.value, homeDeviceId: 'original' };
  h.store.save(value);
  const before = fs.readFileSync(h.file);
  const privateFiles = {
    assert() { throw new PrivateFileError(h.file, 'unsafe'); },
    protectFile() { throw new Error('forced ACL repair failure'); },
  };
  assert.deepEqual(new HubStore(h.file, h.logger, privateFiles).value, value);
  assert.equal(Buffer.compare(fs.readFileSync(h.file), before), 0);
  assert.deepEqual(fs.readdirSync(h.dir), ['hub.json']);
  assert.ok(h.logs.some(message => /没修好.*forced ACL repair failure/.test(message)));
});

test('HubStore Users:R repairs the exact file ACL and retains the original selection', {
  skip: process.platform !== 'win32' && 'HubStore constructor calls protectFile only for an unsafe Windows ACL',
}, t => {
  const h = hubFileFixture(t), value = { ...h.store.value, homeDeviceId: 'original' };
  h.store.save(value);
  const before = fs.readFileSync(h.file), acl = new WindowsAclFixture();
  acl.grantRead(h.file, 'S-1-5-32-545');
  assert.deepEqual(new HubStore(h.file, h.logger).value, value);
  const readback = acl.read(h.file);
  assert.equal(readback.protected, true);
  assert.deepEqual(readback.rules.map(rule => rule.sid).sort(), privateFileSids(readback.currentSid).sort());
  assert.equal(privateFileSids(readback.currentSid).includes(readback.ownerSid), true);
  assert.equal(readback.rules.every(rule => rule.type === 'Allow' && rule.mask === 2032127
    && !rule.inherited && rule.inheritance === 'None' && rule.propagation === 'None'), true);
  assertPrivateFile(h.file);
  assert.equal(Buffer.compare(fs.readFileSync(h.file), before), 0);
  assert.deepEqual(fs.readdirSync(h.dir), ['hub.json']);
  assert.ok(h.logs.some(message => /收紧.*普通用户/.test(message)));
});

test('HubStore Windows write flushes successfully and reloads the persisted selection', {
  skip: process.platform !== 'win32' && 'HubStore.save uses Windows directory and file ACL checks only on win32',
}, t => {
  const h = hubFileFixture(t), directory = path.join(h.dir, 'user-data'), file = path.join(directory, 'hub.json');
  const acl = new WindowsAclFixture();
  acl.grantRead(h.dir, 'S-1-5-32-545');
  const store = new HubStore(file, h.logger), value = { ...store.value, homeDeviceId: 'home' };
  store.save(value);
  assert.deepEqual(new HubStore(file, h.logger).value, value);
  assert.equal(acl.read(directory).protected, true);
  assertPrivateFile(file);
});

test('HubFiles EIO leaves both original files unchanged and removes the temporary file', async t => {
  const h = hubFileFixture(t), contents = { key: 'original-key', config: 'original-config' };
  await h.files.write('local', contents);
  t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('forced file flush failure'), { code: 'EIO' }); });
  await assert.rejects(h.files.write('local', { key: 'replacement-key', config: 'replacement-config' }), { code: 'EIO' });
  const readback = await h.files.read('local');
  assert.equal(readback.key === contents.key && readback.config === contents.config, true);
  assert.equal(fs.readdirSync(h.dir).some(name => name.endsWith('.tmp')), false);
});

test('HubFiles local replacements flush each file once without a directory flush', async t => {
  const h = hubFileFixture(t), contents = { key: 'local-key', config: 'local-config' };
  const fsync = fs.fsyncSync;
  let calls = 0;
  t.mock.method(fs, 'fsyncSync', (...args) => { calls++; return fsync(...args); });
  await h.files.write('local', contents);
  assert.equal(calls, 2);
  const readback = await h.files.read('local');
  assert.equal(readback.key === contents.key && readback.config === contents.config, true);
});

test('HubFiles Windows write flushes both local files successfully and reads them back', {
  skip: process.platform !== 'win32' && 'HubFiles.write checks local directory and file ACLs only on win32',
}, async t => {
  const h = hubFileFixture(t), userData = path.join(h.dir, 'user-data'), contents = { key: 'local-key', config: 'local-config' };
  const acl = new WindowsAclFixture();
  acl.grantRead(h.dir, 'S-1-5-32-545');
  const files = new HubFiles({ userData, ssh: () => assert.fail('local writes must not use SSH') });
  await files.write('local', contents);
  const readback = await files.read('local');
  assert.equal(readback.key === contents.key && readback.config === contents.config, true);
  assert.equal(acl.read(userData).protected, true);
  assertPrivateFile(files.paths('local').key);
  assertPrivateFile(files.paths('local').config);
});

function countingPrivateFiles(ensureDirectory = directory => fs.mkdirSync(directory, { recursive: true })) {
  const calls = { assert: 0, ensureDirectory: 0 };
  return {
    calls,
    assert(file) {
      if (!fs.existsSync(file)) throw Object.assign(new Error(`${file} is missing`), { code: 'ENOENT' });
      calls.assert++;
    },
    ensureDirectory(directory) {
      calls.ensureDirectory++;
      ensureDirectory(directory);
    },
    protectFile() { assert.fail('a missing hub record is never repaired'); },
  };
}

function hubSaveRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-save-checks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('HubStore checks its Windows directory once across saves and skips the replacement file check', t => {
  const file = path.join(hubSaveRoot(t), 'user-data', 'hub.json'), privateFiles = countingPrivateFiles();
  const store = new HubStore(file, () => {}, privateFiles);
  for (const homeDeviceId of ['one', 'two', 'three']) store.save({ ...store.value, homeDeviceId });
  assert.deepEqual(privateFiles.calls, { assert: 0, ensureDirectory: 1 });
  assert.equal(new HubStore(file, () => {}, countingPrivateFiles()).value.homeDeviceId, 'three');
});

test('HubStore retries a failed Windows directory check on the next save', t => {
  const dir = hubSaveRoot(t), file = path.join(dir, 'hub.json');
  let failures = 1;
  const privateFiles = countingPrivateFiles(directory => {
    if (failures-- > 0) throw new PrivateFileError(directory, 'unsafe');
  });
  const store = new HubStore(file, () => {}, privateFiles);
  assert.throws(() => store.save({ ...store.value, homeDeviceId: 'first' }), { code: 'PRIVATE_FILE_UNSAFE' });
  assert.deepEqual(fs.readdirSync(dir), []);
  store.save({ ...store.value, homeDeviceId: 'second' });
  assert.equal(privateFiles.calls.ensureDirectory, 2);
  assert.equal(new HubStore(file, () => {}, countingPrivateFiles()).value.homeDeviceId, 'second');
});

test('HubStore rebuilds a deleted Windows directory before the next save', t => {
  const file = path.join(hubSaveRoot(t), 'user-data', 'hub.json'), privateFiles = countingPrivateFiles();
  const store = new HubStore(file, () => {}, privateFiles);
  store.save({ ...store.value, homeDeviceId: 'before' });
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  store.save({ ...store.value, homeDeviceId: 'after' });
  assert.equal(privateFiles.calls.ensureDirectory, 2);
  assert.equal(new HubStore(file, () => {}, countingPrivateFiles()).value.homeDeviceId, 'after');
});

test('HubStore checks a rebuilt Windows directory again after the rebuild check failed', t => {
  const file = path.join(hubSaveRoot(t), 'user-data', 'hub.json');
  let checks = 0;
  const privateFiles = countingPrivateFiles(directory => {
    fs.mkdirSync(directory, { recursive: true });
    if (++checks === 2) throw new PrivateFileError(directory, 'unsafe');
  });
  const store = new HubStore(file, () => {}, privateFiles);
  store.save({ ...store.value, homeDeviceId: 'before' });
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  assert.throws(() => store.save({ ...store.value, homeDeviceId: 'rejected' }), { code: 'PRIVATE_FILE_UNSAFE' });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
  store.save({ ...store.value, homeDeviceId: 'after' });
  assert.equal(privateFiles.calls.ensureDirectory, 3);
  assert.equal(new HubStore(file, () => {}, countingPrivateFiles()).value.homeDeviceId, 'after');
});

// 一次同步判权限 = 起一次 PowerShell。Windows 测试机实测最慢一次 1011.1 ms（win-batch-r1，整批 19 份一起跑），
// 上限按「最慢一次 × 1.5」＝ 1600 ms 定，每次判权限各自守这道线；守的是「在产品的 5 秒限时里正常回来」，不是设计停点。
const ACL_CALL_BUDGET_MS = 1600;

test('Windows cold startup reads measure real HubStore and PhoneServe ACL calls in a new Node process', {
  skip: process.platform !== 'win32' && 'HubStore constructor and PhoneServe.readConsent call ACL PowerShell only on win32',
}, t => {
  const h = hubFileFixture(t);
  h.store.save({ ...h.store.value, homeDeviceId: 'original' });
  fs.writeFileSync(path.join(h.dir, 'phone-serve.json'), JSON.stringify({ enabled: true, port: 3210 }), { mode: 0o600 });
  const code = String.raw`
    const childProcess = require('node:child_process');
    const path = require('node:path');
    const HubStore = require(path.join(process.argv[1], 'desktop/main/HubStore'));
    const PhoneServe = require(path.join(process.argv[1], 'desktop/main/PhoneServe'));
    const userData = process.argv[2];
    const metrics = { HubStore: { calls: 0, ms: 0 }, PhoneServe: { calls: 0, ms: 0 } };
    const spawnSync = childProcess.spawnSync;
    let active;
    childProcess.spawnSync = (...args) => {
      if (/powershell(?:\.exe)?$/i.test(args[0])) metrics[active].calls++;
      return spawnSync(...args);
    };
    const logs = [];
    active = 'HubStore';
    let start = performance.now();
    const hub = new HubStore(path.join(userData, 'hub.json'), message => logs.push(message));
    metrics.HubStore.ms = performance.now() - start;
    const serve = new PhoneServe({ userData, port: () => 3210 });
    active = 'PhoneServe';
    start = performance.now();
    const consent = serve.readConsent();
    metrics.PhoneServe.ms = performance.now() - start;
    console.log(JSON.stringify({ metrics, hubRead: hub.value.homeDeviceId === 'original',
      consentRead: consent?.port === 3210, permissionLogs: logs.length }));
  `;
  const result = childProcess.spawnSync(process.execPath, ['-e', code, path.resolve(__dirname, '..'), h.dir], {
    env: process.env, encoding: 'utf8', timeout: 15000, windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  const { metrics, hubRead, consentRead, permissionLogs } = JSON.parse(result.stdout);
  t.diagnostic(`Node true classes and PowerShell, cold-cache upper bound: HubStore ${metrics.HubStore.calls} calls / ${metrics.HubStore.ms.toFixed(1)} ms; PhoneServe ${metrics.PhoneServe.calls} calls / ${metrics.PhoneServe.ms.toFixed(1)} ms; permission logs ${permissionLogs}`);
  assert.equal(hubRead, true);
  assert.equal(consentRead, true);
  assert.equal(permissionLogs, 0);
  assert.equal(metrics.HubStore.calls, 1);
  assert.equal(metrics.PhoneServe.calls, 1);
  for (const [name, read] of [['HubStore', metrics.HubStore], ['PhoneServe', metrics.PhoneServe]]) {
    assert.ok(read.ms <= read.calls * ACL_CALL_BUDGET_MS,
      `cold startup ${name} synchronous ACL read took ${read.ms.toFixed(1)} ms over ${read.calls} PowerShell call(s); `
      + `limit ${ACL_CALL_BUDGET_MS} ms per call = ${read.calls * ACL_CALL_BUDGET_MS} ms, set as 1.5 x the slowest single call measured on this Windows machine `
      + '(1011.1 ms in the 19-file batch run) and rounded up, so there is still room at the measured pace; '
      + 'a per-machine upper bound for how slow one synchronous ACL read may be on this machine, not a design stop point');
  }
});
