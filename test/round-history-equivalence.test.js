'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StatementSync } = require('node:sqlite');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const RetractService = require('../src/lib/retract-service');
const ReferenceService = require('./fixtures/retract-reference/retract-service');

function fixture(t, history = 0) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'round-history-'));
  const store = open(path.join(root, 'store.db'));
  const repository = new ConversationRepository(store);
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'pi-session' })}\n${JSON.stringify({ type: 'message', id: 'head', parentId: null })}\n`);
  const runtime = { localSessionId: 'current', sessionId: 'pi-session', sessions: [{ localSessionId: 'current', startedAt: '2026-01-02T00:00:00.000Z' }],
    currentSessionFile: () => file, retractionBlocked: () => null };
  const manager = { get: id => id === 'window' ? { id, transport: 'local', runner: 'pi' } : null, runtime: () => runtime };
  const archive = { ready: true, directory: path.join(root, 'archive'), repository };
  const actual = new RetractService({ manager, store, archive });
  const reference = new ReferenceService({ manager, store, archive });
  const insert = (role, data, ts = '2026-01-02T00:10:00.000Z') => Number(store.msg.insert.run(
    'dm-window', role, 'message', ts, typeof data === 'string' ? data : JSON.stringify(data)).lastInsertRowid);
  store.transaction(() => {
    for (let i = 0; i < history; i++) insert('user', { localSessionId: 'old', index: i, padding: 'a'.repeat(6000) }, '2025-12-01T00:00:00.000Z');
  })();
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { store, runtime, actual, reference, insert, manager, archive, file };
}

function marker(startedAfterMessageId, queuedMessageIds = []) {
  return { runner: 'pi', sessionId: 'pi-session', boundary: { sessionId: 'pi-session', entryId: 'head' },
    turnId: 'turn', startedAfterMessageId, queuedMessageIds, preceding: [] };
}

function measured(action) {
  const originalAll = StatementSync.prototype.all;
  const originalGet = StatementSync.prototype.get;
  const originalParse = JSON.parse;
  let rows = 0;
  const parses = new Map();
  StatementSync.prototype.all = function (...args) {
    const result = originalAll.apply(this, args);
    if (/^\s*SELECT\b/i.test(this.sourceSQL)) rows += result.length;
    return result;
  };
  StatementSync.prototype.get = function (...args) {
    const result = originalGet.apply(this, args);
    if (/^\s*SELECT\b/i.test(this.sourceSQL) && result !== undefined) rows++;
    return result;
  };
  JSON.parse = function (text, ...args) {
    if (typeof text === 'string' && text.includes('rowTag')) parses.set(text, (parses.get(text) || 0) + 1);
    return originalParse.call(this, text, ...args);
  };
  try { return { result: action(), rows, parses: [...parses.values()] }; }
  finally { StatementSync.prototype.all = originalAll; StatementSync.prototype.get = originalGet; JSON.parse = originalParse; }
}

test('the paged list and single-round check match the original across older history sizes', t => {
  const counts = [];
  const clickCounts = [];
  for (const n of [0, 2000, 8000]) {
    const h = fixture(t, n);
    const target = 10001;
    const insert = h.store.db.prepare('INSERT INTO messages (id, channel, role, content, ts, metadata) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run(target, 'dm-window', 'user', 'message', '2026-01-02T00:10:00.000Z', JSON.stringify({
      rowTag: 'page', dm: true, localSessionId: 'current', retractBoundary: marker(target - 1),
    }));
    insert.run(target + 1, 'dm-window', 'assistant', 'message', '2026-01-02T00:10:00.000Z', JSON.stringify({
      rowTag: 'answer', localSessionId: 'current', turn: { id: 'turn' },
    }));
    const old = h.reference.list('window').rounds;
    const part = measured(() => h.actual.page('window', target, 1));
    assert.deepEqual(part.result.rounds, old.map(({ after, ...round }) => round));
    assert.equal(part.result.next, target + 1);
    assert.ok(part.rows > 0);
    assert.ok(part.parses.length > 0);
    assert.ok(part.parses.every(count => count === 1));
    counts.push([part.rows, part.parses.length]);
    const click = measured(() => h.actual.one('window', target));
    assert.deepEqual(click.result, { round: old[0] });
    assert.ok(click.rows > 0);
    assert.ok(click.parses.length > 0);
    assert.ok(click.parses.every(count => count === 1));
    clickCounts.push([click.rows, click.parses.length]);
  }
  assert.deepEqual(counts[1], counts[0]);
  assert.deepEqual(counts[2], counts[0]);
  assert.deepEqual(clickCounts[1], clickCounts[0]);
  assert.deepEqual(clickCounts[2], clickCounts[0]);
});

test('paged query reads only the requested rows even when many newer rows follow', t => {
  const h = fixture(t);
  const target = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: marker(0) });
  for (let i = 0; i < 20; i++) h.insert('assistant', { localSessionId: 'current', turn: { id: `turn-${i}` } });
  const original = StatementSync.prototype.all;
  const pageReads = [];
  let pageSql;
  t.mock.method(StatementSync.prototype, 'all', function (...args) {
    const result = original.apply(this, args);
    if (/SELECT id, content, metadata, ts, role FROM messages\s+WHERE channel = \? AND id >= \?/i.test(this.sourceSQL)) {
      pageReads.push(result.length);
      pageSql = this.sourceSQL;
    }
    return result;
  });
  const page = h.actual.page('window', target, 1);
  assert.deepEqual(pageReads, [1]);
  const plan = h.store.db.prepare(`EXPLAIN QUERY PLAN ${pageSql}`).all('dm-window', target, 1);
  assert.match(plan.map(row => row.detail).join(' '), /SEARCH messages USING (?:COVERING )?INDEX/);
  assert.deepEqual(page.rounds.map(row => row.messageId), [target]);
  assert.equal(page.next, target + 1);
});

test('archived imported ids follow the database mapping and updated archive file', t => {
  const h = fixture(t, 5);
  const target = h.insert('user', { rowTag: 'archive', dm: true, localSessionId: 'current', retractBoundary: marker(5) });
  fs.mkdirSync(h.archive.directory);
  const archiveFile = path.join(h.archive.directory, 'seat.jsonl');
  const entry = { windowId: 'window', messageId: 99 };
  fs.writeFileSync(archiveFile, `${JSON.stringify(entry)}\n`);
  h.store.db.prepare('INSERT INTO conversation_archive_imports VALUES (?, ?, ?, ?)').run('', 'seat', 99, target);
  assert.deepEqual(h.actual.page('window', target, 20).rounds, []);
  assert.throws(() => h.actual.one('window', target), error => error.code === 'archived_round');
  fs.writeFileSync(archiveFile, `${JSON.stringify({ ...entry, messageId: 98 })}\n`);
  fs.utimesSync(archiveFile, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  assert.deepEqual(h.actual.page('window', target, 20).rounds.map(row => row.messageId), [target]);
  assert.deepEqual(h.actual.one('window', target).round, h.reference.list('window').rounds[0]);
});

test('an unmatched non-imported archive entry adds one mapping parse per target row', t => {
  const h = fixture(t);
  const target = h.insert('user', { rowTag: 'unmatched', dm: true, localSessionId: 'current', retractBoundary: marker(0) });
  fs.mkdirSync(h.archive.directory);
  fs.writeFileSync(path.join(h.archive.directory, 'seat.jsonl'), `${JSON.stringify({ windowId: 'window', messageId: target, content: 'other' })}\n`);
  const page = measured(() => h.actual.page('window', target, 1));
  assert.deepEqual(page.result.rounds.map(row => row.messageId), [target]);
  assert.deepEqual(page.parses, [2]);
  const one = measured(() => h.actual.one('window', target));
  assert.equal(one.result.round.messageId, target);
  assert.deepEqual(one.parses, [2]);
});

test('page offers the opening row when another row in the round is archived, then click refuses', t => {
  const h = fixture(t, 5);
  const target = h.insert('user', { rowTag: 'target', dm: true, localSessionId: 'current', retractBoundary: marker(5) });
  const answer = h.insert('assistant', { rowTag: 'answer', localSessionId: 'current', turn: { id: 'turn' } });
  fs.mkdirSync(h.archive.directory);
  fs.writeFileSync(path.join(h.archive.directory, 'seat.jsonl'), `${JSON.stringify({ windowId: 'window', messageId: 99 })}\n`);
  h.store.db.prepare('INSERT INTO conversation_archive_imports VALUES (?, ?, ?, ?)').run('', 'seat', 99, answer);
  assert.deepEqual(h.reference.list('window').rounds, []);
  assert.deepEqual(h.actual.page('window', target, 1).rounds.map(row => row.messageId), [target]);
  assert.throws(() => h.actual.one('window', target), error => error.code === 'round_unavailable');
});

test('assistant opener before a late old-session user stays visible', t => {
  const h = fixture(t, 5);
  const opener = h.insert('assistant', { rowTag: 'opener', localSessionId: 'current', retractBoundary: marker(5) });
  h.insert('user', { rowTag: 'old-late', localSessionId: 'old' });
  h.insert('user', { rowTag: 'current', dm: true, localSessionId: 'current', retractBoundary: marker(7) });
  const expected = h.reference.list('window').rounds.find(round => round.messageId === opener);
  assert.ok(expected);
  assert.deepEqual(h.actual.one('window', opener).round, expected);
});

test('an assistant-only current session still finds its opener', t => {
  const h = fixture(t, 5);
  const opener = h.insert('assistant', { rowTag: 'opener', localSessionId: 'current', retractBoundary: marker(5) });
  const expected = h.reference.list('window').rounds.find(round => round.messageId === opener);
  assert.ok(expected);
  assert.deepEqual(h.actual.one('window', opener).round, expected);
});

test('a queued message from before the session is included in both algorithms', t => {
  const h = fixture(t, 5);
  const queued = h.insert('user', { rowTag: 'queued', dm: true, localSessionId: 'old' }, '2025-12-01T00:00:01.000Z');
  const target = h.insert('user', { rowTag: 'target', dm: true, localSessionId: 'current', retractBoundary: marker(queued, [queued]) });
  const expected = h.reference.list('window').rounds.find(round => round.messageId === target);
  assert.equal(expected.after, 2);
  assert.deepEqual(h.actual.one('window', target).round, expected);
});

test('startedAfterMessageId pulls an older late row into the selected round', t => {
  const h = fixture(t, 5);
  const late = h.insert('user', { rowTag: 'late', localSessionId: 'old' }, '2025-12-01T00:00:01.000Z');
  const target = h.insert('user', { rowTag: 'target', dm: true, localSessionId: 'current', retractBoundary: marker(late - 1) });
  const expected = h.reference.list('window').rounds.find(round => round.messageId === target);
  assert.equal(expected.after, 2);
  assert.deepEqual(h.actual.one('window', target).round, expected);
});

test('missing session index falls back to the original result and logs a reason', t => {
  const h = fixture(t, 5);
  const target = h.insert('user', { rowTag: 'current', dm: true, localSessionId: 'current', retractBoundary: marker(5) });
  h.store.db.exec('DROP INDEX idx_messages_session');
  const notices = [];
  h.actual.say = (...args) => notices.push(args);
  assert.deepEqual(h.actual.one('window', target).round, h.reference.list('window').rounds[0]);
  assert.equal(notices.length, 1);
  assert.match(notices[0][1], /session_index_unavailable/);
});

test('untrusted session start falls back to the original result and logs a reason', t => {
  const h = fixture(t, 5);
  h.runtime.sessions[0].startedAt = '2026-01-03T00:00:00.000Z';
  const target = h.insert('user', { rowTag: 'current', dm: true, localSessionId: 'current', retractBoundary: marker(5) });
  const notices = [];
  h.actual.say = (...args) => notices.push(args);
  assert.deepEqual(h.actual.one('window', target).round, h.reference.list('window').rounds[0]);
  assert.equal(notices.length, 1);
  assert.match(notices[0][1], /session_start_untrusted/);
  assert.equal(notices[0][2].agent, 'window');
});

test('mixed candidate markers are filtered the same way as the original list', t => {
  const h = fixture(t);
  const base = { localSessionId: 'current', retractBoundary: marker(0) };
  const direct = h.insert('user', { ...base, dm: true });
  const assistant = h.insert('assistant', base);
  h.insert('user', { ...base, dm: true, type: 'command' });
  h.insert('user', { ...base, dm: true, interjection: true });
  h.insert('user', { ...base, dm: true, source: 'telegram' });
  h.insert('user', { ...base, dm: true, localSessionId: 'old' });
  h.insert('user', { ...base, dm: true, retractBoundary: { ...marker(0), runner: 'claude' } });
  h.insert('user', { ...base, dm: true, retractBoundary: { ...marker(0), sessionId: 'other' } });
  const old = h.reference.list('window').rounds;
  assert.deepEqual(old.map(round => round.messageId), [direct, assistant]);
  const page = h.actual.page('window', direct, 200);
  assert.deepEqual(page.rounds, old.map(({ after, ...round }) => round));
  for (const round of old) assert.deepEqual(h.actual.one('window', round.messageId).round, round);
});

test('mixed rows and rounds split across pages preserve the original candidates', t => {
  const h = fixture(t);
  const target = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: marker(0) });
  h.insert('assistant', { localSessionId: 'current', turn: { id: 'turn' } });
  h.insert('user', { localSessionId: 'old', runner: 'pi' });
  h.insert('user', { localSessionId: 'current', command: '/help' });
  h.insert('user', { localSessionId: 'current', telegram: true });
  h.insert('user', '{bad');
  const old = h.reference.list('window').rounds;
  const first = h.actual.page('window', target, 1);
  assert.deepEqual(old, []);
  assert.deepEqual(first.rounds.map(row => row.messageId), [target]);
  assert.throws(() => h.actual.one('window', target), error => error.status === 409 && error.code === 'round_unavailable');
  const remainder = h.actual.page('window', first.next, 200);
  assert.deepEqual(remainder.rounds, []);
  assert.equal(remainder.next, null);
});

test('empty window and from beyond its last row return an empty page', t => {
  const h = fixture(t);
  assert.deepEqual(h.actual.page('window', 1, 200), { rounds: [], next: null });
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: marker(0) });
  assert.deepEqual(h.actual.page('window', id + 1, 200), { rounds: [], next: null });
});

test('a first current-session row slightly before startedAt still uses the bounded result', t => {
  const h = fixture(t, 5);
  const target = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: marker(5) }, '2026-01-01T23:59:59.997Z');
  const notices = [];
  h.actual.say = (...args) => notices.push(args);
  assert.deepEqual(h.actual.one('window', target).round, h.reference.list('window').rounds[0]);
  assert.equal(notices.length, 0);
});

test('untrusted start and a cross-session queued message preserve the original result', t => {
  const h = fixture(t, 5);
  const queued = h.insert('user', { dm: true, localSessionId: 'old' }, '2025-12-01T00:00:01.000Z');
  const target = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: marker(queued, [queued]) });
  h.runtime.sessions[0].startedAt = '2026-01-03T00:00:00.000Z';
  const notices = [];
  h.actual.say = (...args) => notices.push(args);
  const result = h.actual.one('window', target).round;
  assert.deepEqual(result, h.reference.list('window').rounds.find(row => row.messageId === target));
  assert.equal(result.after, 2);
  assert.equal(notices.length, 1);
});

test('invalid metadata before the trusted boundary is not read on the new path', t => {
  const h = fixture(t);
  const broken = h.insert('user', '{bad', '2025-12-01T00:00:00.000Z');
  const target = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: marker(broken) });
  assert.deepEqual(h.reference.list('window').rounds, []);
  assert.deepEqual(h.actual.page('window', target, 1).rounds.map(row => row.messageId), [target]);
  assert.equal(h.actual.one('window', target).round.messageId, target);
});

test('a reused message id is judged by its current window and metadata', async t => {
  const same = fixture(t);
  const deleted = same.insert('user', { dm: true, localSessionId: 'current', retractBoundary: marker(0) });
  same.store.db.prepare('DELETE FROM messages WHERE id = ?').run(deleted);
  const reused = same.insert('user', { dm: true, localSessionId: 'current', retractBoundary: marker(0) });
  assert.equal(reused, deleted);
  assert.deepEqual(same.actual.one('window', reused).round, same.reference.list('window').rounds[0]);
  assert.deepEqual(same.actual.page('window', reused, 1).rounds.map(row => row.messageId), [reused]);

  const other = fixture(t);
  const oldId = other.insert('user', { dm: true, localSessionId: 'current', retractBoundary: marker(0) });
  other.store.db.prepare('DELETE FROM messages WHERE id = ?').run(oldId);
  const otherId = Number(other.store.msg.insert.run('dm-other', 'user', 'other message', '2026-01-02T00:10:00.000Z', '{}').lastInsertRowid);
  assert.equal(otherId, oldId);
  assert.deepEqual(other.actual.page('window', oldId, 1).rounds, []);
  assert.throws(() => other.actual.one('window', oldId), error => error.status === 404 && error.code === 'message_not_found');
  for (const service of [other.actual, other.reference]) {
    await assert.rejects(service.retract('window', oldId, 'retract'), error => error.status === 404 && error.code === 'message_not_found');
  }
});
