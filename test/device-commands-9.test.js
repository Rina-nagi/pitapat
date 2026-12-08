const { test, assert, untilDone } = require('./routes-helpers.cjs');
const { commandHome, commandMember, commandState } = require('./mouse-bodies-fixture.cjs');

test('device commands: repulling a command in this same running backend neither executes nor receipts it again', async t => {
  const h = await commandHome(t);
  let runs = 0;
  let finish;
  const m = await commandMember(t, h, { probe: () => { runs++; return new Promise(resolve => { finish = resolve; }); } });
  const id = h.issue(m.device, { timeoutMs: 10000 });
  m.ctx.homeBridge.start();
  await untilDone(() => runs === 1, 'handler did not start');
  await m.ctx.homeBridge._pending(m.ctx.homeBridge.controller);
  await m.ctx.homeBridge.commands.poll(m.ctx.homeBridge.controller);
  assert.equal(runs, 1);
  assert.equal(h.ctx.deviceCommands.read(id).status, 'pulled');
  finish('once');
  assert.equal((await commandState(h, id, 'done')).result, 'once');
  assert.equal(runs, 1);
});
