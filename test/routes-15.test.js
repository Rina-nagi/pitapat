const { CREW, addOrigin, assert, boot, bus, deliveryNote, fs, git, makeRepo, newOrder, normalizeAgent, path, place, start, test } = require('./routes-helpers.cjs');


test('submission verification selects clones by the order repo', async (t) => {
  const serverRepo = makeRepo(t, 'server');
  const appRepo = makeRepo(t, 'app');
  addOrigin(t, serverRepo);
  addOrigin(t, appRepo);
  const { call, ctx } = await boot(t, CREW, {
    verifyRepos: { server: [serverRepo.dir], app: [appRepo.dir], desktop: [] },
  });

  const server = await newOrder(call, { repo: 'server' });
  place(ctx, server, 'in_progress');
  const verified = await call('POST', `/api/orders/${server}/transition`, {
    to_status: 'submitted', actor: 'human', commit_hash: serverRepo.commit,
  });
  assert.equal(verified.body.commit_verify.verified, true);
  assert.equal(verified.body.commit_verify.repo, serverRepo.dir);

  const app = await newOrder(call, { repo: 'app' });
  place(ctx, app, 'in_progress');
  const wrongRepo = await call('POST', `/api/orders/${app}/transition`, {
    to_status: 'submitted', actor: 'human', commit_hash: serverRepo.commit,
  });
  assert.equal(wrongRepo.body.commit_verify.reason, 'commit-not-found-locally');

  for (const [repo, reason] of [
    ['unknown', 'no-repos-configured'],
    ['desktop', 'repo-not-cloned-on-this-machine'],
  ]) {
    const id = await newOrder(call, { repo });
    place(ctx, id, 'in_progress');
    const result = await call('POST', `/api/orders/${id}/transition`, {
      to_status: 'submitted', actor: 'human', commit_hash: serverRepo.commit,
    });
    assert.equal(result.body.commit_verify.reason, reason);
  }
});

test('delivery gate rejects atomically, accepts a real project commit without a remote, and records forced bypasses', async (t) => {
  const { call, ctx } = await boot(t);
  const repo = makeRepo(t, 'gate');
  const project = await call('POST', '/api/projects', {
    name: 'Gate Project', prefix: 'GAT', repo: repo.dir,
  });
  assert.equal(project.status, 201);
  const id = await newOrder(call, { project_id: project.body.id, assignee: 'backend' });
  assert.equal((await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'in_progress', actor: 'backend', comment: 'start',
  })).status, 200);

  const deliveryState = (order) => ({
    status: order.status,
    commit_hash: order.commit_hash,
    git_branch: order.git_branch,
    files_changed: order.files_changed,
    timeline: order.timeline,
  });
  const beforeMissing = deliveryState(ctx.store.order.getById.get(id));
  const rejectedPosts = [];
  const rejectedDispatches = [];
  const onRejectedPost = event => rejectedPosts.push(event);
  const onRejectedDispatch = event => rejectedDispatches.push(event);
  bus.on('group:post', onRejectedPost);
  bus.on('group:dispatch_mentions', onRejectedDispatch);
  let missing;
  try {
    missing = await call('POST', `/api/orders/${id}/transition`, {
      to_status: 'submitted', actor: 'backend', comment: 'plain delivery', commit_hash: repo.commit,
    });
  } finally {
    bus.off('group:post', onRejectedPost);
    bus.off('group:dispatch_mentions', onRejectedDispatch);
  }
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error, 'delivery_header');
  for (const line of ['delivery', 'tier', 'types', 'repos']) {
    assert.ok(missing.body.problems.some(problem => problem.line === line), `缺 ${line}：` + JSON.stringify(missing.body.problems));
  }
  assert.match(missing.body.hint, /order_advance/);
  assert.equal(Object.hasOwn(missing.body, 'status'), false);
  let unchanged = ctx.store.order.getById.get(id);
  assert.deepEqual(deliveryState(unchanged), beforeMissing);
  assert.equal(rejectedPosts.some(event => event.broadcast?.order_id === id), false);
  assert.equal(rejectedDispatches.some(event => event.orderRef?.id === id), false);

  const noCommit = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', actor: 'backend', ...deliveryNote(repo.commit),
  });
  assert.equal(noCommit.status, 400);
  assert.equal(noCommit.body.problems.some(problem => problem.line === 'repos'), true);
  assert.deepEqual(deliveryState(ctx.store.order.getById.get(id)), beforeMissing);

  const absent = '0'.repeat(40);
  const rejected = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', actor: 'backend', ...deliveryNote(absent), commit_hash: absent,
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.problems.some(problem => problem.line === '提交号'), true);
  for (const force_reason of [true, 123, '   ']) {
    const invalidForce = await call('POST', `/api/orders/${id}/transition`, {
      to_status: 'submitted', actor: 'backend', ...deliveryNote(absent), commit_hash: absent,
      force_reason,
    });
    assert.equal(invalidForce.status, 400);
  }
  unchanged = ctx.store.order.getById.get(id);
  assert.equal(unchanged.status, 'in_progress');
  assert.equal(unchanged.commit_hash, null);

  const forced = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', actor: 'backend', ...deliveryNote(absent), commit_hash: absent,
    force_reason: '提交在另一台已推送的克隆里',
  });
  assert.equal(forced.status, 200);
  const forcedTimeline = JSON.parse(forced.body.timeline);
  assert.deepEqual(forcedTimeline.at(-1).delivery_forced, {
    reason: '提交在另一台已推送的克隆里',
    problems: [{
      line: '提交号',
      why: '查了 1 个仓都没找到：可能写错了，或者提交只在别的克隆里、这边还没 fetch；后一种可以带理由放行',
    }],
  });

  const realId = await newOrder(call, { project_id: project.body.id, assignee: 'backend' });
  await call('POST', `/api/orders/${realId}/transition`, {
    to_status: 'in_progress', actor: 'backend', comment: 'start',
  });
  const accepted = await call('POST', `/api/orders/${realId}/transition`, {
    to_status: 'submitted', actor: 'backend', ...deliveryNote(repo.commit), commit_hash: repo.commit,
    git_branch: 'feature/gate',
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.deepEqual(accepted.body.commit_verify, {
    verified: false, reason: 'no-remote', commit: repo.commit,
    repo: fs.realpathSync(repo.dir), files: ['gate.txt'],
  });
  assert.equal(accepted.body.commit_hash, repo.commit);
  assert.equal(accepted.body.git_branch, 'feature/gate');
  assert.deepEqual(JSON.parse(accepted.body.files_changed), ['gate.txt']);
  const timeline = JSON.parse(accepted.body.timeline).at(-1);
  assert.equal(timeline.files_verified, false);
  assert.equal(timeline.files_count, 1);
  assert.equal(timeline.verify_reason, 'no-remote');
  assert.equal(timeline.comment, [
    '处理到：无',
    '档：重',
    `仓：mousecrew 0000000→${repo.commit}`,
    '类型：普通',
    '修bug：无',
    '外观：无',
    '',
    '交付说明',
  ].join('\n'), '交审过了以后六行照旧写在交付说明最前面，后面接 note');
});

test('提交校验区分已推送、未推送、坏提交号和不可核仓，且一次只扣一份预算', async (t) => {
  const { call, ctx } = await boot(t);
  const pushedRepo = makeRepo(t, 'pushed');
  addOrigin(t, pushedRepo);
  const pushedProject = await call('POST', '/api/projects', {
    name: 'Pushed Project', prefix: 'PSH', repo: pushedRepo.dir,
  });
  const pushed = await newOrder(call, { project_id: pushedProject.body.id, assignee: 'backend' });
  await call('POST', `/api/orders/${pushed}/transition`, {
    to_status: 'in_progress', actor: 'backend', comment: '开始',
  });
  const verified = await call('POST', `/api/orders/${pushed}/transition`, {
    to_status: 'submitted', actor: 'backend',
    ...deliveryNote(pushedRepo.commit), commit_hash: pushedRepo.commit,
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(verified.body.commit_verify.verified, true);
  assert.deepEqual(verified.body.commit_verify.files, ['pushed.txt']);

  fs.writeFileSync(path.join(pushedRepo.dir, 'unpushed.txt'), 'local');
  git(pushedRepo.dir, 'add', '.');
  git(pushedRepo.dir, 'commit', '-q', '-m', 'local only');
  const localOnly = git(pushedRepo.dir, 'rev-parse', 'HEAD');
  const unpushed = await newOrder(call, { project_id: pushedProject.body.id, assignee: 'backend' });
  const unpushedStart = await call('POST', `/api/orders/${unpushed}/transition`, {
    to_status: 'in_progress', actor: 'backend', comment: '开始',
  });
  assert.equal(unpushedStart.status, 200);
  const notOnOrigin = await call('POST', `/api/orders/${unpushed}/transition`, {
    to_status: 'submitted', actor: 'backend', ...deliveryNote(localOnly), commit_hash: localOnly,
  });
  assert.equal(notOnOrigin.status, 400);
  assert.equal(notOnOrigin.body.problems.some(problem => /origin/.test(problem.why)), true);

  const malformedOrder = await newOrder(call, { project_id: pushedProject.body.id, assignee: 'backend' });
  await call('POST', `/api/orders/${malformedOrder}/transition`, {
    to_status: 'in_progress', actor: 'backend', comment: '开始',
  });
  const malformed = await call('POST', `/api/orders/${malformedOrder}/transition`, {
    to_status: 'submitted', actor: 'backend',
    ...deliveryNote('abcdef1'), commit_hash: 'not-a-commit',
  });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.problems.some(problem => problem.line === '提交号'), true);
  assert.equal(ctx.store.order.getById.get(malformedOrder).commit_hash, null);

  const malformedUnknown = await newOrder(call, { assignee: 'backend' });
  await call('POST', `/api/orders/${malformedUnknown}/transition`, {
    to_status: 'in_progress', actor: 'backend', comment: '开始',
  });
  const unknownMalformed = await call('POST', `/api/orders/${malformedUnknown}/transition`, {
    to_status: 'submitted', actor: 'backend',
    ...deliveryNote('abcdef1'), commit_hash: 'not-a-commit',
  });
  assert.equal(unknownMalformed.status, 400);
  assert.equal(unknownMalformed.body.problems.some(problem => problem.line === '提交号'), true);
  assert.equal(ctx.store.order.getById.get(malformedUnknown).commit_hash, null);

  const unknown = await newOrder(call, { assignee: 'backend' });
  await call('POST', `/api/orders/${unknown}/transition`, {
    to_status: 'in_progress', actor: 'backend', comment: '开始',
  });
  const claimed = 'abcdef1234567890';
  const unknownResult = await call('POST', `/api/orders/${unknown}/transition`, {
    to_status: 'submitted', actor: 'backend', ...deliveryNote(claimed), commit_hash: claimed,
  });
  assert.equal(unknownResult.status, 200);
  assert.equal(unknownResult.body.commit_verify.reason, 'no-repos-configured');

  const empty = await boot(t, CREW, { verifyRepos: { server: [] } });
  const emptyId = await newOrder(empty.call, { assignee: 'backend', repo: 'server' });
  await empty.call('POST', `/api/orders/${emptyId}/transition`, {
    to_status: 'in_progress', actor: 'backend', comment: '开始',
  });
  const emptyMalformed = await empty.call('POST', `/api/orders/${emptyId}/transition`, {
    to_status: 'submitted', actor: 'backend',
    ...deliveryNote('abcdef1'), commit_hash: 'not-a-commit',
  });
  assert.equal(emptyMalformed.status, 400);
  assert.equal(emptyMalformed.body.problems.some(problem => problem.line === '提交号'), true);
  assert.equal(empty.ctx.store.order.getById.get(emptyId).commit_hash, null);
  const emptyResult = await empty.call('POST', `/api/orders/${emptyId}/transition`, {
    to_status: 'submitted', actor: 'backend', ...deliveryNote(claimed), commit_hash: claimed,
  });
  assert.equal(emptyResult.status, 200);
  assert.equal(emptyResult.body.commit_verify.reason, 'repo-not-cloned-on-this-machine');

  const budget = await boot(t, CREW, { verifyBudget: { limit: 1, windowMs: 60_000 } });
  const budgetRepo = makeRepo(t, 'budget');
  const budgetProject = await budget.call('POST', '/api/projects', {
    name: 'Budget Project', prefix: 'BDG', repo: budgetRepo.dir,
  });
  const budgetId = await newOrder(budget.call, { project_id: budgetProject.body.id, assignee: 'backend' });
  await budget.call('POST', `/api/orders/${budgetId}/transition`, {
    to_status: 'in_progress', actor: 'backend', comment: '开始',
  });
  const oneRound = await budget.call('POST', `/api/orders/${budgetId}/transition`, {
    to_status: 'submitted', actor: 'backend',
    ...deliveryNote(budgetRepo.commit), commit_hash: budgetRepo.commit,
  });
  assert.equal(oneRound.status, 200);
  assert.equal(oneRound.body.commit_verify.reason, 'no-remote');

  const budgetSecond = await newOrder(budget.call, {
    project_id: budgetProject.body.id, assignee: 'backend',
  });
  await budget.call('POST', `/api/orders/${budgetSecond}/transition`, {
    to_status: 'in_progress', actor: 'backend', comment: '开始',
  });
  const rateLimited = await budget.call('POST', `/api/orders/${budgetSecond}/transition`, {
    to_status: 'submitted', actor: 'backend',
    ...deliveryNote(budgetRepo.commit), commit_hash: budgetRepo.commit,
  });
  assert.equal(rateLimited.status, 200);
  assert.equal(rateLimited.body.commit_verify.reason, 'verify-rate-limited');
  assert.equal(JSON.parse(rateLimited.body.timeline).at(-1).verify_reason, 'verify-rate-limited');
});

test('预算耗尽时，强制交审的坏提交号仍按 C-003 记录准确原因', async (t) => {
  const crew = [{
    id: 'backend', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'],
  }].map(normalizeAgent);
  const { call, ctx } = await boot(t, crew, { verifyBudget: { limit: 0, windowMs: 60_000 } });
  const id = await newOrder(call, { assignee: 'backend' });
  await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'in_progress', actor: 'backend', comment: '开始',
  });
  const result = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', actor: 'backend', comment: '按 C-003 报准确原因',
    commit_hash: 'not-a-commit', force_reason: '记录未通过校验的候选',
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.commit_verify.reason, 'malformed-commit');
  const stored = ctx.store.order.getById.get(id);
  assert.equal(stored.status, 'submitted');
  assert.equal(stored.commit_hash, 'not-a-commit');
  assert.equal(stored.files_changed, null);
  assert.equal(JSON.parse(stored.timeline).at(-1).verify_reason, 'malformed-commit');
});