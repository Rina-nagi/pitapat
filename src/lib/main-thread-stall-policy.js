'use strict';

const HEARTBEAT_MS = 250;

function stalledFor(now, heartbeat) {
  return Math.max(0, now - heartbeat - HEARTBEAT_MS);
}

class StallPolicy {
  constructor() {
    this.previousBeat = null;
    this.completedAt = -Infinity;
  }

  begin(now, heartbeat) {
    if (stalledFor(now, heartbeat) < 3000 || heartbeat === this.previousBeat || now - this.completedAt < 60000) return false;
    this.previousBeat = heartbeat;
    return true;
  }

  complete(now) {
    this.completedAt = now;
  }
}

module.exports = { HEARTBEAT_MS, stalledFor, StallPolicy };
