'use strict';

const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

const setup = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { root, raw, faultFile, swallowFile, recoveryFault = {}, nodeExecutable } = setup;
const readerBlockMarker = path.join(root, 'reader-block-started');
const send = value => process.parentPort ? process.parentPort.postMessage(value) : process.send(value);
const onMessage = listener => process.parentPort
  ? process.parentPort.on('message', event => listener(event.data)) : process.on('message', listener);
let terminationSent = false;
let blocked = false;
function scheduleRecoveryBlock() {
  blocked = true;
  setImmediate(() => {
    const started = Date.now();
    console.log('[recovery-block] ' + JSON.stringify({ phase: recoveryFault.phase, started, event: 'start' }));
    if (fs.existsSync(faultFile) && JSON.parse(fs.readFileSync(faultFile, 'utf8')) === 'late') fs.writeFileSync(readerBlockMarker, '');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, recoveryFault.ms);
    console.log('[recovery-block] ' + JSON.stringify({ phase: recoveryFault.phase, started, ended: Date.now(),
      endedAt: performance.now(), event: 'end' }));
  });
}
function blockReader(command, args) {
  if (blocked || !['first', 'poll'].includes(recoveryFault.phase) || (recoveryFault.phase === 'poll' && !terminationSent)) return;
  const isReader = Array.isArray(args) && (windowsRead ? command === windowsRead.executable && args[3] === windowsRead.args[3]
    : command === '/bin/ps' && args[0] === '-axo');
  if (isReader) scheduleRecoveryBlock();
}
const readerPids = new Set();
const errored = new Map();
const realKill = process.kill;
process.kill = (pid, signal) => {
  if (signal === 'SIGTERM') terminationSent = true;
  if (signal === 'SIGTERM' || signal === 'SIGKILL') console.log('[window-signal] ' + JSON.stringify({ pid, signal, at: Date.now() }));
  if (fs.existsSync(swallowFile) && JSON.parse(fs.readFileSync(swallowFile, 'utf8')).includes(Math.abs(pid))) return true;
  return realKill(pid, signal);
};
const windowsRead = process.platform === 'win32'
  ? require('../../kit/core/background/readWindowsProcesses')([]).next().value : null;
function readerCommand(command, args) {
  const isReader = Array.isArray(args) && (windowsRead ? command === windowsRead.executable && args[3] === windowsRead.args[3]
    : command === '/bin/ps' && args[0] === '-axo');
  if (!isReader || !fs.existsSync(faultFile)) return { command, args, fake: false };
  const fault = JSON.parse(fs.readFileSync(faultFile, 'utf8'));
  if (fault === 'missing') return { command: path.join(root, 'missing-process-reader'), args: [], fake: true };
  if (fault === 'late') return { command: nodeExecutable, fake: true, late: true, args: ['-e', `
    const fs = require('node:fs');
    const deadline = Date.now() + 5000;
    const timer = setInterval(() => {
      if (Date.now() >= deadline) {
        clearInterval(timer);
        process.stderr.write('reader block marker did not arrive');
        process.exitCode = 1;
        return;
      }
      if (!fs.existsSync(${JSON.stringify(readerBlockMarker)})) return;
      clearInterval(timer);
      require('node:child_process').execFile('/bin/ps', ${JSON.stringify(args)},
        { encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } }, (error, stdout, stderr) => {
          process.stdout.write(stdout || '');
          process.stderr.write(stderr || '');
          process.exitCode = error ? 1 : 0;
        });
    }, 10);
  `] };
  const source = fault === 'empty' ? '' : fault === 'bad' ? 'console.log("unreadable process table")' : `
    const fs = require('node:fs');
    process.stdin.resume();
    setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(faultFile)})) process.exit(0);
      try { process.kill(${process.pid}, 0); } catch { process.exit(0); }
    }, 50);
  `;
  return { command: nodeExecutable, args: ['-e', source], fake: true };
}
function stopCommand(command, args) {
  if (!Array.isArray(args) || args[2] !== '-EncodedCommand' || !fs.existsSync(swallowFile)
      || !Buffer.from(args[3], 'base64').toString('utf16le').includes('public static class MousecrewProcessStop')) return { command, args };
  const swallowed = JSON.parse(fs.readFileSync(swallowFile, 'utf8'));
  const source = `
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { input += chunk; });
    process.stdin.on('end', () => {
      const rows = JSON.parse(input).filter(row => !${JSON.stringify(swallowed)}.includes(row.pid));
      if (!rows.length) return;
      const child = require('node:child_process').execFile(${JSON.stringify(command)}, ${JSON.stringify(args)},
        { encoding: 'utf8', windowsHide: true, timeout: 10000 }, (error, stdout, stderr) => {
          process.stdout.write(stdout || ''); process.stderr.write(stderr || '');
          process.exit(error ? (Number.isInteger(error.code) ? error.code : 1) : 0);
        });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(rows));
    });
  `;
  return { command: nodeExecutable, args: ['-e', source] };
}
const realExecFile = childProcess.execFile;
childProcess.execFile = (command, args, options, callback) => {
  const reader = readerCommand(command, args);
  const next = { ...reader, ...stopCommand(reader.command, reader.args) };
  const child = realExecFile(next.command, next.args, options, callback);
  if (next.fake && child.pid) readerPids.add(child.pid);
  if (next.fake && JSON.parse(fs.readFileSync(faultFile, 'utf8')) === 'interrupted') {
    child.once('spawn', () => setImmediate(() => child.kill('SIGKILL')));
  }
  if (command === '/bin/ps') child.once('close', (code, signal) => console.log('[reader-close] ' + JSON.stringify({ code, signal })));
  if (reader.late) child.once('close', () => console.log('[late-reader-finish] ' + JSON.stringify({ at: performance.now() })));
  blockReader(command, args);
  return child;
};
const realSpawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  const next = readerCommand(command, args);
  const child = realSpawn(next.command, next.args, options);
  if (next.fake && child.pid) readerPids.add(child.pid);
  if (next.fake && JSON.parse(fs.readFileSync(faultFile, 'utf8')) === 'interrupted') {
    child.once('spawn', () => setImmediate(() => child.kill('SIGKILL')));
  }
  blockReader(command, args);
  const snapshotFile = options?.env?.WINDOW_PROCESS_SPAWN_SNAPSHOT;
  if (command === raw[0].cliCommand && snapshotFile && !fs.existsSync(snapshotFile)) {
    const deadline = Date.now() + 5000;
    const marker = path.join(root, 'fake', 'claude.holding-child.jsonl');
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    let descendant;
    while (Date.now() < deadline) {
      if (fs.existsSync(marker)) descendant = fs.readFileSync(marker, 'utf8').split('\n').slice(0, -1)
        .map(JSON.parse).find(row => row.parent === child.pid);
      if (descendant) break;
      Atomics.wait(sleeper, 0, 0, 10);
    }
    const remaining = deadline - Date.now();
    if (!descendant || remaining <= 0) throw new Error('fake CLI child was not ready within 5000ms');
    const snapshot = childProcess.execFileSync('/bin/ps', ['-o', 'pid=,pgid=,ppid=,stat=,lstart=',
      '-p', `${child.pid},${descendant.pid}`], { encoding: 'utf8', timeout: remaining,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } });
    fs.writeFileSync(snapshotFile, snapshot);
    if (Date.now() > deadline) throw new Error('fake CLI child was not ready within 5000ms');
  }
  return child;
};
const observed = new Set();
const trace = value => console.log('[window-process-trace] ' + JSON.stringify({ at: Date.now(), backend: process.pid, ...value }));
const Identity = require('../../src/lib/window-process-identity');
let sequence = 0;
for (const method of process.platform === 'win32' ? ['read', 'beginTermination', 'collect'] : ['collect']) {
  const original = Identity.prototype[method];
  Identity.prototype[method] = function (...args) {
    const operation = ++sequence;
    const started = performance.now();
    trace({ event: 'step-start', operation, method, pids: args[0].map(value => (value.entry || value).pid) });
    return original.apply(this, args).then(value => {
      trace({ event: 'step-end', operation, method, elapsedMs: performance.now() - started,
        outcomes: method === 'collect' ? value.map(row => ({ pid: row.entry.pid, resolved: row.resolved, detail: row.detail })) : undefined,
        identities: method === 'read' ? args[0].map(entry => ({ pid: entry.pid, spawnedAt: entry.spawnedAt,
          tree: this.windowsTree(entry, value.rows, value.rows.find(row => row.pid === entry.pid)) })) : undefined });
      if (method === 'beginTermination' && recoveryFault.phase === 'between' && !blocked) scheduleRecoveryBlock();
      return value;
    }, error => {
      trace({ event: 'step-error', operation, method, elapsedMs: performance.now() - started, message: error.message });
      throw error;
    });
  };
}
const { start } = require('../../src/server');
const { normalizeAgent } = require('../../src/config');
const workspaces = [{ id: 'probe', name: 'Probe' }];
const data = path.join(root, 'data');
function boot() {
  const ctx = start({ loaded: { config: {
    host: '127.0.0.1', port: 0, dbPath: path.join(data, 'probe.db'),
    archivePath: path.join(data, 'archive.jsonl'), tokenFile: path.join(data, 'auth.json'),
    workspaces, projectsDir: path.join(root, 'projects'),
    projectDiscoveryFile: path.join(data, 'discovery.json'),
    claudeAccountsDir: path.join(data, 'accounts'),
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  }, agents: raw.map(row => normalizeAgent(row, workspaces)), roster: raw },
  login: { destroy() {} } });
  const startupSend = windowsRead && recoveryFault.phase === 'first'
    ? ctx.manager.runtime('worker').send('native reader must fail safely after its wall ceiling', { source: 'dm', caller: 'dm' })
      .then(value => ({ value }), error => ({ error: error.message }))
    : null;
  ctx.server.once('listening', () => send({ ready: true, port: ctx.server.address().port,
    host: { type: process.type || 'node', electron: process.versions.electron, node: process.versions.node, pid: process.pid,
      manager: ctx.manager.constructor.name, runtime: ctx.manager.runtime('worker').constructor.name } }));
  onMessage(async ({ serial, action, id = 'worker', text }) => {
    try {
      const runtime = ctx.manager.runtime(id);
      const proc = runtime.proc;
      if (process.platform === 'win32' && proc && !observed.has(proc)) {
        observed.add(proc);
        for (const event of ['exit', 'close']) proc.once(event, (code, signal) => trace({ event, window: id, pid: proc.pid, code, signal,
          pipes: ['stdin', 'stdout', 'stderr'].map(name => ({ name, destroyed: proc[name]?.destroyed })) }));
      }
      let value;
      if (action === 'wake') value = runtime.wake();
      else if (action === 'send') value = await runtime.send(text, { source: 'dm', caller: 'dm' });
      else if (action === 'startupSend') {
        const result = await startupSend;
        if (result.error) throw new Error(result.error);
        value = result.value;
      }
      else if (action === 'stop') value = runtime.stop();
      else if (action === 'destroy') value = runtime.destroy();
      else if (action === 'manifest') value = ctx.manager.deps.windowProcesses.file;
      else if (action === 'readerPids') value = [...readerPids];
      else if (action === 'closeTakeover') { await ctx.manager.deps.windowProcesses.waitForClose(); value = true; }
      else if (action === 'windowError') {
        const proc = runtime.proc;
        errored.set(id, proc);
        proc.emit('error', Object.assign(new Error('injected post-spawn system error'), { code: 'EPERM' }));
        runtime.stop();
        value = proc.pid;
      }
      else if (action === 'closeErroredWindow') { errored.get(id).kill('SIGKILL'); value = true; }
      else if (action === 'status') value = { ...runtime.status(), pid: runtime.proc?.pid || null };
      else if (action === 'shutdown') { ctx.shutdown(); return; }
      send({ serial, value });
    } catch (error) {
      send({ serial, error: error.message });
    }
  });
}
if (windowsRead && recoveryFault.phase === 'first') setTimeout(boot, 1);
else boot();
