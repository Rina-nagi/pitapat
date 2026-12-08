'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const DmAttachments = require('../src/lib/dm-attachments');
const { compare } = require('./fixtures/retract-reference/compare-rounds.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'round-matrix-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = path.join(root, 'original'); fs.mkdirSync(original);
  const file = path.join(original, 'session.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'pi-session' })}\n${JSON.stringify({ type: 'message', id: 'head', parentId: null, message: { role: 'user', content: 'hello' } })}\n`);
  const store = open(path.join(original, 'store.db'));
  new ConversationRepository(store);
  const insert = (role, metadata, ts = '2026-01-02T00:10:00.000Z') => Number(store.msg.insert.run('dm-window', role, 'message', ts,
    typeof metadata === 'string' ? metadata : JSON.stringify(metadata)).lastInsertRowid);
  const marker = (after, queuedMessageIds = []) => ({ runner: 'pi', sessionId: 'pi-session',
    boundary: { sessionId: 'pi-session', entryId: 'head' }, turnId: 'turn', startedAfterMessageId: after, queuedMessageIds, preceding: [] });
  return { root, store, insert, marker, save() { store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); store.close(); } };
}

test('three-entry comparison on a private round', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) });
  h.insert('assistant', { localSessionId: 'current', turn: { id: 'turn' } });
  h.save();
  const result = await compare(h.root, {}, id, 1, [id]);
  assert.deepEqual(result.page.rounds.map(row => row.messageId), [id]);
});

test('empty window has no round in any page', async t => {
  const h = fixture(t); h.save();
  const result = await compare(h.root, {}, 1, 200, []);
  assert.deepEqual(result.page, { rounds: [], next: null });
});

test('a page starting after the last row is empty', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) });
  h.save();
  const result = await compare(h.root, {}, id + 1, 200, []);
  assert.deepEqual(result.page, { rounds: [], next: null });
});

test('mixed candidate types use the original algorithm at all three entries', async t => {
  const h = fixture(t);
  const base = { localSessionId: 'current', retractBoundary: h.marker(0) };
  const direct = h.insert('user', { ...base, dm: true });
  const assistant = h.insert('assistant', base);
  h.insert('user', { ...base, dm: true, type: 'command' });
  h.insert('user', { ...base, dm: true, interjection: true });
  h.insert('user', { ...base, dm: true, source: 'telegram' });
  h.insert('user', { ...base, dm: true, localSessionId: 'old' });
  h.insert('user', { ...base, dm: true, retractBoundary: { ...h.marker(0), runner: 'claude' } });
  h.insert('user', { ...base, dm: true, retractBoundary: { ...h.marker(0), sessionId: 'other' } });
  h.save();
  const result = await compare(h.root, {}, direct, 200, [direct, assistant]);
  assert.deepEqual(result.page.rounds.map(row => row.messageId), [direct, assistant]);
});

test('a queued earlier message is compared at all three entries', async t => {
  const h = fixture(t);
  const queued = h.insert('user', { dm: true, localSessionId: 'old' }, '2025-12-01T00:00:01.000Z');
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(queued, [queued]) });
  h.save();
  const result = await compare(h.root, {}, id, 200, [id]);
  assert.equal(result.expected[0].after, 2);
});

test('a round continuing beyond its page matches all entries', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) });
  h.insert('assistant', { localSessionId: 'current', turn: { id: 'turn' } });
  h.insert('assistant', { localSessionId: 'current', turn: { id: 'turn' } });
  h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(3) });
  h.save();
  const result = await compare(h.root, {}, id, 1, [id]);
  assert.equal(result.page.rounds[0].messageId, id);
  assert.notEqual(result.page.next, null);
  assert.equal(result.expected.find(round => round.messageId === id).after, 3);
});

test('switching session after a successful click is compared on fresh copies', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) });
  h.save();
  const afterClick = { sessionId: 'changed', localSessionId: 'changed' };
  const result = await compare(h.root, {}, id, 200, [id], { afterClick });
  assert.equal(result.expected[0].messageId, id);
});

test('a new active turn after click is rechecked by retract', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) });
  h.save();
  const afterClick = { retractionBlocked: () => 'session_busy', beginRetraction: () => null };
  const result = await compare(h.root, {}, id, 200, [id], { afterClick });
  assert.equal(result.expected[0].messageId, id);
});

test('a later page does not invent the previous round opening', async t => {
  const h = fixture(t);
  h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) });
  const answer = h.insert('assistant', { localSessionId: 'current', turn: { id: 'turn' } });
  h.insert('assistant', { localSessionId: 'current', turn: { id: 'turn' } });
  h.save();
  const result = await compare(h.root, {}, answer, 200, []);
  assert.deepEqual(result.page.rounds, []);
});

test('late rows without the current session are included as in the original', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) });
  h.insert('user', { localSessionId: 'old' });
  h.insert('assistant', { type: 'notice' });
  h.insert('assistant', { type: 'command-output', id: 'shell' });
  h.insert('assistant', { type: 'background-task', action: 'finished', backgroundPlacement: 'standalone' });
  h.save();
  const result = await compare(h.root, {}, id, 200, [id]);
  assert.equal(result.expected[0].messageId, id);
});

test('startedAfter pulls a late old row into the selected round', async t => {
  const h = fixture(t);
  const late = h.insert('user', { localSessionId: 'old' }, '2025-12-01T00:00:01.000Z');
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(late - 1) });
  h.save();
  const result = await compare(h.root, {}, id, 200, [id]);
  assert.equal(result.expected[0].after, 2);
});

test('a missing session cut is compared at all three entries', async t => {
  const h = fixture(t);
  const marker = h.marker(0); marker.boundary.entryId = 'not-in-file';
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: marker });
  h.save();
  const result = await compare(h.root, {}, id, 200, [id]);
  assert.deepEqual(result.expected, []);
  assert.equal(result.page.rounds[0].messageId, id);
});

test('the current session can open with an assistant marker', async t => {
  const h = fixture(t);
  const id = h.insert('assistant', { localSessionId: 'current', retractBoundary: h.marker(0) });
  h.insert('user', { localSessionId: 'old' });
  h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(2) });
  h.save();
  const result = await compare(h.root, {}, id, 200, [id]);
  assert.ok(result.expected.some(row => row.messageId === id));
});

test('an archived candidate is rejected at all three entries', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) });
  const directory = path.join(h.root, 'original', 'archive'); fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'seat.jsonl'), `${JSON.stringify({ windowId: 'window', messageId: 99 })}\n`);
  h.store.db.prepare('INSERT INTO conversation_archive_imports VALUES (?, ?, ?, ?)').run('', 'seat', 99, id);
  h.save();
  const result = await compare(h.root, {}, id, 200, [id]);
  assert.deepEqual(result.expected, []);
  assert.deepEqual(result.page.rounds, []);
});

test('an archived answer offers a page candidate but refuses the cut', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) });
  const answer = h.insert('assistant', { localSessionId: 'current', turn: { id: 'turn' } });
  const directory = path.join(h.root, 'original', 'archive'); fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'seat.jsonl'), `${JSON.stringify({ windowId: 'window', messageId: 99 })}\n`);
  h.store.db.prepare('INSERT INTO conversation_archive_imports VALUES (?, ?, ?, ?)').run('', 'seat', 99, answer);
  h.save();
  const result = await compare(h.root, {}, id, 1, [id]);
  assert.deepEqual(result.expected, []);
  assert.deepEqual(result.page.rounds.map(row => row.messageId), [id]);
});

test('a changed old archive is re-read at all three entries', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) });
  const directory = path.join(h.root, 'original', 'archive'); fs.mkdirSync(directory);
  const file = path.join(directory, 'seat.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ windowId: 'window', messageId: 99 })}\n`);
  h.store.db.prepare('INSERT INTO conversation_archive_imports VALUES (?, ?, ?, ?)').run('', 'seat', 99, id);
  h.save();
  const beforeCompare = (view, original) => {
    assert.deepEqual(view.service.page('window', id, 200).rounds, []);
    const changed = `${JSON.stringify({ windowId: 'window', messageId: 98, note: 'changed' })}\n`;
    for (const root of [view.directory, original]) fs.writeFileSync(path.join(root, 'archive', 'seat.jsonl'), changed);
  };
  const result = await compare(h.root, {}, id, 200, [id], { beforeCompare });
  assert.deepEqual(result.page.rounds.map(row => row.messageId), [id]);
});

test('a session with no non-assistant row still matches all entries', async t => {
  const h = fixture(t);
  const id = h.insert('assistant', { localSessionId: 'current', retractBoundary: h.marker(0) });
  h.save();
  const result = await compare(h.root, {}, id, 200, [id]);
  assert.equal(result.expected[0].messageId, id);
});

test('a slightly early first current row matches at all entries', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) }, '2026-01-01T23:59:59.997Z');
  h.save();
  const result = await compare(h.root, {}, id, 200, [id]);
  assert.equal(result.expected[0].messageId, id);
});

test('an untrusted start with a queued older message matches at all entries', async t => {
  const h = fixture(t);
  const queued = h.insert('user', { dm: true, localSessionId: 'old' }, '2025-12-01T00:00:01.000Z');
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(queued, [queued]) });
  h.save();
  const state = { runtime: { sessions: [{ localSessionId: 'current', startedAt: '2026-01-03T00:00:00.000Z' }] } };
  const result = await compare(h.root, state, id, 200, [id]);
  assert.equal(result.expected[0].after, 2);
});

test('bad metadata in the current history matches all entries', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) });
  h.insert('assistant', '{bad');
  h.save();
  const result = await compare(h.root, {}, id, 200, [id]);
  assert.deepEqual(result.expected, []);
});

for (const placement of ['queued', 'between']) {
  test(`bad ${placement} row is refused before stopping at all entries`, async t => {
    const h = fixture(t);
    let id;
    if (placement === 'queued') {
      const bad = h.insert('user', '{bad');
      id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(bad, [bad]) });
    } else {
      id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(2) });
      h.insert('user', '{bad');
    }
    h.save();
    const result = await compare(h.root, {}, id, 200, [id], { allowedDifference: 'bad-selected' });
    assert.deepEqual(result.page.rounds.map(row => row.messageId), [id]);
  });
}

test('missing session preserves missing boundary across the three entries', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current' });
  h.save();
  await compare(h.root, { runtime: { localSessionId: null } }, id, 200, [id], { compareRegenerate: true });
});

test('unsupported windows still reject missing boundary messages', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current' });
  h.save();
  await compare(h.root, { config: { bridged: true }, runtime: { localSessionId: null } }, id, 200, [id], { compareRegenerate: true });
});

test('an active non-private assistant round is excluded and refused', async t => {
  const h = fixture(t);
  const id = h.insert('assistant', { localSessionId: 'current', retractBoundary: h.marker(0) });
  h.save();
  const result = await compare(h.root, { runtime: { readTurnSnapshot: () => ({ id: 'turn' }) } }, id, 200, [id], { activeNonPrivate: true });
  assert.deepEqual(result.page.rounds, []);
});

test('bad metadata before the bound follows the approved exception', async t => {
  const h = fixture(t);
  h.insert('user', '{bad', '2020-01-01T00:00:00.000Z');
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(1) });
  h.save();
  const result = await compare(h.root, {}, id, 200, [id], { allowedDifference: 'bad-before-bound' });
  assert.deepEqual(result.expected, []);
});

test('bad protected attachment history follows the approved exception', async t => {
  const h = fixture(t);
  const original = path.join(h.root, 'original');
  const { records: [attachment] } = (new DmAttachments(original, 'window')).save([{ name: 'file.txt', type: 'text/plain', data: Buffer.from('proof').toString('base64') }]);
  const old = h.insert('user', '{bad', '2020-01-01T00:00:00.000Z');
  const boundary = h.marker(old); boundary.preceding.push({ messageId: old, turnId: 'old' });
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: boundary, attachments: [attachment] });
  h.save();
  await compare(h.root, {}, id, 200, [id], { allowedDifference: 'protected-bad-attachment' });
});

test('Windows-shaped shared paths compare all entries without deleting the shared record', async t => {
  const h = fixture(t);
  const attachment = { name: 'file.txt', type: 'text/plain', path: 'C:\\example\\folder\\file.txt' };
  t.mock.method(DmAttachments.prototype, 'capture', records => records.map(record => ({ ...record, bytes: Buffer.from('proof') })));
  t.mock.method(DmAttachments.prototype, 'deleteCaptured', records => assert.deepEqual(records, []));
  const old = h.insert('user', { localSessionId: 'old', attachments: [attachment] }, '2020-01-01T00:00:00.000Z');
  const boundary = h.marker(old); boundary.preceding.push({ messageId: old, turnId: 'old' });
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: boundary, attachments: [attachment] });
  h.save();
  const result = await compare(h.root, {}, id, 200, [id]);
  assert.equal(result.expected[0].messageId, id);
});

for (const kind of ['object', 'string', 'sql-null', 'json-null']) {
  test(`retained historical metadata ${kind} is compared at all entries`, async t => {
    const h = fixture(t);
    const original = path.join(h.root, 'original');
    const { records: [attachment] } = (new DmAttachments(original, 'window')).save([{ name: 'file.txt', type: 'text/plain', data: Buffer.from('proof').toString('base64') }]);
    const historical = kind === 'object' ? { localSessionId: 'old', attachments: { path: attachment.path } }
      : kind === 'string' ? { localSessionId: 'old', attachments: [attachment.path] }
        : kind === 'json-null' ? 'null' : {};
    const old = h.insert('user', historical, '2020-01-01T00:00:00.000Z');
    if (kind === 'sql-null') h.store.db.prepare('UPDATE messages SET metadata = NULL WHERE id = ?').run(old);
    const boundary = h.marker(old); boundary.preceding.push({ messageId: old, turnId: 'old' });
    const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: boundary, attachments: [attachment] });
    h.save();
    const options = kind === 'json-null' ? { allowedDifference: 'protected-bad-attachment' } : {};
    await compare(h.root, {}, id, 200, [id], options);
  });
}

for (const escaped of [false, true]) {
  test(`shared retained attachment matches all entries (escaped=${escaped})`, async t => {
    const h = fixture(t);
    const original = path.join(h.root, 'original');
    const { records: [attachment] } = (new DmAttachments(original, 'window')).save([{ name: 'file.txt', type: 'text/plain', data: Buffer.from('proof').toString('base64') }]);
    let historical = JSON.stringify({ localSessionId: 'old', attachments: [attachment] });
    if (escaped) historical = historical.replace('file.txt', '\\u0066ile.txt');
    const old = h.insert('user', historical, '2020-01-01T00:00:00.000Z');
    const boundary = h.marker(old); boundary.preceding.push({ messageId: old, turnId: 'old' });
    const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: boundary, attachments: [attachment] });
    h.save();
    const result = await compare(h.root, {}, id, 200, [id]);
    assert.equal(result.expected[0].messageId, id);
  });
}

for (const differentWindow of [false, true]) {
  test(`reused message ids are checked in the current window (other=${differentWindow})`, async t => {
    const h = fixture(t);
    const original = h.insert('user', { localSessionId: 'old' }, '2020-01-01T00:00:00.000Z');
    h.store.db.prepare('DELETE FROM messages WHERE id = ?').run(original);
    const channel = differentWindow ? 'dm-other' : 'dm-window';
    const id = Number(h.store.msg.insert.run(channel, 'user', 'message', '2026-01-02T00:10:00.000Z',
      JSON.stringify({ dm: true, localSessionId: 'current', retractBoundary: h.marker(0) })).lastInsertRowid);
    assert.equal(id, original);
    h.save();
    const result = await compare(h.root, {}, id, 200, [id]);
    assert.equal(result.expected.length, differentWindow ? 0 : 1);
  });
}

test('a candidate before the computed time bound uses the original result', async t => {
  const h = fixture(t);
  const id = h.insert('assistant', { localSessionId: 'current', retractBoundary: h.marker(0) }, '2020-01-01T00:00:00.000Z');
  h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(id) });
  h.save();
  const result = await compare(h.root, {}, id, 200, [id]);
  assert.ok(result.expected.some(item => item.messageId === id));
});

test('unknown current-session start uses the reference result at every entry', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) });
  h.save();
  const result = await compare(h.root, { runtime: { sessions: [] } }, id, 200, [id]);
  assert.equal(result.expected[0].messageId, id);
});

for (const count of [0, 2000, 8000]) {
  test(`all entries match the reference after ${count} older rows`, async t => {
    const h = fixture(t);
    h.store.transaction(() => {
      for (let i = 0; i < count; i++) h.insert('user', { localSessionId: 'old', padding: 'x'.repeat(6000) }, '2020-01-01T00:00:00.000Z');
    })();
    const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(count) });
    h.save();
    const result = await compare(h.root, {}, id, 200, [id]);
    assert.equal(result.expected[0].messageId, id);
  });
}

test('a missing session index uses the reference result at every entry', async t => {
  const h = fixture(t);
  const id = h.insert('user', { dm: true, localSessionId: 'current', retractBoundary: h.marker(0) });
  h.store.db.exec('DROP INDEX idx_messages_session');
  h.save();
  const result = await compare(h.root, { missingIndex: true }, id, 200, [id]);
  assert.equal(result.expected[0].messageId, id);
});
