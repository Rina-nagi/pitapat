'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, direct, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

test('home and member user arrivals both run, the later home commit owns the mouse, and the earlier device gets one stop', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  const transfers = t.mock.method(h.home.ctx.manager.companionActive().relayStop, 'transfer');
  const responses = await Promise.all([
    h.home.call('POST', '/api/agent/h1/chat', { message: 'CONCURRENT-HOME' }),
    h.body.call('POST', '/api/agent/b1/chat', { message: 'CONCURRENT-MEMBER' }),
  ]);
  assert.ok(responses.every(row => row.status === 200));
  await h.poll();
  await untilDone(() => h.prompts.some(row => row.text.includes('CONCURRENT-HOME'))
    && h.prompts.some(row => row.text.includes('CONCURRENT-MEMBER')), 'both real managers write her line to stdin before the old turn is finished');
  const rows = h.home.ctx.store.db.prepare('SELECT channel FROM messages WHERE role = ? AND content IN (?, ?) ORDER BY id')
    .all('user', 'CONCURRENT-HOME', 'CONCURRENT-MEMBER');
  assert.equal(rows.length, 2);
  const firstHome = rows[0].channel === 'dm-h1', firstDevice = firstHome ? null : h.body.device;
  const lastId = firstHome ? 'b1' : 'h1', last = firstHome ? h.body : h.home;
  assert.deepEqual(await h.active(), { device: firstHome ? h.body.device : null,
    windowId: firstHome ? h.body.ctx.manager.get('b1').homeIdentity.id : 'h1' });
  assert.equal(transfers.mock.calls.filter(row => row.arguments[1] === firstDevice).length, 1);
  if (!firstHome) await h.body.bridge.commands.poll(h.body.bridge.controller);
  await h.reply(firstHome ? 'h1' : 'b1');
  const old = firstHome ? h.home : h.body;
  await untilDone(() => !old.ctx.manager.runtime(firstHome ? 'h1' : 'b1').proc, 'only the earlier device stops after replying');
  assert.ok(last.ctx.manager.runtime(lastId).proc);
  await h.reply(lastId);
});

test('same-device main switch uses the local switch and emits no cross-device stop', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.home, 'h1', 'FIRST-HOME-MAIN');
  await h.reply('h1');
  const old = h.processes.get('h1');
  const transfers = t.mock.method(h.home.ctx.manager.companionActive().relayStop, 'transfer');
  await direct(h, h.home, 'h2', 'SECOND-HOME-MAIN');
  assert.equal(h.home.ctx.manager.runtime('h1').proc, null);
  await untilDone(() => old.exitCode !== null, 'the retired home process actually closes');
  assert.deepEqual(await h.active(), { device: null, windowId: 'h2' });
  assert.equal(transfers.mock.calls.length, 0);
  assert.deepEqual(h.commands(), []);
  await h.reply('h2');
});
