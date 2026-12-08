'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const ConversationArchive = require('../kit/core/conversationArchive/ConversationArchive');
const archiveMessage = require('../kit/core/conversationArchive/ArchiveMessage');
const RecallSearch = require('../kit/core/recall/RecallSearch');
const { recall } = require('../src/lib/recall-query');
const MAX_CONTENT_CHARACTERS = require('../kit/core/conversationArchive/maxContentCharacters');
const conversationOrigins = require('../src/lib/conversationOrigins');
const { createWorkspaceArchive } = require('../src/lib/workspace-archive');
const perms = require('./permission-fixture');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-database-'));
  const dbPath = path.join(root, 'store.db');
  let store = open(dbPath);
  const windows = [
    { id: 'one', displayName: '一号鼠', workspace: 'shared', runner: 'pi', pi: { model: 'pi-model' } },
    { id: 'two', displayName: '二号鼠', workspace: 'shared', runner: 'claude', model: 'opus' },
    { id: 'three', displayName: '三号鼠', workspace: 'other', runner: 'claude', model: 'sonnet' },
  ];
  const reports = [];
  const create = () => new ConversationArchive({ directory: path.join(root, 'archive'),
    repository: new ConversationRepository(store), getOrigins: () => windows,
    onReport: (level, text) => reports.push({ level, text }) });
  let archive = create();
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, windows, reports, get store() { return store; }, get archive() { return archive; },
    restart() { store.close(); store = open(dbPath); archive = create(); return archive; },
    insert(window, role, content, metadata = {}) {
      const inserted = store.msg.insert.run(`dm-${window.id}`, role, content, '2026-01-01T00:00:00.000Z', JSON.stringify(metadata));
      return store.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(inserted.lastInsertRowid));
    },
  };
}

function writeArchive(h, window, entries, device) {
  const file = h.archive.fileFor(window.workspace, device);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map(entry => typeof entry === 'string' ? entry : JSON.stringify(entry)).join('\n') + '\n');
  return file;
}

const BACKUP = { created: 'isolated-test-backup' };

test('message deletion removes foreign keys and rolls back if a row belongs to another window', t => {
  const h = fixture(t), [one, two] = h.windows;
  const first = h.insert(one, 'user', 'first');
  const other = h.insert(two, 'user', 'other');
  assert.equal(h.archive.backfill(BACKUP).ready, true);
  assert.throws(() => h.archive.repository.deleteMessages(one.id, [first.id, other.id]), /message deletion failed/);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM conversation_message_origins WHERE message_id = ?').get(first.id).n, 1);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM messages WHERE id = ?').get(first.id).n, 1);
  h.archive.repository.deleteMessages(one.id, [first.id]);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM conversation_message_origins WHERE message_id = ?').get(first.id).n, 0);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM messages WHERE id = ?').get(first.id).n, 0);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM messages WHERE id = ?').get(other.id).n, 1);
});

test('database projection reuses one policy, includes both heartbeat replies and excludes system traffic', t => {
  const h = fixture(t), [one, two, three] = h.windows;
  h.insert(one, 'user', '换行\n「引号」😀', { attachments: [{ name: '原图.png' }] });
  for (const caller of ['dm', 'self-wake', 'heartbeat', 'heartbeat:bridge']) h.insert(one, 'assistant', `proof ${caller}`, { caller });
  for (const caller of ['group:bridge', 'meeting', 'wash', 'order:dispatcher-notify', 'dm:home']) h.insert(one, 'assistant', `excluded ${caller}`, { caller });
  h.insert(one, 'assistant', 'unknown', {});
  h.insert(one, 'system', 'system proof');
  h.insert(one, 'tool', 'tool proof');
  h.insert(two, 'user', '手机原话', { source: 'telegram' });
  h.insert(three, 'assistant', '别工作区 proof', { caller: 'dm:post' });
  assert.equal(h.archive.backfill(BACKUP).ready, true);
  const shared = h.archive.sourceFor(one);
  assert.equal(shared.length, 6);
  assert.equal(shared[0].content, '换行\n「引号」😀\n附件 1 个：原图.png');
  assert.equal(shared[1].brain, 'pi');
  assert.equal(shared[1].model, 'pi-model');
  assert.equal(shared.at(-1).source, 'TG');
  assert.equal(h.archive.sourceFor(three)[0].model, 'sonnet');
  const page = recall(h.store.db, { term: 'proof', partition: '', workspaceId: 'shared', channel: null, edge: null, indexed: false });
  const output = new RecallSearch().renderPage('proof', page);
  assert.match(output, /「proof」这一页 4 条命中/);
  assert.match(output, /一号鼠（心跳）/);
  assert.doesNotMatch(output, /excluded|system proof|tool proof|别工作区/);
  assert.equal(fs.existsSync(path.join(h.root, 'archive')), false);
});

test('import restores missing and reused ids, keeps existing rows byte-for-byte and is idempotent across restart', t => {
  const h = fixture(t), [one] = h.windows;
  const collision = h.insert(one, 'user', 'new text already using old id');
  const retained = h.insert(one, 'assistant', 'retained reply', { caller: 'dm' });
  const original = h.store.db.prepare('SELECT * FROM messages ORDER BY id').all();
  const collisionEntry = { ...archiveMessage(collision, one).entry, content: 'old archived text' };
  const missing = { ...archiveMessage(collision, one).entry, messageId: 99, content: 'archive only' };
  const file = writeArchive(h, one, [collisionEntry, archiveMessage(retained, one).entry, missing, '{broken-private-text']);
  const before = fs.readFileSync(file);
  const result = h.archive.backfill(BACKUP);
  assert.equal(result.ready, true);
  const scope = { partition: '', workspaceId: one.workspace };
  assert.equal(h.archive.repository.archiveMessageId(archiveMessage(retained, one).entry, scope), retained.id);
  assert.notEqual(h.archive.repository.archiveMessageId(collisionEntry, scope), collision.id);
  assert.equal(h.archive.repository.archiveMessageId({ ...collisionEntry, content: 'not archived' }, scope),
    h.archive.repository.archiveMessageId(collisionEntry, scope));
  assert.deepEqual(result.workspaces.map(s => [s.lines, s.imported, s.collision, s.duplicate, s.invalid]), [[4, 1, 1, 1, 1]]);
  assert.deepEqual(h.store.db.prepare('SELECT * FROM messages WHERE id <= 2 ORDER BY id').all(), original);
  assert.deepEqual(h.archive.sourceFor(one).map(entry => entry.content).sort(), ['archive only', 'new text already using old id', 'old archived text', 'retained reply'].sort());
  assert.deepEqual(fs.readFileSync(file), before);
  const count = h.store.db.prepare('SELECT COUNT(*) n FROM messages').get().n;
  const restarted = h.restart().backfill(BACKUP);
  assert.equal(restarted.ready, true);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM messages').get().n, count);
  assert.equal(restarted.workspaces[0].duplicate, 3);
  h.store.db.exec('DELETE FROM conversation_archive_imports');
  assert.equal(h.restart().backfill(BACKUP).ready, true);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM messages').get().n, count);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(JSON.stringify(h.reports).includes('private-text'), false);
});

test('targeted archive mapping matches the full mapping for imported, moved, reused and duplicate ids', t => {
  const h = fixture(t), [one, two] = h.windows;
  const retained = h.insert(one, 'user', 'unchanged');
  const collision = h.insert(one, 'user', 'new text');
  const other = h.insert(two, 'user', 'other window');
  const entry = archiveMessage(retained, one).entry;
  const collisionEntry = { ...archiveMessage(collision, one).entry, content: 'old text' };
  const otherEntry = { ...archiveMessage(other, two).entry, windowId: one.id };
  const entries = [entry, { ...entry, content: 'different projection' }, collisionEntry, otherEntry];
  writeArchive(h, one, [entry, collisionEntry]);
  assert.equal(h.archive.backfill(BACKUP).ready, true);
  const repo = h.archive.repository;
  const scope = { partition: '', workspaceId: one.workspace };
  const imported = repo.archiveMessageId(collisionEntry, scope);
  h.store.db.prepare('INSERT INTO conversation_moved_sources (partition, workspace_id, source_id, projection) VALUES (?, ?, ?, ?)')
    .run(scope.partition, scope.workspaceId, retained.id, ConversationRepository.projection(entry));
  h.store.db.prepare('DELETE FROM conversation_archive_imports WHERE partition = ? AND workspace_id = ? AND source_id = ?')
    .run(scope.partition, scope.workspaceId, retained.id);
  for (const ids of [[], [retained.id], [collision.id], [imported], [other.id], [retained.id, collision.id, imported, other.id]]) {
    const expected = [...new Set(repo.archiveMessageIds(entries, scope).filter(id => ids.includes(id)))].sort((a, b) => a - b);
    assert.deepEqual(repo.archiveMessageIdsFor(entries, scope, ids).sort((a, b) => a - b), expected);
  }
});

test('an old id already owned by another workspace is a collision even when its message fields match', t => {
  const h = fixture(t), [one] = h.windows;
  const other = { ...one, workspace: 'other' };
  const row = h.insert(one, 'user', 'same raw message fields');
  h.archive.record(row, other);
  const before = h.store.db.prepare('SELECT * FROM messages WHERE id = ?').get(row.id);
  writeArchive(h, one, [archiveMessage(row, one).entry]);
  const result = h.archive.backfill(BACKUP);
  assert.equal(result.ready, true);
  assert.equal(result.workspaces[0].collision, 1);
  assert.equal(h.archive.sourceFor(one).length, 1);
  assert.equal(h.archive.sourceFor(other).length, 1);
  assert.notEqual(h.archive.sourceFor(one)[0].messageId, row.id);
  assert.deepEqual(h.store.db.prepare('SELECT * FROM messages WHERE id = ?').get(row.id), before);
  assert.equal(h.restart().backfill(BACKUP).ready, true);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM messages').get().n, 2);
});

test('projection clips at the named Unicode limit and preserves an imported truncated marker', t => {
  const h = fixture(t), [one] = h.windows;
  one.displayName = '她';
  const row = h.insert(one, 'assistant', `${'鼠'.repeat(MAX_CONTENT_CHARACTERS)}尾巴`, { caller: 'dm' });
  const projected = archiveMessage(row, one).entry;
  assert.equal(Array.from(projected.content).length, MAX_CONTENT_CHARACTERS);
  assert.equal(projected.content.endsWith('尾巴'), false);
  assert.equal(projected.truncated, true);
  writeArchive(h, one, [{ ...projected, messageId: 100 }]);
  assert.equal(h.archive.backfill(BACKUP).ready, true);
  assert.equal(h.archive.sourceFor(one).length, 2);
  assert.equal(h.archive.sourceFor(one)[1].truncated, true);
  assert.equal(h.archive.sourceFor(one)[1].brain, 'pi');
  assert.equal(h.archive.sourceFor(one)[1].model, 'pi-model');
});

test('backup failure never starts import, and database failure rolls the whole import back before cutover', t => {
  const h = fixture(t), [one] = h.windows;
  const row = h.insert(one, 'user', 'retained');
  const file = writeArchive(h, one, [10, 11].map(messageId => ({ ...archiveMessage(row, one).entry, messageId, content: `archive-${messageId}` })));
  assert.equal(h.archive.backfill({ failed: 'vacuum' }).ready, false);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM messages').get().n, 1);
  const repository = h.archive.repository;
  const original = repository.import.bind(repository);
  let calls = 0;
  t.mock.method(repository, 'import', (...args) => {
    if (++calls === 2) throw Object.assign(new Error('private-path-and-words'), { code: 'SQLITE_FULL' });
    return original(...args);
  });
  assert.equal(h.archive.backfill(BACKUP).ready, false);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM messages').get().n, 1);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM conversation_archive_imports').get().n, 0);
  assert.equal(h.archive.sourceFor(one), file);
  assert.doesNotMatch(JSON.stringify(h.reports), /private-path-and-words|conversation-database-/);
  t.mock.restoreAll();
  assert.equal(h.archive.backfill({ skipped: 'today' }).ready, true);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM messages').get().n, 3);
});

for (const failure of ['dangling', 'denied', 'denied-empty']) {
  test(`unreadable old archive is not an empty archive, leaves bytes untouched and does not leak: ${failure}`, t => {
    const h = fixture(t), [one] = h.windows;
    const file = writeArchive(h, one, []);
    const verify = () => {
      if (failure !== 'dangling') {
        let denied = false;
        try { fs.readFileSync(file); } catch (error) { denied = /^(EACCES|EPERM)$/.test(error.code); }
        if (!denied) return t.skip('native chmod cannot deny this process');
      }
      const result = h.archive.backfill(BACKUP);
      assert.equal(result.ready, false);
      assert.match(result.workspaces[0].unreadable, /^(ENOENT|EACCES|EPERM)$/);
      assert.match(JSON.stringify(h.reports), /整份读不了/);
      assert.doesNotMatch(JSON.stringify(h.reports), /private-canary|conversation-database-/);
      assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM messages').get().n, 0);
      assert.ok(fs.lstatSync(file));
    };
    if (failure === 'dangling') {
      fs.unlinkSync(file);
      fs.symlinkSync(path.join(h.root, 'private-canary-target'), file);
      verify();
    } else {
      fs.writeFileSync(file, failure === 'denied-empty' ? '' : 'private-canary-words');
      perms.restricting(file, 0o000, 0o600, verify);
    }
  });
}

test('persistent per-message scope survives dropped windows and separates same-named workspaces on different devices', t => {
  const h = fixture(t), [one] = h.windows;
  const bridges = ['old-device', 'new-device'].map((device, index) => ({ id: `remote-${index}`,
    displayName: '远处鼠', bridged: true, bridgedDevice: device, workspaceIdentity: { id: 'shared' } }));
  for (const window of [one, ...bridges]) {
    const row = h.insert(window, 'user', window.id);
    h.archive.record(row, window);
  }
  h.windows.length = 0;
  assert.equal(h.archive.backfill(BACKUP).ready, true);
  assert.deepEqual(h.archive.sourceFor(one).map(e => e.content), ['one']);
  assert.deepEqual(h.archive.sourceFor(bridges[0]).map(e => e.content), ['remote-0']);
  assert.deepEqual(h.archive.sourceFor(bridges[1]).map(e => e.content), ['remote-1']);
  assert.equal(h.restart().backfill(BACKUP).ready, true);
  assert.deepEqual(h.archive.sourceFor(bridges[0]).map(e => e.content), ['remote-0']);
  assert.equal(fs.existsSync(path.join(h.root, 'archive')), false);
});

test('unknown historical workspace is counted and prevents cutover without losing rows', t => {
  const h = fixture(t);
  h.insert({ id: 'lost' }, 'user', 'secret old words');
  assert.equal(h.archive.backfill(BACKUP).ready, false);
  assert.match(JSON.stringify(h.reports), /未知归属 1 窗 1 行/);
  assert.doesNotMatch(JSON.stringify(h.reports), /secret old words/);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) n FROM messages').get().n, 1);
});

test('old window and workspace archives and persistent member bindings restore ownership through their read interfaces', t => {
  const h = fixture(t), [one] = h.windows;
  const workspace = { id: 'shared', workDir: h.root };
  const row = h.insert(one, 'user', 'archived-window-word');
  const parent = path.join(h.root, '.mousecrew', 'archive', 'old-window');
  fs.mkdirSync(parent, { recursive: true });
  fs.writeFileSync(path.join(parent, 'window.json'), JSON.stringify({ window: one }));
  const archive = createWorkspaceArchive({ dataDir: h.root });
  const saved = archive.create({ workspace, workspaceIndex: 0, windows: [one], windowIndexes: [0], avatarPath: path.join(h.root, 'missing.png') });
  h.windows.length = 0;
  const origins = () => conversationOrigins({ dataDir: h.root, windows: [], workspaces: [],
    bindings: [{ binding: { device: 'remote', entries: [{ id: 'remote', name: '远处鼠', mouse: 'shared' }] } }] });
  h.archive.getOrigins = origins;
  assert.equal(h.archive.backfill(BACKUP).ready, true);
  assert.equal(h.archive.sourceFor(one)[0].messageId, row.id);
  archive.markRestored(saved.id);
  assert.equal(h.restart().backfill(BACKUP).ready, true);
  assert.equal(h.archive.sourceFor(one)[0].content, 'archived-window-word');
  assert.ok(origins().some(window => window.id === 'remote' && window.bridgedDevice === 'remote'));
});

test('agents route has exactly one direct-message database writer', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'agents.js'), 'utf8');
  const writer = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'dm-message-writer.js'), 'utf8');
  assert.equal((source.match(/store\.msg\.insert\.run/g) || []).length, 0, '写行只在 dm-message-writer 里，路由文件直接碰不到');
  assert.equal((source.match(/createDmMessageWriter\(/g) || []).length, 1, '路由只造一份');
  assert.equal((writer.match(/store\.msg\.insert\.run/g) || []).length, 1);
});
