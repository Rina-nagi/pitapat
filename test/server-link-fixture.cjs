const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Readable } = require('node:stream');
const { writeRuntime } = require('../src/lib/server-runtime');
const codec = require('../src/lib/device-link-code');
const runLink = require('../bin/server-link');

function setup(t, { config = true, dbPath = './data/mousecrew.db' } = {}) {
  if (process.platform === 'win32') {
    const getPrivateFiles = require('../kit/core/private-file/getWindowsPrivateFiles');
    const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');
    t.mock.method(getPrivateFiles(), 'run', createFakeWindowsPrivateFiles().files.run);
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'runtime');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(path.dirname(path.resolve(dataDir, dbPath)), { recursive: true });
  const tokenFile = path.join(dataDir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'local-private-backend-token' }), { mode: 0o600 });
  if (config) fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ dbPath, tokenFile }));
  return { root, dataDir, tokenFile, code: codec.encode('http://127.0.0.1:4321', 'c'.repeat(24), '主设备') };
}

async function backend(t, rig, options = {}) {
  const calls = [];
  const state = { value: { linked: true, needsRestart: true }, connected: true, enabled: true, ...options };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/healthz') return res.end(JSON.stringify({ ok: true, version: 'test-link-cli' }));
    calls.push({ method: req.method, route: req.url, body, auth: req.headers.authorization });
    if (req.url === '/api/home-group') return res.end(JSON.stringify({ connected: state.connected, enabled: state.enabled }));
    res.statusCode = state.status || 200;
    res.end(JSON.stringify(state.value));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const record = { pid: process.pid, address: '127.0.0.1', port: server.address().port,
    tokenFile: rig.tokenFile, version: 'test-link-cli', startedAt: 'before', ...options.record };
  writeRuntime(rig.dataDir, record);
  return { calls, record, state };
}

async function invoke(rig, link, text = rig.code, service = { runningPid: async () => null }) {
  const prompts = [];
  const response = await runLink({ verb: 'link', link, dataDir: rig.dataDir, name: '测试成员' }, {
    input: Readable.from([text + '\n']), errorOutput: { write: text => prompts.push(text) }, service,
  });
  return { ...response, prompts };
}

module.exports = { setup, backend, invoke };
