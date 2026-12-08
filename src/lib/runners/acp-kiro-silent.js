'use strict';

module.exports = [
  { type: '_kiro.dev/commands/available', why: 'commands are not exposed by this runner' },
  { type: '_kiro.dev/subagent/list_update', why: 'subagents are not exposed by this runner' },
  { type: '_kiro.dev/mcp/server_initialized', why: 'MCP initialization receipt' },
  { type: '_kiro.dev/session/update', why: 'tool chunks are carried by session/update' },
];
