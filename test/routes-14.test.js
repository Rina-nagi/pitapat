const { assert, boot, newOrder, normalizeAgent, open, place, test } = require('./routes-helpers.cjs');


test('the assignee does not select a separate review lane', async (t) => {
  const { call, ctx } = await boot(t);
  const id = await newOrder(call, { assignee: 'frontend', repo: 'app' });
  place(ctx, id, 'submitted');
  const r = await call('POST', `/api/orders/${id}/transition`, { to_status: 'auditing', actor: 'auditor' });
  assert.equal(r.status, 200);
});

test('a solo crew still cannot report acceptance without review', async (t) => {
  const solo = [normalizeAgent({ id: 'solo', transport: 'terminal', terminal: { adapter: 'none' } })];
  const { call, ctx } = await boot(t, solo, { deliveryFlow: { review: 'user', merge: 'solo', after_merge: 'none' } });
  const id = await newOrder(call, { assignee: 'solo' });
  place(ctx, id, 'submitted');
  const r = await call('POST', `/api/orders/${id}/transition`, { to_status: 'accepted', actor: 'human' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /submitted -> accepted not allowed/);
});

test('a copied review workspace that no longer exists cannot accept the review', async (t) => {
  const solo = [normalizeAgent({ id: 'solo', transport: 'terminal', terminal: { adapter: 'none' } })];
  const { call, ctx } = await boot(t, solo, { deliveryFlow: { review: 'gone', merge: 'solo', after_merge: 'none' } });
  const id = await newOrder(call, { assignee: 'solo' });
  place(ctx, id, 'submitted');
  const r = await call('POST', `/api/orders/${id}/transition`, { to_status: 'auditing', actor: 'solo' });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /gone.*已不在.*改这张单的交付流程/);
  assert.equal((await call('GET', `/api/orders/${id}`)).body.status, 'submitted');
});

test('an explicit cancellation can still close submitted or rejected work', async (t) => {
  const { call, ctx } = await boot(t);
  for (const status of ['submitted', 'rejected']) {
    const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
    place(ctx, id, status);
    assert.equal((await call('POST', `/api/orders/${id}/transition`, {
      to_status: 'closed', actor: 'human', comment: 'done',
    })).status, 400, status);
    assert.equal((await call('POST', `/api/orders/${id}/transition`, {
      to_status: 'closed', actor: 'human', comment: 'not shipping', cancelled: true,
    })).status, 200, status);
    assert.equal((await call('GET', `/api/orders/${id}`)).body.timeline.at(-1).cancelled, true);
  }
});

test('a working agent cannot wipe the restart queue', async (t) => {
  // Not about bad merges — the merge already happened. It is about the record of what is
  // still waiting to go live quietly disappearing.
  const { call, ctx } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
  place(ctx, id, 'pending_restart');

  const byAgent = await call('POST', '/api/orders/restart-done', { actor: 'backend' });
  assert.equal(byAgent.status, 403);
  assert.equal(byAgent.body.error, 'not-delivery-owner');
  assert.equal((await call('GET', `/api/orders/${id}`)).body.status, 'pending_restart');
  assert.equal((await call('POST', `/api/orders/${id}/transition`, { actor: 'backend', to_status: 'closed' })).status, 403);

  const byHuman = await call('POST', '/api/orders/restart-done', { actor: 'ops-person' });
  assert.equal(byHuman.status, 200);
  assert.deepEqual(byHuman.body.closed, [id]);
  assert.deepEqual(byHuman.body.unchecked, [id]);
  assert.deepEqual(byHuman.body.no_commit, [id]);
});

const workspaces = [
  { id: 'worker-seat', displayName: 'Worker' },
  { id: 'dispatch-seat', displayName: 'Dispatcher' },
  { id: 'other-seat', displayName: 'Other dispatcher' },
  { id: 'audit-seat', displayName: 'Auditor' },
  { id: 'unrelated-seat', displayName: 'Unrelated' },
];
const raw = [
  { id: 'worker-main', workspace: 'worker-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  { id: 'worker-side', workspace: 'worker-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'], side: { parent: 'worker-main' } },
  { id: 'dispatcher-main', workspace: 'dispatch-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  { id: 'other-main', workspace: 'other-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  { id: 'auditor-main', workspace: 'audit-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  { id: 'unrelated-main', workspace: 'unrelated-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
];
const crew = raw.map(agent => normalizeAgent(agent, workspaces));
const roster = { workspaces, agents: raw };

async function rig(st) {
  const { call, ctx } = await boot(st, crew, {
    deliveryFlow: { review: 'audit-seat', merge: 'audit-seat', after_merge: 'none' },
  }, roster);
  const pending = async (dispatchActor, assignee = 'worker-main') => {
    const id = await newOrder(call, { assignee, repo: 'server' });
    assert.equal((await call('POST', `/api/orders/${id}/dispatch`, { actor: dispatchActor })).status, 200);
    place(ctx, id, 'pending_restart');
    return id;
  };
  const statusOf = async id => (await call('GET', `/api/orders/${id}`)).body.status;
  const setStatus = (id, status) => place(ctx, id, status);
  return { call, pending, statusOf, setStatus };
}

test('restart-done permission table: a human closes all or only named work', async (st) => {
  const { call, pending, statusOf } = await rig(st);
  const first = await pending('dispatcher-main');
  const second = await pending('other-main');
  const all = await call('POST', '/api/orders/restart-done', { actor: 'ops-person' });
  assert.deepEqual(all.body.closed.sort(), [first, second].sort());

  const named = await pending('dispatcher-main');
  const unnamed = await pending('other-main');
  const selected = await call('POST', '/api/orders/restart-done', { actor: 'ops-person', ids: [named] });
  assert.deepEqual(selected.body.closed, [named]);
  assert.equal(await statusOf(unnamed), 'pending_restart');
  const empty = await call('POST', '/api/orders/restart-done', { actor: 'ops-person', ids: [] });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, {
    ok: true, closed: [], skipped: [], unchecked: [], no_commit: [],
  });
});

test('restart-done permission table: the copied merger closes all or only named work', async (st) => {
  const { call, pending, statusOf } = await rig(st);
  const first = await pending('dispatcher-main');
  const second = await pending('other-main');
  const all = await call('POST', '/api/orders/restart-done', { actor: 'auditor-main' });
  assert.deepEqual(all.body.closed.sort(), [first, second].sort());

  const named = await pending('dispatcher-main');
  const unnamed = await pending('other-main');
  const selected = await call('POST', '/api/orders/restart-done', { actor: 'auditor-main', ids: [named] });
  assert.deepEqual(selected.body.closed, [named]);
  assert.equal(await statusOf(unnamed), 'pending_restart');
  assert.equal((await call('POST', '/api/orders/restart-done', {
    actor: 'auditor-main', ids: [],
  })).status, 200);
});

test('restart-done permission table: named non-pending work is reported before pending-work permission checks', async (st) => {
  const { call, pending, statusOf, setStatus } = await rig(st);
  const closed = await pending('dispatcher-main');
  const accepted = await pending('other-main');
  setStatus(closed, 'closed');
  setStatus(accepted, 'accepted');

  for (const actor of ['ops-person', 'auditor-main', 'unrelated-main']) {
    const result = await call('POST', '/api/orders/restart-done', {
      actor, ids: [closed, 'MISSING-999', accepted],
    });
    assert.equal(result.status, 200, actor);
    assert.deepEqual(result.body.closed, []);
    assert.deepEqual(result.body.skipped, [
      { id: closed, reason: 'not-pending', status: 'closed' },
      { id: accepted, reason: 'not-pending', status: 'accepted' },
    ]);
  }

  const foreign = await pending('dispatcher-main');
  const mixed = await call('POST', '/api/orders/restart-done', {
    actor: 'unrelated-main', ids: [closed, foreign],
  });
  assert.equal(mixed.status, 403);
  assert.equal(mixed.body.error, 'not-delivery-owner');
  assert.equal(await statusOf(closed), 'closed');
  assert.equal(await statusOf(foreign), 'pending_restart');
});

test('restart-done permission table: a dispatcher skips another dispatcher’s work', async (st) => {
  const { call, pending, statusOf } = await rig(st);
  const own = await pending('dispatcher-main');
  const foreign = await pending('other-main');
  const all = await call('POST', '/api/orders/restart-done', { actor: 'dispatcher-main' });
  assert.deepEqual(all.body.closed, [own]);
  assert.deepEqual(all.body.skipped, [{ id: foreign, reason: 'not-delivery-owner' }]);
  assert.equal(await statusOf(foreign), 'pending_restart');

  const namedOwn = await pending('dispatcher-main');
  const namedForeign = await pending('other-main');
  const selected = await call('POST', '/api/orders/restart-done', {
    actor: 'dispatcher-main', ids: [namedOwn, namedForeign],
  });
  assert.deepEqual(selected.body.closed, [namedOwn]);
  assert.deepEqual(selected.body.skipped, [{ id: namedForeign, reason: 'not-delivery-owner' }]);
  assert.equal(await statusOf(namedForeign), 'pending_restart');
});

test('restart-done permission table: selecting ineligible work cannot close it or anything else', async (st) => {
  const { call, pending, statusOf } = await rig(st);
  const foreign = await pending('dispatcher-main');
  for (const ids of [undefined, [foreign]]) {
    const result = await call('POST', '/api/orders/restart-done', { actor: 'unrelated-main', ids });
    assert.equal(result.status, 403);
    assert.equal(result.body.error, 'not-delivery-owner');
  }
  assert.equal(await statusOf(foreign), 'pending_restart');

  const ownOutsideSelection = await pending('unrelated-main');
  const anotherForeign = await pending('other-main');
  const selected = await call('POST', '/api/orders/restart-done', { actor: 'unrelated-main', ids: [anotherForeign] });
  assert.equal(selected.status, 403);
  assert.equal(selected.body.error, 'not-delivery-owner');
  assert.equal(await statusOf(ownOutsideSelection), 'pending_restart');
  assert.equal(await statusOf(anotherForeign), 'pending_restart');

  const own = await call('POST', '/api/orders/restart-done', {
    actor: 'unrelated-main', ids: [ownOutsideSelection],
  });
  assert.equal(own.status, 200);
  assert.deepEqual(own.body.closed, [ownOutsideSelection]);
});

test('restart-done permission table: the dispatcher remains eligible if its own side did the work', async (st) => {
  const { call, pending } = await rig(st);
  const first = await pending('worker-main', 'worker-side');
  const second = await pending('worker-main', 'worker-side');
  const byMain = await call('POST', '/api/orders/restart-done', { actor: 'worker-main', ids: [first] });
  assert.deepEqual(byMain.body.closed, [first]);
  const bySide = await call('POST', '/api/orders/restart-done', { actor: 'worker-side', ids: [second] });
  assert.deepEqual(bySide.body.closed, [second]);
});