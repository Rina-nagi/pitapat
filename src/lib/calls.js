'use strict';

const crypto = require('node:crypto');
const { callAvailability } = require('./agent-status');
const { CallTickets } = require('./call-tickets');
const CallSession = require('./call-session');
const { createSay } = require('./logbook');

const IN_CALL = '这扇窗口正在通话';
const GONE = '走开超过 5 分钟，已自动挂断。';
const REMOVED = '窗口被删了，这通电话收掉了。';
const SWITCHED = '窗口换了会话，这通电话收掉了。';
const SHUTDOWN = '后台关了，这通电话收掉了。';
const BUSY = { status: 409, body: { error: IN_CALL, code: 'call_busy' } };
const GONE_REPLY = { status: 410, body: { error: GONE, code: 'call_gone' } };

// 一扇窗口同一时间一通：换票时拒一次，握手那一刻占位再守一次。
// 连接断了的那通还占着窗口，原来那头报上这通的编号接回；不说接回的新拨收掉它另开一通。
class Calls {
  constructor({ manager, voice, windows, logbook, tickets = new CallTickets() }) {
    this.manager = manager;
    this.voice = voice;
    this.windows = windows;
    this.logbook = logbook;
    this.tickets = tickets;
    this.say = createSay({ logbook, kind: 'call' });
    this.live = new Map();
    manager.on('agent:removed', ({ agent }) => this.end(agent, REMOVED));
    manager.on('session:change', ({ agent }) => this.end(agent, SWITCHED));
    manager.setMaxListeners(manager.getMaxListeners() + 1);
    manager.on('manager:destroy', () => { for (const window of [...this.live.keys()]) this.end(window, SHUTDOWN); });
  }

  unavailable(window) {
    const cfg = this.manager.get(window);
    if (!cfg) return { status: 404, body: { error: '找不到这扇窗口', code: 'call_window_missing' } };
    const { canCall, callUnavailable } = callAvailability(cfg);
    if (!canCall) return { status: 409, body: { error: callUnavailable, code: 'call_unavailable' } };
    return null;
  }

  // 后台还当连着的那条，先现探一次：手机锁屏后连接可能早死了却没发 close。
  async settle(window) {
    const held = this.live.get(window);
    if (!(held instanceof CallSession) || held.away) return;
    if (await held.probe()) return;
    if (this.live.get(window) === held && !held.away) held.drop();
  }

  refusal(window, resume) {
    const held = this.live.get(window);
    const session = held instanceof CallSession ? held : held?.session;
    if (resume && session?.id !== resume) return GONE_REPLY;
    if (held instanceof CallSession && held.away) return null;
    return held ? BUSY : null;
  }

  async issue(window, resume = null) {
    const unavailable = this.unavailable(window);
    if (unavailable) return unavailable;
    await this.settle(window);
    const refused = this.refusal(window, resume);
    if (refused) return refused;
    return { status: 200, body: this.tickets.issue(window, resume ? this.live.get(window) : null) };
  }

  admit(ticket, window) {
    const held = this.tickets.redeem(ticket, window);
    if (!held) return { status: 401 };
    const refused = this.unavailable(window) || this.refusal(window, held.resume?.id ?? null);
    if (refused) return refused;
    const stale = this.live.get(window);
    if (stale && !held.resume) stale.close();
    const reservation = { window, session: held.resume };
    this.live.set(window, reservation);
    return { status: 101, reservation };
  }

  release(reservation) {
    if (this.live.get(reservation.window) !== reservation) return;
    if (reservation.session && !reservation.session.closed) this.live.set(reservation.window, reservation.session);
    else this.live.delete(reservation.window);
  }

  attach(reservation, socket) {
    const { window, session } = reservation;
    if (this.live.get(window) !== reservation || session?.closed) {
      socket.close(1000);
      return;
    }
    if (session) {
      this.live.set(window, session);
      session.resume(socket);
      return;
    }
    this.open(window, socket);
  }

  open(window, socket) {
    const session = new CallSession({
      id: crypto.randomUUID(), window, config: () => this.manager.get(window), voice: this.voice,
      windows: this.windows(), socket, say: this.say,
      latencySay: createSay({ logbook: this.logbook, agent: window, kind: 'call-latency' }),
      onClosed: closed => {
        const held = this.live.get(window);
        if (held === closed || held?.session === closed) this.live.delete(window);
      },
    });
    this.live.set(window, session);
    session.start().catch(error => {
      this.say('error', `通话 ${session.id} 起不来：${error.message}`);
      session.close('这通电话没接起来。');
    });
  }

  end(window, message) {
    const held = this.live.get(window);
    const session = held instanceof CallSession ? held : held?.session;
    if (session) session.close(message);
    else if (held) this.live.delete(window);
  }
}

module.exports = Calls;
