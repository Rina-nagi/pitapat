'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fixture } = require('./archive-move-fixture.cjs');
const { family, project, order, thread, group, groups, board } = require('./home-move-fixture.cjs');
const { seed, entry, liveMemory } = require('./memory-move-fixture.cjs');
const conversationScope = require('../kit/core/conversationArchive/conversationScope');
const HubCustodyMove = require('../desktop/main/HubCustodyMove');
const HubService = require('../desktop/main/HubService');
const DmAttachments = require('../src/lib/dm-attachments');
const { snapshot, audit } = require('./home-move-reference-audit.cjs');

async function until(predicate, label) {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, label);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function key(home, file) {
  const result = await home.request('POST', '/api/device-keys', { name: '现场 C', issueId: randomUUID() });
  assert.equal(result.status, 200);
  fs.writeFileSync(file, JSON.stringify({ token: result.body.key }), { mode: 0o600 });
}

function custody(h) { return new HubCustodyMove(h.move, 'local', 'home', h.move.generation); }

test('三台真后台：A 群五句、看板五单两线三地图、C 原话三句记忆两条搬入 B', async t => {
  const h = await family(t), b = h.home, root = h.peer.root;
  await h.peer.close({ preserveRoot: true });
  let a = await fixture(t, null, { root });
  assert.equal(a.ctx.homeBridge, null, 'A 真实当家时接收 C 的登记和代存');
  const keyFile = path.join(a.root, 'c-key.json');
  await key(a, keyFile);
  const c = await fixture(t, { kind: 'mousecrew', privateUrl: a.baseUrl, publicUrl: a.baseUrl, tokenFile: keyFile }, {
    workspaces: [{ id: 'c-seat', displayName: 'C鼠', homeIdentity: { id: 'c-mouse', name: 'C鼠', aliases: [] } }],
    ownAgent: { id: 'c-local', displayName: 'C窗', workspace: 'c-seat', homeIdentity: { id: 'c-home', name: 'C家窗', aliases: [] } },
  });
  c.ctx.homeBridge.start();
  await until(() => a.ctx.manager.get('c-home'), 'C 先在 A 登记');
  const sourceWindow = a.ctx.manager.get('c-home'), sourceScope = conversationScope(sourceWindow);
  assert.notEqual(sourceScope.partition, '');
  for (let n = 1; n <= 3; n++) {
    const row = Number(a.ctx.store.msg.insert.run('dm-c-home', 'user', `C 的第 ${n} 句`, `2026-01-0${n}T00:00:00.000Z`, '{}').lastInsertRowid);
    a.ctx.conversationArchive.record(a.ctx.store.db.prepare('SELECT * FROM messages WHERE id = ?').get(row), sourceWindow);
  }
  const firstMemory = seed(liveMemory(a), sourceScope, entry(1));
  seed(liveMemory(a), sourceScope, entry(2, { status: 'review', reviewReason: `similar:${firstMemory}`, links: [{ to: firstMemory, label: '关联', why: '同日' }] }));
  const originalMemories = liveMemory(a).list(sourceScope);
  const pa = project(a), pb = project(b);
  order(b, 'ORD-001', pb); order(b, 'ORD-002', pb);
  const originalB = b.ctx.store.db.prepare('SELECT * FROM work_orders ORDER BY id').all();
  for (const n of [1, 2, 7, 8, 9]) order(a, `ORD-00${n}`, pa, n === 7 ? { blocked_by: 'ORD-001' } : {});
  a.ctx.store.log.insert.run('ORD-007', 'C鼠', 'comment', '接 ORD-001');
  thread(a, '陪伴', pa); thread(a, '支线', pa, { parent: '陪伴' }); thread(b, '陪伴', pb);
  let parent = null;
  for (const text of ['父', '子', '孙']) parent = a.ctx.store.db.prepare('INSERT INTO map_items(project, parent_id, idx, text) VALUES (?, ?, 1, ?)').run(pa.id, parent, text).lastInsertRowid;
  const saved = new DmAttachments(a.root, 'group').save([{ name: '现场.txt', type: 'text/plain', data: Buffer.from('现场附件').toString('base64') }]);
  group(b, 'B 自己的旧消息', '2026-01-03T12:00:00.000Z');
  for (let n = 1; n <= 5; n++) group(a, `A 的第 ${n} 条 ORD-001`, `2026-01-0${n}T00:00:00.000Z`, {
    ...(n === 1 ? { attachments: saved.records } : {}), ...(n === 2 ? { order_id: 'ORD-001', mentions: ['ORD-001'] } : {}),
  });
  const original = snapshot(b.ctx.store);
  await a.close({ preserveRoot: true });
  a = await fixture(t, { kind: 'mousecrew', privateUrl: b.baseUrl, publicUrl: b.baseUrl,
    tokenFile: path.join(b.root, 'member-key.json') }, { root });
  h.peer = a;
  a.onClose(() => h.move.stop());
  a.ctx.homeBridge.start();
  await until(() => a.ctx.homeBridge.connected && b.ctx.manager.get('home-window'), 'A 从当家重开为 B 的成员');
  h.move.request = HubService.prototype.request.bind({ fetch, error: HubService.prototype.error,
    server: { connection: () => a }, devices: { hubSsh: id => ({ connection: () => id === 'C' ? c : b }) } });
  h.devices.push({ id: 'C', state: 'ready' });
  await assert.rejects(custody(h).run(), { code: 'not_registered' });
  assert.equal(a.ctx.conversationArchive.repository.entries(sourceScope).length, 3);
  assert.equal(liveMemory(a).list(sourceScope).length, 2);
  b.ctx.manager.registerBridged({ ...sourceWindow, bridgedDevice: 'other-device' });
  await assert.rejects(custody(h).run(), { code: 'not_registered' });
  assert.equal(b.ctx.conversationArchive.repository.entries(sourceScope).length, 0, '窗口同 id 但属于别台，原话一行不写');
  assert.equal(liveMemory(b).list(sourceScope).length, 0, '窗口同 id 但属于别台，记忆一行不写');
  b.ctx.manager.unregisterBridged('c-home');
  await board(h).run(); await groups(h).run();
  assert.equal(a.ctx.hub.history(200).length, 0, '代存被挡不挡群聊看板');
  assert.equal(a.ctx.store.db.prepare('SELECT COUNT(*) n FROM work_orders').get().n, 0);
  await key(b, keyFile);
  c.ctx.homeBridge.config.privateUrl = c.ctx.homeBridge.config.publicUrl = b.baseUrl;
  const retry = await c.request('POST', '/api/home-bridge/retry', {});
  assert.equal(retry.status, 200);
  await until(() => b.ctx.manager.get('c-home'), 'C 换家后在 B 登记');
  const send = h.move.request;
  let change = true;
  h.move.request = (...args) => {
    if (args[2] === '/api/home-move/custody/commit' && args[3].kind === 'archive' && change) {
      change = false;
      a.ctx.store.db.prepare("UPDATE messages SET content = 'C 的第一句后来变了' WHERE channel = 'dm-c-home' AND content = 'C 的第 1 句'").run();
    }
    return send(...args);
  };
  let changed;
  try { await custody(h).run(); } catch (error) { changed = error; }
  assert.equal(a.ctx.conversationArchive.repository.entries(sourceScope).length, 3, '数对不上不挪：代存原话同条数内容变化');
  assert.equal(changed?.backendCode ?? changed?.code, 'count_changed', '数对不上不挪：事务里重新对摘要');
  a.ctx.store.db.prepare("UPDATE messages SET content = 'C 的第 1 句' WHERE channel = 'dm-c-home' AND content = 'C 的第一句后来变了'").run();
  await custody(h).run();
  const targetScope = conversationScope(b.ctx.manager.get('c-home'));
  const raw = b.ctx.conversationArchive.repository.entries(targetScope);
  assert.equal(raw.length, 3); assert.deepEqual(raw.map(row => row.content), ['C 的第 1 句', 'C 的第 2 句', 'C 的第 3 句']);
  assert.equal(a.ctx.conversationArchive.repository.entries(sourceScope).length, 0);
  const listed = await b.request('POST', '/api/agent/c-home/memory/list', {});
  assert.equal(listed.status, 200); assert.equal(listed.body.entries.length, 2);
  for (const old of originalMemories) {
    const next = listed.body.entries.find(row => row.content === old.content);
    for (const field of ['content', 'status', 'source', 'createdAt', 'updatedAt', 'triggers', 'aliases', 'antiTriggers']) assert.deepEqual(next[field], old[field], field);
  }
  const importedFirst = listed.body.entries.find(row => row.content === entry(1).content);
  const importedReview = listed.body.entries.find(row => row.status === 'review');
  assert.equal(importedReview.reviewReason, `similar:${importedFirst.id}`);
  assert.deepEqual(importedReview.links.map(link => link.to), [importedFirst.id]);
  assert.equal(liveMemory(a).list(sourceScope).length, 0);
  const orders = b.ctx.store.db.prepare('SELECT * FROM work_orders ORDER BY id').all();
  assert.equal(orders.length, 7); assert.deepEqual(orders.filter(row => originalB.some(old => old.id === row.id)), originalB);
  assert.equal(orders.find(row => row.id === 'ORD-007').blocked_by, 'ORD-003');
  assert.equal(b.ctx.store.db.prepare("SELECT detail FROM agent_logs WHERE action = 'comment'").get().detail, '接 ORD-003');
  const maps = b.ctx.store.db.prepare('SELECT * FROM map_items ORDER BY id').all();
  assert.deepEqual(maps.map(row => row.parent_id), [null, maps[0].id, maps[1].id], '地图三层逐样读回');
  assert.ok(maps.every(row => row.project === pb.id));
  const lines = b.ctx.store.db.prepare('SELECT * FROM threads ORDER BY name').all();
  assert.deepEqual(lines.map(row => row.name), ['支线', '陪伴', '陪伴 (1)']);
  assert.equal(lines.find(row => row.name === '支线').parent, '陪伴 (1)');
  assert.ok(lines.every(row => row.project === pb.id));
  const history = b.ctx.hub.history(200);
  assert.equal(history.length, 6);
  assert.deepEqual(history.map(row => row.content), ['A 的第 1 条 ORD-003', 'A 的第 2 条 ORD-003', 'A 的第 3 条 ORD-003', 'B 自己的旧消息', 'A 的第 4 条 ORD-003', 'A 的第 5 条 ORD-003']);
  assert.equal(fs.readFileSync(JSON.parse(history[0].metadata).attachments[0].path, 'utf8'), '现场附件');
  assert.equal(JSON.parse(history[1].metadata).order_id, 'ORD-003');
  assert.deepEqual(JSON.parse(history[1].metadata).mentions, ['ORD-003']);
  audit(b.ctx.store, original, ['ORD-001', 'ORD-002']);
  const before = a.ctx.store.db.prepare('SELECT COUNT(*) n FROM agent_logs').get().n;
  a.ctx.nudger.scanOnce();
  assert.equal(a.ctx.store.db.prepare('SELECT COUNT(*) n FROM agent_logs').get().n, before, 'A 催办扫不到单');
});

test('分区认不出台号一条不动，只报分区个数和条数，不落回 A 自己范围', async t => {
  const h = await family(t), a = h.peer, b = h.home;
  const scope = { partition: 'f'.repeat(64), workspaceId: 'unknown-mouse' };
  const secret = '不能写进原因的私密原文';
  const window = { id: 'unknown-window', displayName: 'unknown', conversationScope: scope };
  const id = Number(a.ctx.store.msg.insert.run('dm-unknown-window', 'user', secret, '2026-01-01T00:00:00.000Z', '{}').lastInsertRowid);
  a.ctx.conversationArchive.record(a.ctx.store.db.prepare('SELECT * FROM messages WHERE id = ?').get(id), window);
  seed(liveMemory(a), scope, entry(1, { content: secret }));
  seed(liveMemory(a), { partition: '', workspaceId: 'seat' }, entry(2));
  let error;
  try { await custody(h).run(); } catch (caught) { error = caught; }
  assert.equal(a.ctx.conversationArchive.repository.entries(scope).length, 1, '对不上的分区一条不动');
  assert.equal(liveMemory(a).list(scope).length, 1, '对不上的分区一条不动');
  assert.equal(liveMemory(a).list({ partition: '', workspaceId: 'seat' }).length, 1, 'A 自己的记忆不重复搬');
  assert.equal(b.ctx.store.db.prepare('SELECT COUNT(*) n FROM memory_entries').get().n, 0);
  assert.equal(error?.code, 'unknown_partitions', '对不上的分区一条不动，类别明确留作未完成');
  assert.ok(h.warnings.some(text => /1 个分区.*2.*条/.test(text)), '对不上的分区一条不动，按分区数和条数记原因：' + JSON.stringify(h.warnings));
  assert.ok(!h.warnings.some(text => text.includes(secret)));
  assert.ok(!h.calls.some(call => call[0] === 'home' && ['/api/archive-move/import'].includes(call[2])));
});
