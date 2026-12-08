'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { StatementSync } = require('node:sqlite');
const { open } = require('../src/db');
const ConversationRepository = require('../src/lib/ConversationRepository');
const ConversationArchive = require('../kit/core/conversationArchive/ConversationArchive');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

const STATEMENT_METHODS = ['run', 'all', 'get', 'iterate'];

// 数一次调用里真正执行的语句数：和 src/lib/request-budget.js 数库的口径一样，包一层原型上的四个方法。
function countStatements(action) {
  let count = 0;
  const saved = new Map();
  for (const method of STATEMENT_METHODS) {
    saved.set(method, StatementSync.prototype[method]);
    const original = saved.get(method);
    StatementSync.prototype[method] = function counted(...args) {
      count += 1;
      return original.apply(this, args);
    };
  }
  try { action(); } finally {
    for (const method of STATEMENT_METHODS) StatementSync.prototype[method] = saved.get(method);
  }
  return count;
}

function fixture(t) {
  const { root } = temporaryRoot(t);
  const store = open(path.join(root, 'store.db'));
  const repository = new ConversationRepository(store);
  const one = { id: 'one', displayName: '一号鼠', workspace: 'desk', transport: 'local', runner: 'claude', model: 'sample-model' };
  const two = { ...one, id: 'two', displayName: '二号鼠' };
  const windows = [one, two];
  const archive = new ConversationArchive({ directory: path.join(root, 'archive'), repository,
    getOrigins: () => windows, onReport() {} });
  assert.equal(archive.backfill({ created: 'test-backup' }).ready, true);
  t.after(() => store.close());
  let serial = 0;
  const insert = (window, content) => {
    const result = store.msg.insert.run(`dm-${window.id}`, 'user', content,
      new Date(Date.UTC(2026, 0, 1) + ++serial * 1000).toISOString(), '{}');
    const row = store.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(result.lastInsertRowid));
    archive.record(row, window);
    return row;
  };
  const rowsIn = table => table === 'messages'
    ? store.db.prepare('SELECT id FROM messages ORDER BY id').all().map(row => row.id)
    : store.db.prepare(`SELECT message_id FROM ${table} ORDER BY message_id`).all().map(row => row.message_id);
  const importRow = (messageId, sourceId) => {
    store.db.prepare('INSERT INTO conversation_archive_imports (partition, workspace_id, source_id, message_id) VALUES (?, ?, ?, ?)')
      .run('', 'desk', sourceId, messageId);
  };
  const snapshot = () => ({ messages: rowsIn('messages'),
    origins: rowsIn('conversation_message_origins'), imports: rowsIn('conversation_archive_imports') });
  return { store, repository, one, two, insert, importRow, snapshot };
}

test('删话查库次数跟条数无关：同一个窗口删 2 条和删 30 条一样', t => {
  for (const count of [2, 30]) {
    const h = fixture(t);
    const rows = Array.from({ length: count }, (_, i) => h.insert(h.one, `第 ${i + 1} 条`));
    const ids = rows.map(row => row.id);
    const statements = countStatements(() => h.repository.deleteMessages('one', ids));
    assert.equal(h.snapshot().messages.length, 0, `删 ${count} 条以后 messages 应清空`);
    assert.equal(h.snapshot().origins.length, 0, `删 ${count} 条以后 origins 应清空`);
    const again = fixture(t);
    const other = Array.from({ length: count }, (_, i) => again.insert(again.two, `另一窗第 ${i + 1} 条`));
    const otherStatements = countStatements(() => again.repository.deleteMessages('two', other.map(row => row.id)));
    assert.equal(statements, otherStatements, `删 ${count} 条与另一组同条数的查库次数应一样`);
    assert.equal(statements, 3, '三张表各一句：删一次只该执行三句');
  }
});

test('删的结果跟现在一样：只删这个窗口的这批 id，三张表都删到，别人的不动', t => {
  const h = fixture(t);
  const oneA = h.insert(h.one, '一号窗留下');
  const oneB = h.insert(h.one, '一号窗删掉甲');
  const oneC = h.insert(h.one, '一号窗删掉乙');
  const twoA = h.insert(h.two, '二号窗不动');
  h.store.db.prepare('INSERT INTO conversation_archive_imports (partition, workspace_id, source_id, message_id) VALUES (?, ?, ?, ?)')
    .run('', 'desk', 77, oneB.id);
  h.store.db.prepare('INSERT INTO conversation_archive_imports (partition, workspace_id, source_id, message_id) VALUES (?, ?, ?, ?)')
    .run('', 'desk', 78, twoA.id);

  h.repository.deleteMessages('one', [oneB.id, oneC.id]);

  assert.deepEqual(h.snapshot().messages, [oneA.id, twoA.id]);
  assert.deepEqual(h.snapshot().origins, [oneA.id, twoA.id]);
  assert.deepEqual(h.snapshot().imports, [twoA.id]);
  assert.equal(h.store.db.prepare('SELECT channel FROM messages WHERE id = ?').get(oneB.id), undefined);
});

test('删不全照旧整批失败：id 不在这个窗口、已经删掉、传进来有重复，三张表一行都不少', t => {
  const cases = {
    '不在这个窗口': h => {
      const own = h.insert(h.one, '本窗要删的');
      h.importRow(own.id, 71);
      const foreign = h.insert(h.two, '别的窗口的');
      return { ids: [own.id, foreign.id] };
    },
    '已经删掉': h => {
      // 先插三条，删中间那条：它不是最大 id，SQLite 不会把它的 id 再发给后插的行，这条 id 才真的不存在。
      const first = h.insert(h.one, '留着的第一条');
      const gone = h.insert(h.one, '先删掉的中间条');
      const own = h.insert(h.one, '这一批要删的');
      h.importRow(first.id, 72);
      h.importRow(own.id, 73);
      h.repository.deleteMessages('one', [gone.id]);
      assert.equal(h.store.db.prepare('SELECT id FROM messages WHERE id = ?').get(gone.id), undefined,
        '这条旧 id 确实已经不存在了，不是被新行复用');
      return { ids: [own.id, gone.id] };
    },
    '传进来有重复': h => {
      const own = h.insert(h.one, '只该删一条');
      h.importRow(own.id, 74);
      return { ids: [own.id, own.id] };
    },
  };
  for (const [label, prepare] of Object.entries(cases)) {
    const h = fixture(t);
    const { ids } = prepare(h);
    const before = h.snapshot();
    assert.ok(before.imports.length > 0, `${label}：失败前归档映射表里要有这一批会删的真实行`);
    assert.throws(() => h.repository.deleteMessages('one', ids), /message deletion failed/, `${label}：应整批失败`);
    assert.deepEqual(h.snapshot(), before, `${label}：失败后三张表一行都不该少`);
  }
});

test('删话通知照旧在删之前按整批调一次', t => {
  const h = fixture(t);
  const a = h.insert(h.one, '甲');
  const b = h.insert(h.one, '乙');
  const seen = [];
  h.repository.onDelete(messageIds => {
    seen.push([...messageIds]);
    const alive = h.store.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
    seen.push(alive);
  });
  h.repository.deleteMessages('one', [a.id, b.id]);
  assert.deepEqual(seen, [[a.id, b.id], 2], '通知只调一次，参数是整批，调用时话还在');
});
