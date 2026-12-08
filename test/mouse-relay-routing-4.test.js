'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, direct, untilDone } = require('./fixtures/mouse-relay-rig.cjs');
const { MEMBER_LEASE_MS } = require('../src/lib/mouse-relay');
const bus = require('../src/lib/event-bus');

function postAt(h, member, payload) {
  const home = h.homeListeners.get('group:post');
  const others = bus.rawListeners('group:post').filter(listener => member === h.home ? !home.includes(listener) : home.includes(listener));
  for (const listener of others) bus.removeListener('group:post', listener);
  try { bus.emit('group:post', payload); }
  finally { for (const listener of others) bus.on('group:post', listener); }
  return member.ctx.hub.history(200).find(row => row.content === payload.content);
}

test('an expired member keeps a null recipient in the stored to list and never falls back to body mentions', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  const cfg = h.body.ctx.manager.get('b1'), frames = [];
  const remove = h.body.ctx.hub.addClient({ write: line => frames.push(JSON.parse(line.slice(6))) });
  t.after(remove);
  const control = 'EXPIRED-TO-POSITIVE-CONTROL';
  postAt(h, h.body, { role: 'user', sender: 'system', content: control, extraMeta: { to: [cfg.homeIdentity.id] } });
  h.body.bridge.inbox.group(frames.find(row => row.content === control));
  await h.body.bridge.inbox.queue;
  h.body.bridge.delivery.tick();
  await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes(control)), 'the real member consumer can deliver the explicit-window control');
  await h.reply('b1');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  t.mock.timers.tick(MEMBER_LEASE_MS + 1);
  assert.equal(h.body.bridge.rosterPush.relayFor(h.mouse).expired, true);
  assert.equal(h.body.ctx.identity.recipientIdOf(cfg.workspace, h.body.ctx.manager, null, null), null);
  const marker = '@梅 EXPIRED-TO-KEEPS-ORIGINAL';
  const row = postAt(h, h.body, { role: 'user', sender: 'system', content: marker, extraMeta: { to: [cfg.workspace] } });
  const meta = JSON.parse(row.metadata);
  assert.deepEqual(meta.to, [cfg.workspace], 'expired resolution keeps the original to item, never an empty list');
  assert.equal(Object.hasOwn(meta, 'mentions'), false, 'the bus never invents a missing mentions field');
  h.body.bridge.inbox.group(frames.find(frame => frame.content === marker));
  await h.body.bridge.inbox.queue;
  h.body.bridge.delivery.tick();
  await untilDone(() => h.body.consumed.some(message => message.content === marker), 'the actual member consumed the stored frame');
  assert.deepEqual(h.prompts.filter(prompt => prompt.text.includes('EXPIRED-TO-KEEPS-ORIGINAL')), [], 'the member does not reparse the text mention as a recipient');
});

test('the bus keeps closed and explicit-window addresses exact and only updates already present mention ids', async t => {
  const h = await relayRig(t);
  const addresses = ['home-space', 'h2'];
  const plain = postAt(h, h.home, { role: 'user', sender: 'system', content: 'CLOSED-BUS-RECIPIENTS', extraMeta: { to: addresses } });
  assert.deepEqual(JSON.parse(plain.metadata).to, addresses);
  assert.equal(Object.hasOwn(JSON.parse(plain.metadata), 'mentions'), false);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'BODY-OWNS-BUS-RECIPIENTS');
  await h.reply('b1');
  const mentions = addresses.map((id, index) => ({ id, mouseTarget: index === 0 }));
  const opened = postAt(h, h.home, { role: 'user', sender: 'system', content: 'OPEN-BUS-RECIPIENTS', extraMeta: { to: addresses, mentions } });
  const meta = JSON.parse(opened.metadata), bodyAddress = h.body.ctx.manager.get('b1').homeIdentity.id;
  assert.deepEqual(meta.to, [bodyAddress, 'h2']);
  assert.deepEqual(meta.mentions, [{ id: bodyAddress, mouseTarget: true }, { id: 'h2', mouseTarget: false }]);
  assert.equal(meta.sender, 'system');
});
