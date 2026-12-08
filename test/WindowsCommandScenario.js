const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { ShellCommand } = require('../src/lib/shell-command');
const BackgroundTaskManager = require('../kit/core/background/task-manager');
const CommandProcesses = require('./command-processes');
const writeCommandDiagnostic = require('./writeCommandDiagnostic');
const { quote, toShellPath } = require('./agent-shell');

class WindowsCommandScenario {
  constructor(t) {
    this.processes = new CommandProcesses(t);
    this.started = Date.now();
    this.streams = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    this.arrivals = { parent: null, ordinary: null, detached: null };
    this.parentFile = path.join(this.processes.directory, 'parent.cjs');
    this.outputSignal = path.join(this.processes.directory, 'output');
    this.release = path.join(this.processes.directory, 'release');
    this.entered = path.join(this.processes.directory, 'entered');
    fs.writeFileSync(this.parentFile, `const fs=require('node:fs');const{spawn}=require('node:child_process');const tag=process.argv[2];for(const detached of [false,true]){spawn(process.execPath,['-e','console.log(process.argv[1]);setTimeout(()=>{},60000)',tag+(detached?':detached':':ordinary')],{detached,windowsHide:true,stdio:'inherit'});}console.log(tag+':parent');const timer=setInterval(()=>{if(fs.existsSync(process.argv[3])){clearInterval(timer);process.stdout.write('x'.repeat(11*1024*1024));}},20);setTimeout(()=>process.exit(0),60000);`);
    t.after(async () => {
      try {
        if (this.manager) await this.manager.shutdown();
        if (this.shellCommand) this.shellCommand.destroy();
      } finally {
        this.persist();
      }
    });
  }

  capture(executable, args, options) {
    this.spawnedAt = Date.now();
    const child = spawn(executable, args, options);
    this.child = child;
    for (const stream of ['stdout', 'stderr']) child[stream].on('data', chunk => {
      this.streams[stream] = Buffer.concat([this.streams[stream], chunk]).subarray(0, 4096);
      const text = this.streams[stream].toString('utf8');
      for (const role of Object.keys(this.arrivals)) {
        if (this.arrivals[role] === null && text.includes(this.processes.marker + ':' + role)) {
          this.arrivals[role] = Date.now() - this.spawnedAt;
        }
      }
    });
    child.once('exit', (code, signal) => {
      this.exit = { code, signal, atMs: Date.now() - this.spawnedAt };
    });
    child.once('error', error => { this.spawnError = error.message; });
    return child;
  }

  state() {
    return { elapsedMs: Date.now() - this.spawnedAt, arrivals: { ...this.arrivals },
      stdout: this.streams.stdout.toString('utf8'), stderr: this.streams.stderr.toString('utf8'),
      childPid: this.child?.pid, exitCode: this.child?.exitCode, signal: this.child?.signalCode,
      exit: this.exit, spawnError: this.spawnError };
  }

  persist() {
    const data = { gate: this.gate, processTable: this.processTable, final: this.state(),
      fixtureDirectory: this.processes.directory };
    return writeCommandDiagnostic(this.processes.marker, data);
  }

  body(phase) {
    const command = [toShellPath(process.execPath), this.parentFile, this.processes.marker, this.outputSignal].map(quote).join(' ');
    return phase === 'shell-exited' ? `${command} & exit` : command;
  }

  profile() {
    const file = path.join(this.processes.directory, 'environment.sh');
    const body = `printf entered > ${quote(toShellPath(this.entered))}; while [ ! -f ${quote(toShellPath(this.release))} ]; do ${this.processes.program('sleep')} .05; done`;
    fs.writeFileSync(file, this.processes.command(body));
    return toShellPath(file);
  }

  async ready(read) {
    const marker = this.processes.marker;
    try {
      await CommandProcesses.waitFor(() => {
        if (this.spawnError) throw new Error(this.spawnError);
        if (this.exit && (this.exit.code !== 0 || this.exit.signal)) throw new Error('command fixture exited before becoming ready');
        return [':parent', ':ordinary', ':detached'].every(role => read().includes(marker + role));
      }, 10000);
    } catch (error) {
      this.gate = this.state();
      this.processTable = { requestedAtMs: Date.now() - this.spawnedAt };
      try { this.processTable.rows = this.processes.snapshot(); } catch (snapshotError) {
        this.processTable.error = snapshotError.message;
      }
      this.processTable.completedAtMs = Date.now() - this.spawnedAt;
      throw new Error(error.message + '\nCOMMAND DIAGNOSTIC ' + JSON.stringify(this.persist()));
    }
    this.gate = this.state();
    this.processTable = { requestedAtMs: Date.now() - this.spawnedAt, rows: this.processes.snapshot() };
    this.processTable.completedAtMs = Date.now() - this.spawnedAt;
    this.persist();
    assert.ok(this.processTable.rows.filter(row => row.name.toLowerCase() === 'node.exe').length >= 3, 'the native parent and both children must actually be alive');
  }

  zero() {
    this.processes.finish();
    assert.doesNotThrow(() => process.kill(process.pid, 0), 'the caller must still be alive');
    assert.ok(Date.now() - this.started < 25000, 'collection must not wait for the 60-second fixture exit');
  }

  async shell(action, phase) {
    const environment = { ...process.env, ...(phase === 'starting' ? { BASH_ENV: this.profile() } : {}) };
    const command = new ShellCommand({ command: this.body(phase), cwd: this.processes.directory, env: environment, spawn: this.capture.bind(this) });
    this.shellCommand = command;
    const done = once(command, 'done');
    const completions = [];
    command.on('done', result => completions.push(result));
    command.start();
    if (phase === 'starting') {
      await CommandProcesses.waitFor(() => fs.existsSync(this.entered), 10000);
      assert.equal(command._group.identity.read(), null, 'the startup gate must precede group publication');
    } else {
      await this.ready(() => command._raw);
      if (phase === 'shell-exited') await CommandProcesses.waitFor(() => command._proc.exitCode !== null, 10000);
    }
    if (action === 'abort') assert.equal(command.abort(), true);
    else command.destroy();
    let settled = false;
    command._windowsStop.then(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'the event loop must run while Windows collection is pending');
    if (phase === 'starting') fs.writeFileSync(this.release, 'release');
    let timer;
    const [result] = await (phase === 'shell-exited' ? Promise.race([
      done,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new assert.AssertionError({ message: 'shell collection did not finish' })), Math.max(1, Math.min(12000, 18000 - (Date.now() - this.started)))); }),
    ]).finally(() => clearTimeout(timer)) : done);
    assert.equal(result.cancelled, true);
    assert.equal(result.exitCode, null);
    assert.equal(result.error, undefined);
    assert.equal(completions.length, 1);
    this.zero();
  }

  async background(action, phase) {
    const directory = this.processes.directory;
    this.manager = new BackgroundTaskManager({ cwd: directory, ledgerPath: path.join(directory, 'tasks.json'), logDirectory: path.join(directory, 'logs'), spawnProcess: this.capture.bind(this) });
    const previous = process.env.BASH_ENV;
    if (phase === 'starting') process.env.BASH_ENV = this.profile();
    let started;
    try {
      started = await this.manager.run({ command: this.body(phase), waitSeconds: 0,
        ...(action === 'timeout' ? { timeoutSeconds: phase === 'starting' ? 5 : 8 } : {}) });
    } finally {
      if (previous === undefined) delete process.env.BASH_ENV;
      else process.env.BASH_ENV = previous;
    }
    const task = this.manager.tasks.get(started.id);
    if (phase === 'starting') {
      await CommandProcesses.waitFor(() => fs.existsSync(this.entered), 10000);
      assert.equal(task.windowsIdentity.read(), null, 'the startup gate must precede group publication');
      assert.equal(this.manager.ledger.read()[0].windowsGroupId, null);
    } else {
      await this.ready(() => fs.readFileSync(task.logPath, 'utf8'));
      if (phase === 'shell-exited') await CommandProcesses.waitFor(() => task.child.exitCode !== null, 10000);
    }
    let closing;
    if (action === 'stop') this.manager.stop(started.id);
    else if (action === 'shutdown') closing = this.manager.shutdown();
    else if (action === 'timeout') await CommandProcesses.waitFor(() => task.status === 'timed_out', 12000);
    else fs.writeFileSync(this.outputSignal, 'output');
    if (action === 'stop' || action === 'shutdown') {
      let settled = false;
      task.stopPromise.then(() => { settled = true; });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(settled, false, 'the event loop must run while Windows collection is pending');
    }
    if (phase === 'starting') fs.writeFileSync(this.release, 'release');
    let timer;
    const ended = CommandProcesses.waitFor(() => Boolean(task.endedAt), 18000);
    await (phase === 'shell-exited' ? Promise.race([
      ended,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new assert.AssertionError({ message: 'background collection did not finish' })), Math.max(1, Math.min(12000, 18000 - (Date.now() - this.started)))); }),
    ]).finally(() => clearTimeout(timer)) : ended);
    if (closing) await closing;
    const result = await this.manager.output(started.id);
    assert.equal(result.status, action === 'timeout' ? 'timed_out' : action === 'output' ? 'output_limit' : 'stopped', result.error);
    assert.equal(result.error, undefined);
    assert.deepEqual(this.manager.ledger.read(), []);
    this.zero();
  }
}

module.exports = WindowsCommandScenario;
