// A2: nothing a route did not catch may reach the client as a stack, an error
// message, an absolute path, or a token. The stack goes to the logbook, the client
// gets one sentence and a code.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('node:http');
const os = require('os');
const path = require('path');
const crypto = require('node:crypto');
const express = require('express');
const DmAttachments = require('../src/lib/dm-attachments');
const createErrorFallback = require('../src/lib/error-fallback');
const { ScopedTokenRegistry } = require('../src/lib/require-token');

const INTERNAL = '后台这一下没做成，详细原因记在日志里。';
const BAD_REQUEST = '这个请求后台读不了。';

function readLines(dir) {
  const file = path.join(dir, 'server-log.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

// The real built server on a loopback port; only the small pieces each cell needs
// are replaced, on the built objects, so every request still travels the real route.
async function boot(t) {
  const { build } = require('../src/server');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-fallback-'));
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  const tokenFile = path.join(data, 'auth.json');
  const token = 'fallback-token';
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(data, 'mousecrew.db'),
    archivePath: path.join(root, 'archive'), projectsDir: path.join(data, 'projects'),
    projectDiscoveryFile: path.join(data, 'project-discovery.json'),
    tokenFile,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  };
  const agents = [{
    id: 'sleeper', workspace: 'sleeper', displayName: 'sleeper', transport: 'local', runner: 'exec',
    workDir, exec: { command: 'definitely-missing-cli', args: [] },
  }];
  let ctx = null;
  let server = null;
  t.after(() => new Promise((resolve) => {
    if (ctx) {
      ctx.meetings.detach();
      ctx.projectDocuments.detach();
      ctx.hub.detach();
      ctx.dispatcher.detach();
      ctx.threadWatcher.stop();
      try { ctx.telegram.destroy(); } catch {}
      ctx.manager.destroyAll();
      ctx.login.destroy();
    }
    server?.closeAllConnections?.();
    const closed = async () => {
      try { ctx?.logbook.close(); } catch {}
      try { await ctx?.store.close(); } catch {}
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
      resolve();
    };
    if (server?.listening) server.close(closed);
    else closed();
  }));
  ctx = build({ config, agents });
  server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (route, { method = 'GET', body, contentType = 'application/json', auth = token, headers = {} } = {}) => {
    const res = await fetch(base + route, {
      method,
      headers: { 'Content-Type': contentType, Authorization: `Bearer ${auth}`, ...headers },
      body,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not required here */ }
    return { status: res.status, type: res.headers.get('content-type'), text, json };
  };
  // 请求过 1 秒后台另记一行慢请求，记不记看机器快慢，不算出错记的行。
  const book = () => readLines(data).filter(line => line.kind !== 'slow-request');
  return { ctx, call, data, book, root };
}

function requestErrors(lines) {
  return lines.filter(line => line.kind === 'request-error');
}

function assertNoLeak(body, secrets, { paths = [] } = {}) {
  for (const secret of secrets) {
    for (let start = 0; start + 8 <= secret.length; start += 1) {
      const run = secret.slice(start, start + 8);
      assert.equal(body.includes(run), false, `the response carried ${JSON.stringify(run)}`);
    }
  }
  for (const value of paths) assert.equal(body.includes(value), false, `the response carried the path ${value}`);
  assert.equal(/^\s+at |<br>|&nbsp;/m.test(body), false, 'the response carried a stack frame');
}

const windowToken = () => new ScopedTokenRegistry().create('probe', { active: false });

test('a broken profile.json becomes one JSON sentence, and the stack goes to the logbook', async t => {
  const { call, book, data } = await boot(t);
  fs.writeFileSync(path.join(data, 'profile.json'), '{"name": broken');
  const before = book().length;
  const res = await call('/api/profile');
  assert.equal(res.status, 500);
  assert.match(res.type, /^application\/json/);
  assert.deepEqual(res.json, { error: INTERNAL, code: 'internal_error' });
  assertNoLeak(res.text, [], { paths: [data, process.cwd()] });
  assert.equal(/SyntaxError|Unexpected token/.test(res.text), false, 'no error name or message');
  const lines = book();
  assert.equal(lines.length, before + 1, 'exactly one line for one error');
  const line = requestErrors(lines).at(-1);
  assert.equal(line.level, 'error');
  assert.match(line.text, /^GET \/api\/profile · internal_error · /);
  assert.match(line.text, / at .*profile\.js/, 'the stack is kept in the book');
});

test('an unreadable profile.json (real EACCES, path in its message) is not echoed', { skip: process.platform === 'win32' ? 'chmod 000 是 POSIX 的' : false }, async t => {
  const { call, book, data } = await boot(t);
  const file = path.join(data, 'profile.json');
  fs.writeFileSync(file, '{"name":"ok"}');
  fs.chmodSync(file, 0o000);
  t.after(() => { try { fs.chmodSync(file, 0o600); } catch {} });
  const before = book().length;
  const res = await call('/api/profile');
  assert.equal(res.status, 500);
  assert.deepEqual(res.json, { error: INTERNAL, code: 'internal_error' });
  assertNoLeak(res.text, [], { paths: [file, data, process.cwd()] });
  assert.equal(/EACCES|permission denied/.test(res.text), false);
  assert.equal(book().length, before + 1);
  assert.match(requestErrors(book()).at(-1).text, /internal_error/);
});

test('a real route dependency reading a just-deleted file leaks neither path nor message', async t => {
  const { ctx, call, book, root } = await boot(t);
  const gone = path.join(root, 'gone-profile.json');
  const query = ctx.logbook.query;
  t.after(() => { ctx.logbook.query = query; });
  ctx.logbook.query = () => fs.readFileSync(gone, 'utf8');
  const before = book().length;
  const res = await call('/api/logs');
  assert.equal(res.status, 500);
  assert.deepEqual(res.json, { error: INTERNAL, code: 'internal_error' });
  assertNoLeak(res.text, [], { paths: [gone, root] });
  assert.equal(/ENOENT|no such file/.test(res.text), false);
  assert.equal(book().length, before + 1);
  const line = requestErrors(book()).at(-1);
  assert.match(line.text, /^GET \/api\/logs · internal_error · /);
  assert.match(line.text, /ENOENT/, 'the logbook keeps the real reason');
});

test('a thrown error carrying two kinds of path and two live tokens leaves neither in the body nor the book', async t => {
  const { ctx, call, book, root } = await boot(t);
  const window = windowToken();
  const main = crypto.randomBytes(32).toString('hex');
  const unix = path.join(root, 'secret-file.json');
  const windows = 'C:\\Users\\probe\\secret-file.json';
  const query = ctx.logbook.query;
  t.after(() => { ctx.logbook.query = query; });
  ctx.logbook.query = () => {
    const error = new Error(`boom ${window} ${unix} ${windows} ${main}`);
    error.stack = `Error: boom ${window}\n    at ${unix}:1:1\n    at ${windows}:2:2\n    at inline ${main}`;
    throw error;
  };
  const before = book().length;
  const res = await call('/api/logs');
  assert.equal(res.status, 500);
  assert.deepEqual(res.json, { error: INTERNAL, code: 'internal_error' });
  assertNoLeak(res.text, [window, main], { paths: [unix, windows, root] });
  assert.equal(/boom/.test(res.text), false);
  const lines = book();
  assert.equal(lines.length, before + 1);
  const line = requestErrors(lines).at(-1);
  assert.match(line.text, /internal_error/);
  assertNoLeak(line.text, [window, main]);
  assert.ok(line.text.includes('***'), 'both tokens are replaced in the book');
  assert.ok(line.text.includes(unix) && line.text.includes(windows),
    'paths stay in the book — it never leaves this machine');
});

test('an unsupported JSON charset is a 415 with a bad_request sentence and no stack', async t => {
  const { call, book } = await boot(t);
  const before = book().length;
  const res = await call('/api/group/chat', {
    method: 'POST', body: JSON.stringify({ message: 'hello' }),
    contentType: 'application/json; charset=klingon',
  });
  assert.equal(res.status, 415);
  assert.match(res.type, /^application\/json/);
  assert.deepEqual(res.json, { error: BAD_REQUEST, code: 'bad_request' });
  assert.equal(/at |undefined|charset/i.test(res.json.error), false);
  assert.equal(book().length, before + 1);
  assert.match(requestErrors(book()).at(-1).text, /^POST \/api\/group\/chat · bad_request · /);
});

test('invalid JSON and an oversized body answer exactly as before and record nothing', async t => {
  const { call, book } = await boot(t);
  const before = book().length;
  const invalid = await call('/api/group/chat', { method: 'POST', body: '{"message":' });
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.json, { error: 'invalid JSON' });
  assert.equal(book().length, before, 'a body-parser error is not a route error');

  const oversized = await call('/api/group/chat', {
    method: 'POST',
    body: JSON.stringify({ attachments: [{ name: 'large.bin', data: 'A'.repeat(DmAttachments.REQUEST_BYTES) }] }),
  });
  assert.equal(oversized.status, 400);
  assert.deepEqual(oversized.json, { error: DmAttachments.REQUEST_TOO_LARGE });
  assert.equal(book().length, before);
});

test('the fallback is the outermost layer of the built app', async t => {
  const { ctx } = await boot(t);
  const stack = ctx.app._router?.stack;
  assert.ok(Array.isArray(stack) && stack.length > 0, 'the built app exposes its route stack');
  const last = stack.at(-1);
  assert.equal(typeof last.handle, 'function');
  assert.equal(last.handle.name, 'errorFallback');
  assert.equal(last.handle.length, 4, 'an error middleware takes four arguments');
});

test('an error after the response started writes no body and still records one line', async t => {
  const lines = [];
  let answered = null;
  const app = express();
  app.get('/boom', (req, res, next) => {
    answered = res;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('partial');
    next(new Error('after the headers'));
  });
  app.use(createErrorFallback({ logbook: { append: entry => lines.push(entry) }, tooLargeMessage: 'too large' }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const port = server.address().port;
  const seen = await new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/boom' }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', () => resolve({ body: Buffer.concat(chunks).toString(), broke: true }));
      res.on('end', () => resolve({ body: Buffer.concat(chunks).toString(), broke: false }));
    });
    req.on('error', () => resolve({ body: '', broke: true }));
  });
  // The socket is destroyed mid-response: the client may see the partial body or
  // nothing, but never a JSON error payload.
  assert.ok(seen.body === '' || seen.body === 'partial', JSON.stringify(seen.body));
  assert.equal(/internal_error|后台这一下/.test(seen.body), false);
  assert.equal(answered.headersSent, true);
  assert.equal(answered.writableEnded, false, 'the fallback wrote no body');
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /^GET \/boom · internal_error · /);
});
test('an error carrying its own 5xx status keeps that status', async t => {
  const lines = [];
  const app = express();
  app.get('/down', (req, res, next) => next(Object.assign(new Error('upstream said no'), { statusCode: 503 })));
  app.use(createErrorFallback({ logbook: { append: entry => lines.push(entry) }, tooLargeMessage: 'too large' }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/down`);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: INTERNAL, code: 'internal_error' });
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /^GET \/down · internal_error · /);
});

test('a logbook that cannot write still answers with the fixed sentence and no stack', async t => {
  const { ctx, call, data } = await boot(t);
  fs.writeFileSync(path.join(data, 'profile.json'), '{"name": broken');
  const append = ctx.logbook.append;
  t.after(() => { ctx.logbook.append = append; });
  ctx.logbook.append = () => {
    const error = new Error('ENOSPC: no space left on device, write');
    error.code = 'ENOSPC';
    throw error;
  };
  const res = await call('/api/profile');
  assert.equal(res.status, 500);
  assert.match(res.type, /^application\/json/);
  assert.deepEqual(res.json, { error: INTERNAL, code: 'internal_error' });
  assertNoLeak(res.text, [], { paths: [data, process.cwd()] });
  assert.equal(/ENOSPC|no space|profile\.json/.test(res.text), false, 'the log failure is not echoed');
});

test('a token carried in the request path is masked in the logbook line', async t => {
  const { call, book } = await boot(t);
  const window = windowToken();
  const before = book().length;
  const res = await call(`/probe/${window}`, {
    method: 'POST', body: JSON.stringify({ message: 'hello' }),
    contentType: 'application/json; charset=klingon',
  });
  assert.equal(res.status, 415);
  assert.deepEqual(res.json, { error: BAD_REQUEST, code: 'bad_request' });
  assert.equal(res.text.includes(window), false, 'the response does not echo the path');
  const lines = book();
  assert.equal(lines.length, before + 1);
  const line = requestErrors(lines).at(-1);
  assert.equal(line.text.includes(window), false, 'the token is masked in the book');
  assert.match(line.text, /^POST \/probe\/\*\*\* · bad_request · /);
});

test('the logbook line carries the path without the query string', async t => {
  const { call, book } = await boot(t);
  const window = windowToken();
  const res = await call(`/probe/x?t=${window}`, {
    method: 'POST', body: JSON.stringify({ message: 'hello' }),
    contentType: 'application/json; charset=klingon',
  });
  assert.equal(res.status, 415);
  const line = requestErrors(book()).at(-1);
  assert.match(line.text, /^POST \/probe\/x · bad_request · /);
  assert.equal(line.text.includes('?'), false, 'no query string in the book');
  assert.equal(line.text.includes(window), false, 'the token in the query is not kept');
});

test('a 415 raised inside a route keeps the route pattern and never the token in the path', async t => {
  const { call, book } = await boot(t);
  const window = windowToken();
  const res = await call(`/api/agents/${window}/avatar`, {
    method: 'PUT', body: Buffer.from('not a png'),
    contentType: 'application/octet-stream',
    headers: { 'Content-Encoding': 'klingon' },
  });
  assert.equal(res.status, 415);
  const line = requestErrors(book()).at(-1);
  assert.match(line.text, /^PUT \/api\/agents\/:id\/avatar · bad_request · /);
  assert.equal(line.text.includes(window), false, 'the token in the path is not kept');
});
