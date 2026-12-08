'use strict';

const hookTimeout = require('../core/hooks/hookTimeout');

function kiroHookTimeout(supported, event) {
  return supported.reduce((maximum, entry) => entry.event === event
    ? Math.max(maximum, hookTimeout(entry.hook, event)) : maximum, 0);
}

module.exports = kiroHookTimeout;
