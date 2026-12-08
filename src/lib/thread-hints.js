'use strict';

const { HINTS } = require('./thread-rules');

function ownPrivateThreadHint(thread, actor) {
  if (!thread || thread.space !== 'private' || !actor || thread.owner !== actor) {
    return null;
  }
  if (thread.status === 'done') return null;
  if (!String(thread.next || '').trim()) return HINTS.tick_private;
  if (thread.status === 'idea') return HINTS.own_private_idea;
  if (thread.status === 'doing') return HINTS.own_private_doing;
  return null;
}

module.exports = { ownPrivateThreadHint };
