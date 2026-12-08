'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { rig, companionRoster, until } = require('./fixtures/companion-home-address-rig.cjs');
const findPiSessionFile = require('../src/lib/pi-session-file');
const readPiConversation = require('../kit/import/readPiConversation');
const readClaudeCodeConversation = require('../kit/import/readClaudeCodeConversation');

async function direct(h, id, message) {
  const result = await h.member.call('POST', `/api/agent/${id}/chat`, { message });
  assert.equal(result.status, 200);
  await h.poll();
  await until(() => h.prompts.some(row => row.id === id && row.text.includes(message)), `${id} receives direct message`);
}

test('member home companion carries home originals into the next main on her direct message', async t => {
  const roster = companionRoster();
  roster.workspaces[0].conversationRelay = { enabled: true, content: 'messages' };
  const h = await rig(t, { roster });
  await direct(h, 'a1', 'HOME-QUESTION-A');
  await h.reply('a1');
  assert.equal((await h.home.call('POST', '/api/dm/companion-a/post', { content: 'HOME-ANSWER-A' })).status, 200);
  const home = await h.home.call('GET', '/api/agent/companion-a/history');
  assert.ok(home.body.messages.some(row => row.content === 'HOME-QUESTION-A'));
  assert.ok(home.body.messages.some(row => row.content === 'HOME-ANSWER-A'));
  await direct(h, 'a2', 'CURRENT-B');
  const cfg = h.manager.get('a2'), rt = h.manager.runtime('a2');
  const carried = await readPiConversation(findPiSessionFile(fs, cfg.pi.sessionDir, rt.sessionId));
  assert.deepEqual(carried.messages.map(row => row.text), ['HOME-QUESTION-A', 'HOME-ANSWER-A']);
  assert.equal(h.prompts.filter(row => row.text.includes('CURRENT-B')).length, 1);
  await h.reply('a2');
});

test('member home companion changing its model carries home originals, not local ones, into the new model', async t => {
  const roster = companionRoster();
  roster.workspaces[0].conversationRelay = { enabled: true, content: 'messages' };
  const h = await rig(t, { roster });
  const flows = [];
  h.manager.on('flow', row => flows.push(row));
  await direct(h, 'a1', 'HOME-QUESTION-A');
  await h.reply('a1');
  assert.equal((await h.home.call('POST', '/api/dm/companion-a/post', { content: 'HOME-ANSWER-A' })).status, 200);
  const archive = h.member.ctx.conversationArchive;
  archive.backfill({ created: true });
  archive.repository.import({ messageId: 987654, at: new Date().toISOString(), speaker: '她',
    windowId: 'a1', source: 'App', content: 'LOCAL-ONLY-MUST-NOT-CARRY', localSessionId: null },
    require('../kit/core/conversationArchive/conversationScope')(h.manager.get('a1')));
  const switched = await h.member.call('PUT', '/api/agents/a1/mouse', { runner: 'claude', model: 'sonnet' });
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  assert.equal(h.manager.get('a1').runner, 'claude');
  const conversation = await readClaudeCodeConversation(h.manager.runtime('a1').currentSessionFile());
  assert.deepEqual(conversation.messages.map(row => row.text), ['HOME-QUESTION-A', 'HOME-ANSWER-A']);
  assert.ok(flows.some(row => row.agent === 'a1' && row.text === '已切换至sonnet，已携带此前的对话消息。'));
});

test('member home relay reports unreadable home originals and does not substitute readable local originals', async t => {
  const roster = companionRoster();
  roster.workspaces[0].conversationRelay = { enabled: true, content: 'messages' };
  const h = await rig(t, { roster });
  const flows = [];
  h.manager.on('flow', row => flows.push(row));
  await direct(h, 'a1', 'HOME-BEFORE-FAILURE');
  await h.reply('a1');
  const archive = h.member.ctx.conversationArchive;
  archive.backfill({ created: true });
  archive.repository.import({ messageId: 987654, at: new Date().toISOString(), speaker: '她',
    windowId: 'a1', source: 'App', content: 'LOCAL-ONLY-MUST-NOT-CARRY', localSessionId: null },
    require('../kit/core/conversationArchive/conversationScope')(h.manager.get('a1')));
  const positive = archive.before(h.manager.get('a1'), ['a1'],
    { at: Number.MAX_SAFE_INTEGER, id: Number.MAX_SAFE_INTEGER });
  assert.ok(positive.entries.some(row => row.content === 'LOCAL-ONLY-MUST-NOT-CARRY'));
  const requestData = h.bridge.requestData.bind(h.bridge);
  t.mock.method(h.bridge, 'requestData', (method, endpoint, ...args) => {
    if (method === 'get' && /\/history\?/.test(endpoint)) {
      throw Object.assign(new Error('home_history_unavailable'), { code: 'ECONNREFUSED' });
    }
    return requestData(method, endpoint, ...args);
  });
  await direct(h, 'a2', 'CURRENT-AFTER-FAILURE');
  assert.ok(flows.some(row => row.agent === 'a2' && row.text === '没能把聊天带过来：聊天记录没能读出来'));
  const cfg = h.manager.get('a2'), rt = h.manager.runtime('a2');
  const carried = await readPiConversation(findPiSessionFile(fs, cfg.pi.sessionDir, rt.sessionId));
  assert.equal(carried.messages.some(row => row.text.includes('LOCAL-ONLY-MUST-NOT-CARRY')), false);
  assert.equal(h.prompts.filter(row => row.text.includes('CURRENT-AFTER-FAILURE')).length, 1);
  await h.reply('a2');
});
