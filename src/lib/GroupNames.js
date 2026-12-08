const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const VERSION = 1;
const GROUPS = ['app', 'home'];

function defaultState() {
  return { version: VERSION, names: { app: null, home: null } };
}

function normalizeName(value) {
  if (value === null) return null;
  if (typeof value !== 'string') throw new TypeError('name must be a string or null');
  const name = value.trim();
  if (!name) return null;
  if ([...name].length > 60) throw new TypeError('name must be at most 60 characters');
  return name;
}

function validState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || value.version !== VERSION || !value.names || typeof value.names !== 'object'
      || Array.isArray(value.names)
      || Object.keys(value.names).length !== GROUPS.length
      || Object.keys(value.names).some(group => !GROUPS.includes(group))) return false;
  try {
    return GROUPS.every(group => Object.hasOwn(value.names, group)
      && normalizeName(value.names[group]) === value.names[group]);
  } catch {
    return false;
  }
}

class GroupNames {
  constructor(directory, { say = () => {} } = {}) {
    this.file = path.join(directory, 'group-names.json');
    this.say = say;
    this.state = this._load();
  }

  snapshot() { return { ...this.state.names }; }

  update(group, value) {
    if (!GROUPS.includes(group)) throw new TypeError('unknown group');
    const name = normalizeName(value);
    const next = { version: VERSION, names: { ...this.state.names, [group]: name } };
    this._save(next);
    this.state = next;
    return this.snapshot();
  }

  _load() {
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!validState(value)) throw new Error('invalid_group_names');
      fs.chmodSync(this.file, 0o600);
      return value;
    } catch (error) {
      if (error.code !== 'ENOENT') this.say('warn', '群聊名称不可读，已使用默认值', { kind: 'group-names' });
      return defaultState();
    }
  }

  _save(state) {
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
      fs.renameSync(temporary, this.file);
      fs.chmodSync(this.file, 0o600);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      throw Object.assign(new Error('group_names_write_failed'), {
        code: 'group_names_write_failed', cause: error,
      });
    }
  }
}

module.exports = GroupNames;
