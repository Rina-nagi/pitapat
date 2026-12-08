'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, direct, group, homeOnlyWake, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

test('opening the switch without a claim leaves both mouse mention and named work at the origin', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  assert.equal((await h.active()).device, null);
  await group(h, '梅', 'OPEN-DOES-NOT-MOVE-MENTION');
  await untilDone(() => h.prompts.some(row => row.id === 'h1' && row.text.includes('OPEN-DOES-NOT-MOVE-MENTION')), 'origin reads the first named group call');
  await h.reply('h1');
  homeOnlyWake(h)('home-space', 'OPEN-DOES-NOT-MOVE-WORK', '新工作', 'system', { orderId: 'RELAY-OPEN' });
  await h.poll();
  await untilDone(() => h.prompts.some(row => row.id === 'h1' && row.text.includes('OPEN-DOES-NOT-MOVE-WORK')), 'origin reads named workspace work');
  assert.equal(h.prompts.some(row => row.id === 'b1'), false);
  assert.equal((await h.active()).windowId, null, 'neither group nor work claims a user-selected window');
  await h.reply('h1');
});

test('an active member receives mouse and workspace named work and group calls, with no origin stdin or claim changes', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'MEMBER-OWNS-NAMED-DELIVERY');
  await h.reply('b1');
  const before = await h.active(), wake = homeOnlyWake(h);
  for (const name of ['梅', 'M梅', h.mouse, 'home-space']) {
    const marker = `ACTIVE-WORK-${name}`;
    wake(name, marker, '新工作', 'system', { orderId: 'RELAY-ACTIVE' });
    await h.poll();
    await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes(marker)), 'named work is actually read by the active member');
    assert.deepEqual(h.prompts.filter(row => row.text.includes(marker)).map(row => row.id), ['b1']);
    await h.reply('b1');
    assert.equal(h.home.ctx.identity.resolveWindow(name, h.home.ctx.manager)?.id, h.body.ctx.manager.get('b1').homeIdentity.id);
  }
  await group(h, '梅', 'ACTIVE-MEMBER-GROUP');
  await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes('ACTIVE-MEMBER-GROUP')), 'active member reads mouse group stdin');
  assert.equal(h.prompts.some(row => row.id.startsWith('h') && row.text.includes('ACTIVE-')), false);
  assert.deepEqual(await h.active(), before);
  await h.reply('b1');
});
