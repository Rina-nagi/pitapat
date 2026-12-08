const { test, assert } = require('./routes-helpers.cjs');
const { commandHome, commandMember, commandState } = require('./mouse-bodies-fixture.cjs');

test('device commands: a thrown handler code becomes failed and the reason is clipped to five hundred characters', async t => {
  const h = await commandHome(t);
  const m = await commandMember(t, h, { probe: async () => { throw Object.assign(new Error('not-the-code'), { code: '字'.repeat(501) }); } });
  const id = h.issue(m.device, {});
  m.ctx.homeBridge.start();
  const row = await commandState(h, id, 'failed');
  assert.equal(row.reason, '字'.repeat(500));
});
