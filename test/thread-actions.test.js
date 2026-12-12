// test/thread-actions.test.js — the five action endpoints and the space flip,
// row by row of the contract's death table, over real HTTP.
//
// Every test boots the full app on a temporary database. The vocabulary is
// enforced twice — by the route guards and by the table CHECK — so the tests
// go through the same doors a mouse does and read the same rows back.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDeliveryFlowStub } = require('./delivery-flow-stub.cjs');
const http = require('http');

const { build } = require('../src/server');
const { HINTS } = require('../src/lib/thread-rules');
const { normalizeAgent } = require('../src/config');
const { BUSY_TIMEOUT_MS } = require('../src/lib/db-connection');

const TOKEN = 'test-token';
const CREW = [
  normalizeAgent({ id: 'shu', transport: 'terminal', terminal: { adapter: 'none' } }),
  normalizeAgent({ id: 'auditor', transport: 'terminal', terminal: { adapter: 'none' } }),
];

async function boot(t, deps = {}, configOverrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-actions-'));
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }));
  fs.chmodSync(tokenFile, 0o600);
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: [] }));
  const config = {
    host: '127.0.0.1', port: 0,
    dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'),
    claudeAccountsDir: path.join(dir, 'claude-accounts'),
    projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    projects: [{ id: 'app', name: 'Fixture App', prefix: 'APP' }],
    tokenFile,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
    ...configOverrides,
  };
  const deliveryFlow = deps.deliveryFlow || createDeliveryFlowStub({
    onStamp: (order, flow) => ctx.store.order.setDeliveryFlow.run(JSON.stringify(flow), order.id),
  });
  const ctx = build({ config, agents: CREW, roster: [], agentsFile }, { ...deps, deliveryFlow });
  const server = http.createServer(ctx.app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const ownerToken = ctx.scopedTokens.create('shu');
  const call = async (method, route, body, options = {}) => {
    let token = Object.hasOwn(options, 'token') ? options.token : TOKEN;
    let requestBody = body;
    if (!Object.hasOwn(options, 'token')) {
      const match = route.match(/^\/api\/threads\/([^/?]+)/);
      const row = match ? ctx.store.thread.get.get(decodeURIComponent(match[1])) : null;
      if (row && ((row.space || 'public') === 'private'
          || (method === 'PATCH' && body?.field === 'space'))) {
        token = ownerToken;
        if (/\/(?:promote|demote|start|tick|close|log|asks)$/.test(route) && body) {
          requestBody = { ...body, who: 'shu' };
        }
      }
    }
    const res = await fetch(base + route, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: requestBody === undefined ? undefined : JSON.stringify(requestBody),
    });
    let json = null;
    try { json = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: json };
  };
  t.after(async () => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.lifetick.stop();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { call, ctx, ownerToken };
}

const mkPublic = (call, name, extra = {}) =>
  call('POST', '/api/threads', { name, owner: 'shu', project: 'app', ...extra });
const mkPrivate = (call, name, extra = {}) =>
  call('POST', '/api/threads', { name, owner: 'shu', space: 'private', goal: 'g', next: 'n', ...extra });
const get = (call, name) => call('GET', `/api/threads/${name}`);

// ---------- create ----------

test('create: public main is discussing, branch is building, private needs goal and next', async (t) => {
  const { call } = await boot(t);
  assert.equal((await mkPublic(call, 'pub')).body.data.status, 'discussing');
  const priv = await mkPrivate(call, 'priv');
  assert.equal(priv.status, 200);
  assert.equal(priv.body.data.status, 'idea');
  assert.equal(priv.body.data.space, 'private');
  for (const missing of [{ goal: '' }, { next: '' }]) {
    const r = await call('POST', '/api/threads', { name: `p-${Math.random()}`, owner: 's', space: 'private', goal: 'g', next: 'n', ...missing });
    assert.equal(r.status, 400, JSON.stringify(missing));
  }
  const refuse = await call('POST', '/api/threads', {
    name: 'priv-bad', owner: 's', space: 'private', goal: 'g', next: 'n', project: 'x',
  });
  assert.equal(refuse.status, 400, 'private threads carry no project');
  const branch = await call('POST', '/api/threads', { name: 'b', owner: 's', kind: 'branch', parent: 'pub' });
  assert.equal(branch.status, 200);
  assert.equal(branch.body.data.status, 'building', 'a branch opens already at work');
});

test('create: a public main may open with no project and stays discussing', async (t) => {
  const { call, ctx } = await boot(t);
  for (const [name, project] of [['missing', undefined], ['empty', ''], ['blank', '   ']]) {
    const body = { name, owner: 'shu' };
    if (project !== undefined) body.project = project;
    const made = await call('POST', '/api/threads', body);
    assert.equal(made.status, 200, `${name}: ${JSON.stringify(made.body)}`);
    const row = ctx.store.thread.get.get(name);
    assert.equal(row.kind, 'main');
    assert.equal(row.status, 'discussing', `${name}: a projectless main is a discussion`);
    assert.equal(row.project, '');
  }
  // 这两句和家里服务器那份一字不差：没挂项目新开的一句、带了项目的照旧那句。
  assert.equal((await call('POST', '/api/threads', { name: 'no-project-hint', owner: 'shu' })).body.hint,
    '这条线在讨论中，还没挂项目（讨论中可以不挂）。定下方案、写好计划后用 thread_promote 升格，'
    + '升格前要挂项目（thread_set project <项目 id>，或者升格时带 project）；每次聊完改「定到哪了」（thread_set next）。');
  assert.equal((await call('POST', '/api/threads', {
    name: 'with-project-hint', owner: 'shu', project: 'app',
  })).body.hint,
  '这条线在讨论中。定下方案、写好计划后用 thread_promote 升格；每次聊完改「定到哪了」（thread_set next）。');

  // A project that is given still has to exist.
  const bad = await call('POST', '/api/threads', { name: 'bad-project', owner: 'shu', project: 'nope' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'bad_project');
});

// ---------- promote ----------

test('promote: needs design plus plan, moves discussing → building in one transaction', async (t) => {
  const { call } = await boot(t);
  await mkPublic(call, 'line', { next: '定到用方案B' });
  const noDesign = await call('POST', '/api/threads/line/promote', { who: 'shu' });
  assert.equal(noDesign.status, 400);
  assert.equal(noDesign.body.error, 'need_design');
  await call('POST', '/api/threads/line/plan', { items: ['one'] });
  const noPlan = await call('POST', '/api/threads/no-plan-line/promote', { who: 's', design_doc: 'd.md' });
  assert.equal((await mkPublic(call, 'no-plan-line')).status, 200);
  const needPlan = await call('POST', '/api/threads/no-plan-line/promote', { who: 's', design_doc: 'd.md' });
  assert.equal(needPlan.status, 400);
  assert.equal(needPlan.body.error, 'need_plan');

  const ok = await call('POST', '/api/threads/line/promote', {
    who: 'shu', design_doc: 'docs/x.md', next: '先写迁移',
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.match(ok.body.hint, /升格了/);
  const row = (await get(call, 'line')).body;
  assert.equal(row.status, 'building');
  assert.equal(row.design_doc, 'docs/x.md');
  assert.equal(row.settled, '定到用方案B', 'the discussion-time next is kept as settled');
  assert.equal(row.next, '先写迁移');
  const lastLog = row.log.at(-1);
  assert.equal(lastLog.what, '升格为施工中：方案 docs/x.md');
  assert.equal(lastLog.phase, 'building', 'the action line stamps the status it arrived at');

  // Wrong states refuse.
  assert.equal((await call('POST', '/api/threads/line/promote', { who: 's', design_doc: 'd.md' })).body.error, 'bad_state');
  await mkPrivate(call, 'pl');
  assert.equal((await call('POST', '/api/threads/pl/promote', { who: 's', design_doc: 'd.md' })).body.error, 'bad_state');
  await call('POST', '/api/threads', { name: 'br', owner: 's', kind: 'branch', parent: 'line' });
  assert.equal((await call('POST', '/api/threads/br/promote', { who: 's', design_doc: 'd.md' })).body.error, 'bad_state');
});

test('promote refuses a legacy projectless main without moving it, then accepts an explicit project', async (t) => {
  const { call, ctx } = await boot(t);
  ctx.store.thread.create.run(
    'legacy-projectless', 'shu', 'discussing', 'public', 'main', '', 'still discussing',
    null, '', '', null, '',
  );
  ctx.store.threadPlan.insert.run('legacy-projectless', 1, 0, 'work');

  const refused = await call('POST', '/api/threads/legacy-projectless/promote', {
    who: 'shu', design_doc: 'docs/design.md',
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'need_project');
  assert.match(refused.body.detail,
    /^升格要挂项目（讨论中可以不挂，地图可以没有）：带 project 再升格，或者先 thread_set project 挂上。/,
    'the refusal names promote, not creating — 家服务器同一句（C-001）');
  assert.match(refused.body.detail, /Fixture App/, 'the available projects still ride along');
  assert.equal(ctx.store.thread.get.get('legacy-projectless').status, 'discussing');
  assert.equal(ctx.store.thread.get.get('legacy-projectless').project, '');

  const promoted = await call('POST', '/api/threads/legacy-projectless/promote', {
    who: 'shu', project: 'app', design_doc: 'docs/design.md',
  });
  assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
  assert.equal(promoted.body.data.project, 'app');
  assert.equal(promoted.body.data.status, 'building');
});

// ---------- demote ----------

test('demote: building → discussing needs why and restores the settled next', async (t) => {
  const { call } = await boot(t);
  await mkPublic(call, 'line', { next: 'settled-words' });
  await call('POST', '/api/threads/line/promote', { who: 's', design_doc: 'd.md', plan_items: ['a'] });
  const noWhy = await call('POST', '/api/threads/line/demote', { who: 's' });
  assert.equal(noWhy.body.error, 'need_why');
  const ok = await call('POST', '/api/threads/line/demote', { who: 's', why: '方案要重谈' });
  assert.equal(ok.status, 200);
  const row = (await get(call, 'line')).body;
  assert.equal(row.status, 'discussing');
  assert.equal(row.next, 'settled-words', 'settled comes back as next');
  assert.equal(row.log.at(-1).phase, 'discussing');
  // The build-time log lines survive — while discussing they all show again.
  assert.ok(row.log.some((l) => l.what === '升格为施工中：方案 d.md' && l.phase === 'building'));
});

// ---------- private start / tick / close ----------

test('private actions walk idea → doing → done and refuse out of order', async (t) => {
  const { call, ctx } = await boot(t);
  await mkPrivate(call, 'mine', { next: '读代码' });
  assert.equal((await call('POST', '/api/threads/mine/tick', { who: 's' })).status, 200,
    'tick from idea both starts the thread and finishes the step');
  let row = (await get(call, 'mine')).body;
  assert.equal(row.status, 'doing');
  assert.equal(row.next, '');
  assert.equal(row.log.at(-1).what, '做完：读代码');
  assert.match((await call('GET', '/api/threads/mine')).body.hint ?? '', /$/, 'no crash without hint');

  await call('PATCH', '/api/threads/mine', { field: 'next', value: '写代码' });
  assert.equal((await call('POST', '/api/threads/mine/tick', { who: 's', note: '顺带看了一遍' })).status, 200);
  assert.equal((await get(call, 'mine')).body.log.at(-1).what, '做完：写代码（顺带看了一遍）');
  assert.equal((await call('POST', '/api/threads/mine/tick', { who: 's' })).body.error, 'no_next_step');

  assert.equal((await call('POST', '/api/threads/mine/close', { who: 's', note: '就这样' })).status, 200);
  row = (await get(call, 'mine')).body;
  assert.equal(row.status, 'done');
  assert.equal(row.log.at(-1).what, '标完成：就这样');
  assert.equal((await call('POST', '/api/threads/mine/start', { who: 's' })).body.error, 'bad_state');
  assert.equal((await call('POST', '/api/threads/mine/tick', { who: 's' })).body.error, 'bad_state');
  // Y4: every private completion path refuses, not just the convenient ones.
  assert.equal((await call('POST', '/api/threads/mine/demote', { who: 's' })).body.error, 'bad_state');
  assert.equal((await call('POST', '/api/threads/mine/promote', { who: 's' })).body.error, 'bad_state');

  // Private threads refuse the public surfaces outright.
  for (const [method, route, body] of [
    ['POST', '/api/threads/mine/plan', { items: ['x'] }],
    ['POST', '/api/threads/mine/finish', { snapshot: 'x' }],
    ['POST', '/api/threads/mine/log', { who: 's', what: 'x', check: 1, evidence: 'e' }],
  ]) {
    const r = await call(method, route, body);
    assert.equal(r.status, 400, `${method} ${route}`);
    assert.match(r.body.error, /^private_no_|^bad_state/, r.body.error);
  }
  // asks on a private thread carries private_no_asks — but only a scoped
  // token reaches the asks route at all (its machineOnly front desk, 第 6 单).
  const scoped = ctx.scopedTokens.create('shu');
  const asked = await call('POST', '/api/threads/mine/asks',
    { who: 'shu', text: 'q' }, { token: scoped });
  assert.equal(asked.status, 400);
  assert.equal(asked.body.error, 'private_no_asks');
});

// ---------- hand tick with evidence ----------

test('hand-tick only lands with evidence; order items follow the order', async (t) => {
  const { call, ctx } = await boot(t);
  await mkPublic(call, 'line');
  await call('POST', '/api/threads/line/plan', { items: ['a', 'b'] });
  await call('POST', '/api/threads/line/promote', { who: 's', design_doc: 'd.md' });

  const bare = await call('POST', '/api/threads/line/log', { who: 's', what: 'a done', check: 1 });
  assert.equal(bare.body.error, 'need_evidence');
  const ok = await call('POST', '/api/threads/line/log', { who: 's', what: 'a done', check: 1, evidence: 'commit f00' });
  assert.equal(ok.status, 200);
  const row = (await get(call, 'line')).body;
  assert.equal(row.plan[0].done, true);
  assert.equal(row.log.at(-1).what, 'a done（证据：commit f00）');

  // An item with a live order refuses both directions.
  const order = await call('POST', '/api/orders', {
    title: 'ord', assignee: 'shu', thread: 'line', step: 2, actor: 'human',
  });
  assert.equal(order.status, 200, JSON.stringify(order.body));
  assert.equal((await call('POST', '/api/threads/line/log', {
    who: 's', what: 'b done', check: 2, evidence: 'x',
  })).body.error, 'step_follows_order');
  assert.equal((await call('POST', '/api/threads/line/plan/2/uncheck', {})).body.error, 'step_follows_order');

  // Cancel the order → the item is a hand-tick candidate again.
  ctx.store.db.prepare('UPDATE work_orders SET status=?, timeline=? WHERE id=?').run(
    'closed', JSON.stringify([{ from: 'in_progress', status: 'closed', cancelled: true }]), order.body.id);
  assert.equal((await call('POST', '/api/threads/line/plan/2/check', {})).body.error, 'use_log_check');
  assert.equal((await call('POST', '/api/threads/line/log', {
    who: 's', what: 'b done', check: 2, evidence: 'by hand',
  })).status, 200);
});

// ---------- flip space ----------

test('flip space rewrites status and kind in the same update; guards refuse bad flips', async (t) => {
  const { call, ctx } = await boot(t);
  ctx.store.thread.create.run(
    'talk', 'shu', 'discussing', 'public', 'main', '', 'hmm', null, '', '', null, '',
  );
  const toPriv = await call('PATCH', '/api/threads/talk', { field: 'space', value: 'private' });
  assert.equal(toPriv.status, 200, JSON.stringify(toPriv.body));
  let row = (await get(call, 'talk')).body;
  assert.equal(row.space, 'private');
  assert.equal(row.status, 'idea');
  assert.equal(row.kind, '');

  const back = await call('PATCH', '/api/threads/talk', { field: 'space', value: 'public' });
  assert.equal(back.status, 200);
  assert.match(back.body.hint, /thread_set/);
  assert.match(back.body.hint, /project/);
  row = (await get(call, 'talk')).body;
  assert.equal(row.space, 'public');
  assert.equal(row.status, 'discussing');
  assert.equal(row.kind, 'main');

  // A thread carrying a plan refuses to leave the public world. (A building
  // thread always has a plan — promote requires one — so the flip map's
  // building→doing cell is unreachable and stays a schema-level fact.)
  await mkPublic(call, 'work', {});
  await call('POST', '/api/threads/work/plan', { items: ['x'] });
  assert.equal((await call('PATCH', '/api/threads/work', { field: 'space', value: 'private' })).status, 400);

  await mkPrivate(call, 'over');
  await call('POST', '/api/threads/over/close', { who: 's' });
  assert.equal((await call('PATCH', '/api/threads/over', { field: 'space', value: 'public' })).body.error, 'bad_state');

  // A branch cannot flip on its own.
  await call('POST', '/api/threads', { name: 'm2', owner: 's', project: 'app' });
  await call('POST', '/api/threads', { name: 'm2-branch', owner: 'shu', kind: 'branch', parent: 'm2' });
  assert.equal((await call('PATCH', '/api/threads/m2-branch', { field: 'space', value: 'private' })).status, 400);
});

test('PATCH project accepts public mains in every state and moves every branch atomically', async (t) => {
  const { call, ctx } = await boot(t);
  const made = await call('POST', '/api/projects', { name: 'Project Two', actor: 'human' });
  assert.ok([200, 201].includes(made.status), JSON.stringify(made.body));
  const project = made.body.id;

  await mkPublic(call, 'project-change');
  await call('POST', '/api/threads', {
    name: 'project-live-branch', owner: 'shu', kind: 'branch', parent: 'project-change',
  });
  await call('POST', '/api/threads', {
    name: 'project-archived-branch', owner: 'shu', kind: 'branch', parent: 'project-change',
  });
  const oldItem = ctx.store.db.prepare(
    `INSERT INTO map_items (project, parent_id, idx, text) VALUES ('app', NULL, 0, 'old') RETURNING id`,
  ).get().id;
  ctx.store.db.prepare('UPDATE threads SET map_item=? WHERE parent=?').run(oldItem, 'project-change');
  ctx.store.thread.archive.run('project-archived-branch');

  const changed = await call('PATCH', '/api/threads/project-change', { field: 'project', value: project });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  for (const name of ['project-change', 'project-live-branch', 'project-archived-branch']) {
    const row = ctx.store.thread.get.get(name);
    assert.equal(row.project, project, name);
    if (row.kind === 'branch') assert.equal(row.map_item, null, `${name} map item cleared`);
  }

  const blocked = await call('POST', '/api/projects', { name: 'Blocked Project', actor: 'human' });
  const blockedProject = blocked.body.id;
  ctx.store.db.exec(`CREATE TRIGGER fail_branch_project BEFORE UPDATE OF project ON threads
    WHEN OLD.name = 'project-live-branch' AND NEW.project = '${blockedProject}'
    BEGIN SELECT RAISE(ABORT, 'branch project failed'); END`);
  const failed = await call('PATCH', '/api/threads/project-change', {
    field: 'project', value: blockedProject,
  });
  assert.equal(failed.status, 500);
  for (const name of ['project-change', 'project-live-branch', 'project-archived-branch']) {
    assert.equal(ctx.store.thread.get.get(name).project, project, `${name} rolled back`);
  }
  ctx.store.db.exec('DROP TRIGGER fail_branch_project');

  for (const [name, prepare] of [
    ['project-building', async () => {
      await mkPublic(call, 'project-building');
      await call('POST', '/api/threads/project-building/promote', {
        who: 'shu', design_doc: 'd', plan_items: ['work'],
      });
    }],
    ['project-done', async () => {
      await mkPublic(call, 'project-done');
      await call('POST', '/api/threads/project-done/promote', {
        who: 'shu', design_doc: 'd', plan_items: ['work'],
      });
      await call('POST', '/api/threads/project-done/finish', { snapshot: 'done' });
    }],
  ]) {
    await prepare();
    const result = await call('PATCH', `/api/threads/${name}`, { field: 'project', value: project });
    assert.equal(result.status, 200, `${name}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.data.project, project);
  }
});

test('PATCH project refuses invalid owners and values without moving any row', async (t) => {
  const { call, ctx } = await boot(t);
  const made = await call('POST', '/api/projects', { name: 'Project Two', actor: 'human' });
  const project = made.body.id;
  await mkPublic(call, 'project-guards');
  await call('POST', '/api/threads', {
    name: 'project-guards-branch', owner: 'shu', kind: 'branch', parent: 'project-guards',
  });
  await mkPrivate(call, 'project-guards-private');

  for (const [name, value, error] of [
    ['project-guards-branch', project, 'bad_state'],
    ['project-guards-private', project, 'bad_state'],
    ['project-guards', '', 'need_project'],
    ['project-guards', 'missing-project', 'bad_project'],
  ]) {
    const before = ctx.store.thread.get.get(name).project;
    const refused = await call('PATCH', `/api/threads/${name}`, { field: 'project', value });
    assert.equal(refused.status, 400, name);
    assert.equal(refused.body.error, error, name);
    assert.equal(ctx.store.thread.get.get(name).project, before, `${name} unchanged`);
  }

  const item = ctx.store.db.prepare(
    `INSERT INTO map_items (project, parent_id, idx, text) VALUES ('app', NULL, 0, 'current') RETURNING id`,
  ).get().id;
  ctx.store.db.prepare('UPDATE threads SET map_item=? WHERE name=?').run(item, 'project-guards');
  const same = await call('PATCH', '/api/threads/project-guards', { field: 'project', value: 'app' });
  assert.equal(same.status, 200, 'same project is a no-op even with its current map item');
  const wrongMap = await call('PATCH', '/api/threads/project-guards', { field: 'project', value: project });
  assert.equal(wrongMap.status, 400);
  assert.equal(wrongMap.body.error, 'bad_map_item');
  assert.equal(ctx.store.thread.get.get('project-guards').project, 'app');
  assert.equal(ctx.store.thread.get.get('project-guards-branch').project, 'app');
});

// ---------- list spaces ----------

test('list spaces: public default, private asks for it, all lists both', async (t) => {
  const { call } = await boot(t);
  await mkPublic(call, 'pub1');
  await mkPrivate(call, 'priv1');
  assert.equal((await call('GET', '/api/threads')).status, 400);
  assert.deepEqual((await call('GET', '/api/threads?limit=50')).body.threads.map((x) => x.name), ['pub1']);
  assert.deepEqual((await call('GET', '/api/threads?space=private&limit=50')).body.threads.map((x) => x.name), ['priv1']);
  // 「谁能看私有」是第 6 单的门——这张不分调用方。
  assert.deepEqual((await call('GET', '/api/threads?space=all&limit=50')).body.threads.map((x) => x.name).sort(), ['priv1', 'pub1']);
  assert.equal((await call('GET', '/api/threads?space=weird&limit=50')).status, 400);
});

// ---------- branch order attach ----------

test('an order can attach to a branch plan item; work_orders.thread names the main', async (t) => {
  const { call, ctx } = await boot(t);
  await mkPublic(call, 'main-line');
  await call('POST', '/api/threads/main-line/plan', { items: ['m1'] });
  await call('POST', '/api/threads/main-line/promote', { who: 's', design_doc: 'd' });
  await call('POST', '/api/threads', { name: 'main-branch', owner: 's', kind: 'branch', parent: 'main-line' });
  await call('POST', '/api/threads/main-branch/plan', { items: ['b1', 'b2'] });

  const noStep = await call('POST', '/api/orders', { title: 'x', assignee: 'shu', thread: 'main-branch', actor: 'h' });
  assert.equal(noStep.status, 200, 'a branch without --step means the main');
  assert.equal(ctx.store.order.getById.get(noStep.body.id).thread, 'main-line',
    'work_orders.thread names the main');
  await call('POST', `/api/orders/${noStep.body.id}/transition`, { to_status: 'closed', actor: 'h', cancelled: true, comment: 'clear' });
  const made = await call('POST', '/api/orders', {
    title: 'branch work', assignee: 'shu', thread: 'main-branch', step: 2, actor: 'h',
  });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(made.body.thread, 'main-line',
    'work_orders.thread is the main name — the item lives on the branch');
  const item = ctx.store.threadPlan.get.get('main-branch', 2);
  assert.equal(item.order_id, made.body.id);
  const second = await call('POST', '/api/orders', {
    title: 'again', assignee: 'shu', thread: 'main-branch', step: 2, actor: 'h',
  });
  assert.equal(second.status, 400, 'the plan item already follows a live order');

  // closeKind reads the LAST closed entry: cancelled → reopened → closed
  // properly counts as landed, and progress shows it on the branch too.
  ctx.store.db.prepare('UPDATE work_orders SET status=?, timeline=? WHERE id=?').run(
    'closed', JSON.stringify([
      { from: 'in_progress', status: 'closed', cancelled: true },
      { from: 'closed', status: 'in_progress' },
      { from: 'auditing', status: 'closed' },
    ]), made.body.id);
  const branch = (await get(call, 'main-branch')).body;
  assert.equal(branch.plan[1].done, true, 'cancelled-then-closed properly is a landed close');
});

// ---------- real scoped-token guard on the action routes ----------

test('the action routes cross the real scoped-token guard; who is stamped, not claimed', async (t) => {
  const { call, ctx } = await boot(t);
  await mkPublic(call, 'authline', { next: 'n' });
  await call('POST', '/api/threads/authline/plan', { items: ['x'] });
  const main = ctx.scopedTokens.create('shu');
  const side = ctx.scopedTokens.create('shu-side'); // a side window's own process token
  for (const [token, who] of [[main, 'shu'], [side, 'shu-side']]) {
    for (const action of ['start', 'tick', 'promote', 'demote', 'close']) {
      // Whatever rule it lands on, a 400 means it crossed require-token and
      // reached the route itself (the guard itself only ever answers 403).
      const res = await call('POST', `/api/threads/authline/${action}`, { who }, { token });
      assert.equal(res.status, 400, `${action} crossed the guard: ${res.status}`);
      assert.match(res.body.error, /^[a-z_]+$/);
    }
  }
  // Claiming somebody else's name is refused before the route — bodyIdentity
  // stamps `who` from the token, it is not taken from the body.
  const impersonated = await call('POST', '/api/threads/authline/tick', { who: 'evil' }, { token: main });
  assert.equal(impersonated.status, 403);
  // Thread action writes are outside api v1, so a phone stops at the guard.
  const phone = ctx.phoneKeys.pair(ctx.phoneKeys.createCode().code, 'Fixture Phone').token;
  for (const action of ['start', 'tick', 'promote', 'demote', 'close']) {
    const res = await call('POST', `/api/threads/authline/${action}`, { who: 'shu' }, { token: phone });
    assert.equal(res.status, 403, `phone: ${action}`);
    assert.equal(res.body.error, 'forbidden');
  }
  const phoneCheck = await call('POST', '/api/threads/authline/plan/1/check', {}, { token: phone });
  assert.equal(phoneCheck.status, 403);
  assert.equal(phoneCheck.body.error, 'forbidden');
  // The sealed bare-check route: a mouse token is refused by the guard, the
  // server token gets the pointer to /log.
  assert.equal((await call('POST', '/api/threads/authline/plan/1/check', {}, { token: main })).status, 403);
  const server = await call('POST', '/api/threads/authline/plan/1/check', {});
  assert.equal(server.status, 400);
  assert.equal(server.body.error, 'use_log_check');
});

// ---------- plan-done wake ----------

test('finishing the last item of a building main wakes the owner once, without an order ref', async (t) => {
  const { call } = await boot(t);
  const bus = require('../src/lib/event-bus');
  const mentions = [];
  const capture = (entry) => { if (entry.caller === 'thread:plan-done') mentions.push(entry); };
  bus.on('group:dispatch_mentions', capture);
  t.after(() => bus.off('group:dispatch_mentions', capture));

  await mkPublic(call, 'wakeme');
  await call('POST', '/api/threads/wakeme/plan', { items: ['only'] });
  await call('POST', '/api/threads/wakeme/promote', { who: 's', design_doc: 'd' });
  const ok = await call('POST', '/api/threads/wakeme/log', {
    who: 'human', what: 'only done', check: 1, evidence: 'tests green',
  });
  assert.equal(ok.status, 200);
  assert.match(ok.body.hint, /计划都做完了/);
  assert.equal(mentions.length, 1, 'the owner is woken exactly once');
  assert.equal(mentions[0].orderRef, undefined,
    'no orderRef — the wake lands in the owner\'s main window, not a side');
  assert.deepEqual(mentions[0].to, ['shu']);

  // Ticking back and forth does not re-wake on every transition.
  await call('POST', '/api/threads/wakeme/plan/1/uncheck');
  await call('POST', '/api/threads/wakeme/log', {
    who: 'human', what: 'done again', check: 1, evidence: 'again',
  });
  assert.equal(mentions.length, 2, 'false → true again does wake again');

  // The owner ticking their own plan never hears the tap — but
  // a side window's tick still wakes the main window (same actor comparison
  // as the server: normalizeAgentId).
  await call('POST', '/api/threads/wakeme/plan/1/uncheck');
  await call('POST', '/api/threads/wakeme/log', {
    who: 'shu', what: 'self tick', check: 1, evidence: 'mine',
  });
  assert.equal(mentions.length, 2, 'the owner ticking their own plan does not wake themselves');
  await call('POST', '/api/threads/wakeme/plan/1/uncheck');
  await call('POST', '/api/threads/wakeme/log', {
    who: 'shu-side', what: 'side tick', check: 1, evidence: 'side did it',
  });
  assert.equal(mentions.length, 3, 'a side window ticking the main full still wakes the main window');
});


// ---------- same-surface quirks matched to the server ----------

test('PATCH space onto the current space changes nothing', async (t) => {
  const { call } = await boot(t);
  await mkPublic(call, 'stay', { next: '定' });
  await call('POST', '/api/threads/stay/plan', { items: ['a'] });
  await call('POST', '/api/threads/stay/promote', { who: 's', design_doc: 'd' });
  const same = await call('PATCH', '/api/threads/stay', { field: 'space', value: 'public' });
  assert.equal(same.status, 200, JSON.stringify(same.body));
  assert.equal(same.body.data.status, 'building', 'same-value flip is a no-op, not a reset');
  assert.equal(same.body.data.kind, 'main');
  await mkPrivate(call, 'stay-p');
  const priv = await call('PATCH', '/api/threads/stay-p', { field: 'space', value: 'private' });
  assert.equal(priv.status, 200);
  assert.equal(priv.body.data.status, 'idea');
});

test('the finish question only shows up on a building thread', async (t) => {
  const { call } = await boot(t);
  await mkPublic(call, 'talk');
  await call('POST', '/api/threads/talk/plan', { items: ['p'] });
  const ticked = await call('POST', '/api/threads/talk/log', {
    who: 's', what: 'ticked while discussing', check: 1, evidence: 'proof',
  });
  assert.equal(ticked.status, 200, JSON.stringify(ticked.body));
  // A ticked discussing thread gets the same log_discussing hint as
  // every other log answer — never the finish question (that stays
  // building-only).
  assert.equal(ticked.body.hint, HINTS.log_discussing,
    'a discussing thread that becomes full does not ask about finishing — it gets the discussing hint');
  await call('POST', '/api/threads/talk/promote', { who: 's', design_doc: 'd' });
  await call('POST', '/api/threads/talk/finish', { who: 's', snapshot: 'settled' });
  await call('POST', '/api/threads/talk/plan', { items: ['again'] });
  const again = await call('POST', '/api/threads/talk/log', {
    who: 's', what: 'done thread tick', check: 1, evidence: 'proof',
  });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.hint, null, 'a done thread does not ask about finishing either');
});

test('an order on a branch item refuses while the main is still discussing', async (t) => {
  const { call } = await boot(t);
  await mkPublic(call, 'still-talking');
  await call('POST', '/api/threads', { name: 'still-talking-br', owner: 's', kind: 'branch', parent: 'still-talking' });
  await call('POST', '/api/threads/still-talking-br/plan', { items: ['b1'] });
  const r = await call('POST', '/api/orders', { title: 'x', assignee: 'shu', thread: 'still-talking-br', step: 1, actor: 'h' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /讨论中/, 'the status door judges the main, not the building branch');
  await call('POST', '/api/threads/still-talking/plan', { items: ['m'] });
  await call('POST', '/api/threads/still-talking/promote', { who: 's', design_doc: 'd' });
  const ok = await call('POST', '/api/orders', { title: 'x', assignee: 'shu', thread: 'still-talking-br', step: 1, actor: 'h' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test('promote refuses duplicate plan items like /plan does', async (t) => {
  const { call } = await boot(t);
  await mkPublic(call, 'dup-line');
  const r = await call('POST', '/api/threads/dup-line/promote', {
    who: 's', design_doc: 'd', plan_items: ['same', 'same'],
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'plan_duplicate');
});

test('server actions require who while scoped private actions stamp their mouse', async (t) => {
  const { call } = await boot(t);
  await mkPublic(call, 'who-line');
  await call('POST', '/api/threads/who-line/plan', { items: ['a'] });
  assert.equal((await call('POST', '/api/threads/who-line/promote', { design_doc: 'd' })).body.error, 'bad_request');
  await call('POST', '/api/threads/who-line/promote', { who: 's', design_doc: 'd' });
  assert.equal((await call('POST', '/api/threads/who-line/demote', { why: 'x' })).body.error, 'bad_request');
  await mkPrivate(call, 'who-priv');
  assert.equal((await call('POST', '/api/threads/who-priv/tick', {})).status, 200);
});

test('evidence without a check is bad_request; an order-backed item refuses before evidence is judged', async (t) => {
  const { call, ctx } = await boot(t);
  await mkPublic(call, 'ev-line');
  await call('POST', '/api/threads/ev-line/plan', { items: ['a', 'b'] });
  await call('POST', '/api/threads/ev-line/promote', { who: 's', design_doc: 'd' });
  const made = await call('POST', '/api/orders', { title: 'x', assignee: 'shu', thread: 'ev-line', step: 1, actor: 'h' });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const bareEvidence = await call('POST', '/api/threads/ev-line/log', {
    who: 's', what: 'progress', no_plan_change: true, evidence: 'checkable?',
  });
  assert.equal(bareEvidence.status, 400);
  assert.equal(bareEvidence.body.error, 'bad_request', 'evidence only rides with a check');
  const empty = await call('POST', '/api/threads/ev-line/log', {
    who: 's', what: 'tick', check: 1, evidence: '',
  });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error, 'step_follows_order',
    'an item on a live order is judged before the evidence check — same order as the server');
});

// ---------- order-landed wake (the second edge) ----------

async function approveForMerge(call, orderId) {
  const route = `/api/orders/${orderId}`;
  const ok = async response => {
    const result = await response;
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  await ok(call('POST', `${route}/dispatch`, { actor: 'h' }));
  await ok(call('POST', `${route}/accept`, { actor: 'shu' }));
  await ok(call('POST', `${route}/transition`, { actor: 'shu', to_status: 'submitted',
    delivery: { tier: '中', types: ['普通'], handled_to: '无' }, comment: '交付' }));
  const { order: { audit_revision } } = await ok(call('POST', `${route}/accept`, { actor: 'auditor' }));
  await ok(call('POST', `${route}/transition`, { actor: 'auditor', to_status: 'accepted', audit_revision }));
  return audit_revision;
}

test('the last order landing wakes once — pending_restart counts as landed, closed does not wake again', async (t) => {
  const { call } = await boot(t);
  const bus = require('../src/lib/event-bus');
  const mentions = [];
  const capture = (entry) => { if (entry.caller === 'thread:plan-done') mentions.push(entry); };
  bus.on('group:dispatch_mentions', capture);
  t.after(() => bus.off('group:dispatch_mentions', capture));

  await mkPublic(call, 'orderline');
  await call('POST', '/api/threads/orderline/plan', { items: ['o1'] });
  await call('POST', '/api/threads/orderline/promote', { who: 's', design_doc: 'd' });

  // Create and attach an order to the plan item the production way.
  const made = await call('POST', '/api/orders', {
    title: 'landed work', assignee: 'shu', thread: 'orderline', step: 1, actor: 'h',
  });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const oid = made.body.id;
  const audit_revision = await approveForMerge(call, oid);
  assert.equal(mentions.length, 0, 'approval alone is not a landing');
  const pr = await call('POST', `/api/orders/${oid}/transition`,
    { to_status: 'pending_restart', actor: 'auditor', audit_revision });
  assert.equal(pr.status, 200, JSON.stringify(pr.body));
  assert.equal(mentions.length, 1, 'pending_restart already counts as landed — the plan is full');
  assert.equal(mentions[0].orderRef, undefined, 'no orderRef — the wake lands in the main window');

  // pending_restart → closed: the order was already landed before this
  // transition, so no second wake.
  const closed = await call('POST', `/api/orders/${oid}/transition`, { to_status: 'closed', actor: 'auditor' });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(mentions.length, 1, 'closed after pending_restart does not wake again');

  // A cancelled close is not a landing at all. The main must be building for
  // an order to attach (the status door judges the main, not the branch).
  await call('POST', '/api/threads', { name: 'm2', owner: 's', project: 'app' });
  await call('POST', '/api/threads/m2/plan', { items: ['p1'] });
  await call('POST', '/api/threads/m2/promote', { who: 's', design_doc: 'd' });
  await call('POST', '/api/threads', { name: 'm2-br', owner: 's', kind: 'branch', parent: 'm2' });
  await call('POST', '/api/threads/m2-br/plan', { items: ['b'] });
  const b = await call('POST', '/api/orders', { title: 'b', assignee: 'shu', thread: 'm2-br', step: 1, actor: 'h' });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const bcancel = await call('POST', `/api/orders/${b.body.id}/transition`,
    { to_status: 'closed', actor: 'h', cancelled: true, comment: 'direction changed' });
  assert.equal(bcancel.status, 200, JSON.stringify(bcancel.body));
  const br = (await get(call, 'm2-br')).body;
  assert.equal(br.plan[0].done, false, 'a cancelled close does not complete the item');
  assert.equal(mentions.length, 1, 'cancelling does not wake');
});

test('a cancelled order is not a landing: the plan stays open and nobody is woken', async (t) => {
  const { call } = await boot(t);
  const bus = require('../src/lib/event-bus');
  const mentions = [];
  const capture = (entry) => { if (entry.caller === 'thread:plan-done') mentions.push(entry); };
  bus.on('group:dispatch_mentions', capture);
  t.after(() => bus.off('group:dispatch_mentions', capture));

  await mkPublic(call, 'cancelmain');
  await call('POST', '/api/threads/cancelmain/plan', { items: ['hand', 'ordered'] });
  await call('POST', '/api/threads/cancelmain/promote', { who: 's', design_doc: 'd' });
  await call('POST', '/api/threads/cancelmain/log', { who: 's', what: 'item one', check: 1, evidence: 'e1' });
  const made = await call('POST', '/api/orders', {
    title: 'ordered item', assignee: 'shu', thread: 'cancelmain', step: 2, actor: 'h',
  });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const cancelled = await call('POST', `/api/orders/${made.body.id}/transition`,
    { to_status: 'closed', actor: 'h', cancelled: true, comment: 'direction changed' });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(mentions.length, 0, 'a cancelled close is not a landing — no wake');
  const row = (await get(call, 'cancelmain')).body;
  const planRow = row.data ?? row;
  assert.equal(planRow.plan[1].done, false, 'the cancelled item is not done');
  // The item now counts by hand: ticking it completes the plan and wakes once.
  await call('POST', '/api/threads/cancelmain/log', { who: 'other', what: 'item two', check: 2, evidence: 'e2' });
  assert.equal(mentions.length, 1, 'the manual tick after cancellation fills the plan and wakes');
});

test('a cancelled order hung on an already-full plan does not wake — progress still counts by hand ticks', async (t) => {
  const { call } = await boot(t);
  const bus = require('../src/lib/event-bus');
  const mentions = [];
  const capture = (entry) => { if (entry.caller === 'thread:plan-done') mentions.push(entry); };
  bus.on('group:dispatch_mentions', capture);
  t.after(() => bus.off('group:dispatch_mentions', capture));

  await mkPublic(call, 'cancelfull');
  await call('POST', '/api/threads/cancelfull/plan', { items: ['one', 'two'] });
  await call('POST', '/api/threads/cancelfull/promote', { who: 's', design_doc: 'd' });
  // Both items ticked by hand — the plan reads full without any order.
  await call('POST', '/api/threads/cancelfull/log', { who: 's', what: 'one', check: 1, evidence: 'e1' });
  await call('POST', '/api/threads/cancelfull/log', { who: 's', what: 'two', check: 2, evidence: 'e2' });
  const made = await call('POST', '/api/orders', {
    title: 'hung after full', assignee: 'shu', thread: 'cancelfull', step: 2, actor: 'h',
  });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  mentions.length = 0; // only the transition itself is under test
  const cancelled = await call('POST', `/api/orders/${made.body.id}/transition`,
    { to_status: 'closed', actor: 'h', cancelled: true, comment: 'dropped' });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(mentions.length, 0, 'a cancelled close never lands — nobody woken');
});

test('a second order landing on an already-full main does not wake again', async (t) => {
  const { call } = await boot(t);
  const bus = require('../src/lib/event-bus');
  const mentions = [];
  const capture = (entry) => { if (entry.caller === 'thread:plan-done') mentions.push(entry); };
  bus.on('group:dispatch_mentions', capture);
  t.after(() => bus.off('group:dispatch_mentions', capture));

  await mkPublic(call, 'fullmain');
  await call('POST', '/api/threads/fullmain/plan', { items: ['i1'] });
  await call('POST', '/api/threads/fullmain/promote', { who: 's', design_doc: 'd' });
  await call('POST', '/api/threads/fullmain/log', {
    who: 'h', what: 'i1 done', check: 1, evidence: 'ok',
  });
  assert.equal(mentions.length, 1, 'the hand tick that filled the plan wakes once');

  // Another order attached to the same main lands later. The plan was
  // already full before its transition — the edge is on the thread's
  // fullness, not on this order's landing.
  const second = await call('POST', '/api/orders', {
    title: 'after the fact', assignee: 'shu', thread: 'fullmain', actor: 'h',
  });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const tr = (to, body = {}) => call('POST', `/api/orders/${second.body.id}/transition`,
    { to_status: to, actor: 'shu', ...body });
  const audit_revision = await approveForMerge(call, second.body.id);
  assert.equal(mentions.length, 1, 'approval does not call the owner again');
  const done = await tr('pending_restart', { actor: 'auditor', audit_revision });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(mentions.length, 1, 'landing on an already-full main does not wake again');
});

// ---------- private actions must be atomic ----------

test('a private start that fails at the log line leaves no half-action', async (t) => {
  const { call, ctx } = await boot(t);
  await mkPrivate(call, 'priv-a');
  const refuse = `CREATE TRIGGER refuse_priv_log BEFORE INSERT ON thread_log
                  WHEN NEW.thread_name = 'priv-a'
                  BEGIN SELECT RAISE(ABORT, 'probe log unavailable'); END`;
  ctx.store.db.prepare('SELECT 1').get();
  ctx.store.db.exec(refuse);
  const r = await call('POST', '/api/threads/priv-a/start', { who: 's' });
  assert.ok(r.status >= 400, `the request fails: ${r.status}`);
  ctx.store.db.exec('DROP TRIGGER refuse_priv_log');
  const row = ctx.store.db.prepare(`SELECT status FROM threads WHERE name='priv-a'`).get();
  assert.equal(row.status, 'idea', 'a failed private start rolls the status back');
  const logs = ctx.store.db.prepare(`SELECT COUNT(*) n FROM thread_log WHERE thread_name='priv-a'`).get();
  assert.equal(logs.n, 0, 'no log line either');
  const ok = await call('POST', '/api/threads/priv-a/start', { who: 's' });
  assert.equal(ok.status, 200, 'after the failure the same action succeeds');
});

test('promote with an explicit project re-points the branches, archived included', async (t) => {
  const { call, ctx } = await boot(t);
  await mkPublic(call, 'projm');
  await call('POST', '/api/threads/projm/plan', { items: ['p'] });
  await call('POST', '/api/threads', { name: 'projm-br', owner: 's', kind: 'branch', parent: 'projm' });
  ctx.store.db.prepare(`INSERT INTO map_items (project, parent_id, idx, text) VALUES ('app', NULL, 0, '旧地图项')`).run();
  const item = ctx.store.db.prepare(`SELECT id FROM map_items WHERE text='旧地图项'`).get().id;
  ctx.store.db.prepare(`UPDATE threads SET archived_at='x', map_item=? WHERE name='projm-br'`).run(item);
  const mkProj = await call('POST', '/api/projects', { name: 'new-project', actor: 'h' });
  assert.ok([200, 201].includes(mkProj.status), JSON.stringify(mkProj.body));
  const pid = mkProj.body.id;
  const r = await call('POST', '/api/threads/projm/promote',
    { who: 's', project: pid, design_doc: 'd' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const br = ctx.store.db.prepare(`SELECT project, map_item FROM threads WHERE name='projm-br'`).get();
  assert.equal(br.project, pid, 'the archived branch follows the main project');
  assert.equal(br.map_item, null, 'map_item belongs to the old project and is cleared');
});

// ---------- PATCH status doors ----------

test('promoted detail folds the discussion log behind a count; ?discussion=1 reads it all back', async (t) => {
  const { call } = await boot(t);
  await mkPublic(call, 'fold');
  const l1 = await call('POST', '/api/threads/fold/log', { who: 's', what: 'idea one', no_plan_change: true });
  const l2 = await call('POST', '/api/threads/fold/log', { who: 's', what: 'idea two', no_plan_change: true });
  assert.equal(l1.status, 200, JSON.stringify(l1.body));
  assert.equal(l2.status, 200, JSON.stringify(l2.body));
  await call('POST', '/api/threads/fold/plan', { items: ['work'] });
  await call('POST', '/api/threads/fold/promote', { who: 's', design_doc: 'd.md' });
  const l3 = await call('POST', '/api/threads/fold/log', { who: 's', what: 'building line', no_plan_change: true });
  assert.equal(l3.status, 200, JSON.stringify(l3.body));

  const building = await call('GET', '/api/threads/fold');
  assert.equal(building.status, 200);
  const data = building.body.data ?? building.body;
  // The discussion period folds behind the card: its lines are not in `log`,
  // only counted.
  assert.equal(data.discussion_log_count, 2, 'two pre-promote lines fold behind the count');
  assert.deepEqual(data.log.map((l) => l.what), ['升格为施工中：方案 d.md', 'building line'],
    'log shows the post-discussion period only');
  assert.equal(data.log[0].phase, 'building', 'the promote line stamps its arrival phase');
  assert.equal(data.settled !== undefined, true, 'detail carries settled');
  // ?discussion=1 gives the folded lines back, in order.
  const withDiscussion = await call('GET', '/api/threads/fold?discussion=1');
  assert.deepEqual((withDiscussion.body.data ?? withDiscussion.body).discussion_log.map((l) => l.what), ['idea one', 'idea two'],
    'discussion lines read back complete and in order');
});

test('PATCH needs_human on a private thread refuses without taking the process down', async (t) => {
  // thread-asks' replacePending throws private_no_asks from inside the async
  // handler — an unguarded throw used to be an unhandled rejection that killed
  // the backend outright.
  const { call, ctx } = await boot(t);
  await mkPrivate(call, 'priv-nh');
  for (const [label, token, status, error] of [
    ['server', TOKEN, 403, 'forbidden'],
    ['mouse', ctx.scopedTokens.create('shu'), 400, 'private_no_asks'],
  ]) {
    const refused = await call('PATCH', '/api/threads/priv-nh',
      { field: 'needs_human', value: 'need her' }, { token });
    assert.equal(refused.status, status, `${label} token: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error, error, label);
  }
  // The over-length line also lands as a refusal, not a crash (baseline shared
  // this crash shape). On a PUBLIC thread the value reaches the per-line
  // length check in replacePending — a private thread is refused earlier.
  const long = await call('PATCH', '/api/threads/priv-nh', { field: 'needs_human', value: 'x'.repeat(2100) });
  assert.equal(long.status, 400, JSON.stringify(long.body));
  await mkPublic(call, 'pub-nh');
  const longPublic = await call('PATCH', '/api/threads/pub-nh', { field: 'needs_human', value: 'x'.repeat(2100) });
  assert.equal(longPublic.status, 400, JSON.stringify(longPublic.body));
  assert.equal(longPublic.body.error, 'bad_request', 'the length check itself answered');
  const alive = await call('GET', '/api/threads/priv-nh');
  assert.equal(alive.status, 200, 'the process survived both refused writes');
});

test('PATCH status: sealed except public done → building (the reopen door)', async (t) => {
  const { call } = await boot(t);
  await mkPublic(call, 'line');
  for (const value of ['building', 'done', 'idea', 'doing', 'discussing']) {
    const r = await call('PATCH', '/api/threads/line', { field: 'status', value });
    assert.equal(r.status, 400, value);
    assert.equal(r.body.error, 'status_has_own_door', value);
  }
  await call('POST', '/api/threads/line/plan', { items: ['x'] });
  await call('POST', '/api/threads/line/promote', { who: 's', design_doc: 'd' });
  await call('POST', '/api/threads/line/finish', { snapshot: 'done' });
  const reopen = await call('PATCH', '/api/threads/line', { field: 'status', value: 'building' });
  assert.equal(reopen.status, 200, 'done → building is the one surviving PATCH door');
  assert.equal(reopen.body.data.status, 'building');
});

test('the plan-done tap never pushes to the phone and an unresolvable owner is log-only', async (t) => {
  const { createOrderHold } = require('../src/lib/order-hold');
  const { buildIdentity } = require('../src/lib/identity');
  const { DatabaseSync } = require('node:sqlite');
  const bus = require('../src/lib/event-bus');
  const calls = [];
  const posts = [];
  const capture = (e) => posts.push(e);
  bus.on('group:post', capture);
  t.after(() => bus.off('group:post', capture));
  // A real (throwaway) store — audit-freeze only needs the order tables.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-done-'));
  const store = require('../src/db').open(path.join(dir, 'x.db'));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const identity = buildIdentity([], [{ id: 'ws', displayName: 'W' }]);
  const notifier = { send: (...a) => { calls.push(a); return Promise.resolve(); } };
  const hold = createOrderHold({
    store, identity, notifier, workspace: { isSelfManaged: () => true },
    takeBudget: () => true,
    deliveryFlow: createDeliveryFlowStub(),
  });
  const stderrLines = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (s) => { stderrLines.push(s); return true; };
  try {
    hold.wakeOwner('ws', 'done?', 'plan done', null);
    hold.wakeOwner('unknown-owner', 'done?', 'plan done', null);
  } finally {
    process.stderr.write = origWrite;
  }
  assert.equal(calls.length, 0, 'the tap never reaches notifier.send — pushToPhone is false');
  assert.ok(stderrLines.some((s) => s.includes('unknown recipient')),
    'an owner the roster cannot resolve is a log line, not a post');
  assert.equal(posts.filter((p) => String(p.content || '').includes('@unknown-owner')).length, 0,
    'no @ of the unresolvable name lands in the group');
});

test('a PATCH that fails on a non-verbatim error (held write lock) answers 500, not a leaked code', async (t) => {
  const { call, ctx } = await boot(t);
  await mkPublic(call, 'lockpatch');
  const { DatabaseSync } = require('node:sqlite');
  const held = new DatabaseSync(ctx.config.dbPath);
  held.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  held.exec('BEGIN IMMEDIATE');
  const r = await call('PATCH', '/api/threads/lockpatch', { field: 'next', value: 'x' });
  assert.equal(r.status, 500, `a SQLite-busy write must not surface as a verbatim refusal: ${r.status} ${JSON.stringify(r.body)}`);
  const alive = await call('GET', '/api/threads/lockpatch');
  assert.equal(alive.status, 200, 'the process survived the 500');
  // boot() 的收尾登记在前、最后删目录：held 在这个目录里，用完就放，别等它删。
  held.exec('ROLLBACK');
  held.close();
});
