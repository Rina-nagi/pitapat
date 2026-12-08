'use strict';

const { assert, crypto, test } = require('./routes-helpers.cjs');
const { startServer } = require('./server-cli-fixture.cjs');
const { MOUSE, BODY, standalone } = require('./mouse-bodies-fixture.cjs');

test('mouse bodies: actual backend stop and restart preserves registration and accepts body repush', { timeout: 120000 }, async t => {
  const h = await standalone(t, null);
  const key = (await h.call(h.server, 'POST', '/api/device-keys', { name: '重启身体', issueId: crypto.randomUUID() })).body.key;
  assert.equal((await h.call(h.server, 'POST', '/api/group/roster', { device: 'device-b', entries: [] }, key)).status, 200);
  const added = await h.call(h.server, 'POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-b' });
  assert.equal(added.status, 200);
  assert.deepEqual((await h.call(h.server, 'POST', '/api/group/roster', { device: 'device-b', entries: [BODY] }, key)).body.accepted, [BODY.id]);
  assert.ok((await h.call(h.server, 'GET', '/api/roster?group=app')).body.roster.some(row => row.id === BODY.id));
  await h.server.stop();
  assert.notEqual(h.server.child.exitCode, null, '第一份后台确实已停');
  const restarted = await startServer(t, h.fakeHome, h.dataDir);
  assert.notEqual(restarted.child.pid, h.server.child.pid, '真正换了一份进程');
  assert.deepEqual((await h.call(restarted, 'GET', '/api/mouse-bodies')).body.mice, [added.body.mouse]);
  assert.ok(!(await h.call(restarted, 'GET', '/api/roster?group=app')).body.roster.some(row => row.id === BODY.id));
  const pushed = await h.call(restarted, 'POST', '/api/group/roster', { device: 'device-b', entries: [BODY] }, key);
  assert.deepEqual(pushed.body, { ok: true, accepted: [BODY.id], rejected: [], origins: { [MOUSE]: added.body.mouse.origin } });
  assert.ok((await h.call(restarted, 'GET', '/api/roster?group=app')).body.roster.some(row => row.id === BODY.id));
});
