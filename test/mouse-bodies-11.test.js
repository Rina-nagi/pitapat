'use strict';

const { assert, crypto, test } = require('./routes-helpers.cjs');
const fs = require('node:fs');
const { MOUSE, BODY, standalone } = require('./mouse-bodies-fixture.cjs');

test('mouse bodies: malformed registry warns once without blocking actual backend startup or overwriting the file', { timeout: 60000 }, async t => {
  const broken = '{坏掉的登记';
  const h = await standalone(t, broken);
  const listed = await h.call(h.server, 'GET', '/api/mouse-bodies');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.mice, []);
  assert.equal(fs.readFileSync(h.file, 'utf8'), broken, '读坏的原件保留');
  const output = h.server.output();
  assert.equal((`${output.stdout}\n${output.stderr}`.match(/鼠的身体登记读不了/g) || []).length, 1, '真实启动只warn一次');
  const key = (await h.call(h.server, 'POST', '/api/device-keys', { name: '坏登记现场', issueId: crypto.randomUUID() })).body.key;
  const pushed = await h.call(h.server, 'POST', '/api/group/roster', { device: 'device-b', entries: [BODY] }, key);
  assert.deepEqual(pushed.body.accepted, []);
  assert.equal(pushed.body.rejected[0].reason, 'taken', '降级后仍是未登记的单台规则');
  assert.equal((await h.call(h.server, 'POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-b' })).status, 500);
  assert.equal(fs.readFileSync(h.file, 'utf8'), broken, '下一次修改也不能盖坏原件');
});
