'use strict';

const path = require('node:path');
const kiroEvent = require('../core/hook-dialects/kiroEvent');
const kiroReply = require('../core/hook-dialects/kiroReply');
const kiroStatePaths = require('./kiroStatePaths');
const KiroHookState = require('./KiroHookState');
const kiroHookCommand = require('./kiroHookCommand');
const kiroHookTimeout = require('./kiroHookTimeout');
const { ACP_PROVIDERS } = require('../acp-providers.mjs');

const PLATFORMS = Object.freeze([]);

function hookFacts() {
  return [{
    key: 'kiro', label: ACP_PROVIDERS.kiro.name, events: kiroEvent.events, postToolUseContext: kiroReply.postToolUseContext,
    stopTranscript: true,
    toolNames: [...new Set(Object.values(kiroEvent.tools).flatMap(tool => tool.names))],
    mcp: false, platforms: PLATFORMS, manifestLimit: null,
  }];
}

function kiroWorkspaceHooks() {
  return { event: kiroEvent, statePaths: kiroStatePaths, HookState: KiroHookState,
    bridge: path.join(__dirname, 'hookBridge.js'), command: kiroHookCommand, timeout: kiroHookTimeout, platforms: PLATFORMS, hookFacts };
}

module.exports = kiroWorkspaceHooks;
