const path = require('node:path');
const WorkspaceHooks = require('../workspace-hooks');
const { externalMemoryArgs } = require('../external-memory');
const EXTENSIONS = require('./pi-extension-paths');
const piTool = require('../../../kit/core/hook-dialects/piTool');

function piWorkspaceHooks(runner, mcp, handoffPrewrite) {
  if (handoffPrewrite) return [];
  Object.defineProperty(runner, 'toolExecutionMayPrecedeSignal', { configurable: true, get: () => false });
  const cfg = runner.cfg;
  const memory = externalMemoryArgs(cfg);
  const args = memory ? ['-e', EXTENSIONS.externalMemory, '--mousecrew-external-memory', memory] : [];
  const prepared = new WorkspaceHooks(cfg.workDir, cfg.id).prepare();
  if (prepared.status === 'missing') return args;
  const hooks = prepared.status === 'ready' ? {
    snapshotPath: prepared.snapshotPath, journalPath: prepared.journalPath,
    workDir: path.resolve(cfg.workDir), mcpServers: mcp.serverNames,
  } : { error: prepared.error };
  args.push('-e', EXTENSIONS.workspaceHooks, '--mousecrew-workspace-hooks', JSON.stringify(hooks));
  return args;
}

piWorkspaceHooks.hookFacts = () => [{ key: 'pi', label: 'Pi',
  events: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'],
  postToolUseContext: true, stopTranscript: true, toolNames: Object.values(piTool.tools).map(tool => tool.name),
  mcp: true, platforms: [], manifestLimit: null }];
module.exports = piWorkspaceHooks;
