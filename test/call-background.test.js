const { assert, boot, bytesCall, fs, normalizeAgent, os, path, png, test } = require('./routes-helpers.cjs');
const { EventEmitter } = require('node:events');
const { randomBytes, randomUUID } = require('node:crypto');
const DeviceKeyStore = require('../src/lib/device-keys');
const PhoneKeyStore = require('../src/lib/phone-keys');
const { createApiV1 } = require('../src/lib/api-v1');
const { createRequireToken } = require('../src/lib/require-token');
const callBackgroundPngError = require('../src/lib/call-background-png');
const workspaceCallBackgroundPath = require('../src/lib/workspace-call-background-path');
const { pair } = require('./api-v1-fixture.cjs');

const zlib = require('node:zlib');

const ROUTE = '/api/agents/main/call-background';

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body));
  return Buffer.concat([length, body, crc]);
}

function picture(width, height, { rows = height, idat } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(rows * (1 + width * 3), 0x40);
  for (let row = 0; row < rows; row++) raw[row * (1 + width * 3)] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', idat ?? zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function workspaceWindow(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'call-background-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'workspace');
  const workspaces = [
    { id: 'ws', displayName: 'Workspace', workDir },
    { id: 'spare', displayName: 'Spare', workDir: path.join(root, 'spare') },
  ];
  for (const workspace of workspaces) fs.mkdirSync(workspace.workDir, { recursive: true });
  const raw = [{ id: 'main', displayName: 'Main', workspace: 'ws', transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }];
  const server = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });
  return { ...server, root, workDir, file: workspaceCallBackgroundPath(workDir) };
}

test('call background: saving, replacing and going back to the default each read back from the route', async (t) => {
  const { base, file } = await workspaceWindow(t);
  assert.equal((await bytesCall(base, 'GET', ROUTE)).status, 404);

  const first = picture(640, 480);
  const saved = await bytesCall(base, 'PUT', ROUTE, first);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.match(saved.body.revision, /^[0-9a-f]{64}$/);
  const readFirst = await bytesCall(base, 'GET', ROUTE);
  assert.deepEqual(readFirst.bytes, first);
  assert.deepEqual(fs.readFileSync(file), first, 'lands in the workspace .mousecrew next to the avatar');

  const second = picture(800, 600);
  const replaced = await bytesCall(base, 'PUT', ROUTE, second);
  assert.equal(replaced.status, 200);
  assert.notEqual(replaced.body.revision, saved.body.revision);
  assert.deepEqual((await bytesCall(base, 'GET', ROUTE)).bytes, second);

  assert.equal((await bytesCall(base, 'DELETE', ROUTE)).status, 200);
  assert.equal((await bytesCall(base, 'GET', ROUTE)).status, 404);
  assert.equal(fs.existsSync(file), false);
});

test('call background: archiving a workspace keeps the picture and restoring brings it back', async (t) => {
  const { base, call, dir, file } = await workspaceWindow(t);
  const archivedBytes = picture(1440, 900);
  assert.equal((await bytesCall(base, 'PUT', ROUTE, archivedBytes)).status, 200);

  const archived = await call('POST', '/api/workspaces/ws/archive');
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  const record = JSON.parse(fs.readFileSync(path.join(dir, 'workspace-archives', `${archived.body.archive.id}.json`), 'utf8'));
  assert.deepEqual(Buffer.from(record.callBackgroundPngBase64, 'base64'), archivedBytes);

  fs.writeFileSync(file, picture(16, 16));
  const restored = await call('POST', `/api/workspace-archives/${record.id}/restore`);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual((await bytesCall(base, 'GET', ROUTE)).bytes, archivedBytes);
});

test('call background: an archive written before backgrounds existed still restores and leaves the current picture alone', async (t) => {
  const { base, call, dir, file } = await workspaceWindow(t);
  const archived = await call('POST', '/api/workspaces/ws/archive');
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  const recordFile = path.join(dir, 'workspace-archives', `${archived.body.archive.id}.json`);
  const { callBackgroundPngBase64, ...older } = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  assert.equal(callBackgroundPngBase64, null);
  fs.writeFileSync(recordFile, JSON.stringify(older));
  const current = picture(32, 32);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, current);

  const listed = await call('GET', '/api/workspace-archives');
  assert.equal(listed.body.archives[0].unreadable, undefined);
  const restored = await call('POST', `/api/workspace-archives/${older.id}/restore`);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual((await bytesCall(base, 'GET', ROUTE)).bytes, current);
});

test('call background: a .mousecrew that links elsewhere is refused and the other folder stays untouched', async (t) => {
  const { base, root, workDir } = await workspaceWindow(t);
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.rmSync(path.join(workDir, '.mousecrew'), { recursive: true, force: true });
  try { fs.symlinkSync(elsewhere, path.join(workDir, '.mousecrew'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { return t.skip(`cannot create a directory link: ${error.code}`); }

  for (const method of ['PUT', 'DELETE']) {
    const refused = await bytesCall(base, method, ROUTE, method === 'PUT' ? picture(10, 10) : undefined);
    assert.equal(refused.status, 409, method);
    assert.equal(refused.body.code, 'mousecrew_not_plain_directory', method);
  }
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('call background: restoring an archive into a .mousecrew that links elsewhere is refused and nothing is restored', async (t) => {
  const { base, call, dir, root, workDir } = await workspaceWindow(t);
  assert.equal((await bytesCall(base, 'PUT', ROUTE, picture(640, 480))).status, 200);
  const archived = await call('POST', '/api/workspaces/ws/archive');
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.rmSync(path.join(workDir, '.mousecrew'), { recursive: true, force: true });
  try { fs.symlinkSync(elsewhere, path.join(workDir, '.mousecrew'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { return t.skip(`cannot create a directory link: ${error.code}`); }

  const restored = await call('POST', `/api/workspace-archives/${archived.body.archive.id}/restore`);
  assert.equal(restored.status, 409, JSON.stringify(restored.body));
  assert.equal(restored.body.code, 'mousecrew_not_plain_directory');
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  const record = JSON.parse(fs.readFileSync(path.join(dir, 'workspace-archives', `${archived.body.archive.id}.json`), 'utf8'));
  assert.equal(record.restoredAt, null);
});

test('call background: something that is not a whole PNG picture, too big or too large on an edge is refused and nothing is written', async (t) => {
  const { base, file } = await workspaceWindow(t);
  for (const [label, bytes] of [
    ['not a png', Buffer.from('GIF89a not a png at all, padded to header size')],
    ['over the byte limit', png(100, 100, callBackgroundPngError.MAX_BYTES)],
    ['edge too long', png(4096, 100)],
    ['only a header', png(100, 100)],
    ['cut off before the end', picture(100, 100).subarray(0, -20)],
    ['pixel data that does not unpack', picture(100, 100, { idat: Buffer.from('not deflate data') })],
    ['fewer rows than the header says', picture(100, 100, { rows: 50 })],
  ]) {
    const refused = await bytesCall(base, 'PUT', ROUTE, bytes);
    assert.equal(refused.status, 400, label);
    assert.equal(fs.existsSync(file), false, label);
  }
  assert.equal((await bytesCall(base, 'PUT', ROUTE, picture(2048, 2048))).status, 200, 'the largest allowed edge still saves');
});

test('call background: phone keys and other devices\' keys cannot write it, the desktop can', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'call-background-keys-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const deviceKeys = new DeviceKeyStore({ file: path.join(root, 'device-keys.json') });
  const device = deviceKeys.issue('another device', randomUUID(), randomBytes(32).toString('base64url'));
  const phoneKeys = new PhoneKeyStore({ file: path.join(root, 'phone-keys.json') });
  const phone = phoneKeys.pair(phoneKeys.createCode().code, 'a phone').token;
  const guard = createRequireToken({ loadToken: () => 'desktop-key', deviceKeys, phoneKeys });
  const apiV1 = createApiV1();
  const admitted = (method, url, key) => {
    const req = { method, url, originalUrl: url, headers: { authorization: `Bearer ${key}` } };
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
      destroy() { this.emit('close'); },
    });
    let reachedGuard = false;
    apiV1(req, response, () => { reachedGuard = true; });
    const allowed = reachedGuard && guard(req, response);
    response.emit('finish');
    return allowed;
  };
  for (const method of ['PUT', 'DELETE']) {
    assert.equal(admitted(method, ROUTE, 'desktop-key'), true, `${method} desktop`);
    for (const url of [ROUTE, ROUTE.replace('/api/', '/api/v1/'), ROUTE.toUpperCase()]) {
      assert.equal(admitted(method, url, phone), false, `${method} ${url} phone`);
      assert.equal(admitted(method, url, device.key), false, `${method} ${url} device`);
    }
  }
});

test('call background: a paired phone reads the picture the desktop set through v1, and gets 404 before one is set', async (t) => {
  const scene = await workspaceWindow(t);
  const phone = await pair(scene);
  const phoneRoute = ROUTE.replace('/api/', '/api/v1/');
  assert.equal((await bytesCall(scene.base, 'GET', phoneRoute, undefined, phone.token)).status, 404);
  const set = picture(640, 480);
  assert.equal((await bytesCall(scene.base, 'PUT', ROUTE, set)).status, 200);
  const read = await bytesCall(scene.base, 'GET', phoneRoute, undefined, phone.token);
  assert.equal(read.status, 200);
  assert.deepEqual(read.bytes, set);
});
