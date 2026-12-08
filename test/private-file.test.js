const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const isPrivateAcl = require('../kit/core/private-file/isPrivateAcl');
const WindowsPrivateFiles = require('../kit/core/private-file/WindowsPrivateFiles');
const parseWindowsAcl = require('../kit/core/private-file/parseWindowsAcl');
const runWindowsAcl = require('../kit/core/private-file/runWindowsAcl');

const self = 'S-1-5-21-3289802278-1561746829-1498425070-500';
function facts() {
  return {
    currentSid: self, ownerSid: self, daclPresent: true, protected: true, rawAceCount: 3,
    rules: ['S-1-5-18', 'S-1-5-32-544', self].map(sid => ({
      sid, rights: 'FullControl', mask: 2032127, type: 'Allow', inherited: false, inheritance: 'None', propagation: 'None',
    })),
  };
}
function protocol(file, value = facts()) {
  return ['VERSION\t1', `FILE\t${Buffer.from(file, 'utf8').toString('base64')}`,
    `CURRENT\t${value.currentSid}`, `OWNER\t${value.ownerSid}`, `DACL\t${value.daclPresent ? 'True' : 'False'}`,
    `PROTECTED\t${value.protected ? 'True' : 'False'}`, `COUNT\t${value.rawAceCount}`,
    ...value.rules.map(rule => ['ACE', rule.type, rule.sid, rule.mask, rule.inherited ? 'True' : 'False', rule.inheritance, rule.propagation, rule.rights].join('\t')), 'END', ''].join('\r\n');
}

test('protectFile reads back an exact file ACL and rechecks through the existing reader', () => {
  const calls = [];
  const value = cached();
  value.files.run = (operation, paths) => {
    calls.push(operation);
    return paths.map(() => facts());
  };
  value.files.protectFile('hub.json');
  value.files.assert('hub.json');
  assert.deepEqual(calls, ['protect-file', 'read']);
});

for (const [label, change] of [
  ['not protected', value => { value.protected = false; }],
  ['missing trusted SID', value => { value.rules[0].sid = self; }],
  ['not FullControl', value => { value.rules[0].mask = 1179817; }],
  ['inherited ACE', value => { value.rules[0].inherited = true; }],
  ['child inheritance', value => { value.rules[0].inheritance = 'ObjectInherit'; }],
  ['propagation', value => { value.rules[0].propagation = 'InheritOnly'; }],
]) {
  test(`protectFile rejects readback with ${label}`, () => {
    const value = cached();
    value.files.run = () => {
      const result = facts();
      change(result);
      return [result];
    };
    assert.throws(() => value.files.protectFile('hub.json'), { code: 'PRIVATE_FILE_UNSAFE' });
    assert.equal(value.files.cache.size, 0);
  });
}

test('protectFile tool failure remains unknown and does not cache a decision', () => {
  const value = cached();
  value.files.run = () => { throw new Error('forced protect-file failure'); };
  assert.throws(() => value.files.protectFile('hub.json'), { code: 'PRIVATE_FILE_UNKNOWN' });
  assert.equal(value.files.cache.size, 0);
});

test('protectFile does not accept an unsafe recheck after a valid repair readback', () => {
  const value = cached();
  value.files.run = operation => {
    const result = facts();
    if (operation === 'read') result.ownerSid = 'S-1-5-32-545';
    return [result];
  };
  assert.throws(() => value.files.protectFile('hub.json'), { code: 'PRIVATE_FILE_UNSAFE' });
});

test('explicit and inherited three-SID ACLs are safe', () => {
  const value = facts();
  assert.equal(isPrivateAcl(value), true);
  value.protected = false;
  value.ownerSid = 'S-1-5-32-544';
  value.rules.forEach(rule => { rule.inherited = true; });
  assert.equal(isPrivateAcl(value), true);
});

for (const [label, change] of [
  ['Users', value => { value.rules.push({ ...value.rules[0], sid: 'S-1-5-32-545' }); value.rawAceCount++; }],
  ['Everyone', value => { value.rules[0].sid = 'S-1-1-0'; }],
  ['Authenticated Users', value => { value.rules[0].sid = 'S-1-5-11'; }],
  ['CREATOR OWNER inherit-only', value => { Object.assign(value.rules[0], { sid: 'S-1-3-0', inheritance: 'ObjectInherit', propagation: 'InheritOnly' }); }],
  ['another user SID', value => { value.rules[0].sid = self.replace(/500$/, '1001'); }],
  ['Deny', value => { value.rules[0].type = 'Deny'; }],
  ['unknown ACE type', value => { value.rawAceCount++; }],
  ['null DACL', value => { value.daclPresent = false; value.rules = []; value.rawAceCount = 0; }],
  ['another owner', value => { value.ownerSid = 'S-1-5-32-545'; }],
  ['no current-user Allow', value => { value.rules.pop(); value.rawAceCount--; }],
  ['missing facts field', value => { delete value.ownerSid; }],
  ['unreadable ACE facts', value => { delete value.rules[0].inherited; }],
]) {
  test(`private ACL refuses ${label}`, () => {
    const value = facts();
    change(value);
    assert.equal(isPrivateAcl(value), false);
  });
}

function cached() {
  let calls = 0;
  const stat = { dev: 1n, ino: 9007199254740992n, size: 23n, mtimeNs: 100n, ctimeNs: 101n };
  const files = new WindowsPrivateFiles({
    stat: (_file, options) => { assert.deepEqual(options, { bigint: true }); return stat; },
    run: (operation, paths) => { assert.equal(operation, 'read'); calls++; return paths.map(() => facts()); },
  });
  return { files, stat, calls: () => calls };
}

test('an unchanged identity is checked once and missing files are read together', () => {
  const value = cached();
  value.files.assertMany(['key-a', 'key-b']);
  for (let index = 0; index < 5; index++) value.files.assert('key-a');
  assert.equal(value.calls(), 1);
});
for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) {
  test(`changing ${field} rechecks the ACL without losing bigint precision`, () => {
    const value = cached();
    value.files.assert('key-a');
    value.stat[field]++;
    value.files.assert('key-a');
    assert.equal(value.calls(), 2);
  });
}
test('changing the absolute path rechecks the ACL', () => {
  const value = cached();
  value.files.assert('key-a');
  value.files.assert('key-b');
  assert.equal(value.calls(), 2);
});
test('a tool failure is not cached and the next call checks again', () => {
  let attempts = 0;
  const value = cached();
  value.files.run = () => {
    if (++attempts === 1) throw new Error('tool failed');
    return [facts()];
  };
  assert.throws(() => value.files.assert('key-a'), { code: 'PRIVATE_FILE_UNKNOWN' });
  value.files.assert('key-a');
  assert.equal(attempts, 2);
});
test('an identity change during the ACL read is unknown and is not cached', () => {
  const value = cached();
  const run = value.files.run;
  value.files.run = (...args) => {
    const result = run(...args);
    if (value.calls() === 1) value.stat.ctimeNs++;
    return result;
  };
  assert.throws(() => value.files.assert('key-a'), { code: 'PRIVATE_FILE_UNKNOWN' });
  assert.equal(value.files.cache.size, 0);
  value.files.assert('key-a');
  assert.equal(value.calls(), 2);
  value.files.assert('key-a');
  assert.equal(value.calls(), 2);
});
test('a tool response for another file is unknown and is not cached', () => {
  const value = cached();
  let attempts = 0;
  value.files.run = (_operation, paths) => parseWindowsAcl(protocol(++attempts === 1 ? path.resolve('key-b') : paths[0]), paths);
  assert.throws(() => value.files.assert('key-a'), { code: 'PRIVATE_FILE_UNKNOWN' });
  assert.equal(value.files.cache.size, 0);
  value.files.assert('key-a');
  assert.equal(attempts, 2);
  value.files.assert('key-a');
  assert.equal(attempts, 2);
});
test('a directory already present is neither judged nor protected by startup creation', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-create-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = new WindowsPrivateFiles({ run: () => { assert.fail('existing directory must not invoke ACL tool'); } });
  assert.equal(files.createDirectory(root), false);
});

test('PowerShell uses the absolute SystemRoot path despite a fake executable on PATH', t => {
  const file = 'C:\\keys\\quote \' $ 中文.json';
  const fakeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-powershell-'));
  fs.writeFileSync(path.join(fakeDirectory, 'powershell.exe'), 'not the system PowerShell');
  t.after(() => fs.rmSync(fakeDirectory, { recursive: true, force: true }));
  t.mock.method(childProcess, 'spawnSync', (executable, args, options) => {
    assert.equal(executable, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
    assert.equal(Buffer.from(args[3], 'base64').toString('utf16le').includes(file), false);
    assert.equal(options.env.MOUSECREW_PRIVATE_PATHS, Buffer.from(file, 'utf8').toString('base64'));
    assert.equal(options.timeout, 20000);
    assert.equal(options.killSignal, 'SIGKILL');
    assert.equal(options.shell, undefined);
    return { status: 0, stdout: protocol(file), signal: null };
  });
  assert.equal(isPrivateAcl(runWindowsAcl('read', [file], { SystemRoot: 'C:\\Windows', PATH: fakeDirectory })[0]), true);
});
test('truncated or malformed tool output is rejected rather than treated as a safe ACL', () => {
  const file = 'C:\\keys\\key.json';
  const output = protocol(file);
  assert.throws(() => parseWindowsAcl(output.replace('END\r\n', ''), [file]));
  assert.throws(() => parseWindowsAcl(output.replace('DACL\tTrue', 'DACL\tbroken'), [file]));
  assert.throws(() => parseWindowsAcl(output.replace('END\r\n', 'END\t\r\n'), [file]));
});
