const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function invalid(message) {
  const error = new Error(message);
  error.statusCode = 400;
  error.code = 'invalid_discovery_consent';
  return error;
}

class ProjectDiscoveryConsent {
  constructor({ file, log = () => {} }) {
    if (typeof file !== 'string' || !file.trim()) throw new TypeError('project discovery consent file is required');
    if (typeof log !== 'function') throw new TypeError('project discovery consent log must be a function');
    this.file = path.resolve(file);
    this.log = log;
  }

  read() {
    let value;
    try {
      value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') this.log({ code: error.code || 'invalid_json' });
      return 'unasked';
    }
    if (typeof value?.allow !== 'boolean' || Object.keys(value).some(key => key !== 'allow')) {
      this.log({ code: 'invalid_shape' });
      return 'unasked';
    }
    return value.allow ? 'yes' : 'no';
  }

  write(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).length !== 1 || typeof value.allow !== 'boolean') {
      throw invalid('consent must be exactly { allow: true|false }');
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = path.join(path.dirname(this.file), `.${path.basename(this.file)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temp, JSON.stringify({ allow: value.allow }, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* absent */ }
      throw error;
    }
    return value.allow ? 'yes' : 'no';
  }
}

module.exports = ProjectDiscoveryConsent;
