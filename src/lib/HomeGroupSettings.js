const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const VERSION = 1;
const GROUPS = ['home', 'app'];
const DEFAULTS = Object.freeze({
  home: Object.freeze({ senders: Object.freeze([]), fallbackMinutes: 10 }),
  app: Object.freeze({ senders: Object.freeze(['human']), fallbackMinutes: 10 }),
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeGroup(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !Array.isArray(value.senders)
      || value.senders.length > 200
      || value.senders.some(sender => typeof sender !== 'string'
        || !sender.trim() || sender.length > 200 || /[\0\r\n]/.test(sender))) {
    throw new Error('senders must be an array of at most 200 non-empty single-line strings');
  }
  if (value.fallbackMinutes !== null
      && (!Number.isInteger(value.fallbackMinutes) || value.fallbackMinutes <= 0)) {
    throw new Error('fallbackMinutes must be a positive integer or null');
  }
  return {
    senders: [...new Set(value.senders)],
    fallbackMinutes: value.fallbackMinutes,
  };
}

function validState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || value.version !== VERSION || !value.groups || typeof value.groups !== 'object'
      || Array.isArray(value.groups)
      || Object.keys(value.groups).some(key => !GROUPS.includes(key))) return false;
  try {
    return GROUPS.every(group => Object.hasOwn(value.groups, group)
      && JSON.stringify(normalizeGroup(value.groups[group]))
        === JSON.stringify(value.groups[group]));
  } catch {
    return false;
  }
}

function defaultState() {
  return { version: VERSION, groups: clone(DEFAULTS) };
}

class HomeGroupSettings {
  constructor(directory, { say = () => {} } = {}) {
    this.file = path.join(directory, 'home-group-settings.json');
    this.say = say;
    this.state = this._load();
  }

  snapshot() { return clone(this.state.groups); }

  get(group) {
    if (!GROUPS.includes(group)) throw new Error('unknown home group');
    return clone(this.state.groups[group]);
  }

  update(group, value) {
    if (!GROUPS.includes(group)) throw new Error('unknown home group');
    const normalized = normalizeGroup(value);
    const next = { version: VERSION, groups: { ...this.state.groups, [group]: normalized } };
    this._save(next);
    this.state = next;
    return this.snapshot();
  }

  _load() {
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!validState(value)) throw new Error('invalid_home_group_settings');
      fs.chmodSync(this.file, 0o600);
      return value;
    } catch (error) {
      if (error.code !== 'ENOENT') this.say('warn', '家群插话设置不可读，已使用默认值', { kind: 'home-group-settings' });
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
      throw Object.assign(new Error('home_group_settings_write_failed'), { code: 'home_group_settings_write_failed', cause: error });
    }
  }
}

HomeGroupSettings.GROUPS = GROUPS;
HomeGroupSettings.DEFAULTS = DEFAULTS;

module.exports = HomeGroupSettings;
