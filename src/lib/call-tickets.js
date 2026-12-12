'use strict';

const crypto = require('node:crypto');

const TICKET_MS = 30_000;

// 票只在这个进程的内存里：后台重启就全没了，界面重新换一张。
class CallTickets {
  constructor({ now = () => Date.now(), randomBytes = crypto.randomBytes } = {}) {
    this.now = now;
    this.randomBytes = randomBytes;
    this.tickets = new Map();
  }

  prune() {
    const now = this.now();
    for (const [ticket, held] of this.tickets) {
      if (held.expiresAt <= now) this.tickets.delete(ticket);
    }
  }

  issue(window, resume = null) {
    this.prune();
    const ticket = this.randomBytes(24).toString('base64url');
    const expiresAt = this.now() + TICKET_MS;
    this.tickets.set(ticket, { window, resume, expiresAt });
    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  redeem(ticket, window) {
    this.prune();
    const held = typeof ticket === 'string' ? this.tickets.get(ticket) : undefined;
    if (!held) return null;
    this.tickets.delete(ticket);
    return held.window === window ? held : null;
  }
}

module.exports = { CallTickets };
