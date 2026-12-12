const LABELS = {
  connected: ['✓ 已连接', 'ok'],
  never: ['○ 未连接', 'never'],
  failed: ['✕ 连接失败', 'failed'],
  auth_required: ['! 需要授权', 'auth'],
  auth_pending: ['等待授权', 'auth'],
  auth_invalid: ['✕ 授权已失效', 'failed'],
};

export const AUTH_STATES = new Set(['auth_required', 'auth_pending', 'auth_invalid']);

export function statusLabel(entry) {
  if (!entry.enabled) return { text: '已停用', tone: 'off', known: true };
  const [text, tone] = LABELS[entry.status?.state] || LABELS.never;
  return { text, tone, known: Object.hasOwn(LABELS, entry.status?.state) };
}

export function workspaceNames(ids, workspaces) {
  return ids.map(id => workspaces?.find(workspace => workspace.id === id)?.displayName || id);
}
