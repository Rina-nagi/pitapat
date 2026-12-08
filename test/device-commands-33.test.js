const { test, assert } = require('./routes-helpers.cjs');
const { commandHome, commandMember, commandState } = require('./mouse-bodies-fixture.cjs');

test('device commands: timeout replies immediately but polling cannot pull the next command until handler cleanup finishes', async t => {
  for (const delayedCleanup of [false, true]) {
    let releaseCleanup;
    const cleanup = new Promise(resolve => { releaseCleanup = resolve; });
    let firstFinished = false;
    let secondEntered = false;
    t.after(() => releaseCleanup());
    const h = await commandHome(t);
    const m = await commandMember(t, h, { probe: async (params, { signal }) => {
      if (params.step === 'second') {
        secondEntered = true;
        return { completed: 'second' };
      }
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      if (delayedCleanup) await cleanup;
      firstFinished = true;
      return { completed: 'first' };
    } });
    const first = h.issue(m.device, { params: { step: 'first' } });
    const second = h.issue(m.device, { params: { step: 'second' } });
    m.ctx.homeBridge.start();
    assert.equal((await commandState(h, first, 'failed')).reason, 'timeout');
    if (delayedCleanup) {
      await m.ctx.homeBridge.commands.poll(m.ctx.homeBridge.controller);
      await new Promise(resolve => setTimeout(resolve, 600));
      const waiting = h.ctx.deviceCommands.read(second);
      assert.equal(waiting.status, 'waiting');
      assert.equal(waiting.pulledAt, null);
      assert.equal(secondEntered, false);
      assert.equal(firstFinished, false);
    }
    releaseCleanup();
    const done = await commandState(h, second, 'done');
    assert.equal(firstFinished, true);
    assert.equal(secondEntered, true);
    assert.ok(Number.isFinite(done.pulledAt));
    assert.deepEqual(done.result, { completed: 'second' });
  }
});
