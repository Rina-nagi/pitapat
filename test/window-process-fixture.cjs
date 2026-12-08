'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { createFakeClaude } = require('./fake-claude-exe');
const { cleanEnv } = require('./server-cli-fixture.cjs');
const readWindowsProcesses = require('../kit/core/background/readWindowsProcesses');
const runWindowsStepsAsync = require('../kit/core/background/runWindowsStepsAsync');
const stopWindowsProcessIdentities = require('../kit/core/background/stopWindowsProcessIdentities');
const launchUtility = require('./window-process-utility.cjs');

const fakeSource = `
const out = value => process.stdout.write(JSON.stringify(value) + '\\n');
record('pid', { pid: process.pid, parent: process.ppid, at: Date.now() });
if (process.env.WINDOW_PROCESS_HOLD_PIPE === '1') {
  const child = require('node:child_process').spawn(process.execPath,
    ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 60000)'],
    { stdio: ['ignore', 'inherit', 'inherit'] });
  record('holding-child', { pid: child.pid, parent: process.pid, at: Date.now() });
}
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
let eofSeen = false;
process.stdin.on('end', () => { eofSeen = true; record('eof', { pid: process.pid, at: Date.now() }); });
if (process.env.WINDOW_PROCESS_IGNORE_TERM === '1') process.on('SIGTERM', () => record('term', Date.now()));
else if (process.env.WINDOW_PROCESS_TERM_AFTER_EOF === '1') process.on('SIGTERM', () => {
  const die = () => { process.removeAllListeners('SIGTERM'); process.kill(process.pid, 'SIGTERM'); };
  if (eofSeen) die(); else process.stdin.once('end', die);
});
setInterval(() => {}, 1000);
let buffered = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffered += chunk;
  let end;
  while ((end = buffered.indexOf('\\n')) >= 0) {
    const value = JSON.parse(buffered.slice(0, end)); buffered = buffered.slice(end + 1);
    if (value.type === 'control_request') out({ type: 'control_response', response: {
      subtype: 'success', request_id: value.request_id, response: {} } });
    if (value.type === 'user') {
      record('user', { pid: process.pid, at: Date.now() });
      setTimeout(() => {
        const text = 'WINDOW-PROCESS-DONE' + 'x'.repeat(250000);
        out({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
        out({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: text });
      }, Number(process.env.WINDOW_PROCESS_TURN_DELAY_MS || 0));
    }
  }
});
`;

const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await tick(25);
  }
  throw new Error(`timed out waiting for ${label}`);
}
function rows(file) {
  try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
function command(executable, args) {
  return new Promise((resolve, reject) => execFile(executable, args, { timeout: 10000, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } },
    (error, stdout) => error ? reject(error) : resolve(stdout)));
}
async function table() {
  if (process.platform === 'win32') return runWindowsStepsAsync(readWindowsProcesses([]));
  const text = await command('/bin/ps', ['-axo', 'pid=,pgid=,ppid=,stat=,lstart=']);
  return parsePosixTable(text);
}
function parsePosixTable(text) {
  return text.split('\n').filter(line => line.trim()).map(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
    assert.ok(match, 'ps row is readable');
    return { pid: +match[1], pgid: +match[2], ppid: +match[3], zombie: match[4].startsWith('Z'), birthMs: Date.parse(match[5] + ' UTC') };
  });
}
function tree(root, list) {
  const selected = new Map([[root.pid, root]]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of list) {
      const parent = selected.get(row.ppid);
      if (!parent || row.birthMs < parent.birthMs || selected.has(row.pid)) continue;
      selected.set(row.pid, row); changed = true;
    }
  }
  return [...selected.values()];
}
async function cleanupIdentities(identities) {
  if (process.platform === 'win32') { await stopWindowsProcessIdentities(identities); return; }
  const current = await table();
  for (const saved of identities) {
    const row = current.find(row => row.pid === saved.pid && row.birthMs === saved.birthMs);
    if (row && !row.zombie) { try { process.kill(row.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
  }
}
async function collectWindowDescendants(t, backend, identities, file, recorded) {
  const pid = recorded[0].pid;
  const event = name => backend.output().split('\n').slice(0, -1)
    .filter(line => line.startsWith('[window-process-trace] ')).map(line => JSON.parse(line.slice('[window-process-trace] '.length)))
    .find(row => row.event === name && row.pid === pid);
  const alive = (saved, list) => list.some(row => row.pid === saved.pid && row.birthTicks === saved.birthTicks);
  try {
    const exited = await until(() => event('exit'), 'real Windows root exit');
    const current = await table();
    const descendants = identities.filter(row => row.pid !== pid);
    t.diagnostic(JSON.stringify({ event: 'windows-root-exited', exited, identities, current }));
    assert.ok(descendants.length, 'known real descendants hold the inherited output pipes');
    assert.ok(descendants.every(saved => alive(saved, current)), 'known descendants are still alive after root exit');
    assert.equal(alive(identities.find(row => row.pid === pid), current), false, 'the recorded root really exited');
    assert.ok(exited.pipes.some(pipe => pipe.name !== 'stdin' && !pipe.destroyed), 'root exit did not close its inherited output');
    assert.equal(event('close'), undefined, 'real close has not arrived while descendants hold the pipes');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).entries, recorded, 'root exit without close retains the original record');
    const retainedAt = Date.now();
    const collectionStartedAt = Date.now();
    await cleanupIdentities(descendants);
    const collectedAt = Date.now();
    const closed = await until(() => event('close'), 'real Windows close after collecting known descendants');
    await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).entries.length === 0, 'real close clears the record');
    const after = await table();
    assert.equal(descendants.some(saved => alive(saved, after)), false, 'known descendants are gone after real close');
    t.diagnostic(JSON.stringify({ event: 'windows-close-lifecycle', pid, rootExitedAt: exited.at,
      retainedAt, collectionStartedAt, collectedAt, closedAt: closed.at, pipesAtClose: closed.pipes }));
  } catch (error) {
    t.diagnostic(JSON.stringify({ event: 'windows-close-failure', identities, current: await table(), output: backend.output() }));
    throw error;
  }
}
async function killBackend(backend) {
  if (process.platform === 'win32') await command('taskkill.exe', ['/F', '/PID', String(backend.child.pid)]);
  else backend.child.kill('SIGKILL');
  await backend.exited;
}
async function captureWindow(f, backend, id) {
  const status = await backend.call('status', id);
  const list = await table();
  const root = list.find(row => row.pid === status.pid);
  assert.ok(root, 'window has a real process identity');
  f.identities.push(...tree(root, list));
  return root;
}
async function linuxIdentity(pid) {
  const stat = await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.substring(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  return { bootId: (await fs.promises.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
    startTicks: fields[19], pgid: Number(fields[2]) };
}
async function legacyWindow(f, detached, environment) {
  const before = Date.now();
  const proc = spawn(f.raw[0].cliCommand, [], {
    detached, cwd: path.join(f.root, 'work'),
    env: cleanEnv(path.join(f.root, 'home'), { ...environment, LC_ALL: 'C', TZ: 'UTC0' }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const spawnedAt = [before, Date.now()];
  proc.stdout.resume();
  proc.stderr.resume();
  proc.stdin.on('error', () => {});
  await until(() => f.pids().some(row => row.pid === proc.pid || row.parent === proc.pid), 'legacy window ready');
  const list = await table();
  const root = list.find(row => row.pid === proc.pid);
  assert.ok(root);
  const branch = tree(root, list);
  f.identities.push(...branch);
  const linux = process.platform === 'linux' ? await linuxIdentity(proc.pid) : undefined;
  return { proc, root, branch, spawnedAt, linux };
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-window-process-'));
  for (const directory of ['home', 'data', 'work', 'fake', 'projects', 'agent', 'sessions']) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'data', 'auth.json'), JSON.stringify({ token: 'window-process-test-token' }), { mode: 0o600 });
  const fake = createFakeClaude(path.join(root, 'fake'), { source: fakeSource });
  const raw = [{ id: 'worker', displayName: 'Probe', workspace: 'probe', transport: 'local', runner: 'claude',
    workDir: path.join(root, 'work'), permissions: 'never', localMcp: false,
    cliCommand: fake.command, claudeHome: path.join(root, 'home', '.claude'),
    idleShutdown: false, idleTimeoutMs: 600000, turnIdleMs: 600000, turnHardMs: 600000 }];
  const setup = path.join(root, 'setup.json');
  const faultFile = path.join(root, 'process-table-fault.json');
  const swallowFile = path.join(root, 'swallow-window-signals.json');
  const backends = [];
  const identities = [];
  const environment = {};
  const recoveryFault = {};
  t.after(async () => {
    if (backends.some(backend => backend.child.exitCode === null && !backend.child.signalCode)) {
      const list = await table();
      for (const backend of backends) {
        const current = list.find(row => row.pid === backend.child.pid);
        if (current) identities.push(...tree(current, list));
      }
    }
    for (const backend of backends) {
      if (backend.child.exitCode === null && !backend.child.signalCode) {
        backend.call('shutdown').catch(() => {});
        await Promise.race([backend.exited, tick(8000)]);
        if (backend.child.exitCode === null && !backend.child.signalCode) backend.child.kill('SIGKILL');
      }
    }
    await cleanupIdentities(identities);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const launch = async (host = 'node') => {
    fs.writeFileSync(setup, JSON.stringify({ root, raw, faultFile, swallowFile, recoveryFault, nodeExecutable: process.execPath }));
    const env = cleanEnv(path.join(root, 'home'), { ...environment, LC_ALL: 'C', TZ: 'UTC0' });
    const child = host === 'utility' ? await launchUtility(setup, env)
      : spawn(process.execPath, [path.join(__dirname, 'fixtures/window-process-backend.cjs'), setup], {
        env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    let serial = 0;
    const pending = new Map();
    let ready = false;
    child.on('message', value => {
      if (value.ready) ready = value;
      const request = pending.get(value.serial);
      if (!request) return;
      pending.delete(value.serial);
      value.error ? request.reject(new Error(value.error)) : request.resolve(value.value);
    });
    child.on('exit', () => { for (const request of pending.values()) request.reject(new Error('backend exited')); pending.clear(); });
    const backend = { child, exited, output: () => output,
      call: (action, id = 'worker', text = '') => new Promise((resolve, reject) => {
        const number = ++serial; pending.set(number, { resolve, reject });
        child.send({ serial: number, action, id, text }, error => { if (error) { pending.delete(number); reject(error); } });
      }) };
    backends.push(backend);
    const started = await until(() => { if (child.exitCode !== null) throw new Error(output); return ready; }, 'backend listening');
    backend.port = started.port;
    backend.host = started.host;
    return backend;
  };
  return { root, raw, launch, identities, environment, faultFile, swallowFile, recoveryFault,
    pids: () => rows(path.join(root, 'fake', 'claude.pid.jsonl')) };
}
function manifest(f, legacy) {
  const file = path.join(f.root, 'data/window-processes-legacy.json');
  fs.writeFileSync(file, JSON.stringify({ entries: [{ windowId: 'worker', windowName: 'Legacy',
    sessionId: 'legacy-session', pid: legacy.root.pid, spawnedAt: legacy.spawnedAt, linux: legacy.linux }] }));
  return file;
}
function collection(backend) {
  return backend.output().split('\n').filter(line => line.startsWith('[window-process-trace] '))
    .map(line => JSON.parse(line.slice('[window-process-trace] '.length)))
    .find(row => row.event === 'step-end' && row.method === 'collect');
}
async function retained(backend, legacy, file, original) {
  const current = await table();
  assert.ok(current.some(row => row.pid === legacy.root.pid && row.birthMs === legacy.root.birthMs && !row.zombie),
    'positive identity read still observes the live predecessor');
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'the authoritative predecessor record is unchanged');
  assert.equal((await backend.call('status')).pid, null, 'the production runtime did not start a replacement');
}
async function refused(backend, text, timeout) {
  let timer;
  try {
    const outcome = await Promise.race([
      backend.call('send', 'worker', text).then(value => ({ value }), error => ({ error })),
      new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), timeout); }),
    ]);
    assert.ok(!outcome.timedOut, `takeover did not reply; last backend output: ${backend.output()}`);
    assert.match(outcome.error?.message || '', /上一任窗口进程.*认不准/);
  } finally {
    clearTimeout(timer);
  }
}
module.exports = { fixture, until, tick, rows, table, parsePosixTable, tree, command, cleanupIdentities, killBackend, captureWindow,
  legacyWindow, linuxIdentity, collectWindowDescendants, manifest, collection, retained, refused };
