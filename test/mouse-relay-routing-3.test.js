'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, direct, group, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

test('relay routing preserves the actual origin sender in stored group messages after the body takes over', async t => {
  const h = await relayRig(t, { homeOrigin: false });
  await h.enable(true);
  await direct(h, h.body, 'b1', 'BODY-ACTIVE-WHILE-ORIGIN-FINISHES');
  await h.reply('b1');
  const bodyId = h.body.ctx.manager.get('b1').homeIdentity.id;
  for (const [sender, content] of [[bodyId, 'BODY-SENDER-CONTROL'], [h.mouse, 'OLD-ORIGIN-FINISHES']]) {
    const posted = await h.home.call('POST', '/api/group/post', { sender, content, reDispatch: false });
    assert.equal(posted.status, 200);
  }
  const history = await h.home.call('GET', '/api/group/history');
  assert.equal(history.status, 200);
  const senderFor = content => JSON.parse(history.body.messages.find(row => row.content === content).metadata).sender;
  assert.equal(senderFor('BODY-SENDER-CONTROL'), bodyId);
  assert.equal(senderFor('OLD-ORIGIN-FINISHES'), h.mouse, 'sender identity stays the actual origin window, not the new active body');
});

test('online active member alone receives a group mention without changing the claim', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.home, 'h1', 'ORIGIN-STDIN-POSITIVE-CONTROL');
  await h.reply('h1');
  await direct(h, h.body, 'b1', 'ACTIVE-RECIPIENT-CLAIM');
  await h.reply('b1');
  const before = await h.active();
  await group(h, '梅', 'ACTIVE-RECIPIENT-GROUP-CALL');
  await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes('ACTIVE-RECIPIENT-GROUP-CALL')), 'online active member must receive the real group mention');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('ACTIVE-RECIPIENT-GROUP-CALL')).map(row => row.id), ['b1']);
  assert.deepEqual(await h.active(), before);
  await h.reply('b1');
});
