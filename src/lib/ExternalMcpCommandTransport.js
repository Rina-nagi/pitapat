'use strict';

const ShellGroup = require('../../kit/core/background/ShellGroup');
const { ReadBuffer, serializeMessage } = require('@modelcontextprotocol/sdk/shared/stdio.js');
const shellQuote = require('./shell-quote');

const STDERR_LIMIT = 16 * 1024;

class ExternalMcpCommandTransport {
  constructor({ command, args = [], cwd, env, directory }) {
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.directory = directory;
    this.stderr = '';
    this.exitCode = null;
    this.signal = null;
    this.spawnError = null;
    this.group = null;
    this.child = null;
    this._buffer = new ReadBuffer();
    this._closePromise = null;
    this._closed = false;
    this._closeNotified = false;
  }

  async start() {
    if (this.group) throw new Error('external MCP transport already started');
    const text = [this.command, ...this.args].map(shellQuote).join(' ');
    this.group = ShellGroup.start(text, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      directory: this.directory,
    });
    const child = this.group.child;
    this.child = child;
    child.stdout.on('data', chunk => {
      try {
        this._buffer.append(chunk);
        for (;;) {
          const message = this._buffer.readMessage();
          if (message === null) break;
          this.onmessage?.(message);
        }
      } catch (error) {
        this.onerror?.(error);
      }
    });
    child.stdout.on('error', error => this.onerror?.(error));
    child.stderr.on('data', chunk => {
      this.stderr = (this.stderr + chunk.toString()).slice(-STDERR_LIMIT);
    });
    child.stderr.on('error', () => { /* 诊断输出不是协议通道 */ });
    child.stdin.on('error', error => {
      if (!['EPIPE', 'EOF'].includes(error.code)) this.onerror?.(error);
    });
    child.once('error', error => {
      this.spawnError = error;
      this.onerror?.(error);
    });
    child.once('close', (code, signal) => {
      this.exitCode = code;
      this.signal = signal;
      this._notifyClose();
    });
    await new Promise((resolve, reject) => {
      let settled = false;
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      child.once('error', error => {
        if (settled) return;
        settled = true;
        reject(error);
      });
    });
  }

  send(message) {
    if (!this.child?.stdin || this._closed || this._closeNotified) {
      return Promise.reject(new Error('external MCP process is not running'));
    }
    return new Promise((resolve, reject) => {
      this.child.stdin.write(serializeMessage(message), error => {
        // 管道拒写可能早于 shell 的退出诊断，等 close 才能保留真正的启动失败原因。
        if (['EPIPE', 'EOF', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END'].includes(error?.code)
            && !this._closeNotified) {
          this.child.once('close', () => reject(error));
          return;
        }
        if (error) reject(error);
        else resolve();
      });
    });
  }

  close() {
    if (this._closePromise) return this._closePromise;
    this._closed = true;
    try { this.child?.stdin?.end(); } catch { /* 已经关了 */ }
    this._closePromise = this.group
      ? this.group.stop(0).catch(() => { /* 收尾失败也不能留第二份 */ })
      : Promise.resolve();
    return this._closePromise;
  }

  _notifyClose() {
    if (this._closeNotified) return;
    this._closeNotified = true;
    this.onclose?.();
  }
}

module.exports = ExternalMcpCommandTransport;