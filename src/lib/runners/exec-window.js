'use strict';

// exec never opens, changes or inherits as a brain: its section just travels with the
// template row the way it always has, and nothing asks it to be a brain. It still says so
// itself instead of someone else naming it.

module.exports = Object.freeze({
  keys: [],
  request() { return {}; },
  row(source) {
    return source.exec === undefined ? {} : { exec: source.exec };
  },
  brain() {
    return { runner: 'exec', provider: null, model: null };
  },
  seat() { return {}; },
  modelPatch() { return {}; },
  modelFailure(row) { return { key: [row.runner, row.model], label: null, truncated: null }; },
  restore() { return {}; },
});