const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createSay } = require('./logbook');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const syncFile = require('../../kit/core/private-file/syncFile');
const syncDirectory = require('../../kit/core/private-file/syncDirectory');
const { PhonePushRecords, pushSettings, validatePushSettings } = require('./phone-push-records');

const FILE_VERSION = 1;
const CODE_TTL_MS = 10 * 60 * 1000;

// A phone app address is a bare https origin: no path, query, credentials, or trailing text.
function httpsOrigin(value) {
  if (typeof value !== 'string' || !value || value !== value.trim()) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    if (url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function publicPhone(phone) {
  return {
    id: phone.id, name: phone.name, createdAt: phone.createdAt,
    origin: phone.origin || null, homePhoneId: phone.homePhoneId || null,
  };
}

class PhoneKeyStore {
  constructor({ file, logbook = null, now = () => new Date(), randomBytes = crypto.randomBytes, privateFiles } = {}) {
    if (typeof file !== 'string' || !file) throw new TypeError('phone key file is required');
    this.file = file;
    this.privateFiles = privateFiles;
    this.now = now;
    this.randomBytes = randomBytes;
    this.say = createSay({ logbook, kind: 'phone-auth' });
    this.phones = new Map();
    this.revokedOrigins = new Set();
    this.codes = new Map();
    this.currentPairing = null;
    this.connections = new Map();
    this.invalidReason = null;
    this.pushSettings = new PhonePushRecords({
      read: () => this.readPushRecords(), update: (id, change) => this.updatePushRecord(id, change), randomBytes,
    });
    this.reload();
  }

  nowMs() {
    const value = this.now();
    return value instanceof Date ? value.getTime() : new Date(value).getTime();
  }

  markInvalid(reason) {
    this.phones.clear();
    this.revokedOrigins.clear();
    if (this.invalidReason !== reason) {
      this.say('error', `phone key file rejected: ${reason}; phone keys disabled`);
    }
    this.invalidReason = reason;
  }

  validateRecords(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || (value.version !== undefined && value.version !== FILE_VERSION)
        || !Array.isArray(value.phones)) {
      throw new Error('invalid phone key file shape');
    }
    const records = new Map();
    const hashes = new Set();
    for (const phone of value.phones) {
      if (!phone || typeof phone !== 'object' || Array.isArray(phone)
          || typeof phone.id !== 'string' || !phone.id
          || typeof phone.name !== 'string' || !phone.name
          || typeof phone.createdAt !== 'string' || Number.isNaN(Date.parse(phone.createdAt))
          || typeof phone.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(phone.tokenHash)
          || records.has(phone.id) || hashes.has(phone.tokenHash)) {
        throw new Error('invalid phone key record');
      }
      records.set(phone.id, {
        id: phone.id, name: phone.name, createdAt: phone.createdAt, tokenHash: phone.tokenHash,
        origin: this.validateOrigin(phone.origin), homePhoneId: this.validateHomePhoneId(phone.homePhoneId),
        ...validatePushSettings(phone),
      });
      hashes.add(phone.tokenHash);
    }
    return records;
  }

  // Bare https addresses of phones this backend revoked: kept only so that page can read its 401.
  validateRevokedOrigins(value) {
    if (value === undefined) return new Set();
    if (!Array.isArray(value)) throw new Error('invalid phone key file shape');
    const unusable = value.some(origin => typeof origin !== 'string' || httpsOrigin(origin) !== origin);
    if (unusable) throw new Error('invalid phone key record');
    return new Set(value);
  }

  validateOrigin(value) {
    if (value === undefined || value === null) return null;
    if (httpsOrigin(value) !== value) throw new Error('invalid phone key record');
    return value;
  }

  validateHomePhoneId(value) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !value) throw new Error('invalid phone key record');
    return value;
  }

  reload() {
    this.readKeyFile();
    this.dropUnlisted();
  }

  readKeyFile() {
    let stat;
    try {
      stat = fs.statSync(this.file);
    } catch (error) {
      if (error.code === 'ENOENT') {
        this.phones.clear();
        this.revokedOrigins.clear();
        this.invalidReason = null;
        return;
      }
      this.markInvalid('file cannot be read');
      return;
    }
    if (process.platform === 'win32') {
      try { (this.privateFiles || getWindowsPrivateFiles()).assert(this.file); }
      catch (error) {
        this.markInvalid(error.code === 'PRIVATE_FILE_UNSAFE'
          ? 'file is not private from other ordinary Windows users' : 'file permissions cannot be determined');
        return;
      }
    } else if (stat.mode & 0o077) {
      this.markInvalid('file permissions must be 0600');
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.phones = this.validateRecords(parsed);
      this.revokedOrigins = this.validateRevokedOrigins(parsed.revokedOrigins);
      this.invalidReason = null;
    } catch (error) {
      this.markInvalid(error.message === 'invalid phone key record' || error.message === 'invalid phone key file shape'
        ? error.message : 'file cannot be read');
    }
  }

  // One fact decides whether a live stream stays: the last read of the key file was usable and
  // still lists that phone. Every finished read ends here — device keys settle it the same way —
  // so a phone the file no longer has, or a file nobody can judge, leaves no stream behind.
  dropUnlisted() {
    for (const id of this.connections.keys()) {
      if (!this.phones.has(id)) this.disconnect(id);
    }
  }

  ensureUsable() {
    if (this.invalidReason) {
      const error = new Error('phone key store is unavailable');
      error.code = 'phone_key_store_unavailable';
      throw error;
    }
  }

  write(records) {
    this.ensureUsable();
    const directory = path.dirname(this.file);
    if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).ensureDirectory(directory);
    else fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(
      directory, `.${path.basename(this.file)}.${process.pid}.${crypto.randomUUID()}.tmp`,
    );
    try {
      const document = { version: FILE_VERSION, phones: records, revokedOrigins: [...this.revokedOrigins] };
      fs.writeFileSync(temporary, JSON.stringify(document) + '\n', { mode: 0o600 });
      fs.chmodSync(temporary, 0o600);
      syncFile(temporary);
      fs.renameSync(temporary, this.file);
      if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).assert(this.file);
      syncDirectory(directory, process.platform);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch { /* the failed write may have removed it */ }
      throw error;
    }
  }

  createCode({ origin = null, name = null, homePhoneId = null } = {}) {
    this.reload();
    this.ensureUsable();
    this.codes.clear();
    const expiresAt = this.nowMs() + CODE_TTL_MS;
    let code;
    do {
      code = this.randomBytes(18).toString('base64url');
    } while (this.codes.has(code));
    this.codes.set(code, { expiresAt, origin, name, homePhoneId });
    this.currentPairing = { code, expiresAt, phone: null };
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  defaultName() {
    let index = 1;
    const names = new Set([...this.phones.values()].map(phone => phone.name));
    while (names.has(`手机 ${index}`)) index += 1;
    return `手机 ${index}`;
  }

  pair(rawCode, rawName) {
    this.reload();
    this.ensureUsable();
    const code = typeof rawCode === 'string' ? rawCode.trim() : '';
    const entry = this.codes.get(code);
    if (!entry || entry.expiresAt <= this.nowMs()) {
      if (entry) this.codes.delete(code);
      const error = new Error('invalid pairing code');
      error.code = 'invalid_pairing_code';
      throw error;
    }
    const requested = typeof rawName === 'string' && rawName.trim() ? rawName.trim().slice(0, 40) : '';
    const name = entry.name || requested || this.defaultName();
    const token = this.randomBytes(32).toString('base64url');
    const phone = {
      id: `phone-${this.randomBytes(9).toString('hex')}`,
      name,
      createdAt: new Date(this.nowMs()).toISOString(),
      tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
      origin: entry.origin || null,
      homePhoneId: entry.homePhoneId || null,
      subscription: null,
    };
    const next = [...this.phones.values(), phone];
    this.write(next);
    this.phones.set(phone.id, phone);
    this.codes.delete(code);
    if (this.currentPairing?.code === code) this.currentPairing.phone = publicPhone(phone);
    this.say('info', `paired phone=${phone.id} name=${phone.name}`);
    return { token, phone: publicPhone(phone) };
  }

  currentCode() {
    const current = this.currentPairing;
    if (!current) return { state: 'none', expiresAt: null, phone: null };
    if (!current.phone && current.expiresAt <= this.nowMs()) {
      this.codes.delete(current.code);
      return {
        state: 'expired', expiresAt: new Date(current.expiresAt).toISOString(), phone: null,
      };
    }
    return {
      state: current.phone ? 'used' : 'live',
      expiresAt: new Date(current.expiresAt).toISOString(),
      phone: current.phone ? { ...current.phone } : null,
    };
  }

  list() {
    this.reload();
    return [...this.phones.values()].map(publicPhone);
  }

  listForDesktop() {
    this.reload();
    return [...this.phones.values()].map(phone => ({
      ...publicPhone(phone),
      connected: this.connections.has(phone.id),
      pushEnabled: Boolean(phone.subscription),
    }));
  }

  // Which addresses may read an answer: a live pairing code's, a listed phone's, or a revoked
  // phone's — the last one only to read its own 401 and drop this backend. One file says all three.
  originAllowed(origin) {
    this.reload();
    if (this.invalidReason || typeof origin !== 'string' || !origin) return null;
    const now = this.nowMs();
    for (const entry of this.codes.values()) {
      if (entry.origin === origin && entry.expiresAt > now) return origin;
    }
    for (const phone of this.phones.values()) {
      if (phone.origin === origin) return origin;
    }
    if (this.revokedOrigins.has(origin)) return origin;
    return null;
  }

  authenticate(token) {
    this.reload();
    if (this.invalidReason || typeof token !== 'string' || !token) return null;
    const hash = crypto.createHash('sha256').update(token).digest();
    for (const phone of this.phones.values()) {
      const expected = Buffer.from(phone.tokenHash, 'hex');
      if (expected.length === hash.length && crypto.timingSafeEqual(hash, expected)) {
        return { id: phone.id, name: phone.name };
      }
    }
    return null;
  }

  revoke(id) {
    this.reload();
    this.ensureUsable();
    const phone = this.phones.get(id);
    if (!phone) return false;
    const next = [...this.phones.values()].filter(candidate => candidate.id !== id);
    if (phone.origin) this.revokedOrigins.add(phone.origin);
    try {
      this.write(next);
    } catch (error) {
      // A failed write may have renamed the new file into place already (the permission check
      // and the directory flush come after that), so the file decides: read it back before the
      // caller answers, and let that read settle the streams.
      this.reload();
      throw error;
    }
    this.phones = new Map(next.map(candidate => [candidate.id, candidate]));
    this.dropUnlisted();
    this.say('info', `revoked phone=${phone.id} name=${phone.name}`);
    return true;
  }

  readPushRecords() {
    this.reload();
    this.ensureUsable();
    return [...this.phones.values()].map(phone => ({
      id: phone.id, name: phone.name, connected: this.connections.has(phone.id), ...pushSettings(phone),
    }));
  }

  updatePushRecord(id, change) {
    this.reload();
    this.ensureUsable();
    const phone = this.phones.get(id);
    if (!phone) return false;
    const patch = change(pushSettings(phone));
    if (!patch) return false;
    if (!Object.keys(patch).length) return true;
    const nextPhone = { ...phone, ...patch };
    this.write([...this.phones.values()].map(candidate => candidate.id === id ? nextPhone : candidate));
    this.phones.set(id, nextPhone);
    return true;
  }

  pushSubscription(id) { return this.pushSettings.pushSubscription(id); }
  savePushSubscription(id, subscription) { return this.pushSettings.savePushSubscription(id, subscription); }
  clearPushSubscription(id, expected = null) { return this.pushSettings.clearPushSubscription(id, expected); }
  pushTargets(options) { return this.pushSettings.pushTargets(options); }
  pushWebhook(id) { return this.pushSettings.pushWebhook(id); }
  savePushWebhook(id, url) { return this.pushSettings.savePushWebhook(id, url); }
  clearPushWebhook(id) { return this.pushSettings.clearPushWebhook(id); }
  webhookTargets(options) { return this.pushSettings.webhookTargets(options); }

  trackConnection(id, response) {
    if (!response || typeof response.once !== 'function') return () => {};
    let active = true;
    const set = this.connections.get(id) || new Set();
    set.add(response);
    this.connections.set(id, set);
    const remove = () => {
      if (!active) return;
      active = false;
      set.delete(response);
      if (!set.size) this.connections.delete(id);
    };
    response.once('close', remove);
    response.once('finish', remove);
    return remove;
  }

  disconnect(id) {
    const set = this.connections.get(id);
    if (!set) return;
    this.connections.delete(id);
    for (const response of set) {
      try { response.destroy(); } catch { /* the connection is already closing */ }
    }
  }
}

module.exports = PhoneKeyStore;
module.exports.httpsOrigin = httpsOrigin;
