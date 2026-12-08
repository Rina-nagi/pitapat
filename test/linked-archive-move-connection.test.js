'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const HomeConnection = require('../src/lib/HomeConnection');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

test('HomeConnection sends device import through its exact native data path and preserves registration errors', async t => {
  const { root } = temporaryRoot(t);
  const tokenFile = path.join(root, 'key.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'fixture-device-key' }), { mode: 0o600 });
  if (process.platform === 'win32') require('../kit/core/private-file/getWindowsPrivateFiles')().protectFile(tokenFile);
  const requests = [];
  let registered = true;
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-device-key');
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      res.writeHead(registered ? 200 : 409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(registered ? { imported: 1, duplicate: 0 } : { code: 'not_registered', error: '等名册连上后再试' }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const connection = new HomeConnection({ tokenFile, kind: 'mousecrew' });
  const signal = new AbortController().signal, body = { rows: [{ example: true }] };
  assert.deepEqual(await connection.post(base, '/api/archive-move/import', signal, body), { imported: 1, duplicate: 0 });
  assert.deepEqual(requests, [{ method: 'POST', path: '/api/archive-move/import', body }]);
  registered = false;
  await assert.rejects(connection.post(base, '/api/archive-move/import', signal, body),
    error => error.statusCode === 409 && error.upstreamBody.code === 'not_registered');
  for (const route of ['/api/archive-move/import?device=x', '/api/archive-move/export', '/api/archive-move/commit'])
    await assert.rejects(connection.post(base, route, signal, body), { code: 'unsupported_endpoint' });
  const external = new HomeConnection({ tokenFile, kind: 'external' });
  await assert.rejects(external.post(base, '/api/archive-move/import', signal, body), { code: 'unsupported_endpoint' });
  assert.equal(requests.length, 2);
});
