'use strict';

const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const stopProcessGroup = require('./process-group');
const stopWindowsProcessTree = require('./stopWindowsProcessTree');

class ResidentProcess extends EventEmitter {
  static start({ executable, args = [], cwd, env, spawn: spawnImpl = spawn } = {}) {
    if (typeof executable !== 'string' || !executable) throw new TypeError('executable is required');
    if (!env || typeof env !== 'object' || Array.isArray(env)) throw new TypeError('env must be explicit');
    const startedAt = Date.now();
    const child = spawnImpl(executable, args, {
      cwd, env, shell: false, detached: process.platform !== 'win32',
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    return new ResidentProcess(child, { startedAt, spawnedAt: Date.now() });
  }

  constructor(child, { startedAt, spawnedAt } = {}) {
    super();
    this.child = child;
    this.startedAt = startedAt ?? Date.now();
    this.spawnedAt = spawnedAt ?? Date.now();
    this.stdout = child.stdout;
    this.stderr = child.stderr;
    this.exited = false;
    this.exitCode = null;
    this.exitSignal = null;
    this.stdinError = null;
    child.once('error', (error) => {
      if (this.listenerCount('error')) this.emit('error', error);
    });
    child.once('exit', (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.exitSignal = signal;
      this.emit('exit', code, signal);
    });
    child.stdin?.once('error', (error) => {
      this.stdinError = error;
      this.emit('stdin-error', error);
    });
  }

  get pid() {
    return this.child.pid;
  }

  async write(data) {
    if (this.exited || !this.child.stdin?.writable) throw this.stdinError || new Error('child stdin is closed');
    if (this.stdinError) throw this.stdinError;
    return new Promise((resolve, reject) => {
      try { this.child.stdin.write(data, error => (error ? reject(error) : resolve())); }
      catch (error) { reject(error); }
    });
  }

  async stop(graceMs = 500) {
    if (this.exited) return true;
    if (process.platform === 'win32') {
      if (!Number.isInteger(this.pid)) return true;
      return stopWindowsProcessTree(this.child, this.startedAt, this.spawnedAt, () => {},
        message => this.emit('warning', message));
    }
    try { this.child.stdin?.end(); } catch {}
    if (!Number.isInteger(this.pid) || this.pid < 2) return true;
    await stopProcessGroup(this.pid, graceMs);
    return true;
  }

  killSync() {
    try { this.child.stdin?.end(); } catch {}
    if (this.exited) return;
    try { this.child.kill('SIGTERM'); } catch {}
    if (process.platform === 'win32' || !Number.isInteger(this.pid) || this.pid < 2) return;
    try { process.kill(-this.pid, 'SIGTERM'); } catch {}
  }
}

module.exports = ResidentProcess;