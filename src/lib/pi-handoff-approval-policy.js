'use strict';

const SAFE_CREW_TOOLS = Object.freeze([
  'thread_list', 'thread_show', 'thread_new', 'thread_log', 'order_show',
]);
const SAFE_READ_TOOLS = Object.freeze(['read', 'grep', 'find', 'ls']);
const SAFE_MEMORY_TOOLS = Object.freeze(['memory_search']);

const WORK_APPROVAL_POLICY = Object.freeze({
  safeTools: SAFE_READ_TOOLS,
  safeMcpTools: Object.freeze({ mousecrew_crew: SAFE_CREW_TOOLS, mousecrew_memory: SAFE_MEMORY_TOOLS }),
});
const READ_ONLY_APPROVAL_POLICY = Object.freeze({
  safeTools: SAFE_READ_TOOLS,
  safeMcpTools: Object.freeze({ mousecrew_memory: SAFE_MEMORY_TOOLS }),
});

module.exports = { WORK_APPROVAL_POLICY, READ_ONLY_APPROVAL_POLICY };
