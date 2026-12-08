const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const DmAttachments = require('../src/lib/dm-attachments');
const MachineIdentity = require('../src/lib/machine-identity');
const { attachmentEndpoint, attachmentTimeout, projectHomeAttachments } = require('../src/lib/home-dm-attachments');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');
const perms = require('./permission-fixture');
// The server log stores each line as JSON, so a Windows path goes in with escaped backslashes;
// the assertion below has to look for that same spelling.
const inLog = value => JSON.stringify(value).slice(1, -1);

test('group attachment sends use the shared native timeout only for mousecrew attachments', () => {
  assert.equal(attachmentTimeout('mousecrew', '/api/group/chat', { attachments: [{}] }, 5000), 120000);
  assert.equal(attachmentTimeout('mousecrew', '/api/group/chat', { message: 'text' }, 5000), 5000);
  assert.equal(attachmentTimeout('external', '/api/group/chat', { attachments: [{}] }, 5000), 5000);
});

const TOKEN = 'native-dm-attachments-test-token';
const proof = 'private-dm-file-unique-bytes';
const wire = (text = proof) => ({ name: 'note.txt', type: 'text/plain', data: Buffer.from(text).toString('base64') });
const records = row => JSON.parse(row.metadata).attachments;

async function fixture(t, { directory, homeBridge, member = false, phonePush } = {}) {
  const dir = directory || fs.mkdtempSync(path.join(os.tmpdir(), 'native-dm-files-'));
  const workDir = path.join(dir, 'workspace');
  fs.mkdirSync(workDir, { recursive: true });
  const tokenFile = path.join(dir, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles() : null;
  const workspaces = member ? [{ id: 'member-seat', displayName: 'Member', workDir,
    homeIdentity: { id: 'mouse-b', aliases: [] } }] : [];
  const agents = [normalizeAgent({ id: member ? 'member' : 'local-a', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir, ...(member ? { workspace: 'member-seat',
      homeIdentity: { id: 'mouse-b', aliases: [] } } : {}) }, workspaces)];
  const ctx = build({ config: { host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'store.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'), tokenFile,
    notify: { type: 'none' }, delivery: {}, nudge: { enabled: false }, contextWatch: { enabled: false },
    crewMcp: true, workspaces, ...(homeBridge ? { homeBridge } : {}) }, agents },
  { ...(phonePush ? { phonePush } : {}), ...(privateFiles ? { privateFiles: privateFiles.files } : {}) });
  const posts = [], requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    if (req.method === 'POST' && req.url === '/api/dm/mouse-b/post') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => posts.push(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
    }
    ctx.app(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let stopped = false;
  const stop = async ({ keepDir = false } = {}) => {
    if (stopped) return;
    stopped = true;
    ctx.homeBridge?.destroy(); ctx.login.destroy(); ctx.projectDocuments.detach();
    ctx.meetings.detach(); ctx.hub.detach(); ctx.dispatcher.detach(); ctx.threadWatcher.stop();
    ctx.lifetick.stop(); ctx.watchdogFollowup.stop(); ctx.manager.destroyAll();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    ctx.logbook.close(); await ctx.store.close();
    if (!keepDir) fs.rmSync(dir, { recursive: true, force: true });
  };
  t.after(() => stop());
  const url = `http://127.0.0.1:${server.address().port}`;
  const seat = member ? 'member b' : 'home h';
  const stallMs = Number(process.env.MOU989_STALL_MS), stallAt = Number(process.env.MOU989_STALL_AT);
  const stallOn = process.env.MOU989_STALL_ON || '';
  let sent = 0, lastSent = null;
  const callerLine = () => {
    const frames = (new Error().stack || '').split('\n').filter(entry => entry.includes(__filename));
    const deepest = frames[frames.length - 1] || '';
    return (deepest.match(/:(\d+):\d+\)?$/) || [])[1] || 'unknown';
  };
  const request = async (method, route, body, token = TOKEN) => {
    const line = callerLine();
    const stalled = route.includes(stallOn) && (!stallAt || ++sent === stallAt);
    if (stallMs > 0 && stalled) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stallMs);
    }
    const sentAt = process.hrtime.bigint();
    const apart = lastSent === null ? 'the first send to this server'
      : `${(Number(sentAt - lastSent) / 1e6).toFixed(0)}ms after the previous send to this server`;
    lastSent = sentAt;
    try {
      const response = await fetch(url + route, {
        method, headers: { Connection: 'close', 'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return response;
    } catch (error) {
      const cause = (error.cause && (error.cause.code || error.cause.message)) || error.message;
      throw new Error(`${seat}: ${method} ${route} from test/home-dm-attachments.test.js:${line}, ${apart} (${cause})`,
        { cause: error });
    }
  };
  const json = async (method, route, body, token) => {
    const response = await request(method, route, body, token);
    return { status: response.status, body: await response.json() };
  };
  const history = async (id, token) => {
    const value = await json('GET', `/api/agent/${id}/history`, undefined, token);
    assert.equal(value.status, 200, JSON.stringify(value.body));
    return value.body.messages;
  };
  const issue = async id => {
    const made = await json('POST', '/api/device-keys', { name: id, issueId: randomUUID() });
    assert.equal(made.status, 200);
    const key = made.body.key, device = randomUUID();
    assert.equal((await json('POST', '/api/group/roster', { device, entries: [
      { id, mouse: id, name: id, kind: 'main' },
    ] }, key)).status, 200);
    return { key, id: made.body.id, device };
  };
  return { dir, workDir, ctx, url, request, json, history, issue, stop, posts, requests, privateFiles };
}

async function home(t) {
  const h = await fixture(t);
  return { ...h, b: await h.issue('mouse-b'), c: await h.issue('mouse-c') };
}

async function send(h, text = '看附件', extra = {}) {
  const result = await h.json('POST', '/api/agent/mouse-b/chat', {
    message: text, clientMessageId: randomUUID(), attachments: [wire()], ...extra,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result;
}

function files(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? files(file) : entry.isFile() ? [file] : [];
  });
}

async function until(check) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('native attachment operation did not settle');
}

test('the injected private-file checker is asked about the home token file', {
  skip: process.platform !== 'win32' && 'the fake checker is only injected on win32',
}, async t => {
  const h = await fixture(t);
  await h.issue('mouse-b');
  const asked = h.privateFiles.calls.filter(call => call.operation === 'read'
    && call.paths.includes(path.resolve(h.dir, 'token.json')));
  assert.ok(asked.length >= 1, 'the home gate asked about its token file');
});

test('group attachment native access failures remain private through home and member HTTP', async t => {
  const h = await fixture(t), memberDir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-group-member-'));
  const issued = await h.json('POST', '/api/device-keys', { name: '成员设备', issueId: randomUUID() });
  assert.equal(issued.status, 200);
  const homeToken = path.join(memberDir, 'home-token.json');
  fs.writeFileSync(homeToken, JSON.stringify({ token: issued.body.key }), { mode: 0o600 });
  const b = await fixture(t, { directory: memberDir, homeBridge: { kind: 'mousecrew', privateUrl: h.url,
    publicUrl: h.url, tokenFile: homeToken, group: { room: 'all', name: 'Crew', members: ['mouse-b'] } } });
  b.ctx.homeBridge.start();
  await until(() => b.ctx.homeBridge.status().connected);
  const project = require('../src/lib/home-group-attachments').project;
  const store = new DmAttachments(h.dir, 'group');
  const save = () => store.save([wire('group-native-secret')]).records[0];
  for (const target of ['home', 'member']) {
    for (const failure of ['permissions', 'disappeared']) {
      const item = save();
      const route = target === 'home' ? `/api/group/attachment?path=${encodeURIComponent(item.path)}`
        : `/api/home-group/attachment?path=${encodeURIComponent(project([item])[0].url)}`;
      const request = () => target === 'home' ? h.request('GET', route, undefined, issued.body.key) : b.request('GET', route);
      const good = await request();
      assert.equal(good.status, 200); assert.equal(await good.text(), 'group-native-secret');
      const original = fs.createReadStream; let removed = false;
      // Windows 上 chmod 只改只读那一位、读权限不变 —— 用共用夹具造「读不了」（Windows 上拒访问控制表）。
      if (failure === 'permissions') perms.restrict(item.path, 0);
      else fs.createReadStream = function (name, ...args) {
        if (name === item.path) { removed = true; fs.unlinkSync(item.path); }
        return original.call(this, name, ...args);
      };
      try {
        const response = await request();
        const text = await response.text();
        assert.ok(response.status >= 400);
        assert.doesNotMatch(text, /EACCES|ENOENT|group-native-secret/);
        assert.ok(!text.includes(item.path));
        if (failure === 'disappeared') assert.equal(removed, true);
      } finally {
        fs.createReadStream = original;
        if (fs.existsSync(item.path)) perms.allow(item.path, 0o600);
      }
    }
  }
});

test('native home stores text and files together, publishes them, and retries without another file or row', async t => {
  const h = await home(t), clientMessageId = randomUUID();
  const first = await send(h, '看附件', { clientMessageId });
  const before = files(path.join(h.dir, 'private-dm-attachments'));
  assert.equal(before.length, 1);
  const rows = await h.history('mouse-b');
  assert.equal(rows.length, 1);
  const [file] = records(rows[0]);
  assert.equal(file.name, 'note.txt'); assert.equal(file.size, Buffer.byteLength(proof));
  assert.deepEqual(fs.readFileSync(file.path), Buffer.from(proof));
  const pending = await h.json('GET', '/api/dm/pending', undefined, h.b.key);
  assert.equal(pending.body.pending.length, 1);
  assert.deepEqual(pending.body.pending[0].attachments, [file]);
  const retry = await send(h, '看附件', { clientMessageId });
  assert.equal(retry.body.dmId, first.body.dmId);
  assert.deepEqual(files(path.join(h.dir, 'private-dm-attachments')), before);
  assert.equal((await h.history('mouse-b')).length, 1);
});

test('phone attachment-only input survives a home restart while the member is offline', async t => {
  const h = await home(t), { code } = h.ctx.phoneKeys.createCode();
  const { token } = h.ctx.phoneKeys.pair(code, 'fixture phone');
  const made = await h.json('POST', '/api/v1/agent/mouse-b/chat', { message: '', attachments: [wire()] }, token);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const [file] = records((await h.history('mouse-b'))[0]);
  const got = await h.request('GET', attachmentEndpoint('mouse-b', file.path).replace('/api/', '/api/v1/'), undefined, token);
  assert.equal(got.status, 200); assert.deepEqual(Buffer.from(await got.arrayBuffer()), Buffer.from(proof));
  await h.stop({ keepDir: true });
  const restarted = await fixture(t, { directory: h.dir });
  const pending = await restarted.json('GET', '/api/dm/pending', undefined, h.b.key);
  assert.equal(pending.body.pending[0].dmId, made.body.dmId);
  assert.deepEqual(pending.body.pending[0].attachments, [file]);
  assert.equal((await restarted.json('POST', '/api/group/roster', { device: h.b.device,
    entries: [{ id: 'mouse-b', mouse: 'mouse-b', name: 'mouse-b', kind: 'main' }] }, h.b.key)).status, 200);
  const again = await restarted.request('GET', attachmentEndpoint('mouse-b', file.path), undefined, h.b.key);
  assert.equal(again.status, 200); assert.deepEqual(Buffer.from(await again.arrayBuffer()), Buffer.from(proof));
});

test('attachment read uses real device ownership, phone/scoped/revoked keys and returns no foreign bytes', async t => {
  const h = await home(t);
  await send(h);
  const [file] = records((await h.history('mouse-b'))[0]);
  const endpoint = attachmentEndpoint('mouse-b', file.path);
  const own = await h.request('GET', endpoint, undefined, h.b.key);
  assert.equal(own.status, 200); assert.deepEqual(Buffer.from(await own.arrayBuffer()), Buffer.from(proof));
  for (const [route, token, status] of [
    [endpoint, h.c.key, 403], [attachmentEndpoint('local-a', file.path), h.b.key, 403],
    [`/api/group/attachment?path=${encodeURIComponent(file.path)}`, h.b.key, 404],
    [endpoint, h.ctx.scopedTokens.create('mouse-b'), 403], [endpoint, null, 401],
  ]) {
    const response = await h.request('GET', route, undefined, token);
    assert.equal(response.status, status); assert.equal((await response.text()).includes(proof), false);
  }
  const denied = await h.json('POST', '/api/agent/mouse-b/chat', { message: 'foreign', attachments: [wire()] }, h.c.key);
  assert.equal(denied.status, 403); assert.equal((await h.history('mouse-b')).length, 1);
  const revoked = await h.json('DELETE', `/api/device-keys/${h.b.id}`);
  assert.equal(revoked.status, 200);
  assert.equal((await h.request('GET', endpoint, undefined, h.b.key)).status, 401);
});

test('device key cannot read real local attachments', async t => {
  const h = await home(t);
  const content = 'private-local-only-attachment-bytes';
  const store = new DmAttachments(h.workDir, 'local-a');
  const file = store.save([wire(content)]).records[0].path;
  const endpoint = attachmentEndpoint('local-a', file);
  const allowed = await h.request('GET', endpoint);
  assert.equal(allowed.status, 200); assert.equal(await allowed.text(), content);
  const denied = await h.request('GET', endpoint, undefined, h.b.key);
  assert.equal(denied.status, 403); assert.equal((await denied.text()).includes(content), false);
});

test('device key can read real group attachments', async t => {
  const h = await home(t);
  const content = 'group-attachment-bytes';
  const store = new DmAttachments(h.dir, 'group');
  const file = store.save([wire(content)]).records[0].path;
  const endpoint = `/api/group/attachment?path=${encodeURIComponent(file)}`;
  const allowed = await h.request('GET', endpoint, undefined, h.b.key);
  assert.equal(allowed.status, 200); assert.equal(await allowed.text(), content);
});

test('native reads reject traversal, foreign files, escaping links and dangling links without disclosing paths', async t => {
  const h = await home(t);
  await send(h);
  const [file] = records((await h.history('mouse-b'))[0]);
  const foreign = path.join(h.dir, 'foreign.txt'); fs.writeFileSync(foreign, proof);
  const link = path.join(path.dirname(file.path), 'escape.txt'); fs.symlinkSync(foreign, link);
  const dangling = path.join(path.dirname(file.path), 'dangling.txt'); fs.symlinkSync(foreign + '.missing', dangling);
  for (const location of ['../foreign.txt', foreign, link, dangling]) {
    const response = await h.request('GET', attachmentEndpoint('mouse-b', location), undefined, h.b.key);
    assert.equal(response.status, 404);
    const body = await response.text(); assert.equal(body.includes(proof), false); assert.equal(body.includes(h.dir), false);
  }
});

test('native attachment reads fail cleanly for denied access, disappearance before open, partial reads and bad roots', async t => {
  const h = await home(t);
  await send(h);
  const [file] = records((await h.history('mouse-b'))[0]);
  const check = async () => {
    const response = await h.request('GET', attachmentEndpoint('mouse-b', file.path), undefined, h.b.key);
    assert.ok(response.status === 404 || response.status >= 500);
    const text = await response.text(); assert.equal(text.includes(h.dir), false); assert.equal(text.includes(proof), false);
  };
  await perms.restrictingAsync(file.path, 0o000, 0o600, check);
  const open = fs.openSync;
  const removed = t.mock.method(fs, 'openSync', (target, ...args) => {
    if (target === file.path) fs.unlinkSync(target);
    return open(target, ...args);
  });
  await check(); removed.mock.restore();
  fs.writeFileSync(file.path, proof);
  const read = fs.readFileSync;
  const partial = t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (typeof target === 'number') throw Object.assign(new Error(`EIO ${file.path}`), { code: 'EIO' });
    return read(target, ...args);
  });
  await check(); partial.mock.restore();
  const root = path.dirname(path.dirname(file.path)), saved = root + '.kept';
  fs.renameSync(root, saved); await check();
  fs.symlinkSync(saved, root); await check(); fs.unlinkSync(root); fs.renameSync(saved, root);
  const logs = fs.readFileSync(path.join(h.dir, 'server-log.jsonl'), 'utf8');
  assert.equal(logs.includes(file.path), false);
  assert.equal(logs.includes(proof), false);
});

test('failed DB insert removes the complete attachment batch; failed lookup cannot turn into another send', async t => {
  const h = await home(t);
  h.ctx.store.db.exec("CREATE TRIGGER reject_fixture BEFORE INSERT ON messages WHEN NEW.content='fail-save' BEGIN SELECT RAISE(ABORT, 'fixture database failure'); END");
  const failed = await h.json('POST', '/api/agent/mouse-b/chat', { message: 'fail-save', attachments: [wire()] });
  assert.equal(failed.status, 500);
  assert.equal((await h.history('mouse-b')).length, 0);
  assert.deepEqual(files(path.join(h.dir, 'private-dm-attachments')), []);
  h.ctx.store.db.exec('DROP TRIGGER reject_fixture');
  const prototype = Object.getPrototypeOf(h.ctx.store.db.prepare('SELECT 1'));
  const get = prototype.get;
  const unavailable = t.mock.method(prototype, 'get', function (...args) {
    if (this.source.includes("'$.clientMessageId'")) throw new Error('fixture read unavailable');
    return get.apply(this, args);
  });
  const lookup = await h.json('POST', '/api/agent/mouse-b/chat', { message: 'never save', clientMessageId: randomUUID(), attachments: [wire()] });
  unavailable.mock.restore();
  assert.equal(lookup.status, 500); assert.equal((await h.history('mouse-b')).length, 0);
  assert.deepEqual(files(path.join(h.dir, 'private-dm-attachments')), []);
});

test('partial attachment writes roll back the batch, and a failed rollback logs its orphan only on the home', async t => {
  const h = await home(t), write = fs.writeFileSync; let attempts = 0;
  const failedWrite = t.mock.method(fs, 'writeFileSync', (file, data, options) => {
    if (typeof file === 'string' && file.includes(`${path.sep}private-dm-attachments${path.sep}`)
        && file.endsWith('.txt') && ++attempts === 2) {
      throw Object.assign(new Error(`ENOSPC ${file}`), { code: 'ENOSPC', path: file });
    }
    return write(file, data, options);
  });
  const partial = await h.json('POST', '/api/agent/mouse-b/chat', { message: 'partial input', attachments: [wire(), wire('second')] });
  failedWrite.mock.restore();
  assert.equal(attempts, 2); assert.equal(partial.status, 500);
  assert.equal(JSON.stringify(partial.body).includes(h.dir), false);
  assert.deepEqual(files(path.join(h.dir, 'private-dm-attachments')), []);
  assert.equal((await h.history('mouse-b')).length, 0);
  h.ctx.store.db.exec("CREATE TRIGGER reject_fixture BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'fixture database failure'); END");
  const cleanup = t.mock.method(DmAttachments.prototype, 'removeBatch', () => { throw new Error('fixture cleanup denied'); });
  const orphan = await h.json('POST', '/api/agent/mouse-b/chat', { message: 'orphan', attachments: [wire()] });
  cleanup.mock.restore();
  assert.equal(orphan.status, 500); assert.equal(JSON.stringify(orphan.body).includes(h.dir), false);
  const left = files(path.join(h.dir, 'private-dm-attachments'));
  assert.equal(left.length, 1);
  const logs = fs.readFileSync(path.join(h.dir, 'server-log.jsonl'), 'utf8');
  assert.ok(logs.includes(inLog(path.dirname(left[0]))));
  assert.equal((await h.history('mouse-b')).length, 0);
});

test('a registered window named group has private storage separate from home group attachments', async t => {
  const h = await home(t); await h.issue('group');
  const made = await h.json('POST', '/api/agent/group/chat', { message: 'private', attachments: [wire()] });
  assert.equal(made.status, 200);
  const [file] = records((await h.history('group'))[0]);
  assert.equal(path.relative(path.join(h.dir, 'private-dm-attachments'), file.path).startsWith('..'), false);
  assert.equal(new DmAttachments(h.dir, 'group').resolve(file.path), null);
});

async function member(t, h) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-dm-member-'));
  const tokenFile = path.join(dir, 'home-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: h.b.key }), { mode: 0o600 });
  new MachineIdentity({ directory: dir, idFactory: () => h.b.device }).read();
  const b = await fixture(t, { directory: dir, member: true,
    homeBridge: { kind: 'mousecrew', privateUrl: h.url, publicUrl: h.url, tokenFile } });
  b.ctx.homeBridge.start();
  await until(() => b.ctx.homeBridge.status().connected);
  return b;
}

test('single and external file browsers keep the original missing upload location error', async t => {
  const h = await home(t);
  const tokenFile = path.join(h.dir, 'external-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: h.b.key }), { mode: 0o600 });
  const single = await fixture(t);
  const external = await fixture(t, { member: true,
    homeBridge: { kind: 'external', privateUrl: h.url, publicUrl: h.url, tokenFile } });
  const marker = JSON.parse(projectHomeAttachments(JSON.stringify({ attachments: [{ path: '/home/note.txt' }] }), 'mouse-b')).attachments[0].path;
  const route = `/api/files/file?${new URLSearchParams({ location: 'upload:missing', path: marker })}`;
  const before = h.requests.length;
  for (const instance of [single, external]) {
    const response = await instance.json('GET', route);
    assert.equal(response.status, 404);
    assert.equal(response.body.code, 'location_not_found');
  }
  assert.equal(h.requests.length, before);
});

test('member file browser reads only its own home attachment, with existing file response semantics', async t => {
  const h = await home(t), b = await member(t, h);
  fs.mkdirSync(DmAttachments.homeDirectory(h.dir), { recursive: true });
  const store = new DmAttachments(DmAttachments.homeDirectory(h.dir), 'mouse-b');
  const samples = [
    { name: 'word.txt', data: Buffer.from('home text'), type: 'text/plain', expected: 'text' },
    { name: 'image.png', data: Buffer.from('89504e470d0a1a0a01', 'hex'), type: 'image/png', expected: 'image' },
    { name: 'file.bin', data: Buffer.from([0, 1, 2]), type: 'application/octet-stream', expected: 'binary' },
    { name: 'large.txt', data: Buffer.alloc(256 * 1024 + 30, 'a'), type: 'text/plain', expected: 'text' },
  ];
  const saved = store.save(samples.map(item => ({ name: item.name, type: item.type, data: item.data.toString('base64') })));
  const projected = JSON.parse(projectHomeAttachments(JSON.stringify({ attachments: saved.records }), 'mouse-b')).attachments;
  const route = (endpoint, location, file) => `/api/files/${endpoint}?${new URLSearchParams({ location, path: file })}`;
  const cacheBefore = files(path.join(b.dir, 'home-attachments'));
  for (const [i, item] of samples.entries()) {
    const response = await b.json('GET', route('file', 'upload:member', projected[i].path));
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.type, item.expected); assert.equal(response.body.size, item.data.length);
    assert.equal(response.body.truncated, item.data.length > 256 * 1024 || item.expected === 'binary');
    if (item.expected === 'text') assert.deepEqual(Buffer.from(response.body.content), item.data.subarray(0, 256 * 1024));
    if (item.expected === 'image') assert.deepEqual(Buffer.from(response.body.content, 'base64'), item.data);
    if (item.expected === 'binary') assert.equal(response.body.returnedBytes, 0);
  }
  assert.deepEqual(files(path.join(b.dir, 'home-attachments')), cacheBefore);
  const foreign = JSON.parse(projectHomeAttachments(JSON.stringify({ attachments: [saved.records[0]] }), 'mouse-c')).attachments[0].path;
  const before = h.requests.filter(item => item.url.startsWith('/api/agent/')).length;
  const denied = await b.request('GET', route('file', 'upload:member', foreign));
  assert.equal(denied.status, 404); assert.equal((await denied.text()).includes(h.dir), false);
  assert.equal(h.requests.filter(item => item.url.startsWith('/api/agent/')).length, before);
  const otherLocation = await b.request('GET', route('file', 'upload:missing', projected[0].path));
  assert.equal(otherLocation.status, 404);
  assert.equal(h.requests.filter(item => item.url.startsWith('/api/agent/')).length, before);
  for (const endpoint of ['directory', 'image']) {
    assert.equal((await b.request('GET', route(endpoint, 'upload:member', projected[0].path))).status, 404);
  }
  assert.equal((await b.json('POST', '/api/preview', { location: 'upload:member', path: projected[0].path })).status, 404);
  const localKey = await b.json('POST', '/api/device-keys', { name: 'other', issueId: randomUUID() });
  assert.equal(localKey.status, 200);
  assert.equal((await b.request('GET', route('file', 'upload:member', projected[0].path), undefined, localKey.body.key)).status, 403);
  assert.equal((await h.json('DELETE', `/api/device-keys/${h.b.id}`)).status, 200);
  const refused = await b.request('GET', route('file', 'upload:member', projected[0].path));
  assert.equal(refused.status, 404); assert.equal((await refused.text()).includes(h.dir), false);
  await h.stop({ keepDir: true });
  const offline = await b.request('GET', route('file', 'upload:member', projected[0].path));
  assert.equal(offline.status, 404); assert.equal((await offline.text()).includes(h.dir), false);
});

test('member sends files only to home, projects history paths, proxies its own attachments and renders real local downloads', async t => {
  const h = await home(t), b = await member(t, h), runtime = b.ctx.manager.runtime('member'), turns = [];
  runtime.send = async (text, options) => {
    assert.equal(h.ctx.store.msg.all.all('dm-mouse-b').filter(row => row.role === 'user').length, 1);
    assert.equal(options.caller, 'dm:home');
    options.onStart('fixture-session');
    turns.push(text); return { text: '' };
  };
  const made = await b.json('POST', '/api/agent/member/chat', { message: 'member input', attachments: [wire()] });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(b.ctx.store.msg.all.all('dm-member').length, 0);
  const row = (await b.history('member')).find(value => value.content === 'member input');
  assert.ok(row); const [projected] = records(row); assert.match(projected.path, /^home-attachment:/);
  const fetched = await b.request('GET', attachmentEndpoint('member', projected.path));
  assert.equal(fetched.status, 200); assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), Buffer.from(proof));
  await until(() => turns.length === 1);
  const text = turns[0];
  const cache = files(path.join(b.dir, 'home-attachments'));
  assert.equal(cache.length, 1); assert.ok(text.includes(cache[0])); assert.match(text, /Read/);
  assert.deepEqual(fs.readFileSync(cache[0]), Buffer.from(proof));
  const foreignMarker = 'home-attachment:' + Buffer.from(JSON.stringify(['mouse-c', records((await h.history('mouse-b'))[0])[0].path])).toString('base64url');
  assert.equal((await b.request('GET', attachmentEndpoint('member', foreignMarker))).status, 404);
});

test('real done handler returns the whole file to home and pushes once with the home file; failed file read sends no text-only reply', async t => {
  const pushes = [], h = await fixture(t, { phonePush: { notify: async (...args) => { pushes.push(args); return {}; } } });
  h.b = await h.issue('mouse-b');
  const b = await member(t, h), original = path.join(b.workDir, 'reply.txt'); fs.writeFileSync(original, proof);
  const stored = new DmAttachments(b.workDir, 'member').saveWorkspaceFiles([original]);
  const done = () => b.ctx.manager.emit('done', { agent: 'member', text: 'whole reply', caller: 'dm:home',
    background: true, showReply: true, localSessionId: 'fixture-session', attachments: stored.records });
  done(); await until(() => pushes.length === 1);
  await until(() => fs.existsSync(path.join(b.dir, 'home-dm-sent.json')));
  assert.equal(h.posts.length, 1); assert.deepEqual(h.posts[0].attachments,
    [{ ...wire(), name: 'reply.txt', type: 'application/octet-stream' }]);
  const homeRow = (await h.history('mouse-b')).find(row => row.content === 'whole reply');
  const [file] = records(homeRow); assert.deepEqual(fs.readFileSync(file.path), Buffer.from(proof));
  assert.deepEqual(pushes[0][4], [file]);
  const merged = await b.history('member');
  assert.equal(merged.filter(row => row.content === 'whole reply').length, 1);
  const response = await b.request('GET', attachmentEndpoint('member', records(merged.find(row => row.content === 'whole reply'))[0].path));
  assert.equal(response.status, 200); assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(proof));
  const flow = []; b.ctx.manager.on('flow', event => flow.push(event)); fs.unlinkSync(stored.records[0].path); done();
  await until(() => flow.some(event => event.text?.includes('这句没送回家')));
  assert.equal(h.posts.length, 1); assert.equal(pushes.length, 1);
});
