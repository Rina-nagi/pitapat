const test = require('node:test');
const assert = require('node:assert/strict');
const VoiceListener = require('../src/lib/voice-listener');
const VoiceEngine = require('../src/lib/voice-engine');
const { Worker, Models, FakeProvider, settings, settle, pcm } = require('./voice-fixture.cjs');

function setup(t, providers = [new FakeProvider()]) {
  const worker = new Worker(), models = new Models(), store = settings(t, providers);
  const listener = new VoiceListener({ worker, models, settings: store, modelDir: '/fake-models' });
  return { worker, models, store, provider: providers[0], providers, listener };
}

async function online(store, provider, key, region) {
  await store.storeKey(provider, provider.regions ? region : null, key);
  await store.choose({ stt: provider.id });
}

test('下载中先报状态并丢声音、进度能更新、下好后能听', async t => {
  const { listener, models, worker } = setup(t), events = [];
  models.available = false;
  let done;
  models.waiting = new Promise(resolve => { done = resolve; });
  const session = listener.open({ onEvent: event => events.push(event) });
  session.write(pcm(32));
  assert.equal(worker.audio.length, 0);
  assert.equal(events[0].state, 'downloading');
  models.emit('progress', { state: 'downloading', downloaded: 50, total: 100, bytesPerSecond: 20 });
  assert.equal(events.at(-1).bytesPerSecond, 20);
  models.available = true; done(); await settle();
  assert.equal(events.at(-1).state, 'ready');
  session.write(pcm(32));
  assert.equal(worker.audio.length, 1);
  session.close();
});

test('子进程崩了两路收到错并关闭、再开能用；下载不会随崩溃取消', async t => {
  const { listener, worker, models } = setup(t), events = [[], []];
  listener.open({ onEvent: event => events[0].push(event) });
  listener.open({ onEvent: event => events[1].push(event) });
  await settle();
  worker.emit('worker-error');
  assert.equal(listener.sessions.size, 0);
  for (const list of events) assert.equal(list.at(-1).code, 'worker_crashed');
  const next = listener.open({ onEvent() {} }); await settle();
  assert.equal(worker.opens.length, 3); next.close();
  models.available = false;
  let done; models.waiting = new Promise(resolve => { done = resolve; });
  listener.open({ onEvent() {} });
  worker.emit('worker-error');
  models.available = true; done(); await settle();
  const after = listener.open({ onEvent() {} }); await settle();
  assert.equal(worker.opens.length, 4); after.close();
});

test('一句转字20秒无回：杀进程、各路出错；空字按时回来不误杀', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { listener, worker } = setup(t), events = [];
  const session = listener.open({ onEvent: event => events.push(event) }); await settle();
  worker.emit('transcribing', { id: session.id, utterance: 1 });
  worker.emit('sentence', { id: session.id, utterance: 1, text: '' });
  t.mock.timers.tick(20000);
  assert.equal(worker.stops, 0);
  assert.equal(events.filter(event => event.type === 'sentence').length, 0);
  worker.emit('transcribing', { id: session.id, utterance: 2 });
  t.mock.timers.tick(20000);
  assert.equal(worker.stops, 1);
  assert.equal(events.at(-1).code, 'transcribe_timeout');
  assert.equal(listener.sessions.size, 0);
});

test('A转字卡住后关A、B仍开：20秒仍收worker并给B错误', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { listener, worker } = setup(t), lists = [[], []];
  const one = listener.open({ onEvent: event => lists[0].push(event) });
  const two = listener.open({ onEvent: event => lists[1].push(event) });
  await settle();
  worker.emit('transcribing', { id: one.id, utterance: 1 });
  one.close();
  const closedEvents = lists[0].length;
  t.mock.timers.tick(19999);
  assert.equal(worker.stops, 0);
  t.mock.timers.tick(1);
  assert.equal(worker.stops, 1);
  assert.equal(lists[1].at(-1).code, 'transcribe_timeout');
  assert.equal(lists[0].length, closedEvents);
  assert.equal(listener.sessions.size, 0);
  two.close();
});

for (const failed of [false, true]) {
  test(`A转字中关闭、${failed ? '失败' : '正常'}回执后不误杀B、不补发A文字`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { listener, worker } = setup(t), lists = [[], []];
    const one = listener.open({ onEvent: event => lists[0].push(event) });
    const two = listener.open({ onEvent: event => lists[1].push(event) });
    await settle();
    worker.emit('transcribing', { id: one.id, utterance: 1 });
    one.close();
    const closedEvents = lists[0].length;
    t.mock.timers.tick(10000);
    if (failed) worker.emit('session-error', { id: one.id, utterance: 1, code: 'transcribe_failed' });
    else worker.emit('sentence', { id: one.id, utterance: 1, text: '' });
    t.mock.timers.tick(10000);
    assert.equal(worker.stops, 0);
    assert.equal(lists[0].length, closedEvents);
    assert.equal(lists[1].some(event => event.type === 'error'), false);
    assert.equal(listener.sessions.has(two.id), true);
    two.close();
  });
}

test('最后一路关后五分钟停；4分59秒再开仍用同一进程', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { listener, worker } = setup(t);
  const first = listener.open({ onEvent() {} }); await settle(); first.close();
  t.mock.timers.tick(299000);
  assert.equal(worker.stops, 0);
  const second = listener.open({ onEvent() {} }); await settle();
  t.mock.timers.tick(1000);
  assert.equal(worker.stops, 0);
  second.close(); t.mock.timers.tick(300000);
  assert.equal(worker.stops, 1);
});

test('本地一句转字失败只报这句错，原路继续收音、下一句转成功', async t => {
  const { listener, worker } = setup(t), events = [];
  let attempts = 0;
  const engine = new VoiceEngine({ native: {
    createVad() {
      let detected = false;
      return { acceptWaveform(samples) { detected = samples[0] !== 0; }, isDetected: () => detected,
        isEmpty: () => true, pop() {}, reset() { detected = false; } };
    },
    async createRecognizer() { return {
      createStream: () => ({ acceptWaveform() {} }),
      async decodeAsync() { if (++attempts === 1) throw new Error('decode failed'); return { text: '下一句成功' }; },
    }; },
  }, emit: event => worker.emit(event.type === 'error' ? 'session-error' : event.type, event) });
  worker.open = async (id, config) => engine.open(id, config);
  worker.write = async (id, bytes) => engine.write(id, bytes);
  worker.close = async id => engine.close(id);
  const session = listener.open({ onEvent: event => events.push(event) });
  t.after(() => session.close());
  await settle();
  session.write(pcm(512)); session.write(pcm(832, 0)); await settle();
  assert.equal(events.at(-1).code, 'transcribe_failed');
  assert.equal(listener.sessions.has(session.id), true);
  session.write(pcm(512)); session.write(pcm(832, 0)); await settle();
  assert.equal(attempts, 2);
  assert.equal(events.at(-1).text, '下一句成功');
  assert.equal(worker.stops, 0);
});

test('在线转字每路串行、401不关路、下一句照转，事件整棵洗key；子进程只判停', async t => {
  const { listener, worker, store, provider } = setup(t), lists = [[], []];
  const key = 'private-fake-key';
  await online(store, provider, key, 'west');
  let count = 0;
  provider.transcribe = async ({ key: seen, region, pcm: bytes }) => {
    assert.equal(seen, key); assert.equal(region, 'west'); assert.equal(bytes.readInt16LE(), 1000);
    if (++count === 1) throw Object.assign(new Error(`upstream ${key}`), { code: 'stt_unauthorized' });
    return `下一句${key}`;
  };
  const one = listener.open({ onEvent: event => lists[0].push(event) });
  const two = listener.open({ onEvent: event => lists[1].push(event) });
  await settle();
  for (let i = 0; i < 2; i++) worker.emit('segment', { id: one.id, pcm: pcm(32), startMs: i * 100, endMs: i * 100 + 32 });
  worker.emit('segment', { id: two.id, pcm: pcm(32), startMs: 0, endMs: 32 });
  await settle();
  assert.equal(listener.sessions.size, 2);
  assert.equal(lists[0].some(event => event.code === 'stt_unauthorized'), true);
  assert.equal(lists[0].filter(event => event.type === 'sentence').length, 1);
  assert.equal(lists[1].filter(event => event.type === 'sentence').length, 1);
  assert.equal(lists[1].find(event => event.type === 'sentence').engine, 'fake');
  assert.equal(JSON.stringify(lists).includes(key), false);
  assert.equal(JSON.stringify(worker.opens).includes(key), false);
  assert.equal(worker.opens.every(item => item.config.mode === 'vad'), true);
  one.close(); two.close();
});

test('在线转字每句现读：句子之间换了地区就用新地区那把，删了 key 下一句 no_key', async t => {
  const { listener, worker, store, provider } = setup(t), events = [];
  await online(store, provider, 'east-key', 'east');
  await store.storeKey(provider, 'west', 'west-key');
  await store.update(provider, { region: 'east' });
  const session = listener.open({ onEvent: event => events.push(event) });
  await settle();
  const say = async () => { worker.emit('segment', { id: session.id, pcm: pcm(32), startMs: 0, endMs: 32 }); await settle(); };
  await say();
  await store.update(provider, { region: 'west' });
  await say();
  assert.deepEqual(provider.calls.filter(call => call.step === 'transcribe').map(call => [call.key, call.region]),
    [['east-key', 'east'], ['west-key', 'west']]);
  await store.removeKey(provider, 'west');
  await say();
  assert.equal(events.at(-1).code, 'no_key');
  assert.match(events.at(-1).message, /假服务商/);
  assert.equal(provider.calls.filter(call => call.step === 'transcribe').length, 2);
  assert.equal(listener.sessions.size, 1);
  session.close();
});

test('一句正在转时删了那家的 key：在途那句照旧回来，不卡；下一句 no_key', async t => {
  const { listener, worker, store, provider } = setup(t), events = [];
  await online(store, provider, 'live-key', 'east');
  let release;
  provider.transcribe = ({ key }) => new Promise(resolve => { release = () => resolve(`在途那句${key.length}`); });
  const session = listener.open({ onEvent: event => events.push(event) });
  await settle();
  worker.emit('segment', { id: session.id, pcm: pcm(32), startMs: 0, endMs: 32 });
  worker.emit('segment', { id: session.id, pcm: pcm(32), startMs: 100, endMs: 132 });
  await settle();
  await store.removeKey(provider, 'east');
  release();
  await settle(); await settle();
  assert.deepEqual(events.filter(event => event.type !== 'status').map(event => event.text || event.code), ['在途那句8', 'no_key']);
  session.close();
});

test('两家都有 key、一家回的错误原文里带着另一家的 key：吐出去的那句两把都洗掉', async t => {
  const first = new FakeProvider(), second = new FakeProvider({ id: 'other', name: '另一家', regions: null });
  const { listener, worker, store } = setup(t, [first, second]), events = [];
  await store.storeKey(second, null, 'second-secret-key');
  await online(store, first, 'first-secret-key', 'east');
  first.transcribe = async () => { throw Object.assign(new Error('上游说 first-secret-key 和 second-secret-key 都不对'), { code: 'stt_failed' }); };
  const session = listener.open({ onEvent: event => events.push(event) });
  await settle();
  worker.emit('segment', { id: session.id, pcm: pcm(32), startMs: 0, endMs: 32 });
  await settle();
  const said = JSON.stringify(events);
  assert.equal(events.at(-1).code, 'stt_failed');
  assert.equal(said.includes('first-secret-key'), false);
  assert.equal(said.includes('second-secret-key'), false);
  session.close();
});

test('在线转文字每句现读型号：没选用描述里的默认，句子之间改选，下一句就用新选的', async t => {
  const { listener, worker, store, provider } = setup(t);
  await online(store, provider, 'east-key', 'east');
  const session = listener.open({ onEvent: () => {} });
  await settle();
  const say = async () => { worker.emit('segment', { id: session.id, pcm: pcm(32), startMs: 0, endMs: 32 }); await settle(); };
  await say();
  await store.update(provider, { models: { stt: 'ear-2' } });
  await say();
  assert.deepEqual(provider.calls.filter(call => call.step === 'transcribe').map(call => call.model), ['ear-1', 'ear-2']);
  session.close();
});
