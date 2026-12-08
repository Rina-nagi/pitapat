'use strict';

// pi's agent_start / agent_settled name no prompt. Only a prompt's own response
// does: 'started' comes out right before the run that prompt starts, 'queued' means
// the prompt joined the run already going. So when pi answers 'started' to some
// other prompt (an interjection it held past the last settle), the next run is that
// prompt's, not the turn's send.
//
// A run that starts while the send is still unanswered is not the send's either:
// pi answers 'started' before the run a prompt starts. A run no prompt was
// answered for (an extension message sent with triggerTurn can start one) names
// no prompt at all.
//
// While the send still waits — unanswered, or queued into that run with its own
// message not yet inside it — such a run's words and its settle are not the send's:
// they are dropped, and whatever else it reports is marked as outside any turn: its
// model calls and a compaction it runs land on no turn, and a tool it asks to run
// gets none of the waiting turn's free answers. Once the send's message turns up
// inside the run, the run is the send's and only what follows counts as its reply.
// With no send waiting the run passes through untouched: the backend already gave
// the interjection its own turn. A run this
// window aborted still ends the waiting send, with none of the other run's words:
// pi keeps a queued prompt queued through an abort, so waiting for the send's own
// settle would wait for nothing. A prompt's response belongs to that prompt, never
// to a run, so it always passes (a send the hook blocks fails).
//
// pi can start the next run before the last one's settle comes out: an extension
// that holds agent_settled keeps the old run settling while the new one runs. So
// runs are kept in the order they started and a settle closes the oldest (once it
// can tell, below), and a run already going when the send is written is never the
// send's: its settle ends nothing, even after the send's own run has started. Once
// that run has started, the turn's words are its: it starts without what the older
// run left behind, and the older run's late settle touches none of them.
//
// The other way round — the older run is the one whose words still go to a turn
// (the send's own, or the run the backend gave an interjection) and pi starts
// another prompt's run while it settles — the newer run's events are held, not
// passed: the older run is past its last word, so everything that comes meanwhile
// is the newer run's. They come out, in order, right after the older run's settle
// has ended its turn, so the backend sees that run start as it would after the
// settle and answers it in a turn of its own.
//
// pi lets a run's settle out once that run's agent_settled handlers are done, so
// two open runs can settle in either order, and agent_settled names neither. Two
// things tell them apart: a newer run starts only once the older one is settling,
// so the older one says nothing more; and a run ends its last go with agent_end
// before it starts settling. A settle that comes while every newer run is still
// going is the oldest run's. One that comes after a newer run's agent_end could be
// either, so it waits, the older run not ended: until that newer run goes on again
// (the settle was the older run's), or until as many settles have come as there
// are runs that could have settled (they all have, and close oldest first).
//
// A run is counted from its prompt's 'started', not from agent_start: pi emits
// agent_start again each time one run goes on (a Stop hook that blocks, a retry,
// a compaction), and agent_settled once. Only a run no prompt was answered for
// is counted from its agent_start, and only when no run is open; one such run
// starting while the last run is still settling looks like that run going on.
//
// An interjection pi has not answered yet is still inside its input hook; pi owes
// it a run once it answers, so the backend's wait for that run is counted from the
// answer, not from the settle.

const { userMessageText } = require('./claude-text');
const { interjectionEcho } = require('./pi-prompt-reply');

const FOREIGN_DROPS = new Set(['delta', 'text:end', 'thinking', 'tool', 'flow', 'done', 'failure']);
const TAKEN = new Set(['started', 'queued']);

class PiRunOwner {
  constructor() { this.reset(); }

  reset() {
    this.send = null; // null | 'sent' | 'started' | 'queued'
    this.text = null;
    this.open = []; // runs started and not settled yet, oldest first
    this.settles = []; // settles not yet known to be the oldest run's
    this.abortSent = false;
  }

  wrote(text) {
    this.send = 'sent';
    this.text = text;
    for (const run of this.open) run.foreign = true;
  }

  aborted() { this.abortSent = true; }

  translate(runner, event, translate) {
    if (event.type === 'agent_start' && !this.open.length) this.open.push({ foreign: this.send === 'sent' });
    if (event.type === 'agent_settled') {
      this.settles.push(translate);
      return this._settle(runner);
    }
    const newest = this.open.at(-1);
    if (newest && (event.type === 'agent_start' || event.type === 'agent_end')) newest.ended = event.type === 'agent_end';
    const settled = event.type === 'agent_start' ? this._settle(runner) : [];
    const run = this.open.at(-1);
    if (run?.held && event.type !== 'response') {
      run.held.push({ event, translate });
      return settled;
    }
    return [...settled, ...this._passed(runner, run, event, translate)];
  }

  _settle(runner) {
    const signals = [];
    while (this.settles.length > this.open.slice(1).filter(run => run.ended).length) {
      signals.push(...this._settled(runner, this.settles.shift()), ...this._release(runner));
    }
    return signals;
  }

  _passed(runner, run, event, translate) {
    const waiting = this._waiting(run);
    if (waiting && event.type === 'message_start' && event.message?.role === 'user') {
      return this._userInForeignRun(runner, run, userMessageText(event.message.content));
    }
    this._answered(runner, event);
    const signals = translate();
    return waiting && event.type !== 'response' ? dropForeign(signals) : signals;
  }

  _settled(runner, translate) {
    const run = this.open.shift();
    const waiting = this._waiting(run);
    const theirs = !!run?.foreign && this.send !== null;
    const abortEnds = waiting && this.abortSent;
    if (!theirs || abortEnds) this.send = null;
    this.abortSent = false;
    if (theirs && !abortEnds && this.open.length) return [notTheSends()];
    const signals = translate();
    if (!theirs) return signals;
    const end = abortEnds && signals.find(signal => signal.type === 'done' || signal.type === 'failure');
    if (end) return [...dropForeign(signals), end.type === 'done' ? { ...end, text: '', cost: 0 } : end];
    return [...dropForeign(signals), notTheSends()];
  }

  _release(runner) {
    const run = this.open[0];
    if (!run?.held) return [];
    const held = run.held;
    run.held = null;
    return held.flatMap(({ event, translate }) => this._passed(runner, run, event, translate));
  }

  _waiting(run) {
    return !!run?.foreign && (this.send === 'sent' || this.send === 'queued');
  }

  _behind() {
    const newest = this.open.at(-1);
    return !!newest && (!!newest.held || !this._waiting(newest));
  }

  _answered(runner, event) {
    if (event.type !== 'response' || event.command !== 'prompt') return;
    const disposition = event.success === true ? event.data?.disposition : null;
    const own = event.id === runner.turnPromptId && this.send === 'sent';
    if (disposition === 'started') {
      if (own && this.open.some(open => open.foreign)) freshTurn(runner);
      this.open.push({ foreign: !own, held: this._behind() ? [] : null });
    }
    if (own) {
      this.send = TAKEN.has(disposition) ? disposition : null;
    } else if (event.id !== runner.turnPromptId) {
      const held = runner.pendingInterjections.find(entry => entry.id === event.id);
      if (held && TAKEN.has(disposition)) held.answeredAt = Date.now();
    }
  }

  _userInForeignRun(runner, run, text) {
    if (text !== this.text) return interjectionEcho(text, runner.pendingInterjections);
    run.foreign = false;
    runner.turnOpenerDelivered = true;
    freshTurn(runner);
    return [];
  }

  interjectionWaitLeft(runner, now, wait) {
    let left = 0;
    for (const entry of runner.pendingInterjections) {
      if (!Number.isFinite(entry.answeredAt)) return wait;
      left = Math.max(left, entry.answeredAt + wait - now);
    }
    return left;
  }
}

function notTheSends() {
  return { type: 'log', message: 'pi settled a run the waiting message did not start; not counted as its reply' };
}

function freshTurn(runner) {
  runner.turnText = [];
  runner.turnCost = 0;
  runner.turnFailure = null;
  runner.turnTruncated = false;
}

function dropForeign(signals) {
  return signals.filter(signal => !FOREIGN_DROPS.has(signal.type))
    .map(signal => ({ ...signal, outsideTurn: true }));
}

module.exports = PiRunOwner;
