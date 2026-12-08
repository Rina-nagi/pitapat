export const flowKeys = ['review', 'merge', 'after_merge'];
export const mainFlow = { review: 'main', merge: 'main', after_merge: 'main' };
export const userFlow = { review: 'user', merge: 'main', after_merge: 'main' };
const roleNames = { main: '主 agent', user: '你', merger: '合并的那只', none: '不用' };
export const flowTitles = { review: '谁验收', merge: '谁合并', after_merge: '合完谁收尾' };

export function flowName(value, workspaces = []) {
  return roleNames[value] || workspaces.find(row => row.id === value || row.windows?.includes(value))?.displayName || value || '还没定';
}

export function flowCells(flow) {
  return Object.fromEntries(flowKeys.map(key => [key, typeof flow?.[key] === 'string' ? flow[key] : flow?.[key]?.who || '']));
}

export const flowComplete = flow => flowKeys.every(key => !!flow[key]);
export const needsUserReview = order => order?.delivery_flow?.review?.who === 'user' && ['submitted', 'auditing'].includes(order.status);
export const canEditOrderFlow = order => !['pending_restart', 'closed'].includes(order.status);
export const orderTimelineComment = entry => ({ created: '建了这张单', dispatched: '已派出', 'reviewer accepted': '接过验收', 'assignee accepted': '接下开发', 'closed after restart': '重开后收口' })[entry.comment] || entry.comment || '';

export function orderLogText(entry, workspaces) {
  if (entry.action !== 'flow_changed') return entry.detail || entry.what;
  try {
    const change = JSON.parse(entry.detail);
    return `改了这张单的交付流程：${flowKeys.map(key => `${flowTitles[key]} ${flowName(change.from?.[key]?.who, workspaces)} → ${flowName(change.to?.[key]?.who, workspaces)}`).join('；')}`;
  } catch { return '改过这张单的交付流程，但变更详情没能读到。'; }
}

export function flowStamp(flow, workspaces) {
  if (!flow?.set_by || !flow?.set_at) return '';
  return `${flowName(flow.set_by, workspaces)} ${flowTime(flow.set_at, true)} ${flow.set_by === 'user' ? '改的' : '设的'}`;
}

export function flowTime(value, withDate = false) {
  if (!value) return '';
  const stamp = value.replace(' ', 'T');
  const date = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(stamp) ? stamp : `${stamp}Z`);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = number => String(number).padStart(2, '0');
  return `${withDate ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` : ''}${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function userReviewReceipt(order, workspaces) {
  if (order.status !== 'accepted') return '';
  const entry = [...(order.timeline || [])].reverse().find(row => row.status === 'accepted' && row.actor === 'user');
  if (!entry) return '';
  return `你 ${flowTime(entry.ts)} 通过了 · 等 ${flowName(order.delivery_flow?.merge?.who, workspaces)} 合`;
}

export function deliveryFlowError(error) {
  if (error?.code === 'review_frozen') return '正在审，先撤回再换审的人';
  const text = error?.detail || error?.message || '';
  const known = { main_agent_unset: '还没定主 agent，请先到全局设置选好。', delivery_flow_unset: '交付流程还没定好，请检查三格和工作区。', forbidden: '这次操作没有获准，请回到电脑检查权限后再试。', 'order not found': '这张单已经不在了，请返回看板。' };
  if (known[text]) return known[text];
  const revision = /^you reviewed revision (.+); the current revision is (.+)$/.exec(text);
  if (revision) return `你看的交付是第 ${revision[1]} 版，现在是第 ${revision[2]} 版。已重新读取，请看过再决定。`;
  const missing = /^audit_revision is required for revision (.+)$/.exec(text);
  if (missing) return `这次决定没有带上交付版本；现在是第 ${missing[1]} 版，请重新读取后再决定。`;
  const role = /^only the (reviewer|merger) \((.+)\) may (accept|decide review for|finish merging|withdraw) (.+)$/.exec(text);
  if (role) return `这张单现在只允许${role[1] === 'reviewer' ? '验收的' : '合并的'}「${flowName(role[2])}」${({ accept: '接过验收', 'decide review for': '通过或退回', 'finish merging': '报合好', withdraw: '撤回' })[role[3]]} ${role[4]}。请重新读取这张单。`;
  return '操作没成功，请重新读取后再试。';
}
