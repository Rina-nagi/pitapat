// How many Kiro credits this Mac burned, per local day and per window.
//
// The runner accumulates the credits it reports each turn; this file is where they land.
// One writer, one file, a day × window sum plus a turn count — enough to answer "how much
// per day" without touching the usage ledger (credits are not tokens).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createSay } = require('./logbook');

const DAY_MS = 86_400_000;
const RETENTION_DAYS = 62;

function localDay(ms) {
  const date = new Date(ms);
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// One unreadable row costs only that row: the rest of the file is still this Mac's
// history, and dropping it wholesale would let the next turn overwrite good days.
function readDays(value) {
  if (!value || value.version !== 1 || !Array.isArray(value.days)) throw new Error('invalid');
  const days = [];
  let dropped = 0;
  for (const entry of value.days) {
    if (!entry || typeof entry.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(entry.day)
        || !entry.windows || typeof entry.windows !== 'object' || Array.isArray(entry.windows)) {
      dropped += 1;
      continue;
    }
    const windows = {};
    for (const [id, row] of Object.entries(entry.windows)) {
      if (!row || !Number.isFinite(row.credits) || row.credits < 0
          || !Number.isInteger(row.turns) || row.turns < 0) {
        dropped += 1;
        continue;
      }
      windows[id] = { credits: row.credits, turns: row.turns };
    }
    if (Object.keys(windows).length) days.push({ day: entry.day, windows });
  }
  return { days, dropped };
}

class KiroCreditLedger {
  constructor(directory, { now = Date.now, logbook = null, retentionDays = RETENTION_DAYS } = {}) {
    this.file = path.join(directory, 'kiro-credits.json');
    this.now = now;
    this.retentionDays = retentionDays;
    this.days = [];
    this.say = createSay({ logbook, kind: 'kiro-credits' });
    try {
      const { days, dropped } = readDays(JSON.parse(fs.readFileSync(this.file, 'utf8')));
      this.days = days;
      if (dropped) this.say('warn', `kiro credit ledger skipped ${dropped} unreadable rows`);
    } catch (error) {
      if (error.code !== 'ENOENT') this.say('warn', `kiro credit ledger unavailable (${error.code || 'invalid format'})`);
      this.days = [];
    }
    this._trim();
  }

  _trim() {
    const oldest = localDay(this.now() - this.retentionDays * DAY_MS);
    this.days = this.days.filter(entry => entry.day >= oldest)
      .sort((left, right) => left.day.localeCompare(right.day));
  }

  // Takes whatever the window's runner accumulated since the last turn ended.
  take(agent, runner) {
    if (!runner || typeof runner.takeCredits !== 'function') return null;
    const taken = runner.takeCredits();
    if (!taken || !Number.isFinite(taken.credits) || taken.credits < 0
        || !Number.isInteger(taken.turns) || taken.turns < 1) return null;
    const day = localDay(this.now());
    const previous = this.days;
    this._trim();
    let entry = this.days.find(row => row.day === day);
    if (!entry) {
      entry = { day, windows: {} };
      this.days.push(entry);
      this.days.sort((left, right) => left.day.localeCompare(right.day));
    }
    const row = entry.windows[agent] || { credits: 0, turns: 0 };
    entry.windows[agent] = { credits: row.credits + taken.credits, turns: row.turns + taken.turns };
    if (!this._save()) {
      this.days = previous;
      return null;
    }
    return { day, agent, ...entry.windows[agent] };
  }

  _save() {
    const temp = `${this.file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temp, `${JSON.stringify({ version: 1, days: this.days }, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temp, this.file);
      return true;
    } catch (error) {
      try { fs.unlinkSync(temp); } catch {}
      this.say('warn', `kiro credit ledger save failed (${error.code || 'write error'})`);
      return false;
    }
  }
}

function createKiroCreditLedger(options = {}) {
  const { directory, ...rest } = options;
  return new KiroCreditLedger(directory, rest);
}

module.exports = { KiroCreditLedger, createKiroCreditLedger };