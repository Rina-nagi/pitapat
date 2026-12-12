const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  callScene, handshake, piFirstTurn, piRpc, stdinNext, until, delta, onPhone, ready, say,
} = require('./call-fixture.cjs');
const { pair } = require('./api-v1-fixture.cjs');
const { flushEventLoop } = require('./routes-helpers.cjs');
const piRoundWindow = require('./fixtures/round-windows/pi-round-window.cjs');

const AWAY_MS = 5 * 60_000;
const held = scene => scene.ctx.calls.live.get('local');
const callIdOf = client => client.frames.find(frame => frame.type === 'call').id;
const prompts = proc => proc.written.filter(request => request.type === 'prompt').map(request => request.message);

async function away(scene, client) {
  client.ws.terminate();
  return until('转成断着', () => held(scene)?.away && held(scene));
}

// 连接死了却没发 close：手机那头不读了，ping 收不到、也不回 pong。
function freeze(client) { client.ws._socket.pause(); }

async function resumeDial(scene, callId) {
  const client = await scene.dial('local', { resume: callId });
  const first = await client.frame('重放完或新开一通', frame => frame.type === 'resumed' || frame.type === 'call');
  assert.equal(first.type, 'resumed', '接回的是同一通，没有新开一通');
  return client;
}

// 票认过、占了位，升级却半路断了：少了 Sec-WebSocket-Key，ws 回 400 关连接，attach 一直没跑。
function brokenUpgrade(base, route) {
  return new Promise(resolve => {
    const req = http.request(base + route, { headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
    req.on('response', res => { res.resume(); res.on('close', () => resolve(res.statusCode)); });
    req.on('error', error => resolve(error.code));
    req.end();
  });
}

// 鼠在念第一句时她走开：念字停、这一轮接着吐的字照常落记录。
async function speakingThenAway(t, scene) {
  const { client, listener, speaker } = await ready(scene);
  say(listener, '讲个故事');
  const { proc } = await piFirstTurn(scene);
  proc.say(delta('第一句。'));
  const turn = await client.turn('鼠的字', item => item.side === 'mouse' && item.text === '第一句。');
  const [segment] = speaker.segments;
  speaker.audio(segment);
  speaker.sentence(segment, { text: '第一', start: 0, end: 2 });
  await client.turn('念到第一', item => item.id === turn.id && item.spokenTo === 2);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = await away(scene, client);
  return { client, listener, speaker, proc, segment, turn, call };
}

test('连接关了 × 活着：转断着、当场停念、这一轮照跑，字落记录一个都不念；接回后时长和记录接着', async t => {
  const scene = await callScene(t);
  const { client, speaker, proc, segment, turn, call } = await speakingThenAway(t, scene);
  assert.equal(segment.stopped, true, '走开那一刻停念');
  assert.equal(scene.ctx.calls.live.size, 1, '断了 5 分钟内还在');
  const idle = scene.windowEvent('local', '这一轮跑完', event => event.type === 'state' && event.state === 'idle');
  proc.say(delta('第二句。'));
  proc.say(piRpc.messageEnd('第一句。第二句。'));
  proc.say(piRpc.agentSettled());
  await idle;
  assert.equal(speaker.segments.length, 1, '走开期间一个字都不念');
  assert.equal(segment.text, '第一句。');
  const startedAt = client.frames.find(frame => frame.type === 'connected').at;

  const back = await resumeDial(scene, callIdOf(client));
  assert.equal(held(scene), call, '接回的是同一通');
  const replayed = back.frames.filter(frame => frame.type === 'turn').map(frame => frame.turn);
  assert.deepEqual(replayed.map(item => item.side), ['me', 'mouse'], '记录接着');
  const mouse = replayed.find(item => item.id === turn.id);
  assert.equal(mouse.text, '第一句。第二句。');
  assert.equal(mouse.away, true, '走开那一刻起没念的标走开');
  assert.equal(mouse.spokenTo, 2, '回来不接着念');
  assert.equal(back.frames.find(frame => frame.type === 'connected').at, startedAt, '时长接着算');
  t.mock.timers.tick(AWAY_MS);
  assert.equal(call.closed, false, '接回过的那通到点不收');
  t.mock.timers.reset();
});

test('断那一刻没判完的那段当说完了送出去，只写一次；接回后她说的第一句真写进进程一次', async t => {
  const scene = await callScene(t);
  const { client, listener } = await ready(scene);
  listener.emit({ type: 'speech_start', startMs: 0 });
  await client.turn('在听', turn => turn.side === 'me' && turn.hearing === true);
  await away(scene, client);
  assert.equal(listener.flushes, 1, '断的那一刻让听那一路收尾');
  assert.equal(listener.closed, false, '听不关，那句转完照常送');
  listener.emit({ type: 'sentence', text: '我先锁屏了', startMs: 0, endMs: 900 });
  const { proc } = await piFirstTurn(scene);
  const idle = scene.windowEvent('local', '这一轮跑完', event => event.type === 'state' && event.state === 'idle');
  proc.say(piRpc.messageEnd('好。'));
  proc.say(piRpc.agentSettled());
  await idle;

  await resumeDial(scene, callIdOf(client));
  const from = proc.written.length;
  say(listener, '我回来了');
  await stdinNext(proc, '回来那句', request => request.type === 'prompt' && request.message === onPhone('我回来了'), from);
  assert.deepEqual(prompts(proc), [onPhone('我先锁屏了'), onPhone('我回来了')], '两句各写一次');
});

test('心跳认出连接死了：一拍没回 pong 还留着，两拍没回转断着、还占着窗口', async t => {
  const scene = await callScene(t);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { client } = await ready(scene);
  const call = held(scene);
  freeze(client);
  t.mock.timers.tick(15_000);
  assert.equal(call.away, false, '一拍没回还不算死');
  t.mock.timers.tick(15_000);
  await until('心跳收掉死连接', () => call.away);
  assert.equal(call.closed, false);
  assert.equal(held(scene), call);
  t.mock.timers.reset();
});

test('原来那头接回 × 旧连接死了没关：现探一次，3 秒没回 pong 就放旧的走、接回这一通', async t => {
  const scene = await callScene(t);
  const { client } = await ready(scene);
  const call = held(scene);
  freeze(client);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let issued;
  scene.ticket('local', undefined, callIdOf(client)).then(reply => { issued = reply; });
  await until('现探在等 pong', () => call.line?.waiters.size || issued);
  assert.equal(issued, undefined, `没现探就回了：${JSON.stringify(issued)}`);
  t.mock.timers.tick(3_000);
  await until('对方不回 pong，拿票 3 秒内照样回来', () => issued);
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  assert.equal(call.away, true);
  t.mock.timers.reset();
  const shook = await handshake(scene.base, `/ws/call/local?ticket=${issued.body.ticket}`);
  t.after(() => shook.client.hangUp());
  await shook.client.frame('重放完', frame => frame.type === 'resumed');
  assert.equal(held(scene), call);
});

test('不说接回的新拨 × 旧连接死了没关：现探 3 秒没回 pong 就收旧开新，不撞上自己那通的占线', async t => {
  const scene = await callScene(t);
  const { client } = await ready(scene);
  const old = held(scene);
  freeze(client);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let issued;
  scene.ticket('local').then(reply => { issued = reply; });
  await until('现探在等 pong', () => old.line?.waiters.size || issued);
  assert.equal(issued, undefined, `没现探就回了：${JSON.stringify(issued)}`);
  t.mock.timers.tick(3_000);
  await until('对方不回 pong，拿票 3 秒内照样回来', () => issued);
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  t.mock.timers.reset();
  const shook = await handshake(scene.base, `/ws/call/local?ticket=${issued.body.ticket}`);
  t.after(() => shook.client.hangUp());
  const fresh = await shook.client.frame('新的一通', frame => frame.type === 'call');
  assert.notEqual(fresh.id, old.id);
  assert.equal(old.closed, true);
});

test('活着时：原来那头说接回、别处新拨，都照旧占线；ping 发不出去也当活着', async t => {
  const scene = await callScene(t);
  const { client } = await ready(scene);
  const busy = { status: 409, body: { error: '这扇窗口正在通话', code: 'call_busy' } };
  assert.deepEqual(await scene.ticket('local', undefined, callIdOf(client)), busy);
  assert.deepEqual(await scene.ticket('local'), busy);
  held(scene).socket.ping = () => { throw new Error('ping 发不出去'); };
  assert.deepEqual(await scene.ticket('local'), busy);
  assert.equal(held(scene).away, false);
});

test('不说接回的新拨 × 断着：收掉旧的，开一通新的', async t => {
  const scene = await callScene(t);
  const { client, listener } = await ready(scene);
  const old = await away(scene, client);
  const fresh = await scene.dial();
  assert.equal(old.closed, true);
  assert.equal(listener.closed, true);
  const id = (await fresh.frame('新的一通', frame => frame.type === 'call')).id;
  assert.notEqual(id, callIdOf(client));
});

test('接回 × 已经没了：5 分钟到点、断着时窗口被停、断着时换会话，都回 410 call_gone', async t => {
  const scene = await callScene(t);
  const gone = { status: 410, body: { error: '走开超过 5 分钟，已自动挂断。', code: 'call_gone' } };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = await ready(scene);
  const firstId = callIdOf(first.client);
  await away(scene, first.client);
  t.mock.timers.tick(AWAY_MS);
  assert.equal(scene.ctx.calls.live.size, 0);
  assert.deepEqual(await scene.ticket('local', undefined, firstId), gone);

  t.mock.timers.reset();
  const second = await ready(scene);
  const call = await away(scene, second.client);
  await scene.ctx.manager.runtime('local').stop();
  await until('断着时窗口停了当场收', () => call.closed);
  assert.deepEqual(await scene.ticket('local', undefined, callIdOf(second.client)), gone);

  const third = await ready(scene);
  const switched = await away(scene, third.client);
  assert.notEqual(scene.ctx.manager.runtime('local').newSession().ok, false);
  await until('断着时换会话当场收', () => switched.closed);
  assert.equal(third.listener.closed, true);
  assert.equal(scene.ctx.calls.live.size, 0);
  assert.deepEqual(await scene.ticket('local', undefined, callIdOf(third.client)), gone);
});

test('接回握手半路断：断着的那通放回占位，原来那头再接回还是同一通', async t => {
  const scene = await callScene(t);
  const { client } = await ready(scene);
  const call = await away(scene, client);
  const issued = await scene.ticket('local', undefined, callIdOf(client));
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  assert.equal(await brokenUpgrade(scene.base, `/ws/call/local?ticket=${issued.body.ticket}`), 400);
  await until('占位还给断着的那通', () => held(scene) === call);
  assert.equal(call.closed, false);
  await resumeDial(scene, callIdOf(client));
  assert.equal(held(scene), call);
});

test('断着 × 别处的消息又起一轮：字照常落记录、不开念字段；接回后这段标走开', async t => {
  const scene = await callScene(t);
  const { client, speaker } = await ready(scene);
  await away(scene, client);
  const sent = await scene.call('POST', '/api/agent/local/chat', { message: '别处发来的' });
  assert.ok(sent.status < 300, JSON.stringify(sent.body));
  const { proc } = await piFirstTurn(scene);
  const idle = scene.windowEvent('local', '这一轮跑完', event => event.type === 'state' && event.state === 'idle');
  proc.say(delta('新的一段。'));
  proc.say(piRpc.messageEnd('新的一段。'));
  proc.say(piRpc.agentSettled());
  await idle;
  assert.equal(speaker.segments.length, 0, '断着时不开念字段');

  const back = await resumeDial(scene, callIdOf(client));
  const mouse = back.frames.filter(frame => frame.type === 'turn').map(frame => frame.turn).find(item => item.side === 'mouse');
  assert.equal(mouse.text, '新的一段。');
  assert.equal(mouse.away, true);
});

test('手机钥匙：经 v1 带接回拿票，接回同一通', async t => {
  const scene = await callScene(t);
  const phone = await pair(scene);
  const { client } = await ready(scene);
  const call = await away(scene, client);
  const issued = await scene.call('POST', '/api/v1/agents/local/call-ticket', { resume: callIdOf(client) }, { token: phone.token });
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const shook = await handshake(scene.base, `/ws/call/local?ticket=${issued.body.ticket}`);
  t.after(() => shook.client.hangUp());
  await shook.client.frame('重放完', frame => frame.type === 'resumed');
  assert.equal(held(scene), call);
});

test('手机钥匙经 v1 撤回一轮：撤回口子放手机钥匙进来', async t => {
  const h = await piRoundWindow(t);
  const phone = await pair(h);
  await h.call('POST', '/api/agent/local/chat', { message: '要撤回的这句' });
  await flushEventLoop();
  await h.finish('好');
  const target = h.rows().find(row => row.content === '要撤回的这句');
  const result = await h.call('POST', '/api/v1/agent/local/rounds/retract', { messageId: target.id }, { token: phone.token });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.ok(!h.rows().some(row => row.id === target.id));
});
