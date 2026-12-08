'use strict';

// HomeBackground.js — background lines the home holds for windows that live on
// this device (选一台当家: her reply to a pending ask has to reach the window that
// asked, on whichever device it runs). The home never pushes to a bridged window:
// it queues the text and this device pulls /api/dm/pending. Each event names its
// window by that window's address at home, so find the local window carrying that
// address, hand the text to it through the local dispatcher — the same background
// delivery a local window gets, collected side included — then receipt the home
// so it drops its copy.
//
// Not a private message: nothing here writes the conversation or shows a reply.
// Delivered at most once: an event already handed over is never handed over
// again, only its receipt is retried — with the status it was handed over with,
// because a line that expired must not come back as delivered. While the hand-
// over is still running the event counts as neither: another pull leaves it
// alone, and only the outcome receipts the home. One gap is accepted, decided on
// the order: a restart between "handed over" and "receipt reached home" delivers
// once more.
//
// Bounded memory: remembered ids are dropped oldest first once there are more
// than REMEMBER_MAX, but only ones whose receipt home already took. A hand-over
// still running, or one whose receipt has not reached home yet, is never what
// gives way — dropping either would hand the same line over twice.

const { localNamesOf, sameName } = require('./bridged-roster');

const REMEMBER_MAX = 2000;

class HomeBackground {
  constructor({ getWindows, say = () => {}, ack = async () => {} }) {
    this.getWindows = getWindows;
    this.say = say;
    this.ack = ack;
    this.deliver = null;
    // dmId → { status: 'inflight' | 'delivered' | 'expired', acked }. `inflight` is
    // the hand-over still running: that one waits for its outcome instead of being
    // receipted now, or the home would drop a line the window never got. `acked`
    // says home took the receipt — only those may be forgotten to make room.
    this.state = new Map();
  }

  /** Wired late by the router that owns the dispatcher (see HomeBridge). */
  setDeliver(deliver) { this.deliver = deliver; }

  // One event per pull, synchronously: the hand-over is never awaited — a window
  // in the middle of a turn would hold the poll for as long as that turn takes.
  receive(event) {
    if (event?.type !== 'background' || typeof event.dmId !== 'string' || !event.dmId
        || typeof event.target !== 'string' || typeof event.content !== 'string') return;
    const held = this.state.get(event.dmId);
    if (held) {
      if (held.status === 'inflight') return;
      void this._ack(event.target, event.dmId, held.status);
      return;
    }
    const found = this._windowAt(event.target);
    // An `expired` receipt says one thing only: this device really has no window at
    // that address, so the home may drop its copy. Two windows answering to it is
    // not that — no receipt, the home keeps the line and the next pull tries again.
    if (found.ambiguous) {
      this.say('warn', `后台话来了一行，但本机对上不止一扇窗，不猜，留在家里下回再递：${event.target}`);
      return;
    }
    if (found.none) {
      void this._ack(event.target, event.dmId, 'expired');
      return;
    }
    const window = found.window;
    if (!this.deliver) {
      this.say('warn', `后台话到了，但本机还没接上递话的那一处：${window.id}`, { agent: window.id });
      return;
    }
    this._remember(event.dmId, 'inflight', false);
    this.deliver(window.id, event.content, { showReply: false, caller: 'home-background' }).then(
      () => this._ack(event.target, event.dmId, 'delivered'),
      (error) => {
        // The window is here but would not take it: the home keeps its copy and
        // answers again on a later pull — one hand-over per pull, not per retry.
        this.state.delete(event.dmId);
        this.say('warn', `后台话没递进 ${window.id}：${error.code || error.message}`, { agent: window.id });
      },
    );
  }

  // Local windows only — a bridged one lives on another device. The exact
  // window address wins; the wider name set (a window answers to its mouse's
  // names too) is the fallback. Two matches is ambiguous: never guess.
  _windowAt(target) {
    const locals = this.getWindows().filter(cfg => !cfg.bridged);
    const exact = locals.filter(cfg => sameName(cfg.homeIdentity?.id, target));
    if (exact.length === 1) return { window: exact[0] };
    if (exact.length > 1) return { ambiguous: true };
    const named = locals.filter(cfg => localNamesOf(cfg).some(name => sameName(name, target)));
    if (named.length === 1) return { window: named[0] };
    return named.length ? { ambiguous: true } : { none: true };
  }

  // The status is remembered before the door is tried, so a receipt that does not
  // reach home is sent again — as the same status — on the next pull.
  async _ack(target, dmId, status) {
    this._remember(dmId, status, false);
    try { await this.ack(target, dmId, status); }
    catch (error) {
      this.say('warn', `回执没送到家（${status}）：${error.code || error.message}`);
      return;
    }
    const held = this.state.get(dmId);
    if (held && held.status === status) held.acked = true;
  }

  // Oldest first, and only a receipt home already took: an id still in flight or
  // still waiting for its receipt stays, however many settled ones pile up.
  _remember(dmId, status, acked) {
    this.state.set(dmId, { status, acked });
    if (this.state.size <= REMEMBER_MAX) return;
    for (const [id, held] of this.state) {
      if (!held.acked) continue;
      this.state.delete(id);
      if (this.state.size <= REMEMBER_MAX) return;
    }
  }
}

module.exports = HomeBackground;