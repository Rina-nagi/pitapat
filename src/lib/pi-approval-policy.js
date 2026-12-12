'use strict';

const { CREW_TOOL_NAMES, TODO_TOOL_NAMES, REPLY_ATTACHMENT_TOOL_NAMES, MEMORY_TOOL_NAMES } = require('./McpConfig');

const BackgroundTools = require('../../kit/core/background/BackgroundTools');

const PI_APPROVAL_POLICY = Object.freeze({
  safeTools: Object.freeze(['read', 'grep', 'find', 'ls']),
  safeMcpTools: Object.freeze({
    mousecrew_browser: Object.freeze(['snapshot', 'screenshot', 'state']),
    mousecrew_reply_attachment: REPLY_ATTACHMENT_TOOL_NAMES,
    mousecrew_crew: CREW_TOOL_NAMES,
    mousecrew_todo: TODO_TOOL_NAMES,
    mousecrew_memory: MEMORY_TOOL_NAMES,
    mousecrew_background: BackgroundTools.safeNames,
  }),
});

module.exports = { PI_APPROVAL_POLICY };
