'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mixedRig, direct, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

for (const mode of ['failure', 'timeout']) {
  test(`successive mixed calls with roster ${mode} deliver both closed messages before refresh settles`, async t => {
    const { h, bridge, got, send } = await mixedRig(t);
    const held = [], ingress = [], warnings = [];
    const app = h.home.ctx.app, handle = app.handle;
    const transport = t.mock.method(app, 'handle', function (request, response, next) {
      if (request.method !== 'POST' || request.url !== '/api/group/roster') return handle.call(this, request, response, next);
      request.resume();
      held.push(response);
    });
    const group = bridge.inbox.group;
    t.mock.method(bridge.inbox, 'group', event => {
      if (event.content?.includes(`SEQUENCE-${mode}`)) ingress.push(event.content);
      return group.call(bridge.inbox, event);
    });
    const say = bridge.observation.say;
    t.mock.method(bridge.observation, 'say', (...args) => {
      if (args[0] === 'warn') warnings.push(args[1]);
      return say(...args);
    });
    if (mode === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const first = `SEQUENCE-${mode}-ONE`, middle = `SEQUENCE-${mode}-DM`, second = `SEQUENCE-${mode}-TWO`;
      const rows = [await send(first)];
      await untilDone(() => held.length === 1 && got(first).includes('z-other'), 'first closed mouse starts while the real HTTP refresh is held');
      await h.reply('z-other');
      await direct(h, h.body, 'z-other', middle);
      await h.reply('z-other');
      rows.push(await send(second));
      await untilDone(() => ingress.some(text => text.includes(second)), 'the second real SSE enters the original inbox');
      await untilDone(() => got(second).includes('z-other'), 'second closed mouse starts before either unrelated refresh settles');
      assert.deepEqual(got(first), ['z-other']);
      assert.deepEqual(got(second), ['z-other']);
      assert.equal(warnings.length, 0, 'neither refresh has failed or timed out yet');
      assert.deepEqual(h.prompts.filter(row => row.id === 'z-other' && row.text.includes(`SEQUENCE-${mode}`))
        .map(row => row.text.match(/SEQUENCE-(?:failure|timeout)-(?:ONE|DM|TWO)/)[0]), [first, middle, second],
      'group and private messages keep this mouse arrival order');
      await h.reply('z-other');
      let settled = 0;
      while (warnings.length < 2) {
        await untilDone(() => held.length > settled, 'the original roster owner starts each queued HTTP refresh');
        const before = warnings.length, response = held[settled++];
        if (mode === 'timeout') t.mock.timers.tick(bridge.connection.timeoutMs + 1);
        else {
          response.writeHead(503, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: 'fixture_roster_unavailable' }));
        }
        await untilDone(() => held.length > settled || warnings.length > before,
          'the real roster queue advances through private-message presence and group refreshes');
      }
      await bridge.inbox.queue;
      if (mode === 'timeout') {
        await untilDone(() => held.every(response => response.destroyed), 'real HomeConnection timeouts close every held response');
        t.mock.timers.reset();
      }
      for (const { key } of rows) assert.equal(bridge.inbox.groupSeen.has(key), false);
      transport.mock.restore();
      bridge.inbox.history(rows.map(({ row }) => row));
      await bridge.inbox.queue;
      bridge.delivery.tick();
      await untilDone(() => got(first).includes('b1'), 'the enabled mouse receives its first held message after recovery');
      if (!got(second).includes('b1')) {
        await h.reply('b1');
        bridge.delivery.tick();
        await untilDone(() => got(second).includes('b1'), 'the enabled mouse receives its next held message in order');
      }
      assert.deepEqual(h.prompts.filter(row => row.id === 'b1').flatMap(row =>
        [...row.text.matchAll(/SEQUENCE-(?:failure|timeout)-(?:ONE|TWO)/g)].map(match => match[0])),
      [first, second], 'the enabled mouse receives both held messages in arrival order');
      for (const marker of [first, second]) {
        assert.deepEqual(got(marker), ['b1', 'z-other'], 'history recovery never repeats the closed recipient');
        assert.equal(bridge.group.snapshot().messages.filter(row => row.content.includes(marker)).length, 1);
      }
      for (const { key } of rows) assert.equal(bridge.inbox.groupSeen.has(key), true);
      await h.reply('b1');
    } finally {
      transport.mock.restore();
      for (const response of held) response.destroy();
      if (mode === 'timeout') t.mock.timers.reset();
    }
  });
}
