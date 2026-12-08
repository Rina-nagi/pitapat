'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, carried, direct, untilDone } = require('./fixtures/mouse-relay-rig.cjs');
const { write } = require('./fixtures/relay-handoff-write.cjs');

test('external main windows without a local work directory carry the published home handoff and later originals', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.home, 'h1', 'COVERED-BEFORE-REMOTE-SUMMARY');
  await h.reply('h1');
  await write(h, h.home, 'h1', 'REMOTE-WORKDIR-SUMMARY');
  await untilDone(() => h.home.ctx.identity.relay.latestHandoff(h.mouse)?.text === 'REMOTE-WORKDIR-SUMMARY', 'the remote opening is published without a local directory on the receiver');
  await direct(h, h.home, 'h1', 'REMOTE-WITH-NO-LOCAL-WORKDIR');
  await h.reply('h1');
  await h.body.push();
  const windows = h.body.ctx.manager.companionActive().carry.mains('b1');
  assert.ok(windows.some(window => window.id === 'h1' && window.workDir === undefined));
  await direct(h, h.body, 'b1', 'READ-REMOTE-ORIGINAL-WITHOUT-WORKDIR');
  const context = await carried(h.body, 'b1');
  assert.match(context, /REMOTE-WORKDIR-SUMMARY/);
  assert.match(context, /REMOTE-WITH-NO-LOCAL-WORKDIR/);
  assert.doesNotMatch(context, /COVERED-BEFORE-REMOTE-SUMMARY|READ-REMOTE-ORIGINAL-WITHOUT-WORKDIR/);
  await h.reply('b1');
});

test('a failed home history read emits the existing carry failure notice instead of silently substituting only local originals', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.home, 'h1', 'HOME-ORIGINAL-TOO-IMPORTANT-TO-SILENTLY-OMIT');
  await h.reply('h1');
  const notices = [];
  h.body.ctx.manager.on('flow', row => { if (row.showInConversation) notices.push(row.text); });
  const request = h.body.bridge.requestData.bind(h.body.bridge);
  const blocked = t.mock.method(h.body.bridge, 'requestData', (method, endpoint, ...args) => {
    if (/\/history(?:\?|$)/.test(endpoint)) return Promise.reject(Object.assign(new Error('fixture_home_history_unavailable'), { code: 'network' }));
    return request(method, endpoint, ...args);
  });
  await direct(h, h.body, 'b1', 'CURRENT-LINE-AFTER-CARRY-FAILURE');
  assert.ok(blocked.mock.calls.some(row => /\/history(?:\?|$)/.test(row.arguments[1])));
  assert.ok(notices.some(text => text === '没能把聊天带过来：聊天记录没能读出来'));
  blocked.mock.restore();
  await h.reply('b1');
});
