'use strict';

const { spawn } = require('node:child_process');
const readline = require('node:readline');
const stopProcessGroup = require('./core/background/process-group');
const stopWindowsProcessTree = require('./core/background/stopWindowsProcessTree');

class AcpProbe {
  static async run(options, query) {
    const probe = new AcpProbe(options);
    try { return await query(probe); }
    finally { await probe.close(); }
  }

  constructor({ command, args, cwd, env, timeoutMs, signal }) {
    this.pending = new Map();
    this.notifications = new Map();
    this.sequence = 0;
    this.startedAt = Date.now();
    this.proc = spawn(command, args, { cwd, env, detached: process.platform !== 'win32', windowsHide: true, stdio: 'pipe' });
    this.processClosed = new Promise(resolve => this.proc.once('close', resolve));
    this.spawnedAt = Date.now();
    this.signal = signal;
    this.abort = () => this.fail(Object.assign(new Error('ACP model query cancelled.'), { code: 'ABORT_ERR' }));
    this.timer = setTimeout(() => this.fail(Object.assign(new Error('ACP model query timed out.'), { code: 'ETIMEDOUT' })), timeoutMs);
    this.lines = readline.createInterface({ input: this.proc.stdout });
    this.lines.on('line', line => this.receive(line));
    this.proc.stderr.resume();
    this.proc.stdin.on('error', () => this.fail(new Error('ACP model query input closed.')));
    this.proc.once('error', () => this.fail(new Error('ACP model query failed to start.')));
    this.proc.once('exit', () => this.fail(new Error('ACP model query exited.')));
    if (signal?.aborted) this.abort();
    else signal?.addEventListener('abort', this.abort, { once: true });
  }

  fail(error) {
    this.error ||= error;
    for (const { reject } of this.pending.values()) reject(this.error);
    for (const { reject } of this.notifications.values()) reject(this.error);
    this.pending.clear(); this.notifications.clear();
  }

  receive(line) {
    let event;
    try { event = JSON.parse(line); } catch { return this.fail(new Error('ACP model query returned invalid JSON.')); }
    const response = this.pending.get(event.id);
    if (response) {
      this.pending.delete(event.id);
      if (event.error) response.reject(new Error('ACP model query request failed.'));
      else response.resolve(event.result);
      return;
    }
    const notification = this.notifications.get(event.method);
    if (notification?.accept(event.params)) { this.notifications.delete(event.method); notification.resolve(event.params); }
  }

  request(method, params) {
    if (this.error) return Promise.reject(this.error);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, error => { if (error) this.fail(new Error('ACP model query input closed.')); });
    });
  }

  next(method, accept) {
    if (this.error) return Promise.reject(this.error);
    const waiting = new Promise((resolve, reject) => this.notifications.set(method, { resolve, reject, accept }));
    waiting.catch(() => {});
    return waiting;
  }

  async close() {
    clearTimeout(this.timer);
    this.signal?.removeEventListener('abort', this.abort);
    this.fail(new Error('ACP model query closed.'));
    try {
      if (Number.isSafeInteger(this.proc.pid)) {
        if (process.platform !== 'win32') await stopProcessGroup(this.proc.pid, 100);
        else {
          const warnings = [];
          const clean = await stopWindowsProcessTree(this.proc, this.startedAt, this.spawnedAt, () => {}, message => warnings.push(message));
          if (!clean) throw new Error('ACP model query process tree could not be stopped.');
        }
      }
    } finally {
      this.lines.close();
      for (const stream of [this.proc.stdin, this.proc.stdout, this.proc.stderr]) stream.destroy();
    }
    await this.waitForClose();
  }

  async waitForClose() {
    let timer;
    try {
      await Promise.race([
        this.processClosed,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('ACP model query process did not close.'), { code: 'ETIMEDOUT' })), 1000);
        }),
      ]);
    } finally { clearTimeout(timer); }
  }
}

module.exports = AcpProbe;
