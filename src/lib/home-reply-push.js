'use strict';

// home-reply-push.js — the phone push for a reply sounds once, at the home.
// A member whose home is another mousecrew backend does not push for the turns
// the home woke (caller 'dm:home'): the reply is reported home and the home
// pushes when it lands. Everything else (local DMs, Telegram, an external
// home) keeps pushing exactly where it always did.

function createHomeReplyPush({ phonePush, homeBridge, displayName }) {
  const memberMuted = caller => homeBridge?.config?.kind === 'mousecrew' && caller === 'dm:home';
  return {
    afterTurn(agent, caller, text, attachments) {
      if (!phonePush || memberMuted(caller)) return;
      void phonePush.notify('reply', agent, displayName(agent), text, attachments);
    },
    // A reply from a window that lives on another device arrived home: this is
    // the one push. Hand-written pulled windows and local windows stay silent.
    bridgedReply(cfg, content, attachments) {
      if (!phonePush || cfg?.bridged !== true) return;
      void phonePush.notify('reply', cfg.id, displayName(cfg.id), content, attachments);
    },
  };
}

module.exports = { createHomeReplyPush };
