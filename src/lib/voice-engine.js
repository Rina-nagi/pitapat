'use strict';

const {
  SAMPLE_RATE, VAD_WINDOW_SAMPLES, PRE_ROLL_MS, SHORT_SPEECH_MS,
  SHORT_SILENCE_MS, LONG_SILENCE_MS, MAX_SENTENCE_MS,
} = require('./voice-tuning');

const PRE_ROLL_SAMPLES = SAMPLE_RATE * PRE_ROLL_MS / 1000;
const MAX_SENTENCE_SAMPLES = SAMPLE_RATE * MAX_SENTENCE_MS / 1000;

function pcmToFloat(pcm) {
  if (!Buffer.isBuffer(pcm) || pcm.length % 2) throw new TypeError('audio must be 16-bit PCM');
  const samples = new Float32Array(pcm.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
  return samples;
}

function join(chunks) {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const samples = new Float32Array(length);
  let offset = 0;
  for (const chunk of chunks) { samples.set(chunk, offset); offset += chunk.length; }
  return samples;
}

class VoiceEngine {
  constructor({ native, emit }) {
    if (!native || typeof emit !== 'function') throw new TypeError('native and emit are required');
    this.native = native;
    this.emit = emit;
    this.sessions = new Map();
    this.recognizerPromise = null;
  }

  async open(id, config) {
    if (this.sessions.has(id)) return;
    let session;
    try {
      session = {
        id, mode: config.mode, vad: null,
        received: 0, remainder: new Float32Array(0), speech: null,
        ring: new Float32Array(PRE_ROLL_SAMPLES), ringAt: 0, ringCount: 0,
        utterance: 0, decodeQueue: Promise.resolve(),
      };
      this.sessions.set(id, session);
      if (config.mode === 'local') await this.recognizer(config);
      if (this.sessions.get(id) !== session) return;
      session.vad = this.native.createVad(config.vadModel);
      this.emit({ type: 'opened', id });
    } catch {
      if (this.sessions.get(id) !== session) return;
      this.sessions.delete(id);
      this.emit({ type: 'error', id, code: 'model_load_failed', message: '本地语音模型载不进来。' });
    }
  }

  recognizer(config) {
    if (!this.recognizerPromise) {
      this.recognizerPromise = this.native.createRecognizer(config).catch((error) => {
        this.recognizerPromise = null;
        throw error;
      });
    }
    return this.recognizerPromise;
  }

  write(id, pcm) {
    const session = this.sessions.get(id);
    if (!session?.vad) return;
    const incoming = pcmToFloat(pcm);
    const samples = new Float32Array(session.remainder.length + incoming.length);
    samples.set(session.remainder);
    samples.set(incoming, session.remainder.length);
    let offset = 0;
    while (offset + VAD_WINDOW_SAMPLES <= samples.length) {
      const window = samples.subarray(offset, offset + VAD_WINDOW_SAMPLES);
      const start = session.received;
      session.received += VAD_WINDOW_SAMPLES;
      this.acceptWindow(session, window, start);
      offset += VAD_WINDOW_SAMPLES;
    }
    session.remainder = samples.slice(offset);
  }

  acceptWindow(session, window, start) {
    const end = start + window.length;
    session.vad.acceptWaveform(window);
    if (session.vad.isDetected()) this.speechWindow(session, window, start, end);
    else this.silenceWindow(session, window, end);
    this.cutAtLimit(session, window, start, end);
    while (!session.vad.isEmpty()) session.vad.pop();
    this.pushRing(session, window);
  }

  cutAtLimit(session, window, start, end) {
    const speech = session.speech;
    if (!speech || end - speech.speechStart < MAX_SENTENCE_SAMPLES) return;
    const cut = speech.speechStart + MAX_SENTENCE_SAMPLES;
    this.finish(session, cut, cut);
    session.speech = {
      startSample: cut, speechStart: cut, lastSpeech: Math.max(cut, speech.lastSpeech),
      chunks: [new Float32Array(window.subarray(cut - start))],
    };
  }

  speechWindow(session, window, start, end) {
    if (!session.speech) {
      const pre = this.preRoll(session);
      session.speech = {
        startSample: start - pre.length, speechStart: start,
        lastSpeech: end, chunks: [pre, new Float32Array(window)],
      };
      this.emit({ type: 'speech_start', id: session.id, startMs: session.speech.startSample * 1000 / SAMPLE_RATE });
      return;
    }
    session.speech.chunks.push(new Float32Array(window));
    session.speech.lastSpeech = end;
  }

  silenceWindow(session, window, end) {
    const speech = session.speech;
    if (!speech) return;
    speech.chunks.push(new Float32Array(window));
    const silenceMs = (end - speech.lastSpeech) * 1000 / SAMPLE_RATE;
    const spokenMs = (speech.lastSpeech - speech.speechStart) * 1000 / SAMPLE_RATE;
    const needed = spokenMs < SHORT_SPEECH_MS ? SHORT_SILENCE_MS : LONG_SILENCE_MS;
    if (silenceMs >= needed) {
      if (speech.lastSpeech > speech.speechStart) this.finish(session, speech.lastSpeech, end);
      else session.speech = null;
      session.vad.reset();
    }
  }

  // 声音不会再来了（连接断了）：没判完的那段照停顿够长那样收尾。
  flush(id) {
    const session = this.sessions.get(id);
    const speech = session?.speech;
    if (!speech) return;
    if (speech.lastSpeech > speech.speechStart) this.finish(session, speech.lastSpeech, session.received);
    else session.speech = null;
    session.vad.reset();
  }

  finish(session, endSample, pcmEndSample) {
    const speech = session.speech;
    if (!speech) return;
    const samples = join(speech.chunks);
    const wanted = Math.max(0, Math.min(samples.length, pcmEndSample - speech.startSample));
    const pcm = Buffer.alloc(wanted * 2);
    for (let i = 0; i < wanted; i++) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), i * 2);
    const event = {
      id: session.id, utterance: ++session.utterance,
      startMs: Math.round(speech.startSample * 1000 / SAMPLE_RATE),
      endMs: Math.round(endSample * 1000 / SAMPLE_RATE),
    };
    session.speech = null;
    if (session.mode === 'vad') {
      this.emit({ type: 'segment', ...event, pcm });
      return;
    }
    this.emit({ type: 'transcribing', ...event });
    session.decodeQueue = session.decodeQueue.then(() => this.transcribe(session, event, samples.slice(0, wanted)));
  }

  async transcribe(session, event, samples) {
    const started = Date.now();
    try {
      const recognizer = await this.recognizerPromise;
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
      const result = await recognizer.decodeAsync(stream);
      const text = this.sessions.has(session.id) && typeof result?.text === 'string' ? result.text.trim() : '';
      this.emit({
        type: 'sentence', ...event, text,
        transcribeMs: Date.now() - started, engine: 'local',
      });
    } catch {
      this.emit({ type: 'error', ...event, code: 'transcribe_failed', message: '这一句没转成。' });
    }
  }

  preRoll(session) {
    const out = new Float32Array(session.ringCount);
    if (session.ringCount < session.ring.length) {
      out.set(session.ring.subarray(0, session.ringCount));
      return out;
    }
    out.set(session.ring.subarray(session.ringAt));
    out.set(session.ring.subarray(0, session.ringAt), session.ring.length - session.ringAt);
    return out;
  }

  pushRing(session, window) {
    for (const sample of window) {
      session.ring[session.ringAt] = sample;
      session.ringAt = (session.ringAt + 1) % session.ring.length;
      if (session.ringCount < session.ring.length) session.ringCount++;
    }
  }

  close(id) {
    this.sessions.delete(id);
  }
}

module.exports = VoiceEngine;