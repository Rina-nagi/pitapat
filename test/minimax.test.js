'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const VoiceService = require('../src/lib/voice-service');
const MiniMax = require('../src/lib/minimax');
const outbound = require('../src/lib/outbound-request');
const createVoiceRouter = require('../src/routes/voice');
const { directory, pcm } = require('./voice-fixture.cjs');
const { fakeMiniMax } = require('./fake-minimax');

const KEY = ['fake', 'minimax', 'secret', '1534'].join('-');

async function deadOrigin() {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await new Promise(resolve => server.close(resolve));
  return origin;
}

async function listen(t, app) {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

// 国内版、国际版各一个假 MiniMax；minimax 按地区连各自那个。
async function rig(t, { origins, request } = {}) {
  const cn = await fakeMiniMax();
  const intl = await fakeMiniMax();
  t.after(async () => { await cn.close(); await intl.close(); });
  const minimax = new MiniMax({ origins: origins || { cn: cn.origin, intl: intl.origin }, ...(request ? { request } : {}) });
  const workspaces = [{ id: 'x' }];
  const rosterStore = { get workspaces() { return workspaces; }, roster: [],
    commitRoster(_roster, next) { workspaces.splice(0, workspaces.length, ...next); } };
  const service = new VoiceService({ tokenFile: path.join(directory(t), 'token.json'), rosterStore,
    manager: { get: () => ({ workspace: 'x' }) }, providers: [minimax] });
  t.after(() => service.worker.hostProcess.removeListener('exit', service.worker.onHostExit));
  const app = express();
  app.use(express.json());
  app.use(createVoiceRouter({ voice: service, requireToken: (_req, _res, next) => next() }));
  const base = await listen(t, app);
  const call = async (method, route, body) => {
    const response = await fetch(base + route, { method, headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, json: JSON.parse(text) };
  };
  const storeKey = (region, apiKey = KEY) => call('PUT', '/api/voice/providers/minimax/key', { apiKey, region });
  return { cn, intl, minimax, service, workspaces, call, storeKey };
}

const entry = json => json.providers.find(provider => provider.id === 'minimax');

test('描述：官方名 MiniMax，会转字会念字，国内版、国际版两个地区，型号表只列我们那条路走得通的；注册表里有它', () => {
  const minimax = new MiniMax();
  assert.deepEqual({ id: minimax.id, name: minimax.name, canTranscribe: minimax.canTranscribe, canSpeak: minimax.canSpeak, regions: minimax.regions },
    { id: 'minimax', name: 'MiniMax', canTranscribe: true, canSpeak: true, regions: [{ id: 'cn', name: '国内版' }, { id: 'intl', name: '国际版' }] });
  const ids = kind => minimax.catalog[kind].options.map(option => option.id);
  assert.deepEqual([minimax.catalog.stt.default, ids('stt')], ['asr-1.0', ['asr-1.0']]);
  assert.deepEqual([minimax.catalog.tts.default, ids('tts')], ['speech-2.8-turbo', ['speech-2.8-turbo', 'speech-2.8-hd', 'speech-2.6-turbo', 'speech-2.6-hd',
    'speech-02-turbo', 'speech-02-hd', 'speech-01-turbo', 'speech-01-hd']]);
  assert.ok(require('../src/lib/voice-providers')().some(provider => provider instanceof MiniMax));
});

test('不注入地址：国内版的请求只发去 api.minimax.cn、国际版只发去 api.minimax.io，key 只在 Authorization 头里', async () => {
  const sent = [];
  const minimax = new MiniMax({ request: async options => {
    sent.push({ url: options.url, auth: options.headers.Authorization });
    const body = { text: '开饭时间', system_voice: [{ voice_id: 'v1', voice_name: '晚风' }], base_resp: { status_code: 0 } };
    return { status: 200, close: async () => {}, text: async () => JSON.stringify(body) };
  } });
  for (const region of ['cn', 'intl']) {
    assert.deepEqual(await minimax.validate({ key: KEY, region }), { ok: true });
    assert.equal(await minimax.transcribe({ key: KEY, region, pcm: pcm(100) }), '开饭时间');
    await minimax.verifyVoice({ key: KEY, region, id: 'v1' });
    await minimax.chooseVoice({ key: KEY, region });
  }
  assert.deepEqual(sent.map(item => new URL(item.url).origin),
    [...Array(4).fill('https://api.minimax.cn'), ...Array(4).fill('https://api.minimax.io')]);
  assert.ok(sent.every(item => item.auth === `Bearer ${KEY}` && !item.url.includes(KEY)));
});

for (const region of ['cn', 'intl']) {
  test(`验 key（${region}）：拿 key 去这个地区列系统声音，status_code 0 ⇒ 存进这个地区、选中它；另一个地区一个请求都没收到`, async t => {
    const r = await rig(t);
    const [mine, other] = region === 'cn' ? [r.cn, r.intl] : [r.intl, r.cn];
    const put = await r.storeKey(region);
    assert.equal(put.status, 200);
    assert.deepEqual(mine.state.rest.map(({ path: route, method, auth, bytes }) => ({ route, method, auth, body: JSON.parse(String(bytes)) })),
      [{ route: '/v1/get_voice', method: 'POST', auth: `Bearer ${KEY}`, body: { voice_type: 'system' } }]);
    assert.deepEqual(other.state.rest, []);
    assert.equal(entry(put.json).region, region);
    assert.equal(r.service.settings.credentials('minimax').key, KEY);
    assert.equal(put.text.includes(KEY), false);
  });
}

for (const code of [1004, 2049]) {
  test(`验 key：HTTP 200 但 status_code ${code} ⇒ 422「key 不对」、什么都没存`, async t => {
    const r = await rig(t);
    r.cn.state.code = code;
    const put = await r.storeKey('cn');
    assert.equal(put.status, 422);
    assert.deepEqual({ code: put.json.code, error: put.json.error }, { code: 'key_unauthorized', error: 'key 不对，没有保存。' });
    assert.equal(entry((await r.call('GET', '/api/voice/settings')).json).hasKey, false);
    assert.equal(r.service.settings.credentials('minimax').key, null);
  });
}

test('验 key：5xx ⇒「没调通」；不回 ⇒「超时」；连不上 ⇒「连不上」；三句都带 MiniMax、都没存', async t => {
  const dead = await deadOrigin();
  const r = await rig(t, { request: options => outbound({ ...options, timeoutMs: 300 }) });
  r.cn.state.status = 502;
  const upstream = await r.storeKey('cn');
  r.cn.state.status = 200;
  r.cn.state.hang = true;
  const timeout = await r.storeKey('cn');
  r.minimax.origins = { cn: dead, intl: dead };
  const unreachable = await r.storeKey('cn');
  assert.deepEqual([upstream, timeout, unreachable].map(({ status, json }) => [status, json.code, json.error]), [
    [422, 'key_upstream', 'MiniMax 没调通，没有保存。'],
    [422, 'key_timeout', 'MiniMax 超时了，没有保存。'],
    [422, 'key_unreachable', '连不上 MiniMax，没有保存。'],
  ]);
  assert.equal(r.service.settings.credentials('minimax').key, null);
});

test('GET 的 hasKey 只看选中那个地区：选中国内版、国内版没 key、国际版有 key ⇒ 这家 false、地区清单里国际版 true', async t => {
  const r = await rig(t);
  assert.equal((await r.storeKey('intl')).status, 200);
  assert.equal((await r.storeKey('cn')).status, 200);
  const removed = await r.call('DELETE', '/api/voice/providers/minimax/key?region=cn');
  assert.equal(removed.status, 200);
  const got = entry((await r.call('GET', '/api/voice/settings')).json);
  assert.equal(got.region, 'cn');
  assert.equal(got.hasKey, false);
  assert.deepEqual(got.regions, [{ id: 'cn', name: '国内版', hasKey: false }, { id: 'intl', name: '国际版', hasKey: true }]);
});

test('转字：整句 PCM 包成 16k 单声道 16 位的 WAV、multipart 送 asr-1.0，回的字原样回；不带语言', async t => {
  const r = await rig(t);
  const audio = pcm(320, 1234);
  assert.equal(await r.minimax.transcribe({ key: KEY, region: 'intl', model: 'asr-1.0', pcm: audio }), '开饭时间');
  assert.deepEqual(r.cn.state.rest, []);
  const [seen] = r.intl.state.rest;
  assert.equal(seen.path, '/v1/speech_to_text');
  assert.equal(seen.method, 'POST');
  assert.equal(seen.auth, `Bearer ${KEY}`);
  assert.equal(seen.headers.language, undefined);
  const form = await new Response(seen.bytes, { headers: { 'content-type': seen.headers['content-type'] } }).formData();
  assert.equal(form.get('model'), 'asr-1.0');
  const file = Buffer.from(await form.get('file').arrayBuffer());
  assert.equal(form.get('file').name, 'audio.wav');
  assert.deepEqual({
    riff: file.toString('ascii', 0, 4), size: file.readUInt32LE(4), wave: file.toString('ascii', 8, 12),
    fmt: file.toString('ascii', 12, 16), fmtSize: file.readUInt32LE(16), format: file.readUInt16LE(20),
    channels: file.readUInt16LE(22), rate: file.readUInt32LE(24), byteRate: file.readUInt32LE(28),
    blockAlign: file.readUInt16LE(32), bits: file.readUInt16LE(34), data: file.toString('ascii', 36, 40), dataSize: file.readUInt32LE(40),
  }, {
    riff: 'RIFF', size: 36 + audio.length, wave: 'WAVE', fmt: 'fmt ', fmtSize: 16, format: 1,
    channels: 1, rate: 16000, byteRate: 32000, blockAlign: 2, bits: 16, data: 'data', dataSize: audio.length,
  });
  assert.equal(file.length, 44 + audio.length);
  assert.deepEqual(file.subarray(44), audio);
});

test('转字出错各回一句人话：401 key 不对、402 余额不够、429 限流、别的码和不是 JSON 的都是没转成', async t => {
  const r = await rig(t);
  const cases = [
    [{ status: 401, body: JSON.stringify({ type: 'error', error: { type: 'authorized_error', message: `login fail ${KEY} (1004)` } }) },
      { code: 'stt_unauthorized', message: 'MiniMax key 不对，这一句没转成。' }],
    [{ status: 402, body: JSON.stringify({ type: 'error', error: { type: 'insufficient_balance_error' } }) },
      { code: 'stt_quota', message: 'MiniMax 余额不够，这一句没转成。' }],
    [{ status: 429, body: JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }) },
      { code: 'stt_rate_limited', message: 'MiniMax 限流了，这一句没转成。' }],
    [{ status: 500, body: '{}' }, { code: 'stt_failed', message: 'MiniMax 没把这一句转回来。' }],
    [{ status: 403, body: '{}' }, { code: 'stt_failed', message: 'MiniMax 没把这一句转回来。' }],
    [{ status: 200, body: '<html>nope</html>' }, { code: 'stt_bad_response', message: 'MiniMax 回来的字不认得。' }],
  ];
  for (const [reply, expected] of cases) {
    r.cn.state.stt = reply;
    await assert.rejects(r.minimax.transcribe({ key: KEY, region: 'cn', pcm: pcm(100) }), error => {
      assert.deepEqual({ code: error.code, message: error.message }, expected);
      assert.equal(JSON.stringify(error).includes(KEY), false);
      return true;
    }, String(reply.status));
  }
});

test('转字：不回 ⇒ 超时；连不上 ⇒ 连不上', async t => {
  const dead = await deadOrigin();
  const r = await rig(t, { request: options => outbound({ ...options, timeoutMs: 300 }) });
  r.cn.state.hang = true;
  await assert.rejects(r.minimax.transcribe({ key: KEY, region: 'cn', pcm: pcm(100) }),
    { code: 'stt_timeout', message: 'MiniMax 超时了，这一句没转成。' });
  r.minimax.origins = { cn: dead, intl: dead };
  await assert.rejects(r.minimax.transcribe({ key: KEY, region: 'cn', pcm: pcm(100) }),
    { code: 'stt_unreachable', message: '连不上 MiniMax，这一句没转成。' });
});

test('声音工具：系统的、克隆的、造的 id 都认，到选中那个地区的账号里查；不在 ⇒ 声音用不了、不写名册', async t => {
  const r = await rig(t);
  assert.equal((await r.storeKey('intl')).status, 200);
  for (const fake of [r.cn, r.intl]) {
    fake.state.voices = {
      system_voice: [{ voice_id: 'sys-1', voice_name: '系统一号' }],
      voice_cloning: [{ voice_id: 'clone-1', description: [], created_time: '2026-12-10' }],
      voice_generation: [{ voice_id: 'ttv-voice-1', description: [], created_time: '2026-12-10' }],
    };
    fake.state.rest.length = 0;
  }
  const said = [];
  for (const id of ['sys-1', 'clone-1', 'ttv-voice-1']) {
    const result = await r.service.setVoice('x-main', { voice_id: id });
    assert.equal(result.ok, true, id);
    said.push(result.data.name);
    assert.equal(r.workspaces[0].voices.minimax, id);
  }
  assert.deepEqual(said, ['系统一号', 'clone-1', 'ttv-voice-1']);
  assert.ok(r.intl.state.rest.every(item => item.path === '/v1/get_voice' && JSON.parse(String(item.bytes)).voice_type === 'all'));
  assert.equal(r.intl.state.rest.length, 3);
  assert.deepEqual(r.cn.state.rest, []);
  const missing = await r.service.setVoice('x-main', { voice_id: 'nobody' });
  assert.deepEqual({ ok: missing.ok, code: missing.data.code }, { ok: false, code: 'tts_voice_unavailable' });
  assert.match(missing.data.error, /念过一次/);
  assert.equal(r.workspaces[0].voices.minimax, 'ttv-voice-1');
  r.intl.state.code = 1004;
  const denied = await r.service.setVoice('x-main', { voice_id: 'sys-1' });
  assert.deepEqual(denied.data, { code: 'tts_unauthorized', error: 'MiniMax key 不对，没设' });
});

test('没设声音：有克隆的挑克隆的，只有造的挑造的，都没有挑系统第一个；一个都没有、key 不对、清单读不出各回人话', async t => {
  const r = await rig(t);
  const choose = () => r.minimax.chooseVoice({ key: KEY, region: 'cn' });
  const system = [{ voice_id: 'sys-1', voice_name: '一' }, { voice_id: 'sys-2', voice_name: '二' }];
  r.cn.state.voices = { system_voice: system, voice_cloning: [{ voice_id: 'clone-1' }], voice_generation: [{ voice_id: 'ttv-1' }] };
  assert.equal(await choose(), 'clone-1');
  r.cn.state.voices = { system_voice: system, voice_cloning: [], voice_generation: [{ voice_id: 'ttv-1' }] };
  assert.equal(await choose(), 'ttv-1');
  r.cn.state.voices = { system_voice: system, voice_cloning: null, voice_generation: null };
  assert.equal(await choose(), 'sys-1');
  r.cn.state.voices = { system_voice: [], voice_cloning: [], voice_generation: [] };
  await assert.rejects(choose(), { code: 'tts_no_voices', message: 'MiniMax 账号里一个声音都没有，念不了' });
  r.cn.state.code = 2049;
  await assert.rejects(choose(), { code: 'tts_unauthorized', message: 'MiniMax key 不对，念不了' });
  r.cn.state.code = 0;
  r.cn.state.status = 500;
  await assert.rejects(choose(), { code: 'tts_upstream', message: 'MiniMax 声音清单没读出来，念不了' });
  assert.deepEqual(r.intl.state.rest, []);
});
