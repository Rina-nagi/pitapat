'use strict';

const crypto = require('node:crypto');
const { MIN_WAIT_MS } = require('./acp-cooldown');

const TOTAL_WAIT_MS = 30 * 60_000;
const CONTINUATION = '上一轮被限流打断了，请接着刚才那件事做，不要从头重复已经完成的操作。';

function clock(time) {
  const at = new Date(time);
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

class AcpPromptRetry {
  constructor(runner) {
    this.runner = runner;
    this.attempt = 0;
    this.waited = 0;
    this.limited = false;
    this.timer = null;
    this.waiting = false;
    this.sawModel = false;
    this.changed = () => queueMicrotask(() => {
      if (this.waiting && this.runner.retry === this) this.refresh();
    });
  }

  begin(send, human) {
    if (human || !this.runner.cooldown?.remaining()) return send();
    this.waiting = true;
    this.waitingAt = Date.now();
    queueMicrotask(() => {
      if (this.runner.retry !== this) return;
      this.waiting = false;
      if (!this.runner.cooldown.remaining()) { send(); return; }
      this.emit(this.wait(send));
    });
  }

  sent(text, images) {
    this.prompt = { text, images };
    this.sawModel = false;
  }

  received(signals) {
    if (!signals.some(signal => ['delta', 'thinking', 'tool'].includes(signal.type))) return;
    this.sawModel = true;
    this.runner.cooldown?.clear();
  }

  schedule() {
    this.runner.cooldown.refuse();
    this.limited = false;
    if (this.runner.cooldown.remaining() > TOTAL_WAIT_MS - this.waited) return null;
    this.attempt++;
    const next = this.sawModel ? { text: CONTINUATION, images: undefined } : this.prompt;
    this.flowId = `retry-${this.runner.promptId}`;
    return this.wait(() => {
      this.runner.promptId = this.runner.sendPrompt(next.text, next.images);
    });
  }

  wait(send) {
    this.pendingSend = send;
    this.waiting = true;
    this.waitingAt = Date.now();
    this.startedAt ??= this.waitingAt;
    this.flowId ??= `retry-${crypto.randomUUID()}`;
    this.runner.cooldown.on('change', this.changed);
    return this.arm();
  }

  arm() {
    const delay = Math.max(1, this.runner.cooldown.remaining());
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.runner.retry !== this) return;
      if (this.runner.cooldown.remaining()) { this.refresh(); return; }
      const send = this.pendingSend;
      this.stopWaiting();
      try { send(); }
      catch (error) {
        for (const signal of this.runner.promptResponse({ id: this.runner.promptId, error })) this.emit(signal);
      }
    }, delay);
    this.timer.unref?.();
    const reason = this.runner.runtime.rateLimitReason;
    return { type: 'flow', id: this.flowId, kind: 'retry', activity: true,
      attempt: this.attempt, maxAttempts: TOTAL_WAIT_MS / MIN_WAIT_MS, waitMs: delay,
      text: `${this.runner.description.name} 限流了${reason ? `，${reason}。` : '。'}${clock(Date.now() + delay)} 自动再试。` };
  }

  refresh() {
    const elapsed = this.waited + Date.now() - this.waitingAt;
    if (this.runner.cooldown.remaining() > TOTAL_WAIT_MS - elapsed) {
      this.stopWaiting();
      const signals = this.runner.promptResponse({ id: this.runner.promptId, rateLimited: true,
        error: { message: this.failureMessage() } });
      for (const signal of signals) this.emit(signal);
      return;
    }
    this.emit(this.arm());
  }

  failureMessage() {
    return `${this.runner.description.name} 一直限流，${clock(this.runner.cooldown.until)} 以后再叫它。`;
  }

  emit(signal) { this.runner.onSignal(this.runner.proc, signal); }

  stopWaiting() {
    if (this.waiting) this.waited += Math.max(0, Date.now() - this.waitingAt);
    this.waiting = false;
    clearTimeout(this.timer);
    this.timer = null;
    this.pendingSend = null;
    this.runner.cooldown?.off('change', this.changed);
  }

  dispose() { this.stopWaiting(); }
}

module.exports = AcpPromptRetry;
