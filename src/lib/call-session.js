'use strict';

const CallVoice = require('./call-voice');
const CallLatency = require('./call-latency');
const { CallLine } = require('./call-line');

const MODEL_FAILURES = new Set(['model_remote_unavailable', 'model_disk_error', 'too_large', 'model_failed']);
const HELD = new Set(['pending', 'requeued']);
const NOT_SENT = '这句没送进窗口。';
const ON_THE_PHONE = '（在打电话：你的回话会念出来，说短一点。）';
const AWAY_MS = 5 * 60_000;
const NO_ONLINE = '用在线转文字要先填一家服务的 key。';

function progressOf(status) {
  const speed = status.bytesPerSecond;
  const left = status.total - status.downloaded;
  return {
    done: status.downloaded, total: status.total, speed,
    ...(speed > 0 && left >= 0 ? { eta: left / speed } : {}),
  };
}

class CallSession {
  constructor({ id, window, config, voice, windows, socket, say, latencySay, onClosed }) {
    this.id = id;
    this.window = window;
    this.config = config;
    this.voice = voice;
    this.windows = windows;
    this.say = say;
    this.onClosed = onClosed;
    this.socket = null;
    this.line = null;
    this.awayTimer = null;
    this.closed = false;
    this.listening = false;
    this.connectedAt = null;
    this.muted = false;
    this.problem = null;
    this.preface = '';
    this.hearing = null;
    this.mine = [];
    this.asking = new Map();
    this.asks = 0;
    this.meCount = 0;
    this.orders = 0;
    this.oddFrames = 0;
    this.latency = new CallLatency({ call: id, window, say: latencySay });
    this.mouse = new CallVoice({
      id, feed: event => this.feed(event), sendAudio: pcm => this.sendAudio(pcm),
      latency: this.latency, nextOrder: () => ++this.orders,
    });
    this.attach(socket);
  }

  get away() { return !this.closed && !this.socket; }

  attach(socket) {
    this.socket = socket;
    this.line = new CallLine(socket);
    socket.on('message', (data, binary) => {
      if (this.socket !== socket) return;
      if (binary) this.audio(data); else this.intent(data);
    });
    socket.on('close', () => this.lost(socket));
  }

  probe() { return this.line ? this.line.probe() : Promise.resolve(false); }

  drop() {
    const socket = this.socket;
    if (!socket) return;
    socket.terminate();
    this.lost(socket);
  }

  // 连接断了不等于挂断：先留 5 分钟等原来那头接回，这一轮照常跑完落记录。
  lost(socket) {
    if (this.closed || this.socket !== socket) return;
    this.line.stop();
    this.socket = null;
    this.line = null;
    this.listener?.flush();
    this.mouse.away();
    this.awayTimer = setTimeout(() => this.close(), AWAY_MS);
    this.awayTimer.unref?.();
  }

  resume(socket) {
    clearTimeout(this.awayTimer);
    this.awayTimer = null;
    this.mouse.back();
    this.attach(socket);
    const turns = [...this.mine.map(turn => ({ order: turn.order, turn: this.meView(turn) })), ...this.mouse.views()];
    for (const { turn } of turns.sort((a, b) => a.order - b.order)) this.feed({ type: 'turn', turn });
    this.feed({ type: 'muted', muted: this.muted });
    this.feed({ type: 'problem', problem: this.problem });
    this.mouse.replay();
    if (this.connectedAt !== null) this.feed({ type: 'connected', at: this.connectedAt });
    this.feed({ type: 'resumed' });
  }

  async start() {
    this.feed({ type: 'call', id: this.id });
    this.unsubscribe = this.windows.subscribe(this.window, event => this.onWindow(event));
    let speaker;
    try {
      speaker = await this.voice.openSpeaker({ workspace: this.config()?.workspace, onEvent: event => this.mouse.onSpeaker(event) });
    } catch (error) {
      this.showProblem({ kind: error.code || 'tts_failed', message: error.message });
      return;
    }
    if (this.closed) { speaker.close(); return; }
    this.speaker = speaker;
    this.mouse.useSpeaker(speaker);
    this.listener = this.voice.open({ onEvent: event => this.heard(event) });
  }

  open() { return Boolean(this.socket) && this.socket.readyState === this.socket.OPEN; }

  feed(event) {
    if (this.open()) this.socket.send(JSON.stringify(event));
  }

  sendAudio(pcm) {
    if (this.open()) this.socket.send(pcm, { binary: true });
  }

  showProblem(problem) {
    this.problem = problem;
    this.feed({ type: 'problem', problem });
  }

  audio(data) {
    if (!this.listener || !data.length) return;
    if (data.length % 2) {
      if (!this.oddFrames++) this.say('warn', `通话 ${this.id} 收到奇数字节的声音帧，丢掉`);
      return;
    }
    this.listener.write(data);
    if (this.listening) this.latency.heard(data.length);
  }

  heard(event) {
    if (event.type === 'status') this.status(event);
    else if (event.type === 'speech_start' || event.type === 'transcribing') this.startHearing(event.type === 'speech_start');
    else if (event.type === 'sentence') this.sentence(event);
    else if (event.type === 'error') this.listenFailed(event);
  }

  status(event) {
    if (event.state === 'downloading') {
      this.showProblem({ kind: 'model-downloading', message: '转文字模型还在下载。', progress: progressOf(event) });
      return;
    }
    if (event.state !== 'ready' || this.listening) return;
    this.listening = true;
    if (this.problem) { this.problem = null; this.feed({ type: 'problem', problem: null }); }
    if (this.connectedAt === null) {
      this.connectedAt = Date.now();
      this.feed({ type: 'connected', at: this.connectedAt });
    }
    this.mouse.start();
  }

  meView(turn) {
    return {
      id: turn.id, side: 'me', at: turn.at, text: turn.text,
      ...(turn.hearing ? { hearing: true } : {}),
      ...(turn.messageId != null ? { messageId: turn.messageId } : {}),
      ...(turn.error ? { error: turn.error } : {}),
    };
  }

  showMe(turn) { this.feed({ type: 'turn', turn: this.meView(turn) }); }

  // 她只出声没成句时这个气泡留着，下一回出声接着用它。
  startHearing(interrupts) {
    if (interrupts) {
      const preface = this.mouse.interrupt();
      if (preface !== null) this.preface = preface;
    }
    if (this.hearing) return;
    this.hearing = {
      id: `${this.id}-y${++this.meCount}`, order: ++this.orders, at: Date.now(),
      text: '', hearing: true, messageId: null, error: null, delivered: false,
    };
    this.mine.push(this.hearing);
    this.showMe(this.hearing);
  }

  sentence(event) {
    if (!this.hearing) this.startHearing(false);
    const turn = this.hearing;
    this.hearing = null;
    Object.assign(turn, { text: event.text, hearing: false });
    this.showMe(turn);
    this.latency.begin(event.endMs);
    void this.ask(turn);
  }

  async ask(turn) {
    const clientMessageId = `call-${this.id}-${++this.asks}`;
    const modelPreface = ON_THE_PHONE + this.preface;
    this.preface = '';
    this.asking.set(clientMessageId, turn);
    turn.delivered = false;
    turn.heldIn = undefined;
    this.mouse.asked(turn);
    let sent;
    try {
      sent = await this.windows.send({
        id: this.window, cfg: this.config(), message: turn.text, clientMessageId,
        source: 'call', callId: this.id, modelPreface,
      });
    } catch (error) {
      sent = { ok: false, body: { error: error.message } };
    }
    if (this.closed) return;
    if (sent.ok) this.latency.mark('sent');
    else this.mouse.refused(sent.body?.error || NOT_SENT, turn);
  }

  listenFailed(event) {
    if (event.ended) {
      this.listening = false;
      this.showProblem(this.problemFor(event));
      return;
    }
    if (!this.hearing) this.startHearing(false);
    const turn = this.hearing;
    this.hearing = null;
    Object.assign(turn, { hearing: false, error: { kind: 'transcribe', message: event.message } });
    this.showMe(turn);
  }

  problemFor(event) {
    if (!MODEL_FAILURES.has(event.code)) return { kind: event.code, message: event.message };
    const settings = this.voice.snapshot();
    return {
      kind: 'model-failed', message: event.message,
      onlineAvailable: settings.stt === 'local' && settings.providers.some(provider => provider.canTranscribe && provider.hasKey),
    };
  }

  onWindow(event) {
    if (event.type === 'message:stored') this.stored(event.message);
    else if (event.type === 'state' && event.state === 'stopped') this.close('窗口停了，这通电话收掉了。');
    else this.mouse.onWindow(event);
  }

  // 她那句「送到了」：插进这一轮（delivered）、开头那句被收下（inputAccepted），或排着的那句真起了一轮。
  stored(message) {
    if (message?.role !== 'user') return;
    const metadata = JSON.parse(message.metadata);
    const turn = this.asking.get(metadata.clientMessageId);
    if (!turn) return;
    if (turn.messageId !== message.id) {
      turn.messageId = message.id;
      this.showMe(turn);
    }
    if (HELD.has(metadata.interjection)) turn.heldIn ??= metadata.executionTurnId;
    const started = metadata.executionTurnId && metadata.interjection !== 'pending'
      && metadata.executionTurnId !== turn.heldIn;
    if (turn.delivered || !(metadata.interjection === 'delivered' || metadata.inputAccepted === true || started)) return;
    turn.delivered = true;
    this.asking.delete(metadata.clientMessageId);
    this.mouse.delivered(turn);
  }

  intent(data) {
    let intent;
    try { intent = JSON.parse(String(data)); } catch { intent = null; }
    const type = intent?.type;
    if (type === 'hangup') this.close();
    else if (type === 'mute') this.mute(intent.muted === true);
    else if (type === 'stop') this.mouse.stop();
    else if (type === 'retracted') this.retracted(intent.messageId);
    else if (type === 'retry') this.retry(intent.turnId);
    else if (type === 'use-online-transcribe') void this.useOnline();
    else if (type === 'redownload') this.listenAgain();
    else this.say('warn', `通话 ${this.id} 收到不认得的 intent：${String(type).slice(0, 40)}`);
  }

  mute(muted) {
    this.muted = muted;
    this.feed({ type: 'muted', muted });
  }

  retracted(messageId) {
    const turn = this.mine.find(item => item.messageId === messageId);
    if (!turn) return;
    this.mine = this.mine.filter(item => item.order < turn.order);
    this.mouse.silenceFrom(turn.order);
  }

  listenAgain() {
    if (this.closed || !this.speaker) return;
    this.listener?.close();
    this.listening = false;
    this.hearing = null;
    this.listener = this.voice.open({ onEvent: event => this.heard(event) });
  }

  async useOnline() {
    const online = this.voice.snapshot().providers.find(provider => provider.canTranscribe && provider.hasKey);
    if (!online) { this.feed({ type: 'notice', message: NO_ONLINE }); return; }
    try {
      await this.voice.choose({ stt: online.id });
    } catch (error) {
      this.feed({ type: 'notice', message: error.message });
      return;
    }
    this.listenAgain();
  }

  retry(turnId) {
    const turn = this.mouse.retry(turnId);
    if (turn) void this.ask(turn);
  }

  close(message) {
    if (this.closed) return;
    if (message) this.feed({ type: 'connection', connection: { state: 'dropped', message } });
    this.closed = true;
    clearTimeout(this.awayTimer);
    this.line?.stop();
    this.listener?.close();
    this.mouse.close();
    this.speaker?.close();
    this.unsubscribe?.();
    this.latency.flush();
    if (this.socket && [this.socket.OPEN, this.socket.CONNECTING].includes(this.socket.readyState)) this.socket.close(1000);
    this.onClosed(this);
  }
}

module.exports = CallSession;
