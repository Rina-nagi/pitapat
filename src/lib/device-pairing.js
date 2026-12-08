const crypto = require('node:crypto');
const os = require('node:os');
const linkCode = require('./device-link-code');

class DevicePairing {
  constructor({ deviceKeys, now = Date.now, randomBytes = crypto.randomBytes }) {
    this.deviceKeys = deviceKeys;
    this.now = now;
    this.randomBytes = randomBytes;
    this.current = null;
  }

  createCode(address) {
    const normalized = address === undefined ? null : linkCode.origin(address);
    const code = this.randomBytes(18).toString('base64url');
    const expiresAt = this.now() + 24 * 60 * 60 * 1000;
    this.current = { code, expiresAt, busy: false };
    return { code, expiresAt: new Date(expiresAt).toISOString(),
      ...(normalized ? { linkCode: linkCode.encode(normalized, code,
        os.hostname().replace(/[\0\r\n]/g, '').trim().slice(0, 200) || '主设备') } : {}) };
  }

  isCurrent(code) {
    return this.current !== null && this.current.expiresAt > this.now() && this.current.code === code;
  }

  async pair(code, name) {
    const current = this.current;
    if (typeof code !== 'string' || !current || current.code !== code
        || current.expiresAt <= this.now() || current.busy) {
      throw Object.assign(new Error('invalid pairing code'), { code: 'invalid_pairing_code' });
    }
    if (typeof name !== 'string' || !name.trim() || name.length > 200 || /[\0\r\n]/.test(name)) {
      throw Object.assign(new Error('invalid device name'), { code: 'invalid_device_name' });
    }
    current.busy = true;
    try {
      const viewKey = this.randomBytes(32).toString('base64url');
      const device = await this.deviceKeys.issue(name.trim(), crypto.randomUUID(), viewKey);
      if (this.current === current) this.current = null;
      return { device, viewKey };
    } finally {
      current.busy = false;
    }
  }
}

module.exports = DevicePairing;
