const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const net = require('node:net');
const LinkForward = require('../desktop/main/LinkForward');

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

function raw(port, request) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
    let text = '';
    socket.on('data', part => { text += part; });
    socket.on('end', () => resolve(text));
    socket.on('error', reject);
  });
}

test('forward preserves requests and replies without adding authorization, following redirects or accepting proxy targets', async t => {
  const requests = [];
  const upstream = http.createServer((req, res) => {
    const parts = [];
    req.on('data', part => parts.push(part));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(parts).toString() });
      if (!req.headers.authorization) return res.writeHead(401).end('denied');
      if (req.url === '/redirect') return res.writeHead(302, { location: '/other' }).end();
      return res.writeHead(201, { 'x-answer': 'one' }).end('answer');
    });
  });
  const origin = await listen(upstream);
  const forward = new LinkForward(origin);
  const port = await forward.start();
  t.after(async () => { await forward.stop(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const base = `http://127.0.0.1:${port}`;
  const response = await fetch(`${base}/api/test?q=1`, { method: 'POST', headers: { Authorization: 'Bearer view-test', 'x-request': 'yes' }, body: 'payload' });
  assert.equal(response.status, 201); assert.equal(response.headers.get('x-answer'), 'one'); assert.equal(await response.text(), 'answer');
  assert.equal(requests[0].url, '/api/test?q=1'); assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].headers.authorization, 'Bearer view-test'); assert.equal(requests[0].headers['x-request'], 'yes');
  assert.equal(requests[0].body, 'payload');
  assert.equal((await fetch(`${base}/api/no-key`)).status, 401);
  assert.equal(requests[1].headers.authorization, undefined);
  const redirect = await fetch(`${base}/redirect`, { headers: { Authorization: 'Bearer view-test' }, redirect: 'manual' });
  assert.equal(redirect.status, 302); assert.equal(redirect.headers.get('location'), '/other');
  const count = requests.length;
  assert.match(await raw(port, 'GET http://example.test/path HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 400/);
  assert.match(await raw(port, 'CONNECT example.test:443 HTTP/1.1\r\nHost: example.test\r\n\r\n'), /^HTTP\/1\.1 405/);
  assert.equal(requests.length, count);
  await forward.stop();
  await assert.rejects(fetch(`${base}/api/test`));
});

test('a non-slash request target is rejected without reaching the upstream', async t => {
  let requests = 0;
  const upstream = http.createServer((_req, res) => { requests += 1; res.end(); });
  const forward = new LinkForward(await listen(upstream));
  const port = await forward.start();
  t.after(async () => { await forward.stop(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const response = await raw(port, 'OPTIONS * HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
  assert.equal(requests, 0);
  assert.match(response, /^HTTP\/1\.1 400/);
});

test('the forwarder does not supply a viewing key to an unauthenticated caller', async t => {
  const received = [];
  const upstream = http.createServer((req, res) => {
    received.push(req.headers.authorization);
    res.writeHead(req.headers.authorization === 'Bearer viewing-secret' ? 200 : 401).end();
  });
  const forward = new LinkForward(await listen(upstream));
  const port = await forward.start();
  t.after(async () => { await forward.stop(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const endpoint = `http://127.0.0.1:${port}/api/agents/status`;
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await fetch(endpoint, { headers: { Authorization: 'Bearer another-key' } })).status, 401);
  assert.equal(received[1], 'Bearer another-key');
  assert.equal((await fetch(endpoint, { headers: { Authorization: 'Bearer viewing-secret' } })).status, 200);
});

test('forwarding never logs the viewing key, request path or query', async t => {
  const upstream = http.createServer((_req, res) => res.end('ok'));
  const forward = new LinkForward(await listen(upstream));
  const port = await forward.start();
  const logs = [];
  const original = {};
  for (const level of ['log', 'warn', 'error', 'info', 'debug']) {
    original[level] = console[level];
    console[level] = (...values) => logs.push(values.map(String).join(' '));
  }
  t.after(async () => {
    await forward.stop();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    Object.assign(console, original);
  });
  const response = await fetch(`http://127.0.0.1:${port}/private-preview-id?ticket=private-query`, {
    headers: { Authorization: 'Bearer viewing-secret' },
  });
  assert.equal(await response.text(), 'ok');
  for (const value of ['viewing-secret', 'private-preview-id', 'private-query']) {
    assert.equal(logs.join('\n').includes(value), false);
  }
});

test('request chunks reach upstream before the request finishes', async t => {
  let firstChunk;
  const arrived = new Promise(resolve => { firstChunk = resolve; });
  const upstream = http.createServer((req, res) => {
    req.once('data', chunk => firstChunk(chunk.toString()));
    req.on('end', () => res.end('ok'));
    req.resume();
  });
  const forward = new LinkForward(await listen(upstream));
  const port = await forward.start();
  t.after(async () => { await forward.stop(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const request = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/stream' });
  const finished = new Promise((resolve, reject) => {
    request.on('response', response => { response.resume(); response.on('end', resolve); });
    request.on('error', reject);
  });
  request.write('first');
  assert.equal(await arrived, 'first');
  request.end('second');
  await finished;
});

test('HTTPS forwarding rejects a self-signed certificate', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link-forward-tls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
  const openssl = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'usr', 'bin', 'openssl.exe') : 'openssl';
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
    '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const upstream = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_req, res) => res.end('unsafe'));
  const origin = await listen(upstream);
  const forward = new LinkForward(origin.replace('http:', 'https:'));
  const port = await forward.start();
  t.after(async () => { await forward.stop(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const response = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(response.status, 502);
});

test('HTTPS forwards with the target hostname in SNI and preserves the incoming Host', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link-forward-trusted-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
  const openssl = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'usr', 'bin', 'openssl.exe') : 'openssl';
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
    '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  const received = [];
  const upstream = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    received.push({ servername: req.socket.servername, host: req.headers.host });
    res.end('ok');
  });
  await new Promise(resolve => upstream.listen(0, resolve));
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const script = `
    const http = require('node:http');
    const LinkForward = require(process.argv[1]);
    (async () => {
      const forward = new LinkForward(process.argv[2]);
      const port = await forward.start();
      http.get({ host: '127.0.0.1', port, headers: { host: process.argv[3] } }, response => {
        response.resume();
        response.on('end', async () => { console.log(response.statusCode); await forward.stop(); });
      }).on('error', error => { console.error(error); process.exitCode = 1; });
    })();
  `;
  async function request(hostname, host) {
    return new Promise((resolve, reject) => {
      execFile(process.execPath, ['-e', script, require.resolve('../desktop/main/LinkForward'),
        `https://${hostname}:${upstream.address().port}`, host],
      { env: { ...process.env, NODE_EXTRA_CA_CERTS: cert }, timeout: 15000 }, (error, stdout) => {
        if (error) reject(error); else resolve(stdout.trim());
      });
    });
  }
  assert.equal(await request('localhost', '127.0.0.1:1234'), '200');
  assert.deepEqual(received[0], { servername: 'localhost', host: '127.0.0.1:1234' });
  assert.equal(await request('127.0.0.1', 'incoming.example:1234'), '200');
  assert.deepEqual(received[1], { servername: false, host: 'incoming.example:1234' });
});

test('HTTPS forwarding rejects a trusted certificate for another hostname', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link-forward-wrong-name-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
  const openssl = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'usr', 'bin', 'openssl.exe') : 'openssl';
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
    '-out', cert, '-days', '1', '-subj', '/CN=other.example', '-addext', 'subjectAltName=DNS:other.example'], { stdio: 'ignore' });
  let requests = 0;
  const upstream = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_req, res) => {
    requests += 1;
    res.end('unsafe');
  });
  await new Promise(resolve => upstream.listen(0, resolve));
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const script = `
    const http = require('node:http');
    const LinkForward = require(process.argv[1]);
    (async () => {
      const forward = new LinkForward(process.argv[2]);
      const port = await forward.start();
      http.get({ host: '127.0.0.1', port }, response => {
        response.resume();
        response.on('end', async () => { console.log(response.statusCode); await forward.stop(); });
      }).on('error', error => { console.error(error); process.exitCode = 1; });
    })();
  `;
  const status = await new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', script, require.resolve('../desktop/main/LinkForward'),
      `https://localhost:${upstream.address().port}`],
    { env: { ...process.env, NODE_EXTRA_CA_CERTS: cert }, timeout: 15000 }, (error, stdout) => {
      if (error) reject(error); else resolve(stdout.trim());
    });
  });
  assert.equal(status, '502');
  assert.equal(requests, 0);
});

test('streamed reply arrives before upstream ends', async t => {
  let finish;
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('first\n');
    finish = () => res.end('last\n');
  });
  const origin = await listen(upstream);
  const forward = new LinkForward(origin);
  const port = await forward.start();
  t.after(async () => { finish?.(); await forward.stop(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const response = await fetch(`http://127.0.0.1:${port}/events`);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(Buffer.from(first.value).toString(), 'first\n');
  finish();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'last\n');
});
