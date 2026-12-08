'use strict';

// home-dm-forward.js — on a member whose home is another mousecrew backend, a
// DM to a home-addressed window files at home first, and the home's own
// delivery road brings it to the mouse (exactly once).
//
// Fail closed: when the home cannot be reached or refuses, the request fails
// and nothing falls back to the local direct path.

const { createHash, randomUUID } = require('node:crypto');
const dmLivesAtHome = require('./dm-lives-at-home');
const { prepareAttachments } = require('./dm-attachments');
const { homeKeyRejected } = require('./home-data-shape');
const { replyReceipt } = require('./HomeDelivered');

// Namespace for the UUIDv5 that names a fixed Telegram line. Never changes.
const TELEGRAM_ID_NAMESPACE = '6f0a3c1e-2b47-5d8a-9c33-1e5c0d7a4b21';

// One Telegram update gets one name forever: the same bot, the same chat and
// the same update_id hash to the same UUID, so the home stores it once.
// The token never takes part.
function telegramClientMessageId({ username, chatId, updateId }) {
  const name = `telegram:${username || ''}:${chatId == null ? '' : String(chatId)}:${String(updateId)}`;
  const bytes = createHash('sha1')
    .update(Buffer.from(TELEGRAM_ID_NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(name)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function createHomeDmForward({ homeBridge, fail = () => {}, humanMessage = () => {} }) {
  const active = () => homeBridge?.config?.kind === 'mousecrew';

  // null = keep the local path; { target } = forward.
  function gate(cfg, { delivery } = {}) {
    if (!dmLivesAtHome(homeBridge?.config?.kind, cfg) || delivery !== undefined) return null;
    const target = cfg.homeIdentity.id;
    return { target };
  }

  async function send(target, message, clientMessageId, source, attachments) {
    const result = await homeBridge.requestData('post', `/api/agent/${encodeURIComponent(target)}/chat`,
      { message, ...(attachments === undefined ? {} : { attachments }),
        ...(clientMessageId ? { clientMessageId } : {}), ...(source ? { source } : {}) });
    // A pulled window answers with the queued dmId. Any other answer (for
    // example a name clash that resolved to a local window over there) means
    // the message did not take the pulled road — treat it as undelivered.
    if (!result || typeof result.dmId !== 'string' || !result.dmId) {
      throw Object.assign(new Error('home_dm_no_id'), { code: 'home_dm_no_id' });
    }
    return result;
  }

  // The route's error response for a failed forward: the home's own 4xx when
  // it answered (except a refused device key, which gets the shared local
  // answer), a 502 when it never did.
  function statusOf(error) {
    const rejected = homeKeyRejected(error);
    if (rejected) return rejected;
    const status = Number.isInteger(error?.statusCode) ? error.statusCode : null;
    if (status === 400 && !error.upstreamError) {
      return { status, body: { error: error.message, code: 'invalid_attachments' } };
    }
    if (status && status >= 400 && status < 500) {
      return { status, body: { error: error.upstreamError || 'home rejected the message', code: 'home_rejected' } };
    }
    return { status: 502, body: { error: 'home unreachable; message not sent', code: 'home_unreachable' } };
  }

  // A reply posted mid-turn rides the same road home as a turn's reply: stored
  // locally as always, then reported. No retry; a failure leaves one visible
  // row in the window.
  function relayReply(cfg, content, suppliedPairId, storeReply) {
    const agent = cfg?.id;
    const target = cfg?.homeIdentity?.id;
    const forwarding = active() && agent && target;
    const replyPairId = typeof suppliedPairId === 'string' && suppliedPairId
      ? suppliedPairId : (forwarding ? randomUUID() : undefined);
    storeReply(replyPairId);
    if (!forwarding) return;
    const receipt = replyReceipt(homeBridge, target, replyPairId);
    Promise.resolve(homeBridge.reportDm(target, content, replyPairId))
      .then(result => { receipt?.(result); homeBridge.recordDmSent(agent); })
      .catch(error => fail(agent, error?.code || 'send_failed'));
  }

  async function file({ id, cfg, message, clientMessageId, source, attachments }) {
    prepareAttachments(attachments);
    const home = await send(cfg?.homeIdentity?.id, message, clientMessageId, source, attachments);
    humanMessage(id);
    return home;
  }

  // The line Telegram handed us: true = this road already took it, so the
  // caller must not save attachments nor reach the runtime; false = the local
  // road, unchanged. Never throws synchronously — the bridge polls in a loop
  // and a throwing listener makes it re-fetch the same update a second later.
  function handleTelegram({ agent, cfg, text, attachments, updateId, chatId, username, send: reply }) {
    const decision = gate(cfg, { attachments });
    if (!decision) return false;
    const clientMessageId = telegramClientMessageId({ username, chatId, updateId });
    file({ id: agent, cfg, message: text, clientMessageId, source: 'telegram', attachments })
      .catch(error => reply(telegramRefusal(error)));
    return true;
  }

  // What Telegram hears when the forward did not happen. Refused (4xx, or an
  // answer without a dmId) and unreachable are different sentences.
  function telegramRefusal(error) {
    if (error?.statusCode === 400 && !error.upstreamError) {
      return '没有收下这条消息：附件数量或大小超过了限制。';
    }
    const rejected = error?.code === 'home_dm_no_id'
      || (Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 500);
    return rejected
      ? '没有收下这条消息：家没有收下。'
      : '没有收下这条消息：家现在连不上，请稍后再发。';
  }

  return { gate, send, statusOf, relayReply, file, handleTelegram, telegramRefusal };
}

module.exports = { createHomeDmForward, telegramClientMessageId };