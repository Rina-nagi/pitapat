const { BRIDGED_CREW, BRIDGED_PUSH, assert, boot, crypto, normalizeAgent, path, perms, test } = require('./routes-helpers.cjs');


test('bridged residence: device key names follow the latest push and revoke, without changing local status or workspaces', async (t) => {
  const { call } = await boot(t, BRIDGED_CREW);
  const beforeSpaces = JSON.stringify((await call('GET', '/api/workspaces')).body);
  const beforeLocal = (await call('GET', '/api/agents/status')).body['local-one'];
  const assertLocal = local => assert.deepEqual(local, { ...beforeLocal, quota: { ...beforeLocal.quota, now: local.quota.now } });
  const entries = [...BRIDGED_PUSH, { ...BRIDGED_PUSH[1], id: 'mouseb-s8765abc', name: 'B鼠 · 收起的线', thread: '收起的线', collected: true }];
  const first = (await call('POST', '/api/device-keys', { name: '乙台-7Q', issueId: crypto.randomUUID() })).body;
  const push = key => call('POST', '/api/group/roster', { device: 'dev-a', entries }, key ? { token: key } : {});
  assert.equal((await push(first.key)).status, 200);
  let status = (await call('GET', '/api/agents/status')).body;
  for (const entry of BRIDGED_PUSH) assert.deepEqual(status[entry.id].residence, {
    device: 'dev-a', name: '乙台-7Q', mouse: entry.mouse, kind: entry.kind, thread: entry.thread, collected: entry.collected,
  });
  assert.equal(status['mouseb-s8765abc'], undefined, 'a pushed collected side is left out like a local one');
  assertLocal(status['local-one']);
  assert.equal(Object.hasOwn(status['local-one'], 'residence'), false);
  assert.equal(JSON.stringify((await call('GET', '/api/workspaces')).body), beforeSpaces);
  assert.ok(!JSON.stringify(status).includes(first.key));
  assert.ok(!JSON.stringify(status).includes(crypto.createHash('sha256').update(first.key).digest('hex')));
  assert.equal((await call('DELETE', `/api/device-keys/${first.id}`)).status, 200);
  status = (await call('GET', '/api/agents/status')).body;
  assert.ok(entries.every(entry => status[entry.id] === undefined), '收回钥匙以后那几扇窗从住在哪台里没了');
  const afterRevoke = (await call('GET', '/api/roster?group=app')).body.roster;
  assert.ok(!afterRevoke.some(row => entries.some(entry => entry.id === row.id)), '家的名册上也没有它们');
  assertLocal(status['local-one']);
  const second = (await call('POST', '/api/device-keys', { name: '新乙台', issueId: crypto.randomUUID() })).body;
  await push(second.key);
  assert.equal((await call('GET', '/api/agents/status')).body.mouseb.residence.name, '新乙台');
  await push();
  assert.equal((await call('GET', '/api/agents/status')).body.mouseb.residence.name, null, 'server-token push clears former key association');
  await call('POST', '/api/group/roster', { device: 'dev-a', entries: [] }, { token: second.key });
  assertLocal((await call('GET', '/api/agents/status')).body['local-one']);
  assert.equal((await call('GET', '/api/agents/status')).body.mouseb, undefined);
});

test('bridged residence: unavailable device key storage only removes names, keeping status available', async (t) => {
  const { call, dir } = await boot(t, BRIDGED_CREW);
  const issued = await call('POST', '/api/device-keys', { name: '乙台-7Q', issueId: crypto.randomUUID() });
  assert.equal(issued.status, 200);
  assert.equal((await call('POST', '/api/group/roster', { device: 'dev-a', entries: BRIDGED_PUSH }, { token: issued.body.key })).status, 200);
  const before = await call('GET', '/api/agents/status');
  assert.equal(before.status, 200);
  for (const entry of BRIDGED_PUSH) assert.equal(before.body[entry.id].residence.name, '乙台-7Q');

  await perms.restrictingAsync(path.join(dir, 'device-keys.json'), 0o644, 0o600, async () => {
    const after = await call('GET', '/api/agents/status');
    assert.equal(after.status, 200);
    assert.deepEqual(Object.keys(after.body), Object.keys(before.body));
    const local = after.body['local-one'];
    assert.deepEqual(local, { ...before.body['local-one'], quota: { ...before.body['local-one'].quota, now: local.quota.now } });
    for (const entry of BRIDGED_PUSH) assert.deepEqual(after.body[entry.id], {
      ...before.body[entry.id], residence: { ...before.body[entry.id].residence, name: null },
    });
    assert.ok(!JSON.stringify(after.body).includes(issued.body.key));
    assert.ok(!JSON.stringify(after.body).includes(crypto.createHash('sha256').update(issued.body.key).digest('hex')));
    assert.equal((await call('GET', '/api/device-keys')).status, 503);
  });
});

test('bridged roster: 同一台再推一次就整份替换它自己那份', async (t) => {
  const { call } = await boot(t, BRIDGED_CREW);
  await call('POST', '/api/group/roster', { device: 'dev-a', entries: BRIDGED_PUSH });
  const again = await call('POST', '/api/group/roster', { device: 'dev-a', entries: [BRIDGED_PUSH[0]] });
  assert.deepEqual(again.body, { ok: true, accepted: ['mouseb'], rejected: [], origins: { mouseb: null } });
  const roster = (await call('GET', '/api/roster?group=app')).body.roster;
  assert.ok(roster.some(row => row.id === 'mouseb'));
  assert.ok(!roster.some(row => row.id === 'mouseb-s1234abc'), '少了的条目撤掉');
  const updated = await call('POST', '/api/group/roster', { device: 'dev-a', entries: [
    { ...BRIDGED_PUSH[0], name: 'B鼠改' },
  ] });
  assert.deepEqual(updated.body.accepted, ['mouseb']);
  const roster2 = (await call('GET', '/api/roster?group=app')).body.roster;
  assert.equal(roster2.find(row => row.id === 'mouseb').name, 'B鼠改', '更新字段');
});

test('bridged roster: 和家本机窗口的 id / 显示名撞了 ⇒ taken 带 clash，不登记', async (t) => {
  const { call } = await boot(t, BRIDGED_CREW);
  const byId = await call('POST', '/api/group/roster', { device: 'dev-a', entries: [
    { id: 'local-one', mouse: 'mouseb', name: 'B鼠', kind: 'main', thread: null, collected: false },
  ] });
  assert.deepEqual(byId.body.rejected, [{ id: 'local-one', reason: 'taken', clash: 'local-one' }]);
  const byName = await call('POST', '/api/group/roster', { device: 'dev-a', entries: [
    { id: 'mouseb', mouse: 'mouseb', name: '本机窗', kind: 'main', thread: null, collected: false },
  ] });
  assert.deepEqual(byName.body.rejected, [{ id: 'mouseb', reason: 'taken', clash: '本机窗' }]);
  const roster = (await call('GET', '/api/roster?group=app')).body.roster;
  assert.ok(!roster.some(row => row.id === 'mouseb'), '撞名的一条都没登记');
});

test('bridged roster: 和另一台已登记的撞了 ⇒ 先到先得；字段不对 ⇒ invalid 不带 clash', async (t) => {
  const { call } = await boot(t, BRIDGED_CREW);
  await call('POST', '/api/group/roster', { device: 'dev-a', entries: [BRIDGED_PUSH[0]] });
  const late = await call('POST', '/api/group/roster', { device: 'dev-b', entries: [
    { id: 'mouseb', mouse: 'mousec', name: 'C鼠', kind: 'main', thread: null, collected: false },
  ] });
  assert.deepEqual(late.body.rejected, [{ id: 'mouseb', reason: 'taken', clash: 'mouseb' }]);
  const bad = await call('POST', '/api/group/roster', { device: 'dev-c', entries: [
    { id: 'BAD ID', mouse: 'moused', name: 'D鼠', kind: 'main', thread: null, collected: false },
  ] });
  assert.deepEqual(bad.body.rejected, [{ id: 'BAD ID', reason: 'invalid' }]);
  const roster = (await call('GET', '/api/roster?group=app')).body.roster;
  assert.equal(roster.find(row => row.id === 'mouseb').mouse, 'mouseb', '先到的还在');
});

test('bridged roster: 家本机新起同名窗口 ⇒ 本机优先，登记撤掉，下次那台推上来回 taken', async (t) => {
  const { call, ctx } = await boot(t, BRIDGED_CREW);
  await call('POST', '/api/group/roster', { device: 'dev-a', entries: [BRIDGED_PUSH[0]] });
  assert.ok((await call('GET', '/api/roster?group=app')).body.roster.some(row => row.id === 'mouseb'));
  ctx.manager.add(normalizeAgent({ id: 'local-two', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp', displayName: 'B鼠' }));
  assert.ok(!(await call('GET', '/api/roster?group=app')).body.roster.some(row => row.id === 'mouseb'),
    '本机名字一上来，登记就被撤掉');
  const again = await call('POST', '/api/group/roster', { device: 'dev-a', entries: [BRIDGED_PUSH[0]] });
  assert.deepEqual(again.body.rejected, [{ id: 'mouseb', reason: 'taken', clash: 'B鼠' }]);
});

test('bridged roster: 门——手机钥匙 403、窗口令牌 403、没令牌 401、没 device 400，登记都不动', async (t) => {
  const { call, ctx } = await boot(t, BRIDGED_CREW);
  const scoped = ctx.scopedTokens.create('local-one');
  const { code } = ctx.phoneKeys.createCode();
  const { token: phoneToken } = ctx.phoneKeys.pair(code, '测试手机');
  assert.equal((await call('POST', '/api/group/roster', { device: 'dev-a', entries: BRIDGED_PUSH }, { token: phoneToken })).status, 403);
  assert.equal((await call('POST', '/api/group/roster', { device: 'dev-a', entries: BRIDGED_PUSH }, { token: scoped })).status, 403);
  assert.equal((await call('POST', '/api/group/roster', { device: 'dev-a', entries: BRIDGED_PUSH }, { token: null })).status, 401);
  assert.equal((await call('POST', '/api/group/roster', { entries: BRIDGED_PUSH })).status, 400);
  assert.deepEqual((await call('GET', '/api/roster?group=app')).body.roster.map(row => row.id), ['local-one']);
});

test('bridged roster: 壳子家的群行一定带叫谁栏——没叫到人是空栏，带 to 的栏照 to 不照正文（B1/B2）', async (t) => {
  const { call, ctx } = await boot(t, BRIDGED_CREW);
  await call('POST', '/api/group/roster', { device: 'dev-a', entries: BRIDGED_PUSH });

  // B1：谁也没 @ 到的一句，存库的栏是空数组（不是缺栏）——成员只对旧家的缺栏回猜正文。
  await call('POST', '/api/group/chat', { message: '谁也没叫的一句', sender: 'human' });
  // B2：带 to 选 B鼠 · 实验线，正文 @ 的是 B鼠——栏里只有 to 选的那扇，正文的 @ 不另外进栏。
  await call('POST', '/api/group/post', { sender: 'visitor', content: '@B鼠 看一下', to: ['B鼠 · 实验线'] });

  const history = (await call('GET', '/api/group/history')).body.messages;
  const nobody = history.find(row => row.content === '谁也没叫的一句');
  assert.deepEqual(JSON.parse(nobody.metadata).mentions, [], '没叫到人：栏在、是空数组');
  const withTo = history.find(row => row.content === '@B鼠 看一下');
  assert.deepEqual(JSON.parse(withTo.metadata).mentions,
    [{ id: 'mouseb-s1234abc', mouseTarget: false }], '带 to：栏照 to，不照正文');
});

test('bridged roster: 群里 @ 鼠名或按副窗全名/id 选它 ⇒ 认到、不推、不出系统提示', async (t) => {
  const { call, ctx } = await boot(t, BRIDGED_CREW);
  await call('POST', '/api/group/roster', { device: 'dev-a', entries: BRIDGED_PUSH });
  const typed = [];
  t.mock.method(ctx.hub, 'broadcast', (event) => { typed.push(event); });

  const byMention = await call('POST', '/api/group/post', { sender: 'visitor', content: '@B鼠 看一下' });
  assert.equal(byMention.status, 200);
  const byFullName = await call('POST', '/api/group/post', { sender: 'visitor', content: '看一下', to: ['B鼠 · 实验线'] });
  assert.equal(byFullName.status, 200, JSON.stringify(byFullName.body));
  const byId = await call('POST', '/api/group/post', { sender: 'visitor', content: '看一下', to: ['mouseb-s1234abc'] });
  assert.equal(byId.status, 200);

  const history = (await call('GET', '/api/group/history')).body.messages;
  const stored = history.map(row => ({ content: row.content, to: JSON.parse(row.metadata).to || null }));
  assert.deepEqual(stored, [
    { content: '@B鼠 看一下', to: null },
    { content: '看一下', to: ['mouseb-s1234abc'] },
    { content: '看一下', to: ['mouseb-s1234abc'] },
  ], '三句都存下，to 解析到那条登记的 id，没有系统提示混进来');
  assert.ok(!typed.some(event => ['typing', 'waiting'].includes(event.type)),
    '拉取型的窗不推：没有 typing/waiting 广播');
});