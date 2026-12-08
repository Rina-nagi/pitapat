'use strict';

const { test, assert, fs, path, flushEventLoop } = require('./routes-helpers.cjs');
const piRoundWindow = require('./fixtures/round-windows/pi-round-window.cjs');
const sendBackgroundMessage = require('../src/lib/background-message');
const { AgentManager } = require('../src/lib/agent-manager');
const { open } = require('../src/db');
const RetractService = require('../src/lib/retract-service');
const metadata = row => JSON.parse(row.metadata || '{}');

for (const phase of ['received', 'answer']) test(`a prewritten relay ${phase} is bound after flow:turn, not replaced by an extra opening`, async t => {
  const h = await piRoundWindow(t);
  const prior = fs.readFileSync(h.file);
  const id = `fixture-relay:${phase}`;
  h.ctx.manager.emit('flow', { agent: 'local', showInConversation: true, turn: false, kind: 'progress', id, awaitsTurn: true,
    text: `收到一条递话 ${phase}`, mainWindowMessage: { id: 'fixture-relay', phase, side: 'side', main: 'local' } });
  const before = h.rows().find(row => metadata(row).flow?.id === id);
  assert.ok(before);
  assert.equal(metadata(before).executionTurnId, undefined);
  const pending = sendBackgroundMessage(h.ctx.manager, 'local', `relay ${phase}`, { showReply: true, delivery: null,
    caller: phase === 'received' ? 'main-window-message' : 'main-window-reply',
    onStart: (_sessionId, turnId) => h.ctx.manager.emit('flow:turn', { agent: 'local', id, turnId }) });
  await flushEventLoop();
  await h.finish(`relay ${phase} answer`);
  await pending;
  const rounds = (await h.rounds()).filter(round => round.directMessage === false);
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].messageId, before.id, 'the already-written opening is the round target');
  assert.equal(h.rows().filter(row => metadata(row).retractBoundary && !metadata(row).dm).length, 1);
  const result = await h.call('POST', '/api/agent/local/rounds/retract', { messageId: before.id });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(fs.readFileSync(h.file), prior);
  assert.ok(!h.rows().some(row => row.id === before.id), 'the prewritten system opening is deleted too');
});

test('a persisted non-private boundary survives a fresh manager and a fresh database connection', async t => {
  const h = await piRoundWindow(t);
  const pending = sendBackgroundMessage(h.ctx.manager, 'local', 'durable background', { showReply: true });
  await flushEventLoop();
  await h.finish('durable answer');
  await pending;
  const expected = (await h.rounds()).filter(round => round.directMessage === false);
  assert.equal(expected.length, 1, 'control: the original manager offers this round');
  h.runtime.stop({ clearQueue: true });
  await flushEventLoop();
  const store = open(path.join(h.dir, 'test.db'));
  const manager = new AgentManager(h.ctx.manager.list(), { dataDir: h.dir, spawn: h.ctx.manager.deps.spawn });
  try {
    assert.equal(manager.runtime('local').localSessionId, h.runtime.localSessionId);
    await manager.runtime('local').start();
    await flushEventLoop();
    const service = new RetractService({ manager, store, archive: h.ctx.conversationArchive });
    const listed = service.page('local', 1, 200).rounds.filter(round => round.directMessage === false)
      .map(round => service.one('local', round.messageId).round);
    assert.deepEqual(listed, expected);
    const saved = store.msg.all.all('dm-local').find(row => row.id === expected[0].messageId);
    assert.equal(metadata(saved).retractBoundary.turnId, expected[0].turnId, 'the marker is read back from SQLite, not the old recorder');
  } finally {
    manager.destroyAll();
    store.close();
  }
});
