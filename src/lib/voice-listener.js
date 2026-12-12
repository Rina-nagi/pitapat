'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { scrubSecrets } = require('./memory-vector-key');
const { IDLE_KILL_MS, TRANSCRIBE_TIMEOUT_MS } = require('./voice-tuning');

class VoiceListener {
  constructor({ settings, models, worker, modelDir, timers = {} } = {}) {
    this.settings = settings;
    this.models = models;
    this.worker = worker;
    this.modelDir = modelDir;
    this.setTimeout = timers.setTimeout || setTimeout;
    this.clearTimeout = timers.clearTimeout || clearTimeout;
    this.now = timers.now || Date.now;
    this.sessions = new Map();
    this.transcriptions = new Map();
    this.idleTimer = null;
    worker.on('speech_start', message => this.forward(message.id, message));
    worker.on('transcribing', message => this.transcribing(message));
    worker.on('sentence', message => this.sentence(message));
    worker.on('segment', message => this.segment(message));
    worker.on('session-error', message => this.sessionError(message));
    worker.on('worker-error', () => this.workerFailed());
    models.on('progress', status => {
      for (const session of this.sessions.values()) {
        if (!session.ready) this.emit(session, { type: 'status', ...status });
      }
    });
  }

  open({ onEvent } = {}) {
    if (typeof onEvent !== 'function') throw new TypeError('onEvent is required');
    const id = crypto.randomUUID();
    const { stt } = this.settings.read().settings;
    const session = {
      id, onEvent, online: stt === 'local' ? null : stt,
      ready: false, closed: false, onlineQueue: Promise.resolve(),
      secrets: new Set(this.settings.secrets()),
    };
    this.sessions.set(id, session);
    if (this.idleTimer) { this.clearTimeout(this.idleTimer); this.idleTimer = null; }
    void this.prepare(session);
    return { id, write: pcm => this.write(id, pcm), flush: () => this.flush(id), close: () => this.close(id) };
  }

  async prepare(session) {
    const vadOnly = Boolean(session.online);
    if (vadOnly) {
      const { provider, key } = this.settings.credentials(session.online);
      if (!key) { this.fail(session, 'no_key', `用 ${provider.name} 转文字要先填 key。`); return; }
    }
    if (!this.models.ready(vadOnly)) this.emit(session, { type: 'status', ...this.models.status(), state: 'downloading' });
    try {
      await this.models.ensure({ vadOnly });
      await this.openWorker(session);
    } catch (error) { this.fail(session, error.code || 'model_failed', error.message); }
  }

  async openWorker(session) {
    if (session.closed) return;
    try {
      await this.worker.open(session.id, {
        mode: session.online ? 'vad' : 'local',
        modelDir: this.modelDir,
        vadModel: path.join(this.modelDir, 'silero_vad.onnx'),
      });
      if (session.closed) { await this.worker.close(session.id); return; }
      session.ready = true;
      this.emit(session, { type: 'status', state: 'ready' });
    } catch (error) {
      this.fail(session, error.code || 'worker_failed', error.code === 'worker_start_timeout' ? '语音子进程启动超时。' : '语音子进程起不来，或模型载不进来。');
    }
  }

  write(id, pcm) {
    const session = this.sessions.get(id);
    if (!session || !session.ready || session.closed) return;
    if (!Buffer.isBuffer(pcm) || pcm.length % 2) throw new TypeError('audio must be 16-bit PCM');
    this.worker.write(id, pcm).catch(() => this.fail(session, 'audio_failed', '声音没有送进语音子进程。'));
  }

  flush(id) {
    const session = this.sessions.get(id);
    if (!session?.ready || session.closed) return;
    this.worker.flush(id).catch(() => this.fail(session, 'audio_failed', '声音没有送进语音子进程。'));
  }

  close(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    session.closed = true;
    this.sessions.delete(id);
    void this.worker.close(id);
    if (this.sessions.size === 0) this.armIdle();
  }

  armIdle() {
    if (this.idleTimer) this.clearTimeout(this.idleTimer);
    this.idleTimer = this.setTimeout(() => {
      this.idleTimer = null;
      void this.worker.stop();
    }, IDLE_KILL_MS);
    this.idleTimer?.unref?.();
  }

  emit(session, event) {
    if (session.closed) return;
    session.onEvent(scrubSecrets(event, [...session.secrets, ...this.settings.secrets()]));
  }

  forward(id, event) {
    const session = this.sessions.get(id);
    if (session) this.emit(session, event);
  }

  transcribing(message) {
    const key = `${message.id}:${message.utterance}`;
    const timer = this.setTimeout(() => {
      void this.worker.stop();
      this.workerFailed('transcribe_timeout', '语音转文字超过 20 秒没回来，这一路已关。');
    }, TRANSCRIBE_TIMEOUT_MS);
    this.transcriptions.set(key, timer);
  }

  completeTranscription(message) {
    const key = `${message.id}:${message.utterance}`;
    const timer = this.transcriptions.get(key);
    if (timer !== undefined) { this.clearTimeout(timer); this.transcriptions.delete(key); }
  }

  sentence(message) {
    this.completeTranscription(message);
    const session = this.sessions.get(message.id);
    if (!session) return;
    if (typeof message.text === 'string' && message.text.trim()) this.emit(session, message);
  }

  segment(message) {
    const session = this.sessions.get(message.id);
    if (!session) return;
    session.onlineQueue = session.onlineQueue.then(() => this.transcribeOnline(session, message));
  }

  async transcribeOnline(session, message) {
    if (session.closed) return;
    const { provider, region, key, model } = this.settings.credentials(session.online, 'stt');
    if (!key) {
      this.emit(session, { type: 'error', code: 'no_key', message: `${provider.name} 的 key 已经不在了，这一句没转成。` });
      return;
    }
    session.secrets.add(key);
    const started = this.now();
    try {
      const text = await provider.transcribe({ key, region, model, pcm: message.pcm });
      if (session.closed || !text.trim()) return;
      this.emit(session, {
        type: 'sentence', id: session.id, text: text.trim(),
        startMs: message.startMs, endMs: message.endMs,
        transcribeMs: this.now() - started, engine: provider.id,
      });
    } catch (error) {
      this.emit(session, {
        type: 'error', code: error.code || 'stt_failed',
        message: error.message || `${provider.name} 没把这一句转回来。`,
      });
    }
  }

  sessionError(message) {
    this.completeTranscription(message);
    const session = this.sessions.get(message.id);
    if (!session) return;
    const ended = message.utterance === undefined;
    this.emit(session, {
      type: 'error', code: message.code || 'voice_error',
      message: message.message || '这一句没转成。', ...(ended ? { ended } : {}),
    });
    if (ended) this.close(session.id);
  }

  fail(session, code, message) {
    if (session.closed) return;
    this.emit(session, { type: 'error', code, message, ended: true });
    this.close(session.id);
  }

  workerFailed(code = 'worker_crashed', message = '语音子进程断了，这一路已关。') {
    for (const timer of this.transcriptions.values()) this.clearTimeout(timer);
    this.transcriptions.clear();
    const sessions = [...this.sessions.values()];
    for (const session of sessions) {
      this.emit(session, { type: 'error', code, message, ended: true });
      this.close(session.id);
    }
  }
}

module.exports = VoiceListener;