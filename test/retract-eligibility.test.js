'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StatementSync } = require('node:sqlite');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const archiveMessage = require('../kit/core/conversationArchive/ArchiveMessage');
const { inspect, archivedIds } = require('../src/lib/round-eligibility');
const RetractService = require('../src/lib/retract-service');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-eligibility-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const cfg = { id: 'window', transport: 'local', runner: 'pi' };
  const runtime = { localSessionId: 'local-session', sessionId: 'pi-session', currentSessionFile: () => file };
  const manager = { get: id => id === cfg.id ? cfg : null, runtime: () => runtime };
  const rows = [];
  const store = { msg: { all: { all: () => rows } },
    db: { prepare: () => ({ get: (_channel, id) => rows.find(row => row.id === id) }) } };
  const archive = { ready: true, directory: path.join(root, 'archive'), repository: { archiveMessageIdsFor: () => [] } };
  const write = entries => fs.writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const one = targetId => inspect({ manager, store, archive, targetId }, 'window');
  const eligible = () => rows.filter(row => one(row.id).candidates.length).map(row => row.id);
  return { cfg, rows, runtime, archive, manager, store, write, inspect: one, eligible };
}

function user(id, metadata) { return { id, role: 'user', metadata: JSON.stringify(metadata) }; }
function marker(entryId) { return { runner: 'pi', sessionId: 'pi-session', boundary: { sessionId: 'pi-session', entryId },
  turnId: `turn-${entryId}`, startedAfterMessageId: 2, preceding: [], queuedMessageIds: [] }; }

test('only the current session after the latest file compaction is eligible', t => {
  const h = fixture(t);
  h.write([{ type: 'session', id: 'pi-session' }, { type: 'message', id: 'before', parentId: null },
    { type: 'compaction', id: 'compact', parentId: 'before' }, { type: 'message', id: 'after', parentId: 'compact' }]);
  const dm = { dm: true, localSessionId: 'local-session' };
  h.rows.push(user(1, { ...dm, retractBoundary: marker('before') }));
  h.rows.push(user(2, { ...dm, retractBoundary: marker('after') }));
  h.rows.push(user(3, { ...dm }));
  assert.deepEqual(h.eligible(), [2]);
  h.cfg.transport = 'remote';
  assert.equal(h.inspect(2).reason, 'unsupported_window');
});

test('started current-session rounds include non-private markers but exclude commands and interjections', t => {
  const h = fixture(t);
  h.write([{ type: 'session', id: 'pi-session' }, { type: 'message', id: 'head', parentId: null }]);
  const dm = { dm: true, localSessionId: 'local-session', retractBoundary: marker('head') };
  h.rows.push(user(1, dm), user(2, { ...dm, source: 'telegram' }), user(3, { ...dm, type: 'command' }),
    user(4, { ...dm, interjection: 'pending' }), user(5, { ...dm, dm: false }),
    user(6, { ...dm, localSessionId: 'previous-session' }), user(7, { ...dm, retractBoundary: undefined }));
  assert.deepEqual(h.eligible(), [1, 5]);
  h.archive.ready = false;
  assert.equal(h.inspect(1).reason, 'session_unavailable');
});

test('a target or later row in the old archive makes the cut unavailable', t => {
  const h = fixture(t);
  h.write([{ type: 'session', id: 'pi-session' }, { type: 'message', id: 'head', parentId: null }]);
  const dm = { dm: true, localSessionId: 'local-session', retractBoundary: marker('head') };
  h.rows.push(user(1, dm), user(2, dm));
  fs.mkdirSync(h.archive.directory);
  const archiveFile = path.join(h.archive.directory, 'workspace.jsonl');
  h.archive.repository.archiveMessageIdsFor = (entries, _scope, ids) => entries.map(entry => entry.messageId).filter(id => ids.includes(id));
  fs.writeFileSync(archiveFile, `${JSON.stringify({ windowId: 'window', messageId: 2 })}\n`);
  assert.deepEqual(h.eligible(), []);
  fs.writeFileSync(archiveFile, `${JSON.stringify({ windowId: 'window', messageId: 1 })}\n`);
  assert.deepEqual(h.eligible(), [2]);
});

test('both operations reject unavailable rows before stopping a process', async t => {
  for (const scenario of ['previous session', 'before compaction', 'telegram', 'command', 'interjection', 'not direct', 'archive', 'unsupported', 'missing', 'busy']) {
    await t.test(scenario, async t => {
      const h = fixture(t);
      h.write([{ type: 'session', id: 'pi-session' }, { type: 'message', id: 'head', parentId: null },
        { type: 'compaction', id: 'compact', parentId: 'head' }, { type: 'message', id: 'after', parentId: 'compact' }]);
      const data = { dm: true, localSessionId: 'local-session', retractBoundary: marker('after') };
      if (scenario === 'previous session') data.localSessionId = 'old';
      if (scenario === 'before compaction') data.retractBoundary = marker('head');
      if (scenario === 'telegram') data.source = 'telegram';
      if (scenario === 'command') data.type = 'command';
      if (scenario === 'interjection') data.interjection = 'pending';
      if (scenario === 'not direct') data.dm = false;
      h.rows.push(user(1, data));
      if (scenario === 'unsupported') h.cfg.runner = 'acp';
      if (scenario === 'archive') {
        fs.mkdirSync(h.archive.directory);
        h.archive.repository.archiveMessageIdsFor = (entries, _scope, ids) => entries.map(entry => entry.messageId).filter(id => ids.includes(id));
        fs.writeFileSync(path.join(h.archive.directory, 'workspace.jsonl'), `${JSON.stringify({ windowId: 'window', messageId: 1 })}\n`);
      }
      let stopAttempts = 0;
      h.runtime.beginRetraction = () => { stopAttempts++; return null; };
      h.runtime.retractionBlocked = () => 'session_busy';
      const service = new RetractService({ manager: h.manager, store: h.store, archive: h.archive });
      for (const operation of ['retract', 'regenerate']) {
        await assert.rejects(service.retract('window', scenario === 'missing' ? 2 : 1, operation),
          { status: scenario === 'missing' ? 404 : 409 });
      }
      assert.equal(stopAttempts, scenario === 'busy' ? 2 : scenario === 'not direct' ? 1 : 0);
    });
  }
});

test('unsupported windows never expose candidates', t => {
  const h = fixture(t);
  for (const cfg of [{ transport: 'remote', runner: 'pi' }, { transport: 'terminal', runner: 'pi' },
    { transport: 'local', runner: 'acp' }, { transport: 'local', runner: 'exec' },
    { transport: 'local', runner: 'pi', bridged: true }]) {
    Object.assign(h.cfg, { bridged: false }, cfg);
    assert.equal(h.inspect(1).reason, 'unsupported_window');
    const service = new RetractService({ manager: h.manager, store: h.store, archive: h.archive });
    assert.deepEqual(service.page('window', 1, 200), { rounds: [], reason: 'unsupported_window' });
  }
});

function countStatements(action) {
  const saved = {};
  let count = 0;
  for (const method of ['all', 'get', 'run', 'iterate']) {
    saved[method] = StatementSync.prototype[method];
    StatementSync.prototype[method] = function counted(...args) {
      count += 1;
      return saved[method].apply(this, args);
    };
  }
  try { return { result: action(), count }; }
  finally { for (const method of Object.keys(saved)) StatementSync.prototype[method] = saved[method]; }
}

test('mixed old archive answers the same ids in batches, and 30 entries cost what 3 cost', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-archive-batch-'));
  const store = open(path.join(root, 'store.db'));
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const repository = new ConversationRepository(store);
  const directory = path.join(root, 'archive');
  fs.mkdirSync(directory);
  const one = { id: 'window', displayName: '一号鼠', workspace: 'seat', runner: 'pi', pi: { model: 'pi-model' } };
  const twin = { ...one, id: 'twin', displayName: '二号鼠' };
  const scope = { partition: '', workspaceId: 'seat' };
  const insert = (window, content) => {
    const at = '2026-01-01T00:00:00.000Z';
    const row = store.msg.insert.run(`dm-${window.id}`, 'user', content, at, JSON.stringify({ dm: true }));
    return store.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(row.lastInsertRowid));
  };
  const entryOf = (row, window) => archiveMessage(row, window).entry;
  repository.import({ messageId: 500, at: '2026-01-01T00:00:00.000Z', speaker: '她', windowId: 'window',
    source: 'App', content: 'mapped from another id' }, scope);
  const mappedId = store.db.prepare('SELECT message_id FROM conversation_archive_imports WHERE source_id = 500').get().message_id;
  const same = insert(one, 'same row');
  const bound = insert(one, 'bound to seat');
  repository.bind(bound, one, scope);
  const elsewhere = insert(twin, 'another window row');
  const mix = [
    entryOf(same, one),
    entryOf(bound, one),
    { ...entryOf(same, one), content: 'changed since archived' },
    { ...entryOf(elsewhere, twin), windowId: 'window' },
    entryOf(elsewhere, twin),
    { messageId: 900, at: '2026-01-01T00:00:00.000Z', speaker: '她', windowId: 'window', source: 'App', content: 'not in db' },
    { messageId: 500, at: '2026-01-01T00:00:00.000Z', speaker: '她', windowId: 'window', source: 'App', content: 'archived mapped' },
  ];
  const archive = { ready: true, directory, repository };
  fs.writeFileSync(path.join(directory, 'other.jsonl'), `${JSON.stringify(entryOf(same, one))}\n`);
  const own = (lines) => {
    fs.writeFileSync(path.join(directory, 'seat.jsonl'), lines.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  };

  const perEntry = () => {
    const ids = new Set();
    for (const file of fs.readdirSync(directory)) {
      const fileScope = { partition: '', workspaceId: file.slice(0, -6) };
      for (const line of fs.readFileSync(path.join(directory, file), 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line);
        if (entry.windowId !== 'window' || !Number.isSafeInteger(entry.messageId)) continue;
        const id = repository.archiveMessageId(entry, fileScope);
        if (id !== null) ids.add(id);
      }
    }
    return ids;
  };

  const ids = [same.id, bound.id, elsewhere.id, mappedId];
  own(Array.from({ length: 30 }, (_, at) => mix[at % mix.length]));
  const many = countStatements(() => archivedIds(archive, 'window', ids));
  assert.deepEqual([...many.result].sort(), [...perEntry()].sort());
  assert.deepEqual([...many.result].sort(), [same.id, bound.id, mappedId].sort());

  const oneByOne = countStatements(perEntry);
  assert.ok(oneByOne.count > many.count * 5, `逐条版 ${oneByOne.count} 次、批量版 ${many.count} 次`);

  own(mix.slice(0, 3));
  const few = countStatements(() => archivedIds(archive, 'window', ids));
  assert.equal(few.count, many.count);
});
