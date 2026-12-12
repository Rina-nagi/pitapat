const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  FakeVoice, callScene, piFirstTurn, piRpc, stdinNext, until, delta, onPhone, ready, say,
} = require('./call-fixture.cjs');

function userRow(scene, text, window = 'local') {
  return scene.ctx.store.msg.all.all(`dm-${window}`).find(row => row.role === 'user' && row.content === text);
}

test('她说一句 × 窗口闲着：下一次写进进程的是电话那句加她这句，记录正文只有她这句、带 source call 和通话编号', async t => {
  const scene = await callScene(t);
  const { client, listener } = await ready(scene);
  listener.emit({ type: 'speech_start', startMs: 0 });
  const hearing = await client.turn('在听', turn => turn.side === 'me' && turn.hearing === true);
  listener.emit({ type: 'sentence', text: '今天吃什么', startMs: 0, endMs: 900 });
  const { proc, prompt } = await piFirstTurn(scene);
  assert.equal(prompt.message, onPhone('今天吃什么'));
  assert.deepEqual(proc.written.filter(request => request.type === 'prompt').map(request => request.message), [onPhone('今天吃什么')]);
  assert.doesNotMatch(JSON.stringify(proc.written), /"call"|callId/);

  const row = userRow(scene, '今天吃什么');
  const metadata = JSON.parse(row.metadata);
  assert.equal(metadata.source, 'call');
  assert.equal(typeof metadata.callId, 'string');
  assert.ok(hearing.id.startsWith(`${metadata.callId}-`), '她的气泡和记录上是同一通电话');
  const said = await client.turn('她那句换成字、带记录编号', turn => turn.id === hearing.id && turn.messageId === row.id);
  assert.equal(said.text, '今天吃什么');
  assert.equal(said.hearing, undefined);
});

test('上行：二进制帧原样送进听，奇数字节的那帧丢掉', async t => {
  const scene = await callScene(t);
  const { client, listener } = await ready(scene);
  const first = Buffer.from(Array.from({ length: 640 }, (_, i) => i % 256));
  const second = Buffer.alloc(640, 7);
  client.sendAudio(first);
  client.sendAudio(Buffer.alloc(3, 1));
  client.sendAudio(second);
  const from = client.mark();
  client.send({ type: 'mute', muted: false });
  await client.frame('前面几帧都处理完了', frame => frame.type === 'muted', from);
  assert.deepEqual(listener.written, [first, second]);
  assert.equal(client.closed, false);
});

test('通话里夹进来的普通私聊：送进进程的就是打的那句，没有电话那句', async t => {
  const scene = await callScene(t);
  await ready(scene);
  const sent = await scene.call('POST', '/api/agent/local/chat', { message: '打字发的' });
  assert.ok(sent.status < 300, JSON.stringify(sent.body));
  const { prompt } = await piFirstTurn(scene);
  assert.equal(prompt.message, '打字发的');
});

test('鼠回话：字边来边喂念字段（一轮一段），spokenTo 随念完的句子往前走，出完也念完就不带；phase 依次 think → speak → listen', async t => {
  const scene = await callScene(t);
  const { client, listener, speaker } = await ready(scene);
  const start = client.mark();
  say(listener, '讲个笑话');
  const { proc } = await piFirstTurn(scene);
  proc.say(delta('第一句。'));
  const first = await client.turn('鼠的字', turn => turn.side === 'mouse' && turn.text === '第一句。', start);
  assert.equal(first.spokenTo, 0);
  assert.equal(speaker.segments.length, 1);
  const [segment] = speaker.segments;
  assert.equal(segment.text, '第一句。');

  speaker.sending(segment);
  speaker.audio(segment);
  speaker.sentence(segment, { text: '第一句。', start: 0, end: 4 });
  await client.turn('念完第一句', turn => turn.id === first.id && turn.spokenTo === 4, start);
  proc.say(delta('第二句。'));
  await speaker.until('第二句进同一段', () => segment.text === '第一句。第二句。');
  proc.say(piRpc.messageEnd('第一句。第二句。'));
  proc.say(piRpc.agentSettled());
  await speaker.until('这一轮完了、段收尾', () => segment.state === 'ending');
  const ended = await client.turn('出完还在念', turn => turn.id === first.id && turn.text === '第一句。第二句。', start);
  assert.equal(Number.isInteger(ended.spokenTo), true, '还在念时带整数 spokenTo');
  speaker.sentence(segment, { text: '第二句。', start: 4, end: 8 });
  const spoken = client.mark();
  speaker.done(segment);
  const done = await client.turn('念完了', turn => turn.id === first.id && !('spokenTo' in turn), spoken);
  assert.equal(done.text, '第一句。第二句。');
  assert.equal(speaker.segments.length, 1, '一轮一段');
  assert.equal(client.audio.length, 1, '声音下行');

  await client.frame('回到在听', frame => frame.type === 'phase' && frame.phase === 'listen', spoken);
  const phases = client.frames.slice(start).filter(frame => frame.type === 'phase').map(frame => frame.phase);
  assert.deepEqual(phases, ['think', 'speak', 'listen']);
});

test('插话 × 这一轮在跑 × pi（steer）：她那句插进这一轮', async t => {
  const scene = await callScene(t);
  const { listener } = await ready(scene);
  say(listener, '先说这个');
  const { proc } = await piFirstTurn(scene);
  say(listener, '再补一句');
  const steer = await stdinNext(proc, '插话', request => request.type === 'prompt' && request.message === onPhone('再补一句'));
  assert.equal(steer.streamingBehavior, 'steer');
  assert.deepEqual(proc.written.filter(request => request.type === 'prompt').map(request => request.message), [onPhone('先说这个'), onPhone('再补一句')]);
});

test('插话 × 这一轮在跑 × claude（followup）：她那句写进同一个进程，等这一轮完了下一轮才答', async t => {
  const scene = await callScene(t, { raw: root => [{
    id: 'local', transport: 'local', runner: 'claude', workDir: root, claudeHome: path.join(root, 'claude'), idleShutdown: false,
  }] });
  scene.ctx.conversationArchive.ready = true;
  const { listener } = await ready(scene);
  say(listener, '先说这个');
  const proc = await scene.spawnedProcess(0);
  await stdinNext(proc, '开头那句', request => request.type === 'user' && request.message.content === onPhone('先说这个'));
  const accepted = scene.windowEvent('local', '开头那句收下了', event => event.type === 'message:stored'
    && JSON.parse(event.message.metadata).inputAccepted === true);
  proc.say({ type: 'system', subtype: 'init', session_id: 'call-claude' });
  proc.say({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: onPhone('先说这个') }] } });
  await accepted;
  say(listener, '再补一句');
  await stdinNext(proc, '插话', request => request.type === 'user' && request.message.content === onPhone('再补一句'));
  assert.deepEqual(proc.written.filter(request => request.type === 'user').map(request => request.message.content), [onPhone('先说这个'), onPhone('再补一句')]);
  assert.equal(JSON.parse(userRow(scene, '再补一句').metadata).interjection, 'pending', '这一轮还没完，她那句排在下一轮');
  assert.equal(scene.procs.filter(proc => proc.written.length).length, 1, '还是同一个进程');
});

test('插话 × 这一轮在跑 × exec（不能插）：她那句照现成规矩排着，这一轮完了才起下一轮', async t => {
  const scene = await callScene(t, { input: 'raw', raw: root => [{
    id: 'local', transport: 'local', runner: 'exec', workDir: root, exec: { command: 'true' }, idleShutdown: false,
  }] });
  const { listener } = await ready(scene);
  say(listener, '先说这个');
  const first = await scene.spawnedProcess(0);
  assert.equal(scene.ctx.manager.runtime('local').state, 'busy');
  const stored = scene.windowEvent('local', '她那句落库', event => event.type === 'message:stored' && event.message.content === '再补一句');
  say(listener, '再补一句');
  await stored;
  assert.equal(scene.procs.length, 1, '这一轮还在跑，没起第二个');
  assert.deepEqual(first.written, [onPhone('先说这个')]);
  first.stdout.write('好的');
  first.closeNow(0);
  const second = await scene.spawnedProcess(1);
  await new Promise(resolve => second.stdin.once('finish', resolve));
  assert.deepEqual(second.written, [onPhone('再补一句')]);
});

// 鼠正在念：第一句念完了、第二句还在念，这一轮还在跑。
async function speaking(scene) {
  const { client, listener, speaker } = await ready(scene);
  say(listener, '讲个故事');
  const { proc } = await piFirstTurn(scene);
  proc.say(delta('第一句。第二句。'));
  const turn = await client.turn('鼠的字', item => item.side === 'mouse' && item.text === '第一句。第二句。');
  const [segment] = speaker.segments;
  speaker.audio(segment);
  speaker.sentence(segment, { text: '第一句。', start: 0, end: 4 });
  await client.turn('念完第一句', item => item.id === turn.id && item.spokenTo === 4);
  return { client, listener, speaker, proc, segment, turn };
}

async function roundTrip(client) {
  const from = client.mark();
  client.send({ type: 'mute', muted: false });
  await client.frame('回 muted', frame => frame.type === 'muted', from);
}

const prompts = proc => proc.written.filter(request => request.type === 'prompt').map(request => request.message);

test('打断：念到第二句时她出声 ⇒ 段停、下行清掉、turn 标打断停在第一句；送到前又吐的字不念，她那句带打断说明，送到以后照常念', async t => {
  const scene = await callScene(t);
  const { client, listener, speaker, proc, segment, turn } = await speaking(scene);
  const from = client.mark();
  listener.emit({ type: 'speech_start', startMs: 0 });
  await client.frame('清掉还没放的', frame => frame.type === 'audio:clear', from);
  const cut = await client.turn('标打断', item => item.id === turn.id && item.interrupted === true, from);
  assert.equal(cut.spokenTo, 4);
  assert.equal(segment.stopped, true);

  const more = scene.windowEvent('local', '打断后又吐字', event => event.type === 'chunk' && event.text.includes('第三句'));
  proc.say(delta('第三句。'));
  await more;
  assert.equal(speaker.segments.length, 1, '她那句送到前吐的字不再开一段念');
  assert.equal(segment.text, '第一句。第二句。');

  listener.emit({ type: 'sentence', text: '等一下', startMs: 0, endMs: 900 });
  const steer = await stdinNext(proc, '插话', request => request.type === 'prompt' && request.streamingBehavior === 'steer');
  assert.equal(steer.message, onPhone('（你刚才念到「第一句。」被打断了）等一下'));
  assert.equal(userRow(scene, '等一下').content, '等一下', '记录里只有她的原话');
  proc.say({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: steer.message }] } });
  proc.say(delta('好，我停下。'));
  await speaker.until('送到以后照常念', () => speaker.segments[1]?.text === '好，我停下。');
});

test('打断 × 她只出了声没成句：停了念，什么也没送进窗口', async t => {
  const scene = await callScene(t);
  const { client, listener, proc, segment } = await speaking(scene);
  const from = client.mark();
  listener.emit({ type: 'speech_start', startMs: 0 });
  await client.frame('清掉还没放的', frame => frame.type === 'audio:clear', from);
  assert.equal(segment.stopped, true);
  await roundTrip(client);
  assert.deepEqual(prompts(proc), [onPhone('讲个故事')]);
  assert.equal(scene.ctx.store.msg.all.all('dm-local').filter(row => row.role === 'user').length, 1);
});

for (const [label, end, { processAlive = false, finishTurn = false } = {}] of [
  ['挂断', ({ client }) => client.send({ type: 'hangup' }), { processAlive: true }],
  ['窗口停', ({ scene }) => scene.ctx.manager.runtime('local').stop()],
  ['窗口被删', ({ scene }) => assert.equal(scene.ctx.manager.remove('local'), true), { finishTurn: true }],
  ['后台关', ({ scene }) => scene.ctx.manager.destroyAll()],
]) {
  test(`收掉 × ${label}：听那一路关、段停、念字器关、订阅退掉`, async t => {
    const scene = await callScene(t);
    const call = await speaking(scene);
    if (finishTurn) {
      const idle = scene.windowEvent('local', '这一轮完了', event => event.type === 'state' && event.state === 'idle');
      call.proc.say(piRpc.messageEnd('第一句。第二句。'));
      call.proc.say(piRpc.agentSettled());
      await idle;
      assert.equal(call.segment.live, true, '还在念');
    }
    assert.equal(scene.subscriptions(), 1);
    await end({ scene, client: call.client });
    await call.client.whenClosed();
    await call.speaker.until('后台那头收掉', () => call.speaker.closed);
    assert.equal(call.listener.closed, true);
    assert.equal(call.segment.stopped, true);
    assert.equal(call.speaker.closed, true);
    assert.equal(scene.subscriptions(), 0);
    assert.equal(scene.ctx.calls.live.size, 0);
    if (processAlive) {
      const more = scene.windowEvent('local', '挂了以后又吐字', event => event.type === 'chunk');
      call.proc.say(delta('第三句。'));
      await more;
      assert.equal(call.speaker.segments.length, 1);
      assert.equal(call.segment.text, '第一句。第二句。');
    }
  });
}

// 进程在跑时换会话会重启进程，走「窗口停」那条也收得掉；进程没起的时候只剩换会话这一条。
test('收掉 × 换会话（连着、窗口进程没在跑）：当场收，手机收到原因；听那一路关、念字器关、订阅退掉、占线放掉', async t => {
  const scene = await callScene(t);
  const { client, listener, speaker } = await ready(scene);
  assert.notEqual(scene.ctx.manager.runtime('local').newSession().ok, false);
  await client.whenClosed();
  const dropped = client.frames.find(frame => frame.type === 'connection');
  assert.deepEqual(dropped.connection, { state: 'dropped', message: '窗口换了会话，这通电话收掉了。' });
  assert.equal(listener.closed, true);
  assert.equal(speaker.closed, true);
  assert.equal(scene.subscriptions(), 0);
  assert.equal(scene.ctx.calls.live.size, 0);
});

test('收掉 × 连接断：断了 5 分钟内还在、当场停念；超了收掉：听那一路关、念字器关、订阅退掉、占线放掉', async t => {
  const scene = await callScene(t);
  const call = await speaking(scene);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  call.client.ws.terminate();
  await call.client.whenClosed();
  const held = await until('转成断着', () => scene.ctx.calls.live.get('local')?.away && scene.ctx.calls.live.get('local'));
  assert.equal(call.segment.stopped, true);
  assert.equal(call.listener.closed, false, '断了 5 分钟内还在');
  assert.equal(call.speaker.closed, false, '断了 5 分钟内还在');
  assert.equal(scene.subscriptions(), 1, '断了 5 分钟内还在');
  t.mock.timers.tick(5 * 60_000);
  await until('到点收掉', () => held.closed);
  assert.equal(call.listener.closed, true);
  assert.equal(call.speaker.closed, true);
  assert.equal(scene.subscriptions(), 0);
  assert.equal(scene.ctx.calls.live.size, 0, '占线放掉');
  t.mock.timers.reset();
  const more = scene.windowEvent('local', '收掉以后又吐字', event => event.type === 'chunk');
  call.proc.say(delta('第三句。'));
  await more;
  assert.equal(call.speaker.segments.length, 1);
  assert.equal(call.segment.text, '第一句。第二句。');
});

test('出错 × 没 key 开不了念字器 ⇒ problem，不开听，连接还在', async t => {
  const scene = await callScene(t, { voice: new FakeVoice({ noKey: true }) });
  const client = await scene.dial();
  const { problem } = await client.frame('problem', frame => frame.type === 'problem');
  assert.deepEqual(problem, { kind: 'tts_no_key', message: '还没填 ElevenLabs key，念不了' });
  await roundTrip(client);
  assert.equal(scene.voice.listeners.length, 0);
});

test('出错 × 念字段 error ⇒ 鼠那条 turn.error.kind speak', async t => {
  const scene = await callScene(t);
  const { client, speaker, segment, turn } = await speaking(scene);
  speaker.fail(segment, 'tts_quota', 'ElevenLabs 额度用完了');
  const failed = await client.turn('念字出错', item => item.id === turn.id && item.error);
  assert.deepEqual(failed.error, { kind: 'speak', message: 'ElevenLabs 额度用完了' });
});

test('出错 × 听吐 error：一句没转成 ⇒ 她那条 turn.error.kind transcribe；这一路断了 ⇒ problem', async t => {
  const scene = await callScene(t);
  const { client, listener } = await ready(scene);
  listener.emit({ type: 'speech_start', startMs: 0 });
  listener.emit({ type: 'error', code: 'transcribe_failed', message: '这一句没转成。' });
  const failed = await client.turn('转字出错', item => item.side === 'me' && item.error);
  assert.deepEqual(failed.error, { kind: 'transcribe', message: '这一句没转成。' });

  listener.emit({ type: 'error', code: 'model_failed', message: '识别器起不来', ended: true });
  const { problem } = await client.frame('problem', frame => frame.type === 'problem' && frame.problem);
  assert.deepEqual(problem, { kind: 'model-failed', message: '识别器起不来', onlineAvailable: true });
  listener.emit({ type: 'error', code: 'no_key', message: '还没填 key', ended: true });
  const other = await client.frame('别的断法', frame => frame.type === 'problem' && frame.problem?.kind === 'no_key');
  assert.deepEqual(other.problem, { kind: 'no_key', message: '还没填 key' });
});

for (const [label, settings, expected] of [
  ['转字已经是在线的', { stt: 'online', providers: [{ id: 'online', canTranscribe: true, hasKey: true }] }, false],
  ['会转字的那家没 key', { stt: 'local', providers: [{ id: 'online', canTranscribe: true, hasKey: false }] }, false],
  ['有 key 的那家不会转字', { stt: 'local', providers: [{ id: 'speaks', canTranscribe: false, hasKey: true }] }, false],
  ['第二家会转字、有 key', { stt: 'local', providers: [{ id: 'speaks', canTranscribe: false, hasKey: true }, { id: 'online', canTranscribe: true, hasKey: true }] }, true],
]) {
  test(`模型失败时「改用在线转文字」只在本机转字、有一家会转字又有 key 时给：${label}`, async t => {
    const scene = await callScene(t, { voice: new FakeVoice({ settings }) });
    const { client, listener } = await ready(scene);
    listener.emit({ type: 'error', code: 'model_failed', message: '识别器起不来', ended: true });
    const { problem } = await client.frame('problem', frame => frame.type === 'problem' && frame.problem);
    assert.equal(problem.onlineAvailable, expected);
  });
}

test('出错 × e2 两件事走通话连接（手机钥匙进不了 /api/voice）：改用在线转文字换成那一家、重开听；重新下载重开听；没一家能用回 notice', async t => {
  const scene = await callScene(t);
  const { client, listener } = await ready(scene);
  listener.emit({ type: 'error', code: 'model_failed', message: '识别器起不来', ended: true });
  await client.frame('problem', frame => frame.type === 'problem' && frame.problem);

  client.send({ type: 'use-online-transcribe' });
  const online = await scene.voice.listener(1);
  assert.deepEqual(scene.voice.chosen, [{ stt: 'online' }]);
  assert.equal(listener.closed, true);

  client.send({ type: 'redownload' });
  await scene.voice.listener(2);
  assert.equal(online.closed, true);

  scene.voice.settings = { stt: 'local', providers: [] };
  client.send({ type: 'use-online-transcribe' });
  const notice = await client.frame('notice', frame => frame.type === 'notice');
  assert.equal(notice.message, '用在线转文字要先填一家服务的 key。');
  assert.equal(scene.voice.listeners.length, 3);

  scene.voice.settings = { stt: 'local', providers: [{ id: 'online', canTranscribe: true, hasKey: true }] };
  scene.voice.choose = async () => { throw new Error('换不过去：设置写不进去'); };
  const from = client.mark();
  client.send({ type: 'use-online-transcribe' });
  const refused = await client.frame('换不过去的 notice', frame => frame.type === 'notice', from);
  assert.equal(refused.message, '换不过去：设置写不进去');
  assert.equal(scene.voice.listeners.length, 3, '换不过去就不重开听');
});

test('出错 × 模型下载中 ⇒ problem model-downloading 带进度，下好了清掉并接通', async t => {
  const scene = await callScene(t);
  const client = await scene.dial();
  const listener = await scene.voice.listener(0);
  listener.emit({ type: 'status', state: 'downloading', downloaded: 10, total: 100, bytesPerSecond: 5 });
  const { problem } = await client.frame('下载中', frame => frame.type === 'problem');
  assert.deepEqual(problem, { kind: 'model-downloading', message: '转文字模型还在下载。', progress: { done: 10, total: 100, speed: 5, eta: 18 } });
  listener.emit({ type: 'status', state: 'ready' });
  await client.frame('清掉 problem', frame => frame.type === 'problem' && frame.problem === null);
  await client.frame('接通', frame => frame.type === 'connected');
});

test('出错 × 鼠那边出错 ⇒ 鼠那条 turn.error.kind model；retry 把她那句重送一次', async t => {
  const scene = await callScene(t);
  const { client, listener } = await ready(scene);
  say(listener, '查一下天气');
  const { proc } = await piFirstTurn(scene);
  proc.say(piRpc.messageEnd('', { stopReason: 'error', errorMessage: 'rate limited' }));
  proc.say(piRpc.agentSettled());
  const failed = await client.turn('鼠出错', item => item.side === 'mouse' && item.error);
  assert.equal(failed.error.kind, 'model');

  client.send({ type: 'retry', turnId: failed.id });
  await stdinNext(proc, '重送', request => request.type === 'prompt' && request.message === onPhone('查一下天气'), 2);
  assert.deepEqual(prompts(proc), [onPhone('查一下天气'), onPhone('查一下天气')]);
});

test('intent：mute 回 muted；stop 停念字段并清掉；不认得的记日志、连接还在', async t => {
  const scene = await callScene(t);
  const { client, segment, turn } = await speaking(scene);
  let from = client.mark();
  client.send({ type: 'mute', muted: true });
  assert.deepEqual(await client.frame('muted', frame => frame.type === 'muted', from), { type: 'muted', muted: true });

  from = client.mark();
  client.send({ type: 'stop' });
  await client.frame('清掉', frame => frame.type === 'audio:clear', from);
  await client.turn('标停', item => item.id === turn.id && item.stopped === true, from);
  assert.equal(segment.stopped, true);

  client.send({ type: 'dance' });
  client.send('不是 JSON');
  await roundTrip(client);
  const logged = scene.ctx.logbook.query({ q: '不认得的 intent' }).entries.map(entry => entry.text);
  assert.equal(logged.length, 2);
  assert.match(logged[0], /dance/);
  assert.equal(client.closed, false);
});

test('intent：retracted 以后那一轮的字不再念', async t => {
  const scene = await callScene(t);
  const { client, speaker, proc, segment } = await speaking(scene);
  const row = userRow(scene, '讲个故事');
  const from = client.mark();
  client.send({ type: 'retracted', messageId: row.id });
  await client.frame('清掉', frame => frame.type === 'audio:clear', from);
  assert.equal(segment.stopped, true);
  const more = scene.windowEvent('local', '又吐字', event => event.type === 'chunk');
  proc.say(delta('第三句。'));
  await more;
  assert.equal(speaker.segments.length, 1);
  assert.equal(segment.text, '第一句。第二句。');
});

test('延迟日志：说一句走完一轮 ⇒ 一行 call-latency，几个毫秒数都是非负整数，里面没有她和鼠说的字', async t => {
  const scene = await callScene(t);
  const { client, listener, speaker } = await ready(scene);
  say(listener, '讲个故事');
  const { proc } = await piFirstTurn(scene);
  proc.say(delta('第一句。'));
  await client.turn('鼠的字', item => item.side === 'mouse' && item.text === '第一句。');
  const [segment] = speaker.segments;
  speaker.sending(segment);
  speaker.audio(segment);
  const [line] = scene.ctx.logbook.query({ agent: 'local' }).entries.filter(entry => entry.kind === 'call-latency');
  assert.ok(line, '有一行 call-latency');
  assert.match(line.text, /^call=[0-9a-f-]{36} window=local transcribed=\d+ sent=\d+ firstChar=\d+ speakSent=\d+ firstAudio=\d+$/);
  assert.doesNotMatch(line.text, /讲个故事|第一句/);
});

test('同时 × 打断和这一轮完了同一拍到：不再念、不重送、turn 只有一个结局', async t => {
  const scene = await callScene(t);
  const { client, listener, proc, segment, turn } = await speaking(scene);
  const idle = scene.windowEvent('local', '这一轮完了', event => event.type === 'state' && event.state === 'idle');
  const from = client.mark();
  proc.say(piRpc.messageEnd('第一句。第二句。'));
  proc.say(piRpc.agentSettled());
  listener.emit({ type: 'speech_start', startMs: 0 });
  await idle;
  await roundTrip(client);
  assert.equal(segment.stopped, true);
  const last = client.frames.slice(from).filter(frame => frame.type === 'turn' && frame.turn.id === turn.id).at(-1).turn;
  assert.equal(last.interrupted, true);
  assert.equal(last.error, undefined);
  assert.equal(last.stopped, undefined);
  assert.deepEqual(prompts(proc), [onPhone('讲个故事')]);
});

test('同时 × 挂断时她那句正在送：挂断后什么也不念，连接关了', async t => {
  const scene = await callScene(t);
  const { client, listener, speaker } = await ready(scene);
  listener.emit({ type: 'sentence', text: '再见', startMs: 0, endMs: 900 });
  scene.ctx.calls.end('local', '挂断');
  await client.whenClosed();
  const { proc } = await piFirstTurn(scene);
  const more = scene.windowEvent('local', '鼠回话', event => event.type === 'chunk');
  proc.say(delta('拜拜。'));
  await more;
  assert.equal(speaker.segments.length, 0);
  assert.equal(speaker.closed, true);
});
