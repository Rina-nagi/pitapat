'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { temporaryRoot, cleanEnv } = require('./server-cli-fixture.cjs');
const { FILE_NAME } = require('../src/lib/main-thread-stall-record');

const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const last = await read();
    if (last) return last;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
    await tick(25);
  }
}
function fixture(t, host = 'node') {
  const { root, home } = temporaryRoot(t);
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  fs.mkdirSync(path.join(root, 'projects'));
  fs.writeFileSync(path.join(data, 'auth.json'), JSON.stringify({ token: 'stall-test-token' }));
  const backends = [];
  t.after(async () => { for (const backend of backends) await backend.stop(); });
  async function launch(options = {}) {
    const readyFile = path.join(data, 'worker-ready');
    if (fs.existsSync(readyFile)) fs.unlinkSync(readyFile);
    const setup = path.join(root, 'setup.json');
    fs.writeFileSync(setup, JSON.stringify({ root, backend: 'main-thread-stall-backend.cjs', nodeExecutable: process.execPath, ...options }));
    const env = cleanEnv(home);
    const child = typeof host === 'function' ? await host(setup, env)
      : spawn(process.execPath, [path.join(__dirname, 'fixtures/main-thread-stall-backend.cjs'), setup], {
        env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
    const backend = connect(child);
    backends.push(backend);
    await until(() => backend.ready() || (backend.dead() && assert.fail(backend.output())), 'real backend ready');
    assert.equal(backend.ready().host, typeof host === 'function' ? 'utility' : 'node');
    if (backend.ready().workers) await until(() => fs.existsSync(readyFile), 'watchdog worker ready');
    return backend;
  }
  const record = () => {
    try { return JSON.parse(fs.readFileSync(path.join(data, FILE_NAME), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const trace = () => {
    const file = path.join(data, 'inspector-trace.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
  };
  return { launch, record, trace, root, data };
}
function connect(child) {
  let output = '';
  let started;
  let serial = 0;
  let exited = false;
  const pending = new Map();
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const closed = new Promise(resolve => child.once('exit', () => {
    exited = true;
    for (const request of pending.values()) request.reject(new Error('backend exited: ' + output));
    pending.clear();
    resolve();
  }));
  child.on('message', message => {
    if (message.ready) started = message;
    const request = pending.get(message.serial);
    if (!request) return;
    pending.delete(message.serial);
    message.error ? request.reject(new Error(message.error)) : request.resolve(message.value);
  });
  const call = action => request(action);
  function request(action, ms) {
    return new Promise((resolve, reject) => {
      const id = ++serial;
      pending.set(id, { resolve, reject });
      child.send({ serial: id, action, ms }, error => { if (error) { pending.delete(id); reject(error); } });
    });
  }
  async function kill() {
    if (!exited) process.kill(started?.pid || child.pid, 'SIGKILL');
    await until(() => exited, 'killed backend exits');
    await closed;
  }
  async function stop() {
    if (exited) return;
    void call('shutdown').catch(() => {});
    try { await until(() => exited, 'normal backend exit', 5000); }
    catch { await kill(); throw new Error('normal shutdown did not finish: ' + output); }
  }
  async function health() {
    const response = await fetch(`http://127.0.0.1:${started.port}/healthz`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, output);
  }
  return { call, stall: (action, ms) => request(action, ms), kill, stop, health,
    ready: () => started, dead: () => exited, output: () => output };
}
function lines(backend) { return backend.call('logs'); }
async function captured(f, backend) {
  await until(async () => (await lines(backend)).find(row => row.kind === 'main-thread-stall'), 'logbook stall line');
  return (await lines(backend)).filter(row => row.kind === 'main-thread-stall');
}
async function checkStack(t, host, action) {
  const f = fixture(t, host);
  const backend = await f.launch();
  await backend.stall(action, 5500);
  const rows = await captured(f, backend);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].level, 'warn');
  assert.match(rows[0].text, action === 'stream' ? /busyHandlerForStreamRead.*test\/fixtures\/main-thread-stall-backend.cjs:\d+/ : /nativeSyncCall/);
  assert.match(rows[0].text, /从要停到真停下 \d+ms/);
  if (action === 'stream') assert.ok(rows[0].text.split(' ← ').length >= 5, rows[0].text);
  else assert.ok(Number(rows[0].text.match(/从要停到真停下 (\d+)ms/)[1]) >= 1000, rows[0].text);
  await backend.health();
  await until(() => f.record() === null, 'acknowledged record removed');
  const trace = f.trace();
  assert.ok(trace.some(row => row.method === 'Debugger.pause'));
  const paused = trace.find(row => row.method === 'paused');
  const completed = trace.find(row => row.method === 'capture-complete');
  assert.ok(completed?.at >= paused?.at, JSON.stringify(trace));
  t.diagnostic(rows[0].text);
}
async function checkRecovery(t, host, action) {
  const f = fixture(t, host);
  const old = await f.launch();
  void old.stall(action, 30000).catch(() => {});
  const saved = await until(() => {
    const value = f.record();
    return value && (action === 'stream' ? value.frames : !value.frames && value.lagMs >= 3000) && value;
  }, 'durable stall record before killing');
  await old.kill();
  const next = await f.launch();
  const rows = await captured(f, next);
  assert.equal(rows.length, 1);
  assert.match(rows[0].text, new RegExp(`上一个后台 pid ${old.ready().pid}`));
  assert.ok(rows[0].text.includes(saved.startedAt));
  assert.match(rows[0].text, action === 'stream' ? /busyHandlerForStreamRead/ : /主线程一直没回到 JS，栈没取到/);
  assert.equal(f.record(), null);
  await next.health();
  await next.stop();
  const third = await f.launch();
  assert.equal((await lines(third)).filter(row => row.kind === 'main-thread-stall').length, 1);
  await third.health();
}
async function checkFault(t, host, fault) {
  const f = fixture(t, host);
  const backend = await f.launch({ fault });
  await backend.stall('stream', 4500);
  const rows = await captured(f, backend);
  assert.match(rows[0].text, fault === 'crash' ? /看门线程退出 \(9\)/ : new RegExp(`injected ${fault.replaceAll('.', '\\.')}`));
  await backend.health();
  assert.equal(await backend.call('workers'), 1);
  if (fault === 'crash') {
    assert.equal(f.record(), null, 'a recorded watchdog crash retires its pending sample');
    await backend.stall('stream', 3500);
    assert.equal(await backend.call('workers'), 1);
    assert.equal(f.trace().filter(row => row.method === 'Debugger.pause').length, 1);
    await backend.stop();
    const next = await f.launch();
    assert.equal((await lines(next)).length, rows.length, 'a restart does not replay the recorded failure as an unfinished stall');
  }
}
async function checkLogFailure(t, host, retirement) {
  const f = fixture(t, host);
  const pending = { id: 'pending-before-start', pid: 1234, startedAt: '2026-01-01T00:00:00.000Z', lagMs: 4000 };
  if (!retirement) fs.writeFileSync(path.join(f.data, FILE_NAME), JSON.stringify(pending));
  const backend = await f.launch({ fault: retirement ? 'retire-write' : 'log-write' });
  if (retirement) await backend.stall('stream', 4500);
  await until(() => /日志本写入失败.*ENOSPC/.test(backend.output()), 'diagnostic ENOSPC on the existing console outlet');
  if (retirement) assert.match(backend.output(), /交接收尾.*日志本写入失败.*ENOSPC/);
  await backend.health();
  assert.equal(await backend.call('workers'), retirement ? 1 : 0);
  if (retirement) assert.ok(f.record(), 'unrecorded sample survives the failed retirement');
  else assert.deepEqual(f.record(), pending);
  await backend.stop();
  const next = await f.launch();
  assert.equal((await captured(f, next)).length, 1);
  assert.equal(f.record(), null);
  await next.health();
}
module.exports = { fixture, until, tick, lines, captured, checkStack, checkRecovery, checkFault, checkLogFailure };
