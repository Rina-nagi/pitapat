'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { loadServerProcess, child, flush } = require('./server-process-fixture.cjs');
const DeviceRegistry = require('../desktop/main/DeviceRegistry');
const DeviceService = require('../desktop/main/DeviceService');

const START = Date.parse('2026-12-12T10:00:00.000Z');

function backend(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  let healthy = false;
  const children = [];
  const windows = [];
  const { ServerProcess } = loadServerProcess({
    setTimer: setTimeout,
    fetchImpl: async () => {
      if (!healthy) throw new Error('connect ECONNREFUSED');
      return { ok: true, json: async () => ({ ok: true, version: '0.4.0', capabilities: [] }) };
    },
    forkImpl: () => {
      const current = child(7000 + children.length);
      children.push(current);
      return current;
    },
  });
  const server = new ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.port = 4321;
  server.ensureWindow = () => windows.push({ state: server.status.state, children: children.length });
  t.after(() => server.stop());
  return {
    server, children, windows,
    setHealthy(value) { healthy = value; },
    async advance(ms) { t.mock.timers.tick(ms); await flush(); },
  };
}

function localDevice(t, server) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-process-starting-'));
  const service = new DeviceService({
    registry: new DeviceRegistry({ file: path.join(root, 'devices.json') }),
    server,
    mainWindow: () => null,
    sendEvent: () => {},
    restartLocal: async () => {},
    socketRoot: path.join(root, 'socket'),
  });
  t.after(async () => {
    await service.destroy();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return () => service.hubDevices().find(device => device.id === 'local');
}

test('启动：窗口在起后台那一下就建，不等健康检查；本机设备带着起后台那一刻', async t => {
  const f = backend(t);
  const local = localDevice(t, f.server);

  f.server.launch();
  await f.advance(37_000);

  assert.deepEqual(f.windows, [{ state: 'starting', children: 0 }], '起后台之前、过健康检查之前窗口就建了');
  assert.equal(f.server.status.state, 'starting');
  assert.equal(f.server.deviceStatus().startingSince, START);
  assert.equal(local().state, 'connecting');
  assert.equal(local().startingSince, START);

  f.setHealthy(true);
  await f.advance(200);
  assert.equal(f.server.status.state, 'ready');
  assert.equal(f.server.deviceStatus().startingSince, null);
  assert.equal(local().state, 'ready');
  assert.equal(local().startingSince, null);
  assert.equal(f.windows.length, 1, '窗口只建一次');
});

test('启动：后台崩了重起，起点从掉下去那一刻算，重试那一下不从 0 重数', async t => {
  const f = backend(t);
  const local = localDevice(t, f.server);
  f.setHealthy(true);
  f.server.launch();
  await f.advance(200);
  assert.equal(f.server.status.state, 'ready');

  await f.advance(5_000);
  f.setHealthy(false);
  const crashedAt = Date.now();
  f.children.at(-1).emit('exit', 1);
  assert.equal(f.server.status.state, 'restarting');
  assert.equal(local().state, 'connecting');
  assert.equal(local().startingSince, crashedAt);

  await f.advance(250);
  assert.equal(f.children.length, 2, '250 毫秒后起了第二个后台');
  assert.equal(f.server.status.state, 'restarting');
  assert.equal(local().startingSince, crashedAt);
});

test('启动：一直起不来照旧放弃、报错、建窗', async t => {
  const f = backend(t);
  const local = localDevice(t, f.server);
  f.server.launch();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    f.children.at(-1).emit('exit', 1);
    await f.advance(250);
  }

  assert.equal(f.server.status.state, 'error');
  assert.equal(f.children.length, 3);
  assert.equal(f.server.deviceStatus().failure.kind, 'unknown');
  assert.equal(f.windows.at(-1).state, 'error');
  assert.equal(local().state, 'backend_down');
  assert.equal(local().startingSince, null);
});
