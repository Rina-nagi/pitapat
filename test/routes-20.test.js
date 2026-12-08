const { BRIDGED_CREW, BRIDGED_PUSH, assert, boot, bootMember, fakeChatHome, fakeTelegram, flushEventLoop, fs, http, noLocalTurn, normalizeAgent, os, path, png, test, untilDone } = require('./routes-helpers.cjs');


test('bridged roster: 「不再叫人」的记号存库、实时推送、历史补拉三处都带，reDispatch 默认不带', async (t) => {
  const { call, ctx } = await boot(t, BRIDGED_CREW);
  await call('POST', '/api/group/roster', { device: 'dev-a', entries: BRIDGED_PUSH });
  const pushed = [];
  t.mock.method(ctx.hub, 'broadcast', (event) => { pushed.push(event); });

  const plain = await call('POST', '/api/group/post', { sender: 'visitor', content: '普通一句' });
  assert.equal(plain.status, 200);
  const marked = await call('POST', '/api/group/post', { sender: 'mouseb', content: '被回话叫醒的回话', reDispatch: false });
  assert.equal(marked.status, 200);

  const broadcastRows = pushed.filter(event => event.type === 'message');
  assert.equal(broadcastRows[0].noDispatch, undefined, 'reDispatch 缺省 true 不带记号');
  assert.equal(broadcastRows[1].noDispatch, true, '实时推送带记号');

  const history = (await call('GET', '/api/group/history')).body.messages;
  assert.equal(JSON.parse(history[0].metadata).noDispatch, undefined);
  assert.equal(JSON.parse(history[1].metadata).noDispatch, true, '历史补拉（metadata）带记号，和实时一样');
});

test('bridged reply home: 成员回话进家那道门——带 reDispatch:false 的 @ 不派，不带的派', async (t) => {
  const { call, ctx } = await boot(t, BRIDGED_CREW);
  await call('POST', '/api/group/roster', { device: 'dev-a', entries: BRIDGED_PUSH });
  const sent = [];
  ctx.manager.runtime = (id) => ({ send: async () => { sent.push(id); return { text: '' }; } });

  // Z（登记来的成员）回话 @ 家本机窗，带 reDispatch:false ⇒ 存下这句，X 不被派
  const marked = await call('POST', '/api/group/post',
    { sender: 'mouseb', content: '@本机窗 回你一句', reDispatch: false });
  assert.equal(marked.status, 200);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.ok(!sent.includes('local-one'), '带记号的成员回话：家本机窗没被叫醒');

  // 同一句不带 reDispatch ⇒ X 被派
  const plain = await call('POST', '/api/group/post', { sender: 'mouseb', content: '@本机窗 回你一句' });
  assert.equal(plain.status, 200);
  for (let n = 0; n < 100 && !sent.includes('local-one'); n++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(sent.includes('local-one'), '第一跳的成员回话：家本机窗被叫醒');

  const history = (await call('GET', '/api/group/history')).body.messages;
  assert.equal(history.filter(row => row.content === '@本机窗 回你一句').length, 2, '两句都存下');
});

test('bridged roster: 撞名不分大小写——异体同名拒掉，@ 异体名照旧认到本机窗', async (t) => {
  const crew = [{ id: 'local-one', transport: 'local', runner: 'exec', exec: { command: '/bin/true' },
    workDir: '/tmp', displayName: 'MouseB' }].map(normalizeAgent);
  const { call, ctx } = await boot(t, crew);
  const push = await call('POST', '/api/group/roster', { device: 'dev-a', entries: [
    { id: 'guest', mouse: 'guest', name: 'mouseb', kind: 'main', thread: null, collected: false },
  ] });
  assert.equal(push.status, 200);
  assert.deepEqual(push.body.accepted, []);
  assert.deepEqual(push.body.rejected, [{ id: 'guest', reason: 'taken', clash: 'mouseb' }],
    'mouseb 撞本机显示名 MouseB（认人不分大小写，登记也不分）');
  // 就算冒名者带着更近的活跃，@ 异体名认到的也还是本机窗（真实身份解析，同审计探针）
  const activity = { spoken: new Map([['guest', '2026-11-08T00:00:00.000Z']]) };
  assert.deepEqual(ctx.identity.computeMentionTargets('@mouseb 在吗', 'visitor', activity), ['local-one'],
    '@mouseb 只认到本机的 MouseB');
});

test('bridged roster: 经路由——离线以后那台报一次状态 ⇒ 回到在线（presence 那一下有钉）', async (t) => {
  const { call } = await boot(t, BRIDGED_CREW);
  await call('POST', '/api/group/roster', { device: 'dev-a', entries: [BRIDGED_PUSH[0]] });
  const online = async () => (await call('GET', '/api/agents/status')).body.mouseb;
  assert.equal((await online()).online, true, '刚推完名册在线');
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  try {
    const idle = await online();
    assert.equal(idle.online, false, '61 秒没动静 ⇒ 离线');
    assert.equal(idle.state, 'offline');
    const presence = await call('POST', '/api/agents/presence', { agents: { mouseb: { state: 'idle' } } });
    assert.deepEqual(presence.body.accepted, ['mouseb']);
    const back = await online();
    assert.equal(back.online, true, '报一次状态 ⇒ 回到在线');
    assert.equal(back.state, 'idle');
  } finally {
    Date.now = realNow;
  }
});

test('bridged reply home: 经真 agents.js 的 done 那支——家收到回话，本机对话照旧存一份', async (t) => {
  // 假家：真 HomeBridge 经本机 http 连上去；记 /api/group/post 的原文
  const homeState = { posts: [], streams: new Set() };
  const homeServer = http.createServer((req, res) => {
    if (req.url.includes('/events')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': opened\\n\\n');
      homeState.streams.add(res);
      res.on('close', () => homeState.streams.delete(res));
      return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/api/group/post') homeState.posts.push(JSON.parse(body));
      res.setHeader('Content-Type', 'application/json');
      if (req.url.startsWith('/api/group/history')) res.end('{"messages":[],"older":null}');
      else if (req.url === '/api/dm/pending') res.end('{"pending":[]}');
      else if (req.url === '/api/group/roster') res.end('{"ok":true,"accepted":[],"rejected":[]}');
      else res.end('{"ok":true}');
    });
  });
  await new Promise(resolve => homeServer.listen(0, '127.0.0.1', resolve));
  t.after(() => { homeServer.closeAllConnections(); homeServer.close(); });
  const homeUrl = `http://127.0.0.1:${homeServer.address().port}`;
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-token-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const homeTokenFile = path.join(homeDir, 'token.json');
  fs.writeFileSync(homeTokenFile, JSON.stringify({ token: 'fake-home-token-for-routes-test' }), { mode: 0o600 });

  const crew = [normalizeAgent({ id: 'w1', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp', displayName: '甲窗',
    homeIdentity: { id: 'kimi', aliases: [] } })];
  const { ctx } = await boot(t, crew, {
    homeBridge: { kind: 'mousecrew', privateUrl: homeUrl, publicUrl: homeUrl, tokenFile: homeTokenFile },
  });
  ctx.homeBridge.start();
  const until = async (check, what) => {
    for (let i = 0; i < 300; i++) { if (check()) return; await new Promise(r => setTimeout(r, 10)); }
    assert.fail(`${what} did not settle`);
  };
  await until(() => ctx.homeBridge.status().connected, 'bridge connect');

  // 家里真递进来过一批（人话）——onGroupStart 是回话那块挂到真 delivery 上的
  ctx.homeBridge.delivery.onGroupStart?.('w1', ['user']);
  ctx.manager.emit('done', { agent: 'w1', text: '回家这句', caller: 'group:bridge',
    background: true, showReply: true });
  await until(() => homeState.posts.length === 1, 'reply posted home');
  assert.deepEqual(homeState.posts[0], { sender: 'kimi', content: '回家这句', reDispatch: true },
    '家收到回话：sender 是窗口自己的家里地址、可叫人');
  const local = ctx.store.msg.recent.all('dm-w1', 10);
  assert.ok(local.some(row => row.role === 'assistant' && row.content === '回家这句'),
    '本机对话里照旧存一份');

  // report 在 showReply 闸之前：不亮出来的回话也回家（顺序有钉）
  ctx.homeBridge.delivery.onGroupStart?.('w1', ['user']);
  ctx.manager.emit('done', { agent: 'w1', text: '不亮出来的', caller: 'group:bridge',
    background: true, showReply: false });
  await until(() => homeState.posts.length === 2, 'quiet reply posted home');
  assert.equal(homeState.posts[1].content, '不亮出来的');
  assert.ok(ctx.store.msg.recent.all('dm-w1', 10).some(row => row.role === 'assistant' && row.content === '不亮出来的'),
    'showReply false 的回话也在本机对话里留一份');
});
test('私聊走家：成员发一句 ⇒ 先存进家（家收到请求带 clientMessageId），本机不留行、不交给 runtime', async t => {
  const home = await fakeChatHome(t);
  const { call, ctx } = await bootMember(t, { homeUrl: home.url });
  const runtime = ctx.manager.runtime('w1');
  let sent = 0;
  runtime.send = async () => { sent++; throw new Error('不该交给 runtime'); };
  runtime.interject = () => { sent++; throw new Error('不该交给 runtime'); };
  const cmid = '00000000-0000-4000-8000-0000000000b1';
  const result = await call('POST', '/api/agent/w1/chat', { message: '从成员这台说一句', clientMessageId: cmid });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.dmId, 'home-dm-1');
  assert.equal(sent, 0, 'runtime 一次都没被调');
  assert.deepEqual(home.chat, [{ path: '/api/agent/kimi/chat',
    body: { message: '从成员这台说一句', clientMessageId: cmid } }], '家收到转发，地址是窗口的家里地址');
  assert.equal(ctx.store.msg.all.all('dm-w1').length, 0, '她的话只存家，不再写本机止血行');
});

test('私聊走家：家连不上 ⇒ 502 home_unreachable、本机不插行不直投；家回 4xx ⇒ 透传家的码', async t => {
  const down = await bootMember(t, { homeUrl: 'http://127.0.0.1:1' });
  const refused = await down.call('POST', '/api/agent/w1/chat', { message: '家不在' });
  assert.equal(refused.status, 502);
  assert.equal(refused.body.code, 'home_unreachable');
  assert.equal(down.ctx.store.msg.all.all('dm-w1').length, 0, '本机什么都没进');

  const home = await fakeChatHome(t, { chatStatus: 404 });
  const rejected = await bootMember(t, { homeUrl: home.url });
  const result = await rejected.call('POST', '/api/agent/w1/chat', { message: '家不认这窗' });
  assert.equal(result.status, 404, '回家里的码');
  assert.equal(result.body.code, 'home_rejected');
  assert.equal(result.body.error, 'unknown agent "kimi"');
  assert.equal(rejected.ctx.store.msg.all.all('dm-w1').length, 0);
});

test('私聊走家：家不再认这台设备的钥匙 ⇒ 403 一句人话、不带家的英文码，本机零行', async t => {
  const home = await fakeChatHome(t, { chatStatus: 401, chatError: 'unauthorized' });
  const member = await bootMember(t, { homeUrl: home.url });
  const result = await member.call('POST', '/api/agent/w1/chat', { message: '家收回了钥匙' });
  assert.deepEqual(result, { status: 403,
    body: { error: '家不再认这台设备的钥匙（可能已被收回），暂时读写不了家里的东西。', code: 'home_key_rejected' } });
  assert.equal(home.chat.length, 1, '请求到了家，是家拒的');
  assert.equal(member.ctx.store.msg.all.all('dm-w1').length, 0);
});

test('私聊走家：附件和字一起转家、本机不存；界面重发 ⇒ 家只一行、本机零行', async t => {
  const home = await fakeChatHome(t);
  const { call, ctx } = await bootMember(t, { homeUrl: home.url });
  const withFile = await call('POST', '/api/agent/w1/chat', {
    message: '带张图', attachments: [{ name: 'a.png', type: 'image/png', data: 'AA==' }],
  });
  assert.equal(withFile.status, 200);
  assert.equal(home.chat.length, 1, '字和附件一起到家');
  assert.deepEqual(home.chat[0].body.attachments, [{ name: 'a.png', type: 'image/png', data: 'AA==' }]);
  assert.equal(ctx.store.msg.all.all('dm-w1').length, 0, '本机不存');

  const cmid = '00000000-0000-4000-8000-0000000000b2';
  const first = await call('POST', '/api/agent/w1/chat', { message: '重发试', clientMessageId: cmid });
  const retry = await call('POST', '/api/agent/w1/chat', { message: '重发试', clientMessageId: cmid });
  assert.equal(first.body.dmId, retry.body.dmId, '家那头只存一行（回同一个 dmId）');
  assert.equal(home.chat.length, 3, '重发照样到家（家认重发）');
  assert.equal(ctx.store.msg.all.all('dm-w1').length, 0, '重发也不存本机');
});

test('私聊走家：没家里地址的窗、external 的家、delivery 那两种 ⇒ 一字不变走本机', async t => {
  const home = await fakeChatHome(t);
  const bare = await bootMember(t, { homeUrl: home.url, windows: [
    { id: 'w-bare', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
  ] });
  const bareRuntime = bare.ctx.manager.runtime('w-bare');
  let bareSent = 0;
  bareRuntime.send = async (message, options) => {
    bareSent++;
    const localSessionId = bareRuntime.ensureLocalSession();
    options.onStart?.(localSessionId);
    return { text: '本机回', localSessionId };
  };
  const bareResult = await bare.call('POST', '/api/agent/w-bare/chat', { message: '没家里地址' });
  assert.equal(bareResult.status, 200);
  assert.equal(bareSent, 1, '没家里地址 ⇒ 本机直投');
  assert.equal(bare.ctx.store.msg.all.all('dm-w-bare').filter(row => row.role === 'user').length, 1);

  const external = await bootMember(t, { homeUrl: home.url, kind: 'external' });
  const externalRuntime = external.ctx.manager.runtime('w1');
  let externalSent = 0;
  externalRuntime.send = async (message, options) => {
    externalSent++;
    const localSessionId = externalRuntime.ensureLocalSession();
    options.onStart?.(localSessionId);
    return { text: '本机回', localSessionId };
  };
  await external.call('POST', '/api/agent/w1/chat', { message: 'external 照旧' });
  assert.equal(externalSent, 1);

  const lifetick = await bare.call('POST', '/api/agent/w-bare/chat', { message: '', delivery: 'lifetick' });
  assert.equal(lifetick.status, 400, '空 message 照旧 400（delivery 支在转发支前面）');
  assert.equal(home.chat.length, 0, '三种情形家一个请求都没收到');
});

test('私聊走家：家记下 clientMessageId——拉取型窗口那段的存行、事件、重发只一行', async t => {
  const crew = [normalizeAgent({ id: 'term', transport: 'terminal', terminal: { adapter: 'none' } })];
  const { call, ctx } = await boot(t, crew);
  const cmid = '00000000-0000-4000-8000-0000000000c1';
  const first = await call('POST', '/api/agent/term/chat', { message: '家里收一句', clientMessageId: cmid });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const row = ctx.store.msg.all.all('dm-term')[0];
  assert.equal(JSON.parse(row.metadata).clientMessageId, cmid, '存的那行带上');
  assert.equal(JSON.parse(row.metadata).dmId, first.body.dmId);
  const pending = (await call('GET', '/api/dm/pending')).body.pending;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].clientMessageId, cmid, '推出去的事件带上');
  assert.equal(pending[0].homeMessageId, row.id, '家行号来自这次真实存下的原话');
  assert.deepEqual(Object.keys(pending[0]).sort(),
    ['clientMessageId', 'content', 'dmId', 'homeMessageId', 'sender', 'target', 'ts', 'type'], '事件保留原字段并带家行号');
  const retry = await call('POST', '/api/agent/term/chat', { message: '家里收一句', clientMessageId: cmid });
  assert.equal(retry.body.dmId, first.body.dmId);
  assert.equal(ctx.store.msg.all.all('dm-term').length, 1, '家那头只存一行');
  assert.equal((await call('GET', '/api/dm/pending')).body.pending.length, 1, '只推一次');
  // 不带的照旧：两条两个 dmId
  await call('POST', '/api/agent/term/chat', { message: '不带的一' });
  await call('POST', '/api/agent/term/chat', { message: '不带的二' });
  assert.equal(ctx.store.msg.all.all('dm-term').filter(row => row.role === 'user').length, 3);
});

test('私聊走家：手机推送只由家响一次——家收登记窗回话推一次；成员 dm:home 那轮不推；external 照旧', async t => {
  const pushes = [];
  const phonePush = { async notify(kind, windowId, displayName, text) {
    pushes.push({ kind, windowId, displayName, text });
    return { targets: 1, sent: 1, failed: 0 };
  } };
  // 家的样子：登记来的窗（bridged）回话 ⇒ 推；本机窗、手写拉取型 ⇒ 不推
  const homeSide = await boot(t, [normalizeAgent({ id: 'w-local', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp' }),
    normalizeAgent({ id: 'w-term', transport: 'terminal', terminal: { adapter: 'none' } })], {}, undefined, { phonePush });
  await homeSide.call('POST', '/api/group/roster', { device: 'dev-a', entries: [
    { id: 'mouseb', mouse: 'mouseb', name: 'B鼠', kind: 'main' },
  ] });
  assert.equal((await homeSide.call('POST', '/api/dm/mouseb/post', { content: '别处的鼠回一句' })).status, 200);
  assert.equal((await homeSide.call('POST', '/api/dm/w-local/post', { content: '本机窗回一句' })).status, 200);
  assert.equal((await homeSide.call('POST', '/api/dm/w-term/post', { content: '手写拉取型回一句' })).status, 200);
  assert.deepEqual(pushes.map(push => push.windowId), ['mouseb'], '只有登记来的那扇推了一次');
  assert.equal(pushes[0].kind, 'reply');
  assert.equal(pushes[0].text, '别处的鼠回一句');

  // 成员的样子：dm:home 那轮 ⇒ 不推（家推）；本机私聊那轮 ⇒ 照旧推；external ⇒ dm:home 也照旧推
  const home = await fakeChatHome(t);
  const member = await bootMember(t, { homeUrl: home.url, phonePush });
  member.ctx.manager.emit('done', { agent: 'w1', text: '走家那轮的回话', caller: 'dm:home',
    background: true, showReply: true, localSessionId: 's1' });
  member.ctx.manager.emit('done', { agent: 'w1', text: '本机私聊的回话', caller: 'dm',
    background: false, showReply: true, localSessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(pushes.map(push => push.windowId), ['mouseb', 'w1'], '成员 dm:home 那轮没推，本机那轮照推');

  const external = await bootMember(t, { homeUrl: home.url, kind: 'external', phonePush });
  external.ctx.manager.emit('done', { agent: 'w1', text: 'external 的 dm:home', caller: 'dm:home',
    background: true, showReply: true, localSessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pushes.at(-1).text, 'external 的 dm:home', 'external 一字不变');
});
test('TG 走家：成员收到一句 ⇒ 家收到带 source 的转发、本机零行、runtime 0 次、这里不发 TG', async t => {
  const home = await fakeChatHome(t);
  const tg = fakeTelegram();
  const { ctx } = await bootMember(t, { homeUrl: home.url, telegram: tg.telegram });
  const turns = noLocalTurn(ctx);
  tg.telegram.emit('message', { agent: 'w1', text: 'TG 上的一句', updateId: 41, chatId: 777 });
  await untilDone(() => home.chat.length === 1, '转家');
  await flushEventLoop();
  assert.equal(home.chat[0].path, '/api/agent/kimi/chat', '打到窗口的家里地址');
  const body = home.chat[0].body;
  assert.equal(body.message, 'TG 上的一句');
  assert.equal(body.source, 'telegram', '家那头按它认 TG');
  assert.match(body.clientMessageId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'UUID 形状（家的口子只收 UUID）');
  assert.equal(Object.hasOwn(body, 'token'), false, 'token 不进请求体');
  assert.equal(ctx.store.msg.all.all('dm-w1').length, 0, 'TG原话也只存家');
  assert.equal(turns.n, 0, '不交给本机 runtime');
  assert.deepEqual(tg.sent, [], '这一下不发 TG：回话由家的 dm:home 那一轮走');
});

test('TG 走家：家连不上 / 家拒了 / 回了没 dmId ⇒ TG 各收一句、本机 0 行、runtime 0 次', async t => {
  const down = fakeTelegram();
  const downMember = await bootMember(t, { homeUrl: 'http://127.0.0.1:1', telegram: down.telegram });
  const downTurns = noLocalTurn(downMember.ctx);
  down.telegram.emit('message', { agent: 'w1', text: '家不在', updateId: 51, chatId: 777 });
  await untilDone(() => down.sent.length === 1, 'TG 收到连不上那句');
  assert.equal(down.sent[0].text, '没有收下这条消息：家现在连不上，请稍后再发。');
  assert.equal(downMember.ctx.store.msg.all.all('dm-w1').length, 0, '本机 0 行');
  assert.equal(downTurns.n, 0);

  const refusedHome = await fakeChatHome(t, { chatStatus: 404 });
  const refused = fakeTelegram();
  const refusedMember = await bootMember(t, { homeUrl: refusedHome.url, telegram: refused.telegram });
  const refusedTurns = noLocalTurn(refusedMember.ctx);
  refused.telegram.emit('message', { agent: 'w1', text: '家不认', updateId: 52, chatId: 777 });
  await untilDone(() => refused.sent.length === 1, 'TG 收到家没收下那句');
  assert.equal(refused.sent[0].text, '没有收下这条消息：家没有收下。');
  assert.equal(refusedMember.ctx.store.msg.all.all('dm-w1').length, 0);
  assert.equal(refusedTurns.n, 0);

  const noIdHome = await fakeChatHome(t, { chatNoId: true });
  const noId = fakeTelegram();
  const noIdMember = await bootMember(t, { homeUrl: noIdHome.url, telegram: noId.telegram });
  const noIdTurns = noLocalTurn(noIdMember.ctx);
  noId.telegram.emit('message', { agent: 'w1', text: '家收了没给号', updateId: 53, chatId: 777 });
  await untilDone(() => noId.sent.length === 1, 'TG 收到家没给号那句');
  assert.equal(noId.sent[0].text, '没有收下这条消息：家没有收下。', '回了没 dmId 和拒了同一句');
  assert.equal(noIdMember.ctx.store.msg.all.all('dm-w1').length, 0);
  assert.equal(noIdTurns.n, 0);

  const said = [...down.sent, ...refused.sent, ...noId.sent].map(s => s.text).join('\n');
  assert.equal(/member-to-home-fixture-token|127\.0\.0\.1|unknown agent/.test(said), false, said);
});

test('TG 走家：带图或文件 ⇒ 字和附件转家、不存工作目录、runtime 0 次', async t => {
  const home = await fakeChatHome(t);
  const tg = fakeTelegram();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'member-tg-home-attachment-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const { ctx } = await bootMember(t, { homeUrl: home.url, telegram: tg.telegram, windows: [
    { id: 'w1', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir,
      displayName: '甲窗', homeIdentity: { id: 'kimi', aliases: [] } }] });
  const turns = noLocalTurn(ctx);
  const before = fs.readdirSync(workDir).sort();
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  tg.telegram.emit('message', { agent: 'w1', text: 'caption', updateId: 61, chatId: 777,
    attachments: [{ name: 'phone.jpg', type: 'image/jpeg', data: png.toString('base64') }] });
  await untilDone(() => home.chat.length === 1, 'TG 附件到家');
  assert.deepEqual(tg.sent, []);
  await flushEventLoop();
  assert.deepEqual(home.chat[0].body.attachments, [{ name: 'phone.jpg', type: 'image/jpeg', data: png.toString('base64') }]);
  assert.deepEqual(fs.readdirSync(workDir).sort(), before, '工作目录里没多东西');
  assert.equal(turns.n, 0, '没起轮');
});