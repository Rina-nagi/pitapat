const { CREW, assert, boot, bus, deliveryNote, fs, git, makeRepo, newOrder, normalizeAgent, os, path, place, start, test } = require('./routes-helpers.cjs');


test('交审抬头一次报全问题、跟最新裁定，只有非负责人推进才跳过', async (t) => {
  const { call, ctx } = await boot(t);
  const created = await call('POST', '/api/orders', {
    title: 'dispatcher owns rulings', assignee: 'backend', actor: 'creator',
  });
  assert.equal(created.status, 200);
  const id = created.body.id;
  assert.equal((await call('POST', `/api/orders/${id}/dispatch`, { actor: 'dispatcher' })).status, 200);
  assert.equal((await call('POST', `/api/orders/${id}/accept`, { actor: 'backend' })).status, 200);
  await call('POST', `/api/orders/${id}/logs`, { agent_name: 'creator', action: 'comment', detail: 'C-999 创建人不算' });
  await call('POST', `/api/orders/${id}/logs`, { agent_name: 'dispatcher', action: 'comment', detail: 'C-001 旧裁定' });
  await call('POST', `/api/orders/${id}/logs`, { agent_name: 'dispatcher', action: 'comment', detail: 'C-002 最新裁定' });

  const bad = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', actor: 'backend',
    ...deliveryNote('', {
      done: 'C-001', tier: '巨大', repo: '无', kind: '修bug、界面', bug: '无', appearance: '已确认',
    }),
  });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.problems.map(problem => problem.line), ['handled_to', 'tier', 'bug', 'samples']);
  assert.match(bad.body.problems[0].why, /C-002/);

  const frontend = await newOrder(call, { assignee: 'frontend', repo: 'app' });
  await call('POST', `/api/orders/${frontend}/transition`, {
    to_status: 'in_progress', actor: 'frontend', comment: 'start',
  });
  const missing = await call('POST', `/api/orders/${frontend}/transition`, {
    to_status: 'submitted', actor: 'frontend', comment: 'missing delivery header',
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error, 'delivery_header');

  for (const actor of ['human', 'auditor']) {
    const pushed = await newOrder(call, { assignee: 'backend', repo: 'server' });
    place(ctx, pushed, 'in_progress');
    const result = await call('POST', `/api/orders/${pushed}/transition`, {
      to_status: 'submitted', actor, comment: '不是负责人推动，不查抬头',
    });
    assert.equal(result.status, 200, actor);
  }

  const soloCrew = [normalizeAgent({
    id: 'solo', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'],
  })];
  const solo = await boot(t, soloCrew, { deliveryFlow: { review: 'user', merge: 'solo', after_merge: 'none' } });
  const soloId = await newOrder(solo.call, { assignee: 'solo', repo: 'server' });
  place(solo.ctx, soloId, 'in_progress');
  assert.equal((await solo.call('POST', `/api/orders/${soloId}/transition`, {
    to_status: 'submitted', actor: 'solo', comment: '单人也要写交付抬头',
  })).status, 400);
});

test('delivery refresh changes only an unfrozen candidate and keeps an audit log', async (t) => {
  const { call, ctx } = await boot(t);
  const repo = makeRepo(t, 'refresh-one');
  const project = await call('POST', '/api/projects', {
    name: 'Refresh Project', prefix: 'RFR', repo: repo.dir,
  });
  const id = await newOrder(call, { project_id: project.body.id, assignee: 'backend' });
  await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'in_progress', actor: 'backend', comment: 'start',
  });
  await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', actor: 'backend', ...deliveryNote(repo.commit), commit_hash: repo.commit,
  });

  fs.writeFileSync(path.join(repo.dir, 'refresh-two.txt'), 'two');
  git(repo.dir, 'add', '.');
  git(repo.dir, 'commit', '-q', '-m', 'refresh candidate');
  const second = git(repo.dir, 'rev-parse', 'HEAD');
  const denied = await call('POST', `/api/orders/${id}/delivery`, {
    actor: 'auditor', commit_hash: second, note: 'wrong owner',
  });
  assert.equal(denied.status, 403);
  assert.equal(ctx.store.order.getById.get(id).commit_hash, repo.commit);

  const posts = [];
  const dispatches = [];
  const broadcasts = [];
  const onPost = event => posts.push(event);
  const onDispatch = event => dispatches.push(event);
  const onBroadcast = event => broadcasts.push(event);
  bus.on('group:post', onPost);
  bus.on('group:dispatch_mentions', onDispatch);
  bus.on('group:broadcast', onBroadcast);
  let refreshed;
  try {
    refreshed = await call('POST', `/api/orders/${id}/delivery`, {
      actor: 'backend', commit_hash: second, git_branch: 'feature/refresh', note: '修正候选提交',
    });
  } finally {
    bus.off('group:post', onPost);
    bus.off('group:dispatch_mentions', onDispatch);
    bus.off('group:broadcast', onBroadcast);
  }
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.equal(refreshed.body.order.status, 'submitted');
  assert.equal(refreshed.body.order.commit_hash, second);
  assert.deepEqual(JSON.parse(refreshed.body.order.files_changed), ['refresh-two.txt']);
  assert.equal(posts.some(event => event.broadcast?.order_id === id), false);
  assert.equal(dispatches.some(event => event.orderRef?.id === id), false);
  assert.equal(broadcasts.some(event => (
    event.type === 'order_update' && event.order_id === id && event.what === 'delivery'
  )), true);
  const log = ctx.store.log.byOrder.all(id).find(row => row.action === 'delivery');
  assert.ok(log);
  assert.deepEqual(JSON.parse(log.detail), {
    from: { commit_hash: repo.commit, git_branch: null },
    to: { commit_hash: second, git_branch: 'feature/refresh' },
    verified: false,
    reason: 'no-remote',
    note: '修正候选提交',
  });

  const malformedDelivery = await call('POST', `/api/orders/${id}/delivery`, {
    actor: 'backend', commit_hash: 'not-a-commit', note: '坏提交号不能写',
  });
  assert.equal(malformedDelivery.status, 400);
  assert.equal(malformedDelivery.body.problems.some(problem => problem.line === '提交号'), true);
  assert.equal(ctx.store.order.getById.get(id).commit_hash, second);

  const absent = '0'.repeat(40);
  const beforeRejectedDelivery = ctx.store.order.getById.get(id);
  const beforeRejectedState = {
    status: beforeRejectedDelivery.status,
    commit_hash: beforeRejectedDelivery.commit_hash,
    git_branch: beforeRejectedDelivery.git_branch,
    files_changed: beforeRejectedDelivery.files_changed,
  };
  for (const force_reason of [undefined, true, 123, '   ']) {
    const rejected = await call('POST', `/api/orders/${id}/delivery`, {
      actor: 'backend', commit_hash: absent, note: '校验失败不能写', force_reason,
    });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.error, 'delivery_header');
    const afterRejected = ctx.store.order.getById.get(id);
    assert.deepEqual({
      status: afterRejected.status,
      commit_hash: afterRejected.commit_hash,
      git_branch: afterRejected.git_branch,
      files_changed: afterRejected.files_changed,
    }, beforeRejectedState);
  }
  const forced = await call('POST', `/api/orders/${id}/delivery`, {
    actor: 'backend', commit_hash: absent, note: '另一台克隆上的候选', force_reason: '已由另一台推送',
  });
  assert.equal(forced.status, 200);
  const forcedLog = ctx.store.log.byOrder.all(id).filter(row => row.action === 'delivery').at(-1);
  assert.deepEqual(JSON.parse(forcedLog.detail).forced, {
    reason: '已由另一台推送',
    problems: [{
      line: '提交号',
      why: '查了 1 个仓都没找到：可能写错了，或者提交只在别的克隆里、这边还没 fetch；后一种可以带理由放行',
    }],
  });
  const restored = await call('POST', `/api/orders/${id}/delivery`, {
    actor: 'human', commit_hash: second, git_branch: 'feature/refresh', note: '人恢复本机候选',
  });
  assert.equal(restored.status, 200);

  const submitted = ctx.store.order.getById.get(id);
  const audit = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'auditing', actor: 'auditor', audit_revision: submitted.audit_revision,
  });
  assert.equal(audit.status, 200);
  fs.writeFileSync(path.join(repo.dir, 'refresh-three.txt'), 'three');
  git(repo.dir, 'add', '.');
  git(repo.dir, 'commit', '-q', '-m', 'third candidate');
  const third = git(repo.dir, 'rev-parse', 'HEAD');
  const frozen = await call('POST', `/api/orders/${id}/delivery`, {
    actor: 'backend', commit_hash: third, note: '已经冻结', force_reason: '也不能绕过冻结',
  });
  assert.equal(frozen.status, 409);
  assert.equal(ctx.store.order.getById.get(id).commit_hash, second);

  place(ctx, id, 'accepted');
  const sealed = await call('POST', `/api/orders/${id}/delivery`, {
    actor: 'human', commit_hash: third, note: 'human is also sealed out',
  });
  assert.equal(sealed.status, 409);
  assert.equal(ctx.store.order.getById.get(id).commit_hash, second);
});

test('真实窗口令牌下，多主窗工作区仍不能跨鼠刷新交付物', async (t) => {
  const workspaces = [
    { id: 'owner-mouse', displayName: 'Owner', workDir: '/tmp/owner-mouse' },
    { id: 'other-mouse', displayName: 'Other', workDir: '/tmp/other-mouse' },
    { id: 'gate-mouse', displayName: 'Gate', workDir: '/tmp/gate-mouse' },
  ];
  const raw = [
    { id: 'owner-main', workspace: 'owner-mouse', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'other-main-a', workspace: 'other-mouse', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'other-main-b', workspace: 'other-mouse', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'gate-main', workspace: 'gate-mouse', transport: 'terminal', terminal: { adapter: 'none' } },
  ];
  const crew = raw.map(agent => normalizeAgent(agent, workspaces));
  const { call, ctx } = await boot(t, crew, {}, { workspaces, agents: raw });
  const id = await newOrder(call, { assignee: 'owner-main' });
  place(ctx, id, 'submitted');
  const processToken = ctx.scopedTokens.create('other-main-a');
  const token = ctx.scopedTokens.delegateToParent(processToken);
  assert.ok(token, '多主窗工作区也应签出工作区身份的委托令牌');
  const denied = await call('POST', `/api/orders/${id}/delivery`, {
    commit_hash: 'abcdef1234567890', note: '不能跨鼠刷新',
  }, { token });
  assert.equal(denied.status, 403);
  assert.equal(ctx.store.order.getById.get(id).commit_hash, null);
  assert.equal(ctx.store.log.byOrder.all(id).some(row => row.action === 'delivery'), false);
});

test('delivery 在所有未冻结状态可刷，三个封口状态都拒绝', async (t) => {
  const { call, ctx } = await boot(t);
  const repo = makeRepo(t, 'state-table');
  const project = await call('POST', '/api/projects', {
    name: 'State Table Project', prefix: 'STT', repo: repo.dir,
  });
  for (const status of ['draft', 'assigned', 'in_progress', 'rejected', 'paused', 'submitted']) {
    const id = await newOrder(call, { project_id: project.body.id, assignee: 'backend' });
    place(ctx, id, status);
    const result = await call('POST', `/api/orders/${id}/delivery`, {
      actor: 'human', commit_hash: repo.commit, note: `在 ${status} 刷新`,
    });
    assert.equal(result.status, 200, status);
    assert.equal(result.body.order.status, status);
    assert.equal(result.body.order.commit_hash, repo.commit);
  }
  for (const status of ['pending_restart', 'closed', 'accepted']) {
    const id = await newOrder(call, { project_id: project.body.id, assignee: 'backend' });
    place(ctx, id, status);
    const result = await call('POST', `/api/orders/${id}/delivery`, {
      actor: 'human', commit_hash: repo.commit, note: `封口 ${status}`,
    });
    assert.equal(result.status, 409, status);
    assert.equal(ctx.store.order.getById.get(id).commit_hash, null);
  }
});

test('restart-done closes eligible named orders and leaves failed or unnamed work alone', async (t) => {
  const deployed = makeRepo(t, 'deployed');
  const elsewhere = makeRepo(t, 'elsewhere');
  const { call, ctx } = await boot(t, CREW, { deployTrees: { server: deployed.dir } });

  const good = await newOrder(call, { repo: 'server' });
  const bad = await newOrder(call, { repo: 'server' });
  const noCommit = await newOrder(call, { repo: 'server' });
  const unnamed = await newOrder(call, { repo: 'server' });
  for (const id of [good, bad, noCommit, unnamed]) place(ctx, id, 'pending_restart');
  ctx.store.order.setCommitFields.run(deployed.commit, null, null, good);
  ctx.store.order.setCommitFields.run(elsewhere.commit, null, null, bad);
  ctx.store.order.setCommitFields.run(deployed.commit, null, null, unnamed);

  const result = await call('POST', '/api/orders/restart-done', {
    actor: 'ops-person', ids: [good, bad, noCommit],
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.closed.sort(), [good, noCommit].sort());
  assert.deepEqual(result.body.skipped, [{ id: bad, reason: 'commit-not-in-deploy-tree' }]);
  assert.deepEqual(result.body.unchecked, []);
  assert.deepEqual(result.body.no_commit, [noCommit]);
  assert.equal((await call('GET', `/api/orders/${bad}`)).body.status, 'pending_restart');
  assert.equal((await call('GET', `/api/orders/${unnamed}`)).body.status, 'pending_restart');
});

test('an invalid deployment tree fails closed for every order in that repo', async (t) => {
  const notGit = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-not-git-'));
  t.after(() => fs.rmSync(notGit, { recursive: true, force: true }));
  const { call, ctx } = await boot(t, CREW, { deployTrees: { server: notGit } });
  const first = await newOrder(call, { repo: 'server' });
  const second = await newOrder(call, { repo: 'server' });
  for (const id of [first, second]) {
    place(ctx, id, 'pending_restart');
    ctx.store.order.setCommitFields.run('a'.repeat(40), null, null, id);
  }

  const result = await call('POST', '/api/orders/restart-done', { actor: 'ops-person' });
  assert.deepEqual(result.body.closed, []);
  assert.deepEqual(result.body.skipped, [first, second].map((id) => ({ id, reason: 'invalid-deploy-tree' })));
  assert.equal((await call('GET', `/api/orders/${first}`)).body.status, 'pending_restart');
  assert.equal((await call('GET', `/api/orders/${second}`)).body.status, 'pending_restart');
});

// ---------- the rest of the lane ----------

test('an illegal edge is refused before anything else happens', async (t) => {
  const { call } = await boot(t);
  const id = await newOrder(call, { assignee: 'backend', repo: 'server' });
  const r = await call('POST', `/api/orders/${id}/transition`, { to_status: 'auditing', actor: 'human' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /draft -> auditing not allowed/);
});