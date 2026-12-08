const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DeviceLink = require('../src/lib/device-link');
const codec = require('../src/lib/device-link-code');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-link-failure-'));
  t.after(() => { fs.chmodSync(dir, 0o700); fs.rmSync(dir, { recursive: true, force: true }); });
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined;
  const link = new DeviceLink({ directory: dir, privateFiles, deviceKeys: { list: () => [] },
    pairing: { isCurrent: () => false }, fetch: async url => url.endsWith('/api/group-names')
      ? { ok: false } : { ok: true, status: 200, json: async () => ({
        device: { id: 'device-id', name: 'member', key: 'a'.repeat(43) }, viewKey: 'b'.repeat(43),
      }) } });
  return { dir, link, code: codec.encode('http://localhost:1234', 'c'.repeat(24), '主设备') };
}

for (const kind of ['key', 'record', 'config']) {
  test(`actual ${kind} write refusal rolls back all earlier files`, async t => {
    const h = fixture(t);
    const originalOpen = fs.openSync;
    const originalAssert = h.link.privateFiles?.assert;
    let refused = false, configPresentAtFailure = null;
    if (process.platform === 'win32') {
      h.link.privateFiles.assert = function (file) {
        if (file === h.link.files[kind]) {
          refused = true; configPresentAtFailure = fs.existsSync(h.link.files.config);
          throw new Error('private file refused');
        }
        return originalAssert.call(this, file);
      };
    } else {
      fs.openSync = function (file, flags, ...args) {
        if (file !== h.link.files[kind] || flags !== 'wx') return originalOpen.call(this, file, flags, ...args);
        configPresentAtFailure = fs.existsSync(h.link.files.config);
        fs.chmodSync(h.dir, 0o500);
        try { return originalOpen.call(this, file, flags, ...args); }
        catch (error) { refused = error.code === 'EACCES'; throw error; }
        finally { fs.chmodSync(h.dir, 0o700); }
      };
    }
    try { await assert.rejects(h.link.join(h.code, 'member'), { code: 'write_failed', file: kind }); }
    finally {
      fs.openSync = originalOpen;
      if (originalAssert) h.link.privateFiles.assert = originalAssert;
    }
    assert.equal(refused, true);
    if (kind !== 'config') assert.equal(configPresentAtFailure, false);
    assert.deepEqual(fs.readdirSync(h.dir), []);
    assert.equal(fs.existsSync(h.link.files.config), false);
  });
}

test('Windows real private-file gate accepts private join files and refuses a public directory', {
  skip: process.platform !== 'win32',
}, async t => {
  const WindowsPrivateFiles = require('../kit/core/private-file/WindowsPrivateFiles');
  const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device-link-acl-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateFiles = new WindowsPrivateFiles();
  const acl = new WindowsAclFixture();
  const create = name => {
    const directory = path.join(root, name);
    privateFiles.createDirectory(directory);
    const link = new DeviceLink({ directory, deviceKeys: { list: () => [] }, pairing: { isCurrent: () => false },
      fetch: async url => url.endsWith('/api/group-names') ? { ok: false } : { ok: true, status: 200,
        json: async () => ({ device: { id: 'id', name: 'member', key: 'a'.repeat(43) }, viewKey: 'b'.repeat(43) }) } });
    return { directory, link };
  };
  const code = codec.encode('http://localhost:1234', 'c'.repeat(24), '主设备');
  const safe = create('safe');
  assert.equal((await safe.link.join(code, 'member')).needsRestart, true);
  for (const file of Object.values(safe.link.files)) privateFiles.assert(file);
  acl.grantRead(safe.link.files.config, 'S-1-5-32-545');
  safe.link.privateFiles = new WindowsPrivateFiles();
  assert.throws(() => safe.link.status(), { code: 'files_changed' });
  await assert.rejects(safe.link.leave(), { code: 'files_changed' });
  const unsafe = create('unsafe');
  acl.grantRead(unsafe.directory, 'S-1-5-32-545');
  unsafe.link.privateFiles = new WindowsPrivateFiles();
  await assert.rejects(unsafe.link.join(code, 'member'), { code: 'write_failed', file: 'key' });
  assert.deepEqual(fs.readdirSync(unsafe.directory), []);
});

for (const kind of ['config', 'key']) {
  for (const action of ['join', 'leave', 'status']) {
    test(`Windows public hand-written ${kind} ${action} does not read or change the file`, {
      skip: process.platform !== 'win32',
    }, async t => {
      const WindowsPrivateFiles = require('../kit/core/private-file/WindowsPrivateFiles');
      const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device-link-manual-acl-'));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const privateFiles = new WindowsPrivateFiles();
      const directory = path.join(root, 'data');
      privateFiles.createDirectory(directory);
      let calls = 0;
      const link = new DeviceLink({ directory, privateFiles, deviceKeys: { list: () => [] },
        pairing: { isCurrent: () => false }, fetch: async () => { calls++; throw new Error('unexpected network'); } });
      const file = link.files[kind];
      fs.writeFileSync(file, 'hand-written');
      privateFiles.assert(file);
      new WindowsAclFixture().grantRead(file, 'S-1-5-32-545');
      assert.throws(() => privateFiles.assert(file));
      const read = fs.readFileSync;
      fs.readFileSync = function(value, ...args) {
        if (value === file) throw new Error('unexpected file read');
        return read.call(this, value, ...args);
      };
      try {
        if (action === 'join') {
          const code = codec.encode('http://localhost:1234', 'c'.repeat(24), '主设备');
          await assert.rejects(link.join(code, 'member'), { code: kind === 'config' ? 'already_configured' : 'existing_key' });
        } else if (action === 'leave' && kind === 'config') await assert.rejects(link.leave(), { code: 'files_changed' });
        else if (action === 'leave') assert.deepEqual(await link.leave(), { linked: false, needsRestart: false });
        else assert.equal(link.status().linked, false);
      } finally { fs.readFileSync = read; }
      assert.equal(calls, 0);
      assert.equal(fs.readFileSync(file, 'utf8'), 'hand-written');
      assert.throws(() => privateFiles.assert(file));
      assert.deepEqual(fs.readdirSync(directory), [path.basename(file)]);
    });
  }
}

test('leave removes config first and a later failure can be resumed', async t => {
  const h = fixture(t);
  await h.link.join(h.code, 'member');
  assert.equal(JSON.parse(fs.readFileSync(h.link.files.config, 'utf8')).group.name, '工单群');
  const originalUnlink = fs.unlinkSync;
  const removed = [];
  fs.unlinkSync = function (file) {
    removed.push(file);
    if (file === h.link.files.key) throw Object.assign(new Error('EACCES private path'), { code: 'EACCES' });
    return originalUnlink.call(this, file);
  };
  try { await assert.rejects(h.link.leave(), { code: 'delete_failed', file: 'key', message: 'delete_failed' }); }
  finally { fs.unlinkSync = originalUnlink; }
  assert.deepEqual(removed, [h.link.files.config, h.link.files.key]);
  assert.equal(fs.existsSync(h.link.files.config), false);
  assert.equal(fs.existsSync(h.link.files.record), true);
  assert.equal((await h.link.leave()).needsRestart, true);
  assert.deepEqual(fs.readdirSync(h.dir), []);
});
