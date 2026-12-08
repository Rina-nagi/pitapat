const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { open } = require('../src/db');
const { GroupHub } = require('../src/lib/group-hub');
const { buildIdentity } = require('../src/lib/identity');
const { createGroupRouter } = require('../src/routes/group');
const DmAttachments = require('../src/lib/dm-attachments');
const perms = require('./permission-fixture');
async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-upload-'));
  const store = open(path.join(dir, 'test.db')), calls = [], events = [];
  const identity = buildIdentity([{ id: 'one', displayName: 'One' }]);
  const hub = new GroupHub({ store, identity, archive: { append() {} } });
  hub.addClient({ write: data => events.push(JSON.parse(data.slice(6))) });
  const app = express(); app.use(express.json());
  app.use(createGroupRouter({ hub, identity, attachmentDir: dir, dispatcher: { dispatchMentions: (...args) => { calls.push(args); return ['one']; } }, requireToken: (req, res, next) => req.headers.authorization === 'Bearer test' ? next() : res.sendStatus(401) }));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); hub.detach(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (route, body, auth = true) => fetch(`http://127.0.0.1:${server.address().port}${route}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer test' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { dir, hub, store, calls, events, call };
}
const attachment = (name = 'note.txt') => ({ name, type: 'text/plain', data: Buffer.from('hello').toString('base64') });
test('group uploads persist original text and metadata, publish SSE, deliver paths separately and read authenticated bytes', async t => {
  const h = await setup(t);
  assert.equal((await h.call('/api/group/chat', { message: '@One hello', attachments: [attachment('@Other.txt')] })).status, 200);
  const [row] = h.hub.history(), [record] = JSON.parse(row.metadata).attachments;
  assert.equal(row.content, '@One hello'); assert.equal(fs.readFileSync(record.path, 'utf8'), 'hello');
  assert.ok(record.path.startsWith(path.join(fs.realpathSync(h.dir), '.mousecrew', 'uploads', 'group')));
  assert.deepEqual(h.events[0].attachments, [record]); assert.equal(h.calls[0][0], '@One hello');
  assert.ok(h.calls[0][2].deliveryContent.includes(record.path));
  const route = `/api/group/attachment?path=${encodeURIComponent(record.path)}`;
  assert.equal((await h.call(route, null, false)).status, 401);
  const image = await h.call(route); assert.equal(await image.text(), 'hello'); assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await h.call('/api/group/chat', { attachments: [attachment()] })).status, 200);
  assert.equal(h.hub.history()[1].content, '');
});
test('group attachment permission failures return a fixed message without the native path', async t => {
  const h = await setup(t);
  assert.equal((await h.call('/api/group/chat', { attachments: [attachment()] })).status, 200);
  const record = JSON.parse(h.hub.history()[0].metadata).attachments[0];
  const route = `/api/group/attachment?path=${encodeURIComponent(record.path)}`;
  // Windows 上 chmod 只改只读那一位、读权限不变，产品照读得到 —— 用共用夹具造「读不了」（Windows 上拒访问控制表）。
  await perms.restrictingAsync(record.path, 0, 0o600, async () => {
    const response = await h.call(route);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: '附件现在读不到，请稍后再试。' });
  });
  await perms.restrictingAsync(path.dirname(record.path), 0, 0o700, async () => {
    const response = await h.call(route);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: '附件现在读不到，请稍后再试。' });
  });
  assert.equal((await h.call('/api/group/attachment')).status, 400);
});

test('a missing group attachment root returns a fixed response without its path', async t => {
  const h = await setup(t);
  const file = path.join(h.dir, '.mousecrew', 'uploads', 'group', 'missing.txt');
  const response = await h.call(`/api/group/attachment?path=${encodeURIComponent(file)}`);
  assert.equal(response.status, 404);
  const text = await response.text();
  assert.ok(!text.includes(file)); assert.ok(!text.includes(h.dir));
});

test('group attachment read errors return a fixed response before headers and disconnect after headers', async t => {
  const h = await setup(t);
  const file = new DmAttachments(h.dir, 'group').save([attachment()]).records[0].path;
  const route = `/api/group/attachment?path=${encodeURIComponent(file)}`;
  const original = fs.createReadStream;
  let mode = 'before', injected = 0;
  fs.createReadStream = function (name, ...args) {
    if (name !== file) return original.call(this, name, ...args);
    injected++;
    const stream = new (require('node:stream').PassThrough)();
    setImmediate(() => {
      if (mode === 'after') stream.write('he');
      setTimeout(() => stream.destroy(Object.assign(new Error(`read failed ${file}`), { code: 'EIO' })), 20);
    });
    return stream;
  };
  try {
    const response = await h.call(route);
    assert.equal(response.status, 500);
    const text = await response.text();
    assert.match(text, /附件现在读不到，请稍后再试/); assert.ok(!text.includes(file));
    mode = 'after';
    const partial = await h.call(route);
    assert.equal(partial.status, 200);
    await assert.rejects(partial.arrayBuffer());
    assert.equal(injected, 2);
  } finally { fs.createReadStream = original; }
});

test('invalid upload and failed message commit leave no messages, broadcasts, dispatches or orphaned batches', async t => {
  const h = await setup(t);
  for (const body of [{ message: 3 }, { message: '' }, { attachments: [attachment(), { ...attachment(), data: 'bad' }] }, { attachments: Array.from({ length: 11 }, () => attachment()) }]) assert.equal((await h.call('/api/group/chat', body)).status, 400);
  const tooMany = await h.call('/api/group/chat', { attachments: Array.from({ length: 11 }, () => attachment()) });
  assert.match((await tooMany.json()).error, /一条消息最多带 10 个附件/);
  h.store.db.exec("CREATE TRIGGER reject_group BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'test persistence failure'); END");
  assert.equal((await h.call('/api/group/chat', { attachments: [attachment()] })).status, 500);
  assert.equal(h.hub.history().length, 0); assert.equal(h.events.length, 0); assert.equal(h.calls.length, 0);
  assert.deepEqual(fs.readdirSync(path.join(h.dir, '.mousecrew', 'uploads', 'group')), []);
});
test('group file reads cannot escape into database, another window upload or symlink; archive failure keeps committed files', async t => {
  const h = await setup(t); h.hub.archive.append = () => { throw new Error('fixture archive unavailable'); };
  assert.equal((await h.call('/api/group/chat', { attachments: [attachment()] })).status, 200);
  const record = JSON.parse(h.hub.history()[0].metadata).attachments[0]; assert.equal(fs.existsSync(record.path), true);
  const other = new DmAttachments(h.dir, 'private-window').save([attachment()]).records[0];
  const link = path.join(path.dirname(record.path), 'escape'); fs.symlinkSync(path.join(h.dir, 'test.db'), link);
  for (const target of [path.join(h.dir, 'test.db'), other.path, link]) assert.equal((await h.call(`/api/group/attachment?path=${encodeURIComponent(target)}`)).status, 404);
});

test('group attachments committed by the router are readable through the upload:group location', async t => {
  const h = await setup(t);
  const FileBrowser = require('../src/lib/file-browser');
  const UploadLocations = require('../src/lib/upload-locations');
  await h.call('/api/group/chat', { message: '', attachments: [{ name: 'note.md', type: 'text/markdown', data: Buffer.from('# 群里的那句').toString('base64') }] });
  const [row] = h.hub.history();
  const [record] = JSON.parse(row.metadata).attachments;
  // 路由存的绝对路径，按位置+路径读出来是同一份（同一个目录、同一个算法）
  const files = new FileBrowser({
    getWorkspaces: () => [], projectsDir: h.dir, homeDir: h.dir,
    protectedPaths: [h.dir],
    uploads: new UploadLocations({ getAgentConfigs: () => [], groupUploadDir: h.dir }),
  });
  assert.equal(files.read('upload:group', record.path).content, '# 群里的那句');
  const groupRoot = path.join(fs.realpathSync(h.dir), '.mousecrew', 'uploads', 'group');
  assert.equal(files.read('upload:group', path.relative(groupRoot, record.path)).content, '# 群里的那句');
  // 同一个数据目录里的库照旧拒
  assert.throws(() => files.read('upload:group', path.join(fs.realpathSync(h.dir), 'test.db')), error => error.statusCode === 403 && !error.message.includes('test.db'));
});
