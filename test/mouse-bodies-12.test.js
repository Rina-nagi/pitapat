'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const { BODY, ORIGIN, home } = require('./mouse-bodies-fixture.cjs');

test('mouse bodies: C-014 deleting member body leaves the original member able to repush', async t => {
  const h = await home(t, 'member');
  assert.equal((await h.add()).status, 200);
  assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, [BODY.id]);
  assert.equal((await h.remove()).status, 200);
  const original = await h.push('device-a', [ORIGIN], h.a.key);
  assert.deepEqual(original.body.accepted, [ORIGIN.id], '删掉的是B，不能让旧B绑定把A挡掉');
  assert.deepEqual(original.body.rejected, []);
  const roster = (await h.call('GET', '/api/roster?group=app')).body.roster;
  assert.ok(roster.some(row => row.id === ORIGIN.id), '原居A仍在名册');
  assert.ok(!roster.some(row => row.id === BODY.id), '只撤B的M窗');
});
