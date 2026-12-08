const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function unavailable(message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = 'machine_identity_unavailable';
  error.statusCode = 500;
  return error;
}

class MachineIdentity {
  constructor({ directory, idFactory = () => crypto.randomUUID() }) {
    this.file = path.join(path.resolve(directory), 'machine-id');
    this.idFactory = idFactory;
  }

  read() {
    let value;
    try {
      value = fs.readFileSync(this.file, 'utf8').trim();
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw unavailable(`cannot read machine identity at ${this.file}`, error);
      }
      return this.create();
    }
    if (!ID_PATTERN.test(value)) {
      throw unavailable(`machine identity at ${this.file} is invalid`);
    }
    return value;
  }

  create() {
    const value = this.idFactory();
    if (!ID_PATTERN.test(value)) throw unavailable('machine identity generator returned an invalid id');
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, `${value}\n`, { flag: 'wx', mode: 0o600 });
      return value;
    } catch (error) {
      if (error.code === 'EEXIST') return this.read();
      throw unavailable(`cannot create machine identity at ${this.file}`, error);
    }
  }
}

module.exports = MachineIdentity;
