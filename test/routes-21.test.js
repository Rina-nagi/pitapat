const { assert, boot, bootMember, fakeChatHome, fakeTelegram, flushEventLoop, fs, http, newThread, noLocalTurn, normalizeAgent, os, path, test, untilDone } = require('./routes-helpers.cjs');


test('TG 走家：同一条 update 重来 ⇒ 同一个 clientMessageId、本机零行；换 update / 聊天 / 机器人 ⇒ 换一个名字', async t => {
  const home = await fakeChatHome(t);
  const tg = fakeTelegram();
  const { ctx } = await bootMember(t, { homeUrl: home.url, telegram: tg.telegram });
  noLocalTurn(ctx);
  const line = { agent: 'w1', text: '重来的一句', updateId: 71, chatId: 777 };
  tg.telegram.emit('message', line);
  await untilDone(() => home.chat.length === 1, '第一次到家');
  tg.telegram.emit('message', { ...line });
  await untilDone(() => home.chat.length === 2, '第二次到家');
  assert.equal(home.chat[0].body.clientMessageId, home.chat[1].body.clientMessageId, '同一条 update ⇒ 同一个名字');
  assert.equal(ctx.store.msg.all.all('dm-w1').filter(r => r.role === 'user').length, 0, '重发也不存本机');
  tg.telegram.emit('message', { ...line, updateId: 72 });
  await untilDone(() => home.chat.length === 3, '换 update 也到家');
  assert.notEqual(home.chat[2].body.clientMessageId, home.chat[0].body.clientMessageId, '换 update ⇒ 换名字');
  tg.telegram.emit('message', { ...line, chatId: 778 });
  await untilDone(() => home.chat.length === 4, '换聊天也到家');
  assert.notEqual(home.chat[3].body.clientMessageId, home.chat[0].body.clientMessageId, '换一个聊天 ⇒ 换名字');
  assert.equal(ctx.store.msg.all.all('dm-w1').filter(r => r.role === 'user').length, 0,
    '新的TG私聊也不存本机');

  const otherBot = fakeTelegram('other_bot');
  const other = await bootMember(t, { homeUrl: home.url, telegram: otherBot.telegram });
  noLocalTurn(other.ctx);
  otherBot.telegram.emit('message', { ...line });
  await untilDone(() => home.chat.length === 5, '换机器人也到家');
  assert.notEqual(home.chat[4].body.clientMessageId, home.chat[0].body.clientMessageId, '换一台机器人 ⇒ 换名字');
});

test('TG 走家：家已存下、本机写口不可用 ⇒ chat照成功回dmId、TG不回失败、不再有止血日志', async t => {
  const home = await fakeChatHome(t);
  const tg = fakeTelegram();
  const { call, ctx } = await bootMember(t, { homeUrl: home.url, telegram: tg.telegram });
  noLocalTurn(ctx);
  const insert = ctx.store.msg.insert;
  const realRun = insert.run.bind(insert);
  insert.run = (...args) => {
    if (args[0] === 'dm-w1') throw new Error('disk I/O error');
    return realRun(...args);
  };
  t.after(() => { insert.run = realRun; });

  const chat = await call('POST', '/api/agent/w1/chat', { message: '本机写不进去的一句',
    clientMessageId: '00000000-0000-4000-8000-0000000000e1' });
  assert.equal(chat.status, 200, '家已经存下 ⇒ chat 照成功回');
  assert.equal(typeof chat.body.dmId, 'string', '带家里那条的 dmId');
  assert.equal(home.chat.length, 1, '家里一条');

  tg.telegram.emit('message', { agent: 'w1', text: 'TG 那句也写不进去', updateId: 81, chatId: 777 });
  await untilDone(() => home.chat.length === 2, 'TG 那句也到家');
  await flushEventLoop();
  assert.deepEqual(tg.sent, [], 'TG 不回「家现在连不上」');

  const logs = ctx.logbook.query({ agent: 'w1', limit: 200 }).entries
    .filter(entry => entry.text.includes('本机止血那行没写进去'));
  assert.equal(logs.length, 0, '不再尝试本机止血写入，也没有它的失败日志');
  assert.equal(logs.some(entry => entry.text.includes('本机写不进去的一句')
    || entry.text.includes('TG 那句也写不进去')), false, '日志不带原文');
});

test('TG 走家：家已存下、本机写口和旧止血日志都不可用 ⇒ chat200带dmId、TG不回失败', async t => {
  const home = await fakeChatHome(t);
  const tg = fakeTelegram();
  const { call, ctx } = await bootMember(t, { homeUrl: home.url, telegram: tg.telegram });
  noLocalTurn(ctx);
  const insert = ctx.store.msg.insert;
  const realRun = insert.run.bind(insert);
  insert.run = (...args) => {
    if (args[0] === 'dm-w1') throw new Error('disk I/O error');
    return realRun(...args);
  };
  const realAppend = ctx.logbook.append.bind(ctx.logbook);
  ctx.logbook.append = entry => {
    if (String(entry?.text || '').includes('本机止血那行没写进去')) {
      throw new Error('ENOSPC: no space left on device');
    }
    return realAppend(entry);
  };
  t.after(() => { insert.run = realRun; ctx.logbook.append = realAppend; });

  const chat = await call('POST', '/api/agent/w1/chat', { message: '盘满也说送到了',
    clientMessageId: '00000000-0000-4000-8000-0000000000e2' });
  assert.equal(chat.status, 200, '家已经存下 ⇒ chat 照成功回，不因为日志写不进翻成 502');
  assert.equal(typeof chat.body.dmId, 'string', '带家里那条的 dmId');
  assert.equal(home.chat.length, 1, '家里一条');

  tg.telegram.emit('message', { agent: 'w1', text: 'TG 那句盘也满了', updateId: 82, chatId: 777 });
  await untilDone(() => home.chat.length === 2, 'TG 那句也到家');
  await flushEventLoop();
  assert.deepEqual(tg.sent, [], 'TG 不回「家现在连不上」');
});

test('家里收到 source：只有拉取型的私聊路收它，本机窗口 / 带 delivery / 别的值一律 400 且不入队不起轮', async t => {
  const crew = [
    normalizeAgent({ id: 'term', transport: 'terminal', terminal: { adapter: 'none' } }),
    normalizeAgent({ id: 'w-local', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp' }),
  ];
  const { call, ctx } = await boot(t, crew);
  const turns = noLocalTurn(ctx, 'w-local');
  const cmid = '00000000-0000-4000-8000-0000000000d1';
  const ok = await call('POST', '/api/agent/term/chat', { message: 'TG 的话', clientMessageId: cmid, source: 'telegram' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const row = ctx.store.msg.all.all('dm-term').filter(r => r.role === 'user')[0];
  assert.equal(JSON.parse(row.metadata).source, 'telegram', '家那一行记下它是 TG 来的');
  const pending = (await call('GET', '/api/dm/pending')).body.pending;
  assert.equal(pending.length, 1);

  const local = await call('POST', '/api/agent/w-local/chat', { message: '本机窗', source: 'telegram' });
  assert.equal(local.status, 400, '家里本机窗口不收 source');
  const delivery = await call('POST', '/api/agent/term/chat', { message: '带 delivery', source: 'telegram', delivery: 'group' });
  assert.equal(delivery.status, 400, '带 delivery 的不收');
  for (const bad of ['app', 7, '', null, true]) {
    const res = await call('POST', '/api/agent/term/chat', { message: '别的值', source: bad });
    assert.equal(res.status, 400, `source=${JSON.stringify(bad)} 要 400`);
  }
  assert.equal((await call('GET', '/api/dm/pending')).body.pending.length, 1, '其余一个都没进待递盘');
  assert.equal(ctx.store.msg.all.all('dm-term').filter(r => r.role === 'user').length, 1);
  assert.equal(turns.n, 0, '本机窗一次轮都没起');
  const plain = await call('POST', '/api/agent/term/chat', { message: '不带' });
  assert.equal(plain.status, 200, '不带 source 的照旧');
  assert.equal((await call('GET', '/api/dm/pending')).body.pending.length, 2);
});

test('TG：家是外面那种 ⇒ 那句照旧走本机路（本机一行、caller dm:telegram、家 0 个请求）', async t => {
  const home = await fakeChatHome(t);
  const tg = fakeTelegram();
  const { ctx } = await bootMember(t, { homeUrl: home.url, kind: 'external', telegram: tg.telegram });
  const runtime = ctx.manager.runtime('w1');
  const turns = [];
  runtime.send = async (message, options) => {
    turns.push({ message, options });
    const localSessionId = runtime.ensureLocalSession();
    options.onStart(localSessionId);
    return { text: '好', localSessionId };
  };
  tg.telegram.emit('message', { agent: 'w1', text: 'external 的 TG', updateId: 81, chatId: 777 });
  await untilDone(() => turns.length === 1, '本机一轮');
  assert.equal(turns[0].options.caller, 'dm:telegram');
  assert.equal(home.chat.length, 0, '一个家请求都没收到');
  assert.equal(ctx.store.msg.all.all('dm-w1').filter(r => r.role === 'user').length, 1);
  assert.deepEqual(tg.sent, [], '附件以外的回话也照旧由那一轮发 TG，这里不发');
});

test('私聊走家：一轮中途的回话也送回家（mousecrew reply 那条路），家连不上留一行、不重试', async t => {
  const home = await fakeChatHome(t);
  const member = await bootMember(t, { homeUrl: home.url });
  member.ctx.homeBridge.start();
  const untilConnected = async () => {
    for (let i = 0; i < 300; i++) {
      if (member.ctx.homeBridge.status().connected) return;
      await new Promise(r => setTimeout(r, 10));
    }
    assert.fail('bridge connect');
  };
  await untilConnected();
  assert.equal((await member.call('POST', '/api/dm/w1/post', { content: '中途插一句回话' })).status, 200);
  const untilPost = async () => {
    for (let i = 0; i < 300; i++) {
      if (home.posts.length) return;
      await new Promise(r => setTimeout(r, 10));
    }
    assert.fail('relay posted home');
  };
  await untilPost();
  const stored = member.ctx.store.msg.all.all('dm-w1').find(row => row.content === '中途插一句回话');
  const replyPairId = JSON.parse(stored.metadata).replyPairId;
  assert.match(replyPairId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(home.posts[0], { path: '/api/dm/kimi/post', body: { content: '中途插一句回话', replyPairId } },
    '同一编号在本机及家请求里，地址是窗口的家里地址');
  assert.ok(member.ctx.store.msg.all.all('dm-w1').some(row => row.content === '中途插一句回话'),
    '本机照存一份');

  // 家连不上：桥没连上 ⇒ 留一行「这句没送回家」，不炸路由
  const down = await bootMember(t, { homeUrl: 'http://127.0.0.1:1' });
  assert.equal((await down.call('POST', '/api/dm/w1/post', { content: '送不到的' })).status, 200);
  const untilRow = async () => {
    for (let i = 0; i < 300; i++) {
      if (down.ctx.store.msg.all.all('dm-w1').some(row => row.content.includes('这句没送回家'))) return;
      await new Promise(r => setTimeout(r, 10));
    }
    assert.fail('failure row written');
  };
  await untilRow();
  assert.ok(down.ctx.store.msg.all.all('dm-w1').some(row => row.role === 'assistant' && row.content === '送不到的'),
    '本机那份照存');
});

test('workspace DM relay records successful senders and leaves its original failure exit intact', async t => {
  const home = await fakeChatHome(t);
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-mouse-fixture-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const tokenFile = path.join(homeDir, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'relay-home-fixture-token' }), { mode: 0o600 });
  const workspaces = [{ id: 'relay-seat', displayName: 'Relay fixture', workDir: homeDir,
    homeIdentity: { id: 'fixture-mouse', aliases: [] } }];
  const raw = [
    { id: 'relay-main', homeIdentity: { id: 'fixture-mouse', aliases: [] } },
    { id: 'relay-side', homeIdentity: { id: 'fixture-mouse-s12345678', aliases: [] },
      side: { parent: 'relay-main', parentThread: 'relay-topic', branch: 'relay-branch', collected: false } },
  ].map(window => ({ ...window, workspace: 'relay-seat', transport: 'local', workDir: homeDir,
    runner: 'exec', exec: { command: '/bin/true' } }));
  const h = await boot(t, raw.map(window => normalizeAgent(window, workspaces)), {
    homeBridge: { kind: 'mousecrew', privateUrl: home.url, publicUrl: home.url, tokenFile },
  }, { workspaces, agents: raw });
  h.ctx.homeBridge.start();
  const wait = async check => {
    for (let i = 0; i < 300; i++) { if (check()) return; await new Promise(r => setTimeout(r, 10)); }
    assert.fail('workspace relay did not settle');
  };
  const sentFile = path.join(h.dir, 'home-dm-sent.json');
  const saved = () => fs.existsSync(sentFile) ? JSON.parse(fs.readFileSync(sentFile, 'utf8'))['fixture-mouse'] : null;
  await wait(() => h.ctx.homeBridge.status().connected);
  assert.equal((await h.call('POST', '/api/dm/relay-main/post', { content: 'main relay fixture' })).status, 200);
  await wait(() => saved()?.windowId === 'relay-main');
  const first = saved();
  home.failPost = true;
  assert.equal((await h.call('POST', '/api/dm/relay-side/post', { content: 'failed relay fixture' })).status, 200);
  await wait(() => h.ctx.store.msg.all.all('dm-relay-side').some(row => row.content.includes('这句没送回家')));
  assert.deepEqual(saved(), first, 'failed relay cannot overwrite the last successful window');
  assert.equal(home.posts.length, 2, 'failed relay is not retried');
  home.failPost = false;
  assert.equal((await h.call('POST', '/api/dm/relay-side/post', { content: 'side relay fixture' })).status, 200);
  await wait(() => saved()?.windowId === 'relay-side');
  assert.equal(h.ctx.homeBridge.dmSent.windowFor(h.ctx.manager.list()).id, 'relay-side');
  assert.deepEqual(Object.keys(saved()).sort(), ['sentAt', 'windowId']);
  assert.equal(home.group.length, 0);
});

test('私聊走家：插话续轮的回话经真 done 那支送回家（followup 接线）', async t => {
  const home = await fakeChatHome(t);
  const { ctx } = await bootMember(t, { homeUrl: home.url });
  ctx.homeBridge.start();
  for (let i = 0; i < 300 && !ctx.homeBridge.status().connected; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  // 插进来那批全是鼠 ⇒ 续轮回话带「不再叫人」
  ctx.homeBridge.delivery.onGroupInterject('w1', ['assistant']);
  ctx.manager.emit('done', { agent: 'w1', text: '续轮的回话', caller: 'group:bridge',
    interjectionFollowup: true, showReply: true });
  for (let i = 0; i < 300 && !home.group.length; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(home.group.length, 1, '续轮回话送到家的群');
  assert.deepEqual(home.group[0], { sender: 'kimi', content: '续轮的回话', reDispatch: false });
});
test('threads: a new thread starts as an idea, with no way to file it as already running', async (t) => {
  const { call } = await boot(t);
  const made = await newThread(call, 'caching');
  assert.equal(made.status, 'discussing');
  assert.deepEqual(made.plan, []);
  assert.deepEqual(made.log, []);
  // Naming it twice is a conflict, not a silent overwrite of someone else's thread.
  const duplicate = await call('POST', '/api/threads', {
    name: 'caching', owner: 'other', project: made.project,
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error, 'thread_exists');
});

test('threads: set refuses plan and snapshot, over HTTP', async (t) => {
  const { call } = await boot(t);
  await newThread(call, 'caching');
  const plan = await call('PATCH', '/api/threads/caching', { field: 'plan', value: 'sneaking it in' });
  assert.equal(plan.status, 400);
  assert.equal(plan.body.error, 'plan_not_settable');

  const snap = await call('PATCH', '/api/threads/caching', { field: 'snapshot', value: 'done I guess' });
  assert.equal(snap.status, 400);
  assert.equal(snap.body.error, 'snapshot_not_settable');
});

test('threads: the only road to done is finish, and finish needs a snapshot', async (t) => {
  const { call } = await boot(t);
  await newThread(call, 'caching');

  const viaSet = await call('PATCH', '/api/threads/caching', { field: 'status', value: 'done' });
  assert.equal(viaSet.status, 400);
  assert.equal(viaSet.body.error, 'status_has_own_door');

  const bare = await call('POST', '/api/threads/caching/finish', {});
  assert.equal(bare.status, 400);
  assert.equal(bare.body.error, 'snapshot_required');

  const ok = await call('POST', '/api/threads/caching/finish', { snapshot: 'shipped; retry path untested' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.status, 'done');
  assert.equal(ok.body.data.snapshot, 'shipped; retry path untested');
});

test('threads: a log line must declare one intent — none and two are both refused', async (t) => {
  const { call } = await boot(t);
  await newThread(call, 'caching');

  const none = await call('POST', '/api/threads/caching/log', { who: 'shu', what: 'poked at it' });
  assert.equal(none.status, 400);
  assert.equal(none.body.error, 'log_intent_required');

  const two = await call('POST', '/api/threads/caching/log', { who: 'shu', what: 'x', check: 1, no_plan_change: true });
  assert.equal(two.status, 400);
  assert.equal(two.body.error, 'log_intent_ambiguous');

  const one = await call('POST', '/api/threads/caching/log', { who: 'shu', what: 'read the code, no changes yet', no_plan_change: true });
  assert.equal(one.status, 200);
  assert.equal(one.body.data.log.length, 1);
});

test('threads: nobody can rewrite or delete a log line, including whoever wrote it', async (t) => {
  const { call, ctx } = await boot(t);
  await newThread(call, 'caching');
  await call('POST', '/api/threads/caching/log', { who: 'shu', what: 'wrote it wrong', no_plan_change: true });

  assert.throws(() => ctx.store.db.exec("UPDATE thread_log SET what = 'actually right'"), /append-only/);
  assert.throws(() => ctx.store.db.exec('DELETE FROM thread_log'), /append-only/);
  // The line is still there, unchanged. A correction goes on the next line.
  const after = await call('GET', '/api/threads/caching');
  assert.equal(after.body.log[0].what, 'wrote it wrong');
});

test('threads: a log line and the plan change it describes land together or not at all', async (t) => {
  const { call } = await boot(t);
  await newThread(call, 'caching');
  await call('POST', '/api/threads/caching/plan', { items: ['schema', 'routes'] });

  // Ticking an item that does not exist must leave no log line behind, or the log would
  // point at a plan state that never happened.
  const bad = await call('POST', '/api/threads/caching/log', { who: 'shu', what: 'ticked 9', check: 9, evidence: 'commit abc' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'plan_item_not_found');
  const after = await call('GET', '/api/threads/caching');
  assert.equal(after.body.log.length, 0, 'a refused plan change must not leave a log line');

  const good = await call('POST', '/api/threads/caching/log', { who: 'shu', what: 'schema is in', check: 1, evidence: 'schema.test.js 全绿' });
  assert.equal(good.status, 200);
  assert.equal(good.body.data.plan[0].done, 1);
  assert.equal(good.body.data.log.length, 1);
});

test('threads: a tick can be taken back, because the plan is where we are now', async (t) => {
  const { call } = await boot(t);
  await newThread(call, 'caching');
  await call('POST', '/api/threads/caching/plan', { items: ['schema'] });
  assert.equal((await call('POST', '/api/threads/caching/plan/1/check')).status, 400,
    'the bare check door is sealed — a tick without evidence cannot be audited');
  assert.equal((await call('POST', '/api/threads/caching/plan/1/check')).body.error, 'use_log_check');
  await call('POST', '/api/threads/caching/log', { who: 'shu', what: 'schema is in', check: 1, evidence: 'tests green' });
  assert.equal((await call('GET', '/api/threads/caching')).body.plan[0].done, 1);
  await call('POST', '/api/threads/caching/plan/1/uncheck');
  assert.equal((await call('GET', '/api/threads/caching')).body.plan[0].done, 0);
});

test('threads: archiving without a snapshot needs a reason; with one it does not', async (t) => {
  const { call } = await boot(t);
  await newThread(call, 'abandoned');
  const bare = await call('POST', '/api/threads/abandoned/archive', {});
  assert.equal(bare.status, 400);
  assert.equal(bare.body.error, 'why_required');

  const withWhy = await call('POST', '/api/threads/abandoned/archive', { why: 'folded into caching' });
  assert.equal(withWhy.status, 200);
  assert.equal(withWhy.body.data.archived, true);

  // Soft delete: it is out of the default list but its history is still readable.
  assert.equal((await call('GET', '/api/threads')).status, 400);
  assert.equal((await call('GET', '/api/threads?thread=abandoned')).body.threads.length, 0);
  assert.equal((await call('GET', '/api/threads?archived=all&thread=abandoned')).body.threads[0].name, 'abandoned');
  assert.equal((await call('GET', '/api/threads/abandoned')).status, 200);

  const undone = await call('POST', '/api/threads/abandoned/archive', { undo: true });
  assert.equal(undone.body.data.archived, false);
});

test('threads: prev is one-way and must point at something real', async (t) => {
  const { call } = await boot(t);
  const v1 = await newThread(call, 'v1');
  assert.equal((await call('POST', '/api/threads', {
    name: 'v2', owner: 'shu', prev: 'ghost', project: v1.project,
  })).status, 400);
  const v2 = await newThread(call, 'v2');
  assert.equal(v2.prev, null);
  assert.equal((await call('PATCH', '/api/threads/v2', { field: 'prev', value: 'v1' })).body.data.prev, 'v1');
  assert.equal((await call('PATCH', '/api/threads/v2', { field: 'prev', value: 'v2' })).status, 400);
});

test('threads: the API is behind the token like everything else', async (t) => {
  const { call } = await boot(t);
  assert.equal((await call('GET', '/api/threads', undefined, { token: null })).status, 401);
  assert.equal((await call('POST', '/api/threads', { name: 'x', owner: 'y' }, { token: null })).status, 401);
});

test('threads: writes to an archived thread are refused, not silently accepted', async (t) => {
  const { call } = await boot(t);
  await newThread(call, 'shelved');
  await call('POST', '/api/threads/shelved/archive', { why: 'not now' });

  // Archived threads are out of the default listing. A write that succeeds here lands
  // somewhere nobody is looking — which is the whole reason this is refused rather than
  // allowed-but-hidden.
  for (const [method, route, body] of [
    ['PATCH', '/api/threads/shelved', { field: 'next', value: 'x' }],
    ['POST', '/api/threads/shelved/log', { who: 'shu', what: 'x', no_plan_change: true }],
    ['POST', '/api/threads/shelved/plan', { items: ['x'] }],
    ['POST', '/api/threads/shelved/finish', { snapshot: 'x' }],
  ]) {
    const r = await call(method, route, body);
    assert.equal(r.status, 400, `${method} ${route} should refuse`);
    assert.equal(r.body.error, 'thread_archived');
  }

  // Reading still works, and un-archiving reopens it for writing.
  assert.equal((await call('GET', '/api/threads/shelved')).status, 200);
  await call('POST', '/api/threads/shelved/archive', { undo: true });
  assert.equal((await call('PATCH', '/api/threads/shelved', { field: 'next', value: 'x' })).status, 200);
});