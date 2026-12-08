'use strict';

const { performance } = require('node:perf_hooks');
const { createHook, executionAsyncId } = require('node:async_hooks');

class WindowProcessWait {
  constructor(limit, parent) {
    this.controller = new AbortController();
    this.signal = AbortSignal.any([parent, this.controller.signal]);
    this.deadline = performance.now() + limit;
    this.busy = 0;
    this.running = new Map();
    const initial = executionAsyncId();
    this.enter(initial);
    this.hook = createHook({ before: id => this.enter(id), after: id => this.leave(id) });
    this.hook.enable();
    // 首次同步栈也要扣掉；微任务只结束登记，不推迟调用方的首次读表。
    queueMicrotask(() => this.leave(initial));
    this.stopped = new Promise(resolve => {
      this.onAbort = () => { clearTimeout(this.timer); this.hook.disable(); resolve(); };
      this.signal.addEventListener('abort', this.onAbort, { once: true });
      if (this.signal.aborted) this.onAbort();
    });
    this.check();
  }

  enter(id) {
    if (!this.running.size) this.busyAt = performance.now();
    this.running.set(id, (this.running.get(id) || 0) + 1);
  }

  leave(id) {
    const depth = this.running.get(id);
    if (!depth) return;
    if (depth > 1) this.running.set(id, depth - 1);
    else this.running.delete(id);
    if (!this.running.size) this.busy += performance.now() - this.busyAt;
  }

  check() {
    if (this.signal.aborted) return;
    const now = performance.now();
    const busy = this.busy + (this.running.size ? now - this.busyAt : 0);
    const remaining = this.deadline - now + busy;
    if (remaining <= 0) {
      this.controller.abort(new Error('收尾已到限时'));
      return;
    }
    this.timer = setTimeout(() => this.check(), Math.min(remaining, 50));
  }

  close() {
    this.hook.disable();
    clearTimeout(this.timer);
    this.signal.removeEventListener('abort', this.onAbort);
  }
}

module.exports = WindowProcessWait;
