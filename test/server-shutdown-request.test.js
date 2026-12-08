'use strict';

// 「请后台收尾」那条门：只有后台令牌叫得动、叫两次只收一次；命令行起的那份后台被停时
// 收尾真跑完、退出码 0（Mac / Linux 上这一下照旧是 SIGTERM）。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { installShutdownRoute, requestShutdown, runOnce } = require('../src/lib/shutdown-request');
const { startServer, temporaryRoot, writeConfig } = require('./server-cli-fixture.cjs');

async function listen(app) {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

// App 请收尾的地址和门挂的地址是两份各写各的（App 主进程不引 src/，只能照抄）。两份分家时
// App 永远答不上，Windows 上退回「3 秒后直接结束」、收尾一行不跑——所以拿 App 那条地址去敲
// 真的挂着门的那份后台。App 那个字符串只能从它自己的源码里读，它 module 一加载就要 electron。
function shutdownPathIn(relative) {
  const match = fs.readFileSync(path.join(__dirname, '..', relative), 'utf8')
    .match(/const SHUTDOWN_PATH = '([^']+)'/);
  assert.notEqual(match, null, `${relative} 里找不到 SHUTDOWN_PATH`);
  return match[1];
}

test('the address the App asks is the one the shutdown door answers on', async (t) => {
  const appPath = shutdownPathIn(path.join('desktop', 'main', 'ServerProcess.js'));
  const calls = [];
  const app = express();
  installShutdownRoute(app, {
    config: { tokenFile: path.join('nowhere', 'auth.json') },
    readToken: () => 'backend-token',
    shutdown: runOnce(() => calls.push(calls.length)),
  });
  const { server, baseUrl } = await listen(app);
  t.after(() => new Promise(resolve => server.close(resolve)));

  const response = await fetch(`${baseUrl}${appPath}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer backend-token', Connection: 'close' },
  });
  await tick();
  assert.equal(response.status, 202,
    `App 请的 ${appPath} 上没有门（门挂在 ${shutdownPathIn(path.join('src', 'lib', 'shutdown-request.js'))}）`);
  assert.deepEqual(calls, [0], 'the cleanup runs for the address the App asks');
});

test('the shutdown door takes only the backend token and answers once', async (t) => {
  const calls = [];
  const app = express();
  installShutdownRoute(app, {
    config: { tokenFile: path.join('nowhere', 'auth.json') },
    readToken: () => 'backend-token',
    shutdown: runOnce(() => calls.push(calls.length)),
  });
  const { server, baseUrl } = await listen(app);
  t.after(() => new Promise(resolve => server.close(resolve)));

  assert.equal(await requestShutdown({ baseUrl }), false, 'no token is refused');
  assert.equal(await requestShutdown({ baseUrl, token: 'crew-delegation-token' }), false,
    'a window token is not the backend token');
  await tick();
  assert.deepEqual(calls, [], 'the cleanup does not run for a refused caller');

  assert.equal(await requestShutdown({ baseUrl, token: 'backend-token' }), true);
  await tick();
  assert.equal(await requestShutdown({ baseUrl, token: 'backend-token' }), true,
    'asking again while it is already shutting down is accepted');
  await tick();
  assert.deepEqual(calls, [0], 'the cleanup runs once, not twice');
});

test('stopping the backend runs its own cleanup and exits 0', async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  writeConfig(dataDir, { host: '127.0.0.1', port: 0, tokenFile: path.join(dataDir, 'auth.json') });
  const server = await startServer(t, home, dataDir);

  const exit = await server.stop();

  assert.equal(exit.code, 0, exit.stderr);
  assert.equal(fs.existsSync(path.join(dataDir, 'server.json')), false,
    'server.json goes with the cleanup');
  const lines = fs.readFileSync(server.runtime.logFile, 'utf8')
    .trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.equal(lines.some(line => line.kind === 'server-stop'), true, 'the cleanup recorded its own stop');
});