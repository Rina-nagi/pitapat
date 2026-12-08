const groups = [
  ['error', 'Error', ['error', 'model-error', 'login-required', 'stuck']],
  ['approval', 'Needs approval', ['waiting_approval', 'needs_input']],
  ['working', 'Working', ['busy', 'starting']],
  ['idle', 'Idle', ['idle']],
  ['ready', 'Ready to start', ['unspawned', 'stopped']],
  ['offline', 'Offline', ['offline']],
  ['unknown', 'Unknown', ['unknown']],
];

const groupOf = Object.fromEntries(groups.flatMap(([key, label, statuses]) => statuses.map(status => [status, { key, label }])));

export const statusLabels = Object.fromEntries(Object.entries(groupOf).map(([status, group]) => [status, group.label]));

export const errorKinds = { error: '连接中断', 'model-error': '模型报错', 'login-required': '要重新登录', stuck: '连模型卡住了' };

export const modelRetryStuck = activity => activity?.phase === 'retrying' && activity.attempt >= 3;

export const turnRunning = status => ['busy', 'starting', 'waiting_approval', 'stuck'].includes(status);

export const sessionChangeLocked = room => room?.wash?.phase === 'start' || room?.sessionPending;

export const handoffModeUsesMemory = kind => kind === 'companion' || kind === 'work-companion';

export function statusText(status) {
  return [statusLabels[status] || statusLabels.unknown, errorKinds[status]].filter(Boolean).join(' · ');
}

export function statusGroup(status) {
  return groupOf[status] || groupOf.unknown;
}

export function groupByStatus(items, statusOf) {
  return groups.map(([key, label]) => ({ key, label, items: items.filter(item => statusGroup(statusOf(item)).key === key) })).filter(group => group.items.length);
}

export function windowStatus(agent, room, connected = true, disconnectedStatus = 'offline') {
  if (!connected || room?.disconnected) return disconnectedStatus;
  if (agent?.login?.needed) return 'login-required';
  const state = room?.state || agent?.state || 'unknown';
  if (state === 'busy' && modelRetryStuck(agent?.activity)) return 'stuck';
  return agent?.modelFailure && !['busy', 'starting', 'needs_input', 'waiting_approval'].includes(state) ? 'model-error' : state;
}
