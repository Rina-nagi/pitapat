const PiWorkspaceHooks = require('./PiWorkspaceHooks');

module.exports = function workspaceHooks(pi) {
  pi.registerFlag('mousecrew-workspace-hooks', {
    description: 'Workspace command-hook snapshot and per-window journal', type: 'string',
  });
  const hooks = new PiWorkspaceHooks(pi);
  const methods = {
    session_start: 'sessionStart', before_agent_start: 'beforeStart', input: 'input',
    tool_call: 'toolCall', tool_result: 'toolResult', message_end: 'messageEnd',
    agent_before_settle: 'beforeSettle', agent_settled: 'settled', session_shutdown: 'sessionShutdown',
  };
  for (const [event, method] of Object.entries(methods)) pi.on(event, (native, ctx) => hooks.handle(method, native, ctx));
};
