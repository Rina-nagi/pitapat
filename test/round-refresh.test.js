const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const RetractService = require('../src/lib/retract-service');
const roundRows = require('../src/lib/round-rows');
const { crewHarness } = require('../desktop/renderer/test/crew-harness.mjs');
const { failOnConsoleErrors, load } = require('../desktop/renderer/test/dom-harness.mjs');
const { roundActionMessages } = load('RoundActions.jsx', '*');
failOnConsoleErrors();
const retractable = room => [...roundActionMessages(room.messages, room.rounds, room.active, false).values()].filter(action => action.round).map(action => action.round.messageId);
const deferred = () => Promise.withResolvers();

async function fixture(t, oldCount) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'round-refresh-'));
  const store = open(path.join(root, 'store.db'));
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const repository = new ConversationRepository(store);
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, '{"type":"session","id":"pi-session"}\n{"type":"message","id":"head","parentId":null}\n');
  const runtime = { localSessionId: 'current', sessionId: 'pi-session', sessions: [{ localSessionId: 'current', startedAt: '2026-01-02T00:00:00.000Z' }],
    currentSessionFile: () => file, retractionBlocked: () => null };
  function append(count, session, ts) {
    store.transaction(() => {
      for (let i = 0; i < count; i++) {
        store.msg.insert.run('dm-x', 'user', `${session}-${i}`, ts, JSON.stringify({ dm: true, localSessionId: session,
          clientMessageId: `${session}-${i}`, executionTurnId: `${session}-${i}`, retractBoundary: { runner: 'pi', sessionId: 'pi-session',
            boundary: { sessionId: 'pi-session', entryId: 'head' }, turnId: `${session}-${i}`, startedAfterMessageId: 0, queuedMessageIds: [], preceding: [] } }));
      }
    })();
  }
  append(oldCount, 'previous', '2025-01-01T00:00:00.000Z');
  append(200, 'current', '2026-01-02T00:00:01.000Z');
  const service = new RetractService({ store, manager: { get: () => ({ transport: 'local', runner: 'pi' }), runtime: () => runtime },
    archive: { ready: true, directory: path.join(root, 'archive'), repository } });
  const backend = { gate: null, pages: [], historyReads: 0, historyError: null, historyGate: null };
  const h = await crewHarness(t, { active: 'x', reply: async ({ route, url, options }) => {
    if (route === '/api/agents/status') return Response.json({ x: { state: 'idle', transport: 'local' } });
    if (route === '/api/agents/seats') return Response.json({ error: 'HTTP 404' }, { status: 404 });
    if (route === '/api/agent/x/history') {
      backend.historyReads++;
      if (backend.historyError) { const error = backend.historyError; backend.historyError = null; throw error; }
      const before = Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER);
      const rows = store.db.prepare('SELECT * FROM messages WHERE channel = ? AND id < ? ORDER BY id DESC LIMIT 200').all('dm-x', before).reverse();
      const older = rows.length && store.db.prepare('SELECT id FROM messages WHERE channel = ? AND id < ? LIMIT 1').get('dm-x', rows[0].id) ? String(rows[0].id) : null;
      if (backend.historyGate) { const gate = backend.historyGate; backend.historyGate = null; await gate.promise; }
      return Response.json({ messages: rows, older });
    }
    if (route === '/api/agent/x/rounds') {
      if (url.searchParams.has('messageId')) return Response.json(service.one('x', Number(url.searchParams.get('messageId'))));
      const from = Number(url.searchParams.get('from'));
      const data = service.page('x', from, Number(url.searchParams.get('limit')));
      backend.pages.push({ from, data, signal: options.signal });
      if (backend.gate) { const gate = backend.gate; backend.gate = null; await gate.promise; }
      return Response.json(data);
    }
  } });
  return { h, backend, runtime, store, service, append, room: () => h.crew().rooms.x };
}

for (const visible of [true, false]) test(`a remote removal immediately clears a live reply sorted before its recorded opener, visible=${visible}`, async t => {
  const { h, backend, store, service, room } = await fixture(t, 2000);
  const opener = room().rounds.at(-1);
  const saved = store.db.prepare('SELECT metadata FROM messages WHERE id = ?').get(opener.messageId);
  const metadata = JSON.parse(saved.metadata);
  metadata.retractBoundary.startedAfterMessageId = opener.messageId - 1;
  store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), opener.messageId);
  const earlier = '2026-01-02T00:00:00.999Z', text = '另一端撤回的同轮答复';
  const turn = { version: 1, id: opener.turnId, startedAt: earlier, durationMs: 0, items: [] };
  const sampled = deferred(); backend.historyGate = sampled;
  const beforeSample = backend.historyReads;
  await h.event({ type: 'state', state: 'idle' }, 'x');
  await h.tick(250);
  assert.equal(backend.historyReads - beforeSample, 1, 'history samples before the reply is recorded');
  const replyId = Number(store.msg.insert.run('dm-x', 'assistant', text, earlier, JSON.stringify({ localSessionId: 'current', turn })).lastInsertRowid);
  await h.event({ type: 'reply', text, turn, ts: earlier }, 'x');
  await h.run(() => sampled.resolve());
  const replyIndex = room().messages.findIndex(message => message.turnId === opener.turnId && message.text === text);
  const openerIndex = room().messages.findIndex(message => message.rowId === opener.messageId);
  assert.ok(replyIndex >= 0 && replyIndex < openerIndex, 'the live reply is visible before the recorded opener');
  assert.equal(room().messages[replyIndex].rowId, undefined);
  assert.equal(room().messages[replyIndex].savedKey, undefined);
  assert.ok(room().rounds.some(round => round.messageId === opener.messageId && round.turnId === opener.turnId));
  const current = service.inspect('x', undefined, opener.messageId);
  const target = current.candidates.find(candidate => candidate.row.id === opener.messageId);
  assert.ok(target);
  const ids = roundRows.select(current.rows, target.row, roundRows.createParser()).map(row => row.id);
  assert.deepEqual(ids, [opener.messageId, replyId]);
  store.transaction(() => { for (const id of ids) store.db.prepare('DELETE FROM messages WHERE id = ?').run(id); })();
  if (!visible) await h.activate(null);
  const history = deferred(), pages = deferred(); backend.historyGate = history; backend.gate = pages;
  const beforeHistory = backend.historyReads, beforePages = backend.pages.length;
  await h.event({ type: 'rounds:removed', messageIds: ids }, 'x');
  if (!visible) await h.activate('x');
  assert.equal(backend.historyReads - beforeHistory, Number(visible), 'only the visible removal reads history, and that response is held');
  assert.equal(backend.pages.length - beforePages, 1, 'the follow-up rounds read is held');
  assert.equal(room().rounds.length, 0);
  assert.equal(room().messages.some(message => message.rowId === opener.messageId), false);
  assert.equal(room().messages.some(message => message.turnId === opener.turnId && message.text === text), false,
    'the same-turn live reply disappears immediately, without waiting for history');
  await h.run(() => { history.resolve(); pages.resolve(); });
  assert.equal(retractable(room()).includes(opener.messageId), false);
  assert.equal(room().messages.some(message => message.turnId === opener.turnId && message.text === text), false);
});

async function burst(h) {
  await h.event({ type: 'reply', text: '收尾' }, 'x');
  await h.tick(1);
  for (const event of [{ type: 'done' }, { type: 'state', state: 'idle' }, { type: 'compaction', phase: 'done' }]) await h.event(event, 'x');
}

for (const oldCount of [200, 2000, 20000]) test(`round refresh count stays constant with ${oldCount} old-session rows, including five older pages`, async t => {
  const { h, backend, room } = await fixture(t, oldCount);
  for (let i = 0; i < 4; i++) await h.call(crew => crew.readOlder('x'));
  assert.equal(room().messages.length, Math.min(1000, oldCount + 200));
  const counts = [];
  for (const older of [false, true]) {
    if (older) for (let i = 0; i < 5; i++) await h.call(crew => crew.readOlder('x'));
    const start = backend.pages.length, historyStart = backend.historyReads, gate = deferred(); backend.gate = gate;
    await burst(h);
    await h.run(() => gate.resolve());
    await h.tick(249);
    await h.tick(1);
    assert.equal(backend.historyReads - historyStart, 1, 'the completion signals share one scheduled history refresh');
    counts.push(backend.pages.length - start);
    assert.equal(room().rounds.length, 200, 'all current-session actions remain available');
    assert.ok(room().rounds.every(round => round.messageId > oldCount));
  }
  assert.deepEqual(counts, [2, 2], 'four overlapping completion refreshes use one in-flight pass and one latest pass');
  t.diagnostic(`old rows ${oldCount}: completion requests ${counts.join('/')}`);
});

test('a completion burst keeps one request alive and publishes only the newest completed read', async t => {
  const { h, backend, store, room } = await fixture(t, 2000);
  const original = room().rounds.map(round => round.messageId), gate = deferred(); backend.gate = gate;
  const start = backend.pages.length;
  await h.event({ type: 'done' }, 'x');
  const first = backend.pages.at(-1);
  const removed = original.at(-1);
  store.db.prepare('DELETE FROM messages WHERE id = ?').run(removed);
  for (const event of [{ type: 'reply', text: '收尾' }, { type: 'state', state: 'idle' }, { type: 'compaction', phase: 'done' }]) await h.event(event, 'x');
  assert.equal(backend.pages.length - start, 1, 'no replacement starts while the old request is in flight');
  assert.equal(first.signal.aborted, false, 'ordinary refresh does not cancel the in-flight request');
  const latest = deferred(); backend.gate = latest;
  await h.tick(250);
  assert.equal(backend.pages.length - start, 1, 'the delayed history joins the same queued pass while the first read remains in flight');
  assert.equal(first.signal.aborted, false);
  await h.run(() => gate.resolve());
  assert.equal(backend.pages.length - start, 2);
  assert.deepEqual(room().rounds.map(round => round.messageId), original);
  await h.run(() => latest.resolve());
  assert.deepEqual(room().rounds.map(round => round.messageId), original.slice(0, -1));
});

test('the queued rounds pass includes rows arriving while the earlier history read is in flight', async t => {
  const { h, backend, store, room } = await fixture(t, 2000);
  const gate = deferred(); backend.historyGate = gate;
  await h.event({ type: 'reply', text: '收尾' }, 'x');
  await h.tick(250);
  const last = store.db.prepare('SELECT * FROM messages WHERE channel = ? ORDER BY id DESC LIMIT 1').get('dm-x');
  const metadata = JSON.parse(last.metadata);
  metadata.clientMessageId = 'latest'; metadata.executionTurnId = 'latest'; metadata.retractBoundary.turnId = 'latest';
  const newest = Number(store.msg.insert.run('dm-x', 'user', '最新原话', last.ts, JSON.stringify(metadata)).lastInsertRowid);
  await h.event({ type: 'reply', text: '随后收尾' }, 'x');
  await h.tick(249);
  await h.run(() => gate.resolve());
  await h.tick(1);
  assert.ok(room().rounds.some(round => round.messageId === newest), 'the queued pass must use the latest held rows rather than the earlier history snapshot');
});

for (const outcome of ['failed', 'cancelled']) test(`a ${outcome} delayed history read still releases the queued rounds pass`, async t => {
  const { h, backend, store, room } = await fixture(t, 2000);
  const original = room().rounds.map(round => round.messageId), gate = deferred(); backend.gate = gate;
  const start = backend.pages.length, historyStart = backend.historyReads;
  backend.historyError = outcome === 'cancelled' ? new DOMException('history cancelled', 'AbortError') : new Error('history failed');
  await burst(h);
  store.db.prepare('DELETE FROM messages WHERE id = ?').run(original.at(-1));
  await h.run(() => gate.resolve());
  assert.equal(backend.pages.length - start, 1, 'the queued pass waits for the scheduled history');
  await h.tick(249);
  await h.tick(1);
  assert.equal(backend.historyReads - historyStart, 1);
  assert.equal(backend.pages.length - start, 2, 'history failure or cancellation must not strand the queued pass');
  assert.deepEqual(room().rounds.map(round => round.messageId), original.slice(0, -1));
  assert.equal(h.crew().notice, `history ${outcome}`);
});

for (const boundary of ['session', 'seat', 'rounds:removed', 'older']) test(`an old rounds reply cannot undo ${boundary} while it is in flight`, async t => {
  const { h, backend, runtime, store, append, room } = await fixture(t, 2000);
  const oldIds = room().rounds.map(round => round.messageId), gate = deferred(); backend.gate = gate;
  assert.deepEqual(retractable(room()), oldIds, 'the current-session actions are present before invalidation');
  await h.event({ type: 'done' }, 'x');
  const first = backend.pages.at(-1);
  let expected;
  if (boundary === 'session' || boundary === 'seat') {
    runtime.localSessionId = 'next';
    runtime.sessions.push({ localSessionId: 'next', startedAt: '2026-01-03T00:00:00.000Z' });
    append(2, 'next', '2026-01-03T00:00:01.000Z');
    expected = [2201, 2202];
    await h.event({ type: boundary }, 'x');
    assert.deepEqual(retractable(room()), [], 'a session or seat change removes old actions before the new reply arrives');
    if (boundary === 'seat') await h.call(crew => crew.send('x', '刷新历史'));
  } else if (boundary === 'rounds:removed') {
    const removed = oldIds.at(-1);
    store.db.prepare('DELETE FROM messages WHERE id = ?').run(removed);
    expected = oldIds.slice(0, -1);
    await h.event({ type: 'rounds:removed', messageIds: [removed] }, 'x');
  } else {
    store.db.prepare('UPDATE messages SET ts = ?, metadata = ? WHERE id = ?').run('2026-01-02T00:00:00.000Z', JSON.stringify({ dm: true, localSessionId: 'current',
      executionTurnId: 'late', retractBoundary: { runner: 'pi', sessionId: 'pi-session', turnId: 'late' } }), 2000);
    expected = [2000, ...oldIds];
    await h.call(crew => crew.readOlder('x'));
  }
  const latest = deferred(); backend.gate = latest;
  await h.run(() => gate.resolve());
  if (boundary !== 'older') assert.equal(first.signal.aborted, true, 'session and deletion invalidate the old read');
  assert.deepEqual(room().rounds.map(round => round.messageId), boundary === 'older' ? oldIds : [], 'the obsolete response was not published');
  if (boundary === 'session' || boundary === 'seat') assert.deepEqual(retractable(room()), [], 'the late old reply cannot restore old actions while the new reply is pending');
  await h.run(() => latest.resolve());
  assert.deepEqual(room().rounds.map(round => round.messageId), expected);
  if (boundary === 'session' || boundary === 'seat') assert.deepEqual(retractable(room()), expected, 'only the new-session actions are restored');
});
