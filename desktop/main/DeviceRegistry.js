const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function deviceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validTarget(value) {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('-')
    && !/[\s\u0000-\u001f\u007f]/u.test(value);
}

function validRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.id === 'string' && value.id.length > 0 && value.id !== 'local'
    && typeof value.name === 'string' && value.name.length > 0
    && typeof value.enabled === 'boolean'
    && (value.kind === 'link' && value.role === 'member'
      ? typeof value.deviceKeyId === 'string' && value.deviceKeyId.length > 0
        && validAddress(value.address)
        && (value.revoked === undefined || value.revoked === true && value.enabled === false)
        && (value.customName === undefined || value.customName === true)
        && Object.keys(value).every(key => ['id', 'name', 'kind', 'role', 'address', 'deviceKeyId', 'enabled', 'revoked', 'customName'].includes(key))
      : validTarget(value.sshTarget) && Object.keys(value).every(key => ['id', 'name', 'sshTarget', 'enabled'].includes(key)));
}

function validAddress(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      && !url.search && !url.hash && url.pathname === '/' && url.origin === value;
  } catch { return false; }
}

function parseRecords(text) {
  const records = JSON.parse(text);
  if (!Array.isArray(records) || !records.every(validRecord)) throw new Error('invalid registry');
  const ids = new Set(records.map(record => record.id));
  const ssh = records.filter(record => record.kind !== 'link');
  const members = records.filter(record => record.kind === 'link');
  const targets = new Set(ssh.map(record => record.sshTarget));
  const deviceKeys = new Set(members.map(record => record.deviceKeyId));
  if (ids.size !== records.length || targets.size !== ssh.length || deviceKeys.size !== members.length) throw new Error('duplicate registry');
  return records.map(record => ({ ...record }));
}

function writeDisplayNames(file, names) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(names, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

class DeviceRegistry {
  constructor({ file, randomUUID = crypto.randomUUID, now = Date.now }) {
    if (typeof file !== 'string' || !file) throw new TypeError('file is required');
    this.file = file;
    this.randomUUID = randomUUID;
    this.now = now;
    this.records = this._load();
  }

  _load() {
    if (!fs.existsSync(this.file)) return [];
    try {
      return parseRecords(fs.readFileSync(this.file, 'utf8'));
    } catch {
      let backup = `${this.file}.corrupt-${this.now()}`;
      let suffix = 0;
      while (fs.existsSync(backup)) {
        suffix += 1;
        backup = `${this.file}.corrupt-${this.now()}-${suffix}`;
      }
      fs.renameSync(this.file, backup);
      return [];
    }
  }

  reload() {
    let records;
    try { records = parseRecords(fs.readFileSync(this.file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') records = []; else throw error; }
    this.records = records;
    return this.list();
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(this.records, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  _remote(id) {
    if (id === 'local') throw deviceError('local_device', '这台电脑不能做这个操作');
    const record = this.records.find(item => item.id === id);
    if (!record) throw deviceError('unknown_device', '找不到这台设备');
    return record;
  }

  list() {
    return this.records.map(record => ({ ...record }));
  }

  add({ sshTarget, name } = {}) {
    if (!validTarget(sshTarget)) throw deviceError('invalid_target', 'SSH 地址格式不正确');
    if (this.records.some(record => record.sshTarget === sshTarget)) {
      throw deviceError('duplicate_target', '这个 SSH 地址已经登记过了');
    }
    const cleanName = typeof name === 'string' && name.trim() ? name.trim() : sshTarget;
    const record = {
      id: this.randomUUID(), name: cleanName, sshTarget, enabled: true,
    };
    this.records.push(record);
    this._save();
    return { ...record };
  }

  upsertMember({ deviceKeyId, name, address }) {
    const previous = this.records.find(record => record.kind === 'link' && record.deviceKeyId === deviceKeyId);
    if (previous?.revoked) throw deviceError('link_revoked', '这台已取消关联，请在那台电脑使用新的关联码重新关联');
    const record = { id: previous?.id || this.randomUUID(), name: previous?.customName ? previous.name : name, kind: 'link', role: 'member',
      address, deviceKeyId, enabled: previous?.enabled ?? true,
      ...(previous?.customName ? { customName: true } : {}) };
    if (!validRecord(record)) throw deviceError('invalid_target', '设备地址格式不正确');
    const next = previous ? this.records.map(item => item === previous ? record : item) : [...this.records, record];
    const original = this.records;
    this.records = next;
    try { this._save(); } catch (error) { this.records = original; throw error; }
    return { ...record };
  }

  rename(id, name) {
    const record = this._remote(id);
    const cleanName = typeof name === 'string' && name.trim() ? name.trim() : record.kind === 'link' ? record.name : record.sshTarget;
    const next = { ...record, name: cleanName, ...(record.kind === 'link' ? { customName: true } : {}) };
    this._replace(record, next);
    return { ...next };
  }

  _replace(record, next) {
    const original = this.records;
    this.records = original.map(item => item === record ? next : item);
    try { this._save(); } catch (error) { this.records = original; throw error; }
  }

  revokeMember(id) {
    const record = this._remote(id);
    if (record.kind !== 'link') throw deviceError('not_link_device', '这台不是通过关联码连接的设备');
    const next = { ...record, enabled: false, revoked: true };
    this._replace(record, next);
    return { ...next };
  }

  _linkNames() {
    try {
      const names = JSON.parse(fs.readFileSync(path.join(path.dirname(this.file), 'device-link-names.json'), 'utf8'));
      if (!names || typeof names !== 'object' || Array.isArray(names)
          || !Object.entries(names).every(([address, name]) => validAddress(address) && typeof name === 'string' && name.trim())) throw new Error('invalid names');
      return names;
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw deviceError('name_read_failed', '读不到这台保存的设备显示名，未改动原文件');
    }
  }

  linkName(address) {
    return this._linkNames()[address];
  }

  renameMain(address, name) {
    if (typeof name !== 'string' || !name.trim()) throw deviceError('invalid_name', '请填设备的显示名');
    const names = { ...this._linkNames(), [address]: name.trim() };
    writeDisplayNames(path.join(path.dirname(this.file), 'device-link-names.json'), names);
    return names[address];
  }

  _readLocalName(file) {
    try {
      const kind = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!kind) return null;
      if (!kind.isFile()) throw new Error('not a regular file');
      const name = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof name !== 'string' || !name.trim()) throw new Error('invalid local name');
      return name.trim();
    } catch {
      throw deviceError('name_read_failed', '读不到这台保存的设备显示名，未改动原文件');
    }
  }

  localName() {
    try { return this._readLocalName(path.join(path.dirname(this.file), 'local-device-name.json')); }
    catch { return null; }
  }

  renameLocal(name) {
    if (typeof name !== 'string' || !name.trim()) throw deviceError('invalid_name', '请填设备的显示名');
    const file = path.join(path.dirname(this.file), 'local-device-name.json');
    this._readLocalName(file);
    try { writeDisplayNames(file, name.trim()); }
    catch { throw deviceError('name_write_failed', '没能保存设备显示名，原名没有改动'); }
    return name.trim();
  }

  remove(id) {
    const record = this._remote(id);
    this.records.splice(this.records.indexOf(record), 1);
    this._save();
  }

  setEnabled(id, enabled) {
    const record = this._remote(id);
    record.enabled = Boolean(enabled);
    this._save();
    return { ...record };
  }
}

module.exports = DeviceRegistry;
