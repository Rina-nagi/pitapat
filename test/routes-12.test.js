const { CREW, McpConfig, PROJECTS, assert, boot, bus, deliveryNote, execFileSync, flushEventLoop, fs, git, http, newOrder, normalizeAgent, os, path, place, start, test } = require('./routes-helpers.cjs');


test('repository HTTP rejects archived projects before inspecting the repository', async (t) => {
  const { call, ctx } = await boot(t, CREW, { projects: PROJECTS });
  const created = await call('POST', '/api/projects', { name: 'Archived Repository', prefix: 'ARC' });
  assert.equal(created.status, 201);
  assert.equal((await call('POST', `/api/projects/${created.body.id}/archive`, { archived: true })).status, 200);

  const attached = await call('POST', `/api/projects/${created.body.id}/repos`, {
    path: path.join(os.tmpdir(), 'missing-mousecrew-archived-repository'),
  });
  assert.equal(attached.status, 409);
  assert.equal(attached.body.error, 'project_archived');
  assert.equal(ctx.store.db.prepare('SELECT COUNT(*) n FROM project_repos').get().n, 0);
});

test('an empty registry with an unreadable machine identity fails candidate discovery closed', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-project-empty-machine-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  const raw = {
    id: 'source', transport: 'terminal', terminal: { adapter: 'none' },
    repos: ['server'], workDir: repo,
  };
  const { call, ctx } = await boot(t, [normalizeAgent(raw)], {}, [raw]);
  fs.writeFileSync(path.join(path.dirname(ctx.config.dbPath), 'machine-id'), 'not-a-machine-id\n');
  assert.equal((await call('PUT', '/api/projects/discovery-consent', { allow: true })).status, 200);

  const discovered = await call('GET', '/api/projects/candidates');
  assert.equal(discovered.status, 200);
  assert.deepEqual(discovered.body, {
    consent: 'yes', homeDir: os.homedir(), candidates: [],
    skipped: [{ source: 'registry', reason: 'machine-unreadable', count: 1 }],
  });
});

test('a corrupt machine identity leaves project reads and non-repository writes usable', async (t) => {
  const { call, ctx } = await boot(t, CREW, { projects: PROJECTS });
  const created = await call('POST', '/api/projects', { name: 'Repository Project', prefix: 'REP' });
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-project-repo-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', repo]);
  const machineFile = path.join(path.dirname(ctx.config.dbPath), 'machine-id');
  fs.writeFileSync(machineFile, 'not-a-machine-id\n');

  const listed = await call('GET', '/api/projects');
  assert.equal(listed.status, 200);
  assert.ok(listed.body.every(project => project.repos === null));
  const withoutRepo = await call('POST', '/api/projects', { name: 'No Repository', prefix: 'NRE' });
  assert.equal(withoutRepo.status, 201);
  assert.equal(withoutRepo.body.repos, null);
  const renamed = await call('PATCH', `/api/projects/${withoutRepo.body.id}`, { name: 'No Repository Renamed' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.name, 'No Repository Renamed');
  assert.equal((await call('POST', `/api/projects/${withoutRepo.body.id}/archive`, { archived: true })).status, 200);

  const withRepo = await call('POST', '/api/projects', { name: 'With Repository', prefix: 'WRE', repo });
  assert.equal(withRepo.status, 500);
  assert.equal(withRepo.body.error, 'machine_identity_unavailable');
  const attached = await call('POST', `/api/projects/${created.body.id}/repos`, { path: repo });
  assert.equal(attached.status, 500);
  assert.equal(attached.body.error, 'machine_identity_unavailable');
  const removed = await call('DELETE', `/api/projects/${created.body.id}/repos`, { path: repo });
  assert.equal(removed.status, 500);
  assert.equal(removed.body.error, 'machine_identity_unavailable');
  assert.equal(ctx.store.db.prepare('SELECT COUNT(*) n FROM project_repos').get().n, 0);
  assert.equal(ctx.store.db.prepare('SELECT COUNT(*) n FROM projects WHERE name = ?').get('With Repository').n, 0);
  assert.equal(fs.readFileSync(machineFile, 'utf8'), 'not-a-machine-id\n');
});

test('order ids use the greatest existing suffix, not the number of rows', async (t) => {
  const { call, ctx } = await boot(t, CREW, { projects: PROJECTS });
  for (let i = 0; i < 3; i++) await newOrder(call, { project_id: 'app' });
  ctx.store.db.prepare('DELETE FROM work_orders WHERE id = ?').run('APP-002');

  assert.equal(await newOrder(call, { project_id: 'app' }), 'APP-004');
});

test('an order-id collision is retried through the production create route', async (t) => {
  const { call, ctx } = await boot(t, CREW, { projects: PROJECTS });
  assert.equal(await newOrder(call, { project_id: 'app' }), 'APP-001');

  const realMax = ctx.store.order.maxSeqForPrefix;
  let reads = 0;
  ctx.store.order.maxSeqForPrefix = {
    get(...args) {
      reads += 1;
      return reads === 1 ? { n: 0 } : realMax.get(...args);
    },
  };
  assert.equal(await newOrder(call, { project_id: 'app' }), 'APP-002');
  assert.equal(reads, 2);
});

test('orders may stay ungrouped, reject unknown and archived projects, and read projects created after startup', async (t) => {
  const { call, ctx } = await boot(t, CREW, { projects: PROJECTS, orderPrefix: 'JOB' });
  assert.equal(await newOrder(call, {}), 'JOB-001');

  const unknown = await call('POST', '/api/orders', { title: 'unknown project', project_id: 'ghost' });
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.body.available_projects, ['app', 'docs']);

  const created = await call('POST', '/api/projects', { name: 'Runtime Project', prefix: 'RUN' });
  assert.equal(created.status, 201);
  assert.equal(await newOrder(call, { project_id: created.body.id }), 'RUN-001');
  assert.equal((await call('POST', `/api/projects/${created.body.id}/archive`, { archived: true })).status, 200);
  const archived = await call('POST', '/api/orders', {
    title: 'archived project', project_id: created.body.id,
  });
  assert.equal(archived.status, 409);
  assert.equal(archived.body.code, 'project_archived');
  assert.equal(ctx.store.order.all.all().length, 2);
});

test('without projects, creating an order keeps the configured legacy prefix', async (t) => {
  const { call } = await boot(t, CREW, { orderPrefix: 'JOB' });
  assert.equal(await newOrder(call, {}), 'JOB-001');
});

test('order detail read folds older review bodies and can answer only new comments', async (t) => {
  const { call, ctx } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
  const longLine = 'x'.repeat(150);
  const timeline = [
    { from: 'in_progress', status: 'submitted', actor: 'backend', ts: '2026-01-01T00:00:01Z', comment: '处理到：无\n档：中' },
    { from: 'in_progress', status: 'submitted', actor: 'backend', ts: '2026-01-01T00:00:02Z', comment: '处理到：C-001\n档：中\n第二版正文\n' },
    { from: 'submitted', status: 'rejected', actor: 'auditor', ts: '2026-01-01T00:00:03Z', comment: longLine },
    { from: 'submitted', status: 'rejected', actor: 'auditor', ts: '2026-01-01T00:00:04Z', comment: '退回：改两处\n原因\n' },
    { from: 'submitted', status: 'auditing', actor: 'auditor', ts: '2026-01-01T00:00:05Z', comment: '接审' },
    { from: 'auditing', status: 'accepted', actor: 'auditor', ts: '2026-01-01T00:00:06Z', comment: '已过审\n核过 diff' },
    { from: 'auditing', status: 'accepted', actor: 'auditor', ts: '2026-01-01T00:00:07Z', comment: '已过审\n第二版' },
    { from: 'auditing', status: 'closed', actor: 'auditor', ts: '2026-01-01T00:00:08Z', comment: 'v: 不做了\n因为', cancelled: true },
    { from: 'pending_restart', status: 'closed', actor: 'system', ts: '2026-01-01T00:00:09Z', comment: '重启完了\n' },
  ];
  ctx.store.db.prepare('UPDATE work_orders SET timeline = ? WHERE id = ?').run(JSON.stringify(timeline), id);
  const log = detail => call('POST', `/api/orders/${id}/logs`, { agent_name: 'backend', action: 'comment', detail });
  assert.equal((await log('第一条')).status, 200);
  assert.equal((await log('第二条')).status, 200);

  const plain = (await call('GET', `/api/orders/${id}`)).body;
  assert.equal(plain.timeline.length, timeline.length);
  assert.equal(plain.timeline[0].comment, '处理到：无（旧版，加 full=1 看全文）');
  assert.equal(plain.timeline[1].comment, timeline[1].comment, 'the newest submit keeps its body');
  assert.equal(plain.timeline[2].comment, `${'x'.repeat(120)}…（旧版，加 full=1 看全文）`, 'a long line is cut at 120');
  assert.equal(plain.timeline[3].comment, timeline[3].comment, 'the newest reject keeps its body');
  assert.equal(plain.timeline[4].comment, '接审');
  assert.equal(plain.timeline[5].comment, '已过审（旧版，加 full=1 看全文）');
  assert.equal(plain.timeline[6].comment, timeline[6].comment, 'the newest pass keeps its body');
  assert.equal(plain.timeline[7].comment, timeline[7].comment, 'a void is not a pass');
  assert.equal(plain.timeline[8].comment, timeline[8].comment, 'a one-line body is not folded');
  assert.deepEqual(plain.logs.map(entry => entry.detail), ['第一条', '第二条']);
  assert.deepEqual(plain.revisions, []);
  const newest = plain.logs.at(-1).id;

  const full = (await call('GET', `/api/orders/${id}?full=1`)).body;
  assert.deepEqual(full.timeline.map(entry => entry.comment), timeline.map(entry => entry.comment));
  assert.equal(full.logs.length, 2);

  const narrowed = (await call('GET', `/api/orders/${id}?since=${newest - 1}`)).body;
  assert.deepEqual(narrowed.logs.map(entry => entry.detail), ['第二条']);
  assert.equal(narrowed.timeline[0].comment, '处理到：无（旧版，加 full=1 看全文）', 'since does not unfold');
  assert.deepEqual((await call('GET', `/api/orders/${id}?since=${newest}`)).body.logs, []);
  assert.equal((await call('GET', `/api/orders/${id}?since=abc`)).status, 400);
});

test('order writes broadcast board refresh events without archiving update hints', async (t) => {
  const { call, ctx } = await boot(t);
  const events = [];
  ctx.hub.addClient({
    write: (chunk) => { events.push(JSON.parse(chunk.replace(/^data: /, ''))); },
  });

  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
  assert.equal((await call('POST', `/api/orders/${id}/assign`, {
    assignee: 'auditor', actor: 'human',
  })).status, 200);
  assert.equal((await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'auditor', action: 'comment', detail: 'ready',
  })).status, 200);
  place(ctx, id, 'pending_restart');
  assert.equal((await call('POST', '/api/orders/restart-done', {
    actor: 'ops-person', ids: [id],
  })).status, 200);

  assert.deepEqual(events, [
    {
      type: 'order_card', order_id: id, title: 'a task', from_status: null,
      to_status: 'draft', actor: 'human', assignee: 'backend', comment: 'created',
    },
    { type: 'order_update', order_id: id, what: 'assignee' },
    { type: 'order_update', order_id: id, what: 'log' },
    {
      type: 'order_card', order_id: id, title: 'a task', from_status: 'pending_restart',
      to_status: 'closed', actor: 'ops-person', assignee: 'auditor', comment: 'closed after restart',
    },
  ]);

  const history = (await call('GET', '/api/group/history?limit=10')).body.messages;
  assert.equal(history.length, 2);
  assert.ok(history.every((message) => JSON.parse(message.metadata).type === 'order_card'));
});

test('submit and repeated rejection notify the dispatcher without order routing', async (t) => {
  const notifyUrl = 'http://notify.invalid/dispatcher-test';
  const pushes = [];
  const realFetch = global.fetch;
  global.fetch = async (input, init) => {
    if (String(input) === notifyUrl) {
      pushes.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    }
    return realFetch(input, init);
  };
  t.after(() => { global.fetch = realFetch; });
  const { call } = await boot(t, CREW, { notify: { type: 'webhook', url: notifyUrl } });
  const events = [];
  const onWake = event => { if (event.caller === 'order:dispatcher-notify') events.push(event); };
  bus.on('group:dispatch_mentions', onWake);
  t.after(() => bus.off('group:dispatch_mentions', onWake));

  const start = async (title) => {
    const id = await newOrder(call, { assignee: 'backend', title });
    assert.equal((await call('POST', `/api/orders/${id}/dispatch`, { actor: 'frontend' })).status, 200);
    assert.equal((await call('POST', `/api/orders/${id}/accept`, { actor: 'backend' })).status, 200);
    return id;
  };
  const submit = id => call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', actor: 'backend', ...deliveryNote('', { repo: '无' }),
  });

  const submitted = await start('submit notice');
  events.length = 0;
  pushes.length = 0;
  assert.equal((await submit(submitted)).status, 200);
  assert.equal((await call('POST', `/api/orders/${submitted}/accept`, { actor: 'auditor' })).status, 200);
  assert.equal((await call('POST', `/api/orders/${submitted}/unfreeze`, {
    actor: 'backend', reason: '补一处证据',
  })).status, 200);
  assert.equal((await submit(submitted)).status, 200);
  const submitEvents = events.filter(event => /交审/.test(event.content));
  assert.equal(submitEvents.length, 2);
  assert.match(submitEvents[0].content, /第一次交审/);
  assert.match(submitEvents[1].content, /第 2 次交审/);
  assert.ok(submitEvents.every(event => /backend/.test(event.content)), 'the submitter is named');
  assert.ok(submitEvents.every(event => /auditor/.test(event.content)), 'the selected gate is named');
  assert.equal(pushes.length, 3, 'only the two gate wakes and review-invalidated notice push the phone');
  assert.ok(submitEvents.every(event => !Object.hasOwn(event, 'orderRef')));
  assert.ok(submitEvents.every(event => event.to[0] === 'frontend'));

  const rejected = await start('reject notice');
  events.length = 0;
  assert.equal((await submit(rejected)).status, 200);
  for (let count = 1; count <= 4; count++) {
    assert.equal((await call('POST', `/api/orders/${rejected}/accept`, { actor: 'auditor' })).status, 200);
    const current = (await call('GET', `/api/orders/${rejected}`)).body;
    assert.equal((await call('POST', `/api/orders/${rejected}/transition`, {
      to_status: 'rejected', actor: 'auditor',
      comment: count === 3 ? `退回-${count}-${'甲'.repeat(120)}乙\n后文` : `退回-${count}\n后文`,
      audit_revision: current.audit_revision,
    })).status, 200);
    assert.equal(events.filter(event => /被退回/.test(event.content)).length, Math.max(0, count - 1));
    if (count < 4) {
      assert.equal((await call('POST', `/api/orders/${rejected}/accept`, { actor: 'backend' })).status, 200);
      assert.equal((await submit(rejected)).status, 200);
    }
  }
  const rejectEvents = events.filter(event => /被退回/.test(event.content));
  const storedRejection = (await call('GET', '/api/group/history?limit=200')).body.messages
    .filter(row => row.role === 'user' && /退回/.test(row.content) && row.content.includes(rejected));
  assert.ok(storedRejection.length > 0);
  assert.ok(storedRejection.every(row => JSON.parse(row.metadata).order_id === rejected));
  assert.match(rejectEvents[0].content, /第 2 次/);
  assert.match(rejectEvents[1].content, /第 3 次/);
  assert.match(rejectEvents[2].content, /第 4 次/);
  assert.match(rejectEvents[1].content, /退回-3/);
  assert.match(rejectEvents[1].content, /auditor/);
  assert.doesNotMatch(rejectEvents[1].content, /乙|后文/);
});

test('review and merge notices name the next action and reach the copied finisher', async (t) => {
  const workspaces = [{ id: 'main-seat', displayName: 'Wrapup' }];
  const raw = CREW.map(row => row.id === 'frontend' ? { ...row, workspace: 'main-seat' } : row);
  const { call, ctx } = await boot(t, raw.map(row => normalizeAgent(row, workspaces)), {
    deliveryFlow: { review: 'auditor', merge: 'auditor', after_merge: 'main' },
  }, { workspaces, agents: raw });
  const notices = [];
  const onWake = event => {
    if (event.caller === 'order:wake' || event.caller === 'order:dispatcher-notify') notices.push(event);
  };
  bus.on('group:dispatch_mentions', onWake);
  t.after(() => bus.off('group:dispatch_mentions', onWake));

  const start = async (title, dispatcher = 'frontend') => {
    const id = await newOrder(call, { assignee: 'backend', repo: 'server', title });
    assert.equal((await call('POST', `/api/orders/${id}/dispatch`, { actor: dispatcher })).status, 200);
    assert.equal((await call('POST', `/api/orders/${id}/accept`, { actor: 'backend' })).status, 200);
    return id;
  };
  const submit = id => call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', actor: 'backend', ...deliveryNote('', { repo: '无' }),
  });
  const takeForReview = async id => {
    assert.equal((await submit(id)).status, 200);
    assert.equal((await call('POST', `/api/orders/${id}/accept`, { actor: 'auditor' })).status, 200);
  };
  const reject = async (id, comment) => {
    const current = (await call('GET', `/api/orders/${id}`)).body;
    return call('POST', `/api/orders/${id}/transition`, {
      to_status: 'rejected', actor: 'auditor', comment,
      audit_revision: current.audit_revision,
    });
  };

  const returned = await start('next-step notices');
  notices.length = 0;
  assert.equal((await submit(returned)).status, 200);
  const gateReview = notices.find(event => event.caller === 'order:wake' && event.to[0] === 'auditor');
  const dispatcherReview = notices.find(event => event.caller === 'order:dispatcher-notify');
  assert.match(gateReview.content, /等你验收.*order_accept 接审/);
  assert.match(gateReview.content, /delivery_forced.*order_audit_pass.*order_audit_fail/);
  assert.match(dispatcherReview.content, /第一次交审了/);
  assert.match(dispatcherReview.content, /order_show.*测试改动.*order_comment.*to/);

  notices.length = 0;
  assert.equal((await call('POST', `/api/orders/${returned}/accept`, { actor: 'auditor' })).status, 200);
  assert.equal((await reject(returned, '第一轮')).status, 200);
  const assigneeReturn = notices.find(event => event.caller === 'order:wake' && event.to[0] === 'backend');
  assert.match(assigneeReturn.content, /验收未通过，已退回/);
  assert.match(assigneeReturn.content, /order_accept.*order_show.*order_advance/);

  let dispatcherReturn;
  for (let count = 2; count <= 3; count++) {
    assert.equal((await call('POST', `/api/orders/${returned}/accept`, { actor: 'backend' })).status, 200);
    assert.equal((await submit(returned)).status, 200);
    assert.equal((await call('POST', `/api/orders/${returned}/accept`, { actor: 'auditor' })).status, 200);
    notices.length = 0;
    assert.equal((await reject(returned, `第${count}轮`)).status, 200);
    if (count === 3) dispatcherReturn = notices.find(event => event.caller === 'order:dispatcher-notify');
  }
  assert.match(dispatcherReturn.content, /第 3 次被退回了/);
  assert.match(dispatcherReturn.content, /order_show.*order_pause.*order_resume.*order_comment.*to/);

  const merge = async (toStatus, linked) => {
    const id = await start(`merge-${toStatus}`);
    await takeForReview(id);
    ctx.store.db.prepare('UPDATE work_orders SET commit_hash=?,thread=? WHERE id=?')
      .run('123456789abcdef', linked ? 'merge-line' : null, id);
    notices.length = 0;
    const { audit_revision } = (await call('GET', `/api/orders/${id}`)).body;
    const transition = to_status => call('POST', `/api/orders/${id}/transition`, { to_status, actor: 'auditor', audit_revision });
    assert.equal((await transition('accepted')).status, 200);
    assert.equal(notices.some(event => /合了/.test(event.content)), false);
    assert.equal((await transition(toStatus)).status, 200);
    await flushEventLoop();
    const merged = notices.filter(event => event.caller === 'order:dispatcher-notify' && /合了/.test(event.content));
    assert.equal(merged.length, 1, 'the main window receives exactly one merge notice');
    assert.deepEqual(merged[0].to, ['frontend']);
    assert.notEqual(merged[0].orderRef?.record, true);
    const history = (await call('GET', '/api/group/history?limit=100')).body.messages;
    assert.deepEqual(history.filter(row => row.content.includes(`${id}（merge-${toStatus}）合了`))
      .map(row => row.content), [merged[0].content]);
    return merged[0];
  };
  await merge('pending_restart', true);
  await merge('closed', true);
  const mergedRestart = await merge('pending_restart', false);
  const mergedClosed = await merge('closed', false);
  for (const merged of [mergedRestart, mergedClosed]) {
    assert.deepEqual(merged.to, ['frontend']);
    assert.notEqual(merged.orderRef?.record, true);
    assert.match(merged.content, /合了，候选 123456789/);
    assert.match(merged.content, /拉最新主干.*跑全量并读汇总行.*thread_log/);
  }
  assert.match(mergedRestart.content, /要重启才生效.*order_restart_done/);
  assert.doesNotMatch(mergedClosed.content, /order_restart_done/);

  const cancelled = await start('cancelled review');
  await takeForReview(cancelled);
  notices.length = 0;
  const cancelledOrder = (await call('GET', `/api/orders/${cancelled}`)).body;
  assert.equal((await call('POST', `/api/orders/${cancelled}/transition`, {
    to_status: 'closed', actor: 'auditor', comment: '合同作废', cancelled: true,
    audit_revision: cancelledOrder.audit_revision,
  })).status, 200);
  assert.equal(notices.some(event => event.caller === 'order:dispatcher-notify' && /合了/.test(event.content)), false);

  const separatelyDispatched = await start('finisher did not dispatch', 'auditor');
  await takeForReview(separatelyDispatched);
  notices.length = 0;
  const { audit_revision } = (await call('GET', `/api/orders/${separatelyDispatched}`)).body;
  for (const to_status of ['accepted', 'closed']) {
    assert.equal((await call('POST', `/api/orders/${separatelyDispatched}/transition`, {
      to_status, actor: 'auditor', audit_revision,
    })).status, 200);
  }
  assert.deepEqual(notices.filter(event => event.caller === 'order:dispatcher-notify').map(event => event.to), [['frontend']]);

  const five = [gateReview, dispatcherReview, assigneeReturn, dispatcherReturn, mergedRestart];
  const banned = ['\u91cc\u5948', '\u67a2', '\u51ea', '~/' + 'architect', '/' + 'Users/', 'task' + '.sh'];
  for (const event of five) {
    const tools = event.content.match(/\b(?:order|thread)_[a-z_]+\b/g) || [];
    assert.ok(tools.length > 0, event.content);
    for (const tool of tools) assert.equal(McpConfig.CREW_TOOL_NAMES.includes(tool), true, tool);
    for (const word of banned) assert.equal(event.content.includes(word), false, word);
  }
});

test('a side-window dispatcher is notified through its main window', async (t) => {
  const workspaces = [
    { id: 'worker-seat', workDir: '/tmp/routes-dispatch-worker' },
    { id: 'dispatch-seat', workDir: '/tmp/routes-dispatch-owner' },
    { id: 'audit-seat', workDir: '/tmp/routes-dispatch-audit' },
  ];
  const raw = [
    { id: 'worker', workspace: 'worker-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'dispatcher', workspace: 'dispatch-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'dispatcher-side', workspace: 'dispatch-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'], side: { parent: 'dispatcher', parentThread: '派单线', branch: '派单线实现', collected: true } },
    { id: 'auditor', workspace: 'audit-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  ];
  const crew = raw.map(row => normalizeAgent(row, workspaces));
  const { call, ctx } = await boot(t, crew, {}, { workspaces, agents: raw });
  const events = [];
  const onWake = event => { if (event.caller === 'order:dispatcher-notify') events.push(event); };
  bus.on('group:dispatch_mentions', onWake);
  t.after(() => bus.off('group:dispatch_mentions', onWake));

  const id = await newOrder(call, { assignee: 'worker', repo: 'server' });
  assert.equal((await call('POST', `/api/orders/${id}/dispatch`, { actor: 'dispatcher-side' })).status, 200);
  assert.equal((await call('POST', `/api/orders/${id}/accept`, { actor: 'worker' })).status, 200);
  assert.equal((await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', actor: 'worker', ...deliveryNote('', { repo: '无' }),
  })).status, 200);

  assert.equal(events.length, 1);
  assert.deepEqual(events[0].to, ['dispatcher']);
  assert.equal(ctx.manager.get('dispatcher-side').side.collected, true, 'the collected side stays asleep');
});

test('order comments wake the responsible or named window with validation before the write', async (t) => {
  const notifyUrl = 'http://notify.invalid/comment-test';
  const pushes = [];
  const realFetch = global.fetch;
  global.fetch = async (input, init) => {
    if (String(input) === notifyUrl) {
      pushes.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    }
    return realFetch(input, init);
  };
  t.after(() => { global.fetch = realFetch; });
  const { call, ctx } = await boot(t, CREW, { notify: { type: 'webhook', url: notifyUrl } });
  const id = await newOrder(call, { assignee: 'backend' });
  assert.equal((await call('POST', `/api/orders/${id}/dispatch`, { actor: 'frontend' })).status, 200);
  assert.equal((await call('POST', `/api/orders/${id}/accept`, { actor: 'backend' })).status, 200);
  assert.equal(pushes.length, 1, 'the ordinary dispatch proves the notifier spy is live');
  pushes.length = 0;
  const events = [];
  const onWake = event => { if (event.caller === 'order:wake') events.push(event); };
  bus.on('group:dispatch_mentions', onWake);
  t.after(() => bus.off('group:dispatch_mentions', onWake));

  events.length = 0;
  assert.equal((await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'frontend', detail: `请补证据-${'甲'.repeat(120)}乙\n完整说明`,
  })).status, 200);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].to, ['backend']);
  assert.deepEqual(events[0].orderRef, { id, record: true });
  assert.equal(events[0].freshness().skip, false);
  assert.match(events[0].content, /请补证据/);
  assert.match(events[0].content, /frontend/);
  assert.match(events[0].content, /order_show/);
  assert.doesNotMatch(events[0].content, /乙|完整说明/);
  const storedComment = (await call('GET', '/api/group/history')).body.messages
    .find(row => row.content === events[0].content);
  assert.equal(JSON.parse(storedComment.metadata).order_id, id);
  place(ctx, id, 'submitted');
  assert.equal(events[0].freshness().skip, true);

  events.length = 0;
  assert.equal((await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'frontend', action: 'comment', detail: '球在验收人手上',
  })).status, 200);
  assert.deepEqual(events.map(event => event.to), [['auditor']]);
  events.length = 0;

  place(ctx, id, 'in_progress');
  assert.equal((await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'backend', action: 'comment', detail: '负责人自己写',
  })).status, 200);
  assert.equal(events.length, 0);

  place(ctx, id, 'auditing');
  assert.equal((await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'frontend', action: 'comment', detail: '点负责人', to: ['backend'],
  })).status, 200);
  assert.deepEqual(events.map(event => event.to), [['backend'], ['auditor']]);
  assert.equal(Object.hasOwn(events[0], 'freshness'), false, 'named comments never go stale with order ownership');
  assert.equal(events[1].freshness().skip, false);

  const before = ctx.store.log.byOrder.all(id).length;
  const unknown = await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'frontend', action: 'comment', detail: '不能落库', to: ['没有这只鼠'],
  });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /没有这只鼠/);
  assert.equal(ctx.store.log.byOrder.all(id).length, before);
  for (const to of ['backend', [], ['']]) {
    assert.equal((await call('POST', `/api/orders/${id}/logs`, {
      agent_name: 'frontend', action: 'comment', detail: '坏 to', to,
    })).status, 400);
  }
  assert.equal((await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'frontend', action: 'assign', detail: '不能点名', to: ['backend'],
  })).status, 400);
  assert.equal(ctx.store.log.byOrder.all(id).length, before);

  place(ctx, id, 'in_progress');
  events.length = 0;
  assert.equal((await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'frontend', action: 'assign', detail: '不是留言不叫人',
  })).status, 200);
  assert.equal(events.length, 0);

  place(ctx, id, 'auditing');
  assert.equal((await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'frontend', action: 'comment', detail: '点自己', to: ['frontend'],
  })).status, 200);
  assert.deepEqual(events.map(event => event.to), [['auditor']]);
  events.length = 0;

  place(ctx, id, 'in_progress');
  assert.equal((await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'frontend', action: 'comment', detail: '点负责人只叫一次', to: ['backend'],
  })).status, 200);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].to, ['backend']);

  const explode = () => { throw new Error('wake failed'); };
  bus.prependListener('group:dispatch_mentions', explode);
  try {
    const logged = ctx.store.log.byOrder.all(id).length;
    assert.equal((await call('POST', `/api/orders/${id}/logs`, {
      agent_name: 'frontend', detail: '普通通知失败也落库',
    })).status, 200);
    assert.equal((await call('POST', `/api/orders/${id}/logs`, {
      agent_name: 'frontend', detail: '点名通知失败也落库', to: ['backend'],
    })).status, 200);
    assert.equal(ctx.store.log.byOrder.all(id).length, logged + 2);
  } finally {
    bus.off('group:dispatch_mentions', explode);
  }
  assert.equal(pushes.length, 0, 'regular and named comment wakes do not push the phone');
});

test('a named comment keeps an unrelated cross-line side as the exact recipient', async (t) => {
  const workspaces = [
    { id: 'worker-seat', displayName: '施工位', workDir: '/tmp/routes-comment-worker' },
    { id: 'named-seat', displayName: '点名位', workDir: '/tmp/routes-comment-named' },
  ];
  const raw = [
    { id: 'worker', workspace: 'worker-seat', displayName: '施工主窗', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'named-side', workspace: 'named-seat', displayName: '点名位 · 别线', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'],
      side: { parentThread: '别线', branch: '别线实现', collected: false } },
  ];
  const { call, ctx } = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {}, {
    workspaces, agents: raw,
  });
  const id = await newOrder(call, { assignee: 'worker', repo: 'server' });
  ctx.store.db.prepare('UPDATE work_orders SET thread=? WHERE id=?').run('主线', id);
  const events = [];
  const capture = event => { if (event.caller === 'order:wake') events.push(event); };
  bus.on('group:dispatch_mentions', capture);
  t.after(() => bus.off('group:dispatch_mentions', capture));

  const commented = await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'worker', action: 'comment', detail: '请看这条', to: ['named-side'],
  });
  assert.equal(commented.status, 200, JSON.stringify(commented.body));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].to, ['named-side']);
  assert.equal(Object.hasOwn(events[0], 'freshness'), false);
});

test('a named comment keeps a same-mouse cross-line side as the exact recipient', async (t) => {
  const workspaces = [
    { id: 'worker-seat', displayName: '施工位', workDir: '/tmp/routes-comment-worker' },
  ];
  const raw = [
    { id: 'worker', workspace: 'worker-seat', displayName: '施工主窗', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'own-side', workspace: 'worker-seat', displayName: '施工位 · 别线', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'],
      side: { parentThread: '别线', branch: '别线实现', collected: false } },
  ];
  const { call, ctx } = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {}, {
    workspaces, agents: raw,
  });
  const id = await newOrder(call, { assignee: 'worker', repo: 'server' });
  ctx.store.db.prepare('UPDATE work_orders SET thread=? WHERE id=?').run('主线', id);
  const events = [];
  const capture = event => { if (event.caller === 'order:wake') events.push(event); };
  bus.on('group:dispatch_mentions', capture);
  t.after(() => bus.off('group:dispatch_mentions', capture));

  const commented = await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'human', action: 'comment', detail: '请看这条', to: ['own-side'],
  });
  assert.equal(commented.status, 200, JSON.stringify(commented.body));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].to, ['own-side']);
  assert.equal(Object.hasOwn(events[0], 'freshness'), false);
});

test('notification self-wake checks resolve ids, aliases, display names, and same-mouse windows', async (t) => {
  const workspaces = [
    { id: 'worker-seat', displayName: '施工位', workDir: '/tmp/routes-worker-seat',
      homeIdentity: { id: 'worker-home', name: '施工鼠', aliases: ['工鼠'] } },
    { id: 'dispatch-seat', displayName: '派单位', workDir: '/tmp/routes-dispatch-seat' },
    { id: 'audit-seat', displayName: '审计位', workDir: '/tmp/routes-audit-seat' },
  ];
  const raw = [
    { id: 'worker', displayName: '施工主窗', aliases: ['worker-alias'], workspace: 'worker-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'worker-side', displayName: '施工副窗', aliases: ['worker-side-alias'], workspace: 'worker-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'], side: { parent: 'worker' } },
    { id: 'dispatcher', displayName: '派单窗', aliases: ['dispatcher-alias'], workspace: 'dispatch-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'auditor', displayName: '审计窗', workspace: 'audit-seat', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  ];
  const crew = raw.map(row => normalizeAgent(row, workspaces));
  const { call } = await boot(t, crew, {}, { workspaces, agents: raw });
  const events = [];
  const onWake = event => { if (event.caller === 'order:wake') events.push(event); };
  bus.on('group:dispatch_mentions', onWake);
  t.after(() => bus.off('group:dispatch_mentions', onWake));

  const dispatchCount = async (actor) => {
    const orderId = await newOrder(call, { assignee: 'worker', repo: 'server' });
    events.length = 0;
    assert.equal((await call('POST', `/api/orders/${orderId}/dispatch`, { actor })).status, 200);
    return events.length;
  };
  assert.equal(await dispatchCount('worker'), 0);
  assert.equal(await dispatchCount('worker-alias'), 0);
  assert.equal(await dispatchCount('施工主窗'), 0);
  assert.equal(await dispatchCount('worker-side'), 1,
    'the old notification exit keeps its window-specific suppression');

  const id = await newOrder(call, { assignee: 'worker', repo: 'server' });
  assert.equal((await call('POST', `/api/orders/${id}/dispatch`, { actor: 'dispatcher' })).status, 200);
  assert.equal((await call('POST', `/api/orders/${id}/accept`, { actor: 'worker' })).status, 200);
  const sameMouseActors = [
    'worker', 'WORKER', ' worker ', 'worker-alias', '施工主窗',
    'worker-side', 'worker-side-alias', '施工副窗',
    'worker-seat', '施工位', 'worker-home', '施工鼠', '工鼠',
  ];
  for (const actor of sameMouseActors) {
    events.length = 0;
    assert.equal((await call('POST', `/api/orders/${id}/logs`, {
      agent_name: actor, detail: `普通留言-${actor}`,
    })).status, 200);
    assert.equal(events.length, 0, `ordinary comment ${actor}`);

    assert.equal((await call('POST', `/api/orders/${id}/logs`, {
      agent_name: actor, detail: `点名留言-${actor}`, to: ['worker'],
    })).status, 200);
    assert.equal(events.length, 0, `named comment ${actor}`);

    assert.equal((await call('POST', `/api/orders/${id}/pause`, {
      actor, reason: `自己挂起-${actor}`,
    })).status, 200);
    assert.equal(events.length, 0, `pause ${actor}`);
    assert.equal((await call('POST', `/api/orders/${id}/resume`, { actor })).status, 200);
  }

  events.length = 0;
  assert.equal((await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'dispatcher', detail: '别鼠普通留言',
  })).status, 200);
  assert.equal(events.length, 1);

  events.length = 0;
  assert.equal((await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'dispatcher', detail: '别鼠点名留言', to: ['worker'],
  })).status, 200);
  assert.equal(events.length, 1);

  events.length = 0;
  assert.equal((await call('POST', `/api/orders/${id}/pause`, {
    actor: 'dispatcher', reason: '别鼠挂起',
  })).status, 200);
  assert.equal(events.length, 1);
  assert.equal(events[0].immediateInterjection, true);
});

test('multi-main workspace names suppress self-wake without hiding cross-workspace collisions', async (t) => {
  const workspaces = [
    { id: 'dual-seat', displayName: '双主位', workDir: '/tmp/routes-dual-seat',
      homeIdentity: { id: 'dual-home', name: '双主鼠', aliases: ['双鼠'] } },
    { id: 'other-seat', displayName: '别位', workDir: '/tmp/routes-other-seat',
      homeIdentity: { id: 'other-home', name: '别鼠', aliases: [] } },
    { id: 'dispatch-seat', displayName: '派单位', workDir: '/tmp/routes-dispatch-seat' },
  ];
  const raw = [
    { id: 'd1', displayName: '同名窗', aliases: ['跨鼠撞名'], workspace: 'dual-seat', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'd2', displayName: '同名窗', workspace: 'dual-seat', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'other', displayName: '别窗', aliases: ['跨鼠撞名'], workspace: 'other-seat', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'dispatcher', displayName: '派单窗', workspace: 'dispatch-seat', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  const crew = raw.map(row => normalizeAgent(row, workspaces));
  const { call } = await boot(t, crew, {}, { workspaces, agents: raw });
  const events = [];
  const onWake = event => { if (event.caller === 'order:wake') events.push(event); };
  bus.on('group:dispatch_mentions', onWake);
  t.after(() => bus.off('group:dispatch_mentions', onWake));

  const id = await newOrder(call, { assignee: 'd2' });
  assert.equal((await call('POST', `/api/orders/${id}/dispatch`, { actor: 'dispatcher' })).status, 200);
  assert.equal((await call('POST', `/api/orders/${id}/accept`, { actor: 'd2' })).status, 200);

  for (const actor of ['双主位', '同名窗', '双主鼠', '双鼠']) {
    events.length = 0;
    assert.equal((await call('POST', `/api/orders/${id}/logs`, {
      agent_name: actor, detail: `普通留言-${actor}`,
    })).status, 200);
    assert.equal(events.length, 0, `ordinary comment ${actor}`);

    assert.equal((await call('POST', `/api/orders/${id}/logs`, {
      agent_name: actor, detail: `点名留言-${actor}`, to: ['d2'],
    })).status, 200);
    assert.equal(events.length, 0, `named comment ${actor}`);

    assert.equal((await call('POST', `/api/orders/${id}/pause`, {
      actor, reason: `自己挂起-${actor}`,
    })).status, 200);
    assert.equal(events.length, 0, `pause ${actor}`);
    assert.equal((await call('POST', `/api/orders/${id}/resume`, { actor })).status, 200);
  }

  events.length = 0;
  assert.equal((await call('POST', `/api/orders/${id}/logs`, {
    agent_name: '跨鼠撞名', detail: '跨两个工作区的名字不能猜',
  })).status, 200);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].to, ['d2']);

  events.length = 0;
  assert.equal((await call('POST', `/api/orders/${id}/logs`, {
    agent_name: 'other', detail: '点同鼠另一窗只叫一次', to: ['d1'],
  })).status, 200);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].to, ['d1']);
});

test('pausing wakes the current owner with an immediate fresh stop notice', async (t) => {
  const { call, ctx } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', title: '先停下这张单' });
  assert.equal((await call('POST', `/api/orders/${id}/dispatch`, { actor: 'frontend' })).status, 200);
  assert.equal((await call('POST', `/api/orders/${id}/accept`, { actor: 'backend' })).status, 200);
  const events = [];
  const onWake = event => { if (event.immediateInterjection) events.push(event); };
  bus.on('group:dispatch_mentions', onWake);
  t.after(() => bus.off('group:dispatch_mentions', onWake));

  const paused = await call('POST', `/api/orders/${id}/pause`, {
    actor: 'frontend', reason: '理由-挂起-7Q3\n后文',
  });
  assert.equal(paused.status, 200);
  assert.equal(events.length, 1);
  const stop = events[0];
  assert.deepEqual(stop.to, ['backend']);
  assert.deepEqual(stop.orderRef, { id, record: true });
  assert.match(stop.content, new RegExp(id));
  assert.match(stop.content, /先停下这张单/);
  assert.match(stop.content, /frontend/);
  assert.match(stop.content, /理由-挂起-7Q3/);
  assert.doesNotMatch(stop.content, /后文/);
  assert.match(stop.content, /不提交、不交审、不放回/);
  assert.equal(stop.freshness().skip, false);
  assert.equal((await call('POST', `/api/orders/${id}/resume`, { actor: 'frontend' })).status, 200);
  assert.equal(stop.freshness().skip, true, 'a stop notice queued past resume is dropped');

  events.length = 0;
  assert.equal((await call('POST', `/api/orders/${id}/pause`, {
    actor: 'frontend', reason: `${'甲'.repeat(120)}乙`,
  })).status, 200);
  assert.equal(events.length, 1);
  assert.doesNotMatch(events[0].content, /乙/);
  assert.equal((await call('POST', `/api/orders/${id}/resume`, { actor: 'frontend' })).status, 200);

  events.length = 0;
  assert.equal((await call('POST', `/api/orders/${id}/pause`, { actor: 'frontend' })).status, 200);
  assert.equal(events.length, 1);
  assert.match(events[0].content, /没写理由/);
  assert.equal((await call('POST', `/api/orders/${id}/resume`, { actor: 'frontend' })).status, 200);

  events.length = 0;
  assert.equal((await call('POST', `/api/orders/${id}/pause`, {
    actor: 'backend', reason: '自己挂',
  })).status, 200);
  assert.equal(events.length, 0, 'the same mouse is not woken');
  assert.equal((await call('POST', `/api/orders/${id}/resume`, { actor: 'backend' })).status, 200);

  place(ctx, id, 'auditing');
  events.length = 0;
  assert.equal((await call('POST', `/api/orders/${id}/pause`, {
    actor: 'frontend', reason: '等审计资料',
  })).status, 200);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].to, ['auditor']);
  assert.notDeepEqual(events[0].to, ['backend']);
});