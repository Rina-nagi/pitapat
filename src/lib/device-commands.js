const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { atomicWrite } = require('./atomic-file');

const REPLIES = new Set(['done', 'failed', 'unsupported', 'interrupted']);
const OPEN = new Set(['waiting', 'pulled']);
const CLOSED = new Set([...REPLIES, 'expired', 'lost']);
const RETAIN_MS = 7 * 24 * 60 * 60 * 1000;

function fail(code, statusCode) {
  throw Object.assign(new Error(code), { code, statusCode });
}

function fields(value, required, optional) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

class DeviceCommands {
  static REASON_LIMIT = 500;

  constructor({ directory, bindings, say }) {
    this.file = path.join(directory, 'device-commands.json');
    this.bindings = bindings;
    this.records = [];
    this.unavailable = false;
    try {
      const records = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(records) || !records.every(row => this._validRow(row))
          || new Set(records.map(row => row.id)).size !== records.length) throw new Error();
      this.records = records;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.unavailable = true;
        say('warn', 'device_commands_store_unavailable');
      }
    }
  }

  static json(value, errorCode) {
    let text;
    try { text = JSON.stringify(value); }
    catch { fail(errorCode, 400); }
    if (text === undefined || Buffer.byteLength(text) > 64 * 1024) fail(errorCode, 400);
    return JSON.parse(text);
  }

  static validName(value) {
    return typeof value === 'string' && /^[a-z0-9-]{1,64}$/.test(value);
  }

  static action(value) {
    if (!DeviceCommands.validName(value?.name)
        || !Number.isFinite(value.timeoutMs) || value.timeoutMs < 1000 || value.timeoutMs > 600000
        || !Object.hasOwn(value, 'params')) fail('invalid_command', 400);
    return { name: value.name, params: DeviceCommands.json(value.params, 'invalid_command'), timeoutMs: value.timeoutMs };
  }

  static validId(value) {
    return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
  }

  static pulled(value) {
    if (!fields(value, ['id', 'name', 'params', 'timeoutMs'], [])
        || !DeviceCommands.validId(value.id)) fail('invalid_command', 400);
    return { id: value.id, ...DeviceCommands.action(value) };
  }

  static reply(value) {
    if (!fields(value, ['status'], ['result', 'reason']) || !REPLIES.has(value.status)
        || (Object.hasOwn(value, 'reason') && (typeof value.reason !== 'string'
          || Array.from(value.reason).length > DeviceCommands.REASON_LIMIT))) fail('invalid_result', 400);
    return { status: value.status,
      ...(Object.hasOwn(value, 'result') ? { result: DeviceCommands.json(value.result, 'invalid_result') } : {}),
      ...(Object.hasOwn(value, 'reason') ? { reason: value.reason } : {}) };
  }

  issue(value) {
    if (!fields(value, ['device', 'name', 'params', 'ttlMs', 'timeoutMs'], [])
        || !Number.isFinite(value.ttlMs) || value.ttlMs < 1000 || value.ttlMs > 86400000) fail('invalid_command', 400);
    const action = DeviceCommands.action(value);
    if (!this.bindings().some(row => row.binding && row.binding.device === value.device)) fail('not_member', 400);
    this._refresh();
    if (this.records.filter(row => row.device === value.device && OPEN.has(row.status)).length >= 100) fail('queue_full', 409);
    const now = Date.now();
    const record = { id: randomUUID(), device: value.device, ...action, createdAt: now,
      expiresAt: now + value.ttlMs, pulledAt: null, status: 'waiting', settledAt: null };
    this._write([...this.records, record]);
    return record.id;
  }

  read(id) {
    this._refresh();
    const record = this.records.find(row => row.id === id);
    return record ? structuredClone(record) : null;
  }

  next(device) {
    this._refresh();
    const record = this.records.find(row => row.device === device && OPEN.has(row.status));
    if (!record) return null;
    if (record.status === 'waiting') {
      this._write(this.records.map(row => row === record ? { ...row, status: 'pulled', pulledAt: Date.now() } : row));
    }
    return DeviceCommands.pulled({ id: record.id, name: record.name, params: record.params, timeoutMs: record.timeoutMs });
  }

  settle(device, id, value) {
    const reply = DeviceCommands.reply(value);
    this._refresh();
    const record = this.records.find(row => row.id === id && row.device === device);
    if (!record) fail('not_found', 404);
    if (record.status === 'expired' || record.status === 'lost') fail(record.status, 409);
    if (record.status === 'waiting') fail('not_pulled', 409);
    if (REPLIES.has(record.status)) {
      if (isDeepStrictEqual(DeviceCommands.reply({ status: record.status,
        ...(Object.hasOwn(record, 'result') ? { result: record.result } : {}),
        ...(Object.hasOwn(record, 'reason') ? { reason: record.reason } : {}) }), reply)) return;
      fail('already_settled', 409);
    }
    this._write(this.records.map(row => row === record ? { ...row, ...reply, settledAt: Date.now() } : row));
  }

  _refresh() {
    if (this.unavailable) fail('command_store_unavailable', 503);
    const now = Date.now();
    const records = this.records.map(row => {
      if (row.status === 'waiting' && now >= row.expiresAt) return { ...row, status: 'expired', settledAt: row.expiresAt };
      if (row.status === 'pulled' && now >= row.pulledAt + row.timeoutMs + 60000) {
        return { ...row, status: 'lost', settledAt: row.pulledAt + row.timeoutMs + 60000 };
      }
      return row;
    }).filter(row => row.settledAt === null || now - row.settledAt < RETAIN_MS);
    if (records.length !== this.records.length || records.some((row, index) => row !== this.records[index])) this._write(records);
  }

  _write(records) {
    atomicWrite(fs, this.file, JSON.stringify(records));
    this.records = records;
  }

  _validRow(row) {
    try {
      DeviceCommands.action(row);
      if (!DeviceCommands.validId(row.id) || typeof row.device !== 'string' || !row.device
          || !Number.isFinite(row.createdAt) || !Number.isFinite(row.expiresAt)
          || (!OPEN.has(row.status) && !CLOSED.has(row.status))) return false;
      if (row.status === 'waiting') return row.pulledAt === null && row.settledAt === null;
      if (row.status === 'pulled') return Number.isFinite(row.pulledAt) && row.settledAt === null;
      return (row.pulledAt === null || Number.isFinite(row.pulledAt)) && Number.isFinite(row.settledAt)
        && (!REPLIES.has(row.status) || !!DeviceCommands.reply({ status: row.status,
          ...(Object.hasOwn(row, 'result') ? { result: row.result } : {}),
          ...(Object.hasOwn(row, 'reason') ? { reason: row.reason } : {}) }));
    } catch { return false; }
  }
}

module.exports = DeviceCommands;
