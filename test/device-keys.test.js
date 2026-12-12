const { createDeliveryFlowStub } = require('./delivery-flow-stub.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { build } = require('../src/server');
const DeviceKeyStore = require('../src/lib/device-keys');
const assertPrivateFile = require('./assert-private-file');
const perms = require('./permission-fixture');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');
const { LogBook } = require('../src/lib/logbook');

const TOKEN = 'device-test-desktop-token';

async function fixture(t, homeBridge, agents = [], workspaces = [], reuseDir = null, { realPrivateFiles = false, cells } = {}) {
  const dir = reuseDir || fs.mkdtempSync(path.join(os.tmpdir(), 'device-key-http-'));
  const tokenFile = path.join(dir, 'auth.json');
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const privateFiles = process.platform === 'win32' && !realPrivateFiles ? createFakeWindowsPrivateFiles() : null;
  const deliveryFlow = createDeliveryFlowStub({ cells,
    onStamp: (order, flow) => ctx.store.order.setDeliveryFlow.run(JSON.stringify(flow), order.id) });
  const ctx = build({ config: {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'store.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, notify: { type: 'none' }, delivery: {}, nudge: { enabled: false },
    contextWatch: { enabled: false }, crewMcp: true, workspaces,
    ...(homeBridge ? { homeBridge } : {}),
  }, agents }, { ...(privateFiles ? { privateFiles: privateFiles.files } : {}), deliveryFlow });
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  // 家整台停掉重起：同一个数据目录再 build 一次，内存里那份名册和登记都没了，
  // 盘上的（设备钥匙的 binding、待递）还在 —— reuseDir 就是这条路的入口。
  let stopped = false;
  const stop = async ({ keepDir = false } = {}) => {
    if (stopped) return;
    stopped = true;
    ctx.homeBridge?.destroy();
    ctx.login.destroy();
    ctx.projectDocuments.detach();
    ctx.meetings.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.threadWatcher.stop();
    ctx.lifetick.stop();
    ctx.watchdogFollowup.stop();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (!keepDir) fs.rmSync(dir, { recursive: true, force: true });
  };
  t.after(() => stop());
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (method, route, body, token = TOKEN, headers = {}) => fetch(base + route, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const issue = async () => {
    const response = await request('POST', '/api/device-keys', { name: '成员设备', issueId: randomUUID() });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { dir, ctx, request, issue, stop, file: DeviceKeyStore.deviceKeysFile(tokenFile), tokenFile, privateFiles };
}

function storeFixture(t, { realPrivateFiles = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-key-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'device-keys.json');
  const privateFiles = process.platform === 'win32' && !realPrivateFiles ? createFakeWindowsPrivateFiles() : null;
  return { dir, file, privateFiles, store: new DeviceKeyStore({ file, privateFiles: privateFiles?.files }) };
}


test('device key can read group attachments but not escaped paths or legacy uploads', async t => {
  const h = await fixture(t), { key, id } = await h.issue();
  const DmAttachments = require('../src/lib/dm-attachments');
  const file = new DmAttachments(h.dir, 'group').save([{ name: 'group.txt', type: 'text/plain', data: Buffer.from('group-proof').toString('base64') }]).records[0].path;
  const route = target => `/api/group/attachment?path=${encodeURIComponent(target)}`;
  const good = await h.request('GET', route(file), undefined, key);
  assert.equal(good.status, 200); assert.equal(await good.text(), 'group-proof');
  const outside = path.join(h.dir, 'outside.txt'); fs.writeFileSync(outside, 'outside-proof');
  const link = path.join(path.dirname(file), 'outside-link'); fs.symlinkSync(outside, link);
  const dangling = path.join(path.dirname(file), 'dangling-link'); fs.symlinkSync(outside + '.missing', dangling);
  for (const target of [outside, link, dangling, path.join(path.dirname(file), '..', '..', '..', 'outside.txt')]) {
    const response = await h.request('GET', route(target), undefined, key);
    assert.equal(response.status, 404); assert.doesNotMatch(await response.text(), /outside-proof/);
  }
  assert.equal((await h.request('GET', '/uploads/example', undefined, key)).status, 403);
  assert.equal((await h.request('GET', route(file), undefined, null)).status, 401);
  assert.equal((await h.request('DELETE', `/api/device-keys/${id}`)).status, 200);
  assert.equal((await h.request('GET', route(file), undefined, key)).status, 401);
});

test('phone key reads the existing home group attachment independently of device scope', async t => {
  const h = await fixture(t);
  const DmAttachments = require('../src/lib/dm-attachments');
  const file = new DmAttachments(h.dir, 'group').save([{ name: 'phone.txt', type: 'text/plain', data: Buffer.from('phone-group-proof').toString('base64') }]).records[0].path;
  const { token } = h.ctx.phoneKeys.pair(h.ctx.phoneKeys.createCode().code, '测试手机');
  const response = await h.request('GET', `/api/v1/group/attachment?path=${encodeURIComponent(file)}`, undefined, token);
  assert.equal(response.status, 200); assert.equal(await response.text(), 'phone-group-proof');
});

test('device key group attachment does not expose an unreadable native path', async t => {
  const h = await fixture(t), { key } = await h.issue();
  const DmAttachments = require('../src/lib/dm-attachments');
  const store = new DmAttachments(h.dir, 'group');
  const saved = store.save([{ name: 'private.txt', type: 'text/plain', data: Buffer.from('private-bytes').toString('base64') }]);
  const file = saved.records[0].path;
  // Windows 上 chmod 只改只读那一位，读权限不变 —— 用共用夹具造「读不了」（Windows 上拒访问控制表）
  await perms.restrictingAsync(file, 0, 0o600, async () => {
    const response = await h.request('GET', `/api/group/attachment?path=${encodeURIComponent(file)}`, undefined, key);
    const text = await response.text();
    assert.ok(response.status >= 400);
    assert.ok(!text.includes(file));
    assert.ok(!text.includes('private-bytes'));
  });
});

test('device key group attachment hides a file disappearing just before open', async t => {
  const h = await fixture(t), { key } = await h.issue();
  const DmAttachments = require('../src/lib/dm-attachments');
  const file = new DmAttachments(h.dir, 'group').save([{ name: 'gone.txt', type: 'text/plain', data: Buffer.from('gone-proof').toString('base64') }]).records[0].path;
  const original = fs.createReadStream; let removed = false;
  fs.createReadStream = function (name, ...args) {
    if (name === file) { removed = true; fs.unlinkSync(file); }
    return original.call(this, name, ...args);
  };
  let response, text;
  try { response = await h.request('GET', `/api/group/attachment?path=${encodeURIComponent(file)}`, undefined, key); text = await response.text(); }
  finally { fs.createReadStream = original; }
  assert.equal(removed, true); assert.equal(response.status, 500);
  assert.ok(!text.includes(file)); assert.ok(!text.includes('gone-proof'));
});

test('device key group attachment hides an inaccessible directory path', async t => {
  const h = await fixture(t), { key } = await h.issue();
  const DmAttachments = require('../src/lib/dm-attachments');
  const store = new DmAttachments(h.dir, 'group');
  const saved = store.save([{ name: 'private.txt', type: 'text/plain', data: Buffer.from('private-bytes').toString('base64') }]);
  const file = saved.records[0].path, directory = path.dirname(file);
  await perms.restrictingAsync(directory, 0, 0o700, async () => {
    const response = await h.request('GET', `/api/group/attachment?path=${encodeURIComponent(file)}`, undefined, key);
    const text = await response.text();
    assert.ok(response.status >= 400);
    assert.ok(!text.includes(file), 'native error must not expose the path');
  });
});

test('device key file is refused through the real file browser HTTP entry', async t => {
  const h = await fixture(t);
  await h.issue();
  const root = path.parse(h.file).root;
  const location = process.platform === 'win32' ? `disk:${root[0].toUpperCase()}` : 'disk';
  const target = process.platform === 'win32' ? path.relative(root, h.file) : h.file;
  const response = await h.request('GET', `/api/files/file?location=${location}&path=${encodeURIComponent(target)}`);
  assert.equal(response.status, 403);
});

test('device key cannot read a registered window upload through file browser', async t => {
  const h = await fixture(t), { key } = await h.issue();
  const registered = await h.request('POST', '/api/group/roster', { device: 'member-device', entries: [
    { id: 'member-window', mouse: 'member', name: 'Member window', kind: 'main' },
  ] }, key);
  assert.equal(registered.status, 200);
  const DmAttachments = require('../src/lib/dm-attachments');
  const directory = DmAttachments.homeDirectory(h.dir);
  fs.mkdirSync(directory);
  const store = new DmAttachments(directory, 'member-window');
  const saved = store.save([{ name: 'word.txt', type: 'text/plain', data: Buffer.from('private-file-bytes').toString('base64') }]);
  const response = await h.request('GET', `/api/files/file?location=upload%3Amember-window&path=${encodeURIComponent(saved.records[0].path)}`, undefined, key);
  assert.equal(response.status, 403);
  assert.doesNotMatch(await response.text(), /private-file-bytes/);
});

test('device-key 0640 invalidates the complete key store', {
  skip: process.platform === 'win32' && 'device-keys.reload uses ACLs on win32; 0640 is POSIX-only',
}, t => {
  const h = storeFixture(t), record = h.store.issue('device', randomUUID());
  fs.chmodSync(h.file, 0o640);
  h.store.reload();
  assert.equal(h.store.invalid, true);
  assert.equal(h.store.authenticate(record.key), null);
  assert.throws(() => h.store.list(), /unavailable/);
});

test('device-key EIO leaves the original file unchanged and removes the temporary file', t => {
  const h = storeFixture(t);
  h.store.issue('original', randomUUID());
  const before = fs.readFileSync(h.file);
  t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('forced file flush failure'), { code: 'EIO' }); });
  assert.throws(() => h.store.issue('replacement', randomUUID()), { code: 'EIO' });
  assert.equal(Buffer.compare(fs.readFileSync(h.file), before), 0);
  assert.deepEqual(fs.readdirSync(h.dir), ['device-keys.json']);
  assert.equal(new DeviceKeyStore({ file: h.file, privateFiles: h.privateFiles?.files }).list().length, 1);
});

test('device-key rebinding an unchanged roster leaves the key file alone; a changed roster rewrites it', t => {
  const h = storeFixture(t);
  const record = h.store.issue('member', randomUUID());
  const binding = { device: 'member-pc', entries: [{ id: 'win-a', name: 'Alpha', mouse: 'alpha' }] };
  h.store.bindRoster(record.id, binding);
  const stat = () => fs.statSync(h.file, { bigint: true });
  const first = stat(), body = fs.readFileSync(h.file, 'utf8');
  h.store.bindRoster(record.id, structuredClone(binding));
  const second = stat();
  assert.equal(second.ino, first.ino, 'rebinding the same roster replaced the key file');
  assert.equal(second.mtimeNs, first.mtimeNs, 'rebinding the same roster touched the key file');
  assert.equal(fs.readFileSync(h.file, 'utf8'), body);
  const changed = { device: 'member-pc', entries: [...binding.entries, { id: 'win-b', name: 'Beta', mouse: 'beta' }] };
  h.store.bindRoster(record.id, changed);
  assert.notEqual(stat().ino, first.ino, 'a changed roster must replace the key file');
  assert.deepEqual(h.store.bindings().find(item => item.id === record.id).binding, changed);
  assert.deepEqual(new DeviceKeyStore({ file: h.file, privateFiles: h.privateFiles?.files }).bindings()
    .find(item => item.id === record.id).binding, changed);
});

test('device-key Users:R invalidates the complete key store', {
  skip: process.platform !== 'win32' && 'device-keys.reload calls the shared ACL reader only on win32',
}, t => {
  const h = storeFixture(t, { realPrivateFiles: true }), record = h.store.issue('device', randomUUID());
  new WindowsAclFixture().grantRead(h.file, 'S-1-5-32-545');
  h.store.reload();
  assert.equal(h.store.invalid, true);
  assert.equal(h.store.authenticate(record.key), null);
  assert.throws(() => h.store.list(), /unavailable/);
});

test('device-key Users:R disconnects an already connected device on reload', {
  skip: process.platform !== 'win32' && 'device-keys.reload checks ACLs and disconnects invalid devices on win32',
}, async t => {
  const h = await fixture(t, null, [], [], null, { realPrivateFiles: true }), { key } = await h.issue();
  const response = await h.request('GET', '/api/group/events', undefined, key);
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  await reader.read();
  new WindowsAclFixture().grantRead(h.file, 'S-1-5-32-545');
  assert.equal((await h.request('GET', '/api/group/history', undefined, key)).status, 401);
  assert.equal(await reader.read().then(value => value.done, () => true), true);
});

test('device-key Windows write flushes successfully and reloads the persisted key', {
  skip: process.platform !== 'win32' && 'device-keys.write uses Windows directory and file ACL checks only on win32',
}, t => {
  const h = storeFixture(t, { realPrivateFiles: true }), record = h.store.issue('device', randomUUID());
  assert.equal(new DeviceKeyStore({ file: h.file }).authenticate(record.key).id, record.id);
  assertPrivateFile(h.file);
});

test('device-key Windows write protects a new directory under inheritable Users:R', {
  skip: process.platform !== 'win32' && 'device-keys.write calls ensureDirectory only on win32',
}, t => {
  const h = storeFixture(t, { realPrivateFiles: true }), acl = new WindowsAclFixture();
  acl.grantRead(h.dir, 'S-1-5-32-545');
  const directory = path.join(h.dir, 'new-keys'), file = path.join(directory, 'device-keys.json');
  const store = new DeviceKeyStore({ file });
  const record = store.issue('device', randomUUID());
  assert.equal(acl.read(directory).protected, true);
  assertPrivateFile(directory);
  assertPrivateFile(file);
  assert.equal(new DeviceKeyStore({ file }).authenticate(record.key).id, record.id);
});

test('device-key Windows write refuses an existing Users:R directory without changing its ACL', {
  skip: process.platform !== 'win32' && 'device-keys.write calls ensureDirectory only on win32',
}, t => {
  const h = storeFixture(t, { realPrivateFiles: true }), acl = new WindowsAclFixture();
  acl.grantRead(h.dir, 'S-1-5-32-545');
  const before = acl.read(h.dir).sddl;
  assert.throws(() => h.store.issue('device', randomUUID()), { code: 'PRIVATE_FILE_UNSAFE' });
  assert.equal(acl.read(h.dir).sddl, before);
  assert.equal(fs.existsSync(h.file), false);
  assert.deepEqual(fs.readdirSync(h.dir), []);
});

const forbidden = [
  ['GET', '/api/agents'],
  ['POST', '/api/device-keys'],
  ['DELETE', '/api/device-keys/x'],
  ['POST', '/api/phone/codes'],
  ['POST', '/api/agent/x/shell'],
  ['POST', '/mcp/crew'],
  ['PUT', '/api/agents/x/env'],
  ['GET', '/API/AGENTS/'],
  ['POST', '/api/device-keys/'],
];
for (const [method, route] of forbidden) {
  test(`device key refuses ${method} ${route} at the production HTTP gate`, async t => {
    const h = await fixture(t), { key, id } = await h.issue();
    assert.equal((await h.request(method, route, undefined, key)).status, 403);
    const logs = fs.readFileSync(path.join(h.dir, 'server-log.jsonl'), 'utf8');
    assert.ok(logs.includes(id));
    assert.equal(logs.includes(key), false);
  });
}

test('device issue/list persist only hashes, survive reload, and require desktop identity', async t => {
  const h = await fixture(t), record = await h.issue();
  assert.deepEqual(Object.keys(record).sort(), ['createdAt', 'id', 'key', 'name']);
  const listed = await (await h.request('GET', '/api/device-keys')).json();
  const persisted = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  assert.deepEqual(listed, { devices: [{ id: record.id, name: record.name, createdAt: record.createdAt, issueId: persisted.devices[0].issueId }] });
  assert.match(listed.devices[0].issueId, /^[a-f0-9-]{36}$/);
  assertPrivateFile(h.file, () => {
    assert.equal(fs.statSync(h.file).mode & 0o777, 0o600);
  });
  assert.equal(fs.readFileSync(h.file, 'utf8').includes(record.key), false);
  assert.equal(new DeviceKeyStore({ file: h.file, privateFiles: h.privateFiles?.files }).authenticate(record.key).id, record.id);
  const code = await (await h.request('POST', '/api/phone/codes')).json();
  const phone = await (await h.request('POST', '/api/phone/pair', { code: code.code }, null)).json();
  const scoped = h.ctx.scopedTokens.create('window');
  for (const token of [phone.token, scoped]) {
    for (const [method, route] of [['POST', '/api/device-keys'], ['GET', '/api/device-keys'], ['DELETE', `/api/device-keys/${record.id}`]]) {
      assert.equal((await h.request(method, route, method === 'POST' ? { name: 'no' } : undefined, token)).status, 403);
    }
  }
  for (const body of [{ name: '' }, { name: 'x\ny' }, { name: 'x', extra: true }, []]) {
    assert.equal((await h.request('POST', '/api/device-keys', body)).status, 400);
  }
});

test('device key walks the member doors home: roster, group reply, presence, pulls, DM home', async t => {
  const h = await fixture(t), { key } = await h.issue();
  const entries = [{ id: 'b', mouse: 'b', name: 'B鼠', kind: 'main', thread: null, collected: false }];
  const reg = await h.request('POST', '/api/group/roster', { device: 'dev-b', entries }, key);
  assert.equal(reg.status, 200, '设备钥匙推名册放行');
  assert.deepEqual((await reg.json()).accepted, ['b']);
  const roster = await (await h.request('GET', '/api/roster?group=app')).json();
  assert.ok(roster.roster.some(row => row.id === 'b'), '登记上了');
  const presence = await h.request('POST', '/api/agents/presence', { agents: { b: { state: 'online' } } }, key);
  assert.equal(presence.status, 200);
  assert.deepEqual((await presence.json()).accepted, ['b']);
  const reply = await h.request('POST', '/api/group/post', { sender: 'b', content: '群里这句回家' }, key);
  assert.equal(reply.status, 200, '群回话回家放行');
  assert.equal((await h.request('GET', '/api/group/history', undefined, key)).status, 200, '群拉取放行');
  assert.equal((await h.request('GET', '/api/dm/pending', undefined, key)).status, 200, '私聊拉取放行');
  const dm = await h.request('POST', '/api/dm/b/post', { content: '私聊回家这句' }, key);
  assert.equal(dm.status, 200, '私聊回家放行');
  const history = await (await h.request('GET', '/api/agent/b/history')).json();
  assert.ok(history.messages.some(m => m.content === '私聊回家这句'), '私聊落到家里那只鼠的对话');
});

test('roster registration still refuses phone key, window token, and no token; the registry stays empty', async t => {
  const h = await fixture(t);
  const code = await (await h.request('POST', '/api/phone/codes')).json();
  const phone = await (await h.request('POST', '/api/phone/pair', { code: code.code }, null)).json();
  const scoped = h.ctx.scopedTokens.create('window');
  const body = { device: 'd', entries: [{ id: 'b', mouse: 'b', name: 'B鼠', kind: 'main', thread: null, collected: false }] };
  assert.equal((await h.request('POST', '/api/group/roster', body, phone.token)).status, 403, '手机钥匙 403');
  assert.equal((await h.request('POST', '/api/group/roster', body, scoped)).status, 403, '窗口令牌 403');
  assert.equal((await h.request('POST', '/api/group/roster', body, null)).status, 401, '没令牌 401');
  assert.deepEqual(await (await h.request('GET', '/api/roster?group=app')).json(), { roster: [] }, '登记不动');
});

test('issueId rejects duplicate issuance and locates an interrupted issuance without touching same-name peers', async t => {
  const h = await fixture(t), issueId = randomUUID();
  assert.equal((await h.request('POST', '/api/device-keys', { name: '同名设备' })).status, 400);
  assert.equal((await h.request('POST', '/api/device-keys', { name: '同名设备', issueId: 'bad' })).status, 400);
  assert.equal((await h.request('POST', '/api/device-keys', { name: '同名设备', issueId })).status, 200);
  const peer = await (await h.request('POST', '/api/device-keys', { name: '同名设备', issueId: randomUUID() })).json();
  assert.equal((await h.request('POST', '/api/device-keys', { name: '同名设备', issueId })).status, 409);
  const { devices } = await (await h.request('GET', '/api/device-keys')).json();
  assert.equal(devices.length, 2);
  const interrupted = devices.find(record => record.issueId === issueId);
  assert.ok(interrupted);
  assert.equal((await h.request('DELETE', `/api/device-keys/${interrupted.id}`)).status, 200);
  const remaining = await (await h.request('GET', '/api/device-keys')).json();
  assert.equal(remaining.devices.length, 1);
  assert.equal(remaining.devices[0].id, peer.id);
  assert.equal((await h.request('POST', '/api/device-keys', { name: '同名设备', issueId })).status, 409);
});

test('allowed history variants follow Express casing and trailing slash; wrong verbs remain forbidden', async t => {
  const h = await fixture(t), { key } = await h.issue();
  for (const route of ['/api/group/history', '/API/GROUP/HISTORY/', '/api/group/history/?room=all']) {
    const response = await h.request('GET', route, undefined, key);
    assert.equal(response.status, 200);
    assert.ok(Array.isArray((await response.json()).messages));
  }
  assert.equal((await h.request('POST', '/api/group/history', {}, key)).status, 403);
  assert.equal((await h.request('GET', '/api/group/history/extra', undefined, key)).status, 403);
});

test('revoking a device key closes its live group stream and refuses the same key immediately', async t => {
  const h = await fixture(t), { id, key } = await h.issue();
  const response = await h.request('GET', '/api/group/events', undefined, key);
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  await reader.read();
  assert.equal((await h.request('DELETE', `/api/device-keys/${id}`)).status, 200);
  const closed = await reader.read().then(value => value.done, () => true);
  assert.equal(closed, true);
  assert.equal((await h.request('GET', '/api/group/history', undefined, key)).status, 401);
  assert.deepEqual(await (await h.request('GET', '/api/device-keys')).json(), { devices: [] });
});

for (const damage of ['permissions', 'content']) {
  test(`device key file ${damage} fails closed while the desktop token remains usable`, async t => {
    const h = await fixture(t, null, [], [], null, { realPrivateFiles: damage === 'permissions' }), { key } = await h.issue();
    if (damage === 'permissions') {
      if (process.platform === 'win32') new WindowsAclFixture().grantRead(h.file, 'S-1-5-32-545');
      else fs.chmodSync(h.file, 0o644);
    } else fs.writeFileSync(h.file, '{bad');
    assert.equal((await h.request('GET', '/api/group/history', undefined, key)).status, 401);
    assert.equal((await h.request('GET', '/api/group/history')).status, 200);
    assert.equal((await h.request('POST', '/api/device-keys', { name: 'no', issueId: randomUUID() })).status, 503);
  });
}

test('fake, absent, and one-character-modified keys never authenticate', async t => {
  const h = await fixture(t), { key } = await h.issue();
  for (const token of ['not-a-key', null, `${key[0] === 'a' ? 'b' : 'a'}${key.slice(1)}`]) {
    assert.equal((await h.request('GET', '/api/group/history', undefined, token)).status, 401);
  }
});

for (const kind of [undefined, 'mousecrew']) {
  test(`home group snapshot passes parsed kind ${kind || 'external'} unchanged through HTTP`, async t => {
    const { readHomeBridge } = require('../src/lib/home-bridge-config');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-home-kind-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'home-bridge.json');
    fs.writeFileSync(file, JSON.stringify({ privateUrl: 'http://127.0.0.1:1', publicUrl: 'http://127.0.0.1:1',
      tokenFile: 'unused-token.json', ...(kind ? { kind } : {}), group: { room: 'group-dev', name: '家', members: [] } }));
    const h = await fixture(t, readHomeBridge(file, value => path.join(dir, value)));
    assert.equal((await (await h.request('GET', '/api/home-group')).json()).kind, kind || 'external');
  });
}

for (const [name, route] of [['project creation', '/api/projects'], ['window shell', '/api/agent/window/shell']]) {
  test(`device key forbids ${name} outside its allowed doors`, async t => {
    const h = await fixture(t), { key, id } = await h.issue();
    assert.equal((await h.request('POST', route, {}, key)).status, 403);
    const logs = fs.readFileSync(path.join(h.dir, 'server-log.jsonl'), 'utf8');
    assert.ok(logs.includes(`device=${id} name=成员设备`));
  });
}

test('device key reads board data and retains only its owned thread writes', async t => {
  const h = await fixture(t), { key, id } = await h.issue();
  const registered = await h.request('POST', '/api/group/roster', { device: 'member-device', entries: [
    { id: 'member-window', mouse: 'member', name: 'Member window', kind: 'main' },
  ] }, key);
  assert.equal(registered.status, 200);
  assert.deepEqual((await registered.json()).accepted, ['member-window']);
  const project = await (await h.request('POST', '/api/projects', { name: 'Fixture', prefix: 'TST' })).json();
  const order = await (await h.request('POST', '/api/orders', { title: 'read', project_id: project.id, actor: 'human' })).json();
  const created = await h.request('POST', '/api/threads', { name: 'Device line', owner: 'member', project: project.id, kind: 'main' }, key);
  assert.equal(created.status, 200);
  assert.equal((await h.request('PATCH', '/api/threads/Device%20line', { field: 'holder', value: 'member-side' }, key)).status, 200);
  const read = await (await h.request('GET', '/api/threads/Device%20line', undefined, key)).json();
  assert.equal(read.holder, 'member-side');
  for (const route of ['/api/threads?kind=main&limit=50', '/api/orders?open=1', `/api/orders/${order.id}`, '/api/projects']) {
    assert.equal((await h.request('GET', route, undefined, key)).status, 200, route);
  }
  assert.equal((await h.request('DELETE', `/api/device-keys/${id}`)).status, 200);
  assert.equal((await h.request('PATCH', '/api/threads/Device%20line', { field: 'holder', value: 'bad' }, key)).status, 401);
});

test('phone v1 reads stay open while thread writes remain window-only', async t => {
  const h = await fixture(t);
  const project = await (await h.request('POST', '/api/projects', { name: 'Fixture', prefix: 'TST' })).json();
  const order = await (await h.request('POST', '/api/orders', { title: 'read', project_id: project.id, actor: 'human' })).json();
  const code = await (await h.request('POST', '/api/phone/codes')).json();
  const phone = await (await h.request('POST', '/api/phone/pair', { code: code.code }, null)).json();
  const scoped = h.ctx.scopedTokens.create('window');
  for (const [label, token] of [['phone', phone.token], ['window', scoped]]) {
    const name = `${label} line`, route = `/api/threads/${encodeURIComponent(name)}`;
    assert.equal((await h.request('POST', '/api/threads', { name, owner: label === 'window' ? 'window' : 'human', project: project.id, kind: 'main' }, token)).status, label === 'phone' ? 403 : 200);
    assert.equal((await h.request('PATCH', route, { field: 'holder', value: 'fixture' }, token)).status, label === 'phone' ? 403 : 200);
    for (const path of ['/api/threads?kind=main&limit=50', route, '/api/orders?open=1', `/api/orders/${order.id}`, '/api/projects']) {
      const target = label === 'phone' ? path.replace('/api/', '/api/v1/') : path;
      assert.equal((await h.request('GET', target, undefined, token)).status,
        label === 'phone' && path === route ? 404 : 200, `${label} ${target}`);
    }
  }
});

async function privateFixture(t) {
  const h = await fixture(t);
  const response = await h.request('POST', '/api/threads', { name: 'Private fixture', space: 'private', owner: 'human', goal: 'private text', next: 'private next' });
  assert.equal(response.status, 200);
  return h;
}

for (const space of ['private', 'all']) {
  test(`device key never lists private threads with space=${space}`, async t => {
    const h = await privateFixture(t), { key } = await h.issue();
    assert.equal((await h.request('GET', `/api/threads?space=${space}`, undefined, key)).status, 400);
    const response = await h.request('GET', `/api/threads?space=${space}&limit=50`, undefined, key);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { threads: [], nextCursor: null });
  });
}

test('device key reads a private thread as nonexistent', async t => {
  const h = await privateFixture(t), { key } = await h.issue();
  const response = await h.request('GET', '/api/threads/Private%20fixture', undefined, key);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'thread_not_found' });
});

test('device key cannot create a private thread even for its owned mouse', async t => {
  const h = await fixture(t), { key } = await h.issue();
  assert.equal((await h.request('POST', '/api/group/roster', { device: 'member-device', entries: [
    { id: 'member-window', mouse: 'member', name: 'Member window', kind: 'main' },
  ] }, key)).status, 200);
  const response = await h.request('POST', '/api/threads', { name: 'Private denied', space: 'private', owner: 'member', goal: 'private text', next: 'private next' }, key);
  assert.equal(response.status, 403);
  assert.equal((await h.request('GET', '/api/threads/Private%20denied')).status, 404);
});

test('device key cannot turn a public thread private and the stored space stays public', async t => {
  const h = await fixture(t), { key } = await h.issue();
  const project = await (await h.request('POST', '/api/projects', { name: 'Fixture', prefix: 'TST' })).json();
  assert.equal((await h.request('POST', '/api/group/roster', { device: 'member-device', entries: [
    { id: 'member-window', mouse: 'member', name: 'Member window', kind: 'main' },
  ] }, key)).status, 200);
  assert.equal((await h.request('POST', '/api/threads', { name: 'Public fixture', owner: 'member', project: project.id })).status, 200);
  assert.equal((await h.request('PATCH', '/api/threads/Public%20fixture', { field: 'space', value: 'private' }, key)).status, 403);
  assert.equal((await (await h.request('GET', '/api/threads/Public%20fixture')).json()).space, 'public');
});

test('desktop token still reads the private thread hidden from a device', async t => {
  const h = await privateFixture(t);
  const response = await h.request('GET', '/api/threads/Private%20fixture');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).goal, 'private text');
});

test('desktop retry replaces the existing home bridge connection immediately instead of waiting for backoff', async t => {
  const streams = new Set();
  const home = http.createServer((req, res) => {
    if (req.url.includes('/events')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': open\n\n');
      streams.add(res);
      res.on('close', () => streams.delete(res));
    } else if (req.url.startsWith('/api/group/history')) res.end('{"messages":[],"older":null}');
    else if (req.url === '/api/dm/pending') res.end('{"pending":[]}');
    else res.end('{"ok":true}');
  });
  await new Promise(resolve => home.listen(0, '127.0.0.1', resolve));
  t.after(() => { home.closeAllConnections(); home.close(); });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device-home-retry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tokenFile = path.join(root, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'fake-home-token' }), { mode: 0o600 });
  const url = `http://127.0.0.1:${home.address().port}`;
  const h = await fixture(t, { kind: 'external', privateUrl: url, publicUrl: url, tokenFile });
  h.ctx.homeBridge.start();
  const untilConnected = async () => {
    const deadline = Date.now() + 3000;
    while (!h.ctx.homeBridge.status().connected && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(h.ctx.homeBridge.status().connected, true);
  };
  await untilConnected();
  const previous = h.ctx.homeBridge.controller;
  const { key } = await h.issue();
  assert.equal((await h.request('POST', '/api/home-bridge/retry', undefined, key)).status, 403);
  assert.equal((await h.request('POST', '/api/home-bridge/retry')).status, 200);
  assert.equal(previous.signal.aborted, true);
  assert.notEqual(h.ctx.homeBridge.controller, previous);
  await untilConnected();
});

test('device key cannot forward a DM to an unregistered window; other key kinds stay as they were', async t => {
  const { normalizeAgent } = require('../src/config');
  const h = await fixture(t, null, [normalizeAgent({ id: 'term-a', transport: 'terminal', terminal: { adapter: 'none' } })]);
  const userRows = () => h.ctx.store.db
    .prepare("SELECT COUNT(*) AS n FROM messages WHERE channel = 'dm-term-a' AND role = 'user'").get().n;
  const { key } = await h.issue();
  // 未登记窗口不归这把设备钥匙：拒绝，不存私聊。
  const forwarded = await h.request('POST', '/api/agent/term-a/chat', { message: '从成员转来一句' }, key);
  assert.equal(forwarded.status, 403);
  assert.equal(userRows(), 0);
  // 窗口令牌：scoped 名单没有这门 ⇒ 403，没多行
  const scoped = h.ctx.scopedTokens.create('term-a');
  assert.equal((await h.request('POST', '/api/agent/term-a/chat', { message: '窗口令牌' }, scoped)).status, 403);
  assert.equal(userRows(), 0);
  // 没令牌 ⇒ 401，没多行
  assert.equal((await h.request('POST', '/api/agent/term-a/chat', { message: '没令牌' }, null)).status, 401);
  assert.equal(userRows(), 0);
  // 手机私聊从 v1 进来，多一行。
  const { code } = h.ctx.phoneKeys.createCode();
  const { token: phoneToken } = h.ctx.phoneKeys.pair(code, '测试手机');
  assert.equal((await h.request('POST', '/api/v1/agent/term-a/chat', { message: '手机发一句' }, phoneToken)).status, 200);
  assert.equal(userRows(), 1, '手机 v1 私聊照旧落库');
});

async function boardFixture(t, { review = 'home-seat' } = {}) {
  const { normalizeAgent } = require('../src/config');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-device-seat-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const workspaces = [{ id: 'home-seat', displayName: 'Home', workDir,
    homeIdentity: { id: 'local-mouse', aliases: [] } }];
  const agents = [normalizeAgent({ id: 'home-local', workspace: 'home-seat',
    transport: 'terminal', terminal: { adapter: 'none' } }, workspaces)];
  const h = await fixture(t, null, agents, workspaces, null, {
    cells: { review, merge: 'home-seat', after_merge: 'none' },
  });
  const b = await h.issue(), c = await h.issue();
  for (const [device, record, entries] of [
    ['member-b', b, [{ id: 'member-main', name: 'Member main', mouse: 'member', kind: 'main' },
      { id: 'member-side', name: 'Member side', mouse: 'member', kind: 'side', thread: 'Device board' }]],
    ['member-c', c, [{ id: 'other-main', name: 'Other main', mouse: 'other-member', kind: 'main' }]],
  ]) {
    const result = await h.request('POST', '/api/group/roster', { device, entries }, record.key);
    assert.equal(result.status, 200);
    assert.deepEqual((await result.json()).accepted, entries.map(entry => entry.id));
  }
  const made = await h.request('POST', '/api/projects', { name: 'Board fixture', prefix: 'TST' });
  assert.equal(made.status, 201);
  const project = await made.json();
  assert.equal((await h.request('POST', '/api/threads', {
    name: 'Device board', owner: 'member', project: project.id,
  }, b.key)).status, 200);
  const get = async route => {
    const response = await h.request('GET', route);
    assert.equal(response.status, 200);
    return response.json();
  };
  return { ...h, b, c, project, get, agents, workspaces };
}

test('device order signatures reject foreign and current-home mice through every Express path variant', async t => {
  const h = await boardFixture(t, false);
  const made = await h.request('POST', '/api/orders', { title: 'Owned work', project_id: h.project.id,
    assignee: 'member-main', actor: 'home-local' });
  assert.equal(made.status, 200);
  const order = await made.json(), route = `/api/orders/${order.id}`;
  assert.equal((await h.request('POST', route + '/dispatch', { actor: 'home-local' })).status, 200);
  const before = await h.get(route);
  for (const endpoint of [route + '/accept', (route + '/accept').toUpperCase() + '/', route + '/accept/']) {
    assert.equal((await h.request('POST', endpoint, { actor: 'member' }, h.c.key)).status, 403, endpoint);
    assert.deepEqual(await h.get(route), before);
  }
  assert.equal((await h.request('POST', route + '/accept', { actor: 'local-mouse' }, h.c.key)).status, 403);
  assert.equal((await h.request('POST', route + '/accept', { actor: 'other-member' }, h.c.key)).status, 400);
  assert.deepEqual(await h.get(route), before);
  const accepted = await h.request('POST', route + '/accept', { actor: 'member' }, h.b.key);
  assert.equal(accepted.status, 200, JSON.stringify(await accepted.json()));
  const inProgress = await h.get(route);
  assert.equal(inProgress.status, 'in_progress');
  const foreignDelivery = await h.request('POST', route + '/delivery', {
    actor: 'other-member', commit_hash: 'a'.repeat(40), note: 'not my order',
    force_reason: 'isolated fixture without a repository',
  }, h.c.key);
  const foreignBody = await foreignDelivery.json();
  assert.equal(foreignDelivery.status, 403, JSON.stringify({ response: foreignBody, after: await h.get(route) }));
  assert.deepEqual(await h.get(route), inProgress);
  assert.equal((await h.request('POST', route + '/transition', { actor: 'member', to_status: 'submitted' }, h.c.key)).status, 403);
  assert.deepEqual(await h.get(route), inProgress);
  assert.equal((await h.request('POST', route + '/logs', { actor: 'other-member', agent_name: 'member', detail: 'forged' }, h.c.key)).status, 403);
  assert.deepEqual(await h.get(route), inProgress);
  assert.equal((await h.request('POST', route + '/logs', { agent_name: 'other-member', detail: 'own note' }, h.c.key)).status, 200);
  assert.equal((await h.get(route)).logs.at(-1).agent_name, 'other-member');
  assert.equal((await h.request('POST', route + '/delivery', {
    actor: 'member', commit_hash: 'b'.repeat(40), note: 'my new candidate',
    force_reason: 'isolated fixture without a repository',
  }, h.b.key)).status, 200);
  assert.equal((await h.get(route)).commit_hash, 'b'.repeat(40));
  assert.equal((await h.get(route)).logs.at(-1).agent_name, 'member');
  assert.equal((await h.request('POST', route + '/transition', { actor: 'member', to_status: 'submitted',
    force_reason: 'isolated fixture without a repository' }, h.b.key)).status, 200);
  assert.equal((await h.get(route)).status, 'submitted');
  assert.equal((await h.request('POST', route + '/transition', { actor: 'home-local', to_status: 'rejected' })).status, 200);
  assert.equal((await h.request('POST', route + '/accept', { actor: 'member-side' })).status, 200);
  assert.equal((await h.get(route)).status, 'in_progress');
});

test('device keys do not act as the user reviewer, with or without a mouse actor', async t => {
  const h = await boardFixture(t, { review: 'user' });
  const made = await h.request('POST', '/api/orders', { title: 'User review', project_id: h.project.id,
    assignee: 'member-main', actor: 'home-local' });
  assert.equal(made.status, 200);
  const { id } = await made.json();
  const route = `/api/orders/${id}`;
  const post = (part, body, key) => h.request('POST', route + part, body, key);
  assert.equal((await post('/dispatch', { actor: 'home-local' })).status, 200);
  assert.equal((await post('/accept', { actor: 'member' }, h.b.key)).status, 200);
  assert.equal((await post('/transition', { actor: 'member', to_status: 'submitted',
    force_reason: 'isolated fixture without a repository' }, h.b.key)).status, 200);
  const submitted = await h.get(route);
  assert.equal(submitted.delivery_flow.review.who, 'user');
  for (const actor of [undefined, 'member']) {
    assert.equal((await post('/accept', { actor }, h.b.key)).status, 403);
    assert.deepEqual(await h.get(route), submitted);
  }
  assert.equal((await post('/accept', {})).status, 200);
  const auditing = await h.get(route);
  assert.equal(auditing.status, 'auditing');
  const verdict = { to_status: 'accepted', audit_revision: auditing.audit_revision };
  for (const actor of [undefined, 'member']) {
    assert.equal((await post('/transition', { ...verdict, actor }, h.b.key)).status, 403);
    assert.deepEqual(await h.get(route), auditing);
  }
  assert.equal((await post('/transition', verdict)).status, 200);
  const accepted = await h.get(route);
  assert.equal(accepted.status, 'accepted');
  assert.deepEqual(accepted.timeline.slice(-2).map(entry => entry.actor), ['user', 'user']);
});

test('device restart close uses the registered mouse dispatcher while an unknown desktop human stays human', async t => {
  const h = await boardFixture(t, true);
  async function post(route, body, key) {
    const result = await h.request('POST', route, body, key);
    const payload = await result.json();
    assert.equal(result.status, 200, JSON.stringify(payload));
    return payload;
  }
  async function pending(dispatcher, dispatcherKey, assignee, worker, workerKey) {
    const order = await post('/api/orders', { title: 'Restart work', project_id: h.project.id,
      assignee, actor: dispatcher }, dispatcherKey);
    const route = `/api/orders/${order.id}`;
    await post(route + '/dispatch', { actor: dispatcher }, dispatcherKey);
    await post(route + '/accept', { actor: worker }, workerKey);
    await post(route + '/transition', { actor: worker, to_status: 'submitted',
      force_reason: 'isolated fixture without a repository' }, workerKey);
    await post(route + '/accept', { actor: 'home-local' }, TOKEN);
    await post(route + '/transition', { actor: 'home-local', to_status: 'accepted', audit_revision: 1 }, TOKEN);
    await post(route + '/transition', { actor: 'home-local', to_status: 'pending_restart', audit_revision: 1 }, TOKEN);
    assert.equal((await h.get(route)).status, 'pending_restart');
    return order.id;
  }
  const fromB = await pending('member', h.b.key, 'other-main', 'other-member', h.c.key);
  const fromC = await pending('other-member', h.c.key, 'member-main', 'member', h.b.key);
  const route = `/api/orders/${fromB}`;
  const before = await h.get(route);
  assert.equal((await h.request('POST', '/api/orders/restart-done', { ids: [fromB] }, h.c.key)).status, 403);
  assert.equal((await h.request('POST', route + '/transition', { to_status: 'closed' }, h.c.key)).status, 403);
  assert.deepEqual(await h.get(route), before);
  const refused = await h.request('POST', '/api/orders/restart-done', {
    actor: 'other-member', ids: [fromB],
  }, h.c.key);
  assert.equal(refused.status, 403);
  assert.deepEqual(await h.get(route), before);
  const own = await post('/api/orders/restart-done', { actor: 'member', ids: [fromC, fromB] }, h.b.key);
  assert.deepEqual(own.closed, [fromB]);
  assert.deepEqual(own.skipped, [{ id: fromC, reason: 'not-delivery-owner' }]);
  assert.equal((await h.get(`/api/orders/${fromB}`)).status, 'closed');
  assert.equal((await h.get(`/api/orders/${fromC}`)).status, 'pending_restart');
  const human = await post('/api/orders/restart-done', { actor: 'unrostered-human', ids: [fromC] }, TOKEN);
  assert.deepEqual(human.closed, [fromC]);
  assert.equal((await h.get(`/api/orders/${fromC}`)).status, 'closed');
});

test('device assignee can withdraw its own review using its home mouse identity', async t => {
  const h = await boardFixture(t, true);
  async function post(route, body, key) {
    const result = await h.request('POST', route, body, key);
    const payload = await result.json();
    assert.equal(result.status, 200, JSON.stringify(payload));
    return payload;
  }
  const order = await post('/api/orders', { title: 'Review withdrawal', project_id: h.project.id,
    assignee: 'member-main', actor: 'home-local' }, TOKEN);
  const route = `/api/orders/${order.id}`;
  await post(route + '/dispatch', { actor: 'home-local' }, TOKEN);
  await post(route + '/accept', { actor: 'member' }, h.b.key);
  await post(route + '/transition', { actor: 'member', to_status: 'submitted',
    force_reason: 'isolated fixture without a repository' }, h.b.key);
  const submitted = await h.get(route);
  assert.equal((await h.request('POST', route + '/accept', { actor: 'member' }, h.b.key)).status, 400);
  assert.deepEqual(await h.get(route), submitted);
  await post(route + '/accept', { actor: 'home-local' }, TOKEN);
  const before = await h.get(route);
  assert.equal(before.status, 'auditing');
  assert.equal((await h.request('POST', route + '/unfreeze', {
    actor: 'other-member', reason: 'not my review',
  }, h.c.key)).status, 403);
  assert.deepEqual(await h.get(route), before);
  const result = await h.request('POST', route + '/unfreeze', {
    actor: 'member', reason: 'my implementation needs one fix',
  }, h.b.key);
  assert.equal(result.status, 200, JSON.stringify({ response: await result.json(), after: await h.get(route) }));
  const withdrawn = await h.get(route);
  assert.equal(withdrawn.status, 'in_progress');
  assert.equal(withdrawn.frozen, 0);
  assert.equal(withdrawn.timeline.at(-1).actor, 'member');
});

test('device thread actions use owner while cross-thread logs use only their real author', async t => {
  const h = await boardFixture(t, false), route = '/api/threads/Device%20board';
  const before = await h.get(route);
  for (const [endpoint, body] of [['/plan', { items: ['forged'] }], ['/finish', { snapshot: 'forged' }]]) {
    assert.equal((await h.request('POST', route + endpoint, body, h.c.key)).status, 403);
    assert.deepEqual(await h.get(route), before);
  }
  assert.equal((await h.request('POST', route + '/log', {
    who: 'member', what: 'forged', no_plan_change: true,
  }, h.c.key)).status, 403);
  assert.deepEqual(await h.get(route), before);
  assert.equal((await h.request('POST', route + '/log', {
    who: 'other-member', what: 'cross-thread note', no_plan_change: true,
  }, h.c.key)).status, 200);
  assert.equal((await h.get(route)).log.at(-1).who, 'other-member');
  assert.equal((await h.request('POST', route + '/plan', { items: ['own plan'] }, h.b.key)).status, 200);
  assert.equal((await h.get(route)).plan[0].text, 'own plan');
  assert.equal((await h.request('POST', route + '/finish', { snapshot: 'own snapshot' }, h.b.key)).status, 200);
  assert.equal((await h.get(route)).snapshot, 'own snapshot');
  const added = await h.request('POST', '/api/maps', { project: h.project.id, text: 'Shared map' }, h.c.key);
  assert.equal(added.status, 200);
  const item = (await added.json()).data;
  assert.equal((await h.request('PATCH', `/api/maps/${item.id}`, { text: 'Shared edit' }, h.b.key)).status, 200);
  assert.equal((await h.get(`/api/maps/${h.project.id}?parent=`)).items[0].text, 'Shared edit');
  assert.equal((await h.request('DELETE', `/api/maps/${item.id}`, undefined, h.c.key)).status, 200);
  assert.deepEqual((await h.get(`/api/maps/${h.project.id}?parent=`)).items, []);
});

test('device asks on another mouse public thread retain private hiding and other write owner gates', async t => {
  const h = await boardFixture(t, false);
  fs.writeFileSync(path.join(h.dir, 'main-agent.json'), JSON.stringify({ workspace: 'home-seat' }));
  const notifications = [];
  t.mock.method(h.ctx.manager, 'sendBackgroundMessage', (id, message) => {
    notifications.push({ id, message });
    return { ok: true };
  });
  for (const [name, space] of [['Home main', 'public'], ['Home private', 'private']]) {
    assert.equal((await h.request('POST', '/api/threads', { name, space, owner: 'local-mouse',
      ...(space === 'private' ? { goal: 'Private work', next: 'Keep private' } : { project: h.project.id }) })).status, 200);
  }
  const route = '/api/threads/Home%20main', headers = { 'X-Mousecrew-Agent': 'member-side' };
  const asked = await h.request('POST', route + '/asks', { who: 'member', text: 'Cross-owner side question' }, h.b.key, headers);
  assert.equal(asked.status, 201);
  const { ask } = await asked.json();
  assert.equal(ask.asked_by, 'member');
  assert.equal((await h.get('/api/asks?thread=Home%20main')).asks.find(row => row.id === ask.id).text, 'Cross-owner side question');
  assert.deepEqual(notifications.map(row => row.id), ['home-local']);
  assert.ok(notifications[0].message.includes('Member side 问：Cross-owner side question'));
  const before = await h.get(route);
  assert.equal((await h.request('POST', route + '/plan', { items: ['foreign write'] }, h.b.key)).status, 403);
  assert.deepEqual(await h.get(route), before);
  const privateBefore = await h.get('/api/threads/Home%20private');
  assert.equal((await h.request('POST', '/api/threads/Home%20private/asks', {
    who: 'member', text: 'hidden' }, h.b.key, headers)).status, 404);
  assert.deepEqual(await h.get('/api/threads/Home%20private'), privateBefore);
  assert.equal(notifications.length, 1);
});

test('device asks prove the originating window before storing or notifying and retain the token matrix', async t => {
  const h = await boardFixture(t, false), route = '/api/threads/Device%20board';
  fs.writeFileSync(path.join(h.dir, 'main-agent.json'), JSON.stringify({ workspace: 'home-seat' }));
  const notifications = [];
  t.mock.method(h.ctx.manager, 'sendBackgroundMessage', (id, message) => {
    notifications.push({ id, message });
    return { ok: true };
  });
  const sideHeader = { 'X-Mousecrew-Agent': 'member-side' };
  const before = await h.get(route);
  for (const [key, who, header] of [[h.c.key, 'other-member', sideHeader], [h.b.key, 'member', {}],
    [h.b.key, 'other-member', sideHeader], [h.b.key, 'member', { 'X-Mousecrew-Agent': 'home-local' }]]) {
    assert.equal((await h.request('POST', route + '/asks', { who, text: 'forged' }, key, header)).status, 403);
    assert.deepEqual(await h.get(route), before);
  }
  const asked = await h.request('POST', route + '/asks', { who: 'member', text: 'Real side question' }, h.b.key, sideHeader);
  assert.equal(asked.status, 201);
  const { ask } = await asked.json();
  assert.equal(ask.asked_by, 'member');
  assert.deepEqual(notifications.map(row => row.id), ['home-local']);
  assert.ok(notifications[0].message.includes('Member side 问：Real side question'));
  const code = h.ctx.phoneKeys.createCode().code;
  const phone = h.ctx.phoneKeys.pair(code, 'Board phone').token;
  const scoped = h.ctx.scopedTokens.create('home-local');
  for (const key of [TOKEN, phone]) {
    assert.equal((await h.request('POST', route + '/asks', { text: 'not a window' }, key)).status, 403);
    assert.equal((await h.request('POST', `/api/asks/${ask.id}/close`, { decision: 'not a window' }, key)).status, 403);
  }
  assert.equal((await h.request('POST', `/api/asks/${ask.id}/reply`, { to: 'member-main', text: 'not hers' }, scoped)).status, 403);
  for (const key of [TOKEN, phone, h.b.key]) {
    assert.equal((await h.request('POST', `${key === phone ? '/api/v1' : '/api'}/asks/${ask.id}/reply`, { to: 'member-main', text: 'Human answer' }, key)).status, 200);
  }
  assert.equal((await h.request('POST', `/api/asks/${ask.id}/close`, { who: 'member', decision: 'no origin' }, h.b.key)).status, 403);
  assert.equal((await h.request('POST', `/api/asks/${ask.id}/close`, { who: 'member', decision: 'go' }, h.b.key, sideHeader)).status, 200);
  assert.equal((await h.get('/api/asks?state=closed&limit=50')).asks.find(row => row.id === ask.id).state, 'closed');
  assert.equal((await h.request('POST', route + '/asks', { text: 'Local window question' }, scoped)).status, 201);
  const local = (await h.get('/api/asks')).asks.find(row => row.text === 'Local window question');
  assert.equal((await h.request('POST', `/api/asks/${local.id}/close`, { decision: 'done' }, scoped)).status, 200);
  assert.equal((await h.request('DELETE', `/api/device-keys/${h.b.id}`)).status, 200);
  assert.equal((await h.request('POST', route + '/asks', { who: 'member', text: 'revoked' }, h.b.key, sideHeader)).status, 401);
});

test('a replied pending ask to a member window is held over the pending door for that device only', async t => {
  const h = await boardFixture(t, false), route = '/api/threads/Device%20board';
  fs.writeFileSync(path.join(h.dir, 'main-agent.json'), JSON.stringify({ workspace: 'home-seat' }));
  // 家这头别的「往窗口递后台话」都只对本机窗口：这里让它照旧被调、照旧收下本机那扇
  const localPushes = [];
  const realBackgroundMessage = require('../src/lib/background-message');
  t.mock.method(h.ctx.manager, 'sendBackgroundMessage', (id, message, options) => {
    localPushes.push({ id, message, options });
    return realBackgroundMessage(h.ctx.manager, id, message, options);
  });
  const asked = await h.request('POST', route + '/asks', { who: 'member',
    text: '这条线要不要开？' }, h.b.key, { 'X-Mousecrew-Agent': 'member-side' });
  assert.equal(asked.status, 201);
  const { ask } = await asked.json();
  localPushes.length = 0;

  // 她回给成员上那扇窗 ⇒ 200、「没送到」为空，那一条进家里待递（带着待拍板号和线名）
  const replied = await h.request('POST', `/api/asks/${ask.id}/reply`, { to: 'member-side', text: '开，交给你' });
  assert.equal(replied.status, 200);
  const body = await replied.json();
  assert.deepEqual(body.undelivered, []);
  const pendingOf = async token => {
    const response = await h.request('GET', '/api/dm/pending', undefined, token);
    assert.equal(response.status, 200);
    return (await response.json()).pending;
  };
  const held = await pendingOf(TOKEN);
  assert.equal(held.length, 1);
  assert.equal(held[0].type, 'background');
  assert.equal(held[0].target, 'member-side');
  assert.deepEqual(held[0].ask, { id: ask.id, thread: 'Device board' },
    '待拍板号、线名跟着正文并排存（⛔ 到时候解析正文）');
  assert.equal(localPushes.length, 0, '经桥窗口 ⛔ 走本机后台话');
  assert.deepEqual(h.ctx.store.msg.all.all('dm-member-side'), [], '那只鼠的私聊里一行都没多');

  // 只给这台：C 的钥匙拉不到，B 的钥匙拉得到
  assert.deepEqual(await pendingOf(h.c.key), []);
  assert.deepEqual((await pendingOf(h.b.key)).map(event => event.dmId), [held[0].dmId]);

  // 回执别台窗口的后台话 ⇒ 403，家里那条不动、线日志不多一行
  const log = () => h.ctx.store.threadLog.byThread.all('Device board').map(row => row.what);
  const before = log();
  const foreign = await h.request('POST', '/api/dm/member-side/ack', { dmId: held[0].dmId, status: 'expired' }, h.c.key);
  assert.equal(foreign.status, 403);
  assert.equal((await pendingOf(TOKEN)).length, 1, '家里那条留着');
  assert.deepEqual(log(), before);

  // 自己那台报过期 ⇒ 家里收掉、那件待拍板所在的线多一行「没递到」（⛔ 私聊系统行）
  const mine = await h.request('POST', '/api/dm/member-side/ack', { dmId: held[0].dmId, status: 'expired' }, h.b.key);
  assert.equal(mine.status, 200);
  assert.deepEqual(await pendingOf(TOKEN), []);
  assert.deepEqual(log().filter(line => line.includes('没递到')),
    [`待拍板 #${ask.id} 的回复没递到 Member side`]);
  assert.deepEqual(h.ctx.store.msg.all.all('dm-member-side'), [], '私聊里一条系统行都没有');

  // 本机窗口 / 手写的拉取窗口：一字不变（本机照旧递、手写照旧「没送到」、都不存）
  const local = await h.request('POST', `/api/asks/${ask.id}/reply`, { to: 'home-local', text: '本机的' });
  assert.equal(local.status, 200);
  assert.deepEqual((await local.json()).undelivered, ['home-local'],
    '手写拉取窗口照旧递不到 ⇒ 进「没送到」，⛔ 给它存');
  assert.deepEqual(await pendingOf(TOKEN), []);

  // 名册撤掉这扇窗 ⇒ 家里自己把给它的后台话按过期收掉、那条线记一行
  // （⛔ 等它回来回执 —— 那一下被门挡着；⛔ 给撤掉的窗口另开回执例外）
  assert.equal((await h.request('POST', `/api/asks/${ask.id}/reply`,
    { to: 'member-side', text: '撤窗前最后一句' })).status, 200);
  assert.equal((await pendingOf(TOKEN)).filter(row => row.type === 'background').length, 1, '家里存着');
  const pushed = await h.request('POST', '/api/group/roster', { device: 'member-b', entries: [
    { id: 'member-main', name: 'Member main', mouse: 'member', kind: 'main' }] }, h.b.key);
  assert.equal(pushed.status, 200);
  assert.deepEqual(await pendingOf(TOKEN), [], '撤掉那一下家里自己收掉');
  assert.equal(log().at(-1), `待拍板 #${ask.id} 的回复没递到 Member side`,
    '那条线多一行，写着窗口的名字');

  // 那件所在的线归档了 ⇒ 没归档的线里查不到 ⇒ 退到家日志一行（只写待拍板号、窗口），
  // 过期照旧收掉；⛔ 往归档那条线再写行
  assert.equal((await h.request('POST', `/api/asks/${ask.id}/reply`,
    { to: 'member-main', text: '归档以后这一句' })).status, 200);
  const heldArchived = (await pendingOf(TOKEN)).find(row => row.type === 'background');
  assert.ok(heldArchived, '给还登记着的窗口照样存下');
  const beforeArchive = log();
  const archived = await h.request('POST', '/api/threads/Device%20board/archive',
    { why: '归档那条退路的验' }, h.b.key, { 'X-Mousecrew-Agent': 'member' });
  assert.equal(archived.status, 200, JSON.stringify(await archived.clone?.() ?? {}));
  assert.ok(!h.ctx.store.thread.getLive.get('Device board'), '线真归档了');
  assert.equal((await h.request('POST', '/api/dm/member-main/ack',
    { dmId: heldArchived.dmId, status: 'expired' }, h.b.key)).status, 200);
  assert.deepEqual(await pendingOf(TOKEN), [], '日志写不成也 ⛔ 撤回 expired');
  assert.deepEqual(log(), beforeArchive, '归档那条线 ⛔ 再写一行');
  const fellBack = h.ctx.logbook.query({ q: '没递到', limit: 50 }).entries
    .map(entry => entry.text).filter(text => text.includes('Member main'));
  assert.equal(fellBack.length, 1, '家日志一行');
  assert.ok(fellBack[0].includes(`#${ask.id}`), '写着待拍板号、窗口');
  assert.ok(!fellBack[0].includes('undefined'));
});

test('家重启后成员头一回推的名册里没有那扇窗 ⇒ 也算撤：过期收掉、线日志一行、⛔ 私聊系统行', async t => {
  const h = await boardFixture(t, false);
  const sideHeader = { 'X-Mousecrew-Agent': 'member-side' };
  const asked = await h.request('POST', `/api/threads/${encodeURIComponent('Device board')}/asks`,
    { who: 'member', text: '重启前问的那句' }, h.b.key, sideHeader);
  assert.equal(asked.status, 201);
  const { ask } = await asked.json();
  const pendingOf = async token => (await (await h.request('GET', '/api/dm/pending', undefined, token)).json()).pending;
  assert.equal((await h.request('POST', `/api/asks/${ask.id}/reply`,
    { to: 'member-side', text: '重启前那一句' })).status, 200);
  assert.equal((await pendingOf(TOKEN)).filter(row => row.type === 'background').length, 1, '家里存着');

  // 家整台停掉、同一个数据目录重起：内存里的名册空了，盘上那份（设备钥匙的 binding、
  // 待递的后台话）还在。再推名册时成员那头已经不带这扇窗 —— 这一下也算撤。
  await h.stop({ keepDir: true });
  const again = await fixture(t, null, h.agents, h.workspaces, h.dir);
  const pushed = await again.request('POST', '/api/group/roster', { device: 'member-b', entries: [
    { id: 'member-main', name: 'Member main', mouse: 'member', kind: 'main' }] }, h.b.key);
  assert.equal(pushed.status, 200);
  const pending = await (await again.request('GET', '/api/dm/pending', undefined, TOKEN)).json();
  assert.deepEqual(pending.pending, [], '重启以后那扇窗没再推 ⇒ 家里自己收掉，⛔ 一直挂着等一个回执');
  assert.equal(again.ctx.store.threadLog.byThread.all('Device board').map(row => row.what).at(-1),
    `待拍板 #${ask.id} 的回复没递到 Member side`, '那条线多一行，写着窗口的名字（名字从盘上那份名册来）');
  assert.deepEqual(again.ctx.store.msg.all.all('dm-member-side'), [], '私聊里一条系统行都没有');
});

test('没递到那一行：落在待拍板所在的线（不是副窗主线），号用存下的、不从正文解析', async t => {
  const h = await boardFixture(t, false);
  const sideHeader = { 'X-Mousecrew-Agent': 'member-side' };
  // 线名里带「 · 」、她的回复里带一个形如「#99」的号：正文里解析出来的就都不是存下的那两个
  assert.equal((await h.request('POST', '/api/threads', {
    name: '线甲 · 第二段', owner: 'member', project: h.project.id }, h.b.key)).status, 200);
  const asked = await h.request('POST', `/api/threads/${encodeURIComponent('线甲 · 第二段')}/asks`,
    { who: 'member', text: '要不要开？' }, h.b.key, sideHeader);
  assert.equal(asked.status, 201);
  const { ask } = await asked.json();
  const replied = await h.request('POST', `/api/asks/${ask.id}/reply`,
    { to: 'member-side', text: '开，等 #99 再说' });
  assert.equal(replied.status, 200);
  const held = (await (await h.request('GET', '/api/dm/pending', undefined, TOKEN)).json()).pending
    .find(row => row.type === 'background');
  assert.deepEqual(held.ask, { id: ask.id, thread: '线甲 · 第二段' });
  assert.equal((await h.request('POST', '/api/dm/member-side/ack',
    { dmId: held.dmId, status: 'expired' }, h.b.key)).status, 200);

  const onAskLine = h.ctx.store.threadLog.byThread.all('线甲 · 第二段').map(row => row.what);
  assert.deepEqual(onAskLine.filter(line => line.includes('没递到')),
    [`待拍板 #${ask.id} 的回复没递到 Member side`], '落在待拍板那条线、号是存下的那个');
  assert.deepEqual(h.ctx.store.threadLog.byThread.all('Device board').map(row => row.what)
    .filter(line => line.includes('没递到')), [], '⛔ 落副窗主线');
  const said = h.ctx.logbook.query({ q: '#99', limit: 50 }).entries.map(entry => entry.text);
  assert.deepEqual(said, [], '正文里的号没被当成待拍板号');
});

test('revoke: a listener that throws does not fail the revoke, one log line instead', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-key-revoke-listener-'));
  const logbook = new LogBook(path.join(dir, 'logs'));
  const store = new DeviceKeyStore({ file: path.join(dir, 'device-keys.json'), logbook,
    privateFiles: process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined });
  const issued = store.issue('乙台-7Q', randomUUID());
  store.onRevoked = () => { throw new Error('roster sweep blew up'); };

  assert.equal(store.revoke(issued.id), true, '收回照旧成功');
  assert.equal(store.records.has(issued.id), false, '钥匙真没了');
  assert.equal(store.bindings().some(record => record.id === issued.id), false, '记录没了');
  const warns = logbook.query({ q: '清经桥登记失败', limit: 10 }).entries;
  assert.equal(warns.length, 1, '记一行');
  assert.ok(warns[0].text.includes(`device=${issued.id}`));
  assert.ok(warns[0].text.includes('roster sweep blew up'));
});

test('the injected checker is asked about the token, key, and phone files at each checkpoint', {
  skip: process.platform !== 'win32' && 'the fake checker is only injected on win32',
}, async t => {
  const h = await fixture(t);
  const calls = h.privateFiles.calls;
  const reads = target => calls.filter(call => call.operation === 'read'
    && call.paths.includes(path.resolve(target))).length;
  assert.deepEqual(calls, [], 'nothing is asked before the first gated request');
  const { key } = await h.issue();
  assert.equal(reads(h.tokenFile), 1, 'the gate asked about the token file');
  assert.equal(reads(h.file), 1, 'the key file was checked right after it was written');
  assert.equal(reads(h.dir), 1, 'the key directory was checked before the write');
  fs.writeFileSync(h.file, fs.readFileSync(h.file));
  assert.equal((await h.request('GET', '/api/device-keys', undefined, key)).status, 403);
  assert.equal(reads(h.file), 2, 'the key file was re-checked after it changed on disk');
  fs.writeFileSync(path.join(h.dir, 'touch'), 'x');
  const code = await (await h.request('POST', '/api/phone/codes')).json();
  const phone = await (await h.request('POST', '/api/phone/pair', { code: code.code }, null)).json();
  assert.equal(reads(h.dir), 2, 'the phone write re-checked the changed directory');
  const phonesFile = path.join(h.dir, 'phones.json');
  assert.equal(reads(phonesFile), 1, 'the phone file was checked right after it was written');
  fs.writeFileSync(phonesFile, fs.readFileSync(phonesFile));
  assert.equal((await h.request('GET', '/api/device-keys', undefined, phone.token)).status, 403);
  assert.equal(reads(phonesFile), 2, 'the phone file was re-checked after it changed on disk');
});
