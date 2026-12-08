'use strict';

// order-session-name.js — the order ids a session was handed. Order ids are
// recorded into entry.orderIds (the session index lists them); they never
// become the session's title — the title comes from the model-written line
// or the first human sentence.

class OrderSessionNames {
  constructor() { this.pending = null; }

  deferUntilRegistration() { this.pending = new Set(); }

  takePending() {
    const pending = this.pending;
    this.pending = null;
    return pending || [];
  }

  // Recording an order id is its own act — the session index lists it even
  // when nothing names the session (main windows, audit windows). Deferring is
  // reserved for order-resume replays, so a delivered id lands on the session
  // that was actually handed the message.
  recordForOrder(entry, orderId) {
    const name = String(orderId || '').trim();
    if (!entry || !name) return null;
    if (this.pending) {
      this.pending.add(name);
      return null;
    }
    const ids = entry.orderIds || (entry.orderIds = []);
    if (!ids.includes(name)) ids.push(name);
    return ids;
  }
}

module.exports = { OrderSessionNames };
