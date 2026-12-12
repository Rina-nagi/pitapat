// 通话测试共用的现场：真后台（boot）+ 真 upgrade 分发 + 真 ws 客户端；「听」「说」换成假的，
// 假的听照 VoiceListener 的事件吐，假念字器照 ElevenLabsSpeaker 的段和事件吐。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// 等待的期限走真钟：开着假钟的那几格等不到时，也要 5 秒内报出在等什么，不挂到 --test-timeout 被取消。
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = require('node:timers');
const { WebSocket } = require('ws');
const { boot, normalizeAgent } = require('./routes-helpers.cjs');
const { createFakeProcess, piRpc } = require('./fixtures/pi-fixture');
const { attachUpgrades } = require('../src/ws/upgrades');

const WAIT_MS = 5000;

function waiting(label, check, subscribe) {
  return new Promise((resolve, reject) => {
    const found = check();
    if (found !== undefined) return resolve(found);
    const timer = realSetTimeout(() => { stop(); reject(new Error(`等不到：${label}`)); }, WAIT_MS);
    const stop = subscribe(() => {
      const hit = check();
      if (hit === undefined) return;
      realClearTimeout(timer);
      stop();
      resolve(hit);
    });
  });
}

class FakeSegment {
  constructor(speaker, id) {
    this.speaker = speaker;
    this.id = id;
    this.state = 'open';
    this.text = '';
    this.flushes = 0;
    this.stopped = false;
  }

  get live() { return this.state === 'open' || this.state === 'ending'; }
  write(text) { if (this.state === 'open') { this.text += String(text); this.speaker.changed(); } }
  flush() { if (this.state === 'open') this.flushes += 1; }
  end() { if (this.state === 'open') { this.state = 'ending'; this.speaker.changed(); } }
  stop() { if (this.live) { this.state = 'stopped'; this.stopped = true; this.speaker.changed(); } }
}

class FakeSpeaker {
  constructor(onEvent) {
    this.onEvent = onEvent;
    this.segments = [];
    this.closed = false;
    this.watchers = new Set();
  }

  segment() {
    const segment = new FakeSegment(this, this.segments.length + 1);
    this.segments.push(segment);
    this.changed();
    return segment;
  }

  close() { this.closed = true; this.changed(); }
  changed() { for (const watcher of [...this.watchers]) watcher(); }
  heard() { return this.segments.map(segment => segment.text).join(''); }

  until(label, check) {
    return waiting(label, () => (check(this) ? this : undefined), fn => {
      this.watchers.add(fn);
      return () => this.watchers.delete(fn);
    });
  }

  sending(segment) { this.onEvent({ type: 'sending', segment: segment.id, sentence: 1 }); }
  sentence(segment, { text, start, end }) {
    this.onEvent({ type: 'sentence', segment: segment.id, sentence: 1, text, start, end });
  }
  audio(segment, pcm = Buffer.alloc(480)) { this.onEvent({ type: 'audio', segment: segment.id, sentence: 1, pcm }); }
  done(segment) { segment.state = 'done'; this.onEvent({ type: 'done', segment: segment.id }); }
  fail(segment, code, message) { segment.state = 'failed'; this.onEvent({ type: 'error', segment: segment.id, code, message }); }
}

class FakeListener {
  constructor(id, onEvent) {
    this.id = id;
    this.onEvent = onEvent;
    this.written = [];
    this.flushes = 0;
    this.closed = false;
  }

  write(bytes) { this.written.push(Buffer.from(bytes)); }
  flush() { this.flushes += 1; }
  close() { this.closed = true; }
  emit(event) { this.onEvent(event); }
}

class FakeVoice {
  constructor({ noKey = false, settings = { stt: 'local', providers: [{ id: 'online', canTranscribe: true, hasKey: true }] } } = {}) {
    this.noKey = noKey;
    this.settings = settings;
    this.listeners = [];
    this.speakers = [];
    this.chosen = [];
    this.watchers = new Set();
  }

  open({ onEvent }) {
    const listener = new FakeListener(`listen-${this.listeners.length + 1}`, onEvent);
    this.listeners.push(listener);
    for (const watcher of [...this.watchers]) watcher();
    return listener;
  }

  async openSpeaker({ onEvent }) {
    if (this.noKey) throw Object.assign(new Error('还没填 ElevenLabs key，念不了'), { code: 'tts_no_key' });
    const speaker = new FakeSpeaker(onEvent);
    this.speakers.push(speaker);
    return speaker;
  }

  snapshot() { return this.settings; }

  async choose(body) {
    this.chosen.push(body);
    this.settings = { ...this.settings, ...body };
  }

  listener(index) {
    return waiting(`第 ${index + 1} 路听`, () => this.listeners[index], fn => {
      this.watchers.add(fn);
      return () => this.watchers.delete(fn);
    });
  }
}

class CallClient {
  constructor(ws) {
    this.ws = ws;
    this.frames = [];
    this.audio = [];
    this.closed = false;
    this.watchers = new Set();
    ws.on('message', (data, binary) => {
      if (binary) this.audio.push(Buffer.from(data));
      else this.frames.push(JSON.parse(String(data)));
      this.changed();
    });
    ws.on('close', () => { this.closed = true; this.changed(); });
  }

  changed() { for (const watcher of [...this.watchers]) watcher(); }
  mark() { return this.frames.length; }
  send(intent) { this.ws.send(JSON.stringify(intent)); }
  sendAudio(bytes) { this.ws.send(bytes, { binary: true }); }

  frame(label, match, from = 0) {
    return waiting(label, () => this.frames.slice(from).find(match), fn => {
      this.watchers.add(fn);
      return () => this.watchers.delete(fn);
    });
  }

  turn(label, match, from = 0) {
    return this.frame(label, frame => frame.type === 'turn' && match(frame.turn), from).then(frame => frame.turn);
  }

  async hangUp() {
    this.ws.terminate();
    await this.whenClosed();
  }

  whenClosed() {
    return waiting('连接关掉', () => (this.closed ? true : undefined), fn => {
      this.watchers.add(fn);
      return () => this.watchers.delete(fn);
    });
  }
}

// 握手的结果：升级成功给 client；被拒给 HTTP 状态码，upgraded 记有没有升级过。
function handshake(base, route) {
  return new Promise(resolve => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + route);
    let upgraded = false;
    ws.on('upgrade', () => { upgraded = true; });
    ws.on('open', () => resolve({ upgraded, client: new CallClient(ws) }));
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      res.on('close', () => resolve({ upgraded, status: res.statusCode }));
      ws.on('error', () => {});
    });
    ws.on('error', error => resolve({ upgraded, error }));
  });
}

function piWindow(id, root) {
  return {
    id, transport: 'local', runner: 'pi', workDir: root, idleShutdown: false,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: path.join(root, `${id}-sessions`), extensions: [], args: [] },
  };
}

async function callScene(t, { raw, config = {}, voice = new FakeVoice(), input = 'json' } = {}) {
  // 收尾按注册顺序跑：这格断言半路红了、假钟还开着，后面的收尾等的计时器永远不走，整份挂住。
  t.after(() => t.mock.timers.reset());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-call-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const windows = raw ? raw(root) : [piWindow('local', root)];
  const h = await boot(t, windows.map(normalizeAgent), config, windows, { voice });
  attachUpgrades(h.server, { config: h.ctx.config, manager: h.ctx.manager, logbook: h.ctx.logbook, calls: h.ctx.calls });
  // ws 关连接时两头各起一个 30 秒的真计时器，连接真关了才清：两头都等关完再进下一格（这头在这儿，手机那头在 hangUp），
  // 不然下一格开了假钟，清计时器的就是假的 clearTimeout，整份拖 30 秒。
  const upgraded = [];
  h.server.on('upgrade', (_req, socket) => upgraded.push({ socket, closed: new Promise(resolve => socket.once('close', resolve)) }));
  t.after(() => Promise.all(upgraded.map(({ socket, closed }) => { socket.destroy(); return closed; })));
  const procs = [];
  const watchers = new Set();
  h.ctx.manager.deps.spawn = () => {
    const proc = createFakeProcess({ input });
    procs.push(proc);
    for (const watcher of [...watchers]) watcher();
    return proc;
  };
  const spawnedProcess = index => waiting(`第 ${index + 1} 个窗口进程`, () => procs[index], fn => {
    watchers.add(fn);
    return () => watchers.delete(fn);
  });
  const ticket = (window, token, resume) => h.call('POST', `/api/agents/${encodeURIComponent(window)}/call-ticket`,
    resume === undefined ? undefined : { resume }, token === undefined ? {} : { token });
  const dial = async (window = 'local', { resume } = {}) => {
    const issued = await ticket(window, undefined, resume);
    if (issued.status !== 200) throw new Error(`换票失败 ${issued.status} ${JSON.stringify(issued.body)}`);
    const shook = await handshake(h.base, `/ws/call/${encodeURIComponent(window)}?ticket=${issued.body.ticket}`);
    if (!shook.client) throw new Error(`握手失败 ${shook.status || shook.error?.message}`);
    t.after(() => shook.client.hangUp());
    return shook.client;
  };
  // 和通话订的是同一个口：等到这一拍，通话那边也已经同步收到了。
  const windowEvent = (window, label, match) => new Promise((resolve, reject) => {
    const timer = realSetTimeout(() => { stop(); reject(new Error(`等不到窗口事件：${label}`)); }, WAIT_MS);
    const stop = h.ctx.calls.windows().subscribe(window, event => {
      if (!match(event)) return;
      realClearTimeout(timer);
      stop();
      resolve(event);
    });
  });
  // 数一下这扇窗口上还挂着几个订阅：通话收掉以后它的那个要退掉。
  const feed = h.ctx.calls.windows();
  const subscribe = feed.subscribe;
  const live = new Map();
  feed.subscribe = (window, listener) => {
    live.set(window, (live.get(window) || 0) + 1);
    const stop = subscribe(window, listener);
    let stopped = false;
    return () => {
      if (!stopped) live.set(window, live.get(window) - 1);
      stopped = true;
      stop();
    };
  };
  const subscriptions = (window = 'local') => live.get(window) || 0;
  return { ...h, root, voice, procs, spawnedProcess, ticket, dial, windowEvent, subscriptions };
}

// 不靠计时器干等：假钟开着时 setTimeout 不走，这里只让出事件循环。
async function until(label, check, rounds = 2000) {
  for (let i = 0; i < rounds; i++) {
    const hit = check();
    if (hit) return hit;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`等不到：${label}`);
}

const delta = text => piRpc.messageUpdate({ type: 'text_delta', delta: text });
const onPhone = text => `（在打电话：你的回话会念出来，说短一点。）${text}`;

async function ready(scene, window = 'local') {
  const index = scene.voice.listeners.length;
  const client = await scene.dial(window);
  const listener = await scene.voice.listener(index);
  listener.emit({ type: 'status', state: 'ready' });
  await client.frame('在听', frame => frame.type === 'phase' && frame.phase === 'listen');
  return { client, listener, speaker: scene.voice.speakers.at(-1) };
}

function say(listener, text, endMs = 900) {
  listener.emit({ type: 'speech_start', startMs: 0 });
  listener.emit({ type: 'sentence', text, startMs: 0, endMs });
}

function stdinNext(proc, label, match, from = 0) {
  return waiting(label, () => proc.written.slice(from).find(match), fn => {
    proc.on('stdin-message', fn);
    return () => proc.off('stdin-message', fn);
  });
}

// pi 窗口闲着时第一句：起进程、答 get_state、等 prompt、回 message_start 让这一轮真开始。
async function piFirstTurn(scene, index = 0) {
  const proc = await scene.spawnedProcess(index);
  await stdinNext(proc, 'get_state', request => request.type === 'get_state');
  proc.say(piRpc.getState({ sessionId: 'call-session' }));
  const prompt = await stdinNext(proc, 'prompt', request => request.type === 'prompt');
  proc.say({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: prompt.message }] } });
  return { proc, prompt };
}

module.exports = {
  FakeVoice, callScene, handshake, piFirstTurn, piWindow, stdinNext, piRpc, until, delta, onPhone, ready, say,
};
