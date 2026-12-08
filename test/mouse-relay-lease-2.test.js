'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, direct } = require('./fixtures/mouse-relay-rig.cjs');

test('an offline active member within the home lease retains named delivery instead of waking the origin', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 4, 9).getTime() });
  t.after(() => t.mock.timers.reset());
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.home, 'h1', 'ORIGIN-POSITIVE-STDIN');
  await h.reply('h1');
  await direct(h, h.body, 'b1', 'MEMBER-BEFORE-OFFLINE');
  await h.reply('b1');
  h.body.bridge.destroy();
  t.mock.timers.tick(61000);
  const response = await h.home.call('POST', '/api/group/chat', { message: '@梅 WAIT-ON-OFFLINE-ACTIVE' });
  assert.equal(response.status, 200);
  const target = h.body.ctx.manager.get('b1').homeIdentity.id;
  assert.deepEqual(response.body.mentions, [target]);
  assert.equal((await h.active()).device, h.body.device);
  assert.equal(h.prompts.some(row => row.id === 'h1' && row.text.includes('WAIT-ON-OFFLINE-ACTIVE')), false);
  const history = await h.home.call('GET', '/api/group/history');
  assert.equal(history.status, 200);
  const row = history.body.messages.find(row => row.content.includes('WAIT-ON-OFFLINE-ACTIVE'));
  assert.deepEqual(JSON.parse(row.metadata).mentions.map(mention => mention.id), [target]);
});

test('when home cannot be reached a member private line fails instead of claiming locally or writing model stdin', async t => {
  const h = await relayRig(t);
  await direct(h, h.body, 'b1', 'MEMBER-POSITIVE-STDIN');
  await h.reply('b1');
  await h.enable(true);
  await direct(h, h.home, 'h1', 'HOME-POSITIVE-CLAIM');
  await h.reply('h1');
  await h.body.push();
  const before = structuredClone(h.body.bridge.rosterPush.relayFor(h.mouse).active);
  h.body.bridge.destroy();
  await h.home.close();
  const response = await h.body.call('POST', '/api/agent/b1/chat', { message: 'CANNOT-CLAIM-WITHOUT-HOME' });
  assert.ok(response.status >= 500);
  assert.deepEqual(h.body.bridge.rosterPush.relayFor(h.mouse).active, before);
  assert.equal(h.body.ctx.identity.originalStatus(h.body.ctx.manager.get('b1'), h.body.ctx.manager), false);
  assert.equal(h.prompts.some(row => row.id === 'b1' && row.text.includes('CANNOT-CLAIM-WITHOUT-HOME')), false);
});
