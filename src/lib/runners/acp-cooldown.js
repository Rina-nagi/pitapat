'use strict';

const { EventEmitter } = require('node:events');

const MIN_WAIT_MS = 5 * 60_000;
const MAX_WAIT_MS = 10 * 60_000;
const backends = new WeakMap();

class AcpCooldown extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    this.until = 0;
    this.waitMs = 0;
    this.timer = null;
  }

  remaining() { return Math.max(0, this.until - Date.now()); }

  refuse() {
    this.waitMs = this.waitMs ? Math.min(this.waitMs * 2, MAX_WAIT_MS) : MIN_WAIT_MS;
    this.until = Date.now() + this.waitMs;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.emit('change');
    }, this.waitMs);
    this.timer.unref?.();
    this.emit('change');
  }

  clear() {
    if (!this.waitMs) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.until = 0;
    this.waitMs = 0;
    this.emit('change');
  }

  dispose() {
    clearTimeout(this.timer);
    this.timer = null;
    this.removeAllListeners();
  }
}

function cooldownForBackend(backend, family) {
  let families = backends.get(backend);
  if (!families) {
    families = new Map();
    backends.set(backend, families);
    backend.once('manager:destroy', () => {
      for (const cooldown of families.values()) cooldown.dispose();
      families.clear();
      backends.delete(backend);
    });
  }
  if (!families.has(family)) families.set(family, new AcpCooldown());
  return families.get(family);
}

module.exports = { cooldownForBackend, MIN_WAIT_MS };
