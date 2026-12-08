'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocketServer } = require('ws');

const WORKER = path.join(__dirname, '..', 'bin', 'mousecrew-worker.js');

function fakeServer(seen, port = 0) {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (socket) => {
      seen.connections++;
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.type !== 'register') return;
        seen.registers++;
        socket.send(JSON.stringify({ type: 'registered', agents: message.agents }));
      });
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, wss, port: server.address().port }));
  });
}

function stop({ server, wss }) {
  for (const client of wss.clients) client.terminate();
  wss.close();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function until(check, ms, what, output) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`${what}没等到\n${output()}`);
    await delay(50);
  }
}

test('worker 掉线后一条连接只排一次重连，服务恢复时只来一条新连接、重新注册、进程还活着', { timeout: 40_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-reconnect-'));
  const seen = { connections: 0, registers: 0 };
  let live = await fakeServer(seen);
  const { port } = live;
  const worker = spawn(process.execPath, [WORKER, '--agents', 'probe', '--cli', path.join(home, 'never-called')], {
    env: { HOME: home, PATH: process.env.PATH, MOUSECREW_URL: `http://127.0.0.1:${port}`, MOUSECREW_TOKEN: 'fixture-not-a-key' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let text = '';
  worker.stdout.on('data', (chunk) => { text += chunk; });
  worker.stderr.on('data', (chunk) => { text += chunk; });
  const output = () => text;
  t.after(async () => {
    worker.kill('SIGKILL');
    if (live) await stop(live);
    fs.rmSync(home, { recursive: true, force: true });
  });
  const reconnects = () => text.split('\n').filter((line) => line.includes('reconnecting in')).length;

  await until(() => seen.registers === 1, 10_000, '头一次注册', output);
  await stop(live);
  live = null;
  await until(() => reconnects() >= 2, 15_000, '断开一次加连不上一轮', output);
  await delay(500);
  assert.equal(reconnects(), 2, text);

  live = await fakeServer(seen, port);
  await until(() => seen.registers === 2, 15_000, '恢复后重新注册', output);
  await delay(500);
  assert.equal(seen.connections, 2, text);
  assert.equal(worker.exitCode, null, text);
});
