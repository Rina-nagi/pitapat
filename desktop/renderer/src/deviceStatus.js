import { duration, since } from './deviceClock.js';
import { errorKinds, groupByStatus, modelRetryStuck, sessionChangeLocked, statusGroup, statusLabels, turnRunning, windowStatus } from './windowStatus.js';
import { sideWindowPresentation } from './sideWindowPresentation.js';
import { modelFailureLabel } from './humanReviewHoldLabel.js';

const coarse = agent => ({ text: statusLabels[agent.state] || agent.state || statusLabels.unknown, status: agent.state || 'unknown', elapsed: '—' });
export function agentStatus(agent, detailed, now) {
  if (windowStatus(agent) === 'login-required') return { text: errorKinds['login-required'], status: 'login-required', elapsed: '—' };
  if (windowStatus(agent) === 'model-error') return { text: modelFailureLabel(agent.modelFailure), status: 'model-error', elapsed: '—' };
  if (!detailed || ['activity', 'turn', 'process'].some(key => !Object.hasOwn(agent, key))) return coarse(agent);
  const { state, turn, process } = agent;
  const queuedRestart = !turn && agent.activity?.phase === 'waking_up' && ((state === 'error' && process?.reason === 'error' && process.restartAttempt >= 1) || (state === 'stopped' && process?.reason === 'requested-restart'));
  const activity = queuedRestart ? null : agent.activity;
  if ((state === 'error' && process?.reason !== 'error') ||
      (activity && !turnRunning(state)) ||
      (state === 'waiting_approval' && activity?.phase !== 'waiting_approval') ||
      (state === 'busy' && !activity) ||
      (process && agent.processAlive === true) || (turn && !activity)) return coarse(agent);
  const elapsed = turn ? duration(since(turn.startedAt, now) ?? NaN) : '—';
  if (activity) {
    const { phase, tool, attempt, maxAttempts } = activity;
    let text = { waking_up: '正在起来', waiting_model: '在等模型回话', thinking: '在想', tool: `在跑工具：${tool || '未知工具'}`, waiting_approval: statusLabels.waiting_approval }[phase] || phase;
    let status = phase === 'waiting_approval' ? 'waiting_approval' : 'busy';
    if (phase === 'retrying') {
      text = modelRetryStuck(activity) ? `卡住了：连模型连了 ${attempt} 次没连上` : attempt && maxAttempts ? `连模型没连上，在重试（第 ${attempt} 次，共 ${maxAttempts} 次）` : '在重试';
      if (modelRetryStuck(activity)) status = 'stuck';
    }
    const silent = turn && since(turn.lastActivityAt, now);
    if (['waking_up', 'waiting_model', 'thinking'].includes(phase) && silent > 60000) text += ` · 已经 ${duration(silent)} 没动静`;
    return { text, status, elapsed };
  }
  if (process) {
    const { reason, restartAttempt, nextRestartAt } = process;
    const words = {
      'never-started': ['还没起过（来消息会起来）', 'stopped'],
      'one-shot': ['这种小机每一轮现起进程', 'idle'],
      'idle-shutdown': ['进程没了（闲太久自己歇了，来消息会起来）', 'stopped'],
      'config-change': ['正在重启', 'busy'], 'requested-restart': ['正在重启', 'busy'],
      stopped: ['进程停着', 'stopped'],
    };
    if (reason === 'error') {
      if (restartAttempt === 1) return { text: '进程退了，马上重起', status: 'busy', elapsed };
      if (restartAttempt >= 2) {
        const delay = now == null ? NaN : Date.parse(nextRestartAt) - now;
        return { text: `进程连着退了 ${restartAttempt} 次${Number.isFinite(delay) ? `，${Math.max(0, Math.ceil(delay / 1000))} 秒后再起` : ''}`, status: 'error', elapsed };
      }
      return coarse(agent);
    }
    const [text, status] = words[reason] || [reason, 'unknown'];
    return { text, status, elapsed };
  }
  if (state === 'starting') return { text: '正在起来', status: 'busy', elapsed };
  if (state !== 'idle' || agent.processAlive === false) return coarse(agent);
  return { text: statusLabels.idle, status: 'idle', elapsed };
}
export function agentActions(agent, canRestart) {
  if (!agent || windowStatus(agent) === 'login-required' || ['activity', 'turn', 'process'].some(key => !Object.hasOwn(agent, key))) return [];
  const actions = agent.turn ? ['abort'] : [];
  if (!canRestart || agent.process?.reason === 'one-shot') return actions;
  if (agent.process === null && agent.processAlive === true) actions.push('restart');
  else if (agent.processAlive !== true && ['never-started', 'idle-shutdown', 'stopped', 'error'].includes(agent.process?.reason)) actions.push('wake');
  return actions;
}
export function agentRows(agents, workspaces) {
  const seen = new Set(), rows = [];
  for (const workspace of workspaces) for (const id of workspace.windows) {
    if (seen.has(id) || !agents[id]) continue;
    seen.add(id); rows.push({ id, agent: agents[id], workspace: workspace.displayName || workspace.id });
  }
  for (const [id, agent] of Object.entries(agents)) if (!seen.has(id)) rows.push({ id, agent, workspace: agent.residence ? agent.residence.name || '其他设备' : agent.workspace || '—' });
  return rows;
}
const leadWord = (word, text) => Object.values(statusLabels).includes(text) ? word : `${word} · ${text}`;
function cardStatus(agent, room, detailed, now) {
  const status = agentStatus(agent, detailed, now), overall = windowStatus(agent, room);
  return { overall, status: { ...status, text: leadWord(statusGroup(overall).label, status.text) } };
}
export function agentGroups({ agents, sideWindows, workspaces, detailed, now, canRestart, rooms, pending }) {
  const collected = new Set((sideWindows || []).filter(window => window.side?.collected === true).map(window => window.id));
  const cards = agentRows(agents, workspaces).filter(({ id }) => !collected.has(id)).map(({ id, agent, workspace }) => {
    const name = agent.displayName || id, room = rooms[id], locked = sessionChangeLocked(room);
    const actions = agentActions(agent, canRestart).map(action => ({ action, disabled: pending.has(id) || (action !== 'abort' && !!locked) }));
    return { id, agent, room, workspace, name, presentation: sideWindowPresentation(sideWindows, { id, name }), ...cardStatus(agent, room, detailed, now), actions, locked };
  });
  return groupByStatus(cards, card => card.overall);
}
export { deviceStateText } from './deviceConnection.js';
