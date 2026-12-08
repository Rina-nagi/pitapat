const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

class WindowsProcessIdentity {
  constructor(directory, id) {
    this.file = WindowsProcessIdentity.filePath(directory, id);
    this.marker = crypto.randomUUID();
    this.closed = false;
    this._identity = null;
    this.ready = new Promise(resolve => { this._resolve = resolve; });
    this._watcher = fs.watch(directory, () => this.read());
  }

  static ledgerDirectory(file) {
    return path.join(path.dirname(file), 'groups');
  }

  static filePath(directory, id) {
    return path.join(directory, `${Buffer.from(id).toString('base64url')}.windows-group`);
  }

  static read(directory, id) {
    return WindowsProcessIdentity._readFile(WindowsProcessIdentity.filePath(directory, id));
  }

  static _readFile(file) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const lines = raw.split('\n');
    if (lines.length < 4 || !raw.endsWith('\n')) return null;
    const pid = Number(lines[0]);
    const winpid = Number(lines[1]);
    const stat = lines[2].match(/^(\d+) \(.*\) \S \d+ (\d+) /);
    if (!Number.isSafeInteger(pid) || pid < 2 || !Number.isSafeInteger(winpid) || winpid < 2
        || !stat || Number(stat[1]) !== pid || Number(stat[2]) !== pid) {
      throw new Error('Windows command returned an invalid process-group identity');
    }
    return { groupId: pid, winpid };
  }

  attach(child) {
    this.child = child;
    this.startedAt = new Date().toISOString();
  }

  get environment() {
    return { MOUSECREW_GROUP_FILE: this.file.replaceAll('\\', '/'), MOUSECREW_COMMAND_TOKEN: this.marker };
  }

  get stopRequest() {
    return { pid: this.child.pid, startedAt: this.startedAt, child: this.child, pending: this };
  }

  get record() {
    return { windowsGroupId: this.read()?.groupId ?? null, windowsMarker: this.marker };
  }

  read() {
    if (this._identity) return this._identity;
    this._identity = WindowsProcessIdentity._readFile(this.file);
    if (this._identity) {
      this._watcher.close();
      this._resolve(this._identity);
    }
    return this._identity;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.read();
    this._watcher.close();
    this._resolve(this._identity);
  }

  dispose() {
    this.close();
    try { fs.unlinkSync(this.file); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

module.exports = WindowsProcessIdentity;
