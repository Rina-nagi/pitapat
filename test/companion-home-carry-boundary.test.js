'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { rig, companionRoster, until } = require('./fixtures/companion-home-address-rig.cjs');
const findPiSessionFile = require('../src/lib/pi-session-file');
const readPiConversation = require('../kit/import/readPiConversation');

test('member home relay reads originals at the serial preparation boundary', async t => {
  const roster = companionRoster();
  roster.workspaces[0].conversationRelay = { enabled: true, content: 'messages' };
  const h = await rig(t, { roster });
  assert.equal((await h.member.call('POST', '/api/agent/a1/chat', { message: 'HOME-BOUNDARY-QUESTION' })).status, 200);
  await h.poll();
  await until(() => h.prompts.some(row => row.id === 'a1' && row.text.includes('HOME-BOUNDARY-QUESTION')), 'A reads her question');
  await h.reply('a1');
  assert.equal((await h.home.call('POST', '/api/dm/companion-a/post', { content: 'HOME-BOUNDARY-ANSWER' })).status, 200);
  const history = await h.home.call('GET', '/api/agent/companion-a/history');
  assert.ok(history.body.messages.some(row => row.content === 'HOME-BOUNDARY-QUESTION'));
  assert.ok(history.body.messages.some(row => row.content === 'HOME-BOUNDARY-ANSWER'));
  const sent = await h.member.call('POST', '/api/agent/a2/chat', { message: 'BOUNDARY-CURRENT-B' });
  assert.equal(sent.status, 200);
  const preparation = h.manager.companionActive().prepare('a2', null, () => true,
    { messageRowId: { homeDmId: sent.body.dmId } });
  if (preparation) {
    preparation.releaseAfter(preparation.ready);
    await preparation.ready;
  }
  const cfg = h.manager.get('a2'), rt = h.manager.runtime('a2');
  const file = rt.sessionId && findPiSessionFile(fs, cfg.pi.sessionDir, rt.sessionId);
  const carried = file ? await readPiConversation(file) : { messages: [] };
  assert.deepEqual(carried.messages.map(row => row.text), ['HOME-BOUNDARY-QUESTION', 'HOME-BOUNDARY-ANSWER']);
  await h.poll();
  await until(() => h.prompts.some(row => row.id === 'a2' && row.text.includes('BOUNDARY-CURRENT-B')), 'B reads her current message');
  assert.equal(h.prompts.filter(row => row.text.includes('BOUNDARY-CURRENT-B')).length, 1);
  await h.reply('a2');
});
