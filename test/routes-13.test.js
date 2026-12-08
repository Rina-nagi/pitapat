const { assert, boot, bus, newOrder, normalizeAgent, open, place, test } = require('./routes-helpers.cjs');


// ---------- history paging, at the route ----------

test('group and agent history page backwards with opaque before cursors, reject bad ones', async (t) => {
  const { call, ctx } = await boot(t);

  // Seed both channels past one page so an older cursor exists.
  for (let i = 0; i < 120; i++) {
    ctx.store.msg.insert.run('group', 'user', `g-${i}`, new Date(Date.UTC(2026, 9, 27, 7, i)).toISOString(), '{}');
    ctx.store.msg.insert.run('dm-backend', 'user', `d-${i}`, new Date(Date.UTC(2026, 9, 27, 8, i)).toISOString(), '{}');
  }

  // Latest page returns rows from old to new, each carrying its row id, plus a cursor.
  const latest = await call('GET', '/api/group/history?limit=100');
  assert.equal(latest.status, 200);
  assert.equal(latest.body.messages.length, 100);
  assert.equal(typeof latest.body.messages[0].id, 'number');
  assert.equal(typeof latest.body.older, 'string');

  // Page backwards stitches onto the read that precedes it: row ids have gaps
  // across channels, so the boundary check is (ts, id) order, not id - 1.
  const earlier = await call('GET', `/api/group/history?limit=100&before=${encodeURIComponent(latest.body.older)}`);
  assert.equal(earlier.status, 200);
  const boundary = earlier.body.messages.at(-1);
  assert.equal(boundary.channel, undefined); // rows carry no channel field; it is only in the cursor
  const olderLast = { ts: boundary.ts, id: boundary.id };
  const newerFirst = latest.body.messages[0];
  assert.ok(
    olderLast.ts < newerFirst.ts || (olderLast.ts === newerFirst.ts && olderLast.id < newerFirst.id),
    `earlier page ends before latest page starts: ${JSON.stringify(olderLast)} vs ${JSON.stringify({ ts: newerFirst.ts, id: newerFirst.id })}`,
  );

  // A valid cursor for the dm channel is invalid for group — foreign cursors reject.
  const dmLatest = await call('GET', '/api/agent/backend/history?limit=100');
  assert.equal(dmLatest.status, 200);
  assert.equal(typeof dmLatest.body.older, 'string');
  const foreign = await call('GET', `/api/group/history?limit=100&before=${encodeURIComponent(dmLatest.body.older)}`);
  assert.equal(foreign.status, 400);
  assert.equal(foreign.body.error, 'invalid_before');

  // Mangled cursors — characters outside the base64url alphabet must not be
  // silently dropped by the decoder: prefix, infix, suffix, and padding all 400.
  const good = latest.body.older;
  for (const bad of ['!' + good, `${good.slice(0, 10)}!${good.slice(10)}`, good + '!', good + '=', good + 'A']) {
    const r = await call('GET', `/api/group/history?before=${encodeURIComponent(bad)}`);
    assert.equal(r.status, 400, JSON.stringify(bad.slice(0, 24)));
    assert.equal(r.body.error, 'invalid_before');
    assert.equal(r.body.messages, undefined);
  }
  // Same contract on the dm endpoint, including an empty cursor.
  for (const bad of ['!' + dmLatest.body.older, dmLatest.body.older + '!', '']) {
    const r = await call('GET', `/api/agent/backend/history?before=${encodeURIComponent(bad)}`);
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'invalid_before');
    assert.equal(r.body.messages, undefined);
  }

  // Non-canonical twin: a len≡2/3-mod-4 cursor's final char holds padding
  // bits the decoder ignores, so flipping one produces a string that decodes
  // to the identical payload — only the re-encode check keeps it out.
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const dmGood = dmLatest.body.older;
  const twin = dmGood.slice(0, -1) + abc[abc.indexOf(dmGood.at(-1)) ^ 1];
  const twinRes = await call('GET', `/api/agent/backend/history?before=${encodeURIComponent(twin)}`);
  assert.equal(twinRes.status, 400);
  assert.equal(twinRes.body.error, 'invalid_before');
});

function seedMeeting(ctx, id, status = 'open', created_at = '2026-10-27T09:00:00.000Z') {
  ctx.store.meeting.create.run({
    id, topic: id, initiator: 'human', members: '[]', status, created_at,
    next_member: 0, round_seen: '[]', round_skips: '[]', cursors: '{}',
  });
}

test('meeting history pages 450 same-time rows without gaps and carries the authoritative room', async t => {
  const { call, ctx } = await boot(t);
  seedMeeting(ctx, 'room-9'); seedMeeting(ctx, 'room-other');
  const ids = [];
  for (let i = 0; i < 450; i++) {
    ids.push(Number(ctx.store.msg.insert.run('meeting-room-9', 'user', `m-${i}`, '2026-10-27T09:00:00.000Z', '{}').lastInsertRowid));
  }
  const first = await call('GET', '/api/meetings/room-9/history?limit=200');
  const second = await call('GET', `/api/meetings/room-9/history?limit=200&before=${encodeURIComponent(first.body.older)}`);
  const third = await call('GET', `/api/meetings/room-9/history?limit=200&before=${encodeURIComponent(second.body.older)}`);
  assert.deepEqual([first, second, third].map(page => page.status), [200, 200, 200]);
  assert.deepEqual([first, second, third].map(page => page.body.messages.length), [200, 200, 50]);
  assert.equal(third.body.older, null);
  assert.deepEqual([...third.body.messages, ...second.body.messages, ...first.body.messages].map(row => row.id), ids);
  const listed = (await call('GET', '/api/meetings')).body.meetings.find(room => room.id === 'room-9');
  for (const page of [first, second, third]) assert.deepEqual(page.body.meeting, listed);
  const ownCursor = first.body.messages[0].before;
  assert.equal(typeof ownCursor, 'string');
  const foreign = await call('GET', `/api/meetings/room-other/history?before=${encodeURIComponent(ownCursor)}`);
  assert.equal(foreign.status, 400); assert.deepEqual(foreign.body, { error: 'invalid_before' });
  ctx.store.msg.insert.run('group', 'user', 'group cursor', '2026-10-28T09:00:00.000Z', '{}');
  const group = await call('GET', '/api/group/history?limit=1');
  assert.equal(typeof group.body.messages[0].before, 'string');
  for (const bad of ['', 'garbage', ownCursor + '!', group.body.messages[0].before]) {
    const invalid = await call('GET', `/api/meetings/room-9/history?before=${encodeURIComponent(bad)}`);
    assert.equal(invalid.status, 400); assert.deepEqual(invalid.body, { error: 'invalid_before' });
  }
  assert.equal((await call('GET', '/api/meetings/missing/history?before=garbage')).status, 404);
});

test('meeting list returns all current rooms and ended pages of 50, 50 and 20 with value cursors', async t => {
  const { call, ctx } = await boot(t);
  seedMeeting(ctx, 'current-2', 'paused', '2026-10-29T00:00:00.000Z');
  seedMeeting(ctx, 'current-1', 'open', '2026-10-28T00:00:00.000Z');
  seedMeeting(ctx, 'current-3', 'paused', '2026-10-30T00:00:00.000Z');
  const expected = Array.from({ length: 120 }, (_, i) => `ended-${String(i).padStart(3, '0')}`).reverse();
  for (const id of expected) seedMeeting(ctx, id, 'ended');
  const first = await call('GET', '/api/meetings');
  const second = await call('GET', `/api/meetings?cursor=${encodeURIComponent(first.body.nextCursor)}`);
  const third = await call('GET', `/api/meetings?cursor=${encodeURIComponent(second.body.nextCursor)}`);
  assert.deepEqual([first, second, third].map(page => page.status), [200, 200, 200]);
  assert.deepEqual(first.body.meetings.slice(0, 3).map(room => room.id), ['current-1', 'current-2', 'current-3']);
  assert.deepEqual([first, second, third].map(page => page.body.meetings.length), [53, 50, 20]);
  assert.deepEqual([first, second, third].map(page => page.body.endedTotal), [120, 120, 120]);
  assert.equal(third.body.nextCursor, null);
  assert.deepEqual([...first.body.meetings.slice(3), ...second.body.meetings, ...third.body.meetings].map(room => room.id), expected);
  const boundaryId = first.body.meetings.at(-1).id;
  ctx.store.db.prepare('DELETE FROM meetings WHERE id = ?').run(boundaryId);
  const withoutBoundary = await call('GET', `/api/meetings?cursor=${encodeURIComponent(first.body.nextCursor)}`);
  assert.deepEqual(withoutBoundary.body.meetings, second.body.meetings);
  const resumed = await call('POST', `/api/meetings/${expected[0]}/chat`, { message: 'resume' });
  assert.equal(resumed.status, 200);
  const refreshed = await call('GET', '/api/meetings');
  assert.ok(refreshed.body.meetings.slice(0, 4).some(room => room.id === expected[0] && room.status !== 'ended'));
  assert.equal(refreshed.body.endedTotal, 118);
});

test('meeting lists reject malformed and foreign cursors with invalid_cursor', async t => {
  const { call } = await boot(t);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  for (const cursor of ['', 'garbage!', encode({}), encode({ kind: 'sessions', v: 1, createdAt: '2026-01-01', id: 'one' }),
    encode({ kind: 'meetings-ended', v: 1, createdAt: 'not a date', id: 'one' }),
    encode({ kind: 'meetings-ended', v: 1, createdAt: '2026-01-01', id: 1 }),
    encode({ kind: 'meetings-ended', v: 1, createdAt: '2026-01-01', id: 'one', extra: true })]) {
    const result = await call('GET', `/api/meetings?cursor=${encodeURIComponent(cursor)}`);
    assert.equal(result.status, 400); assert.equal(result.body.code, 'invalid_cursor');
  }
});

// ---------- ownership, at the route ----------

test('creating an order across a repo boundary is refused by the route', async (t) => {
  const { call } = await boot(t);
  const r = await call('POST', '/api/orders', { title: 'wrong tree', assignee: 'frontend', repo: 'server', actor: 'human' });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /does not own repo "server"/);
  assert.deepEqual(r.body.owners.sort(), ['auditor', 'backend']);
});

test('reassigning across a repo boundary is refused by the route', async (t) => {
  const { call } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
  const r = await call('POST', `/api/orders/${id}/assign`, { assignee: 'frontend', actor: 'human' });
  assert.equal(r.status, 409);
});

test('a no-main workspace name needs a thread while an explicit side window keeps working', async (t) => {
  const workspaces = [{ id: 'seat', displayName: '梅位', workDir: '/tmp' }];
  const raw = [{
    id: 'side-only', workspace: 'seat', displayName: '梅位 · 主线',
    transport: 'local', runner: 'exec', exec: { command: '/bin/true' },
    workDir: '/tmp', repos: ['server'], side: { parentThread: '主线', branch: '梅位 · 主线' },
  }];
  const { call, ctx } = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {
    projects: [{ id: 'proj', name: 'Project', prefix: 'PRJ' }], workspaces,
  }, { workspaces, agents: raw });

  const unthreadedCreate = await call('POST', '/api/orders', {
    title: '无线', assignee: '梅位', repo: 'server', project_id: 'proj', actor: 'human',
  });
  assert.equal(unthreadedCreate.status, 400);
  assert.match(unthreadedCreate.body.error, /没有主窗.*挂一条线/);
  const sideCreate = await call('POST', '/api/orders', {
    title: '旧副窗无线', assignee: 'side-only', repo: 'server', project_id: 'proj', actor: 'human',
  });
  assert.equal(sideCreate.status, 200, JSON.stringify(sideCreate.body));
  assert.equal(sideCreate.body.assignee, 'side-only');
  assert.equal((await call('GET', '/api/orders?open=1')).body
    .some(order => order.title === '无线'), false);

  assert.equal((await call('POST', '/api/threads', {
    name: '主线', owner: 'seat', goal: 'ship', next: 'work', project: 'proj', kind: 'main',
  })).status, 200);
  assert.equal((await call('POST', '/api/threads/主线/promote', {
    who: 'seat', design_doc: 'docs/main.md', plan_items: ['实现'],
  })).status, 200);

  const id = await newOrder(call, {
    title: '有线', assignee: '梅位', repo: 'server', project_id: 'proj', thread: '主线',
  });
  assert.equal((await call('GET', `/api/orders/${id}`)).body.assignee, 'seat');
  const listed = await call('GET', '/api/orders?open=1&assignee=side-only');
  assert.equal(listed.body.some(order => order.id === id), true,
    'a side window lists orders stored under its workspace id');

  const events = [];
  const onDispatch = event => {
    if (event.caller === 'order:wake' && event.orderRef?.id === id) events.push(event);
  };
  bus.on('group:dispatch_mentions', onDispatch);
  try {
    const dispatched = await call('POST', `/api/orders/${id}/dispatch`, { actor: 'human' });
    assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body));
    assert.equal(dispatched.body.order.status, 'assigned');
    assert.deepEqual(events.at(-1).to, ['seat']);
  } finally {
    bus.off('group:dispatch_mentions', onDispatch);
  }

  const blank = await call('POST', '/api/orders', {
    title: '待改派', repo: 'server', project_id: 'proj', actor: 'human',
  });
  assert.equal(blank.status, 200);
  const assign = await call('POST', `/api/orders/${blank.body.id}/assign`, {
    assignee: 'seat', actor: 'human',
  });
  assert.equal(assign.status, 400);
  assert.match(assign.body.error, /没有主窗.*挂一条线/);
  const sideAssign = await call('POST', `/api/orders/${blank.body.id}/assign`, {
    assignee: 'side-only', actor: 'human',
  });
  assert.equal(sideAssign.status, 200, JSON.stringify(sideAssign.body));
  assert.equal(sideAssign.body.assignee, 'side-only');

  ctx.store.order.create.run({
    id: 'PRJ-099', project_id: 'proj', title: '旧无线单', description: '', status: 'draft',
    assignee: 'side-only', repo: 'server', created_by: 'legacy', timeline: '[]',
  });
  const legacyDispatch = await call('POST', '/api/orders/PRJ-099/dispatch', { actor: 'human' });
  assert.equal(legacyDispatch.status, 200, JSON.stringify(legacyDispatch.body));
  assert.equal(legacyDispatch.body.order.status, 'assigned');

  ctx.store.order.create.run({
    id: 'PRJ-100', project_id: 'proj', title: '旧工作区无线单', description: '', status: 'draft',
    assignee: 'seat', repo: 'server', created_by: 'legacy', timeline: '[]',
  });
  const workspaceDispatch = await call('POST', '/api/orders/PRJ-100/dispatch', { actor: 'human' });
  assert.equal(workspaceDispatch.status, 400);
  assert.equal((await call('GET', '/api/orders/PRJ-100')).body.status, 'draft');
});

test('workspace assignment stores the workspace id with zero windows and the main id with one main', async (t) => {
  const emptyWorkspaces = [{ id: 'empty-seat', displayName: '空位', workDir: '/tmp/empty-seat' }];
  const empty = await boot(t, [], {
    projects: [{ id: 'proj', name: 'Project', prefix: 'EMP' }], workspaces: emptyWorkspaces,
  }, { workspaces: emptyWorkspaces, agents: [] });
  assert.equal((await empty.call('POST', '/api/threads', {
    name: '空位主线', owner: 'empty-seat', goal: 'ship', next: 'work', project: 'proj', kind: 'main',
  })).status, 200);
  assert.equal((await empty.call('POST', '/api/threads/空位主线/promote', {
    who: 'empty-seat', design_doc: 'docs/empty.md', plan_items: ['实现'],
  })).status, 200);
  const emptyOrder = await empty.call('POST', '/api/orders', {
    title: '零窗口', assignee: '空位', project_id: 'proj', thread: '空位主线', actor: 'human',
  });
  assert.equal(emptyOrder.status, 200, JSON.stringify(emptyOrder.body));
  assert.equal(emptyOrder.body.assignee, 'empty-seat');
  const emptyIdOrder = await empty.call('POST', '/api/orders', {
    title: '零窗口 id', assignee: 'empty-seat', project_id: 'proj', thread: '空位主线', actor: 'human',
  });
  assert.equal(emptyIdOrder.status, 200, JSON.stringify(emptyIdOrder.body));
  assert.equal(emptyIdOrder.body.assignee, 'empty-seat');

  const mainWorkspaces = [{ id: 'main-seat', displayName: '主位', workDir: '/tmp/main-seat' }];
  const raw = [{
    id: 'main-window', workspace: 'main-seat', displayName: '主窗', transport: 'terminal',
    terminal: { adapter: 'none' }, repos: ['server'],
  }];
  const main = await boot(t, raw.map(agent => normalizeAgent(agent, mainWorkspaces)), {
    projects: [{ id: 'proj', name: 'Project', prefix: 'MAN' }], workspaces: mainWorkspaces,
  }, { workspaces: mainWorkspaces, agents: raw });
  const mainOrder = await main.call('POST', '/api/orders', {
    title: '有主窗', assignee: '主位', repo: 'server', project_id: 'proj', actor: 'human',
  });
  assert.equal(mainOrder.status, 200, JSON.stringify(mainOrder.body));
  assert.equal(mainOrder.body.assignee, 'main-window');
});

test('a workspace name with two main windows is unknown while explicit window ids still work', async (t) => {
  const workspaces = [{ id: 'seat', displayName: '双主位', workDir: '/tmp/seat' }];
  const raw = ['main-a', 'main-b'].map(id => ({
    id, workspace: 'seat', displayName: id, transport: 'terminal',
    terminal: { adapter: 'none' }, repos: ['server'],
  }));
  const { call } = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {
    projects: [{ id: 'proj', name: 'Project', prefix: 'TWO' }], workspaces,
  }, { workspaces, agents: raw });

  const workspaceOrder = await call('POST', '/api/orders', {
    title: '工作区名', assignee: '双主位', repo: 'server', project_id: 'proj', actor: 'human',
  });
  assert.equal(workspaceOrder.status, 409);
  assert.match(workspaceOrder.body.error, /unknown agent/);
  assert.deepEqual(workspaceOrder.body.owners.sort(), ['main-a', 'main-b']);

  const explicit = await call('POST', '/api/orders', {
    title: '明确窗口', assignee: 'main-b', repo: 'server', project_id: 'proj', actor: 'human',
  });
  assert.equal(explicit.status, 200, JSON.stringify(explicit.body));
  assert.equal(explicit.body.assignee, 'main-b');
});

test('ambiguous workspace names stay unknown and workspace repo ownership is still enforced', async (t) => {
  const workspaces = [
    { id: 'first-seat', displayName: '撞名位', workDir: '/tmp/first-seat' },
    { id: 'second-seat', displayName: '撞名位', workDir: '/tmp/second-seat' },
  ];
  const raw = [{
    id: 'first-side', workspace: 'first-seat', displayName: '一号副窗', transport: 'terminal',
    terminal: { adapter: 'none' }, repos: ['server'], side: { parentThread: '线', branch: '支线' },
  }];
  const { call } = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {
    projects: [{ id: 'proj', name: 'Project', prefix: 'AMB' }], workspaces,
  }, { workspaces, agents: raw });

  const ambiguous = await call('POST', '/api/orders', {
    title: '撞名', assignee: '撞名位', project_id: 'proj', actor: 'human',
  });
  assert.equal(ambiguous.status, 409);
  assert.match(ambiguous.body.error, /unknown agent/);
  assert.deepEqual(ambiguous.body.owners.sort(), ['first-seat', 'second-seat']);

  assert.equal((await call('POST', '/api/threads', {
    name: '线', owner: 'first-seat', goal: 'ship', next: 'work', project: 'proj', kind: 'main',
  })).status, 200);
  assert.equal((await call('POST', '/api/threads/线/promote', {
    who: 'first-seat', design_doc: 'docs/line.md', plan_items: ['实现'],
  })).status, 200);
  const wrongRepo = await call('POST', '/api/orders', {
    title: '错仓', assignee: 'first-seat', repo: 'app', project_id: 'proj', thread: '线', actor: 'human',
  });
  assert.equal(wrongRepo.status, 409);
  assert.match(wrongRepo.body.error, /does not own repo "app"/);
});

test('finished work cannot be reassigned', async (t) => {
  const { call, ctx } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
  place(ctx, id, 'closed');
  const r = await call('POST', `/api/orders/${id}/assign`, { assignee: 'auditor', actor: 'human' });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /reassigning finished work/);
});

test('dispatch records assigned, and accept records who took the work', async (t) => {
  const { call } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });

  const dispatched = await call('POST', `/api/orders/${id}/dispatch`, { actor: 'human' });
  assert.equal(dispatched.status, 200);
  assert.equal(dispatched.body.order.status, 'assigned');
  const storedDispatch = (await call('GET', '/api/group/history')).body.messages
    .find(row => row.role === 'user' && row.content.includes(id));
  assert.equal(JSON.parse(storedDispatch.metadata).order_id, id);

  const wrong = await call('POST', `/api/orders/${id}/accept`, { actor: 'frontend' });
  assert.equal(wrong.status, 400);
  assert.equal((await call('GET', `/api/orders/${id}`)).body.status, 'assigned');

  const accepted = await call('POST', `/api/orders/${id}/accept`, { actor: 'backend' });
  assert.equal(accepted.status, 200);
  assert.deepEqual({ from: accepted.body.from, to: accepted.body.to }, { from: 'assigned', to: 'in_progress' });
  const timeline = (await call('GET', `/api/orders/${id}`)).body.timeline;
  assert.deepEqual(timeline.map((entry) => entry.status), ['draft', 'assigned', 'in_progress']);
});

test('thread-held order routes block main windows on claims, delivery, review, and unfreeze', async (t) => {
  const workspaces = [
    { id: 'backend', displayName: 'backend', workDir: '/tmp/backend' },
    { id: 'auditor', displayName: 'auditor', workDir: '/tmp/auditor' },
  ];
  const raw = [
    { id: 'backend', workspace: 'backend', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'auditor', workspace: 'auditor', transport: 'terminal', terminal: { adapter: 'none' },
      repos: ['server'] },
    { id: 'backend-side', workspace: 'backend', displayName: 'backend · 主线', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'],
      side: { parent: 'backend', parentThread: '主线', branch: '实现' } },
  ];
  const { call, ctx } = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {
    projects: [{ id: 'proj', name: 'Project', prefix: 'PRJ' }], workspaces,
  }, { workspaces, agents: raw });
  assert.equal((await call('POST', '/api/threads', {
    name: '主线', owner: 'backend', goal: 'ship', next: 'work', project: 'proj', kind: 'main',
  })).status, 200);
  assert.equal((await call('POST', '/api/threads/主线/promote', {
    who: 'backend', design_doc: 'docs/main-design.md', plan_items: ['实现'],
  })).status, 200);
  const delegated = (agent) => {
    const processToken = ctx.scopedTokens.create(agent);
    return ctx.scopedTokens.delegateToParent(processToken)
      || ctx.scopedTokens.delegate(processToken);
  };
  const mainBackend = delegated('backend');
  const mainAuditor = delegated('auditor');
  const exact = {
    error: 'order_held_by_side',
    detail: '这张单挂在「主线」线上，归那条线上的副窗；主窗不接不交不改。',
  };
  const blocked = [
    ['assigned', 'POST', 'accept', { actor: 'backend' }, mainBackend],
    ['draft', 'POST', 'transition', {
      to_status: 'in_progress', actor: 'backend',
    }, mainBackend],
    ['assigned', 'POST', 'transition', {
      to_status: 'in_progress', actor: 'backend',
    }, mainBackend],
    ['rejected', 'POST', 'transition', {
      to_status: 'in_progress', actor: 'backend',
    }, mainBackend],
    ['in_progress', 'POST', 'transition', {
      to_status: 'submitted', actor: 'backend', commit_hash: 'delivery',
    }, mainBackend],
    ['in_progress', 'POST', 'delivery', {
      actor: 'backend', commit_hash: 'delivery', note: 'main window cannot replace the candidate',
    }, mainBackend],
    ['submitted', 'POST', 'transition', {
      to_status: 'auditing', actor: 'auditor',
    }, mainAuditor],
    ['submitted', 'POST', 'transition', {
      to_status: 'rejected', actor: 'auditor', comment: 'changes', audit_revision: 0,
    }, mainAuditor],
    ['auditing', 'POST', 'transition', {
      to_status: 'accepted', actor: 'auditor', audit_revision: 1,
    }, mainAuditor],
    ['accepted', 'POST', 'transition', {
      to_status: 'pending_restart', actor: 'auditor', audit_revision: 1,
    }, mainAuditor],
    ['auditing', 'POST', 'transition', {
      to_status: 'rejected', actor: 'auditor', comment: 'changes', audit_revision: 1,
    }, mainAuditor],
    ['auditing', 'POST', 'unfreeze', {
      actor: 'backend', reason: 'change delivery',
    }, mainBackend],
  ];
  for (const [status, method, suffix, body, token] of blocked) {
    const id = await newOrder(call, {
      assignee: 'backend', repo: 'server', project_id: 'proj', thread: '主线',
    });
    place(ctx, id, status);
    const denied = await call(method, `/api/orders/${id}/${suffix}`, body, { token });
    assert.equal(denied.status, 409, `${status} ${suffix}`);
    assert.deepEqual(denied.body, exact, `${status} ${suffix}`);
    assert.equal((await call('GET', `/api/orders/${id}`)).body.status, status);
  }

  const voidedId = await newOrder(call, {
    assignee: 'backend', repo: 'server', project_id: 'proj', thread: '主线',
  });
  place(ctx, voidedId, 'auditing');
  const voided = await call('POST', `/api/orders/${voidedId}/transition`, {
    to_status: 'closed', actor: 'auditor', comment: 'contract removed', cancelled: true,
  }, { token: mainAuditor });
  assert.equal(voided.status, 200);
  const voidedOrder = (await call('GET', `/api/orders/${voidedId}`)).body;
  assert.equal(voidedOrder.status, 'closed');
  assert.equal(voidedOrder.timeline.at(-1).cancelled, true);

  const deliveryState = ({ status, commit_hash, git_branch, files_changed }) => ({
    status, commit_hash, git_branch, files_changed,
  });
  const deliveryId = await newOrder(call, {
    assignee: 'backend', repo: 'server', project_id: 'proj', thread: '主线',
  });
  place(ctx, deliveryId, 'in_progress');
  ctx.store.order.setBranch.run('side-delivery', deliveryId);
  const beforeDelivery = (await call('GET', `/api/orders/${deliveryId}`)).body;
  const deliveryDenied = await call('POST', `/api/orders/${deliveryId}/transition`, {
    to_status: 'paused', actor: 'backend', git_branch: 'main-overwrite',
  }, { token: mainBackend });
  assert.equal(deliveryDenied.status, 409);
  assert.deepEqual(deliveryDenied.body, exact);
  const afterDelivery = (await call('GET', `/api/orders/${deliveryId}`)).body;
  assert.deepEqual(deliveryState(afterDelivery), deliveryState(beforeDelivery));
  assert.equal((await call('POST', `/api/orders/${deliveryId}/transition`, {
    to_status: 'paused', actor: 'backend',
  }, { token: mainBackend })).status, 200);

  const voidDeliveryId = await newOrder(call, {
    assignee: 'backend', repo: 'server', project_id: 'proj', thread: '主线',
  });
  place(ctx, voidDeliveryId, 'auditing');
  ctx.store.order.setBranch.run('side-delivery', voidDeliveryId);
  const beforeVoidDelivery = (await call('GET', `/api/orders/${voidDeliveryId}`)).body;
  const voidDeliveryDenied = await call('POST', `/api/orders/${voidDeliveryId}/transition`, {
    to_status: 'closed', actor: 'auditor', comment: 'contract removed', cancelled: true,
    git_branch: 'main-overwrite',
  }, { token: mainAuditor });
  assert.equal(voidDeliveryDenied.status, 409);
  assert.deepEqual(voidDeliveryDenied.body, exact);
  const afterVoidDelivery = (await call('GET', `/api/orders/${voidDeliveryId}`)).body;
  assert.deepEqual(deliveryState(afterVoidDelivery), deliveryState(beforeVoidDelivery));

  const sideToken = delegated('backend-side');
  const withdrawn = await newOrder(call, {
    assignee: 'backend', repo: 'server', project_id: 'proj',
    thread: '主线', title: 'side may unfreeze',
  });
  place(ctx, withdrawn, 'auditing');
  assert.equal((await call('POST', `/api/orders/${withdrawn}/unfreeze`, {
    actor: 'backend', reason: 'side owns this line',
  }, { token: sideToken })).status, 200);

  const created = await call('POST', '/api/orders', {
    title: 'creation stays open', assignee: 'backend', repo: 'server', project_id: 'proj',
    thread: '主线', actor: 'backend',
  }, { token: mainBackend });
  assert.equal(created.status, 200);
  assert.equal((await call('POST', `/api/orders/${created.body.id}/dispatch`, {
    actor: 'backend',
  }, { token: mainBackend })).status, 200);
  assert.equal((await call('POST', `/api/orders/${created.body.id}/logs`, {
    agent_name: 'backend', action: 'comment', detail: 'still readable and commentable',
  }, { token: mainBackend })).status, 200);
  assert.equal((await call('GET', `/api/orders/${created.body.id}`, undefined,
    { token: mainBackend })).status, 200);
});

test('the merge gate accepts submitted work; the assignee cannot accept it for review', async (t) => {
  const { call, ctx } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
  place(ctx, id, 'submitted');

  assert.equal((await call('POST', `/api/orders/${id}/accept`, { actor: 'backend' })).status, 400);
  const accepted = await call('POST', `/api/orders/${id}/accept`, { actor: 'auditor' });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.order.status, 'auditing');
});

test('assignee claims accept any identity of the same mouse and reject another workspace', async (t) => {
  const workspaces = [
    { id: 'seat', displayName: 'Mouse', workDir: '/tmp/seat' },
    { id: 'other-seat', displayName: 'Other', workDir: '/tmp/other-seat' },
  ];
  const raw = [
    { id: 'main', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'old', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'],
      side: { parentThread: 'Topic', branch: 'Old', collected: false } },
    { id: 'recent', workspace: 'seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'],
      side: { parentThread: 'Topic', branch: 'Recent', collected: false } },
    { id: 'other', workspace: 'other-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  ];
  const { call, ctx } = await boot(t, raw.map(row => normalizeAgent(row, workspaces)), {}, { workspaces, agents: raw });
  const acceptedId = await newOrder(call, { assignee: 'recent', repo: 'server' });
  place(ctx, acceptedId, 'assigned');
  assert.equal((await call('POST', `/api/orders/${acceptedId}/accept`, { actor: 'seat' })).status, 200);

  const deniedId = await newOrder(call, { assignee: 'recent', repo: 'server' });
  place(ctx, deniedId, 'assigned');
  assert.equal((await call('POST', `/api/orders/${deniedId}/accept`, { actor: 'other-seat' })).status, 400);
  assert.equal((await call('GET', `/api/orders/${deniedId}`)).body.status, 'assigned');
});

test('the copied reviewer authorizes its workspace’s windows for unthreaded work', async (t) => {
  const workspaces = [
    { id: 'worker-seat', displayName: 'Worker', workDir: '/tmp/worker-seat' },
    { id: 'gate-seat', displayName: 'Gate', workDir: '/tmp/gate-seat' },
  ];
  const raw = [
    { id: 'worker', workspace: 'worker-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'gate-main', workspace: 'gate-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'gate-side', workspace: 'gate-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'],
      side: { parentThread: 'Review', branch: 'Review side', collected: false } },
  ];
  const { call, ctx } = await boot(t, raw.map(row => normalizeAgent(row, workspaces)), {
    deliveryFlow: { review: 'gate-seat', merge: 'gate-seat', after_merge: 'none' },
  }, { workspaces, agents: raw });
  for (const actor of ['gate-side', 'gate-main']) {
    const id = await newOrder(call, { assignee: 'worker', repo: 'server' });
    place(ctx, id, 'submitted');
    assert.equal((await call('POST', `/api/orders/${id}/accept`, { actor })).status, 200);
  }
});

test('a user-reviews order does not let a scoped window accept review', async (t) => {
  const { call, ctx } = await boot(t, undefined, { deliveryFlow: { review: 'user', merge: 'auditor', after_merge: 'none' } });
  const id = await newOrder(call, { assignee: 'frontend', repo: 'app' });
  place(ctx, id, 'submitted');
  const r = await call('POST', `/api/orders/${id}/accept`, { actor: 'auditor' }, { token: ctx.scopedTokens.create('auditor') });
  assert.equal(r.status, 403);
  assert.match(r.body.error, /only the reviewer \(user\)/);
  assert.equal((await call('GET', `/api/orders/${id}`)).body.status, 'submitted');
});

test('dispatch refuses states where accept cannot be the next action', async (t) => {
  const { call, ctx } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
  place(ctx, id, 'in_progress');
  const r = await call('POST', `/api/orders/${id}/dispatch`, { actor: 'human' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /in_progress/);
  assert.equal((await call('GET', `/api/orders/${id}`)).body.status, 'in_progress');
});

test('the generic transition route cannot bypass the claim owner', async (t) => {
  const { call, ctx } = await boot(t);
  for (const status of ['draft', 'assigned', 'rejected']) {
    const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
    place(ctx, id, status);
    const denied = await call('POST', `/api/orders/${id}/transition`, {
      to_status: 'in_progress', actor: 'frontend',
    });
    assert.equal(denied.status, 400, status);
    assert.equal((await call('GET', `/api/orders/${id}`)).body.status, status);
  }

  const review = await newOrder(call, { assignee: 'backend', repo: 'server' });
  place(ctx, review, 'submitted');
  const denied = await call('POST', `/api/orders/${review}/transition`, {
    to_status: 'auditing', actor: 'backend',
  });
  assert.equal(denied.status, 400);
  assert.equal((await call('GET', `/api/orders/${review}`)).body.status, 'submitted');
});

test('resume refuses an order that was never paused', async (t) => {
  const { call, ctx } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
  place(ctx, id, 'assigned');

  const denied = await call('POST', `/api/orders/${id}/resume`, { actor: 'frontend' });
  assert.equal(denied.status, 400);
  assert.match(denied.body.error, /only paused orders/);
  assert.equal((await call('GET', `/api/orders/${id}`)).body.status, 'assigned');
});

test('paused work can only return to the state it was paused from', async (t) => {
  const { call } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
  assert.equal((await call('POST', `/api/orders/${id}/dispatch`, { actor: 'human' })).status, 200);
  assert.equal((await call('POST', `/api/orders/${id}/pause`, {
    actor: 'human', reason: 'waiting',
  })).status, 200);

  const bypass = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'in_progress', actor: 'frontend',
  });
  assert.equal(bypass.status, 400);
  assert.match(bypass.body.error, /paused from assigned/);
  assert.equal((await call('GET', `/api/orders/${id}`)).body.status, 'paused');

  const resumed = await call('POST', `/api/orders/${id}/resume`, { actor: 'human' });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.status, 'assigned');
});

test('only the copied merger can report the accepted candidate as merged', async (t) => {
  const { call, ctx } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
  place(ctx, id, 'accepted');
  const cards = [];
  ctx.manager.on('order-card', (event) => cards.push(event));

  const viaRestart = await call('POST', `/api/orders/${id}/transition`, { to_status: 'pending_restart', actor: 'backend' });
  assert.equal(viaRestart.status, 403);

  const viaClose = await call('POST', `/api/orders/${id}/transition`, { to_status: 'closed', actor: 'backend' });
  assert.equal(viaClose.status, 403);

  const asMerger = await call('POST', `/api/orders/${id}/transition`, { to_status: 'pending_restart', actor: 'auditor', audit_revision: 0 });
  assert.equal(asMerger.status, 200);
  assert.deepEqual(cards, [{
    type: 'order_card', order_id: id, title: 'a task', from_status: 'accepted',
    to_status: 'pending_restart', actor: 'auditor', assignee: 'backend', comment: null,
  }]);
});

test('the audit lane cannot be bypassed through accepted', async (t) => {
  const { call, ctx } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
  place(ctx, id, 'submitted');

  const r = await call('POST', `/api/orders/${id}/transition`, { to_status: 'accepted', actor: 'backend' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /submitted -> accepted not allowed/);

  const stillThere = await call('GET', `/api/orders/${id}`);
  assert.equal(stillThere.body.status, 'submitted');
});

test('a user review records user, then the copied merger independently closes', async (t) => {
  const { call, ctx } = await boot(t, undefined, { deliveryFlow: { review: 'user', merge: 'auditor', after_merge: 'none' } });
  const id = await newOrder(call, { assignee: 'frontend', repo: 'app' });
  place(ctx, id, 'submitted');
  assert.equal((await call('POST', `/api/orders/${id}/accept`, { actor: 'human' })).status, 200);
  const accepted = await call('POST', `/api/orders/${id}/transition`, { to_status: 'accepted', actor: 'human', audit_revision: 1 });
  assert.equal(accepted.status, 200);
  assert.equal(JSON.parse(accepted.body.timeline).at(-1).actor, 'user');
  const closed = await call('POST', `/api/orders/${id}/transition`, { to_status: 'closed', actor: 'auditor', audit_revision: 1 });
  assert.equal(closed.status, 200);
});