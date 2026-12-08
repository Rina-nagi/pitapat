'use strict';

const findGitBash = require('../../../kit/core/background/findGitBash');
const HookHost = require('../../../kit/core/hooks/HookHost');
const selectHooks = require('../../../kit/core/hooks/selectHooks');
const WorkspaceHooks = require('../workspace-hooks');
const { CONTRACT_TIMINGS } = require('./claude-wake-hooks');
const hookBroken = require('./claude-hook-outcome');
const { rawSignal } = require('./raw-event');

const HOOK_JSON_LIMIT = 12000;
const SESSION_START = 'SessionStart';
const UNATTRIBUTED_DETAIL_PREFIX = 'Claude 没说是哪一条';

function noticeText(result) {
  if (result.status === 'invalid') {
    return `工作区 Hook 清单读不了：${result.error}。这扇窗口没挂工作区的 Hook，改好以后下次起窗口生效`;
  }
  return null;
}

function mergeHooksIntoArgs(args, manifest) {
  const index = args.indexOf('--settings');
  if (index < 0) return false;
  const settings = JSON.parse(args[index + 1]);
  const hooks = { ...(settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)
    ? settings.hooks
    : {}) };
  for (const [event, entries] of Object.entries(manifest.settings.hooks || {})) {
    hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []), ...entries];
  }
  settings.hooks = hooks;
  args[index + 1] = JSON.stringify(settings);
  args.push('--include-hook-events');
  return true;
}

// Windows：找到的 bash 交给 Claude，她和后台已经写了同名的不盖；找不到照常起。
function applyGitBash(spawn, cfg, { platform, findBash }) {
  if (platform !== 'win32') return;
  if ((cfg.env && typeof cfg.env.CLAUDE_CODE_GIT_BASH_PATH === 'string')
      || typeof process.env.CLAUDE_CODE_GIT_BASH_PATH === 'string') return;
  let bash;
  try { bash = findBash(); } catch { return; }
  spawn.env = { ...(spawn.env || {}), CLAUDE_CODE_GIT_BASH_PATH: bash };
}

// 快照只给记账口建的时候读这一次，不管挂没挂上，离开前都删掉。
function attachWorkspaceHooks(runner, spawn, cfg, deps) {
  Object.defineProperty(runner, 'toolExecutionMayPrecedeSignal', {
    configurable: true, get: () => false,
  });
  const notice = (key, text) => runner._workspaceNotice(key, text);
  const hooks = new (deps.WorkspaceHooks || WorkspaceHooks)(cfg.workDir, cfg.id);
  const prepared = hooks.prepare();
  if (prepared.status === 'missing') return;
  if (prepared.status !== 'ready') {
    notice('invalid', noticeText(prepared));
    return;
  }
  try {
    const length = JSON.stringify(prepared.settings.hooks).length;
    if (length > HOOK_JSON_LIMIT) {
      notice('too-long', `工作区 Hook 清单太长（${length} 字，上限 ${HOOK_JSON_LIMIT}），这扇窗口没挂工作区的 Hook`);
      return;
    }
    if (!mergeHooksIntoArgs(spawn.args, prepared)) return;
    try {
      runner.workspaceSession.host = new HookHost({
        snapshotPath: prepared.snapshotPath,
        workDir: cfg.workDir,
        journalPath: prepared.journalPath,
        assertJournalWritePath: prepared.assertJournalWritePath,
      });
    } catch (error) {
      notice('host', `工作区 Hook 坏了记不了账：${error.message}`);
    }
    applyGitBash(spawn, cfg, {
      platform: deps.platform || process.platform,
      findBash: deps.findGitBash || findGitBash,
    });
  } finally {
    try {
      hooks.clear();
    } catch (error) {
      notice('snapshot', `工作区 Hook 的快照没删掉：${error.message}`);
    }
  }
}

// `hook_name` 冒号后那段当工具名；SessionStart 的冒号后是 source。
// 认不出时机形状就没有 matcher 可对：用空串查（空 / `*` 的条目对得上）。
function hookQuery(event) {
  const name = typeof event.hook_name === 'string' ? event.hook_name : '';
  const query = name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;
  return {
    hook_event_name: event.hook_event,
    ...(event.hook_event === SESSION_START ? { source: query } : { tool_name: query }),
  };
}

function failureDetail(event) {
  const stderr = typeof event.stderr === 'string' ? event.stderr.slice(0, 200) : '';
  return `${UNATTRIBUTED_DETAIL_PREFIX}：${event.outcome}，退 ${event.exit_code}：${stderr}`;
}

// 记账的 promise 被拒只说一句、不让 translate 抛、不留未处理的 rejection（合同第 6 条）。
function recordHookFailure(session, event, notice, { abortRequested = false } = {}) {
  if (!session || !session.host) return;
  if (!hookBroken(event, abortRequested)) return;
  let matched = [];
  try {
    matched = selectHooks(session.host.manifest, hookQuery(event));
  } catch (error) {
    notice(session, 'journal', `工作区 Hook 坏了记不了账：${error.message}`);
    return;
  }
  if (!matched.length) return;
  try {
    const recorded = session.host.recordFailure(event.hook_event, event.hook_name, failureDetail(event));
    if (recorded && typeof recorded.catch === 'function') {
      recorded.catch((error) => notice(session, 'journal', `工作区 Hook 坏了记不了账：${error.message}`));
    }
  } catch (error) {
    notice(session, 'journal', `工作区 Hook 坏了记不了账：${error.message}`);
  }
}

function foreignHookSignals(runner, wakeHook, event, signals) {
  if (wakeHook.kind === 'other') {
    const abortRequested = runner.delivery.abortRequested;
    recordHookFailure(runner.workspaceSession, event,
      (session, key, text) => runner._workspaceNotice(key, text, session),
      { abortRequested });
    if (!CONTRACT_TIMINGS.has(event.hook_event)) {
      if (wakeHook.started) signals.push(rawSignal(wakeHook.started));
      signals.push(rawSignal(event));
    } else if (event.subtype === 'hook_response'
      && (hookBroken(event, abortRequested) || !['success', 'error', 'cancelled'].includes(event.outcome))) {
      signals.push(rawSignal(event));
    }
  } else if (wakeHook.kind === 'own-failure') signals.push(rawSignal(wakeHook.event));
  return signals;
}

module.exports = {
  foreignHookSignals,
  attachWorkspaceHooks,
  recordHookFailure,
  HOOK_JSON_LIMIT,
  hookFacts: () => [{ key: 'claude', label: 'Claude Code',
    events: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'],
    postToolUseContext: true, stopTranscript: true, toolNames: null, mcp: true, platforms: [], manifestLimit: HOOK_JSON_LIMIT,
    unattributedDetailPrefix: UNATTRIBUTED_DETAIL_PREFIX }],
};
