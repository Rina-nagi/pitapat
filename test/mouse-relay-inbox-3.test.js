'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mixedRig, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

for (const mode of ['empty', 'error']) {
  test(`mixed group ${mode} refresh delivers closed first and recovers only the held mouse once`, async t => {
    const { h, bridge, got, send } = await mixedRig(t);
    const before = bridge.observation.received, controller = bridge.controller, warnings = [];
    const say = bridge.observation.say;
    t.mock.method(bridge.observation, 'say', (...args) => { if (args[0] === 'warn') warnings.push(args[1]); return say(...args); });
    const gate = Promise.withResolvers();
    t.after(() => gate.resolve(null));
    const refresh = t.mock.method(bridge.rosterPush, 'refresh', () => gate.promise);
    const marker = `MIXED-${mode}`, { row, key } = await send(marker);
    await untilDone(() => bridge.inbox.queued > 0, 'the enabled mouse waits on the real inbox receive');
    bridge.inbox.history([row]);
    bridge.delivery.tick();
    await untilDone(() => got(marker).includes('z-other'), 'closed mouse reaches real stdin before the unrelated refresh settles');
    assert.deepEqual(got(marker), ['z-other']);
    assert.equal(bridge.inbox.groupSeen.has(key), false);
    await h.reply('z-other');
    if (mode === 'error') gate.reject(Object.assign(new Error('roster unavailable'), { code: 'roster_unavailable' }));
    else gate.resolve(null);
    await bridge.inbox.queue;
    assert.equal(bridge.connected, true, 'a per-mouse refresh failure must not disconnect already accepted recipients');
    assert.equal(bridge.controller, controller);
    assert.equal(bridge.inbox.groupSeen.has(key), false);
    bridge.inbox.history([row]);
    await bridge.inbox.queue;
    assert.equal(warnings.length, 2, 'every held attempt logs the enabled mouse and reason');
    for (const warning of warnings) assert.match(warning, /mouse-m.*刷新失败/);
    assert.deepEqual(got(marker), ['z-other'], 'failed retries never repeat the closed mouse');
    refresh.mock.restore();
    bridge.inbox.history([row]);
    await bridge.inbox.queue;
    bridge.delivery.tick();
    await untilDone(() => got(marker).includes('b1') && !bridge.delivery.hasPending('b1')
      && !bridge.delivery.hasPending('z-other'), 'recovered targets have really started and left the original queue');
    assert.deepEqual(got(marker), ['b1', 'z-other'], 'recovery skips the already delivered closed mouse');
    assert.equal(bridge.inbox.groupSeen.has(key), true);
    assert.equal(bridge.observation.received, before + 1, 'one message is observed once across partial recovery');
    assert.equal(bridge.group.snapshot().messages.filter(row => row.content.includes(marker)).length, 1, 'the group displays the line once');
    bridge.inbox.history([row]);
    await bridge.inbox.queue;
    assert.deepEqual(got(marker), ['b1', 'z-other']);
    await h.reply('b1');
  });
}
