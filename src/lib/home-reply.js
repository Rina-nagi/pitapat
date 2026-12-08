'use strict';

// home-reply.js — when the home is another mousecrew backend, a turn woken by
// the home (caller 'group:bridge' / 'dm:home') sends its reply back home under
// the window's own home address: group rounds to the home group, DM rounds to
// the window's DM thread there. The local conversation keeps its copy as
// before; nothing else (Telegram, phone push) changes.
//
// The one-hop marker rides the home's `reDispatch` flag: a turn woken by a
// human or system message may call others in its reply; a turn woken only by
// mice replies may not. What woke the turn is exactly the batch HomeDelivery
// started it with: the delivery layer hands that batch's roles over at the
// turn's start (onGroupStart), kept per window; an interjected batch joining a
// running turn never re-marks it. An interjection the running turn did not take
// (Claude's followup, pi's run after the settle) earns its own followup turn
// instead: the batch's roles wait in a per-window queue (onGroupInterject),
// handed over only when the followup turn itself takes the batch — a batch the
// running turn absorbed mid-turn queues nothing — and that followup's report
// shifts exactly one, never the running turn's batch, never a made-up one (a
// followup with nothing queued is wake_unknown).
// A group turn with no batch on record did not come through the delivery layer,
// so its reply is not sent home at all — sending it with a made-up marker could
// spend a wake it never earned. The same goes for a batch whose roles cannot
// all be read: an unknown source is not evidence of a human, so the reply is
// not sent either.

const { randomUUID } = require('node:crypto');
const { isSilentGroupReply } = require('./group-reply');
const { encodeReplyAttachments } = require('./home-dm-attachments');
const { replyReceipt } = require('./HomeDelivered');

// The roles a home message can carry: a human, the system, or a mouse.
const KNOWN_ROLES = new Set(['user', 'system', 'assistant']);

// The one visible row a failed send-home leaves, shared with the mid-turn
// relay so both roads read the same.
function noteHomeSendFailure({ manager, say = () => {}, agent, code }) {
  say('warn', `回话没送回家：${code}`, { agent });
  manager.emit('flow', { agent, showInConversation: true, turn: false, kind: 'progress',
    text: `这句没送回家：${code}`, ts: new Date().toISOString() });
}

function createHomeReply({ manager, homeBridge, say = () => {} }) {
  const active = () => homeBridge?.config?.kind === 'mousecrew';
  const wake = new Map(); // window id -> roles of the batch that woke its current turn
  const interjected = new Map(); // window id -> FIFO of interjected batches' roles (followup turns)

  // Bound late: the delivery layer lives inside the bridge, which is assembled
  // before this module (the same pattern as the side router).
  if (homeBridge?.delivery) {
    homeBridge.delivery.onGroupStart = (windowId, roles) => {
      if (active()) wake.set(windowId, roles);
    };
    homeBridge.delivery.onGroupInterject = (windowId, roles) => {
      if (!active()) return;
      const queue = interjected.get(windowId) || [];
      queue.push(roles);
      interjected.set(windowId, queue);
    };
  }

  function fail(agent, code) {
    noteHomeSendFailure({ manager, say, agent, code });
  }

  function report(agent, { text, caller, followup = false, attachments }) {
    if (!active()) return;
    if (caller !== 'group:bridge' && caller !== 'dm:home') return;
    // The batch is consumed even when nothing ends up being sent (empty or
    // silent reply), so a later turn never inherits this turn's marker. A
    // followup turn draws on the interjected queue, never on the running
    // turn's batch.
    let roles;
    if (caller === 'group:bridge' && followup) {
      const queue = interjected.get(agent);
      roles = queue?.length ? queue.shift() : undefined;
      if (queue && !queue.length) interjected.delete(agent);
    } else if (caller === 'group:bridge') {
      roles = wake.get(agent);
      wake.delete(agent);
    }
    const content = String(text || '');
    if (!content.trim() && !(caller === 'dm:home' && attachments?.length)) return;
    if (caller === 'group:bridge' && isSilentGroupReply(content)) return;
    const address = manager.get(agent)?.homeIdentity?.id;
    if (!address) {
      say('warn', '这一轮有家里来的来源，但窗口没有家里地址，回话没送', { agent });
      return;
    }
    let work, receipt;
    let replyPairId;
    if (caller === 'dm:home') {
      replyPairId = randomUUID();
      receipt = replyReceipt(homeBridge, address, replyPairId);
      try {
        work = homeBridge.reportDm(address, content, replyPairId,
          encodeReplyAttachments(manager.get(agent), attachments));
      } catch (error) {
        fail(agent, error?.code || 'send_failed');
        return replyPairId;
      }
    } else {
      // The marker is computed only from a batch whose every source is a known
      // role. Any unreadable or unrecognized role makes the whole batch unknown:
      // never guess — do not send, log, and leave the wake_unknown row, exactly
      // like a turn with no batch on record.
      if (!Array.isArray(roles) || roles.length === 0
        || roles.some(role => !KNOWN_ROLES.has(role))) {
        fail(agent, 'wake_unknown');
        return;
      }
      const reDispatch = roles.some(role => role !== 'assistant');
      work = homeBridge.reportGroup(address, content, reDispatch);
    }
    Promise.resolve(work).then(result => {
      if (caller === 'dm:home') { receipt?.(result); homeBridge.recordDmSent(agent); }
    }).catch(error => fail(agent, error?.code || 'send_failed'));
    return replyPairId;
  }

  return { report };
}

module.exports = { createHomeReply, noteHomeSendFailure };
