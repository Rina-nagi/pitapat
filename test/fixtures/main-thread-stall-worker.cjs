'use strict';

const fs = require('node:fs');
const path = require('node:path');
const inspector = require('node:inspector');
const { workerData } = require('node:worker_threads');
const { fault, directory } = workerData;
const trace = value => fs.appendFileSync(path.join(directory, 'inspector-trace.jsonl'), JSON.stringify(value) + '\n');
const { StallPolicy } = require('../../src/lib/main-thread-stall-policy');
const complete = StallPolicy.prototype.complete;
StallPolicy.prototype.complete = function (at) {
  trace({ method: 'capture-complete', at });
  return complete.call(this, at);
};
const Session = inspector.Session;
inspector.Session = class extends Session {
  connectToMainThread() {
    if (fault === 'connect') throw new Error('injected connect');
    return super.connectToMainThread();
  }
  once(event, listener) {
    if (event !== 'Debugger.paused') return super.once(event, listener);
    return super.once(event, value => {
      trace({ method: 'paused', at: Date.now() });
      if (fault === 'paused') {
        const now = Date.now;
        Date.now = () => { Date.now = now; throw new Error('injected paused'); };
      }
      if (fault === 'frames') value.params.callFrames = [{ get location() { throw new Error('injected frames'); } }];
      return listener(value);
    });
  }
  post(method, callback) {
    trace({ method, at: Date.now() });
    if (fault === 'crash' && method === 'Debugger.disable') throw new Error('crash must be uncaught below');
    if (fault === method) { callback(new Error(`injected ${method}`)); return; }
    return super.post(method, callback);
  }
  disconnect() {
    trace({ method: 'disconnect', at: Date.now() });
    super.disconnect();
    if (fault === 'crash') process.exit(9);
  }
};
require('../../src/lib/main-thread-stall-worker');
fs.writeFileSync(path.join(directory, 'worker-ready'), 'ready');
