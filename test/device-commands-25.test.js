const { test, assert, untilDone } = require('./routes-helpers.cjs');
const { commandHome, commandMember, commandState } = require('./mouse-bodies-fixture.cjs');

test('device commands: timeout aborts the handler and returns failed timeout', async t => {
  const h = await commandHome(t);
  let aborted = false;
  const m = await commandMember(t, h, { probe: async (params, { signal }) => {
    return new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve('too-late'); }, { once: true }));
  } });
  const id = h.issue(m.device, {});
  m.ctx.homeBridge.start();
  const row = await commandState(h, id, 'failed');
  assert.equal(row.reason, 'timeout');
  await untilDone(() => aborted, 'timed-out handler did not receive abort');
});
