const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const VoiceService = require('../src/lib/voice-service');
const VoiceModels = require('../src/lib/voice-models');
const ElevenLabs = require('../src/lib/elevenlabs');
const outbound = require('../src/lib/outbound-request');
const createVoiceRouter = require('../src/routes/voice');
const VoiceListener = require('../src/lib/voice-listener');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const { directory, modelFiles, pcm, settle, Worker, Models, FakeProvider } = require('./voice-fixture.cjs');

const KEY = ['test', 'eleven', 'private', 'value'].join('-');
async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}
async function fixture(t, { extra = [new FakeProvider()] } = {}) {
  const seen = [], logs = [];
  const origin = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    seen.push({ path: req.url, key: req.headers['xi-api-key'], headers: req.headers, bytes });
    const key = req.headers['xi-api-key'];
    if (key === 'fake-denied-key') { res.writeHead(401); return res.end(KEY); }
    if (key === 'fake-restricted-key') { res.writeHead(403); return res.end(KEY); }
    res.setHeader('content-type', 'application/json');
    res.end(req.url.endsWith('/models') ? '[]' : JSON.stringify({ text: '开饭时间' }));
  });
  const eleven = new ElevenLabs({ origin, request: options => {
    if (options.headers['xi-api-key'] === 'fake-offline-key') throw Object.assign(new Error(KEY), { code: 'unreachable' });
    if (options.headers['xi-api-key'] === 'fake-timeout-key') throw Object.assign(new Error(KEY), { code: 'timeout' });
    return outbound(options);
  } });
  const tokenFile = path.join(directory(t), 'token');
  const data = Buffer.from('voice models');
  const models = new VoiceModels({ directory: path.join(path.dirname(tokenFile), 'voice-models'), files: modelFiles(data),
    request: async () => ({ status: 200, headers: new Headers(), close: async () => {}, stream: async function* () { yield data; } }) });
  const service = new VoiceService({ tokenFile, models, providers: [eleven, ...extra] });
  t.after(() => service.worker.hostProcess.removeListener('exit', service.worker.onHostExit));
  const scopedTokens = new ScopedTokenRegistry();
  const scoped = scopedTokens.create('window');
  const gate = createRequireToken({ loadToken: () => 'main-token', scopedTokens,
    logbook: { append: entry => logs.push(entry) },
    deviceKeys: { authenticate: value => value === 'device' ? { id: 'device' } : null,
      authenticateView: value => value === 'view' ? { id: 'view' } : null, trackConnection() {} },
    phoneKeys: { authenticate: value => value === 'phone' ? { id: 'phone' } : null, trackConnection() {} },
    link: { authenticateMember: value => value === 'linked', trackConnection() {} },
  });
  const app = express(); app.use(express.json());
  app.use(createVoiceRouter({ voice: service, requireToken: (req, res, next) => { if (gate(req, res)) next(); } }));
  const base = await listen(t, app);
  const call = async (method, route, body, token = 'main-token', signal) => {
    const response = await fetch(base + route, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: response.status, text, json };
  };
  const file = () => (fs.existsSync(service.settings.file) ? fs.readFileSync(service.settings.file) : null);
  const stored = () => JSON.parse(fs.readFileSync(service.settings.file, 'utf8'));
  return { service, eleven, fake: extra[0], seen, logs, call, scoped, file, stored };
}
const SETTINGS = '/api/voice/settings';
const KEY_OF = (id, region) => `/api/voice/providers/${id}/key${region ? `?region=${region}` : ''}`;
const byId = (json, id) => json.providers.find(provider => provider.id === id);

test('空的：转字本机、念字 ElevenLabs、每家都没 key；分地区的家带地区清单、默认选第一个', async t => {
  const h = await fixture(t);
  const empty = await h.call('GET', SETTINGS);
  assert.equal(empty.json.stt, 'local');
  assert.equal(empty.json.tts, 'elevenlabs');
  assert.equal(empty.json.error, null);
  assert.deepEqual(byId(empty.json, 'elevenlabs'), { id: 'elevenlabs', name: 'ElevenLabs', canTranscribe: true, canSpeak: true, hasKey: false,
    catalog: {
      stt: { options: [{ id: 'scribe_v3', name: 'Scribe v3' }, { id: 'scribe_v2', name: 'Scribe v2' }], current: 'scribe_v3' },
      tts: { options: [{ id: 'eleven_flash_v2_5', name: 'Eleven Flash v2.5' }, { id: 'eleven_multilingual_v2', name: 'Eleven Multilingual v2' }],
        current: 'eleven_flash_v2_5' },
    } });
  assert.deepEqual(byId(empty.json, 'fake'), { id: 'fake', name: '假服务商', canTranscribe: true, canSpeak: true, hasKey: false,
    catalog: { stt: { options: [{ id: 'ear-1', name: '耳朵一号' }, { id: 'ear-2', name: '耳朵二号' }], current: 'ear-1' }, tts: { options: [{ id: 'mouth-1', name: '嘴巴一号' }, { id: 'mouth-2', name: '嘴巴二号' }], current: 'mouth-1' } },
    region: 'east', regions: [{ id: 'east', name: '东区', hasKey: false }, { id: 'west', name: '西区', hasKey: false }] });
  assert.equal(empty.json.models.state, 'missing');
  assert.equal(h.file(), null);
});

test('存 key 先验后存、选转字、删正在用的那把：转字回本机、念字不变；回包和日志没有 key', async t => {
  const h = await fixture(t);
  assert.equal((await h.call('PUT', SETTINGS, { stt: 'elevenlabs' })).json.code, 'no_key');
  const put = await h.call('PUT', '/api/voice/providers/elevenlabs/key', { apiKey: KEY });
  assert.equal(put.status, 200);
  assert.equal(h.seen[0].path, '/v1/models');
  assert.equal(h.seen[0].key, KEY);
  assert.equal(byId(put.json, 'elevenlabs').hasKey, true);
  assert.deepEqual(h.stored().keys, { elevenlabs: KEY });
  assert.equal(h.stored().version, 2);
  const chose = await h.call('PUT', SETTINGS, { stt: 'elevenlabs' });
  assert.equal(chose.status, 200);
  assert.equal(chose.json.stt, 'elevenlabs');
  const del = await h.call('DELETE', KEY_OF('elevenlabs'));
  assert.equal(del.status, 200);
  assert.deepEqual(del.json.changed, ['stt']);
  assert.equal(del.json.stt, 'local');
  assert.equal(del.json.tts, 'elevenlabs');
  assert.equal(byId(del.json, 'elevenlabs').hasKey, false);
  assert.deepEqual(h.stored().keys, {});
  for (const value of [put, chose, del, h.logs]) {
    assert.equal(JSON.stringify(value).includes(KEY), false);
    assert.equal(JSON.stringify(value).includes(KEY.slice(6, 18)), false);
  }
});

test('分地区的家：存乙地区不盖甲地区、选中乙；切回有 key 的不用重填；切到没 key 的 400 不改', async t => {
  const h = await fixture(t);
  assert.equal((await h.call('PUT', KEY_OF('fake'), { apiKey: 'east-key', region: 'east' })).status, 200);
  const west = await h.call('PUT', KEY_OF('fake'), { apiKey: 'west-key', region: 'west' });
  assert.equal(byId(west.json, 'fake').region, 'west');
  assert.deepEqual(byId(west.json, 'fake').regions.map(region => region.hasKey), [true, true]);
  assert.deepEqual(h.stored().keys, { 'fake/east': 'east-key', 'fake/west': 'west-key' });
  assert.deepEqual(h.fake.calls.map(call => [call.step, call.key, call.region]), [['validate', 'east-key', 'east'], ['validate', 'west-key', 'west']]);
  const back = await h.call('PUT', '/api/voice/providers/fake', { region: 'east' });
  assert.equal(back.status, 200);
  assert.equal(byId(back.json, 'fake').region, 'east');
  assert.equal(h.fake.calls.length, 2);
  assert.equal(h.service.settings.credentials('fake').key, 'east-key');
  await h.call('DELETE', KEY_OF('fake', 'west'));
  const before = h.file();
  const refused = await h.call('PUT', '/api/voice/providers/fake', { region: 'west' });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.code, 'no_key');
  assert.deepEqual(h.file(), before);
});

test('删 key：删没在用的那个地区什么都不换；删正在用的那个地区、转字在用这家 ⇒ 转字回本机；另一家的 key 还在', async t => {
  const h = await fixture(t);
  await h.call('PUT', '/api/voice/providers/elevenlabs/key', { apiKey: KEY });
  await h.call('PUT', KEY_OF('fake'), { apiKey: 'west-key', region: 'west' });
  await h.call('PUT', KEY_OF('fake'), { apiKey: 'east-key', region: 'east' });
  await h.call('PUT', SETTINGS, { stt: 'fake', tts: 'fake' });
  const idle = await h.call('DELETE', KEY_OF('fake', 'west'));
  assert.deepEqual(idle.json.changed, []);
  assert.equal(idle.json.stt, 'fake');
  assert.equal(byId(idle.json, 'fake').region, 'east');
  const used = await h.call('DELETE', KEY_OF('fake', 'east'));
  assert.deepEqual(used.json.changed, ['stt']);
  assert.equal(used.json.stt, 'local');
  assert.equal(used.json.tts, 'fake');
  assert.equal(byId(used.json, 'elevenlabs').hasKey, true);
  assert.deepEqual(h.stored().keys, { elevenlabs: KEY });
});

test('选：选没 key 的那家 400 no_key、选不会这一样的那家 400，都不改；一次给两样有一样不行就都不改', async t => {
  const h = await fixture(t, { extra: [new FakeProvider(), new FakeProvider({ id: 'mute', name: '只会听', canSpeak: false, regions: null })] });
  await h.call('PUT', '/api/voice/providers/mute/key', { apiKey: 'mute-key' });
  await h.call('PUT', '/api/voice/providers/elevenlabs/key', { apiKey: KEY });
  const before = h.file();
  for (const [body, code] of [[{ stt: 'fake' }, 'no_key'], [{ tts: 'fake' }, 'no_key'], [{ tts: 'mute' }, 'voice_provider_cannot'],
    [{ stt: 'elevenlabs', tts: 'mute' }, 'voice_provider_cannot']]) {
    const result = await h.call('PUT', SETTINGS, body);
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.equal(result.json.code, code);
    assert.deepEqual(h.file(), before);
  }
  assert.equal((await h.call('PUT', SETTINGS, { stt: 'mute', tts: 'elevenlabs' })).status, 200);
});

test('不认得的服务商、地区 404，文件没变；分地区的家存 key 不说地区 400；不分地区的家带地区 404', async t => {
  const h = await fixture(t);
  await h.call('PUT', '/api/voice/providers/elevenlabs/key', { apiKey: KEY });
  const before = h.file();
  for (const [method, route, body, status, code] of [
    ['PUT', '/api/voice/providers/nobody/key', { apiKey: 'x-key' }, 404, 'voice_provider_unknown'],
    ['PUT', KEY_OF('fake'), { apiKey: 'x-key', region: 'north' }, 404, 'voice_region_unknown'],
    ['PUT', KEY_OF('fake'), { apiKey: 'x-key' }, 400, 'invalid_request'],
    ['PUT', '/api/voice/providers/elevenlabs/key', { apiKey: 'x-key', region: 'east' }, 404, 'voice_region_unknown'],
    ['PUT', '/api/voice/providers/fake', { region: 'north' }, 404, 'voice_region_unknown'],
    ['PUT', SETTINGS, { stt: 'nobody' }, 404, 'voice_provider_unknown'],
    ['DELETE', KEY_OF('nobody'), undefined, 404, 'voice_provider_unknown'],
    ['DELETE', KEY_OF('fake', 'north'), undefined, 404, 'voice_region_unknown'],
  ]) {
    const result = await h.call(method, route, body);
    assert.equal(result.status, status, `${method} ${route}`);
    assert.equal(result.json.code, code, `${method} ${route}`);
    assert.deepEqual(h.file(), before);
  }
  assert.equal(h.fake.calls.length, 0);
});

test('POST下载立即回当前进度，不等模型下完；重复POST同一份，GET读到最终状态', async t => {
  const h = await fixture(t);
  let release, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const request = h.service.models.request;
  h.service.models.request = async options => { calls++; await gate; return request(options); };
  try {
    const first = await h.call('POST', '/api/voice/models/download', {}, 'main-token', AbortSignal.timeout(2000));
    assert.equal(first.status, 200);
    assert.equal(first.json.state, 'downloading');
    const again = await h.call('POST', '/api/voice/models/download', {}, 'main-token', AbortSignal.timeout(2000));
    const status = await h.call('GET', '/api/voice/models');
    assert.deepEqual(again.json, status.json);
    assert.equal(status.json.state, 'downloading');
    assert.equal(calls, 1);
  } finally { release(); await h.service.models.ensure(); }
  assert.equal(calls, 3);
  assert.equal((await h.call('GET', '/api/voice/models')).json.state, 'ready');
  assert.equal((await h.call('POST', '/api/voice/models/download', {})).json.state, 'ready');
});

test('异步下载失败从GET读到远端原因，重新POST仍可重试成功', async t => {
  const h = await fixture(t);
  const request = h.service.models.request;
  h.service.models.request = async () => { throw Object.assign(new Error('offline'), { code: 'unreachable' }); };
  assert.equal((await h.call('POST', '/api/voice/models/download', {})).json.state, 'downloading');
  await h.service.models.pending?.catch(() => {});
  const failed = await h.call('GET', '/api/voice/models');
  assert.equal(failed.json.state, 'broken');
  assert.equal(failed.json.errorCode, 'model_remote_unavailable');
  assert.match(failed.json.error, /几个模型源/);
  h.service.models.request = request;
  await h.call('POST', '/api/voice/models/download', {});
  await h.service.models.ensure();
  assert.equal((await h.call('GET', '/api/voice/models')).json.state, 'ready');
});

for (const [key, code, status, message] of [['fake-denied-key', 'key_unauthorized', 401, /key 不对/],
  ['fake-restricted-key', 'key_upstream', 403, /ElevenLabs 没调通/], ['fake-offline-key', 'key_unreachable', undefined, /连不上 ElevenLabs/],
  ['fake-timeout-key', 'key_timeout', undefined, /ElevenLabs 超时了/]]) {
  test(`验key失败${code}旧文件一字不动，错误不泄漏key`, async t => {
    const h = await fixture(t);
    await h.call('PUT', '/api/voice/providers/elevenlabs/key', { apiKey: KEY });
    const before = h.file();
    const result = await h.call('PUT', '/api/voice/providers/elevenlabs/key', { apiKey: key });
    assert.equal(result.status, 422);
    assert.equal(result.json.code, code);
    assert.equal(result.json.upstreamStatus, status);
    assert.match(result.json.error, message);
    assert.deepEqual(h.file(), before);
    assert.equal(result.text.includes(KEY), false);
  });
}

test('分地区的家验 key 不过：422、那个地区没存、别的地区也没动', async t => {
  const h = await fixture(t);
  await h.call('PUT', KEY_OF('fake'), { apiKey: 'east-key', region: 'east' });
  const before = h.file();
  const result = await h.call('PUT', KEY_OF('fake'), { apiKey: 'bad-west-key', region: 'west' });
  assert.equal(result.status, 422);
  assert.equal(result.json.code, 'key_unauthorized');
  assert.deepEqual(h.file(), before);
});

for (const token of ['scoped', 'device', 'view', 'linked', 'phone']) {
  test(`${token}钥匙语音接口全都进不来`, async t => {
    const h = await fixture(t);
    const presented = token === 'scoped' ? h.scoped : token;
    for (const [method, route, body] of [['GET', SETTINGS], ['PUT', SETTINGS, { stt: 'local' }],
      ['PUT', '/api/voice/providers/elevenlabs/key', { apiKey: KEY }], ['PUT', '/api/voice/providers/fake', { region: 'east' }],
      ['DELETE', KEY_OF('elevenlabs')], ['GET', '/api/voice/models'], ['POST', '/api/voice/models/download', {}]]) {
      assert.equal((await h.call(method, route, body, presented)).status, 403, `${method} ${route}`);
    }
    assert.equal(h.seen.length, 0);
    assert.equal(h.fake.calls.length, 0);
    assert.ok(h.logs.length > 0);
    assert.equal(JSON.stringify(h.logs).includes(KEY), false);
  });
}

test('ElevenLabs 转字真走multipart，PCM原样、key在头里、语言不填；401出人话、错误码不带服务商名字', async t => {
  const h = await fixture(t), audio = pcm(320);
  assert.equal(await h.eleven.transcribe({ key: KEY, region: null, model: 'scribe_v3', pcm: audio }), '开饭时间');
  const seen = h.seen[0];
  assert.equal(seen.path, '/v1/speech-to-text');
  assert.equal(seen.key, KEY);
  const form = await new Response(seen.bytes, { headers: seen.headers }).formData();
  assert.equal(form.get('model_id'), 'scribe_v3');
  assert.equal(form.get('file_format'), 'pcm_s16le_16');
  assert.equal(form.has('language_code'), false);
  assert.deepEqual(Buffer.from(await form.get('file').arrayBuffer()), audio);
  await assert.rejects(h.eleven.transcribe({ key: 'fake-denied-key', pcm: audio }),
    { code: 'stt_unauthorized', message: 'ElevenLabs key 不对，这一句没转成。' });
  await assert.rejects(h.eleven.transcribe({ key: 'fake-offline-key', pcm: audio }), { code: 'stt_unreachable' });
});

test('ElevenLabs 不注入地址：验 key、转字、核声音、挑声音都只发去 https://api.elevenlabs.io，key 只在 xi-api-key 头里', async () => {
  const sent = [];
  const eleven = new ElevenLabs({ request: async options => {
    sent.push({ url: options.url, key: options.headers['xi-api-key'] });
    const body = { text: '开饭时间', name: '晚风', voices: [{ voice_id: 'v1', category: 'premade', name: '晚风' }] };
    return { status: 200, close: async () => {}, text: async () => JSON.stringify(body) };
  } });
  assert.deepEqual(await eleven.validate({ key: KEY }), { ok: true });
  assert.equal(await eleven.transcribe({ key: KEY, pcm: pcm(320) }), '开饭时间');
  await eleven.verifyVoice({ key: KEY, id: 'v1' });
  await eleven.chooseVoice({ key: KEY });
  assert.deepEqual(sent.map(item => new URL(item.url).origin), Array(4).fill('https://api.elevenlabs.io'));
  assert.ok(sent.slice(0, 2).every(item => item.url.startsWith('https://api.elevenlabs.io/v1/')));
  assert.ok(sent.every(item => item.key === KEY && !item.url.includes(KEY)));
});

test('设置文件：POSIX0600/0700；权限松了、JSON坏了、旧格式 version 1 都当没配并明确告知，存一次后是新格式', { skip: process.platform === 'win32' ? 'POSIX位检查，Windows走ACL' : false }, async t => {
  const h = await fixture(t);
  await h.call('PUT', '/api/voice/providers/elevenlabs/key', { apiKey: KEY });
  const file = h.service.settings.file;
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  fs.chmodSync(file, 0o644);
  let got = await h.call('GET', SETTINGS);
  assert.equal(byId(got.json, 'elevenlabs').hasKey, false); assert.match(got.json.error, /权限/);
  fs.chmodSync(file, 0o600); fs.writeFileSync(file, '{broken');
  got = await h.call('GET', SETTINGS);
  assert.equal(byId(got.json, 'elevenlabs').hasKey, false); assert.match(got.json.error, /读不了/);
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, transcribeMode: 'scribe', elevenLabsKey: KEY, savedAt: new Date().toISOString() })}\n`);
  got = await h.call('GET', SETTINGS);
  assert.equal(got.json.stt, 'local'); assert.equal(byId(got.json, 'elevenlabs').hasKey, false); assert.match(got.json.error, /读不了/);
  await h.call('PUT', KEY_OF('fake'), { apiKey: 'east-key', region: 'east' });
  assert.equal(h.stored().version, 2);
  assert.equal(h.stored().transcribeMode, undefined);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal((await h.call('GET', SETTINGS)).json.error, null);
});

test('非法字段严格拒绝、旧写法和旧删除口子都没了、字段名或嵌套值带key也不回显', async t => {
  const h = await fixture(t);
  await h.call('PUT', '/api/voice/providers/elevenlabs/key', { apiKey: KEY });
  for (const [route, body] of [[SETTINGS, { [KEY]: { value: KEY } }], [SETTINGS, { apiKey: KEY }], [SETTINGS, { transcribeMode: 'scribe' }],
    [SETTINGS, {}], [SETTINGS, { stt: { id: KEY } }], ['/api/voice/providers/elevenlabs/key', { apiKey: KEY, extra: KEY }],
    ['/api/voice/providers/elevenlabs/key', { apiKey: `${KEY}\n` }], ['/api/voice/providers/fake', {}],
    ['/api/voice/providers/fake', { sttModel: 2 }], ['/api/voice/providers/fake', { ttsModel: 'mouth-2', model: KEY }]]) {
    const result = await h.call('PUT', route, body);
    assert.equal(result.status, 400, JSON.stringify(body)); assert.equal(result.text.includes(KEY), false);
    assert.equal(result.json.code, 'invalid_request');
  }
  assert.equal((await h.call('DELETE', `${SETTINGS}/key`)).status, 404);
  assert.equal(byId((await h.call('GET', SETTINGS)).json, 'elevenlabs').hasKey, true);
});

test('选模型：表里有就存、读回，没填 key 也能存；表里没有、给不会念字的家念字模型都 400，一次两样有一样不行就都不改', async t => {
  const h = await fixture(t, { extra: [new FakeProvider(), new FakeProvider({ id: 'mute', name: '只会听', canSpeak: false, regions: null })] });
  assert.deepEqual(byId((await h.call('GET', SETTINGS)).json, 'mute').catalog, { stt: { options: [{ id: 'ear-1', name: '耳朵一号' }, { id: 'ear-2', name: '耳朵二号' }], current: 'ear-1' } });
  const picked = await h.call('PUT', '/api/voice/providers/fake', { sttModel: 'ear-2' });
  assert.equal(picked.status, 200);
  assert.equal(byId(picked.json, 'fake').hasKey, false);
  assert.equal(byId(picked.json, 'fake').catalog.stt.current, 'ear-2');
  assert.equal((await h.call('PUT', '/api/voice/providers/elevenlabs', { sttModel: 'scribe_v2', ttsModel: 'eleven_multilingual_v2' })).status, 200);
  const back = (await h.call('GET', SETTINGS)).json;
  assert.deepEqual([byId(back, 'fake').catalog.stt.current, byId(back, 'fake').catalog.tts.current], ['ear-2', 'mouth-1']);
  assert.deepEqual([byId(back, 'elevenlabs').catalog.stt.current, byId(back, 'elevenlabs').catalog.tts.current], ['scribe_v2', 'eleven_multilingual_v2']);
  assert.deepEqual(h.stored().picks, { fake: { stt: 'ear-2' }, elevenlabs: { stt: 'scribe_v2', tts: 'eleven_multilingual_v2' } });
  const before = h.file();
  for (const [id, body, code] of [['fake', { sttModel: 'ear-9' }, 'voice_model_unknown'], ['fake', { sttModel: 'mouth-1' }, 'voice_model_unknown'],
    ['mute', { ttsModel: 'mouth-1' }, 'voice_provider_cannot'], ['fake', { sttModel: 'ear-1', ttsModel: 'nope' }, 'voice_model_unknown'],
    ['fake', { region: 'west', ttsModel: 'mouth-2' }, 'no_key']]) {
    const refused = await h.call('PUT', `/api/voice/providers/${id}`, body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(refused.json.code, code, JSON.stringify(body));
  }
  assert.deepEqual(h.file(), before);
});

test('设置文件读不了时选型号、换地区、两样一起都 409 不存，文件一字节不动；修好以后 key、地区、型号都还是原来的', async t => {
  const h = await fixture(t);
  await h.call('PUT', '/api/voice/providers/elevenlabs/key', { apiKey: KEY });
  await h.call('PUT', KEY_OF('fake'), { apiKey: 'east-key', region: 'east' });
  await h.call('PUT', KEY_OF('fake'), { apiKey: 'west-key', region: 'west' });
  await h.call('PUT', '/api/voice/providers/fake', { ttsModel: 'mouth-2' });
  const file = h.service.settings.file;
  const good = h.file();
  const spoils = [['解析不了', () => fs.writeFileSync(file, '{broken'), () => fs.writeFileSync(file, good)]];
  if (process.platform !== 'win32') spoils.push(['权限松了', () => fs.chmodSync(file, 0o644), () => fs.chmodSync(file, 0o600)]);
  for (const [why, spoil, mend] of spoils) {
    spoil();
    const spoiled = h.file();
    const mode = fs.statSync(file).mode;
    assert.match((await h.call('GET', SETTINGS)).json.error, /读不了/, why);
    for (const [id, body] of [['elevenlabs', { sttModel: 'scribe_v2' }], ['fake', { ttsModel: 'mouth-1' }],
      ['fake', { region: 'east' }], ['fake', { region: 'east', sttModel: 'ear-2' }]]) {
      const label = `${why} ${id} ${JSON.stringify(body)}`;
      const refused = await h.call('PUT', `/api/voice/providers/${id}`, body);
      assert.deepEqual(h.file(), spoiled, label);
      assert.equal(fs.statSync(file).mode, mode, label);
      assert.equal(refused.status, 409, label);
      assert.equal(refused.json.code, 'voice_settings_unsafe', label);
      assert.equal(refused.json.error, '语音设置文件读不了或权限不对，没有保存。', label);
    }
    mend();
    const back = (await h.call('GET', SETTINGS)).json;
    assert.equal(back.error, null, why);
    assert.equal(byId(back, 'elevenlabs').hasKey, true, why);
    assert.deepEqual(byId(back, 'fake').regions.map(region => [region.id, region.hasKey]), [['east', true], ['west', true]], why);
    assert.deepEqual([byId(back, 'fake').region, byId(back, 'fake').catalog.tts.current, byId(back, 'elevenlabs').catalog.stt.current],
      ['west', 'mouth-2', 'scribe_v3'], why);
  }
});

test('设置文件型号那一栏读得宽：没有这一栏照读；存着表里没有的那一样回默认，key、地区、选哪家都还在；栏的形状不对只丢那一处', async t => {
  const h = await fixture(t);
  await h.call('PUT', KEY_OF('fake'), { apiKey: 'west-key', region: 'west' });
  await h.call('PUT', SETTINGS, { stt: 'fake' });
  const { picks, ...old } = h.stored();
  const write = value => fs.writeFileSync(h.service.settings.file, JSON.stringify(value));
  const read = async () => (await h.call('GET', SETTINGS)).json;
  const currents = json => json.providers.map(provider => [provider.id, provider.catalog.stt.current, provider.catalog.tts.current]);
  write(old);
  let got = await read();
  assert.equal(byId(got, 'fake').hasKey, true);
  assert.deepEqual([got.error, got.stt, byId(got, 'fake').region], [null, 'fake', 'west']);
  assert.deepEqual(currents(got), [['elevenlabs', 'scribe_v3', 'eleven_flash_v2_5'], ['fake', 'ear-1', 'mouth-1']]);
  write({ ...old, picks: { fake: { stt: 'ear-9', tts: 'mouth-2' }, elevenlabs: { stt: 'scribe_v2' } } });
  got = await read();
  assert.equal(byId(got, 'fake').hasKey, true);
  assert.deepEqual([got.error, got.stt, byId(got, 'fake').region], [null, 'fake', 'west']);
  assert.deepEqual(currents(got), [['elevenlabs', 'scribe_v2', 'eleven_flash_v2_5'], ['fake', 'ear-1', 'mouth-2']]);
  for (const broken of ['ear-2', [], null, 7]) {
    write({ ...old, picks: broken });
    got = await read();
    assert.equal(byId(got, 'fake').hasKey, true, JSON.stringify(broken));
    assert.deepEqual([got.error, got.stt], [null, 'fake'], JSON.stringify(broken));
    assert.deepEqual(currents(got), [['elevenlabs', 'scribe_v3', 'eleven_flash_v2_5'], ['fake', 'ear-1', 'mouth-1']], JSON.stringify(broken));
  }
  for (const broken of ['ear-2', [], null, { stt: 2, tts: ['mouth-2'] }]) {
    write({ ...old, picks: { fake: broken, elevenlabs: { tts: 'eleven_multilingual_v2' } } });
    got = await read();
    assert.equal(byId(got, 'fake').hasKey, true, JSON.stringify(broken));
    assert.deepEqual(currents(got), [['elevenlabs', 'scribe_v3', 'eleven_multilingual_v2'], ['fake', 'ear-1', 'mouth-1']], JSON.stringify(broken));
  }
  write({ ...old, picks: { fake: { stt: 'ear-9', tts: 'mouth-2' } } });
  await h.call('PUT', '/api/voice/providers/elevenlabs', { sttModel: 'scribe_v2' });
  assert.deepEqual(h.stored().picks, { fake: { tts: 'mouth-2' }, elevenlabs: { stt: 'scribe_v2' } });
  assert.equal(h.stored().version, 2);
});

test('转文字走真的 ElevenLabs：没选发描述里的默认 scribe_v3，句子之间选了 scribe_v2，下一句就发它', async t => {
  const h = await fixture(t);
  await h.call('PUT', '/api/voice/providers/elevenlabs/key', { apiKey: KEY });
  await h.call('PUT', SETTINGS, { stt: 'elevenlabs' });
  const worker = new Worker(), events = [];
  const listener = new VoiceListener({ worker, models: new Models(), settings: h.service.settings, modelDir: '/fake-models' });
  const session = listener.open({ onEvent: event => events.push(event) });
  await settle();
  const sent = async count => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const sentences = events.filter(event => event.type === 'sentence' || event.type === 'error');
      if (sentences.length >= count) return sentences;
      if (Date.now() > deadline) throw new Error(`等不到第 ${count} 句转回来，现在 ${JSON.stringify(sentences)}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const models = async () => Promise.all(h.seen.filter(seen => seen.path === '/v1/speech-to-text')
    .map(async seen => (await new Response(seen.bytes, { headers: seen.headers }).formData()).get('model_id')));
  worker.emit('segment', { id: session.id, pcm: pcm(32), startMs: 0, endMs: 32 });
  await sent(1);
  await h.call('PUT', '/api/voice/providers/elevenlabs', { sttModel: 'scribe_v2' });
  worker.emit('segment', { id: session.id, pcm: pcm(32), startMs: 32, endMs: 64 });
  assert.deepEqual((await sent(2)).map(event => event.type), ['sentence', 'sentence']);
  assert.deepEqual(await models(), ['scribe_v3', 'scribe_v2']);
  session.close();
});
