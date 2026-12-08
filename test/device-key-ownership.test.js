'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const DeviceKeyStore = require('../src/lib/device-keys');
const deviceKeyMay = require('../src/lib/device-key-may');
const assertPrivateFile = require('./assert-private-file');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');
const { localNamesOf } = require('../src/lib/bridged-roster');

const TOKEN = 'ownership-fixture-desktop';
const B = { id: 'member-b', mouse: 'mouse-b', name: 'Member B', kind: 'main' };
const SIDE = { ...B, id: 'member-b-side', name: 'Member B side', kind: 'side', thread: 'work' };
const C = { id: 'member-c', mouse: 'mouse-c', name: 'Member C', kind: 'main' };

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-ownership-'));
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const workspaces = [{ id: 'home-desk', displayName: 'Home desk', workDir: dir,
    homeIdentity: { id: 'home-mouse', aliases: [] } }];
  const agents = [normalizeAgent({ id: 'home-window', displayName: 'Home window', workspace: 'home-desk',
    transport: 'terminal', terminal: { adapter: 'none' } }, workspaces)];
  const config = { host: '127.0.0.1', port: 0, tokenFile, workspaces,
    dbPath: path.join(dir, 'store.db'), archivePath: path.join(dir, 'archive.jsonl'),
    projectsDir: path.join(dir, 'projects'), projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    notify: { type: 'none' }, delivery: {}, nudge: { enabled: false }, contextWatch: { enabled: false } };
  let ctx, server, base, onPublished;
  const published = [];
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles() : null;
  const boot = async () => {
    ctx = build({ config, agents }, privateFiles ? { privateFiles: privateFiles.files } : {});
    const broadcast = ctx.hub.broadcast.bind(ctx.hub);
    ctx.hub.broadcast = data => { published.push(data); broadcast(data); onPublished?.(data); };
    server = http.createServer(ctx.app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  };
  const close = async () => {
    if (!ctx) return;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    ctx.homeBridge?.destroy(); ctx.login.destroy(); ctx.projectDocuments.detach(); ctx.meetings.detach();
    ctx.hub.detach(); ctx.dispatcher.detach(); ctx.threadWatcher.stop(); ctx.lifetick.stop();
    ctx.watchdogFollowup.stop(); ctx.manager.destroyAll(); ctx.logbook.close(); await ctx.store.close();
    ctx = null;
  };
  t.after(async () => { await close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await boot();
  const raw = (method, route, body, token = TOKEN, signal) => fetch(base + route, {
    method, signal, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const call = async (...args) => {
    const response = await raw(...args);
    return { status: response.status, body: await response.json() };
  };
  const issue = async () => {
    const result = await call('POST', '/api/device-keys', { name: 'fixture member', issueId: randomUUID() });
    assert.equal(result.status, 200);
    return result.body;
  };
  const push = (key, device, entries) => call('POST', '/api/group/roster', { device, entries }, key);
  const b = await issue(), c = await issue();
  assert.deepEqual((await push(b.key, 'dev-b', [B, SIDE])).body.accepted, [B.id, SIDE.id]);
  assert.deepEqual((await push(c.key, 'dev-c', [C])).body.accepted, [C.id]);
  const created = await call('POST', '/api/projects', { name: 'Fixture', prefix: 'FIX' });
  assert.equal(created.status, 201);
  const project = created.body.id;
  await new Promise(resolve => {
    const ready = data => data.type === 'project_documents_changed' && data.project === created.body.folder;
    if (published.some(ready)) resolve();
    else onPublished = data => {
      if (ready(data)) { onPublished = null; resolve(); }
    };
  });
  const file = DeviceKeyStore.deviceKeysFile(tokenFile);
  const deviceRequest = () => ({ mousecrewAuth: { kind: 'device', deviceKeyId: b.id },
    deviceBindings: () => new DeviceKeyStore({ file, privateFiles: privateFiles?.files }).bindings(),
    deviceLocalNames: () => ctx.manager.list().filter(cfg => !cfg.bridged).flatMap(localNamesOf) });
  const bytes = name => fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8') : null;
  const snapshot = async () => ({
    messages: ctx.store.db.prepare('SELECT * FROM messages ORDER BY id').all(),
    threads: ctx.store.thread.allWithArchived.all(),
    pending: bytes('pending-dms.json'), keys: bytes('device-keys.json'),
    status: (await call('GET', '/api/agents/status')).body,
    published: structuredClone(published),
  });
  const refused = async (method, route, body, code = 403, token = c.key) => {
    const before = await snapshot();
    const response = await call(method, route, body, token);
    assert.equal(response.status, code, JSON.stringify(response));
    assert.deepEqual(await snapshot(), before, `${method} ${route} changes nothing`);
    return response;
  };
  const chat = async (id, message, token = TOKEN) => {
    const result = await call('POST', `/api/agent/${id}/chat`, { message }, token);
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.body.dmId;
  };
  const makeThread = async (name, owner = B.mouse, token = b.key) => {
    const result = await call('POST', '/api/threads', { name, owner, project, kind: 'main' }, token);
    assert.equal(result.status, 200, JSON.stringify(result));
  };
  const stream = async token => {
    const controller = new AbortController();
    const response = await raw('GET', '/api/dm/events', undefined, token, controller.signal);
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    t.after(() => controller.abort());
    let text = '';
    const readThrough = async marker => {
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        while (!text.includes(marker)) {
          const part = await reader.read();
          assert.equal(part.done, false);
          text += new TextDecoder().decode(part.value);
        }
        return text;
      } finally { clearTimeout(timer); }
    };
    await readThrough('connected');
    return { readThrough, close: () => controller.abort() };
  };
  return { get ctx() { return ctx; }, dir, file, b, c, project, raw, call, push, issue, privateFiles,
    snapshot, refused, chat, makeThread, stream, deviceRequest,
    restart: async local => { await close(); if (local) agents.push(local); await boot(); } };
}

test('ownership 01: an unbound live key cannot replace another device roster', async t => {
  const h = await fixture(t), fresh = await h.issue();
  await h.refused('POST', '/api/group/roster', { device: 'dev-b', entries: [C] }, 409, fresh.key);
});

for (const [field, value] of [['id', B.id], ['name', B.name], ['mouse', B.mouse]]) {
  test(`ownership 02: live persisted ${field} is taken, unrelated entries still register`, async t => {
    const h = await fixture(t);
    await h.restart();
    const entries = [{ ...C, id: 'intruder', name: 'Intruder', mouse: 'intruder', [field]: value }, C];
    const result = await h.push(h.c.key, 'dev-c', entries);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.accepted, [C.id]);
    assert.equal(result.body.rejected[0].reason, 'taken');
    assert.match(result.body.rejected[0].detail, /其他/);
    const binding = new DeviceKeyStore({ file: h.file, privateFiles: h.privateFiles?.files }).bindings().find(record => record.id === h.c.id).binding;
    assert.deepEqual(binding.entries, [{ id: C.id, name: C.name, mouse: C.mouse }]);
    assert.equal((await h.call('POST', '/api/group/post', { sender: B.id, content: 'stolen' }, h.b.key)).status, 200);
  });
}

test('ownership 03: a home workspace mouse cannot be registered by a device', async t => {
  const h = await fixture(t);
  const result = await h.push(h.c.key, 'dev-c', [{ ...C, mouse: 'home-mouse' }]);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.accepted, []);
  assert.equal(result.body.rejected[0].reason, 'taken');
  assert.match(result.body.rejected[0].detail, /本机/);
  assert.equal(h.ctx.manager.get(C.id), null);
});

for (const sender of [B.id, B.name, 'Home window']) {
  test(`ownership 04: group reply cannot speak as ${sender}`, async t => {
    const h = await fixture(t);
    await h.refused('POST', '/api/group/post', { sender, content: 'unauthorized @Member B' });
  });
}

test('ownership 05: device group chat can only be human, even for its own window', async t => {
  const h = await fixture(t);
  await h.refused('POST', '/api/group/chat', { sender: C.id, message: 'fake human' });
  for (const body of [{ message: 'human default' }, { message: 'human explicit', sender: 'human' }]) {
    assert.equal((await h.call('POST', '/api/group/chat', body, h.c.key)).status, 200);
  }
});

test('ownership 06: foreign presence is ignored without refreshing state or lastSeen', async t => {
  const h = await fixture(t), before = await h.snapshot();
  const result = await h.call('POST', '/api/agents/presence', { agents: { [B.id]: { state: 'busy' } } }, h.c.key);
  assert.deepEqual(result, { status: 200, body: { ok: true, accepted: [] } });
  assert.deepEqual(await h.snapshot(), before);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 61_000);
  const second = await h.call('POST', '/api/agents/presence', { agents: { [B.id]: { state: 'busy' } } }, h.c.key);
  assert.deepEqual(second.body.accepted, []);
  assert.equal((await h.call('GET', '/api/agents/status')).body[B.id].online, false);
});

for (const target of [B.id, 'home-window']) {
  test(`ownership 07: a device cannot forward human DMs to ${target}`, async t => {
    const h = await fixture(t);
    await h.refused('POST', `/api/agent/${target}/chat`, { message: 'unauthorized' });
  });
}

test('ownership 08: a device cannot reply in another device conversation', async t => {
  const h = await fixture(t);
  await h.refused('POST', `/api/dm/${B.id}/post`, { content: 'unauthorized' });
});

test('ownership 09: a foreign window ack is forbidden and mismatched dmId never settles for any identity', async t => {
  const h = await fixture(t), dmId = await h.chat(B.id, 'private pending');
  await h.refused('POST', `/api/dm/${B.id}/ack`, { dmId, status: 'delivered' });
  for (const status of ['delivered', 'expired']) {
    for (const token of [h.c.key, TOKEN]) {
      const before = await h.snapshot();
      assert.equal((await h.call('POST', `/api/dm/${C.id}/ack`, { dmId, status }, token)).status, 200);
      assert.deepEqual(await h.snapshot(), before);
    }
  }
  assert.equal((await h.call('POST', `/api/dm/${B.id}/ack`, { dmId, status: 'delivered' }, h.b.key)).status, 200);
  assert.deepEqual((await h.call('GET', '/api/dm/pending')).body.pending, []);
});

test('ownership 10: pending and live DM streams expose only owned targets and refresh after roster changes', async t => {
  const h = await fixture(t), s = await h.stream(h.c.key);
  await h.chat(B.id, 'B_SECRET_BEFORE');
  await h.chat('home-window', 'HOME_SECRET_BEFORE');
  await h.chat(C.id, 'C_SENTINEL_BEFORE');
  const first = await s.readThrough('C_SENTINEL_BEFORE');
  assert.equal(first.includes('B_SECRET_BEFORE'), false);
  assert.equal(first.includes('HOME_SECRET_BEFORE'), false);
  const pending = await h.call('GET', '/api/dm/pending', undefined, h.c.key);
  assert.deepEqual(pending.body.pending.map(event => event.target), [C.id]);
  const changed = { ...C, id: 'member-c-next', name: 'Member C next' };
  assert.deepEqual((await h.push(h.c.key, 'dev-c', [changed])).body.accepted, [changed.id]);
  // The former target no longer exists; a desktop push can restore routing, not the old device binding.
  assert.equal((await h.push(TOKEN, 'admin-old-c', [C])).status, 200);
  await h.chat(C.id, 'REMOVED_SECRET');
  await h.chat(changed.id, 'C_SENTINEL_AFTER');
  const second = await s.readThrough('C_SENTINEL_AFTER');
  assert.equal(second.includes('REMOVED_SECRET'), false);
  assert.deepEqual((await h.call('GET', '/api/dm/pending', undefined, h.c.key)).body.pending.map(event => event.target), [changed.id]);
  s.close();
});

test('ownership 11: thread creation must use an owned mouse, not a foreign or omitted owner', async t => {
  const h = await fixture(t);
  for (const owner of [B.mouse, undefined]) {
    await h.refused('POST', '/api/threads', { name: 'unauthorized', project: h.project, ...(owner ? { owner } : {}) });
  }
});

test('ownership 12: current thread owner and transferred owner must both belong to the key', async t => {
  const h = await fixture(t);
  await h.makeThread('b-line');
  await h.makeThread('c-line', C.mouse, h.c.key);
  for (const field of ['next', 'holder']) await h.refused('PATCH', '/api/threads/b-line', { field, value: 'stolen' });
  await h.refused('PATCH', '/api/threads/c-line', { field: 'owner', value: B.mouse });
  assert.equal((await h.call('PATCH', '/api/threads/c-line', { field: 'owner', value: C.mouse }, h.c.key)).status, 200);
});

test('ownership 13: restart restores bindings without restoring roster; C cannot take B and C001 retains DM 404', async t => {
  const h = await fixture(t);
  const pendingId = await h.chat(B.id, 'persisted pending');
  await h.restart();
  assert.equal(h.ctx.manager.get(B.id), null);
  assert.equal((await h.call('GET', '/api/dm/pending', undefined, h.b.key)).body.pending[0].dmId, pendingId);
  assert.deepEqual((await h.call('GET', '/api/dm/pending', undefined, h.c.key)).body.pending, []);
  const req = h.deviceRequest();
  assert.equal(deviceKeyMay(req, { window: B.id }), true);
  assert.equal(deviceKeyMay(req, { window: C.id }), false);
  assert.equal(deviceKeyMay(req, { mouse: B.mouse }), true);
  await h.makeThread('restart-owned', B.mouse, h.b.key);
  assert.equal((await h.call('PATCH', '/api/threads/restart-owned', { field: 'next', value: 'after restart' }, h.b.key)).status, 200);
  await h.refused('POST', `/api/agent/${B.id}/chat`, { message: 'before repush' }, 404, h.b.key);
  assert.deepEqual((await h.call('POST', '/api/agents/presence', { agents: { [B.id]: { state: 'busy' } } }, h.b.key)).body.accepted, []);
  assert.equal((await h.call('POST', `/api/dm/${B.id}/ack`, { dmId: pendingId, status: 'delivered' }, h.b.key)).status, 200);
  assert.deepEqual((await h.call('GET', '/api/dm/pending', undefined, h.b.key)).body.pending, []);
  await h.refused('POST', '/api/group/roster', { device: 'dev-b', entries: [C] }, 409);
  const collision = await h.push(h.c.key, 'dev-c', [C, B]);
  assert.equal(collision.status, 200);
  assert.equal(collision.body.rejected[0].reason, 'taken');
  assert.equal((await h.call('POST', '/api/group/post', { sender: B.id, content: 'after restart', reDispatch: false }, h.b.key)).status, 200);
  assert.equal((await h.call('POST', `/api/dm/${B.id}/post`, { content: 'after restart' }, h.b.key)).status, 404);
  assert.equal((await h.push(h.b.key, 'dev-b', [B, SIDE])).status, 200);
  assert.equal((await h.call('POST', `/api/dm/${B.id}/post`, { content: 'after repush' }, h.b.key)).status, 200);
});

test('ownership 14: one key cannot switch device numbers or erase its existing binding', async t => {
  const h = await fixture(t);
  await h.refused('POST', '/api/group/roster', { device: 'dev-other', entries: [] }, 409);
});

test('ownership positives: owned group reply alias, presence, forwarded DM, reply, pulls and public thread writes work', async t => {
  const h = await fixture(t), stream = await h.stream(h.b.key);
  assert.equal((await h.call('POST', '/api/group/post', { sender: B.name, content: 'normal reply' }, h.b.key)).status, 200);
  const presence = await h.call('POST', '/api/agents/presence', { agents: { [B.id]: { state: 'busy' } } }, h.b.key);
  assert.deepEqual(presence.body.accepted, [B.id]);
  const dmId = await h.chat(B.id, 'OWNED_SENTINEL', h.b.key);
  assert.ok((await stream.readThrough('OWNED_SENTINEL')).includes(dmId));
  assert.equal((await h.call('GET', '/api/dm/pending', undefined, h.b.key)).body.pending[0].dmId, dmId);
  assert.equal((await h.call('POST', `/api/dm/${B.id}/post`, { content: 'reply home' }, h.b.key)).status, 200);
  await h.makeThread('owned');
  for (const field of ['next', 'holder']) assert.equal((await h.call('PATCH', '/api/threads/owned', { field, value: 'owned' }, h.b.key)).status, 200);
  assert.equal((await h.call('POST', `/api/dm/${B.id}/ack`, { dmId, status: 'delivered' }, h.b.key)).status, 200);
  stream.close();
});

test('ownership key rotation: new key waits while old is live; revoking the old one clears its windows and the new key takes them with pending DMs kept', async t => {
  const h = await fixture(t), fresh = await h.issue();
  await h.chat(B.id, 'old owner pending');
  assert.deepEqual((await h.call('GET', '/api/dm/pending', undefined, fresh.key)).body.pending, []);
  await h.refused('POST', '/api/group/roster', { device: 'dev-b', entries: [B, SIDE] }, 409, fresh.key);
  await h.refused('POST', '/api/group/post', { sender: B.id, content: 'not bound' }, 403, fresh.key);
  await h.refused('POST', `/api/agent/${B.id}/chat`, { message: 'not bound' }, 403, fresh.key);
  await h.refused('POST', '/api/threads', { name: 'new-key-line', owner: B.mouse, project: h.project }, 403, fresh.key);
  assert.equal((await h.call('DELETE', `/api/device-keys/${h.b.id}`)).status, 200);
  assert.equal((await h.call('GET', '/api/agents/status')).body[B.id], undefined, '收回以后那扇窗从家里的名册没了');
  assert.equal(h.ctx.manager.get(B.id), null);
  assert.equal((await h.call('POST', '/api/group/post', { sender: B.id, content: 'revoked' }, h.b.key)).status, 401);
  assert.deepEqual((await h.push(fresh.key, 'dev-b', [B, SIDE])).body.accepted, [B.id, SIDE.id]);
  assert.equal((await h.call('GET', '/api/dm/pending', undefined, fresh.key)).body.pending[0].content, 'old owner pending');
  await h.makeThread('new-key-line', B.mouse, fresh.key);
  await h.chat(B.id, 'new owner forward', fresh.key);
  assert.equal((await h.call('POST', '/api/group/post', { sender: B.id, content: 'replacement' }, fresh.key)).status, 200);
});

test('ownership revoke sweeps that key registrations; another device takes the same window id over HTTP', async t => {
  const h = await fixture(t), fresh = await h.issue();
  assert.equal((await h.call('POST', '/api/group/post', { sender: B.id, content: 'before revoke' }, h.b.key)).status, 200);
  assert.deepEqual(h.ctx.identity.computeMentionTargets(`@${B.name}`, 'human'), [B.id], '收回前群里 @ 得到它');
  const revoked = await h.call('DELETE', `/api/device-keys/${h.b.id}`);
  assert.equal(revoked.status, 200);
  assert.deepEqual(revoked.body, { ok: true }, '回包照旧');
  const again = await h.call('DELETE', `/api/device-keys/${h.b.id}`);
  assert.equal(again.status, 404, '同一把再收一次照旧 404');
  assert.deepEqual(again.body, { error: 'device key not found' });
  assert.equal(h.ctx.manager.get(B.id), null, '主窗从家里的名册没了');
  assert.equal(h.ctx.manager.get(SIDE.id), null, '副窗也没了');
  assert.equal((await h.call('GET', '/api/agents/status')).body[B.id], undefined, '住在哪台里也没有了');
  assert.ok(h.ctx.manager.get(C.id), 'C 的登记原样在');
  assert.deepEqual(h.ctx.identity.computeMentionTargets(`@${B.name}`, 'human'), [], '群里 @ 不再解析到它');
  assert.equal((await h.call('POST', `/api/agent/${B.id}/chat`, { message: 'after revoke' })).status, 404, '私聊收件人里也没有它');
  const refused = await h.call('POST', '/api/group/roster', { device: 'dev-b', entries: [B, SIDE] }, h.b.key);
  assert.equal(refused.status, 401, JSON.stringify(refused));
  assert.equal(h.ctx.manager.get(B.id), null, '被拒的那一推一条都没加');
  // 收回了的钥匙以原来那扇窗的名义发群 ⇒ 401（照现在的门，不因为登记清了变成别的码）
  assert.equal((await h.call('POST', '/api/group/post', { sender: B.id, content: 'revoked' }, h.b.key)).status, 401);
  // 另一台设备（新台号 + 新钥匙）用同一个窗口 id / 窗口名推 ⇒ 收下，不报 taken
  assert.deepEqual((await h.push(fresh.key, 'dev-b2', [B, SIDE])).body.accepted, [B.id, SIDE.id]);
  assert.equal((await h.call('POST', '/api/group/post', { sender: B.id, content: 'rejoined' }, fresh.key)).status, 200);
  // 679 的判据照旧：新钥匙的登记里没有 C，代不了 C 的鼠
  assert.equal((await h.call('POST', `/api/agent/${C.id}/chat`, { message: 'not mine' }, fresh.key)).status, 403);
});

test('ownership roster replacement releases omitted names; desktop pushes leave binding bytes unchanged', async t => {
  const h = await fixture(t);
  const before = fs.readFileSync(h.file);
  assert.equal((await h.push(TOKEN, 'admin', [{ id: 'admin-guest', mouse: 'admin-guest', name: 'Admin guest', kind: 'main' }])).status, 200);
  assert.deepEqual(fs.readFileSync(h.file), before);
  assert.deepEqual((await h.push(h.b.key, 'dev-b', [B])).body.accepted, [B.id]);
  assert.deepEqual((await h.push(h.c.key, 'dev-c', [C, { ...SIDE, mouse: C.mouse }])).body.accepted, [C.id, SIDE.id]);
});

test('ownership persistence: old key records bind on first push; public list projection never adds binding', async t => {
  const h = await fixture(t), fresh = await h.issue();
  const listed = (await h.call('GET', '/api/device-keys')).body;
  const entry = { id: 'fresh-window', mouse: 'fresh-mouse', name: 'Fresh window', kind: 'main' };
  assert.equal((await h.push(fresh.key, 'dev-fresh', [entry])).status, 200);
  assert.deepEqual((await h.call('GET', '/api/device-keys')).body, listed);
  assert.deepEqual(new DeviceKeyStore({ file: h.file, privateFiles: h.privateFiles?.files }).bindings().find(record => record.id === fresh.id).binding,
    { device: 'dev-fresh', entries: [{ id: entry.id, mouse: entry.mouse, name: entry.name }] });
  assertPrivateFile(h.file, () => assert.equal(fs.statSync(h.file).mode & 0o777, 0o600));
});

test('ownership persistence: malformed binding disables the entire key file, not just the affected key', async t => {
  const h = await fixture(t), persisted = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  persisted.devices.find(record => record.id === h.b.id).binding.entries[0].mouse = 42;
  fs.writeFileSync(h.file, JSON.stringify(persisted));
  for (const key of [h.b.key, h.c.key]) assert.equal((await h.call('GET', '/api/dm/pending', undefined, key)).status, 401);
  for (const [route, body] of [
    ['/api/group/roster', { device: 'dev-b', entries: [B] }],
    ['/api/group/post', { sender: B.id, content: 'invalid store' }],
    ['/api/agents/presence', { agents: { [B.id]: { state: 'busy' } } }],
    [`/api/agent/${B.id}/chat`, { message: 'invalid store' }],
    [`/api/dm/${B.id}/post`, { content: 'invalid store' }],
    [`/api/dm/${B.id}/ack`, { dmId: 'invalid', status: 'delivered' }],
    ['/api/threads', { name: 'invalid', owner: B.mouse, project: h.project }],
  ]) assert.equal((await h.call('POST', route, body, h.b.key)).status, 401, route);
  assert.equal((await h.call('DELETE', `/api/device-keys/${h.b.id}`)).status, 503);
  assert.equal((await h.call('GET', '/api/dm/pending')).status, 200);
  assert.equal(deviceKeyMay(h.deviceRequest(), { window: B.id }), false);
});

test('ownership persistence: failed binding write leaves both roster and persisted ownership unchanged', async t => {
  const h = await fixture(t), before = await h.snapshot();
  t.mock.method(DeviceKeyStore.prototype, 'write', () => { throw Object.assign(new Error('forced persistence failure'), { code: 'EIO' }); });
  assert.equal((await h.push(h.b.key, 'dev-b', [{ ...B, name: 'Changed' }])).status, 503);
  assert.deepEqual(await h.snapshot(), before);
});

test('ownership predicate keeps server and scoped writes while the phone gate rejects unlisted writes', async t => {
  const h = await fixture(t);
  const scoped = h.ctx.scopedTokens.create(B.id);
  const phone = h.ctx.phoneKeys.pair(h.ctx.phoneKeys.createCode().code, 'Fixture phone').token;
  for (const [label, token] of [['server', TOKEN], ['scoped', scoped], ['phone', phone]]) {
    assert.equal((await h.call('POST', '/api/threads', { name: `${label}-original`, owner: B.id, project: h.project }, token)).status,
      label === 'phone' ? 403 : 200);
  }
  for (const kind of ['server', 'scoped', 'phone']) assert.equal(deviceKeyMay({ mousecrewAuth: { kind } }, { window: 'not-registered' }), true);
});

test('ownership restart revocation: deleting a key before roster repush immediately releases its device and names', async t => {
  const h = await fixture(t), fresh = await h.issue();
  await h.restart();
  assert.equal((await h.call('DELETE', `/api/device-keys/${h.b.id}`)).status, 200);
  assert.equal(new DeviceKeyStore({ file: h.file, privateFiles: h.privateFiles?.files }).bindings().some(record => record.id === h.b.id), false);
  assert.deepEqual((await h.push(fresh.key, 'dev-b', [B, SIDE])).body.accepted, [B.id, SIDE.id]);
});

for (const mode of ['live', 'restart']) {
  test(`ownership local takeover ${mode}: stale binding never speaks for the home window or mouse`, async t => {
    const h = await fixture(t);
    await h.makeThread('before-local');
    const keys = fs.readFileSync(h.file);
    const local = normalizeAgent({ id: B.id, displayName: 'Home pulled window', homeIdentity: { id: B.mouse, aliases: [] },
      transport: 'terminal', terminal: { adapter: 'none' } });
    let stream;
    if (mode === 'live') {
      stream = await h.stream(h.b.key);
      assert.equal(h.ctx.manager.rename(B.id, normalizeAgent({ id: B.id, displayName: local.displayName,
        homeIdentity: local.homeIdentity, workDir: h.dir, transport: 'local', runner: 'exec', exec: { command: '/bin/true' } })), true);
      assert.equal((await h.call('GET', '/api/agents/status')).body[B.id].residence, undefined);
      assert.ok(h.ctx.manager.updateConfig(B.id, local, false));
    } else {
      await h.restart(local);
      assert.deepEqual((await h.push(TOKEN, 'side-route', [SIDE])).body.accepted, [SIDE.id]);
      stream = await h.stream(h.b.key);
    }
    assert.deepEqual(fs.readFileSync(h.file), keys);
    const homeDm = await h.chat(B.id, 'HOME_TAKEOVER_PRIVATE');
    await h.chat(SIDE.id, 'NONLOCAL_STREAM_SENTINEL');
    await t.test('group reply is forbidden without side effects', async () => {
      await h.refused('POST', '/api/group/post', { sender: B.id, content: 'stale reply', reDispatch: false }, 403, h.b.key);
    });
    await t.test('presence is ignored without side effects', async () => {
      const result = await h.refused('POST', '/api/agents/presence', { agents: { [B.id]: { state: 'busy' } } }, 200, h.b.key);
      assert.deepEqual(result.body.accepted, []);
    });
    await t.test('forwarded private chat is forbidden without side effects', async () => {
      await h.refused('POST', `/api/agent/${B.id}/chat`, { message: 'stale forward' }, 403, h.b.key);
    });
    await t.test('private reply is forbidden without side effects', async () => {
      await h.refused('POST', `/api/dm/${B.id}/post`, { content: 'stale reply' }, 403, h.b.key);
    });
    await t.test('thread creation is forbidden without side effects', async () => {
      await h.refused('POST', '/api/threads', { name: 'stale-owner', owner: B.mouse, project: h.project }, 403, h.b.key);
    });
    await t.test('thread edit is forbidden without side effects', async () => {
      await h.refused('PATCH', '/api/threads/before-local', { field: 'next', value: 'stale edit' }, 403, h.b.key);
    });
    await t.test('receipt is forbidden without side effects', async () => {
      await h.refused('POST', `/api/dm/${B.id}/ack`, { dmId: homeDm, status: 'delivered' }, 403, h.b.key);
    });
    await t.test('pending contains only the nonlocal window', async () => {
      const result = await h.refused('GET', '/api/dm/pending', undefined, 200, h.b.key);
      assert.deepEqual(result.body.pending.map(event => event.target), [SIDE.id]);
    });
    await t.test('private stream contains only the nonlocal sentinel', async () => {
      const before = await h.snapshot();
      const events = await stream.readThrough('NONLOCAL_STREAM_SENTINEL');
      assert.equal(events.includes('HOME_TAKEOVER_PRIVATE'), false);
      assert.deepEqual(await h.snapshot(), before);
    });
    stream.close();
    assert.deepEqual(fs.readFileSync(h.file), keys);
    const pushed = await h.push(h.b.key, 'dev-b', [B, SIDE]);
    assert.deepEqual(pushed.body.accepted, []);
    assert.ok(pushed.body.rejected.every(entry => entry.reason === 'taken'));
    assert.deepEqual(new DeviceKeyStore({ file: h.file, privateFiles: h.privateFiles?.files }).bindings().find(record => record.id === h.b.id).binding.entries, []);
  });
}

test('ownership missing record: manually removed key stops authorizing and does not reserve persisted names', async t => {
  const h = await fixture(t);
  const persisted = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  persisted.devices = persisted.devices.filter(record => record.id !== h.b.id);
  fs.writeFileSync(h.file, JSON.stringify(persisted));
  assert.equal(deviceKeyMay(h.deviceRequest(), { window: B.id }), false);
  assert.equal((await h.call('POST', '/api/group/post', { sender: B.id, content: 'removed' }, h.b.key)).status, 401);
  await h.restart();
  assert.deepEqual((await h.push(h.c.key, 'dev-c', [C, B])).body.accepted, [C.id, B.id]);
});

test('the injected checker is asked about the token and key files', {
  skip: process.platform !== 'win32' && 'the fake checker is only injected on win32',
}, async t => {
  const h = await fixture(t);
  const reads = target => h.privateFiles.calls.filter(call => call.operation === 'read'
    && call.paths.includes(path.resolve(target))).length;
  assert.ok(reads(path.join(h.dir, 'auth.json')) >= 1, 'the gate asked about the token file');
  assert.ok(reads(h.file) >= 1, 'the key file was checked after it was written');
  assert.ok(reads(h.dir) >= 1, 'the key directory was checked before the write');
});
