'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, direct } = require('./fixtures/mouse-relay-rig.cjs');

test('a failed home claim rolls back the user message and archive together, without reporting an accepted line', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.home, 'h1', 'ATOMIC-POSITIVE-CONTROL');
  await h.reply('h1');
  const endpoint = `/api/agent/${h.body.ctx.manager.get('b1').homeIdentity.id}/chat`;
  const history = () => h.home.call('GET', endpoint.replace('/chat', '/history'));
  assert.equal((await h.home.call('GET', '/api/agent/h1/history')).body.messages.some(row => row.content === 'ATOMIC-POSITIVE-CONTROL'), true);
  assert.equal(h.home.ctx.conversationArchive.sourceFor(h.home.ctx.manager.get('h1'))
    .some(row => row.content === 'ATOMIC-POSITIVE-CONTROL'), true);
  h.home.ctx.store.db.exec("CREATE TRIGGER reject_relay_claim BEFORE UPDATE ON mouse_relay_active BEGIN SELECT RAISE(ABORT, 'fixture_claim_denied'); END");
  const denied = await h.home.call('POST', endpoint, { message: 'ATOMIC-REJECTED-LINE' });
  assert.ok(denied.status >= 500);
  assert.deepEqual(await h.active(), { device: null, windowId: 'h1' });
  assert.equal((await history()).body.messages.some(row => row.content === 'ATOMIC-REJECTED-LINE'), false);
  assert.equal(h.home.ctx.conversationArchive.sourceFor(h.home.ctx.manager.get(h.body.ctx.manager.get('b1').homeIdentity.id))
    .some(row => row.content === 'ATOMIC-REJECTED-LINE'), false);
  h.home.ctx.store.db.exec('DROP TRIGGER reject_relay_claim');
  assert.equal((await h.home.call('POST', endpoint, { message: 'ATOMIC-ACCEPTED-LINE' })).status, 200);
  assert.equal((await history()).body.messages.some(row => row.content === 'ATOMIC-ACCEPTED-LINE'), true);
  assert.equal((await h.active()).device, h.body.device);
});

test('an unreadable active record falls back to the origin, warns, preserves its bytes and refuses half-accepted new claims', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.home, 'h1', 'BEFORE-BAD-CLAIM');
  await h.reply('h1');
  const relay = h.home.ctx.identity.relay, bad = '{bad-active-record';
  const warnings = t.mock.method(relay.bodies, 'say');
  h.home.ctx.store.db.prepare('UPDATE mouse_relay_active SET target = ? WHERE mouse = ?').run(bad, h.mouse);
  assert.deepEqual(await h.active(), { device: null, workspaceId: 'home-space', windowId: null });
  assert.ok(warnings.mock.calls.some(row => row.arguments[0] === 'warn' && row.arguments[1].includes('记录读不了')));
  assert.equal(h.home.ctx.store.db.prepare('SELECT target FROM mouse_relay_active WHERE mouse = ?').get(h.mouse).target, bad);
  const denied = await h.home.call('POST', '/api/agent/h1/chat', { message: 'BAD-CLAIM-NOT-ACCEPTED' });
  assert.ok(denied.status >= 500);
  assert.equal((await h.home.call('GET', '/api/agent/h1/history')).body.messages.some(row => row.content === 'BAD-CLAIM-NOT-ACCEPTED'), false);
  assert.equal(h.home.ctx.identity.resolveWindow(h.mouse, h.home.ctx.manager)?.id, 'h1');
});
