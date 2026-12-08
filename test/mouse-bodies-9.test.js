'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const fs = require('node:fs');
const path = require('node:path');
const DeviceKeyStore = require('../src/lib/device-keys');
const { MOUSE, BODY, home } = require('./mouse-bodies-fixture.cjs');

test('mouse bodies: failed atomic add and delete leave registration and live body unchanged', async t => {
  const h = await home(t, 'local');
  assert.equal((await h.add()).status, 200);
  assert.deepEqual((await h.push('device-a', [], h.a.key)).body.accepted, []);
  assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, [BODY.id]);
  const before = (await h.call('GET', '/api/mouse-bodies')).body;
  const keys = new DeviceKeyStore({ file: path.join(h.dir, 'device-keys.json') });
  assert.ok(keys.bindings().find(row => row.id === h.b.id).binding.entries.some(entry => entry.mouse === MOUSE));
  const file = path.join(h.dir, 'mouse-bodies.json');
  const original = fs.readFileSync(file, 'utf8');
  fs.renameSync(file, `${file}.saved`);
  fs.mkdirSync(file);
  try {
    await t.test('add is 500 before mutating memory', async () => {
      const reply = await h.add(MOUSE, 'device-a');
      assert.equal(reply.status, 500);
      assert.match(reply.body.error, /没有生效/);
      assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body, before);
    });
    await t.test('delete is 500 before revoking live windows', async () => {
      const reply = await h.remove();
      assert.equal(reply.status, 500);
      assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body, before);
      assert.ok((await h.call('GET', '/api/roster?group=app')).body.roster.some(row => row.id === BODY.id));
      assert.ok(!keys.bindings().find(row => row.id === h.b.id).binding.entries.some(entry => entry.mouse === MOUSE), 'C-016登记保存失败时只少授权、不补写');
      assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, [BODY.id], '登记仍在，身体重新推名册照收');
      assert.ok(keys.bindings().find(row => row.id === h.b.id).binding.entries.some(entry => entry.mouse === MOUSE));
    });
  } finally {
    fs.rmdirSync(file);
    fs.renameSync(`${file}.saved`, file);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), original, '磁盘旧登记也保留');
});
