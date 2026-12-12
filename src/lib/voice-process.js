'use strict';

const { EventEmitter } = require('node:events');
const path = require('node:path');
const readline = require('node:readline');
const ResidentProcess = require('../../kit/core/background/ResidentProcess');

const SYSTEM_ENV = ['PATH', 'SystemRoot', 'windir', 'PATHEXT', 'COMSPEC', 'TEMP', 'TMP', 'LANG'];

function childEnvironment(source = process.env) {
  const env = {};
  for (const name of SYSTEM_ENV) if (source[name]) env[name] = source[name];
  if (source.MOUSECREW_LOGIN_PI_EXECUTABLE) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

function childExecutable(source = process.env) {
  return source.MOUSECREW_LOGIN_PI_EXECUTABLE || process.execPath;
}

class VoiceProcess extends EventEmitter {
  constructor({
    executable = childExecutable(), env = childEnvironment(), script = path.join(__dirname, 'voice-worker.js'),
    hostProcess = process,
  } = {}) {
    super();
    this.executable = executable;
    this.env = env;
    this.script = script;
    this.hostProcess = hostProcess;
    this.child = null;
    this.readyPromise = null;
    this.pendingOpens = new Map();
    this.stopping = null;
    this.readyTimer = null;
    this.onHostExit = () => this.killSync();
    this.exitHook = false;
  }

  async ensure() {
    if (this.stopping) await this.stopping;
    if (this.readyPromise) return this.readyPromise;
    const pending = new Promise((resolve, reject) => {
      let child;
      try {
        child = ResidentProcess.start({
          executable: this.executable, args: [this.script], env: this.env,
        });
      } catch (error) {
        reject(error);
        return;
      }
      this.child = child;
      if (!this.exitHook) { this.hostProcess.once('exit', this.onHostExit); this.exitHook = true; }
      const lines = readline.createInterface({ input: child.stdout });
      lines.on('line', line => { if (this.child === child) this.message(line); });
      child.stderr?.resume();
      child.on('error', error => { if (this.child === child) this.failed(error); });
      child.on('stdin-error', () => {});
      child.on('exit', () => { if (this.child === child) this.failed(new Error('voice worker exited')); });
      this.resolveReady = resolve;
      this.rejectReady = reject;
      this.readyTimer = setTimeout(() => this.failed(Object.assign(new Error('语音子进程启动超时。'), { code: 'worker_start_timeout' })), 20000);
    });
    this.readyPromise = pending;
    try { await pending; } catch (error) {
      if (this.readyPromise === pending) this.readyPromise = null;
      throw error;
    }
  }

  async open(id, config) {
    await this.ensure();
    return new Promise((resolve, reject) => {
      this.pendingOpens.set(id, { resolve, reject });
      this.send({ type: 'open', id, ...config }).catch(error => {
        this.pendingOpens.delete(id);
        reject(error);
      });
    });
  }

  async write(id, pcm) {
    if (!this.child || !this.readyPromise) return;
    await this.child.write(`${JSON.stringify({ type: 'audio', id, pcm: pcm.toString('base64') })}\n`);
  }

  async flush(id) {
    if (!this.child || !this.readyPromise) return;
    await this.send({ type: 'flush', id });
  }

  async close(id) {
    const pending = this.pendingOpens.get(id);
    if (pending) { this.pendingOpens.delete(id); pending.resolve(); }
    if (!this.child) return;
    try { await this.send({ type: 'close', id }); } catch {}
  }

  async send(message) {
    if (!this.child) throw new Error('voice worker is not running');
    await this.child.write(`${JSON.stringify(message)}\n`);
  }

  message(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.type === 'ready') {
      clearTimeout(this.readyTimer);
      this.resolveReady?.();
      return;
    }
    if (message.type === 'opened') {
      const pending = this.pendingOpens.get(message.id);
      if (pending) { this.pendingOpens.delete(message.id); pending.resolve(); }
      this.emit('opened', message);
      return;
    }
    if (message.type === 'error') {
      const pending = this.pendingOpens.get(message.id);
      if (pending) {
        this.pendingOpens.delete(message.id);
        pending.reject(Object.assign(new Error(message.message || 'voice worker error'), { code: message.code }));
      }
      this.emit('session-error', message);
      return;
    }
    if (message.type === 'segment') {
      this.emit('segment', { ...message, pcm: Buffer.from(message.pcm || '', 'base64') });
      return;
    }
    this.emit(message.type, message);
  }

  failed(error) {
    this.hostProcess.removeListener('exit', this.onHostExit);
    this.exitHook = false;
    const child = this.child;
    clearTimeout(this.readyTimer);
    this.child = null;
    if (child) this.stopping = child.stop().finally(() => { this.stopping = null; });
    this.readyPromise = null;
    this.rejectReady?.(error);
    for (const pending of this.pendingOpens.values()) pending.reject(error);
    this.pendingOpens.clear();
    this.emit('worker-error', error);
  }

  async stop() {
    this.hostProcess.removeListener('exit', this.onHostExit);
    this.exitHook = false;
    const child = this.child;
    if (!child) { if (this.stopping) await this.stopping; return; }
    clearTimeout(this.readyTimer);
    this.child = null;
    this.readyPromise = null;
    this.rejectReady?.(new Error('voice worker stopped'));
    for (const pending of this.pendingOpens.values()) pending.reject(new Error('voice worker stopped'));
    this.pendingOpens.clear();
    this.stopping = child.stop().finally(() => { this.stopping = null; });
    await this.stopping;
  }

  killSync() {
    this.child?.killSync();
  }
}

module.exports = VoiceProcess;
module.exports.childEnvironment = childEnvironment;
module.exports.childExecutable = childExecutable;