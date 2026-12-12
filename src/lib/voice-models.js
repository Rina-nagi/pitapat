'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { pipeline } = require('node:stream/promises');
const outboundRequest = require('./outbound-request');
const { FILES } = require('./voice-model-files');

const IDLE_TIMEOUT_MS = 60000;
const DISK_CODES = new Set(['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'ENOENT', 'ENOTDIR', 'EIO', 'EDQUOT']);
const remoteFailure = () => Object.assign(new Error('几个模型源都没连上，或下回来的文件对不上。'), { code: 'model_remote_unavailable' });
const diskFailure = () => Object.assign(new Error('模型没写进本机磁盘，看看剩余空间和目录权限。'), { code: 'model_disk_error' });

class VoiceModels extends EventEmitter {
  constructor({ directory, request = outboundRequest, files = FILES } = {}) {
    super();
    if (!directory) throw new TypeError('directory is required');
    this.directory = directory;
    this.request = request;
    this.files = files;
    this.totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    this.pending = null;
    this.error = null;
    this.source = null;
    this.speed = [];
  }

  partialFor(name) { return path.join(this.directory, `.${name}.partial`); }
  finalFor(name) { return path.join(this.directory, name); }

  size(file) {
    try { return fs.statSync(file).size; }
    catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw diskFailure();
    }
  }

  ready(vadOnly = false) {
    try { return this.files.filter(file => !vadOnly || file.name === 'silero_vad.onnx').every(file => this.size(this.finalFor(file.name)) === file.bytes); }
    catch { return false; }
  }

  status() {
    let downloaded = 0;
    try {
      for (const file of this.files) downloaded += this.size(this.finalFor(file.name)) === file.bytes
        ? file.bytes : Math.min(file.bytes, this.size(this.partialFor(file.name)));
    } catch (error) { this.error = error; }
    const ready = this.ready();
    return {
      state: ready ? 'ready' : this.pending ? 'downloading' : this.error ? 'broken' : 'missing',
      downloaded, total: this.totalBytes, source: this.source, bytesPerSecond: this.rate(),
      error: ready ? null : this.error?.message || null, errorCode: ready ? null : this.error?.code || null,
    };
  }

  rate() {
    const now = Date.now();
    this.speed = this.speed.filter(item => item.time >= now - 5000);
    if (this.speed.length < 2) return 0;
    const first = this.speed[0], last = this.speed[this.speed.length - 1];
    return Math.round((last.bytes - first.bytes) * 1000 / Math.max(1, last.time - first.time));
  }

  start() {
    void this.ensure().catch(() => this.emit('progress', this.status()));
    return this.status();
  }

  async ensure({ vadOnly = false } = {}) {
    if (this.ready(vadOnly)) return this.status();
    if (this.pending) {
      await this.pending;
      return this.ensure({ vadOnly });
    }
    this.error = null;
    this.pending = this.download(vadOnly).catch(error => {
      this.error = error.code === 'model_disk_error' ? error : remoteFailure();
      throw this.error;
    }).finally(() => { this.pending = null; });
    this.emit('progress', this.status());
    await this.pending;
    this.emit('progress', this.status());
    return this.status();
  }

  async download(vadOnly) {
    try { fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 }); }
    catch { throw diskFailure(); }
    for (const file of this.files.filter(item => !vadOnly || item.name === 'silero_vad.onnx')) {
      if (this.size(this.finalFor(file.name)) === file.bytes) continue;
      await this.fetchFile(file);
    }
  }

  async fetchFile(file) {
    const partial = this.partialFor(file.name);
    for (const source of file.sources) {
      this.source = source.name;
      this.speed = [];
      try {
        if (this.size(partial) > file.bytes) this.removePartial(partial);
        if (this.size(partial) < file.bytes) await this.fetchFrom(file, source, partial);
        const hash = crypto.createHash('sha256');
        for await (const chunk of fs.createReadStream(partial)) hash.update(chunk);
        if (this.size(partial) !== file.bytes || hash.digest('hex') !== file.sha256) {
          this.removePartial(partial);
          continue;
        }
        fs.renameSync(partial, this.finalFor(file.name));
        return;
      } catch (error) {
        if (error.code === 'model_disk_error' || DISK_CODES.has(error.code)) throw diskFailure();
        if (error.code === 'too_large') this.removePartial(partial);
      }
    }
    throw remoteFailure();
  }

  async fetchFrom(file, source, partial) {
    let offset = this.size(partial);
    const response = await this.request({
      url: source.url, idleTimeoutMs: IDLE_TIMEOUT_MS, maxBytes: file.bytes,
      headers: offset ? { Range: `bytes=${offset}-` } : {},
    });
    try {
      if (response.status === 200 && offset) { this.removePartial(partial); offset = 0; }
      else if (offset && (response.status !== 206
        || !response.headers.get('content-range')?.startsWith(`bytes ${offset}-`))) throw remoteFailure();
      else if (!offset && response.status !== 200 && response.status !== 206) throw remoteFailure();
      this.speed.push({ time: Date.now(), bytes: offset });
      let size = offset;
      const owner = this;
      const body = (async function* () {
        for await (const chunk of response.stream()) {
          size += chunk.length;
          if (size > file.bytes) throw Object.assign(remoteFailure(), { code: 'too_large' });
          yield chunk;
          owner.speed.push({ time: Date.now(), bytes: size });
          owner.emit('progress', owner.status());
        }
      })();
      await pipeline(body, fs.createWriteStream(partial, { flags: offset ? 'a' : 'w', mode: 0o600 }));
      if (size !== file.bytes) throw remoteFailure();
    } finally { await response.close(); }
  }

  removePartial(partial) {
    try { fs.rmSync(partial, { force: true }); }
    catch { throw diskFailure(); }
  }
}

module.exports = VoiceModels;
