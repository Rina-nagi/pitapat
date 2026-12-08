const { test, assert } = require('./routes-helpers.cjs');
const { commandHome, commandMember, commandState } = require('./mouse-bodies-fixture.cjs');

test('device commands: after one receipt the next command is pulled immediately rather than waiting fifteen seconds', async t => {
  const h = await commandHome(t);
  const order = [];
  const m = await commandMember(t, h, { probe: async value => { order.push(value); return value; } });
  const first = h.issue(m.device, { params: 1 });
  const second = h.issue(m.device, { params: 2 });
  m.ctx.homeBridge.start();
  await commandState(h, first, 'done');
  await commandState(h, second, 'done');
  assert.deepEqual(order, [1, 2]);
});
