'use strict';

const { createHash } = require('node:crypto');

function conversationScope(window) {
  if (window?.conversationScope) return { ...window.conversationScope };
  const workspaceId = window?.bridged ? window.workspaceIdentity?.id : window?.workspace;
  if (typeof workspaceId !== 'string' || !workspaceId || (window.bridged && !window.bridgedDevice)) return null;
  return { workspaceId, partition: window.bridged
    ? createHash('sha256').update(window.bridgedDevice).digest('hex') : '' };
}

module.exports = conversationScope;
