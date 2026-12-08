'use strict';

const { clipped } = require('./clip');

function approvalSignal(event, servers, policy, config, runtime, name) {
  const { toolCall, options } = event.params;
  const own = runtime.permission(event.params, servers, config);
  const server = own.identity?.serverName;
  const tool = own.tool || toolCall.title || name;
  return {
    type: 'approval', requestId: event.id, tool,
    title: clipped(toolCall.title || tool, 160), input: clipped(toolCall.rawInput ?? {}, 1000),
    source: server ? 'mcp' : 'builtin', ...(server ? { server } : {}),
    instantAllow: (servers.some(item => item.name === server)
      && (policy?.safeMcpTools[server] || []).includes(tool)) || own.instantAllow === true,
    protocol: { options },
  };
}

function approvalResponse(approval, decision, name) {
  let outcome = { outcome: 'cancelled' };
  if (decision !== 'cancelled') {
    const kind = decision === 'allow' || decision === 'allow_session' ? 'allow_once' : 'reject_once';
    const option = approval.protocol.options.find(item => item.kind === kind);
    if (!option) throw new Error(`${name} permission has no ${kind} option`);
    outcome = { outcome: 'selected', optionId: option.optionId };
  }
  return { jsonrpc: '2.0', id: approval.requestId, result: { outcome } };
}

module.exports = { approvalSignal, approvalResponse };
