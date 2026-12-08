'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, carried, direct } = require('./fixtures/mouse-relay-rig.cjs');

test('a closed relay carries only local mains even when the home already holds readable member originals', async t => {
  const h = await relayRig(t);
  assert.equal((await h.home.call('GET', h.endpoint)).body.enabled, false);
  await direct(h, h.body, 'b1', 'REMOTE-MEMBER-MUST-NOT-CARRY');
  await h.reply('b1');
  const bodyId = h.body.ctx.manager.get('b1').homeIdentity.id;
  const history = await h.home.call('GET', `/api/agent/${bodyId}/history`);
  assert.equal(history.status, 200);
  assert.ok(history.body.messages.some(row => row.content === 'REMOTE-MEMBER-MUST-NOT-CARRY'));
  await direct(h, h.home, 'h1', 'LOCAL-HOME-MUST-CARRY');
  await h.reply('h1');
  await direct(h, h.home, 'h2', 'LOCAL-HOME-SWITCH');
  const context = await carried(h.home, 'h2');
  assert.match(context, /LOCAL-HOME-MUST-CARRY/);
  assert.doesNotMatch(context, /REMOTE-MEMBER-MUST-NOT-CARRY/);
  await h.reply('h2');
});

test('an opened relay merges both devices originals in time order on the member and on returning home', async t => {
  const start = Date.parse('2026-12-04T09:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  t.after(() => t.mock.timers.reset());
  const h = await relayRig(t);
  const turns = [[h.body, 'b1', 'BODY-INTERLEAVED-ONE'], [h.home, 'h1', 'HOME-INTERLEAVED-ONE'],
    [h.body, 'b1', 'BODY-INTERLEAVED-TWO'], [h.home, 'h1', 'HOME-INTERLEAVED-TWO']];
  for (let index = 0; index < turns.length; index++) {
    t.mock.timers.setTime(start + index * 1000);
    await direct(h, ...turns[index]);
    await h.reply(turns[index][1]);
  }
  const previous = h.body.ctx.manager.runtime('b1').sessionId;
  await h.enable(true);
  t.mock.timers.setTime(start + 4000);
  await direct(h, h.body, 'b1', 'BODY-INTERLEAVED-CURRENT');
  assert.notEqual(h.body.ctx.manager.runtime('b1').sessionId, previous);
  assert.equal((await h.active()).device, h.body.device);
  const marker = /(?:BODY|HOME)-INTERLEAVED-(?:ONE|TWO|CURRENT)/g;
  assert.deepEqual((await carried(h.body, 'b1')).match(marker), turns.map(row => row[2]));
  await h.reply('b1');
  t.mock.timers.setTime(start + 5000);
  await direct(h, h.home, 'h1', 'HOME-INTERLEAVED-RETURN');
  await h.poll();
  assert.deepEqual((await carried(h.home, 'h1')).match(marker), [...turns.map(row => row[2]), 'BODY-INTERLEAVED-CURRENT']);
  assert.equal((await h.active()).device, null);
  await h.reply('h1');
});
