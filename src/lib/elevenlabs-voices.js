'use strict';

const outboundRequest = require('./outbound-request');

const OWN_CATEGORIES = new Set(['cloned', 'generated', 'professional']);
const REQUEST_MS = 10000;
const RESPONSE_BYTES = 1024 * 1024;

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

class ElevenLabsVoices {
  constructor({ origin, request = outboundRequest }) {
    this.request = request;
    this.origin = origin;
  }

  async get(key, route) {
    try {
      const response = await this.request({ url: this.origin + route,
        headers: { 'xi-api-key': key }, timeoutMs: REQUEST_MS, maxBytes: RESPONSE_BYTES, redirect: 'error' });
      const text = await response.text();
      try { return { status: response.status, body: JSON.parse(text) }; }
      catch { return { status: response.status, body: null }; }
    } catch {
      return { status: 0, body: null };
    }
  }

  async verify(key, id) {
    const { status, body } = await this.get(key, `/v1/voices/${encodeURIComponent(id)}`);
    if (status === 401) throw failure('tts_unauthorized', 'ElevenLabs key 不对，没设');
    if (status >= 400 && status < 500) throw failure('tts_voice_unavailable', '这把 key 的账号里没有这个声音，没设');
    if (status !== 200 || typeof body?.name !== 'string' || !body.name.trim()) throw failure('tts_upstream', 'ElevenLabs 没调通，没设');
    return { id, name: body.name };
  }

  async choose(key) {
    const { status, body } = await this.get(key, '/v2/voices?page_size=100');
    if (status === 401) throw failure('tts_unauthorized', 'ElevenLabs key 不对，念不了');
    if (status !== 200 || !Array.isArray(body?.voices)) throw failure('tts_upstream', 'ElevenLabs 声音清单没读出来，念不了');
    const voices = body.voices.filter(voice => typeof voice?.voice_id === 'string' && voice.voice_id.trim());
    const chosen = voices.find(voice => OWN_CATEGORIES.has(voice.category))
      || voices.find(voice => voice.category === 'premade') || voices[0];
    if (!chosen) throw failure('tts_no_voices', 'ElevenLabs 账号里一个声音都没有，念不了');
    return chosen.voice_id;
  }
}

module.exports = ElevenLabsVoices;
