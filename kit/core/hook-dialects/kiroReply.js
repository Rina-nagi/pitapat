'use strict';

function kiroReply(eventName, result) {
  if (result.decision === 'block') {
    if (eventName === 'Stop') return { code: 0, stdout: JSON.stringify({ decision: 'block', reason: result.reason }), stderr: '' };
    return { code: 2, stdout: '', stderr: result.reason };
  }
  const context = eventName === 'PostToolUse' && !kiroReply.postToolUseContext ? '' : result.context;
  return { code: 0, stdout: context, stderr: '' };
}

Object.defineProperty(kiroReply, 'postToolUseContext', { value: false, enumerable: true });
module.exports = kiroReply;
