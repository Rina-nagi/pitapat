'use strict';

const { prepareAgent } = require('./acp-kiro-agent');
const AcpWorkspaceHooks = require('./acp-kiro-workspace-hooks');
const KiroContext = require('./acp-kiro-context');
const insideWashDirs = require('../../../kit/core/wash-dirs/insideWashDirs');
const washDirectories = require('../../../kit/core/wash-dirs/washDirectories');
const { kiroQuota, getKiroQuota } = require('../kiro-quota');
const { createKiroCreditLedger } = require('../kiro-credit-ledger');

function recordCredits(runner, params) {
  const usage = Array.isArray(params?.meteringUsage) ? params.meteringUsage : [];
  let credits = 0, reported = false;
  for (const row of usage) {
    if (!row || row.unit !== 'credit') continue;
    if (row.value === null || row.value === undefined || row.value === '') continue;
    const value = Number(row.value);
    if (!Number.isFinite(value) || value < 0) continue;
    credits += value;
    reported = true;
  }
  if (!reported) return;
  const pending = runner.pendingCredits || { credits: 0, turns: 0 };
  runner.pendingCredits = { credits: pending.credits + credits, turns: pending.turns + 1 };
}

module.exports = Object.freeze({
  rateLimitReason: '多半是短时间用的点数太多',
  queryModels: require('../acp-kiro-models'),
  prepare(cfg, sessionId, deps) {
    const workspaceHooks = deps.handoffPrewrite ? null : new AcpWorkspaceHooks(cfg, sessionId, deps);
    const agent = prepareAgent(cfg, workspaceHooks?.hooks, deps.servers, { handoffPrewrite: deps.handoffPrewrite });
    return { args: [...(cfg.acp.model ? ['--model', cfg.acp.model] : []), ...(deps.effort ? ['--effort', deps.effort] : [])], tailArgs: ['--agent', agent.name],
      workspaceHooks, agent, cleanup: agent.cleanup };
  },
  createContext: options => new KiroContext(options),
  hookFacts: AcpWorkspaceHooks.hookFacts,
  translate(event, runner) {
    if (event.method === '_kiro.dev/error/rate_limit') {
      runner.noteRateLimit(event.params?.sessionId);
      return [];
    }
    if (event.method === '_kiro.dev/agent/not_found') {
      return [{ type: 'startup-blocked', message: `${runner.description.name} 没找到这只窗口的设定，接着聊会变成它自带的默认身份（人格和工具设置都不对），已经停下：把这只窗口停了再开` }];
    }
    if (event.method !== '_kiro.dev/metadata') return null;
    recordCredits(runner, event.params);
    runner.context.update(event.params);
    return runner.effort.confirm(event.params?.reasoning?.effort);
  },
  replay(event) {
    return event.params?._meta?.kiro?.replay || event.params?.update?._meta?.kiro?.replay || event._meta?.kiro?.replay;
  },
  permission(params, _servers, cfg) {
    const identity = params._meta?.mcpToolIdentity;
    return { identity, tool: identity?.toolName,
      instantAllow: cfg.permissions === 'ask' && !identity && params.toolCall.rawInput?.command === 'create'
        && insideWashDirs(params.toolCall.rawInput.path, washDirectories(cfg.workDir, cfg.id)) };
  },
  toolName: update => update._meta?.kiro?.toolName,
  silent: require('./acp-kiro-silent'),
  quotaProfile: () => ({ identity: 'kiro', billing: 'subscription', quotaWindow: 'monthly' }),
  quotaSource: kiroQuota,
  getQuota: getKiroQuota,
  createCreditLedger: createKiroCreditLedger,
  sessionCopy: require('./acp-kiro-session-copy'),
});
