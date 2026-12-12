'use strict';

const outboundRequest = require('./outbound-request');
const ElevenLabsVoices = require('./elevenlabs-voices');
const ElevenLabsSpeaker = require('./elevenlabs-speaker');

const ORIGIN = 'https://api.elevenlabs.io';
const NAME = 'ElevenLabs';
const TIMEOUT_MS = 20000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
// 只列我们走的那两条路走得通的：转文字是整句 POST，念字是多段 WebSocket（multi-stream-input）。
const CATALOG = {
  stt: { default: 'scribe_v3', options: [{ id: 'scribe_v3', name: 'Scribe v3' }, { id: 'scribe_v2', name: 'Scribe v2' }] },
  tts: {
    default: 'eleven_flash_v2_5',
    options: [{ id: 'eleven_flash_v2_5', name: 'Eleven Flash v2.5' }, { id: 'eleven_multilingual_v2', name: 'Eleven Multilingual v2' }],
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

class ElevenLabs {
  constructor({ origin = ORIGIN, request = outboundRequest } = {}) {
    this.id = 'elevenlabs';
    this.name = NAME;
    this.canTranscribe = true;
    this.canSpeak = true;
    this.regions = null;
    this.catalog = CATALOG;
    this.origin = origin;
    this.request = request;
    this.voices = new ElevenLabsVoices({ origin, request });
  }

  async validate({ key }) {
    try {
      const response = await this.request({
        url: `${this.origin}/v1/models`, method: 'GET', headers: { 'xi-api-key': key },
        timeoutMs: TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES,
      });
      await response.close();
      if (response.status === 200) return { ok: true };
      if (response.status === 401) return { ok: false, kind: 'unauthorized', status: 401 };
      return { ok: false, kind: 'upstream', status: response.status };
    } catch (error) {
      return { ok: false, kind: error?.code === 'timeout' ? 'timeout' : 'unreachable' };
    }
  }

  async transcribe({ key, model, pcm }) {
    const form = new FormData();
    form.set('file', new Blob([pcm], { type: 'application/octet-stream' }), 'audio.pcm');
    form.set('model_id', model);
    form.set('file_format', 'pcm_s16le_16');
    let response, text;
    try {
      response = await this.request({
        url: `${this.origin}/v1/speech-to-text`, method: 'POST', headers: { 'xi-api-key': key },
        body: form, timeoutMs: TIMEOUT_MS, maxBytes: MAX_RESPONSE_BYTES,
      });
      text = await response.text();
      await response.close();
    } catch (error) {
      throw upstreamFailure(error);
    }
    if (response.status === 401) throw failure('stt_unauthorized', `${NAME} key 不对，这一句没转成。`, { upstreamStatus: 401 });
    if (response.status !== 200) throw failure('stt_failed', `${NAME} 没把这一句转回来。`, { upstreamStatus: response.status });
    let body;
    try { body = JSON.parse(text); } catch { body = null; }
    if (typeof body?.text !== 'string') throw failure('stt_bad_response', `${NAME} 回来的字不认得。`);
    return body.text;
  }

  verifyVoice({ key, id }) { return this.voices.verify(key, id); }

  chooseVoice({ key }) { return this.voices.choose(key); }

  openSpeaker({ key, voice, model, onEvent, logbook }) {
    return new ElevenLabsSpeaker({ key, voice, model, origin: this.origin, onEvent, logbook });
  }
}

module.exports = ElevenLabs;
