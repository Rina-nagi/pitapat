const { CREW, EventEmitter, PROJECTS, assert, autoWashSettings, boot, bus, captureAgentEvents, execFileSync, flushEventLoop, fs, newThread, normalizeAgent, open, os, path, test, validateAgents } = require('./routes-helpers.cjs');
const { createFakeProcess } = require('./fixtures/pi-fixture');


test('threads: prev cannot be closed into a cycle, over HTTP', async (t) => {
  const { call } = await boot(t);
  const v1 = await newThread(call, 'v1');
  await call('POST', '/api/threads', {
    name: 'v2', owner: 'shu', prev: 'v1', project: v1.project,
  });
  // v1 → v2 would close v1→v2→v1. Only checking `value === name` lets this through.
  const cycle = await call('PATCH', '/api/threads/v1', { field: 'prev', value: 'v2' });
  assert.equal(cycle.status, 400);
  assert.equal(cycle.body.error, 'prev_cycle');
});

test('threads: an over-long name is refused at the door', async (t) => {
  const { call } = await boot(t);
  const r = await call('POST', '/api/threads', { name: 'z'.repeat(500), owner: 'shu' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'name_too_long');
});

test('thread metadata gates keep kind immutable and branches under main threads', async (t) => {
  const { call } = await boot(t, CREW, { projects: PROJECTS });
  const map = await call('POST', '/api/maps', { project: 'app', text: 'board item' });
  const main = await call('POST', '/api/threads', {
    name: 'main-a', owner: 'shu', project: 'app', kind: 'main', map_item: map.body.data.id, holder: 'window-a',
  });
  assert.equal(main.status, 200, JSON.stringify(main.body));
  const branch = await call('POST', '/api/threads', { name: 'branch-a', owner: 'shu', kind: 'branch', parent: 'main-a' });
  assert.equal(branch.status, 200, JSON.stringify(branch.body));
  assert.equal(branch.body.data.project, 'app');
  const nested = await call('POST', '/api/threads', { name: 'branch-b', owner: 'shu', kind: 'branch', parent: 'branch-a' });
  assert.equal(nested.status, 400);
  assert.equal((await call('PATCH', '/api/threads/main-a', { field: 'kind', value: 'branch' })).status, 400);
});

test('thread metadata validates every nonempty project and all five column edges', async (t) => {
  const { call, ctx } = await boot(t, CREW, { projects: PROJECTS });
  ctx.projectRegistry.create({ id: 'runtime', name: 'Runtime', prefix: 'RUN' });

  const projectless = await call('POST', '/api/threads', { name: 'legacy-empty', owner: 'shu' });
  assert.equal(projectless.status, 200);
  assert.equal(projectless.body.data.project, '', 'no project picked is stored as the empty project');
  assert.equal(projectless.body.data.status, 'discussing');
  assert.equal((await call('POST', '/api/threads', {
    name: 'runtime-project', owner: 'shu', project: 'runtime',
  })).status, 200, 'the database registry is project truth even when config does not contain the project');
  assert.equal((await call('POST', '/api/threads', {
    name: 'main-no-project', owner: 'shu', kind: 'main',
  })).status, 200, 'a public main may open without a project');

  const appMap = (await call('POST', '/api/maps', { project: 'app', text: 'app item' })).body.data;
  const docsMap = (await call('POST', '/api/maps', { project: 'docs', text: 'docs item' })).body.data;
  await call('POST', '/api/threads', {
    name: 'main-app', owner: 'shu', project: 'app', kind: 'main', map_item: appMap.id,
  });
  assert.equal((await call('POST', '/api/threads', {
    name: 'branch-cross', owner: 'shu', project: 'docs', kind: 'branch', parent: 'main-app',
  })).status, 400);
  assert.equal((await call('POST', '/api/threads', {
    name: 'branch-map', owner: 'shu', kind: 'branch', parent: 'main-app', map_item: appMap.id,
  })).status, 400);
  assert.equal((await call('POST', '/api/threads', {
    name: 'main-cross-map', owner: 'shu', project: 'app', kind: 'main', map_item: docsMap.id,
  })).status, 400);
  assert.equal((await call('POST', '/api/threads', {
    name: 'holder-long', owner: 'shu', project: 'app', kind: 'main', holder: 'x'.repeat(65),
  })).status, 400);

  for (const field of ['kind', 'parent']) {
    assert.equal((await call('PATCH', '/api/threads/main-app', { field, value: 'changed' })).status, 400, field);
  }
  assert.equal((await call('PATCH', '/api/threads/main-app', {
    field: 'project', value: 'app',
  })).status, 200, 'setting the same project is a no-op');
  assert.equal((await call('PATCH', '/api/threads/main-app', {
    field: 'map_item', value: docsMap.id,
  })).status, 400);
  assert.equal((await call('PATCH', '/api/threads/main-app', {
    field: 'holder', value: 'x'.repeat(65),
  })).status, 400);
});

test('legacy and branch plans keep duplicate and manual-tick behavior', async (t) => {
  const { call } = await boot(t, CREW, { projects: PROJECTS });
  await newThread(call, 'legacy-plan');
  assert.equal((await call('POST', '/api/threads/legacy-plan/plan', {
    items: ['same', 'same'],
  })).status, 400, 'duplicate items lose their identity — refused on every public thread');
  assert.equal((await call('POST', '/api/threads/legacy-plan/log', {
    who: 'shu', what: 'duplicates remain valid', plan: ['same', 'same'],
  })).status, 400);

  await call('POST', '/api/threads', {
    name: 'branch-parent', owner: 'shu', project: 'app', kind: 'main',
  });
  await call('POST', '/api/threads', {
    name: 'branch-plan', owner: 'shu', kind: 'branch', parent: 'branch-parent',
  });
  await call('POST', '/api/threads/branch-plan/plan', { items: ['keep', 'other'] });
  assert.equal((await call('POST', '/api/threads/branch-plan/log', {
    who: 'shu', what: 'keep done', check: 1, evidence: 'checked in',
  })).status, 200, 'a branch item ticks by hand too — with evidence on the log');
  assert.equal((await call('POST', '/api/threads/branch-plan/plan/1/uncheck', {})).status, 200);
  await call('POST', '/api/threads/branch-plan/log', {
    who: 'shu', what: 'keep done again', check: 1, evidence: 'checked in',
  });
  const rewritten = await call('POST', '/api/threads/branch-plan/log', {
    who: 'shu', what: 'reordered', plan: ['other', 'keep'],
  });
  assert.equal(rewritten.status, 200);
  assert.deepEqual(rewritten.body.data.plan.map(({ text, done }) => [text, done]), [
    ['other', 0], ['keep', 1],
  ]);
});

test('order links require a main and roll back when the plan link fails', async (t) => {
  const { call, ctx } = await boot(t, CREW, { projects: PROJECTS });
  await call('POST', '/api/threads', { name: 'main-orders', owner: 'shu', project: 'app', kind: 'main' });
  await call('POST', '/api/threads/main-orders/plan', { items: ['one', 'two'] });
  await call('POST', '/api/threads/main-orders/promote', { who: 'shu', design_doc: 'docs/main-orders.md' });
  await call('POST', '/api/threads', { name: 'branch-orders', owner: 'shu', kind: 'branch', parent: 'main-orders' });
  const bare = await call('POST', '/api/orders', { title: 'bare branch', project_id: 'app', thread: 'branch-orders', actor: 'shu' });
  assert.equal(bare.status, 200, 'a branch without --step means the main');
  assert.equal(ctx.store.order.getById.get(bare.body.id).thread, 'main-orders',
    'work_orders.thread names the main');
  assert.equal((await call('POST', `/api/orders/${bare.body.id}/transition`,
    { to_status: 'closed', actor: 'shu', cancelled: true, comment: 'clear' })).status, 200);
  const before = ctx.store.order.all.all().length;
  ctx.store.db.exec(`CREATE TRIGGER fail_m273_link BEFORE UPDATE OF order_id ON thread_plan
    WHEN NEW.thread_name = 'main-orders' AND NEW.idx = 2 BEGIN SELECT RAISE(ABORT, 'link failed'); END`);
  const failed = await call('POST', '/api/orders', { title: 'must roll back', project_id: 'app', thread: 'main-orders', step: 2, actor: 'shu' });
  assert.equal(failed.status, 500);
  assert.equal(ctx.store.order.all.all().length, before, 'failed link must not leave an order');
});

test('order thread links reject every bad target without cards or id gaps and permit replacement after cancellation', async (t) => {
  const { call, ctx } = await boot(t, CREW, { projects: PROJECTS });
  await call('POST', '/api/threads', {
    name: 'orders-app', owner: 'shu', project: 'app', kind: 'main',
  });
  await call('POST', '/api/threads/orders-app/plan', { items: ['one'] });
  await call('POST', '/api/threads/orders-app/promote', { who: 'shu', design_doc: 'docs/orders-app.md' });
  await call('POST', '/api/threads', {
    name: 'orders-docs', owner: 'shu', project: 'docs', kind: 'main',
  });
  await call('POST', '/api/threads/orders-docs/promote', { who: 'shu', design_doc: 'docs/d.md', plan_items: ['x'] });
  await call('POST', '/api/threads', {
    name: 'orders-branch', owner: 'shu', kind: 'branch', parent: 'orders-app',
  });
  await call('POST', '/api/threads', { name: 'discussing-main', owner: 'shu', project: 'app', kind: 'main' });
  await call('POST', '/api/threads', {
    name: 'orders-branch-discussing', owner: 'shu', kind: 'branch', parent: 'discussing-main',
  });

  const cards = [];
  const onCard = (entry) => {
    if (entry.archiveType === 'order_card') cards.push(entry);
  };
  bus.on('group:post', onCard);
  t.after(() => bus.off('group:post', onCard));
  for (const body of [
    { title: 'missing', project_id: 'app', thread: 'no-such-thread' },
    { title: 'cross', project_id: 'app', thread: 'orders-docs' },
    { title: 'branch-discussing', project_id: 'app', thread: 'orders-branch-discussing' },
    { title: 'step-alone', project_id: 'app', step: 1 },
    { title: 'empty-step', project_id: 'app', thread: '', step: 1 },
  ]) {
    assert.equal((await call('POST', '/api/orders', { ...body, actor: 'shu' })).status, 400, body.title);
  }
  assert.equal(ctx.store.order.all.all().length, 0);
  assert.equal(cards.length, 0, 'refused creation emits no order card');

  const threadOnly = await call('POST', '/api/orders', {
    title: 'thread only', project_id: 'app', thread: 'orders-app', actor: 'shu',
  });
  assert.equal(threadOnly.status, 200);
  assert.equal(threadOnly.body.id, 'APP-001', 'refusals did not consume an order number');
  assert.equal(threadOnly.body.thread, 'orders-app');
  const temporary = await call('POST', '/api/orders', {
    title: 'temporary', project_id: 'app', thread: '', actor: 'shu',
  });
  assert.equal(temporary.status, 200);
  assert.equal(temporary.body.thread, null);

  const first = await call('POST', '/api/orders', {
    title: 'first link', project_id: 'app', thread: 'orders-app', step: 1, actor: 'shu',
  });
  assert.equal(first.status, 200);
  assert.equal((await call('POST', '/api/orders', {
    title: 'cannot replace active', project_id: 'app', thread: 'orders-app', step: 1, actor: 'shu',
  })).status, 400);
  ctx.store.db.prepare('UPDATE work_orders SET status=?, timeline=? WHERE id=?').run(
    'closed', JSON.stringify([{ from: 'in_progress', status: 'closed', cancelled: true }]), first.body.id,
  );
  const replacement = await call('POST', '/api/orders', {
    title: 'replacement', project_id: 'app', thread: 'orders-app', step: 1, actor: 'shu',
  });
  assert.equal(replacement.status, 200);
  assert.equal(ctx.store.threadPlan.get.get('orders-app', 1).order_id, replacement.body.id);
});

test('an approved order, a cancellation and a malformed close all leave the main plan unchecked', async (t) => {
  const { call, ctx } = await boot(t, CREW, { projects: PROJECTS });
  await call('POST', '/api/threads', { name: 'main-progress', owner: 'shu', project: 'app', kind: 'main' });
  await call('POST', '/api/threads/main-progress/plan', { items: ['accepted', 'cancelled', 'bad-close'] });
  await call('POST', '/api/threads/main-progress/promote', { who: 'shu', design_doc: 'docs/progress.md' });
  for (let step = 1; step <= 3; step += 1) {
    const made = await call('POST', '/api/orders', { title: `order-${step}`, project_id: 'app', thread: 'main-progress', step, actor: 'shu' });
    assert.equal(made.status, 200, JSON.stringify(made.body));
  }
  const [a, b, c] = ctx.store.order.all.all().sort((x, y) => x.id.localeCompare(y.id));
  ctx.store.db.prepare('UPDATE work_orders SET status=?, timeline=? WHERE id=?').run('accepted', '[]', a.id);
  ctx.store.db.prepare('UPDATE work_orders SET status=?, timeline=? WHERE id=?').run('closed', JSON.stringify([{ from:'in_progress', status:'closed', cancelled:true }]), b.id);
  ctx.store.db.prepare('UPDATE work_orders SET status=?, timeline=? WHERE id=?').run('closed', '[]', c.id);
  const read = await call('GET', '/api/threads/main-progress');
  assert.deepEqual(read.body.plan.map((x) => x.done), [false, false, false]);
  assert.equal((await call('POST', '/api/threads/main-progress/plan/1/check', {})).status, 400);
  assert.equal((await call('POST', '/api/threads/main-progress/plan/1/uncheck', {})).status, 400);
  assert.equal((await call('POST', '/api/threads/main-progress/log', {
    who:'shu', what:'no', check:1, evidence: 'tried anyway',
  })).status, 400, 'an item following an order cannot be ticked by hand');
});

test('main plan derives every terminal and unfinished state and finish reports the same open count', async (t) => {
  const { call, ctx } = await boot(t, CREW, { projects: PROJECTS });
  await call('POST', '/api/threads', {
    name: 'state-main', owner: 'shu', project: 'app', kind: 'main',
  });
  await call('POST', '/api/threads/state-main/promote', { who: 'shu', design_doc: 'docs/state.md', plan_items: ['draft'] });
  const cases = [
    ['pending_restart', '[]', true],
    ['accepted', '[]', false],
    ['closed', JSON.stringify([{ from: 'accepted', status: 'closed' }]), true],
    ['closed', JSON.stringify([{ from: 'in_progress', status: 'closed', cancelled: true }]), false],
    ['closed', '[]', false],
    ['closed', '{}', false],
    ['closed', '{bad json', false],
    ['assigned', '[]', false],
    ['in_progress', '[]', false],
    ['submitted', '[]', false],
    ['auditing', '[]', false],
  ];
  await call('POST', '/api/threads/state-main/plan', {
    items: cases.map((_, index) => `state-${index + 1}`),
  });
  for (let index = 0; index < cases.length; index += 1) {
    const made = await call('POST', '/api/orders', {
      title: `state order ${index + 1}`, project_id: 'app',
      thread: 'state-main', step: index + 1, actor: 'shu',
    });
    const [status, timeline] = cases[index];
    ctx.store.db.prepare('UPDATE work_orders SET status=?, timeline=? WHERE id=?').run(
      status, timeline, made.body.id,
    );
  }
  const read = await call('GET', '/api/threads/state-main');
  assert.deepEqual(read.body.plan.map((item) => item.done), cases.map((item) => item[2]));
  const finished = await call('POST', '/api/threads/state-main/finish', { snapshot: 'state matrix' });
  assert.equal(finished.body.data.progress.done, 2);
  assert.equal(finished.body.open_plan_items, 9);
});

test('main plan rewrite protects active orders but keeps their link through reorder', async (t) => {
  const { call } = await boot(t, CREW, { projects: PROJECTS });
  await call('POST', '/api/threads', { name: 'main-rewrite', owner: 'shu', project: 'app', kind: 'main' });
  await call('POST', '/api/threads/main-rewrite/plan', { items: ['keep', 'other'] });
  await call('POST', '/api/threads/main-rewrite/promote', { who: 'shu', design_doc: 'docs/rewrite.md' });
  const made = await call('POST', '/api/orders', { title:'keep order', project_id:'app', thread:'main-rewrite', step:1, actor:'shu' });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const refused = await call('POST', '/api/threads/main-rewrite/plan', { items: ['other'] });
  assert.equal(refused.status, 400);
  assert.match(refused.body.detail, new RegExp(made.body.id));
  const reordered = await call('POST', '/api/threads/main-rewrite/plan', { items: ['other', 'keep'] });
  assert.equal(reordered.status, 200);
  assert.equal(reordered.body.data.plan[1].order, made.body.id);
});

test('main plan duplicate and active-order rules match on plan and log paths', async (t) => {
  const { call, ctx } = await boot(t, CREW, { projects: PROJECTS });
  await call('POST', '/api/threads', {
    name: 'main-plan-paths', owner: 'shu', project: 'app', kind: 'main',
  });
  await call('POST', '/api/threads/main-plan-paths/plan', { items: ['keep', 'other'] });
  await call('POST', '/api/threads/main-plan-paths/promote', { who: 'shu', design_doc: 'docs/paths.md' });
  const order = await call('POST', '/api/orders', {
    title: 'protected', project_id: 'app', thread: 'main-plan-paths', step: 1, actor: 'shu',
  });
  for (const [route, body] of [
    ['/api/threads/main-plan-paths/plan', { items: ['same', 'same'] }],
    ['/api/threads/main-plan-paths/log', { who: 'shu', what: 'duplicate', plan: ['same', 'same'] }],
    ['/api/threads/main-plan-paths/plan', { items: ['renamed', 'other'] }],
    ['/api/threads/main-plan-paths/log', { who: 'shu', what: 'renamed', plan: ['renamed', 'other'] }],
  ]) {
    assert.equal((await call('POST', route, body)).status, 400);
    assert.deepEqual(
      (await call('GET', '/api/threads/main-plan-paths')).body.plan.map((item) => item.text),
      ['keep', 'other'],
    );
  }
  ctx.store.db.prepare('UPDATE work_orders SET status=?, timeline=? WHERE id=?').run(
    'closed', JSON.stringify([{ from: 'in_progress', status: 'closed', cancelled: true }]), order.body.id,
  );
  assert.equal((await call('POST', '/api/threads/main-plan-paths/plan', {
    items: ['renamed', 'other'],
  })).status, 200, 'cancelled order permits changing its plan text');
  assert.equal((await call('POST', '/api/threads/main-plan-paths/log', {
    who: 'shu', what: 'drop cancelled work', plan: ['other'],
  })).status, 200, 'log.plan uses the same cancelled-order rule');
});

test('map excludes archived threads and project progress counts leaves only', async (t) => {
  const { call } = await boot(t, CREW, { projects: PROJECTS });
  const root = (await call('POST', '/api/maps', { project:'app', text:'root' })).body.data;
  const leaf = (await call('POST', '/api/maps', { project:'app', parent_id:root.id, text:'leaf' })).body.data;
  await call('POST', '/api/threads', { name:'map-main', owner:'shu', project:'app', kind:'main', map_item:leaf.id });
  assert.equal((await call('GET', '/api/maps/app')).body.code, 'map_needs_view');
  assert.equal((await call('GET', `/api/maps/app?parent=${leaf.id}`)).body.threads.length, 1);
  await call('POST', '/api/threads/map-main/archive', { why:'done elsewhere' });
  const tree = (await call('GET', '/api/maps/app?root=1')).body;
  assert.equal(tree.progress.total, 1);
  assert.deepEqual((await call('GET', `/api/maps/app?parent=${leaf.id}`)).body.threads, []);
});

test('map input, mixed completion, names, and deletion guards follow the data contract', async (t) => {
  const { call, ctx } = await boot(t, CREW, { projects: PROJECTS });
  assert.equal((await call('POST', '/api/maps', {
    project: 'app', text: 'forbidden legacy', legacy_done: true,
  })).status, 400);
  const root = (await call('POST', '/api/maps', { project: 'app', text: 'root' })).body.data;
  const child = (await call('POST', '/api/maps', {
    project: 'app', parent_id: root.id, text: 'child',
  })).body.data;
  assert.equal((await call('PATCH', `/api/maps/${child.id}`, {
    text: 'child', legacy_done: true,
  })).status, 400);
  assert.equal((await call('DELETE', `/api/maps/${root.id}`)).status, 400, 'a parent with children cannot be deleted');
  ctx.store.db.prepare('UPDATE map_items SET legacy_done=1 WHERE id=?').run(child.id);
  await call('POST', '/api/threads', {
    name: 'mixed-map-main', owner: 'shu', project: 'app', kind: 'main', map_item: root.id,
  });
  assert.equal((await call('GET', '/api/maps/app')).status, 400);
  let tree = (await call('GET', `/api/maps/app?parent=${root.id}`)).body;
  assert.equal(tree.items[0].done, true, 'an unattached leaf reads legacy_done');
  assert.equal(tree.item.done, false, 'a done child cannot hide an unfinished attached main');
  assert.deepEqual(tree.threads[0], {
    name: 'mixed-map-main', status: 'discussing', holder: '', kind: 'main', next: '', blocked_by: '',
    progress: { done: 0, total: 0, current_idx: null },
  });
  assert.equal(Object.hasOwn(tree.threads[0], 'thread'), false);
  await call('POST', '/api/threads/mixed-map-main/finish', { snapshot: 'done' });
  tree = (await call('GET', `/api/maps/app?parent=${root.id}`)).body;
  assert.equal(tree.item.done, true);
  const archivedItem = (await call('POST', '/api/maps', {
    project: 'app', text: 'archived reference',
  })).body.data;
  await call('POST', '/api/threads', {
    name: 'archived-map-main', owner: 'shu', project: 'app', kind: 'main', map_item: archivedItem.id,
  });
  await call('POST', '/api/threads/archived-map-main/finish', { snapshot: 'done' });
  await call('POST', '/api/threads/archived-map-main/archive', {});
  assert.equal(
    (await call('DELETE', `/api/maps/${archivedItem.id}`)).status,
    400,
    'archived references still prevent deletion',
  );
});

test('launch configuration persists, restores after reload, replaces and clears to workspace defaults', async (t) => {
  const workspaces = [{ id: 'launch', displayName: 'Launch', workDir: '/tmp/launch-default' }];
  const { call, ctx, agentsFile } = await boot(t, [], {}, { workspaces, agents: [] });
  const created = await call('POST', '/api/workspaces/launch/windows', { displayName: 'Configured', runner: 'claude', workDir: '/tmp/launch-custom', model: 'sonnet[1m]', effort: 'high', permissions: 'never', extraArgs: '--max-turns "4"' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  const saved = JSON.parse(fs.readFileSync(agentsFile));
  const reloaded = normalizeAgent(saved.agents[0], saved.workspaces);
  assert.equal(reloaded.workDir, '/tmp/launch-custom'); assert.deepEqual(reloaded.extraArgs, ['--max-turns', '4']);
  const seat = (await call('GET', `/api/agents/${id}/seat`)).body;
  assert.equal(seat.workDirOverride, '/tmp/launch-custom'); assert.equal(seat.model, 'sonnet[1m]'); assert.equal(seat.effort, 'high');
  const bytes = fs.readFileSync(agentsFile, 'utf8');
  const rejected = await call('PUT', `/api/agents/${id}/mouse`, { runner: 'claude', extraArgs: '--permission-mode bypassPermissions' });
  assert.equal(rejected.status, 400); assert.equal(fs.readFileSync(agentsFile, 'utf8'), bytes);
  const replaced = await call('PUT', `/api/agents/${id}/mouse`, { runner: 'pi', workDir: '', model: '', effort: '', extraArgs: [], permissions: 'ask', pi: { provider: 'openai-codex', model: 'gpt-test' } });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  const restored = (await call('GET', `/api/agents/${id}/seat`)).body;
  assert.equal(restored.workDirOverride, ''); assert.equal(restored.workDir, workspaces[0].workDir);
  assert.equal(restored.model, null); assert.equal(restored.effort, null); assert.deepEqual(restored.extraArgs, []);
  assert.equal(ctx.manager.get(id).pi.sessionDir, path.resolve(workspaces[0].workDir, '.mousecrew', 'sessions', id));
});

test('changing the working directory clears active context and preserves saved history', async (t) => {
  const crew = [normalizeAgent({ id: 'directory', transport: 'local', runner: 'claude', workDir: '/tmp/launch-old' })];
  const { call, dir } = await boot(t, crew);
  fs.writeFileSync(path.join(dir, 'session_directory.json'), JSON.stringify({ sessionId: 'old-session', contextTokens: 12, sessionMessages: 2 }));
  const before = (await call('GET', '/api/agents/directory/sessions')).body;
  assert.equal(before.current, 'old-session');
  assert.equal((await call('PUT', '/api/agents/directory/mouse', { runner: 'claude', workDir: '/tmp/launch-new' })).status, 200);
  const after = (await call('GET', '/api/agents/directory/sessions')).body;
  assert.equal(after.current, null); assert.equal(after.sessions[0].sessionId, 'old-session');
});

for (const runner of ['claude', 'pi']) test(`window model settings persist ${runner} execution config and reject invalid patches atomically`, async t => {
  const roster = [{ id: 'model-settings', runner, transport: 'local', workDir: '/tmp/model-settings', model: 'old-model', effort: 'high',
    ...(runner === 'pi' ? { pi: { provider: 'provider-a', model: 'old-model', command: ['pi'], env: { EXAMPLE_FLAG: 'yes' } } } : {}) }];
  const { call, ctx, base, agentsFile } = await boot(t, roster.map(normalizeAgent), {}, roster);
  const route = '/api/agents/model-settings/settings';
  const model = runner === 'claude' ? 'claude-sonnet-4-6[1M]' : 'custom-model';
  const effort = runner === 'claude' ? 'max' : 'minimal';
  const events = await captureAgentEvents(base, 'model-settings', 1, async () => {
    const changed = await call('PATCH', route, { model: ` ${model} `, effort });
    assert.deepEqual(changed, { status: 200, body: { model, effort,
      ...autoWashSettings(ctx.manager.get('model-settings')), restart: { queued: false } } });
  });
  assert.deepEqual(events, [{ type: 'settings', model, effort, ...autoWashSettings(ctx.manager.get('model-settings')), ts: events[0].ts }]);
  const saved = JSON.parse(fs.readFileSync(agentsFile)).agents[0];
  assert.equal(saved.model, model); assert.equal(saved.effort, effort);
  const seat = (await call('GET', '/api/agents/model-settings/seat')).body;
  assert.equal(seat.model, model); assert.equal(seat.effort, effort);
  if (runner === 'pi') {
    assert.equal(saved.pi.model, model); assert.equal(seat.pi.model, model);
    assert.equal(saved.pi.provider, 'provider-a'); assert.deepEqual(saved.pi.env, { EXAMPLE_FLAG: 'yes' });
  }
  const before = fs.readFileSync(agentsFile, 'utf8');
  for (const patch of [{ model: null }, { model: 42 }, { model: 'bad\nmodel' }, { effort: null }, { effort: 'ultra' }, { model, workDir: '/tmp/other' }, { extraArgs: [] }, ...(runner === 'pi' ? [{ model: '  ' }] : [{ effort: 'off' }, { effort: 'minimal' }])]) {
    assert.equal((await call('PATCH', route, { permissions: 'never', ...patch })).status, 400);
    assert.equal(fs.readFileSync(agentsFile, 'utf8'), before);
    assert.equal(ctx.manager.get('model-settings').permissions, 'ask');
  }
  assert.equal((await call('PATCH', route, { effort: '' })).status, 200);
  assert.equal(ctx.manager.get('model-settings').effort, null);
  if (runner === 'claude') {
    assert.equal((await call('PATCH', route, { model: '' })).status, 200);
    assert.equal(ctx.manager.get('model-settings').model, null);
  }
});

test('window effort for ACP accepts well-formed levels and rejects malformed values without a write', async t => {
  const roster = [{ id: 'kiro-settings', runner: 'acp', transport: 'local', workDir: '/tmp/kiro-settings', acp: { provider: 'kiro' } }];
  const { call, agentsFile, ctx } = await boot(t, roster.map(normalizeAgent), {}, roster);
  const route = '/api/agents/kiro-settings/settings';
  for (const effort of ['high', 'none', 'minimal', 'off']) {
    assert.equal((await call('PATCH', route, { effort })).status, 200, effort);
    assert.equal(ctx.manager.get('kiro-settings').effort, effort);
    assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents.find(row => row.id === 'kiro-settings').effort, effort);
  }
  const before = fs.readFileSync(agentsFile, 'utf8');
  for (const effort of ['-x', ' low', 'high value', 'a'.repeat(33), null]) {
    const rejected = await call('PATCH', route, { effort });
    assert.equal(rejected.status, 400, effort);
    assert.equal(rejected.body.error, 'Choose a supported effort level.');
    assert.equal(fs.readFileSync(agentsFile, 'utf8'), before);
  }
  assert.equal((await call('PATCH', route, { effort: '' })).status, 200);
  assert.equal(ctx.manager.get('kiro-settings').effort, null);
});

test('creating an empty workspace persists it, creates no runtime, and makes it available for later windows', async t => {
  const { call, ctx, dir, agentsFile } = await boot(t);
  const workDir = path.join(dir, 'new-workspace'); fs.mkdirSync(workDir);
  const previous = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  assert.equal((await call('POST', '/api/workspaces', { displayName: 'Desk', workDir }, { token: null })).status, 401);
  const created = await call('POST', '/api/workspaces', { displayName: ' New desk ', workDir });
  assert.equal(created.status, 201); const item = created.body.workspace;
  assert.deepEqual(item.windows, []); assert.equal(item.displayName, 'New desk'); assert.equal(item.workDir, fs.realpathSync(workDir));
  const persisted = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  assert.deepEqual(persisted.agents, previous.agents); assert.equal(persisted.workspaces[0].id, item.id);
  assert.deepEqual(validateAgents(persisted.agents, persisted.workspaces).errors, []);
  assert.equal(ctx.manager.list().length, CREW.length);
  assert.ok((await call('GET', '/api/workspaces')).body.workspaces.some(w => w.id === item.id && !w.windows.length));
  const window = await call('POST', `/api/workspaces/${item.id}/windows`, { displayName: 'Worker', runner: 'claude' });
  assert.equal(window.status, 201); assert.equal(ctx.manager.get(window.body.id).workDir, item.workDir);
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces[0].id, item.id);
});

test('a new workspace gets a library avatar nobody else holds, and repeats only after the library runs out', async t => {
  const { call, dir } = await boot(t);
  const libraryDir = path.join(__dirname, '..', 'kit', 'workspace-avatars');
  const library = fs.readdirSync(libraryDir).sort().map(name => fs.readFileSync(path.join(libraryDir, name)));
  const made = [];
  const create = async (index) => {
    const workDir = path.join(dir, `avatar-${index}`);
    fs.mkdirSync(workDir);
    const created = await call('POST', '/api/workspaces', { displayName: `Avatar ${index}`, workDir });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(Object.keys(created.body), ['workspace']);
    const bytes = fs.readFileSync(path.join(workDir, '.mousecrew', 'avatar.png'));
    assert.ok(library.some(entry => entry.equals(bytes)), `workspace ${index} got a picture outside the library`);
    made.push({ workDir, bytes });
    return bytes;
  };
  for (let index = 0; index < library.length; index += 1) await create(index);
  assert.equal(new Set(made.map(item => item.bytes.toString('base64'))).size, library.length);

  const ninth = await create(library.length);
  const repeated = made.findIndex(item => item.bytes.equals(ninth));
  assert.ok(repeated >= 0, 'the ninth workspace did not repeat a picture already in use');

  for (const item of [made[repeated], made[library.length]]) {
    fs.writeFileSync(path.join(item.workDir, '.mousecrew', 'avatar.png'), 'user picked this');
  }
  const tenth = await create(library.length + 1);
  assert.ok(ninth.equals(tenth), 'a picture whose workspaces the user changed was not free again');
});

test('a new workspace that is a git repository gets an avatar and keeps .mousecrew out of git status', async t => {
  const { call, dir } = await boot(t);
  const workDir = path.join(dir, 'repo');
  fs.mkdirSync(workDir);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workDir });
  const created = await call('POST', '/api/workspaces', { displayName: 'Repo', workDir });
  assert.equal(created.status, 201);
  const mousecrew = path.join(workDir, '.mousecrew');
  assert.equal(fs.readFileSync(path.join(mousecrew, '.gitignore'), 'utf8'), '*\n');
  assert.ok(fs.existsSync(path.join(mousecrew, 'avatar.png')));
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: workDir, encoding: 'utf8' }).trim(), '');
  if (process.platform !== 'win32') assert.equal(fs.statSync(mousecrew).mode & 0o777, 0o700);
});

test('a workspace whose avatar is not written still answers 201 with the same shape and one warn', async t => {
  const { call, dir } = await boot(t);
  const workDir = path.join(dir, 'blocked');
  fs.mkdirSync(workDir);
  fs.writeFileSync(path.join(workDir, '.mousecrew'), 'not a directory');
  const created = await call('POST', '/api/workspaces', { displayName: 'Blocked', workDir });
  assert.equal(created.status, 201);
  assert.deepEqual(Object.keys(created.body), ['workspace']);
  const listed = (await call('GET', '/api/workspaces')).body.workspaces;
  assert.ok(listed.some(workspace => workspace.workDir === fs.realpathSync(workDir)));
  assert.equal(fs.existsSync(path.join(workDir, '.mousecrew', 'avatar.png')), false);
  const warned = fs.readFileSync(path.join(dir, 'server-log.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(line => line.level === 'warn');
  assert.equal(warned.length, 1);
  assert.match(warned[0].text, /workspace avatar not written/);
});

test('workspace creation rejects invalid, duplicate or aliased folders and write failure never publishes a phantom workspace', async t => {
  const { call, dir, agentsFile } = await boot(t);
  const workDir = path.join(dir, 'folder'); fs.mkdirSync(workDir);
  for (const body of [{ displayName: '', workDir }, { displayName: 'Desk', workDir: 'relative' }, { displayName: 'Desk', workDir: agentsFile }, { displayName: 'Desk', workDir: path.join(dir, 'missing') }]) assert.equal((await call('POST', '/api/workspaces', body)).status, 400);
  const backup = `${agentsFile}.backup`; fs.renameSync(agentsFile, backup); fs.mkdirSync(agentsFile);
  try {
    assert.equal((await call('POST', '/api/workspaces', { displayName: 'Desk', workDir })).status, 500);
    assert.deepEqual((await call('GET', '/api/workspaces')).body.workspaces, []);
  } finally { fs.rmdirSync(agentsFile); fs.renameSync(backup, agentsFile); }
  assert.equal((await call('POST', '/api/workspaces', { displayName: 'Desk', workDir })).status, 201);
  const alias = path.join(dir, 'alias'); fs.symlinkSync(workDir, alias);
  for (const folder of [workDir, alias]) assert.equal((await call('POST', '/api/workspaces', { displayName: 'Duplicate', workDir: folder })).status, 409);
  assert.equal((await call('GET', '/api/workspaces')).body.workspaces.length, 1);
});

test('a workspace whose roster write fails gets no avatar and leaves nothing behind', async t => {
  const { call, dir, agentsFile } = await boot(t);
  const workDir = path.join(dir, 'doomed');
  fs.mkdirSync(workDir);
  const backup = `${agentsFile}.backup`;
  fs.renameSync(agentsFile, backup);
  fs.mkdirSync(agentsFile);
  try {
    assert.equal((await call('POST', '/api/workspaces', { displayName: 'Doomed', workDir })).status, 500);
  } finally {
    fs.rmdirSync(agentsFile);
    fs.renameSync(backup, agentsFile);
  }
  assert.equal(fs.existsSync(path.join(workDir, '.mousecrew')), false);
});

test('lifetick App and Telegram DMs reset one timer; settings off/on cannot revive it', async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifetick-routes-'));
  const crew = [{ id: 'tick', transport: 'local', runner: 'claude', workDir, lifetick: true }].map(normalizeAgent);
  let now = 0;
  const timers = new Map();
  const clock = {
    setTimeout(fn, ms) { const key = {}; timers.set(key, { fn, at: now + ms }); return key; },
    clearTimeout(key) { timers.delete(key); },
    async tick(ms) {
      now += ms;
      for (const [key, timer] of timers) {
        if (timer.at <= now) { timers.delete(key); await timer.fn(); }
      }
    },
  };
  const telegram = new EventEmitter();
  const pushed = [];
  telegram.send = async (...args) => pushed.push(args);
  const { call, ctx, base } = await boot(t, crew, {}, crew, { lifetickClock: clock, telegram });
  const runtime = ctx.manager.runtime('tick');
  const session = runtime.ensureLocalSession();
  const jobs = [];
  runtime.send = async (message, options) => {
    jobs.push({ message, options });
    options.onStart?.(session);
    if (options.source === 'background') {
      ctx.manager.emit('delta', { agent: 'tick', text: ' \n ', background: true, showReply: true });
      ctx.manager.emit('done', { agent: 'tick', text: ' \n ', background: true, showReply: true, localSessionId: session });
    }
    return { text: '', localSessionId: session };
  };
  assert.equal((await call('POST', '/api/agent/tick/chat', { message: 'hello' })).status, 200);
  assert.equal(timers.size, 1);
  await clock.tick(49 * 60000);
  telegram.emit('message', { agent: 'tick', text: 'from Telegram', updateId: 5 });
  await flushEventLoop();
  assert.equal(timers.size, 1);
  await clock.tick(60000);
  assert.equal(jobs.length, 2);
  const historyBefore = (await call('GET', '/api/agent/tick/history')).body.messages;
  const events = await captureAgentEvents(base, 'tick', 2, async () => {
    await clock.tick(49 * 60000);
    ctx.manager.emit('context', { agent: 'tick', tokens: 7, window: 100, sessionBytes: 0 });
  });
  assert.deepEqual(events, [
    { type: 'delivery', delivery: 'lifetick', text: '——lifetick——', ts: events[0].ts },
    { type: 'context', tokens: 7, window: 100, sessionBytes: 0, ts: events[1].ts },
  ]); // No whitespace chunk or reply pushed.
  assert.equal(jobs[2].options.source, 'background');
  assert.equal(jobs[2].options.showReply, true);
  const historyAfter = (await call('GET', '/api/agent/tick/history')).body.messages;
  assert.equal(historyAfter.length, historyBefore.length + 1);
  const marker = historyAfter.at(-1);
  assert.equal(marker.content, '——lifetick——');
  assert.deepEqual(JSON.parse(marker.metadata), {
    type: 'delivery', delivery: 'lifetick', localSessionId: session,
  });
  assert.deepEqual(pushed, []);
  await clock.tick(50 * 60000);
  assert.equal(jobs.length, 3);
  await call('POST', '/api/agent/tick/chat', { message: 'another' });
  assert.equal(timers.size, 1);
  assert.equal((await call('PATCH', '/api/agents/tick/settings', { lifetick: false })).status, 200);
  assert.equal(timers.size, 0);
  await call('POST', '/api/agent/tick/chat', { message: 'while off' });
  await call('PATCH', '/api/agents/tick/settings', { lifetick: true });
  await clock.tick(50 * 60000);
  assert.equal(jobs.filter(job => job.options.source === 'background').length, 1);
  await call('POST', '/api/agent/tick/chat', { message: 'after on' });
  await call('PATCH', '/api/agents/tick/settings', { wakeMessage: 'latest prompt' });
  await clock.tick(50 * 60000);
  assert.equal(jobs.at(-1).message, 'latest prompt');
});

test('lifetick ignores group mentions, meetings and background reminders', async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifetick-non-dm-'));
  const crew = [{ id: 'tick', transport: 'local', runner: 'claude', workDir, lifetick: true }].map(normalizeAgent);
  let scheduled = 0;
  const clock = { setTimeout() { scheduled++; return {}; }, clearTimeout() {} };
  const { call, ctx } = await boot(t, crew, {}, crew, { lifetickClock: clock });
  const jobs = [];
  ctx.manager.runtime('tick').send = async (message, options) => {
    jobs.push(options.source);
    return { text: '' };
  };
  assert.equal((await call('POST', '/api/group/chat', { message: '@tick group hello' })).status, 200);
  const created = await call('POST', '/api/meetings', { topic: 'test', initiator: 'human', members: ['tick'] });
  assert.equal(created.status, 201);
  assert.equal((await call('POST', `/api/meetings/${created.body.meeting.id}/chat`, { message: '@tick meeting hello' })).status, 200);
  await ctx.manager.sendBackgroundMessage('tick', 'reminder', { showReply: false });
  await flushEventLoop();
  assert.ok(jobs.includes('group'));
  assert.ok(jobs.some(source => source.startsWith('meeting:')));
  assert.ok(jobs.includes('background'));
  assert.equal(scheduled, 0);
});

test('usage rows over HTTP carry the caller: dm, telegram dm, and both bridge deliveries', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-caller-route-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{
    id: 'pi-usage', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'provider-a', model: 'k3', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] },
  }];
  const telegram = new EventEmitter();
  const telegramSent = [];
  telegram.send = async (id, text) => { telegramSent.push({ id, text }); return true; };
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {}, raw, {
    telegram,
    kimiQuota: { get: () => Promise.resolve(null) },
  });

  const procs = [];
  const fakeProc = () => createFakeProcess({ onKill: proc => proc.closeNow(143, 'SIGTERM') });
  ctx.manager.deps.spawn = (command, args) => {
    // The billing probe answers itself; the window process is recorded.
    if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
      const p = fakeProc();
      process.nextTick(() => {
        p.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
        p.emit('close', 0, null);
      });
      return p;
    }
    const p = fakeProc();
    procs.push(p);
    return p;
  };

  async function answerLast(text = 'ok') {
    const proc = procs.at(-1);
    proc.say({
      type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'pi-usage-sess', isStreaming: false },
    });
    await flushEventLoop();
    proc.say({
      type: 'message_end',
      message: {
        role: 'assistant', stopReason: 'stop', provider: 'kimi-coding', model: 'k3',
        content: [{ type: 'text', text }],
        usage: { input: 10, output: 5, cost: { total: 0.001 } },
      },
    });
    proc.say({ type: 'agent_settled' });
    await flushEventLoop();
    await flushEventLoop();
  }

  const rows = () => ctx.store.db.prepare('SELECT source, caller FROM usage_rows ORDER BY id').all();

  // A direct message over HTTP.
  assert.equal((await call('POST', '/api/agent/pi-usage/chat', { message: 'hi there' })).status, 200);
  await answerLast();
  assert.deepEqual(rows().map((r) => [r.source, r.caller]), [['dm', 'dm']]);

  // A telegram private message (the bridge is an EventEmitter here).
  telegram.emit('message', { agent: 'pi-usage', text: 'tg hi', updateId: 41 });
  await answerLast();
  assert.deepEqual(rows().map((r) => [r.source, r.caller]).at(-1), ['dm', 'dm:telegram']);

  // A bridge-delivered heartbeat.
  assert.equal((await call('POST', '/api/agent/pi-usage/chat', { message: 'bridge tick', delivery: 'lifetick' })).status, 200);
  await answerLast();
  assert.deepEqual(rows().map((r) => [r.source, r.caller]).at(-1), ['background', 'heartbeat:bridge']);

  // A bridge-delivered group message.
  assert.equal((await call('POST', '/api/agent/pi-usage/chat', { message: '[group] someone: hi', delivery: 'group' })).status, 200);
  await answerLast();
  assert.deepEqual(rows().map((r) => [r.source, r.caller]).at(-1), ['background', 'group:bridge']);
});