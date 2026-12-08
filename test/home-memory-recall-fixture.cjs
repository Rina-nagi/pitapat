'use strict';

const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const MemoryRecallLog = require('../src/lib/MemoryRecallLog');
const { pair, addSide, until, ITEM } = require('./home-memory-fixture.cjs');
const { piRpc } = require('./fixtures/pi-fixture');

const PREFIX = '【记忆库翻出来的旧事，不是她刚说的话】';
const ASK = '鲸鱼风铃后来还会响吗？';
const library = h => h.ctx.manager.deps.getMemory();
const calls = home => home.requests.filter(row => row.url.endsWith('/memory/recall')).length;
const rounds = (home, scope) => new MemoryRecallLog(home.ctx.store).list(scope, 50);

async function chat(home, peer, message) {
  const count = peer.prompts.length;
  assert.equal((await home.request('POST', '/api/agent/seat/chat', { message })).status, 200);
  const prompt = await until(() => peer.prompts[count], 'home dm prompt');
  await until(() => peer.ctx.manager.status().member.state === 'idle', 'fake Pi idle');
  return prompt;
}

module.exports = { PREFIX, ASK, library, calls, rounds, chat };
