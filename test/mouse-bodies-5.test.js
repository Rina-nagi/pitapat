'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const { BODY, home } = require('./mouse-bodies-fixture.cjs');

for (const [label, patch] of [
  ['another mouse name', { name: '杏' }],
  ['a local window id', { id: 'local-m' }],
]) {
  test(`mouse bodies: registration cannot exempt ${label}`, async t => {
    const h = await home(t, 'local');
    assert.equal((await h.add()).status, 200);
    const good = await h.push('device-b', [BODY], h.b.key);
    assert.deepEqual(good.body.accepted, [BODY.id], '先证明登记豁免在真实推送中生效');
    const entry = { ...BODY, ...patch };
    const bad = await h.push('device-b', [entry], h.b.key);
    assert.deepEqual(bad.body.accepted, []);
    assert.equal(bad.body.rejected[0].id, entry.id);
    assert.equal(bad.body.rejected[0].reason, 'taken');
    assert.ok(!(await h.call('GET', '/api/roster?group=app')).body.roster.some(row => row.id === BODY.id));
  });
}

test('mouse bodies: unregistered device keeps its name rejection, registering is what changes it', async t => {
  const h = await home(t, 'local');
  const rejected = await h.push('device-b', [BODY], h.b.key);
  assert.deepEqual(rejected.body.accepted, []);
  assert.equal(rejected.body.rejected[0].reason, 'taken');
  assert.ok(!(await h.call('GET', '/api/roster?group=app')).body.roster.some(row => row.id === BODY.id));
  assert.equal((await h.add()).status, 200);
  assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, [BODY.id]);
});
