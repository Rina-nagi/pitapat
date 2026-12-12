'use strict';

const outboundRequest = require('./outbound-request');

const UNAUTHORIZED = new Set([1004, 2049]);
const REQUEST_MS = 10000;
const RESPONSE_BYTES = 1024 * 1024;

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

const usable = voice => typeof voice?.voice_id === 'string' && voice.voice_id.trim();
const listOf = value => (Array.isArray(value) ? value.filter(usable) : []);

class MiniMaxVoices {
  constructor({ request = outboundRequest }) {
    this.request = request;
  }

  // 回 { ok, unauthorized, system, own }：own 是克隆的和造的；刚克隆、刚造还没念过一次的，MiniMax 这里查不到。
  async list(origin, key) {
    let status = 0, body = null;
    try {
      const response = await this.request({ url: `${origin}/v1/get_voice`, method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ voice_type: 'all' }), timeoutMs: REQUEST_MS, maxBytes: RESPONSE_BYTES, redirect: 'error' });
      status = response.status;
      const text = await response.text();
      try { body = JSON.parse(text); } catch {}
    } catch {}
    const code = body?.base_resp?.status_code;
    if (status === 401 || UNAUTHORIZED.has(code)) return { ok: false, unauthorized: true };
    if (status !== 200 || code !== 0) return { ok: false, unauthorized: false };
    return { ok: true, system: listOf(body.system_voice), own: [...listOf(body.voice_cloning), ...listOf(body.voice_generation)] };
  }

  async verify(origin, key, id) {
    const voices = await this.list(origin, key);
    if (voices.unauthorized) throw failure('tts_unauthorized', 'MiniMax key 不对，没设');
    if (!voices.ok) throw failure('tts_upstream', 'MiniMax 没调通，没设');
    const found = [...voices.system, ...voices.own].find(voice => voice.voice_id === id);
    if (!found) throw failure('tts_voice_unavailable', '这把 key 的账号里没有这个声音（刚克隆或刚造的要先用它念过一次才查得到），没设');
    const name = typeof found.voice_name === 'string' && found.voice_name.trim() ? found.voice_name : id;
    return { id, name };
  }

  async choose(origin, key) {
    const voices = await this.list(origin, key);
    if (voices.unauthorized) throw failure('tts_unauthorized', 'MiniMax key 不对，念不了');
    if (!voices.ok) throw failure('tts_upstream', 'MiniMax 声音清单没读出来，念不了');
    const chosen = voices.own[0] || voices.system[0];
    if (!chosen) throw failure('tts_no_voices', 'MiniMax 账号里一个声音都没有，念不了');
    return chosen.voice_id;
  }
}

module.exports = MiniMaxVoices;
