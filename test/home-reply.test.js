'use strict';

// home-reply.test.js — 家是壳子时，家里递来的那一轮回完，回话送回家（生死表二
// 每行一条）。真 HomeBridge 连假家（本机 http 服务），manager 是带真事件的假窗；
// done 那一下照 agents.js 的样子调 report。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { createFakeProcess: fakeProcess } = require('./fixtures/pi-fixture');
const HomeBridge = require('../src/lib/HomeBridge');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { normalizeAgent } = require('../src/config');
const { createHomeReply } = require('../src/lib/home-reply');
const sendBackgroundMessage = require('../src/lib/background-message');
const { LogBook, createSay } = require('../src/lib/logbook');
const { createAgentDoneHandler } = require('../src/lib/agent-done');
const { createHomeReplyPush } = require('../src/lib/home-reply-push');
const { createHomeDmForward } = require('../src/lib/home-dm-forward');

const token = 'home-reply-fixture-not-a-real-token';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// 期限按墙钟算、短过单条测试 20 秒限时：等不到时报的是这一句（等什么、等了多久、最后看到什么），不是整条被取消。
// 每圈先看条件再看期限：进程被卡住、醒来已过期限时，期限前就成了的条件照样认；还不成才报错停住。
const UNTIL_MS = 12_000;
async function until(check, what = 'home reply condition', seen = null) {
  const started = Date.now();
  let checks = 0;
  for (;;) {
    checks += 1;
    if (check()) return;
    if (Date.now() - started >= UNTIL_MS) break;
    await sleep(10);
  }
  let last = '';
  if (seen) {
    try { last = `; last seen: ${JSON.stringify(seen())}`; } catch (error) { last = `; last seen threw: ${error.message}`; }
  }
  assert.fail(`${what} did not settle after ${Date.now() - started}ms (${checks} checks)${last}`);
}

function directory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-reply-'));
  return dir;
}

// 假 pi 子进程拿这个临时目录当工作目录：产品 destroy() 只发 SIGTERM / SIGKILL（都是 unref
// 的计时器，不等它退），所以收尾要自己等它 exit，Windows 上才删得掉目录。限时盖过产品
// 自己 5 秒的 SIGKILL 兜底。
function waitForExit(proc, timeoutMs) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(
      `fake pi child ${proc.pid} still running after ${timeoutMs}ms`)), timeoutMs);
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

const MAIN = { id: 'w-main', workspace: 'seat', transport: 'local', displayName: '潮',
  homeIdentity: { id: 'kimi', aliases: [] }, workspaceIdentity: { id: 'kimi', aliases: ['潮'] } };
const SIDE = { id: 'w-side', workspace: 'seat', transport: 'local', displayName: '潮 · 实验线',
  homeIdentity: { id: 'kimi-s12345678', aliases: ['潮 · 实验线'] },
  workspaceIdentity: { id: 'kimi', aliases: ['潮'] },
  side: { parent: 'w-main', branch: '实验线', parentThread: '实验线', collected: false } };

async function fakeHome() {
  const state = { requests: [], streams: new Set(), failGroupPost: false, seq: 0, byClient: new Map() };
  const server = http.createServer((req, res) => {
    if (req.url.includes('/events')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': opened\n\n');
      state.streams.add(res);
      res.on('close', () => state.streams.delete(res));
      return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      state.requests.push({ method: req.method, path: req.url, body: body ? JSON.parse(body) : null });
      res.setHeader('Content-Type', 'application/json');
      if ((state.failGroupPost && req.url === '/api/group/post')
          || (state.failDmPost && req.url.startsWith('/api/dm/') && req.url.endsWith('/post'))) {
        res.writeHead(503); res.end('{"error":"down"}'); return;
      }
      if (/^\/api\/agent\/[^/]+\/chat$/.test(req.url)) {
        // 照真家的样子：拉取型窗口收下就回一个 dmId，同一个 clientMessageId 回同一个
        const parsed = body ? JSON.parse(body) : {};
        const cmid = parsed?.clientMessageId;
        const prior = cmid ? state.byClient.get(cmid) : null;
        const dmId = prior || `home-dm-${++state.seq}`;
        if (cmid && !prior) state.byClient.set(cmid, dmId);
        res.end(JSON.stringify({ ok: true, dmId }));
        return;
      }
      if (req.url === '/api/group/roster') res.end('{"ok":true,"accepted":[],"rejected":[]}');
      else if (req.url === '/api/dm/pending') res.end('{"pending":[]}');
      else if (req.url.startsWith('/api/group/history')) res.end('{"messages":[]}');
      else res.end('{"ok":true}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  state.close = () => { server.closeAllConnections(); server.close(); };
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.emitGroup = message => {
    for (const res of [...state.streams]) res.write(`data: ${JSON.stringify(message)}\n\n`);
  };
  return state;
}

async function fixture(t, { kind = 'mousecrew', windows = [MAIN], fake = null, telegram = null } = {}) {
  const dir = directory();
  const tokenFile = path.join(dir, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  fake = fake || await fakeHome();
  const logbook = new LogBook(dir);
  const manager = new EventEmitter();
  const byId = new Map(windows.map(window => [window.id, window]));
  manager.list = () => windows;
  manager.get = id => byId.get(id) || null;
  manager.status = () => Object.fromEntries(windows.map(window => [window.id,
    { state: 'idle', queueLength: 0 }]));
  const turns = new Map();
  manager.sendBackgroundMessage = (id, message, options) => new Promise(resolve => {
    turns.set(id, { options, message, resolve });
    options.onStart?.();
    // 照 background-message.js 的顺序：onStart 在前，'delivery' 事件在后。
    if (options.delivery) manager.emit('delivery', { agent: id, delivery: options.delivery });
  });
  const bridge = new HomeBridge({
    config: { kind, privateUrl: fake.url, publicUrl: fake.url, tokenFile },
    manager, directory: dir, logbook,
    timing: { poll: 60, probe: 3000, retry: 30, cap: 300, request: 300, delivery: 10, presence: 60 },
  });
  // 收尾要等送回家的请求落定再关日志本：被掐断的那一个会走失败那支写日志。
  const inflight = new Set();
  for (const name of ['reportDm', 'reportGroup']) {
    const send = bridge[name].bind(bridge);
    bridge[name] = (...args) => {
      const work = Promise.resolve(send(...args));
      inflight.add(work);
      work.then(() => inflight.delete(work), () => inflight.delete(work));
      return work;
    };
  }
  const reply = createHomeReply({ manager, homeBridge: bridge, say: createSay({ logbook, kind: 'home-reply' }) });
  // 成员这头手机推送：dm:home 那轮静音，家推。
  const pushes = [];
  const replyPush = createHomeReplyPush({
    phonePush: { notify: async (kind, agent, displayName, text, attachments) => {
      pushes.push({ kind, agent, text, attachments });
      return { targets: 1, sent: 1, failed: 0 };
    } },
    homeBridge: bridge, displayName: id => id,
  });
  const telegramSent = [];
  const telegramStub = { send: async (id, text, attachments) => {
    telegramSent.push({ id, text, attachments }); return true;
  } };
  // 「TG 一句」那头的入口：真的 home-dm-forward 走真的 HomeBridge 打到假家。
  const forward = createHomeDmForward({ homeBridge: bridge });
  // agents.js done 那一支就长这样：存本机一份（不在本测试范围），再调 report；
  // 插话续轮那一支多带一个 followup。带 telegram 时换成真 agent-done，
  // 好把「回话发 TG / 成员不推」这两段一起走生产那条路。
  if (telegram) {
    manager.on('done', createAgentDoneHandler({
      manager, agentBroadcast: () => {}, insertDirectMessage: () => {},
      dmMetadata: (id, metadata, session) => ({ ...metadata, ...(session ? { localSessionId: session } : {}) }),
      postAgentReply: () => {}, homeReply: reply, replyPush, telegram: telegramStub,
      backgroundPrefixes: new Map(), isSilentGroupReply: () => false,
    }));
  } else {
    manager.on('done', ({ agent, text, caller, interjectionFollowup }) =>
      reply.report(agent, { text, caller, followup: !!interjectionFollowup }));
  }
  const finish = (id, text, caller) => {
    const turn = turns.get(id);
    assert.ok(turn, `窗口 ${id} 这一轮没开始`);
    turn.resolve({ text });
    manager.emit('done', { agent: id, text, caller, background: true, showReply: true });
  };
  const h = { fake, manager, bridge, turns, finish, logbook, dir, forward, pushes, telegramSent,
    stopRuntime: null };
  bridge.start();
  // 收尾按一条顺序走：先收 runtime（假 pi 的 workDir 就是这个目录，要等它自己的进程退），
  // 再关桥、等在途请求、关日志本、关假家，最后删目录。runtime 是测试正文里才建的，所以由它
  // 把这一步挂到 stopRuntime 上——顺序不靠 t.after 的登记先后。
  t.after(async () => {
    if (h.stopRuntime) await h.stopRuntime();
    bridge.destroy();
    await Promise.allSettled([...inflight]);
    logbook.close();
    fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await until(() => bridge.status().connected, 'bridge connect');
  return h;
}

const groupPosts = fake => fake.requests.filter(r => r.path === '/api/group/post');
const dmPosts = fake => fake.requests.filter(r => r.path.startsWith('/api/dm/') && r.path.endsWith('/post')).map(post => {
  assert.deepEqual(Object.keys(post.body).sort(), ['content', 'replyPairId']);
  assert.match(post.body.replyPairId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  return { ...post, body: { content: post.body.content } };
});

test('群那轮，叫醒它的那批里有人说的话 ⇒ 送进家的群，不带「不再叫人」', async t => {
  const h = await fixture(t);
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 在吗', role: 'user',
    ts: '2026-11-08T01:00:00.000Z', messageId: 1 });
  await until(() => h.turns.has('w-main'), 'turn started');
  h.finish('w-main', '在的', 'group:bridge');
  await until(() => groupPosts(h.fake).length === 1, 'reply posted home');
  assert.deepEqual(groupPosts(h.fake)[0].body, { sender: 'kimi', content: '在的', reDispatch: true });
});

test('群那轮，那批全是鼠的回话 ⇒ 送进家的群，带「不再叫人」（reDispatch false）', async t => {
  const h = await fixture(t);
  h.fake.emitGroup({ type: 'message', sender: 'othermouse', content: '@潮 你看这个', role: 'assistant',
    ts: '2026-11-08T01:01:00.000Z', messageId: 2 });
  await until(() => h.turns.has('w-main'), 'turn started');
  h.finish('w-main', '看到了', 'group:bridge');
  await until(() => groupPosts(h.fake).length === 1, 'reply posted home');
  assert.equal(groupPosts(h.fake)[0].body.reDispatch, false);
  assert.equal(groupPosts(h.fake)[0].body.sender, 'kimi');
});

test('群那轮，叫醒那批从历史补拉来（历史行带 role）⇒ 记号照定', async t => {
  const h = await fixture(t);
  h.bridge.inbox.history([{ id: 9, content: '@潮 翻旧账', role: 'assistant',
    metadata: JSON.stringify({ sender: 'othermouse', displayName: '别鼠' }), ts: '2026-11-08T00:59:00.000Z' }]);
  await until(() => h.turns.has('w-main'), 'turn started from history');
  h.finish('w-main', '嗯', 'group:bridge');
  await until(() => groupPosts(h.fake).length === 1, 'reply posted home');
  assert.equal(groupPosts(h.fake)[0].body.reDispatch, false);
});

test('群那轮回空的、只回「不回群」⇒ 不送', async t => {
  const h = await fixture(t);
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 在吗', role: 'user',
    ts: '2026-11-08T01:02:00.000Z', messageId: 3 });
  await until(() => h.turns.has('w-main'), 'turn started');
  h.finish('w-main', '不回群', 'group:bridge');
  await sleep(80);
  assert.equal(groupPosts(h.fake).length, 0);
  // 空的也一样不送（done 分支本来就会先拦，模块自己再拦一次）
  h.manager.emit('done', { agent: 'w-main', text: '', caller: 'group:bridge', background: true, showReply: true });
  await sleep(80);
  assert.equal(groupPosts(h.fake).length, 0);
});

test('副窗那轮 ⇒ 以副窗自己的地址发言', async t => {
  const h = await fixture(t, { windows: [MAIN, SIDE] });
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 · 实验线 单独看', role: 'user',
    ts: '2026-11-08T01:03:00.000Z', messageId: 4 });
  await until(() => h.turns.has('w-side'), 'side turn started');
  h.finish('w-side', '副窗在', 'group:bridge');
  await until(() => groupPosts(h.fake).length === 1, 'reply posted home');
  assert.equal(groupPosts(h.fake)[0].body.sender, 'kimi-s12345678');
});

test('私聊那轮 ⇒ 送进家里这只鼠的私聊；空的私聊回话不送', async t => {
  const h = await fixture(t);
  h.fake.emitGroup({ type: 'dm', dmId: 'd1', target: 'kimi', sender: 'visitor', content: '私聊一句' });
  await until(() => h.turns.has('w-main'), 'dm turn started');
  h.finish('w-main', '私聊回了', 'dm:home');
  await until(() => dmPosts(h.fake).length === 1, 'dm reply posted home');
  assert.equal(dmPosts(h.fake)[0].path, '/api/dm/kimi/post');
  assert.deepEqual(dmPosts(h.fake)[0].body, { content: '私聊回了' });

  h.fake.emitGroup({ type: 'dm', dmId: 'd2', target: 'kimi', sender: 'visitor', content: '再说一句' });
  await until(() => h.turns.get('w-main')?.options && h.fake.requests.some(r => r.path === '/api/dm/pending'), 'second dm');
  await until(() => h.turns.get('w-main').resolve && h.turns.size >= 1, 'second dm turn');
  // 第二个私聊轮：等 turns 里换成新的（ promise resolve 后同 key 覆盖）
  h.finish('w-main', '', 'dm:home');
  await sleep(80);
  assert.equal(dmPosts(h.fake).length, 1, '空的私聊回话不送');
});

test('DM done records only the last successful sender window through the shared bridge owner', async t => {
  const h = await fixture(t, { windows: [MAIN, SIDE] });
  const file = path.join(h.dir, 'home-dm-sent.json');
  const saved = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8'))[MAIN.workspaceIdentity.id] : null;
  const flows = [];
  h.manager.on('flow', event => flows.push(event));
  h.manager.emit('done', { agent: MAIN.id, text: 'main reply fixture', caller: 'dm:home' });
  await until(() => saved()?.windowId === MAIN.id, 'successful main sender persisted');
  const first = saved();
  h.fake.failDmPost = true;
  h.manager.emit('done', { agent: SIDE.id, text: 'failed side fixture', caller: 'dm:home' });
  await until(() => flows.some(event => event.text === '这句没送回家：http_503'), 'original DM failure exit');
  assert.deepEqual(saved(), first, 'failed sender cannot replace the last successful sender');
  assert.equal(dmPosts(h.fake).length, 2, 'failed DM is not retried');
  h.fake.failDmPost = false;
  h.manager.emit('done', { agent: SIDE.id, text: 'side reply fixture', caller: 'dm:home' });
  await until(() => saved()?.windowId === SIDE.id, 'successful side sender persisted');
  assert.deepEqual(Object.keys(saved()).sort(), ['sentAt', 'windowId']);
  assert.equal(h.bridge.dmSent.windowFor(h.manager.list()).id, SIDE.id);
  assert.deepEqual(dmPosts(h.fake).map(post => post.path), [
    `/api/dm/${MAIN.homeIdentity.id}/post`, `/api/dm/${SIDE.homeIdentity.id}/post`, `/api/dm/${SIDE.homeIdentity.id}/post`,
  ]);
  assert.equal(groupPosts(h.fake).length, 0);
});

test('群那轮回话送成了 ⇒ 最后发私聊的记录不动：没有的照旧没有，有的照旧是原来那扇', async t => {
  const h = await fixture(t, { windows: [MAIN, SIDE] });
  const file = path.join(h.dir, 'home-dm-sent.json');
  const saved = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const sideGroupTurn = async (messageId, text) => {
    const before = h.turns.get(SIDE.id);
    h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 · 实验线 看一眼', role: 'user',
      ts: `2026-11-08T01:0${messageId}:00.000Z`, messageId });
    await until(() => h.turns.get(SIDE.id) && h.turns.get(SIDE.id) !== before, 'side group turn started');
    const posted = groupPosts(h.fake).length;
    h.finish(SIDE.id, text, 'group:bridge');
    await until(() => groupPosts(h.fake).length === posted + 1, 'side group reply posted home');
    await sleep(100);
  };

  await sideGroupTurn(1, '副窗群回话一');
  assert.equal(saved(), null, '没有记录时，群回话不建记录');

  h.manager.emit('done', { agent: MAIN.id, text: 'main dm fixture', caller: 'dm:home' });
  await until(() => saved()?.[MAIN.workspaceIdentity.id]?.windowId === MAIN.id, 'main dm sender persisted');
  const first = saved();

  await sideGroupTurn(2, '副窗群回话二');
  assert.deepEqual(saved(), first, '群回话不改最后发私聊的那扇');
  assert.equal(h.bridge.dmSent.windowFor(h.manager.list()).id, MAIN.id);
});

test('没工作区身份的旧窗口私聊送成了 ⇒ 照旧送到，记录里没有它', async t => {
  const LEGACY = { id: 'w-legacy', workspace: 'seat', transport: 'local', displayName: '旧窗',
    homeIdentity: { id: 'kimi', aliases: [] } };
  const h = await fixture(t, { windows: [LEGACY] });
  const file = path.join(h.dir, 'home-dm-sent.json');
  const flows = [];
  h.manager.on('flow', event => flows.push(event));
  h.manager.emit('done', { agent: LEGACY.id, text: 'legacy dm fixture', caller: 'dm:home' });
  await until(() => dmPosts(h.fake).length === 1, 'legacy dm posted home');
  await sleep(100);
  assert.equal(dmPosts(h.fake)[0].path, '/api/dm/kimi/post');
  assert.equal(flows.some(event => String(event.text || '').includes('没送回家')), false, '发信照旧算成功');
  const entries = fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))) : [];
  assert.deepEqual(entries, [], '没工作区身份的窗不进记录');
});

// 家私聊在忙时一律等（C-005/C-006 那一格的真栈版）：真 AgentRuntime（假 claude
// 进程）+ 真 HomeDelivery/decision + 真 home-reply + 真 background-message——
// 原轮 caller 两种都验：忙时不插、待递留，原轮完起 dm:home 后台轮、回执一次、
// 私聊回话进家私聊一次、家群零。家群票caller混进私聊票时续轮不回家（格在下面）。
async function homeDmWhileBusy(t, origCaller, runner = 'claude') {
  const h = await fixture(t, { windows: [{ ...MAIN, runner }] });
  const live = runner === 'pi' ? realPiRuntime(t, h) : realClaudeRuntime(t, h);
  const { rt } = live;
  // 名单里送的人的私聊也照样等（变异「家私聊忙时判能插」打的就是这个闸）
  h.bridge.delivery.decision.groupSettings.update('home', { senders: ['visitor'], fallbackMinutes: 10 });

  // 在跑的那轮：家的群经 HomeDelivery 起（真壳子的家群轮，票上带回话去处），
  // 或者本机 TG 那支 rt.send（回话去处是空的）。
  const origText = origCaller === 'group:bridge' ? '@潮 群里先聊起来' : 'tg 先来一句';
  let first;
  if (origCaller === 'group:bridge') {
    h.fake.emitGroup({ type: 'message', sender: 'visitor', content: origText, role: 'user',
      ts: '2026-11-12T03:00:00.000Z', messageId: 1 });
    await until(() => rt.currentJob?.opts?.caller === 'group:bridge', '家群那一轮起来');
    assert.equal(rt.currentJob.opts.homeReply, 'group', '家群那一轮的回话会进家群');
  } else {
    first = rt.send(origText, { source: 'dm', caller: 'dm:telegram' });
    await new Promise(resolve => setImmediate(resolve));
  }
  if (runner === 'claude') await live.echo();
  await until(() => rt.runner.interjectionReady(), '开口回显了');

  // 忙着时家来一条私聊：不插（一张票都没有）、待递留、不回执
  h.fake.emitGroup({ type: 'dm', dmId: 'dm-mid', target: 'kimi', sender: 'visitor',
    content: '忙时来的私聊' });
  await until(() => h.bridge.delivery.queue.pending('w-main').length === 1, '私聊进待递',
    () => ({ pending: h.bridge.delivery.queue.pending('w-main').length, interjections: rt._interjections.length }));
  const acks = dmId => h.fake.requests.filter(r => r.path === '/api/dm/kimi/ack'
    && r.body?.dmId === dmId && r.body?.status === 'delivered');
  await sleep(100);
  assert.equal(rt._interjections.length, 0, '忙时一张插话票都没有');
  assert.equal(acks('dm-mid').length, 0, '没插进去就不回执');

  // 原轮完：起 dm:home 后台轮，回执一次
  if (runner === 'claude') {
    live.procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: '原轮的回话' }] } });
    live.procs[0].say({ type: 'result', result: '原轮的回话', session_id: 'claude-session' });
    if (first) await first;
  } else {
    live.go();
  }
  await until(() => rt.currentJob?.opts?.caller === 'dm:home', '原轮完起 dm:home 后台轮');
  await until(() => acks('dm-mid').length === 1, '开始回执一次');

  // 后台轮在真 runtime 上跑：回话进家私聊一次
  if (runner === 'claude') {
    await live.echo();
    live.procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: '私聊的回话' }] } });
    live.procs[0].say({ type: 'result', result: '私聊的回话', session_id: 'claude-session' });
  } else {
    live.go();
  }
  const wantDm = runner === 'claude' ? { content: '私聊的回话' } : { content: 'pi 回话' };
  await until(() => dmPosts(h.fake).length === 1, '私聊回话进家私聊一次');
  assert.deepEqual(dmPosts(h.fake)[0].body, wantDm);
  // 原轮的回话：家的群那轮进家群一次，TG 那轮不进
  assert.equal(groupPosts(h.fake).length, origCaller === 'group:bridge' ? 1 : 0,
    '家群只有原来那一轮的回话');
  assert.equal(acks('dm-mid').length, 1, '一句私聊只回执一次');
}

test('家私聊在忙时一律等（原轮 dm:telegram）：不插、待递留、完轮起 dm:home、回话进私聊不进群', async t => {
  await homeDmWhileBusy(t, 'dm:telegram');
});

test('家私聊在忙时一律等（原轮是家的群，经 HomeDelivery 起）：不插、待递留、完轮起 dm:home、回话进私聊不进群', async t => {
  await homeDmWhileBusy(t, 'group:bridge');
});

test('家私聊在忙时一律等（pi，原轮是家的群，经 HomeDelivery 起）：不插、待递留、完轮起 dm:home', async t => {
  await homeDmWhileBusy(t, 'group:bridge', 'pi');
});

test('家私聊在忙时一律等（pi，原轮 dm:telegram）：不插、待递留、完轮起 dm:home', async t => {
  await homeDmWhileBusy(t, 'dm:telegram', 'pi');
});

test('家连不上 / 家回错误 ⇒ 不重试，记一行日志，窗口里留一行看得见的', async t => {
  const h = await fixture(t);
  const flows = [];
  h.manager.on('flow', event => flows.push(event));
  h.fake.failGroupPost = true;
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 在吗', role: 'user',
    ts: '2026-11-08T01:04:00.000Z', messageId: 6 });
  await until(() => h.turns.has('w-main'), 'turn started');
  h.finish('w-main', '在的', 'group:bridge');
  await until(() => flows.some(f => f.text?.includes('这句没送回家：http_503')), 'failure line written');
  assert.equal(groupPosts(h.fake).length, 1, '只试一次，不攒不重试');
  assert.ok(h.logbook.query({ q: '回话没送回家' }).entries.length >= 1, '日志有一行');
});

test('external：同一轮回完，家一个请求都没收到', async t => {
  const h = await fixture(t, { kind: 'external' });
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 在吗', role: 'user',
    ts: '2026-11-08T01:05:00.000Z', messageId: 7 });
  await until(() => h.turns.has('w-main'), 'turn started');
  h.finish('w-main', '在的', 'group:bridge');
  await sleep(120);
  assert.equal(groupPosts(h.fake).length, 0);
  assert.equal(dmPosts(h.fake).length, 0);
});

test('别的 caller（本机群、本机私聊、心跳、工单）一律不送', async t => {
  const h = await fixture(t);
  for (const caller of ['group', 'dm', 'heartbeat:bridge', 'order:wake', 'self-wake']) {
    h.manager.emit('done', { agent: 'w-main', text: '本机的话', caller, background: true, showReply: true });
  }
  await sleep(80);
  assert.equal(groupPosts(h.fake).length, 0);
  assert.equal(dmPosts(h.fake).length, 0);
});

test('一句鼠的回话同时叫到主窗和副窗 ⇒ 两扇窗的回话都带「不再叫人」', async t => {
  const h = await fixture(t, { windows: [MAIN, SIDE] });
  h.fake.emitGroup({ type: 'message', sender: 'othermouse', content: '主窗副窗都看看', role: 'assistant',
    to: ['kimi', 'kimi-s12345678'], ts: '2026-11-08T01:08:00.000Z', messageId: 20 });
  await until(() => h.turns.has('w-main') && h.turns.has('w-side'), 'both windows woke');
  h.finish('w-main', '主窗看了', 'group:bridge');
  h.finish('w-side', '副窗看了', 'group:bridge');
  await until(() => groupPosts(h.fake).length === 2, 'both replies posted home',
    () => ({ posts: groupPosts(h.fake).length, turns: [...h.turns.keys()] }));
  assert.equal(groupPosts(h.fake)[0].body.reDispatch, false, '主窗那轮按真递进去的那批算');
  assert.equal(groupPosts(h.fake)[1].body.reDispatch, false, '副窗那轮也按自己那批算，不是空');
});

test('没递成的那句不算进来：人说的话没排进待递，接着一批全是鼠的回话 ⇒ 带「不再叫人」', async t => {
  const noAddress = { ...MAIN };
  delete noAddress.homeIdentity;
  const h = await fixture(t, { windows: [noAddress] });
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 在吗', role: 'user',
    to: ['kimi'], ts: '2026-11-08T01:09:00.000Z', messageId: 30 });
  await sleep(120);
  assert.equal(h.turns.size, 0, '窗口没家里地址，这句没排进待递');
  noAddress.homeIdentity = { id: 'kimi', aliases: [] };
  h.fake.emitGroup({ type: 'message', sender: 'othermouse', content: '@潮 你看这个', role: 'assistant',
    to: ['kimi'], ts: '2026-11-08T01:10:00.000Z', messageId: 31 });
  await until(() => h.turns.has('w-main'), 'turn started');
  h.finish('w-main', '看到了', 'group:bridge');
  await until(() => groupPosts(h.fake).length === 1, 'reply posted home');
  assert.equal(groupPosts(h.fake)[0].body.reDispatch, false, '没递成的人话不算进叫醒那批');
});

test('没经待递开的 group:bridge 一轮 ⇒ 不送回家，记日志，窗口留「这句没送回家：wake_unknown」', async t => {
  const h = await fixture(t);
  const flows = [];
  h.manager.on('flow', event => flows.push(event));
  h.manager.emit('done', { agent: 'w-main', text: '这句没人叫', caller: 'group:bridge', background: true, showReply: true });
  await until(() => flows.some(f => f.text === '这句没送回家：wake_unknown'), 'wake_unknown line written');
  await sleep(80);
  assert.equal(groupPosts(h.fake).length, 0, '家一个请求都没收到');
  assert.equal(dmPosts(h.fake).length, 0);
  assert.ok(h.logbook.query({ q: 'wake_unknown' }).entries.length >= 1, '日志有一行');
});

test('插话续轮：正在跑的那轮记号不变，续轮按插进来那批的 role 送回家', async t => {
  const h = await fixture(t);
  // 在跑的那轮：人说的话叫醅的
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 在吗', role: 'user',
    ts: '2026-11-08T01:11:00.000Z', messageId: 40 });
  await until(() => h.turns.has('w-main'), 'turn started');
  // 中途插进来一批全是鼠的（claude 会另起续轮）：role 交给回话那块排队
  h.bridge.delivery.onGroupInterject('w-main', ['assistant', 'assistant']);
  // 在跑的那轮先完：记号还是叫醒它的那批（可叫人）
  h.manager.emit('done', { agent: 'w-main', text: '正在跑的这轮先回', caller: 'group:bridge',
    background: true, showReply: true });
  await until(() => groupPosts(h.fake).length === 1, 'running turn posted');
  assert.equal(groupPosts(h.fake)[0].body.reDispatch, true, '在跑那轮照叫醒它的那批算');
  // 续轮完：按插进来那批（全是鼠 ⇒ 不再叫人）
  h.manager.emit('done', { agent: 'w-main', text: '续轮回的', caller: 'group:bridge',
    interjectionFollowup: true, showReply: true });
  await until(() => groupPosts(h.fake).length === 2, 'followup posted');
  assert.equal(groupPosts(h.fake)[1].body.reDispatch, false, '续轮按插进来那批算');
});

test('插话续轮：那批里有人说的话 ⇒ 可叫人；有认不得的 role ⇒ 不送、留 wake_unknown', async t => {
  const h = await fixture(t);
  const flows = [];
  h.manager.on('flow', event => flows.push(event));
  h.bridge.delivery.onGroupInterject('w-main', ['assistant', 'user']);
  h.manager.emit('done', { agent: 'w-main', text: '有人说的话插进来', caller: 'group:bridge',
    interjectionFollowup: true, showReply: true });
  await until(() => groupPosts(h.fake).length === 1, 'followup posted');
  assert.equal(groupPosts(h.fake)[0].body.reDispatch, true);

  h.bridge.delivery.onGroupInterject('w-main', [null]);
  h.manager.emit('done', { agent: 'w-main', text: '认不得的那批', caller: 'group:bridge',
    interjectionFollowup: true, showReply: true });
  await until(() => flows.some(f => f.text === '这句没送回家：wake_unknown'), 'wake_unknown written');
  assert.equal(groupPosts(h.fake).length, 1, '认不得的 role ⇒ 家一个请求都没收到');
});

test('插话续轮：队列是空的 ⇒ 不拿上一轮那批的记号，留 wake_unknown', async t => {
  const h = await fixture(t);
  const flows = [];
  h.manager.on('flow', event => flows.push(event));
  // 上一轮是人说的话叫醒的，回完记号就吃掉了
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 在吗', role: 'user',
    ts: '2026-11-08T01:12:00.000Z', messageId: 41 });
  await until(() => h.turns.has('w-main'), 'turn started');
  h.finish('w-main', '在的', 'group:bridge');
  await until(() => groupPosts(h.fake).length === 1, 'posted');
  // 一个没带批的续轮（比如上一窗遗留）：⛔ 拿上一轮「可叫人」接着用
  h.manager.emit('done', { agent: 'w-main', text: '来路不明的续轮', caller: 'group:bridge',
    interjectionFollowup: true, showReply: true });
  await until(() => flows.some(f => f.text === '这句没送回家：wake_unknown'), 'wake_unknown written');
  assert.equal(groupPosts(h.fake).length, 1, '不送');
});

test('群那批插话：中途收下不起续轮的不留记号；下一批续轮按自己那批算（真 HomeDelivery 链）', async t => {
  // 真 HomeBridge（真 HomeDelivery）+ 真 home-reply + 假 claude runtime：
  // 先一批全是鼠的群插话在在跑那轮里就收下（delivered 不带 followup 旗、不起续轮），
  // 那轮完；再一批有人说的话插进来走续轮（带旗）⇒ 续轮送家按后面那批算（可叫人）。
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'claude' }] });
  let busy = false;
  h.manager.status = () => ({ 'w-main': busy
    ? { state: 'busy', runner: 'claude', processAlive: true, queueLength: 1 }
    : { state: 'idle', runner: 'claude', queueLength: 0 } });
  const interjections = [];
  h.manager.runtime = () => ({
    canInterject: () => true,
    interject(message, options) {
      const entry = { message, options, resolve: null };
      interjections.push(entry);
      return new Promise(resolve => { entry.resolve = resolve; });
    },
  });
  h.bridge.delivery.decision.groupSettings.update('home', { senders: ['othermouse'], fallbackMinutes: 10 });
  const pushed = [];
  const bound = h.bridge.delivery.onGroupInterject;
  h.bridge.delivery.onGroupInterject = (id, roles) => { pushed.push(roles); return bound(id, roles); };

  // 在跑的那轮：人说的话叫醒的
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 在吗', role: 'user',
    ts: '2026-11-08T01:30:00.000Z', messageId: 50 });
  await until(() => h.turns.has('w-main'), 'turn started');

  // 转忙；插一批全是鼠的，当轮中途收下（不带旗）
  busy = true;
  h.bridge.delivery.receive({ kind: 'group', targets: ['w-main'], windowTargets: [], mouseTargets: ['w-main'],
    message: { sender: 'othermouse', content: '鼠插一句', room: 'group', attachments: [], role: 'assistant',
      ts: '2026-11-08T01:30:10.000Z' } });
  await until(() => interjections.length === 1, 'group interjection reached the runtime');
  interjections[0].options.onInterjectionStatus('delivered', 'sess-1', false);
  interjections[0].resolve({ text: '', interjected: true, delivered: true, followup: false });
  await sleep(30);
  assert.deepEqual(pushed, [], '中途收下的那批不进队');

  // 在跑那轮完：记号照旧是叫醒它的那批（可叫人）
  h.finish('w-main', '在的', 'group:bridge');
  await until(() => groupPosts(h.fake).length === 1, 'running turn posted');
  assert.equal(groupPosts(h.fake)[0].body.reDispatch, true);

  // 又一轮在跑，再插一批有人说的话：续轮里收下（带旗）、续轮完
  h.bridge.delivery.receive({ kind: 'group', targets: ['w-main'], windowTargets: [], mouseTargets: ['w-main'],
    message: { sender: 'othermouse', content: '@潮 人插一句', room: 'group', attachments: [], role: 'user',
      ts: '2026-11-08T01:30:20.000Z' } });
  await until(() => interjections.length === 2, 'second interjection reached the runtime');
  interjections[1].options.onInterjectionStatus('delivered', 'sess-1', true);
  interjections[1].resolve({ text: '', interjected: true, delivered: true, followup: true });
  await until(() => pushed.length === 1, 'followup batch handed over');
  assert.deepEqual(pushed[0], ['user'], '进队的是起续轮的那批');
  h.manager.emit('done', { agent: 'w-main', text: '续轮的回话', caller: 'group:bridge',
    interjectionFollowup: true, showReply: true });
  await until(() => groupPosts(h.fake).length === 2, 'followup posted');
  assert.equal(groupPosts(h.fake)[1].body.reDispatch, true,
    '续轮按自己那批算（有人说的话 ⇒ 可叫人）；中途收下那批要是留了，这里会错成 false');
});

test('群那批插话（假 runtime，只证 HomeDelivery 怎么读轮次 id，不证进程重启后真排回队列）：送达行记下收下它的那一轮；排回队列自己起一轮的不算续轮、不留记号', async t => {
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'claude' }] });
  let busy = false;
  h.manager.status = () => ({ 'w-main': busy
    ? { state: 'busy', runner: 'claude', processAlive: true, queueLength: 1 }
    : { state: 'idle', runner: 'claude', queueLength: 0 } });
  const interjections = [];
  h.manager.runtime = () => ({
    canInterject: () => true,
    interject(message, options) {
      const entry = { message, options, resolve: null };
      interjections.push(entry);
      return new Promise(resolve => { entry.resolve = resolve; });
    },
  });
  h.bridge.delivery.decision.groupSettings.update('home', { senders: ['othermouse'], fallbackMinutes: 10 });
  const pushed = [];
  const bound = h.bridge.delivery.onGroupInterject;
  h.bridge.delivery.onGroupInterject = (id, roles) => { pushed.push(roles); return bound(id, roles); };
  const deliveries = [];
  h.manager.on('delivery', event => deliveries.push(event));

  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 在吗', role: 'user',
    ts: '2026-11-08T01:30:00.000Z', messageId: 50 });
  await until(() => h.turns.has('w-main'), 'turn started');
  busy = true;
  const interject = (content, ts) => h.bridge.delivery.receive({ kind: 'group', targets: ['w-main'], windowTargets: [],
    mouseTargets: ['w-main'], message: { sender: 'othermouse', content, room: 'group', attachments: [], role: 'user', ts } });

  interject('@潮 当轮收下', '2026-11-08T01:30:10.000Z');
  await until(() => interjections.length === 1, 'first interjection reached the runtime');
  interjections[0].options.onInterjectionStatus('delivered', 'sess-1', false, 'turn-running');
  interjections[0].resolve({ text: '', interjected: true, delivered: true, followup: false, turnId: 'turn-running' });
  await sleep(30);
  assert.equal(deliveries.at(-1).turnId, 'turn-running');

  interject('@潮 排回队列', '2026-11-08T01:30:20.000Z');
  await until(() => interjections.length === 2, 'second interjection reached the runtime');
  interjections[1].options.onStart('sess-1', 'turn-own', '2026-11-08T01:30:30.000Z');
  await sleep(30);
  assert.equal(deliveries.at(-1).turnId, 'turn-own');
  assert.deepEqual(pushed, [], '自己起的这一轮不是续轮：记号不进续轮的队');
});

test('群那批插话：并进别人续轮的那批不留记号；下一批续轮按自己那批算（真 runtime 链）', async t => {
  // 真 HomeDelivery + 真 home-reply + 真 AgentRuntime（假 claude 进程）：
  // 在跑那轮完时挂着两张票——先一张 caller 'dm' 的（TG 那路），后一张家群那批
  // （全是鼠说的）；claudeTurn 只拿第一张起续轮（caller 'dm'），两条在同一个
  // 续轮里 replay 收下 ⇒ 家群那批不是这个续轮的主人，role 不进队、回话不回家；
  // 再插一批有人说的话、自己起续轮 ⇒ 送家按它自己那批算（可叫人）。
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'claude' }] });
  const procs = [];
  const rt = new AgentRuntime(normalizeAgent({
    id: 'w-main', transport: 'local', runner: 'claude', workDir: h.dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  }), {
    dataDir: h.dir,
    codexQuota: { get: async () => null },
    spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; },
  });
  h.stopRuntime = () => rt.destroy();
  h.manager.runtime = () => rt;
  let busy = false;
  h.manager.status = () => ({ 'w-main': busy
    ? { state: 'busy', runner: 'claude', processAlive: true, queueLength: 1 }
    : { state: 'idle', runner: 'claude', queueLength: 0 } });
  rt.on('done', e => h.manager.emit('done', { agent: 'w-main', text: e.text,
    caller: e.caller, background: true, showReply: true,
    localSessionId: e.localSessionId, interjectionFollowup: e.interjectionFollowup }));
  h.bridge.delivery.decision.groupSettings.update('home', { senders: ['othermouse'], fallbackMinutes: 10 });
  const pushed = [];
  const bound = h.bridge.delivery.onGroupInterject;
  h.bridge.delivery.onGroupInterject = (id, roles) => { pushed.push(roles); return bound(id, roles); };
  const interjectCalls = [];
  const homeWorks = [];
  const realInterject = rt.interject.bind(rt);
  rt.interject = (message, options) => {
    const work = realInterject(message, options);
    if (work && options?.source === 'home-group') { interjectCalls.push(message); homeWorks.push(work); }
    return work;
  };

  // 在跑的那轮：caller 'dm'（TG 那路的样子）
  const first = rt.send('tg 先来一句', { source: 'dm', caller: 'dm' });
  busy = true;
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({ type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'tg 先来一句' }] } });

  // 票 1：TG 那路的插话（caller 'dm'）；票 2：经真 HomeDelivery 的家群那批（全是鼠说的）
  const tgTicket = rt.interject('tg 追问', { source: 'dm', caller: 'dm' });
  assert.notEqual(tgTicket, null, 'caller dm 的插话过闸');
  h.bridge.delivery.receive({ kind: 'group', targets: ['w-main'], windowTargets: [], mouseTargets: ['w-main'],
    message: { sender: 'othermouse', content: '鼠插一句', room: 'group', attachments: [], role: 'assistant',
      ts: '2026-11-08T01:50:10.000Z' } });
  await until(() => rt._interjections.length === 2, '两张票都挂上了');

  // 一轮完：两张票并进同一个续轮（拿第一张起，caller 'dm'），两条都在续轮里 replay
  procs[0].say({ type: 'result', result: 'tg 回话', session_id: 'claude-session' });
  await first;
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-session' });
  await until(() => rt._backgroundTurn?.opts?.caller === 'dm', '续轮照第一张票起');
  procs[0].say({ type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'tg 追问' }] } });
  await tgTicket;
  await until(() => interjectCalls.length === 1, '家群那批递进了 runtime');
  procs[0].say({ type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: interjectCalls[0] }] } });
  await until(() => rt._interjections.length === 0, '两张票都收下了');
  const mergedSettle = await homeWorks[0];
  assert.equal(mergedSettle.followup, false, '并进别人续轮的票，resolve 出去的 followup 也是 false');
  await sleep(30);
  assert.deepEqual(pushed, [], '并进别人续轮的那批不留 role');
  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: '并轮的回话' }] } });
  procs[0].say({ type: 'result', result: '并轮的回话', session_id: 'claude-session' });
  await sleep(80);
  assert.equal(groupPosts(h.fake).length, 0, 'caller dm 的续轮不送家');
  assert.equal(dmPosts(h.fake).length, 0);

  // 再插一批有人说的话：自己起续轮 ⇒ 续轮送家按它自己那批算（可叫人）
  const second = rt.send('又一句', { source: 'dm', caller: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({ type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: '又一句' }] } });
  h.bridge.delivery.receive({ kind: 'group', targets: ['w-main'], windowTargets: [], mouseTargets: ['w-main'],
    message: { sender: 'othermouse', content: '@潮 人插一句', room: 'group', attachments: [], role: 'user',
      ts: '2026-11-08T01:50:20.000Z' } });
  await until(() => rt._interjections.length === 1, '第二批挂上了');
  procs[0].say({ type: 'result', result: '二回话', session_id: 'claude-session' });
  await second;
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-session' });
  await until(() => rt._backgroundTurn?.opts?.caller === 'group:bridge', '这批自己起续轮');
  await until(() => interjectCalls.length === 2, '第二批递进了 runtime');
  procs[0].say({ type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: interjectCalls[1] }] } });
  await until(() => pushed.length === 1, '这批是续轮的主人，role 进队');
  assert.deepEqual(pushed[0], ['user']);
  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: '续轮的回话' }] } });
  procs[0].say({ type: 'result', result: '续轮的回话', session_id: 'claude-session' });
  await until(() => groupPosts(h.fake).length === 1, 'followup posted');
  assert.equal(groupPosts(h.fake)[0].body.reDispatch, true,
    '续轮按自己那批算（有人说的话 ⇒ 可叫人）；并轮那批要是留了 role，这里错成 false');
});

// 同一个续轮里混进别来源的票（家群票 + 本机私聊票）：caller 不能照第一张——
// 照了，整段续轮的回话（含私聊内容）会进家群。混了 ⇒ caller 照 'dm'、
// 家群票都不算起续轮；全是家群票 ⇒ 照旧送家一次。真栈同上一格。
async function mixedTurnFixture(t) {
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'claude' }] });
  const procs = [];
  const rt = new AgentRuntime(normalizeAgent({
    id: 'w-main', transport: 'local', runner: 'claude', workDir: h.dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  }), {
    dataDir: h.dir,
    codexQuota: { get: async () => null },
    spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; },
  });
  h.stopRuntime = () => rt.destroy();
  h.manager.runtime = () => rt;
  let busy = false;
  h.manager.status = () => ({ 'w-main': busy
    ? { state: 'busy', runner: 'claude', processAlive: true, queueLength: 1 }
    : { state: 'idle', runner: 'claude', queueLength: 0 } });
  rt.on('done', e => h.manager.emit('done', { agent: 'w-main', text: e.text,
    caller: e.caller, background: true, showReply: true,
    localSessionId: e.localSessionId, interjectionFollowup: e.interjectionFollowup }));
  h.bridge.delivery.decision.groupSettings.update('home', { senders: ['othermouse'], fallbackMinutes: 10 });
  const pushed = [];
  const bound = h.bridge.delivery.onGroupInterject;
  h.bridge.delivery.onGroupInterject = (id, roles) => { pushed.push(roles); return bound(id, roles); };
  const interjectCalls = [];
  const realInterject = rt.interject.bind(rt);
  rt.interject = (message, options) => {
    const work = realInterject(message, options);
    if (work && options?.source === 'home-group') interjectCalls.push(message);
    return work;
  };
  const first = rt.send('tg 先来一句', { source: 'dm', caller: 'dm' });
  busy = true;
  await new Promise(resolve => setImmediate(resolve));
  procs[0].say({ type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: 'tg 先来一句' }] } });
  const receiveGroup = () => h.bridge.delivery.receive({ kind: 'group', targets: ['w-main'],
    windowTargets: [], mouseTargets: ['w-main'],
    message: { sender: 'othermouse', content: '@潮 群里一句', room: 'group', attachments: [],
      role: 'user', ts: '2026-11-08T01:50:10.000Z' } });
  return { h, rt, procs, first, pushed, interjectCalls, receiveGroup };
}

async function finishMixedTurn(s, replayTexts) {
  const { rt, procs, first } = s;
  procs[0].say({ type: 'result', result: 'tg 回话', session_id: 'claude-session' });
  await first;
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-session' });
  await until(() => rt._backgroundTurn?.opts?.caller, '续轮起了');
  const followCaller = rt._backgroundTurn.opts.caller;
  for (const text of replayTexts) {
    procs[0].say({ type: 'user', isReplay: true,
      message: { role: 'user', content: [{ type: 'text', text }] } });
  }
  await until(() => rt._interjections.length === 0, '票都收下了');
  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: '回群里那句，也回私聊 SECRET-42' }] } });
  procs[0].say({ type: 'result', result: '回群里那句，也回私聊 SECRET-42', session_id: 'claude-session' });
  await sleep(80);
  return followCaller;
}

test('续轮里混票（先家群票、后本机私聊票）：caller 照 dm、家群票不算起续轮、回话不进家群', async t => {
  const s = await mixedTurnFixture(t);
  const { rt, pushed, receiveGroup, h } = s;
  receiveGroup();
  await until(() => rt._interjections.length === 1, '家群票先挂上');
  const dmTicket = rt.interject('私聊：这是只给你的悄悄话 SECRET-42', { source: 'dm', caller: 'dm' });
  assert.notEqual(dmTicket, null, '本机私聊票挂上了');
  await until(() => rt._interjections.length === 2, '两张票');
  await until(() => s.interjectCalls.length >= 1, '家群那批递进了 runtime');
  const followCaller = await finishMixedTurn(s, [s.interjectCalls[0], '私聊：这是只给你的悄悄话 SECRET-42']);
  assert.equal(followCaller, 'dm', '混了 caller 照 dm，不照第一张');
  const dmSettle = await dmTicket;
  assert.equal(dmSettle.followup, false, '并进别人续轮的票 followup false');
  assert.deepEqual(pushed, [], '家群票不算起续轮，role 不进队');
  assert.equal(groupPosts(h.fake).length, 0, '回话（含私聊内容）不进家群');
});

test('续轮里混票（先本机私聊票、后家群票）：caller 照 dm、家群票不算起续轮、回话不进家群', async t => {
  const s = await mixedTurnFixture(t);
  const { rt, pushed, receiveGroup, h } = s;
  const dmTicket = rt.interject('私聊：这是只给你的悄悄话 SECRET-42', { source: 'dm', caller: 'dm' });
  assert.notEqual(dmTicket, null, '本机私聊票先挂上');
  receiveGroup();
  await until(() => rt._interjections.length === 2, '两张票');
  await until(() => s.interjectCalls.length >= 1, '家群那批递进了 runtime');
  const followCaller = await finishMixedTurn(s, ['私聊：这是只给你的悄悄话 SECRET-42', s.interjectCalls[0]]);
  assert.equal(followCaller, 'dm', '混了 caller 照 dm');
  const dmSettle = await dmTicket;
  assert.equal(dmSettle.followup, false, '私聊票 followup false');
  assert.deepEqual(pushed, [], '家群票 role 不进队');
  assert.equal(groupPosts(h.fake).length, 0, '回话不进家群');
});

test('续轮里全是家群票：caller 照 group:bridge、回话送家一次、可叫人', async t => {
  const s = await mixedTurnFixture(t);
  const { rt, procs, pushed, receiveGroup, h } = s;
  receiveGroup();
  await until(() => rt._interjections.length === 1, '第一张家群票挂上');
  const secondGroup = rt.interject('群里第二句', { source: 'home-group', caller: 'group:bridge' });
  assert.notEqual(secondGroup, null, '第二张家群票挂上了');
  await until(() => rt._interjections.length === 2, '两张票');
  procs[0].say({ type: 'result', result: 'tg 回话', session_id: 'claude-session' });
  await s.first;
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-session' });
  await until(() => rt._backgroundTurn?.opts?.caller === 'group:bridge', '全是家群票 caller 照 group:bridge');
  await until(() => s.interjectCalls.length >= 1, '家群那批递进了 runtime');
  procs[0].say({ type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: s.interjectCalls[0] }] } });
  procs[0].say({ type: 'user', isReplay: true,
    message: { role: 'user', content: [{ type: 'text', text: '群里第二句' }] } });
  await until(() => rt._interjections.length === 0, '票都收下了');
  await until(() => pushed.length === 1, '主人的 role 进队');
  assert.deepEqual(pushed[0], ['user']);
  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: '续轮的回话' }] } });
  procs[0].say({ type: 'result', result: '续轮的回话', session_id: 'claude-session' });
  await until(() => groupPosts(h.fake).length === 1, '回话送家一次');
  assert.equal(groupPosts(h.fake)[0].body.reDispatch, true, '那批有人说的话 ⇒ 可叫人');
});

test('带「不再叫人」记号的话：不叫醒任何窗口；同一句实时+历史各来一遍也只递一次', async t => {
  const h = await fixture(t);
  // 先一句没记号的：实时推一次、历史补拉同一句 → 只叫醒一次
  const plain = { type: 'message', sender: 'visitor', content: '@潮 普通一句', role: 'user',
    ts: '2026-11-08T01:06:00.000Z', messageId: 10 };
  h.fake.emitGroup(plain);
  await until(() => h.turns.has('w-main'), 'plain turn started');
  h.bridge.inbox.history([{ id: 10, content: plain.content, role: 'user',
    metadata: JSON.stringify({ sender: 'visitor', displayName: '来访者' }), ts: plain.ts }]);
  await sleep(80);
  assert.equal(h.turns.size, 1, '同一句 sse+历史各一遍，窗口只被叫醒一次');

  // 带记号的：实时历史都来，也不叫醒任何窗口
  h.finish('w-main', '好', 'group:bridge');
  await until(() => groupPosts(h.fake).length === 1, 'plain reply home');
  h.turns.clear();
  h.fake.emitGroup({ type: 'message', sender: 'othermouse', content: '@潮 这句别叫人', role: 'assistant',
    ts: '2026-11-08T01:07:00.000Z', messageId: 11, noDispatch: true });
  h.bridge.inbox.history([{ id: 11, content: '@潮 这句别叫人', role: 'assistant',
    metadata: JSON.stringify({ sender: 'othermouse', noDispatch: true }), ts: '2026-11-08T01:07:00.000Z' }]);
  await sleep(120);
  assert.equal(h.turns.size, 0, '带记号的话不叫醒任何窗口');
});

test('批里有读不出的 role（null）⇒ 不送，记日志，窗口留 wake_unknown', async t => {
  const h = await fixture(t);
  const flows = [];
  h.manager.on('flow', event => flows.push(event));
  // 家里推来的这句没带 role：归一化给 null，原样递到开轮那一下
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 没带来源的一句',
    ts: '2026-11-08T01:20:00.000Z', messageId: 40 });
  await until(() => h.turns.has('w-main'), 'turn started');
  h.finish('w-main', '在的', 'group:bridge');
  await until(() => flows.some(f => f.text === '这句没送回家：wake_unknown'), 'wake_unknown line written');
  await sleep(80);
  assert.equal(groupPosts(h.fake).length, 0, '认不出来源的批不按有人说的放行');
  assert.ok(h.logbook.query({ q: 'wake_unknown' }).entries.length >= 1, '日志有一行');
});

test('批里带着不认识的 role 值、或混着读不出的 ⇒ 同处置：不送', async t => {
  const h = await fixture(t);
  const flows = [];
  h.manager.on('flow', event => flows.push(event));
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 来源叫 unknown',
    role: 'unknown', ts: '2026-11-08T01:21:00.000Z', messageId: 41 });
  await until(() => h.turns.has('w-main'), 'turn started');
  h.finish('w-main', '在的', 'group:bridge');
  await until(() => flows.some(f => f.text === '这句没送回家：wake_unknown'), 'wake_unknown for unknown role');
  assert.equal(groupPosts(h.fake).length, 0);

  // 两条一起进一批：一条鼠的（assistant）、一条读不出的（null）⇒ 整批认不出
  h.fake.emitGroup({ type: 'message', sender: 'othermouse', content: '@潮 前半句', role: 'assistant',
    ts: '2026-11-08T01:22:00.000Z', messageId: 42 });
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 后半句没带来源',
    ts: '2026-11-08T01:22:01.000Z', messageId: 43 });
  await until(() => h.turns.get('w-main') && h.turns.size >= 1
    && h.turns.get('w-main').message.includes('前半句') && h.turns.get('w-main').message.includes('后半句'),
    'mixed batch of two started');
  h.finish('w-main', '嗯', 'group:bridge');
  await until(() => flows.filter(f => f.text === '这句没送回家：wake_unknown').length === 2,
    'wake_unknown for mixed batch');
  assert.equal(groupPosts(h.fake).length, 0, '有一条认不出就整批不送');
});

test('批里是系统的话（role system）⇒ 照常送、可叫人', async t => {
  const h = await fixture(t);
  h.fake.emitGroup({ type: 'message', sender: 'system', content: '@潮 系统广播一句',
    role: 'system', ts: '2026-11-08T01:23:00.000Z', messageId: 44 });
  await until(() => h.turns.has('w-main'), 'turn started');
  h.finish('w-main', '收到', 'group:bridge');
  await until(() => groupPosts(h.fake).length === 1, 'reply posted home');
  assert.equal(groupPosts(h.fake)[0].body.reDispatch, true, '系统来源照「人/系统」算');
});

test('被按停的半截（群那轮）⇒ 半截照送回家，记号照叫醒那批定', async t => {
  const h = await fixture(t);
  // 人叫醒的批：半截可叫人
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 说句长的', role: 'user',
    ts: '2026-11-08T01:24:00.000Z', messageId: 45 });
  await until(() => h.turns.has('w-main'), 'turn started');
  h.manager.emit('done', { agent: 'w-main', text: '说到一半的', caller: 'group:bridge',
    background: true, showReply: true, partial: true });
  await until(() => groupPosts(h.fake).length === 1, 'partial posted home');
  assert.deepEqual(groupPosts(h.fake)[0].body, { sender: 'kimi', content: '说到一半的', reDispatch: true });

  // 鼠叫醒的批：半截也带「不再叫人」
  h.fake.emitGroup({ type: 'message', sender: 'othermouse', content: '@潮 再说句长的', role: 'assistant',
    ts: '2026-11-08T01:25:00.000Z', messageId: 46 });
  await until(() => h.turns.get('w-main') && groupPosts(h.fake).length === 1 && h.turns.size >= 1
    && h.turns.get('w-main').message.includes('再说句长的'), 'second turn started');
  h.manager.emit('done', { agent: 'w-main', text: '又是半截', caller: 'group:bridge',
    background: true, showReply: true, partial: true });
  await until(() => groupPosts(h.fake).length === 2, 'second partial posted home');
  assert.equal(groupPosts(h.fake)[1].body.reDispatch, false);
});

test('被按停的半截（私聊那轮）⇒ 半截照送进家里的私聊', async t => {
  const h = await fixture(t);
  h.fake.emitGroup({ type: 'dm', dmId: 'd9', target: 'kimi', sender: 'visitor', content: '私聊长话' });
  await until(() => h.turns.has('w-main'), 'dm turn started');
  h.manager.emit('done', { agent: 'w-main', text: '私聊也半截', caller: 'dm:home',
    background: true, showReply: true, partial: true });
  await until(() => dmPosts(h.fake).length === 1, 'partial dm posted home');
  assert.deepEqual(dmPosts(h.fake)[0].body, { content: '私聊也半截' });
});

// ── 私聊只并进「回话去处和它一样」的那一轮 ────────────────────────────────────────
// 真 AgentRuntime（假 claude / 假 pi 进程）+ 真 HomeBridge/HomeDelivery/decision/
// home-reply/background-message。回话去处（homeReply）只在起轮那一下带进去。

function realClaudeRuntime(t, h) {
  const procs = [];
  const replayed = new WeakMap();
  const rt = new AgentRuntime(normalizeAgent({
    id: 'w-main', transport: 'local', runner: 'claude', workDir: h.dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  }), {
    dataDir: h.dir,
    codexQuota: { get: async () => null },
    spawn: () => { const proc = fakeProcess({ input: 'json' }); procs.push(proc); return proc; },
  });
  h.stopRuntime = () => rt.destroy();
  h.manager.runtime = () => rt;
  h.manager.sendBackgroundMessage = (id, message, options) => sendBackgroundMessage(h.manager, id, message, options);
  h.manager.status = () => ({ 'w-main': rt.status() });
  rt.on('done', e => h.manager.emit('done', { agent: 'w-main', text: e.text,
    caller: e.caller, background: true, showReply: true,
    localSessionId: e.localSessionId, interjectionFollowup: e.interjectionFollowup }));
  const echo = async () => {
    let proc, request, index;
    await until(() => {
      proc = procs.at(-1);
      if (!proc) return false;
      index = replayed.get(proc) || 0;
      request = proc.written.filter(row => row.type === 'user')[index];
      return !!request;
    }, '下一条Claude实际stdin');
    replayed.set(proc, index + 1);
    proc.say({ type: 'user', isReplay: true, message: request.message });
  };
  return { rt, procs, echo };
}

function realPiRuntime(t, h, { echoPrompt = false } = {}) {
  const log = path.join(h.dir, 'pi-input.jsonl');
  const goFile = path.join(h.dir, 'pi-go');
  const script = path.join(h.dir, 'fake-pi.js');
  fs.writeFileSync(script, `const fs = require('node:fs');
const readline = require('node:readline');
const log = ${JSON.stringify(log)};
const go = ${JSON.stringify(goFile)};
const mute = ${JSON.stringify(path.join(h.dir, 'pi-mute-steer'))};
const out = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  fs.appendFileSync(log, line + '\\n');
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'get_state') {
    out({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'fixture-session', isStreaming: false } });
    return;
  }
  if (msg.type === 'prompt') {
    if (msg.id) out({ type: 'response', command: 'prompt', id: msg.id, success: true });
    heard.push(msg.message);
    if (msg.streamingBehavior === 'steer' && fs.existsSync(mute)) return;
    out({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: msg.message }] } });
  }
});
const heard = [];
const echoPrompt = ${echoPrompt ? 'true' : 'false'};
let emitted = 0;
setInterval(() => {
  const wanted = fs.existsSync(go) ? Number(fs.readFileSync(go, 'utf8').trim() || 0) : 0;
  if (wanted <= emitted) return;
  emitted = wanted;
  // echoPrompt：回话里带上这一轮真收到的 prompt 原文，断言「某个词没进这一轮」才有内容
  const text = echoPrompt ? 'pi 回话：' + heard.splice(0).join(' | ') : (heard.length = 0, 'pi 回话');
  out({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
    content: [{ type: 'text', text }] } });
  out({ type: 'agent_settled' });
}, 20);
`);
  const rt = new AgentRuntime(normalizeAgent({
    id: 'w-main', transport: 'local', runner: 'pi', permissions: 'never', workDir: h.dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'fixture', model: 'fixture', command: [process.execPath, script], extensions: [], args: [] },
  }), { dataDir: h.dir });
  // stop() 一进来就把 rt.proc 清成 null：要等的那个进程先拿住；等它自己 exit 了再往下收。
  h.stopRuntime = async () => {
    const proc = rt.proc;
    const destroyed = rt.destroy();
    await waitForExit(proc, 10_000);
    await destroyed;
  };
  h.manager.runtime = () => rt;
  h.manager.sendBackgroundMessage = (id, message, options) => sendBackgroundMessage(h.manager, id, message, options);
  h.manager.status = () => ({ 'w-main': rt.status() });
  rt.on('done', e => h.manager.emit('done', { agent: 'w-main', text: e.text,
    caller: e.caller, background: true, showReply: true,
    localSessionId: e.localSessionId, interjectionFollowup: e.interjectionFollowup }));
  const prompts = () => fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(row => row.type === 'prompt').map(row => row.message)
    : [];
  let turns = 0;
  return { rt, prompts, go: () => fs.writeFileSync(goFile, String(++turns)) };
}

test('家私聊在正跑家私聊那一轮时当场并进去（claude）：回执一次、回话回私聊、家群零', async t => {
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'claude' }] });
  const { rt, procs, echo } = realClaudeRuntime(t, h);
  h.fake.emitGroup({ type: 'dm', dmId: 'dm-a1', target: 'kimi', sender: 'visitor', content: '第一句' });
  await until(() => rt.currentJob?.opts?.caller === 'dm:home', '家私聊那一轮起来');
  assert.equal(rt.currentJob.opts.homeReply, 'dm', '起轮那一下带上回话去处');
  await echo();
  await until(() => rt.runner.interjectionReady(), '开口回显了');

  h.fake.emitGroup({ type: 'dm', dmId: 'dm-a2', target: 'kimi', sender: 'visitor', content: '第二句 SECRET-7' });
  await until(() => rt._interjections.length === 1, '第二句当场并进这一轮');
  const acks = dmId => h.fake.requests.filter(r => r.path === '/api/dm/kimi/ack'
    && r.body?.dmId === dmId && r.body?.status === 'delivered');
  await echo();
  await until(() => rt._interjections.length === 0, 'claude 中途收下');
  await until(() => acks('dm-a2').length === 1, '并进去那一下回执一次');
  await until(() => h.bridge.delivery.queue.pending('w-main').length === 0, '待递里不留');
  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: '两句都回了' }] } });
  procs[0].say({ type: 'result', result: '两句都回了', session_id: 'claude-session' });
  await until(() => dmPosts(h.fake).length === 1, '回话回家私聊一次');
  assert.deepEqual(dmPosts(h.fake)[0].body, { content: '两句都回了' });
  assert.equal(groupPosts(h.fake).length, 0, '家群一条都没有');
  assert.equal(acks('dm-a2').length, 1, '一句私聊只回执一次');
  assert.equal(acks('dm-a1').length, 1, '第一句也只回执一次');
});

test('家私聊在正跑家私聊那一轮时当场并进去（pi）：pi 当场收到第二句、回话回私聊、家群零', async t => {
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'pi' }] });
  const { rt, prompts, go } = realPiRuntime(t, h);
  h.fake.emitGroup({ type: 'dm', dmId: 'dm-b1', target: 'kimi', sender: 'visitor', content: '第一句' });
  await until(() => prompts().length === 1, 'pi 收到这一轮的开口');
  assert.equal(rt.currentJob.opts.homeReply, 'dm');
  h.fake.emitGroup({ type: 'dm', dmId: 'dm-b2', target: 'kimi', sender: 'visitor', content: '第二句 SECRET-8' });
  await until(() => prompts().length === 2, 'pi 当场收到第二句');
  assert.match(prompts()[1], /SECRET-8/);
  await until(() => h.bridge.delivery.queue.pending('w-main').length === 0, '不留在待递里');
  await until(() => h.fake.requests.filter(r => r.path === '/api/dm/kimi/ack'
    && r.body?.dmId === 'dm-b2' && r.body?.status === 'delivered').length === 1, '并进去那一下回执一次');
  go();
  await until(() => dmPosts(h.fake).length === 1, '回话回家私聊一次');
  assert.deepEqual(dmPosts(h.fake)[0].body, { content: 'pi 回话' });
  assert.equal(groupPosts(h.fake).length, 0, '家群一条都没有');
});

test('并进去以后进程没了：票退回队列、自己起一轮 dm:home、开始时回执一次、一句只回执一次', async t => {
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'pi' }] });
  const { rt, prompts, go } = realPiRuntime(t, h);
  h.fake.emitGroup({ type: 'dm', dmId: 'dm-d1', target: 'kimi', sender: 'visitor', content: '第一句' });
  await until(() => prompts().length === 1, 'pi 收到这一轮的开口');
  // 这一轮里 pi 不理插话：票挂在那一轮上（进程没了才有退队那一格）
  fs.writeFileSync(path.join(h.dir, 'pi-mute-steer'), '1');
  h.fake.emitGroup({ type: 'dm', dmId: 'dm-d2', target: 'kimi', sender: 'visitor', content: '第二句 SECRET-11' });
  await until(() => rt._interjections.length === 1, '第二句并进这一轮');
  const acks = () => h.fake.requests.filter(r => r.path === '/api/dm/kimi/ack'
    && r.body?.dmId === 'dm-d2' && r.body?.status === 'delivered');
  await sleep(80);
  assert.equal(acks().length, 0, '还没送进去，不回执');

  rt.restart();
  await until(() => prompts().length === 3, '新进程原样重递第一句');
  assert.equal(prompts()[2], prompts()[0], '原轮完整原文先回来');
  assert.equal(acks().length, 0, '原轮重递不替第二票回执');
  go();
  await until(() => rt.currentJob?.message?.includes('SECRET-11'), '原轮回完后退票自己起一轮');
  await until(() => rt.currentJob?.opts?.caller === 'dm:home', '那一轮是家私聊轮');
  assert.equal(rt.currentJob.opts.homeReply, 'dm', '退回来的那一轮照票上的去处');
  assert.equal(rt.currentJob.opts.source, 'background');
  await until(() => acks().length === 1, '开始时回执一次');
  fs.rmSync(path.join(h.dir, 'pi-mute-steer'), { force: true });
  go();
  await until(() => dmPosts(h.fake).length === 2, '原轮和退票那轮都真回家私聊');
  await sleep(80);
  assert.equal(acks().length, 1, '一句私聊只回执一次');
  assert.equal(h.bridge.delivery.queue.pending('w-main').length, 0, '待递清空');
});

test('家是壳子：家群那一轮里本机私聊 / /命令 都不并进去，这一轮完自己起一轮', async t => {
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'pi' }] });
  const { rt, prompts, go } = realPiRuntime(t, h, { echoPrompt: true });
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 在吗', role: 'user',
    ts: '2026-11-08T01:30:00.000Z', messageId: 1 });
  await until(() => rt.currentJob?.opts?.caller === 'group:bridge', '家群那一轮起来');
  assert.equal(rt.currentJob.opts.homeReply, 'group', '这一轮的回话会进家群');
  await until(() => rt.runner.interjectionReady(), '开口回显了',
    () => ({ caller: rt.currentJob?.opts?.caller ?? null, prompts: prompts().length }));
  assert.equal(rt.interject('本机私聊 SECRET-9', { source: 'dm', caller: 'dm' }), null,
    '家群那一轮不收本机的私聊');
  assert.equal(rt.interject('/skill:secret SECRET-9', { source: 'dm', caller: 'dm:command',
    command: 'skill:secret', verbatim: true }), null, '家群那一轮不收本机的命令');
  const queued = rt.send('本机私聊 SECRET-9', { source: 'dm', caller: 'dm:command' });
  go();
  await until(() => groupPosts(h.fake).length === 1, '家群那一轮的回话送回家');
  // 假 pi 把这一轮真收到的 prompt 原文回出来 ⇒ 这行断言有内容：并进去了就会带出来
  assert.match(groupPosts(h.fake)[0].body.content, /@潮 在吗/, '家群那轮的回话里有它自己那批');
  assert.equal(groupPosts(h.fake)[0].body.content.includes('SECRET-9'), false, '家群里没有本机那句话');
  await until(() => rt.currentJob?.opts?.caller === 'dm:command', '这一轮完，命令自己起一轮');
  await until(() => prompts().some(text => /SECRET-9/.test(text)), '命令的正文这时才进进程', () => prompts());
  assert.equal(prompts().some(text => /SECRET-9/.test(text)), true, '命令的正文这时才进进程');
  go();
  const result = await queued;
  assert.match(result.text, /SECRET-9/, '命令那一轮真收到了那个词');
  assert.equal(groupPosts(h.fake).length, 1, '命令那一轮的回话不进家群');
  assert.equal(dmPosts(h.fake).length, 0);
});

test('续轮里混了家私聊票 ⇒ 回家里这段私聊；家群那几张不算起续轮、家群零', async t => {
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'claude' }] });
  const { rt, procs, echo } = realClaudeRuntime(t, h);
  h.bridge.delivery.decision.groupSettings.update('home', { senders: ['othermouse'], fallbackMinutes: 10 });
  const pushed = [];
  const bound = h.bridge.delivery.onGroupInterject;
  h.bridge.delivery.onGroupInterject = (id, roles) => { pushed.push(roles); return bound(id, roles); };

  // 在跑的那一轮就是家里那段私聊（起轮那一下带回话去处）
  const first = rt.send('家里一句', { source: 'background', caller: 'dm:home',
    showReply: true, homeReply: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rt.currentJob.opts.homeReply, 'dm');
  await echo();
  await until(() => rt.runner.interjectionReady(), '开口回显了');

  // 家群一批（照现在的名单插进来）+ 家又一句私聊，两张票都还挂在那一轮上
  h.bridge.delivery.receive({ kind: 'group', targets: ['w-main'], windowTargets: [], mouseTargets: ['w-main'],
    message: { sender: 'othermouse', content: '@潮 群里一句', room: 'group', attachments: [],
      role: 'user', ts: '2026-11-08T01:40:10.000Z' } });
  await until(() => rt._interjections.length === 1, '家群票挂上');
  assert.equal(rt._interjections[0].opts.homeReply, 'group', '家群票带着自己的去处');
  const dmTicket = rt.interject('私聊第二句', { source: 'background', caller: 'dm:home',
    showReply: true, homeReply: 'dm' });
  assert.notEqual(dmTicket, null, '家里那句私聊并进这一轮');
  await until(() => rt._interjections.length === 2, '两张票');

  procs[0].say({ type: 'result', result: '原轮回话', session_id: 'claude-session' });
  await first;
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-session' });
  await until(() => rt._backgroundTurn?.opts?.caller === 'dm:home', '续轮回家里私聊');
  assert.equal(rt._backgroundTurn.opts.homeReply, 'dm', '续轮的回话去处是家私聊');
  for (let left = rt._interjections.length; left > 0; left--) await echo();
  await until(() => rt._interjections.length === 0, '票都收下了');
  assert.deepEqual(pushed, [], '家群票不算起续轮，role 不进队');
  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: '续轮的回话' }] } });
  procs[0].say({ type: 'result', result: '续轮的回话', session_id: 'claude-session' });
  await until(() => dmPosts(h.fake).length === 2, '原轮和续轮的回话各回家私聊一次');
  assert.deepEqual(dmPosts(h.fake).map(post => post.body), [
    { content: '原轮回话' }, { content: '续轮的回话' }]);
  assert.equal(groupPosts(h.fake).length, 0, '混了家私聊的续轮不进家群');
});

test('续轮里混票反过来（家私聊票在前、家群票在后）⇒ 续轮 dm:home、家私聊 2 条、家群 0', async t => {
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'claude' }] });
  const { rt, procs, echo } = realClaudeRuntime(t, h);
  h.bridge.delivery.decision.groupSettings.update('home', { senders: ['othermouse'], fallbackMinutes: 10 });
  const pushed = [];
  const bound = h.bridge.delivery.onGroupInterject;
  h.bridge.delivery.onGroupInterject = (id, roles) => { pushed.push(roles); return bound(id, roles); };

  // 在跑的那一轮就是家里那段私聊
  const first = rt.send('家里一句', { source: 'background', caller: 'dm:home',
    showReply: true, homeReply: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rt.currentJob.opts.homeReply, 'dm');
  await echo();
  await until(() => rt.runner.interjectionReady(), '开口回显了');

  // 先挂家私聊票，再挂家群票（和上一格反过来），两张都不回显、等续轮
  const dmTicket = rt.interject('私聊第二句', { source: 'background', caller: 'dm:home',
    showReply: true, homeReply: 'dm' });
  assert.notEqual(dmTicket, null, '家里那句私聊并进这一轮');
  h.bridge.delivery.receive({ kind: 'group', targets: ['w-main'], windowTargets: [], mouseTargets: ['w-main'],
    message: { sender: 'othermouse', content: '@潮 群里一句', room: 'group', attachments: [],
      role: 'user', ts: '2026-11-12T04:10:10.000Z' } });
  await until(() => rt._interjections.length === 2, '两张票');
  assert.deepEqual(rt._interjections.map(t => t.opts.homeReply), ['dm', 'group'], '私聊票在前');

  procs[0].say({ type: 'result', result: '原轮回话', session_id: 'claude-session' });
  await first;
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-session' });
  await until(() => rt._backgroundTurn?.opts?.caller === 'dm:home', '续轮回家里私聊');
  assert.equal(rt._backgroundTurn.opts.homeReply, 'dm', '续轮的回话去处是家私聊');
  for (let left = rt._interjections.length; left > 0; left--) await echo();
  await until(() => rt._interjections.length === 0, '票都收下了');
  assert.deepEqual(pushed, [], '家群票不算起续轮，role 不进队');
  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: '续轮的回话' }] } });
  procs[0].say({ type: 'result', result: '续轮的回话', session_id: 'claude-session' });
  await until(() => dmPosts(h.fake).length === 2, '原轮和续轮的回话各回家私聊一次');
  assert.deepEqual(dmPosts(h.fake).map(post => post.body), [
    { content: '原轮回话' }, { content: '续轮的回话' }]);
  assert.equal(groupPosts(h.fake).length, 0, '混了家私聊的续轮不进家群');
});

test('原轮完、家私聊票在等续轮时又来一句家私聊 ⇒ 当时不插，续轮起来才并进、各回执一次', async t => {
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'claude' }] });
  const { rt, procs, echo } = realClaudeRuntime(t, h);
  const acks = dmId => h.fake.requests.filter(r => r.path === '/api/dm/kimi/ack'
    && r.body?.dmId === dmId && r.body?.status === 'delivered');

  // 原轮：家里这一段私聊
  h.fake.emitGroup({ type: 'dm', dmId: 'dm-f1', target: 'kimi', sender: 'visitor', content: '第一句' });
  await until(() => rt.currentJob?.opts?.caller === 'dm:home', '家私聊那一轮起来');
  await echo();
  await until(() => rt.runner.interjectionReady(), '开口回显了');
  await until(() => acks('dm-f1').length === 1, '第一句开始时回执一次');

  // 第二句并进这一轮，但先不收下 ⇒ 原轮结束时它要等续轮
  h.fake.emitGroup({ type: 'dm', dmId: 'dm-f2', target: 'kimi', sender: 'visitor', content: '第二句 SECRET-F2' });
  await until(() => rt._interjections.length === 1, '第二句挂上票');

  // 原轮完（assistant 一句 + result）：init 还没到，这时没有在跑的一轮
  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: '原轮回话' }] } });
  procs[0].say({ type: 'result', result: '原轮回话', session_id: 'claude-session' });

  // result 之后、init 之前又来一句家私聊：不插——票还是那一张，两句都进待递，两句都不回执
  h.fake.emitGroup({ type: 'dm', dmId: 'dm-f3', target: 'kimi', sender: 'visitor', content: '第三句 SECRET-F3' });
  await until(() => h.bridge.delivery.queue.pending('w-main').length === 2, '第三句进待递（第二句那张票的也还在队里）');
  assert.equal(rt.currentJob || null, null, '这时没有在跑的一轮');
  assert.equal(rt._backgroundTurn || null, null, '续轮也还没起');
  await sleep(100);
  assert.equal(rt._interjections.length, 1, '当时不插：票数没多');
  assert.equal(acks('dm-f3').length, 0, '没插进去就不回执');
  assert.equal(acks('dm-f2').length, 0, '第二句也还没送达');

  // 续轮起来（init）但开口还没回显：仍不插
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'claude-session' });
  await until(() => rt._backgroundTurn?.opts?.caller === 'dm:home', '续轮 dm:home 起来');
  assert.equal(rt._interjections.length, 1, '第二句还在等续轮');
  await sleep(100);
  assert.equal(rt._interjections.length, 1, 'init 后、回显前仍不插');
  assert.equal(acks('dm-f3').length, 0, '回显前第三句也不回执');

  // 续轮开口回显 ⇒ 第二句收下；第三句这时并进续轮
  await echo();
  await until(() => acks('dm-f2').length === 1, '第二句收下、回执一次');
  await until(() => rt._interjections.length === 1 && /SECRET-F3/.test(rt._interjections[0].message),
    '第三句并进续轮');
  await echo();
  await until(() => rt._interjections.length === 0, '第三句收下');
  await until(() => acks('dm-f3').length === 1, '第三句回执一次');
  await until(() => h.bridge.delivery.queue.pending('w-main').length === 0, '待递清空');

  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: '续轮回话' }] } });
  procs[0].say({ type: 'result', result: '续轮回话', session_id: 'claude-session' });
  await until(() => dmPosts(h.fake).length === 2, '原轮和续轮的回话都回家私聊');
  assert.deepEqual(dmPosts(h.fake).map(post => post.body), [
    { content: '原轮回话' }, { content: '续轮回话' }]);
  assert.equal(groupPosts(h.fake).length, 0, '家群零');
  assert.equal(acks('dm-f1').length, 1, '第一句只回执一次');
  assert.equal(acks('dm-f2').length, 1, '第二句只回执一次');
  assert.equal(acks('dm-f3').length, 1, '第三句只回执一次');
});

test('external 回归：家群那一轮不带回话去处，本机私聊照旧并进去、家一个请求都不收', async t => {
  const h = await fixture(t, { kind: 'external', windows: [{ ...MAIN, runner: 'claude' }] });
  const { rt, procs, echo } = realClaudeRuntime(t, h);
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 在吗', role: 'user',
    to: ['kimi'], ts: '2026-11-12T02:00:00.000Z', messageId: 1 });
  await until(() => rt.currentJob?.opts?.caller === 'group:bridge', '家群那一轮起来');
  assert.equal(rt.currentJob.opts.homeReply, undefined, '外部那种家那一轮不带回话去处');
  await echo();
  await until(() => rt.runner.interjectionReady(), '开口回显了');
  const ticket = rt.interject('本机一句', { source: 'dm', caller: 'dm' });
  assert.notEqual(ticket, null, '照 b7fadec2 那样能并进去');
  await until(() => rt._interjections.length === 1, '并进这一轮');
  await echo();
  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: '原轮回话' }] } });
  procs[0].say({ type: 'result', result: '原轮回话', session_id: 'claude-session' });
  const settled = await ticket;
  assert.equal(settled.delivered, true, '并进去了');
  await sleep(80);
  assert.equal(groupPosts(h.fake).length, 0, '外部那种家一个请求都不收');
  assert.equal(dmPosts(h.fake).length, 0);
});

// ── TG 的话先存进家（家是壳子）：TG 一句 → 家存下 → 家递回来起 dm:home →
// 回话回家那段私聊、也发 TG 一次；成员这头不推。机器人留在成员那台。──────────────

// 生产里 agents.js 的 telegram.on('message') 就是这么调到 forward 的；这里直接调它，
// 前半段（收信处）在 routes-*.test.js 那几格。
function tgLine(h, text, updateId = 91) {
  const cfg = h.manager.get('w-main');
  assert.ok(cfg, '窗口在');
  return h.forward.handleTelegram({
    agent: 'w-main', cfg, text, attachments: undefined, updateId, chatId: 777,
    username: 'member_bot', send: line => h.telegramSent.push({ id: 'w-main', text: line }),
  });
}

test('TG 走家真栈：TG 一句 ⇒ 家收到带 source 的请求 ⇒ 家递回来起 dm:home ⇒ 回话回家一次、发 TG 一次、成员不推', async t => {
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'claude' }], telegram: true });
  const { rt, procs, echo } = realClaudeRuntime(t, h);
  assert.equal(tgLine(h, 'TG 说的一句', 91), true, '这句归家那条路管');
  await until(() => h.fake.requests.some(r => r.path === '/api/agent/kimi/chat'), '转家');
  const chat = h.fake.requests.find(r => r.path === '/api/agent/kimi/chat');
  assert.equal(chat.body.message, 'TG 说的一句');
  assert.equal(chat.body.source, 'telegram', '家那头按它认 TG');
  const dmId = h.fake.byClient.get(chat.body.clientMessageId);
  assert.equal(typeof dmId, 'string', '家按这条clientMessageId收下后生成dmId');

  // 家把这句递回来（家的待递盘 → 成员的 HomeDelivery）
  h.fake.emitGroup({ type: 'dm', dmId, target: 'kimi', sender: 'visitor', content: 'TG 说的一句' });
  await until(() => rt.currentJob?.opts?.caller === 'dm:home', '家递回来起 dm:home');
  assert.equal(rt.currentJob.opts.homeReply, 'dm', '这一轮的回话去处是家里那段私聊');
  await echo();
  procs.at(-1).say({ type: 'assistant', message: { content: [{ type: 'text', text: '收到 TG 了' }] } });
  procs.at(-1).say({ type: 'result', result: '收到 TG 了', session_id: 'claude-session' });
  await until(() => dmPosts(h.fake).length === 1, '回话回家私聊一次');
  assert.deepEqual(dmPosts(h.fake)[0].body, { content: '收到 TG 了' });
  await until(() => h.telegramSent.length === 1, '发 TG 一次');
  assert.equal(h.telegramSent[0].text, '收到 TG 了');
  assert.deepEqual(h.pushes, [], '成员这头不推（家推一次）');
  assert.equal(groupPosts(h.fake).length, 0, '家群一条都没有');
});

test('TG 走家真栈：TG 来时正跑家私聊那一轮 ⇒ 并进这一轮、不另起，回话回家一次、发 TG 一次、家群零', async t => {
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'claude' }], telegram: true });
  const { rt, procs, echo } = realClaudeRuntime(t, h);
  h.fake.emitGroup({ type: 'dm', dmId: 'dm-busy-1', target: 'kimi', sender: 'visitor', content: '家里先来的一句' });
  await until(() => rt.currentJob?.opts?.caller === 'dm:home', '家私聊那一轮起来');
  await echo();
  await until(() => rt.runner.interjectionReady(), '开口回显了');

  assert.equal(tgLine(h, 'TG 忙时的一句', 93), true, '这句归家那条路管');
  await until(() => h.fake.requests.some(r => r.path === '/api/agent/kimi/chat'), '转家');
  const chat = h.fake.requests.find(r => r.path === '/api/agent/kimi/chat');
  assert.equal(chat.body.source, 'telegram', '家那头按它认 TG');
  const tgDmId = h.fake.byClient.get(chat.body.clientMessageId);
  assert.equal(typeof tgDmId, 'string', '家按这条clientMessageId收下后生成dmId');

  h.fake.emitGroup({ type: 'dm', dmId: tgDmId, target: 'kimi', sender: 'visitor', content: 'TG 忙时的一句' });
  await until(() => rt._interjections.length === 1, 'TG 那句并进正跑的那一轮');
  assert.equal(procs.length, 1, '没另起一轮');
  assert.equal(rt.currentJob.opts.caller, 'dm:home', '还在家私聊那一轮里');
  assert.equal(rt._interjections[0].opts.homeReply, 'dm', '去处一样才并进来');
  await echo();
  await until(() => rt._interjections.length === 0, 'claude 中途收下');
  const acks = () => h.fake.requests.filter(r => r.path === '/api/dm/kimi/ack'
    && r.body?.dmId === tgDmId && r.body?.status === 'delivered');
  await until(() => acks().length === 1, '并进去那一下回执一次');

  procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: '两句都回了' }] } });
  procs[0].say({ type: 'result', result: '两句都回了', session_id: 'claude-session' });
  await until(() => dmPosts(h.fake).length === 1, '回话回家私聊一次');
  assert.deepEqual(dmPosts(h.fake)[0].body, { content: '两句都回了' });
  await until(() => h.telegramSent.length === 1, '回话发 TG 一次');
  assert.equal(h.telegramSent[0].text, '两句都回了');
  assert.equal(acks().length, 1, '一句只回执一次');
  assert.equal(groupPosts(h.fake).length, 0, '家群一条都没有');
  assert.deepEqual(h.pushes, [], '成员这头不推（家推一次）');
});

test('TG 走家真栈：TG 来时正跑家群那一轮 ⇒ 不插那一轮、这轮完再起 dm:home，回话各一份', async t => {
  const h = await fixture(t, { windows: [{ ...MAIN, runner: 'claude' }], telegram: true });
  const { rt, procs, echo } = realClaudeRuntime(t, h);
  h.fake.emitGroup({ type: 'message', sender: 'visitor', content: '@潮 在吗', role: 'user',
    ts: '2026-11-12T03:00:00.000Z', messageId: 1 });
  await until(() => rt.currentJob?.opts?.caller === 'group:bridge', '家群那一轮起来');
  await echo();
  assert.equal(tgLine(h, 'TGGROUP-1', 92), true);
  await until(() => h.fake.requests.some(r => r.path === '/api/agent/kimi/chat'), '转家');
  const chat = h.fake.requests.find(r => r.path === '/api/agent/kimi/chat');
  const dmId = h.fake.byClient.get(chat.body.clientMessageId);
  assert.equal(typeof dmId, 'string', '家的待递编号');
  h.fake.emitGroup({ type: 'dm', dmId, target: 'kimi', sender: 'visitor', content: 'TGGROUP-1' });
  await sleep(120);
  assert.equal(rt._interjections.length, 0, '不插进家群那一轮');
  procs.at(-1).say({ type: 'assistant', message: { content: [{ type: 'text', text: '群回' }] } });
  procs.at(-1).say({ type: 'result', result: '群回', session_id: 'claude-session' });
  await until(() => groupPosts(h.fake).length === 1, '家群回话一次');
  await until(() => rt.currentJob?.opts?.caller === 'dm:home', '这一轮完再起 dm:home');
  await echo();
  procs.at(-1).say({ type: 'assistant', message: { content: [{ type: 'text', text: 'TG 那条回' }] } });
  procs.at(-1).say({ type: 'result', result: 'TG 那条回', session_id: 'claude-session' });
  await until(() => dmPosts(h.fake).length === 1, 'TG 那条的回话回家私聊一次');
  await until(() => h.telegramSent.some(s => s.text === 'TG 那条回'), 'TG 那条的回话发 TG 一次');
  assert.equal(h.telegramSent.filter(s => s.text === 'TG 那条回').length, 1);
  // 家群那条的回话照今天也发一趟 TG（563 起就是 background 轮都落 agent-done:78 那一下，
  // 这张不动回话送哪）；要钉的是 TG 来的那句自己发一次、不多发。
  assert.equal(h.telegramSent.filter(s => s.text === '群回').length, 1);
  assert.equal(h.pushes.filter(p => p.text === 'TG 那条回').length, 0, 'dm:home 那条成员不推（家推一次）');
});

test('external DM report keeps the exact old request body even when a pair id is supplied', async t => {
  const h = await fixture(t, { kind: 'external' });
  await h.bridge.reportDm('kimi', 'external-wire-body', 'must-not-leave');
  const sent = h.fake.requests.filter(row => row.path === '/api/dm/kimi/post');
  assert.deepEqual(sent.map(row => row.body), [{ content: 'external-wire-body' }]);
});

test('until 每圈先看条件再看期限：期限前就成、醒来已过期限照样认；始终不成，到点才报错、报完不再看', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const flush = () => new Promise(resolve => setImmediate(resolve));

  let ready = false;
  let lateChecks = 0;
  const late = until(() => { lateChecks += 1; return ready; }, '期限前就成', () => ({ ready }));
  t.mock.timers.setTime(UNTIL_MS - 1);
  ready = true;
  t.mock.timers.tick(500);
  await late;
  assert.equal(lateChecks, 2, '醒来先看条件，期限前就成的不报超时');

  let checks = 0;
  let outcome = null;
  until(() => { checks += 1; return false; }, '始终不成', () => ({ checks }))
    .then(() => { outcome = 'settled'; }, error => { outcome = error; });
  t.mock.timers.tick(UNTIL_MS - 1);
  await flush();
  assert.equal(outcome, null, '期限没到不报错');
  t.mock.timers.tick(10);
  await flush();
  assert.equal(outcome?.message,
    `始终不成 did not settle after ${UNTIL_MS + 9}ms (3 checks); last seen: {"checks":3}`);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(checks, 3, '报错以后不再看');
});
