const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { BRIDGED_PUSH, TOKEN } = require('./routes-helpers.cjs');
const { pair } = require('./api-v1-fixture.cjs');
const { callScene, piWindow } = require('./call-fixture.cjs');

const UNAVAILABLE = '这扇窗口还不能打电话';

// 经桥窗口照真路来：成员设备推名册，家里登记成 bridged。
async function bridgedScene(t) {
  const scene = await callScene(t, { raw: crew });
  assert.equal((await scene.call('POST', '/api/group/roster', { device: 'dev-a', entries: BRIDGED_PUSH })).status, 200);
  assert.equal(scene.ctx.manager.get('mouseb').bridged, true);
  return scene;
}

function crew(root) {
  return [
    piWindow('local', root),
    { id: 'term', transport: 'terminal', terminal: { adapter: 'none' } },
    { id: 'far', transport: 'remote' },
  ];
}

test('电话键：本机窗口 canCall 为真，经桥、terminal、remote 为假并带原因', async t => {
  const scene = await bridgedScene(t);
  const status = (await scene.call('GET', '/api/agents/status')).body;
  assert.deepEqual(
    Object.fromEntries(['local', 'mouseb', 'term', 'far'].map(id => [id, [status[id].canCall, status[id].callUnavailable]])),
    { local: [true, undefined], mouseb: [false, UNAVAILABLE], term: [false, UNAVAILABLE], far: [false, UNAVAILABLE] },
  );
});

test('换票：主令牌换本机窗口给一张 30 秒的票；经桥、terminal、remote 当场拒并带同一句原因', async t => {
  const scene = await bridgedScene(t);
  const issued = await scene.ticket('local');
  assert.equal(issued.status, 200);
  assert.equal(typeof issued.body.ticket, 'string');
  assert.ok(issued.body.ticket.length >= 32);
  const left = Date.parse(issued.body.expiresAt) - Date.now();
  assert.ok(left > 25_000 && left <= 30_000, `还剩 ${left} 毫秒`);
  for (const window of ['mouseb', 'term', 'far']) {
    assert.deepEqual(await scene.ticket(window), {
      status: 409, body: { error: UNAVAILABLE, code: 'call_unavailable' },
    }, window);
  }
  assert.equal((await scene.ticket('nobody')).status, 404);
});

test('换票走真 requireToken：小机令牌 403，手机钥匙经 v1 给票，别的设备的钥匙进不来', async t => {
  const scene = await callScene(t, { raw: crew });
  const scoped = scene.ctx.scopedTokens.create('local');
  const phone = await pair(scene);
  const device = await scene.call('POST', '/api/device-keys', { name: 'another device', issueId: randomUUID() });
  assert.equal(device.status, 200);
  const route = prefix => `${prefix}/agents/local/call-ticket`;
  const post = (prefix, token) => scene.call('POST', route(prefix), undefined, { token });

  assert.equal((await post('/api', scoped)).status, 403);
  assert.equal((await post('/api/v1', scoped)).status, 403);
  const viaPhone = await post('/api/v1', phone.token);
  assert.equal(viaPhone.status, 200);
  assert.equal(typeof viaPhone.body.ticket, 'string');
  assert.equal((await post('/api', phone.token)).status, 403);
  assert.equal((await post('/api', device.body.key)).status, 403);
  assert.equal((await post('/api/v1', device.body.key)).status, 403);
  assert.equal((await post('/api', TOKEN)).status, 200);
  assert.equal((await post('/api', null)).status, 401);
});
