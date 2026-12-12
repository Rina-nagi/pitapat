'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const { sessionIndex } = require('../src/lib/ConversationExportPages');
const createRoundsRouter = require('../src/routes/rounds');
const ReferenceService = require('./fixtures/retract-reference/retract-service');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

async function fixture(t) {
  const { root } = temporaryRoot(t);
  const dbPath = path.join(root, 'test.db');
  const store = open(dbPath);
  const repository = new ConversationRepository(store);
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'pi-session' })}\n${JSON.stringify({ type: 'message', id: 'head', parentId: null })}\n`);
  const runtime = { localSessionId: 'current', sessionId: 'pi-session', sessions: [{ localSessionId: 'current', startedAt: '2026-01-01T00:00:00.000Z' }],
    currentSessionFile: () => file, retractionBlocked: () => null };
  const manager = { get: id => id === 'window' ? { id, transport: 'local', runner: 'pi' } : null, runtime: () => runtime };
  const archive = { ready: true, directory: path.join(root, 'archive'), repository };
  const insert = (role, data) => Number(store.msg.insert.run('dm-window', role, 'message', '2026-01-01T00:01:00.000Z', JSON.stringify(data)).lastInsertRowid);
  const boundary = { runner: 'pi', sessionId: 'pi-session', boundary: { sessionId: 'pi-session', entryId: 'head' },
    turnId: 'turn', startedAfterMessageId: 0, queuedMessageIds: [], preceding: [] };
  const target = insert('user', { dm: true, localSessionId: 'current', executionTurnId: 'turn', retractBoundary: boundary });
  const answer = insert('assistant', { localSessionId: 'current', turn: { id: 'turn' } });
  const app = express();
  app.use(express.json());
  app.use(createRoundsRouter({ manager, store, conversationArchive: archive, dbPath, logbook: null, userReports: null }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); store.close(); });
  const get = async query => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/agent/window/rounds${query}`);
    return { status: response.status, body: await response.json() };
  };
  const post = async (operation, messageId) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/agent/window/rounds/${operation}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messageId }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { get, post, target, answer, runtime, manager, archive, store, file };
}

test('paged and single-round HTTP preserve the legacy result and reject invalid queries', async t => {
  const h = await fixture(t);
  const old = { status: 200, body: new ReferenceService({ manager: h.manager, store: h.store, archive: h.archive }).list('window') };
  assert.equal(old.body.rounds.length, 1);
  const { after, ...expected } = old.body.rounds[0];
  const page = await h.get(`?from=${h.target}&limit=1`);
  assert.deepEqual(page, { status: 200, body: { rounds: [expected], next: h.answer } });
  assert.deepEqual(await h.get(`?from=${h.answer}&limit=1`), { status: 200, body: { rounds: [], next: null } });
  assert.deepEqual(await h.get(`?messageId=${h.target}`), { status: 200, body: { round: old.body.rounds[0] } });
  for (const query of ['?from=0', '?from=1&limit=201', '?from=1&limit=0', '?from=1&messageId=1', '?messageId=abc', '?limit=3']) {
    const invalid = await h.get(query);
    assert.equal(invalid.status, 400, query);
    assert.equal(invalid.body.code, 'invalid_query');
  }
  assert.equal(after, 1);
});

test('paged HTTP jumps over old sessions and keeps the current page and single-round check', async t => {
  const h = await fixture(t);
  h.store.db.prepare('UPDATE messages SET ts = ?, metadata = ?').run('2025-01-01T00:00:00.000Z', JSON.stringify({ localSessionId: 'previous' }));
  for (let i = 0; i < 400; i++) h.store.msg.insert.run('dm-window', 'user', 'old', '2025-01-01T00:00:00.000Z', '{}');
  const data = { dm: true, localSessionId: 'current', executionTurnId: 'new', retractBoundary: { runner: 'pi', sessionId: 'pi-session',
    boundary: { sessionId: 'pi-session', entryId: 'head' }, turnId: 'new', startedAfterMessageId: 402, preceding: [], queuedMessageIds: [] } };
  const target = Number(h.store.msg.insert.run('dm-window', 'user', 'current', '2026-01-02T00:00:01.000Z', JSON.stringify(data)).lastInsertRowid);
  const answer = Number(h.store.msg.insert.run('dm-window', 'assistant', 'answer', '2026-01-02T00:00:02.000Z', '{}').lastInsertRowid);
  h.runtime.sessions[0].startedAt = '2026-01-02T00:00:00.000Z';
  const first = await h.get('?from=1&limit=1');
  assert.deepEqual(first.body, { rounds: [{ messageId: target, clientMessageId: null, turnId: 'new', directMessage: true }], next: answer });
  assert.deepEqual((await h.get(`?from=${answer}&limit=1`)).body, { rounds: [], next: null });
  assert.equal((await h.get(`?messageId=${target}`)).body.round.messageId, target);
});

for (const start of ['unknown', 'untrusted']) test(`paged HTTP ignores ${start} session timestamps when rows carry the current identity`, async t => {
  const h = await fixture(t);
  if (start === 'unknown') h.runtime.sessions = [];
  else h.runtime.sessions[0].startedAt = '2026-01-02T00:00:00.000Z';
  const page = await h.get(`?from=${h.target}&limit=1`);
  assert.equal(page.status, 200);
  assert.equal(page.body.next, h.answer);
  assert.equal(page.body.rounds[0].messageId, h.target);
  assert.deepEqual((await h.get(`?from=${h.answer}&limit=1`)).body, { rounds: [], next: null });
  assert.equal((await h.get(`?messageId=${h.target}`)).body.round.messageId, h.target);
});

test('paged HTTP stops at an empty page when the current session has no marked rows', async t => {
  const h = await fixture(t);
  assert.equal((await h.get(`?from=${h.target}&limit=1`)).body.rounds[0].messageId, h.target);
  h.runtime.localSessionId = 'not-recorded';
  assert.deepEqual(await h.get(`?from=${h.target}&limit=1`), { status: 200, body: { rounds: [], next: null } });
});

test('paged HTTP preserves from and next when the session index is missing', async t => {
  const h = await fixture(t);
  const reference = new ReferenceService({ manager: h.manager, store: h.store, archive: h.archive }).list('window');
  const index = h.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?");
  assert.equal(index.get(sessionIndex)?.name, sessionIndex);
  h.store.db.exec(`DROP INDEX ${sessionIndex}`);
  assert.equal(index.get(sessionIndex), undefined, 'the session index is absent immediately before the HTTP request');
  const page = await h.get(`?from=${h.target}&limit=1`);
  assert.equal(page.status, 200);
  assert.equal(page.body.next, h.answer, 'a missing index must not terminate pagination');
  assert.deepEqual(page.body.rounds, reference.rounds.map(({ after, ...round }) => round));
});

test('paged HTTP resolves its lower bound with the existing covering session index', async t => {
  const h = await fixture(t), plans = [];
  const prepare = h.store.db.prepare;
  t.mock.method(h.store.db, 'prepare', function (sql, ...args) {
    if (/^SELECT MIN\(id\)/.test(sql)) {
      plans.push(prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all('dm-window', h.runtime.localSessionId));
    }
    return prepare.call(this, sql, ...args);
  });
  assert.equal((await h.get(`?from=${h.target}&limit=1`)).body.rounds[0].messageId, h.target);
  assert.equal(plans.length, 1);
  assert.ok(plans[0].some(row => row.detail.includes(`USING COVERING INDEX ${sessionIndex}`)), JSON.stringify(plans[0]));
});

test('paged HTTP does not read the session file, but a click rechecks it', async t => {
  const h = await fixture(t);
  fs.writeFileSync(h.file, '{invalid\n');
  const read = fs.readFileSync;
  let sessionReads = 0;
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (String(file) === h.file) sessionReads++;
    return read.call(this, file, ...args);
  });
  const page = await h.get(`?from=${h.target}`);
  assert.equal(page.status, 200);
  assert.equal(page.body.rounds.length, 1);
  assert.equal(sessionReads, 0);
  const one = await h.get(`?messageId=${h.target}`);
  assert.equal(one.status, 409);
  assert.equal(one.body.code, 'round_unavailable');
  assert.ok(sessionReads > 0);
});

test('new GET paths parse session lines at most once', async t => {
  const h = await fixture(t);
  const lines = [
    { type: 'session', id: 'pi-session', note: 'session-line-budget' },
    { type: 'message', id: 'head', parentId: null, note: 'session-line-budget' },
  ];
  fs.writeFileSync(h.file, `${lines.map(line => JSON.stringify(line)).join('\n')}\n`);
  const parse = JSON.parse;
  let count = 0;
  t.mock.method(JSON, 'parse', function (value, ...args) {
    if (typeof value === 'string' && value.includes('session-line-budget')) count++;
    return parse.call(this, value, ...args);
  });
  assert.equal((await h.get(`?from=${h.target}`)).status, 200);
  assert.equal(count, 0);
  assert.equal((await h.get(`?messageId=${h.target}`)).status, 200);
  assert.equal(count, lines.length);
});

test('a later malformed row keeps both POST operations aligned with the original', async t => {
  const h = await fixture(t);
  h.store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run('{bad', h.answer);
  const reference = new ReferenceService({ manager: h.manager, store: h.store, archive: h.archive });
  assert.deepEqual(reference.list('window').rounds, []);
  assert.equal((await h.get(`?from=${h.target}&limit=1`)).body.rounds[0].messageId, h.target);
  const one = await h.get(`?messageId=${h.target}`);
  assert.equal(one.status, 409);
  assert.equal(one.body.code, 'round_unavailable');
  for (const operation of ['retract', 'regenerate']) {
    let expected;
    try { await reference.retract('window', h.target, operation); }
    catch (error) { expected = error; }
    assert.equal(expected.status, 409);
    assert.equal(expected.code, 'round_unavailable');
    const actual = await h.post(operation, h.target);
    assert.deepEqual(actual, { status: expected.status, body: { error: expected.message, code: expected.code } });
  }
});

test('a click does not authorize retract or regenerate after the current session changes', async t => {
  const h = await fixture(t);
  assert.equal((await h.get(`?messageId=${h.target}`)).status, 200);
  h.runtime.localSessionId = 'next';
  h.runtime.sessions.push({ localSessionId: 'next', startedAt: '2026-01-01T00:02:00.000Z' });
  for (const operation of ['retract', 'regenerate']) {
    const result = await h.post(operation, h.target);
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'round_unavailable');
  }
});

test('page uses the same unavailability reasons as the legacy list', async t => {
  const h = await fixture(t);
  h.runtime.retractionBlocked = () => 'shell_busy';
  assert.deepEqual((await h.get('?from=1')).body, { rounds: [], reason: 'shell_busy' });
  const one = await h.get(`?messageId=${h.target}`);
  assert.equal(one.status, 409);
  assert.equal(one.body.code, 'shell_busy');
  h.runtime.retractionBlocked = () => null;
  h.archive.ready = false;
  assert.deepEqual((await h.get('?from=1')).body, { rounds: [], reason: 'session_unavailable' });
  h.archive.ready = true;
  h.runtime.currentSessionFile = () => null;
  assert.deepEqual((await h.get('?from=1')).body, { rounds: [], reason: 'session_unavailable' });
  h.runtime.localSessionId = null;
  assert.deepEqual((await h.get('?from=1')).body, { rounds: [], reason: 'no_session' });
  h.manager.get = () => ({ transport: 'remote', runner: 'pi' });
  assert.deepEqual((await h.get('?from=1')).body, { rounds: [], reason: 'unsupported_window' });
  h.manager.get = () => null;
  const missing = await h.get('?from=1');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'window_not_found');
});
