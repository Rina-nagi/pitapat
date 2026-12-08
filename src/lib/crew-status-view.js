const KEPT = [
  'state', 'activity', 'turn', 'process', 'queueLength', 'backgroundTasksActive',
  'modelFailure', 'humanReviewHold', 'detail', 'online',
];

function windowRow(row, cfg) {
  const kept = {};
  if (cfg?.displayName) kept.displayName = cfg.displayName;
  const workspace = cfg?.workspace ?? cfg?.workspaceIdentity?.id;
  if (workspace) kept.workspace = workspace;
  if (cfg?.side?.parentThread) kept.thread = cfg.side.parentThread;
  if (cfg?.side?.branch) kept.branch = cfg.side.branch;
  for (const key of KEPT) {
    if (row[key] !== undefined && row[key] !== null && row[key] !== false) kept[key] = row[key];
  }
  if (row.approvals?.length) kept.approvals = row.approvals.length;
  return kept;
}

function crewStatusView(reply, manager) {
  if (!reply.ok) return reply;
  const configs = new Map((manager?.list?.() || []).map(cfg => [cfg.id, cfg]));
  const board = {};
  for (const [id, row] of Object.entries(reply.data)) {
    const cfg = configs.get(id);
    if (cfg?.side?.collected !== true) board[id] = windowRow(row, cfg);
  }
  return { ...reply, data: board };
}

module.exports = { crewStatusView };
