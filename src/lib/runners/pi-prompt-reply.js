'use strict';

// Pi answers every prompt with the request id copied back, so a rejection is
// attributable by id alone: the turn's own prompt, a command interjection, or a
// queued follow-up. Anything unrecognised (no id, or an id we did not send)
// belongs to nobody and must not touch the turn.

const os = require('node:os');
const { redactSecrets } = require('../start-failure');
const { clipped } = require('./clip');

const REASON_LIMIT = 200;
const HOOK_BLOCKED = '工作区 Hook 拦下了这条消息';
const HOOK_HANDLED_CODE = 'PI_WORKSPACE_HOOK_HANDLED';
const hookHandled = event => event.success === true && event.data?.disposition === 'handled';

function failureReason(error) {
  const text = String(error || 'Pi rejected the prompt before acceptance');
  return clipped(redactSecrets(text.split(/\r\n|\n|\r/)[0].trim() || 'Pi rejected the prompt before acceptance')
    .replaceAll(os.homedir(), '~'), REASON_LIMIT);
}

function interjectionReply(event, pendingCommandInterjections, pendingInterjections) {
  const command = pendingCommandInterjections.has(event.id);
  const index = pendingInterjections.findIndex(entry => entry.id === event.id);
  if (!command && index === -1) return null;
  if (!command && event.success !== false && !hookHandled(event)) return null;
  const text = command ? pendingCommandInterjections.get(event.id) : pendingInterjections[index].text;
  if (command) pendingCommandInterjections.delete(event.id);
  else pendingInterjections.splice(index, 1);
  const identity = command ? { interjectionId: event.id } : {};
  if (event.success === true && !hookHandled(event)) {
    return [{ type: 'interjection:delivered', text, ...identity }];
  }
  return [{
    type: 'interjection:undelivered', text, ...identity,
    reason: clipped(hookHandled(event) ? HOOK_BLOCKED : event.error || 'Pi rejected the prompt before acceptance', 300)
      .replace(/[\r\n]+/g, ' '),
  }];
}

function interjectionEcho(text, pendingInterjections) {
  const index = pendingInterjections.findIndex(entry => entry.text === text);
  if (index === -1) return [];
  pendingInterjections.splice(index, 1);
  return [{ type: 'interjection:delivered', text }];
}

/** A rejection of this turn's own prompt ends the turn; anything else is not ours. */
function turnReply(event, turnPromptId) {
  if (!turnPromptId || event.id !== turnPromptId || (event.success !== false && !hookHandled(event))) return null;
  return [{ type: 'failure', message: failureReason(hookHandled(event) ? HOOK_BLOCKED : event.error) }];
}

function reportPromptWritten(event, written) {
  if (event.success !== true || event.data?.disposition === 'queued') return;
  if (hookHandled(event)) {
    const error = new Error(HOOK_BLOCKED);
    error.code = HOOK_HANDLED_CODE;
    written?.(error);
  } else {
    written?.();
    return [{ type: 'prompt:accepted' }];
  }
}

function isHookHandledError(error) {
  return error instanceof Error && error.code === HOOK_HANDLED_CODE;
}

module.exports = { interjectionReply, interjectionEcho, turnReply, reportPromptWritten, isHookHandledError };
