'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rig, direct } = require('./fixtures/mouse-origin-routing-rig.cjs');
const { boot, newOrder, normalizeAgent, untilDone } = require('./routes-helpers.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const { AgentManager } = require('../src/lib/agent-manager');
const { randomUUID } = require('node:crypto');
const { createOwnerWake } = require('../src/lib/order-hold');
const bus = require('../src/lib/event-bus');

function homeOnlyWake(h) {
  const wake = createOwnerWake(h.home.ctx.identity);
  return (...args) => {
    const foreign = [...h.homeListeners].flatMap(([event, home]) => bus.rawListeners(event)
      .filter(listener => !home.includes(listener)).map(listener => [event, listener]));
    for (const [event, listener] of foreign) bus.removeListener(event, listener);
    try { return wake(...args); }
    finally { for (const [event, listener] of foreign) bus.on(event, listener); }
  };
}

test('production owner wake resolves mouse and workspace names to the original, while an explicit body window stays exact', async t => {
  const h = await rig(t, { companion: true });
  const wake = homeOnlyWake(h);
  await direct(h, h.original, 'o2', 'ORDER-AWAKE-O2');
  await h.reply('o2');
  for (const name of ['梅', 'M梅', h.mouse]) {
    const marker = `ORDER-${name}`;
    wake(name, marker, '新工作', 'system', { orderId: 'ORDER-ORIGIN' });
    await h.poll();
    await untilDone(() => h.prompts.some(row => row.id === 'o2' && row.text.includes(marker)), 'named work reaches the original awake main stdin');
    await untilDone(() => h.body.consumed.some(row => row.content.includes(marker)), 'the body has consumed the same work notice');
    assert.deepEqual(h.prompts.filter(row => row.text.includes(marker)).map(row => row.id), ['o2']);
    assert.equal(h.body.bridge.delivery.hasPending('b1'), false, 'no named work is queued to wake the body later');
    assert.equal(h.prompts.some(row => row.id === 'b1'), false, 'the body has read none of the named work');
    await h.reply('o2');
  }
  wake('mouse-m-b1', 'ORDER-EXACT-BODY', '新工作', 'system', { orderId: 'ORDER-BODY' });
  await h.poll();
  await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes('ORDER-EXACT-BODY')), 'an explicitly addressed body window reads stdin');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('ORDER-EXACT-BODY')).map(row => row.id), ['b1']);
  await h.reply('b1');
});

test('a registered original without a main routes workspace orders by their thread while explicit windows stay exact', async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'original-workspace-order-'));
  const workspaces = [{ id: 'seat', displayName: '梅位', workDir,
    homeIdentity: { id: 'mouse-local', name: '梅', aliases: [] } }];
  const raw = [{ id: 'other-side', displayName: '梅 · 别线', workspace: 'seat', workDir,
    transport: 'local', runner: 'exec', exec: { command: 'fixture-exec' },
    homeIdentity: { id: 'mouse-local-other', aliases: [] },
    side: { parentThread: '别线', branch: '别线实现', collected: false } }];
  const received = [];
  const runtime = AgentManager.prototype.runtime;
  t.mock.method(AgentManager.prototype, 'runtime', function (id) {
    this.deps.spawn = () => {
      const proc = createFakeProcess();
      proc.stdin.on('data', chunk => {
        received.push({ id, text: chunk.toString() });
        queueMicrotask(() => proc.closeNow());
      });
      return proc;
    };
    return runtime.call(this, id);
  });
  const h = await boot(t, raw.map(row => normalizeAgent(row, workspaces)), {
    workspaces, projects: [{ id: 'proj', name: 'Project', prefix: 'ORD' }],
  }, { workspaces, agents: raw });
  const { ctx } = h;
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const key = await h.call('POST', '/api/device-keys', { name: 'body', issueId: randomUUID() });
  assert.equal(key.status, 200);
  assert.equal((await h.call('POST', '/api/group/roster', {
    device: 'body-device', entries: [],
  }, { token: key.body.key })).status, 200);
  assert.equal((await h.call('POST', '/api/mouse-bodies', {
    mouse: 'mouse-local', device: 'body-device',
  })).status, 200);
  assert.equal(ctx.identity.originalStatus(ctx.manager.get('other-side'), ctx.manager), true);
  assert.equal((await h.call('POST', '/api/threads', {
    name: '工单线', owner: 'seat', project: 'proj', kind: 'main', goal: 'work', next: 'ship',
  })).status, 200);
  assert.equal((await h.call('POST', '/api/threads/工单线/promote', {
    who: 'seat', design_doc: 'docs/order.md', plan_items: ['实现'],
  })).status, 200);
  const order = await newOrder(h.call, {
    title: 'LINE-WORK', assignee: '梅位', project_id: 'proj', thread: '工单线',
  });
  assert.equal((await h.call('POST', `/api/orders/${order}/dispatch`, { actor: 'human' })).status, 200);
  await untilDone(() => received.some(row => row.text.includes(order)), 'the order reaches actual stdin');
  const first = received.find(row => row.text.includes(order));
  assert.notEqual(first.id, 'other-side', 'a workspace order must not enter another thread side');
  assert.equal(ctx.manager.get(first.id).side.parentThread, '工单线');
  const sides = (await h.call('GET', '/api/side-windows')).body.sides;
  assert.equal(sides.filter(row => row.side.parentThread === '工单线').length, 1);

  const exact = `EXACT-WINDOW-${order}`;
  await ctx.dispatcher.dispatchTo('other-side', exact, 'system', { orderRef: { id: order } });
  await untilDone(() => received.some(row => row.text.includes(exact)), 'explicit side reads actual stdin');
  assert.deepEqual(received.filter(row => row.text.includes(exact)).map(row => row.id), ['other-side']);

  const refused = await newOrder(h.call, {
    title: 'CLOSED-LINE-WORK', assignee: '梅位', project_id: 'proj', thread: '工单线',
  });
  assert.equal((await h.call('POST', '/api/threads/工单线/archive', { why: '验证开不了的工单不落别线' })).status, 200);
  await ctx.dispatcher.dispatchTo('seat', refused, 'system', { orderRef: { id: refused } });
  const history = await h.call('GET', '/api/group/history');
  assert.ok(history.body.messages.some(row => row.role === 'system'
    && row.content.includes(refused) && /归档|archived/.test(row.content)));
  assert.equal(received.some(row => row.text.includes(refused)), false, 'a refused order reaches no stdin');
});
