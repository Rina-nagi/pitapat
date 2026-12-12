const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const VoiceSettings = require('../src/lib/voice-settings');

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const settle = () => new Promise(resolve => setImmediate(resolve));
function pcm(ms, value = 1000) {
  const out = Buffer.alloc(Math.round(ms * 16) * 2);
  for (let i = 0; i < out.length; i += 2) out.writeInt16LE(value, i);
  return out;
}
function modelFiles(bytes = Buffer.from('model fixture')) {
  return ['model.int8.onnx', 'tokens.txt', 'silero_vad.onnx'].map(name => ({
    name, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    sources: [{ name: 'first', url: 'http://127.0.0.1/first' }, { name: 'second', url: 'http://127.0.0.1/second' }],
  }));
}
class Worker extends EventEmitter {
  constructor() { super(); this.opens = []; this.audio = []; this.closes = []; this.stops = 0; }
  async open(id, config) { this.opens.push({ id, config }); }
  async write(id, bytes) { this.audio.push({ id, bytes }); }
  async close(id) { this.closes.push(id); }
  async stop() { this.stops++; }
}
class Models extends EventEmitter {
  constructor() { super(); this.available = true; this.calls = 0; }
  ready() { return this.available; }
  status() { return { state: this.available ? 'ready' : 'missing', downloaded: 0, total: 100 }; }
  async ensure() { this.calls++; if (!this.available) await this.waiting; return this.status(); }
}
// 测试里的假服务商：默认分东区、西区两个地区，会转字也会念字，各有两个型号；记下每次被调时拿到的 key、地区和型号。
class FakeProvider {
  constructor({ id = 'fake', name = '假服务商', canTranscribe = true, canSpeak = true,
    regions = [{ id: 'east', name: '东区' }, { id: 'west', name: '西区' }] } = {}) {
    Object.assign(this, { id, name, canTranscribe, canSpeak, regions });
    this.catalog = {
      ...(canTranscribe ? { stt: { default: 'ear-1', options: [{ id: 'ear-1', name: '耳朵一号' }, { id: 'ear-2', name: '耳朵二号' }] } } : {}),
      ...(canSpeak ? { tts: { default: 'mouth-1', options: [{ id: 'mouth-1', name: '嘴巴一号' }, { id: 'mouth-2', name: '嘴巴二号' }] } } : {}),
    };
    this.calls = [];
  }
  async validate({ key, region }) {
    this.calls.push({ step: 'validate', key, region });
    return key.startsWith('bad') ? { ok: false, kind: 'unauthorized', status: 401 } : { ok: true };
  }
  async transcribe({ key, region, model }) { this.calls.push({ step: 'transcribe', key, region, model }); return `${region}一句`; }
  async verifyVoice({ key, region, id }) {
    this.calls.push({ step: 'verifyVoice', key, region, id });
    if (id === 'missing') throw Object.assign(new Error(`${this.name} 账号里没有这个声音，没设`), { code: 'tts_voice_unavailable' });
    return { id, name: `声音 ${id}` };
  }
  async chooseVoice({ key, region }) { this.calls.push({ step: 'chooseVoice', key, region }); return `${region}-默认`; }
  openSpeaker({ key, region, voice, model, onEvent }) {
    this.calls.push({ step: 'openSpeaker', key, region, voice, model });
    return { key, region, voice, model, onEvent, close() {} };
  }
}
function settings(t, providers = [new FakeProvider()]) {
  return new VoiceSettings({ file: path.join(directory(t), 'voice-settings.json'), providers });
}
module.exports = { directory, settle, pcm, modelFiles, Worker, Models, FakeProvider, settings };
