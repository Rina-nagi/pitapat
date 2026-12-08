'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const conversationScope = require('../kit/core/conversationArchive/conversationScope');
const { backend, pair, addSide, until, ITEM } = require('./home-memory-fixture.cjs');

const LIST = '/api/workspaces/seat/memory';
const SWITCHES = '/api/workspaces/seat/memory-switches';
const LOCAL = { partition: '', workspaceId: 'seat' };
const library = h => h.ctx.manager.deps.getMemory();
const imported = text => ({ format: 'list', text, dryRun: false });
const THREE = '- 海獭抱着一块紫色贝壳入睡。\n- 山顶的气象站留下了八月初的温度记录。\n- 在旧车站发现一本夹着银杏叶的手册。';
const writes = id => [
  ['PATCH', `${LIST}/${id}`, { title: '改后的家条目' }],
  ['DELETE', `${LIST}/${id}`],
  ['POST', `${LIST}/${id}/approve`],
];
const operations = id => [
  ['GET', LIST], ['GET', `${LIST}?q=家&limit=1`], ['GET', `${LIST}?ids=${id}`],
  ['GET', `${LIST}/recall-log`], ...writes(id), ['POST', `${LIST}/import`, imported(THREE)],
];

function seedLocal(peer) {
  const [row] = library(peer).write(LOCAL, [{ content: '成员本机遗留的记忆只能在本机范围读到。',
    title: '本机旧条目', triggers: ['本机旧条目'] }], { source: 'import' });
  assert.equal(row.inserted, true);
  const snapshot = library(peer).list(LOCAL);
  assert.equal(snapshot.length, 1);
  return snapshot;
}

function localReadGuard(t, peer) {
  const local = library(peer);
  const list = t.mock.method(local, 'list');
  const page = t.mock.method(local, 'listPage');
  assert.equal(local.list(LOCAL).length, 1);
  assert.equal(local.listPage(LOCAL, {}).entries.length, 1);
  for (const method of [list, page]) {
    assert.equal(method.mock.callCount(), 1);
    method.mock.resetCalls();
  }
  return () => {
    assert.equal(list.mock.callCount(), 0, '生产入口没有读成员本机库；上面的同库读取作正对照');
    assert.equal(page.mock.callCount(), 0, '生产入口没有读成员本机页；上面的同库读取作正对照');
  };
}

module.exports = { LIST, SWITCHES, LOCAL, library, imported, THREE, writes, operations, seedLocal, localReadGuard, conversationScope };
