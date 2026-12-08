'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { originHome, MOUSE } = require('./mouse-bodies-fixture.cjs');

test('origin: cannot replace another registered local origin even after its identity claim moved', async t => {
  const h = await originHome(t, { otherLocal: true });
  assert.equal((await h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-b' })).status, 200);
  assert.equal((await h.claimIdentity(null)).status, 200);
  const claimed = await h.call('PATCH', '/api/agents/other-origin/settings', { homeIdentity: { id: MOUSE, aliases: [] } });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  const before = h.snapshot(), registration = (await h.call('GET', '/api/mouse-bodies')).body;
  const rejected = await h.swap({ mouse: MOUSE, workspaceId: 'other-local', device: 'device-a' });
  assert.equal(rejected.status, 409);
  assert.match(rejected.body.error, /另一个.*本机.*原身/);
  assert.deepEqual(h.snapshot(), before);
  assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body, registration);
});

test('origin: backed-up old rows disappear from the real retract candidate endpoint', async t => {
  const h = await originHome(t, { runner: 'pi' });
  const rt = h.ctx.manager.runtime('local-origin');
  rt.adoptSession('origin-pi-session', '旧原话撤回现场', 'pi');
  assert.equal(rt.switchSession(rt.sessions.find(item => item.sessionId === 'origin-pi-session').localSessionId).ok, true);
  const file = path.join(h.fakeHome, 'origin-session.jsonl');
  fs.writeFileSync(file, [{ type: 'session', id: rt.sessionId },
    { type: 'message', id: 'origin-head', parentId: null }].map(row => JSON.stringify(row)).join('\n') + '\n');
  t.mock.method(rt, 'currentSessionFile', () => file);
  for (const row of h.localRows) h.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(JSON.stringify({
    dm: true, localSessionId: rt.localSessionId, retractBoundary: { runner: 'pi', sessionId: rt.sessionId,
      boundary: { sessionId: rt.sessionId, entryId: 'origin-head' }, turnId: `origin-turn-${row.id}`,
      startedAfterMessageId: row.id - 1, preceding: [], queuedMessageIds: [] } }), row.id);
  const before = await h.call('GET', '/api/agent/local-origin/rounds?from=1');
  assert.equal(before.status, 200);
  assert.deepEqual(before.body.rounds.map(row => row.messageId), h.localRows.map(row => row.id), '正对照：两条旧原话原先真能撤回');
  for (const row of h.localRows) {
    assert.equal((await h.call('GET', `/api/agent/local-origin/rounds?messageId=${row.id}`)).status, 200, '正对照：点下去也能撤');
  }
  const changed = await h.swap();
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const after = await h.call('GET', '/api/agent/local-origin/rounds?from=1');
  assert.deepEqual(after.body.rounds, []);
  for (const row of h.localRows) {
    const checked = await h.call('GET', `/api/agent/local-origin/rounds?messageId=${row.id}`);
    assert.equal(checked.status, 404);
    assert.equal(checked.body.code, 'message_not_found');
  }
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM conversation_moved_messages').get().n, 2);
});
