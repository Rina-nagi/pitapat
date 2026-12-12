'use strict';

const { webSocket } = require('./outbound-request');
const VoiceSegment = require('./voice-segment');
const { scrubSecrets } = require('./memory-vector-key');

const NAME = 'MiniMax';
const AUDIO = { sample_rate: 24000, format: 'pcm', channel: 1 };
const CONNECT_MS = 10000;
const SENTENCE_MS = 30000;
const RETRY_MS = 1000;
const MESSAGE_BYTES = 16 * 1024 * 1024;
const ERROR_CHARS = 200;
const IDLE_CLOSED = 2201;
const OVER_LIMIT = 2205;

const BY_STATUS = new Map([
  ...[1004, 2049].map(code => [code, 'tts_unauthorized']),
  [1008, 'tts_quota'],
  ...[20132, 2042, 2043, 2054].map(code => [code, 'tts_voice_unavailable']),
  ...[1002, 1039, 1041, 2045, 2046, 2047, OVER_LIMIT].map(code => [code, 'tts_rate_limited']),
]);
const BY_HTTP = { 401: 'tts_unauthorized', 403: 'tts_unauthorized', 402: 'tts_quota', 429: 'tts_rate_limited' };
const KNOWN = {
  tts_unauthorized: `${NAME} key 不对，念不了`,
  tts_quota: `${NAME} 余额不够了，念不了`,
  tts_voice_unavailable: `这个声音在 ${NAME} 用不了，念不了`,
  tts_rate_limited: `${NAME} 限流了，念不了`,
};

const failureOf = (code, reason) => ({ code, message: KNOWN[code] || `${NAME} 念字断了：${reason}` });

function statusOf(message) {
  const code = message?.base_resp?.status_code;
  return Number.isInteger(code) ? code : 0;
}

function messageFailure(message) {
  const code = statusOf(message);
  const said = message?.base_resp?.status_msg;
  const reason = typeof said === 'string' && said ? `${said}（${code}）` : code ? `出错码 ${code}` : '回了读不懂的消息';
  return failureOf(BY_STATUS.get(code) || 'tts_broken', reason);
}

function connectFailure(error) {
  if (error?.failure) return error.failure;
  if (error?.code === 'handshake_rejected') return failureOf(BY_HTTP[error.status] || 'tts_broken', `握手被拒（${error.status}）`);
  const reasons = { timeout: `连 ${NAME} 超时`, closed: '握手时连线被关了' };
  return failureOf('tts_broken', reasons[error?.code] || `连不上 ${NAME}`);
}

function parse(data, binary) {
  if (binary) return null;
  try { return JSON.parse(String(data)); } catch { return null; }
}

// 一条连线是 MiniMax 的一个 task：声音在 task_start 里定死，回的声音不带句子编号 ⇒ 整个念字器同一时间只念一句，
// 各段的句子按排进来的先后轮流念；念到一半要停只能关掉这条连线，下一句再连。
class MiniMaxSpeaker {
  constructor({ key, voice, model, origin, onEvent, logbook = null }) {
    this.key = key;
    this.voice = voice;
    this.model = model;
    this.onEvent = onEvent;
    this.logbook = logbook;
    this.url = `${origin.replace(/^http/, 'ws')}/ws/v1/t2a_v2`;
    this.segments = new Map();
    this.line = [];
    this.speaking = null;
    this.timer = null;
    this.count = 0;
    this.connection = null;
    this.socket = null;
    this.closed = false;
    this.ready().catch(() => {});
  }

  segment() {
    const segment = new VoiceSegment(this, ++this.count);
    if (!this.closed) {
      this.segments.set(segment.id, segment);
      return segment;
    }
    segment.state = 'failed';
    queueMicrotask(() => this.emit({ type: 'error', segment: segment.id, code: 'tts_closed', message: '念字器已经关了' }));
    return segment;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const segment of [...this.segments.values()]) {
      segment.state = 'stopped';
      this.release(segment);
    }
    this.hangUp();
  }

  ready() {
    if (!this.connection) {
      const connection = webSocket({ url: this.url, headers: { Authorization: `Bearer ${this.key}` },
        timeoutMs: CONNECT_MS, maxBytes: MESSAGE_BYTES }).then(socket => this.start(socket, connection));
      connection.catch(() => { if (this.connection === connection) this.connection = null; });
      this.connection = connection;
    }
    return this.connection;
  }

  // connected_success 是连上那一刻对面先发的，外发帮手隔一拍才把连线交过来，它多半已经错过了：不等它，交过来就发 task_start。
  start(socket, connection) {
    return new Promise((resolve, reject) => {
      let started = false, broken = null;
      const refuse = error => {
        clearTimeout(timer);
        reject(error);
        socket.close();
      };
      const timer = setTimeout(() => refuse(Object.assign(new Error('timeout'), { code: 'timeout' })), CONNECT_MS);
      socket.on('message', (data, binary) => {
        const message = parse(data, binary);
        if (started) {
          this.receive(socket, message);
        } else if (statusOf(message) || !message || message.event === 'task_failed') {
          refuse(Object.assign(new Error('task_start refused'), { failure: messageFailure(message) }));
        } else if (message.event === 'task_started') {
          started = true;
          clearTimeout(timer);
          if (this.connection === connection) this.socket = socket;
          resolve(socket);
        }
      });
      socket.on('error', error => { broken = error.message; });
      socket.on('close', (code, reason) => {
        clearTimeout(timer);
        if (this.connection === connection) this.connection = null;
        if (this.socket === socket) this.socket = null;
        if (!started) reject(Object.assign(new Error('closed'), { code: 'closed' }));
        else this.dropped(socket, String(reason || '') || broken || `连线被关了（${code}）`);
      });
      if (this.closed) socket.close();
      else socket.send(JSON.stringify({ event: 'task_start', model: this.model, voice_setting: { voice_id: this.voice }, audio_setting: AUDIO }));
    });
  }

  hangUp() {
    const connection = this.connection;
    this.connection = null;
    this.socket = null;
    connection?.then(socket => socket.close(), () => {});
  }

  pump(segment) {
    while (segment.live && !segment.current) {
      const item = segment.queue.shift();
      if (!item) {
        if (segment.state === 'ending') this.finish(segment);
        return;
      }
      const sentence = segment.sentences++;
      if (!item.text) {
        this.emit({ type: 'sentence', segment: segment.id, sentence, ...item });
        continue;
      }
      segment.current = { ...item, sentence, segment, socket: null, sent: false, retried: false, chunks: [], bytes: 0 };
      this.line.push(segment.current);
      this.advance();
    }
  }

  advance() {
    if (this.speaking || this.closed) return;
    const current = this.line.shift();
    if (!current) return;
    this.speaking = current;
    this.send(current);
  }

  send(current) {
    const { segment } = current;
    this.arm(current);
    this.ready().then(socket => {
      if (this.speaking !== current) return;
      current.socket = socket;
      segment.firstSentAt ??= Date.now();
      socket.send(JSON.stringify({ event: 'task_continue', text: current.text }));
      if (!current.sent) this.emit({ type: 'sending', segment: segment.id, sentence: current.sentence });
      current.sent = true;
    }, error => {
      if (this.speaking === current) this.fail(segment, connectFailure(error));
    });
  }

  arm(current) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.speaking === current) {
        this.fail(current.segment, { code: 'tts_timeout', message: `${NAME} 念字断了：一句话 ${SENTENCE_MS / 1000} 秒没回声音` });
      }
    }, SENTENCE_MS);
  }

  receive(socket, message) {
    if (socket !== this.socket) return;
    const current = this.speaking?.socket === socket ? this.speaking : null;
    const code = statusOf(message);
    if (current && !current.retried && !current.bytes && (code === OVER_LIMIT || code === IDLE_CLOSED)) {
      this.retry(current, code);
      return;
    }
    if (code || !message || message.event === 'task_failed') {
      if (code !== IDLE_CLOSED && current) this.fail(current.segment, messageFailure(message));
      else this.hangUp();
      return;
    }
    if (!current || message.event !== 'task_continued') return;
    const audio = message.data?.audio;
    const final = message.is_final === true;
    if (typeof audio === 'string' && audio) this.heardAudio(current, Buffer.from(audio, 'hex'), final);
    if (final) this.spoke(current);
  }

  // 一句还没回声音就撞上这两种，原样再送一次，再撞就照常报：2205 是软失败，连线不关，过一会儿再送；
  // 2201 是对面闲满了要关线，刚送出去的那句它没收（收了就不算闲），换条新连线马上送。
  retry(current, code) {
    current.retried = true;
    current.socket = null;
    clearTimeout(this.timer);
    if (code === IDLE_CLOSED) {
      this.hangUp();
      this.send(current);
      return;
    }
    this.timer = setTimeout(() => {
      if (this.speaking === current) this.send(current);
    }, RETRY_MS);
  }

  heardAudio(current, pcm, final) {
    const { segment } = current;
    let fresh = pcm;
    // HTTP 流式的最后一包默认是整句拼好的声音，WebSocket 的文档没写；开头和已经发出去的一模一样就只发多出来的那截。
    if (final && current.bytes && pcm.length >= current.bytes && pcm.subarray(0, current.bytes).equals(Buffer.concat(current.chunks))) {
      fresh = pcm.subarray(current.bytes);
    }
    if (!fresh.length) return;
    current.chunks.push(fresh);
    current.bytes += fresh.length;
    this.arm(current);
    if (!segment.heard) {
      segment.heard = true;
      this.logbook?.append({ level: 'info', kind: 'tts-first-audio',
        text: `segment ${segment.id} voice ${this.voice} first audio ${Date.now() - segment.firstSentAt}ms` });
    }
    this.emit({ type: 'audio', segment: segment.id, sentence: current.sentence, pcm: fresh });
  }

  spoke(current) {
    const { segment } = current;
    clearTimeout(this.timer);
    this.speaking = null;
    segment.current = null;
    this.emit({ type: 'sentence', segment: segment.id, sentence: current.sentence,
      text: current.text, start: current.start, end: current.end });
    this.pump(segment);
    this.advance();
  }

  dropped(socket, reason) {
    if (this.speaking?.socket === socket) this.fail(this.speaking.segment, failureOf('tts_broken', reason));
  }

  stop(segment) {
    if (!segment.live) return;
    segment.state = 'stopped';
    this.release(segment);
  }

  finish(segment) {
    segment.state = 'done';
    this.release(segment);
    this.emit({ type: 'done', segment: segment.id });
  }

  fail(segment, { code, message }) {
    if (!segment.live) return;
    segment.state = 'failed';
    this.release(segment);
    this.emit({ type: 'error', segment: segment.id, code, message: scrubSecrets(message, [this.key]).slice(0, ERROR_CHARS) });
  }

  // 念到一半的那句 MiniMax 收不回，回的声音又认不出是哪一句：关掉这条连线，后面的句子重连再念。
  release(segment) {
    const current = segment.current;
    segment.current = null;
    segment.queue = [];
    this.segments.delete(segment.id);
    if (!current) return;
    this.line = this.line.filter(item => item !== current);
    if (this.speaking !== current) return;
    clearTimeout(this.timer);
    this.speaking = null;
    if (current.socket) this.hangUp();
    this.advance();
  }

  emit(event) { this.onEvent(event); }
}

module.exports = MiniMaxSpeaker;
