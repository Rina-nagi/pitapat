const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

class HomeQueue {
  constructor(directory, { say = null } = {}) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = path.join(directory, 'home-pending.json');
    this.state = { pending: [], receipts: [] };
    let raw = null;
    let broken = null;
    let count = null;
    try {
      if (!fs.lstatSync(this.file).isFile()) broken = 'not-a-regular-file';
      else raw = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`home_queue_unreadable ${error.code || 'EIO'}`);
      return;
    }
    if (broken !== 'not-a-regular-file') {
      let state;
      try {
        state = JSON.parse(raw);
      } catch {
        broken = 'invalid-json';
      }
      if (!broken) {
        // `null`, a bare number, a string: valid JSON that is not a queue at all.
        if (!state || typeof state !== 'object'
            || !Array.isArray(state.pending) || !Array.isArray(state.receipts)
            || state.pending.some(item => !item || typeof item.id !== 'string'
              || typeof item.windowId !== 'string' || typeof item.target !== 'string'
              || !['group', 'dm'].includes(item.kind) || typeof item.content !== 'string'
              || (item.receiptTarget !== undefined
                && (item.kind !== 'dm' || typeof item.receiptTarget !== 'string' || !item.receiptTarget))
              || (item.kind === 'dm' && (typeof item.dmId !== 'string' || !item.dmId))
              || !Number.isFinite(Date.parse(item.queuedAt)))
            || state.receipts.some(item => !item || typeof item.dmId !== 'string'
              || typeof item.target !== 'string' || typeof item.acked !== 'boolean'
              || !['delivered', 'expired'].includes(item.status))) {
          broken = 'wrong-shape';
        } else {
          this.state = { pending: state.pending, receipts: state.receipts };
          fs.chmodSync(this.file, 0o600);
          return;
        }
      }
      if (broken === 'wrong-shape' && state && Array.isArray(state.pending)) count = state.pending.length;
    }
    // A queue that cannot be read is never deleted and never overwritten: it is
    // renamed in place so the messages are still there to look at, and the
    // server starts on an empty queue. Only the rename decides whether it starts
    // — a file that would not move keeps refusing to start, bytes untouched.
    const base = `${this.file}.unreadable-${Date.now()}`;
    // Names are read from the directory itself: a dangling symlink sitting on an
    // archive name still owns that name, and existsSync would call it free. A
    // directory that cannot be listed answers neither way, so it is a failure to
    // move — not an empty list, which would rename over an older archive.
    const dir = path.dirname(this.file);
    let taken;
    try {
      taken = fs.readdirSync(dir);
    } catch (error) {
      throw new Error(`home_queue_unreadable archive-failed ${error.code || 'EIO'}`);
    }
    let archive = base;
    for (let n = 1; taken.includes(path.basename(archive)); n += 1) archive = `${base}-${n}`;
    try {
      fs.renameSync(this.file, archive);
    } catch (error) {
      throw new Error(`home_queue_unreadable archive-failed ${error.code || 'EIO'}`);
    }
    if (typeof say === 'function') {
      const pending = typeof count === 'number' ? `${count} 条` : '数不出几条';
      say('error', `待递队列文件读不懂（${broken}），已留档 ${path.basename(archive)}（在 App 数据目录里）；${pending}待递，这几条不会再自动投递`);
    }
  }

  // A `diverting` item is parked on its front window while the side-dispatch
  // layer resolves it: invisible to batching (doesn't deliver, doesn't block,
  // doesn't split a batch) until `retarget` clears the flag.
  pending(windowId) {
    return this.state.pending.filter(item => item.windowId === windowId && !item.diverting);
  }
  windows() {
    return [...new Set(this.state.pending.filter(item => !item.diverting).map(item => item.windowId))];
  }
  diverting() {
    return this.state.pending.filter(item => item.diverting)
      .sort((left, right) => Date.parse(left.queuedAt) - Date.parse(right.queuedAt));
  }

  // A resolved divert: the parked item moves to its final window (or drops the
  // flag and stays on the front window). Returns false when the item is gone.
  retarget(itemId, windowId, target, updates = {}) {
    const item = this.state.pending.find(row => row.id === itemId);
    if (!item) return false;
    const pending = this.state.pending.map(row => {
      if (row.id !== itemId) return row;
      const { diverting, divertMethod, ...rest } = row;
      return { ...rest, ...updates, windowId, target };
    });
    this._save({ pending, receipts: this.state.receipts });
    return true;
  }
  // The windows one claim renamed, read against the queue as it stood before the
  // claim: one window's new address can be another's old one. Rows still
  // addressed to a window's old address follow it (rows parked mid-divert are
  // settled by their divert). Every receipt naming an old address names the new
  // one: a home takes receipts only for addresses this device holds now, and one
  // refused receipt holds up the rest.
  follow(renames) {
    const moved = new Map(renames.map(({ from, to }) => [from, to]));
    const pending = this.state.pending.map(row => {
      const own = !row.diverting && renames.find(({ windowId, from }) => windowId === row.windowId && from === row.target);
      const next = own ? { ...row, target: own.to } : row;
      return moved.has(row.receiptTarget) ? { ...next, receiptTarget: moved.get(row.receiptTarget) } : next;
    });
    const receipts = this.state.receipts.map(item => (moved.has(item.target) ? { ...item, target: moved.get(item.target) } : item));
    if (pending.some((row, at) => row !== this.state.pending[at])
      || receipts.some((item, at) => item !== this.state.receipts[at])) this._save({ pending, receipts });
  }
  receipts() {
    return this.state.receipts.filter(item => !item.acked)
      .map(({ windowId, homeMessageId, homeScope, inputAccepted, ...receipt }) => receipt);
  }
  coverage(windowId, target, scope) {
    let sinceId = 0, legacy = null;
    for (const item of this.state.receipts) {
      if (item.inputAccepted !== true || item.status !== 'delivered' || item.windowId !== windowId
        && !(item.windowId === undefined && item.target === target)) continue;
      if (item.homeScope && item.homeScope !== scope) continue;
      if (item.homeScope === scope && Number.isSafeInteger(item.homeMessageId) && item.homeMessageId > 0) {
        sinceId = Math.max(sinceId, item.homeMessageId);
        legacy = null;
      } else legacy = item;
    }
    return { sinceId, ...(legacy ? { homeDmId: legacy.dmId, windowId: legacy.target } : {}) };
  }
  contains(ids) { return ids.every(id => this.state.pending.some(item => item.id === id)); }

  enqueue(items) {
    const pending = this.state.pending.slice();
    const receipts = this.state.receipts.slice();
    const dropped = [];
    for (const item of items) {
      if (item.kind === 'dm' && [...pending, ...receipts].some(prior =>
        prior.dmId === item.dmId
        && (prior.receiptTarget || prior.target) === (item.receiptTarget || item.target))) continue;
      pending.push({ ...item, id: item.id || randomUUID() });
      while (pending.filter(row => row.windowId === item.windowId).length > 200) {
        const index = pending.findIndex(row => row.windowId === item.windowId);
        const [old] = pending.splice(index, 1);
        dropped.push(old);
        if (old.kind === 'dm') receipts.push({ target: old.receiptTarget || old.target,
          dmId: old.dmId, status: 'expired', acked: false });
      }
    }
    if (pending.length !== this.state.pending.length || dropped.length) this._save({ pending, receipts });
    return dropped;
  }

  started(ids) {
    const selected = new Set(ids);
    const started = this.state.pending.filter(item => selected.has(item.id));
    if (started.length !== ids.length) throw new Error('home_batch_invalid');
    const receipts = this.state.receipts.concat(started.filter(item => item.kind === 'dm')
      .map(item => ({ target: item.receiptTarget || item.target,
        dmId: item.dmId, status: 'delivered', acked: false, windowId: item.windowId,
        ...(item.homeMessageId === undefined ? {} : { homeMessageId: item.homeMessageId }),
        ...(item.homeScope === undefined ? {} : { homeScope: item.homeScope }) })));
    this._save({ pending: this.state.pending.filter(item => !selected.has(item.id)), receipts });
  }

  // Matched by window, not address: `follow` may rename a receipt between `started` and here.
  accepted(batch) {
    const selected = new Set(batch.filter(item => item.kind === 'dm')
      .map(item => JSON.stringify([item.windowId, item.dmId])));
    if (!selected.size) return;
    const receipts = this.state.receipts.map(item => item.inputAccepted === true
      || !selected.has(JSON.stringify([item.windowId, item.dmId])) ? item : { ...item, inputAccepted: true });
    if (receipts.some((item, index) => item !== this.state.receipts[index])) {
      this._save({ pending: this.state.pending, receipts });
    }
  }

  acknowledged(receipt) {
    this._save({ pending: this.state.pending, receipts: this.state.receipts.map(item =>
      item.target === receipt.target && item.dmId === receipt.dmId ? { ...item, acked: true } : item) });
  }

  _save(state) {
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(temporary, this.file);
      this.state = state;
    } catch {
      try { fs.unlinkSync(temporary); } catch {}
      throw new Error('home_queue_write_failed');
    }
  }
}

module.exports = HomeQueue;
