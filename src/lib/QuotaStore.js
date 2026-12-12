const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createSay } = require('./logbook');

const { ACP_PROVIDERS } = require('../../kit/acp-providers.mjs');
const PROVIDERS = { 'openai-codex': 'codex', 'kimi-coding': 'kimi', claude: 'claude',
  ...Object.fromEntries(Object.keys(ACP_PROVIDERS).filter(id => ACP_PROVIDERS[id].reportsQuota).map(id => [id, id])) };

const accountIn = value => value.provider === 'claude'
  && typeof value.account === 'string' && value.account ? value.account : null;

function quotaIdentity(quota) {
  if (!quota?.provider) return null;
  return `${quota.provider}/${accountIn(quota) || ''}`;
}

const isTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

function badRow(window) {
  return !window || !Number.isFinite(window.minutes) || window.minutes <= 0
    || !Number.isFinite(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100
    || !isTime(window.resetsAt)
    || (window.model !== undefined && (typeof window.model !== 'string' || !window.model))
    || (window.observedAt !== undefined && !isTime(window.observedAt));
}

function row({ minutes, usedPercent, resetsAt, model, observedAt }, sampledAt) {
  return { minutes, usedPercent, resetsAt: new Date(resetsAt).toISOString(),
    ...(model ? { model, observedAt: new Date(observedAt ?? sampledAt).toISOString() } : {}) };
}

function withoutExpired(samples, now) {
  const live = row => !row.model || Date.parse(row.resetsAt) > now;
  return Object.fromEntries(Object.entries(samples)
    .map(([key, entry]) => [key, entry.windows.every(live) ? entry : { ...entry, windows: entry.windows.filter(live) }])
    .filter(([, entry]) => entry.windows.length));
}

function sample(value) {
  if (!value || !Object.values(PROVIDERS).includes(value.provider) || !isTime(value.observedAt)
      || !Array.isArray(value.windows) || !value.windows.length || value.windows.some(badRow)) return null;
  const account = accountIn(value);
  const observedAt = new Date(value.observedAt).toISOString();
  return { provider: value.provider, ...(account ? { account } : {}), observedAt,
    windows: value.windows.map(window => row(window, observedAt)) };
}

class QuotaStore {
  constructor(directory, { now = Date.now, logbook = null } = {}) {
    this.file = path.join(directory, 'quota-snapshots.json');
    this.now = now;
    this.samples = {};
    this.resetCredits = undefined;
    this.say = createSay({ logbook, kind: 'quota' });
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.samples)) throw new Error('invalid quota snapshots');
      for (const value of data.samples) {
        const entry = sample(value);
        if (!entry) { this.say('warn', 'invalid quota snapshot ignored'); continue; }
        const key = quotaIdentity(entry);
        if (!this.samples[key] || entry.observedAt > this.samples[key].observedAt) this.samples[key] = entry;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') this.say('warn', `quota snapshots unavailable (${error.code || 'invalid format'})`);
    }
  }

  sameQuota(left, right) {
    const identity = quotaIdentity(left);
    return Boolean(identity) && identity === quotaIdentity(right);
  }

  record(value) {
    const entry = sample({ ...value, observedAt: value.observedAt ?? new Date(this.now()).toISOString() });
    if (!entry) { this.say('warn', 'invalid quota snapshot ignored'); return null; }
    const key = quotaIdentity(entry);
    const previous = this.samples[key];
    if (entry.provider === 'codex' && value.resetCredits
        && (!this.resetCredits || value.resetCredits.observedAt >= this.resetCredits.observedAt)) {
      const creditsChanged = this.resetCredits
        && (value.resetCredits.availableCount !== this.resetCredits.availableCount
          || JSON.stringify(value.resetCredits.cards) !== JSON.stringify(this.resetCredits.cards));
      this.resetCredits = value.resetCredits;
      if (creditsChanged && previous && JSON.stringify(entry.windows) === JSON.stringify(previous.windows)) {
        entry.observedAt = previous.observedAt;
      }
    }
    if (previous && entry.observedAt <= previous.observedAt) return this._withCredits(previous);
    entry.windows.push(...(previous?.windows || []).filter(kept => kept.model
      && !entry.windows.some(next => next.model === kept.model)));
    const next = withoutExpired({ ...this.samples, [key]: entry }, this.now());
    if (!next[key]) return previous ? this._withCredits(previous) : null;
    const temp = `${this.file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temp, `${JSON.stringify({ version: 1, samples: Object.values(next) }, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temp, this.file);
      this.samples = next;
      return this._withCredits(next[key]);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch {}
      this.say('warn', `quota snapshot save failed (${error.code || 'write error'})`);
      return previous ? this._withCredits(previous) : null;
    }
  }

  _withCredits(entry) {
    return entry.provider === 'codex' && this.resetCredits
      ? { ...entry, resetCredits: this.resetCredits } : entry;
  }

  forWindow({ identity, billing, account, reportsQuota }) {
    const provider = identity === 'openai' && billing === 'subscription'
      ? 'codex'
      : Object.hasOwn(PROVIDERS, identity) ? PROVIDERS[identity] : null;
    const taken = provider === 'claude' && typeof account === 'string' && account ? account : null;
    return { provider, billing, windows: [], observedAt: null, ...(taken ? { account: taken } : {}),
      ...(reportsQuota === false ? { unreported: true } : {}),
      ...this.samples[quotaIdentity({ provider, account: taken })],
      ...(provider === 'codex' && billing === 'subscription' && this.resetCredits ? { resetCredits: this.resetCredits } : {}),
      now: new Date(this.now()).toISOString() };
  }
}

module.exports = QuotaStore;
module.exports.quotaIdentity = quotaIdentity;
