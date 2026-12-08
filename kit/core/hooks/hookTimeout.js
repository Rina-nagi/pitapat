'use strict';

function hookTimeout(hook, eventName) {
  return Math.min((hook.timeout ?? (eventName === 'UserPromptSubmit' ? 30 : 600)) * 1000, 2147483647);
}

module.exports = hookTimeout;
