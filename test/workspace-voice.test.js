'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const express = require('express');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const VoiceService = require('../src/lib/voice-service');
const ElevenLabs = require('../src/lib/elevenlabs');
const { FakeProvider } = require('./voice-fixture.cjs');
const { createRosterStore } = require('../src/lib/roster-store');
const { ScopedTokenRegistry, createRequireToken } = require('../src/lib/require-token');
const { createCrewMcpRouter } = require('../src/routes/crew-mcp');
const { until } = require('./fake-elevenlabs');

const KEY = 'fake-elevenlabs-secret-1517';

async function serve(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

async function rig(t, { key = KEY } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-voice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spaces = ['x', 'y'].map(id => ({ id, displayName: id, workDir: path.join(dir, id), voices: { elevenlabs: `${id}-old` }, mouse: { displayName: id } }));
  for (const space of spaces) fs.mkdirSync(space.workDir);
  const roster = [{ id: 'x-main', workspace: 'x' }, { id: 'x-side', workspace: 'x', kind: 'side', parentId: 'x-main' }, { id: 'y-main', workspace: 'y' }]
    .map(row => ({ ...row, displayName: row.id, runner: 'pi', permissions: 'ask', pi: { provider: 'fake', model: 'fake' } }));
  const manager = { get: id => roster.find(row => row.id === id), list: () => roster };
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces: spaces, agents: roster }));
  const rosterStore = createRosterStore({ manager, identity: { replace() {} }, workspace: { refresh() {} },
    config: { workspaces: spaces }, roster, agentsFile });
  const state = { status: 200, calls: [], name: '我的声音', voices: [{ voice_id: 'default', category: 'premade' }, { voice_id: 'own', category: 'generated' }] };
  const peer = await serve(t, (req, res) => {
    req.resume();
    state.calls.push({ path: req.url, key: req.headers['xi-api-key'] });
    if (state.pause) { state.reached?.resolve(); return; }
    res.writeHead(state.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url.startsWith('/v2/voices') ? { voices: state.voices } : { name: state.name }));
  });
  state.upgrades = [];
  peer.server.on('upgrade', (req, socket) => {
    state.upgrades.push(req.url);
    socket.destroy();
  });
  const provider = new ElevenLabs({ origin: peer.origin });
  const fake = new FakeProvider();
  const voice = new VoiceService({ tokenFile: path.join(dir, 'token.json'), rosterStore, manager, providers: [provider, fake] });
  if (key) await voice.settings.storeKey(provider, null, key);
  const scopedTokens = new ScopedTokenRegistry();
  const tokens = Object.fromEntries(roster.map(row => [row.id, scopedTokens.create(row.id)]));
  const guard = createRequireToken({ loadToken: () => 'fake-server-token', scopedTokens,
    phoneKeys: { authenticate: token => token === 'fake-phone-token' ? { id: 'phone' } : null, trackConnection() {} },
    deviceKeys: { authenticate: token => token === 'fake-device-token' ? { id: 'device' } : null, trackConnection() {} } });
  const gate = (req, res, next) => { if (guard(req, res, req.path)) next(); };
  const app = express();
  app.use(express.json());
  app.use(createCrewMcpRouter({ requireToken: gate, scopedTokens, manager, voice }));
  const api = await serve(t, app);
  const clients = new Map();
  async function call(args, agent = 'x-side') {
    if (!clients.has(agent)) {
      const client = new Client({ name: 'voice-test', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(api.origin + '/mcp/crew'), {
        requestInit: { headers: { Authorization: `Bearer ${tokens[agent]}`, 'X-Mousecrew-Agent': agent } },
      }));
      clients.set(agent, client);
      t.after(() => client.close());
    }
    const result = await clients.get(agent).callTool({ name: 'workspace_voice_set', arguments: args });
    return { ...result, data: JSON.parse(result.content[0].text) };
  }
  return { voice, provider, fake, state, tokens, agentsFile, manager, rosterStore, call, origin: api.origin,
    read: () => JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces };
}

test('声音工具用认证副窗的工作区：锁定也能设，原子名册读回，主窗也能设，Y不变', async t => {
  const r = await rig(t);
  const y = r.read()[1];
  const result = await r.call({ voice_id: 'voice-id' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.data, { message: '设好了，ElevenLabs 念字用这个声音', name: '我的声音' });
  assert.deepEqual(r.read()[0].voices, { elevenlabs: 'voice-id' });
  assert.equal(r.voice.voices.read('x', 'elevenlabs'), 'voice-id');
  assert.deepEqual(r.read()[1], y);
  assert.deepEqual(r.state.calls, [{ path: '/v1/voices/voice-id', key: KEY }]);
  await r.call({ voice_id: 'next-id' }, 'x-main');
  assert.deepEqual(r.read()[0].voices, { elevenlabs: 'next-id' });
  assert.deepEqual(r.read()[1], y);
});

test('声音工具参数冒充别的工作区被schema拒；请求头冒充别的窗口被真门禁拒', async t => {
  const r = await rig(t);
  const before = r.read();
  const result = await r.call({ voice_id: 'new', workspace: 'y' });
  assert.equal(result.isError, true);
  const response = await fetch(r.origin + '/mcp/crew', { method: 'POST',
    headers: { Authorization: `Bearer ${r.tokens['x-side']}`, 'X-Mousecrew-Agent': 'y-main', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 9, params: { name: 'workspace_voice_set', arguments: { voice_id: 'new' } } }) });
  assert.equal(response.status, 403);
  assert.deepEqual(r.read(), before);
  assert.deepEqual(r.state.calls, []);
});

for (const [status, message] of [[401, 'ElevenLabs key 不对，没设'], [404, '这把 key 的账号里没有这个声音，没设'],
  [422, '这把 key 的账号里没有这个声音，没设'], [500, 'ElevenLabs 没调通，没设']]) {
  test(`核声音 ${status} 不改名册并回人话`, async t => {
    const r = await rig(t);
    const before = r.read();
    r.state.status = status;
    const result = await r.call({ voice_id: 'bad' });
    assert.equal(result.isError, true);
    assert.equal(result.data.error, message);
    assert.deepEqual(r.read(), before);
  });
}

test('没填key不调上游；给空不需要key、真正删键', async t => {
  const r = await rig(t, { key: '' });
  const before = r.read();
  const result = await r.call({ voice_id: 'new' });
  assert.equal(result.data.error, '还没填 ElevenLabs key，设不了');
  assert.deepEqual(r.read(), before);
  const clear = await r.call({ voice_id: '' });
  assert.equal(clear.data.message, 'ElevenLabs 念字以后用默认声音');
  assert.equal(Object.hasOwn(r.read()[0], 'voices'), false);
  assert.equal(r.voice.voices.read('x', 'elevenlabs'), null);
  assert.deepEqual(r.state.calls, []);
});

test('核声音连不上回人话、名册不动', async t => {
  const r = await rig(t);
  const before = r.read();
  r.provider.voices.origin = 'http://127.0.0.1:1';
  const result = await r.call({ voice_id: 'new' });
  assert.equal(result.data.error, 'ElevenLabs 没调通，没设');
  assert.deepEqual(r.read(), before);
});

test('核声音超时回人话、实际断线、不改名册', async t => {
  const r = await rig(t);
  const before = r.read();
  r.state.pause = true;
  r.state.reached = Promise.withResolvers();
  // 先完成 MCP 初始化，避免拨时钟时把客户端的握手一起掐掉。
  await r.call({ voice_id: '' });
  const cleared = r.read();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = r.call({ voice_id: 'new' });
  await r.state.reached.promise;
  t.mock.timers.tick(10000);
  const result = await pending;
  assert.equal(result.data.error, 'ElevenLabs 没调通，没设');
  assert.deepEqual(r.read(), cleared);
  assert.deepEqual(before[1].voices, r.read()[1].voices);
});

test('手机钥匙和别的设备钥匙进不了声音工具', async t => {
  const r = await rig(t);
  const before = r.read();
  for (const token of ['fake-phone-token', 'fake-device-token']) {
    const reply = await fetch(r.origin + '/mcp/crew', { method: 'POST', headers: {
      Authorization: `Bearer ${token}`, 'X-Mousecrew-Agent': 'x-side', 'Content-Type': 'application/json',
    }, body: '{}' });
    assert.equal(reply.status, 403);
  }
  assert.deepEqual(r.read(), before);
  assert.deepEqual(r.state.calls, []);
});

test('名册写失败回人话，内存和原盘均未改', async t => {
  const r = await rig(t);
  const before = r.read();
  const original = fs.readFileSync(r.agentsFile);
  fs.renameSync(r.agentsFile, r.agentsFile + '.saved');
  const result = await r.call({ voice_id: 'new' });
  assert.equal(result.data.error, '工作区声音暂时写不进去，没设');
  assert.deepEqual(r.rosterStore.workspaces[0].voices, before[0].voices);
  assert.deepEqual(fs.readFileSync(r.agentsFile + '.saved'), original);
});

test('上游回声的名字整棵洗key；每次现挑优先自己声音，不存回名册', async t => {
  const r = await rig(t);
  r.state.name = `名字-${KEY}`;
  const result = await r.call({ voice_id: 'new' });
  assert.equal(JSON.stringify(result).includes(KEY), false);
  assert.equal(result.data.name, '名字-***');
  const before = r.read();
  assert.equal(await r.provider.chooseVoice({ key: KEY }), 'own');
  r.state.voices = [{ voice_id: 'built-in', category: 'premade' }];
  assert.equal(await r.provider.chooseVoice({ key: KEY }), 'built-in');
  r.state.voices = [];
  await assert.rejects(r.provider.chooseVoice({ key: KEY }), error => error.code === 'tts_no_voices');
  assert.deepEqual(r.read(), before);
});

test('现挑声音：key 不对、清单读不出来各回「念不了」的话', async t => {
  const r = await rig(t);
  r.state.status = 401;
  await assert.rejects(r.provider.chooseVoice({ key: KEY }), { code: 'tts_unauthorized', message: 'ElevenLabs key 不对，念不了' });
  r.state.status = 500;
  await assert.rejects(r.provider.chooseVoice({ key: KEY }), { code: 'tts_upstream', message: 'ElevenLabs 声音清单没读出来，念不了' });
});

test('设完：开着的念字器还用旧声音、新开的用新的；给空清掉以后新开的走现挑', async t => {
  const r = await rig(t);
  const voiceOf = url => new URL(url, 'http://h').pathname.split('/')[3];
  const open = async () => {
    const speaker = await r.voice.openSpeaker({ workspace: 'x', onEvent() {} });
    t.after(() => speaker.close());
    return speaker;
  };
  const old = await open();
  await until(() => r.state.upgrades.length === 1, '旧念字器连 ElevenLabs');
  await r.call({ voice_id: 'voice-id' });
  await open();
  await until(() => r.state.upgrades.length === 2, '新念字器连 ElevenLabs');
  old.segment().write('旧的念字器再说一句话。');
  await until(() => r.state.upgrades.length === 3, '旧念字器重连');
  assert.deepEqual(r.state.upgrades.map(voiceOf), ['x-old', 'voice-id', 'x-old']);
  await r.call({ voice_id: '' });
  r.state.calls.length = 0;
  await open();
  assert.deepEqual(r.state.calls, [{ path: '/v2/voices?page_size=100', key: KEY }]);
  await until(() => r.state.upgrades.length === 4, '清掉以后新开的连 ElevenLabs');
  assert.equal(voiceOf(r.state.upgrades[3]), 'own');
});

test('声音按服务商存：给 provider 记那家、不给记当前念字那家；读的时候不串到别家名下', async t => {
  const r = await rig(t);
  await r.voice.settings.storeKey(r.fake, 'west', 'fake-west-key');
  const fake = await r.call({ voice_id: 'fake-voice', provider: 'fake' });
  assert.equal(fake.isError, undefined);
  assert.deepEqual(r.read()[0].voices, { elevenlabs: 'x-old', fake: 'fake-voice' });
  assert.deepEqual(r.fake.calls.at(-1), { step: 'verifyVoice', key: 'fake-west-key', region: 'west', id: 'fake-voice' });
  await r.voice.settings.choose({ tts: 'fake' });
  await r.call({ voice_id: 'by-default' });
  assert.deepEqual(r.read()[0].voices, { elevenlabs: 'x-old', fake: 'by-default' });
  assert.equal(r.voice.voices.read('x', 'elevenlabs'), 'x-old');
  assert.equal(r.voice.voices.read('x', 'fake'), 'by-default');
  assert.equal(r.voice.voices.read('y', 'fake'), null);
  assert.deepEqual(r.state.calls, []);
});

test('声音工具：不认得或不会念字的服务商、那家没 key、那家账号里没这个声音，都不改名册', async t => {
  const r = await rig(t);
  const before = r.read();
  for (const [args, code, error] of [
    [{ voice_id: 'v', provider: 'nobody' }, 'voice_provider_unknown', '没有这家会念字的服务商，没设'],
    [{ voice_id: 'v', provider: 'fake' }, 'no_key', '还没填 假服务商 key，设不了'],
  ]) {
    const result = await r.call(args);
    assert.equal(result.isError, true);
    assert.deepEqual({ code: result.data.code, error: result.data.error }, { code, error });
  }
  await r.voice.settings.storeKey(r.fake, 'east', 'fake-east-key');
  const missing = await r.call({ voice_id: 'missing', provider: 'fake' });
  assert.equal(missing.data.code, 'tts_voice_unavailable');
  assert.deepEqual(r.read(), before);
});

test('念字器开当前念字那家、选中那个地区；声音取工作区记在那家名下的，没记就让那家现挑；那家没 key 出人话', async t => {
  const r = await rig(t);
  await r.voice.settings.storeKey(r.fake, 'west', 'fake-west-key');
  await r.voice.settings.choose({ tts: 'fake' });
  const picked = await r.voice.openSpeaker({ workspace: 'x', onEvent() {} });
  assert.deepEqual({ key: picked.key, region: picked.region, voice: picked.voice }, { key: 'fake-west-key', region: 'west', voice: 'west-默认' });
  await r.call({ voice_id: 'mine', provider: 'fake' });
  const mine = await r.voice.openSpeaker({ workspace: 'x', onEvent() {} });
  assert.equal(mine.voice, 'mine');
  assert.equal(r.state.upgrades.length, 0);
  await r.voice.settings.removeKey(r.fake, 'west');
  await assert.rejects(r.voice.openSpeaker({ workspace: 'x', onEvent() {} }), { code: 'tts_no_key', message: '还没填 假服务商 key，念不了' });
});

test('念字器吐的错误里带着任何一家的 key 都洗掉；声音这类不是错误的事件原样过', async t => {
  const r = await rig(t);
  await r.voice.settings.storeKey(r.fake, 'east', 'fake-east-key');
  await r.voice.settings.choose({ tts: 'fake' });
  const events = [];
  const speaker = await r.voice.openSpeaker({ workspace: 'x', onEvent: event => events.push(event) });
  const pcm = Buffer.from([1, 2, 3, 4]);
  speaker.onEvent({ type: 'audio', segment: 1, pcm });
  speaker.onEvent({ type: 'error', segment: 1, code: 'tts_broken', message: `上游说 fake-east-key 和 ${KEY} 都不对` });
  assert.equal(events[0].pcm, pcm);
  assert.equal(events[1].message, '上游说 *** 和 *** 都不对');
});
