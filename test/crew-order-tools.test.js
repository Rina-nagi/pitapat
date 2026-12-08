'use strict';

require('./clean-caller-env');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { test, assert, boot, normalizeAgent } = require('./routes-helpers.cjs');

const WORKSPACES = [
  { id: 'main-seat', displayName: '主窗' },
  { id: 'audit-seat', displayName: '审计窗' },
  { id: 'pi-seat', displayName: 'Pi 窗' },
];

const RAW = {
  workspaces: WORKSPACES,
  agents: [
    { id: 'main-a', workspace: 'main-seat', displayName: '主窗', runner: 'claude',
      transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'audit-a', workspace: 'audit-seat', displayName: '审计窗', runner: 'claude',
      canMerge: true, transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'pi-a', workspace: 'pi-seat', displayName: 'Pi 窗', runner: 'pi',
      transport: 'terminal', terminal: { adapter: 'none' } },
  ],
};

async function fixture(t, { mainAgent = 'main-seat' } = {}) {
  const h = await boot(t, RAW.agents.map((row) => normalizeAgent(row, WORKSPACES)), {
    deliveryFlow: false,
    crewMcp: { url: 'unused-in-server-test', tokenFile: path.join(__dirname, 'unused') },
    projects: [{ id: 'proj', name: 'Fixture', prefix: 'FIX' }],
  }, RAW);
  if (mainAgent) fs.writeFileSync(path.join(h.dir, 'main-agent.json'), JSON.stringify({ workspace: mainAgent }));
  const client = async (agent) => {
    const connection = new Client({ name: 'crew-order-tools-test', version: '1' });
    const token = h.ctx.scopedTokens.create(agent);
    await connection.connect(new StreamableHTTPClientTransport(new URL(`${h.base}/mcp/crew`), {
      requestInit: { headers: { Authorization: `Bearer ${token}`, 'X-Mousecrew-Agent': agent } },
    }));
    t.after(() => connection.close());
    return connection;
  };
  return { ...h, client };
}

function payload(result) {
  return JSON.parse(result.content[0].text);
}

const CELLS = { review: 'audit-seat', merge: 'audit-seat', after_merge: 'main' };

test('with no flow stored, order_create refuses before creating anything and names the tool to call', async (t) => {
  const { client, call, ctx } = await fixture(t);
  const claude = await client('main-a');
  const refused = await claude.callTool({ name: 'order_create', arguments: { title: 'blocked', assignee: 'audit-a', desc: 'contract' } });
  assert.equal(refused.isError, true);
  const body = payload(refused);
  assert.equal(body.error, 'delivery_flow_unset');
  assert.match(body.detail, /第一次|还没定/);
  assert.match(body.detail, /mcp__mousecrew_crew__delivery_flow_set/, 'a claude window is told the full MCP name it can call');
  assert.match(body.detail, /⛔ 先问用户/);
  assert.doesNotMatch(body.detail, /请主 agent 先定交付流程/, 'the main agent workspace is the one who can set it');
  assert.equal(ctx.store.order.all.all().length, 0, 'no draft order is left behind for a refused create');

  const pi = await client('pi-a');
  const piRefused = await pi.callTool({ name: 'order_create', arguments: { title: 'blocked too' } });
  assert.match(payload(piRefused).detail, /mousecrew_crew_delivery_flow_set/, 'a pi window gets the pi tool name');
  assert.match(payload(piRefused).detail, /请主 agent 先定交付流程，或者请用户在全局设置「交付流程」里定/,
    'a window outside the main agent workspace is sent to the main agent or the user, not told to set it itself');
  assert.doesNotMatch(payload(piRefused).detail, /⛔ 先问用户/);
  assert.equal(ctx.store.order.all.all().length, 0);

  const draft = await call('POST', '/api/orders', { title: 'draft', assignee: 'audit-a', repo: 'server', actor: 'human' });
  const dispatched = await pi.callTool({ name: 'order_dispatch', arguments: { id: draft.body.id } });
  assert.equal(dispatched.isError, true, 'order_dispatch goes through the same door');
  assert.equal(payload(dispatched).error, 'delivery_flow_unset');
  assert.equal((await call('GET', `/api/orders/${draft.body.id}`)).body.status, 'draft');
});

test('ordering a stored flow makes the same call go through, and the order carries that copy', async (t) => {
  const { client, call } = await fixture(t);
  const main = await client('main-a');
  const saved = await main.callTool({ name: 'delivery_flow_set', arguments: CELLS });
  assert.equal(saved.isError, undefined, saved.content?.[0]?.text);
  assert.match(payload(saved).hint, /原样再发一次/);

  const created = await main.callTool({ name: 'order_create', arguments: { title: 'now it goes', assignee: 'audit-a', desc: 'contract' } });
  assert.equal(created.isError, undefined, created.content?.[0]?.text);
  const id = payload(created).order.id;
  const withOwnFlow = await main.callTool({
    name: 'order_create',
    arguments: { title: 'own flow', assignee: 'audit-a', desc: 'c', flow: { review: 'user', merge: 'audit-seat', after_merge: 'none' } },
  });
  const ownDetail = await call('GET', `/api/orders/${payload(withOwnFlow).order.id}`);
  assert.equal(ownDetail.body.delivery_flow.source, 'this_order', 'flow on the call wins over the stored default');
  const detail = await call('GET', `/api/orders/${id}`);
  assert.equal(detail.body.status, 'assigned');
  assert.deepEqual(detail.body.delivery_flow.review, { who: 'audit-seat', workspace: 'audit-seat' });
  assert.deepEqual(detail.body.delivery_flow.after_merge, { who: 'main', workspace: 'main-seat' });
  assert.equal(detail.body.delivery_flow.source, 'default');
  const listed = await call('GET', '/api/orders?open=1');
  const row = listed.body.find((order) => order.id === id);
  assert.deepEqual(row.delivery_flow, detail.body.delivery_flow, 'the list carries the same parsed copy as the detail');
});

test('a project keeps its own cells; clearing them follows the default again', async (t) => {
  const { client, call } = await fixture(t);
  const main = await client('main-a');
  await main.callTool({ name: 'delivery_flow_set', arguments: { ...CELLS, project: 'proj' } });
  const fromProject = await main.callTool({ name: 'order_create', arguments: { title: 'project order', assignee: 'audit-a', desc: 'c', project: 'proj' } });
  assert.equal(fromProject.isError, undefined, fromProject.content?.[0]?.text);
  const projectOrder = await call('GET', `/api/orders/${payload(fromProject).order.id}`);
  assert.equal(projectOrder.body.delivery_flow.source, 'project');

  await main.callTool({ name: 'delivery_flow_set', arguments: CELLS });
  const noProject = await main.callTool({ name: 'order_create', arguments: { title: 'plain order', assignee: 'audit-a', desc: 'c' } });
  assert.equal((await call('GET', `/api/orders/${payload(noProject).order.id}`)).body.delivery_flow.source, 'default');

  await main.callTool({ name: 'delivery_flow_set', arguments: { project: 'proj', clear: true } });
  const afterClear = await main.callTool({ name: 'order_create', arguments: { title: 'cleared order', assignee: 'audit-a', desc: 'c', project: 'proj' } });
  assert.equal((await call('GET', `/api/orders/${payload(afterClear).order.id}`)).body.delivery_flow.source, 'default');
});

test('changing the default never moves a flow that was already copied onto an order', async (t) => {
  const { client, call } = await fixture(t);
  const main = await client('main-a');
  await main.callTool({ name: 'delivery_flow_set', arguments: CELLS });
  const first = await main.callTool({ name: 'order_create', arguments: { title: 'first', assignee: 'audit-a', desc: 'c' } });
  await main.callTool({ name: 'delivery_flow_set', arguments: { review: 'audit-seat', merge: 'audit-seat', after_merge: 'none' } });
  const before = await call('GET', `/api/orders/${payload(first).order.id}`);
  assert.deepEqual(before.body.delivery_flow.after_merge, { who: 'main', workspace: 'main-seat' }, 'the copy stays as it was copied');
  const second = await main.callTool({ name: 'order_create', arguments: { title: 'second', assignee: 'audit-a', desc: 'c' } });
  const after = await call('GET', `/api/orders/${payload(second).order.id}`);
  assert.deepEqual(after.body.delivery_flow.after_merge, { who: 'none', workspace: null });
});

test('delivery_flow_set with an id changes only that order and leaves the default alone', async (t) => {
  const { client, call } = await fixture(t);
  const main = await client('main-a');
  await main.callTool({ name: 'delivery_flow_set', arguments: CELLS });
  const made = await main.callTool({ name: 'order_create', arguments: { title: 'one', assignee: 'audit-a', desc: 'c' } });
  const id = payload(made).order.id;
  const changed = await main.callTool({ name: 'delivery_flow_set', arguments: { id, review: 'audit-seat', merge: 'audit-seat', after_merge: 'none' } });
  assert.equal(changed.isError, undefined, changed.content?.[0]?.text);
  const detail = await call('GET', `/api/orders/${id}`);
  assert.deepEqual(detail.body.delivery_flow.review, { who: 'audit-seat', workspace: 'audit-seat' });
  assert.equal(detail.body.delivery_flow.source, 'this_order');
  const nextOne = await main.callTool({ name: 'order_create', arguments: { title: 'two', assignee: 'audit-a', desc: 'c' } });
  const nextDetail = await call('GET', `/api/orders/${payload(nextOne).order.id}`);
  assert.equal(nextDetail.body.delivery_flow.source, 'default', 'the default is untouched by a one-order change');
  assert.deepEqual(nextDetail.body.delivery_flow.review, { who: 'audit-seat', workspace: 'audit-seat' },
    'a one-order change leaves the default cells as they were');
});

test('a flow given to order_create only changes that one order, and a bad one keeps the draft for a retry', async (t) => {
  const { client, call } = await fixture(t);
  const main = await client('main-a');
  await main.callTool({ name: 'delivery_flow_set', arguments: CELLS });
  const oneOff = await main.callTool({
    name: 'order_create',
    arguments: { title: 'this one', assignee: 'audit-a', desc: 'c', flow: { review: 'main', merge: 'audit-seat', after_merge: 'none' } },
  });
  assert.equal(oneOff.isError, undefined, oneOff.content?.[0]?.text);
  const detail = await call('GET', `/api/orders/${payload(oneOff).order.id}`);
  assert.equal(detail.body.delivery_flow.source, 'this_order');
  assert.deepEqual(detail.body.delivery_flow.review, { who: 'main', workspace: 'main-seat' });
  const storedDefault = await call('GET', '/api/delivery-flow');
  assert.equal(storedDefault.body.default.review, 'audit-seat', 'the default did not move');

  const bad = await main.callTool({
    name: 'order_create',
    arguments: { title: 'bad flow', assignee: 'audit-a', desc: 'c', flow: { review: 'nowhere', merge: 'audit-seat', after_merge: 'none' } },
  });
  assert.equal(bad.isError, true);
  const badBody = payload(bad);
  assert.ok(badBody.id);
  assert.match(badBody.hint, /draft|不要另建/, 'the reply says what to do with the order it already made');
  const kept = await call('GET', `/api/orders/${badBody.id}`);
  assert.equal(kept.body.status, 'draft', 'the order stays a draft waiting for the cells');
});

test('wanting main with no main agent is its own message, and nothing is created', async (t) => {
  const { client, ctx, dir } = await fixture(t);
  const main = await client('main-a');
  const saved = await main.callTool({ name: 'delivery_flow_set', arguments: CELLS });
  assert.equal(saved.isError, undefined, saved.content?.[0]?.text);
  fs.rmSync(path.join(dir, 'main-agent.json'));
  const refused = await main.callTool({ name: 'order_create', arguments: { title: 'no main', assignee: 'audit-a', desc: 'c' } });
  assert.equal(refused.isError, true);
  assert.equal(payload(refused).error, 'main_agent_unset');
  assert.equal(ctx.store.order.all.all().length, 0);
});