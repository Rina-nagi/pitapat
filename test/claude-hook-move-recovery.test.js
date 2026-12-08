'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const perms = require('./permission-fixture');
const validateManifest = require('../kit/core/hooks/validateManifest');
const { HOOK_JSON_LIMIT } = require('../src/lib/runners/claude-workspace-hooks');
const { fixture, SETTINGS, MANIFEST, SECRET, command, group, source, originals, backups,
  preview, move, assertOpaque } = require('./fixtures/claude-hook-move.cjs');

test('受保护路径真目录拒读引出lstat非ENOENT，409而非跳过软链检查', async t => {
  if (process.platform === 'win32') return t.skip(
    '原生探针 izfz3oqxc6yx：经 ssh 令牌拒目录 RA、目录 F、父目录 F，lstat 均成功；目录 F 的 readdir 为 EPERM，未构造出 lstat 拒读。',
  );
  const h = await fixture(t);
  h.json(SETTINGS, source({ Stop: [group('', command('move'))] }));
  const planned = await preview(h);
  const directory = h.file('.claude');
  const mode = fs.statSync(directory).mode & 0o777;
  const before = originals(h);
  const check = async target => {
    assert.throws(() => fs.lstatSync(target), error => ['EACCES', 'EPERM'].includes(error.code));
    const result = await move(h, planned.fingerprint);
    assert.equal(result.status, 409); assert.equal(result.body.code, 'symlink_refused'); assertOpaque(result.body);
  };
  await perms.restrictingAsync(directory, 0o000, mode, () => check(h.file(SETTINGS)));
  assert.deepEqual(originals(h), before); assert.deepEqual(backups(h), []);
});

test('清单第3行坏JSON预览字数不明null且POST409带行号，不假空清单', async t => {
  const h = await fixture(t);
  h.json(SETTINGS, source({ Stop: [group('', command('move'))] }));
  h.write(MANIFEST, `{\n "hooks": {\n ${SECRET}\n }\n}\n`);
  const before = originals(h), planned = await preview(h);
  assert.equal(planned.after.manifestChars, null);
  assert.ok(planned.after.limits.some(item => item.limit === HOOK_JSON_LIMIT)); assertOpaque(planned);
  const result = await move(h, planned.fingerprint);
  assert.equal(result.status, 409); assert.equal(result.body.code, 'manifest_invalid');
  assert.deepEqual(result.body.details, { line: 3 });
  assert.deepEqual(Object.keys(result.body).sort(), ['code', 'details', 'error']);
  assert.deepEqual(originals(h), before); assert.deepEqual(backups(h), []); assertOpaque(result.body);
});

test('写完清单源尚未清理的崩溃现场下次识别already，清源不重复加，不建恢复日志', async t => {
  const h = await fixture(t);
  const hooks = { Stop: [group('', command('same-after-crash'))] };
  h.json(SETTINGS, source(hooks)); h.json(MANIFEST, { hooks });
  const planned = await preview(h);
  assert.equal(planned.movable.length, 0); assert.equal(planned.already.length, 1);
  const result = await move(h, planned.fingerprint);
  assert.equal(result.status, 200);
  assert.equal(validateManifest(JSON.parse(fs.readFileSync(h.file(MANIFEST), 'utf8'))).supported.length, 1);
  const cleaned = JSON.parse(fs.readFileSync(h.file(SETTINGS), 'utf8'));
  assert.equal(Object.hasOwn(cleaned, 'hooks'), false);
  assert.deepEqual(fs.readdirSync(h.file('.mousecrew')), ['hooks-backup']);
});

test('备份名字撞名追加-2和-3，旧备份一个不改', async t => {
  const h = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-02T12:34:56Z') });
  h.json(SETTINGS, source({ Stop: [group('', command('first'))] }));
  h.write('.mousecrew/hooks-backup/settings.json.20261202-123456', 'keep-first');
  h.write('.mousecrew/hooks-backup/settings.json.20261202-123456-2', 'keep-second');
  const planned = await preview(h);
  const result = await move(h, planned.fingerprint);
  assert.equal(result.status, 200);
  assert.equal(result.body.backups[0].path, '.mousecrew/hooks-backup/settings.json.20261202-123456-3');
  assert.equal(fs.realpathSync(h.file(result.body.backups[0].path)), result.body.backups[0].absolutePath);
  assert.equal(fs.readFileSync(h.file('.mousecrew/hooks-backup/settings.json.20261202-123456'), 'utf8'), 'keep-first');
  assert.equal(fs.readFileSync(h.file('.mousecrew/hooks-backup/settings.json.20261202-123456-2'), 'utf8'), 'keep-second');
});
