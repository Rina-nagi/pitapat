'use strict';

require('./clean-caller-env');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test, assert, boot, bus, deliveryNote, normalizeAgent, place } = require('./routes-helpers.cjs');

const WORKSPACES = [
  { id: 'main-seat', displayName: '主窗' },
  { id: 'audit-seat', displayName: '审计窗' },
  { id: 'other-seat', displayName: '别的工作区' },
];

const RAW = {
  workspaces: WORKSPACES,
  agents: [
    { id: 'main-a', workspace: 'main-seat', displayName: '主窗', runner: 'claude',
      transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'main-side', workspace: 'main-seat', displayName: '主窗 · 副',
      side: { parent: 'main-a', parentThread: '线', branch: '分支' },
      transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'audit-a', workspace: 'audit-seat', displayName: '审计窗', runner: 'claude',
      transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'other-a', workspace: 'other-seat', displayName: '别的工作区', runner: 'claude',
      transport: 'terminal', terminal: { adapter: 'none' } },
  ],
};

async function fixture(t, deps, roster = RAW) {
  const h = await boot(t, roster.agents.map((row) => normalizeAgent(row, roster.workspaces)),
    { deliveryFlow: false, nudge: { enabled: false, baseIntervalMs: 600_000, backoffCapMs: 3_600_000,
      backoffAfter: 3, claimIdleMs: 600_000, progressIdleMs: 2_400_000 } }, roster, deps);
  fs.writeFileSync(path.join(h.dir, 'main-agent.json'), JSON.stringify({ workspace: 'main-seat' }));
  const scoped = (id) => h.ctx.scopedTokens.create(id);
  return { ...h, scoped };
}

const CELLS = { review: 'audit-seat', merge: 'audit-seat', after_merge: 'main' };

function routing(t) {
  const events = [];
  const record = event => events.push(event);
  bus.on('group:dispatch_mentions', record);
  t.after(() => bus.off('group:dispatch_mentions', record));
  return (id, caller, text) => events.filter(event => event.content.includes(id)
    && event.caller === caller && text.test(event.content)).flatMap(event => event.to);
}

async function draftOrder(h, title, fields = {}) {
  const created = await h.call('POST', '/api/orders', { title, assignee: 'other-a', actor: 'main-a', ...fields });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return created.body.id;
}

function orderActions(h, id) {
  const run = (part, body, actor) => h.call('POST', `/api/orders/${id}/${part}`, body,
    actor ? { agent: actor, token: h.scoped(actor) } : undefined);
  const transition = (to_status, actor, extra) => run('transition', { to_status, ...extra }, actor);
  const read = async () => (await h.call('GET', `/api/orders/${id}`)).body;
  return { read, transition, accept: actor => run('accept', {}, actor),
    async submit(fields = deliveryNote('', { tier: '重', repo: '无' }), dispatcher = 'main-a') {
      ok(await run('dispatch', { actor: dispatcher }));
      ok(await run('accept', { actor: 'other-a' }));
      return transition('submitted', 'other-a', fields);
    },
  };
}

function ok(response) {
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}

for (const [name, cells, reviewer, merger, end] of [
  ['main handles all three cells', { review: 'main', merge: 'main', after_merge: 'main' }, 'main-a', 'main-a', 'closed'],
  ['independent review and merge', CELLS, 'audit-a', 'audit-a', 'pending_restart'],
  ['user reviews and main merges', { review: 'user', merge: 'main', after_merge: 'main' }, null, 'main-a', 'closed'],
]) {
  test(`real orders, dispatcher and nudger: ${name}`, async (t) => {
    const pushed = [];
    const h = await fixture(t, { phonePush: { notify: (...args) => pushed.push(args) } });
    const called = routing(t);
    ok(await h.call('PUT', '/api/main-agent/delivery-flow', cells));
    const id = await draftOrder(h, name);
    const act = orderActions(h, id);
    ok(await act.submit());
    assert.deepEqual(called(id, 'order:wake', /等你验收/), reviewer ? [reviewer] : []);
    const notices = async () => ok(await h.call('GET', '/api/user-notifications')).notifications;
    const before = await notices();
    assert.equal(before.filter(item => item.orderId === id).length, Number(!reviewer));
    assert.equal(pushed.filter(([kind]) => kind === 'order_review').length, Number(!reviewer));
    ok(await act.accept(reviewer));
    const { audit_revision: rev } = await act.read();
    assert.deepEqual(await notices(), before, 'accepting to freeze keeps the same outstanding notice');
    ok(await act.transition('accepted', reviewer, { audit_revision: rev }));
    assert.equal((await act.read()).status, 'accepted');
    assert.deepEqual(await notices(), []);
    assert.deepEqual(called(id, 'order:dispatcher-notify', /合了/), []);
    assert.deepEqual(called(id, 'order:wake', /等你合并/), reviewer ? [] : ['main-a']);
    h.ctx.nudger.scanOnce(Date.now() + 3_600_000);
    assert.deepEqual(called(id, 'order:nudge', /order_merged/), [merger]);
    ok(await act.transition(end, merger, { audit_revision: rev }));
    const finished = await act.read();
    assert.deepEqual(finished.timeline.slice(-3).map(entry => entry.status), ['auditing', 'accepted', end]);
    if (!reviewer) assert.deepEqual(finished.timeline.slice(-3, -1).map(entry => entry.actor), ['user', 'user']);
    assert.deepEqual(called(id, 'order:dispatcher-notify', /合了/), end === 'pending_restart' ? ['main-a'] : []);
  });
}

test('a project copy is read at dispatch, and editing the default does not move that order', async (t) => {
  const h = await fixture(t);
  const called = routing(t);
  const created = await h.call('POST', '/api/projects', { name: 'Delivery Project', prefix: 'DLP' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const project = created.body.id;
  ok(await h.call('PUT', '/api/main-agent/delivery-flow', { review: 'main', merge: 'main', after_merge: 'none' }));
  ok(await h.call('PUT', '/api/main-agent/delivery-flow', { ...CELLS, project }));
  const id = await draftOrder(h, 'project copy', { project_id: project });
  ok(await orderActions(h, id).submit());
  ok(await h.call('PUT', '/api/main-agent/delivery-flow', { review: 'user', merge: 'main', after_merge: 'main' }));
  const order = await orderActions(h, id).read();
  assert.equal(order.delivery_flow.source, 'project');
  assert.deepEqual(called(id, 'order:wake', /等你验收/), ['audit-a']);
});

test('editing a submitted order wakes the new reviewer and informs the old one; switching to user pushes once', async (t) => {
  const pushed = [];
  const h = await fixture(t, { phonePush: { notify: (...args) => pushed.push(args) } });
  const called = routing(t);
  ok(await h.call('PUT', '/api/main-agent/delivery-flow', CELLS));
  const id = await draftOrder(h, 'swap reviewer');
  ok(await orderActions(h, id).submit());
  const change = review => h.call('PUT', `/api/main-agent/orders/${id}/flow`, { ...CELLS, review });
  ok(await change('main'));
  assert.deepEqual(called(id, 'order:wake', /等你验收/), ['audit-a', 'main-a']);
  assert.deepEqual(called(id, 'order:wake', /不归你了/), ['audit-a']);
  ok(await change('user'));
  ok(await change('user'));
  assert.deepEqual(called(id, 'order:wake', /不归你了/), ['audit-a', 'main-a']);
  assert.equal(pushed.filter(([kind]) => kind === 'order_review').length, 1);
  assert.equal(pushed.find(([kind]) => kind === 'order_review')[1], id, 'the push is about this order');
});

for (const [from, to, expected, message] of [
  ['submitted', 'auditing', 400, /only the reviewer/],
  ['auditing', 'accepted', 403, /only the reviewer/],
  ['auditing', 'rejected', 403, /only the reviewer/],
  ['accepted', 'pending_restart', 403, /only the merger/],
  ['accepted', 'rejected', 403, /only the merger/],
  ['submitted', 'closed', 400, /cancelled: true/],
  ['rejected', 'closed', 400, /cancelled: true/],
  ['auditing', 'pending_restart', 400, /not allowed/],
]) {
  test(`${from} → ${to} refuses the wrong caller or removed edge`, async (t) => {
    const h = await fixture(t);
    ok(await h.call('PUT', '/api/main-agent/delivery-flow', CELLS));
    const id = await draftOrder(h, 'denied transition');
    ok(await orderActions(h, id).submit());
    place(h.ctx, id, from);
    const act = orderActions(h, id);
    const result = to === 'auditing' ? await act.accept('other-a') : await act.transition(to, 'other-a');
    assert.equal(result.status, expected, JSON.stringify(result.body));
    assert.match(result.body.error, message);
    assert.equal((await act.read()).status, from);
  });
}

test('a scoped main agent cannot make a user-only review decision', async (t) => {
  const h = await fixture(t);
  ok(await h.call('PUT', '/api/main-agent/delivery-flow', { ...CELLS, review: 'user' }));
  const id = await draftOrder(h, 'user decision');
  const act = orderActions(h, id);
  ok(await act.submit());
  ok(await act.accept());
  const { audit_revision: rev } = await act.read();
  const denied = await act.transition('accepted', 'main-a', { audit_revision: rev });
  assert.equal(denied.status, 403);
  assert.equal((await act.read()).status, 'auditing');
  ok(await act.transition('accepted', null, { audit_revision: rev }));
});

for (const [label, revision] of [['missing', undefined], ['wrong', -1]]) {
  test(`merge with ${label} revision stays accepted`, async (t) => {
    const h = await fixture(t);
    ok(await h.call('PUT', '/api/main-agent/delivery-flow', CELLS));
    const id = await draftOrder(h, label);
    const act = orderActions(h, id);
    ok(await act.submit());
    ok(await act.accept('audit-a'));
    const { audit_revision: rev } = await act.read();
    ok(await act.transition('accepted', 'audit-a', { audit_revision: rev }));
    const denied = await act.transition('pending_restart', 'audit-a', { audit_revision: revision === -1 ? rev + 1 : revision });
    assert.ok([400, 409].includes(denied.status), JSON.stringify(denied.body));
    assert.equal((await act.read()).status, 'accepted');
  });
}

test('a pre-flow submitted order asks for a repair, then stamps and accepts once a default exists', async (t) => {
  const h = await fixture(t);
  const id = await draftOrder(h, 'old submission');
  const act = orderActions(h, id);
  place(h.ctx, id, 'submitted');
  const denied = await act.accept('audit-a');
  assert.equal(denied.status, 409);
  assert.match(denied.body.error, /改这张单的交付流程/);
  assert.equal((await act.read()).delivery_flow, null);
  ok(await h.call('PUT', '/api/main-agent/delivery-flow', CELLS));
  ok(await act.accept('audit-a'));
  const order = await act.read();
  assert.equal(order.status, 'auditing');
  assert.deepEqual(order.delivery_flow.review, { who: 'audit-seat', workspace: 'audit-seat' });
});

test('the flow is read as the roles that were saved, with the effective set for one project', async (t) => {
  const { call } = await fixture(t);
  const empty = await call('GET', '/api/delivery-flow');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, {
    default: null, projects: {}, effective: null,
    ready: { error: { error: 'delivery_flow_unset', workspaces: WORKSPACES.map((space) => ({ id: space.id, name: space.displayName })), main_agent: 'main-seat' } },
  });

  const stored = await call('PUT', '/api/main-agent/delivery-flow', CELLS);
  assert.equal(stored.status, 200);
  assert.deepEqual(stored.body.flow, { ...CELLS, set_by: 'user', set_at: stored.body.flow.set_at });

  const read = await call('GET', '/api/delivery-flow?project=proj');
  assert.equal(read.body.effective.source, 'default');
  assert.equal(read.body.effective.review, 'audit-seat');
  assert.deepEqual(read.body.ready, {
    ok: true,
    flow: {
      review: { who: 'audit-seat', workspace: 'audit-seat' },
      merge: { who: 'audit-seat', workspace: 'audit-seat' },
      after_merge: { who: 'main', workspace: 'main-seat' },
      source: 'default', at: read.body.ready.flow.at,
    },
  });

  const byName = await call('PUT', '/api/main-agent/delivery-flow', { review: '用户本人', merge: '审计窗', after_merge: 'none' });
  assert.equal(byName.status, 400, 'a role is main / user / safe names, not a display name for review');
  const project = await call('PUT', '/api/main-agent/delivery-flow', { review: 'user', merge: '审计窗', after_merge: 'none', project: 'proj' });
  assert.equal(project.status, 200);
  assert.equal(project.body.saved, 'project');
  assert.deepEqual((await call('GET', '/api/delivery-flow?project=proj')).body.effective.review, 'user');
  assert.deepEqual((await call('GET', '/api/delivery-flow?project=other')).body.effective.review, 'audit-seat');
  const cleared = await call('PUT', '/api/main-agent/delivery-flow', { project: 'proj', clear: true });
  assert.equal(cleared.body.saved, 'project_cleared');
  assert.deepEqual((await call('GET', '/api/delivery-flow?project=proj')).body.effective.review, 'audit-seat');
});

test('only the main agent workspace windows and the App itself may write the flow', async (t) => {
  const { call, scoped } = await fixture(t);
  const mainToken = scoped('main-a');
  const sideToken = scoped('main-side');
  const otherToken = scoped('other-a');

  assert.equal((await call('GET', '/api/delivery-flow', undefined, { token: sideToken, agent: 'main-side' })).status, 200,
    'a side window reads the flow it will dispatch under');
  assert.equal((await call('PUT', '/api/main-agent/delivery-flow', CELLS, { token: otherToken, agent: 'other-a' })).status, 403,
    'another workspace may not set it');
  assert.equal((await call('PUT', '/api/main-agent/delivery-flow', CELLS, { token: sideToken, agent: 'main-side' })).status, 200,
    'a side window of the main agent workspace may');
  assert.equal((await call('PUT', '/api/main-agent/delivery-flow', CELLS, { token: sideToken, agent: 'main-a' })).status, 403,
    'the header may not claim a different window than the token');
  assert.equal((await call('PUT', '/api/main-agent/delivery-flow', CELLS, { token: mainToken, agent: 'main-a' })).status, 200);

  const created = await call('POST', '/api/orders', { title: 'one order', assignee: 'audit-a', repo: 'server', actor: 'human' });
  assert.equal((await call('PUT', `/api/main-agent/orders/${created.body.id}/flow`, CELLS, { token: otherToken, agent: 'other-a' })).status, 403);
  assert.equal((await call('PUT', `/api/main-agent/orders/${created.body.id}/flow`, CELLS, { token: sideToken, agent: 'main-side' })).status, 200);
  const detail = await call('GET', `/api/orders/${created.body.id}`);
  assert.equal(detail.body.delivery_flow.source, 'this_order');
  assert.deepEqual(detail.body.delivery_flow.merge, { who: 'audit-seat', workspace: 'audit-seat' });
});

test('the App and a paired phone edit one order as the user; nobody else gets in', async (t) => {
  const h = await fixture(t);
  const { call, ctx, scoped } = h;
  ok(await call('PUT', '/api/main-agent/delivery-flow', CELLS));
  const id = await draftOrder(h, 'edited by the user');
  const phone = ctx.phoneKeys.pair(ctx.phoneKeys.createCode().code, 'phone').token;
  const device = ok(await call('POST', '/api/device-keys', { name: 'member', issueId: randomUUID() })).key;
  const editors = () => ctx.store.log.byOrder.all(id)
    .filter(row => row.action === 'flow_changed').map(row => row.agent_name);
  const edit = (cells, options) => call('PUT',
    `${options?.token === phone ? '/api/v1' : '/api'}/main-agent/orders/${id}/flow`, cells, options);

  ok(await edit({ ...CELLS, review: 'main' }, { token: phone }));
  ok(await edit({ ...CELLS, review: 'user' }));
  ok(await edit(CELLS, { token: scoped('main-a'), agent: 'main-a' }));
  assert.deepEqual(editors(), ['user', 'user', 'main-a']);
  assert.equal((await call('GET', `/api/orders/${id}`)).body.delivery_flow.review.who, 'audit-seat');

  for (const [options, status, why] of [
    [{ token: scoped('other-a'), agent: 'other-a' }, 403, 'a window outside the main agent workspace'],
    [{ token: device }, 403, 'a device key'],
    [{ token: device, agent: 'main-a' }, 403, 'a device key naming the main agent'],
    [{ token: 'not-a-token' }, 401, 'a token nobody issued'],
  ]) assert.equal((await edit({ ...CELLS, review: 'main' }, options)).status, status, why);
  assert.deepEqual(editors(), ['user', 'user', 'main-a'], 'refused edits leave no trace');

  assert.equal((await call('GET', '/api/v1/main-agent/brains', undefined, { token: phone })).status, 200);
  for (const [method, route, body] of [
    ['PUT', '/api/main-agent/delivery-flow', CELLS],
    ['PUT', '/api/main-agent/delivery-flow', { ...CELLS, project: 'proj' }],
    ['PUT', '/api/main-agent/workspaces/main-seat/brain', { clear: true }],
    ['POST', '/api/main-agent/side-windows', {}],
    ['POST', '/api/main-agent/reports/report-one/done', {}],
  ]) assert.equal((await call(method, route, body, { token: phone })).status, 403, `phone ${method} ${route}`);
  assert.equal((await call('GET', '/api/delivery-flow')).body.effective.review, 'audit-seat');

  fs.rmSync(path.join(h.dir, 'main-agent.json'));
  const unset = { review: 'audit-seat', merge: 'audit-seat', after_merge: 'none' };
  assert.equal((await edit(unset, { token: scoped('main-a'), agent: 'main-a' })).status, 409,
    'without a main agent its windows are refused at the gate, as before');
  const needsMain = await edit(CELLS, { token: phone });
  assert.equal(needsMain.status, 409);
  assert.equal(needsMain.body.error, 'main_agent_unset', 'the phone is past the gate and gets the store answer');
  ok(await edit(unset, { token: phone }));
  assert.deepEqual(editors(), ['user', 'user', 'main-a', 'user']);
});

test('the board view key on the home and the linked view key on the member edit one order as the user too', async (t) => {
  const home = await fixture(t), member = await fixture(t);
  const code = ok(await home.call('POST', '/api/device-pair/codes', { address: home.base }));
  ok(await member.call('POST', '/api/device-link/join', { linkCode: code.linkCode, name: 'member' }));
  const record = JSON.parse(fs.readFileSync(path.join(member.dir, 'device-link.json'), 'utf8'));
  const deviceKey = JSON.parse(fs.readFileSync(path.join(member.dir, 'hub-device-key.json'), 'utf8')).token;

  for (const [role, h, key] of [['board view key', home, record.viewKey], ['linked view key', member, record.memberViewKey]]) {
    assert.equal(typeof key, 'string', role);
    ok(await h.call('PUT', '/api/main-agent/delivery-flow', CELLS));
    const id = await draftOrder(h, role);
    const edit = (cells, token) => h.call('PUT', `/api/main-agent/orders/${id}/flow`, cells, { token });
    const editors = () => h.ctx.store.log.byOrder.all(id)
      .filter(row => row.action === 'flow_changed').map(row => row.agent_name);

    assert.equal((await edit({ ...CELLS, review: 'user' }, key)).status, 200, role);
    assert.deepEqual(editors(), ['user'], `${role} is recorded as the user`);
    assert.equal((await h.call('GET', `/api/orders/${id}`)).body.delivery_flow.review.who, 'user', role);
    assert.equal((await h.call('PUT', '/api/main-agent/delivery-flow', CELLS, { token: key })).status, 403,
      `${role} still may not set the default flow`);
    if (h === home) {
      assert.equal((await edit(CELLS, deviceKey)).status, 403, 'the device key from the same pairing stays out');
      assert.deepEqual(editors(), ['user'], 'the refused device key leaves no trace');
    }
  }
});

test('leaving draft without a flow refuses that order and leaves it in draft', async (t) => {
  const { call, ctx } = await fixture(t);
  const created = await call('POST', '/api/orders', { title: 'blocked', assignee: 'audit-a', repo: 'server', actor: 'human' });
  const dispatched = await call('POST', `/api/orders/${created.body.id}/dispatch`, { actor: 'human' });
  assert.equal(dispatched.status, 409);
  assert.equal(dispatched.body.error, 'delivery_flow_unset');
  assert.deepEqual(dispatched.body.workspaces.map((space) => space.id), ['main-seat', 'audit-seat', 'other-seat']);
  assert.equal(dispatched.body.main_agent, 'main-seat');
  assert.equal((await call('GET', `/api/orders/${created.body.id}`)).body.status, 'draft');
  assert.equal(ctx.store.order.all.all().length, 1, 'no extra order was created');

  const stored = await call('PUT', '/api/main-agent/delivery-flow', CELLS);
  assert.equal(stored.status, 200);
  const retried = await call('POST', `/api/orders/${created.body.id}/dispatch`, { actor: 'human' });
  assert.equal(retried.status, 200);
  const detail = await call('GET', `/api/orders/${created.body.id}`);
  assert.equal(detail.body.status, 'assigned');
  assert.deepEqual(detail.body.delivery_flow.review, { who: 'audit-seat', workspace: 'audit-seat' });
  assert.deepEqual(detail.body.delivery_flow.after_merge, { who: 'main', workspace: 'main-seat' });
  assert.equal(detail.body.delivery_flow.source, 'default');

  const list = await call('GET', '/api/orders?open=1');
  const row = list.body.find((order) => order.id === created.body.id);
  assert.equal(row.delivery_flow.source, 'default', 'the list carries the same parsed object');
});

test('a draft paused or withdrawn without a flow is not refused and copies nothing', async (t) => {
  const { call } = await fixture(t);
  const draft = await call('POST', '/api/orders', { title: 'pause me', assignee: 'audit-a', repo: 'server', actor: 'human' });
  const paused = await call('POST', `/api/orders/${draft.body.id}/transition`, { to_status: 'paused', actor: 'main-a' });
  assert.equal(paused.status, 400, 'a draft cannot be paused at all');
  assert.equal((await call('GET', `/api/orders/${draft.body.id}`)).body.delivery_flow, null,
    'the refused move wrote no copy onto the row');

  const cancelled = await call('POST', `/api/orders/${draft.body.id}/transition`, {
    to_status: 'closed', cancelled: true, comment: '不再要了', actor: 'main-a',
  });
  assert.equal(cancelled.status, 200, 'withdrawing a draft needs no flow');
  assert.equal((await call('GET', `/api/orders/${draft.body.id}`)).body.delivery_flow, null);
});

test('a refused move leaves no copy, so the dispatch copies whatever is set at that moment', async (t) => {
  const { call } = await fixture(t);
  await call('PUT', '/api/main-agent/delivery-flow', { review: 'other-seat', merge: 'other-seat', after_merge: 'none' });
  const draft = await call('POST', '/api/orders', { title: 'copied late', assignee: 'audit-a', repo: 'server', actor: 'human' });
  const paused = await call('POST', `/api/orders/${draft.body.id}/transition`, { to_status: 'paused', actor: 'main-a' });
  assert.equal(paused.status, 400);
  await call('PUT', '/api/main-agent/delivery-flow', CELLS);
  const dispatched = await call('POST', `/api/orders/${draft.body.id}/dispatch`, { actor: 'human' });
  assert.equal(dispatched.status, 200, dispatched.body?.error);
  const detail = await call('GET', `/api/orders/${draft.body.id}`);
  assert.deepEqual(detail.body.delivery_flow.review, { who: 'audit-seat', workspace: 'audit-seat' },
    'the copy is the flow that is set when the order actually leaves the draft');
});

test('an old order with no copied flow gets one when the restart queue closes it', async (t) => {
  const { call, ctx } = await fixture(t);
  const made = await call('POST', '/api/orders', { title: 'old one', assignee: 'audit-a', actor: 'human' });
  ctx.store.db.prepare("UPDATE work_orders SET status = 'pending_restart' WHERE id = ?").run(made.body.id);
  await call('PUT', '/api/main-agent/delivery-flow', CELLS);
  const closed = await call('POST', '/api/orders/restart-done', { actor: 'audit-a' }, { agent: 'audit-a' });
  assert.equal(closed.status, 200);
  assert.ok(closed.body.closed.includes(made.body.id), `it closed: ${JSON.stringify(closed.body)}`);
  const detail = await call('GET', `/api/orders/${made.body.id}`);
  assert.equal(detail.body.status, 'closed');
  assert.equal(detail.body.delivery_flow.source, 'default', 'the one move that took the old order out copied the flow');
  assert.deepEqual(detail.body.delivery_flow.review, { who: 'audit-seat', workspace: 'audit-seat' });
});

async function fixtureWithArchivableAudit(t) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-archive-audit-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const h = await fixture(t, undefined, {
    workspaces: WORKSPACES.map(row => row.id === 'audit-seat' ? { ...row, workDir } : row),
    agents: RAW.agents.map(row => row.id === 'audit-a'
      ? { id: row.id, workspace: row.workspace, transport: 'local', runner: 'exec', exec: { command: process.execPath, args: ['-e', ''] } }
      : row),
  });
  t.mock.method(h.ctx.manager.runtime('audit-a'), 'send', async () => ({ text: '' }));
  return h;
}

for (const [status, action, wakeText] of [
  ['submitted', '验收', /等你验收/], ['accepted', '合并', /等你合并/],
]) {
  test(`${status} and its nudge report the archived delivery workspace without waking it`, async (t) => {
    const h = await fixtureWithArchivableAudit(t);
    const called = routing(t);
    const cells = status === 'submitted' ? { ...CELLS, merge: 'main' } : { ...CELLS, review: 'main' };
    ok(await h.call('PUT', '/api/main-agent/delivery-flow', cells));
    const id = await draftOrder(h, `archived ${action}`);
    const act = orderActions(h, id);
    const orderUrl = `/api/orders/${id}`;
    if (status === 'submitted') {
      ok(await h.call('POST', orderUrl + '/dispatch', { actor: 'main-a' }));
      ok(await h.call('POST', orderUrl + '/accept', { actor: 'other-a' }));
    } else {
      ok(await act.submit());
      assert.deepEqual(called(id, 'order:wake', /等你验收/), ['main-a']);
      ok(await act.accept('main-a'));
    }
    ok(await h.call('POST', '/api/workspaces/audit-seat/archive'));
    const { audit_revision } = await act.read();
    const extra = status === 'submitted' ? deliveryNote('', { tier: '重', repo: '无' }) : { audit_revision };
    ok(await act.transition(status, status === 'submitted' ? 'other-a' : 'main-a', extra));
    assert.equal((await act.read()).status, status);
    const report = `${id} 该叫 audit-seat ${action}，但它已不在：去改这张单的交付流程`;
    const reports = async () => ok(await h.call('GET', '/api/group/history?limit=100')).messages
      .filter(row => row.content === report).map(row => row.role);
    assert.deepEqual(await reports(), ['system']);
    assert.deepEqual(called(id, 'order:wake', wakeText), []);
    h.ctx.nudger.scanOnce(Date.now() + 3_600_000);
    assert.deepEqual(await reports(), ['system', 'system']);
    assert.deepEqual(called(id, 'order:nudge', /./), []);
  });
}

test('restart-done closes for the user or finisher after the merger is archived, not for the assignee', async (t) => {
  const h = await fixtureWithArchivableAudit(t);
  ok(await h.call('PUT', '/api/main-agent/delivery-flow', CELLS));
  const ids = [];
  for (const role of ['user', 'finisher']) {
    const id = await draftOrder(h, `restart reported by ${role}`);
    const act = orderActions(h, id);
    ok(await act.submit(undefined, 'fixture-dispatcher'));
    ok(await act.accept('audit-a'));
    const { audit_revision } = await act.read();
    ok(await act.transition('accepted', 'audit-a', { audit_revision }));
    ok(await act.transition('pending_restart', 'audit-a', { audit_revision }));
    assert.equal((await act.read()).status, 'pending_restart');
    ids.push(id);
  }
  ok(await h.call('POST', '/api/workspaces/audit-seat/archive'));
  const [byUser, byFinisher] = ids;
  const close = (id, actor) => h.call('POST', '/api/orders/restart-done', { actor, ids: [id] },
    actor ? { agent: actor, token: h.scoped(actor) } : undefined);
  const closeAndRead = async (id, actor) => {
    const result = ok(await close(id, actor));
    assert.deepEqual(result.closed, [id], JSON.stringify(result.skipped));
    const after = await orderActions(h, id).read();
    assert.equal(after.status, 'closed');
    assert.equal(after.timeline.at(-1).actor, actor || 'user');
    assert.equal(after.delivery_flow.merge.workspace, 'audit-seat');
  };
  await closeAndRead(byUser);
  const finisherOrder = orderActions(h, byFinisher);
  const denied = await finisherOrder.transition('closed', 'other-a');
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal((await close(byFinisher, 'other-a')).status, 403);
  assert.equal((await finisherOrder.read()).status, 'pending_restart');
  await closeAndRead(byFinisher, 'main-a');
});

test('a user can close an old pending restart without a default flow, but the assignee cannot', async (t) => {
  const { call, ctx } = await fixture(t);
  const made = ok(await call('POST', '/api/orders', { title: 'old one', assignee: 'audit-a', actor: 'human' }));
  ctx.store.db.prepare("UPDATE work_orders SET status = 'pending_restart' WHERE id = ?").run(made.id);
  const denied = await call('POST', '/api/orders/restart-done', { actor: 'audit-a', ids: [made.id] }, { agent: 'audit-a' });
  assert.equal(denied.status, 403);
  assert.equal(ok(await call('GET', `/api/orders/${made.id}`)).status, 'pending_restart');
  const closed = ok(await call('POST', '/api/orders/restart-done', { ids: [made.id] }));
  assert.deepEqual(closed.closed, [made.id]);
  const detail = ok(await call('GET', `/api/orders/${made.id}`));
  assert.equal(detail.status, 'closed');
  assert.equal(detail.delivery_flow, null);
});

test('wanting main with no main agent is refused by name, not copied as "main"', async (t) => {
  const { call, dir } = await fixture(t);
  fs.rmSync(path.join(dir, 'main-agent.json'));
  await call('PUT', '/api/main-agent/delivery-flow', CELLS);
  const created = await call('POST', '/api/orders', { title: 'no main', assignee: 'audit-a', repo: 'server', actor: 'human' });
  const dispatched = await call('POST', `/api/orders/${created.body.id}/dispatch`, { actor: 'human' });
  assert.equal(dispatched.status, 409);
  assert.deepEqual(dispatched.body, { error: 'main_agent_unset' });
});

test('the reviewer is frozen while auditing, and closed work refuses any change', async (t) => {
  const { call, ctx } = await fixture(t);
  await call('PUT', '/api/main-agent/delivery-flow', CELLS);
  const created = await call('POST', '/api/orders', { title: 'in review', assignee: 'audit-a', repo: 'server', actor: 'human' });
  await call('POST', `/api/orders/${created.body.id}/dispatch`, { actor: 'human' });
  place(ctx, created.body.id, 'auditing');

  const swap = await call('PUT', `/api/main-agent/orders/${created.body.id}/flow`, { review: 'user', merge: 'audit-seat', after_merge: 'main' });
  assert.equal(swap.status, 409);
  assert.equal(swap.body.code, 'review_frozen');
  const sameReviewer = await call('PUT', `/api/main-agent/orders/${created.body.id}/flow`, { review: 'audit-seat', merge: 'main', after_merge: 'none' });
  assert.equal(sameReviewer.status, 200, 'the merge cell is still editable');

  for (const status of ['pending_restart', 'closed']) {
    place(ctx, created.body.id, status);
    const refused = await call('PUT', `/api/main-agent/orders/${created.body.id}/flow`, { review: 'user', merge: 'audit-seat', after_merge: 'main' });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, new RegExp(status));
  }
});