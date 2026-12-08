'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const threads = require('node:worker_threads');
const inspector = require('node:inspector');
const { execFileSync } = require('node:child_process');
const setup = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { root, fault, debugging } = setup;
const directory = path.join(root, 'data');
const send = value => process.parentPort ? process.parentPort.postMessage(value) : process.send(value);
const onMessage = listener => process.parentPort
  ? process.parentPort.on('message', event => listener(event.data)) : process.on('message', listener);
let workers = 0;
let heartbeat;
if (fault === 'log-write' || fault === 'retire-write') {
  const write = fs.writeSync;
  fs.writeSync = function (fd, data, ...args) {
    if (typeof data === 'string' && data.includes('"kind":"main-thread-stall"')) {
      throw Object.assign(new Error('injected diagnostic ENOSPC'), { code: 'ENOSPC' });
    }
    return write.call(this, fd, data, ...args);
  };
}
const Worker = threads.Worker;
threads.Worker = class extends Worker {
  constructor(file, options) {
    if (!file.endsWith('main-thread-stall-worker.js')) { super(file, options); return; }
    workers++;
    super(path.join(__dirname, 'main-thread-stall-worker.cjs'), { ...options,
      workerData: { ...options.workerData, fault: fault === 'retire-write' ? 'crash' : fault } });
    heartbeat = new BigInt64Array(options.workerData.heartbeat);
  }
};
if (debugging) inspector.open(0, '127.0.0.1');
const { start } = require('../../src/server');
const ctx = start({ loaded: { config: {
  host: '127.0.0.1', port: 0, dbPath: path.join(directory, 'probe.db'),
  archivePath: path.join(directory, 'archive.jsonl'), tokenFile: path.join(directory, 'auth.json'),
  workspaces: [{ id: 'probe', name: 'Probe' }], projectsDir: path.join(root, 'projects'),
  projectDiscoveryFile: path.join(directory, 'discovery.json'), claudeAccountsDir: path.join(directory, 'accounts'),
  nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
  notify: { type: 'none' }, remoteBridge: { enabled: false },
}, agents: [], roster: [] }, login: { destroy() {} } });
function busyFor(ms) {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) Math.sqrt(Math.random());
}
async function phasedStall(ms) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const age = Date.now() - Number(Atomics.load(heartbeat, 0));
    if (age >= 220 && age < 250) {
      const start = performance.now();
      busyFor(ms);
      return { age, blockedMs: performance.now() - start };
    }
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  throw new Error('did not reach the late heartbeat phase');
}
function streamStall(ms) {
  return new Promise(resolve => {
    const server = net.createServer(socket => socket.end('x'));
    server.listen(0, '127.0.0.1', () => {
      const socket = net.connect(server.address().port, '127.0.0.1');
      socket.once('data', function busyHandlerForStreamRead() { send({ stalled: true }); busyFor(ms); });
      socket.once('close', () => { server.close(); resolve(); });
    });
  });
}
function nativeStall(ms) {
  return new Promise(resolve => setImmediate(function nativeSyncCall() {
    send({ stalled: true });
    execFileSync(setup.nodeExecutable, [path.join(__dirname, 'main-thread-stall-native.cjs'), String(process.pid), String(ms), root],
      { stdio: 'ignore', timeout: ms + 5000, windowsHide: true });
    busyFor(100);
    resolve();
  }));
}
ctx.server.once('listening', () => send({ ready: true, port: ctx.server.address().port, pid: process.pid,
  host: process.type || 'node', electron: process.versions.electron, workers }));
onMessage(async ({ serial, action, ms }) => {
  try {
    let value;
    if (action === 'phased') value = await phasedStall(ms);
    else if (action === 'stream') { await streamStall(ms); value = true; }
    else if (action === 'native') { await nativeStall(ms); value = true; }
    else if (action === 'logs') value = ctx.logbook.query({ limit: 200 }).entries.filter(row => row.kind === 'main-thread-stall');
    else if (action === 'workers') value = workers;
    else if (action === 'detach') { ctx.logbook.detachProcessHandlers(); value = true; }
    else if (action === 'shutdown') { ctx.shutdown(); return; }
    send({ serial, value });
  } catch (error) { send({ serial, error: error.message }); }
});
