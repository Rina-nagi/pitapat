'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { backend, pair, until, ITEM, QUOTE } = require('./home-memory-fixture.cjs');

const LOCAL = { partition: '', workspaceId: 'seat' };
const ASK = '鲸鱼风铃后来还会响吗？';
const PREFIX = '【记忆库翻出来的旧事，不是她刚说的话】';

for (const kind of ['single', undefined, 'unhosted']) test(`${kind ?? '家不是壳子（kind 不写）'}：记、翻、本机私聊召回照旧走本机`, async t => {
  let home, peer;
  if (kind === 'single') {
    peer = await backend(t, { agents: [{ id: 'member', workspace: 'seat', transport: 'local', runner: 'pi',
      compactKind: 'companion', localMcp: false,
      pi: { command: ['pi'], provider: 'fixture', model: 'fixture', extensions: [], args: [] } }] });
  } else {
    ({ home, peer } = await pair(t, kind === undefined ? null : 'mousecrew'));
    if (kind === 'unhosted') delete peer.ctx.manager.get('member').homeIdentity;
  }
  if (kind !== undefined) peer.ctx.store.msg.insert.run('dm-member', 'user', QUOTE,
    new Date(Date.now() - 86400000).toISOString(), '{}');
  peer.backfill();
  const client = await peer.client('member');
  const added = await client.callTool({ name: 'memory_add', arguments: ITEM });
  assert.equal(added.isError, undefined);
  assert.equal(peer.ctx.manager.deps.getMemory().list(LOCAL).length, 1);
  const found = await client.callTool({ name: 'memory_search', arguments: { query: '风铃' } });
  assert.match(found.content[0].text, /橙色风铃/);
  assert.equal((await peer.request('POST', '/api/agent/member/chat', { message: ASK })).status, 200);
  const prompt = await until(() => peer.prompts.find(text => text.includes(ASK)), 'local dm reaches fake Pi');
  assert.ok(prompt.includes(PREFIX));
  assert.match(prompt, /橙色风铃/);
  await until(() => peer.ctx.manager.status().member.state === 'idle', 'local Pi idle');
  if (home) assert.equal(home.requests.filter(row => /\/memory\//.test(row.url)).length, 0);
  if (kind === undefined) {
    const recall = peer.ctx.homeBridge.delivery.getMemoryRecall();
    const input = { runtime: peer.ctx.manager.runtime('member'), caller: 'dm:home', message: ASK };
    assert.equal(await recall.prepare(input), null);
    assert.equal(recall.prefix(input, null), '');
    assert.equal(home.requests.filter(row => /\/memory\//.test(row.url)).length, 0);
  }
});
