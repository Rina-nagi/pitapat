const test = require('node:test');
const assert = require('node:assert/strict');
const VoiceEngine = require('../src/lib/voice-engine');
const { pcm, settle } = require('./voice-fixture.cjs');

async function engine(mode = 'local') {
  const events = [], decoded = [];
  const native = {
    createVad() {
      let detected = false;
      return { acceptWaveform(samples) { detected = samples[0] !== 0; }, isDetected: () => detected,
        isEmpty: () => true, pop() {}, reset() { detected = false; } };
    },
    async createRecognizer() { return {
      createStream: () => ({ acceptWaveform({ samples }) { decoded.push(samples); } }),
      decodeAsync: async () => ({ text: '开饭时间早上9点至下午5点。' }),
    }; },
  };
  const subject = new VoiceEngine({ native, emit: event => events.push(event) });
  await subject.open('one', { mode });
  return { subject, events, decoded };
}
const sentences = events => events.filter(event => event.type === 'sentence' || event.type === 'segment');

test('本地：短句停 0.7 秒不吐、0.8 秒吐，前约一秒预录仍在', async () => {
  const { subject, events, decoded } = await engine();
  subject.write('one', pcm(1024, 0));
  subject.write('one', pcm(512));
  subject.write('one', pcm(704, 0));
  await settle();
  assert.equal(sentences(events).length, 0);
  subject.write('one', pcm(128, 0));
  await settle();
  assert.equal(sentences(events).length, 1);
  assert.match(sentences(events)[0].text, /开饭时间/);
  assert.equal(decoded[0].slice(0, 16000).every(sample => sample === 0), true);
  assert.equal(decoded[0][16000], 1000 / 32768);
  assert.equal(events.filter(event => event.type === 'speech_start').length, 1);
});

test('长句：三秒之后停一秒不吐、1.3秒吐', async () => {
  const { subject, events } = await engine();
  subject.write('one', pcm(3008));
  subject.write('one', pcm(992, 0));
  await settle();
  assert.equal(sentences(events).length, 0);
  subject.write('one', pcm(320, 0));
  await settle();
  assert.equal(sentences(events).length, 1);
});

test('一句满30秒当场吐，Scribe整段仍是16位小端PCM、不载本地识别器', async () => {
  const { subject, events, decoded } = await engine('vad');
  subject.write('one', pcm(30048, 1234));
  const [segment] = sentences(events);
  assert.ok(segment);
  assert.equal(segment.endMs, 30000);
  assert.equal(segment.pcm.readInt16LE(0), 1234);
  assert.ok(segment.pcm.length <= 31 * 16000 * 2);
  assert.equal(decoded.length, 0);
  assert.equal(subject.recognizerPromise, null);
});

test('29.984秒有声后静音：首个跨30秒的静音帧立即切句', async () => {
  const { subject, events } = await engine('vad');
  subject.write('one', pcm(29984));
  assert.equal(sentences(events).length, 0);
  subject.write('one', pcm(32, 0));
  assert.equal(sentences(events).length, 1);
  assert.equal(sentences(events)[0].endMs, 30000);
});

for (const mode of ['local', 'vad']) {
  test(`30秒在静音帧强切后：没有再开口不转纯静音，重开仍带预录（${mode}）`, async () => {
    const { subject, events, decoded } = await engine(mode);
    subject.write('one', pcm(29984));
    subject.write('one', pcm(32, 0));
    await settle();
    assert.equal(sentences(events).length, 1);
    const eventsAtLimit = events.length;
    subject.write('one', pcm(1280, 0));
    await settle();
    assert.equal(sentences(events).length, 1);
    assert.equal(events.length, eventsAtLimit);
    assert.equal(decoded.length, mode === 'local' ? 1 : 0);
    subject.write('one', pcm(512));
    subject.write('one', pcm(832, 0));
    await settle();
    assert.deepEqual(sentences(events).map(event => event.utterance), [1, 2]);
    assert.equal(events.filter(event => event.type === 'speech_start').length, 2);
    const preRoll = mode === 'local' ? decoded[1].subarray(0, 16000) : sentences(events)[1].pcm.subarray(0, 32000);
    assert.equal(preRoll.every(sample => sample === 0), true);
    if (mode === 'local') assert.equal(decoded[1][16000], 1000 / 32768);
    else assert.equal(sentences(events)[1].pcm.readInt16LE(32000), 1000);
  });
}

test('30秒切完静0.5秒再开口：第二句仍从切点接，PCM不重叠不丢静音', async () => {
  const { subject, events } = await engine('vad');
  const parts = [pcm(29984), pcm(32, 0), pcm(484, 0), pcm(512), pcm(832, 0)];
  for (const part of parts) subject.write('one', part);
  const segments = sentences(events);
  assert.equal(segments.length, 2);
  assert.deepEqual(segments.map(event => event.utterance), [1, 2]);
  assert.equal(segments[0].endMs, 30000);
  assert.equal(segments[1].startMs, 30000);
  assert.equal(segments[1].pcm.subarray(0, 16000).every(byte => byte === 0), true);
  assert.equal(segments[1].pcm.readInt16LE(16000), 1000);
  const joined = Buffer.concat(segments.map(event => event.pcm));
  assert.deepEqual(joined, Buffer.concat(parts).subarray(0, joined.length));
});

test('60秒恰好帧尾强切：没有下一帧人声不多送空续句', async () => {
  const { subject, events } = await engine('vad');
  subject.write('one', pcm(60000));
  assert.equal(sentences(events).length, 2);
  subject.write('one', pcm(1280, 0));
  assert.equal(sentences(events).length, 2);
});

test('30秒强切：两句PCM在切点首尾相接，不重叠、不漏掉跨帧余量', async () => {
  const { subject, events } = await engine('vad');
  const audio = pcm(60032);
  for (let i = 0; i < audio.length / 2; i++) audio.writeInt16LE(i % 30000 + 1, i * 2);
  subject.write('one', audio);
  const segments = sentences(events);
  assert.equal(segments.length, 2);
  assert.deepEqual(segments.map(event => [event.startMs, event.endMs]), [[0, 30000], [30000, 60000]]);
  assert.equal(segments[0].pcm.length, 30000 * 16 * 2);
  assert.equal(segments[1].pcm.length, 30000 * 16 * 2);
  assert.deepEqual(Buffer.concat(segments.map(event => event.pcm)), audio.subarray(0, 60000 * 16 * 2));
  subject.write('one', pcm(832, 0));
  const third = sentences(events)[2];
  assert.equal(third.startMs, 60000);
  assert.deepEqual(third.pcm.subarray(0, 32 * 16 * 2), audio.subarray(60000 * 16 * 2));
});

test('flush：没判完的那段当说完了吐一句、只吐一次；只有静音时什么都不吐', async () => {
  const { subject, events } = await engine();
  subject.write('one', pcm(512, 0));
  subject.flush('one');
  await settle();
  assert.equal(sentences(events).length, 0);
  subject.write('one', pcm(1024));
  subject.write('one', pcm(256, 0));
  subject.flush('one');
  await settle();
  const [said] = sentences(events);
  assert.match(said.text, /开饭时间/);
  assert.equal(said.endMs, 1536, '收在最后一个有声的地方，不算后面那截静音');
  subject.flush('one');
  subject.write('one', pcm(832, 0));
  await settle();
  assert.equal(sentences(events).length, 1);
});

test('关赢pending open：载入回来不留VAD路、不再收音，新一路仍可正常打开', async () => {
  const { subject, events } = await engine();
  const recognizer = subject.recognizerPromise;
  let finish;
  subject.recognizerPromise = new Promise(resolve => { finish = () => resolve(recognizer); });
  const opening = subject.open('pending', { mode: 'local' });
  subject.close('pending');
  finish(); await opening;
  assert.equal(subject.sessions.has('pending'), false);
  assert.equal(events.some(event => event.id === 'pending' && event.type === 'opened'), false);
  subject.write('pending', pcm(32));
  assert.equal(events.some(event => event.id === 'pending'), false);
  await subject.open('live', { mode: 'local' });
  subject.write('live', pcm(32));
  assert.equal(events.some(event => event.id === 'live' && event.type === 'speech_start'), true);
  subject.close('live'); subject.close('one');
});

for (const failed of [false, true]) {
  test(`关闭中的本地转字${failed ? '失败' : '成功'}仍有内部完成回执，不带晚到文字`, async () => {
    const { subject, events } = await engine();
    let finish;
    subject.recognizerPromise = Promise.resolve({
      createStream: () => ({ acceptWaveform() {} }),
      decodeAsync: () => new Promise((resolve, reject) => {
        finish = () => failed ? reject(new Error('decode failed')) : resolve({ text: '不应晚到的文字' });
      }),
    });
    subject.write('one', pcm(512));
    subject.write('one', pcm(832, 0));
    await settle();
    assert.equal(typeof finish, 'function');
    subject.close('one');
    finish(); await settle();
    const completed = events.filter(event => event.utterance === 1 && ['sentence', 'error'].includes(event.type));
    assert.equal(completed.length, 1);
    if (failed) assert.equal(completed[0].code, 'transcribe_failed');
    else assert.equal(completed[0].text, '');
  });
}

test('两路同时说话：文字只回自己的路，空字也完成内部转字计时', async () => {
  const { subject, events } = await engine();
  let number = 0;
  subject.recognizerPromise = Promise.resolve({
    createStream: () => ({ acceptWaveform() {} }), decodeAsync: async () => ({ text: ++number === 1 ? '一路' : '' }),
  });
  await subject.open('two', { mode: 'local' });
  for (const id of ['one', 'two']) { subject.write(id, pcm(512)); subject.write(id, pcm(832, 0)); }
  await settle();
  assert.deepEqual(events.filter(event => event.type === 'sentence').map(event => [event.id, event.text]), [['one', '一路'], ['two', '']]);
});
