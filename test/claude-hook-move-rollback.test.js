'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const perms = require('./permission-fixture');
const { fixture, SETTINGS, LOCAL, MANIFEST, command, group, source, originals, backups, sameFile,
  preview, move, assertOpaque } = require('./fixtures/claude-hook-move.cjs');

test('备份真权限写不进500backup_failed，原件不动；后续备份写失败不清已写那份', async t => {
  const h = await fixture(t);
  h.json(SETTINGS, source({ Stop: [group('', command('move'))] })); h.json(MANIFEST, { hooks: {} });
  const directory = h.file('.mousecrew/hooks-backup'); fs.mkdirSync(directory, { recursive: true });
  const before = originals(h), planned = await preview(h);
  const mode = fs.statSync(directory).mode & 0o777;
  await perms.restrictingAsync(directory, 0o555, mode, async () => {
    assert.throws(() => fs.writeFileSync(path.join(directory, 'write-proof'), 'no'), error => ['EACCES', 'EPERM'].includes(error.code));
    const result = await move(h, planned.fingerprint);
    assert.equal(result.status, 500); assert.equal(result.body.code, 'backup_failed');
    assert.deepEqual(originals(h), before); assertOpaque(result.body);
  });
  let written = 0;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (sameFile(path.dirname(to), directory) && ++written === 2) throw Object.assign(new Error('fixture EIO'), { code: 'EIO' });
    return rename(from, to);
  });
  const partial = await move(h, planned.fingerprint);
  assert.equal(partial.status, 500); assert.equal(partial.body.code, 'backup_failed');
  assert.deepEqual(originals(h), before); assert.equal(backups(h).length, 1);
  assert.deepEqual(fs.readFileSync(path.join(directory, backups(h)[0])), before[MANIFEST].bytes);
});

test('清单写失败源不动，500rolled_back且原清单字节与权限恢复', async t => {
  const h = await fixture(t);
  h.json(SETTINGS, source({ Stop: [group('', command('move'))] })); h.json(MANIFEST, { hooks: {} });
  const before = originals(h), planned = await preview(h);
  const rename = fs.renameSync; let failed = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!failed && sameFile(to, h.file(MANIFEST))) { failed = true; throw Object.assign(new Error('fixture EIO'), { code: 'EIO' }); }
    return rename(from, to);
  });
  const result = await move(h, planned.fingerprint);
  assert.ok(failed); assert.equal(result.status, 500); assert.equal(result.body.code, 'rolled_back');
  assert.deepEqual(originals(h), before); assert.equal(backups(h).length, 2);
});

test('第二源写失败回滚已改第一源和清单，原清单缺失就删本次新建文件，备份保留', async t => {
  const h = await fixture(t);
  h.json(SETTINGS, source({ Stop: [group('', command('first'))] }));
  h.json(LOCAL, source({ Stop: [group('', command('second'))] }));
  const before = originals(h), planned = await preview(h);
  const rename = fs.renameSync; let failed = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!failed && sameFile(to, h.file(LOCAL))) { failed = true; throw Object.assign(new Error('fixture EIO'), { code: 'EIO' }); }
    return rename(from, to);
  });
  const result = await move(h, planned.fingerprint);
  assert.ok(failed); assert.equal(result.status, 500); assert.equal(result.body.code, 'rolled_back');
  assert.deepEqual(originals(h), before); assert.equal(backups(h).length, 2);
});

test('回滚本身失败500restore_failed，逐份给实际还在的备份绝对路径且不泄漏源其它键', async t => {
  const h = await fixture(t);
  h.json(SETTINGS, source({ Stop: [group('', command('first'))] }));
  h.json(LOCAL, source({ Stop: [group('', command('second'))] })); h.json(MANIFEST, { hooks: {} });
  const before = originals(h), planned = await preview(h);
  const rename = fs.renameSync; let manifestWritten = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (sameFile(to, h.file(LOCAL)) || (sameFile(to, h.file(MANIFEST)) && manifestWritten)) {
      throw Object.assign(new Error('fixture EIO'), { code: 'EIO' });
    }
    const result = rename(from, to);
    if (sameFile(to, h.file(MANIFEST))) manifestWritten = true;
    return result;
  });
  const result = await move(h, planned.fingerprint);
  assert.equal(result.status, 500); assert.equal(result.body.code, 'restore_failed'); assertOpaque(result.body);
  assert.deepEqual(Object.keys(result.body).sort(), ['code', 'details', 'error']);
  assert.deepEqual(Object.keys(result.body.details), ['backups']);
  assert.equal(result.body.details.backups.length, 3);
  for (const backup of result.body.details.backups) {
    assert.ok(path.isAbsolute(backup.absolutePath));
    assert.equal(backup.path, `.mousecrew/hooks-backup/${path.basename(backup.absolutePath)}`);
    assert.equal(fs.realpathSync(h.file(backup.path)), backup.absolutePath);
    assert.deepEqual(fs.readFileSync(backup.absolutePath), before[backup.of].bytes);
  }
});
