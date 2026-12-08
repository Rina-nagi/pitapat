'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { open } = require('../src/db');
const RoundBoundaryRecorder = require('../src/lib/RoundBoundaryRecorder');
const { LogBook } = require('../src/lib/logbook');

// 改前的 firstRow，原样抄来当标准答案。
const BEFORE = `SELECT id, metadata FROM messages WHERE channel = ?
      AND COALESCE(json_extract(metadata, '$.executionTurnId'), json_extract(metadata, '$.turn.id')) = ?
      ORDER BY id LIMIT 1`;
const { TURN_INDEX, INDEX_DELAY_MS } = RoundBoundaryRecorder;
const WINDOW = 'dm-w';

function scene(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root } = temporaryRoot(t);
  const store = open(path.join(root, 'store.db'));
  let isOpen = true;
  t.after(() => { if (isOpen) store.close(); });
  const manager = new EventEmitter();
  manager.get = () => null;
  manager.runtime = () => null;
  const logs = [];
  manager.on('log', event => { if (event.kind === 'retract-boundary') logs.push(event.message); });
  const insert = (channel, metadata) => Number(store.msg.insert.run(channel, 'user', 'x', '2026-12-01T00:00:00.000Z', metadata).lastInsertRowid);
  const indexes = () => store.db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE type = 'index' AND name = ?`).get(TURN_INDEX).n;
  return {
    root, store, manager, logs, insert, indexes,
    recorder: () => new RoundBoundaryRecorder({ manager, store }),
    close() { isOpen = false; store.close(); },
  };
}

function before(store, channel, turnId) {
  try { return store.db.prepare(BEFORE).get(channel, turnId)?.id ?? null; }
  catch (error) { return `报错：${error.message}`; }
}

// 生死表每格：同一份库上，标准答案和改后的 firstRow 回的 id 一样；索引建好前、建好后各比一次。
function sameAsBefore(t, rows, asks) {
  const s = scene(t);
  const ids = rows.map(([channel, metadata]) => s.insert(channel, metadata));
  const recorder = s.recorder();
  const compare = when => {
    for (const turnId of asks) {
      const expected = before(s.store, WINDOW, turnId);
      const actual = recorder.firstRow.get(WINDOW, turnId)?.id ?? null;
      assert.equal(actual, expected, `${when}：查 ${JSON.stringify(turnId)}`);
    }
  };
  assert.equal(s.indexes(), 0);
  compare('建索引以前');
  t.mock.timers.tick(INDEX_DELAY_MS);
  assert.equal(s.indexes(), 1);
  compare('建索引以后');
  assert.deepEqual(s.logs, []);
  return { ...s, ids, recorder };
}

const json = value => JSON.stringify(value);
const memory = new DatabaseSync(':memory:');
const jsonbOf = value => memory.prepare('SELECT jsonb(?) b').get(json(value)).b;

test('只有 executionTurnId、只有 turn.id、两个都有且不同、两个都没有', t => {
  sameAsBefore(t, [
    [WINDOW, json({ executionTurnId: 'e1' })],
    [WINDOW, json({ turn: { id: 't1' } })],
    [WINDOW, json({ executionTurnId: 'e2', turn: { id: 't2' } })],
    [WINDOW, json({ sender: 'system' })],
  ], ['e1', 't1', 'e2', 't2', 'none']);
});

test('同一轮多行回 id 最小的；别的窗口同一个轮号、id 更小的不算；别的轮号夹在中间', t => {
  const { ids, recorder } = sameAsBefore(t, [
    ['dm-other', json({ executionTurnId: 'same' })],
    [WINDOW, json({ executionTurnId: 'x' })],
    [WINDOW, json({ executionTurnId: 'same' })],
    [WINDOW, json({ turn: { id: 'y' } })],
    [WINDOW, json({ turn: { id: 'same' } })],
  ], ['same', 'x', 'y']);
  assert.equal(recorder.firstRow.get(WINDOW, 'same').id, ids[2]);
});

test('轮号是数字、空串', t => {
  sameAsBefore(t, [
    [WINDOW, json({ turn: { id: 7 } })],
    [WINDOW, json({ executionTurnId: '' })],
  ], [7, '7', '']);
});

test('合法但不是对象的 JSON、JSON5 写法', t => {
  const { ids, recorder } = sameAsBefore(t, [
    [WINDOW, 'null'],
    [WINDOW, '[]'],
    [WINDOW, '"t5"'],
    [WINDOW, `{executionTurnId:'t5',}`],
  ], ['t5', 'null']);
  assert.equal(recorder.firstRow.get(WINDOW, 't5').id, ids[3]);
});

test('存成 BLOB 的：合格的 JSONB、文本字节', t => {
  const { ids, recorder } = sameAsBefore(t, [
    [WINDOW, jsonbOf({ executionTurnId: 'jb' })],
    [WINDOW, Buffer.from(json({ turn: { id: 'tb' } }))],
  ], ['jb', 'tb']);
  assert.equal(recorder.firstRow.get(WINDOW, 'jb').id, ids[0]);
  assert.equal(recorder.firstRow.get(WINDOW, 'tb').id, ids[1]);
});

test('第一行在建索引以后才写进来、建索引以后被 UPDATE 补上轮号', t => {
  const s = scene(t);
  const recorder = s.recorder();
  t.mock.timers.tick(INDEX_DELAY_MS);
  assert.equal(s.indexes(), 1);
  const late = s.insert(WINDOW, json({ executionTurnId: 'late' }));
  const opener = s.insert(WINDOW, json({ sender: 'system', type: 'conversation-flow' }));
  s.store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(json({ sender: 'system', executionTurnId: 'stamped' }), opener);
  for (const turnId of ['late', 'stamped']) {
    assert.equal(recorder.firstRow.get(WINDOW, turnId)?.id ?? null, before(s.store, WINDOW, turnId));
  }
  assert.equal(recorder.firstRow.get(WINDOW, 'stamped').id, opener);
  assert.equal(recorder.firstRow.get(WINDOW, 'late').id, late);
});

test('读不了的 metadata：建索引、写这种行都不报错，改后跳过它找后面那行（改前整条报错）', t => {
  const s = scene(t);
  const unreadable = [
    '{bad',
    '',
    // 过得了 JSONB 粗查、json_extract 读不了的 BLOB
    Buffer.from([0x2c, 0x00, 0x00]),
    jsonbOf({ executionTurnId: 'after-bad' }).subarray(0, 5),
  ].map(metadata => s.insert(WINDOW, metadata));
  const good = s.insert(WINDOW, json({ executionTurnId: 'after-bad' }));
  const recorder = s.recorder();
  assert.match(before(s.store, WINDOW, 'after-bad'), /^报错：/);
  assert.equal(recorder.firstRow.get(WINDOW, 'after-bad').id, good);
  t.mock.timers.tick(INDEX_DELAY_MS);
  assert.equal(s.indexes(), 1, '有坏行的库照样建得上');
  assert.deepEqual(s.logs, []);
  assert.equal(recorder.firstRow.get(WINDOW, 'after-bad').id, good);
  assert.doesNotThrow(() => s.insert(WINDOW, '{also bad'), '建好索引以后写坏行不报错');
  assert.doesNotThrow(() => s.insert(WINDOW, Buffer.from([0x2c, 0x00, 0x00])), '建好索引以后写坏 BLOB 不报错');
  assert.ok(unreadable.every(id => id < good));
});

test('索引不在开机路上建：构造以后 60 秒才建，已有的不重建', t => {
  const s = scene(t);
  s.recorder();
  assert.equal(s.indexes(), 0, '构造完还没建');
  t.mock.timers.tick(59_999);
  assert.equal(s.indexes(), 0, '差一毫秒也还没建');
  t.mock.timers.tick(1);
  assert.equal(s.indexes(), 1, '到点建了');
  const sql = s.store.db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(TURN_INDEX).sql;
  s.recorder();
  t.mock.timers.tick(60_000);
  assert.equal(s.indexes(), 1, '再构造一次不多建');
  assert.equal(s.store.db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(TURN_INDEX).sql, sql);
  assert.deepEqual(s.logs, []);
});

test('到点时库已经关了：不抛，日志本记一行', t => {
  const s = scene(t);
  s.recorder();
  s.close();
  assert.doesNotThrow(() => t.mock.timers.tick(INDEX_DELAY_MS));
  assert.equal(s.logs.length, 1);
  assert.match(s.logs[0], /^撤回切点的索引没建成：/);
});

test('后台收尾（manager:destroy）以后到点不建、不记', t => {
  const s = scene(t);
  s.recorder();
  s.manager.emit('manager:destroy');
  t.mock.timers.tick(60_000);
  assert.equal(s.indexes(), 0);
  assert.deepEqual(s.logs, []);
});

test('照真收尾的顺序关掉日志本和库以后，到点不抛、不往别的文件写', t => {
  const s = scene(t);
  const book = new LogBook(path.join(s.root, 'logbook'), { mirror: false });
  s.manager.on('log', event => book.recordAgentLog(event));
  s.recorder();
  s.manager.emit('manager:destroy');
  book.close();
  s.close();
  // 关掉的文件号会被接下来打开的文件拿去
  const others = Array.from({ length: 8 }, (_, i) => {
    const file = path.join(s.root, `other-${i}`);
    fs.writeFileSync(file, '');
    const fd = fs.openSync(file, 'r+');
    t.after(() => fs.closeSync(fd));
    return file;
  });
  assert.doesNotThrow(() => t.mock.timers.tick(60_000));
  assert.deepEqual(others.map(file => fs.statSync(file).size), others.map(() => 0));
  assert.deepEqual(s.logs, []);
});

test('建索引报错：不抛，日志本记一行，firstRow 照样按改前的结果回', t => {
  const s = scene(t);
  const row = s.insert(WINDOW, json({ executionTurnId: 'kept' }));
  s.store.db.exec(`CREATE TABLE ${TURN_INDEX} (x)`);
  const recorder = s.recorder();
  assert.doesNotThrow(() => t.mock.timers.tick(INDEX_DELAY_MS));
  assert.equal(s.indexes(), 0);
  assert.equal(s.logs.length, 1);
  assert.match(s.logs[0], /^撤回切点的索引没建成：/);
  assert.equal(recorder.firstRow.get(WINDOW, 'kept').id, row);
  assert.equal(before(s.store, WINDOW, 'kept'), row);
});

test('建好索引以后 firstRow 走它：查询计划是按 (channel, 轮号) 找，不排序', t => {
  const s = scene(t);
  const recorder = s.recorder();
  const plan = () => s.store.db.prepare(`EXPLAIN QUERY PLAN ${recorder.firstRow.sourceSQL}`).all(WINDOW, 't')
    .map(row => row.detail).join(' | ');
  assert.doesNotMatch(plan(), new RegExp(TURN_INDEX), '建之前用不上');
  t.mock.timers.tick(INDEX_DELAY_MS);
  assert.match(plan(), new RegExp(`SEARCH messages USING INDEX ${TURN_INDEX} \\(channel=\\? AND <expr>=\\?\\)`));
  assert.doesNotMatch(plan(), /TEMP B-TREE/);
});

test('建好索引以后，更早历史 0 / 2000 / 8000 行，查一次时对表里的行求轮号的次数一样', t => {
  const counts = {};
  for (const history of [0, 2000, 8000]) {
    const s = scene(t);
    s.store.transaction(() => {
      for (let i = 0; i < history; i++) s.insert(WINDOW, json({ executionTurnId: `old-${i}`, turn: { id: `old-${i}` } }));
      s.insert(WINDOW, json({ executionTurnId: 'now' }));
    })();
    const recorder = s.recorder();
    let calls = 0;
    // 在测试这条连接上用同名函数盖住 json_valid 来数：它是轮号表达式里第一个被求的函数。
    s.store.db.function('json_valid', { deterministic: true }, (text, _flags) => {
      calls += 1;
      try { JSON.parse(text); return 1; } catch { return 0; }
    });
    const count = turnId => { calls = 0; recorder.firstRow.get(WINDOW, turnId); return calls; };
    const scanned = { hit: count('now'), miss: count('none') };
    t.mock.timers.tick(INDEX_DELAY_MS);
    assert.equal(s.indexes(), 1);
    counts[history] = { scanned, indexed: { hit: count('now'), miss: count('none') } };
    assert.equal(recorder.firstRow.get(WINDOW, 'now').id, before(s.store, WINDOW, 'now'));
    t.mock.timers.reset();
  }
  assert.ok(counts[8000].scanned.miss > counts[0].scanned.miss, `计数器数得到逐行求值（正例）：${JSON.stringify(counts)}`);
  assert.deepEqual(counts[2000].indexed, counts[0].indexed, JSON.stringify(counts));
  assert.deepEqual(counts[8000].indexed, counts[0].indexed, JSON.stringify(counts));
});
