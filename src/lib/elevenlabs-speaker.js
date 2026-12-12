'use strict';

const { webSocket } = require('./outbound-request');
const VoiceSegment = require('./voice-segment');
const { scrubSecrets } = require('./memory-vector-key');

const FORMAT = 'pcm_24000';
// ElevenLabs 一条连接最多同时开 5 个 context；一段同一时间只有一句（一个 context）在念，段数封顶就封住了 context 数。
const SEGMENT_LIMIT = 5;
const CONNECT_MS = 10000;
const SENTENCE_MS = 30000;
const MESSAGE_BYTES = 16 * 1024 * 1024;
const ERROR_CHARS = 200;

const KNOWN = {
  tts_unauthorized: 'ElevenLabs key 不对，念不了',
  tts_quota: 'ElevenLabs 额度用完了，念不了',
  tts_voice_unavailable: '这个声音在 ElevenLabs 用不了，念不了',
};

function failureOf(status, reason) {
  const code = status === 401 || status === 403 || /api.?key|unauthori[sz]ed/i.test(reason) ? 'tts_unauthorized'
    : status === 402 || /quota|credit/i.test(reason) ? 'tts_quota'
      : status === 404 || /voice.{0,20}not.?found/i.test(reason) ? 'tts_voice_unavailable' : 'tts_broken';
  return { code, message: KNOWN[code] || `ElevenLabs 念字断了：${reason}` };
}

function connectFailure(error) {
  if (error?.code === 'handshake_rejected') return failureOf(error.status, `握手被拒（${error.status}）`);
  const reasons = { timeout: '连 ElevenLabs 超时', closed: '握手时连线被关了' };
  return failureOf(null, reasons[error?.code] || '连不上 ElevenLabs');
}

function reasonOf(message) {
  const said = [message?.error, message?.message, message?.detail, message?.reason].find(value => value != null);
  const text = typeof said === 'string' ? said : JSON.stringify(said ?? message ?? null);
  return text && text !== 'null' ? text : '回了读不懂的消息';
}

class ElevenLabsSpeaker {
  constructor({ key, voice, model, origin, onEvent, logbook = null }) {
    this.key = key;
    this.voice = voice;
    this.onEvent = onEvent;
    this.logbook = logbook;
    this.url = `${origin.replace(/^http/, 'ws')}/v1/text-to-speech/${encodeURIComponent(voice)}/multi-stream-input`
      + `?model_id=${encodeURIComponent(model)}&output_format=${FORMAT}`;
    this.segments = new Map();
    this.contexts = new Map();
    this.count = 0;
    this.connection = null;
    this.closed = false;
    this.socket().catch(() => {});
  }

  segment() {
    const segment = new VoiceSegment(this, ++this.count);
    if (!this.closed && this.segments.size < SEGMENT_LIMIT) {
      this.segments.set(segment.id, segment);
      return segment;
    }
    segment.state = 'failed';
    const error = this.closed ? { code: 'tts_closed', message: '念字器已经关了' }
      : { code: 'tts_busy', message: `同时在念的段已经有 ${SEGMENT_LIMIT} 个，这一段念不了` };
    queueMicrotask(() => this.emit({ type: 'error', segment: segment.id, ...error }));
    return segment;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const segment of [...this.segments.values()]) {
      segment.state = 'stopped';
      this.release(segment);
    }
    const connection = this.connection;
    this.connection = null;
    connection?.then(socket => socket.close(), () => {});
  }

  socket() {
    if (!this.connection) {
      const connection = webSocket({ url: this.url, headers: { 'xi-api-key': this.key },
        timeoutMs: CONNECT_MS, maxBytes: MESSAGE_BYTES }).then(socket => this.attach(socket, connection));
      connection.catch(() => { if (this.connection === connection) this.connection = null; });
      this.connection = connection;
    }
    return this.connection;
  }

  attach(socket, connection) {
    let broken = null;
    socket.on('message', (data, binary) => this.receive(socket, data, binary));
    socket.on('error', error => { broken = error.message; });
    socket.on('close', (code, reason) => {
      if (this.connection === connection) this.connection = null;
      this.dropped(socket, String(reason || '') || broken || `连线被关了（${code}）`);
    });
    if (this.closed) socket.close();
    return socket;
  }

  pump(segment) {
    while (segment.live && !segment.current) {
      const item = segment.queue.shift();
      if (!item) {
        if (segment.state === 'ending') this.finish(segment);
        return;
      }
      const sentence = segment.sentences++;
      if (item.text) this.speak(segment, { ...item, sentence, context: `s${segment.id}-${sentence}`, socket: null });
      else this.emit({ type: 'sentence', segment: segment.id, sentence, ...item });
    }
  }

  speak(segment, current) {
    segment.current = current;
    this.contexts.set(current.context, segment);
    this.arm(segment);
    this.socket().then(socket => {
      if (segment.current !== current) return;
      current.socket = socket;
      segment.firstSentAt ??= Date.now();
      for (const message of [{ text: `${current.text} ` }, { flush: true }, { close_context: true }]) {
        socket.send(JSON.stringify({ context_id: current.context, ...message }));
      }
      this.emit({ type: 'sending', segment: segment.id, sentence: current.sentence });
    }, error => {
      if (segment.current === current) this.fail(segment, connectFailure(error));
    });
  }

  arm(segment) {
    clearTimeout(segment.timer);
    segment.timer = setTimeout(() => {
      if (segment.live) this.fail(segment, { code: 'tts_timeout', message: `ElevenLabs 念字断了：一句话 ${SENTENCE_MS / 1000} 秒没回声音` });
      else this.release(segment);
    }, SENTENCE_MS);
  }

  receive(socket, data, binary) {
    let message = null;
    if (!binary) try { message = JSON.parse(String(data)); } catch {}
    const final = message?.isFinal === true || message?.is_final === true;
    const segment = this.contexts.get(message?.contextId ?? message?.context_id);
    if (!message || typeof message !== 'object' || !('audio' in message || final)) {
      const failure = failureOf(null, reasonOf(message));
      for (const target of segment ? [segment] : [...this.segments.values()]) {
        if (target.live && target.current?.socket === socket) this.fail(target, failure, { contextOpen: true });
      }
      return;
    }
    const current = segment?.current;
    if (!current) return;
    if (segment.live && typeof message.audio === 'string' && message.audio) this.heardAudio(segment, current, message.audio);
    if (!final) return;
    if (!segment.live) {
      this.release(segment);
      return;
    }
    clearTimeout(segment.timer);
    this.contexts.delete(current.context);
    segment.current = null;
    this.emit({ type: 'sentence', segment: segment.id, sentence: current.sentence,
      text: current.text, start: current.start, end: current.end });
    this.pump(segment);
  }

  heardAudio(segment, current, audio) {
    this.arm(segment);
    if (!segment.heard) {
      segment.heard = true;
      this.logbook?.append({ level: 'info', kind: 'tts-first-audio',
        text: `segment ${segment.id} voice ${this.voice} first audio ${Date.now() - segment.firstSentAt}ms` });
    }
    this.emit({ type: 'audio', segment: segment.id, sentence: current.sentence, pcm: Buffer.from(audio, 'base64') });
  }

  dropped(socket, reason) {
    for (const segment of [...this.segments.values()]) {
      if (segment.current?.socket !== socket) continue;
      if (segment.live) this.fail(segment, failureOf(null, reason));
      else this.release(segment);
    }
  }

  stop(segment) {
    if (!segment.live) return;
    segment.state = 'stopped';
    segment.queue = [];
    if (!segment.current?.socket) this.release(segment);
  }

  finish(segment) {
    segment.state = 'done';
    this.release(segment);
    this.emit({ type: 'done', segment: segment.id });
  }

  // contextOpen：在念那句在 ElevenLabs 那头还开着，跟停一样等它的 isFinal（或 30 秒没回、连线断了）再让位。
  fail(segment, { code, message }, { contextOpen = false } = {}) {
    if (!segment.live) return;
    segment.state = 'failed';
    if (contextOpen) segment.queue = [];
    else this.release(segment);
    this.emit({ type: 'error', segment: segment.id, code, message: scrubSecrets(message, [this.key]).slice(0, ERROR_CHARS) });
  }

  release(segment) {
    clearTimeout(segment.timer);
    if (segment.current) this.contexts.delete(segment.current.context);
    segment.current = null;
    segment.queue = [];
    this.segments.delete(segment.id);
  }

  emit(event) { this.onEvent(event); }
}

module.exports = ElevenLabsSpeaker;
