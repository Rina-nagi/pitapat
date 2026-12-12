const { Client, StreamableHTTPClientTransport, assert, boot, build, bus, deliveryNote, destroyAllProcesses, flushEventLoop, fs, http, newOrder, normalizeAgent, once, open, os, path, place, start, test } = require('./routes-helpers.cjs');
const { homeUrl, homeThreadName } = require('./home-thread-url.cjs');


test('an order wake names itself order:wake on the dispatch bus', async (t) => {
  const bus = require('../src/lib/event-bus');
  const { call } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
  const seen = [];
  const capture = (payload) => seen.push(payload);
  bus.on('group:dispatch_mentions', capture);
  try {
    assert.equal((await call('POST', `/api/orders/${id}/dispatch`, { actor: 'human' })).status, 200);
  } finally {
    bus.off('group:dispatch_mentions', capture);
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].caller, 'order:wake');
  assert.deepEqual(seen[0].orderRef, { id, record: true }, 'the order id travels as a field, not text to grep');
});

test('an order-bearing @ wires through to a fresh side window (generic build)', async (t) => {
  const bus = require('../src/lib/event-bus');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mou298-e2e-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  // 假脑子只需要把 stdin 原样写回 stdout（原来用 /bin/cat）；node 两边都起得来。
  const echo = path.join(workDir, 'echo-stdin.cjs');
  fs.writeFileSync(echo, 'process.stdin.pipe(process.stdout);\n');
  const roster = [{
    id: 'main-w', displayName: 'main-w', transport: 'local', runner: 'exec',
    exec: { command: process.execPath, args: [echo] }, workDir, workspace: 'ws',
  }];
  const { call, ctx } = await boot(t, roster.map(normalizeAgent),
    { projects: [{ id: 'proj-a', name: 'P', prefix: 'APP' }] },
    { workspaces: [{ id: 'ws', displayName: 'WS', workDir }], agents: roster });
  ctx.store.db.prepare(
    `INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
     VALUES ('主线程','human','building','','',NULL,'proj-a','main','','')`).run();
  ctx.store.order.create.run({ id: 'APP-1', project_id: 'proj-a', title: 't', description: '',
    status: 'in_progress', assignee: 'main-w', repo: null, created_by: 't', timeline: '[]' });
  ctx.store.db.prepare('UPDATE work_orders SET thread=? WHERE id=?').run('主线程', 'APP-1');

  bus.emit('group:dispatch_mentions', {
    content: '@main-w APP-1 开工', sender: 'human', caller: 'order:wake',
    orderRef: { id: 'APP-1' },
  });
  const until = async (pred) => {
    for (let i = 0; i < 200; i++) { if (pred()) return true; await new Promise((r) => setTimeout(r, 25)); }
    return pred();
  };
  const sides = () => ctx.manager.list().filter((a) => a.side?.parent === 'main-w');
  assert.ok(await until(() => sides().length === 1), 'a side window was opened on the order thread');
  const side = sides()[0];
  assert.ok(side.side.branch.includes('主线程'), `branch names the thread, got ${side.side.branch}`);
  // The reply goes straight into the group via hub.post (assistant messages
  // don't re-emit group:post on the bus) — read it back from the store.
  const groupReplies = () => ctx.store.msg.all.all('group')
    .filter((m) => { try { return JSON.parse(m.metadata || '{}').sender === side.id; } catch { return false; } });
  assert.ok(await until(() => groupReplies().length > 0), 'the side replied in the group under its own id');
});

test('side limit GET and PUT share default, auth, persistence, and awake capacity', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'side-limit-route-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = [{
    id: 'main', displayName: 'Main', workspace: 'ws', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: path.join(root, 'ws'),
  }];
  const workspaces = [
    { id: 'ws', displayName: 'W', workDir: path.join(root, 'ws') },
    { id: 'locked', displayName: 'Locked', workDir: path.join(root, 'locked'),
      mouse: { displayName: 'Watcher', runner: 'pi',
        pi: { provider: 'anthropic', model: 'm', extensions: [], args: [] } } },
  ];
  fs.mkdirSync(workspaces[0].workDir, { recursive: true });
  fs.mkdirSync(workspaces[1].workDir, { recursive: true });
  const { call, ctx, agentsFile } = await boot(
    t, raw.map((agent) => normalizeAgent(agent, workspaces)),
    { workspaces, projects: [{ id: 'proj-a', name: 'P', prefix: 'APP' }] },
    { workspaces, agents: raw },
  );

  const listed = await call('GET', '/api/side-windows');
  assert.deepEqual(listed.body.workspaces, [{ workspace: 'ws', limit: 3, awake: 0, collectedCount: 0 }]);
  assert.deepEqual(listed.body.sides, []);
  assert.deepEqual(listed.body.queued, []);
  assert.equal((await call('PUT', '/api/workspaces/ws/side-limit', { limit: -1 })).status, 400);
  assert.equal((await call('PUT', '/api/workspaces/missing/side-limit', { limit: 1 })).status, 404);
  const locked = await call('PUT', '/api/workspaces/locked/side-limit', { limit: 1 });
  assert.equal(locked.status, 409);
  assert.equal(locked.body.code, 'locked_workspace');
  const scoped = ctx.scopedTokens.create('main');
  assert.equal((await call('PUT', '/api/workspaces/ws/side-limit', { limit: 2 }, { token: scoped })).status, 403);

  assert.deepEqual(await call('PUT', '/api/workspaces/ws/side-limit', { limit: 2 }), {
    status: 200, body: { workspace: 'ws', limit: 2, awake: 0, collectedCount: 0 },
  });
  const code = (await call('POST', '/api/phone/codes')).body.code;
  const paired = await call('POST', '/api/phone/pair', { code, name: '测试手机' }, { token: null });
  assert.equal((await call(
    'PUT', '/api/v1/workspaces/ws/side-limit', { limit: 2 }, { token: paired.body.token },
  )).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces[0].sideLimit, 2);
  const first = await call('POST', '/api/workspaces/ws/side-windows', {
    thread: '主线一', project: 'proj-a', runner: 'claude',
  });
  const second = await call('POST', '/api/workspaces/ws/side-windows', {
    thread: '主线二', project: 'proj-a', runner: 'claude',
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.deepEqual(await call('PUT', '/api/workspaces/ws/side-limit', { limit: 1 }), {
    status: 200, body: { workspace: 'ws', limit: 1, awake: 2, collectedCount: 0 },
  });
  const after = await call('GET', '/api/side-windows');
  assert.deepEqual(after.body.workspaces, [{ workspace: 'ws', limit: 1, awake: 2, collectedCount: 0 }]);
  assert.equal(after.body.sides.length, 2,
    'lowering the limit does not collect already-awake sides');
  ctx.manager.destroyAll();
  await new Promise((resolve) => setImmediate(resolve));
});


test('the assembled collect drains only the freed workspace queue', async (t) => {
  // Production chain under test: manager 'state' (idle) → sides idle timer →
  // collect → onCollect(id, workspace) → dispatch.onCollected → drainEntry.
  // sideIdleMs is shortened so the collect fires promptly.
  const HomeBridge = require('../src/lib/HomeBridge');
  const workspaces = [
    { id: 'ws', displayName: 'W1', workDir: '/tmp/w1', sideLimit: 0,
      homeIdentity: { id: 'mouse-a', aliases: ['甲'] } },
    { id: 'ws2', displayName: 'W2', workDir: '/tmp/w2', sideLimit: 0,
      homeIdentity: { id: 'mouse-b', aliases: ['乙'] } },
  ];
  const roster = [
    { id: 'w-one', displayName: '甲', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp/w1',
      homeIdentity: { id: 'mouse-a', aliases: [] } },
    { id: 'w-two', displayName: '乙', workspace: 'ws2', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp/w2',
      homeIdentity: { id: 'mouse-b', aliases: [] } },
    // An already-awake side occupying ws's seat, so the queued group in ws
    // only opens once this one is collected.
    { id: 'side-ws', displayName: '甲 · 线甲', workspace: 'ws', transport: 'local',
      runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp/w1',
      homeIdentity: { id: 'mouse-a-side', aliases: [] },
      side: { parent: 'w-one', branch: '甲 · 线甲', parentThread: '线甲', collected: false } },
  ].map(row => normalizeAgent(row, workspaces));
  const homeCalls = [];
  t.mock.method(HomeBridge.prototype, 'requestData', async function (method, endpoint) {
    homeCalls.push({ method, endpoint });
    if (endpoint.startsWith('/api/orders/')) return { id: decodeURIComponent(endpoint.slice(12)), thread: '线乙' };
    if (endpoint.startsWith('/api/threads?')) return [
      { thread: '甲 · 线乙', kind: '分支', parent: '线乙', owner: 'mouse-a' },
      { thread: '乙 · 线乙', kind: '分支', parent: '线乙', owner: 'mouse-b' }];
    if (endpoint.startsWith('/api/threads/')) return { thread: '线乙', project: 'p' };
    return {};
  });
  const { ctx, call } = await boot(t, roster, { workspaces, homeBridge: { privateUrl: 'http://127.0.0.1:1' } },
    { workspaces, agents: roster });
  const dispatch = ctx.homeBridge.delivery.sideRouter;
  assert.ok(dispatch, 'the router is bound to the real delivery');
  const rec = (target, order) => ({ kind: 'group', targets: [target], windowTargets: [], mouseTargets: [target], message: {
    sender: 'server-bot', content: '派单', room: 'board-room',
    orderRef: { id: order }, attachments: [] } });
  ctx.homeBridge.delivery.receive(rec('w-one', 'APP-1'));
  ctx.homeBridge.delivery.receive(rec('w-two', 'APP-2'));
  const flush = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
  await flush();
  assert.equal(dispatch.queued().length, 2, 'both parked (sideLimit 0 everywhere)');

  // Collect the seated side through the real HTTP route → sides.collect →
  // onCollect(id, 'ws') must reach the queue layer with its workspace.
  const probes = () => homeCalls.filter((c) => c.method === 'get'
    && c.endpoint === '/api/threads/' + encodeURIComponent('线乙') + '?paged=1').length;

  const before = probes();
  const col = await call('POST', '/api/side-windows/side-ws/collect');
  assert.equal(col.status, 200);
  await flush();
  assert.equal(probes() - before, 1,
    'only ws drained (one main-thread probe) — the onCollect wiring carried the workspace');
});

test('a collect drains the earliest-parked group first even when its probe is slower', async (t) => {
  // Same workspace, one seat. line1 parked first, line2 second. The drain
  // probe (a second GET of the main thread) for line1 is deliberately slow;
  // line2's answers instantly. Earliest-parked must still take the seat.
  const HomeBridge = require('../src/lib/HomeBridge');
  const workspaces = [{ id: 'ws', displayName: 'W1', workDir: '/tmp/w1', sideLimit: 1,
    homeIdentity: { id: 'mouse-a', aliases: ['甲'] } }];
  const roster = [
    { id: 'w-one', displayName: '甲', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp/w1',
      homeIdentity: { id: 'mouse-a', aliases: [] } },
    { id: 'w-two', displayName: '乙', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp/w1',
      homeIdentity: { id: 'mouse-b', aliases: [] } },
    // An awake side holding the only seat until it is collected.
    { id: 'side-ws', displayName: '甲 · 线甲', workspace: 'ws', transport: 'local',
      runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp/w1',
      homeIdentity: { id: 'mouse-a-side', aliases: [] },
      side: { parent: 'w-one', branch: '甲 · 线甲', parentThread: '线甲', collected: false } },
  ].map(row => normalizeAgent(row, workspaces));
  const threads = { 'APP-1': '线一', 'APP-2': '线二' };
  let lineOneReads = 0;
  const homeCalls = [];
  t.mock.method(HomeBridge.prototype, 'requestData', async function (method, endpoint) {
    homeCalls.push({ method, endpoint });
    if (endpoint.startsWith('/api/orders/')) {
      return { id: decodeURIComponent(endpoint.slice(12)),
        thread: threads[decodeURIComponent(endpoint.slice(12))] || '线一' };
    }
    if (endpoint.startsWith('/api/threads/') && homeThreadName(endpoint) === '线一') {
      // The route-time read answers fast (so line1 parks first); the drain
      // re-check takes 80ms — a racing line2 drain would open first.
      lineOneReads += 1;
      if (lineOneReads > 1) await new Promise((r) => setTimeout(r, 80));
      return { thread: '线一', project: 'p' };
    }
    if (endpoint.startsWith('/api/threads/') && homeThreadName(endpoint) === '线二') return { thread: '线二', project: 'p' };
    if (endpoint.startsWith('/api/threads?')) {
      const query = homeUrl(endpoint).searchParams;
      assert.equal(query.get('kind'), '分支');
      assert.equal(query.get('owner'), 'mouse-a');
      assert.equal(query.get('limit'), '1');
      const parent = query.get('parent');
      return { threads: [{ thread: `甲 · ${parent}`, kind: '分支', parent, owner: 'mouse-a' }], nextCursor: null };
    }
    return {};
  });
  const { ctx, call } = await boot(t, roster, { workspaces, homeBridge: { privateUrl: 'http://127.0.0.1:1' } },
    { workspaces, agents: roster });
  const dispatch = ctx.homeBridge.delivery.sideRouter;
  const rec = (target, order) => ({ kind: 'group', targets: [target], windowTargets: [], mouseTargets: [target], message: {
    sender: 'server-bot', content: '派单', room: 'board-room',
    orderRef: { id: order }, attachments: [] } });
  ctx.homeBridge.delivery.receive(rec('w-one', 'APP-1'));   // parks first
  ctx.homeBridge.delivery.receive(rec('w-two', 'APP-2'));   // parks second
  const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
  await flush();
  assert.equal(dispatch.queued().length, 2,
    `both parked on the full workspace: ${JSON.stringify({ queued: dispatch.queued(), homeCalls })}`);
  assert.equal(dispatch.queued()[0].parent, 'w-one', 'line1 parked first');

  const col = await call('POST', '/api/side-windows/side-ws/collect');
  assert.equal(col.status, 200);
  await new Promise((r) => setTimeout(r, 300));
  await flush();

  const listed = await call('GET', '/api/side-windows');
  const awake = listed.body.sides.filter((s) => s.side?.collected !== true);
  assert.equal(awake.length, 1, 'only one seat — exactly one new side');
  assert.equal(awake[0].side.parentThread, '线一',
    'the earliest-parked group takes the seat even with a slower probe');
  assert.equal(dispatch.queued().length, 1, 'line2 still waits for a seat');
  assert.equal(dispatch.queued()[0].parent, 'w-two');
});

test('human topic opening creates a discussing main thread and a parentless generic side', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'human-parentless-side-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: root, sideLimit: 3 }];
  const { call, ctx } = await boot(t, [],
    { workspaces, projects: [{ id: 'p', name: 'P', prefix: 'MOU' }] },
    { workspaces, agents: [] });
  const sent = [];
  ctx.manager.sendBackgroundMessage = async (id, text) => { sent.push({ id, text }); return { text: '' }; };
  const opened = await call('POST', '/api/workspaces/ws/windows', {
    topic: '新点子', project: 'p', displayName: '请求里的名字', runner: 'claude',
  });
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  const main = ctx.store.thread.get.get('新点子');
  const branch = ctx.store.thread.get.get('阿福 · 新点子');
  assert.equal(main.status, 'discussing');
  assert.equal(main.kind, 'main');
  assert.equal(main.project, 'p');
  assert.equal(branch, undefined, 'a discussing main grows no branch — the side holds the thread');
  const options = (await call('GET', '/api/window-open-options')).body.workspaces[0];
  assert.deepEqual(options.threads, [{ name: '新点子', project: 'p' }]);
  const side = (await call('GET', '/api/side-windows')).body.sides[0];
  assert.equal(side.displayName, '阿福 · 新点子');
  assert.equal(side.side.branch, '新点子', 'the side holds the thread itself');
  assert.equal(Object.hasOwn(side.side, 'parent'), false);
});

test('both resume doors grow the branch: the reopen path and the direct resume route', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promotion-resume-routes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: root, sideLimit: 3 }];
  const raw = [
    { id: 'main-w', displayName: '阿福', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: root },
    { id: 'side-1', displayName: '阿福 · 线一', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: root,
      side: { parent: 'main-w', branch: '线一', parentThread: '线一', collected: true, resume: 'session' } },
    { id: 'side-2', displayName: '阿福 · 线二', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: root,
      side: { parent: 'main-w', branch: '线二', parentThread: '线二', collected: true, resume: 'session' } },
  ];
  const { call, ctx } = await boot(t, raw.map((row) => normalizeAgent(row, workspaces)),
    { workspaces, projects: [{ id: 'p', name: 'P', prefix: 'MOU' }] },
    { workspaces, agents: raw });
  const sent = [];
  ctx.manager.sendBackgroundMessage = async (id, text) => { sent.push({ id, text }); return { text: '' }; };
  const ins = ctx.store.db.prepare(
    `INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
     VALUES (?, 'ws', 'building', '', '', NULL, 'p', 'main', '', ?)`);
  ins.run('线一', '阿福 · 线一');
  ins.run('线二', '阿福 · 线二');
  const branchOf = (parent) => ctx.store.db.prepare(
    "SELECT name, holder FROM threads WHERE kind='branch' AND parent=?").all(parent);

  // Door one: resuming a collected side through its own route.
  const direct = await call('POST', '/api/side-windows/side-1/resume');
  assert.equal(direct.status, 200, JSON.stringify(direct.body));
  assert.equal(direct.body.resumed, true);
  // Door two: reopening the thread through the openings queue, which hands the
  // collected side to the same resume.
  const reopen = await call('POST', '/api/workspaces/ws/side-windows', { thread: '线二', runner: 'claude' });
  assert.equal(reopen.status, 200, JSON.stringify(reopen.body));
  assert.equal(reopen.body.id, 'side-2');
  // 这一门不带话进来：开场由它自己发，没人接手的开场不再挂在一份没人读的返回值上。
  assert.deepEqual(sent.map((item) => item.id), ['side-1', 'side-2'],
    'each reopen door sends its own greeting');
  assert.ok(sent[1].text, 'the greeting carries the opening words');

  for (const [id, thread] of [['side-1', '线一'], ['side-2', '线二']]) {
    const branches = branchOf(thread);
    assert.equal(branches.length, 1, `${thread}: exactly one branch row`);
    const side = (await call('GET', '/api/side-windows')).body.sides.find((s) => s.id === id);
    assert.equal(side.side.branch, branches[0].name,
      `${id}: the roster row names the grown branch`);
    assert.equal(branches[0].holder, side.displayName,
      'the holder moved to the grown branch');
    assert.equal(ctx.store.db.prepare('SELECT holder FROM threads WHERE name=?').get(thread).holder,
      '', 'the main thread holder is cleared');
  }
  ctx.manager.destroyAll();
  await new Promise((resolve) => setImmediate(resolve));
});

test('the direct resume route on an archived or finished thread never grows a branch', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-no-grow-routes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: root, sideLimit: 3 }];
  const raw = [
    { id: 'main-w', displayName: '阿福', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: root },
    { id: 'side-arch', displayName: '阿福 · 归档线', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: root,
      side: { parent: 'main-w', branch: '归档线', parentThread: '归档线', collected: true, resume: 'session' } },
    { id: 'side-done', displayName: '阿福 · 完工线', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: root,
      side: { parent: 'main-w', branch: '完工线', parentThread: '完工线', collected: true, resume: 'session' } },
  ];
  const { call, ctx } = await boot(t, raw.map((row) => normalizeAgent(row, workspaces)),
    { workspaces, projects: [{ id: 'p', name: 'P', prefix: 'MOU' }] },
    { workspaces, agents: raw });
  const sent = [];
  ctx.manager.sendBackgroundMessage = async (id, text) => { sent.push({ id, text }); return { text: '' }; };
  ctx.store.db.prepare(
    `INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
     VALUES ('归档线', 'ws', 'done', '', '', NULL, 'p', 'main', '', '阿福 · 归档线')`).run();
  ctx.store.db.prepare(`UPDATE threads SET archived_at='2026-01-01' WHERE name='归档线'`).run();
  ctx.store.db.prepare(
    `INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
     VALUES ('完工线', 'ws', 'done', '', '', NULL, 'p', 'main', '', '阿福 · 完工线')`).run();
  for (const [id, thread] of [['side-arch', '归档线'], ['side-done', '完工线']]) {
    const resumed = await call('POST', `/api/side-windows/${id}/resume`);
    assert.equal(resumed.status, 200, `${thread}: ${JSON.stringify(resumed.body)}`);
    assert.equal(resumed.body.resumed, true);
    assert.equal(ctx.store.db.prepare(`SELECT COUNT(*) n FROM threads WHERE parent=?`).get(thread).n, 0,
      `${thread}: no branch row grows on a non-building thread`);
    const side = (await call('GET', '/api/side-windows')).body.sides.find((s) => s.id === id);
    assert.equal(side.side.branch, thread, `${thread}: the side keeps holding the thread`);
  }
  ctx.manager.destroyAll();
  await new Promise((resolve) => setImmediate(resolve));
});

test('no-main backend routes @mouse to its side, signs thread writes as the mouse, and opens the same identity', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'main-agent-no-main-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: root, sideLimit: 3,
    homeIdentity: { id: 'mouse-a', name: '阿福', aliases: ['福'] } }];
  const raw = [{
    id: 'old-side', displayName: '阿福 · 旧线', workspace: 'ws', transport: 'local', runner: 'exec',
    exec: { command: '/usr/bin/true' }, workDir: root,
    homeIdentity: { id: 'mouse-a-s00000001', aliases: ['阿福 · 旧线'] },
    side: { branch: '旧支', parentThread: '旧线', collected: false, resume: 'session' },
  }];
  const { call, ctx, base } = await boot(t, raw.map((row) => normalizeAgent(row, workspaces)),
    { workspaces, projects: [{ id: 'p', name: 'P', prefix: 'MOU' }], crewMcp: true },
    { workspaces, agents: raw });
  assert.equal((await call('POST', '/api/threads', {
    name: '新线', owner: 'someone', project: 'p', kind: 'main',
  })).status, 200);
  assert.equal((await call('PUT', '/api/main-agent', { workspace: 'ws' })).status, 200);
  assert.deepEqual((await call('GET', '/api/main-agent')).body,
    { workspace: 'ws', window: 'old-side', problem: null });

  const group = await call('POST', '/api/group/chat', { message: '@阿福 无主窗现场', sender: 'human' });
  assert.deepEqual(group.body.mentions, ['old-side']);

  const client = new Client({ name: 'no-main-live', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/crew`), {
    requestInit: { headers: {
      Authorization: `Bearer ${ctx.scopedTokens.create('old-side')}`,
      'X-Mousecrew-Agent': 'old-side',
    } },
  });
  await client.connect(transport);
  t.after(() => client.close());
  const logged = await client.callTool({
    name: 'thread_log', arguments: { name: '新线', what: '无主窗签名现场', no_plan_change: true },
  });
  assert.equal(logged.isError, undefined, JSON.stringify(logged));
  const thread = await call('GET', `/api/threads/${encodeURIComponent('新线')}`);
  assert.equal(thread.body.log.at(-1).who, 'mouse-a');

  const opened = await call('POST', '/api/main-agent/side-window', { thread: '新线' });
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  const listed = await call('GET', '/api/side-windows');
  const side = listed.body.sides.find((row) => row.id === opened.body.id);
  assert.equal(Object.hasOwn(side.side, 'parent'), false);
  assert.equal(side.side.parentThread, '新线');
  assert.equal(side.mouseName, '阿福');
  assert.equal(ctx.manager.get(opened.body.id).workspaceIdentity.id, 'mouse-a');
  assert.notEqual(ctx.manager.get(opened.body.id).homeIdentity.id, 'mouse-a');
  assert.deepEqual(new Set(ctx.manager.list().map(row => row.workspaceIdentity?.id).filter(Boolean)),
    new Set(['mouse-a']), 'opening a side without a main does not create a second mouse identity');
  const options = (await call('GET', '/api/window-open-options')).body.workspaces[0];
  assert.equal(options.mainWindow, null);
  assert.ok(options.threads.some((row) => row.name === '新线' && row.project === 'p'));
  assert.equal(options.recentProject, 'p');
  ctx.manager.destroyAll();
  await new Promise((resolve) => setImmediate(resolve));
});

test('a factory Companion process token sees missing main agent on all four tool routes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-companion-main-agent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const fakePi = path.join(root, 'fake-pi.js');
  fs.writeFileSync(fakePi, `const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.includes('"get_state"')) {
    process.stdout.write(JSON.stringify({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'factory-companion', isStreaming: false } }) + '\\n');
    return;
  }
  if (line.includes('"prompt"')) {
    process.stdout.write('{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"ready"}]}}\\n');
    process.stdout.write('{"type":"agent_settled"}\\n');
  }
});
`, { mode: 0o644 });
  const workspaces = [{ id: 'companion', displayName: 'Companion', workDir: root }];
  const raw = [{
    id: 'companion-window', displayName: 'Companion', workspace: 'companion', transport: 'local', runner: 'pi',
    permissions: 'ask', workDir: root, localMcp: true, kimiCu: false,
    pi: { provider: 'fixture', model: 'fixture', command: [process.execPath, fakePi], extensions: [], args: [] },
  }];
  const crewMcp = { url: 'http://127.0.0.1:1/mcp/crew' };
  const { call, ctx, base, dir, spawned } = await boot(
    t, raw.map((agent) => normalizeAgent(agent, workspaces, { crewMcp })),
    { workspaces, crewMcp }, { workspaces, agents: raw },
  );
  assert.deepEqual(await call('GET', '/api/main-agent'), {
    status: 200, body: { workspace: null, window: null, problem: 'missing' },
  });
  assert.equal((await call('POST', '/api/agent/companion-window/chat', { message: 'start process token' })).status, 200);
  let configFile = null;
  for (let attempt = 0; attempt < 100 && !configFile; attempt += 1) {
    const mcpRoot = path.join(dir, 'mcp');
    if (fs.existsSync(mcpRoot)) {
      for (const processId of fs.readdirSync(mcpRoot)) {
        const candidate = path.join(mcpRoot, processId, 'companion-window-pi.json');
        if (fs.existsSync(candidate)) configFile = candidate;
      }
    }
    if (!configFile) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(configFile, 'the real Companion process generated its scoped MCP config');
  const generated = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const crew = generated.mcpServers?.mousecrew_crew;
  assert.ok(crew, JSON.stringify(generated));
  const requests = [
    ['GET', '/api/main-agent/brains', undefined],
    ['PUT', '/api/main-agent/workspaces/companion/brain', { brain: { runner: 'claude', provider: 'claude', model: 'sonnet' } }],
    ['POST', '/api/main-agent/side-windows', { workspace: 'companion', thread: 'T', project: 'p' }],
    ['POST', '/api/main-agent/main-windows', { workspace: 'companion', brain: { runner: 'claude', provider: 'claude', model: 'sonnet' } }],
  ];
  for (const [method, route, body] of requests) {
    const response = await fetch(base + route, {
      method, headers: { ...crew.headers, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).problem, 'missing');
  }
  await destroyAllProcesses(ctx.manager, spawned);
});

test('a real wash failure reaches a fake Pi main window and its process token completes the report through MCP', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wash-report-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const fakePi = path.join(root, 'fake-pi.js');
  fs.writeFileSync(fakePi, `const fs = require('node:fs');
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(process.env.CAPTURE, line + '\\n');
  if (line.includes('"get_state"')) {
    process.stdout.write(JSON.stringify({ type: 'response', command: 'get_state', success: true, data: { sessionId: process.env.SESSION_ID, isStreaming: false } }) + '\\n');
    return;
  }
  if (line.includes('"prompt"')) {
    process.stdout.write('{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"ready"}]}}\\n');
    process.stdout.write('{"type":"agent_settled"}\\n');
  }
});
`, { mode: 0o644 });
  const mainCapture = path.join(root, 'main-input.jsonl');
  const frontCapture = path.join(root, 'front-input.jsonl');
  const workspaces = [
    { id: 'main-ws', displayName: 'Main', workDir: root },
    { id: 'front-ws', displayName: 'Front', workDir: root },
  ];
  const raw = [
    { id: 'main', displayName: '主鼠', workspace: 'main-ws', transport: 'local', runner: 'pi',
      permissions: 'ask', workDir: root, localMcp: true, kimiCu: false,
      pi: { provider: 'fixture', model: 'fixture', command: [process.execPath, fakePi], extensions: [], args: [],
        env: { CAPTURE: mainCapture, SESSION_ID: 'main-session' } } },
    { id: 'front', displayName: '前鼠', workspace: 'front-ws', transport: 'local', runner: 'pi',
      permissions: 'ask', workDir: root, localMcp: true, kimiCu: false,
      autoWash: { by: 'tokens', limit: 200000 },
      pi: { provider: 'fixture', model: 'fixture', command: [process.execPath, fakePi], extensions: [], args: [],
        env: { CAPTURE: frontCapture, SESSION_ID: 'front-session' } } },
  ];
  const pushes = [];
  const phonePush = { async notify(kind, windowId, displayName, text, attachments, notificationId) {
    pushes.push({ kind, windowId, displayName, text, attachments, notificationId });
    return { targets: 1, sent: 1, failed: 0 };
  } };
  const crewMcp = { url: 'http://127.0.0.1:1/mcp/crew' };
  const { call, ctx, base, dir, spawned } = await boot(
    t, raw.map(agent => normalizeAgent(agent, workspaces, { crewMcp })),
    { workspaces, crewMcp }, { workspaces, agents: raw }, { phonePush },
  );
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const value = await predicate();
      if (value) return value;
      if (Date.now() >= deadline) {
        console.error(`waitFor timed out after 10s: ${label}`);
        return null;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  assert.equal((await call('PUT', '/api/main-agent', { workspace: 'main-ws' })).status, 200);
  assert.equal((await call('POST', '/api/agent/main/chat', { message: 'start main process' })).status, 200);
  assert.equal((await call('POST', '/api/agent/front/chat', { message: 'start front process' })).status, 200);

  const configFile = await waitFor(async () => {
    const mcpRoot = path.join(dir, 'mcp');
    if (!fs.existsSync(mcpRoot)) return null;
    for (const processId of fs.readdirSync(mcpRoot)) {
      const candidate = path.join(mcpRoot, processId, 'main-pi.json');
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }, 'main Pi scoped MCP config to appear');
  assert.ok(configFile, 'the running main Pi process generated its scoped MCP config');
  await waitFor(() => ctx.manager.runtime('front').status().sessionId === 'front-session',
    'front sessionId to be front-session');
  assert.equal(ctx.manager.runtime('front').status().sessionId, 'front-session');
  await waitFor(() => ctx.manager.runtime('main').status().state === 'idle'
    && ctx.manager.runtime('front').status().state === 'idle',
  'main and front to reach idle');
  assert.equal(ctx.manager.runtime('main').status().state, 'idle');
  assert.equal(ctx.manager.runtime('front').status().state, 'idle');
  pushes.length = 0;
  fs.writeFileSync(mainCapture, '');
  // The prewrite failure schedules a real fallback wash, which ends on its own outcome.
  const washOutcomes = [];
  ctx.manager.on('wash-failure:outcome', event => {
    if (event.agent === 'front') washOutcomes.push(event.phase);
  });

  ctx.manager.emit('handoff-prewrite:failure', {
    agent: 'front', sessionId: 'front-session', reason: 'prewrite_exited', detail: 'EXIT_7',
  });
  await waitFor(() => pushes.length >= 1, 'the transferred push to arrive');
  const first = await call('GET', '/api/user-notifications');
  assert.equal(first.status, 200);
  const transferred = first.body.notifications.find(row => row.kind === 'report' && row.phase === 'transferred');
  assert.ok(transferred, JSON.stringify(first.body));
  assert.equal(transferred.title, '前鼠');
  assert.match(transferred.body, /洗脸失败，已转接至主鼠处理/);
  assert.deepEqual(pushes.map(row => [row.kind, row.displayName, row.text]), [
    ['report', '前鼠', transferred.body],
  ]);
  const firstMainInput = await waitFor(() => {
    const input = fs.readFileSync(mainCapture, 'utf8');
    return input.includes(transferred.reportId) ? input : null;
  }, 'the transferred report id to reach the main capture');
  assert.ok(firstMainInput);
  assert.match(firstMainInput, new RegExp(transferred.reportId));
  assert.match(firstMainInput, /report_done/);

  assert.ok(await waitFor(() => washOutcomes.includes('failed'), 'the real fallback wash to settle'));
  assert.deepEqual(washOutcomes, ['failed']);
  await waitFor(() => (fs.readFileSync(mainCapture, 'utf8')
    .match(new RegExp(transferred.reportId, 'g')) || []).length >= 2,
  'the report id to be written twice to the main capture');
  assert.equal(pushes.length, 1, 'the later wash outcome keeps the report id without another transfer push');
  const laterMainInput = fs.readFileSync(mainCapture, 'utf8');
  assert.equal((laterMainInput.match(new RegExp(transferred.reportId, 'g')) || []).length, 2);
  assert.match(laterMainInput, /自己写交接也没成/);

  const generated = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const crew = generated.mcpServers?.mousecrew_crew;
  assert.ok(crew, JSON.stringify(generated));
  const client = new Client({ name: 'wash-report-live', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/crew`), {
    requestInit: { headers: crew.headers },
  });
  await client.connect(transport);
  t.after(() => client.close());
  const done = await client.callTool({
    name: 'report_done', arguments: { id: transferred.reportId, resolution: '处理-换了脑子-7Q3' },
  });
  assert.equal(done.isError, undefined, JSON.stringify(done));
  const doneBody = JSON.parse(done.content[0].text);
  assert.equal(doneBody.report.id, transferred.reportId);
  assert.equal(doneBody.report.resolution, '处理-换了脑子-7Q3');
  assert.deepEqual(doneBody.delivered, { desktop: 1, phones: 1 });
  assert.equal(pushes.length, 2);
  assert.match(pushes[1].text, /洗脸失败，主鼠已处理：处理-换了脑子-7Q3/);
  const after = await call('GET', '/api/user-notifications');
  assert.ok(after.body.notifications.some(row => row.reportId === transferred.reportId
    && row.phase === 'handled' && row.body === pushes[1].text));

  const duplicate = await client.callTool({
    name: 'report_done', arguments: { id: transferred.reportId, resolution: '不该再推' },
  });
  assert.equal(duplicate.isError, true, JSON.stringify(duplicate));
  assert.match(duplicate.content[0].text, /已经标过了/);
  assert.equal(pushes.length, 2);

  pushes.length = 0;
  fs.writeFileSync(mainCapture, '');
  ctx.manager.emit('gave-up', {
    agent: 'front', kind: 'watchdog', minutes: 7, tool: false,
  });
  const gaveUp = await waitFor(async () => (await call('GET', '/api/user-notifications'))
    .body.notifications.find(row => row.kind === 'report'
      && row.phase === 'transferred' && row.body.includes('卡住了救不回来')),
  'the gave-up report notification to appear');
  assert.ok(gaveUp, 'the reportMain outlet writes into the shared public notification owner');
  const gaveUpMainInput = await waitFor(() => {
    const input = fs.readFileSync(mainCapture, 'utf8');
    return input.includes(gaveUp.reportId) ? input : null;
  }, 'the gave-up report id to reach the main capture');
  assert.ok(gaveUpMainInput);
  assert.match(gaveUpMainInput, new RegExp(gaveUp.reportId));
  const gaveUpDone = await client.callTool({
    name: 'report_done', arguments: { id: gaveUp.reportId, resolution: '看门狗问题已处理' },
  });
  assert.equal(gaveUpDone.isError, undefined, JSON.stringify(gaveUpDone));
  const gaveUpBody = JSON.parse(gaveUpDone.content[0].text);
  assert.equal(gaveUpBody.report.id, gaveUp.reportId);
  assert.ok((await call('GET', '/api/user-notifications')).body.notifications.some(row => (
    row.reportId === gaveUp.reportId && row.phase === 'handled'
  )));

  const firstPrompt = firstMainInput.trim().split('\n')
    .map(line => JSON.parse(line)).find(row => row.type === 'prompt'
      && JSON.stringify(row).includes(transferred.reportId));
  assert.ok(firstPrompt);
  t.diagnostic('MOU478_EVIDENCE main_received=' + JSON.stringify(firstPrompt));
  t.diagnostic('MOU478_EVIDENCE transferred_notice=' + JSON.stringify(transferred));
  t.diagnostic('MOU478_EVIDENCE report_done=' + JSON.stringify(doneBody));

  fs.rmSync(path.join(dir, 'main-agent.json'), { force: true });
  assert.equal((await call('GET', '/api/main-agent')).body.problem, 'missing');
  pushes.length = 0;
  const mainBeforeDirect = fs.readFileSync(mainCapture, 'utf8');
  ctx.manager.emit('gave-up', {
    agent: 'front', kind: 'handshake', waited: '30 秒',
  });
  await waitFor(() => pushes.length >= 1, 'the direct push to arrive');
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].kind, 'report');
  assert.equal(pushes[0].text.includes('已转接'), false);
  assert.match(pushes[0].text, /还没设主 agent/);
  assert.equal(fs.readFileSync(mainCapture, 'utf8'), mainBeforeDirect);
  const direct = (await call('GET', '/api/user-notifications')).body.notifications
    .find(row => row.kind === 'report' && row.phase === 'direct' && row.body === pushes[0].text);
  assert.ok(direct, JSON.stringify(await call('GET', '/api/user-notifications')));
  t.diagnostic('MOU478_EVIDENCE direct_notice=' + JSON.stringify(direct));
  await destroyAllProcesses(ctx.manager, spawned);
});

test('generic main-agent settings and side-window route use live roster, local branches, and the shared queue', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'main-agent-route-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [{ id: 'ws', displayName: 'W', workDir: root, sideLimit: 1 }];
  const raw = [{
    id: 'main', displayName: '主', workspace: 'ws', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: root,
  }];
  const { call, ctx } = await boot(
    t, raw.map((agent) => normalizeAgent(agent, workspaces)),
    { workspaces, projects: [{ id: 'p', name: 'P', prefix: 'MOU' }] },
    { workspaces, agents: raw },
  );
  await call('POST', '/api/threads', { name: '灵感一', owner: 'main', project: 'p', kind: 'main' });
  await call('POST', '/api/threads', { name: '灵感二', owner: 'main', project: 'p', kind: 'main' });
  assert.deepEqual(await call('GET', '/api/main-agent'), {
    status: 200, body: { workspace: null, window: null, problem: 'missing' },
  });
  const before = ctx.store.db.prepare("SELECT count(*) AS n FROM threads WHERE kind='branch'").get().n;
  assert.equal((await call('POST', '/api/main-agent/side-window', { thread: '灵感一' })).status, 409);
  assert.equal(ctx.store.db.prepare("SELECT count(*) AS n FROM threads WHERE kind='branch'").get().n, before,
    'an unresolved main agent creates no branch');
  assert.equal((await call('PUT', '/api/main-agent', { workspace: 'gone' })).status, 400);
  assert.equal((await call('PUT', '/api/main-agent', { workspace: 'ws' })).status, 200);
  assert.deepEqual((await call('GET', '/api/main-agent')).body,
    { workspace: 'ws', window: 'main', problem: null });
  const scoped = ctx.scopedTokens.create('main');
  assert.equal((await call('PUT', '/api/main-agent', { workspace: null }, { token: scoped })).status, 403);
  const code = (await call('POST', '/api/phone/codes')).body.code;
  const phone = await call('POST', '/api/phone/pair', { code, name: '测试手机' }, { token: null });
  assert.equal((await call('PUT', '/api/v1/main-agent', { workspace: 'ws' }, { token: phone.body.token })).status, 200);

  const first = await call('POST', '/api/main-agent/side-window', { thread: '灵感一' });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(ctx.store.db.prepare("SELECT count(*) AS n FROM threads WHERE kind='branch' AND parent='灵感一'").get().n, 0,
    'a discussing main grows no branch — the side holds the thread');
  assert.equal(ctx.manager.get(first.body.id).side.branch, '灵感一', 'the side holds the thread itself');
  const repeated = await call('POST', '/api/main-agent/side-window', { thread: '灵感一' });
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.id, first.body.id);
  const second = await call('POST', '/api/main-agent/side-window', { thread: '灵感二' });
  assert.equal(second.status, 202, JSON.stringify(second.body));
  assert.deepEqual((await call('GET', '/api/side-windows')).body.queued.map(({ parent, thread, count }) => (
    { parent, thread, count }
  )), [{ parent: 'main', thread: '灵感二', count: 0 }]);
  await flushEventLoop();
  const collected = await call('POST', `/api/side-windows/${first.body.id}/collect`);
  assert.equal(collected.status, 200);
  for (let i = 0; i < 20; i += 1) await flushEventLoop();
  const afterCollect = (await call('GET', '/api/side-windows')).body;
  assert.equal(afterCollect.queued.length, 0);
  assert.equal(afterCollect.sides.some((side) => side.id === first.body.id), false, 'a collected side leaves the plain list');
  assert.equal((await call('GET', `/api/side-windows?ids=${first.body.id}`)).body.sides[0].side.collected, true);
  assert.equal(afterCollect.sides.find((side) => side.side.parentThread === '灵感二').side.collected, false,
    'freeing the first seat opens the request-only row');
});

for (const [name, review, merge, reviewerActor, mergerActor, end] of [
  ['main handles all', 'main', 'main', 'main', 'main', 'closed'],
  ['independent review', 'audit-seat', 'audit-seat', 'auditor', 'auditor', 'pending_restart'],
  ['user reviews', 'user', 'main', 'user', 'main', 'closed'],
]) test(`a linked production order only ticks and collects on merge: ${name}`, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-collect-route-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const auditRoot = fs.mkdtempSync(path.join(root, 'audit-'));
  const workspaces = [
    { id: 'ws', displayName: 'W', workDir: root, sideLimit: 1 },
    { id: 'audit-seat', displayName: '审计', workDir: auditRoot, sideLimit: 1 },
  ];
  const successfulRound = [
    '-e', "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('ok'));",
  ];
  const raw = [
    {
      id: 'main', displayName: '主', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: process.execPath, args: successfulRound }, workDir: root,
    },
    { id: 'auditor', displayName: '审', workspace: 'audit-seat', transport: 'local', runner: 'exec',
      exec: { command: process.execPath, args: successfulRound }, workDir: auditRoot },
    { id: 'worker', displayName: '工', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  const { call, ctx } = await boot(
    t, raw.map((agent) => normalizeAgent(agent, workspaces)),
    { deliveryFlow: false, workspaces, projects: [{ id: 'p', name: 'P', prefix: 'MOU' }] },
    { workspaces, agents: raw },
  );
  const ok = async promise => {
    const result = await promise;
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  await ok(call('PUT', '/api/main-agent', { workspace: 'ws' }));
  await ok(call('PUT', '/api/main-agent/delivery-flow', { review, merge, after_merge: 'main' }));
  await call('POST', '/api/threads', { name: '线A', owner: 'main', project: 'p', kind: 'main' });
  await call('POST', '/api/threads', { name: '线B', owner: 'main', project: 'p', kind: 'main' });

  const first = await call('POST', '/api/main-agent/side-window', { thread: '线A' });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await call('POST', '/api/main-agent/side-window', { thread: '线B' });
  assert.equal(second.status, 202, JSON.stringify(second.body));
  const before = (await call('GET', '/api/side-windows')).body;
  assert.equal(before.workspaces.find((row) => row.workspace === 'ws').limit, 1);
  assert.deepEqual(before.queued.map(({ thread }) => thread), ['线B']);
  assert.equal(before.sides.find((row) => row.id === first.body.id).side.collected, false);

  assert.equal((await call('POST', '/api/threads/线A/promote', {
    who: 'main', design_doc: 'docs/test.md', plan_items: ['交付'],
  })).status, 200);
  const made = await call('POST', '/api/orders', {
    assignee: 'worker', thread: '线A', step: 1, title: 'linked delivery', actor: 'main',
  });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const route = `/api/orders/${made.body.id}`;
  await ok(call('POST', `${route}/dispatch`, { actor: 'main' }));
  await ok(call('POST', `${route}/accept`, { actor: 'worker' }));
  await ok(call('POST', `${route}/transition`, {
    to_status: 'submitted', actor: 'worker', ...deliveryNote('', { tier: '中', repo: '无' }),
  }));
  const frozen = await ok(call('POST', `${route}/accept`, { actor: reviewerActor }));
  const rev = frozen.order.audit_revision;
  const plan = async () => (await call('GET', '/api/threads/线A')).body.plan[0];
  assert.equal((await plan()).done, false);
  for (let i = 0; i < 100; i += 1) {
    const runtime = ctx.manager.runtime(first.body.id);
    if (runtime && ((runtime.state === 'stopped' && !runtime.proc) || runtime.state === 'idle')) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const passed = await ok(call('POST', `${route}/transition`, {
    to_status: 'accepted', actor: reviewerActor, audit_revision: rev,
  }));
  assert.equal(passed.status, 'accepted');
  await flushEventLoop();
  assert.equal((await plan()).done, false, 'approval alone does not tick the main plan');
  const approved = (await call('GET', '/api/side-windows')).body;
  assert.equal(approved.sides.find(row => row.id === first.body.id).side.collected, false);
  assert.deepEqual(approved.queued.map(row => row.thread), ['线B']);

  const wraps = [];
  const send = ctx.manager.sendBackgroundMessage.bind(ctx.manager);
  ctx.manager.sendBackgroundMessage = (id, text, options) => {
    if (options?.caller === 'order:dispatcher-notify' && text.includes('合了')) wraps.push(id);
    return send(id, text, options);
  };
  const landed = await ok(call('POST', `${route}/transition`, {
    to_status: end, actor: mergerActor, audit_revision: rev,
  }));
  assert.equal(landed.status, end);
  assert.equal((await plan()).done, true, 'the merge ticks the plan');

  let after;
  for (let i = 0; i < 100; i += 1) {
    after = (await call('GET', '/api/side-windows')).body;
    const a = after.sides.find((row) => row.id === first.body.id);
    const b = after.sides.find((row) => row.side.parentThread === '线B');
    if (!a && b?.side.collected === false && after.queued.length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const openedSecond = after.sides.find((row) => row.side.parentThread === '线B');
  assert.equal(after.sides.some((row) => row.id === first.body.id), false, 'a collected side leaves the plain list');
  assert.equal((await call('GET', `/api/side-windows?ids=${first.body.id}`)).body.sides[0].side.collected, true);
  assert.equal(after.queued.length, 0);
  assert.equal(openedSecond.side.collected, false);
  assert.equal(after.workspaces.find((row) => row.workspace === 'ws').awake, 1);

  const sideLogs = (id) => ctx.logbook.query({ agent: id, limit: 100 }).entries;
  const finishedTurns = (id) => sideLogs(id).filter((entry) => (
    entry.kind === 'turn-end'
      && entry.text.includes('turn finished')
      && entry.text.includes('(source background)')
  ));
  for (let i = 0; i < 100; i += 1) {
    if (finishedTurns(openedSecond.id).length === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(finishedTurns(first.body.id).length >= 2, 'A opens and writes its collect note through successful rounds');
  assert.deepEqual(wraps, review === 'audit-seat' ? [first.body.id] : [], 'only a different merger wakes A to wrap up');
  assert.equal(finishedTurns(openedSecond.id).length, 1, 'B opens through one successful round');
  for (const id of [first.body.id, openedSecond.id]) {
    assert.equal(sideLogs(id).some((entry) => entry.level === 'error'), false,
      `${id} never takes the spawn-failure path`);
  }
});

test('self-use assembly reaches the main-agent side-window route and uses the home branch adapter', async (t) => {
  const HomeBridge = require('../src/lib/HomeBridge');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'main-agent-home-route-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [{ id: 'ws', displayName: 'W', workDir: root,
    homeIdentity: { id: 'mouse-main', name: '主', aliases: ['not-the-visible-name'] } }];
  const raw = [{
    id: 'main', displayName: '主', workspace: 'ws', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: root,
    homeIdentity: { id: 'old-main-address', aliases: ['旧主'] },
  }];
  const branches = [];
  t.mock.method(HomeBridge.prototype, 'requestData', async function (method, endpoint, body) {
    if (method === 'get' && endpoint.startsWith('/api/threads?')) return branches;
    if (method === 'post' && endpoint === '/api/threads') {
      branches.push({ name: body.thread, thread: body.thread, owner: body.owner,
        kind: body.kind, parent: body.parent, project: body.project });
      return { ok: true };
    }
    if (method === 'get' && endpoint.startsWith('/api/orders?brief=1&thread=')) return [];
    if (method === 'get' && endpoint.startsWith('/api/threads/')) {
      const name = decodeURIComponent(endpoint.slice('/api/threads/'.length));
      return branches.find((row) => row.name === name)
        || { name, thread: name, kind: '主线', project: 'p' };
    }
    return { ok: true };
  });
  const { call } = await boot(
    t, raw.map((agent) => normalizeAgent(agent, workspaces)),
    { workspaces, homeBridge: { privateUrl: 'http://127.0.0.1:1' } },
    { workspaces, agents: raw },
  );
  assert.equal((await call('PUT', '/api/main-agent', { workspace: 'ws' })).status, 200);
  const opened = await call('POST', '/api/main-agent/side-window', { thread: '家里灵感' });
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  assert.equal(branches.length, 1);
  assert.equal(branches[0].kind, '分支');
  assert.equal(branches[0].owner, 'mouse-main');
  assert.equal(branches[0].parent, '家里灵感');
  const side = (await call('GET', '/api/side-windows')).body.sides.find(row => row.id === opened.body.id);
  assert.equal(side.mouseName, '主');
});

// ---------- thread asks (APP-N, generic build) ----------

test('reply is not a scoped route — a machine token must never reach it', () => {
  const { scopedRoute } = require('../src/lib/require-token');
  const hit = scopedRoute({ method: 'POST', originalUrl: '/api/asks/1/reply' });
  assert.equal(hit, null, 'reply must stay out of SCOPED_ROUTES');
  // and the ask/close/list routes ARE scoped (the other half of the contract)
  assert.ok(scopedRoute({ method: 'POST', originalUrl: '/api/threads/t/asks' }));
  assert.ok(scopedRoute({ method: 'GET', originalUrl: '/api/asks' }));
  assert.ok(scopedRoute({ method: 'POST', originalUrl: '/api/asks/1/close' }));
});

test('the asks board: ask/list/reply/close end to end over HTTP', async (t) => {
  const roster = [
    { id: 'main-1', displayName: '主', workspace: 'ws-main', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp/w1', homeIdentity: { id: 'main-mouse', aliases: [] } },
    { id: 'win-a', displayName: '甲', workspace: 'ws1', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp/w1', homeIdentity: { id: 'mouse-a', aliases: [] } },
    { id: 'win-b', displayName: '乙', workspace: 'ws1', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp/w2', homeIdentity: { id: 'mouse-b', aliases: [] } },
  ].map(normalizeAgent);
  const workspaces = [
    { id: 'ws-main', displayName: 'M', workDir: '/tmp/w1' },
    { id: 'ws1', displayName: 'W1', workDir: '/tmp/w1' },
  ];
  const { ctx, call, dir } = await boot(t, roster,
    { workspaces, projects: [{ id: 'proj-a', name: 'P', prefix: 'MOU' }] },
    { workspaces, agents: roster });
  const scoped = ctx.scopedTokens.create('win-a');
  const scopedB = ctx.scopedTokens.create('win-b');
  fs.writeFileSync(path.join(dir, 'main-agent.json'), JSON.stringify({ workspace: 'ws-main' }));
  const dms = [];
  const origSend = ctx.manager.sendBackgroundMessage.bind(ctx.manager);
  ctx.manager.sendBackgroundMessage = (id, msg, opts) => { dms.push({ id, msg }); return { ok: true }; };

  const made = await call('POST', '/api/threads', { name: '线甲', owner: 'win-a', project: 'proj-a', kind: 'main' });
  assert.equal(made.status, 200);

  // scoped ask: a lying `who` is refused by the bodyIdentity gate; the token
  // stamps `who` when the body says the same id (or leaves it out)
  assert.equal((await call('POST', '/api/threads/' + encodeURIComponent('线甲') + '/asks',
    { who: 'someone-else', text: 'x' }, { token: scoped })).status, 403);
  const ask = await call('POST', '/api/threads/' + encodeURIComponent('线甲') + '/asks',
    { who: 'win-a', text: '要不要开？' }, { token: scoped });
  assert.equal(ask.status, 201);
  assert.equal(ask.body.ask.asked_by, 'win-a');
  assert.equal(ask.body.ask.state, 'open');
  assert.deepEqual(ask.body.undelivered, []);
  assert.equal(dms.length, 1, 'main agent got the tell');
  assert.equal(dms[0].id, 'main-1');

  // server token on an ask → 403
  assert.equal((await call('POST', '/api/threads/' + encodeURIComponent('线甲') + '/asks',
    { who: 'x', text: 'y' })).status, 403);

  // list is readable by any authenticated caller
  const list = await call('GET', '/api/asks');
  assert.equal(list.status, 200);
  assert.equal(list.body.asks.length, 1);

  // scoped token cannot reply (not in SCOPED_ROUTES); her server token can
  assert.equal((await call('POST', `/api/asks/${ask.body.ask.id}/reply`,
    { to: 'win-a', text: 'r' }, { token: scoped })).status, 403);
  const reply = await call('POST', `/api/asks/${ask.body.ask.id}/reply`,
    { to: 'win-a', cc: ['win-b'], text: '开吧' });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.ask.state, 'replied');
  assert.deepEqual(reply.body.undelivered, []);
  assert.equal(dms.length, 3);
  assert.match(dms[1].msg, /问题（甲）：要不要开？/);
  assert.match(dms[2].msg, /^抄送：这件交给了/);

  // rosterless reply target → 400
  assert.equal((await call('POST', `/api/asks/${ask.body.ask.id}/reply`,
    { to: 'ghost', text: 'x' })).status, 400);

  // close: scoped only; closed 409s
  assert.equal((await call('POST', `/api/asks/${ask.body.ask.id}/close`,
    { who: 'win-a', decision: 'x' })).status, 403);
  const closed = await call('POST', `/api/asks/${ask.body.ask.id}/close`,
    { who: 'win-b', decision: '定了' }, { token: scopedB });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.ask.state, 'closed');
  assert.equal(closed.body.order, null);
  assert.equal((await call('POST', `/api/asks/${ask.body.ask.id}/close`,
    { who: 'win-a', decision: 'again' }, { token: scoped })).status, 409);
});

test('the asks board reads the roster live: a new workspace window is a reply target immediately', async (t) => {
  // R1-1: no startup snapshot — a window created after boot is a reply target.
  const dirBase = fs.mkdtempSync(path.join(os.tmpdir(), 'asks-live-roster-'));
  const roster = [
    { id: 'main-1', displayName: '主', workspace: 'ws-main', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: path.join(dirBase, 'm'), homeIdentity: { id: 'main-mouse', aliases: [] } },
    { id: 'win-a', displayName: '甲', workspace: 'ws1', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: path.join(dirBase, 'w'), homeIdentity: { id: 'mouse-a', aliases: [] } },
  ].map(normalizeAgent);
  const workspaces = [
    { id: 'ws-main', displayName: 'M', workDir: path.join(dirBase, 'm') },
    { id: 'ws1', displayName: 'W1', workDir: path.join(dirBase, 'w') },
    { id: 'ws-new', displayName: 'New', workDir: path.join(dirBase, 'new') },
  ];
  const { ctx, call, dir } = await boot(t, roster,
    { workspaces, projects: [{ id: 'proj-a', name: 'P', prefix: 'MOU' }] },
    { workspaces, agents: roster });
  const scoped = ctx.scopedTokens.create('win-a');
  fs.writeFileSync(path.join(dir, 'main-agent.json'), JSON.stringify({ workspace: 'ws-main' }));
  ctx.manager.sendBackgroundMessage = () => ({ ok: true });

  await call('POST', '/api/threads', { name: '线甲', owner: 'win-a', project: 'proj-a', kind: 'main' });
  const ask = await call('POST', '/api/threads/' + encodeURIComponent('线甲') + '/asks',
    { who: 'win-a', text: '要不要开？' }, { token: scoped });
  assert.equal(ask.status, 201);
  assert.deepEqual(ask.body.undelivered, [], 'one main window → delivered');

  // a window lands in another workspace AFTER boot
  const created = await call('POST', '/api/workspaces/ws-new/windows', {
    displayName: '二主', runner: 'claude',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const newId = created.body.id;

  const ask2 = await call('POST', '/api/threads/' + encodeURIComponent('线甲') + '/asks',
    { who: 'win-a', text: '第二问' }, { token: scoped });
  assert.equal(ask2.status, 201);
  assert.deepEqual(ask2.body.undelivered, [], 'the configured main workspace still has one main window');

  // the new window is a valid reply target at once (startup snapshot would 400)
  const reply = await call('POST', `/api/asks/${ask2.body.ask.id}/reply`,
    { to: newId, text: '开吧' });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
});

test('the asks board keeps a legacy two-main workspace undeliverable', async (t) => {
  const dirBase = fs.mkdtempSync(path.join(os.tmpdir(), 'asks-legacy-two-main-'));
  const roster = [
    { id: 'main-1', displayName: '主一', workspace: 'ws-main', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: path.join(dirBase, 'm1'), homeIdentity: { id: 'main-1', aliases: [] } },
    { id: 'main-2', displayName: '主二', workspace: 'ws-main', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: path.join(dirBase, 'm2') },
    { id: 'win-a', displayName: '甲', workspace: 'ws1', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: path.join(dirBase, 'w'), homeIdentity: { id: 'mouse-a', aliases: [] } },
  ].map(normalizeAgent);
  const workspaces = [
    { id: 'ws-main', displayName: 'M', workDir: path.join(dirBase, 'm') },
    { id: 'ws1', displayName: 'W1', workDir: path.join(dirBase, 'w') },
  ];
  const { ctx, call, dir } = await boot(t, roster,
    { workspaces, projects: [{ id: 'proj-a', name: 'P', prefix: 'MOU' }] },
    { workspaces, agents: roster });
  const scoped = ctx.scopedTokens.create('win-a');
  fs.writeFileSync(path.join(dir, 'main-agent.json'), JSON.stringify({ workspace: 'ws-main' }));
  ctx.manager.sendBackgroundMessage = () => ({ ok: true });
  await call('POST', '/api/threads', { name: '线甲', owner: 'win-a', project: 'proj-a', kind: 'main' });
  const ask = await call('POST', '/api/threads/' + encodeURIComponent('线甲') + '/asks',
    { who: 'win-a', text: '要不要开？' }, { token: scoped });
  assert.equal(ask.status, 201);
  assert.deepEqual(ask.body.undelivered, ['main']);
});

test('needs_human PATCH translates into the asks board and reads back derived', async (t) => {
  const roster = [
    { id: 'win-a', displayName: '甲', workspace: 'ws1', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp/w1', homeIdentity: { id: 'mouse-a', aliases: [] } },
  ].map(normalizeAgent);
  const workspaces = [{ id: 'ws1', displayName: 'W1', workDir: '/tmp/w1' }];
  const { ctx, call } = await boot(t, roster,
    { workspaces, projects: [{ id: 'proj-a', name: 'P', prefix: 'MOU' }] },
    { workspaces, agents: roster });
  await call('POST', '/api/threads', { name: '线甲', owner: 'win-a', project: 'proj-a', kind: 'main' });

  const scoped = ctx.scopedTokens.create('win-a');
  const dms = [];
  ctx.manager.sendBackgroundMessage = (id, msg) => { dms.push({ id, msg }); return { ok: true }; };

  const p1 = await call('PATCH', '/api/threads/' + encodeURIComponent('线甲'),
    { field: 'needs_human', value: '等拍板一\n等拍板二' }, { token: scoped });
  assert.equal(p1.status, 200);
  assert.equal(p1.body.data.needs_human, '等拍板一\n等拍板二');
  assert.equal(p1.body.data.asks.length, 2);
  // derived readback through the thread detail
  const detail = await call('GET', '/api/threads/' + encodeURIComponent('线甲'));
  assert.equal(detail.body.needs_human, '等拍板一\n等拍板二');

  // shrink to one line → the other ask closed
  const p2 = await call('PATCH', '/api/threads/' + encodeURIComponent('线甲'),
    { field: 'needs_human', value: '等拍板二' }, { token: scoped });
  assert.equal(p2.body.data.needs_human, '等拍板二');
  assert.equal((await call('GET', '/api/asks?state=open,replied,closed')).status, 400);
  const list = await call('GET', '/api/asks?state=open,replied,closed&limit=50');
  assert.equal(list.body.asks.filter((a) => a.state === 'closed').length, 1);
});