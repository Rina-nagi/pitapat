'use strict';

const { performance } = require('node:perf_hooks');

class RetractTiming {
  constructor(say, agent, messageId, operation) {
    this.say = say;
    this.agent = agent;
    this.messageId = Number.isSafeInteger(messageId) ? messageId : null;
    this.operation = operation;
    this.started = performance.now();
    this.current = null;
    this.phases = { stopMs: null, exitMs: null, pipeCloseMs: null,
      readMs: null, sessionMs: null, databaseMs: null, tracesMs: null };
  }

  measure(name, action) {
    const parent = this.current;
    const measurement = { started: performance.now(), childrenMs: 0 };
    this.current = measurement;
    try { return action(); }
    finally {
      const elapsed = performance.now() - measurement.started;
      this.add(name, elapsed - measurement.childrenMs);
      if (parent) parent.childrenMs += elapsed;
      this.current = parent;
    }
  }

  add(name, elapsed) {
    this.phases[name] = (this.phases[name] ?? 0) + elapsed;
  }

  async stop(action) {
    const started = performance.now();
    try { Object.assign(this.phases, await action()); }
    catch (error) { Object.assign(this.phases, error.retractTiming); throw error; }
    finally { this.add('stopMs', performance.now() - started); }
  }

  finish(error) {
    const phases = Object.fromEntries(Object.entries(this.phases).map(([name, value]) =>
      [name, value === null ? null : Math.round(value)]));
    try {
      this.say(error ? 'warn' : 'info', JSON.stringify({ event: 'timing', operation: this.operation,
        messageId: this.messageId, ok: !error, code: error?.code || null, ...phases,
        totalMs: Math.round(performance.now() - this.started) }), { agent: this.agent });
    } catch { /* the book is gone */ }
  }
}

module.exports = RetractTiming;
