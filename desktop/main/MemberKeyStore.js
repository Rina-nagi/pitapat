const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const syncFile = require('../../kit/core/private-file/syncFile');

class MemberKeyStore {
  constructor({ userData, privateFiles }) {
    this.userData = userData;
    this.file = path.join(userData, 'member-view-keys.json');
    this.privateFiles = privateFiles;
  }

  read() {
    let stat;
    try { stat = fs.lstatSync(this.file); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    if (!stat.isFile()) throw new Error('key file is not a regular file');
    if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).assert(this.file);
    else if (stat.mode & 0o077) throw new Error('key file is not private');
    const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.values(value).some(item => !item || typeof item !== 'object' || Array.isArray(item)
          || Object.keys(item).sort().join(',') !== 'address,viewKey'
          || typeof item.address !== 'string' || typeof item.viewKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(item.viewKey))) {
      throw new Error('invalid key file');
    }
    return value;
  }

  write(keys) {
    fs.mkdirSync(this.userData, { recursive: true, mode: 0o700 });
    if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).ensureDirectory(this.userData);
    const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(keys), { flag: 'wx', mode: 0o600 });
      syncFile(temporary);
      fs.renameSync(temporary, this.file);
      if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).assert(this.file);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      throw error;
    }
  }
}

module.exports = MemberKeyStore;
