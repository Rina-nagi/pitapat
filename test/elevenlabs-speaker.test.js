'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const VoiceService = require('../src/lib/voice-service');
const ElevenLabs = require('../src/lib/elevenlabs');
const { SPEECH, ON_SCREEN } = require('../src/lib/speech-text');
const { fakeElevenLabs, until } = require('./fake-elevenlabs');

const KEY = 'fake-elevenlabs-secret-1521';

async function rig(t, { key = KEY, voice = null } = {}) {
  const fake = await fakeElevenLabs();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speaker-'));
  const speakers = [];
  t.after(async () => {
    for (const speaker of speakers) {
      const socket = await speaker.connection?.catch(() => null);
      speaker.close();
      if (socket && socket.readyState !== socket.CLOSED) await once(socket, 'close');
    }
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const rosterStore = { workspaces: [{ id: 'x', ...(voice ? { voices: { elevenlabs: voice } } : {}) }] };
  const logs = [];
  const service = new VoiceService({ tokenFile: path.join(dir, 'token.json'), rosterStore, manager: { get() {} },
    logbook: { append: line => logs.push(line) }, providers: [new ElevenLabs({ origin: fake.origin })] });
  if (key) await service.settings.storeKey(service.settings.provider('elevenlabs'), null, key);
  const events = [];
  const open = async () => {
    const speaker = await service.openSpeaker({ workspace: 'x', onEvent: event => events.push(event) });
    speakers.push(speaker);
    return speaker;
  };
  const of = (segment, type) => events.filter(event => event.segment === segment.id && (!type || event.type === type));
  const settled = segment => until(() => of(segment).some(event => event.type === 'done' || event.type === 'error'), `第 ${segment.id} 段收尾`);
  return { fake, service, events, logs, open, of, settled };
}

// 送一段原文（可以切成几截），这段完了以后等它收尾，回念出去的字和每句范围。
async function say(r, chunks, { speaker } = {}) {
  speaker ||= await r.open();
  const segment = speaker.segment();
  for (const chunk of chunks) segment.write(chunk);
  segment.end();
  await r.settled(segment);
  const sentences = r.of(segment, 'sentence');
  return {
    segment, sentences, raw: chunks.join(''),
    spoken: sentences.filter(event => event.text).map(event => event.text),
    sent: r.fake.state.received.filter(message => message.context_id?.startsWith(`s${segment.id}-`)
      && typeof message.text === 'string').map(message => message.text.trim()),
  };
}

function assertCovers(sentences, raw) {
  let at = 0;
  for (const sentence of sentences) {
    assert.equal(sentence.start, at, `句子范围接不上：${JSON.stringify(sentence)}`);
    at = sentence.end;
  }
  assert.equal(at, raw.length);
}

test('工作区设了声音：连线路径是这个声音，key 只在 xi-api-key 头里，没选型号用默认的 Flash v2.5，格式写死', async t => {
  const r = await rig(t, { voice: 'voice-x' });
  await r.open();
  await until(() => r.fake.state.connections.length === 1, '连上假 ElevenLabs');
  const [connection] = r.fake.state.connections;
  const url = new URL(connection.url, 'http://h');
  assert.equal(url.pathname, '/v1/text-to-speech/voice-x/multi-stream-input');
  assert.equal(url.searchParams.get('model_id'), 'eleven_flash_v2_5');
  assert.equal(url.searchParams.get('output_format'), 'pcm_24000');
  assert.equal(connection.key, KEY);
  assert.equal(connection.url.includes(KEY), false);
  assert.deepEqual(r.fake.state.rest, []);
});

test('没设声音：有自己的用自己的，只有自带的用自带的，一个都没有回出错；每次现挑都去列', async t => {
  const r = await rig(t);
  await r.open();
  r.fake.state.voices = [{ voice_id: 'built-in', category: 'premade' }];
  await r.open();
  await until(() => r.fake.state.connections.length === 2, '两个念字器都连上');
  assert.deepEqual(r.fake.state.connections.map(c => new URL(c.url, 'http://h').pathname.split('/')[3]), ['own', 'built-in']);
  assert.deepEqual(r.fake.state.rest, [1, 2].map(() => ({ path: '/v2/voices?page_size=100', key: KEY })));
  r.fake.state.voices = [];
  await assert.rejects(r.open(), { code: 'tts_no_voices', message: 'ElevenLabs 账号里一个声音都没有，念不了' });
  assert.equal(r.fake.state.connections.length, 2);
});

test('没填 key：开念字器当场出错，假 ElevenLabs 一个连接、一个请求都没收到', async t => {
  const r = await rig(t, { key: '' });
  await assert.rejects(r.open(), { code: 'tts_no_key', message: '还没填 ElevenLabs key，念不了' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(r.fake.state.connections, []);
  assert.deepEqual(r.fake.state.rest, []);
});

test('第一句早送：这段还没完，假 ElevenLabs 已经收到第一句和 flush', async t => {
  const r = await rig(t, { voice: 'v' });
  const speaker = await r.open();
  const segment = speaker.segment();
  segment.write('你好，我看了一下。这个函数在第三行出错了');
  await until(() => r.fake.state.received.some(message => message.close_context), '收到 close_context');
  const sent = r.fake.state.received.filter(message => message.context_id === 's1-0');
  assert.deepEqual(sent, [
    { context_id: 's1-0', text: '你好，我看了一下。 ' },
    { context_id: 's1-0', flush: true },
    { context_id: 's1-0', close_context: true },
  ]);
  assert.equal(r.fake.state.received.some(message => message.text?.includes('函数')), false);
});

test('长段：第二句起每句够长、断在句末标点；小数、版本号、缩写、文件名里的点不切', async t => {
  const r = await rig(t, { voice: 'v' });
  const raw = '第一句话说得比较长一些。接着是版本号 0.3.1 和小数 3.14，还有 voice.js 这个文件，e.g. 这样的缩写也不切。'
    + '这是第三句，它也要够长才送出去吧。最后再补上一句比较长的话来收尾，看它会不会照样切开。';
  const { spoken, sentences, sent } = await say(r, [raw.slice(0, 30), raw.slice(30, 61), raw.slice(61)]);
  assert.deepEqual(spoken, [
    '第一句话说得比较长一些。',
    '接着是版本号 0.3.1 和小数 3.14，还有 voice.js 这个文件，e.g. 这样的缩写也不切。',
    '这是第三句，它也要够长才送出去吧。最后再补上一句比较长的话来收尾，看它会不会照样切开。',
  ]);
  assert.deepEqual(sent, spoken);
  for (const text of spoken.slice(1)) assert.ok(text.match(/[\p{L}\p{N}]/gu).length >= SPEECH.restMin, text);
  for (const text of spoken) assert.match(text, /[。！？]$/);
  assertCovers(sentences, raw);
});

test('代码块：围栏从中间切开、代码一行行来，念「看这里」「发在屏幕上了」「改好了」，代码一个字没送', async t => {
  const r = await rig(t, { voice: 'v' });
  const chunks = ['看这里：\n``', '`js\nconst ', 'secretName = 1;\n', 'call(secretName);\n``', '`\n改好了。'];
  const { spoken, sent, sentences, raw } = await say(r, chunks);
  assert.deepEqual(spoken, ['看这里：', ON_SCREEN, '改好了。']);
  assert.deepEqual(sent, spoken);
  assert.equal(JSON.stringify(r.fake.state.received).includes('secretName'), false);
  const block = sentences.find(sentence => sentence.text === ON_SCREEN);
  assert.equal(raw.slice(block.start, block.end), '```js\nconst secretName = 1;\ncall(secretName);\n```');
  assertCovers(sentences, raw);
});

test('代码块到这段完了还没闭合：整块当代码', async t => {
  const r = await rig(t, { voice: 'v' });
  const { spoken, sentences, raw } = await say(r, ['先看：\n```\nsecretName()\n', 'more()']);
  assert.deepEqual(spoken, ['先看：', ON_SCREEN]);
  assert.equal(JSON.stringify(r.fake.state.received).includes('secretName'), false);
  assertCovers(sentences, raw);
});

test('表格一行行来、一行从中间切开：整块念一句「发在屏幕上了」', async t => {
  const r = await rig(t, { voice: 'v' });
  const chunks = ['先看结果：\n| 名 ', '| 值 |\n|---|', '---|\n| 甲 | 乙 |\n', '| 丙 | 丁 |\n\n就这些了。'];
  const { spoken, sentences, raw } = await say(r, chunks);
  assert.deepEqual(spoken, ['先看结果：', ON_SCREEN, '就这些了。']);
  const block = sentences.find(sentence => sentence.text === ON_SCREEN);
  assert.equal(raw.slice(block.start, block.end), '| 名 | 值 |\n|---|---|\n| 甲 | 乙 |\n| 丙 | 丁 |');
  assertCovers(sentences, raw);
});

test('单独一行的网址念「发在屏幕上了」；句中网址念「这个链接」；[字](网址) 只念字', async t => {
  const r = await rig(t, { voice: 'v' });
  const raw = '文档在这里：\nhttps://example.com/a?b=1\n另外 https://x.com/y 这个也看看，还有 [官方文档](https://d.com) 吧。';
  const { spoken, sentences } = await say(r, [raw.slice(0, 20), raw.slice(20)]);
  assert.deepEqual(spoken, ['文档在这里：', ON_SCREEN, '另外 这个链接 这个也看看，还有 官方文档 吧。']);
  assert.equal(JSON.stringify(r.fake.state.received).includes('example.com'), false);
  assertCovers(sentences, raw);
});

test('行内代码：短的去掉反引号照念，长的念「这段代码」', async t => {
  const r = await rig(t, { voice: 'v' });
  const { spoken } = await say(r, ['改了 `foo` 和 `this.is.a.very.long.function.name()` 两处，好了。']);
  assert.deepEqual(spoken, ['改了 foo 和 这段代码 两处，', '好了。']);
});

test('标题、加粗、列表、引用的符号去掉只念字；表情不念；只有表情的段一句都不送', async t => {
  const r = await rig(t, { voice: 'v' });
  const speaker = await r.open();
  const marked = await say(r, ['## 修好了 🎉\n- **第一**：改了 *a*\n- 第二\n> 引用的话\n'], { speaker });
  assert.deepEqual(marked.spoken, ['修好了，第一：改了 a', '第二，引用的话']);
  const emoji = await say(r, ['😀🎉\n'], { speaker });
  assert.deepEqual(emoji.spoken, []);
  assert.deepEqual(emoji.sent, []);
  assert.deepEqual(r.of(emoji.segment).map(event => event.type), ['sentence', 'done']);
  assertCovers(emoji.sentences, emoji.raw);
});

test('代码块紧跟一个表格：只说一次「发在屏幕上了」', async t => {
  const r = await rig(t, { voice: 'v' });
  const { spoken, sentences, raw } = await say(r, ['好。\n```\nx\n```\n| a | b |\n|---|---|\n| 1 | 2 |\n\n完了。']);
  assert.deepEqual(spoken, ['好。', ON_SCREEN, '完了。']);
  assertCovers(sentences, raw);
});

test('行首没竖线的表格：竖线前没念的半句算进表格块；有竖线不是表、压着竖线时这段完了都照念', async t => {
  const r = await rig(t, { voice: 'v' });
  const speaker = await r.open();
  const table = await say(r, ['你好，我看了一下。这个函数在第三行出错了', ' | 值\n--- | ---\n甲 | 乙'], { speaker });
  assert.deepEqual(table.spoken, ['你好，我看了一下。', ON_SCREEN]);
  assert.deepEqual(table.sent, table.spoken);
  assertCovers(table.sentences, table.raw);
  const prose = await say(r, ['用 a | b 两种写法都行，', '随你挑。\n下一行正文。'], { speaker });
  assert.deepEqual(prose.spoken, ['用 a b 两种写法都行，', '随你挑。下一行正文。']);
  const ended = await say(r, ['好的。\n两种写法都行：a | b'], { speaker });
  assert.deepEqual(ended.spoken, ['好的。两种写法都行：a b']);
});

test('表头后分隔行只来了半截就「这段完了」或「到这儿先念」：照 GFM 是分隔行，当表格念', async t => {
  const r = await rig(t, { voice: 'v' });
  const speaker = await r.open();
  const raw = '先看这个：\n| 名 | 值 |\n|---|-';
  const ended = await say(r, [raw], { speaker });
  assert.deepEqual(ended.spoken, ['先看这个：', ON_SCREEN]);
  assertCovers(ended.sentences, raw);
  const segment = speaker.segment();
  segment.write(raw);
  segment.flush();
  await until(() => r.of(segment, 'sentence').length === 2, '两句都念完');
  assert.deepEqual(r.of(segment, 'sentence').map(event => event.text), ['先看这个：', ON_SCREEN]);
});

test('起止位置：每句范围连起来正好盖住原文、不重不漏；连着替掉的几块范围就是那几块', async t => {
  const r = await rig(t, { voice: 'v' });
  const raw = '先说结论：**改好了**。\n```js\nconst a = 1;\n```\n| 名 | 值 |\n|---|---|\n| 甲 | 乙 |\n\n'
    + 'https://example.com/x\n最后看一下 [文档](https://d.com) 就行 🎉';
  const { spoken, sentences } = await say(r, [raw.slice(0, 9), raw.slice(9, 23), raw.slice(23, 50), raw.slice(50)]);
  assert.deepEqual(spoken, ['先说结论：改好了。', ON_SCREEN, '最后看一下 文档 就行']);
  assertCovers(sentences, raw);
  const block = sentences.find(sentence => sentence.text === ON_SCREEN);
  assert.equal(raw.slice(block.start, block.end).trim(),
    '```js\nconst a = 1;\n```\n| 名 | 值 |\n|---|---|\n| 甲 | 乙 |\n\nhttps://example.com/x');
});

test('「到这儿先念」：攒着不够长的半句当场送出、带 flush', async t => {
  const r = await rig(t, { voice: 'v' });
  const speaker = await r.open();
  const segment = speaker.segment();
  segment.write('第一句先说出去吧。我先查一下文件');
  await until(() => r.of(segment, 'sentence').length === 1, '第一句念完');
  assert.equal(r.fake.state.received.some(message => message.text?.includes('查一下')), false);
  segment.flush();
  await until(() => r.of(segment, 'sentence').length === 2, '半句念完');
  assert.deepEqual(r.fake.state.received.filter(message => message.context_id === 's1-1'), [
    { context_id: 's1-1', text: '我先查一下文件 ' },
    { context_id: 's1-1', flush: true },
    { context_id: 's1-1', close_context: true },
  ]);
});

test('停：之后假 ElevenLabs 又回了这段的声音和 isFinal，一个都不吐；这段的 context 已经 close_context', async t => {
  const r = await rig(t, { voice: 'v' });
  const speaker = await r.open();
  r.fake.state.hold = true;
  const segment = speaker.segment();
  segment.write('这一句会被打断，后面这句是排在队里等着念的第二句话不该送出去。');
  await until(() => r.fake.state.held.length === 2, '假 ElevenLabs 压着这句');
  assert.equal(segment.queue.length, 1);
  segment.stop();
  segment.write('停了以后再送的字。');
  segment.end();
  const before = r.events.length;
  r.fake.release();
  await until(() => r.fake.state.open.size === 0, '假 ElevenLabs 回完 isFinal');
  await until(() => speaker.segments.size === 0, '停了的段收到 isFinal 后让出位置');
  assert.equal(r.events.length, before);
  assert.deepEqual(r.of(segment).map(event => event.type), ['sending']);
  assert.ok(r.fake.state.received.some(message => message.context_id === 's1-0' && message.close_context));
  assert.equal(r.fake.state.received.some(message => /后面这句|停了以后/.test(message.text || '')), false);
});

test('一段送了一句后拨过 3 分钟再送字：假 ElevenLabs 闲置关了连线，后来的字照样念出来', async t => {
  const r = await rig(t, { voice: 'v' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const speaker = await r.open();
  const segment = speaker.segment();
  segment.write('我先去查一下这个文件。');
  await until(() => r.of(segment, 'sentence').length === 1, '第一句念完');
  t.mock.timers.tick(3 * 60 * 1000);
  await until(() => r.fake.state.sockets.size === 0 && !speaker.connection, '闲置的连线关了');
  segment.write('查完了，第三行少了一个分号。');
  segment.end();
  await r.settled(segment);
  assert.deepEqual(r.of(segment, 'sentence').map(event => event.text), ['我先去查一下这个文件。', '查完了，第三行少了一个分号。']);
  assert.deepEqual(r.of(segment, 'error'), []);
  assert.equal(r.fake.state.connections.length, 2);
});

test('同时开着 5 段 × 开第 6 段：第 6 段出错、前 5 段照常念完', async t => {
  const r = await rig(t, { voice: 'v' });
  const speaker = await r.open();
  r.fake.state.hold = true;
  const five = Array.from({ length: 5 }, (_, i) => {
    const segment = speaker.segment();
    segment.write(`第 ${i + 1} 段的第一句话。`);
    return segment;
  });
  await until(() => r.fake.state.open.size === 5, '5 个 context 都开着');
  const sixth = speaker.segment();
  sixth.write('第六段的第一句话。');
  await until(() => r.of(sixth, 'error').length === 1, '第 6 段出错');
  assert.equal(r.of(sixth, 'error')[0].code, 'tts_busy');
  for (const segment of five) segment.end();
  r.fake.release();
  for (const segment of five) await r.settled(segment);
  for (const segment of five) {
    assert.deepEqual(r.of(segment).map(event => event.type), ['sending', 'audio', 'audio', 'sentence', 'done']);
  }
  assert.equal(r.fake.state.maxOpen, 5);
  assert.equal(r.fake.state.received.some(message => message.text?.includes('第六段')), false);
});

for (const [how, end] of [
  ['停', (r, segment) => segment.stop()],
  ['带这段 contextId 的不认得消息', (r, segment) => r.fake.send({ error: 'weird', contextId: `s${segment.id}-0` })],
]) {
  test(`5 段在念、第 1 段${how}：它那句的 isFinal 回来之前位置还占着，第 6 段念不了；回来以后再开就成`, async t => {
    const r = await rig(t, { voice: 'v' });
    const speaker = await r.open();
    r.fake.state.hold = true;
    const five = Array.from({ length: 5 }, (_, i) => {
      const segment = speaker.segment();
      segment.write(`第 ${i + 1} 段的第一句话。`);
      return segment;
    });
    await until(() => r.fake.state.open.size === 5, '5 个 context 都开着');
    end(r, five[0]);
    await until(() => five[0].state !== 'open', `第 1 段${how}`);
    const before = r.of(five[0]).length;
    const sixth = speaker.segment();
    sixth.write('第六段的第一句话。');
    await until(() => r.of(sixth, 'error').length === 1, '第 6 段出错');
    assert.equal(r.of(sixth, 'error')[0].code, 'tts_busy');
    assert.equal(speaker.segments.size, 5);
    r.fake.release('s1-0');
    await until(() => speaker.segments.size === 4, '第 1 段收到 isFinal 后让出位置');
    assert.equal(r.of(five[0]).length, before);
    const seventh = speaker.segment();
    seventh.write('第七段的第一句话。');
    seventh.end();
    for (const segment of five.slice(1)) segment.end();
    r.fake.release();
    await r.settled(seventh);
    assert.deepEqual(r.of(seventh).map(event => event.type), ['sending', 'audio', 'audio', 'sentence', 'done']);
    for (const segment of five.slice(1)) await r.settled(segment);
    assert.equal(r.fake.state.maxOpen, 5);
  });
}

test('一段念完再开下一段、连开 7 段：都成，假 ElevenLabs 那头同时开着的 context 从没超过 5 个', async t => {
  const r = await rig(t, { voice: 'v' });
  const speaker = await r.open();
  for (let i = 1; i <= 7; i++) {
    const { spoken, segment } = await say(r, [`第 ${i} 段的第一句话。第 ${i} 段第二句话要攒够二十个字才会被送出去。`], { speaker });
    assert.equal(spoken.length, 2);
    assert.deepEqual(r.of(segment, 'error'), []);
  }
  assert.ok(r.fake.state.maxOpen <= 5);
});

test('握手被拒 401：这一段出错「key 不对」，里面搜不到 key', async t => {
  const r = await rig(t, { voice: 'v' });
  r.fake.state.reject = 401;
  const { segment } = await say(r, ['你好，我看了一下。']);
  const [error] = r.of(segment, 'error');
  assert.deepEqual({ code: error.code, message: error.message }, { code: 'tts_unauthorized', message: 'ElevenLabs key 不对，念不了' });
  assert.equal(JSON.stringify(r.events).includes(KEY), false);
});

test('连上后假 ElevenLabs 关连线：这一段出错，下一段重连成功', async t => {
  const r = await rig(t, { voice: 'v' });
  const speaker = await r.open();
  r.fake.state.hold = true;
  const first = speaker.segment();
  first.write('这一句念到一半连线就断了。');
  await until(() => r.fake.state.held.length === 2, '假 ElevenLabs 压着这句');
  r.fake.drop(1011, '');
  await r.settled(first);
  assert.deepEqual(r.of(first, 'error').map(({ code, message }) => ({ code, message })),
    [{ code: 'tts_broken', message: 'ElevenLabs 念字断了：连线被关了（1011）' }]);
  r.fake.state.hold = false;
  r.fake.state.held.length = 0;
  const second = await say(r, ['重连以后这一句照样念。'], { speaker });
  assert.deepEqual(second.spoken, ['重连以后这一句照样念。']);
  assert.equal(r.fake.state.connections.length, 2);
});

test('连上后收到不认得的消息：有句在念的段出错带它的原因，里面搜不到 key', async t => {
  const r = await rig(t, { voice: 'v' });
  const speaker = await r.open();
  r.fake.state.hold = true;
  const segment = speaker.segment();
  segment.write('这一句等着出错。');
  await until(() => r.fake.state.held.length === 2, '假 ElevenLabs 压着这句');
  r.fake.send({ message: `upstream broke near ${KEY}` });
  await r.settled(segment);
  const [error] = r.of(segment, 'error');
  assert.equal(error.code, 'tts_broken');
  assert.equal(error.message, 'ElevenLabs 念字断了：upstream broke near ***');
  assert.equal(JSON.stringify(r.events).includes(KEY), false);
  r.fake.send({ error: 'quota_exceeded', contextId: 'nobody' });
  const quota = speaker.segment();
  quota.write('额度用完这一句念不了。');
  await until(() => r.fake.state.held.length === 4, '假 ElevenLabs 压着第二段');
  r.fake.send({ error: 'quota_exceeded' });
  await r.settled(quota);
  assert.equal(r.of(quota, 'error')[0].message, 'ElevenLabs 额度用完了，念不了');
});

test('不认得的消息很长、key 正跨在截断处：出错里搜不到 key 的任何一截', async t => {
  const r = await rig(t, { voice: 'v' });
  const speaker = await r.open();
  r.fake.state.hold = true;
  const segment = speaker.segment();
  segment.write('这一句等着出错。');
  await until(() => r.fake.state.held.length === 2, '假 ElevenLabs 压着这句');
  r.fake.send({ message: 'y'.repeat(200 - (KEY.length - 1)) + KEY });
  await until(() => r.of(segment, 'error').length === 1, '这段出错');
  const said = JSON.stringify(r.events);
  for (let at = 0; at + 8 <= KEY.length; at++) assert.equal(said.includes(KEY.slice(at, at + 8)), false, KEY.slice(at, at + 8));
});

test('两段交错念：声音块各自标对了段和句', async t => {
  const r = await rig(t, { voice: 'v' });
  const speaker = await r.open();
  r.fake.state.hold = true;
  const one = speaker.segment();
  const two = speaker.segment();
  one.write('第一段说的第一句话。');
  two.write('第二段说的第一句话。');
  one.write('第一段第二句要攒够二十个字才会送出去的。');
  await until(() => r.fake.state.held.length === 4, '两段的第一句都压着');
  one.end();
  two.end();
  r.fake.release();
  await r.settled(one);
  await r.settled(two);
  for (const segment of [one, two]) {
    const audio = r.of(segment, 'audio');
    assert.ok(audio.length > 0);
    for (const event of audio) assert.match(event.pcm.toString(), new RegExp(`^s${segment.id}-${event.sentence}#\\d$`));
  }
  assert.deepEqual(r.of(one, 'audio').map(event => event.sentence), [0, 0, 1, 1]);
});

test('每段第一块声音回来记一行日志：段号、声音 id、毫秒数，没有字和 key', async t => {
  const r = await rig(t, { voice: 'voice-log' });
  const { spoken } = await say(r, ['日志里不该出现这句话的字。']);
  const lines = r.logs.filter(line => line.kind === 'tts-first-audio');
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /^segment 1 voice voice-log first audio \d+ms$/);
  assert.equal(lines[0].level, 'info');
  const all = JSON.stringify(r.logs);
  assert.equal(all.includes(KEY), false);
  assert.equal(all.includes(spoken[0]), false);
  assert.equal(all.includes('日志'), false);
});

test('念字用选的型号：选了 Multilingual v2 连线地址就带它；开着的念字器改选也不换，下一个开的用新选的', async t => {
  const r = await rig(t, { voice: 'voice-x' });
  const provider = r.service.settings.provider('elevenlabs');
  await r.service.settings.update(provider, { models: { tts: 'eleven_multilingual_v2' } });
  const first = await r.open();
  await until(() => r.fake.state.connections.length === 1, '第一个念字器连上');
  await r.service.settings.update(provider, { models: { tts: 'eleven_flash_v2_5' } });
  await say(r, ['改选以后，开着的这个照旧念。'], { speaker: first });
  await r.open();
  await until(() => r.fake.state.connections.length === 2, '第二个念字器连上');
  assert.deepEqual(r.fake.state.connections.map(connection => new URL(connection.url, 'http://h').searchParams.get('model_id')),
    ['eleven_multilingual_v2', 'eleven_flash_v2_5']);
});
