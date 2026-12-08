const { test, assert } = require('./routes-helpers.cjs');
const { commandHome, commandMember, commandState } = require('./mouse-bodies-fixture.cjs');

test('device commands: the production empty handler registry returns unsupported', async t => {
  const h = await commandHome(t);
  const m = await commandMember(t, h, require('../src/lib/home-command-handlers'));
  const id = h.issue(m.device, {});
  m.ctx.homeBridge.start();
  await commandState(h, id, 'unsupported');
  assert.deepEqual(Object.keys(require('../src/lib/home-command-handlers')), []);
});
