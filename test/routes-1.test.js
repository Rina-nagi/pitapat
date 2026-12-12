const { CREW, OFFLINE, TOKEN, assert, boot, build, collectAssignees, dmSentFixture, fs, homeRoster, homeTargets, http, migrateWorkspaceIdentity, normalizeAgent, os, path, start, test, validateAgents } = require('./routes-helpers.cjs');

test('thread watch routes enforce identity, visibility, limits, listing, and cancellation over HTTP', async (t) => {
  const workspaces = [
    { id: 'mouse-b', displayName: 'A', workDir: '/tmp/seat-a', homeIdentity: { id: 'mouse-a', name: '甲', aliases: ['小甲'] } },
    { id: 'seat-b', displayName: 'B', workDir: '/tmp/seat-b', homeIdentity: { id: 'mouse-b', name: '乙', aliases: ['小乙'] } },
  ];
  const raw = [
    { id: 'main-a', workspace: 'mouse-b', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'side-a', workspace: 'mouse-b', transport: 'terminal', terminal: { adapter: 'none' }, side: { parent: 'main-a' } },
    { id: 'main-b', workspace: 'seat-b', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  const { call, ctx, dir } = await boot(t, raw.map((agent) => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });
  const addThread = (name, owner, { space = 'public', status = space === 'private' ? 'doing' : 'building', archived = false } = {}) => {
    ctx.store.thread.create.run(name, owner, status, space, space === 'private' ? '' : 'main', '', `next:${name}`, null, '', '', null, '');
    if (archived) ctx.store.thread.archive.run(name);
  };
  const tokenA = ctx.scopedTokens.create('main-a');
  const tokenB = ctx.scopedTokens.create('main-b');
  const future = '2099-01-02T03:04:05+08:00';
  const watch = (token, thread, waiting_for = `等 ${thread}`, extra = {}) => call('POST', '/api/thread-watches', {
    thread, waiting_for, fire_at: future, ...extra,
  }, { token });

  addThread('别名主人', '小甲');
  const created = await watch(tokenA, '别名主人');
  assert.equal(created.status, 201);
  assert.deepEqual({ owner: created.body.owner, state: created.body.state, pending: created.body.pending }, {
    owner: 'mouse-a', state: 'active', pending: false,
  });
  assert.equal(Object.hasOwn(created.body, 'pending_text'), false);
  assert.deepEqual(await watch(tokenA, '别名主人'), { status: 409, body: {
    error: 'watch_exists', detail: `这条线已挂着提醒 #${created.body.id}（正在响的也算）：先 thread_unwatch 这条线撤掉它，再挂`,
  } });
  assert.deepEqual(await call('POST', '/api/thread-watches', {
    thread: '别名主人', waiting_for: 'x', fire_at: 'not-a-date',
  }, { token: tokenA }), { status: 400, body: { error: 'bad_field', detail: 'fire_at 读不出来' } });
  for (const [body, detail] of [
    [{ thread: '别名主人', waiting_for: '', fire_at: future }, 'waiting_for 不能为空'],
    [{ thread: '别名主人', waiting_for: 'x'.repeat(201), fire_at: future }, 'waiting_for 超过 200 字'],
    [{ thread: '别名主人', waiting_for: 'x', fire_at: '2099-01-01T00:00:00' }, 'fire_at 要带时区'],
    [{ thread: '别名主人', waiting_for: 'x', fire_at: '2000-01-01T00:00:00Z' }, 'fire_at 已经过了'],
    [{ waiting_for: 'x', fire_at: future }, 'thread 不能为空'],
  ]) {
    assert.deepEqual(await call('POST', '/api/thread-watches', body, { token: tokenA }), {
      status: 400, body: { error: 'bad_field', detail },
    });
  }
  assert.deepEqual(await watch(TOKEN, '别名主人'), { status: 403, body: { error: 'scoped_only' } });

  addThread('别人公开线', 'mouse-b');
  assert.deepEqual(await watch(tokenA, '别人公开线'), { status: 403, body: { error: 'not_thread_owner' } });
  addThread('别人私有线', 'mouse-b', { space: 'private' });
  const hidden = await watch(tokenA, '别人私有线');
  const absent = await watch(tokenA, '根本没有');
  assert.deepEqual(hidden, { status: 404, body: { error: 'thread_not_found' } });
  assert.deepEqual(hidden, absent, 'a private thread hidden from this mouse is indistinguishable from absence');

  addThread('已完成线', 'mouse-a', { status: 'done' });
  addThread('已归档线', 'mouse-a', { archived: true });
  assert.deepEqual(await watch(tokenA, '已完成线'), { status: 409, body: { error: 'thread_closed' } });
  assert.deepEqual(await watch(tokenA, '已归档线'), { status: 409, body: { error: 'thread_closed' } });

  addThread('写库失败线', 'mouse-a');
  const create = ctx.watchStore.create;
  let failedWrite;
  try {
    ctx.watchStore.create = () => { throw new Error('database write failed'); };
    failedWrite = await watch(tokenA, '写库失败线');
  } finally {
    ctx.watchStore.create = create;
  }
  assert.deepEqual(failedWrite, { status: 500, body: { error: 'watch_write_failed' } });

  for (let i = 1; i <= 5; i += 1) addThread(`限额线${i}`, 'mouse-a');
  for (let i = 1; i <= 4; i += 1) assert.equal((await watch(tokenA, `限额线${i}`)).status, 201);
  assert.deepEqual(await watch(tokenA, '限额线5'), { status: 409, body: { error: 'watch_limit' } });

  assert.equal((await call('GET', '/api/thread-watches', undefined, { token: tokenA })).body.code, 'watches_needs_view');
  const ownList = await call('GET', '/api/thread-watches?open=1', undefined, { token: tokenA });
  assert.equal(ownList.status, 200);
  assert.equal(ownList.body.length, 5);
  assert.equal(ownList.body.every((row) => row.owner === 'mouse-a'), true);
  assert.deepEqual(ownList.body.map((row) => row.id), [...ownList.body.map((row) => row.id)].sort((a, b) => b - a));
  assert.deepEqual(await call('GET', '/api/thread-watches?open=1', undefined, { token: tokenB }), { status: 200, body: [] });
  assert.equal((await call('GET', '/api/thread-watches?open=1')).body.length, 5);
  assert.deepEqual(await call('DELETE', `/api/thread-watches/${encodeURIComponent('别名主人')}`, undefined, { token: tokenB }), {
    status: 404, body: { error: 'no_active_watch' },
  });

  addThread('并发线', 'mouse-b');
  const concurrent = await Promise.all([watch(tokenB, '并发线'), watch(tokenB, '并发线')]);
  assert.deepEqual(concurrent.map((result) => result.status).sort(), [201, 409]);
  assert.deepEqual(concurrent.find((result) => result.status === 409).body, {
    error: 'watch_exists',
    detail: `这条线已挂着提醒 #${concurrent.find((result) => result.status === 201).body.id}（正在响的也算）：先 thread_unwatch 这条线撤掉它，再挂`,
  });

  addThread('空 格·中文', 'mouse-b');
  assert.equal((await watch(tokenB, '空 格·中文')).status, 201);
  const code = (await call('POST', '/api/phone/codes')).body.code;
  const paired = await call('POST', '/api/phone/pair', { code, name: 'watch phone' }, { token: null });
  const phoneToken = paired.body.token;
  assert.deepEqual(await call('GET', '/api/thread-watches?open=1', undefined, { token: phoneToken }), {
    status: 403, body: { error: 'forbidden' },
  });
  assert.deepEqual(await call('DELETE', `/api/thread-watches/${encodeURIComponent('空 格·中文')}`, undefined, { token: phoneToken }), {
    status: 403, body: { error: 'forbidden' },
  });
  assert.equal((await call('GET', '/api/thread-watches?open=1')).body.length, 7);
  const removed = await call('DELETE', `/api/thread-watches/${encodeURIComponent('空 格·中文')}`);
  assert.deepEqual({ status: removed.status, state: removed.body.state, why: removed.body.ended_why }, {
    status: 200, state: 'stopped', why: 'unwatched',
  });
  const watchLogs = fs.readFileSync(path.join(dir, 'server-log.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((line) => line.kind === 'thread-watch');
  assert.equal(watchLogs.some((line) => line.text.includes('盯梢停了：线「空 格·中文」（unwatched）')), true);
  const afterDelete = await call('GET', '/api/thread-watches?ended=1&limit=20');
  assert.equal(afterDelete.body.watches.find((row) => row.thread === '空 格·中文').state, 'stopped');

  const external = await call('POST', '/api/agent/main-a/chat', { message: 'watch injection', delivery: 'watch' });
  assert.deepEqual(external, {
    status: 400, body: { error: 'delivery must be "group" or "lifetick"' },
  });
});

test('thread watch owner aliases never include another mouse canonical identity', async (t) => {
  const workspaces = [
    { id: 'seat-a', displayName: 'A', workDir: '/tmp/canonical-seat-a' },
    { id: 'main-a', displayName: 'B', workDir: '/tmp/canonical-main-a' },
  ];
  const raw = [
    { id: 'main-a', workspace: 'seat-a', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'main-b', workspace: 'main-a', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  const agents = raw.map((agent) => normalizeAgent(agent, workspaces));
  assert.deepEqual(validateAgents(agents, workspaces).errors, []);
  const { call, ctx } = await boot(t, agents, {}, { workspaces, agents: raw });
  ctx.store.thread.create.run('B 私有线', 'main-a', 'doing', 'private', '', '', 'B next', null, '', '', null, '');
  const tokenA = ctx.scopedTokens.create('main-a');
  const tokenB = ctx.scopedTokens.create('main-b');
  const body = {
    thread: 'B 私有线', waiting_for: '不能替 B 挂', fire_at: '2099-01-02T03:04:05+08:00',
  };

  assert.equal((await call('GET', '/api/threads/B%20%E7%A7%81%E6%9C%89%E7%BA%BF', undefined, { token: tokenB })).status, 200);
  assert.equal((await call('GET', '/api/threads/B%20%E7%A7%81%E6%9C%89%E7%BA%BF', undefined, { token: tokenA })).status, 404);
  assert.deepEqual(await call('POST', '/api/thread-watches', body, { token: tokenA }), {
    status: 404, body: { error: 'thread_not_found' },
  });
  assert.equal(ctx.watchStore.list().length, 0);
});

test('watch DELETE leaves terminal rows unchanged and the same thread can be watched again', async (t) => {
  const workspaces = [{
    id: 'seat-a', displayName: 'A', workDir: '/tmp/watch-terminal-seat',
    homeIdentity: { id: 'mouse-a', name: '甲', aliases: [] },
  }];
  const raw = [{ id: 'main-a', workspace: 'seat-a', transport: 'terminal', terminal: { adapter: 'none' } }];
  const { call, ctx } = await boot(t, raw.map((agent) => normalizeAgent(agent, workspaces)), {}, {
    workspaces, agents: raw,
  });
  ctx.store.thread.create.run('终态重挂线', 'mouse-a', 'building', 'public', 'main', '', '', null, '', '', null, '');
  const token = ctx.scopedTokens.create('main-a');
  const route = `/api/thread-watches/${encodeURIComponent('终态重挂线')}`;
  const post = () => call('POST', '/api/thread-watches', {
    thread: '终态重挂线', waiting_for: '终态以后重挂', fire_at: '2099-01-02T03:04:05+08:00',
  }, { token });
  const remove = () => call('DELETE', route, undefined, { token });

  const done = (await post()).body;
  ctx.watchStore.fire(done.id, 'pending done');
  ctx.watchStore.complete(done.id, 'pending done');
  const doneBefore = ctx.watchStore.get(done.id);
  assert.deepEqual(await remove(), { status: 404, body: { error: 'no_active_watch' } });
  assert.deepEqual(ctx.watchStore.get(done.id), doneBefore);

  const activeAfterDone = await post();
  assert.equal(activeAfterDone.status, 201);
  const stopped = await remove();
  assert.deepEqual({ status: stopped.status, state: stopped.body.state, why: stopped.body.ended_why }, {
    status: 200, state: 'stopped', why: 'unwatched',
  });
  const stoppedBefore = ctx.watchStore.get(stopped.body.id);
  assert.deepEqual(await remove(), { status: 404, body: { error: 'no_active_watch' } });
  assert.deepEqual(ctx.watchStore.get(stopped.body.id), stoppedBefore);

  const activeAfterStopped = await call('POST', '/api/thread-watches', {
    thread: '终态重挂线', waiting_for: '终态以后重挂', kind: 'script', fire_at: '2099-01-02T03:04:05+08:00',
  }, { token });
  assert.equal(activeAfterStopped.status, 201, '终态以后能重挂，带 kind 也收');
  const storedWithKind = ctx.watchStore.get(activeAfterStopped.body.id);
  assert.equal(Object.hasOwn(storedWithKind, 'kind'), false);
  assert.deepEqual(
    Object.keys(storedWithKind).sort(), Object.keys(doneBefore).sort(),
    '带 kind 存下的行和不带时一样',
  );
  assert.deepEqual(ctx.watchStore.list().filter((row) => row.thread === '终态重挂线').map((row) => row.state).sort(),
    ['active', 'done', 'stopped']);
});

test('watching a thread whose reminder is still on, a firing one too, is 409 watch_exists naming that reminder', async (t) => {
  const workspaces = [{
    id: 'seat-a', displayName: 'A', workDir: '/tmp/watch-exists-seat',
    homeIdentity: { id: 'mouse-a', name: '甲', aliases: [] },
  }];
  const raw = [{ id: 'main-a', workspace: 'seat-a', transport: 'terminal', terminal: { adapter: 'none' } }];
  const { call, ctx } = await boot(t, raw.map((agent) => normalizeAgent(agent, workspaces)), {}, {
    workspaces, agents: raw,
  });
  for (const name of ['正在响的线', '旁边的线']) {
    ctx.store.thread.create.run(name, 'mouse-a', 'building', 'public', 'main', '', '', null, '', '', null, '');
  }
  const token = ctx.scopedTokens.create('main-a');
  const post = (thread) => call('POST', '/api/thread-watches', {
    thread, waiting_for: `等 ${thread}`, fire_at: '2099-01-02T03:04:05+08:00',
  }, { token });

  const ringing = (await post('正在响的线')).body;
  const beside = (await post('旁边的线')).body;
  assert.ok(ctx.watchStore.fire(ringing.id, '【App 的提醒，不是她说的话】盯梢到了'), 'the reminder is firing');
  const again = await post('正在响的线');
  const open = ctx.watchStore.list().find((row) => row.thread === '正在响的线' && ['active', 'firing'].includes(row.state));
  assert.equal(open.id, ringing.id);
  assert.deepEqual(again, { status: 409, body: {
    error: 'watch_exists', detail: `这条线已挂着提醒 #${open.id}（正在响的也算）：先 thread_unwatch 这条线撤掉它，再挂`,
  } });
  assert.doesNotMatch(again.body.detail, new RegExp(`#${beside.id}\\b`), 'only this thread\'s reminder is named');
  assert.equal(ctx.watchStore.get(ringing.id).state, 'firing', 'the refused write left the reminder as it was');

  assert.equal((await call('DELETE', `/api/thread-watches/${encodeURIComponent('正在响的线')}`, undefined, { token })).status, 200);
  assert.equal((await post('正在响的线')).status, 201, 'unwatched, the thread takes a new reminder');
});

test('watch_exists tells the caller to unwatch only when the reminder is theirs; one left by a previous thread owner names that owner', async (t) => {
  const workspaces = [
    { id: 'seat-a', displayName: 'A', workDir: '/tmp/watch-owner-seat-a', homeIdentity: { id: 'mouse-a', name: '甲', aliases: [] } },
    { id: 'seat-b', displayName: 'B', workDir: '/tmp/watch-owner-seat-b', homeIdentity: { id: 'mouse-b', name: '乙', aliases: [] } },
  ];
  const raw = [
    { id: 'main-a', workspace: 'seat-a', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'main-b', workspace: 'seat-b', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  const { call, ctx } = await boot(t, raw.map((agent) => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });
  const thread = '换过主人的线';
  ctx.store.thread.create.run(thread, 'mouse-a', 'building', 'public', 'main', '', '', null, '', '', null, '');
  const tokenA = ctx.scopedTokens.create('main-a');
  const tokenB = ctx.scopedTokens.create('main-b');
  const post = (token) => call('POST', '/api/thread-watches', {
    thread, waiting_for: `等 ${thread}`, fire_at: '2099-01-02T03:04:05+08:00',
  }, { token });
  const unwatch = (token) => call('DELETE', `/api/thread-watches/${encodeURIComponent(thread)}`, undefined, { token });

  const first = (await post(tokenA)).body;
  const own = await post(tokenA);
  assert.deepEqual(own, { status: 409, body: {
    error: 'watch_exists', detail: `这条线已挂着提醒 #${first.id}（正在响的也算）：先 thread_unwatch 这条线撤掉它，再挂`,
  } });
  assert.equal((await unwatch(tokenA)).status, 200, 'the owner follows the advice and it works');
  const left = await post(tokenA);
  assert.equal(left.status, 201, 'unwatched, the owner can watch again');

  ctx.store.thread.setOwner.run('mouse-b', thread);
  const taken = await post(tokenB);
  assert.equal(taken.status, 409);
  assert.equal(taken.body.error, 'watch_exists');
  assert.equal(taken.body.detail,
    `这条线已挂着提醒 #${left.body.id}（正在响的也算），是「mouse-a」挂的：thread_unwatch 只撤自己挂的，你撤不了；请挂它的那只撤，或等这条响完再挂`);
  assert.doesNotMatch(taken.body.detail, /先 thread_unwatch/, 'no advice the new owner cannot follow');
  assert.deepEqual(await unwatch(tokenB), { status: 404, body: { error: 'no_active_watch' } },
    'the new owner really cannot unwatch the previous owner\'s reminder');
  assert.equal(ctx.watchStore.get(left.body.id).state, 'active', 'the reminder is still on');

  assert.equal((await unwatch(tokenA)).status, 200, 'the one named can unwatch it');
  assert.equal((await post(tokenB)).status, 201, 'then the new owner can watch');
});

test('home thread watch reads distinguish hidden, missing, and unavailable threads', async (t) => {
  const workspaces = [
    { id: 'seat-a', displayName: 'A', workDir: '/tmp/seat-a', homeIdentity: { id: 'mouse-a', name: '甲', aliases: ['小甲'] } },
    { id: 'seat-b', displayName: 'B', workDir: '/tmp/seat-b', homeIdentity: { id: 'mouse-b', name: '乙', aliases: [] } },
  ];
  const raw = [
    { id: 'main-a', workspace: 'seat-a', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'main-b', workspace: 'seat-b', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  const { call, ctx } = await boot(t, raw.map((agent) => normalizeAgent(agent, workspaces)), {
    homeBridge: { privateUrl: 'http://127.0.0.1:1' },
  }, { workspaces, agents: raw });
  ctx.homeBridge.requestData = async (_method, route) => {
    const name = decodeURIComponent(new URL(route, 'http://home').pathname.split('/').at(-1));
    if (name === 'missing') throw Object.assign(new Error('missing'), { statusCode: 404 });
    if (name === 'offline') throw Object.assign(new Error('offline'), { statusCode: 500 });
    if (name === 'invalid') return {};
    if (name === 'completed') return { thread: name, owner: '小甲', space: '公共', status: '完成', next: '' };
    if (name === 'private-a') return { thread: name, owner: 'mouse-a', space: '私有', status: '施工中', next: '' };
    return { thread: name, owner: '小甲', space: '公共', status: '施工中', next: 'home next' };
  };
  const tokenA = ctx.scopedTokens.create('main-a');
  const tokenB = ctx.scopedTokens.create('main-b');
  const body = (thread) => ({ thread, waiting_for: '家里结果', fire_at: '2099-01-02T03:04:05+08:00' });
  const post = (token, thread) => call('POST', '/api/thread-watches', body(thread), { token });

  const hidden = await post(tokenB, 'private-a');
  const missing = await post(tokenB, 'missing');
  assert.deepEqual(hidden, { status: 404, body: { error: 'thread_not_found' } });
  assert.deepEqual(hidden, missing);
  assert.deepEqual(await post(tokenA, 'offline'), { status: 502, body: { error: OFFLINE } });
  assert.deepEqual(await post(tokenA, 'invalid'), { status: 502, body: { error: OFFLINE } });
  assert.deepEqual(await post(tokenA, 'completed'), { status: 409, body: { error: 'thread_closed' } });
  const alias = await post(tokenA, 'alias-owner');
  assert.deepEqual({ status: alias.status, owner: alias.body.owner }, { status: 201, owner: 'mouse-a' });
});

test('HTTP DELETE wins a real race with a held home thread read', async (t) => {
  const workspaces = [{
    id: 'seat-a', displayName: 'A', workDir: '/tmp/seat-a',
    homeIdentity: { id: 'mouse-a', name: '甲', aliases: [] },
  }];
  const raw = [{ id: 'main-a', workspace: 'seat-a', transport: 'terminal', terminal: { adapter: 'none' } }];
  const { call, ctx } = await boot(t, raw.map((agent) => normalizeAgent(agent, workspaces)), {
    homeBridge: { privateUrl: 'http://127.0.0.1:1' },
  }, { workspaces, agents: raw });
  let enteredResolve;
  let releaseResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  const release = new Promise((resolve) => { releaseResolve = resolve; });
  ctx.homeBridge.requestData = async () => {
    enteredResolve();
    await release;
    return { thread: 'held-race', owner: 'mouse-a', space: '公共', status: '施工中', next: '' };
  };
  const watch = ctx.watchStore.create({
    thread: 'held-race', owner: 'mouse-a', waiting_for: '等竞态',
    fire_at: new Date(Date.now() - 1_000).toISOString(),
  });
  const token = ctx.scopedTokens.create('main-a');
  ctx.threadWatcher.start();
  await Promise.race([
    entered,
    new Promise((_, reject) => setTimeout(() => reject(new Error('held read did not start')), 5_000)),
  ]);
  const removed = await call('DELETE', '/api/thread-watches/held-race', undefined, { token });
  assert.deepEqual({ status: removed.status, state: removed.body.state, why: removed.body.ended_why }, {
    status: 200, state: 'stopped', why: 'unwatched',
  });
  releaseResolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual({ state: ctx.watchStore.get(watch.id).state, why: ctx.watchStore.get(watch.id).ended_why }, {
    state: 'stopped', why: 'unwatched',
  });
});

test('project prefix suggestion HTTP uses the gate allocation, rejects empty names, and goes to the home in 她那版', async t => {
  const { call } = await boot(t);
  for (const name of ['中文项目', '另一份项目', 'Alpha Beta', 'Alpha Build', 'A B C D E F', 'A B C D E G']) {
    const suggestion = await call('GET', `/api/projects/prefix-suggestion?name=${encodeURIComponent(name)}`);
    assert.equal(suggestion.status, 200);
    const made = await call('POST', '/api/projects', { name });
    assert.equal(made.status, 201);
    assert.equal(suggestion.body.prefix, made.body.prefix);
  }
  assert.equal((await call('GET', '/api/projects/prefix-suggestion')).status, 400);
  assert.equal((await call('GET', '/api/projects/prefix-suggestion?name=%20')).status, 400);
  const home = await boot(t, CREW, { homeBridge: { privateUrl: 'http://127.0.0.1:1' } });
  const forwarded = await home.call('GET', '/api/projects/prefix-suggestion?name=ABC');
  assert.equal(forwarded.status, 502);
  assert.match(forwarded.body.error, /家里连不上/);
});

test('autoWash settings persist, expose rules, validate the new model and retain inactive values', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wash-settings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = { id: 'washer', transport: 'local', runner: 'claude', workDir: root, model: 'opus' };
  const { call, ctx, agentsFile } = await boot(t, [normalizeAgent(raw)], {}, [raw]);
  const route = '/api/agents/washer/settings';
  const seat = (await call('GET', '/api/agents/washer/seat')).body;
  assert.equal(seat.autoWash.enabled, false);
  assert.equal(seat.washRule.fixedLimit, 150000);
  const autoWash = { enabled: true, by: 'tokens', limit: 800000 };
  assert.equal((await call('PATCH', route, { autoWash })).status, 400);
  const saved = await call('PATCH', route, { model: 'opus[1m]', autoWash });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.autoWashActive, true);
  assert.equal(saved.body.washRule.fixedLimit, null);
  const roster = JSON.parse(fs.readFileSync(agentsFile)).agents;
  assert.deepEqual(normalizeAgent(roster[0]).autoWash, autoWash);
  const changed = await call('PATCH', route, { model: 'opus' });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.autoWashActive, true);
  assert.deepEqual(changed.body.autoWash, { ...autoWash, limit: 150000 });
  const status = (await call('GET', '/api/agents/status')).body.washer;
  assert.equal(status.autoWashActive, true);
  assert.deepEqual(status.autoWash, { ...autoWash, limit: 150000 });
  ctx.manager.runtime('washer');
  const warmStatus = (await call('GET', '/api/agents/washer/status')).body;
  assert.deepEqual(warmStatus.autoWash, { ...autoWash, limit: 150000 });
  assert.equal(warmStatus.autoWashActive, true);
  assert.equal((await call('PATCH', route, {
    autoWash: { enabled: true, by: 'tokens', limit: 200000 },
  })).status, 400);
  assert.equal((await call('PATCH', route, {
    autoWash: { enabled: true, by: 'tokens', limit: 150000 },
  })).status, 200);
  // Even an old incompatible setting can be explicitly switched off.
  assert.equal((await call('PATCH', route, {
    autoWash: { enabled: false, by: 'tokens', limit: 150000 },
  })).status, 200);
  assert.equal((await call('PATCH', route, { autoWash: { ...autoWash, limit: -1 } })).status, 400);
});

test('home identities persist through settings, read back, reject conflicts, and preserve the async config guard', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'home-settings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = ['one', 'two'].map(id => ({ id: `ws-${id}`, displayName: id, workDir: path.join(root, id) }));
  const roster = ['one', 'two'].map(id => ({ id, workspace: `ws-${id}`, transport: 'local', runner: 'pi', workDir: path.join(root, id),
    homeIdentity: { id: `old-${id}`, aliases: [`旧${id}`] },
    pi: { provider: 'deepseek', model: 'deepseek-flash', extensions: [], args: [] } }));
  let release, lookupStarted, pauseLookup = false;
  const started = new Promise(resolve => { lookupStarted = resolve; });
  const { call, ctx, agentsFile } = await boot(t,
    roster.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: roster }, {
    pi: { modelContextWindow: async () => {
      if (!pauseLookup) return 1_000_000;
      lookupStarted(); return new Promise(resolve => { release = resolve; });
    } },
  });
  assert.equal(migrateWorkspaceIdentity({ agentsFile })[0].code, 'migrated');
  const homeIdentity = { id: 'fixture-mouse', aliases: ['潮', 'fixture-mouse'] };
  const storedIdentity = { ...homeIdentity, name: 'one' };
  const saved = await call('PATCH', '/api/agents/one/settings', { homeIdentity });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.restart, { queued: false });
  assert.deepEqual(saved.body.homeIdentity, storedIdentity);
  assert.deepEqual(ctx.manager.get('one').workspaceIdentity, storedIdentity);
  assert.deepEqual(ctx.manager.get('one').homeIdentity, { id: 'old-one', aliases: ['旧one'] });
  assert.deepEqual((await call('GET', '/api/agents/one/seat')).body.homeIdentity, storedIdentity);
  assert.deepEqual(homeRoster(ctx.manager.list()).find(row => row.window === 'one'), {
    id: 'old-one', name: 'one', kind: 'main', mouse: 'fixture-mouse',
    thread: null, collected: false, window: 'one',
    mouseName: 'one', mouseAliases: ['潮', 'fixture-mouse'],
  });
  assert.deepEqual(homeTargets(ctx.manager.list(), { target: 'fixture-mouse' }, 'dm'), ['one']);
  assert.deepEqual(new Set(collectAssignees(ctx.manager.get('one'))),
    new Set(['ws-one', 'fixture-mouse']));
  assert.equal(collectAssignees(ctx.manager.get('one')).includes('old-one'), false);
  const onDisk = JSON.parse(fs.readFileSync(agentsFile));
  assert.deepEqual(onDisk.workspaces[0].homeIdentity, storedIdentity);
  assert.deepEqual(onDisk.agents[0].homeIdentity, { id: 'old-one', aliases: ['旧one'] });
  const before = fs.readFileSync(agentsFile, 'utf8');
  assert.equal((await call('PATCH', '/api/agents/two/settings', { homeIdentity, lifetick: true })).status, 400);
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), before);
  for (const homeIdentity of ['fixture-mouse', { id: 'fixture-mouse', aliases: '潮' }]) {
    assert.equal((await call('PATCH', '/api/agents/one/settings', { homeIdentity })).status, 400);
  }
  pauseLookup = true;
  const pending = call('PATCH', '/api/agents/one/settings', { autoCompact: true, homeIdentity });
  await started;
  assert.equal((await call('PATCH', '/api/agents/one/settings', { homeIdentity: null })).status, 200);
  release(1_000_000);
  assert.equal((await pending).status, 409);
  assert.equal(ctx.manager.get('one').workspaceIdentity, undefined);
  assert.equal(JSON.parse(fs.readFileSync(agentsFile)).workspaces[0].homeIdentity, null);
  assert.deepEqual(migrateWorkspaceIdentity({ agentsFile }), []);
  assert.equal(JSON.parse(fs.readFileSync(agentsFile)).workspaces[0].homeIdentity, null,
    'a completed migration never restores a workspace identity cleared through settings');
});

test('a workspace given its identity after its only main window exists copies a delivery address onto that window', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'home-settings-late-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = ['solo', 'pair'].map(id => ({ id: `ws-${id}`, displayName: id, workDir: path.join(root, id) }));
  const pi = { provider: 'deepseek', model: 'deepseek-flash', extensions: [], args: [] };
  const roster = [
    { id: 'solo', workspace: 'ws-solo' },
    { id: 'solo-side', workspace: 'ws-solo', side: { parent: 'solo', parentThread: 'topic', branch: 'topic', collected: false } },
    { id: 'pair-a', workspace: 'ws-pair' },
    { id: 'pair-b', workspace: 'ws-pair' },
  ].map(row => ({ transport: 'local', runner: 'pi', workDir: path.join(root, row.workspace), pi, ...row }));
  const { call, ctx, agentsFile } = await boot(t,
    roster.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: roster }, {
    pi: { modelContextWindow: async () => 1_000_000 },
  });
  const homeIdentity = { id: 'late-mouse', aliases: ['晚', 'late-mouse'] };
  const storedIdentity = { ...homeIdentity, name: 'solo' };
  assert.equal(ctx.manager.get('solo').homeIdentity, undefined);
  const saved = await call('PATCH', '/api/agents/solo/settings', { homeIdentity });
  assert.equal(saved.status, 200);
  assert.deepEqual(ctx.manager.get('solo').homeIdentity, storedIdentity);
  assert.deepEqual(ctx.manager.get('solo').workspaceIdentity, storedIdentity);
  assert.equal(ctx.manager.get('solo-side').homeIdentity, undefined);
  const onDisk = JSON.parse(fs.readFileSync(agentsFile));
  assert.deepEqual(onDisk.agents.find(row => row.id === 'solo').homeIdentity, storedIdentity);
  assert.equal(onDisk.agents.find(row => row.id === 'solo-side').homeIdentity, undefined);
  assert.deepEqual(homeRoster(ctx.manager.list()).find(row => row.window === 'solo')?.id, 'late-mouse');
  assert.ok(homeTargets(ctx.manager.list(), { target: 'late-mouse' }, 'dm').includes('solo'));
  const pair = await call('PATCH', '/api/agents/pair-a/settings', { homeIdentity: { id: 'pair-mouse', aliases: [] } });
  assert.equal(pair.status, 200);
  for (const id of ['pair-a', 'pair-b']) assert.equal(ctx.manager.get(id).homeIdentity, undefined, `${id} is one of two mains`);
});
test('server bounds start failures only in the generic build', async (t) => {
  const generic = await boot(t);
  const home = await boot(t, CREW, {
    homeBridge: { privateUrl: 'http://127.0.0.1:1' },
  });
  assert.equal(generic.ctx.manager.deps.startFailureLimit, 3);
  assert.equal(home.ctx.manager.deps.startFailureLimit, 0);
});

test('/api/windows/self identifies only the calling window process, including with the home bridge', async (t) => {
  const raw = [
    { id: 'main-window', displayName: '主窗', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'side-window', displayName: '主窗 · 主线一', transport: 'terminal',
      terminal: { adapter: 'none' }, repos: ['server'],
      side: {
        parent: 'main-window', parentThread: '主线一', branch: '分支一',
        collected: true, parkedAt: '2026-10-24T00:00:00Z',
      } },
  ];
  const { call, ctx } = await boot(t, raw.map(normalizeAgent), {
    homeBridge: { privateUrl: 'http://127.0.0.1:1' },
  }, raw);
  const mainToken = ctx.scopedTokens.create('main-window');
  const sideToken = ctx.scopedTokens.create('side-window');
  assert.deepEqual(await call('GET', '/api/windows/self', undefined, { token: mainToken }), {
    status: 200, body: { id: 'main-window', displayName: '主窗', side: null },
  });
  assert.deepEqual(await call('GET', '/api/windows/self', undefined, { token: sideToken }), {
    status: 200,
    body: { id: 'side-window', displayName: '主窗 · 主线一',
      side: { parent: 'main-window', parentThread: '主线一', branch: '分支一' } },
  });
  assert.deepEqual(await call('GET', '/api/windows/self'), {
    status: 403, body: { error: 'not_a_window' },
  });
  const delegated = ctx.scopedTokens.delegate(mainToken);
  assert.deepEqual(await call('GET', '/api/windows/self', undefined, { token: delegated }), {
    status: 403, body: { error: 'not_a_window' },
  });
  const code = (await call('POST', '/api/phone/codes')).body.code;
  const phone = await call('POST', '/api/phone/pair', { code, name: '窗口查询手机' }, { token: null });
  assert.deepEqual(await call('GET', '/api/windows/self', undefined, { token: phone.body.token }), {
    status: 403, body: { error: 'forbidden' },
  });
});
test('dm-sent accepts the calling window process and the bridge record reads it back', async t => {
  const h = await dmSentFixture(t);
  assert.deepEqual(await h.call('POST', '/api/windows/self/dm-sent', { mouse: 'fixture-mouse' },
    { token: h.processToken }), { status: 200, body: { ok: true, recorded: true } });
  assert.equal(h.sentWindow(), 'dm-side');
  const saved = JSON.parse(fs.readFileSync(path.join(h.dir, 'home-dm-sent.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved), ['fixture-mouse']);
  assert.deepEqual(Object.keys(saved['fixture-mouse']).sort(), ['sentAt', 'windowId']);
  assert.equal(saved['fixture-mouse'].windowId, 'dm-side');
});

test('dm-sent rejects the desktop token without writing a record', async t => {
  const h = await dmSentFixture(t);
  assert.deepEqual(await h.call('POST', '/api/windows/self/dm-sent', { mouse: 'fixture-mouse' }), {
    status: 403, body: { error: 'not_a_window' },
  });
  assert.equal(h.sentWindow(), null);
});

test('dm-sent rejects crew delegation without writing a record', async t => {
  const h = await dmSentFixture(t);
  const token = h.ctx.scopedTokens.delegate(h.processToken);
  assert.deepEqual(await h.call('POST', '/api/windows/self/dm-sent', { mouse: 'fixture-mouse' }, { token }), {
    status: 403, body: { error: 'not_a_window' },
  });
  assert.equal(h.sentWindow(), null);
});

test('dm-sent ignores an impersonating window header and records only the token window', async t => {
  const h = await dmSentFixture(t);
  const response = await fetch(h.base + '/api/windows/self/dm-sent', {
    method: 'POST', headers: { 'Content-Type': 'application/json',
      Authorization: `Bearer ${h.processToken}`, 'X-Mousecrew-Agent': 'dm-main' },
    body: JSON.stringify({ mouse: 'fixture-mouse' }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, recorded: true });
  assert.equal(h.sentWindow(), 'dm-side');
});

test('dm-sent does not record a different mouse and does not fail the completed send', async t => {
  const h = await dmSentFixture(t);
  assert.deepEqual(await h.call('POST', '/api/windows/self/dm-sent', { mouse: 'another-mouse' },
    { token: h.processToken }), {
    status: 200, body: { ok: true, recorded: false, reason: 'mouse_mismatch' },
  });
  assert.equal(h.sentWindow(), null);
});