const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootV1, pair } = require('./api-v1-fixture.cjs');
const { TOKEN } = require('./routes-helpers.cjs');

const ROUTE = '/api/v1/phone/push/webhook';

test('桌面、小机、设备钥匙均拒绝三口不写；看板/成员内部入口无手机记录按401/null/204隔离', { timeout: 60000 }, async t => {
  const h = await bootV1(t), member = await bootV1(t), phone = await pair(h);
  const paired = await h.call('POST', '/api/device-pair/codes', { address: h.base });
  assert.equal(paired.status, 200);
  assert.equal((await member.call('POST', '/api/device-link/join', { linkCode: paired.body.linkCode, name: 'member' })).status, 200);
  const linked = JSON.parse(fs.readFileSync(path.join(member.dir, 'device-link.json'), 'utf8'));
  const { token: device } = JSON.parse(fs.readFileSync(path.join(member.dir, 'hub-device-key.json'), 'utf8'));
  assert.equal((await h.call('PUT', ROUTE, { url: 'https://receiver.example/owner' }, { token: phone.token })).status, 200);
  const before = fs.readFileSync(h.ctx.phoneKeys.file);
  const scoped = h.ctx.scopedTokens.create('backend');
  for (const token of [TOKEN, scoped, device]) {
    for (const route of [ROUTE, '/api/phone/push/webhook']) {
      for (const method of ['PUT', 'GET', 'DELETE']) {
        assert.equal((await h.call(method, route, method === 'PUT' ? { url: 'https://receiver.example/forbidden' } : undefined, { token })).status, 403);
        assert.deepEqual(fs.readFileSync(h.ctx.phoneKeys.file), before);
      }
    }
  }
  for (const [backend, token] of [[h, linked.viewKey], [member, linked.memberViewKey]]) {
    assert.equal((await backend.call('GET', '/api/agents/status', undefined, { token })).status, 200);
    const endpoint = '/api/phone/push/webhook';
    assert.deepEqual(await backend.call('GET', endpoint, undefined, { token }), { status: 200, body: { url: null } });
    assert.equal((await backend.call('PUT', endpoint, { url: 'https://receiver.example/forbidden' }, { token })).status, 401);
    assert.deepEqual(await backend.call('DELETE', endpoint, undefined, { token }), { status: 204, body: null });
    for (const method of ['PUT', 'GET', 'DELETE']) assert.equal((await backend.call(method, ROUTE,
      method === 'PUT' ? { url: 'https://receiver.example/forbidden' } : undefined, { token })).status, 403);
    assert.deepEqual(fs.readFileSync(h.ctx.phoneKeys.file), before);
  }
});
