'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { locator: claudeLocator } = require('../src/lib/runners/retract-claude');
const { locator: piLocator } = require('../src/lib/runners/retract-pi');
const { inspect } = require('../src/lib/round-eligibility');
const RetractService = require('../src/lib/retract-service');

function content(lines) {
  return Buffer.from(lines.map(line => JSON.stringify(line)).join('\n') + '\n');
}

function ends(lines) {
  const total = [];
  let at = 0;
  for (const line of lines) {
    at += Buffer.byteLength(JSON.stringify(line)) + 1;
    total.push(at);
  }
  return total;
}

const claudeFirst = { type: 'user', uuid: 'u1', message: { role: 'user', content: 'one' } };
const claudeAnswer = { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } };
const claudeCompact = { type: 'system', subtype: 'compact_boundary', uuid: 'c1' };
const claudeSummary = { type: 'user', isCompactSummary: true, uuid: 's1' };

test('claude marker cuts at the single matching row', () => {
  const lines = [claudeFirst, claudeAnswer];
  assert.equal(claudeLocator(content(lines))({ uuid: 'a1' }), ends(lines)[1]);
  assert.equal(claudeLocator(content(lines))({ uuid: null }), 0);
});

test('claude rejects a marker with no row or with two rows', () => {
  const lines = [claudeFirst, claudeAnswer, claudeAnswer];
  assert.throws(() => claudeLocator(content(lines))({ uuid: 'zz' }), /claude boundary missing/);
  assert.throws(() => claudeLocator(content(lines))({ uuid: 'a1' }), /claude boundary missing/);
});

test('claude rejects a marker that a later compaction sits behind', () => {
  const after = [claudeFirst, claudeAnswer, claudeCompact, claudeSummary];
  assert.throws(() => claudeLocator(content(after))({ uuid: 'a1' }), /claude session compacted/);
  const before = [claudeCompact, claudeSummary, claudeFirst, claudeAnswer];
  assert.equal(claudeLocator(content(before))({ uuid: 'a1' }), ends(before)[3]);
});

test('claude refuses an unreadable file before any marker is looked up', () => {
  assert.throws(() => claudeLocator(Buffer.from('{\n')), /unrecognized claude session/);
  assert.throws(() => claudeLocator(Buffer.from('{"note":"no type"}\n')), /unrecognized claude session/);
});

const piHead = { type: 'session', id: 'session-a' };
const piSetup = { type: 'model_change', id: 'setup', parentId: null };
const piUser = { type: 'message', id: 'u1', parentId: 'setup', message: { role: 'user', content: 'one' } };
const piAnswer = { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [] } };
const piCompact = { type: 'compaction', id: 'c1', parentId: 'a1', summary: 'summary' };

test('pi marker cuts at the entry on the active path', () => {
  const lines = [piHead, piSetup, piUser, piAnswer];
  assert.equal(piLocator(content(lines))({ sessionId: 'session-a', entryId: 'a1' }), ends(lines)[3]);
  assert.equal(piLocator(content(lines))({ sessionId: 'session-a', entryId: null }), ends(lines)[0]);
  assert.throws(() => piLocator(content(lines))({ sessionId: 'session-b', entryId: 'a1' }), /pi session changed/);
});

test('pi rejects an entry that is only on a side fork', () => {
  const lines = [piHead, piSetup, piUser, piAnswer, { type: 'message', id: 'u9', parentId: 'setup' }];
  assert.throws(() => piLocator(content(lines))({ sessionId: 'session-a', entryId: 'a1' }), /pi boundary missing/);
  assert.equal(piLocator(content(lines))({ sessionId: 'session-a', entryId: 'u9' }), ends(lines)[4]);
});

test('pi rejects a marker that a later compaction sits behind', () => {
  const after = [piHead, piSetup, piUser, piAnswer, piCompact];
  assert.throws(() => piLocator(content(after))({ sessionId: 'session-a', entryId: 'u1' }), /pi session compacted/);
  assert.equal(piLocator(content(after))({ sessionId: 'session-a', entryId: 'c1' }), ends(after)[4]);
});

test('pi refuses an unreadable chain before any marker is looked up', () => {
  assert.throws(() => piLocator(content([{ type: 'message', id: 'x', parentId: null }])), /unrecognized pi session/);
  assert.throws(() => piLocator(content([piHead, piSetup]).subarray(0, 40)), /unrecognized pi session/);
  assert.throws(() => piLocator(content([piHead, { type: 'message', id: 'x', parentId: 'gone' }])), /chain/);
  assert.throws(() => piLocator(content([piHead, { type: 'message', id: 'x', parentId: null },
    { type: 'message', id: 'x', parentId: 'x' }])), /chain/);
});

test('a marker that a compaction sits behind in an empty file keeps the old answer', () => {
  assert.throws(() => claudeLocator(content([claudeCompact]))({ uuid: null }), /claude session compacted/);
  assert.throws(() => piLocator(content([piHead, { ...piCompact, parentId: null }]))({ sessionId: 'session-a', entryId: null }),
    /pi session compacted/);
});

function fixture(t, { file, runner, sessionId, boundary }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'locate-table-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionFile = path.join(root, 'session.jsonl');
  if (file) fs.writeFileSync(sessionFile, file);
  const data = { dm: true, localSessionId: 'local-session', retractBoundary: { runner, sessionId, boundary,
    turnId: 'turn-1', startedAfterMessageId: 0, preceding: [], queuedMessageIds: [] } };
  const rows = [{ id: 1, role: 'user', metadata: JSON.stringify(data) }];
  const manager = { get: () => ({ id: 'window', transport: 'local', runner }),
    runtime: () => ({ localSessionId: 'local-session', sessionId, currentSessionFile: () => sessionFile,
      retractionBlocked: () => null }) };
  const store = { msg: { all: { all: () => rows } },
    db: { prepare: () => ({ get: (_channel, id) => rows.find(row => row.id === id) }) } };
  const archive = { ready: true, directory: path.join(root, 'archive'), repository: { archiveMessageIdsFor: () => [] } };
  const service = new RetractService({ manager, store, archive });
  return { inspect: () => inspect({ manager, store, archive, targetId: 1 }, 'window'), service };
}

test('an unrecognized session file answers no rounds instead of failing', t => {
  const claude = fixture(t, { file: '{\n', runner: 'claude', sessionId: 'claude-session', boundary: { uuid: 'a1' } });
  assert.deepEqual(claude.inspect().candidates, []);
  assert.throws(() => claude.service.one('window', 1), { status: 409, code: 'round_unavailable' });

  const pi = fixture(t, { file: `${JSON.stringify({ type: 'message', id: 'x', parentId: null })}\n`, runner: 'pi',
    sessionId: 'pi-session', boundary: { sessionId: 'pi-session', entryId: 'x' } });
  assert.deepEqual(pi.inspect().candidates, []);
  assert.throws(() => pi.service.one('window', 1), { status: 409, code: 'round_unavailable' });
});

test('a session file that cannot be read answers session_unavailable', t => {
  const claude = fixture(t, { runner: 'claude', sessionId: 'claude-session', boundary: { uuid: 'a1' } });
  assert.equal(claude.inspect().reason, 'session_unavailable');
  assert.throws(() => claude.service.one('window', 1), { status: 409, code: 'session_unavailable' });
});