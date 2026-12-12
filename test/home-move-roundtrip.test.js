'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { mergeProjects } = require('../src/lib/project-migration');
const { fixture } = require('./archive-move-fixture.cjs');
const { project, order, thread, group } = require('./home-move-fixture.cjs');
const { StatementSync } = require('node:sqlite');
const HubBoardMove = require('../desktop/main/HubBoardMove');
const HubGroupMove = require('../desktop/main/HubGroupMove');

const orders = h => h.ctx.store.db.prepare('SELECT * FROM work_orders ORDER BY id').all();

test('A 重新当家后源编号复用：第二趟独立搬入，第一趟和 B 原件不变，群先搬也换对号', async t => {
  const home = await fixture(t, null), existing = project(home);
  order(home, 'ORD-001', existing, { title: 'B 原件' });
  thread(home, '陪伴', existing);
  group(home, 'B 原话', '2025-01-01T00:00:00.000Z');
  const before = orders(home);
  let source = await fixture(t, null);
  const root = source.root;
  let configured = [];
  const restart = async member => {
    await source.close({ preserveRoot: true });
    source = await fixture(t, member ? { kind: 'mousecrew', privateUrl: home.baseUrl, publicUrl: home.baseUrl,
      tokenFile: path.join(home.root, 'token.json') } : null, { root, projects: configured });
  };
  const hub = { _active: () => true, request: async (id, method, route, body) => {
    const result = await (id === 'A' ? source : home).request(method, route, body);
    if (result.status !== 200) throw Object.assign(new Error(JSON.stringify(result.body)), { code: result.body.code });
    return result.body;
  } };
  const seed = title => {
    const p = project(source);
    configured = [p];
    order(source, 'ORD-001', p, { title, description: `接 ORD-001 ${title}` });
    thread(source, '陪伴', p);
    return group(source, `${title} 接 ORD-001`, '2026-01-01T00:00:00.000Z', { order_id: 'ORD-001' });
  };
  const firstId = seed('第一趟');
  const oldDocument = path.join(root, 'projects', '共同项目', '保留.md');
  fs.writeFileSync(oldDocument, '原目录还在');
  const listing = '/api/project-tree/projects';
  const document = listing + '/' + encodeURIComponent('共同项目') + '/documents/' + encodeURIComponent('保留.md');
  const flow = { review: { who: 'user', workspace: null }, merge: { who: 'workspace', workspace: 'seat' }, after_merge: { who: 'none', workspace: null } };
  source.ctx.store.db.prepare("UPDATE work_orders SET status = 'submitted', delivery_flow = ? WHERE id = 'ORD-001'").run(JSON.stringify(flow));
  await restart(true);
  assert.ok((await source.request('GET', listing)).body.projects.some(row => row.name === '共同项目'), '搬前项目文档列表的可见正对照');
  assert.equal((await source.request('GET', document)).status, 200, '搬前真实文档可读');
  assert.ok((await source.request('GET', '/api/user-notifications')).body.notifications.some(row => row.orderId === 'ORD-001'), '搬前真实验收通知正对照');
  const firstEpoch = (await source.request('POST', '/api/home-move/board/export', {})).body.epoch;
  await new HubBoardMove(hub, 'A', 'B', 1).run();
  await new HubGroupMove(hub, 'A', 'B', 1).run();
  const firstOrders = orders(home);
  const firstMessages = home.ctx.hub.history(200);
  assert.equal(firstOrders.length, 2);
  assert.equal(firstMessages.length, 2);
  assert.match(firstMessages.find(row => row.content.startsWith('第一趟')).content, /ORD-002/);
  assert.deepEqual((await source.request('GET', listing)).body.projects, [], '挪开后旧家项目文档列表读空');
  assert.equal((await source.request('GET', document)).status, 404, '旧家活读口不再返回备份文档');
  assert.deepEqual((await source.request('GET', '/api/user-notifications')).body.notifications
    .filter(row => row.orderId), [], '挪开后旧家验收通知读空');
  let queries = 0;
  for (const method of ['all', 'get', 'iterate']) {
    const original = StatementSync.prototype[method];
    t.mock.method(StatementSync.prototype, method, function(...args) { queries += 1; return original.apply(this, args); });
  }
  queries = 0;
  assert.deepEqual(source.ctx.projectRegistry.documentProjects(), []);
  const small = queries;
  const folders = Array.from({ length: 28 }, (_, index) => `新来的目录${index}`);
  for (const folder of folders) source.ctx.projectDocuments.ensureProjectFolder(folder);
  queries = 0;
  assert.equal(source.ctx.projectRegistry.documentProjects().length, folders.length);
  assert.equal(queries, small, '项目文档归属查询次数不随目录数增长');
  assert.equal((await source.request('GET', listing)).body.projects.length, folders.length, '新出现的非备份目录仍从真读口可见');
  for (const folder of folders) source.ctx.projectDocuments.removeEmptyProjectFolder(folder);
  await restart(false);
  assert.deepEqual(source.ctx.projectRegistry.records(true), [], '真正重开后台后，配置和旧目录都不能补回已搬走项目');
  assert.equal(fs.readFileSync(oldDocument, 'utf8'), '原目录还在');
  assert.equal(seed('第二趟'), firstId, '实际复用同一个源消息编号');
  await restart(true);
  const secondEpoch = (await source.request('POST', '/api/home-move/board/export', {})).body.epoch;
  assert.notEqual(secondEpoch, firstEpoch);
  await new HubGroupMove(hub, 'A', 'B', 2).run();
  await new HubBoardMove(hub, 'A', 'B', 2).run();
  await new HubBoardMove(hub, 'A', 'B', 2).run();
  await new HubGroupMove(hub, 'A', 'B', 2).run();
  const result = orders(home), messages = home.ctx.hub.history(200);
  assert.equal(result.length, 3, '同号新单单独分号，不能覆盖上一趟');
  assert.deepEqual(result.slice(0, 2), firstOrders);
  assert.deepEqual(result.slice(0, 1), before);
  assert.deepEqual(messages.filter(row => firstMessages.some(old => old.id === row.id)), firstMessages);
  assert.equal(messages.length, 3);
  const second = messages.find(row => row.content.startsWith('第二趟'));
  assert.match(second.content, /ORD-003/);
  assert.equal(JSON.parse(second.metadata).order_id, 'ORD-003');
  assert.deepEqual(home.ctx.store.db.prepare('SELECT name FROM threads ORDER BY name').all().map(row => row.name), ['陪伴', '陪伴 (1)', '陪伴 (2)']);
  assert.equal(orders(source).length, 0); assert.equal(source.ctx.hub.history(200).length, 0);
  source.ctx.projectDocuments.ensureProjectFolder('新目录');
  mergeProjects({ registry: source.ctx.projectRegistry, documents: source.ctx.projectDocuments, configured });
  assert.deepEqual(source.ctx.projectRegistry.records(true).map(row => row.name), ['新目录'], '新的目录照旧补登，旧目录仍不补回');
  assert.equal(fs.readFileSync(oldDocument, 'utf8'), '原目录还在');
  source.ctx.projectRegistry.create({ name: '共同项目' });
  assert.ok((await source.request('GET', listing)).body.projects.some(row => row.name === '共同项目'), '显式重新登记的活项目仍可见');
  assert.equal((await source.request('GET', document)).status, 200, '活项目重新使用原目录时仍能读文档');
});
