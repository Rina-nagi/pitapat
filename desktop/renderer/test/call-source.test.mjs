import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './dom-harness.mjs';

const { createCallSource } = load('call/callSource.js', '*');
const { createPlayback } = load('call/callPlayback.js', '*');
const { createDownsampler, CAPTURE_RATE } = load('call/callDownsample.js', '*');

const flush = async () => { for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve)); };
const MICROPHONE = '在「系统设置 → 隐私与安全性 → 麦克风」里打开 Pitapat，再重新拨打。';

class FakeSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  constructor(url, sockets) {
    Object.assign(this, { url: String(url), readyState: FakeSocket.CONNECTING, sent: [], closedWith: null });
    sockets.push(this);
  }
  send(data) { this.sent.push(data); }
  close(code) {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.closedWith = code;
    queueMicrotask(() => this.onclose?.({ code }));
  }
  open() { this.readyState = FakeSocket.OPEN; this.onopen?.(); }
  receive(data) { this.onmessage?.({ data }); }
  drop() { this.readyState = FakeSocket.CLOSED; this.onclose?.({ code: 1006 }); }
  texts() { return this.sent.filter(data => typeof data === 'string').map(data => JSON.parse(data)); }
  frames() { return this.sent.filter(data => typeof data !== 'string'); }
}

class FakeAudioContext {
  constructor() { Object.assign(this, { currentTime: 0, destination: {}, started: [], closed: false, state: 'suspended', resumes: 0 }); }
  resume() { this.resumes++; this.state = 'running'; return Promise.resolve(); }
  createBuffer(channels, length, sampleRate) {
    return { channels, length, sampleRate, duration: length / sampleRate, copyToChannel(samples) { this.samples = Float32Array.from(samples); } };
  }
  createBufferSource() {
    const context = this;
    const node = { connect() {}, start(at) { node.at = at; context.started.push(node); }, stop() { node.stopped = true; } };
    return node;
  }
  close() { this.closed = true; return Promise.resolve(); }
}

function scene({ access = { granted: true, message: MICROPHONE }, captureError = null, refuse = () => null, baseUrl = 'http://127.0.0.1:4100' } = {}) {
  const sockets = [], events = [], calls = [], contexts = [];
  const line = { push: null, stops: 0, starts: 0, error: captureError };
  const client = {
    async api(route, options = {}) {
      calls.push([options.method ?? 'GET', route, options.body]);
      const refusal = refuse(options.body);
      if (refusal) throw refusal;
      return { ticket: `t${calls.length}` };
    },
    async connection() { return { baseUrl, token: 'main-token' }; },
  };
  const capture = async push => {
    if (line.error) throw line.error;
    line.starts++;
    line.push = push;
    return { stop() { line.stops++; } };
  };
  const playback = createPlayback(class extends FakeAudioContext { constructor() { super(); contexts.push(this); } });
  const Socket = class extends FakeSocket { constructor(url) { super(url, sockets); } };
  const source = createCallSource({ client, agentId: 'w 1', host: { microphone: async () => access }, capture, playback, WebSocketClass: Socket });
  source.subscribe(event => events.push(event));
  return { source, sockets, events, calls, contexts, line, playback, socket: () => sockets.at(-1) };
}

async function opening(started, call) {
  await flush();
  call.socket().open();
  await started;
  await flush();
}

async function connected(options) {
  const call = scene(options);
  await opening(call.source.start(), call);
  return call;
}

async function inCall(options) {
  const call = await connected(options);
  call.socket().receive(JSON.stringify({ type: 'call', id: 'c1' }));
  return call;
}

const connections = call => call.events.filter(event => event.type === 'connection').map(event => event.connection);

const pcm = bytes => new Uint8Array(bytes).buffer;

test('dials with a one-time ticket on the local socket and hands text frames to the call screen', async () => {
  const call = await connected();
  assert.deepEqual(call.calls, [['POST', '/api/agents/w%201/call-ticket', undefined]]);
  assert.equal(call.socket().url, 'ws://127.0.0.1:4100/ws/call/w%201?ticket=t1');
  assert.doesNotMatch(call.socket().url, /main-token/);
  assert.equal(call.socket().binaryType, 'arraybuffer');
  assert.deepEqual(call.events.at(-1), { type: 'phase', phase: 'connect' });

  call.socket().receive(JSON.stringify({ type: 'phase', phase: 'listen' }));
  call.socket().receive(JSON.stringify({ type: 'turn', turn: { id: 'm1', side: 'mouse', text: '好', spokenTo: 0 } }));
  call.socket().receive('{not json');
  assert.deepEqual(call.events.slice(-2), [{ type: 'phase', phase: 'listen' }, { type: 'turn', turn: { id: 'm1', side: 'mouse', text: '好', spokenTo: 0 } }]);
});

test('https pages open the call line as wss on the same host', async () => {
  const call = await connected({ baseUrl: 'https://mac.tail0.ts.net:4100' });
  assert.equal(call.socket().url, 'wss://mac.tail0.ts.net:4100/ws/call/w%201?ticket=t1');
});

test('intents for the call, the two voice-setting fixes included, go up as text frames without any HTTP or redial', async () => {
  const call = await connected();
  call.source.send({ type: 'stop' });
  call.source.send({ type: 'retry', turnId: 'me-2' });
  call.source.send({ type: 'retracted', messageId: 'm2' });
  call.source.send({ type: 'use-online-transcribe' });
  call.source.send({ type: 'redownload' });
  call.source.send({ type: 'open-microphone-settings' });
  call.source.send({ type: 'open-voice-settings' });
  assert.deepEqual(call.socket().texts(), [{ type: 'stop' }, { type: 'retry', turnId: 'me-2' }, { type: 'retracted', messageId: 'm2' },
    { type: 'use-online-transcribe' }, { type: 'redownload' }]);
  assert.equal(call.calls.length, 1);
  assert.equal(call.sockets.length, 1);
});

test('downstream audio queues for playback in order and audio:clear empties the queue at once', async () => {
  const call = await connected();
  call.socket().receive(pcm(4800));
  call.socket().receive(pcm(4801));
  call.socket().receive(pcm(1));
  const [context] = call.contexts;
  assert.deepEqual(context.started.map(node => node.buffer.length), [2400, 2400, 1]);
  assert.deepEqual(context.started.map(node => node.at), [0, 0.1, 0.2]);
  assert.equal(context.started[0].buffer.sampleRate, 24000);
  assert.equal(call.playback.queued(), 3);

  call.socket().receive(JSON.stringify({ type: 'audio:clear' }));
  assert.equal(call.playback.queued(), 0);
  assert.deepEqual(context.started.map(node => node.stopped), [true, true, true]);
  assert.equal(call.events.some(event => event.type === 'audio:clear'), false);
  call.socket().receive(pcm(480));
  assert.equal(context.started.at(-1).at, 0);
});

test('mute stops the microphone frames going up until the call is unmuted', async () => {
  const call = await connected();
  call.line.push(pcm(640));
  call.source.send({ type: 'mute', muted: true });
  call.line.push(pcm(640));
  call.socket().receive(JSON.stringify({ type: 'muted', muted: true }));
  call.line.push(pcm(640));
  call.source.send({ type: 'mute', muted: false });
  call.line.push(pcm(640));
  assert.equal(call.socket().frames().length, 2);
  assert.deepEqual(call.socket().texts(), [{ type: 'mute', muted: true }, { type: 'mute', muted: false }]);
  assert.deepEqual(call.events.filter(event => event.type === 'muted').at(-1), { type: 'muted', muted: true });
});

test('a microphone the system refused shows the microphone scene and never asks for a ticket', async () => {
  const call = scene({ access: { granted: false, message: MICROPHONE } });
  await call.source.start();
  assert.deepEqual(call.events.at(-1), { type: 'problem', problem: { kind: 'microphone', message: MICROPHONE } });
  assert.deepEqual(call.calls, []);
  assert.equal(call.sockets.length, 0);
});

test('a microphone blocked when recording starts hangs the line up and shows the microphone scene', async () => {
  const call = await connected({ captureError: Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }) });
  assert.deepEqual(call.events.at(-1), { type: 'problem', problem: { kind: 'microphone', message: MICROPHONE } });
  assert.deepEqual(call.socket().texts(), [{ type: 'hangup' }]);
  assert.equal(call.socket().closedWith, 1000);
  await flush();
  assert.equal(call.events.some(event => event.type === 'connection' && event.connection.state === 'dropped'), false);

  const missing = await connected({ captureError: Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' }) });
  assert.deepEqual(missing.events.at(-1), { type: 'problem', problem: { kind: 'capture', message: '收不到麦克风的声音：Requested device not found' } });
});

test('a refused handshake shows the call dropped, and the backend\'s own goodbye is not overwritten', async () => {
  const refused = scene();
  const started = refused.source.start();
  await flush();
  refused.socket().drop();
  await started;
  assert.deepEqual(refused.events.at(-1), { type: 'connection', connection: { state: 'dropped', message: '没接通，请重新拨打。' } });

  const ended = await connected();
  ended.socket().receive(JSON.stringify({ type: 'connection', connection: { state: 'dropped', message: '窗口停了，这通电话收掉了。' } }));
  ended.socket().drop();
  await flush();
  assert.deepEqual(ended.events.filter(event => event.type === 'connection' && event.connection.state === 'dropped'),
    [{ type: 'connection', connection: { state: 'dropped', message: '窗口停了，这通电话收掉了。' } }]);

  const lost = await connected();
  lost.socket().drop();
  assert.deepEqual(lost.events.at(-1), { type: 'connection', connection: { state: 'dropped', message: '和后台的连接断了。' } });
  assert.equal(lost.line.stops, 1);
});

test('redial hangs up the old line and dials a fresh ticket that does not ask to resume', async () => {
  const call = await inCall();
  const first = call.socket();
  const redialed = call.source.send({ type: 'redial' });
  assert.equal(first.closedWith, 1000);
  assert.deepEqual(call.events.slice(-4), [
    { type: 'problem', problem: null }, { type: 'connection', connection: { state: 'ok' } },
    { type: 'muted', muted: false }, { type: 'phase', phase: 'connect' },
  ]);
  await opening(redialed, call);
  assert.equal(call.sockets.length, 2);
  assert.deepEqual(call.calls.map(([, , body]) => body), [undefined, undefined]);
});

test('a line that breaks mid-call resumes the same call by its id, and the call screen sees it reconnect then come back', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = await inCall();
  call.socket().receive(pcm(4800));
  call.socket().drop();
  await flush();
  assert.equal(call.line.stops, 1);
  assert.equal(call.playback.queued(), 0);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(call.calls.at(-1), ['POST', '/api/agents/w%201/call-ticket', { resume: 'c1' }]);
  await opening(Promise.resolve(), call);
  assert.equal(call.line.starts, 2);
  call.socket().receive(JSON.stringify({ type: 'resumed' }));
  assert.deepEqual(connections(call).slice(-2), [{ state: 'reconnecting', attempt: 1 }, { state: 'ok' }]);
  assert.equal(call.events.some(event => event.type === 'resumed' || event.type === 'away'), false);
});

test('resuming a call the backend already ended shows its own words once, without dialing a new call', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gone = Object.assign(new Error('走开超过 5 分钟，已自动挂断。'), { status: 410, code: 'call_gone' });
  const call = await inCall({ refuse: body => body?.resume ? gone : null });
  call.socket().drop();
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(connections(call).at(-1), { state: 'dropped', message: '走开超过 5 分钟，已自动挂断。' });
  assert.equal(call.calls.length, 2);
  assert.equal(call.sockets.length, 1);
});

test('when every retry fails the call drops with the backend unreachable line, or waits for her as lost if she had stepped away', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const offline = new TypeError('Failed to fetch');
  const here = await inCall({ refuse: body => body?.resume ? offline : null });
  here.socket().drop();
  for (const wait of [1, 1000, 2000, 4000, 8000]) { t.mock.timers.tick(wait); await flush(); }
  assert.equal(here.calls.length, 6);
  assert.deepEqual(connections(here).at(-1), { state: 'dropped', message: '连不上后台。' });

  const away = await inCall({ refuse: body => body?.resume ? offline : null });
  away.source.stepAway();
  away.socket().drop();
  for (const wait of [1, 1000, 2000, 4000, 8000]) { t.mock.timers.tick(wait); await flush(); }
  assert.deepEqual(connections(away).slice(-2), [{ state: 'back' }, { state: 'lost', message: '连不上后台。' }]);
  away.source.send({ type: 'come-back' });
  t.mock.timers.tick(1);
  await flush();
  assert.equal(away.calls.length, 7);
  assert.deepEqual(away.calls.at(-1), ['POST', '/api/agents/w%201/call-ticket', { resume: 'c1' }]);
});

test('coming back to the front always reopens the microphone and wakes playback, then marks how long she was away', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const call = await inCall();
  call.socket().receive(pcm(480));
  call.source.stepAway();
  call.contexts[0].state = 'interrupted';
  t.mock.timers.tick(64_000);
  await call.source.comeBack();
  assert.equal(call.line.stops, 1);
  assert.equal(call.line.starts, 2);
  assert.equal(call.contexts[0].resumes, 2);
  assert.deepEqual(call.events.slice(-2), [{ type: 'away', seconds: 64 }, { type: 'connection', connection: { state: 'ok' } }]);
  call.line.push(pcm(640));
  assert.equal(call.socket().frames().length, 1);
});

test('a microphone that will not reopen after coming back keeps the call and says so, then the next try picks it up', async () => {
  const call = await inCall();
  call.source.stepAway();
  call.line.error = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
  await call.source.comeBack();
  assert.deepEqual(connections(call).at(-1), { state: 'micfail', message: MICROPHONE });
  assert.deepEqual(call.socket().texts(), []);
  call.line.error = null;
  await call.source.send({ type: 'come-back' });
  assert.deepEqual(call.events.at(-1), { type: 'connection', connection: { state: 'ok' } });
  assert.equal(call.events.filter(event => event.type === 'away').length, 1);
});

test('stepping away while the line breaks shows it coming back, then the away mark once the backend has resumed the call', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const call = await inCall();
  call.source.stepAway();
  t.mock.timers.tick(30_000);
  call.socket().drop();
  t.mock.timers.tick(1);
  await flush();
  assert.equal(call.source.comeBack(), undefined);
  await opening(Promise.resolve(), call);
  call.socket().receive(JSON.stringify({ type: 'resumed' }));
  assert.deepEqual(connections(call).slice(-2), [{ state: 'back' }, { state: 'ok' }]);
  assert.deepEqual(call.events.filter(event => event.type === 'away'), [{ type: 'away', seconds: 30 }]);
});

test('hanging up tells the backend, closes the line and silences playback; nothing plays or goes up afterwards', async () => {
  const call = await connected();
  call.socket().receive(pcm(4800));
  call.source.send({ type: 'hangup' });
  const [context] = call.contexts;
  assert.deepEqual(call.socket().texts(), [{ type: 'hangup' }]);
  assert.equal(call.socket().closedWith, 1000);
  assert.equal(call.playback.queued(), 0);
  assert.equal(context.started[0].stopped, true);
  assert.equal(context.closed, true);
  assert.equal(call.line.stops, 1);

  call.socket().receive(pcm(4800));
  call.line.push(pcm(640));
  await flush();
  assert.equal(context.started.length, 1);
  assert.equal(call.socket().frames().length, 0);
  assert.equal(call.events.some(event => event.type === 'connection' && event.connection.state === 'dropped'), false);
});

test('48 kHz microphone audio comes out as 16 kHz mono 16-bit samples of the same sound', () => {
  const rate = 48000, seconds = 1, tone = 440, amplitude = 0.5;
  const input = Float32Array.from({ length: rate * seconds }, (_, at) => amplitude * Math.sin(2 * Math.PI * tone * at / rate));
  const downsample = createDownsampler(rate);
  const parts = [];
  for (let at = 0; at < input.length; at += 128) parts.push(downsample(input.subarray(at, at + 128)));
  assert.ok(parts.every(part => part instanceof Int16Array));
  const output = Int16Array.from(parts.flatMap(part => [...part]));
  assert.equal(CAPTURE_RATE, 16000);
  assert.equal(output.length, 16000);
  let worst = 0;
  for (let at = 0; at < output.length; at++) {
    const expected = amplitude * Math.sin(2 * Math.PI * tone * (at * 3 + 1) / rate);
    worst = Math.max(worst, Math.abs(output[at] / 0x7fff - expected));
  }
  assert.ok(worst < 0.01, `largest difference ${worst}`);

  const odd = createDownsampler(44100);
  let total = 0;
  for (let at = 0; at < 44100; at += 441) total += odd(new Float32Array(441)).length;
  assert.equal(total, 16000);
  assert.throws(() => createDownsampler(8000), RangeError);
});
