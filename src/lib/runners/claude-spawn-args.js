'use strict';

const { buildClaudeSystemPrompt } = require('./system-prompt');

function spawnArgsHeader(runner, forkSessionId, sessionId, nextSessionId, processAccess, handoffPrewrite) {
  const systemPrompt = buildClaudeSystemPrompt(runner.cfg);
  const args = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--replay-user-messages',
  ];
  const taskTools = runner.cfg.todoMcp ? 'TaskCreate,TaskGet,TaskList,TaskUpdate,' : '';
  args.push('--disallowedTools', `${taskTools}Workflow,ScheduleWakeup,ListAgents`);
  if ((runner.cfg.permissions || 'ask') === 'never') {
    args.push('--dangerously-skip-permissions');
  } else {
    args.push('--permission-mode', 'default', '--permission-prompt-tool', 'stdio');
  }
  args.push(...runner.createMcpConfig(runner.cfg, { processAccess })
    .claude(require('./claude-wash-reminder-hook').settings(
      runner.wakeHooks.settings(systemPrompt.settings, runner.cfg), runner.cfg,
      runner.wakeHooks.runtimeExecutable,
    ), handoffPrewrite).args);
  if (runner.cfg.model) args.push('--model', runner.cfg.model);
  if (runner.cfg.effort) args.push('--effort', runner.cfg.effort);
  args.push('--system-prompt-file', systemPrompt.file);
  if (forkSessionId) args.push('--resume', forkSessionId, '--fork-session');
  else if (sessionId) args.push('--resume', sessionId);
  if (nextSessionId) args.push('--session-id', nextSessionId);
  args.push(...(runner.cfg.extraArgs || []));
  return args;
}

function spawnEnvironment(cfg, recallEnv) {
  if (!cfg.claudeHomeExplicit && !recallEnv) return undefined;
  return {
    ...(cfg.claudeHomeExplicit ? { CLAUDE_CONFIG_DIR: cfg.claudeHome } : {}),
    ...(recallEnv || {}),
  };
}

module.exports = { spawnArgsHeader, spawnEnvironment };
