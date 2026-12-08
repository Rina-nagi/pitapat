const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeAgent } = require('../src/config');
const { TOKEN } = require('./routes-helpers.cjs');
const { bootV1, pair, manifest } = require('./api-v1-fixture.cjs');

async function linkedIdentities(t, h) {
  const member = await bootV1(t);
  const code = await h.call('POST', '/api/device-pair/codes', { address: h.base });
  assert.equal(code.status, 200);
  const join = await member.call('POST', '/api/device-link/join', { linkCode: code.body.linkCode, name: 'v1 member' });
  assert.equal(join.status, 200);
  const record = JSON.parse(fs.readFileSync(path.join(member.dir, 'device-link.json'), 'utf8'));
  const { token: device } = JSON.parse(fs.readFileSync(path.join(member.dir, 'hub-device-key.json'), 'utf8'));
  return { member, view: record.viewKey, linked: record.memberViewKey, device };
}

test('v1 只认手机钥匙；五种其他有效身份明确 403，内部原行为照旧', { timeout: 60000 }, async t => {
  const h = await bootV1(t);
  const ids = await linkedIdentities(t, h);
  const phone = await pair(h);
  const scoped = h.ctx.scopedTokens.create('backend');
  const tokens = { desktop: TOKEN, scoped, view: ids.view };
  for (const [kind, token] of Object.entries(tokens)) {
    await t.test(`${kind}：内部 status 200，v1 status 403`, async () => {
      assert.equal((await h.call('GET', '/api/agents/status', undefined, { token })).status, 200);
      assert.equal((await h.call('GET', '/api/v1/agents/status', undefined, { token })).status, 403);
    });
  }
  await t.test('关联成员：内部 status 200，v1 status 403', async () => {
    const token = ids.linked;
    assert.equal((await ids.member.call('GET', '/api/agents/status', undefined, { token })).status, 200);
    assert.equal((await ids.member.call('GET', '/api/v1/agents/status', undefined, { token })).status, 403);
  });
  await t.test('设备钥匙：绑定窗口的内部 history 200，v1 history 403', async () => {
    const token = ids.device;
    const registered = await h.call('POST', '/api/group/roster', { device: 'v1-member-device', entries: [
      { id: 'bound-window', mouse: 'bound-mouse', name: 'Bound mouse', kind: 'main', thread: null, collected: false },
    ] }, { token });
    assert.equal(registered.status, 200);
    assert.equal((await h.call('GET', '/api/agent/bound-window/history', undefined, { token })).status, 200);
    assert.equal((await h.call('GET', '/api/v1/agent/bound-window/history', undefined, { token })).status, 403);
  });
  await t.test('手机：内部 status 403，v1 status 200，黑名单 env 仍 403', async () => {
    assert.deepEqual(await h.call('GET', '/api/agents/status', undefined, { token: phone.token }),
      { status: 403, body: { error: 'forbidden' } });
    assert.equal((await h.call('GET', '/api/v1/agents/status', undefined, { token: phone.token })).status, 200);
    assert.equal((await h.call('GET', '/api/agents/backend/env', undefined, { token: phone.token })).status, 403);
  });
  await t.test('手机：v1 群附件保留原始二进制字节，内部地址拒绝', async () => {
    const bytes = Buffer.from([0, 255, 10, 65]);
    const posted = await h.call('POST', '/api/v1/group/chat', { message: 'v1 群附件', attachments: [
      { name: 'fixture.bin', type: 'application/octet-stream', data: bytes.toString('base64') },
    ] }, { token: phone.token });
    assert.equal(posted.status, 200);
    const history = await h.call('GET', '/api/v1/group/history', undefined, { token: phone.token });
    assert.equal(history.status, 200);
    const row = history.body.messages.find(message => message.content === 'v1 群附件');
    const [attachment] = JSON.parse(row.metadata).attachments;
    const read = async prefix => {
      const response = await fetch(`${h.base}${prefix}/group/attachment?path=${encodeURIComponent(attachment.path)}`,
        { headers: { Authorization: `Bearer ${phone.token}` } });
      return { status: response.status, contentType: response.headers.get('content-type'),
        body: Buffer.from(await response.arrayBuffer()) };
    };
    const inside = await read('/api');
    assert.equal(inside.status, 403);
    const outside = await read('/api/v1');
    assert.equal(outside.status, 200);
    assert.deepEqual(outside.body, bytes);
  });
  await t.test('手机：v1 项目单文档原文完整，内部地址拒绝', async () => {
    const folder = path.join(h.dir, 'projects', 'v1-project');
    fs.mkdirSync(folder, { recursive: true });
    const markdown = '# 架构图\n原文与空格  原样\n';
    fs.writeFileSync(path.join(folder, 'architecture.md'), markdown, 'utf8');
    const route = '/project-tree/projects/v1-project/documents/architecture.md';
    const inside = await h.call('GET', '/api' + route, undefined, { token: phone.token });
    assert.deepEqual(inside, { status: 403, body: { error: 'forbidden' } });
    const outside = await h.call('GET', '/api/v1' + route, undefined, { token: phone.token });
    assert.equal(outside.status, 200);
    assert.equal(outside.body.document.markdown, markdown);
  });
  await t.test('手机：v1 真实会议历史原样读回，内部地址拒绝', async child => {
    const roomHost = await bootV1(child, [{ id: 'meeting-reader', transport: 'remote' }]);
    const roomPhone = await pair(roomHost);
    const created = await roomHost.call('POST', '/api/meetings', { topic: '手机会议', members: ['meeting-reader'] });
    assert.equal(created.status, 201);
    const room = created.body.meeting;
    const content = '会议历史 与空格  原样';
    const record = roomHost.ctx.meetings.hub(room.id).postRecord({
      role: 'user', sender: 'human', content, archive: false, broadcast: false,
    });
    const route = `/meetings/${room.id}/history?limit=1`;
    const inside = await roomHost.call('GET', '/api' + route, undefined, { token: roomPhone.token });
    assert.deepEqual(inside, { status: 403, body: { error: 'forbidden' } });
    const outside = await roomHost.call('GET', '/api/v1' + route, undefined, { token: roomPhone.token });
    assert.equal(outside.status, 200);
    assert.equal(outside.body.messages.length, 1);
    assert.equal(outside.body.messages[0].content, content);
    assert.equal(outside.body.messages[0].id, record.id);
  });
  const room = { id: 'v1-meeting', topic: '手机会议', initiator: 'human', members: ['backend'],
    status: 'open', createdAt: '2026-12-01T00:00:00.000Z', archiveFile: null,
    nextSpeaker: 'backend', conclusion: null, closing: null };
  for (const entry of [
    { label: '发言', method: 'POST', route: '/chat', operation: 'postHuman',
      body: { message: '会议发言 与空格  原样' }, args: [room.id, '会议发言 与空格  原样'], result: { room, messageId: 73 } },
    { label: '停一下', method: 'POST', route: '/pause', operation: 'pause',
      args: [room.id], result: { ...room, status: 'paused' } },
    { label: '结束', method: 'POST', route: '/close', operation: 'close',
      body: { scribe: 'backend' }, args: [room.id, 'backend'],
      result: { ...room, closing: { scribe: 'backend', since: '2026-12-01T00:00:00.000Z' } } },
    { label: '加人', method: 'POST', route: '/members', operation: 'addMember',
      body: { member: 'auditor' }, args: [room.id, 'auditor'], result: { ...room, members: ['backend', 'auditor'] } },
    { label: '移人', method: 'DELETE', route: '/members/backend', operation: 'removeMember',
      args: [room.id, 'backend'], result: { ...room, members: [], nextSpeaker: null, status: 'paused' } },
  ]) {
    await t.test(`手机：v1 会议${entry.label}参数及回包照旧，内部地址拒绝`, async child => {
      const source = child.mock.method(h.ctx.meetings, entry.operation, (...args) => {
        assert.deepEqual(args, entry.args);
        return entry.result;
      });
      const call = prefix => h.call(entry.method, `${prefix}/meetings/${room.id}${entry.route}`,
        entry.body, { token: phone.token });
      const inside = await call('/api');
      assert.deepEqual(inside, { status: 403, body: { error: 'forbidden' } });
      assert.deepEqual(await call('/api/v1'),
        { status: 200, body: entry.operation === 'postHuman' ? entry.result : { meeting: entry.result } });
      assert.equal(source.mock.callCount(), 1);
    });
  }
  await t.test('手机：v1 模型清单照旧，老地址 403，探测模型名单外 404', async child => {
    const models = [{ id: 'example-model', name: 'Example model' }];
    child.mock.method(h.ctx.login, 'listModels', async provider => {
      assert.equal(provider, 'example');
      return models;
    });
    const call = (method, route) => h.call(method, route, undefined, { token: phone.token });
    const inside = await call('GET', '/api/login/models?provider=example');
    assert.deepEqual(inside, { status: 403, body: { error: 'forbidden' } });
    assert.deepEqual(await call('GET', '/api/v1/login/models?provider=example'), { status: 200, body: { models } });
    assert.equal((await call('POST', '/api/v1/login/models/probe')).status, 404);
    assert.equal((await call('POST', '/api/login/models/probe')).status, 403);
  });
});

test('坏名单混入真实 env 路由：改写 originalUrl 后仍由手机黑名单挡 403', async t => {
  const file = manifest(t, text => text + 'GET\t/api/agents/:id/env\t故意混入的手机禁区\t\n');
  const workspaces = [{ id: 'env-seat', workDir: path.dirname(file) }];
  const rows = [{ id: 'backend', workspace: 'env-seat', transport: 'terminal', terminal: { adapter: 'none' } }];
  const h = await bootV1(t, rows.map(row => normalizeAgent(row, workspaces)), { workspaces },
    { agents: rows, workspaces }, { apiV1RoutesFile: file });
  const phone = await pair(h);
  assert.equal((await h.call('GET', '/api/agents/backend/env')).status, 200, '同一 env 处理函数确实存在且主令牌可到达');
  assert.equal((await h.call('GET', '/api/v1/agents/backend/env', undefined, { token: phone.token })).status, 403);
});
