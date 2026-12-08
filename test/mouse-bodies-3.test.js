'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const { MOUSE, home } = require('./mouse-bodies-fixture.cjs');

for (const kind of ['scoped', 'device', 'phone']) {
  test(`mouse bodies: ${kind} key cannot add, delete or list through real authentication`, async t => {
    const h = await home(t, 'local');
    assert.equal((await h.add()).status, 200);
    const before = (await h.call('GET', '/api/mouse-bodies')).body;
    let token = h.b.key;
    if (kind === 'scoped') token = h.ctx.scopedTokens.create('local-m');
    if (kind === 'phone') token = h.ctx.phoneKeys.pair(h.ctx.phoneKeys.createCode().code, '身体测试手机').token;
    for (const [method, url, body] of [
      ['GET', '/api/mouse-bodies', undefined],
      ['POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-b' }],
      ['DELETE', `/api/mouse-bodies/${MOUSE}/device-b`, undefined],
    ]) assert.equal((await h.call(method, url, body, { token })).status, 403, `${kind} ${method}`);
    assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body, before, '拒绝后登记未变');
  });
}
