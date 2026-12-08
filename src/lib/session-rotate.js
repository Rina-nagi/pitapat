const washSession = require('./session-wash');
const { heldByVerdict } = require('./verdict-hold');

function sessionNumber(runtime) {
  return runtime.sessionId || runtime.localSessionId || null;
}

// The hold a session:new carries for a live side window: the greeting claims
// it (take) and the lock is released once that greeting's turn settles.
function greetingHold(token) {
  if (token === null) return null;
  const hold = { claimed: false, take: () => { hold.claimed = true; return token; } };
  return hold;
}

class SessionRotate {
  constructor(runtime, deps = {}) {
    this.runtime = runtime;
    this.washSession = deps.washSession || washSession;
    this.now = deps.now || Date.now;
    this.queued = null;
    this.active = null;
    this.performing = null;
    this.last = null;
  }

  request(opts = {}) {
    if (this.runtime.cfg.side?.collected) return { ok: false, reason: 'side_collected' };
    if (opts.force === true) return this._requestForce();
    if (this.runtime.washLocked()) return { ok: false, reason: 'wash_locked' };
    if (this.queued) return { queued: true };
    if (this.active || this.performing) return { queued: false, rotating: true };
    const request = {
      requestedAt: new Date(this.now()).toISOString(),
      requestedFrom: sessionNumber(this.runtime),
    };
    if (this.runtime.canArchive() && ['idle', 'stopped'].includes(this.runtime.state)) {
      this.active = request;
    } else this.queued = request;
    this.runtime.emit('rotate:request');
    return this.active ? { queued: false, rotating: true } : { queued: true };
  }

  /**
   * Open a fresh empty session right now, with no handoff and no wash: the App's
   * 开空白会话, `rotate --force`, and a held window that cannot write a handoff.
   * The wash lock lives on the old session's ledger, so it dies with the
   * session instead of blocking here. A window that is held at this
   * moment takes nothing that was already waiting with it: her own App message
   * comes back as the existing "没送到", the rest is turned away to its sender,
   * and the unfinished todos of the old session stay there.
   * Any other window keeps its queue (interjections a turn settled without
   * ever taking go back to the queue too, even while the window still waits for
   * the turn that would answer them) and drains it into the new session, todos
   * included.
   */
  _requestForce() {
    if (this.performing) return { ok: false, reason: 'agent_busy' };
    // A held session-change lock means the greeting of the previous blank session
    // still owns the first turn of that session; opening another one now would collide with it.
    if (this.runtime._sessionChangeBlocked(undefined, { interjections: false }) || this.runtime.sessionChangeActive
        || this.runtime.pendingApprovals.size
        || this.runtime.washStopPending()) return { ok: false, reason: 'agent_busy' };
    // What decides this is the window being held right now, not which caller asked.
    const held = heldByVerdict(this.runtime.status().humanReviewHold);
    if (held) {
      const from = this.runtime.localSessionId;
      const tickets = this.runtime._interjections.splice(0);
      const waiting = [...tickets, ...this.runtime.queue.splice(0)];
      if (tickets.length && typeof this.runtime.runner.clearInterjections === 'function') {
        this.runtime.runner.clearInterjections();
      }
      for (const job of waiting) {
        if (job.opts?.source === 'dm' && job.opts?.caller === 'dm') {
          job.resolve({ text: '', openerUndelivered: true, localSessionId: from, status: 'undelivered' });
        } else {
          job.reject(new Error('窗口换了空会话，这条排着的消息作废了；请重新发'));
        }
      }
      if (waiting.length) {
        this.runtime._emitQueueUpdate();
        this.runtime.emit('log', {
          kind: 'log', message: `dropped ${waiting.length} queued item(s) for the empty session`,
        });
      }
    } else {
      // Back into the queue before the greeting takes its hold, so they line up behind it.
      this.runtime._requeueInterjections('forced rotation');
    }
    // Only a live side window reserves the fresh session's first slot (main
    // windows greet nobody, so they take no lock at all). Taking it before
    // newSession matters — retiring the old process spawns the replacement,
    // and a drain in that window would beat the greeting to the first prompt.
    const greets = !!(this.runtime.cfg.side && this.runtime.cfg.side.collected !== true);
    const token = greets ? this.runtime.beginSessionChange({ force: true, greeting: true }) : null;
    const request = {
      requestedAt: new Date(this.now()).toISOString(),
      requestedFrom: sessionNumber(this.runtime),
      forced: true,
    };
    const carryTodos = held ? null : this.runtime.localSessionId;
    const replaced = this.runtime.newSession(token, undefined, 'new', carryTodos);
    if (!replaced || replaced.ok === false) {
      if (token) this.runtime.endSessionChange(token);
      return { ok: false, reason: 'agent_busy' };
    }
    // newSession already swept queued/active through sessionChanged's cancel;
    // settle records this forced rotation on top of what remains.
    request.from = request.requestedFrom;
    this.active = request;
    this._settle(request, true);
    // A side-window greeting claims the hold synchronously during the emit
    // below and releases it once its turn settles; if nobody claims it
    // (collected between here and the listener, or no listener) release it
    // right away so nothing changes.
    const hold = greetingHold(token);
    // Manager forwards only a fixed list of runtime events (rotate:request is
    // not re-emitted). session:new is the one forwarded marker a side-window
    // greeting can listen for — it lands right after settle, only here.
    this.runtime.emit('session:new', { agent: this.runtime.name, forced: true, hold, ...(held ? { heldWhenSwitched: true } : {}) });
    if (token && !hold.claimed) this.runtime.endSessionChange(token);
    this.runtime.emit('rotate:request');
    return { queued: false, rotating: true };
  }

  checkpoint(manager) {
    if (this.performing) return false;
    if (!this.active) {
      if (!this.queued || !this.runtime.canArchive()) return false;
      this.active = this.queued;
      this.queued = null;
    }
    if (this.runtime.cfg.side?.collected) {
      this._settle(this.active, false, 'side_collected');
      return true;
    }
    if (this.runtime.washLocked()) {
      this._settle(this.active, false, 'wash_locked');
      return true;
    }
    if (!this.runtime.canArchive()) {
      this.queued = this.active;
      this.active = null;
      return false;
    }
    const request = this.active;
    request.from = sessionNumber(this.runtime);
    this.performing = request;
    this._perform(manager, request);
    return true;
  }

  async _perform(manager, request) {
    let result;
    try {
      result = await this.washSession(manager, this.runtime.name, {
        auto: true,
        rotate: true,
        onProgress: event => {
          const { auto: _auto, ...progress } = event;
          manager.emit('wash', { agent: this.runtime.name, ...progress });
        },
      });
    } catch (error) {
      result = { status: 'skipped', reason: error.washReason || 'wash_failed' };
    }
    if (this.performing === request) this.performing = null;
    if (this.active !== request) return;
    if (result.status === 'busy') {
      this.queued = request;
      this.active = null;
      return;
    }
    if (result.status === 'done' || result.status === 'plain') {
      this._settle(request, true);
      return;
    }
    this._settle(request, false, result.reason || 'wash_failed');
  }

  _settle(request, ok, reason) {
    if (this.active !== request) return;
    this.active = null;
    const currentSession = sessionNumber(this.runtime);
    this.last = {
      at: new Date(this.now()).toISOString(),
      ok,
      from: request.from ?? currentSession,
      to: currentSession,
      waitedMs: Math.max(0, this.now() - Date.parse(request.requestedAt)),
      ...(request.forced ? { forced: true } : {}),
      ...(!ok ? { reason } : {}),
    };
  }

  sessionChanged(changedByOwner = false, from = null) {
    if (this.performing) return;
    if (!changedByOwner) return this.cancel();
    const request = this.active || this.queued;
    if (!request) return;
    this.queued = null;
    this.active = request;
    request.from = from || request.requestedFrom;
    this._settle(request, true);
  }

  cancel() {
    this.queued = null;
    this.active = null;
  }

  status() {
    return {
      lastRotate: this.last,
      rotationStatus: this.active
        ? 'pending_confirmation'
        : this.last && (this.last.ok ? 'verified' : 'failed'),
      rotationWaitMs: this.active
        ? Math.max(0, this.now() - Date.parse(this.active.requestedAt))
        : null,
      rotateQueued: !!this.queued,
    };
  }
}

SessionRotate.greetingHold = greetingHold;
// A dropped session leaves a live side window not knowing it is one: same hold, same greeting.
SessionRotate.greetDroppedSession = (runtime) => {
  if (!runtime.cfg.side || runtime.cfg.side.collected === true) return;
  const hold = greetingHold(runtime.beginSessionChange({ force: true, greeting: true }));
  if (!hold) return;
  runtime.emit('session:new', { agent: runtime.name, forced: true, hold });
  if (!hold.claimed) runtime.endSessionChange(hold.take());
};

module.exports = SessionRotate;
