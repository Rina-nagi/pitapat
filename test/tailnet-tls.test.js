// 四格门测试，全都在真 TLS 上跑：名字照送照验，证书按名字验，名字不对或证书不受信
// 都不该有一个请求到上游。NODE_EXTRA_CA_CERTS 只能在进程起来之前给，所以子进程里跑。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFile, execFileSync } = require('node:child_process');

const NAME = 'mousecrew-main.tail1234.ts.net';
const WRONG = 'other-device.tail1234.ts.net';
const KEY = 'a'.repeat(43);
const VIEW = 'b'.repeat(43);

function openssl() {
  return process.platform === 'win32'
    ? path.join(process.env.ProgramFiles, 'Git', 'usr', 'bin', 'openssl.exe') : 'openssl';
}

const SCRIPT = `
const [mode, root, hostname, port, tokenFile, directory] = process.argv.slice(2);
const tailnet = { async resolve() { return { address: '127.0.0.1', family: 4 }; }, forget() {} };
const report = value => { console.log(JSON.stringify(value)); };
const base = 'https://' + hostname + ':' + port;
if (mode === 'home') {
  const HomeConnection = require(root + '/src/lib/HomeConnection');
  const connection = new HomeConnection({ tokenFile, kind: 'mousecrew', timeoutMs: 5000, tailnet });
  connection.get(base, '/api/threads', new AbortController().signal)
    .then(value => report({ ok: true, value }))
    .catch(error => report({ ok: false, code: error.code }));
} else if (mode === 'fetch') {
  const { fetch } = require(root + '/node_modules/undici');
  const dispatcher = require(root + '/src/lib/tailnetDispatcher')('127.0.0.1', 4);
  fetch(base + '/api/threads', { dispatcher, redirect: 'error' })
    .then(async response => { report({ ok: response.ok, status: response.status }); await response.text(); })
    .catch(error => report({ ok: false, code: error.cause?.code || error.message }))
    .finally(() => dispatcher.close());
} else if (mode === 'join') {
  const DeviceLink = require(root + '/src/lib/device-link');
  const DevicePairing = require(root + '/src/lib/device-pairing');
  const codec = require(root + '/src/lib/device-link-code');
  const getWindowsPrivateFiles = require(root + '/kit/core/private-file/getWindowsPrivateFiles');
  const keys = { list: () => [] };
  require('node:fs').mkdirSync(directory, { recursive: true });
  const link = new DeviceLink({ directory, deviceKeys: keys, pairing: new DevicePairing({ deviceKeys: keys }),
    privateFiles: process.platform === 'win32' ? getWindowsPrivateFiles() : undefined,
    now: Date.now, tailnet });
  const code = codec.encode(base, 'c'.repeat(24), '主设备');
  link.join(code, 'member')
    .then(result => report({ ok: true, linked: result.linked }))
    .catch(error => report({ ok: false, code: error.code }));
} else if (mode === 'offer') {
  const DeviceLink = require(root + '/src/lib/device-link');
  const DevicePairing = require(root + '/src/lib/device-pairing');
  const getWindowsPrivateFiles = require(root + '/kit/core/private-file/getWindowsPrivateFiles');
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  const token = 'd'.repeat(43), view = 'b'.repeat(43);
  const address = 'https://' + hostname + ':' + port;
  const key = JSON.stringify({ token }) + '\\n';
  const config = JSON.stringify({ kind: 'mousecrew', privateUrl: address }) + '\\n';
  fs.mkdirSync(directory, { recursive: true });
  const files = [['hub-device-key.json', key], ['home-bridge.json', config], ['device-link.json',
    JSON.stringify({ version: 1, address, name: 'member', mainName: '主设备', deviceId: 'device-id',
      viewKey: view, memberViewKey: view,
      keyFingerprint: crypto.createHash('sha256').update(key).digest('hex'),
      configFingerprint: crypto.createHash('sha256').update(config).digest('hex'),
      createdAt: new Date().toISOString() }) + '\\n']];
  for (const [file, content] of files) fs.writeFileSync(path.join(directory, file), content, { mode: 0o600 });
  const keys = { list: () => [] };
  const link = new DeviceLink({ directory, deviceKeys: keys, pairing: new DevicePairing({ deviceKeys: keys }),
    privateFiles: process.platform === 'win32' ? getWindowsPrivateFiles() : undefined, now: Date.now, tailnet });
  link.offer('https://member.tail1234.ts.net')
    .then(result => report({ ok: true, offered: result.offered }))
    .catch(error => report({ ok: false, code: error.code }));
} else if (mode === 'forward') {
  const LinkForward = require(root + '/desktop/main/LinkForward');
  const http = require('node:http');
  const forward = new LinkForward(base, { tailnet });
  forward.start().then(async localPort => {
    try {
      const answer = await new Promise(resolve => {
        const req = http.request({ host: '127.0.0.1', port: localPort, path: '/api/threads' }, response => {
          let body = ''; response.on('data', chunk => { body += chunk; });
          response.on('end', () => resolve({ ok: response.statusCode < 400, status: response.statusCode,
            code: response.headers['x-mousecrew-link-error'], body }));
        });
        req.on('error', error => resolve({ ok: false, code: error.code }));
        req.end();
      });
      report(answer);
    } finally { await forward.stop(); }
  });
} else throw new Error('unknown mode ' + mode);
`;

function certificate(dir, label) {
  const key = path.join(dir, `${label}-key.pem`), cert = path.join(dir, `${label}-cert.pem`);
  execFileSync(openssl(), ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', `/CN=${NAME}`, '-addext', `subjectAltName=DNS:${NAME}`], { stdio: 'ignore' });
  return { key, cert };
}

async function master(t, pair, handler) {
  const seen = [];
  const server = https.createServer({ key: fs.readFileSync(pair.key), cert: fs.readFileSync(pair.cert) }, (req, res) => {
    seen.push({ servername: req.socket.servername, host: req.headers.host, url: req.url,
      authorization: req.headers.authorization });
    handler ? handler(req, res) : (res.writeHead(200, { 'content-type': 'application/json' }).end('[]'));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { seen, port: server.address().port };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailnet-tls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'tailnet-tls-fixture-token' }), { mode: 0o600 });
  const script = path.join(dir, 'handshake.js');
  fs.writeFileSync(script, SCRIPT);
  const root = path.resolve(__dirname, '..');
  let runs = 0;
  return {
    dir, tokenFile,
    handshake: (mode, hostname, port, caPath) => new Promise((resolve, reject) => {
      execFile(process.execPath, [script, mode, root, hostname, String(port), tokenFile, path.join(dir, `device-${runs++}`)],
      { env: { ...process.env, NODE_EXTRA_CA_CERTS: caPath }, timeout: 25000 }, (error, stdout, stderr) => {
        if (error) return reject(new Error(`${error.message}\n${stderr}`));
        try { return resolve(JSON.parse(stdout.trim())); } catch { return reject(new Error(`unreadable child output: ${stdout}`)); }
      });
    }),
  };
}

// 加入那条的假主设备：先收 pair，再收 group-names。
function pairHandler(req, res) {
  if (req.url === '/api/device-pair/pair') {
    return res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ device: { id: 'device-id', key: KEY, name: 'member' }, viewKey: VIEW }));
  }
  if (req.url === '/api/group-names') {
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ app: '工单群' }));
  }
  res.writeHead(404).end();
}

test('家桥那条：问到地址后名字照送照验，名字不对和证书不受信都被拒', async t => {
  const f = fixture(t);
  const pair = certificate(f.dir, 'trusted');
  const { seen, port } = await master(t, pair);

  assert.deepEqual(await f.handshake('home', NAME, port, pair.cert), { ok: true, value: [] });
  assert.deepEqual(seen.at(-1), { servername: NAME, host: `${NAME}:${port}`, url: '/api/threads',
    authorization: 'Bearer tailnet-tls-fixture-token' });

  let before = seen.length;
  assert.deepEqual(await f.handshake('home', WRONG, port, pair.cert), { ok: false, code: 'network' });
  assert.equal(seen.length, before, '证书名字不对时一个请求都不该到上游');

  const untrusted = certificate(f.dir, 'untrusted');
  const other = await master(t, untrusted);
  before = other.seen.length;
  assert.deepEqual(await f.handshake('home', NAME, other.port, pair.cert), { ok: false, code: 'network' });
  assert.equal(other.seen.length, before, '证书不受信时一个请求都不该到上游');
});

test('加入那条：真 DeviceLink.join 走 dispatcher，名字不对、证书不受信都连不上', async t => {
  const f = fixture(t);
  const pair = certificate(f.dir, 'trusted');
  const { seen, port } = await master(t, pair, pairHandler);

  assert.deepEqual(await f.handshake('join', NAME, port, pair.cert), { ok: true, linked: true });
  assert.deepEqual(seen.map(entry => entry.url), ['/api/device-pair/pair', '/api/group-names']);
  assert.deepEqual(seen[0], { servername: NAME, host: `${NAME}:${port}`, url: '/api/device-pair/pair',
    authorization: undefined });
  assert.equal(seen[1].authorization, `Bearer ${VIEW}`);

  let before = seen.length;
  assert.deepEqual(await f.handshake('join', WRONG, port, pair.cert), { ok: false, code: 'unreachable' });
  assert.equal(seen.length, before, '证书名字不对时一个请求都不该到上游');

  const untrusted = certificate(f.dir, 'untrusted');
  const other = await master(t, untrusted, pairHandler);
  before = other.seen.length;
  assert.deepEqual(await f.handshake('join', NAME, other.port, pair.cert), { ok: false, code: 'unreachable' });
  assert.equal(other.seen.length, before, '证书不受信时一个请求都不该到上游');
});

test('递卡那条：真 DeviceLink.offer 走 dispatcher，名字对的受信证书才递到，名字不对与证书不受信都不发', async t => {
  const f = fixture(t);
  const pair = certificate(f.dir, 'trusted');
  const { seen, port } = await master(t, pair, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"offered":true}');
  });

  assert.deepEqual(await f.handshake('offer', NAME, port, pair.cert), { ok: true, offered: true });
  assert.deepEqual(seen, [{ servername: NAME, host: `${NAME}:${port}`, url: '/api/device-offers',
    authorization: `Bearer ${'d'.repeat(43)}` }]);

  let before = seen.length;
  assert.deepEqual(await f.handshake('offer', WRONG, port, pair.cert), { ok: false, code: 'unreachable' });
  assert.equal(seen.length, before, '证书名字不对时一个请求都不该到上游');

  const untrusted = certificate(f.dir, 'untrusted');
  const other = await master(t, untrusted);
  before = other.seen.length;
  assert.deepEqual(await f.handshake('offer', NAME, other.port, pair.cert), { ok: false, code: 'unreachable' });
  assert.equal(other.seen.length, before, '证书不受信时一个请求都不该到上游');
});

test('转发口：HTTPS 的 ts 名字问到地址，名字照送照验，名字不对被拒', async t => {
  const f = fixture(t);
  const pair = certificate(f.dir, 'trusted');
  const { seen, port } = await master(t, pair);

  const answer = await f.handshake('forward', NAME, port, pair.cert);
  assert.deepEqual({ ok: answer.ok, status: answer.status, body: answer.body }, { ok: true, status: 200, body: '[]' });
  // 上游收到的 Host 是客户端原来那个（转发口不改它）；名字靠握手时的 servername 送出去。
  assert.equal(seen.at(-1).servername, NAME);
  assert.equal(seen.at(-1).url, '/api/threads');

  let before = seen.length;
  const refused = await f.handshake('forward', WRONG, port, pair.cert);
  assert.equal(refused.status, 502);
  assert.equal(seen.length, before, '证书名字不对时一个请求都不该到上游');
});

test('加入那条的请求形状：真 fetch + dispatcher，名字不对与证书不受信都不发', async t => {
  const f = fixture(t);
  const pair = certificate(f.dir, 'trusted');
  const { seen, port } = await master(t, pair);

  assert.deepEqual(await f.handshake('fetch', NAME, port, pair.cert), { ok: true, status: 200 });
  assert.deepEqual(seen.at(-1), { servername: NAME, host: `${NAME}:${port}`, url: '/api/threads', authorization: undefined });

  let before = seen.length;
  assert.equal((await f.handshake('fetch', WRONG, port, pair.cert)).ok, false);
  assert.equal(seen.length, before, '名字不对时一个请求都不该到上游');

  const untrusted = certificate(f.dir, 'untrusted');
  const other = await master(t, untrusted);
  before = other.seen.length;
  const joined = await f.handshake('fetch', NAME, other.port, pair.cert);
  assert.equal(joined.ok, false);
  assert.match(String(joined.code), /SELF_SIGNED|CERT|VERIFY|UNABLE/);
  assert.equal(other.seen.length, before, '证书不受信时一个请求都不该到上游');
});