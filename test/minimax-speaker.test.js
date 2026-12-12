'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const VoiceService = require('../src/lib/voice-service');
const MiniMax = require('../src/lib/minimax');
const { directory } = require('./voice-fixture.cjs');
const { fakeMiniMax, until } = require('./fake-minimax');

const KEY = 'fake-minimax-secret-1534';

async function rig(t, { region = 'cn', voice = 'voice-x' } = {}) {
  const cn = await fakeMiniMax();
  const intl = await fakeMiniMax();
  const speakers = [];
  t.after(async () => {
    for (const speaker of speakers) {
      const socket = await speaker.connection?.catch(() => null);
      speaker.close();
      if (socket && socket.readyState !== socket.CLOSED) await once(socket, 'close');
    }
    await cn.close();
    await intl.close();
  });
  const rosterStore = { workspaces: [{ id: 'x', ...(voice ? { voices: { minimax: voice } } : {}) }] };
  const logs = [];
  const service = new VoiceService({ tokenFile: path.join(directory(t), 'token.json'), rosterStore, manager: { get() {} },
    logbook: { append: line => logs.push(line) }, providers: [new MiniMax({ origins: { cn: cn.origin, intl: intl.origin } })] });
  t.after(() => service.worker.hostProcess.removeListener('exit', service.worker.onHostExit));
  await service.settings.storeKey(service.settings.provider('minimax'), region, KEY);
  const fake = region === 'cn' ? cn : intl;
  const events = [];
  const open = async () => {
    const speaker = await service.openSpeaker({ workspace: 'x', onEvent: event => events.push(event) });
    speakers.push(speaker);
    return speaker;
  };
  const of = (segment, type) => events.filter(event => event.segment === segment.id && (!type || event.type === type));
  const settled = segment => until(() => of(segment).some(event => event.type === 'done' || event.type === 'error'), `第 ${segment.id} 段收尾`);
  const say = async (speaker, text) => {
    const segment = speaker.segment();
    segment.write(text);
    segment.end();
    await settled(segment);
    return segment;
  };
  return { cn, intl, fake, service, events, logs, open, of, settled, say };
}

const kinds = events => events.map(event => event.type);
const heard = events => events.filter(event => event.type === 'audio').map(event => event.pcm.toString());

for (const region of ['cn', 'intl']) {
  test(`连线（${region}）：连这个地区的 /ws/v1/t2a_v2，key 只在 Authorization 头里；task_start 带型号、工作区的声音、24k 单声道 pcm`, async t => {
    const r = await rig(t, { region });
    const other = region === 'cn' ? r.intl : r.cn;
    await r.open();
    await until(() => r.cn.state.received.length + r.intl.state.received.length === 1, '哪边收到 task_start');
    assert.deepEqual(r.fake.state.connections, [{ url: '/ws/v1/t2a_v2', auth: `Bearer ${KEY}` }]);
    assert.deepEqual(r.fake.state.received, [{ event: 'task_start', model: 'speech-2.8-turbo',
      voice_setting: { voice_id: 'voice-x' }, audio_setting: { sample_rate: 24000, format: 'pcm', channel: 1 } }]);
    assert.deepEqual(other.state.connections, []);
    assert.deepEqual(other.state.rest, []);
    assert.deepEqual(r.fake.state.rest, []);
  });
}

test('一段两句：两句按顺序送、声音是 hex 解出来的字节、各自的 sentence 跟在后面，done 一次；一句念完才送下一句', async t => {
  const r = await rig(t);
  const speaker = await r.open();
  const segment = await r.say(speaker, '你好，我看了一下这个文件。第二句要攒够二十个字才会被单独送出去的。');
  assert.deepEqual(kinds(r.of(segment)), ['sending', 'audio', 'audio', 'sentence', 'sending', 'audio', 'audio', 'sentence', 'done']);
  const texts = r.fake.texts();
  assert.equal(texts.length, 2);
  assert.deepEqual(heard(r.of(segment)), [`${texts[0]}#0`, `${texts[0]}#1`, `${texts[1]}#0`, `${texts[1]}#1`]);
  assert.deepEqual(r.of(segment, 'sentence').map(event => event.text), texts);
  assert.deepEqual(r.of(segment, 'audio').map(event => event.sentence), [0, 0, 1, 1]);
  assert.equal(r.fake.state.connections.length, 1);
});

test('最后一包带着整句拼好的声音：不重复，每块只出一次', async t => {
  const r = await rig(t);
  r.fake.state.aggregated = true;
  const speaker = await r.open();
  const segment = await r.say(speaker, '这一句最后一包会带整句。');
  assert.deepEqual(heard(r.of(segment)), ['这一句最后一包会带整句。#0', '这一句最后一包会带整句。#1']);
});

test('停：正在念的那句之后回的声音一个都不出，排着的下一句没送；连线关掉，下一段重连照常念', async t => {
  const r = await rig(t);
  const speaker = await r.open();
  r.fake.state.hold = true;
  const segment = speaker.segment();
  segment.write('这一句会被打断，后面这句是排在队里等着念的第二句话不该送出去。');
  await until(() => r.fake.state.held.length === 1, '假 MiniMax 压着这句');
  segment.stop();
  const before = r.events.length;
  r.fake.release();
  await until(() => r.fake.state.sockets.size === 0 || r.events.length > before, '连线关了，或停了以后又吐了东西');
  assert.equal(r.events.length, before);
  assert.deepEqual(kinds(r.of(segment)), ['sending']);
  await until(() => r.fake.state.sockets.size === 0, '连线关了');
  assert.equal(r.fake.texts().some(text => /后面这句/.test(text)), false);
  const next = await r.say(speaker, '重连以后这一句照样念。');
  assert.deepEqual(kinds(r.of(next)), ['sending', 'audio', 'audio', 'sentence', 'done']);
  assert.equal(r.fake.state.connections.length, 2);
});

test('停一段排着的句子：它没送出去，正在念的别段照常念完', async t => {
  const r = await rig(t);
  const speaker = await r.open();
  r.fake.state.hold = true;
  const one = speaker.segment();
  const two = speaker.segment();
  one.write('第一段说的第一句话。');
  two.write('第二段说的第一句话。');
  await until(() => r.fake.state.held.length === 1, '第一段那句压着');
  two.stop();
  one.end();
  r.fake.release();
  await r.settled(one);
  assert.deepEqual(kinds(r.of(one)), ['sending', 'audio', 'audio', 'sentence', 'done']);
  assert.deepEqual(r.of(two), []);
  assert.deepEqual(r.fake.texts(), ['第一段说的第一句话。']);
  assert.equal(r.fake.state.connections.length, 1);
});

for (const [code, expected] of [
  [1004, { code: 'tts_unauthorized', message: 'MiniMax key 不对，念不了' }],
  [2049, { code: 'tts_unauthorized', message: 'MiniMax key 不对，念不了' }],
  [1008, { code: 'tts_quota', message: 'MiniMax 余额不够了，念不了' }],
  [20132, { code: 'tts_voice_unavailable', message: '这个声音在 MiniMax 用不了，念不了' }],
  [1002, { code: 'tts_rate_limited', message: 'MiniMax 限流了，念不了' }],
]) {
  test(`念字时回 ${code}：这段出错「${expected.message}」，连线关掉；下一段重连照常念`, async t => {
    const r = await rig(t);
    const speaker = await r.open();
    r.fake.state.codes = [code];
    const segment = await r.say(speaker, '这一句会出错。');
    assert.deepEqual(r.of(segment, 'error').map(({ code: c, message }) => ({ code: c, message })), [expected]);
    await until(() => r.fake.state.sockets.size === 0, '出错的连线关了');
    const next = await r.say(speaker, '下一段照常念。');
    assert.deepEqual(kinds(r.of(next)), ['sending', 'audio', 'audio', 'sentence', 'done']);
  });
}

test('task_start 就被拒（声音 id 不对）：头一段出错「声音用不了」，没送过一个字', async t => {
  const r = await rig(t);
  r.fake.state.startCode = 20132;
  const speaker = await r.open();
  const segment = await r.say(speaker, '这一句念不出来。');
  assert.deepEqual(r.of(segment, 'error').map(({ code, message }) => ({ code, message })),
    [{ code: 'tts_voice_unavailable', message: '这个声音在 MiniMax 用不了，念不了' }]);
  assert.deepEqual(r.fake.texts(), []);
});

test('握手被拒 401：这一段出错「key 不对」，里面搜不到 key', async t => {
  const r = await rig(t);
  r.fake.state.reject = 401;
  const speaker = await r.open();
  const segment = await r.say(speaker, '你好，我看了一下。');
  assert.deepEqual(r.of(segment, 'error').map(({ code, message }) => ({ code, message })),
    [{ code: 'tts_unauthorized', message: 'MiniMax key 不对，念不了' }]);
  assert.equal(JSON.stringify(r.events).includes(KEY), false);
});

test('回 2205（软失败）：过一秒同一句原样重发一次，照常念完、不出错；连线没换', async t => {
  const r = await rig(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const speaker = await r.open();
  r.fake.state.codes = [2205];
  const segment = speaker.segment();
  segment.write('这一句头一回撞上限流。');
  segment.end();
  await until(() => r.fake.texts().length === 1 && (speaker.speaking?.retried || r.of(segment, 'error').length), '撞上 2205');
  assert.deepEqual(kinds(r.of(segment)), ['sending']);
  t.mock.timers.tick(1000);
  await r.settled(segment);
  assert.deepEqual(r.fake.texts(), ['这一句头一回撞上限流。', '这一句头一回撞上限流。']);
  assert.deepEqual(kinds(r.of(segment)), ['sending', 'audio', 'audio', 'sentence', 'done']);
  assert.equal(r.fake.state.connections.length, 1);
});

test('连着两回 2205：只重发一次，第二回照限流报', async t => {
  const r = await rig(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const speaker = await r.open();
  r.fake.state.codes = [2205, 2205];
  const segment = speaker.segment();
  segment.write('这一句一直撞上限流。');
  segment.end();
  await until(() => speaker.speaking?.retried || r.of(segment, 'error').length, '撞上第一回 2205');
  assert.deepEqual(r.of(segment, 'error'), []);
  t.mock.timers.tick(1000);
  await r.settled(segment);
  assert.deepEqual(r.of(segment, 'error').map(({ code, message }) => ({ code, message })),
    [{ code: 'tts_rate_limited', message: 'MiniMax 限流了，念不了' }]);
  assert.equal(r.fake.texts().length, 2);
});

test('闲了 120 秒对面回 2201 关了连线：下一段自己重连，照常念、不出错', async t => {
  const r = await rig(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const speaker = await r.open();
  const first = await r.say(speaker, '我先去查一下这个文件。');
  assert.deepEqual(r.of(first, 'error'), []);
  t.mock.timers.tick(120000);
  await until(() => r.fake.state.sockets.size === 0 && !speaker.connection, '闲置的连线关了');
  const second = await r.say(speaker, '查完了，第三行少了一个分号。');
  assert.deepEqual(kinds(r.of(second)), ['sending', 'audio', 'audio', 'sentence', 'done']);
  assert.equal(r.fake.state.connections.length, 2);
});

test('一句刚送出去、对面正好闲满回 2201 关了连线：换条新连线把这句原样再送一次，照常念完、不出错', async t => {
  const r = await rig(t);
  const speaker = await r.open();
  r.fake.state.codes = [2201];
  const segment = await r.say(speaker, '想了两分钟这一句才刚送出去。');
  assert.deepEqual(r.fake.texts(), ['想了两分钟这一句才刚送出去。', '想了两分钟这一句才刚送出去。']);
  assert.deepEqual(kinds(r.of(segment)), ['sending', 'audio', 'audio', 'sentence', 'done']);
  assert.equal(r.fake.state.connections.length, 2);
});

test('换了新连线又撞 2201：只再送一次，这段照连线断了报', async t => {
  const r = await rig(t);
  const speaker = await r.open();
  r.fake.state.codes = [2201, 2201];
  const segment = await r.say(speaker, '这一句两回都撞上闲置关线。');
  assert.equal(r.fake.texts().length, 2);
  assert.deepEqual(r.of(segment, 'error').map(({ code }) => code), ['tts_broken']);
  assert.match(r.of(segment, 'error')[0].message, /^MiniMax 念字断了：连线被关了/);
});

test('念到一半对面关了连线：这一段出错，下一段重连成功', async t => {
  const r = await rig(t);
  const speaker = await r.open();
  r.fake.state.hold = true;
  const first = speaker.segment();
  first.write('这一句念到一半连线就断了。');
  await until(() => r.fake.state.held.length === 1, '假 MiniMax 压着这句');
  r.fake.drop(1011, '');
  await r.settled(first);
  assert.deepEqual(r.of(first, 'error').map(({ code, message }) => ({ code, message })),
    [{ code: 'tts_broken', message: 'MiniMax 念字断了：连线被关了（1011）' }]);
  r.fake.state.hold = false;
  r.fake.state.held.length = 0;
  const second = await r.say(speaker, '重连以后这一句照样念。');
  assert.deepEqual(kinds(r.of(second)), ['sending', 'audio', 'audio', 'sentence', 'done']);
  assert.equal(r.fake.state.connections.length, 2);
});

test('洗 key：MiniMax 回的出错原文里带着 key，出错里只剩 ***；原文很长、key 跨在截断处也搜不到任何一截', async t => {
  const r = await rig(t);
  const speaker = await r.open();
  r.fake.state.codes = [9999];
  r.fake.state.message = `upstream broke near ${KEY}`;
  const segment = await r.say(speaker, '这一句等着出错。');
  assert.deepEqual(r.of(segment, 'error').map(({ code, message }) => ({ code, message })),
    [{ code: 'tts_broken', message: 'MiniMax 念字断了：upstream broke near ***（9999）' }]);
  r.fake.state.codes = [9999];
  r.fake.state.message = 'y'.repeat(200 - 'MiniMax 念字断了：'.length - (KEY.length - 1)) + KEY;
  const long = await r.say(speaker, '这一句也等着出错。');
  assert.equal(r.of(long, 'error').length, 1);
  const said = JSON.stringify(r.events);
  for (let at = 0; at + 8 <= KEY.length; at++) assert.equal(said.includes(KEY.slice(at, at + 8)), false, KEY.slice(at, at + 8));
});

test('两段交错：同一时间只有一句在念，各段的句子按排进来的先后轮流念，声音标对了段和句', async t => {
  const r = await rig(t);
  const speaker = await r.open();
  r.fake.state.hold = true;
  const one = speaker.segment();
  const two = speaker.segment();
  one.write('第一段说的第一句话。');
  two.write('第二段说的第一句话。');
  one.write('第一段第二句要攒够二十个字才会送出去的。');
  await until(() => r.fake.state.held.length === 1, '第一句压着');
  assert.equal(r.fake.texts().length, 1);
  one.end();
  two.end();
  r.fake.state.hold = false;
  r.fake.release();
  await r.settled(one);
  await r.settled(two);
  assert.deepEqual(r.fake.texts(), ['第一段说的第一句话。', '第二段说的第一句话。', '第一段第二句要攒够二十个字才会送出去的。']);
  for (const segment of [one, two]) {
    const sentences = r.of(segment, 'sentence');
    for (const event of r.of(segment, 'audio')) {
      assert.match(event.pcm.toString(), new RegExp(`^${sentences.find(item => item.sentence === event.sentence).text}#\\d$`));
    }
  }
  assert.deepEqual(r.of(one, 'audio').map(event => event.sentence), [0, 0, 1, 1]);
  assert.equal(r.fake.state.connections.length, 1);
});

test('一句 30 秒没回声音：这段出错「超时」，连线关掉；下一段重连照常念', async t => {
  const r = await rig(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const speaker = await r.open();
  r.fake.state.hold = true;
  const first = speaker.segment();
  first.write('这一句一直没有声音回来。');
  await until(() => r.fake.state.held.length === 1, '假 MiniMax 压着这句');
  t.mock.timers.tick(30000);
  await r.settled(first);
  assert.deepEqual(r.of(first, 'error').map(event => event.code), ['tts_timeout']);
  await until(() => r.fake.state.sockets.size === 0, '超时的连线关了');
  r.fake.state.hold = false;
  r.fake.state.held.length = 0;
  const second = await r.say(speaker, '换一条连线再念。');
  assert.deepEqual(kinds(r.of(second)), ['sending', 'audio', 'audio', 'sentence', 'done']);
});

test('没设声音：开念字器时挑账号里自己的声音，task_start 带它', async t => {
  const r = await rig(t, { voice: null });
  r.fake.state.voices = { system_voice: [{ voice_id: 'sys-1' }], voice_cloning: [{ voice_id: 'clone-1' }], voice_generation: [] };
  await r.open();
  await until(() => r.fake.state.received.length === 1, '收到 task_start');
  assert.equal(r.fake.state.received[0].voice_setting.voice_id, 'clone-1');
});

test('每段第一块声音回来记一行日志：段号、声音 id、毫秒数，没有字和 key', async t => {
  const r = await rig(t, { voice: 'voice-log' });
  const speaker = await r.open();
  await r.say(speaker, '日志里不该出现这句话的字。');
  const lines = r.logs.filter(line => line.kind === 'tts-first-audio');
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /^segment 1 voice voice-log first audio \d+ms$/);
  const all = JSON.stringify(r.logs);
  assert.equal(all.includes(KEY), false);
  assert.equal(all.includes('日志'), false);
});

test('关了念字器再开段：当场出错「已经关了」，连线关掉', async t => {
  const r = await rig(t);
  const speaker = await r.open();
  await until(() => r.fake.state.received.length === 1, '连上了');
  speaker.close();
  const segment = speaker.segment();
  await until(() => r.of(segment, 'error').length === 1, '出错');
  assert.equal(r.of(segment, 'error')[0].code, 'tts_closed');
  await until(() => r.fake.state.sockets.size === 0, '连线关了');
});

test('念字用选的型号：选了 Speech-2.8 HD，task_start 就带它；开着的念字器改选也不换，下一个开的用新选的', async t => {
  const r = await rig(t, { region: 'cn' });
  const provider = r.service.settings.provider('minimax');
  await r.service.settings.update(provider, { models: { tts: 'speech-2.8-hd' } });
  const first = await r.open();
  await until(() => r.fake.state.received.length === 1, '第一个念字器发 task_start');
  await r.service.settings.update(provider, { models: { tts: 'speech-02-turbo' } });
  await r.say(first, '改选以后，开着的这个照旧念。');
  await r.open();
  const starts = () => r.fake.state.received.filter(message => message.event === 'task_start').map(message => message.model);
  await until(() => starts().length === 2, '第二个念字器发 task_start');
  assert.deepEqual(starts(), ['speech-2.8-hd', 'speech-02-turbo']);
});
