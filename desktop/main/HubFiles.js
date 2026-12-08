const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const syncFile = require('../../kit/core/private-file/syncFile');

class HubFiles {
  constructor({ userData, ssh, privateFiles }) {
    this.userData = userData;
    this.privateFiles = privateFiles;
    this.ssh = ssh;
  }

  paths(deviceId) {
    const directory = deviceId === 'local' ? this.userData
      : path.posix.dirname(this.ssh(deviceId).hubRuntime().logFile || '');
    if (!(deviceId === 'local' ? path.isAbsolute(directory) : path.posix.isAbsolute(directory))) {
      throw Object.assign(new Error('那台设备没有提供家配置目录'), { code: 'backend_too_old' });
    }
    const join = deviceId === 'local' ? path.join : path.posix.join;
    return { config: join(directory, 'home-bridge.json'), key: join(directory, 'hub-device-key.json') };
  }

  async read(deviceId) {
    const files = this.paths(deviceId);
    const result = {};
    for (const [name, file] of Object.entries(files)) {
      if (deviceId !== 'local') result[name] = await this.ssh(deviceId).readFile(file);
      else {
        try { result[name] = fs.readFileSync(file, 'utf8'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; result[name] = null; }
      }
    }
    return result;
  }

  fingerprint(content) {
    return content === null ? null : crypto.createHash('sha256').update(content).digest('hex');
  }

  owned(files, record) {
    return this.fingerprint(files.config) === (record?.configFingerprint ?? null)
      && this.fingerprint(files.key) === (record?.keyFingerprint ?? null);
  }

  fingerprints(files) {
    return { configFingerprint: this.fingerprint(files.config), keyFingerprint: this.fingerprint(files.key) };
  }

  async write(deviceId, contents) {
    const files = this.paths(deviceId);
    if (deviceId === 'local' && process.platform === 'win32' && (contents.key !== null || contents.config !== null)) {
      (this.privateFiles || getWindowsPrivateFiles()).ensureDirectory(this.userData);
    }
    for (const name of ['key', 'config']) {
      const file = files[name], content = contents[name];
      if (deviceId !== 'local') await this.ssh(deviceId).writeFile(file, content);
      else if (content === null) fs.rmSync(file, { force: true });
      else {
        const temporary = `${file}.${crypto.randomUUID()}.tmp`;
        try {
          fs.writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
          syncFile(temporary);
          fs.renameSync(temporary, file);
          if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).assert(file);
        } catch (error) {
          try { fs.unlinkSync(temporary); } catch {}
          throw error;
        }
      }
    }
  }
}

module.exports = HubFiles;
