'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { family } = require('./home-move-fixture.cjs');
const { fixture } = require('./archive-move-fixture.cjs');
const { liveMemory, seed, entry } = require('./memory-move-fixture.cjs');
const conversationScope = require('../kit/core/conversationArchive/conversationScope');
const HubCustodyMove = require('../desktop/main/HubCustodyMove');

test('C本机与A代存的同号记忆各自保留，代存内部引用仍指代存新号', async t => {
  const h = await family(t), b = h.home, a = h.peer;
  const issued = await b.request('POST', '/api/device-keys', { name: '同号 C', issueId: randomUUID() });
  assert.equal(issued.status, 200);
  const tokenFile = path.join(b.root, 'c-key.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: issued.body.key }), { mode: 0o600, flag: 'wx' });
  const c = await fixture(t, { kind: 'mousecrew', privateUrl: b.baseUrl, publicUrl: b.baseUrl, tokenFile }, {
    workspaces: [{ id: 'c-seat', displayName: 'C鼠', homeIdentity: { id: 'c-mouse', name: 'C鼠', aliases: [] } }],
    ownAgent: { id: 'c-local', displayName: 'C窗', workspace: 'c-seat', homeIdentity: { id: 'c-home', name: 'C家窗', aliases: [] } },
  });
  c.ctx.homeBridge.start();
  const deadline = Date.now() + 10000;
  while (!b.ctx.manager.get('c-home')) {
    assert.ok(Date.now() < deadline, 'C真实登记到B');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const identity = await c.request('POST', '/api/archive-move/export', { identityOnly: true });
  assert.equal(identity.status, 200);
  const device = identity.body.device, scope = conversationScope(b.ctx.manager.get('c-home'));
  const original = entry(1, { content: 'C本机原有的独立条目' });
  for (const phase of ['receive', 'resolve']) {
    const response = await b.request('POST', '/api/agent/c-home/memory/move', { device, phase, batch: 'a'.repeat(64), items: [original] });
    assert.equal(response.status, 200, JSON.stringify(response.body));
  }
  const before = await b.request('POST', '/api/agent/c-home/memory/list', {});
  assert.equal(before.status, 200);
  assert.equal(before.body.entries.length, 1, '既有入口已认过C本机1号');
  const first = entry(1, { content: 'A代存的另一条记忆' });
  assert.equal(seed(liveMemory(a), scope, first), 1, 'A自己的库存也从1号开始');
  seed(liveMemory(a), scope, entry(2, { links: [{ to: 1, label: '一起', why: '同一天' }] }));
  h.devices.push({ id: 'C', state: 'ready' });
  const request = h.move.request;
  h.move.request = async (id, method, route, body) => {
    if (id !== 'C') return request(id, method, route, body);
    const result = await c.request(method, route, body);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  const moving = () => new HubCustodyMove(h.move, 'local', 'home', h.move.generation).run();
  await moving();
  const after = await b.request('POST', '/api/agent/c-home/memory/list', {});
  assert.equal(after.status, 200);
  assert.equal(after.body.entries.length, 3, 'C本机和A代存没有混用来源账');
  assert.deepEqual(after.body.entries.find(row => row.content === original.content), before.body.entries[0], 'B原件不变');
  const importedFirst = after.body.entries.find(row => row.content === first.content);
  const importedSecond = after.body.entries.find(row => row.content === entry(2).content);
  assert.deepEqual(importedSecond.links.map(link => link.to), [importedFirst.id], '引用只沿A本次来源映射');
  assert.equal(liveMemory(a).list(scope).length, 0);
  await moving();
  assert.deepEqual((await b.request('POST', '/api/agent/c-home/memory/list', {})).body, after.body, '再来不多一份');
});
