'use strict';

const outboundRequest = require('./outbound-request');
const MiniMaxVoices = require('./minimax-voices');
const MiniMaxSpeaker = require('./minimax-speaker');

const NAME = 'MiniMax';
const REGIONS = [{ id: 'cn', name: '国内版' }, { id: 'intl', name: '国际版' }];
const ORIGINS = { cn: 'https://api.minimax.cn', intl: 'https://api.minimax.io' };
const TIMEOUT_MS = 20000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const UNAUTHORIZED = new Set([1004, 2049]);
const SAMPLE_RATE = 16000;
const CATALOG = {
  stt: { default: 'asr-1.0', options: [{ id: 'asr-1.0', name: 'ASR 1.0' }] },
  tts: {
    default: 'speech-2.8-turbo',
    options: [
      { id: 'speech-2.8-turbo', name: 'Speech-2.8 Turbo' }, { id: 'speech-2.8-hd', name: 'Speech-2.8 HD' },
      { id: 'speech-2.6-turbo', name: 'Speech-2.6 Turbo' }, { id: 'speech-2.6-hd', name: 'Speech-2.6 HD' },
      { id: 'speech-02-turbo', name: 'Speech-02 Turbo' }, { id: 'speech-02-hd', name: 'Speech-02 HD' },
      { id: 'speech-01-turbo', name: 'Speech-01 Turbo' }, { id: 'speech-01-hd', name: 'Speech-01 HD' },
    ],
  },
};

function failure(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function upstreamFailure(error) {
  if (error?.code === 'timeout') return failure('stt_timeout', `${NAME} 超时了，这一句没转成。`);
  if (error?.code === 'unreachable') return failure('stt_unreachable', `连不上 ${NAME}，这一句没转成。`);
  return failure('stt_failed', `${NAME} 没把这一句转回来。`);
}

// MiniMax 转字不收裸 PCM，要带容器：16k 单声道 16 位小端包成 44 字节头的 WAV。
function wav(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

class MiniMax {
  constructor({ origins = ORIGINS, request = outboundRequest } = {}) {
    this.id = 'minimax';
    this.name = NAME;
    this.canTranscribe = true;
    this.canSpeak = true;
    this.regions = REGIONS;
    this.catalog = CATALOG;
    this.origins = origins;
    this.request = request;
    this.voices = new MiniMaxVoices({ request });
  }

  origin(region) { return this.origins[region]; }

  // 列系统声音只读、不念字不转字；这类接口 key 不对 HTTP 照样回 200，要看 base_resp。
  async validate({ key, region }) {
    let response, text;
    try {
      response = await this.request({
        url: `${this.origin(region)}/v1/get_voice`, method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ voice_type: 'system' }), timeoutMs: TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES,
      });
      text = await response.text();
    } catch (error) {
      return { ok: false, kind: error?.code === 'timeout' ? 'timeout' : 'unreachable' };
    }
    let code;
    try { code = JSON.parse(text)?.base_resp?.status_code; } catch {}
    if (response.status === 401 || UNAUTHORIZED.has(code)) return { ok: false, kind: 'unauthorized', status: response.status };
    if (response.status === 200 && code === 0) return { ok: true };
    return { ok: false, kind: 'upstream', status: response.status };
  }

  async transcribe({ key, region, model, pcm }) {
    const form = new FormData();
    form.set('model', model);
    form.set('file', new Blob([wav(pcm)], { type: 'audio/wav' }), 'audio.wav');
    let response, text;
    try {
      response = await this.request({
        url: `${this.origin(region)}/v1/speech_to_text`, method: 'POST', headers: { Authorization: `Bearer ${key}` },
        body: form, timeoutMs: TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES,
      });
      text = await response.text();
    } catch (error) {
      throw upstreamFailure(error);
    }
    const status = response.status;
    if (status === 401) throw failure('stt_unauthorized', `${NAME} key 不对，这一句没转成。`, { upstreamStatus: status });
    if (status === 402) throw failure('stt_quota', `${NAME} 余额不够，这一句没转成。`, { upstreamStatus: status });
    if (status === 429) throw failure('stt_rate_limited', `${NAME} 限流了，这一句没转成。`, { upstreamStatus: status });
    if (status !== 200) throw failure('stt_failed', `${NAME} 没把这一句转回来。`, { upstreamStatus: status });
    let body;
    try { body = JSON.parse(text); } catch { body = null; }
    if (typeof body?.text !== 'string') throw failure('stt_bad_response', `${NAME} 回来的字不认得。`);
    return body.text;
  }

  verifyVoice({ key, region, id }) { return this.voices.verify(this.origin(region), key, id); }

  chooseVoice({ key, region }) { return this.voices.choose(this.origin(region), key); }

  openSpeaker({ key, region, voice, model, onEvent, logbook }) {
    return new MiniMaxSpeaker({ key, voice, model, origin: this.origin(region), onEvent, logbook });
  }
}

module.exports = MiniMax;
