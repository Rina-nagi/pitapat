'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { family, project, order, thread, board } = require('./home-move-fixture.cjs');
const { open } = require('../src/db');
const path = require('node:path');
const { snapshot, audit } = require('./home-move-reference-audit.cjs');

const rows = h => h.ctx.store.db.prepare('SELECT * FROM work_orders ORDER BY id').all();

test('看板整份搬：撞号、关系、重试、旧家读空和不可变备份', async t => {
  const h = await family(t), a = project(h.peer), b = project(h.home);
  for (let n = 1; n <= 5; n++) order(h.home, `ORD-00${n}`, b);
  const unchanged = rows(h.home);
  order(h.peer, 'ORD-001', a, { title: '「陪伴里几个模型轮着聊」接 ord-001', assignee: '陪伴', created_by: '陪伴' });
  order(h.peer, 'ORD-002', a, { blocked_by: 'ORD-001', parent_order_id: 'ORD-001' });
  order(h.peer, 'ORD-003', a);
  thread(h.home, '陪伴', b);
  thread(h.peer, '陪伴', a);
  thread(h.peer, '陪伴 (1)', a, { parent: '陪伴' });
  h.peer.ctx.store.db.prepare("UPDATE work_orders SET thread = '陪伴' WHERE id = 'ORD-002'").run();
  h.peer.ctx.store.db.prepare("INSERT INTO thread_plan(thread_name, idx, text, order_id) VALUES ('陪伴', 1, '接 ORD-003', 'ORD-003')").run();
  h.peer.ctx.store.db.prepare("INSERT INTO thread_log(thread_name, who, what) VALUES ('陪伴','陪伴','接 ORD-001「陪伴」')").run();
  h.peer.ctx.store.log.insert.run('ORD-002', '搬家鼠', 'comment', '接 ORD-001');
  const parent = h.peer.ctx.store.db.prepare("INSERT INTO map_items(project, idx, text) VALUES (?, 1, '父')").run(a.id).lastInsertRowid;
  const child = h.peer.ctx.store.db.prepare("INSERT INTO map_items(project, idx, text, parent_id) VALUES (?, 1, '子', ?)").run(a.id, parent).lastInsertRowid;
  h.peer.ctx.store.db.prepare("INSERT INTO map_items(project, idx, text, parent_id) VALUES (?, 1, '孙', ?)").run(a.id, child);
  h.peer.ctx.store.db.prepare("UPDATE threads SET map_item = ? WHERE name = '陪伴'").run(child);
  const long = '线'.repeat(120);
  thread(h.home, long, b); thread(h.peer, long, a);
  const watcher = h.peer.ctx.watchStore.create({ thread: '陪伴', owner: '搬家鼠', waiting_for: '等', fire_at: '2028-01-01T00:00:00.000Z' });
  h.home.ctx.store.log.insert.run('ORD-001', 'system', 'seed', 'B 自己接 ORD-001');
  h.home.ctx.store.db.prepare("INSERT INTO thread_log(thread_name, who, what) VALUES ('陪伴','B','B 自己接 ORD-001')").run();
  h.home.ctx.store.db.prepare("INSERT INTO map_items(project, idx, text) VALUES (?, 1, 'B 地图')").run(b.id);
  h.peer.ctx.store.db.prepare(`INSERT INTO thread_asks(thread, text, asked_by, asked_at, order_id, reply_text, reply_cc)
    VALUES ('陪伴', '接 ORD-001', '搬家鼠', '2026-01-01T00:00:00.000Z', 'ORD-002', '回复 ORD-003', '["window-a","window-b"]')`).run();
  h.peer.ctx.store.orderRevision.insert.run('ORD-001', 1, 'feature/ORD-001', 'c'.repeat(40), '[]', '搬家鼠');
  h.peer.ctx.store.db.prepare('INSERT INTO project_repos VALUES (?, ?, ?)').run(a.id, 'source-device', '/fixture/repo');
  const original = snapshot(h.home.ctx.store);
  const send = h.move.request;
  let interrupt = true;
  h.move.request = async (id, method, route, body) => {
    if (route === '/api/home-move/board/commit' && interrupt) { interrupt = false; throw Object.assign(new Error('断线'), { code: 'home_unreachable' }); }
    return send(id, method, route, body);
  };
  await assert.rejects(board(h).run(), { code: 'home_unreachable' });
  const first = rows(h.home);
  await t.test('同名项目并入、A 三张变六七八、B 五张一个字段不变', () => {
    assert.deepEqual(first.filter(row => unchanged.some(old => old.id === row.id)), unchanged, 'B 的五张不变');
    assert.equal(first.length, 8);
    assert.deepEqual(first.slice(5).map(row => row.id), ['ORD-006', 'ORD-007', 'ORD-008']);
    assert.ok(first.slice(5).every(row => row.project_id === b.id));
    assert.equal(first[5].title, '「陪伴里几个模型轮着聊」接 ORD-006', '更长线名原样');
    assert.equal(first[5].assignee, '陪伴', 'assignee 不变');
    assert.equal(first[5].created_by, '陪伴');
    assert.equal(h.home.ctx.projectRegistry.records(true).length, 1);
  });
  await t.test('单、计划、留言、子线和地图层次使用新引用', () => {
    const migrated = first.find(row => row.id === 'ORD-007');
    assert.equal(migrated.blocked_by, 'ORD-006'); assert.equal(migrated.parent_order_id, 'ORD-006');
    assert.equal(migrated.thread, '陪伴 (1)');
    const db = h.home.ctx.store.db;
    assert.equal(db.prepare("SELECT order_id FROM thread_plan WHERE thread_name = '陪伴 (1)'").get().order_id, 'ORD-008');
    assert.match(db.prepare("SELECT detail FROM agent_logs WHERE action = 'comment'").get().detail, /接 ORD-006/);
    assert.equal(db.prepare("SELECT what FROM thread_log WHERE thread_name = '陪伴 (1)'").get().what, '接 ORD-006「陪伴 (1)」', '线日志里是新号');
    assert.equal(db.prepare("SELECT who FROM thread_log WHERE thread_name = '陪伴 (1)'").get().who, '陪伴');
    assert.equal(db.prepare("SELECT parent FROM threads WHERE name = '陪伴 (1) (1)'").get().parent, '陪伴 (1)');
    const map = db.prepare("SELECT * FROM map_items WHERE text <> 'B 地图' ORDER BY id").all();
    assert.equal(map.length, 3); assert.equal(map[1].parent_id, map[0].id); assert.equal(map[2].parent_id, map[1].id);
    assert.equal(db.prepare("SELECT map_item FROM threads WHERE name = '陪伴 (1)'").get().map_item, map[1].id);
    const ask = db.prepare('SELECT * FROM thread_asks').get();
    assert.equal(ask.thread, '陪伴 (1)'); assert.equal(ask.order_id, 'ORD-007');
    assert.equal(ask.reply_text, '回复 ORD-008'); assert.deepEqual(JSON.parse(ask.reply_cc), ['window-a', 'window-b']);
    assert.equal(db.prepare('SELECT order_id FROM order_revisions').get().order_id, 'ORD-006');
    assert.ok([...db.prepare("SELECT name FROM threads WHERE name <> ? AND name LIKE '线%'").get(long).name].length <= 120);
  });
  const parallel = await h.home.request('POST', '/api/orders', { project_id: b.id, title: '搬到一半的新单', created_by: '搬家鼠' });
  assert.equal(parallel.status, 200);
  assert.equal(parallel.body.id, 'ORD-009', 'B 的下一张新单是九');
  h.peer.ctx.store.db.prepare("UPDATE work_orders SET timeline = ? WHERE id = 'ORD-001'").run(JSON.stringify([{ comment: '后来催办接 ORD-002' }]));
  await board(h).run();
  await t.test('挪开前断线保留 A，重来沿用原号并补后来催办', () => {
    assert.equal(rows(h.home).length, 9, '第二趟同一个新号');
    assert.equal(rows(h.home).find(row => row.id === 'ORD-006')?.description, '合同 ORD-006', '第二趟同一个新号');
    assert.equal(rows(h.peer).length, 0);
    assert.match(h.home.ctx.store.db.prepare("SELECT timeline FROM work_orders WHERE id = 'ORD-006'").get().timeline, /ORD-007/);
    assert.equal(h.peer.ctx.watchStore.get(watcher.id).thread, '陪伴 (1)');
  });
  await t.test('搬入后逐表扫所有业务文本和指单号列，旧撞号只留在原号溯源与来源账', () => {
    audit(h.home.ctx.store, original, ['ORD-001', 'ORD-002', 'ORD-003']);
  });
  await t.test('挪开后所有本机表空、备份保留日志触发器、重开仍然空', () => {
    const db = h.peer.ctx.store.db;
    for (const table of ['projects','work_orders','agent_logs','order_revisions','threads','thread_plan','thread_log','thread_asks','map_items','project_repos'])
      assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, 0, table);
    const backup = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'moved_%_thread_log'").get().name;
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${backup}`).get().n, 1);
    assert.throws(() => db.prepare(`DELETE FROM ${backup}`).run(), /append-only/);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const reopened = open(path.join(h.peer.root, 'store.db'));
    assert.equal(reopened.db.prepare('SELECT COUNT(*) n FROM work_orders').get().n, 0); reopened.close();
  });
  await t.test('下一趟空看板不向 B 发请求，下一张单继续从最大号后分配', async () => {
    const start = h.calls.length;
    await board(h).run();
    assert.ok(h.calls.slice(start).every(call => call[0] === 'local'));
    const created = await h.home.request('POST', '/api/orders', { project_id: b.id, title: '下一张', created_by: '搬家鼠' });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.id, 'ORD-010');
  });
});

test('看板送完后 A 又记了一笔，摘要变化不挪开、重试补齐', async t => {
  const h = await family(t), a = project(h.peer);
  order(h.peer, 'ORD-001', a);
  const send = h.move.request;
  let added = false;
  h.move.request = (...args) => {
    if (args[2] === '/api/home-move/board/commit' && !added) {
      added = true;
      h.peer.ctx.store.log.insert.run('ORD-001', 'system', 'nudge', '新一笔');
    }
    return send(...args);
  };
  let error;
  try { await board(h).run(); } catch (caught) { error = caught; }
  assert.equal(rows(h.peer).length, 1, '数对不上不挪');
  assert.equal(error?.backendCode ?? error?.code, 'count_changed', '数对不上不挪');
  assert.equal(h.peer.ctx.store.db.prepare("SELECT COUNT(*) n FROM agent_logs WHERE action = 'nudge'").get().n, 1);
  await board(h).run();
  assert.equal(rows(h.peer).length, 0);
  assert.equal(h.home.ctx.store.db.prepare("SELECT COUNT(*) n FROM agent_logs WHERE action = 'nudge'").get().n, 1);
});
