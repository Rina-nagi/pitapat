const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { createSay } = require('./logbook');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const syncFile = require('../../kit/core/private-file/syncFile');
const syncDirectory = require('../../kit/core/private-file/syncDirectory');

function deviceKeysFile(tokenFile) {
  return path.join(path.dirname(path.resolve(tokenFile)), 'device-keys.json');
}

const HOME_ID = /^[a-z][a-z0-9_-]{0,63}$/;

function validBindingEntry(entry) {
  return !!entry && typeof entry === 'object' && !Array.isArray(entry)
    && typeof entry.id === 'string' && HOME_ID.test(entry.id)
    && typeof entry.mouse === 'string' && HOME_ID.test(entry.mouse)
    && typeof entry.name === 'string' && /^[^@\0\r\n]{1,64}$/.test(entry.name) && entry.name.trim() === entry.name;
}

function validBinding(binding) {
  return !!binding && typeof binding === 'object' && !Array.isArray(binding)
    && Object.keys(binding).length === 2
    && typeof binding.device === 'string' && !!binding.device.trim()
    && binding.device.length <= 128 && !/[\0\r\n]/.test(binding.device)
    && Array.isArray(binding.entries) && binding.entries.length <= 500
    && binding.entries.every(entry => validBindingEntry(entry) && Object.keys(entry).length === 3)
    && new Set(binding.entries.map(entry => entry.id)).size === binding.entries.length;
}

function publicDevice(record) {
  return { id: record.id, name: record.name, createdAt: record.createdAt, issueId: record.issueId };
}

class DeviceKeyStore {
  constructor({ file, logbook, onRevoked = () => {}, privateFiles }) {
    this.file = file;
    this.privateFiles = privateFiles;
    this.say = createSay({ logbook, kind: 'device-auth' });
    this.onRevoked = onRevoked;
    this.records = new Map();
    this.issuedIds = new Set();
    this.connections = new Map();
    this.invalid = false;
    this.reload();
  }

  reload() {
    try {
      const stat = fs.statSync(this.file);
      if (process.platform === 'win32') {
        if (!stat.isFile()) throw new Error();
        (this.privateFiles || getWindowsPrivateFiles()).assert(this.file);
      } else if (!stat.isFile() || (stat.mode & 0o077)) throw new Error();
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (value?.version !== 1 || !Array.isArray(value.devices) || !Array.isArray(value.issuedIds)
          || value.issuedIds.some(id => typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
          || new Set(value.issuedIds).size !== value.issuedIds.length) throw new Error();
      const issuedIds = new Set(value.issuedIds);
      const records = new Map();
      const hashes = new Set();
      const issues = new Set();
      for (const record of value.devices) {
        if (!record || typeof record.id !== 'string' || !record.id
            || typeof record.name !== 'string' || !record.name
            || typeof record.createdAt !== 'string' || Number.isNaN(Date.parse(record.createdAt))
            || !/^[a-f0-9]{64}$/.test(record.tokenHash)
            || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(record.issueId)
            || !issuedIds.has(record.issueId) || records.has(record.id) || hashes.has(record.tokenHash) || issues.has(record.issueId)) throw new Error();
        if (Object.hasOwn(record, 'binding') && !validBinding(record.binding)) throw new Error();
        records.set(record.id, { ...publicDevice(record), tokenHash: record.tokenHash,
          ...(Object.hasOwn(record, 'binding') ? { binding: record.binding } : {}) });
        hashes.add(record.tokenHash);
        issues.add(record.issueId);
      }
      for (const record of value.devices) {
        if (!Object.hasOwn(record, 'viewTokenHash')) continue;
        if (typeof record.viewTokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(record.viewTokenHash)
            || hashes.has(record.viewTokenHash)) throw new Error();
        hashes.add(record.viewTokenHash);
        records.get(record.id).viewTokenHash = record.viewTokenHash;
      }
      this.records = records;
      this.issuedIds = issuedIds;
      this.invalid = false;
    } catch (error) {
      this.records.clear();
      this.issuedIds.clear();
      let invalid = error.code !== 'ENOENT';
      if (!invalid) {
        try { fs.lstatSync(this.file); invalid = true; }
        catch (checkError) { invalid = checkError.code !== 'ENOENT'; }
      }
      if (invalid && !this.invalid) this.say('error', error.code === 'PRIVATE_FILE_UNKNOWN'
        ? 'device key file permissions could not be determined; device keys disabled'
        : 'device key file rejected; device keys disabled');
      this.invalid = invalid;
    }
    for (const id of this.connections.keys()) {
      if (!this.records.has(id)) this.disconnect(id);
    }
  }

  ensureUsable() {
    if (this.invalid) throw new Error('device key storage is unavailable');
  }

  write(records, issuedIds) {
    this.ensureUsable();
    const directory = path.dirname(this.file);
    if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).ensureDirectory(directory);
    else fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, `.${path.basename(this.file)}.${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, devices: records, issuedIds }) + '\n', { mode: 0o600, flag: 'wx' });
      syncFile(temporary);
      fs.renameSync(temporary, this.file);
      if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).assert(this.file);
      syncDirectory(directory, process.platform);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      throw error;
    }
  }

  issue(name, issueId, viewKey) {
    this.reload();
    this.ensureUsable();
    if (this.issuedIds.has(issueId)) {
      throw Object.assign(new Error('device key already issued'), { code: 'already_issued' });
    }
    const key = crypto.randomBytes(32).toString('base64url');
    const record = { id: `device-${crypto.randomUUID()}`, name, issueId, createdAt: new Date().toISOString(),
      tokenHash: crypto.createHash('sha256').update(key).digest('hex'),
      ...(viewKey ? { viewTokenHash: crypto.createHash('sha256').update(viewKey).digest('hex') } : {}) };
    this.write([...this.records.values(), record], [...this.issuedIds, issueId]);
    this.issuedIds.add(issueId);
    this.records.set(record.id, record);
    this.say('info', `issued device=${record.id} name=${record.name}`);
    return { id: record.id, key, name: record.name, createdAt: record.createdAt };
  }

  list() {
    this.reload();
    this.ensureUsable();
    return [...this.records.values()].map(publicDevice);
  }

  authenticate(key) {
    this.reload();
    if (this.invalid || typeof key !== 'string' || !key) return null;
    const hash = crypto.createHash('sha256').update(key).digest();
    for (const record of this.records.values()) {
      if (crypto.timingSafeEqual(hash, Buffer.from(record.tokenHash, 'hex'))) return publicDevice(record);
    }
    return null;
  }

  authenticateView(key) {
    this.reload();
    if (this.invalid || typeof key !== 'string' || !key) return null;
    const hash = crypto.createHash('sha256').update(key).digest();
    for (const record of this.records.values()) {
      if (record.viewTokenHash && crypto.timingSafeEqual(hash, Buffer.from(record.viewTokenHash, 'hex'))) {
        return publicDevice(record);
      }
    }
    return null;
  }

  bindings() {
    this.reload();
    this.ensureUsable();
    return [...this.records.values()].map(record => ({ id: record.id,
      ...(record.binding ? { binding: structuredClone(record.binding) } : {}) }));
  }

  bindRoster(id, binding) {
    this.reload();
    this.ensureUsable();
    if (!this.records.has(id)) throw new Error('device key no longer exists');
    if (!validBinding(binding)) throw new TypeError('invalid device roster binding');
    if (isDeepStrictEqual(this.records.get(id).binding, binding)) return;
    const record = { ...this.records.get(id), binding: structuredClone(binding) };
    this.write([...this.records.values()].map(item => item.id === id ? record : item), [...this.issuedIds]);
    this.records.set(id, record);
  }

  revoke(id) {
    this.reload();
    this.ensureUsable();
    const record = this.records.get(id);
    if (!record) return false;
    this.write([...this.records.values()].filter(item => item.id !== id), [...this.issuedIds]);
    this.records.delete(id);
    this.disconnect(id);
    this.say('info', `revoked device=${id} name=${record.name}`);
    // 钥匙已经收回了：清登记那一步出错也不让收回失败，记一行就够
    try { this.onRevoked(id); }
    catch (error) { this.say('warn', `revoked device=${id} 清经桥登记失败 ${error?.message || error}`); }
    return true;
  }

  trackConnection(id, response) {
    const connections = this.connections.get(id) || new Set();
    connections.add(response);
    this.connections.set(id, connections);
    const remove = () => {
      connections.delete(response);
      if (!connections.size) this.connections.delete(id);
    };
    response.once('close', remove);
    response.once('finish', remove);
  }

  disconnect(id) {
    const connections = this.connections.get(id);
    this.connections.delete(id);
    for (const response of connections || []) response.destroy();
  }
}

module.exports = DeviceKeyStore;
module.exports.deviceKeysFile = deviceKeysFile;
module.exports.validBindingEntry = validBindingEntry;
