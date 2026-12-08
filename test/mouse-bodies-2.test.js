'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const { MOUSE, home } = require('./mouse-bodies-fixture.cjs');

for (const [label, mouse, device] of [
  ['unknown mouse', 'missing-mouse', 'device-b'],
  ['device not a member', MOUSE, 'not-member'],
  ['the original member device', MOUSE, 'device-a'],
]) {
  test(`mouse bodies: adding ${label} is 409 and does not register`, async t => {
    const h = await home(t, 'member');
    assert.equal((await h.add()).status, 200);
    const before = (await h.call('GET', '/api/mouse-bodies')).body;
    const reply = await h.add(mouse, device);
    assert.equal(reply.status, 409);
    assert.ok(reply.body.error.length > 3);
    assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body, before);
  });
}
