'use strict';

const { capabilitiesFor } = require('./runner-capabilities');
const { isHookHandledError } = require('./runners/pi-prompt-reply');

const CALLER = 'self-wake';

class PiBackgroundWake {
  constructor(runtime, { deliver } = {}) {
    this.runtime = runtime;
    this.deliver = deliver || ((text, opts) => runtime.send(text, opts));
    this.pending = new Map();
    this.holding = new Set();
    this.read = new Set();
  }

  finished(signal) {
    const skip = this.wakeSkipReason(signal);
    const status = signal.status || 'completed';
    this.runtime._say?.('info', `background task ${signal.taskId || '(no id)'} finished: ${status}; `
      + (skip ? `wake not queued because ${skip}` : 'wake queued'));
    if (!this._queues() || !signal.taskId || signal.processGone) return;
    this.pending.set(signal.taskId, {
      id: signal.taskId,
      label: signal.description || '',
      status: signal.status || 'completed',
      logPath: signal.outputFile || null,
      process: this.runtime.proc,
    });
    this._wake();
  }

  wakeSkipReason(signal) {
    if (!this.runtime || this.runtime._destroyed) return 'the window was torn down';
    if (!this._queues()) return 'this runner does not queue wake turns';
    if (!signal.taskId) return 'the signal carried no task id';
    if (signal.processGone) return 'the brain process was already gone';
    if (this.queued()) return 'a wake is already queued';
    if (this.runtime._stopping) return 'the window is stopping';
    return null;
  }

  observed(taskId) {
    if (!this._queues()) return;
    this.pending.delete(taskId);
    if (this.holding.has(taskId)) this.read.add(taskId);
  }

  queued() {
    return this.runtime.queue.some(job => job.opts.piBackgroundWake === this);
  }

  active() {
    return this.queued() || this.runtime.currentJob?.opts.piBackgroundWake === this;
  }

  _queues() {
    return this.runtime && !this.runtime._destroyed
      && capabilitiesFor(this.runtime.cfg.runner).backgroundWake === 'queue';
  }

  _wake() {
    if (!this.pending.size || this.queued() || !this._queues() || this.runtime._stopping) return;
    const batch = [];
    let written = 'unconfirmed';
    const sending = this.deliver(this._text([...this.pending.values()]), {
      source: 'background', caller: CALLER, showReply: true, piBackgroundWake: this,
      announceWhenWritten: true,
      freshness: () => (this.pending.size ? null : { skip: true, reason: 'every finished task has been read' }),
      composeMessage: () => {
        for (const task of this.pending.values()) { batch.push(task); this.holding.add(task.id); }
        this.pending.clear();
        return this._text(batch);
      },
      onPromptWritten: (...args) => {
        const error = args.length > 1 ? args[1] : args[0];
        written = error && !isHookHandledError(error) ? 'refused' : 'written';
      },
    });
    sending.then(
      () => this._settle(batch, written === 'refused'),
      () => this._settle(batch, written !== 'written'),
    );
  }

  _settle(batch, unwritten) {
    if (!batch.length) return;
    for (const task of batch) {
      this.holding.delete(task.id);
      const read = this.read.delete(task.id);
      if (unwritten && !read && !this.pending.has(task.id)) this.pending.set(task.id, task);
    }
    if (unwritten && !this.runtime._stopping) this._wake();
  }

  _text(tasks) {
    const restarted = tasks.filter(task => task.process !== this.runtime.proc);
    return [
      'Background tasks finished:',
      ...tasks.map(task => this._line(task, restarted.includes(task))),
      restarted.length
        ? 'Read their final output (with background_output, or from the log file above when it no longer has the task), then keep working on the task they belong to; report to the user only when that task is done, blocked, or needs their decision.'
        : 'Read their final output with background_output, then keep working on the task they belong to; report to the user only when that task is done, blocked, or needs their decision.',
    ].join('\n');
  }

  _line(task, restarted) {
    const line = `${task.id} (${task.label || 'unlabelled'}): ${task.status}`;
    if (!restarted) return line;
    return task.logPath
      ? `${line} — ended before a process restart, so background_output no longer has it; its log is ${task.logPath}`
      : `${line} — ended before a process restart, so background_output no longer has it`;
  }
}

module.exports = PiBackgroundWake;