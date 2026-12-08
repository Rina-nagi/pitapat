'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, carried, direct, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

test('the new active home-local main carries the member original rather than reading only its local workspace archive', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'MEMBER-ORIGINAL-FOR-HOME');
  await h.reply('b1');
  await direct(h, h.home, 'h1', 'CURRENT-HOME-LINE');
  const text = await carried(h.home, 'h1');
  assert.match(text, /MEMBER-ORIGINAL-FOR-HOME/, 'a new active home main must include the member original');
  assert.doesNotMatch(text, /CURRENT-HOME-LINE/, 'the current line is sent to stdin, not imported a second time');
  await h.reply('h1');
});

test('after a member was stopped, its next private line claims again and makes a fresh carried session even for its formerly selected main', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'MEMBER-BEFORE-STOP');
  await h.reply('b1');
  const oldSession = h.body.ctx.manager.runtime('b1').sessionId;
  await direct(h, h.home, 'h1', 'HOME-SPEECH-WHILE-MEMBER-STOPPED');
  await h.poll();
  await untilDone(() => !h.body.ctx.manager.runtime('b1').proc, 'member is definitely stopped before reclaiming');
  await h.reply('h1');
  await direct(h, h.body, 'b1', 'MEMBER-RECLAIMS-AFTER-STOP');
  assert.notEqual(h.body.ctx.manager.runtime('b1').sessionId, oldSession);
  assert.match(await carried(h.body, 'b1'), /HOME-SPEECH-WHILE-MEMBER-STOPPED/,
    'stopped old main must run carry again, not pass as the still-awake main');
  assert.equal((await h.active()).device, h.body.device);
  await h.reply('b1');
});
