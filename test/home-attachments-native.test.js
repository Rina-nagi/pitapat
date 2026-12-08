const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const HomeBridge = require('../src/lib/HomeBridge');
const HomeAttachments = require('../src/lib/HomeAttachments');
const { createHomeDmForward } = require('../src/lib/home-dm-forward');
const DmAttachments = require('../src/lib/dm-attachments');
const perms = require('./permission-fixture');

const bytes = Buffer.from('download-proof-native-file');
const record = { name: '../../escape?.txt', type: 'text/plain', path: '/fixture/private/file', size: bytes.length };
const STALL = { request: 300, data: 300 };
async function fixture(t, handler, kind = 'mousecrew', timing = { request: 5000, data: 5000 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-download-'));
  const tokenFile = path.join(dir, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'fake-download-key' }), { mode: 0o600 });
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url }); req.resume(); handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const manager = new EventEmitter(); manager.list = () => [];
  const url = `http://127.0.0.1:${server.address().port}`;
  const bridge = new HomeBridge({ config: { kind, privateUrl: url, publicUrl: url, tokenFile },
    manager, directory: dir, timing });
  t.after(async () => {
    bridge.destroy(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, bridge, requests, cache: new HomeAttachments(dir,
    endpoint => bridge.requestData('download', endpoint), kind) };
}

function assertFailed(h, prepared) {
  assert.equal(prepared.length, 1); assert.equal(prepared[0].localPath, undefined); assert.ok(prepared[0].error);
  assert.match(h.cache.render(prepared), /取件失败/);
  assert.deepEqual(fs.readdirSync(h.cache.directory), []);
}

for (const status of [403, 404, 201, 206, 302]) {
  test(`native download HTTP ${status} is not a complete 200 and never leaves a cached file`, async t => {
    const h = await fixture(t, (_req, res) => { res.writeHead(status); res.end(bytes); });
    assertFailed(h, await h.cache.prefetch([record], 'mouse-b'));
    assert.equal(h.requests.length, 1); assert.match(h.requests[0].url, /^\/api\/agent\/mouse-b\/attachment\?path=/);
  });
}

for (const mode of ['headers-never-arrive', 'body-stalls', 'truncated', 'size-mismatch']) {
  test(`native download ${mode} fails that file, removes partial data and preserves the rest of the message`, async t => {
    const h = await fixture(t, (req, res) => {
      if (new URL(req.url, 'http://fixture').searchParams.get('path') === '/good') return res.end(bytes);
      if (mode === 'headers-never-arrive') return;
      if (mode === 'body-stalls') { res.writeHead(200); res.flushHeaders(); res.write(bytes.subarray(0, 2)); return; }
      if (mode === 'truncated') { res.writeHead(200, { 'Content-Length': bytes.length + 10 }); res.end(bytes); return; }
      res.end(bytes.subarray(0, 2));
    }, 'mousecrew', mode === 'size-mismatch' ? undefined : STALL);
    const result = await h.cache.prefetch([record, { ...record, name: 'good.txt', path: '/good' }], 'mouse-b');
    assert.equal(result[0].localPath, undefined); assert.ok(result[0].error);
    assert.deepEqual(fs.readFileSync(result[1].localPath), bytes);
    assert.match(h.cache.render(result), /取件失败/);
    assert.equal(fs.readdirSync(h.cache.directory).some(name => name.endsWith('.part')), false);
  });
}

test('native download regularizes names, uses exclusive part files, atomically renames, and reuses only readable complete files', async t => {
  const h = await fixture(t, (_req, res) => res.end(bytes));
  const write = fs.writeFileSync, rename = fs.renameSync; let written, renamed = false;
  t.mock.method(fs, 'writeFileSync', (file, data, options) => {
    if (file.endsWith('.part')) { assert.equal(options.flag, 'wx'); written = file; }
    return write(file, data, options);
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === written) { assert.equal(fs.existsSync(to), false); renamed = true; }
    return rename(from, to);
  });
  const first = await h.cache.prefetch([record], 'mouse-b');
  const file = first[0].localPath; assert.ok(file); assert.equal(renamed, true);
  assert.equal(path.dirname(file), h.cache.directory);
  assert.match(path.basename(file), /^[\w.-]+$/); assert.deepEqual(fs.readFileSync(file), bytes);
  const reopened = new HomeAttachments(h.dir, () => assert.fail('complete cache must not redownload'), 'mousecrew');
  assert.equal((await reopened.prefetch([record], 'mouse-b'))[0].localPath, file);
  assert.equal(h.requests.length, 1);
  for (const bad of ['zero', 'wrong-size', 'directory', 'symlink']) {
    fs.rmSync(file, { recursive: true });
    if (bad === 'directory') fs.mkdirSync(file);
    else if (bad === 'symlink') {
      const outside = path.join(h.dir, 'outside'); fs.writeFileSync(outside, bytes); fs.symlinkSync(outside, file);
    } else fs.writeFileSync(file, bad === 'zero' ? '' : 'different size');
    const result = await h.cache.prefetch([record], 'mouse-b');
    assert.equal(result[0].localPath, undefined, bad); assert.ok(result[0].error, bad);
    assert.equal(h.requests.length, 1, 'bad existing file is not a reusable success');
  }
  fs.unlinkSync(file); fs.writeFileSync(file, bytes);
  await perms.restrictingAsync(file, 0o000, 0o600, async () => {
    const result = await h.cache.prefetch([record], 'mouse-b');
    assert.equal(result[0].localPath, undefined); assert.ok(result[0].error);
  });
});

test('native download of a long Chinese filename uses a bounded local name and preserves bytes', async t => {
  const h = await fixture(t, (_req, res) => res.end(bytes));
  const name = '工作报告'.repeat(10) + '.txt';
  const home = new DmAttachments(h.dir, 'mouse-b').save([{ name, type: 'text/plain', data: bytes.toString('base64') }]).records[0];
  const [result] = await h.cache.prefetch([home], 'mouse-b');
  assert.ok(result.localPath); assert.ok(Buffer.byteLength(path.basename(result.localPath)) <= 255);
  assert.equal(createHash('sha256').update(fs.readFileSync(result.localPath)).digest('hex'), createHash('sha256').update(bytes).digest('hex'));
});

test('native failed download does not include the home absolute path in the rendered message', async t => {
  const h = await fixture(t, (_req, res) => { res.writeHead(404); res.end(); });
  const file = { ...record, name: 'word.txt', path: '/private/home-secret/word.txt' };
  const result = await h.cache.prefetch([file], 'mouse-b');
  const rendered = h.cache.render(result);
  assert.match(rendered, /word\.txt/); assert.match(rendered, /取件失败/);
  assert.equal(rendered.includes(file.path), false); assert.equal(rendered.includes(encodeURIComponent(file.path)), false);
});

test('failed native part write cleans the bytes already written and never renames them as a complete file', async t => {
  const h = await fixture(t, (_req, res) => res.end(bytes)), write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, data, options) => {
    if (file.endsWith('.part')) { write(file, data.subarray(0, 2), options); throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' }); }
    return write(file, data, options);
  });
  assertFailed(h, await h.cache.prefetch([record], 'mouse-b'));
});

test('external upload URLs still download by the old protocol even when a private-message target is present', async t => {
  const h = await fixture(t, (_req, res) => res.end(bytes), 'external');
  const result = await h.cache.prefetch([{ name: 'old.txt', mime: 'text/plain', url: '/uploads/old.txt' }], 'mouse-b');
  assert.deepEqual(fs.readFileSync(result[0].localPath), bytes);
  assert.equal(h.requests[0].url, '/uploads/old.txt');
});

test('native binary whitelist admits only the attachment GET with its nonempty path, not arbitrary data routes', async t => {
  const h = await fixture(t, () => assert.fail('rejected endpoint must not leave the member'));
  for (const endpoint of ['/api/agent/mouse-b/history', '/api/agent/mouse-b/attachment',
    '/api/agent/mouse-b/attachment?path=', '/api/agent/mouse-b/attachment?path=x&extra=1']) {
    await assert.rejects(h.bridge.requestData('download', endpoint));
  }
  assert.equal(h.requests.length, 0);
});

for (const mode of ['refused', 'disconnected']) {
  test(`member attachment send ${mode} preserves the error and does not announce a stored message`, async t => {
    let received, announced = 0;
    const h = await fixture(t, (req, res) => {
      let body = ''; req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        received = JSON.parse(body);
        if (mode === 'disconnected') return req.socket.destroy();
        res.writeHead(403); res.end('{"error":"fixture home refusal"}');
      });
    });
    const forward = createHomeDmForward({ homeBridge: h.bridge, humanMessage: () => { announced++; } });
    const attachment = { name: 'file.txt', type: 'text/plain', data: bytes.toString('base64') };
    await assert.rejects(forward.file({ id: 'member', cfg: { homeIdentity: { id: 'mouse-b' } },
      message: 'send with file', attachments: [attachment] }), error => {
      const response = forward.statusOf(error);
      assert.equal(response.status, mode === 'refused' ? 403 : 502);
      assert.equal(response.body.code, mode === 'refused' ? 'home_rejected' : 'home_unreachable');
      return true;
    });
    assert.deepEqual(received, { message: 'send with file', attachments: [attachment] });
    assert.equal(announced, 0); assert.equal(h.requests.length, 1);
  });
}

test('only a native attachment POST gets the longer deadline; ordinary messages keep their deadline', async t => {
  let arrived; const arrival = new Promise(resolve => { arrived = resolve; });
  const h = await fixture(t, () => { if (h.requests.length === 2) arrived(); }, 'mousecrew', { request: 60, data: 60 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const forward = createHomeDmForward({ homeBridge: h.bridge });
  const cfg = { homeIdentity: { id: 'mouse-b' } };
  let attachmentError, ordinaryError;
  const attachment = forward.file({ cfg, message: 'with file', attachments: [
    { name: 'file.txt', type: 'text/plain', data: bytes.toString('base64') },
  ] }).catch(error => { attachmentError = error; });
  const ordinary = forward.file({ cfg, message: 'just text' }).catch(error => { ordinaryError = error; });
  await arrival;
  t.mock.timers.tick(60); await ordinary;
  assert.equal(ordinaryError.code, 'timeout'); assert.equal(attachmentError, undefined);
  t.mock.timers.tick(120000 - 60 - 1); await new Promise(resolve => setImmediate(resolve));
  assert.equal(attachmentError, undefined);
  t.mock.timers.tick(1); await attachment;
  assert.equal(attachmentError.code, 'timeout');
  assert.equal(forward.statusOf(attachmentError).status, 502);
  assert.equal(h.requests.length, 2);
});

test('member validates every attachment before any home request and Telegram gets the existing size error', async t => {
  const h = await fixture(t, (_req, res) => { res.statusCode = 400; res.end('{"error":"upstream rejected"}'); });
  const forward = createHomeDmForward({ homeBridge: h.bridge });
  const cfg = { id: 'member', transport: 'local', homeIdentity: { id: 'mouse-b', aliases: [] } };
  assert.deepEqual(forward.gate(cfg), { target: 'mouse-b' });
  const small = { name: 'small.txt', type: 'text/plain', data: Buffer.from('ok').toString('base64') };
  assert.deepEqual(forward.gate(cfg, { attachments: [small] }), { target: 'mouse-b' });
  const huge = { ...small, data: Buffer.alloc(DmAttachments.LIMITS.fileBytes + 1).toString('base64') };
  for (const attachments of [Array(DmAttachments.LIMITS.count + 1).fill(small), [huge]]) {
    await assert.rejects(forward.file({ id: 'member', cfg, message: 'not sent', attachments }), { statusCode: 400 });
  }
  assert.equal(h.requests.length, 0);
  const sent = [];
  await forward.handleTelegram({ agent: 'member', cfg, text: 'oversized', attachments: [huge],
    updateId: 1, chatId: 1, username: 'fixture', send: text => sent.push(text) });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ['没有收下这条消息：附件数量或大小超过了限制。']);
  assert.equal(h.requests.length, 0);
});
